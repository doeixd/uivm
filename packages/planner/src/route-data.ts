import type { ClientHydrationAccess, IvmClient } from "./client.js";
import { canonicalParams } from "./canonical-params.js";
import type { ConfirmedSnapshot } from "./hydrate.js";
import { openMirror, type MirrorOptions } from "./mirror-store.js";

/** Confirmed mirror rows for one exact query, never a union of table projections. */
export interface RouteDataEntry {
  readonly view: string;
  readonly paramsKey: string;
  readonly tables: ConfirmedSnapshot["tables"];
  readonly hasMore: boolean;
}

const mountsFor = (client: IvmClient) =>
  (client as IvmClient & { __ivmHydrationAccess?: ClientHydrationAccess }).__ivmHydrationAccess?.mounts;

/** Capture only explicitly permitted remote views. Callers own lifetime and session isolation. */
export function captureRouteData(client: IvmClient, options: {
  views: readonly string[];
  includeWarm?: boolean;
}): RouteDataEntry[] {
  const entries: RouteDataEntry[] = [];
  const mounts = mountsFor(client);
  if (!mounts) return entries;
  const snapshot = client.inspect();
  if (snapshot.pendingMutations.length || snapshot.status.queuedMutations) return entries;
  for (const cut of snapshot.activeCuts) {
    if (!options.views.includes(cut.view) || (!options.includeWarm && cut.role !== "foreground")) continue;
    const runtime = mounts.get(cut.cutId);
    if (!runtime?.remote || cut.freshness !== "live" || cut.error || cut.expanding) continue;
    const tables = runtime.snapshotConfirmedTables();
    const limit = cut.plan.server.limit?.count;
    const root = runtime.rootMeta;
    const rows = tables[root.name];
    // The new subscription starts at its declared window, even after loadMore.
    if (limit && rows && rows.length > limit) {
      const keys = new Set(runtime.rows.keys().slice(0, limit));
      tables[root.name] = rows.filter(row => keys.has(String(root.getKey(row))));
    }
    entries.push({
      view: cut.view, paramsKey: canonicalParams(cut.params), tables,
      hasMore: cut.hasMore || !!(limit && rows && rows.length > limit),
    });
  }
  return entries;
}

/** Install before mounting routes. Seed matching cuts and let their real
 * first frame reconcile changes and removals. Never advance the sync watermark. */
export function restoreRouteData(client: IvmClient, entries: readonly RouteDataEntry[]): () => void {
  const mounts = mountsFor(client);
  if (!mounts || !entries.length) return () => {};
  const pending = new Map(entries.map(entry => [JSON.stringify([entry.view, entry.paramsKey]), entry]));
  const stop = client.subscribeEvents(event => {
    if (event.type === "session:reset") return clear();
    if (event.type !== "cut:mount" && event.type !== "cut:frame") return;
    const runtime = mounts.get(event.cutId);
    if (!runtime?.remote) return;
    const key = JSON.stringify([event.view, canonicalParams(runtime.params())]);
    const entry = pending.get(key);
    if (!entry) return;
    // Two surfaces (e.g. sidebar and overview) can mount the same query
    // before either gets a frame. Both need the preview during that interval.
    if (event.type === "cut:frame" || !runtime.loading.get()) {
      pending.delete(key);
      if (!pending.size) stop();
      return;
    }
    if (!entry.tables || typeof entry.hasMore !== "boolean") return;
    const tables = new Map(Object.entries(entry.tables));
    if (!tables.has(runtime.rootMeta.name)) return;
    for (const rows of tables.values()) {
      if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== "object")) return;
    }
    try { runtime.seedFromHydration(tables, { hasMore: entry.hasMore }); }
    catch { pending.delete(key); } // Stale schema. The live subscription is still active.
  });
  function clear() { pending.clear(); stop(); }
  return clear;
}

export interface RouteDataCacheOptions extends MirrorOptions {
  views: readonly string[];
  includeWarm?: boolean;
}

/** Opt-in, read-through preview for JSON-compatible public data. Call before
 * mounting. Group frames into one write, flush on pagehide, clear on reset. */
export function persistRouteData(client: IvmClient, options: RouteDataCacheOptions) {
  const { views, writeDelayMs = 750 } = options;
  const mirror = openMirror(options);
  let stop: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  function clear() {
    clearTimeout(timer);
    timer = undefined;
    clearTimeout(expiry);
    stop?.();
    mirror.clear();
  }
  mirror.read((record, remaining) => {
    const { entries } = record as { entries: RouteDataEntry[] };
    stop = restoreRouteData(client, entries.filter(e => views.includes(e.view)));
    expiry = setTimeout(stop, remaining);
  });
  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (!mirror.enabled) return;
    try {
      const entries = captureRouteData(client, options);
      if (entries.length) mirror.write({ entries });
    } catch { clear(); }
  }
  const off = client.subscribeEvents(event => {
    if (event.type === "session:reset" || event.type === "mutation:send" || event.type === "action:send") return clear();
    if (event.type === "cut:frame" && !views.includes(event.view)) return;
    if (mirror.enabled && !timer && (event.type === "cut:frame" || event.type.endsWith(":ack"))) {
      timer = setTimeout(flush, writeDelayMs);
    }
  });
  const win = typeof window === "undefined" ? undefined : window;
  win?.addEventListener("pagehide", flush);
  return {
    flush, clear,
    dispose() {
      win?.removeEventListener("pagehide", flush);
      clearTimeout(timer);
      clearTimeout(expiry);
      off();
      stop?.();
    },
  };
}
