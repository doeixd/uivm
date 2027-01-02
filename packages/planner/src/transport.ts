import {
  decodeDeltaFrame,
  parseDeltaFrame,
  stringifyDeltaFrame,
  type DeltaFrame,
  type Priority,
} from "@doeixd/uivm-core";
import { TRANSPORT_ROUTING, createPostFailureFrame } from "./transport-internal.js";
import { notePayload } from "./warming-signals.js";

export type { Priority };

export interface BatchMutationOp {
  readonly table: string;
  readonly op: "insert" | "update" | "delete" | "atomic";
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
      /** Empty to register the initial frame, otherwise an exact route checkpoint. */
      readonly routeResume?: string;
      /** Optional server-registered detail prefix. Peers may ignore the offer. */
      readonly bundle?: {
        readonly cutId: string;
        readonly detail: string;
        /** When present, start from a registered parent and reserve a live page before details. */
        readonly page?: { readonly cutId: string; readonly view: string };
        /** Independent, bounded sibling index derived from an authorized page. */
        readonly index?: {
          readonly cutId: string;
          readonly view: string;
          readonly maxRows: number;
          readonly maxBytes: number;
        };
        /** A separately authorized root projection for threads that cannot fit. */
        readonly overflowPreview?: { readonly cutId: string; readonly view: string; readonly maxBytes: number };
        readonly sameWatermark?: boolean;
        readonly selected?: string | number;
        readonly first?: number;
        readonly maxBytes?: number;
      };
      /** Empty on a source offer, otherwise an exact confirmed baseline hint. */
      readonly projectionReuse?: {
        readonly source?: string;
        readonly revision?: string;
        readonly key?: string;
        readonly parts?: readonly {
          readonly source: string;
          readonly revision: string;
          readonly fields: readonly string[];
        }[];
      };
      readonly priority?: Priority;
      readonly clientId?: string;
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
      readonly clientId?: string;
    }
  | {
      readonly type: "setLimit";
      readonly cutId: string;
      readonly limit: number;
      readonly paramEpoch?: number;
      readonly requestId?: number;
      readonly priority?: Priority;
      readonly clientId?: string;
    }
  | {
      readonly type: "setPriority";
      readonly cutId: string;
      readonly paramEpoch?: number;
      readonly priority: Priority;
      readonly clientId?: string;
    }
  | {
      readonly type: "unsubscribe";
      readonly cutId: string;
      readonly clientId?: string;
    }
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

/** Alias for ClientMessage. */
export type ClientToServerMessage = ClientMessage;

/** Server -> client wire messages. Cut frames and @ack frames share DeltaFrame. */
export type ServerMessage = {
  readonly type: "frame";
  readonly frame: DeltaFrame;
};

/** Optional internal server-side connection routing hooks implemented by multi-client transports (e.g. SSE). */
export interface ServerTransportRouting {
  getCurrentConnId(): string | undefined;
  getCurrentSession?(): unknown;
  sendTo(connId: string | undefined, message: ServerMessage): void;
  onConnectionClose(listener: (connId: string) => void): () => void;
  closeConnection(connId: string): void;
}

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

const notifyAll = <T>(listeners: Set<(value: T) => void>, value: T): void => {
  for (const listener of [...listeners]) listener(value);
};

const addSub = <T>(set: Set<T>, listener: T): (() => void) => {
  set.add(listener);
  return () => set.delete(listener);
};

const maxWm = (cur: bigint | undefined, next: bigint): bigint =>
  cur === undefined || next > cur ? next : cur;

const unrefTimer = (timer: unknown): void => {
  (timer as { unref?: () => void } | undefined)?.unref?.();
};

function createEndpoint(): Transport & {
  pendingCount(): number;
} {
  const listeners = new Set<(message: any) => void>();
  let inbox: any[] = [];
  let scheduled = false;

  const flush = () => {
    scheduled = false;
    const batch = inbox;
    inbox = [];
    for (const message of batch) notifyAll(listeners, message);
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
    onMessage: (listener) => addSub(listeners, listener),
    pendingCount: () => inbox.length + (scheduled ? 1 : 0),
  };
}

