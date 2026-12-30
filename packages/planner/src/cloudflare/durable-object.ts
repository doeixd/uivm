import type { Transport } from "../transport.js";
import {
  createJsonPacketCodec,
  type PacketCodec,
} from "../protocol/codec.js";
import {
  isClientHelloPacket,
  isClientPacket,
  type AcceptedConnection,
  type ServerPacket,
} from "../protocol/envelope.js";
import {
  createConnectionHub,
  type AttachedPeerHandle,
  type ConnectionPeer,
} from "../transports/internal/connection-hub.js";

/** Minimal Cloudflare Hibernatable WebSocket interface (no `@cloudflare/workers-types` required). */
export interface HibernatableWebSocketLike {
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  serializeAttachment?(value: unknown): void;
  deserializeAttachment?(): unknown;
  readonly readyState?: number;
  readonly bufferedAmount?: number;
}

/** Minimal Cloudflare `DurableObjectState` subset needed for Hibernatable WebSockets. */
export interface DurableObjectStateLike {
  acceptWebSocket?(ws: HibernatableWebSocketLike, tags?: string[]): void;
  getWebSockets?(tag?: string): readonly HibernatableWebSocketLike[];
}

/** Minimal UIVM server interface (`IvmServer` satisfies this directly). */
export interface DurableObjectServerLike {
  attachTransport(transport: Transport): () => void;
}

/** Minimal serializable metadata stored via `socket.serializeAttachment(...)` across hibernation. */
export interface DurableObjectAttachment {
  readonly connId: string;
  readonly sessionKey: string;
  readonly resumeToken: string;
  readonly generation: string;
}

export interface DurableObjectTransportHandlerOptions<S = unknown> {
  /** Durable Object `state` (`ctx`) supporting `acceptWebSocket` and `getWebSockets`. */
  readonly state: DurableObjectStateLike;
  /** UIVM server instance to attach the Durable Object transport to. */
  readonly server?: DurableObjectServerLike;
  /**
   * Restores the typed `session` from the serialized attachment when a hibernated
   * Durable Object wakes up to handle a WebSocket message.
   */
  readonly restoreSession: (
    attachment: DurableObjectAttachment,
  ) => S | Promise<S>;
  /** Wire packet codec (`createJsonPacketCodec()` by default; pass `createBinaryCodec()` for binary frames). */
  readonly codec?: PacketCodec<any>;
  /** Max replayable frames per connection. Defaults to `256`. */
  readonly historySize?: number;
  /** Max queued outbound packets per connection. Defaults to `1000`. */
  readonly maxQueueSize?: number;
  /** Max buffered outbound bytes per connection. */
  readonly maxBufferedBytes?: number;
  /** Max inbound frame size in bytes. Defaults to `1_048_576` (1 MiB). */
  readonly maxFrameBytes?: number;
  /** Optional error callback for decode, protocol, or restore errors. */
  readonly onError?: (
    error: unknown,
    ctx: { readonly sessionKey?: string; readonly connId?: string },
  ) => void;
}

export interface DurableObjectTransportHandler<S = unknown> {
  /** Underlying multi-client server Transport attached to `server`. */
  readonly serverTransport: Transport;
  /** Current isolate generation ID (changes on hibernation wake / DO restart). */
  readonly generation: string;
  /** Accept an upgraded WebSocket inside the DO `fetch()` handler and persist its attachment. */
  accept(
    socket: HibernatableWebSocketLike,
    accepted: AcceptedConnection<S>,
  ): void;
  /** Call on isolate initialization to restore passive subscribers before processing updates. */
  restoreSockets(): Promise<void>;
  /** Forward DO `webSocketMessage(ws, message)` events here (restores session + emits `@resync` after hibernation). */
  webSocketMessage(
    socket: HibernatableWebSocketLike,
    data: string | ArrayBuffer | Uint8Array,
  ): Promise<void>;
  /** Forward DO `webSocketClose(ws, code, reason)` events here. */
  webSocketClose(
    socket: HibernatableWebSocketLike,
    code?: number,
    reason?: string,
  ): void;
  /** Forward DO `webSocketError(ws, error)` events here. */
  webSocketError(socket: HibernatableWebSocketLike, error: unknown): void;
  /** Close all sockets, detach from `server`, and shut down the hub. */
  close(): void;
}

