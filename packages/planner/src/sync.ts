/**
 * Offline mutation queue + reconnect replay (#6) and multi-tab BroadcastChannel
 * synchronization (#7) for `@doeixd/uivm`.
 */
import { deepEquals } from "@tanstack/db";
import {
  IvmOfflineError,
  AsyncResult,
  decodeDeltaFrame,
  parseDeltaFrame,
  stringifyDeltaFrame,
  type DeltaFrame,
} from "@doeixd/uivm-core";
import { cleanRow } from "./collections.js";
import type { IvmClient } from "./client.js";
import { getTableMeta, type Table } from "./query.js";
import { compactObj } from "./scheduler.js";
import type { ClientMessage, ServerMessage, Transport, TransportStatus } from "./transport.js";
import { createPostFailureFrame } from "./transport-internal.js";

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
  /** Clear session-scoped queued mutations/cuts and forward to wrapped base transport if present. */
  resetSession?(): void;
  /** Detach listeners from the underlying transport. */
  close(): void;
}

type StatusObservableTransport = Transport & {
  setOfflineReplay?: (enabled: boolean) => void;
  onStatusChange?: (listener: (status: TransportStatus) => void) => () => void;
};

const notifyAll = <T>(set: Set<(value: T) => void>, value: T): void => {
  for (const listener of [...set]) listener(value);
};

