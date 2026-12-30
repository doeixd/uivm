/**
 * Offline mutation queue + reconnect replay (#6) and multi-tab BroadcastChannel
 * synchronization (#7) for `@doeixd/uivm`.
 */
import { deepEquals } from "@tanstack/db";
import {
  AsyncResult,
  IvmOfflineError,
  Option,
  clock,
  decodeDeltaFrame,
  parseDeltaFrame,
  stringifyDeltaFrame,
  type DeltaFrame,
} from "@doeixd/uivm-core";
import { cleanRow } from "./collections.js";
import type { IvmClient } from "./client.js";
import { getTableMeta, type Table } from "./query.js";
import type { ClientMessage, ServerMessage, Transport, TransportStatus } from "./transport.js";

// ---------------------------------------------------------------------------
// #6: Offline mutation queue + automatic reconnect replay
// ---------------------------------------------------------------------------

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface ActionClientMessageLike {
  readonly type: "action";
  readonly clientSeq: number;
  readonly clientId?: string;
  readonly action: string;
  readonly input: unknown;
  readonly idempotent?: boolean;
}

export type QueuedMutationMessage =
  | Extract<ClientMessage, { type: "mutate" } | { type: "mutateBatch" }>
  | ActionClientMessageLike;

export interface OfflineTransportOptions {
  /** Optional persistent backing store (e.g. `localStorage`). */
  readonly storage?: StorageLike;
  /** Storage key when `storage` is provided. Defaults to `"uivm:offline-queue"`. */
  readonly storageKey?: string;
  /** Re-send active `subscribe` cuts when returning online. Defaults to `true`. */
  readonly resubscribeOnReconnect?: boolean;
  /** Re-enqueue in-flight unacknowledged mutations when connection drops. Defaults to `true`. */
  readonly retryUnackedOnDrop?: boolean;
  /** Maximum queued mutations before oldest entries are dropped. Defaults to `500`. */
  readonly maxQueueSize?: number;
  /** Start in an explicit online/offline state (defaults to checking `base.status`). */
  readonly initialOnline?: boolean;
  /**
   * Automatically listen to browser `window` `"online"` / `"offline"` events when
   * `typeof window !== "undefined"` and `initialOnline` is omitted. Defaults to `true`.
   */
  readonly autoDetectOnline?: boolean;
}

export interface OfflineTransport extends Transport {
  readonly status: TransportStatus;
  readonly lastWatermark: bigint | undefined;
  /** Number of mutations currently buffered offline. */
  queuedCount(): number;
  /** Snapshot of queued mutation messages in FIFO order. */
  queuedMutations(): readonly QueuedMutationMessage[];
  /** Manually trigger replay of queued mutations if online. */
  flushQueue(): void;
  /** Subscribe to queue length changes. */
  onQueueChange(listener: (count: number) => void): () => void;
  /** Subscribe to online/offline status transitions. */
  onStatusChange(listener: (status: TransportStatus) => void): () => void;
  /** Explicitly toggle online/offline state (useful for navigator.onLine hooks or tests). */
  setOnline(online: boolean): void;
  /** Detach listeners from the underlying transport. */
  close(): void;
}

type StatusObservableTransport = Transport & {
  onStatusChange?: (listener: (status: TransportStatus) => void) => () => void;
};

const unsubSafe = (sub: any): void => {
  try {
    if (typeof sub === "function") sub();
    else if (typeof sub?.unsubscribe === "function") sub.unsubscribe();
  } catch {
    /* ignore */
  }
};

const clearStorageKey = (storage: StorageLike | undefined, key: string): void => {
  if (!storage) return;
  try {
    if (storage.removeItem) storage.removeItem(key);
    else storage.setItem(key, "[]");
  } catch {
    /* ignore */
  }
};

