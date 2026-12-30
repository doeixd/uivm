import {
  decodeDeltaFrame,
  parseDeltaFrame,
  stringifyDeltaFrame,
  type DeltaFrame,
  type Priority,
} from "@doeixd/uivm-core";

export type { Priority };

export interface BatchMutationOp {
  readonly table: string;
  readonly op: "insert" | "update" | "delete";
  readonly key: string;
  readonly row?: unknown;
  readonly baseVersion?: string | number;
  readonly baseClientSeq?: number;
}

/** Client -> server wire messages. */
export type ClientMessage =
  | {
      readonly type: "subscribe";
      readonly cutId: string;
      readonly view: string;
      readonly params: Record<string, readonly unknown[]>;
      readonly paramEpoch?: number;
      readonly planFingerprint?: string;
      readonly priority?: Priority;
      readonly window?: {
        readonly requestId: number;
        readonly limit: number;
      };
    }
  | {
      readonly type: "updateParams";
      readonly cutId: string;
      readonly params: Record<string, readonly unknown[]>;
      readonly paramEpoch?: number;
      readonly limit?: number;
    }
  | {
      readonly type: "setLimit";
      readonly cutId: string;
      readonly limit: number;
      readonly paramEpoch?: number;
      readonly requestId?: number;
      readonly priority?: Priority;
    }
  | {
      readonly type: "setPriority";
      readonly cutId: string;
      readonly paramEpoch?: number;
      readonly priority: Priority;
    }
  | { readonly type: "unsubscribe"; readonly cutId: string }
  | {
      readonly type: "presence";
      readonly room: string;
      readonly peerId: string;
      readonly op: "join" | "update" | "leave";
      readonly data?: Record<string, unknown>;
    }
  | {
      readonly type: "resync";
      readonly lastWatermark: string;
    }
  | {
      readonly type: "mutate";
      readonly clientSeq: number;
      readonly clientId?: string;
      readonly table: string;
      readonly op: "insert" | "update" | "delete";
      readonly key: string;
      readonly row?: unknown;
      readonly baseVersion?: string | number;
      readonly baseClientSeq?: number;
    }
  | {
      readonly type: "mutateBatch";
      readonly clientSeq: number;
      readonly clientId?: string;
      readonly ops: readonly BatchMutationOp[];
    }
  | {
      readonly type: "action";
      readonly clientSeq: number;
      readonly clientId?: string;
      readonly action: string;
      readonly input: unknown;
      readonly idempotent?: boolean;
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

  const enqueue = (message: any) => {
    inbox.push(message);
    if (!scheduled) {
      scheduled = true;
      queueMicrotask(flush);
    }
  };

  return {
    send: enqueue,
    deliver: enqueue,
    onMessage(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    pendingCount: () => inbox.length + (scheduled ? 1 : 0),
  };
}

export function createInMemoryTransport(): InMemoryTransport {
  const clientEnd = createEndpoint();
  const serverEnd = createEndpoint();
  const makeSide = (rx: ReturnType<typeof createEndpoint>, tx: ReturnType<typeof createEndpoint>): Transport => {
    let wm: bigint | undefined;
    return {
      send: (m) => tx.deliver(m),
      onMessage: (listener) =>
        rx.onMessage((m) => {
          if (isFrameMessage(m)) wm = m.frame.watermark;
          listener(m);
        }),
      get status(): TransportStatus {
        return "open";
      },
      get lastWatermark() {
        return wm;
      },
    };
  };
  const client = makeSide(clientEnd, serverEnd);
  const server = makeSide(serverEnd, clientEnd);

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
  const onOpen = () => { status = "open"; };
  const onClose = () => { status = "closed"; };
  const onError = () => { status = "error"; };
  const setMessageListener = (attach: boolean) => {
    if (messageAttached === attach) return;
    messageAttached = attach;
    try {
      if (attach) socket.addEventListener("message", onMessage);
      else socket.removeEventListener("message", onMessage);
    } catch {
      /* ignore */
    }
  };

  setMessageListener(true);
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
      setMessageListener(true);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) setMessageListener(false);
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
  /** Max recent delta frames kept for gap-free `lastWatermark` replay (defaults to `256`). Older reconnects receive `@resync`. */
  readonly maxHistoryFrames?: number;
  /** Maximum control POST payload size in bytes. Defaults to 1 MiB (1_048_576). */
  readonly maxBodyBytes?: number;
  readonly heartbeatMs?: number;
  readonly codec?: SocketCodec;
  /** Optional CORS origin header (true -> "*", or explicit origin string). */
  readonly cors?: boolean | string;
  /** Optional hook notified when a client connects (with any Last-Event-ID / lastWatermark). */
  readonly onConnect?: (ctx: { readonly lastWatermark?: bigint }) => void;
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
  const maxHistoryFrames = Math.max(0, options.maxHistoryFrames ?? 256);
  const maxBodyBytes = Math.max(256, options.maxBodyBytes ?? 1_048_576);
  const heartbeatMs = options.heartbeatMs ?? 30_000;
  const corsOrigin =
    options.cors === true ? "*" : typeof options.cors === "string" ? options.cors : undefined;
  const corsHeaders: Record<string, string> = corsOrigin
    ? {
        "access-control-allow-origin": corsOrigin,
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "content-type, last-event-id",
      }
    : {};
  const encoder = new TextEncoder();

  const listeners = new Set<(message: unknown) => void>();
  const connections = new Set<SseConnection>();
  const pendingInbound: unknown[] = [];
  const backlog: Array<{ encoded: string; eventId?: string }> = [];
  const frameHistory: Array<{ watermark: bigint; encoded: string; eventId: string }> = [];
  let evictedWatermark: bigint | undefined;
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
      let frameWatermark: bigint | undefined;
      if (isFrameMessage(message)) {
        const watermark = message.frame.watermark;
        frameWatermark = watermark;
        eventId = watermark.toString();
        if (serverWatermark === undefined || watermark > serverWatermark) {
          serverWatermark = watermark;
        }
      }
      const encoded = codec.encode(message);
      if (
        maxHistoryFrames > 0 &&
        frameWatermark !== undefined &&
        eventId !== undefined &&
        isFrameMessage(message) &&
        message.frame.cutId !== "@ack" &&
        message.frame.cutId !== "@action"
      ) {
        frameHistory.push({ watermark: frameWatermark, encoded, eventId });
        if (frameHistory.length > maxHistoryFrames) {
          const evicted = frameHistory.shift();
          if (evicted && (evictedWatermark === undefined || evicted.watermark > evictedWatermark)) {
            evictedWatermark = evicted.watermark;
          }
        }
      }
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

  const createConnection = (request: Request): { response: Response; connection: SseConnection } => {
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let connectionClosed = false;
    const queue: string[] = [];

    let resumeWatermark: bigint | undefined;
    try {
      const url = new URL(request.url, "http://localhost");
      const raw = request.headers.get("last-event-id") ?? url.searchParams.get("lastWatermark");
      if (raw && /^\d+$/.test(raw)) resumeWatermark = BigInt(raw);
    } catch {
      /* ignore invalid URL */
    }
    options.onConnect?.({ ...(resumeWatermark !== undefined ? { lastWatermark: resumeWatermark } : {}) });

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
        request.signal?.addEventListener("abort", closeConnection, { once: true });
        if (
          resumeWatermark !== undefined &&
          serverWatermark !== undefined &&
          resumeWatermark < serverWatermark
        ) {
          backlog.length = 0;
          const needsResync =
            (evictedWatermark !== undefined && resumeWatermark < evictedWatermark) ||
            frameHistory.length === 0 ||
            frameHistory[0]!.watermark > resumeWatermark + 1n;
          if (needsResync) {
            // Client slept past evicted server frames (or history disabled/gapped) -> emit `@resync`!
            const resyncMsg: ServerMessage = {
              type: "frame",
              frame: {
                cutId: "@resync",
                watermark: serverWatermark,
                deltas: [],
              },
            };
            connection.enqueue(codec.encode(resyncMsg), serverWatermark.toString());
          } else {
            for (const item of frameHistory) {
              if (item.watermark > resumeWatermark) {
                connection.enqueue(item.encoded, item.eventId);
              }
            }
          }
        } else if (backlog.length > 0) {
          const pending = backlog.splice(0);
          for (const item of pending) connection.enqueue(item.encoded, item.eventId);
        }
        if (queue.length === 0) {
          controller.enqueue(encoder.encode(": connected\n\n"));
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
        ...corsHeaders,
      },
    });
    return { response, connection };
  };

  const handleGet = (request: Request): Response => {
    if (closed) return new Response("closed", { status: 503, headers: corsHeaders });
    if (request.signal?.aborted) return new Response(null, { status: 499, headers: corsHeaders });
    return createConnection(request).response;
  };

  const isValidClientPayload = (value: unknown): boolean => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const t = (value as { type?: unknown }).type;
    return (
      t === "subscribe" ||
      t === "updateParams" ||
      t === "setLimit" ||
      t === "setPriority" ||
      t === "unsubscribe" ||
      t === "mutate" ||
      t === "mutateBatch" ||
      t === "action" ||
      t === "presence" ||
      t === "resync"
    );
  };

  const handlePost = async (request: Request): Promise<Response> => {
    if (closed) return new Response("closed", { status: 503, headers: corsHeaders });
    const declaredLen = request.headers.get("content-length");
    if (declaredLen && /^\d+$/.test(declaredLen) && Number(declaredLen) > maxBodyBytes) {
      return new Response(JSON.stringify({ ok: false, error: "Payload too large" }), {
        status: 413,
        headers: { "content-type": "application/json", ...corsHeaders },
      });
    }
    try {
      const text = await request.text();
      if (encoder.encode(text).byteLength > maxBodyBytes) {
        return new Response(JSON.stringify({ ok: false, error: "Payload too large" }), {
          status: 413,
          headers: { "content-type": "application/json", ...corsHeaders },
        });
      }
      const decoded = codec.decode(text);
      if (Array.isArray(decoded)) {
        for (const message of decoded) {
          if (!isValidClientPayload(message)) {
            return new Response(JSON.stringify({ ok: false, error: "Invalid client message" }), {
              status: 400,
              headers: { "content-type": "application/json", ...corsHeaders },
            });
          }
        }
        for (const message of decoded) deliverInbound(message);
      } else {
        if (!isValidClientPayload(decoded)) {
          return new Response(JSON.stringify({ ok: false, error: "Invalid client message" }), {
            status: 400,
            headers: { "content-type": "application/json", ...corsHeaders },
          });
        }
        deliverInbound(decoded);
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json", ...corsHeaders },
      });
    } catch (error) {
      return new Response(
        JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }),
        {
          status: 400,
          headers: { "content-type": "application/json", ...corsHeaders },
        },
      );
    }
  };

  const handle = (request: Request): Response | Promise<Response> => {
    if (request.method === "OPTIONS" && corsOrigin) {
      return new Response(null, { status: 204, headers: corsHeaders });
    }
    if (request.method === "GET") return handleGet(request);
    if (request.method === "POST") return handlePost(request);
    return new Response("method not allowed", {
      status: 405,
      headers: { allow: "GET, POST", ...corsHeaders },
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
      frameHistory.length = 0;
    },
  };
}

