import { decodeDeltaFrame, parseDeltaFrame, stringifyDeltaFrame, type DeltaFrame } from "@doeixd/uivm-core";

/** Client -> server wire messages. */
export type ClientMessage =
  | {
      readonly type: "subscribe";
      readonly cutId: string;
      readonly view: string;
      readonly params: Record<string, readonly unknown[]>;
    }
  | {
      readonly type: "updateParams";
      readonly cutId: string;
      readonly params: Record<string, readonly unknown[]>;
    }
  | { readonly type: "unsubscribe"; readonly cutId: string }
  | {
      readonly type: "mutate";
      readonly clientSeq: number;
      readonly table: string;
      readonly op: "insert" | "update" | "delete";
      readonly key: string;
      readonly row?: unknown;
    };

/** Server -> client wire messages. Cut frames and @ack frames share DeltaFrame. */
export type ServerMessage = {
  readonly type: "frame";
  readonly frame: DeltaFrame;
};

export type TransportStatus =
  | "idle"
  | "connecting"
  | "open"
  | "reconnecting"
  | "closed"
  | "error";

export interface Transport {
  send(message: ClientMessage | ServerMessage): void;
  onMessage(listener: (message: any) => void): () => void;
  readonly status?: TransportStatus;
  readonly lastWatermark?: bigint;
}

export interface InMemoryTransport {
  readonly client: Transport;
  readonly server: Transport;
  /** Resolves once both mailboxes have drained. */
  idle(): Promise<void>;
}

