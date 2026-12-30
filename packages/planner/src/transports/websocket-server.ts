import type { Transport } from "../transport.js";
import {
  createJsonPacketCodec,
  type PacketCodec,
} from "../protocol/codec.js";
import {
  isClientPacket,
  type AcceptedConnection,
  type ConnectionOptions,
  type ServerPacket,
} from "../protocol/envelope.js";
import {
  createConnectionHub,
  type ConnectionPeer,
} from "./internal/connection-hub.js";

/**
 * Minimal server-side WebSocket interface compatible with Node `ws`, Bun, Deno,
 * Web Standard `WebSocket`, and mock duplex sockets.
 */
export interface ServerWebSocketLike {
  readonly readyState?: number;
  readonly bufferedAmount?: number;
  binaryType?: string;
  send(data: string | Uint8Array | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  addEventListener?(type: string, listener: (event: any) => void): void;
  removeEventListener?(type: string, listener: (event: any) => void): void;
  on?(type: string, listener: (...args: any[]) => void): void;
  off?(type: string, listener: (...args: any[]) => void): void;
  removeListener?(type: string, listener: (...args: any[]) => void): void;
}

export interface WebSocketTransportHandlerOptions extends ConnectionOptions {
  /** Wire packet codec (`createJsonPacketCodec()` by default; pass `createBinaryCodec()` for binary frames). */
  readonly codec?: PacketCodec<any>;
  /** Optional error callback for decode/protocol/socket errors. */
  readonly onError?: (
    error: unknown,
    ctx: { readonly sessionKey: string; readonly connId?: string },
  ) => void;
}

export interface WebSocketTransportHandler<S = unknown> {
  /** Pass to `createServer({ transport: handler.serverTransport, ... })` or `server.attachTransport(...)`. */
  readonly serverTransport: Transport;
  /** Unique server generation ID embedded in `ready` packets and resume cursors. */
  readonly generation: string;
  /** Accept an authenticated WebSocket connection and return a detach/cleanup function. */
  accept(
    socket: ServerWebSocketLike,
    accepted: AcceptedConnection<S>,
  ): () => void;
  /** Close all accepted sockets, cancel lease timers, and shut down the handler. */
  close(): void;
}

const textEncoder = new TextEncoder();

const payloadByteLength = (payload: string | Uint8Array): number =>
  typeof payload === "string"
    ? textEncoder.encode(payload).byteLength
    : payload.byteLength;

const normalizeInboundData = (
  raw: unknown,
): string | Uint8Array | undefined => {
  const data =
    raw !== null && typeof raw === "object" && "data" in raw
      ? (raw as { data: unknown }).data
      : raw;
  if (typeof data === "string") return data;
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return undefined;
};

/**
 * Multi-client server-side WebSocket transport handler backed by `createConnectionHub`.
 * Supports both JSON text and `SchemaBinary` binary codecs, session-bound resume tokens,
 * bounded per-peer replay history, reconnect leases, and slow-peer overflow isolation.
 */
export function createWebSocketTransportHandler<S = unknown>(
  options: WebSocketTransportHandlerOptions = {},
): WebSocketTransportHandler<S> {
  const codec = options.codec ?? createJsonPacketCodec();
  const maxFrameBytes = Math.max(256, options.maxFrameBytes ?? 1_048_576);
  const maxBufferedBytes =
    options.maxBufferedBytes !== undefined
      ? Math.max(1, options.maxBufferedBytes)
      : undefined;

  const hub = createConnectionHub<S>(options);
  const activeCleanups = new Set<() => void>();
  let closed = false;

  const accept = (
    socket: ServerWebSocketLike,
    accepted: AcceptedConnection<S>,
  ): (() => void) => {
    if (closed) {
      try {
        socket.close(1001, "Server closed");
      } catch {
        /* ignore */
      }
      return () => {};
    }

    try {
      socket.binaryType = "arraybuffer";
    } catch {
      /* ignore */
    }

    let cleaned = false;

    const peer: ConnectionPeer = {
      get bufferedBytes() {
        return socket.bufferedAmount;
      },
      send(packet: ServerPacket) {
        const encoded = codec.encode(packet);
        if (maxBufferedBytes !== undefined) {
          const current = socket.bufferedAmount ?? 0;
          const nextSize = current + payloadByteLength(encoded);
          if (nextSize > maxBufferedBytes) {
            throw new RangeError(
              `Outbound WebSocket buffered bytes exceeded maxBufferedBytes (${nextSize} > ${maxBufferedBytes})`,
            );
          }
        }
        socket.send(encoded);
      },
      close(code?: number, reason?: string) {
        try {
          socket.close(code, reason);
        } catch {
          /* ignore */
        }
      },
    };

    const handle = hub.attachPeer(peer, accepted);

    const onMessage = (...args: unknown[]) => {
      if (cleaned || closed) return;
      const first = args[0];
      // Node `ws` emits `(data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean)` while Web emits `(MessageEvent)`
      const normalized = normalizeInboundData(
        Array.isArray(first)
          ? Buffer.concat(first as Uint8Array[])
          : first,
      );
      if (normalized === undefined) {
        options.onError?.(new Error("Unsupported inbound WebSocket frame"), {
          sessionKey: accepted.sessionKey,
          ...(handle.getConnId() !== undefined ? { connId: handle.getConnId() } : {}),
        });
        return;
      }

      if (payloadByteLength(normalized) > maxFrameBytes) {
        const err = new RangeError(
          `Inbound WebSocket frame exceeds maxFrameBytes (${maxFrameBytes})`,
        );
        options.onError?.(err, {
          sessionKey: accepted.sessionKey,
          ...(handle.getConnId() !== undefined ? { connId: handle.getConnId() } : {}),
        });
        peer.close(1009, "Frame too large");
        cleanup();
        return;
      }

      let decoded: unknown;
      try {
        decoded = codec.decode(args[1] === false && normalized instanceof Uint8Array
          ? new TextDecoder("utf-8", { fatal: true }).decode(normalized)
          : normalized);
      } catch (error) {
        options.onError?.(error, {
          sessionKey: accepted.sessionKey,
          ...(handle.getConnId() !== undefined ? { connId: handle.getConnId() } : {}),
        });
        peer.close(1003, "Invalid protocol frame");
        cleanup();
        return;
      }

      if (!isClientPacket(decoded as any)) {
        options.onError?.(new Error("Expected client wire packet"), {
          sessionKey: accepted.sessionKey,
          ...(handle.getConnId() !== undefined ? { connId: handle.getConnId() } : {}),
        });
        peer.close(1002, "Unexpected packet kind");
        cleanup();
        return;
      }

      handle.receive(decoded as any);
    };

    const onClose = () => {
      cleanup();
    };

    const onError = (error: unknown) => {
      options.onError?.(error, {
        sessionKey: accepted.sessionKey,
        ...(handle.getConnId() !== undefined ? { connId: handle.getConnId() } : {}),
      });
    };

    const useEventTarget =
      typeof socket.addEventListener === "function" &&
      typeof socket.removeEventListener === "function";

    if (useEventTarget) {
      socket.addEventListener!("message", onMessage);
      socket.addEventListener!("close", onClose);
      socket.addEventListener!("error", onError);
    } else if (typeof socket.on === "function") {
      socket.on("message", onMessage);
      socket.on("close", onClose);
      socket.on("error", onError);
    }

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      activeCleanups.delete(cleanup);
      try {
        if (useEventTarget) {
          socket.removeEventListener!("message", onMessage);
          socket.removeEventListener!("close", onClose);
          socket.removeEventListener!("error", onError);
        } else if (typeof socket.off === "function") {
          socket.off("message", onMessage);
          socket.off("close", onClose);
          socket.off("error", onError);
        } else if (typeof socket.removeListener === "function") {
          socket.removeListener("message", onMessage);
          socket.removeListener("close", onClose);
          socket.removeListener("error", onError);
        }
      } catch {
        /* ignore */
      }
      handle.disconnect();
      if (closed) peer.close(1001, "Server shutting down");
    };

    activeCleanups.add(cleanup);
    return cleanup;
  };

  return {
    serverTransport: hub.serverTransport,
    generation: hub.generation,
    accept,
    close() {
      if (closed) return;
      closed = true;
      for (const cleanup of [...activeCleanups]) {
        cleanup();
      }
      activeCleanups.clear();
      hub.close();
    },
  };
}
