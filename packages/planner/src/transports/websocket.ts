import type {
  ClientMessage,
  ServerMessage,
  TransportStatus,
} from "../transport.js";
import { createPostFailureFrame } from "../transport-internal.js";
import {
  createJsonPacketCodec,
  type PacketCodec,
} from "../protocol/codec.js";
import {
  isServerMessagePacket,
  isServerReadyPacket,
  type ClientHelloPacket,
  type ManagedTransport,
  type ResumeCursor,
  type WirePacket,
} from "../protocol/envelope.js";

/** Minimal WebSocket client interface compatible with browsers, Node 22+, Bun, Deno, and test mocks. */
export interface WebSocketLike {
  readonly readyState: number;
  readonly bufferedAmount?: number;
  binaryType?: string;
  send(data: string | ArrayBufferLike | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: any) => void): void;
  removeEventListener(type: string, listener: (event: any) => void): void;
}

export type WebSocketCtorLike = new (
  url: string,
  protocols?: string | string[],
) => WebSocketLike;

export interface WebSocketTransportOptions {
  /** WebSocket endpoint URL (`ws://...` or `wss://...`). */
  readonly url: string;
  /** Wire packet codec (`createJsonPacketCodec()` by default; pass `createBinaryCodec()` for binary frames). */
  readonly codec?: PacketCodec<any>;
  /** Automatically reconnect with exponential backoff on disconnect. Defaults to `true`. */
  readonly autoReconnect?: boolean;
  /** Initial reconnect delay in ms. Defaults to `250`. */
  readonly reconnectDelayMs?: number;
  /** Maximum reconnect delay in ms. Defaults to `30_000`. */
  readonly maxReconnectDelayMs?: number;
  /** Optional WebSocket subprotocols. */
  readonly protocols?: string | readonly string[];
  /** Limit bufferedAmount (zero when unavailable) plus the encoded size of the next packet. */
  readonly maxBufferedBytes?: number;
  /** Custom WebSocket constructor (defaults to `globalThis.WebSocket`). */
  readonly webSocketCtor?: WebSocketCtorLike;
  /** Optional error callback for socket, send, decode, or protocol errors. */
  readonly onError?: (
    error: unknown,
    kind: "socket" | "send" | "decode" | "protocol",
  ) => void;
}

const WS_OPEN = 1;

const maxWm = (cur: bigint | undefined, next: bigint): bigint =>
  cur === undefined || next > cur ? next : cur;

const unrefTimer = (timer: unknown): void => {
  (timer as { unref?: () => void } | undefined)?.unref?.();
};

const normalizeSocketPayload = (data: unknown): string | Uint8Array | undefined => {
  if (typeof data === "string") return data;
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return undefined;
};

/**
 * Native WebSocket client `ManagedTransport` supporting both JSON text and `SchemaBinary`
 * binary codecs, `hello`/`ready` session resume with cursor tracking, outbound buffering,
 * `bufferedAmount` backpressure monitoring, and clean composition inside `@doeixd/uivm/pipeline`.
 */
