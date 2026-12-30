import type { Transport } from "../transport.js";
import { createStructuredPacketCodec } from "../protocol/codec.js";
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
import {
  isMessagePortControlSignal,
  type MessagePortCodec,
  type MessagePortControlSignal,
  type MessagePortLike,
} from "./message-port.js";

export interface MessagePortTransportHandlerOptions extends ConnectionOptions {
  /** Wire codec (defaults to `createStructuredPacketCodec()`). */
  readonly codec?: MessagePortCodec;
  /** Whether closing a peer or the handler calls `port.close?.()`. Defaults to `true`. */
  readonly closePorts?: boolean;
  /** Optional error callback for decode/protocol/port errors. */
  readonly onError?: (
    error: unknown,
    ctx: { readonly sessionKey: string; readonly connId?: string },
  ) => void;
}

export interface MessagePortTransportHandler<S = unknown> {
  /** Pass to `createServer({ transport: handler.serverTransport, ... })` or `server.attachTransport(...)`. */
  readonly serverTransport: Transport;
  /** Unique server generation ID embedded in `ready` packets and resume cursors. */
  readonly generation: string;
  /** Accept a `MessagePort` (e.g. from `SharedWorker` `onconnect` or Node `MessageChannel`). */
  accept(port: MessagePortLike, accepted: AcceptedConnection<S>): () => void;
  /** Close all accepted ports, cancel lease timers, and shut down the hub. */
  close(): void;
}

const extractPortData = (eventOrData: unknown): unknown =>
  eventOrData !== null &&
  typeof eventOrData === "object" &&
  "data" in eventOrData &&
  ("type" in eventOrData || "ports" in eventOrData || "origin" in eventOrData)
    ? (eventOrData as { data: unknown }).data
    : eventOrData;

/**
 * Multi-client server-side `MessagePort` / `SharedWorker` transport handler backed by
 * `createConnectionHub`. Ideal for hosting a single UIVM server inside a SharedWorker
 * or Worker serving multiple browser tabs with live cross-tab synchronization.
 */
export function createMessagePortTransportHandler<S = unknown>(
  options: MessagePortTransportHandlerOptions = {},
): MessagePortTransportHandler<S> {
  const codec = options.codec ?? createStructuredPacketCodec();
  const closePorts = options.closePorts ?? true;

  const hub = createConnectionHub<S>(options);
  const activeCleanups = new Set<() => void>();
  let closed = false;

  const accept = (
    port: MessagePortLike,
    accepted: AcceptedConnection<S>,
  ): (() => void) => {
    if (closed) {
      try {
        port.postMessage({
          __uivmPortControl: "close",
        } satisfies MessagePortControlSignal);
      } catch {
        /* ignore */
      }
      if (closePorts) {
        try {
          port.close?.();
        } catch {
          /* ignore */
        }
      }
      return () => {};
    }

    let cleaned = false;

    const peer: ConnectionPeer = {
      send(packet: ServerPacket) {
        const encoded = codec.encode(packet);
        port.postMessage(encoded);
      },
      close() {
        try {
          port.postMessage({
            __uivmPortControl: "close",
          } satisfies MessagePortControlSignal);
        } catch {
          /* ignore */
        }
        if (closePorts) {
          try {
            port.close?.();
          } catch {
            /* ignore */
          }
        }
      },
    };

    const handle = hub.attachPeer(peer, accepted);

    const onMessage = (eventOrData: unknown) => {
      if (cleaned || closed) return;
      const raw = extractPortData(eventOrData);

      if (isMessagePortControlSignal(raw)) {
        if (raw.__uivmPortControl === "close") {
          cleanup(false);
        } else if (raw.__uivmPortControl === "ping") {
          try {
            port.postMessage({
              __uivmPortControl: "pong",
            } satisfies MessagePortControlSignal);
          } catch {
            /* ignore */
          }
        }
        return;
      }

      let decoded: unknown;
      try {
        decoded = codec.decode(raw);
      } catch (error) {
        options.onError?.(error, {
          sessionKey: accepted.sessionKey,
          ...(handle.getConnId() !== undefined
            ? { connId: handle.getConnId() }
            : {}),
        });
        return;
      }

      if (!isClientPacket(decoded as any)) {
        options.onError?.(new Error("Expected client wire packet"), {
          sessionKey: accepted.sessionKey,
          ...(handle.getConnId() !== undefined
            ? { connId: handle.getConnId() }
            : {}),
        });
        return;
      }

      handle.receive(decoded as any);
    };

    const onClose = () => {
      cleanup(false);
    };

    const onError = (error: unknown) => {
      options.onError?.(error, {
        sessionKey: accepted.sessionKey,
        ...(handle.getConnId() !== undefined
          ? { connId: handle.getConnId() }
          : {}),
      });
    };

    const useEventTarget =
      typeof port.addEventListener === "function" &&
      typeof port.removeEventListener === "function";

    if (useEventTarget) {
      port.addEventListener!("message", onMessage);
      port.addEventListener!("close", onClose);
      port.addEventListener!("messageerror", onError);
    } else if (typeof port.on === "function") {
      port.on("message", onMessage);
      port.on("close", onClose);
      port.on("messageerror", onError);
    }

    try {
      port.start?.();
    } catch {
      /* ignore */
    }

    const cleanup = (notifyRemote = true) => {
      if (cleaned) return;
      cleaned = true;
      activeCleanups.delete(detach);
      try {
        if (useEventTarget) {
          port.removeEventListener!("message", onMessage);
          port.removeEventListener!("close", onClose);
          port.removeEventListener!("messageerror", onError);
        } else if (typeof port.off === "function") {
          port.off("message", onMessage);
          port.off("close", onClose);
          port.off("messageerror", onError);
        } else if (typeof port.removeListener === "function") {
          port.removeListener("message", onMessage);
          port.removeListener("close", onClose);
          port.removeListener("messageerror", onError);
        }
      } catch {
        /* ignore */
      }
      handle.disconnect();
      if (notifyRemote) {
        peer.close();
      } else if (closePorts) {
        try {
          port.close?.();
        } catch {
          /* ignore */
        }
      }
    };

    const detach = () => cleanup(true);
    activeCleanups.add(detach);
    return detach;
  };

  return {
    serverTransport: hub.serverTransport,
    generation: hub.generation,
    accept,
    close() {
      if (closed) return;
      closed = true;
      for (const detach of [...activeCleanups]) {
        detach();
      }
      activeCleanups.clear();
      hub.close();
    },
  };
}
