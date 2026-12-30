import type {
  ClientMessage,
  ServerMessage,
  ServerTransportRouting,
  Transport,
  TransportStatus,
} from "../../transport.js";
import { TRANSPORT_ROUTING } from "../../transport-internal.js";
import {
  isClientHelloPacket,
  type AcceptedConnection,
  type ClientPacket,
  type ConnectionOptions,
  type ServerMessagePacket,
  type ServerPacket,
} from "../../protocol/envelope.js";

/** Physical peer endpoint bridged into `createConnectionHub`. */
export interface ConnectionPeer {
  send(packet: ServerPacket): void;
  close(code?: number, reason?: string): void;
  /** Optional live outbound buffered bytes reported by the underlying socket (e.g. `ws.bufferedAmount`). */
  readonly bufferedBytes?: number;
  /** Optional live outbound queued packet count reported by the underlying transport. */
  readonly queuedPackets?: number;
}

export interface AttachPeerOptions {
  /**
   * Optional pre-bound logical connection identity (used e.g. by Cloudflare Durable Object
   * hibernation wake-up when a WebSocket completed `hello` prior to hibernation).
   */
  readonly prebound?: {
    readonly connId?: string;
    readonly resumeToken?: string;
  };
}

/** Per-socket control handle returned by `hub.attachPeer(...)`. */
export interface AttachedPeerHandle {
  isAttached(): boolean;
  getConnId(): string | undefined;
  getResumeToken(): string | undefined;
  receive(packet: ClientPacket): void;
  emitResync(watermark?: bigint): void;
  disconnect(): void;
}

export interface ConnectionHub<S = unknown> {
  /** Server-side Transport carrying `[TRANSPORT_ROUTING]` for `createServer` / `server.attachTransport`. */
  readonly serverTransport: Transport;
  /** Unique server generation identifier for resume cursor validation. */
  readonly generation: string;
  /** Attach a physical peer bound to an authenticated session and `sessionKey`. */
  attachPeer(
    peer: ConnectionPeer,
    accepted: AcceptedConnection<S>,
    options?: AttachPeerOptions,
  ): AttachedPeerHandle;
  /** Close all active peers, cancel all lease timers, and shut down the hub. */
  close(): void;
}

interface HistoryEntry {
  readonly sequence: number;
  readonly watermark: bigint;
  readonly packet: ServerMessagePacket;
}

interface PeerAttachment<S> {
  readonly peer: ConnectionPeer;
  readonly accepted: AcceptedConnection<S>;
  conn?: LogicalConnection<S>;
  socketGen: number;
  detached: boolean;
}

interface LogicalConnection<S> {
  readonly connId: string;
  readonly resumeToken: string;
  readonly sessionKey: string;
  session: S;
  activePeer?: PeerAttachment<S>;
  socketGen: number;
  deliverySeq: number;
  evictedSeq: number;
  lastWatermark?: bigint;
  readonly history: HistoryEntry[];
  backlog: ServerPacket[];
  leaseTimer?: ReturnType<typeof setTimeout>;
  expired: boolean;
  closedNotified: boolean;
}

