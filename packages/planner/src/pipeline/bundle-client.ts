import { AsyncResult, type DeltaFrame } from "@doeixd/uivm-core";
import type { IvmClient } from "../client.js";
import type { Params } from "../plan.js";
import type { ClientMessage, Transport } from "../transport.js";
import type { BundleDefinition } from "./define-bundle.js";
import { wrapTransport } from "./wrap.js";

type Subscribe = Extract<ClientMessage, { type: "subscribe" }>;
/** One terminal observation per offered branch. Excludes parameters and row data. */
export interface BundlePartEvent {
  readonly part: "page" | "detail" | "index" | "overflowPreview";
  readonly cutId: string;
  readonly state: "adopted" | "unneeded" | "cancelled" | "timeout" | "watermark-mismatch" | "invalid" | "failed";
  readonly watermark?: bigint;
}

type Pending = {
  parent: Subscribe;
  scope: string | number;
  indexId?: string;
  previewId?: string;
  completeKeys?: Set<string | number>;
  watermark?: bigint;
  remaining: number;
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
    onPart?: (event: BundlePartEvent) => void;
    ttlMs?: number;
    timeoutMs?: number;
  } = {},
) {
  const { list, detail, index, overflowPreview, scope, detailScope, id, first, maxBytes, sameWatermark } = definition;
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
      if (--item.remaining === 0) clearTimeout(item.timer);
    }
    return item;
  }
  function report(cutId: string, group: Pending, state: BundlePartEvent["state"], frame?: DeltaFrame) {
    const observe = options.onPart;
    if (!observe) return;
    const part = cutId === group.pageId ? "page" : cutId === group.indexId ? "index" :
      cutId === group.previewId ? "overflowPreview" : "detail";
    const watermark = frame?.watermark;
    queueMicrotask(() => {
      try { observe({ part, cutId, state, ...(watermark !== undefined && { watermark }) }); }
      catch { /* Observers cannot interrupt delivery. */ }
    });
  }
  function release(cutId: string, group: Pending, state: BundlePartEvent["state"] = "cancelled", frame?: DeltaFrame) {
    report(cutId, group, state, frame);
    const { parent } = group;
    try {
      inner?.send({ type: "unsubscribe", cutId, ...(parent.clientId && { clientId: parent.clientId }) });
    } catch { /* Connection teardown also releases the server lease. */ }
  }
  function clear(parentId?: string, state: BundlePartEvent["state"] = "cancelled") {
    for (const [key, { parent, pageId }] of pending) {
      if (parentId === undefined || parent.cutId === parentId || pageId === parentId) {
        release(key, take(key)!, state);
      }
    }
  }
  function pageParams(frame: DeltaFrame, group: Pending, isIndex = false) {
    const limit = isIndex ? index!.maxRows : list.plan.server.limit?.count;
    if (frame.paramEpoch || (isIndex && frame.hasMore) ||
        (limit !== undefined && frame.deltas.length > limit)) return;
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
    if (isIndex) return { [index!.scope.key]: [group.scope] };
    group.pageKeys = keys;
    return { [scope.key]: [group.scope] };
  }
  function paramsFor(frame: DeltaFrame, group: Pending, preview: boolean) {
    if (frame.hasMore || frame.paramEpoch || !frame.deltas.length) return;
    const keys = new Set<string | number>();
    for (const delta of frame.deltas) {
      if (delta.weight !== 1 || !AsyncResult.isSuccess(delta.value) || delta.value.waiting) return;
      if (delta.path.length !== 1) {
        if (preview) return;
        continue;
      }
      const row = delta.value.value as Record<string, unknown>;
      const key = row?.[id.serverColumn];
      if ((typeof key !== "string" && typeof key !== "number") || String(key) !== delta.path[0] ||
          row[detailScope.serverColumn] !== group.scope || keys.has(key) || keys.size >= first ||
          (preview && group.completeKeys?.has(key)) ||
          ((group.pageId || sameWatermark) && !group.pageKeys?.has(key))) return;
      keys.add(key);
    }
    if (preview) {
      if (keys.size + (group.completeKeys?.size ?? 0) > first) return;
      return { [overflowPreview!.id.key]: [...keys], [overflowPreview!.scope.key]: [group.scope] };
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
    if (group.previewId && pending.has(group.previewId)) {
      group.completeKeys = keys;
      if (keys.size === Math.min(first, group.pageKeys!.size)) {
        take(group.previewId);
        report(group.previewId, group, "unneeded");
      }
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
          // An exact index subscription owns this read from here on. Its
          // sibling detail group can still finish on the original request.
          if (index && msg.view === index.view.name) {
            const keys = msg.params[index.scope.key];
            for (const [key, item] of pending) {
              if (key === item.indexId && keys?.length === 1 && keys[0] === item.scope) {
                take(key);
                release(key, item);
              }
            }
          }
          const parentId = msg.view === definition.parent?.name ? definition.parentId : undefined;
          if ((!parentId && msg.view !== list.name) || msg.bundle ||
              msg.planFingerprint || msg.projectionReuse || msg.window || msg.paramEpoch ||
              msg.priority === "idle" || msg.priority === "background" ||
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
          const slots = parentId ? 2 : 1;
          if (pending.size + slots > 4) return forward(msg);
          const selected = options.selected?.(params);
          const indexParams = index && { [index.scope.key]: [value] };
          const indexOffer = index && indexParams && client && pending.size + slots < 4 &&
            !client.hasForegroundCut(index.view.name, indexParams) &&
            client.coverage(index.view, indexParams).freshness !== "live"
            ? { cutId: "bundle:" + crypto.randomUUID(), view: index.view.name,
                maxRows: index.maxRows, maxBytes: index.maxBytes }
            : undefined;
          const previewOffer = overflowPreview && pending.size + slots + Number(!!indexOffer) < 4
            ? { cutId: "bundle:" + crypto.randomUUID(), view: overflowPreview.view.name,
                maxBytes: overflowPreview.maxBytes }
            : undefined;
          const pageId = parentId ? "bundle:" + crypto.randomUUID() : undefined;
          const cutId = "bundle:" + crypto.randomUUID();
          const timer = setTimeout(() => clear(msg.cutId, "timeout"), timeoutMs);
          const group: Pending = { parent: msg, scope: value, timer, remaining: slots + Number(!!indexOffer) + Number(!!previewOffer),
            ...(previewOffer && { previewId: previewOffer.cutId }),
            ...(pageId && { pageId }), ...(indexOffer && { indexId: indexOffer.cutId }) };
          if (previewOffer) pending.set(previewOffer.cutId, group);
          if (indexOffer) pending.set(indexOffer.cutId, group);
          if (pageId) pending.set(pageId, group);
          pending.set(cutId, group);
          try {
            forward({ ...msg, bundle: { cutId, detail: detail.name, first, maxBytes,
              ...(sameWatermark && { sameWatermark }),
              ...(previewOffer && { overflowPreview: previewOffer }),
              ...(indexOffer && { index: indexOffer }),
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
          if (!group) {
            if (sameWatermark && pending.size) {
              for (const item of pending.values()) {
                if (item.parent.cutId !== frame.cutId || item.watermark !== undefined) continue;
                item.watermark = frame.watermark;
                if (!item.pageId && !pageParams(frame, item)) clear(frame.cutId);
                break;
              }
            }
            return forward(msg);
          }
          const isPage = frame.cutId === group.pageId;
          const isIndex = frame.cutId === group.indexId;
          const isPreview = frame.cutId === group.previewId;
          const mismatch = sameWatermark && (group.watermark === undefined || group.watermark !== frame.watermark);
          const invalid = mismatch || (!isPage && group.pageId && !group.pageKeys);
          const params = invalid ? undefined : isPage || isIndex
            ? pageParams(frame, group, isIndex) : paramsFor(frame, group, isPreview);
          if (!params || !client || disposed) {
            if (isPage || (group.pageId && !group.pageKeys)) clear(group.parent.cutId);
            return release(frame.cutId, group, mismatch ? "watermark-mismatch" : "invalid", frame);
          }
          if (isPage && !frame.deltas.length) clear(group.parent.cutId);
          // Use the normal mirror, nested include reconciliation and bounded
          // parked cache. The independent exact view remains the write owner.
          adopting = frame.cutId;
          let mounted;
          try {
            const view = isPage ? list : isIndex ? index!.view : isPreview ? overflowPreview!.view : detail;
            mounted = client.mount(view, { params, cutId: frame.cutId });
          } catch {
            if (isPage) clear(group.parent.cutId);
            return release(frame.cutId, group, "failed", frame);
          } finally {
            adopting = undefined;
          }
          try {
            forward(msg);
            if (mounted.loading() || disposed) {
              mounted.dispose();
              report(frame.cutId, group, "failed", frame);
            } else {
              client.park(mounted, { ttlMs });
              report(frame.cutId, group, "adopted", frame);
            }
          } catch (error) {
            report(frame.cutId, group, "failed", frame);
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
      for (const [key, item] of pending) {
        if (item.scope === owner && ((view === list.name && key === item.pageId) ||
            (view === index?.view.name && key === item.indexId))) return true;
      }
      return false;
    },
    cancelPending: () => clear(),
  };
}