function createEndpoint(): Transport & {
  deliver(message: any): void;
  pendingCount(): number;
} {
  const listeners = new Set<(message: any) => void>();
  let inbox: any[] = [];
  let scheduled = false;

  const flush = () => {
    scheduled = false;
    const batch = inbox;
    inbox = [];
    for (const message of batch) {
      for (const listener of [...listeners]) listener(message);
    }
    if (inbox.length && !scheduled) {
      scheduled = true;
      queueMicrotask(flush);
    }
  };

  return {
    send(message) {
      // Messages cross the wire asynchronously, so optimistic writes are
      // observable before server confirmation arrives.
      inbox.push(message);
      if (!scheduled) {
        scheduled = true;
        queueMicrotask(flush);
      }
    },
    onMessage(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    deliver(message) {
      // Used by the in-memory pair: deliver asynchronously via the mailbox.
      inbox.push(message);
      if (!scheduled) {
        scheduled = true;
        queueMicrotask(flush);
      }
    },
    pendingCount: () => inbox.length + (scheduled ? 1 : 0),
  };
}

export function createInMemoryTransport(): InMemoryTransport {
  const clientEnd = createEndpoint();
  const serverEnd = createEndpoint();
  let clientWatermark: bigint | undefined;
  let serverWatermark: bigint | undefined;

  const noteWatermark = (message: unknown, set: (value: bigint) => void) => {
    if (isFrameMessage(message)) set(message.frame.watermark);
  };

  const client: Transport = {
    send(message) {
      serverEnd.deliver(message);
    },
    onMessage(listener) {
      const unsub = clientEnd.onMessage((message) => {
        noteWatermark(message, (value) => {
          clientWatermark = value;
        });
        listener(message);
      });
      return unsub;
    },
    get status(): TransportStatus {
      return "open";
    },
    get lastWatermark() {
      return clientWatermark;
    },
  };
  const server: Transport = {
    send(message) {
      clientEnd.deliver(message);
    },
    onMessage(listener) {
      const unsub = serverEnd.onMessage((message) => {
        noteWatermark(message, (value) => {
          serverWatermark = value;
        });
        listener(message);
      });
      return unsub;
    },
    get status(): TransportStatus {
      return "open";
    },
    get lastWatermark() {
      return serverWatermark;
    },
  };

  return {
    client,
    server,
    async idle() {
      const drained = () => clientEnd.pendingCount() === 0 && serverEnd.pendingCount() === 0;
      const drainMicrotasks = async () => {
        for (let i = 0; i < 40; i++) {
          await Promise.resolve();
          if (drained()) break;
        }
      };
      await drainMicrotasks();
      for (let round = 0; round < 20 && !drained(); round++) {
        await new Promise((r) => setTimeout(r, 0));
        await drainMicrotasks();
      }
      // Give async optimistic transaction handlers a macrotask to settle (they
      // finalize on a timer inside TanStack DB after the ack resolves).
      await new Promise((r) => setTimeout(r, 0));
      await drainMicrotasks();
      await new Promise((r) => setTimeout(r, 0));
      await drainMicrotasks();
    },
  };
}

export interface SocketCodec {
  encode(value: unknown): string;
  decode(value: string): unknown;
}

const defaultSocketCodec: SocketCodec = {
  encode(value) {
    if (isFrameMessage(value)) {
      return `{"type":"frame","frame":${stringifyDeltaFrame(value.frame)}}`;
    }
    return JSON.stringify(value);
  },
  decode(value) {
    const parsed: unknown = JSON.parse(value);
    if (isFrameMessage(parsed)) {
      const rawFrame = (parsed as { frame: unknown }).frame;
      return {
        type: "frame",
        frame: typeof rawFrame === "string" ? parseDeltaFrame(rawFrame) : decodeDeltaFrame(rawFrame),
      } satisfies ServerMessage;
    }
    return parsed;
  },
};

function isFrameMessage(value: unknown): value is ServerMessage {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as { type?: unknown; frame?: unknown };
  return (
    candidate.type === "frame" &&
    candidate.frame !== null &&
    (typeof candidate.frame === "object" || typeof candidate.frame === "string")
  );
}

export interface SocketLike {
  send(data: string): void;
  addEventListener(type: string, listener: (event: any) => void): void;
  removeEventListener(type: string, listener: (event: any) => void): void;
  readyState?: number;
}

/** WebSocket/SSE adapter seam: swap codec at the edge if needed. */
export function createTransportFromSocket(
  socket: SocketLike,
  codec: SocketCodec = defaultSocketCodec,
): Transport {
  const listeners = new Set<(message: any) => void>();
  let status: TransportStatus =
    socket.readyState === 0
      ? "connecting"
      : socket.readyState === 2 || socket.readyState === 3
        ? "closed"
        : "open";
  let lastWatermark: bigint | undefined;
  let messageAttached = false;

  const onMessage = (event: { data: string }) => {
    let decoded: unknown;
    try {
      decoded = codec.decode(event.data);
    } catch {
      status = "error";
      return;
    }
    if (isFrameMessage(decoded)) {
      const watermark = decoded.frame.watermark;
      if (lastWatermark === undefined || watermark > lastWatermark) {
        lastWatermark = watermark;
      }
    }
    for (const listener of [...listeners]) listener(decoded);
  };
  const onOpen = () => {
    status = "open";
  };
  const onClose = () => {
    status = "closed";
  };
  const onError = () => {
    status = "error";
  };

  const attachMessageListener = () => {
    if (messageAttached) return;
    messageAttached = true;
    socket.addEventListener("message", onMessage);
  };
  const detachMessageListener = () => {
    if (!messageAttached) return;
    messageAttached = false;
    try {
      socket.removeEventListener("message", onMessage);
    } catch {
      /* ignore */
    }
  };

  attachMessageListener();
  try {
    socket.addEventListener("open", onOpen);
    socket.addEventListener("close", onClose);
    socket.addEventListener("error", onError);
  } catch {
    /* ignore optional socket event types */
  }

  return {
    send(message) {
      try {
        socket.send(codec.encode(message));
      } catch (error) {
        status = "error";
        throw error;
      }
    },
    onMessage(listener) {
      listeners.add(listener);
      attachMessageListener();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) detachMessageListener();
      };
    },
    get status() {
      return status;
    },
    get lastWatermark() {
      return lastWatermark;
    },
  };
}

// ---------------------------------------------------------------------------
// Server-Sent Events + control POST handler (Web Standard Request -> Response)
// ---------------------------------------------------------------------------

export interface SseTransportHandlerOptions {
  readonly maxQueueSize?: number;
  readonly heartbeatMs?: number;
  readonly codec?: SocketCodec;
}

export interface SseTransportHandler {
  /** Pass this server-side Transport to createServer({ transport: handler.serverTransport, ... }). */
  readonly serverTransport: Transport;
  GET(request: Request): Response;
  POST(request: Request): Response | Promise<Response>;
  handle(request: Request): Response | Promise<Response>;
  close(): void;
}

interface SseConnection {
  readonly enqueue: (encoded: string, eventId?: string) => void;
  readonly heartbeat: () => void;
  readonly close: () => void;
}