const upsertLocal = (coll: any, key: string, cleaned: Record<string, unknown>): void => {
  const existing = coll.get(key);
  if (existing) {
    if (deepEquals(cleanRow(existing as Record<string, unknown>), cleaned)) return;
    coll.update(key, (draft: Record<string, unknown>) => {
      for (const k of Object.keys(draft)) if (!k.startsWith("$") && !(k in cleaned)) delete draft[k];
      Object.assign(draft, cleaned);
    });
  } else {
    coll.insert(cleaned);
  }
};

const isActionMessage = (msg: unknown): msg is ActionClientMessageLike =>
  msg !== null &&
  typeof msg === "object" &&
  (msg as { type?: unknown }).type === "action" &&
  typeof (msg as { clientSeq?: unknown }).clientSeq === "number";

const isMutationMessage = (msg: ClientMessage | ActionClientMessageLike): msg is QueuedMutationMessage =>
  msg.type === "mutate" || msg.type === "mutateBatch";

export function createOfflineTransport(
  base: StatusObservableTransport,
  options: OfflineTransportOptions = {},
): OfflineTransport {
  const storage = options.storage;
  const storageKey = options.storageKey ?? "uivm:offline-queue";
  const resubscribe = options.resubscribeOnReconnect ?? true;
  const retryUnacked = options.retryUnackedOnDrop ?? true;
  const maxQueueSize = Math.max(1, options.maxQueueSize ?? 500);

  const listeners = new Set<(message: ServerMessage) => void>();
  const queueListeners = new Set<(count: number) => void>();
  const statusListeners = new Set<(status: TransportStatus) => void>();
  const currentStatus = (): TransportStatus =>
    closed ? "closed" : online ? (base.status ?? "open") : "reconnecting";
  const notifyStatus = () => {
    const s = currentStatus();
    for (const l of [...statusListeners]) l(s);
  };
  const activeCuts = new Map<
    string,
    { readonly view: string; params: Record<string, readonly unknown[]>; paramEpoch?: number; limit?: number }
  >();
  const inFlight = new Map<string, QueuedMutationMessage>();
  const mutationKey = (clientSeq: number, clientId?: string) => `${clientId ?? ""}:${clientSeq}`;

  let queue: QueuedMutationMessage[] = [];
  if (storage) {
    try {
      const raw = storage.getItem(storageKey);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) queue = parsed as QueuedMutationMessage[];
      }
    } catch {
      /* ignore corrupt storage */
    }
  }

  const shouldAutoDetect =
    options.autoDetectOnline !== false &&
    options.initialOnline === undefined &&
    typeof window !== "undefined" &&
    typeof window.addEventListener === "function";

  let online =
    options.initialOnline !== undefined
      ? options.initialOnline
      : (base.status === undefined || base.status === "open") &&
        (!shouldAutoDetect || typeof navigator === "undefined" || navigator.onLine !== false);
  let closed = false;

  const persistQueue = () => {
    if (!storage) return;
    if (queue.length === 0) {
      clearStorageKey(storage, storageKey);
      return;
    }
    try {
      storage.setItem(storageKey, JSON.stringify(queue));
    } catch {
      /* ignore */
    }
  };

  const notifyQueue = () => {
    persistQueue();
    const count = queue.length;
    for (const listener of [...queueListeners]) listener(count);
  };

  const enqueue = (msg: QueuedMutationMessage, front = false) => {
    const key = mutationKey(msg.clientSeq, msg.clientId);
    if (queue.some((item) => mutationKey(item.clientSeq, item.clientId) === key)) return;
    if (queue.length >= maxQueueSize) queue.shift();
    if (front) queue.unshift(msg);
    else queue.push(msg);
    notifyQueue();
  };

  const sendLiveMutation = (msg: QueuedMutationMessage) => {
    const key = mutationKey(msg.clientSeq, msg.clientId);
    inFlight.set(key, msg);
    try {
      base.send(msg as unknown as ClientMessage);
    } catch {
      inFlight.delete(key);
      enqueue(msg, true);
    }
  };

  const synthesizeOfflineActionError = (msg: ActionClientMessageLike) => {
    const wm = base.lastWatermark ?? 0n;
    const frame: DeltaFrame = {
      cutId: "@action",
      watermark: wm,
      ...(msg.clientId !== undefined ? { clientId: msg.clientId } : {}),
      deltas: [
        {
          path: [msg.action || "@action"],
          value: AsyncResult.fail(
            new IvmOfflineError({
              message: "Action requires an active network connection",
            }),
            { waiting: false, previousSuccess: Option.none() },
          ),
          weight: -1,
          clock: clock(wm, msg.clientSeq),
          ackClientSeq: msg.clientSeq,
        },
      ],
    };
    const serverMsg: ServerMessage = { type: "frame", frame };
    for (const listener of [...listeners]) listener(serverMsg);
  };

  const flushQueue = () => {
    if (closed || !online || queue.length === 0) return;
    const pending = queue.splice(0);
    notifyQueue();
    for (const msg of pending) {
      if (!online || closed) {
        enqueue(msg);
        continue;
      }
      sendLiveMutation(msg);
    }
  };

  const handleOnlineTransition = (nextOnline: boolean) => {
    if (closed || online === nextOnline) return;
    online = nextOnline;
    notifyStatus();
    if (!online) {
      if (retryUnacked && inFlight.size > 0) {
        // Move unacked in-flight mutations back to the front of the queue in clientSeq order
        const unacked = [...inFlight.values()].sort((a, b) => a.clientSeq - b.clientSeq);
        inFlight.clear();
        for (let i = unacked.length - 1; i >= 0; i--) {
          enqueue(unacked[i]!, true);
        }
      }
      return;
    }
    if (resubscribe) {
      for (const [cutId, info] of activeCuts) {
        try {
          base.send({
            type: "subscribe",
            cutId,
            view: info.view,
            params: info.params,
            ...(info.paramEpoch !== undefined ? { paramEpoch: info.paramEpoch } : {}),
          });
          if (info.limit !== undefined) {
            base.send({
              type: "setLimit",
              cutId,
              limit: info.limit,
              ...(info.paramEpoch !== undefined ? { paramEpoch: info.paramEpoch } : {}),
            });
          }
        } catch {
          /* ignore */
        }
      }
    }
    flushQueue();
  };

  // Auto-flush persisted offline mutations loaded from storage when starting online
  if (online && queue.length > 0) {
    queueMicrotask(() => {
      if (!closed && online && queue.length > 0) flushQueue();
    });
  }

  const unsubBase = base.onMessage((message: ServerMessage) => {
    if (closed) return;
    if (
      message &&
      message.type === "frame" &&
      (message.frame.cutId === "@ack" || message.frame.cutId === "@action")
    ) {
      const ackClientId = message.frame.clientId;
      for (const delta of message.frame.deltas) {
        if (delta.ackClientSeq === undefined) continue;
        if (ackClientId !== undefined) {
          inFlight.delete(mutationKey(delta.ackClientSeq, ackClientId));
        } else {
          // Backwards-compat for transports/mocks that omit frame.clientId
          for (const [k, pending] of [...inFlight]) {
            if (pending.clientSeq === delta.ackClientSeq) inFlight.delete(k);
          }
        }
      }
    }
    for (const listener of [...listeners]) listener(message);
  });

  const unsubStatus = base.onStatusChange?.((status) => {
    handleOnlineTransition(status === "open");
  });

  let unsubWindow: (() => void) | undefined;
  if (shouldAutoDetect) {
    const onWindowOnline = () => handleOnlineTransition(true);
    const onWindowOffline = () => handleOnlineTransition(false);
    window.addEventListener("online", onWindowOnline);
    window.addEventListener("offline", onWindowOffline);
    unsubWindow = () => {
      try {
        window.removeEventListener("online", onWindowOnline);
        window.removeEventListener("offline", onWindowOffline);
      } catch {
        /* ignore */
      }
    };
  }

  return {
    send(message) {
      if (closed) return;
      if (isActionMessage(message)) {
        if (!online) {
          if (message.idempotent === true) {
            enqueue(message);
          } else {
            synthesizeOfflineActionError(message);
          }
          return;
        }
        if (message.idempotent === true) {
          if (queue.length === 0) {
            sendLiveMutation(message);
          } else {
            enqueue(message);
            flushQueue();
          }
        } else {
          // Non-idempotent actions are never placed in `inFlight` or queued on drop
          // to prevent double-executing side effects after reconnect.
          try {
            base.send(message as unknown as ClientMessage);
          } catch {
            synthesizeOfflineActionError(message);
          }
        }
        return;
      }
      const msg = message as ClientMessage;
      if (msg.type === "subscribe") {
        activeCuts.set(msg.cutId, {
          view: msg.view,
          params: msg.params,
          ...(msg.paramEpoch !== undefined ? { paramEpoch: msg.paramEpoch } : {}),
          ...(msg.window?.limit !== undefined ? { limit: msg.window.limit } : {}),
        });
        if (online) base.send(msg);
        return;
      }
      if (msg.type === "updateParams") {
        const existing = activeCuts.get(msg.cutId);
        if (existing) {
          existing.params = msg.params;
          if (msg.paramEpoch !== undefined) existing.paramEpoch = msg.paramEpoch;
          const lim = (msg as { limit?: number }).limit;
          if (lim !== undefined) existing.limit = lim;
        }
        if (online) base.send(msg);
        return;
      }
      if (msg.type === "setLimit") {
        const existing = activeCuts.get(msg.cutId);
        if (existing) existing.limit = msg.limit;
        if (online) base.send(msg);
        return;
      }
      if (msg.type === "unsubscribe") {
        activeCuts.delete(msg.cutId);
        if (online) base.send(msg);
        return;
      }
      if (isMutationMessage(msg)) {
        // Never bypass a non-empty queue (proven via OfflineQueueFixed.tla): preserves strict FIFO order.
        if (online && queue.length === 0) {
          sendLiveMutation(msg);
        } else {
          enqueue(msg);
          if (online) flushQueue();
        }
        return;
      }
      if (online) base.send(message);
    },
    onMessage(listener) {
      listeners.add(listener as (message: ServerMessage) => void);
      return () => listeners.delete(listener as (message: ServerMessage) => void);
    },
    get status(): TransportStatus {
      return currentStatus();
    },
    get lastWatermark() {
      return base.lastWatermark;
    },
    queuedCount: () => queue.length,
    queuedMutations: () => [...queue],
    flushQueue,
    onQueueChange(listener) {
      queueListeners.add(listener);
      return () => queueListeners.delete(listener);
    },
    onStatusChange(listener) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    setOnline(nextOnline: boolean) {
      handleOnlineTransition(nextOnline);
    },
    close() {
      if (closed) return;
      closed = true;
      notifyStatus();
      unsubBase();
      unsubStatus?.();
      unsubWindow?.();
      listeners.clear();
      queueListeners.clear();
      statusListeners.clear();
      activeCuts.clear();
      inFlight.clear();
    },
  };
}