const randomId = (): string => {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID().replace(/-/g, "");
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 12)}`;
};

const unrefTimer = (timer: unknown): void => {
  (timer as { unref?: () => void } | undefined)?.unref?.();
};

const isReplayableFrame = (message: ServerMessage): boolean => {
  const cutId = message.frame.cutId;
  return (
    cutId !== "@ack" &&
    cutId !== "@action" &&
    cutId !== "@resync" &&
    !cutId.startsWith("@presence:")
  );
};

const makeResyncPacket = (watermark: bigint): ServerMessagePacket => ({
  kind: "message",
  message: {
    type: "frame",
    frame: {
      cutId: "@resync",
      watermark,
      deltas: [],
    },
  },
});

/**
 * Reusable server-side multi-client connection engine implementing `Transport` +
 * `[TRANSPORT_ROUTING]: ServerTransportRouting`.
 *
 * Shared across WebSocket, MessagePort/SharedWorker, Cloudflare Durable Objects,
 * and Effect transports so session-bound resume tokens, bounded replay history,
 * reconnect leases, physical socket generation guards, presence broadcast, and
 * slow-peer overflow isolation stay consistent across every transport.
 */
export function createConnectionHub<S = unknown>(
  options: ConnectionOptions = {},
): ConnectionHub<S> {
  const historySize = Math.max(0, options.historySize ?? 256);
  const reconnectLeaseMs = Math.max(0, options.reconnectLeaseMs ?? 0);
  const maxQueueSize = Math.max(1, options.maxQueueSize ?? 1000);
  const maxBufferedBytes =
    options.maxBufferedBytes !== undefined
      ? Math.max(1, options.maxBufferedBytes)
      : undefined;

  const generation = `g_${randomId().slice(0, 16)}`;

  const listeners = new Set<(message: ClientMessage) => void>();
  const closeListeners = new Set<(connId: string) => void>();
  const connections = new Map<string, LogicalConnection<S>>();
  const tokenToConn = new Map<string, LogicalConnection<S>>();
  const cutOwners = new Map<string, string>();
  const clientIdToConn = new Map<string, string>();
  const pendingInbound: Array<{
    readonly message: ClientMessage;
    readonly connId: string;
    readonly session: S;
  }> = [];

  let closed = false;
  let connSeq = 0;
  let serverWatermark: bigint | undefined;
  let activeInboundConnId: string | undefined;
  let activeInboundSession: unknown;

  const cleanupOwnership = (connId: string) => {
    for (const [cutId, owner] of [...cutOwners]) {
      if (owner === connId) cutOwners.delete(cutId);
    }
    for (const [cid, owner] of [...clientIdToConn]) {
      if (owner === connId) clientIdToConn.delete(cid);
    }
  };

  const expireConnection = (conn: LogicalConnection<S>) => {
    if (conn.leaseTimer !== undefined) {
      clearTimeout(conn.leaseTimer);
      conn.leaseTimer = undefined;
    }
    if (conn.expired && conn.closedNotified) return;
    conn.expired = true;
    conn.backlog.length = 0;
    conn.history.length = 0;
    connections.delete(conn.connId);
    if (tokenToConn.get(conn.resumeToken) === conn) {
      tokenToConn.delete(conn.resumeToken);
    }
    cleanupOwnership(conn.connId);
    for (let i = pendingInbound.length - 1; i >= 0; i--) {
      if (pendingInbound[i]!.connId === conn.connId) pendingInbound.splice(i, 1);
    }

    if (!conn.closedNotified) {
      conn.closedNotified = true;
      for (const listener of [...closeListeners]) {
        try {
          listener(conn.connId);
        } catch {
          /* ignore listener errors */
        }
      }
    }
  };

  const disconnectSlowPeer = (conn: LogicalConnection<S>, reason: string) => {
    const active = conn.activePeer;
    conn.activePeer = undefined;
    conn.socketGen += 1;
    if (active) {
      active.detached = true;
      try {
        active.peer.close(1008, reason);
      } catch {
        /* ignore close errors */
      }
    }
    expireConnection(conn);
  };

  const deliverPacket = (conn: LogicalConnection<S>, packet: ServerPacket): boolean => {
    if (closed || conn.expired) return false;
    const active = conn.activePeer;
    if (active) {
      if (
        maxBufferedBytes !== undefined &&
        active.peer.bufferedBytes !== undefined &&
        active.peer.bufferedBytes > maxBufferedBytes
      ) {
        disconnectSlowPeer(conn, "Slow consumer: maxBufferedBytes exceeded");
        return false;
      }
      if (
        active.peer.queuedPackets !== undefined &&
        active.peer.queuedPackets >= maxQueueSize
      ) {
        disconnectSlowPeer(conn, "Slow consumer: maxQueueSize exceeded");
        return false;
      }
      try {
        active.peer.send(packet);
        return true;
      } catch {
        disconnectSlowPeer(conn, "Peer send failed");
        return false;
      }
    }

    if (conn.backlog.length >= maxQueueSize) {
      expireConnection(conn);
      return false;
    }
    conn.backlog.push(packet);
    return true;
  };

  const deliverInbound = (message: ClientMessage, connId: string, session: S) => {
    if (closed) return;
    if (listeners.size === 0) {
      if (pendingInbound.length >= maxQueueSize) pendingInbound.shift();
      pendingInbound.push({ message, connId, session });
      return;
    }
    const prevConn = activeInboundConnId;
    const prevSession = activeInboundSession;
    activeInboundConnId = connId;
    activeInboundSession = session;
    try {
      for (const listener of [...listeners]) {
        listener(message);
      }
    } finally {
      activeInboundConnId = prevConn;
      activeInboundSession = prevSession;
    }
  };

  const trackInboundOwnership = (message: ClientMessage, connId: string) => {
    if (
      "clientId" in message &&
      typeof message.clientId === "string" &&
      message.clientId.length > 0
    ) {
      clientIdToConn.set(message.clientId, connId);
    }
    if (
      message.type === "subscribe" ||
      message.type === "updateParams" ||
      message.type === "setLimit" ||
      message.type === "setPriority"
    ) {
      cutOwners.set(message.cutId, connId);
    } else if (message.type === "unsubscribe") {
      if (cutOwners.get(message.cutId) === connId) {
        cutOwners.delete(message.cutId);
      }
    }
  };

  const inferOwnerConnId = (message: ServerMessage): string | undefined => {
    const { cutId, clientId, deltas } = message.frame;
    if (cutId.startsWith("@presence:")) return undefined;
    if (cutId === "@ack" || cutId === "@action") {
      if (clientId) {
        const mapped = clientIdToConn.get(clientId);
        if (mapped) return mapped;
        if (connections.has(clientId)) return clientId;
      }
      return undefined;
    }
    if (cutId === "@planFallback") {
      const targetCut = deltas[0]?.path?.[0];
      if (typeof targetCut === "string") {
        return cutOwners.get(targetCut);
      }
      return undefined;
    }
    return cutOwners.get(cutId);
  };

  const sendToConn = (explicitConnId: string | undefined, message: ServerMessage) => {
    if (closed) return;
    const wm = message.frame.watermark;
    if (serverWatermark === undefined || wm > serverWatermark) {
      serverWatermark = wm;
    }

    // Presence frames broadcast to every currently active connection (never replayable).
    if (message.frame.cutId.startsWith("@presence:")) {
      const packet: ServerMessagePacket = { kind: "message", message };
      for (const conn of [...connections.values()]) {
        if (!conn.expired && conn.activePeer) {
          deliverPacket(conn, packet);
        }
      }
      return;
    }

    const targetConnId = explicitConnId ?? inferOwnerConnId(message);
    if (targetConnId === undefined) return;
    const conn = connections.get(targetConnId);
    if (!conn || conn.expired) return;

    if (isReplayableFrame(message)) {
      conn.deliverySeq += 1;
      const seq = conn.deliverySeq;
      if (conn.lastWatermark === undefined || wm > conn.lastWatermark) {
        conn.lastWatermark = wm;
      }
      const packet: ServerMessagePacket = {
        kind: "message",
        sequence: seq,
        message,
      };
      if (historySize > 0) {
        conn.history.push({ sequence: seq, watermark: wm, packet });
        while (conn.history.length > historySize) {
          const evicted = conn.history.shift();
          if (evicted && evicted.sequence > conn.evictedSeq) {
            conn.evictedSeq = evicted.sequence;
          }
        }
      }
      deliverPacket(conn, packet);
      return;
    }

    deliverPacket(conn, { kind: "message", message });
  };

  const createLogicalConnection = (
    accepted: AcceptedConnection<S>,
    prebound?: AttachPeerOptions["prebound"],
  ): LogicalConnection<S> => {
    const requestedConnId = prebound?.connId;
    const connId =
      requestedConnId && !connections.has(requestedConnId)
        ? requestedConnId
        : `c_${++connSeq}_${generation}`;
    const requestedToken = prebound?.resumeToken;
    const resumeToken =
      requestedToken && !tokenToConn.has(requestedToken)
        ? requestedToken
        : `rt_${randomId()}`;
    const conn: LogicalConnection<S> = {
      connId,
      resumeToken,
      sessionKey: accepted.sessionKey,
      session: accepted.session,
      socketGen: 0,
      deliverySeq: 0,
      evictedSeq: 0,
      history: [],
      backlog: [],
      expired: false,
      closedNotified: false,
    };
    connections.set(connId, conn);
    tokenToConn.set(resumeToken, conn);
    return conn;
  };

  const bindAttachmentToConn = (
    attachment: PeerAttachment<S>,
    conn: LogicalConnection<S>,
  ) => {
    if (conn.leaseTimer !== undefined) {
      clearTimeout(conn.leaseTimer);
      conn.leaseTimer = undefined;
    }
    conn.socketGen += 1;
    const prior = conn.activePeer;
    if (prior && prior !== attachment) {
      prior.detached = true;
      try {
        prior.peer.close(1000, "Superseded by resumed connection");
      } catch {
        /* ignore */
      }
    }
    conn.activePeer = attachment;
    conn.session = attachment.accepted.session;
    attachment.conn = conn;
    attachment.socketGen = conn.socketGen;
  };

  const serverTransport: Transport = {
    send(message) {
      sendToConn(undefined, message as ServerMessage);
    },
    onMessage(listener) {
      listeners.add(listener);
      if (pendingInbound.length > 0) {
        const queued = pendingInbound.splice(0);
        for (const item of queued) {
          if (!connections.has(item.connId)) continue;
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
      const conn = connections.get(connId);
      if (!conn) return;
      const active = conn.activePeer;
      conn.activePeer = undefined;
      conn.socketGen += 1;
      if (active) {
        active.detached = true;
        try {
          active.peer.close(1000, "Closed by server");
        } catch {
          /* ignore */
        }
      }
      expireConnection(conn);
    },
  };

  Object.defineProperty(serverTransport, TRANSPORT_ROUTING, {
    value: routing,
    enumerable: false,
  });

  const attachPeer = (
    peer: ConnectionPeer,
    accepted: AcceptedConnection<S>,
    attachOptions?: AttachPeerOptions,
  ): AttachedPeerHandle => {
    const attachment: PeerAttachment<S> = {
      peer,
      accepted,
      socketGen: 0,
      detached: false,
    };

    if (attachOptions?.prebound && !closed) {
      const conn = createLogicalConnection(accepted, attachOptions.prebound);
      bindAttachmentToConn(attachment, conn);
    }

    const disconnect = () => {
      if (attachment.detached) return;
      attachment.detached = true;
      const conn = attachment.conn;
      if (!conn || conn.expired) return;

      // Physical socket generation guard: a stale socket's close event
      // MUST NEVER close or start a lease timer on a resumed replacement socket.
      if (conn.activePeer !== attachment || conn.socketGen !== attachment.socketGen) {
        return;
      }

      conn.activePeer = undefined;
      if (closed) return;

      if (reconnectLeaseMs <= 0) {
        expireConnection(conn);
        return;
      }

      if (conn.leaseTimer !== undefined) clearTimeout(conn.leaseTimer);
      conn.leaseTimer = setTimeout(() => {
        conn.leaseTimer = undefined;
        if (!closed && !conn.activePeer && !conn.expired) {
          expireConnection(conn);
        }
      }, reconnectLeaseMs);
      unrefTimer(conn.leaseTimer);
    };

    const emitResync = (watermark?: bigint) => {
      const conn = attachment.conn;
      if (!conn || conn.expired || attachment.detached) return;
      const wm = watermark ?? conn.lastWatermark ?? serverWatermark ?? 0n;
      deliverPacket(conn, makeResyncPacket(wm));
    };

    const receive = (packet: ClientPacket) => {
      if (closed || attachment.detached) return;

      if (isClientHelloPacket(packet)) {
        if (packet.version !== 1) {
          attachment.detached = true;
          try {
            peer.close(1002, "Unsupported protocol version");
          } catch {
            /* ignore */
          }
          return;
        }

        const candidate =
          packet.resumeToken !== undefined
            ? tokenToConn.get(packet.resumeToken)
            : undefined;
        const canResume =
          candidate !== undefined &&
          !candidate.expired &&
          candidate.sessionKey === accepted.sessionKey;

        // Repeated hello on a persistent port may start a fresh session.
        if (attachment.conn && (!canResume || candidate !== attachment.conn)) {
          attachment.conn.activePeer = undefined;
          expireConnection(attachment.conn);
        }
        if (canResume) {
          const conn = candidate;
          bindAttachmentToConn(attachment, conn);
          const cursor = packet.cursor;
          // Keep terminal results queued through replay, including a history gap.
          conn.backlog = conn.backlog.filter(
            (p) => p.kind !== "message" || p.sequence === undefined,
          );
          const seq = cursor?.sequence ?? 0;
          const hasGap =
            (cursor !== undefined && cursor.generation !== generation) ||
            seq < conn.evictedSeq ||
            seq > conn.deliverySeq ||
            (seq < conn.deliverySeq &&
              (!conn.history.length || conn.history[0]!.sequence > seq + 1));

          if (!deliverPacket(conn, {
            kind: "ready",
            version: 1,
            resumeToken: conn.resumeToken,
            resumed: !hasGap,
            generation,
          })) return;
          if (hasGap) {
            deliverPacket(conn, makeResyncPacket(conn.lastWatermark ?? serverWatermark ?? 0n));
          } else {
            for (const entry of conn.history) {
              if (attachment.detached) return;
              if (entry.sequence > seq && !deliverPacket(conn, entry.packet)) return;
            }
          }
          while (!attachment.detached && conn.backlog.length) {
            if (!deliverPacket(conn, conn.backlog.shift()!)) return;
          }
          return;
        }

        // Fresh connection (initial connect, expired lease, unknown token, or foreign sessionKey).
        const attemptedResume =
          packet.resumeToken !== undefined || packet.cursor !== undefined;
        const conn = createLogicalConnection(accepted);
        bindAttachmentToConn(attachment, conn);

        if (
          !deliverPacket(conn, {
            kind: "ready",
            version: 1,
            resumeToken: conn.resumeToken,
            resumed: false,
            generation,
          })
        ) {
          return;
        }
        if (attemptedResume) {
          deliverPacket(conn, makeResyncPacket(serverWatermark ?? 0n));
        }
        return;
      }

      // ClientMessagePacket
      const conn = attachment.conn;
      if (!conn || conn.expired) {
        attachment.detached = true;
        try {
          peer.close(1002, "Expected hello packet before messages");
        } catch {
          /* ignore */
        }
        return;
      }

      trackInboundOwnership(packet.message, conn.connId);
      deliverInbound(packet.message, conn.connId, conn.session);
    };

    return {
      isAttached: () => !closed && !attachment.detached &&
        attachment.conn?.activePeer === attachment && !attachment.conn.expired,
      getConnId: () => attachment.conn?.connId,
      getResumeToken: () => attachment.conn?.resumeToken,
      receive,
      emitResync,
      disconnect,
    };
  };

  const close = () => {
    if (closed) return;
    closed = true;
    for (const conn of [...connections.values()]) {
      if (conn.leaseTimer !== undefined) {
        clearTimeout(conn.leaseTimer);
        conn.leaseTimer = undefined;
      }
      const active = conn.activePeer;
      conn.activePeer = undefined;
      conn.socketGen += 1;
      if (active) {
        active.detached = true;
        try {
          active.peer.close(1001, "Server shutting down");
        } catch {
          /* ignore */
        }
      }
      expireConnection(conn);
    }
    connections.clear();
    tokenToConn.clear();
    cutOwners.clear();
    clientIdToConn.clear();
    pendingInbound.length = 0;
    listeners.clear();
    closeListeners.clear();
  };

  return {
    serverTransport,
    generation,
    attachPeer,
    close,
  };
}
