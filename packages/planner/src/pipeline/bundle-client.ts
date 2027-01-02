import { AsyncResult, type DeltaFrame } from "@doeixd/uivm-core";
import type { IvmClient } from "../client.js";
import type { Params } from "../plan.js";
import type { ClientMessage, Transport } from "../transport.js";
import type { BundleDefinition } from "./define-bundle.js";
import { wrapTransport } from "./wrap.js";

type Subscribe = Extract<ClientMessage, { type: "subscribe" }>;
type Pending = {
  parent: Subscribe;
  scope: string | number;
  detailId: string;
  pageId?: string;
  pageKeys?: Set<string | number>;
  timer: ReturnType<typeof setTimeout>;
};

/** Warm a page and its details or just the details of a foreground page. The server owns
 * the choice of keys. Only its confirmed initial frame admits a cache entry. */
export function createBundleClient(
  definition: BundleDefinition,
  options: {
    /** Restrict parent-triggered pages, e.g. to routes without a foreground list. */
    fromParent?: (params: Params) => boolean;
    enabled?: (params: Params) => boolean;
    /** Favor an intended member when only some complete threads will fit. */
    selected?: (params: Params) => string | number | undefined;
    ttlMs?: number;
    timeoutMs?: number;
  } = {},
) {
  const { list, detail, scope, detailScope, id, first, maxBytes } = definition;
  const { ttlMs = 120_000, timeoutMs = 10_000 } = options;
  for (const n of [ttlMs, timeoutMs]) {
    if (!Number.isSafeInteger(n) || n < 1 || n > 2147483647) throw new RangeError("Invalid bundle timing");
  }
  const pending = new Map<string, Pending>();
  let client: IvmClient | undefined;
  let inner: Transport | undefined;
  let adopting: string | undefined;
  let disposed = false;
  function take(cutId: string) {
    const item = pending.get(cutId);
    if (item) {
      pending.delete(cutId);
      if (!pending.has(item.detailId) && !(item.pageId && pending.has(item.pageId))) clearTimeout(item.timer);
    }
    return item;
  }
  function release(cutId: string, parent: Subscribe) {
    try {
      inner?.send({ type: "unsubscribe", cutId, ...(parent.clientId && { clientId: parent.clientId }) });
    } catch { /* Connection teardown also releases the server lease. */ }
  }
  function clear(parentId?: string) {
    for (const [key, { parent, pageId }] of pending) {
      if (parentId === undefined || parent.cutId === parentId || pageId === parentId) {
        take(key);
        release(key, parent);
      }
    }
  }
  function pageParams(frame: DeltaFrame, group: Pending) {
    if (frame.paramEpoch || frame.deltas.length > list.plan.server.limit!.count) return;
    const keys = new Set<string | number>();
    for (const delta of frame.deltas) {
      if (delta.path.length !== 1 || delta.weight !== 1 ||
          !AsyncResult.isSuccess(delta.value) || delta.value.waiting) return;
      const row = delta.value.value as Record<string, unknown>;
      const key = row?.[list.plan.rootKeyColumn];
      if ((typeof key !== "string" && typeof key !== "number") || String(key) !== delta.path[0] ||
          row[scope.serverColumn] !== group.scope || keys.has(key)) return;
      keys.add(key);
    }
    group.pageKeys = keys;
    return { [scope.key]: [group.scope] };
  }
  function paramsFor(frame: DeltaFrame, group: Pending) {
    if (frame.hasMore || frame.paramEpoch || !frame.deltas.length) return;
    const keys = new Set<string | number>();
    for (const delta of frame.deltas) {
      if (delta.weight !== 1 || !AsyncResult.isSuccess(delta.value) || delta.value.waiting) return;
      if (delta.path.length !== 1) continue;
      const row = delta.value.value as Record<string, unknown>;
      const key = row?.[id.serverColumn];
      if ((typeof key !== "string" && typeof key !== "number") || String(key) !== delta.path[0] ||
          row[detailScope.serverColumn] !== group.scope || keys.has(key) || keys.size >= first ||
          (group.pageId && !group.pageKeys?.has(key))) return;
      keys.add(key);
    }
    const includes = definition.detail.plan.server.includes;
    for (const delta of frame.deltas) {
      if (delta.path.length === 1) continue;
      const child = includes.find(c => c.field === delta.path[1]);
      if (!child || delta.path.length !== 3 || !AsyncResult.isSuccess(delta.value)) return;
      const row = delta.value.value as Record<string, unknown>;
      const parent = row?.[child.childColumn];
      if ((typeof parent !== "number" && typeof parent !== "string") ||
          !keys.has(parent) || String(parent) !== delta.path[0]) return;
    }
    if (keys.size) return { [id.key]: [...keys], [detailScope.key]: [group.scope] };
  }
  return {
    wrap<T extends Transport>(transport: T) {
      if (inner) throw new Error("Use one bundle binding per transport");
      inner = transport;
      return wrapTransport(transport, {
        send(msg, forward) {
          // The server already owns this subscription. Suppress only the
          // synchronous mount echo, never a reconnect or subsequent update.
          if (msg.type === "subscribe" && msg.cutId === adopting) return;
          if (msg.type === "unsubscribe" || msg.type === "updateParams") clear(msg.cutId);
          if (disposed || msg.type !== "subscribe") return forward(msg);
          const parentId = msg.view === definition.parent?.name ? definition.parentId : undefined;
          if ((!parentId && msg.view !== list.name) || msg.bundle ||
              msg.planFingerprint || msg.projectionReuse || msg.window || msg.paramEpoch ||
              msg.priority === "idle" || msg.priority === "background" || pending.size + (parentId ? 2 : 1) > 4 ||
              globalThis.document?.hidden || !globalThis.crypto?.randomUUID ||
              (globalThis.navigator as Navigator & { connection?: { saveData?: boolean } })?.connection?.saveData ||
              (parentId && options.fromParent?.(msg.params) === false)) return forward(msg);
          const values = msg.params[(parentId ?? scope).key];
          const value = values?.[0];
          if (values?.length !== 1 || (typeof value !== "string" && typeof value !== "number")) return forward(msg);
          const params = parentId ? { [scope.key]: [value] } : msg.params;
          if (options.enabled?.(params) === false) return forward(msg);
          const existing = [...pending.values()].find(item => item.scope === value);
          if (existing) {
            if (parentId || !existing.pageId || !pending.has(existing.pageId)) return forward(msg);
            clear(existing.pageId);
          }
          if (parentId && (!client || client.hasForegroundCut(list.name, params) ||
              client.coverage(list, params).freshness === "live")) return forward(msg);
          const selected = options.selected?.(params);
          const pageId = parentId ? "bundle:" + crypto.randomUUID() : undefined;
          const cutId = "bundle:" + crypto.randomUUID();
          const timer = setTimeout(() => clear(msg.cutId), timeoutMs);
          const group: Pending = { parent: msg, scope: value, timer, detailId: cutId, ...(pageId && { pageId }) };
          if (pageId) pending.set(pageId, group);
          pending.set(cutId, group);
          try {
            forward({ ...msg, bundle: { cutId, detail: detail.name, first, maxBytes,
              ...(pageId && { page: { cutId: pageId, view: list.name } }),
              ...(selected === undefined ? {} : { selected }) } });
          } catch (error) {
            clear(msg.cutId);
            throw error;
          }
        },
        receive(msg, forward) {
          if (msg?.type !== "frame") return forward(msg);
          const frame: DeltaFrame = msg.frame;
          if (frame.cutId === "@resync") clear();
          const group = take(frame.cutId);
          if (!group) return forward(msg);
          const isPage = frame.cutId === group.pageId;
          const params = isPage ? pageParams(frame, group) : paramsFor(frame, group);
          if (!params || !client || disposed) {
            clear(group.parent.cutId);
            return release(frame.cutId, group.parent);
          }
          if (isPage && !frame.deltas.length) clear(group.parent.cutId);
          // Use the normal mirror, nested include reconciliation and bounded
          // parked cache. The independent exact view remains the write owner.
          adopting = frame.cutId;
          let mounted;
          try {
            mounted = client.mount(isPage ? list : detail, { params, cutId: frame.cutId });
          } catch {
            clear(group.parent.cutId);
            return release(frame.cutId, group.parent);
          } finally {
            adopting = undefined;
          }
          try {
            forward(msg);
            if (mounted.loading() || disposed) mounted.dispose();
            else client.park(mounted, { ttlMs });
          } catch (error) {
            mounted.dispose();
            throw error;
          }
        },
        close() { disposed = true; clear(); },
      });
    },
    bind(owner: IvmClient) {
      if (disposed || client) throw new Error("Use one bundle binding per client");
      client = owner;
      const stop = owner.subscribeEvents(event => {
        if (event.type === "session:reset") clear();
      });
      owner.onDispose(() => { disposed = true; stop(); clear(); client = undefined; });
    },
    /** Passive, bounded check of the current page, including exact reads
     * acquired since the first frame. Never infer absence from a missing key. */
    inspect<K extends string | number>(scopeValue: string | number, orderedKeys: readonly K[]) {
      if (!client || disposed) throw new Error("Bind a live client before inspecting bundle coverage");
      const ready: K[] = [], empty: K[] = [], missing: K[] = [];
      const count = Math.min(first, list.plan.client.limit?.count ?? first);
      for (const key of new Set(orderedKeys.slice(0, count))) {
        const read = client.coverage(detail, { [detailScope.key]: scopeValue, [id.key]: key });
        if (read.freshness === "live" && read.source === "exact" && read.state === "empty") empty.push(key);
        else if (read.editable && (read.source === "exact" || read.source === "batch") && !read.missing.length) ready.push(key);
        else missing.push(key);
      }
      return { ready, empty, missing };
    },
    pendingPage(view: string, owner?: string | number) {
      return view === list.name && [...pending].some(([key, item]) => key === item.pageId && item.scope === owner);
    },
    cancelPending: () => clear(),
  };
}
