import type {
  ClientMessage,
  ServerMessage,
  TransportStatus,
} from "../transport.js";
import { createPostFailureFrame } from "../transport-internal.js";
import {
  createStructuredPacketCodec,
  type PacketCodec,
  type StructuredPacketCodec,
} from "../protocol/codec.js";
import {
  isServerMessagePacket,
  isServerReadyPacket,
  type ClientHelloPacket,
  type ManagedTransport,
  type ResumeCursor,
  type WirePacket,
} from "../protocol/envelope.js";

/** Transport-level MessagePort control envelope (outside `WirePacket`). */
export interface MessagePortControlSignal {
  readonly __uivmPortControl: "close" | "ping" | "pong";
}

export const isMessagePortControlSignal = (
  value: unknown,
): value is MessagePortControlSignal =>
  value !== null &&
  typeof value === "object" &&
  "__uivmPortControl" in value &&
  ((value as { __uivmPortControl?: unknown }).__uivmPortControl === "close" ||
    (value as { __uivmPortControl?: unknown }).__uivmPortControl === "ping" ||
    (value as { __uivmPortControl?: unknown }).__uivmPortControl === "pong");

export type MessagePortCodec = PacketCodec<any> | StructuredPacketCodec;

/**
 * Minimal MessagePort-compatible interface working with browser `MessagePort`,
 * `Worker`, `SharedWorker.port`, and Node `MessageChannel` / `worker_threads`.
 */
export interface MessagePortLike {
  postMessage(message: unknown): void;
  start?(): void;
  close?(): void;
  addEventListener?(type: string, listener: (event: any) => void): void;
  removeEventListener?(type: string, listener: (event: any) => void): void;
  on?(type: string, listener: (...args: any[]) => void): void;
  off?(type: string, listener: (...args: any[]) => void): void;
  removeListener?(type: string, listener: (...args: any[]) => void): void;
}

export interface MessagePortTransportOptions {
  /** Wire codec (defaults to `createStructuredPacketCodec()`, avoiding direct structured clone of Effect instances). */
  readonly codec?: MessagePortCodec;
  /** Whether calling `transport.close()` also calls `port.close?.()`. Defaults to `true`. */
  readonly closePort?: boolean;
  /** Optional heartbeat ping interval in ms to detect silent worker termination. Disabled by default (`0`). */
  readonly heartbeatMs?: number;
  /** Optional error callback for port, send, or decode errors. */
  readonly onError?: (
    error: unknown,
    kind: "port" | "send" | "decode" | "protocol",
  ) => void;
}

const maxWm = (cur: bigint | undefined, next: bigint): bigint =>
  cur === undefined || next > cur ? next : cur;

const unrefTimer = (timer: unknown): void => {
  (timer as { unref?: () => void } | undefined)?.unref?.();
};

const extractPortData = (eventOrData: unknown): unknown =>
  eventOrData !== null &&
  typeof eventOrData === "object" &&
  "data" in eventOrData &&
  // Distinguish DOM MessageEvent from a plain data payload that happens to have a `data` key
  ("type" in eventOrData || "ports" in eventOrData || "origin" in eventOrData)
    ? (eventOrData as { data: unknown }).data
    : eventOrData;

/**
 * Client `ManagedTransport` over a `MessagePort`, `Worker`, `SharedWorker.port`,
 * or Node `MessageChannel` port. Defaults to `createStructuredPacketCodec()`,
 * queues outbound messages until `ready`, and sends an explicit disconnect
 * notification on `close()`.
 */