// ---------------------------------------------------------------------------
// #7: Multi-tab BroadcastChannel sync (local tables + shared upstream cuts)
// ---------------------------------------------------------------------------

export interface BroadcastChannelLike {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  removeEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  close(): void;
}

export type BroadcastChannelCtorLike = new (name: string) => BroadcastChannelLike;

const randomTabId = (): string =>
  `tab-${Math.random().toString(36).slice(2, 10)}-${Date.now().toString(36)}`;

export interface BroadcastLocalSyncOptions {
  /** BroadcastChannel name. Defaults to `"uivm:local"`. */
  readonly channelName?: string;
  /** Optional explicit list of local tables to sync (defaults to all local tables on `client`). */
  readonly tables?: readonly (Table<any, "local", any> | string)[];
  /** Custom BroadcastChannel constructor (defaults to `globalThis.BroadcastChannel`). */
  readonly channelCtor?: BroadcastChannelCtorLike;
  /** Optional explicit tab identifier. */
  readonly tabId?: string;
}

interface LocalSyncPacket {
  readonly __uivmLocalSync: true;
  readonly tabId: string;
  readonly table: string;
  readonly changes: ReadonlyArray<
    | { readonly type: "insert" | "update"; readonly key: string; readonly value: Record<string, unknown> }
    | { readonly type: "delete"; readonly key: string }
  >;
}