interface ActiveDoSocket {
  readonly peer: ConnectionPeer;
  readonly handle: AttachedPeerHandle;
  readonly sessionKey: string;
}

const textEncoder = new TextEncoder();

const payloadByteLength = (payload: string | Uint8Array): number =>
  typeof payload === "string"
    ? textEncoder.encode(payload).byteLength
    : payload.byteLength;

const normalizeDoData = (
  data: string | ArrayBuffer | Uint8Array,
): string | Uint8Array => {
  if (typeof data === "string") return data;
  if (data instanceof Uint8Array) return data;
  return new Uint8Array(data);
};

const parseAttachment = (raw: unknown): DurableObjectAttachment | undefined => {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.connId !== "string" ||
    typeof obj.sessionKey !== "string" ||
    obj.sessionKey.length === 0 ||
    typeof obj.resumeToken !== "string" ||
    typeof obj.generation !== "string"
  ) {
    return undefined;
  }
  return {
    connId: obj.connId,
    sessionKey: obj.sessionKey,
    resumeToken: obj.resumeToken,
    generation: obj.generation,
  };
};

/**
 * Cloudflare Durable Object Hibernatable WebSocket adapter for UIVM.
 *
 * Persists minimal `{ connId, sessionKey, resumeToken, generation }` metadata via
 * `socket.serializeAttachment(...)`. On cold wake after hibernation, restores the
 * session via `restoreSession(...)` and automatically emits `@resync` whenever the
 * server generation changed while hibernated so clients cleanly re-establish cuts.
 */