export function createInMemoryTransport(): InMemoryTransport {
  const clientEnd = createEndpoint();
  const serverEnd = createEndpoint();
  const makeSide = (rx: ReturnType<typeof createEndpoint>, tx: ReturnType<typeof createEndpoint>): Transport => {
    let wm: bigint | undefined;
    return {
      send: tx.send,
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
      const tick = () => new Promise((r) => setTimeout(r, 0));
      await drainMicrotasks();
      for (let round = 0; round < 20 && !drained(); round++) {
        await tick();
        await drainMicrotasks();
      }
      // Give async optimistic transaction handlers a macrotask to settle.
      for (let i = 0; i < 2; i++) {
        await tick();
        await drainMicrotasks();
      }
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
      lastWatermark = maxWm(lastWatermark, decoded.frame.watermark);
    }
    notifyAll(listeners, decoded);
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

export interface CorsOptions {
  /** Trusted origin string, allowlist of origins, or predicate `(origin, req) => string | boolean | null | undefined`. */
  readonly origin:
    | string
    | readonly string[]
    | ((origin: string | null, req: Request) => string | boolean | null | undefined);
  /** Emit `Access-Control-Allow-Credentials: true` (cannot be combined with wildcard `"*"` origin). */
  readonly credentials?: boolean;
  /** Additional allowed request headers (merged with defaults including `authorization`). */
  readonly allowHeaders?: readonly string[];
  /** Override allowed HTTP methods. */
  readonly allowMethods?: readonly string[];
  /** Optional `Access-Control-Expose-Headers`. */
  readonly exposeHeaders?: readonly string[];
  /** Optional `Access-Control-Max-Age` in seconds. */
  readonly maxAge?: number;
}

export type CorsConfig = boolean | string | CorsOptions;

export interface ControlContext {
  readonly request: Request;
  readonly messages: readonly ClientMessage[];
  readonly connId: string | undefined;
  readonly session: unknown;
}

export type ControlNext = () => Response | Promise<Response>;

export type ControlMiddleware = (
  ctx: ControlContext,
  next: ControlNext,
) => Response | Promise<Response>;

export interface SseTransportHandlerOptions {
  readonly maxQueueSize?: number;
  /** Max recent delta frames kept per connection for gap-free replay (defaults to `256`). Older reconnects receive `@resync`. */
  readonly maxHistoryFrames?: number;
  /** Maximum control POST payload size in bytes. Defaults to 1 MiB (1_048_576). */
  readonly maxBodyBytes?: number;
  readonly heartbeatMs?: number;
  /**
   * Grace window in ms before a disconnected SSE connection's owned cuts/presence
   * are disposed. Defaults to `0` (immediate cleanup on disconnect; reconnecting
   * clients receive `@resync` and resubscribe cleanly). Set `> 0` to keep cuts warm
   * across brief network blips for gap-free replay without `@resync`.
   */
  readonly disconnectGraceMs?: number;
  /** Maximum wait for a stream to claim a POST-only session. Defaults to 30 seconds. */
  readonly postLeaseMs?: number;
  readonly codec?: SocketCodec;
  /** Optional CORS configuration (`true` -> `"*"`, explicit origin string, or `CorsOptions`). */
  readonly cors?: CorsConfig;
  /** Optional decoded control POST middleware pipeline (runs after decode & validation, before delivery). */
  readonly control?: readonly ControlMiddleware[];
  /** Optional session extractor for control POST requests, propagated to `IvmServer` via `TRANSPORT_ROUTING`. */
  readonly getSession?: (
    req: Request,
    messages: readonly ClientMessage[],
  ) => unknown | Promise<unknown>;
  /** Optional hook notified when a client connects (with any Last-Event-ID / lastWatermark / connId). */
  readonly onConnect?: (ctx: {
    readonly lastWatermark?: bigint;
    readonly lastEventId?: string;
    readonly connId?: string;
  }) => void;
  /** Optional hook notified when an SSE connection expires/closes permanently. */
  readonly onDisconnect?: (ctx: { readonly connId: string }) => void;
}

export interface SseTransportHandler {
  /** Pass this server-side Transport to createServer({ transport: handler.serverTransport, ... }). */
  readonly serverTransport: Transport;
  /** Server generation identifier embedded in SSE event IDs (`<gen>:<seq>`). */
  readonly generation: string;
  GET(request: Request): Response;
  POST(request: Request): Response | Promise<Response>;
  handle(request: Request): Response | Promise<Response>;
  close(): void;
}

interface SseConnection {
  readonly connId: string;
  readonly explicitConnId: boolean;
  readonly enqueue: (encoded: string, eventId?: string) => void;
  readonly heartbeat: () => void;
  readonly close: (opts?: { readonly handover?: boolean }) => void;
}

interface HistoryEntry {
  readonly seq: number;
  readonly watermark: bigint;
  readonly encoded: string;
  readonly eventId: string;
}

interface ConnSession {
  readonly connId: string;
  readonly explicit: boolean;
  activeConn?: SseConnection;
  deliverySeq: number;
  evictedSeq: number;
  evictedWatermark?: bigint;
  lastWatermark?: bigint;
  readonly history: HistoryEntry[];
  readonly backlog: Array<{ encoded: string; eventId?: string }>;
  leaseTimer?: ReturnType<typeof setTimeout>;
  generation: number;
  expired: boolean;
  hadOwnedWork: boolean;
}

export function resolveCorsHeaders(
  cors: CorsConfig | undefined,
  request: Request,
  defaultMethods: string,
): Record<string, string> {
  if (!cors) return {};
  const defaultHeaders =
    "content-type, last-event-id, authorization, x-uivm-conn-id, x-uivm-client-id";

  if (cors === true) {
    return {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": defaultMethods,
      "access-control-allow-headers": defaultHeaders,
    };
  }

  if (typeof cors === "string") {
    const out: Record<string, string> = {
      "access-control-allow-origin": cors,
      "access-control-allow-methods": defaultMethods,
      "access-control-allow-headers": defaultHeaders,
    };
    if (cors !== "*") {
      out["vary"] = "Origin";
    }
    return out;
  }

  const reqOrigin = request.headers.get("origin");
  let allowedOrigin: string | undefined;
  if (typeof cors.origin === "string") {
    if (cors.credentials && cors.origin === "*") {
      throw new TypeError('CORS credentials: true cannot be combined with wildcard "*" origin');
    }
    allowedOrigin = cors.origin;
  } else if (Array.isArray(cors.origin)) {
    if (reqOrigin && cors.origin.includes(reqOrigin)) {
      allowedOrigin = reqOrigin;
    }
  } else if (typeof cors.origin === "function") {
    const res = cors.origin(reqOrigin, request);
    if (typeof res === "string" && res.length > 0) {
      if (cors.credentials && res === "*") {
        throw new TypeError('CORS credentials: true cannot be combined with wildcard "*" origin');
      }
      allowedOrigin = res;
    } else if (res === true && reqOrigin) {
      allowedOrigin = reqOrigin;
    }
  }

  const methods =
    cors.allowMethods && cors.allowMethods.length > 0
      ? cors.allowMethods.join(", ")
      : defaultMethods;
  const allowHeaderList =
    cors.allowHeaders && cors.allowHeaders.length > 0
      ? Array.from(
          new Set([
            "content-type",
            "last-event-id",
            "authorization",
            "x-uivm-conn-id",
            "x-uivm-client-id",
            ...cors.allowHeaders.map((h) => h.toLowerCase()),
          ]),
        ).join(", ")
      : defaultHeaders;

  const out: Record<string, string> = {
    "access-control-allow-methods": methods,
    "access-control-allow-headers": allowHeaderList,
  };

  if (allowedOrigin !== undefined) {
    out["access-control-allow-origin"] = allowedOrigin;
    if (allowedOrigin !== "*") {
      out["vary"] = "Origin";
    }
    if (cors.credentials && allowedOrigin !== "*") {
      out["access-control-allow-credentials"] = "true";
    }
  } else if (Array.isArray(cors.origin) || typeof cors.origin === "function") {
    out["vary"] = "Origin";
  }

  if (cors.exposeHeaders && cors.exposeHeaders.length > 0) {
    out["access-control-expose-headers"] = cors.exposeHeaders.join(", ");
  }
  if (cors.maxAge !== undefined && Number.isFinite(cors.maxAge)) {
    out["access-control-max-age"] = String(Math.max(0, Math.floor(cors.maxAge)));
  }
  return out;
}

export function createSseTransportHandler(
  options: SseTransportHandlerOptions = {},
): SseTransportHandler {
  const codec = options.codec ?? defaultSocketCodec;
  const maxQueueSize = Math.max(1, options.maxQueueSize ?? 1000);
  const maxHistoryFrames = Math.max(0, options.maxHistoryFrames ?? 256);
  const maxBodyBytes = Math.max(256, options.maxBodyBytes ?? 1_048_576);
  const heartbeatMs = options.heartbeatMs ?? 30_000;
  const disconnectGraceMs = Math.max(0, options.disconnectGraceMs ?? 0);
  const serverGen = `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const encoder = new TextEncoder();

  // Validate wildcard + credentials up front when static CorsOptions passed
  if (
    options.cors &&
    typeof options.cors === "object" &&
    options.cors.credentials &&
    options.cors.origin === "*"
  ) {
    throw new TypeError('CORS credentials: true cannot be combined with wildcard "*" origin');
  }

  const getCorsHeaders = (request: Request): Record<string, string> =>
    resolveCorsHeaders(options.cors, request, "GET, POST, OPTIONS");

  const listeners = new Set<(message: unknown) => void>();
  const closeListeners = new Set<(connId: string) => void>();
  const connections = new Set<SseConnection>();
  const sessions = new Map<string, ConnSession>();
  const cutOwners = new Map<string, string>();
  const clientIdToConn = new Map<string, string>();
  const pendingInbound: Array<{
    readonly message: unknown;
    readonly connId?: string;
    readonly session?: unknown;
  }> = [];
  let closed = false;
  let connSeq = 0;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let serverWatermark: bigint | undefined;
  let activeInboundConnId: string | undefined;
  let activeInboundSession: unknown;

  const createSession = (connId: string, explicit: boolean): ConnSession => ({
    connId,
    explicit,
    deliverySeq: 0,
    evictedSeq: 0,
    history: [],
    backlog: [],
    generation: 0,
    expired: false,
    hadOwnedWork: false,
  });

  // Legacy global session for direct `serverTransport.send(...)` without per-connection ownership
  const legacySession = createSession("__legacy__", false);

  const getOrCreateSession = (connId: string, explicit = true): ConnSession => {
    let sess = sessions.get(connId);
    if (!sess) {
      sess = createSession(connId, explicit);
      sessions.set(connId, sess);
    }
    return sess;
  };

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

  const cleanupSessionOwnership = (connId: string) => {
    for (const [cutId, owner] of [...cutOwners]) {
      if (owner === connId) cutOwners.delete(cutId);
    }
    for (const [cid, owner] of [...clientIdToConn]) {
      if (owner === connId) clientIdToConn.delete(cid);
    }
  };

  const expireSession = (sess: ConnSession) => {
    if (sess.expired) return;
    sess.generation++;
    for (let i = pendingInbound.length - 1; i >= 0; --i) {
      if (pendingInbound[i]!.connId === sess.connId) pendingInbound.splice(i, 1);
    }
    if (sess.leaseTimer !== undefined) {
      clearTimeout(sess.leaseTimer);
      sess.leaseTimer = undefined;
    }
    sess.backlog.length = 0;
    sess.expired = true;
    cleanupSessionOwnership(sess.connId);
    for (const listener of [...closeListeners]) {
      try {
        listener(sess.connId);
      } catch {
        /* ignore */
      }
    }
    try { options.onDisconnect?.({ connId: sess.connId }); } catch { /* observer */ }
    if (sess.expired) {
      // Bound retained expired session markers so long-running servers don't leak memory
      sess.history.length = 0;
      if (sessions.size > 1024) {
        for (const [id, candidate] of sessions) {
          if (candidate.expired && !candidate.activeConn) {
            sessions.delete(id);
            if (sessions.size <= 512) break;
          }
        }
      }
    }
  };

  const deliverInbound = (
    message: unknown,
    connId: string | undefined,
    session?: unknown,
  ) => {
    if (listeners.size === 0) {
      if (pendingInbound.length >= maxQueueSize) pendingInbound.shift();
      pendingInbound.push({
        message,
        ...(connId !== undefined ? { connId } : {}),
        ...(session !== undefined ? { session } : {}),
      });
      return;
    }
    const prevConn = activeInboundConnId;
    const prevSession = activeInboundSession;
    activeInboundConnId = connId;
    activeInboundSession = session;
    try {
      for (const listener of [...listeners]) listener(message);
    } finally {
      activeInboundConnId = prevConn;
      activeInboundSession = prevSession;
    }
  };

  const isReplayableFrame = (message: ServerMessage): boolean =>
    message.frame.cutId !== "@ack" &&
    message.frame.cutId !== "@action" &&
    message.frame.cutId !== "@resync" &&
    !message.frame.cutId.startsWith("@presence:");

  const enqueueToSession = (sess: ConnSession, message: ServerMessage, encoded: string) => {
    const replayable = isReplayableFrame(message);
    const frameWatermark = message.frame.watermark;
    let eventId: string | undefined;
    if (replayable) {
      sess.deliverySeq += 1;
      eventId = `${serverGen}:${sess.deliverySeq}`;
      if (sess.lastWatermark === undefined || frameWatermark > sess.lastWatermark) {
        sess.lastWatermark = frameWatermark;
      }
      if (maxHistoryFrames > 0) {
        sess.history.push({ seq: sess.deliverySeq, watermark: frameWatermark, encoded, eventId });
        if (sess.history.length > maxHistoryFrames) {
          const evicted = sess.history.shift();
          if (evicted) {
            if (evicted.seq > sess.evictedSeq) sess.evictedSeq = evicted.seq;
            if (
              sess.evictedWatermark === undefined ||
              evicted.watermark > sess.evictedWatermark
            ) {
              sess.evictedWatermark = evicted.watermark;
            }
          }
        }
      }
    }
    if (sess.activeConn) {
      sess.activeConn.enqueue(encoded, eventId);
    } else if (!sess.expired) {
      if (sess.backlog.length >= maxQueueSize) sess.backlog.shift();
      sess.backlog.push({ encoded, ...(eventId !== undefined ? { eventId } : {}) });
    }
  };

  const inferOwnerConnId = (message: ServerMessage): string | undefined => {
    const { cutId, clientId, deltas } = message.frame;
    if (cutId.startsWith("@presence:")) return undefined;
    if (cutId === "@ack" || cutId === "@action") {
      if (clientId) {
        const mapped = clientIdToConn.get(clientId);
        if (mapped) return mapped;
        if (sessions.has(clientId)) return clientId;
      }
      return undefined;
    }
    if (cutId === "@planFallback") {
      const targetCut = deltas[0]?.path?.[0];
      if (typeof targetCut === "string") {
        const mapped = cutOwners.get(targetCut);
        if (mapped) return mapped;
      }
      return undefined;
    }
    return cutOwners.get(cutId);
  };

  const sendToConn = (explicitTargetConnId: string | undefined, message: ServerMessage) => {
    if (closed) return;
    if (isFrameMessage(message)) {
      const watermark = message.frame.watermark;
      if (serverWatermark === undefined || watermark > serverWatermark) {
        serverWatermark = watermark;
      }
    }
    const encoded = codec.encode(message);

    // Presence frames are intentionally broadcast to every active connection.
    if (isFrameMessage(message) && message.frame.cutId.startsWith("@presence:")) {
      for (const connection of [...connections]) {
        connection.enqueue(encoded);
      }
      return;
    }

    const targetConnId =
      explicitTargetConnId ?? (isFrameMessage(message) ? inferOwnerConnId(message) : undefined);

    if (targetConnId !== undefined) {
      const sess = getOrCreateSession(targetConnId, true);
      if (isFrameMessage(message)) {
        enqueueToSession(sess, message, encoded);
      } else if (sess.activeConn) {
        sess.activeConn.enqueue(encoded);
      } else if (!sess.expired) {
        if (sess.backlog.length >= maxQueueSize) sess.backlog.shift();
        sess.backlog.push({ encoded });
      }
      return;
    }

    // Legacy / unowned frame (e.g. direct `sse.serverTransport.send(...)` without a client owner)
    const replayable = isFrameMessage(message) && isReplayableFrame(message);
    let eventId: string | undefined;
    if (replayable && isFrameMessage(message)) {
      const frameWatermark = message.frame.watermark;
      legacySession.deliverySeq += 1;
      eventId = `${serverGen}:${legacySession.deliverySeq}`;
      if (legacySession.lastWatermark === undefined || frameWatermark > legacySession.lastWatermark) {
        legacySession.lastWatermark = frameWatermark;
      }
      if (maxHistoryFrames > 0) {
        legacySession.history.push({
          seq: legacySession.deliverySeq,
          watermark: frameWatermark,
          encoded,
          eventId,
        });
        if (legacySession.history.length > maxHistoryFrames) {
          const evicted = legacySession.history.shift();
          if (evicted) {
            if (evicted.seq > legacySession.evictedSeq) legacySession.evictedSeq = evicted.seq;
            if (
              legacySession.evictedWatermark === undefined ||
              evicted.watermark > legacySession.evictedWatermark
            ) {
              legacySession.evictedWatermark = evicted.watermark;
            }
          }
        }
      }
    }

    // Deliver legacy unowned frames only to anonymous/legacy connections (never leak across explicitly owned sessions)
    const legacyTargets = [...connections].filter((c) => !c.explicitConnId);
    if (legacyTargets.length === 0) {
      if (connections.size === 0) {
        if (legacySession.backlog.length >= maxQueueSize) legacySession.backlog.shift();
        legacySession.backlog.push({ encoded, ...(eventId !== undefined ? { eventId } : {}) });
      }
      return;
    }
    for (const connection of legacyTargets) {
      connection.enqueue(encoded, eventId);
    }
  };

  const serverTransport: Transport = {
    send(message) {
      sendToConn(undefined, message as ServerMessage);
    },
    onMessage(listener) {
      listeners.add(listener);
      if (pendingInbound.length > 0) {
        const pending = pendingInbound.splice(0);
        for (const item of pending) {
          const prevConn = activeInboundConnId;
          const prevSession = activeInboundSession;
          activeInboundConnId = item.connId;
          activeInboundSession = item.session;
          try {
            listener(item.message);
          } finally {
            activeInboundConnId = prevConn;
            activeInboundSession = prevSession;
          }
        }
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

  const routing: ServerTransportRouting = {
    getCurrentConnId: () => activeInboundConnId,
    getCurrentSession: () => activeInboundSession,
    sendTo: (connId, message) => sendToConn(connId, message),
    onConnectionClose(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    closeConnection(connId) {
      const sess = sessions.get(connId);
      if (!sess) return;
      sess.activeConn?.close({ handover: true });
      expireSession(sess);
    },
  };

  Object.defineProperty(serverTransport, TRANSPORT_ROUTING, {
    value: routing,
    enumerable: false,
  });

  const emitResync = (connection: SseConnection, watermark: bigint) => {
    const resyncMsg: ServerMessage = {
      type: "frame",
      frame: {
        cutId: "@resync",
        watermark,
        deltas: [],
      },
    };
    connection.enqueue(codec.encode(resyncMsg));
  };

  const parseResumeCursor = (
    rawEventId: string | null,
    rawWatermark: string | null,
  ): {
    readonly gen?: string;
    readonly seq?: number;
    readonly watermark?: bigint;
    readonly rawEventId?: string;
  } => {
    let watermark: bigint | undefined;
    if (rawWatermark && /^\d+$/.test(rawWatermark)) {
      watermark = BigInt(rawWatermark);
    }
    if (rawEventId) {
      const colonIdx = rawEventId.indexOf(":");
      if (colonIdx > 0) {
        const gen = rawEventId.slice(0, colonIdx);
        const seqPart = rawEventId.slice(colonIdx + 1);
        if (/^\d+$/.test(seqPart)) {
          return {
            gen,
            seq: Number(seqPart),
            ...(watermark !== undefined ? { watermark } : {}),
            rawEventId,
          };
        }
      }
      if (/^\d+$/.test(rawEventId)) {
        const wm = BigInt(rawEventId);
        return { watermark: watermark ?? wm, rawEventId };
      }
      // Malformed / foreign generation event ID -> force generation mismatch resync
      return { gen: rawEventId, seq: 0, ...(watermark !== undefined ? { watermark } : {}), rawEventId };
    }
    return watermark !== undefined ? { watermark } : {};
  };

  const createConnection = (request: Request): { response: Response; connection: SseConnection } => {
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let connectionClosed = false;
    const queue: string[] = [];
    const reqCorsHeaders = getCorsHeaders(request);

    let explicitConnId: string | undefined;
    let rawEventId: string | null = null;
    let rawWatermark: string | null = null;
    try {
      const url = new URL(request.url, "http://localhost");
      explicitConnId =
        url.searchParams.get("connId")?.trim() ||
        url.searchParams.get("clientId")?.trim() ||
        request.headers.get("x-uivm-conn-id")?.trim() ||
        request.headers.get("x-uivm-client-id")?.trim() ||
        undefined;
      rawEventId =
        request.headers.get("last-event-id")?.trim() ||
        url.searchParams.get("lastEventId")?.trim() ||
        null;
      rawWatermark = url.searchParams.get("lastWatermark")?.trim() || null;
    } catch {
      /* ignore invalid URL */
    }

    const cursor = parseResumeCursor(rawEventId, rawWatermark);
    const hasExplicitId = explicitConnId !== undefined && explicitConnId.length > 0;
    const connId = hasExplicitId ? explicitConnId! : `conn-${++connSeq}-${serverGen}`;
    const sess = getOrCreateSession(connId, hasExplicitId);
    const wasExpired = sess.expired;
    if (wasExpired) sess.generation++;
    const hadOwnedWorkBefore = sess.hadOwnedWork;

    // Cancel any pending disconnect lease timer and hand over from any prior socket on the same connId
    if (sess.leaseTimer !== undefined) {
      clearTimeout(sess.leaseTimer);
      sess.leaseTimer = undefined;
    }
    if (sess.activeConn) {
      sess.activeConn.close({ handover: true });
    }
    sess.expired = false;

    options.onConnect?.({
      ...(cursor.watermark !== undefined ? { lastWatermark: cursor.watermark } : {}),
      ...(cursor.rawEventId !== undefined ? { lastEventId: cursor.rawEventId } : {}),
      connId,
    });

    const onAbort = () => {
      closeConnection();
    };

    const closeConnection = (closeOpts?: { readonly handover?: boolean }) => {
      if (connectionClosed) return;
      connectionClosed = true;
      try {
        request.signal?.removeEventListener("abort", onAbort);
      } catch {
        /* ignore */
      }
      queue.length = 0;
      connections.delete(connection);
      if (sess.activeConn === connection) {
        sess.activeConn = undefined;
      }
      try {
        controller?.close();
      } catch {
        /* ignore */
      }
      maybeStopHeartbeat();

      if (!closeOpts?.handover && !closed) {
        if (disconnectGraceMs <= 0) {
          expireSession(sess);
        } else {
          if (sess.leaseTimer !== undefined) clearTimeout(sess.leaseTimer);
          sess.leaseTimer = setTimeout(() => {
            sess.leaseTimer = undefined;
            if (!closed && !sess.activeConn) {
              expireSession(sess);
            }
          }, disconnectGraceMs);
          (sess.leaseTimer as { unref?: () => void }).unref?.();
        }
      }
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
      connId,
      explicitConnId: hasExplicitId,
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
        sess.activeConn = connection;
        connections.add(connection);
        ensureHeartbeat();
        request.signal?.addEventListener("abort", onAbort, { once: true });

        // Choose which replay history to consult:
        // - Named sessions use their own scoped history
        // - Anonymous legacy callers (no connId) fall back to legacySession when resuming
        const replaySess = hasExplicitId ? sess : legacySession;
        const effectiveWm = replaySess.lastWatermark ?? serverWatermark ?? 0n;

        // Terminal frames have no sequence and cannot be reconstructed from history.
        const terminal = cursor.gen !== undefined || cursor.watermark !== undefined
          ? replaySess.backlog.splice(0).filter(item => item.eventId === undefined)
          : [];
        if (cursor.gen !== undefined) {
          // Sequence + generation cursor (`<gen>:<seq>`)
          sess.backlog.length = 0;
          if (!hasExplicitId) legacySession.backlog.length = 0;
          const genMismatch = cursor.gen !== serverGen;
          const seq = cursor.seq ?? 0;
          const cutsWereDisposed = wasExpired && hadOwnedWorkBefore;
          const needsResync =
            genMismatch || seq > replaySess.deliverySeq ||
            cutsWereDisposed ||
            (replaySess.evictedSeq > 0 && seq < replaySess.evictedSeq) ||
            (seq < replaySess.deliverySeq &&
              (replaySess.history.length === 0 || replaySess.history[0]!.seq > seq + 1));

          if (needsResync) {
            emitResync(connection, effectiveWm);
          } else {
            for (const item of replaySess.history) {
              if (item.seq > seq) {
                connection.enqueue(item.encoded, item.eventId);
              }
            }
          }
        } else if (cursor.watermark !== undefined) {
          // Legacy numeric watermark resume (`?lastWatermark=<n>` or numeric `Last-Event-ID`)
          const resumeWm = cursor.watermark;
          const targetWm = replaySess.lastWatermark ?? serverWatermark;
          if (wasExpired && hadOwnedWorkBefore) {
            sess.backlog.length = 0;
            emitResync(connection, effectiveWm);
          } else if (targetWm !== undefined && resumeWm < targetWm) {
            sess.backlog.length = 0;
            if (!hasExplicitId) legacySession.backlog.length = 0;
            const needsResync =
              (replaySess.evictedWatermark !== undefined &&
                resumeWm < replaySess.evictedWatermark) ||
              replaySess.history.length === 0 ||
              replaySess.history[0]!.watermark > resumeWm + 1n;
            if (needsResync) {
              emitResync(connection, targetWm);
            } else {
              for (const item of replaySess.history) {
                if (item.watermark > resumeWm) {
                  connection.enqueue(item.encoded, item.eventId);
                }
              }
            }
          }
        } else if (sess.backlog.length > 0) {
          const pending = sess.backlog.splice(0);
          for (const item of pending) connection.enqueue(item.encoded, item.eventId);
        } else if (!hasExplicitId && legacySession.backlog.length > 0) {
          const pending = legacySession.backlog.splice(0);
          for (const item of pending) connection.enqueue(item.encoded, item.eventId);
        }

        for (const item of terminal) connection.enqueue(item.encoded);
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
        ...reqCorsHeaders,
      },
    });
    return { response, connection };
  };

  const handleGet = (request: Request): Response => {
    const reqCorsHeaders = getCorsHeaders(request);
    if (closed) return new Response("closed", { status: 503, headers: reqCorsHeaders });
    if (request.signal?.aborted) return new Response(null, { status: 499, headers: reqCorsHeaders });
    return createConnection(request).response;
  };

  const isPlainObj = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === "object" && !Array.isArray(v);
  const isNonEmptyStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
  const isFiniteNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  const isOptStr = (v: unknown): boolean => v === undefined || typeof v === "string";
  const isOptNum = (v: unknown): boolean => v === undefined || isFiniteNum(v);
  const isValidPriorityVal = (v: unknown): boolean =>
    v === "critical" || v === "user-visible" || v === "background" || v === "idle";
  const isOptPriority = (v: unknown): boolean => v === undefined || isValidPriorityVal(v);
  const isValidParams = (v: unknown): boolean => {
    if (!isPlainObj(v)) return false;
    for (const val of Object.values(v)) {
      if (!Array.isArray(val)) return false;
    }
    return true;
  };
  const isValidMutOp = (v: unknown): boolean => v === "insert" || v === "update" || v === "delete";
  const isValidBaseVersion = (v: unknown): boolean =>
    v === undefined || typeof v === "string" || isFiniteNum(v);

  const isValidClientPayload = (value: unknown): value is ClientMessage => {
    if (!isPlainObj(value)) return false;
    switch (value.type) {
      case "subscribe":
        return (
          isNonEmptyStr(value.cutId) &&
          isNonEmptyStr(value.view) &&
          isValidParams(value.params) &&
          isOptNum(value.paramEpoch) &&
          isOptStr(value.planFingerprint) &&
          (value.projectionReuse === undefined ||
            (isPlainObj(value.projectionReuse) &&
              isOptStr(value.projectionReuse.source) &&
              isOptStr(value.projectionReuse.revision) &&
              isOptStr(value.projectionReuse.key) &&
              (value.projectionReuse.parts === undefined ||
                (Array.isArray(value.projectionReuse.parts) && value.projectionReuse.parts.length <= 8 &&
                  value.projectionReuse.parts.every(p => isPlainObj(p) && typeof p.source === "string" &&
                    typeof p.revision === "string" && Array.isArray(p.fields) && p.fields.length <= 64 &&
                    p.fields.every((f: unknown) => typeof f === "string")))))) &&
          isOptPriority(value.priority) &&
          isOptStr(value.clientId) &&
          (value.window === undefined ||
            (isPlainObj(value.window) &&
              isFiniteNum(value.window.requestId) &&
              isFiniteNum(value.window.limit)))
        );
      case "updateParams":
        return (
          isNonEmptyStr(value.cutId) &&
          isValidParams(value.params) &&
          isOptNum(value.paramEpoch) &&
          isOptNum(value.limit) &&
          isOptStr(value.clientId)
        );
      case "setLimit":
        return (
          isNonEmptyStr(value.cutId) &&
          isFiniteNum(value.limit) &&
          isOptNum(value.paramEpoch) &&
          isOptNum(value.requestId) &&
          isOptPriority(value.priority) &&
          isOptStr(value.clientId)
        );
      case "setPriority":
        return (
          isNonEmptyStr(value.cutId) &&
          isValidPriorityVal(value.priority) &&
          isOptNum(value.paramEpoch) &&
          isOptStr(value.clientId)
        );
      case "unsubscribe":
        return isNonEmptyStr(value.cutId) && isOptStr(value.clientId);
      case "presence":
        return (
          isNonEmptyStr(value.room) &&
          isNonEmptyStr(value.peerId) &&
          (value.op === "join" || value.op === "update" || value.op === "leave") &&
          (value.data === undefined || isPlainObj(value.data))
        );
      case "resync":
        return typeof value.lastWatermark === "string";
      case "mutate":
        return (
          isFiniteNum(value.clientSeq) &&
          isOptStr(value.clientId) &&
          isNonEmptyStr(value.table) &&
          isValidMutOp(value.op) &&
          typeof value.key === "string" &&
          isValidBaseVersion(value.baseVersion) &&
          isOptNum(value.baseClientSeq) &&
          (value.op === "delete" || isPlainObj(value.row))
        );
      case "mutateBatch":
        return (
          isFiniteNum(value.clientSeq) &&
          isOptStr(value.clientId) &&
          Array.isArray(value.ops) &&
          value.ops.every(
            (op) =>
              isPlainObj(op) &&
              isNonEmptyStr(op.table) &&
              isValidMutOp(op.op) &&
              typeof op.key === "string" &&
              isValidBaseVersion(op.baseVersion) &&
              isOptNum(op.baseClientSeq) &&
              (op.op === "delete" || isPlainObj(op.row)),
          )
        );
      case "action":
        return (
          isFiniteNum(value.clientSeq) &&
          isOptStr(value.clientId) &&
          isNonEmptyStr(value.action) &&
          (value.idempotent === undefined || typeof value.idempotent === "boolean")
        );
      default:
        return false;
    }
  };

  const resolvePostConnId = (
    request: Request,
    message: ClientMessage | undefined,
    commitMapping = true,
  ): string | undefined => {
    let headerConn =
      request.headers.get("x-uivm-conn-id")?.trim() ||
      request.headers.get("x-uivm-client-id")?.trim() ||
      undefined;
    if (!headerConn) {
      try {
        const url = new URL(request.url, "http://localhost");
        headerConn =
          url.searchParams.get("connId")?.trim() ||
          url.searchParams.get("clientId")?.trim() ||
          undefined;
      } catch {
        /* ignore */
      }
    }
    const msgClientId =
      message && "clientId" in message && typeof message.clientId === "string" && message.clientId.length > 0
        ? message.clientId
        : undefined;

    if (headerConn) {
      if (commitMapping && msgClientId) clientIdToConn.set(msgClientId, headerConn);
      return headerConn;
    }
    if (msgClientId) {
      const mapped = clientIdToConn.get(msgClientId);
      if (mapped) return mapped;
      if (sessions.has(msgClientId)) return msgClientId;
      // If there's a single legacy anonymous connection, associate this clientId with it
      const anonConns = [...connections].filter((c) => !c.explicitConnId);
      if (anonConns.length === 1) {
        if (commitMapping) clientIdToConn.set(msgClientId, anonConns[0]!.connId);
        return anonConns[0]!.connId;
      }
      return msgClientId;
    }
    // Legacy single-client fallback (no connId/clientId provided anywhere)
    if (connections.size === 1) {
      return connections.values().next().value!.connId;
    }
    const anonConns = [...connections].filter((c) => !c.explicitConnId);
    if (anonConns.length === 1) {
      return anonConns[0]!.connId;
    }
    return undefined;
  };

  const applyCors = (response: Response, reqCorsHeaders: Record<string, string>): Response => {
    const entries = Object.entries(reqCorsHeaders);
    if (entries.length === 0) return response;
    const headers = new Headers(response.headers);
    let mutated = false;
    for (const [k, v] of entries) {
      if (k === "vary") {
        const existing = headers.get("vary");
        if (!existing) {
          headers.set("vary", v);
          mutated = true;
        } else if (
          !existing
            .toLowerCase()
            .split(",")
            .map((s) => s.trim())
            .includes(v.toLowerCase())
        ) {
          headers.set("vary", `${existing}, ${v}`);
          mutated = true;
        }
      } else if (!headers.has(k)) {
        headers.set(k, v);
        mutated = true;
      }
    }
    if (!mutated) return response;
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };

  const trackInboundOwnership = (message: ClientMessage, connId: string | undefined) => {
    if (!connId) return;
    const sess = getOrCreateSession(connId, true);
    if (
      message.type === "subscribe" ||
      message.type === "updateParams" ||
      message.type === "setLimit" ||
      message.type === "setPriority"
    ) {
      cutOwners.set(message.cutId, connId);
      sess.hadOwnedWork = true;
    } else if (message.type === "unsubscribe") {
      if (cutOwners.get(message.cutId) === connId) {
        cutOwners.delete(message.cutId);
      }
    } else if (message.type === "presence") {
      if (message.op !== "leave") sess.hadOwnedWork = true;
    }
  };

  const controlMiddleware = options.control;

  const handlePost = async (request: Request): Promise<Response> => {
    const reqCorsHeaders = getCorsHeaders(request);
    if (closed) return new Response("closed", { status: 503, headers: reqCorsHeaders });
    if (request.signal?.aborted) return new Response(null, { status: 499, headers: reqCorsHeaders });
    const initialId = resolvePostConnId(request, undefined, false);
    const initialOwner = initialId ? sessions.get(initialId) : undefined;
    const initialGeneration = initialOwner?.generation;
    const declaredLen = request.headers.get("content-length");
    if (declaredLen && /^\d+$/.test(declaredLen) && Number(declaredLen) > maxBodyBytes) {
      return new Response(JSON.stringify({ ok: false, error: "Payload too large" }), {
        status: 413,
        headers: { "content-type": "application/json", ...reqCorsHeaders },
      });
    }
    let messages: ClientMessage[];
    try {
      const text = await request.text();
      if (request.signal?.aborted) return new Response(null, { status: 499, headers: reqCorsHeaders });
      if (encoder.encode(text).byteLength > maxBodyBytes) {
        return new Response(JSON.stringify({ ok: false, error: "Payload too large" }), {
          status: 413,
          headers: { "content-type": "application/json", ...reqCorsHeaders },
        });
      }
      const decoded = codec.decode(text);
      const list = Array.isArray(decoded) ? decoded : [decoded];
      for (const message of list) {
        if (!isValidClientPayload(message)) {
          return new Response(JSON.stringify({ ok: false, error: "Invalid client message" }), {
            status: 400,
            headers: { "content-type": "application/json", ...reqCorsHeaders },
          });
        }
      }
      messages = list as ClientMessage[];
    } catch (error) {
      if (request.signal?.aborted) {
        return new Response(null, { status: 499, headers: reqCorsHeaders });
      }
      return new Response(
        JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }),
        {
          status: 400,
          headers: { "content-type": "application/json", ...reqCorsHeaders },
        },
      );
    }

    // Resolve ownership before any async session lookup or delayed middleware.
    const owners = messages.map(message => {
      const id = resolvePostConnId(request, message, false);
      if (!id) return { id };
      const owner = id === initialId && initialOwner ? initialOwner : getOrCreateSession(id);
      if (!owner.expired && !owner.activeConn && owner.leaseTimer === undefined) {
        owner.leaseTimer = setTimeout(() => {
          if (!closed && !owner.activeConn) expireSession(owner);
        }, options.postLeaseMs ?? 30_000);
        (owner.leaseTimer as { unref?: () => void }).unref?.();
      }
      return { id, owner, generation: owner === initialOwner ? initialGeneration : owner.generation };
    });
    const session = options.getSession ? await options.getSession(request, messages) : undefined;
    if (closed) return new Response("closed", { status: 503, headers: reqCorsHeaders });
    if (request.signal?.aborted) return new Response(null, { status: 499, headers: reqCorsHeaders });

    const commitAndDeliver = (): Response => {
      if (closed) return new Response("closed", { status: 503, headers: reqCorsHeaders });
      if (request.signal?.aborted) return new Response(null, { status: 499, headers: reqCorsHeaders });
      for (const [index, message] of messages.entries()) {
        const { id, owner, generation } = owners[index]!;
        if ((owner && (owner.expired || owner.generation !== generation || sessions.get(owner.connId) !== owner)) ||
            resolvePostConnId(request, message, false) !== id) {
          return new Response("Connection expired", { status: 409, headers: reqCorsHeaders });
        }
        const ownerConnId = resolvePostConnId(request, message, true);
        trackInboundOwnership(message, ownerConnId);
        deliverInbound(message, ownerConnId, session);
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json", ...reqCorsHeaders },
      });
    };

    if (!controlMiddleware || controlMiddleware.length === 0) {
      return commitAndDeliver();
    }

    const ctx: ControlContext = {
      request,
      messages,
      connId: resolvePostConnId(request, messages[0], false),
      session,
    };

    const dispatch = (index: number): Promise<Response> => {
      if (index >= controlMiddleware.length) {
        return Promise.resolve(commitAndDeliver());
      }
      let nextCalled = false;
      const mw = controlMiddleware[index]!;
      return Promise.resolve().then(() =>
        mw(ctx, () => {
          if (nextCalled) {
            throw new Error("Control middleware called next() multiple times");
          }
          nextCalled = true;
          return dispatch(index + 1);
        }),
      );
    };

    const res = await dispatch(0);
    return applyCors(res, reqCorsHeaders);
  };

  const handle = (request: Request): Response | Promise<Response> => {
    const reqCorsHeaders = getCorsHeaders(request);
    if (request.method === "OPTIONS" && options.cors) {
      return new Response(null, { status: 204, headers: reqCorsHeaders });
    }
    if (request.method === "GET") return handleGet(request);
    if (request.method === "POST") return handlePost(request);
    return new Response("method not allowed", {
      status: 405,
      headers: { allow: "GET, POST", ...reqCorsHeaders },
    });
  };

  return {
    serverTransport,
    generation: serverGen,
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
      for (const sess of sessions.values()) {
        if (sess.leaseTimer !== undefined) {
          clearTimeout(sess.leaseTimer);
          sess.leaseTimer = undefined;
        }
      }
      for (const connection of [...connections]) connection.close();
      connections.clear();
      for (const sess of [...sessions.values()]) expireSession(sess);
      sessions.clear();
      cutOwners.clear();
      clientIdToConn.clear();
      listeners.clear();
      closeListeners.clear();
      pendingInbound.length = 0;
      legacySession.backlog.length = 0;
      legacySession.history.length = 0;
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
  /** Logical connection/client ID for per-connection SSE unicast ownership. Auto-generated when omitted. */
  readonly connId?: string;
  /** Alias for `connId`. */
  readonly clientId?: string;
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
  readonly connId: string;
  readonly status: TransportStatus;
  readonly lastWatermark: bigint | undefined;
  onStatusChange(listener: (status: TransportStatus) => void): () => void;
  /** Cancel queued unsent speculative POSTs from the prior session while preserving unsubscribes. */
  resetSession(): void;
  /** Force an immediate reconnect. */
  reconnect(): void;
  /** Close EventSource, clear reconnect timers, and detach listeners. */
  close(): void;
}

/**
 * Browser-side SSE + control POST transport matching `createSseTransportHandler`.
 * Tracks per-connection `connId`, delivery cursor, and `lastWatermark`, serializes
 * control POSTs, and settles pending mutations/actions on terminal POST failure.
 */
export function createSseTransport(options: SseClientTransportOptions): SseClientTransport {
  const codec = options.codec ?? defaultSocketCodec;
  const controlUrl = options.controlUrl ?? options.url;
  const connId =
    options.connId ?? options.clientId ?? `s${Math.random().toString(36).slice(2, 10)}`;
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
  let lastEventId: string | undefined;
  let source: EventSourceLike | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  let closed = false;
  let hiddenAt: number | undefined =
    hasDocument && document.visibilityState === "hidden" ? Date.now() : undefined;
  let dynamicHeaders: Record<string, string> = { ...(options.headers ?? {}) };
  let authRefreshInFlight: Promise<void> | undefined;
  let pendingPosts: unknown[] = [];
  type PriorityPost = Extract<ClientMessage, { type: "setPriority" }>;
  type PostLane = { done: Promise<void>; gen: number; pending?: PriorityPost };
  const lanes = new Map<string, PostLane>();
  const resolved = Promise.resolve();
  let sessionGen = 0;

  const activePosts = new Set<AbortController>();
  const abortPosts = () => {
    for (const ac of activePosts) ac.abort();
    activePosts.clear();
  };
  const isCleanup = (message: unknown) => (message as { type?: string } | null)?.type === "unsubscribe";

  const laneOf = (m: any): string | undefined =>
    typeof m?.cutId === "string"
      ? `c:${m.cutId}`
      : m?.type === "mutate" || m?.type === "mutateBatch"
        ? "@m"
        : undefined;

  const refreshAuth = (httpStatus: number, gen: number): Promise<void> => {
    if (!authRefreshInFlight) {
      authRefreshInFlight = Promise.resolve()
        .then(() => gen === sessionGen && !closed ? options.onAuthExpired!(httpStatus) : undefined)
        .then((nextHeaders) => {
          if (gen !== sessionGen || closed) return;
          if (nextHeaders) dynamicHeaders = { ...dynamicHeaders, ...nextHeaders };
          resetAndConnect();
        })
        .finally(() => {
          if (gen === sessionGen) authRefreshInFlight = undefined;
        });
    }
    return authRefreshInFlight;
  };

  const setStatus = (next: TransportStatus) => {
    if (status === next) return;
    status = next;
    notifyAll(statusListeners, next);
  };

  const buildStreamUrl = (): string => {
    const parts: string[] = [`connId=${encodeURIComponent(connId)}`];
    if (lastEventId !== undefined) parts.push(`lastEventId=${encodeURIComponent(lastEventId)}`);
    if (lastWatermark !== undefined) parts.push(`lastWatermark=${lastWatermark.toString()}`);
    const sep = options.url.includes("?") ? "&" : "?";
    return `${options.url}${sep}${parts.join("&")}`;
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

  const reportError = (error: unknown, kind: "decode" | "sse" | "send") => {
    try {
      const result = options.onError?.(error, kind);
      if (result != null) void Promise.resolve(result).catch(() => {});
    } catch { /* observer */ }
  };

  const handleOpen = () => {
    if (closed) return;
    attempt = 0;
    for (const msg of pendingPosts.splice(0)) postMessage(msg);
    setStatus("open");
  };

  const handleMessage = (event: { data?: unknown; lastEventId?: string }) => {
    if (closed || typeof event.data !== "string") return;
    let decoded: unknown;
    try {
      decoded = codec.decode(event.data);
    } catch (error) {
      reportError(error, "decode");
      return;
    }
    // Advance cursor ONLY after successful decode!
    if (typeof event.lastEventId === "string" && event.lastEventId.length > 0) {
      lastEventId = event.lastEventId;
      if (/^\d+$/.test(event.lastEventId)) lastWatermark = maxWm(lastWatermark, BigInt(event.lastEventId));
    }
    if (isFrameMessage(decoded)) {
      notePayload(decoded.frame, event.data);
      lastWatermark = maxWm(lastWatermark, decoded.frame.watermark);
    }
    notifyAll(listeners, decoded);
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
    unrefTimer(reconnectTimer);
  };

  const handleError = (event: unknown) => {
    if (closed) return;
    reportError(event, "sse");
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
      reportError(new Error("EventSource unavailable"), "sse");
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

  const failPost = (message: unknown, error: unknown) => {
    if (closed) return;
    reportError(error, "send");
    const frameMsg = createPostFailureFrame(message, error, lastWatermark ?? 0n);
    if (frameMsg) notifyAll(listeners, frameMsg);
  };

  const postErr = (status: number) => new Error(`SSE control POST failed (${status})`);

  const sendOnePost = async (message: unknown, gen: number): Promise<void> => {
    if (closed) return;
    if (!fetchFn) {
      failPost(message, new Error("fetch unavailable"));
      return;
    }
    const ac = new AbortController();
    if (!isCleanup(message)) activePosts.add(ac);
    try {
      const body = codec.encode(message);
      const postOnce = () =>
        fetchFn(controlUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-uivm-conn-id": connId,
            ...dynamicHeaders,
          },
          ...(options.withCredentials ? { credentials: "include" as const } : {}),
          signal: ac.signal,
          body,
        });

      let res = await postOnce();
      if (closed || gen !== sessionGen) return;
      if ((res.status === 401 || res.status === 403) && options.onAuthExpired) {
        await refreshAuth(res.status, gen);
        if (closed || gen !== sessionGen) return;
        res = await postOnce();
        if (closed || gen !== sessionGen) return;
      }
      if (!res.ok) failPost(message, postErr(res.status));
    } catch (error) {
      if (gen === sessionGen) failPost(message, error);
    } finally {
      activePosts.delete(ac);
    }
  };

  const postMessage = (message: unknown) => {
    if (closed) return;
    const gen = sessionGen;
    const lane = laneOf(message);
    const run = (): Promise<void> | undefined => {
      const post = tail?.pending ?? message;
      if (tail) tail.pending = undefined;
      if (!closed && (gen === sessionGen || isCleanup(post))) return sendOnePost(post, gen);
    };
    let tail: PostLane | undefined;
    if (!lane) {
      void resolved.then(run);
      return;
    }
    const prev = lanes.get(lane);
    // During route swaps a cut can be parked and reclaimed synchronously.
    // Only replace a queued priority at the tail, never an in-flight POST.
    const priority = (message as ClientMessage).type === "setPriority" ? message as PriorityPost : undefined;
    if (priority && prev?.pending && prev.gen === gen &&
        prev.pending.paramEpoch === priority.paramEpoch && prev.pending.clientId === priority.clientId) {
      prev.pending = priority;
      return;
    }
    const next = (prev?.done ?? resolved).then(run, run);
    tail = { done: next, gen, pending: priority };
    lanes.set(lane, tail);
    const cleanup = () => {
      if (lanes.get(lane) === tail) lanes.delete(lane);
    };
    void next.then(cleanup, cleanup);
  };

  const resetAndConnect = () => {
    clearTimer();
    attempt = 0;
    connect();
  };

  const handleVisibilityChange = () => {
    if (closed) return;
    const state = typeof document !== "undefined" ? document.visibilityState : "visible";
    if (state === "hidden") {
      hiddenAt ??= Date.now();
      return;
    }
    if (state === "visible") {
      const elapsed = hiddenAt !== undefined ? Date.now() - hiddenAt : 0;
      hiddenAt = undefined;
      if (elapsed >= staleAfterMs || status !== "open") resetAndConnect();
    }
  };

  const handleOnline = () => {
    if (!closed && status !== "open") resetAndConnect();
  };

  const toggleDomListeners = (attach: boolean) => {
    const m = attach ? "addEventListener" : "removeEventListener";
    if (reconnectOnVisible && hasDocument) document[m]("visibilitychange", handleVisibilityChange);
    if (hasWindow && autoReconnect) window[m]("online", handleOnline);
  };

  toggleDomListeners(true);
  connect();

  return {
    connId,
    send(message) {
      if (closed) return;
      if (status !== "open") {
        pendingPosts.push(message);
        return;
      }
      postMessage(message);
    },
    onMessage: (listener) => addSub(listeners, listener),
    onStatusChange: (listener) => addSub(statusListeners, listener),
    resetSession() {
      if (closed) return;
      sessionGen++;
      lanes.delete("@m");
      pendingPosts = pendingPosts.filter(isCleanup);
      authRefreshInFlight = undefined;
      dynamicHeaders = { ...(options.headers ?? {}) };
      abortPosts();
    },
    reconnect() {
      if (!closed) resetAndConnect();
    },
    close() {
      if (closed) return;
      closed = true;
      toggleDomListeners(false);
      pendingPosts.length = 0;
      lanes.clear();
      abortPosts();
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