/**
 * Mirrors local TanStack DB tables (`localTable` / `localSingleton`) across
 * browser tabs using `BroadcastChannel`, with automatic loop prevention.
 */
export function attachBroadcastSync(
  client: IvmClient,
  options: BroadcastLocalSyncOptions = {},
): { readonly tabId: string; close(): void } {
  const Ctor =
    options.channelCtor ??
    (globalThis.BroadcastChannel as unknown as BroadcastChannelCtorLike | undefined);
  const tabId = options.tabId ?? randomTabId();
  if (!Ctor) {
    return { tabId, close() {} };
  }

  const channel = new Ctor(options.channelName ?? "uivm:local");
  const allLocalNames = Object.keys(client.inspect().localTables);
  const localMetas = (client as unknown as { localMetas?: ReadonlyMap<string, { broadcast?: boolean }> })
    .localMetas;
  const optedInNames = localMetas
    ? allLocalNames.filter((n) => localMetas.get(n)?.broadcast === true)
    : [];
  const tableNames = options.tables
    ? options.tables.map((t) => (typeof t === "string" ? t : getTableMeta(t).name))
    : optedInNames.length > 0
      ? optedInNames
      : allLocalNames;

  let applyingRemote = false;
  let closed = false;
  const unsubs: Array<() => void> = [];

  for (const name of tableNames) {
    const coll = client.localTable(name);
    if (!coll) continue;
    const sub = coll.subscribeChanges((changes: any[]) => {
      if (closed || applyingRemote || changes.length === 0) return;
      const serialized = changes.map((c: any) =>
        c.type === "delete"
          ? { type: "delete" as const, key: String(c.key) }
          : {
              type: c.type as "insert" | "update",
              key: String(c.key),
              value: cleanRow((c.value ?? {}) as Record<string, unknown>),
            },
      );
      const packet: LocalSyncPacket = {
        __uivmLocalSync: true,
        tabId,
        table: name,
        changes: serialized,
      };
      channel.postMessage(packet);
    });
    unsubs.push(() => unsubSafe(sub));
  }

  const onMessage = (event: { data: unknown }) => {
    if (closed) return;
    const data = event.data as LocalSyncPacket | undefined;
    if (!data || data.__uivmLocalSync !== true || data.tabId === tabId) return;
    const coll = client.localTable(data.table);
    if (!coll) return;
    applyingRemote = true;
    try {
      for (const change of data.changes) {
        if (change.type === "delete") {
          if (coll.has(change.key)) coll.delete(change.key);
        } else {
          upsertLocal(coll, change.key, cleanRow(change.value));
        }
      }
    } finally {
      applyingRemote = false;
    }
  };

  channel.addEventListener("message", onMessage);

  return {
    tabId,
    close() {
      if (closed) return;
      closed = true;
      for (const unsub of unsubs.splice(0)) unsub();
      try {
        channel.removeEventListener("message", onMessage);
        channel.close();
      } catch {
        /* ignore */
      }
    },
  };
}