export function fromMessagePort(
  port: MessagePortLike,
  options: MessagePortTransportOptions = {},
): ManagedTransport {
  const codec = options.codec ?? createStructuredPacketCodec();
  const closePort = options.closePort ?? true;
  const heartbeatMs = Math.max(0, options.heartbeatMs ?? 0);

  const listeners = new Set<(message: ServerMessage) => void>();
  const statusListeners = new Set<(status: TransportStatus) => void>();
  const pendingQueue: ClientMessage[] = [];

  let status: TransportStatus = "connecting";
  let lastWatermark: bigint | undefined;
  let resumeToken: string | undefined;
  let generation: string | undefined;
  let cursor: ResumeCursor | undefined;
  let closed = false;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let missedPongs = 0;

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

  const stopHeartbeat = () => {
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  };

  const failMessage = (message: ClientMessage, error: unknown) => {
    if (closed) return;
    options.onError?.(error, "send");
    const frameMsg = createPostFailureFrame(message, error, lastWatermark ?? 0n);
    if (frameMsg) notifyMessage(frameMsg);
  };

  const postPacket = (packet: WirePacket) => {
    const encoded = codec.encode(packet);
    port.postMessage(encoded);
  };

  let handshake = 0;
  const sendHello = () => {
    handshake++;
    const hello: ClientHelloPacket = {
      kind: "hello",
      version: 1,
      ...(resumeToken !== undefined ? { resumeToken } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
    };
    try {
      postPacket(hello);
    } catch (error) {
      options.onError?.(error, "send");
      const pending = pendingQueue.splice(0);
      setStatus("error");
      for (const msg of pending) failMessage(msg, error);
    }
  };

  const useEventTarget =
    typeof port.addEventListener === "function" &&
    typeof port.removeEventListener === "function";

  const teardownListeners = () => {
    try {
      if (useEventTarget) {
        port.removeEventListener!("message", onMessage);
        port.removeEventListener!("messageerror", onMessageError);
        port.removeEventListener!("close", onRemoteClose);
      } else if (typeof port.off === "function") {
        port.off("message", onMessage);
        port.off("messageerror", onMessageError);
        port.off("close", onRemoteClose);
      } else if (typeof port.removeListener === "function") {
        port.removeListener("message", onMessage);
        port.removeListener("messageerror", onMessageError);
        port.removeListener("close", onRemoteClose);
      }
    } catch {
      /* ignore */
    }
  };

  const handleRemoteDisconnect = () => {
    if (closed) return;
    closed = true;
    stopHeartbeat();
    teardownListeners();
    if (closePort) {
      try { port.close?.(); } catch (error) { options.onError?.(error, "port"); }
    }
    const pending = pendingQueue.splice(0);
    const err = new Error("MessagePort closed by remote peer");
    for (const msg of pending) {
      const frameMsg = createPostFailureFrame(msg, err, lastWatermark ?? 0n);
      if (frameMsg) notifyMessage(frameMsg);
    }
    listeners.clear();
    setStatus("closed");
    statusListeners.clear();
  };

  const onMessage = (eventOrData: unknown) => {
    if (closed) return;
    const raw = extractPortData(eventOrData);

    if (isMessagePortControlSignal(raw)) {
      if (raw.__uivmPortControl === "close") {
        handleRemoteDisconnect();
      } else if (raw.__uivmPortControl === "pong") {
        missedPongs = 0;
      } else if (raw.__uivmPortControl === "ping") {
        try {
          port.postMessage({ __uivmPortControl: "pong" } satisfies MessagePortControlSignal);
        } catch {
          /* ignore */
        }
      }
      return;
    }

    let packet: WirePacket;
    try {
      packet = codec.decode(raw);
    } catch (error) {
      options.onError?.(error, "decode");
      return;
    }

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
      const attempt = handshake;
      while (!closed && attempt === handshake && pendingQueue.length) {
        const message = pendingQueue.shift()!;
        try {
          postPacket({ kind: "message", message });
        } catch (error) {
          failMessage(message, error);
        }
      }
      if (!closed && attempt === handshake) setStatus("open");
      return;
    }

    if (isServerMessagePacket(packet)) {
      if (packet.sequence !== undefined && generation !== undefined) {
        cursor = { generation, sequence: packet.sequence };
      }
      lastWatermark = maxWm(lastWatermark, packet.message.frame.watermark);
      notifyMessage(packet.message);
      return;
    }

    options.onError?.(
      new Error(`Unexpected packet kind received on MessagePort: ${packet.kind}`),
      "protocol",
    );
  };

  const onMessageError = (event: unknown) => {
    options.onError?.(event, "port");
  };

  const onRemoteClose = () => {
    handleRemoteDisconnect();
  };

  if (useEventTarget) {
    port.addEventListener!("message", onMessage);
    port.addEventListener!("messageerror", onMessageError);
    port.addEventListener!("close", onRemoteClose);
  } else if (typeof port.on === "function") {
    port.on("message", onMessage);
    port.on("messageerror", onMessageError);
    port.on("close", onRemoteClose);
  }

  try {
    port.start?.();
  } catch {
    /* ignore */
  }

  if (heartbeatMs > 0) {
    heartbeatTimer = setInterval(() => {
      if (closed) return;
      if (missedPongs >= 2) {
        handleRemoteDisconnect();
        return;
      }
      missedPongs += 1;
      try {
        port.postMessage({ __uivmPortControl: "ping" } satisfies MessagePortControlSignal);
      } catch (error) {
        options.onError?.(error, "port");
        handleRemoteDisconnect();
      }
    }, heartbeatMs);
    unrefTimer(heartbeatTimer);
  }

  sendHello();

  return {
    send(message) {
      const clientMsg = message as ClientMessage;
      if (closed) {
        failMessage(clientMsg, new Error("MessagePort transport is closed"));
        return;
      }
      if (status === "error") {
        failMessage(clientMsg, new Error("MessagePort handshake failed"));
        return;
      }
      if (status !== "open") {
        pendingQueue.push(clientMsg);
        return;
      }
      try {
        postPacket({ kind: "message", message: clientMsg });
      } catch (error) {
        failMessage(clientMsg, error);
      }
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
      setStatus("reconnecting");
      sendHello();
    },
    close() {
      if (closed) return;
      closed = true;
      stopHeartbeat();
      for (const msg of pendingQueue.splice(0)) {
        const frame = createPostFailureFrame(msg, new Error("MessagePort closed before ready"), lastWatermark ?? 0n);
        if (frame) notifyMessage(frame);
      }
      teardownListeners();
      // Send explicit disconnect notification so SharedWorker / Worker servers clean up immediately.
      try {
        port.postMessage({
          __uivmPortControl: "close",
        } satisfies MessagePortControlSignal);
      } catch {
        /* ignore if port already closed */
      }
      if (closePort) {
        try {
          port.close?.();
        } catch {
          /* ignore */
        }
      }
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