export function createSseTransportHandler(
  options: SseTransportHandlerOptions = {},
): SseTransportHandler {
  const codec = options.codec ?? defaultSocketCodec;
  const maxQueueSize = Math.max(1, options.maxQueueSize ?? 1000);
  const heartbeatMs = options.heartbeatMs ?? 30_000;
  const encoder = new TextEncoder();

  const listeners = new Set<(message: unknown) => void>();
  const connections = new Set<SseConnection>();
  const pendingInbound: unknown[] = [];
  const backlog: Array<{ encoded: string; eventId?: string }> = [];
  let closed = false;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

  const ensureHeartbeat = () => {
    if (heartbeatTimer || heartbeatMs <= 0) return;
    heartbeatTimer = setInterval(() => {
      for (const connection of [...connections]) connection.heartbeat();
    }, heartbeatMs);
    (heartbeatTimer as { unref?: () => void }).unref?.();
  };

  const maybeStopHeartbeat = () => {
    if (connections.size === 0 && heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  };

  const deliverInbound = (message: unknown) => {
    if (listeners.size === 0) {
      if (pendingInbound.length >= maxQueueSize) pendingInbound.shift();
      pendingInbound.push(message);
      return;
    }
    for (const listener of [...listeners]) listener(message);
  };

  let serverWatermark: bigint | undefined;

  const serverTransport: Transport = {
    send(message) {
      if (closed) return;
      let eventId: string | undefined;
      if (isFrameMessage(message)) {
        const watermark = message.frame.watermark;
        eventId = watermark.toString();
        if (serverWatermark === undefined || watermark > serverWatermark) {
          serverWatermark = watermark;
        }
      }
      const encoded = codec.encode(message);
      if (connections.size === 0) {
        if (backlog.length >= maxQueueSize) backlog.shift();
        backlog.push({ encoded, ...(eventId !== undefined ? { eventId } : {}) });
        return;
      }
      for (const connection of [...connections]) connection.enqueue(encoded, eventId);
    },
    onMessage(listener) {
      listeners.add(listener);
      if (pendingInbound.length > 0) {
        const pending = pendingInbound.splice(0);
        for (const message of pending) listener(message);
      }
      return () => listeners.delete(listener);
    },
    get status(): TransportStatus {
      return closed ? "closed" : "open";
    },
    get lastWatermark() {
      return serverWatermark;
    },
  };

  const createConnection = (): { response: Response; connection: SseConnection } => {
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let connectionClosed = false;
    const queue: string[] = [];

    const closeConnection = () => {
      if (connectionClosed) return;
      connectionClosed = true;
      queue.length = 0;
      connections.delete(connection);
      try {
        controller?.close();
      } catch {
        /* ignore */
      }
      maybeStopHeartbeat();
    };

    const pump = () => {
      if (connectionClosed || !controller) return;
      while (queue.length > 0 && (controller.desiredSize ?? 1) > 0) {
        const item = queue.shift()!;
        try {
          controller.enqueue(encoder.encode(item));
        } catch {
          closeConnection();
          return;
        }
      }
    };

    const connection: SseConnection = {
      enqueue(encoded, eventId) {
        if (connectionClosed) return;
        if (queue.length >= maxQueueSize) {
          closeConnection();
          return;
        }
        const idLine = eventId !== undefined ? `id: ${eventId}\n` : "";
        queue.push(`${idLine}data: ${encoded.replace(/\r?\n/g, "\ndata: ")}\n\n`);
        pump();
      },
      heartbeat() {
        if (connectionClosed) return;
        if (queue.length >= maxQueueSize) {
          closeConnection();
          return;
        }
        queue.push(": heartbeat\n\n");
        pump();
      },
      close: closeConnection,
    };

    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        connections.add(connection);
        ensureHeartbeat();
        if (backlog.length > 0) {
          const pending = backlog.splice(0);
          for (const item of pending) connection.enqueue(item.encoded, item.eventId);
        }
        pump();
      },
      pull() {
        pump();
      },
      cancel() {
        closeConnection();
      },
    });

    const response = new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      },
    });
    return { response, connection };
  };

  const handleGet = (_request: Request): Response => {
    if (closed) return new Response("closed", { status: 503 });
    return createConnection().response;
  };

  const handlePost = async (request: Request): Promise<Response> => {
    if (closed) return new Response("closed", { status: 503 });
    try {
      const text = await request.text();
      const decoded = codec.decode(text);
      if (Array.isArray(decoded)) {
        for (const message of decoded) deliverInbound(message);
      } else {
        deliverInbound(decoded);
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    } catch (error) {
      return new Response(
        JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }),
        {
          status: 400,
          headers: { "content-type": "application/json" },
        },
      );
    }
  };

  const handle = (request: Request): Response | Promise<Response> => {
    if (request.method === "GET") return handleGet(request);
    if (request.method === "POST") return handlePost(request);
    return new Response("method not allowed", {
      status: 405,
      headers: { allow: "GET, POST" },
    });
  };

  return {
    serverTransport,
    GET: handleGet,
    POST: handlePost,
    handle,
    close() {
      if (closed) return;
      closed = true;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
      }
      for (const connection of [...connections]) connection.close();
      connections.clear();
      listeners.clear();
      pendingInbound.length = 0;
      backlog.length = 0;
    },
  };
}

export { defaultSocketCodec };