// ---- Multi-tab shared upstream transport (Leader / Follower over BroadcastChannel)

type TabRelayPacket =
  | { readonly __uivmRelay: true; readonly kind: "client"; readonly tabId: string; readonly message: ClientMessage }
  | { readonly __uivmRelay: true; readonly kind: "frame"; readonly targetTabId: string; readonly frameJson: string }
  | { readonly __uivmRelay: true; readonly kind: "bye"; readonly tabId: string };

export interface BroadcastLeaderOptions {
  readonly role: "leader";
  readonly upstream: Transport;
  readonly channelName?: string;
  readonly channelCtor?: BroadcastChannelCtorLike;
  readonly tabId?: string;
}

export interface BroadcastFollowerOptions {
  readonly role: "follower";
  readonly channelName?: string;
  readonly channelCtor?: BroadcastChannelCtorLike;
  readonly tabId?: string;
}

export interface BroadcastTabTransport extends Transport {
  readonly role: "leader" | "follower";
  readonly tabId: string;
  close(): void;
}

/**
 * Shares a single upstream transport across browser tabs via `BroadcastChannel`:
 * - Leader tab connects to the real server (`upstream`) and multiplexes follower cuts/mutations.
 * - Follower tabs talk to the leader over `BroadcastChannel` with zero extra SSE/WS connections.
 */