const addSub = <T>(set: Set<T>, listener: T): (() => void) => {
  set.add(listener);
  return () => set.delete(listener);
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
  if (retryUnacked) base.setOfflineReplay?.(true);
  const maxQueueSize = Math.max(1, options.maxQueueSize ?? 500);

  const listeners = new Set<(message: ServerMessage) => void>();
  const queueListeners = new Set<(count: number) => void>();
  const statusListeners = new Set<(status: TransportStatus) => void>();
  const currentStatus = (): TransportStatus =>
    closed ? "closed" : online ? (base.status ?? "open") : "reconnecting";
  const notifyStatus = () => notifyAll(statusListeners, currentStatus());
  const activeCuts = new Map<
    string,
    {
      sent: boolean;
      readonly view: string;
      params: Record<string, readonly unknown[]>;
      paramEpoch?: number;
      limit?: number;
      windowRequestId?: number;
      clientId?: string;
      priority?: string;
      planFingerprint?: string;
    }
  >();
  // A transport that resumes cuts itself still needs controls issued while offline.
  const pendingControls = new Map<string, Map<string, ClientMessage>>();
  const inFlight = new Map<string, QueuedMutationMessage>();
  const mutationKey = (clientSeq: number, clientId?: string) => `${clientId ?? ""}:${clientSeq}`;
  let replaying = false;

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
    notifyAll(queueListeners, queue.length);
  };

  const enqueue = (msg: QueuedMutationMessage, front = false) => {
    // Atomic retries require an explicit, still-valid operation receipt. Never
    // persist or automatically replay an uncertain operation on another session.
    if (msg.type === "mutateBatch" && msg.ops.some(op => op.op === "atomic")) {
      const failure = createPostFailureFrame(msg, new IvmOfflineError({
        message: "Atomic outcome uncertain. Retry the same operation after reconnecting.",
      }), base.lastWatermark ?? 0n);
      if (failure) notifyAll(listeners, failure);
      return;
    }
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
      replaying = false;
      enqueue(msg, true);
    }
  };

  const synthesizeOfflineActionError = (msg: ActionClientMessageLike) => {
    const serverMsg = createPostFailureFrame(
      msg,
      new IvmOfflineError({ message: "Action requires network" }),
      base.lastWatermark ?? 0n,
    );
    if (!serverMsg) return;
    notifyAll(listeners, serverMsg);
  };

  const flushQueue = () => {
    if (closed || !online || queue.length === 0 || inFlight.size > 0) return;
    const next = queue.shift()!;
    replaying = true;
    notifyQueue();
    sendLiveMutation(next);
  };

  const handleOnlineTransition = (nextOnline: boolean) => {
    if (closed || online === nextOnline) return;
    online = nextOnline;
    notifyStatus();
    if (!online) {
      replaying = false;
      if (!retryUnacked) inFlight.clear();
      else if (inFlight.size > 0) {
        // Move unacked in-flight mutations back to the front of the queue in clientSeq order
        const unacked = [...inFlight.values()].sort((a, b) => a.clientSeq - b.clientSeq);
        inFlight.clear();
        for (let i = unacked.length - 1; i >= 0; i--) {
          enqueue(unacked[i]!, true);
        }
      }
      return;
    }
    for (const [cutId, info] of activeCuts) {
      if (resubscribe || !info.sent) {
        const meta = compactObj({ paramEpoch: info.paramEpoch, clientId: info.clientId, priority: info.priority });
        const replayWindow =
          info.limit !== undefined && info.limit > 0 && info.windowRequestId !== undefined
            ? { requestId: info.windowRequestId, limit: info.limit }
            : undefined;
        try {
          base.send(
            compactObj({
              type: "subscribe",
              cutId,
              view: info.view,
              params: info.params,
              planFingerprint: info.planFingerprint,
              window: replayWindow,
              ...meta,
            }) as unknown as ClientMessage,
          );
          info.sent = true;
          if (info.limit !== undefined && !replayWindow) {
            base.send(
              compactObj({ type: "setLimit", cutId, limit: info.limit, requestId: info.windowRequestId, ...meta }) as unknown as ClientMessage,
            );
          }
        } catch {
          info.sent = false;
        }
      }
    }
    for (const [cutId, controls] of pendingControls) {
      for (const [type, control] of controls) {
        try {
          base.send(control);
          controls.delete(type);
        } catch {
          break;
        }
      }
      if (!controls.size) pendingControls.delete(cutId);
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
    let acked = false;
    if (
      message &&
      message.type === "frame" &&
      (message.frame.cutId === "@ack" || message.frame.cutId === "@action")
    ) {
      const ackClientId = message.frame.clientId;
      for (const delta of message.frame.deltas) {
        if (delta.ackClientSeq === undefined) continue;
        acked = true;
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
    notifyAll(listeners, message);
    if (acked && !closed && online && inFlight.size === 0) {
      if (queue.length > 0) flushQueue();
      else replaying = false;
    }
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

  const dispatchQueued = (msg: QueuedMutationMessage) => {
    if (online && queue.length === 0 && !replaying) {
      sendLiveMutation(msg);
    } else {
      enqueue(msg);
      if (online) flushQueue();
    }
  };

  return {
    send(message) {
      if (closed) return;
      if (isActionMessage(message)) {
        if (message.idempotent === true) {
          dispatchQueued(message);
        } else if (!online) {
          synthesizeOfflineActionError(message);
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
      const msg = message as ClientMessage & { readonly clientId?: string };
      if (msg.type === "subscribe") {
        pendingControls.delete(msg.cutId);
        activeCuts.set(
          msg.cutId,
          compactObj({
            sent: false,
            view: msg.view,
            params: msg.params,
            paramEpoch: msg.paramEpoch,
            limit: msg.window?.limit,
            windowRequestId: msg.window?.requestId,
            clientId: msg.clientId,
            priority: msg.priority,
            planFingerprint: msg.planFingerprint,
          }) as typeof activeCuts extends Map<string, infer V> ? V : never,
        );
      } else if (msg.type === "updateParams" || msg.type === "setLimit" || msg.type === "setPriority") {
        const existing = activeCuts.get(msg.cutId);
        if (existing) {
          const prevEpoch = existing.paramEpoch;
          if (msg.paramEpoch !== undefined) {
            existing.paramEpoch = msg.paramEpoch;
            if (prevEpoch !== undefined && msg.paramEpoch !== prevEpoch) {
              existing.windowRequestId = undefined;
            }
          }
          if (msg.clientId !== undefined) existing.clientId = msg.clientId;
          if (msg.type === "updateParams") {
            existing.params = msg.params;
            existing.windowRequestId = undefined;
            const lim = (msg as { limit?: number }).limit;
            if (lim !== undefined) existing.limit = lim;
          } else if (msg.type === "setLimit") {
            existing.limit = msg.limit;
            existing.windowRequestId = msg.requestId;
            // Window priority applies only to this response. Keep resident priority for replay.
          } else {
            existing.priority = msg.priority;
          }
        }
      } else if (msg.type === "unsubscribe") {
        if (!online && !resubscribe && activeCuts.get(msg.cutId)?.sent) {
          pendingControls.set(msg.cutId, new Map([[msg.type, msg]]));
        }
        activeCuts.delete(msg.cutId);
      } else if (isMutationMessage(msg)) {
        // Never bypass a non-empty queue (proven via OfflineQueueFixed.tla): preserves strict FIFO order.
        dispatchQueued(msg);
        return;
      }
      if (online) {
        base.send(message);
        if (msg.type === "subscribe") {
          const info = activeCuts.get(msg.cutId);
          if (info) info.sent = true;
        }
      } else if (!resubscribe && (msg.type === "updateParams" || msg.type === "setLimit" || msg.type === "setPriority")
        && activeCuts.get(msg.cutId)?.sent) {
        let pending = pendingControls.get(msg.cutId);
        if (!pending) pendingControls.set(msg.cutId, pending = new Map());
        if (msg.type === "updateParams") pending.delete("setLimit");
        pending.delete(msg.type);
        pending.set(msg.type, msg);
      }
    },
    onMessage: (listener) => addSub(listeners, listener as (message: ServerMessage) => void),
    get status(): TransportStatus {
      return currentStatus();
    },
    get lastWatermark() {
      return base.lastWatermark;
    },
    queuedCount: () => queue.length,
    queuedMutations: () => [...queue],
    flushQueue,
    onQueueChange: (listener) => addSub(queueListeners, listener),
    onStatusChange: (listener) => addSub(statusListeners, listener),
    setOnline(nextOnline: boolean) {
      handleOnlineTransition(nextOnline);
    },
    resetSession() {
      activeCuts.clear();
      pendingControls.clear();
      inFlight.clear();
      replaying = false;
      if (queue.length > 0) {
        queue = [];
        notifyQueue();
      }
      (base as { resetSession?: () => void }).resetSession?.();
    },
    close() {
      if (closed) return;
      closed = true;
      notifyStatus();
      if (retryUnacked) base.setOfflineReplay?.(false);
      unsubBase();
      unsubStatus?.();
      unsubWindow?.();
      listeners.clear();
      queueListeners.clear();
      statusListeners.clear();
      activeCuts.clear();
      pendingControls.clear();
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
const resolveBroadcastCtor = (
  ctor?: BroadcastChannelCtorLike,
): BroadcastChannelCtorLike | undefined =>
  ctor ?? (globalThis.BroadcastChannel as unknown as BroadcastChannelCtorLike | undefined);

const closeChannelSafe = (
  channel: BroadcastChannelLike,
  onMessage: (event: { data: unknown }) => void,
): void => {
  try {
    channel.removeEventListener("message", onMessage);
    channel.close();
  } catch {
    /* ignore */
  }
};

export function attachBroadcastSync(
  client: IvmClient,
  options: BroadcastLocalSyncOptions = {},
): { readonly tabId: string; close(): void } {
  const Ctor = resolveBroadcastCtor(options.channelCtor);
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
      closeChannelSafe(channel, onMessage);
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
  const Ctor = resolveBroadcastCtor(options.channelCtor);
  const tabId = options.tabId ?? randomTabId();
  if (!Ctor) {
    throw new Error("BroadcastChannel unavailable");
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
    onMessage: (listener) => addSub(listeners, listener as (message: ServerMessage) => void),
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
      notifyAll(listeners, { type: "frame", frame });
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
        } catch {
          /* ignore */
        }
        closeChannelSafe(channel, onChannel);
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
          let value = delta.value;
          if (delta.path[0] === "@atomic" && AsyncResult.isSuccess(value)) {
            const receipt = value.value as { affected?: string[] };
            if (Array.isArray(receipt?.affected)) {
              const affected = receipt.affected.flatMap(id => {
                const parsed = parsePrefixedCut(id);
                return parsed?.tabId === mapped.tabId ? [parsed.localCutId] : [];
              });
              value = AsyncResult.success({ ...receipt, affected });
            }
          }
          bucket.push({ ...delta, value, ackClientSeq: mapped.followerSeq });
        } else {
          leaderDeltas.push(delta);
        }
      }
      for (const [targetTabId, deltas] of followerBuckets) forwardFollowerFrame(targetTabId, { ...frame, deltas });
      if (leaderDeltas.length > 0) {
        notifyAll(listeners, { type: "frame", frame: { ...frame, deltas: leaderDeltas } });
      }
      return;
    }

    if (frame.cutId === "@controlError" || frame.cutId === "@control") {
      const local = [];
      for (const delta of frame.deltas) {
        const target = parsePrefixedCut(delta.path[0] ?? "");
        if (!target) local.push(delta);
        else forwardFollowerFrame(target.tabId, {
          ...frame, deltas: [{ ...delta, path: [target.localCutId, ...delta.path.slice(1)] }],
        });
      }
      if (local.length) notifyAll(listeners, { type: "frame", frame: { ...frame, deltas: local } });
      return;
    }

    const parsed = parsePrefixedCut(frame.cutId);
    if (parsed) {
      forwardFollowerFrame(parsed.tabId, { ...frame, cutId: parsed.localCutId });
      return;
    }
    notifyAll(listeners, message);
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
    } else if (msg.type === "updateParams" || msg.type === "setLimit" || msg.type === "setPriority") {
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
      closeChannelSafe(channel, onChannel);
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