export function createDurableObjectTransportHandler<S = unknown>(
  options: DurableObjectTransportHandlerOptions<S>,
): DurableObjectTransportHandler<S> {
  const codec = options.codec ?? createJsonPacketCodec();
  const maxFrameBytes = Math.max(256, options.maxFrameBytes ?? 1_048_576);
  const maxBufferedBytes =
    options.maxBufferedBytes !== undefined
      ? Math.max(1, options.maxBufferedBytes)
      : undefined;

  const hub = createConnectionHub<S>({
    ...(options.historySize !== undefined ? { historySize: options.historySize } : {}),
    ...(options.maxQueueSize !== undefined ? { maxQueueSize: options.maxQueueSize } : {}),
    ...(maxBufferedBytes !== undefined ? { maxBufferedBytes } : {}),
    maxFrameBytes,
    reconnectLeaseMs: 0,
  });

  const detachServer = options.server?.attachTransport(hub.serverTransport);
  const activeSockets = new Map<HibernatableWebSocketLike, ActiveDoSocket>();
  const disconnected = new WeakSet<HibernatableWebSocketLike>();
  const wakeInFlight = new Map<HibernatableWebSocketLike, Promise<ActiveDoSocket | undefined>>();
  let closed = false;

  const persistAttachment = (
    socket: HibernatableWebSocketLike,
    entry: ActiveDoSocket,
  ) => {
    const attachment: DurableObjectAttachment = {
      connId: entry.handle.getConnId() ?? "",
      sessionKey: entry.sessionKey,
      resumeToken: entry.handle.getResumeToken() ?? "",
      generation: hub.generation,
    };
    try {
      socket.serializeAttachment?.(attachment);
      return true;
    } catch (error) {
      // A connection with stale metadata cannot be recovered reliably on wake.
      webSocketClose(socket);
      entry.peer.close(1011, "Failed to persist session");
      options.onError?.(error, { sessionKey: entry.sessionKey, connId: attachment.connId });
      return false;
    }
  };

  const makePeer = (socket: HibernatableWebSocketLike): ConnectionPeer => ({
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
            `Durable Object WebSocket buffered bytes exceeded maxBufferedBytes (${nextSize} > ${maxBufferedBytes})`,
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
  });

  const accept = (
    socket: HibernatableWebSocketLike,
    accepted: AcceptedConnection<S>,
  ): void => {
    if (closed) {
      try {
        socket.close(1001, "Durable Object handler closed");
      } catch {
        /* ignore */
      }
      return;
    }

    options.state.acceptWebSocket?.(socket);
    const peer = makePeer(socket);
    const handle = hub.attachPeer(peer, accepted);
    const entry: ActiveDoSocket = {
      peer,
      handle,
      sessionKey: accepted.sessionKey,
    };
    activeSockets.set(socket, entry);
    persistAttachment(socket, entry);
  };

  const restoreHibernatedSocket = (
    socket: HibernatableWebSocketLike,
    incomingIsHello: boolean,
  ): Promise<ActiveDoSocket | undefined> => {
    if (closed || disconnected.has(socket)) return Promise.resolve(undefined);
    const existing = activeSockets.get(socket);
    if (existing) return Promise.resolve(existing);

    const inflight = wakeInFlight.get(socket);
    if (inflight) return inflight;

    const task = (async (): Promise<ActiveDoSocket | undefined> => {
      let attachment: DurableObjectAttachment | undefined;
      try {
        attachment = parseAttachment(socket.deserializeAttachment?.());
      } catch (error) {
        webSocketClose(socket);
        makePeer(socket).close(1011, "Failed to read session");
        options.onError?.(error, {});
        return undefined;
      }
      if (!attachment) {
        webSocketClose(socket);
        options.onError?.(new Error("Missing Durable Object WebSocket attachment"), {});
        try {
          socket.close(1008, "Missing session attachment");
        } catch {
          /* ignore */
        }
        return undefined;
      }

      let session: S;
      try {
        session = await options.restoreSession(attachment);
      } catch (error) {
        if (closed || disconnected.has(socket)) return undefined;
        webSocketClose(socket);
        options.onError?.(error, {
          sessionKey: attachment.sessionKey,
          connId: attachment.connId,
        });
        try {
          socket.close(1011, "Failed to restore session");
        } catch {
          /* ignore */
        }
        return undefined;
      }

      if (closed || disconnected.has(socket)) return undefined;

      const peer = makePeer(socket);
      const generationChanged = attachment.generation !== hub.generation;

      // If the woken message is NOT a fresh `hello` (the WebSocket stayed open across DO hibernation),
      // bind the socket directly to the new isolate hub and emit `@resync` so the client re-subscribes.
      const handle = incomingIsHello
        ? hub.attachPeer(peer, { session, sessionKey: attachment.sessionKey })
        : hub.attachPeer(
            peer,
            { session, sessionKey: attachment.sessionKey },
            {
              prebound: {
                ...(attachment.connId ? { connId: attachment.connId } : {}),
                ...(attachment.resumeToken
                  ? { resumeToken: attachment.resumeToken }
                  : {}),
              },
            },
          );

      const entry: ActiveDoSocket = {
        peer,
        handle,
        sessionKey: attachment.sessionKey,
      };
      activeSockets.set(socket, entry);
      if (!persistAttachment(socket, entry)) return undefined;

      if (!incomingIsHello && generationChanged) {
        handle.emitResync();
      }
      return entry;
    })().finally(() => {
      wakeInFlight.delete(socket);
    });

    wakeInFlight.set(socket, task);
    return task;
  };

  const webSocketMessage = async (
    socket: HibernatableWebSocketLike,
    data: string | ArrayBuffer | Uint8Array,
  ): Promise<void> => {
    if (closed || disconnected.has(socket)) return;

    const normalized = normalizeDoData(data);
    if (payloadByteLength(normalized) > maxFrameBytes) {
      const active = activeSockets.get(socket);
      options.onError?.(
        new RangeError(`Inbound WebSocket frame exceeds maxFrameBytes (${maxFrameBytes})`),
        {
          ...(active ? { sessionKey: active.sessionKey } : {}),
          ...(active?.handle.getConnId() !== undefined
            ? { connId: active.handle.getConnId() }
            : {}),
        },
      );
      try {
        socket.close(1009, "Frame too large");
      } catch {
        /* ignore */
      }
      webSocketClose(socket, 1009, "Frame too large");
      return;
    }

    let decoded: unknown;
    try {
      decoded = codec.decode(normalized);
    } catch (error) {
      const active = activeSockets.get(socket);
      options.onError?.(error, {
        ...(active ? { sessionKey: active.sessionKey } : {}),
        ...(active?.handle.getConnId() !== undefined
          ? { connId: active.handle.getConnId() }
          : {}),
      });
      try {
        socket.close(1003, "Invalid protocol frame");
      } catch {
        /* ignore */
      }
      webSocketClose(socket, 1003, "Invalid protocol frame");
      return;
    }

    if (!isClientPacket(decoded as any)) {
      const active = activeSockets.get(socket);
      options.onError?.(new Error("Expected client wire packet"), {
        ...(active ? { sessionKey: active.sessionKey } : {}),
        ...(active?.handle.getConnId() !== undefined
          ? { connId: active.handle.getConnId() }
          : {}),
      });
      try {
        socket.close(1002, "Unexpected packet kind");
      } catch {
        /* ignore */
      }
      webSocketClose(socket, 1002, "Unexpected packet kind");
      return;
    }

    const packet = decoded as any;
    let entry = activeSockets.get(socket);
    if (!entry) {
      entry = await restoreHibernatedSocket(socket, isClientHelloPacket(packet));
      if (!entry || closed || activeSockets.get(socket) !== entry) return;
    }

    entry.handle.receive(packet);
    if (isClientHelloPacket(packet)) {
      persistAttachment(socket, entry);
    }
  };

  const webSocketClose = (
    socket: HibernatableWebSocketLike,
    _code?: number,
    _reason?: string,
  ): void => {
    disconnected.add(socket);
    wakeInFlight.delete(socket);
    const entry = activeSockets.get(socket);
    if (!entry) return;
    activeSockets.delete(socket);
    entry.handle.disconnect();
  };

  const webSocketError = (
    socket: HibernatableWebSocketLike,
    error: unknown,
  ): void => {
    const entry = activeSockets.get(socket);
    webSocketClose(socket);
    options.onError?.(error, {
      ...(entry ? { sessionKey: entry.sessionKey } : {}),
      ...(entry?.handle.getConnId() !== undefined
        ? { connId: entry.handle.getConnId() }
        : {}),
    });
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    const allSockets = new Set<HibernatableWebSocketLike>(activeSockets.keys());
    for (const socket of wakeInFlight.keys()) allSockets.add(socket);
    // Bound peers are already closed by the hub.
    for (const [socket, entry] of activeSockets) {
      if (entry.handle.getConnId()) disconnected.add(socket);
    }
    const stateSockets = options.state.getWebSockets?.();
    if (stateSockets) {
      for (const ws of stateSockets) allSockets.add(ws);
    }
    activeSockets.clear();
    wakeInFlight.clear();
    hub.close();
    for (const ws of allSockets) {
      if (disconnected.has(ws)) continue;
      try {
        ws.close(1001, "Durable Object closing");
      } catch {
        /* ignore */
      }
    }
    try {
      detachServer?.();
    } catch {
      /* ignore */
    }
  };

  return {
    serverTransport: hub.serverTransport,
    generation: hub.generation,
    accept,
    async restoreSockets() {
      if (closed) return;
      await Promise.all((options.state.getWebSockets?.() ?? []).map((socket) =>
        restoreHibernatedSocket(socket, false),
      ));
    },
    webSocketMessage,
    webSocketClose,
    webSocketError,
    close,
  };
}