export function createBroadcastTabTransport(
  options: BroadcastLeaderOptions | BroadcastFollowerOptions,
): BroadcastTabTransport {
  const Ctor =
    options.channelCtor ??
    (globalThis.BroadcastChannel as unknown as BroadcastChannelCtorLike | undefined);
  const tabId = options.tabId ?? randomTabId();
  if (!Ctor) {
    throw new Error("BroadcastChannel is not available in this environment");
  }

  const channel = new Ctor(options.channelName ?? "uivm:transport");
  const listeners = new Set<(message: ServerMessage) => void>();
  let lastWatermark: bigint | undefined;
  let closed = false;

  const makeBase = (
    role: "leader" | "follower",
    send: Transport["send"],
    getStatus: () => TransportStatus,
    getWatermark: () => bigint | undefined,
    onClose: () => void,
  ): BroadcastTabTransport => ({
    role,
    tabId,
    send,
    onMessage(listener) {
      listeners.add(listener as (message: ServerMessage) => void);
      return () => listeners.delete(listener as (message: ServerMessage) => void);
    },
    get status() {
      return closed ? "closed" : getStatus();
    },
    get lastWatermark() {
      return getWatermark();
    },
    close() {
      if (closed) return;
      closed = true;
      listeners.clear();
      onClose();
    },
  });

  if (options.role === "follower") {
    const onChannel = (event: { data: unknown }) => {
      if (closed) return;
      const packet = event.data as TabRelayPacket | undefined;
      if (!packet || packet.__uivmRelay !== true || packet.kind !== "frame" || packet.targetTabId !== tabId) return;
      const frame = parseDeltaFrame(packet.frameJson);
      if (lastWatermark === undefined || frame.watermark > lastWatermark) lastWatermark = frame.watermark;
      const msg: ServerMessage = { type: "frame", frame };
      for (const listener of [...listeners]) listener(msg);
    };
    channel.addEventListener("message", onChannel);

    return makeBase(
      "follower",
      (message) => {
        if (!closed) channel.postMessage({ __uivmRelay: true, kind: "client", tabId, message: message as ClientMessage });
      },
      () => "open",
      () => lastWatermark,
      () => {
        try {
          channel.postMessage({ __uivmRelay: true, kind: "bye", tabId });
          channel.removeEventListener("message", onChannel);
          channel.close();
        } catch {
          /* ignore */
        }
      },
    );
  }

  // Leader mode: owns `upstream` and namespaces follower cutIds + clientSeqs cleanly.
  const upstream = options.upstream;
  const followerSeqMap = new Map<number, { tabId: string; followerSeq: number }>();
  const followerCuts = new Map<string, Set<string>>();
  let leaderSeqOffset = 1_000_000;

  const prefixCut = (followerTabId: string, cutId: string) => `__tab:${followerTabId}::${cutId}`;
  const parsePrefixedCut = (cutId: string): { tabId: string; localCutId: string } | undefined => {
    if (!cutId.startsWith("__tab:")) return undefined;
    const sep = cutId.indexOf("::");
    return sep === -1 ? undefined : { tabId: cutId.slice(6, sep), localCutId: cutId.slice(sep + 2) };
  };
  const forwardFollowerFrame = (targetTabId: string, frame: DeltaFrame) => {
    channel.postMessage({ __uivmRelay: true, kind: "frame", targetTabId, frameJson: stringifyDeltaFrame(frame) });
  };

  const unsubUpstream = upstream.onMessage((message: ServerMessage) => {
    if (closed || !message || message.type !== "frame") return;
    const frame = message.frame;
    if (lastWatermark === undefined || frame.watermark > lastWatermark) lastWatermark = frame.watermark;

    if (frame.cutId === "@ack" || frame.cutId === "@action") {
      const leaderDeltas = [];
      const followerBuckets = new Map<string, (typeof frame.deltas)[number][]>();
      for (const delta of frame.deltas) {
        const mapped = delta.ackClientSeq !== undefined ? followerSeqMap.get(delta.ackClientSeq) : undefined;
        if (mapped) {
          followerSeqMap.delete(delta.ackClientSeq!);
          let bucket = followerBuckets.get(mapped.tabId);
          if (!bucket) followerBuckets.set(mapped.tabId, (bucket = []));
          bucket.push({ ...delta, ackClientSeq: mapped.followerSeq });
        } else {
          leaderDeltas.push(delta);
        }
      }
      for (const [targetTabId, deltas] of followerBuckets) forwardFollowerFrame(targetTabId, { ...frame, deltas });
      if (leaderDeltas.length > 0) {
        const msg: ServerMessage = { type: "frame", frame: { ...frame, deltas: leaderDeltas } };
        for (const listener of [...listeners]) listener(msg);
      }
      return;
    }

    const parsed = parsePrefixedCut(frame.cutId);
    if (parsed) {
      forwardFollowerFrame(parsed.tabId, { ...frame, cutId: parsed.localCutId });
      return;
    }
    for (const listener of [...listeners]) listener(message);
  });

  const onChannel = (event: { data: unknown }) => {
    if (closed) return;
    const packet = event.data as TabRelayPacket | undefined;
    if (!packet || packet.__uivmRelay !== true) return;
    if (packet.kind === "bye") {
      const cuts = followerCuts.get(packet.tabId);
      if (cuts) {
        followerCuts.delete(packet.tabId);
        for (const upstreamCutId of cuts) upstream.send({ type: "unsubscribe", cutId: upstreamCutId });
      }
      for (const [seq, info] of [...followerSeqMap]) {
        if (info.tabId === packet.tabId) followerSeqMap.delete(seq);
      }
      return;
    }
    if (packet.kind !== "client" || packet.tabId === tabId) return;
    const msg = packet.message;
    if (msg.type === "subscribe") {
      const upstreamCutId = prefixCut(packet.tabId, msg.cutId);
      let cuts = followerCuts.get(packet.tabId);
      if (!cuts) followerCuts.set(packet.tabId, (cuts = new Set()));
      cuts.add(upstreamCutId);
      upstream.send({ ...msg, cutId: upstreamCutId });
    } else if (msg.type === "updateParams") {
      upstream.send({ ...msg, cutId: prefixCut(packet.tabId, msg.cutId) });
    } else if (msg.type === "unsubscribe") {
      const upstreamCutId = prefixCut(packet.tabId, msg.cutId);
      followerCuts.get(packet.tabId)?.delete(upstreamCutId);
      upstream.send({ ...msg, cutId: upstreamCutId });
    } else if (msg.type === "mutate" || msg.type === "mutateBatch" || isActionMessage(msg)) {
      const mappedSeq = ++leaderSeqOffset;
      followerSeqMap.set(mappedSeq, { tabId: packet.tabId, followerSeq: msg.clientSeq });
      upstream.send({ ...msg, clientSeq: mappedSeq } as ClientMessage);
    }
  };
  channel.addEventListener("message", onChannel);

  return makeBase(
    "leader",
    (message) => {
      if (!closed) upstream.send(message);
    },
    () => upstream.status ?? "open",
    () => lastWatermark ?? upstream.lastWatermark,
    () => {
      unsubUpstream();
      followerSeqMap.clear();
      followerCuts.clear();
      try {
        channel.removeEventListener("message", onChannel);
        channel.close();
      } catch {
        /* ignore */
      }
    },
  );
}