export function createWebSocketTransport(
  options: WebSocketTransportOptions,
): ManagedTransport {
  const codec = options.codec ?? createJsonPacketCodec();
  const autoReconnect = options.autoReconnect ?? true;
  const baseDelay = Math.max(10, options.reconnectDelayMs ?? 250);
  const maxDelay = Math.max(baseDelay, options.maxReconnectDelayMs ?? 30_000);
  const maxBufferedBytes =
    options.maxBufferedBytes !== undefined
      ? Math.max(1, options.maxBufferedBytes)
      : undefined;
  const WebSocketImpl =
    options.webSocketCtor ??
    (globalThis.WebSocket as unknown as WebSocketCtorLike | undefined);

  const listeners = new Set<(message: ServerMessage) => void>();
  const statusListeners = new Set<(status: TransportStatus) => void>();
  const pendingQueue: ClientMessage[] = [];

  let status: TransportStatus = "idle";
  let lastWatermark: bigint | undefined;
  let resumeToken: string | undefined;
  let generation: string | undefined;
  let cursor: ResumeCursor | undefined;
  let socket: WebSocketLike | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  let closed = false;

  const notifyMessage = (message: ServerMessage) => {
    for (const listener of [...listeners]) {
      listener(message);
    }
  };

  const setStatus = (next: TransportStatus) => {
    if (status === next) return;
    status = next;
    for (const listener of [...statusListeners]) {
      listener(next);
    }
  };

  const failPendingMessage = (message: ClientMessage, error: unknown) => {
    if (closed) return;
    options.onError?.(error, "send");
    const frameMsg = createPostFailureFrame(message, error, lastWatermark ?? 0n);
    if (frameMsg) notifyMessage(frameMsg);
  };

  const failQueuedMessages = (error: unknown) => {
    if (pendingQueue.length === 0) return;
    const queued = pendingQueue.splice(0);
    for (const msg of queued) {
      const frameMsg = createPostFailureFrame(msg, error, lastWatermark ?? 0n);
      if (frameMsg) notifyMessage(frameMsg);
    }
  };

  const clearReconnectTimer = () => {
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
  };

  const detachSocket = (target: WebSocketLike | undefined, closeIt: boolean) => {
    if (!target) return;
    if (socket === target) socket = undefined;
    try {
      target.removeEventListener("open", onOpen);
      target.removeEventListener("message", onMessage);
      target.removeEventListener("close", onClose);
      target.removeEventListener("error", onError);
    } catch {
      /* ignore */
    }
    if (closeIt) {
      try {
        target.close(1000, "Client closing");
      } catch {
        /* ignore */
      }
    }
  };

  const sendPacketRaw = (ws: WebSocketLike, packet: WirePacket) => {
    const encoded = codec.encode(packet);
    if (maxBufferedBytes !== undefined) {
      const bytes = typeof encoded === "string"
        ? new TextEncoder().encode(encoded).byteLength
        : encoded.byteLength;
      if ((ws.bufferedAmount ?? 0) + bytes > maxBufferedBytes) {
        throw new RangeError(`WebSocket send would exceed maxBufferedBytes (${maxBufferedBytes})`);
      }
    }
    ws.send(encoded);
  };

  const sendClientMessageNow = (ws: WebSocketLike, message: ClientMessage) => {
    try {
      sendPacketRaw(ws, { kind: "message", message });
    } catch (error) {
      failPendingMessage(message, error);
    }
  };

  const handleDecodedPacket = (ws: WebSocketLike, packet: WirePacket) => {
    if (closed || ws !== socket) return;

    if (isServerReadyPacket(packet)) {
      resumeToken = packet.resumeToken;
      generation = packet.generation;
      if (!packet.resumed) {
        cursor = { generation: packet.generation, sequence: 0 };
      } else if (cursor) {
        cursor = { generation: packet.generation, sequence: cursor.sequence };
      } else {
        cursor = { generation: packet.generation, sequence: 0 };
      }
      attempt = 0;
      while (!closed && socket === ws && ws.readyState === WS_OPEN && pendingQueue.length) {
        sendClientMessageNow(ws, pendingQueue.shift()!);
      }
      if (!closed && socket === ws && ws.readyState === WS_OPEN) setStatus("open");
      return;
    }

    if (isServerMessagePacket(packet)) {
      // Advance cursor & lastWatermark ONLY after successful decode!
      if (packet.sequence !== undefined && generation !== undefined) {
        cursor = { generation, sequence: packet.sequence };
      }
      lastWatermark = maxWm(lastWatermark, packet.message.frame.watermark);
      notifyMessage(packet.message);
      return;
    }

    options.onError?.(
      new Error(`Unexpected packet kind received by WebSocket client: ${packet.kind}`),
      "protocol",
    );
  };

  const onOpen = (event?: { target?: unknown }) => {
    const ws = (event?.target as WebSocketLike | undefined) ?? socket;
    if (closed || !ws || ws !== socket) return;
    const hello: ClientHelloPacket = {
      kind: "hello",
      version: 1,
      ...(resumeToken !== undefined ? { resumeToken } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
    };
    try {
      sendPacketRaw(ws, hello);
    } catch (error) {
      options.onError?.(error, "send");
      detachSocket(ws, true);
      if (autoReconnect) {
        scheduleReconnect();
      } else {
        setStatus("error");
        failQueuedMessages(error);
      }
    }
  };

  // Preserve the synchronous path until a Blob needs asynchronous decoding.
  const decoding = new WeakMap<WebSocketLike, Promise<void>>();
  const onMessage = (event: { data?: unknown; target?: unknown }) => {
    const ws = (event?.target as WebSocketLike | undefined) ?? socket;
    if (closed || !ws || ws !== socket) return;
    const raw = event.data;
    const prior = decoding.get(ws);
    if (prior || (typeof Blob !== "undefined" && raw instanceof Blob)) {
      const task = (prior ?? Promise.resolve()).then(async () => {
        if (closed || ws !== socket) return;
        const data = typeof Blob !== "undefined" && raw instanceof Blob
          ? (codec.name === "json" ? await raw.text() : await raw.arrayBuffer()) : raw;
        if (!closed && ws === socket) decodeIncoming(ws, data);
      }).catch((error) => options.onError?.(error, "decode")).finally(() => {
        if (decoding.get(ws) === task) decoding.delete(ws);
      });
      decoding.set(ws, task);
      return;
    }
    decodeIncoming(ws, raw);
  };

  const decodeIncoming = (ws: WebSocketLike, raw: unknown) => {
    const normalized = normalizeSocketPayload(raw);
    if (normalized === undefined) {
      options.onError?.(new Error("Unsupported WebSocket message payload"), "decode");
      return;
    }

    let packet: WirePacket;
    try {
      packet = codec.decode(normalized);
    } catch (error) {
      options.onError?.(error, "decode");
      return;
    }
    handleDecodedPacket(ws, packet);
  };

  const scheduleReconnect = () => {
    if (closed || !autoReconnect) return;
    clearReconnectTimer();
    const delay = Math.min(maxDelay, baseDelay * Math.pow(2, attempt));
    attempt += 1;
    setStatus("reconnecting");
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      if (!closed) connect();
    }, delay);
    unrefTimer(reconnectTimer);
  };

  const onClose = (event?: { target?: unknown; code?: number; reason?: string }) => {
    const ws = (event?.target as WebSocketLike | undefined) ?? socket;
    if (closed || !ws || ws !== socket) return;
    detachSocket(ws, false);
    if (autoReconnect) {
      scheduleReconnect();
    } else {
      setStatus("closed");
      failQueuedMessages(
        new Error(
          `WebSocket closed before send completed (${event?.code ?? 1006}${event?.reason ? `: ${event.reason}` : ""})`,
        ),
      );
    }
  };

  const onError = (event: unknown) => {
    const target = (event as { target?: unknown } | undefined)?.target as
      | WebSocketLike
      | undefined;
    if (closed || (target !== undefined && target !== socket)) return;
    options.onError?.(event, "socket");
  };

  const connect = () => {
    if (closed) return;
    if (!WebSocketImpl) {
      const err = new Error("WebSocket constructor unavailable");
      setStatus("error");
      options.onError?.(err, "socket");
      failQueuedMessages(err);
      return;
    }
    detachSocket(socket, true);
    setStatus(attempt > 0 ? "reconnecting" : "connecting");

    let next: WebSocketLike;
    try {
      const protocols =
        options.protocols === undefined
          ? undefined
          : typeof options.protocols === "string"
            ? options.protocols
            : [...options.protocols];
      next =
        protocols !== undefined
          ? new WebSocketImpl(options.url, protocols)
          : new WebSocketImpl(options.url);
    } catch (error) {
      options.onError?.(error, "socket");
      if (autoReconnect) {
        scheduleReconnect();
      } else {
        setStatus("error");
        failQueuedMessages(error);
      }
      return;
    }

    try {
      next.binaryType = "arraybuffer";
    } catch {
      /* ignore read-only binaryType on custom mocks */
    }

    socket = next;
    next.addEventListener("open", onOpen);
    next.addEventListener("message", onMessage);
    next.addEventListener("close", onClose);
    next.addEventListener("error", onError);

    if (next.readyState === WS_OPEN) {
      onOpen({ target: next });
    }
  };

  connect();

  return {
    send(message) {
      const clientMsg = message as ClientMessage;
      if (closed) {
        failPendingMessage(clientMsg, new Error("WebSocket transport is closed"));
        return;
      }
      if (status !== "open" || !socket || socket.readyState !== WS_OPEN) {
        if (!autoReconnect && (status === "closed" || status === "error")) {
          failPendingMessage(
            clientMsg,
            new Error(`WebSocket transport is ${status}`),
          );
          return;
        }
        pendingQueue.push(clientMsg);
        return;
      }
      sendClientMessageNow(socket, clientMsg);
    },
    onMessage(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onStatusChange(listener) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    reconnect() {
      if (closed) return;
      clearReconnectTimer();
      attempt = 0;
      connect();
    },
    close() {
      if (closed) return;
      closed = true;
      clearReconnectTimer();
      failQueuedMessages(new Error("WebSocket closed before send completed"));
      detachSocket(socket, true);
      listeners.clear();
      setStatus("closed");
      statusListeners.clear();
    },
    get status() {
      return status;
    },
    get lastWatermark() {
      return lastWatermark;
    },
  };
}