export { defaultSocketCodec };

// ---------------------------------------------------------------------------
// Browser SSE client transport (EventSource + fetch POST + watermark resume)
// ---------------------------------------------------------------------------

export interface EventSourceLike {
  addEventListener(type: string, listener: (event: any) => void): void;
  removeEventListener(type: string, listener: (event: any) => void): void;
  close(): void;
  readonly readyState?: number;
}

export type EventSourceCtorLike = new (
  url: string,
  init?: { readonly withCredentials?: boolean },
) => EventSourceLike;

export interface SseClientTransportOptions {
  /** SSE stream URL (e.g. "/api/uivm/events"). */
  readonly url: string;
  /** Control POST URL (defaults to `url`, or pass e.g. "/api/uivm/control"). */
  readonly controlUrl?: string;
  /** Custom `fetch` implementation (defaults to `globalThis.fetch`). */
  readonly fetch?: typeof fetch;
  /** Custom `EventSource` constructor (defaults to `globalThis.EventSource`). */
  readonly eventSourceCtor?: EventSourceCtorLike;
  /** Pass credentials on EventSource and fetch requests. */
  readonly withCredentials?: boolean;
  /** Extra headers attached to control POST requests. */
  readonly headers?: Record<string, string>;
  /** Automatically reconnect on EventSource error. Defaults to `true`. */
  readonly reconnect?: boolean;
  /** Initial reconnect delay in ms. Defaults to `500`. */
  readonly reconnectDelayMs?: number;
  /** Maximum reconnect delay in ms. Defaults to `30_000`. */
  readonly maxReconnectDelayMs?: number;
  /**
   * Reconnect / resync proactively when the browser tab returns visible after
   * being hidden for `>= staleAfterMs` (or when `window` `online` fires while
   * disconnected). Defaults to `true` in browser environments.
   */
  readonly reconnectOnVisible?: boolean;
  /** Duration in ms a tab must stay hidden before visibility return triggers recovery. Defaults to `15_000`. */
  readonly staleAfterMs?: number;
  /** Custom wire codec (defaults to Effect Schema DeltaFrame codec). */
  readonly codec?: SocketCodec;
  /**
   * Optional auth-refresh hook invoked when a control POST returns HTTP 401/403.
   * May return updated request headers (e.g. `{ Authorization: "Bearer ..." }`);
   * the transport retries the POST once and reconnects the SSE stream automatically.
   */
  readonly onAuthExpired?: (
    status: number,
  ) => void | Record<string, string> | Promise<void | Record<string, string>>;
  /** Called on transport or decode errors. */
  readonly onError?: (error: unknown, kind: "sse" | "send" | "decode") => void;
}