export { decodeDeltaFrame };

// ---------------------------------------------------------------------------
// Local table / localSingleton persistence (`localStorage` / custom StorageLike)
// ---------------------------------------------------------------------------

export interface PersistLocalTableOptions {
  /** Backing storage (defaults to `globalThis.localStorage`). */
  readonly storage?: StorageLike;
  /** Storage key (defaults to `"uivm:local:<tableName>"`). */
  readonly key?: string;
  /** Optional prefix prepended to `key` (e.g. `"uivm:user_42:"`). */
  readonly storagePrefix?: string;
}

export interface LocalPersistenceHandle {
  /** Detach persistence listeners. */
  close(): void;
  /** Remove the currently active persisted storage key. */
  clear(): void;
  /**
   * Re-prefix future reads/writes (e.g. during `client.resetSession`) and
   * hydrate any rows already persisted under the new prefixed key.
   */
  setPrefix(prefix: string): void;
}

/**
 * Hydrates a `localTable` or `localSingleton` synchronously from storage on
 * startup and persists subsequent changes automatically (works seamlessly
 * alongside `attachBroadcastSync` for cross-tab theme/filter persistence).
 */
export function persistLocalTable(
  client: IvmClient,
  table: Table<any, "local", any> | string,
  options: PersistLocalTableOptions = {},
): LocalPersistenceHandle {
  const name = typeof table === "string" ? table : getTableMeta(table).name;
  const meta = typeof table === "string" ? undefined : getTableMeta(table);
  const storage =
    options.storage ??
    (typeof globalThis !== "undefined" && "localStorage" in globalThis
      ? (globalThis.localStorage as StorageLike)
      : undefined);
  const baseKey = options.key ?? `uivm:local:${name}`;
  let prefix = options.storagePrefix ?? "";
  const fullKey = () => `${prefix}${baseKey}`;
  const coll = client.localTable(name);

  if (!storage || !coll) {
    return {
      close() {},
      clear: () => clearStorageKey(storage, fullKey()),
      setPrefix(nextPrefix: string) {
        prefix = nextPrefix;
      },
    };
  }

  let applying = false;
  let closed = false;

  const hydrateFromStorage = () => {
    if (closed) return;
    try {
      const raw = storage.getItem(fullKey());
      if (raw) {
        const parsed = JSON.parse(raw);
        const rows: Record<string, unknown>[] = Array.isArray(parsed)
          ? parsed
          : parsed && typeof parsed === "object"
            ? [parsed as Record<string, unknown>]
            : [];
        if (rows.length > 0) {
          applying = true;
          try {
            for (const item of rows) {
              if (!item || typeof item !== "object" || Array.isArray(item)) continue;
              const cleaned = cleanRow(item);
              const rowKey = meta ? String(meta.getKey(cleaned)) : String(cleaned.id ?? "singleton");
              if (rowKey && rowKey !== "undefined") upsertLocal(coll, rowKey, cleaned);
            }
          } finally {
            applying = false;
          }
        }
      }
    } catch {
      /* ignore corrupt storage */
    }
  };

  hydrateFromStorage();

  const save = () => {
    if (closed || applying) return;
    try {
      storage.setItem(fullKey(), JSON.stringify(coll.toArray.map((r) => cleanRow(r as Record<string, unknown>))));
    } catch {
      /* ignore quota errors */
    }
  };

  const sub = coll.subscribeChanges(save);
  return {
    close() {
      if (closed) return;
      closed = true;
      unsubSafe(sub);
    },
    clear: () => clearStorageKey(storage, fullKey()),
    setPrefix(nextPrefix: string) {
      prefix = nextPrefix;
      hydrateFromStorage();
    },
  };
}