export interface SseClientTransport extends Transport {
  readonly status: TransportStatus;
  readonly lastWatermark: bigint | undefined;
  onStatusChange(listener: (status: TransportStatus) => void): () => void;
  /** Force an immediate reconnect. */
  reconnect(): void;
  /** Close EventSource, clear reconnect timers, and detach listeners. */
  close(): void;
}

/**
 * Browser-side SSE + control POST transport matching `createSseTransportHandler`.
 * Tracks `lastWatermark` automatically and appends `?lastWatermark=<n>` on reconnect.
 */
export function createSseTransport(options: SseClientTransportOptions): SseClientTransport {
  const codec = options.codec ?? defaultSocketCodec;
  const controlUrl = options.controlUrl ?? options.url;
  const fetchFn = options.fetch ?? globalThis.fetch;
  const EventSourceImpl =
    options.eventSourceCtor ?? (globalThis.EventSource as unknown as EventSourceCtorLike | undefined);
  const autoReconnect = options.reconnect ?? true;
  const baseDelay = Math.max(10, options.reconnectDelayMs ?? 500);
  const maxDelay = Math.max(baseDelay, options.maxReconnectDelayMs ?? 30_000);
  const hasDocument =
    typeof document !== "undefined" && typeof document.addEventListener === "function";
  const hasWindow =
    typeof window !== "undefined" && typeof window.addEventListener === "function";
  const reconnectOnVisible = options.reconnectOnVisible ?? hasDocument;
  const staleAfterMs = Math.max(0, options.staleAfterMs ?? 15_000);

  const listeners = new Set<(message: any) => void>();
  const statusListeners = new Set<(status: TransportStatus) => void>();
  let status: TransportStatus = "idle";
  let lastWatermark: bigint | undefined;
  let source: EventSourceLike | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  let closed = false;
  let hiddenAt: number | undefined =
    hasDocument && document.visibilityState === "hidden" ? Date.now() : undefined;
  let dynamicHeaders: Record<string, string> = { ...(options.headers ?? {}) };
  let authRefreshInFlight: Promise<void> | undefined;
  const pendingPosts: unknown[] = [];

  const refreshAuth = (httpStatus: number): Promise<void> => {
    if (!options.onAuthExpired) return Promise.resolve();
    if (!authRefreshInFlight) {
      authRefreshInFlight = Promise.resolve()
        .then(() => options.onAuthExpired!(httpStatus))
        .then((nextHeaders) => {
          if (nextHeaders && typeof nextHeaders === "object") {
            dynamicHeaders = { ...dynamicHeaders, ...nextHeaders };
          }
          if (!closed) {
            attempt = 0;
            connect();
          }
        })
        .finally(() => {
          authRefreshInFlight = undefined;
        });
    }
    return authRefreshInFlight;
  };

  const setStatus = (next: TransportStatus) => {
    if (status === next) return;
    status = next;
    for (const listener of [...statusListeners]) listener(next);
  };

  const buildStreamUrl = (): string => {
    if (lastWatermark === undefined) return options.url;
    const sep = options.url.includes("?") ? "&" : "?";
    return `${options.url}${sep}lastWatermark=${lastWatermark.toString()}`;
  };

  const teardownSource = () => {
    if (!source) return;
    const current = source;
    source = undefined;
    try {
      current.removeEventListener("open", handleOpen);
      current.removeEventListener("message", handleMessage);
      current.removeEventListener("error", handleError);
    } catch {
      /* ignore */
    }
    try {
      current.close();
    } catch {
      /* ignore */
    }
  };

  const clearTimer = () => {
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
  };

  const handleOpen = () => {
    if (closed) return;
    attempt = 0;
    setStatus("open");
    if (pendingPosts.length > 0) {
      for (const msg of pendingPosts.splice(0)) postMessage(msg);
    }
  };

  const handleMessage = (event: { data?: unknown; lastEventId?: string }) => {
    if (closed) return;
    if (typeof event.lastEventId === "string" && /^\d+$/.test(event.lastEventId)) {
      const idWatermark = BigInt(event.lastEventId);
      if (lastWatermark === undefined || idWatermark > lastWatermark) {
        lastWatermark = idWatermark;
      }
    }
    if (typeof event.data !== "string") return;
    let decoded: unknown;
    try {
      decoded = codec.decode(event.data);
    } catch (error) {
      options.onError?.(error, "decode");
      return;
    }
    if (isFrameMessage(decoded)) {
      const wm = decoded.frame.watermark;
      if (lastWatermark === undefined || wm > lastWatermark) {
        lastWatermark = wm;
      }
    }
    for (const listener of [...listeners]) listener(decoded);
  };

  const scheduleReconnect = () => {
    if (closed || !autoReconnect) return;
    clearTimer();
    const delay = Math.min(maxDelay, baseDelay * Math.pow(2, attempt));
    attempt++;
    setStatus("reconnecting");
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      if (!closed) connect();
    }, delay);
    (reconnectTimer as { unref?: () => void }).unref?.();
  };

  const handleError = (event: unknown) => {
    if (closed) return;
    options.onError?.(event, "sse");
    teardownSource();
    if (autoReconnect) {
      scheduleReconnect();
    } else {
      setStatus("error");
    }
  };

  const connect = () => {
    if (closed) return;
    if (!EventSourceImpl) {
      setStatus("error");
      options.onError?.(new Error("EventSource is not available in this environment"), "sse");
      return;
    }
    teardownSource();
    setStatus(attempt > 0 ? "reconnecting" : "connecting");
    const next = new EventSourceImpl(
      buildStreamUrl(),
      options.withCredentials !== undefined
        ? { withCredentials: options.withCredentials }
        : undefined,
    );
    source = next;
    next.addEventListener("open", handleOpen);
    next.addEventListener("message", handleMessage);
    next.addEventListener("error", handleError);
    if (next.readyState === 1) handleOpen();
  };

  const postMessage = (message: unknown) => {
    if (closed) return;
    if (!fetchFn) {
      options.onError?.(new Error("fetch is not available in this environment"), "send");
      return;
    }
    const body = codec.encode(message);
    const postOnce = () =>
      fetchFn(controlUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...dynamicHeaders,
        },
        ...(options.withCredentials ? { credentials: "include" as const } : {}),
        body,
      });

    let req: Promise<Response>;
    try {
      req = postOnce();
    } catch (error) {
      if (!closed) options.onError?.(error, "send");
      return;
    }
    void req
      .then(async (res) => {
        if (closed) return;
        const fail = (st: number, suffix = "") =>
          options.onError?.(new Error(`SSE control POST failed${suffix} (${st})`), "send");
        if ((res.status === 401 || res.status === 403) && options.onAuthExpired) {
          await refreshAuth(res.status);
          if (closed) return;
          const retryRes = await postOnce();
          if (!retryRes.ok && !closed) fail(retryRes.status, " after auth refresh");
          return;
        }
        if (!res.ok) fail(res.status);
      })
      .catch((error) => {
        if (!closed) options.onError?.(error, "send");
      });
  };

  const handleVisibilityChange = () => {
    if (closed) return;
    const state = typeof document !== "undefined" ? document.visibilityState : "visible";
    if (state === "hidden") {
      if (hiddenAt === undefined) hiddenAt = Date.now();
      return;
    }
    if (state === "visible") {
      const elapsed = hiddenAt !== undefined ? Date.now() - hiddenAt : 0;
      hiddenAt = undefined;
      if (elapsed >= staleAfterMs || status !== "open") {
        clearTimer();
        attempt = 0;
        connect();
      }
    }
  };

  const handleOnline = () => {
    if (closed) return;
    if (status !== "open") {
      clearTimer();
      attempt = 0;
      connect();
    }
  };

  if (reconnectOnVisible && hasDocument) {
    document.addEventListener("visibilitychange", handleVisibilityChange);
  }
  if (hasWindow && autoReconnect) {
    window.addEventListener("online", handleOnline);
  }

  connect();

  return {
    send(message) {
      if (closed) return;
      if (status !== "open") {
        pendingPosts.push(message);
        return;
      }
      postMessage(message);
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
      clearTimer();
      attempt = 0;
      connect();
    },
    close() {
      if (closed) return;
      closed = true;
      if (reconnectOnVisible && hasDocument) {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
      if (hasWindow && autoReconnect) {
        window.removeEventListener("online", handleOnline);
      }
      pendingPosts.length = 0;
      clearTimer();
      teardownSource();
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
