import type { ClientHydrationAccess, IvmClient } from "./client.js";
import { canonicalParams } from "./canonical-params.js";
import { cleanRow } from "./collections.js";
import type { RouteRecord, RouteRow, RouteRowKey, RouteStorage, RouteStorageChange } from "./route-storage.js";

export interface RouteDeltaOptions {
  readonly adapter: RouteStorage;
  readonly key: string;
  /** Include both identity and authorization context. Bind a new cache on change. */
  readonly scope: string;
  readonly version: number | string;
  readonly views: readonly string[];
  readonly includeWarm?: boolean;
  readonly restore?: boolean;
  readonly ttlMs?: number;
  readonly writeDelayMs?: number;
  readonly maxEntries?: number;
  readonly onError?: (error: unknown) => void;
}

type Runtime = NonNullable<ReturnType<ClientHydrationAccess["mounts"]["get"]>>;
type Row = RouteRow["value"];
type Entry = {
  record: RouteRecord;
  tables: Map<string, Map<string, Row>>;
};
// A replacement binding can be created synchronously during session reset,
// including with a new IndexedDB adapter pointing at the same store.
const clearing = new Map<string, Promise<void>>();
const identity = (view: string, params: string) => JSON.stringify([view, params]);
const unchanged = (a: Row | undefined, b: Row) => a && Object.keys(a).length === Object.keys(b).length &&
  Object.keys(a).every(k => Object.hasOwn(b, k) && Object.is(a[k], b[k]));

/** Listen only for affected keys. Read from the confirmed base at flush time
 * so temporary optimistic values and rollback notifications never leak. */
function observe(runtime: Runtime) {
  const tables = runtime.allMirrors().map(({ collection, meta }) => {
    const keys = new Set<string>();
    const sub = collection.subscribeChanges(changes => {
      for (const change of changes) keys.add(String(change.key));
    }, { includeInitialState: false });
    return { table: meta.name, collection, keys, sub };
  });
  return {
    cutId: runtime.cutId,
    clipped: false,
    tables,
    dispose() { for (const { sub } of tables) sub.unsubscribe(); },
  };
}

/** Asynchronous cache for opt-in confirmed remote views. Install before mounting
 * for the earliest preview. A late disk read never overwrites a live response. */
export function persistRouteDeltas(client: IvmClient, options: RouteDeltaOptions) {
  const { adapter, views, maxEntries = 64, ttlMs = 120_000, writeDelayMs = 250 } = options;
  const namespace = JSON.stringify([options.key, options.version, options.scope]);
  if (!options.scope || !Number.isSafeInteger(maxEntries) || maxEntries < 1 ||
      !Number.isSafeInteger(ttlMs) || ttlMs < 1 || !Number.isSafeInteger(writeDelayMs) ||
      writeDelayMs < 0 || writeDelayMs > 2_147_483_647) {
    throw new RangeError("Invalid route cache scope or budget");
  }
  const access = (client as IvmClient & { __ivmHydrationAccess?: ClientHydrationAccess }).__ivmHydrationAccess;
  const mounts = access?.mounts;
  const cache = new Map<string, Entry>();
  const staged: RouteStorageChange[] = [];
  const hasPreview = (view: string, paramsKey: string) => {
    const entry = cache.get(identity(view, paramsKey));
    return !!entry?.tables.size && entry.record.expiresAt > Date.now();
  };
  access?.previews.add(hasPreview);
  const observers = new Map<string, ReturnType<typeof observe>>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let disposed = false;
  function report(error: unknown) {
    try { options.onError?.(error); } catch { /* Reporting cannot block navigation. */ }
  }
  function forget(route: string) {
    observers.get(route)?.dispose();
    observers.delete(route);
    cache.delete(route);
  }
  function releaseAll() {
    for (const observer of observers.values()) observer.dispose();
    staged.length = 0;
    observers.clear();
    cache.clear();
  }
  function preview(runtime: Runtime) {
    if (!runtime.remote || !runtime.loading.get() || runtime.detailPhase() !== "waiting") return;
    const entry = cache.get(identity(runtime.view.name, canonicalParams(runtime.params())));
    if (!entry || entry.record.expiresAt <= Date.now() || !entry.tables.has(runtime.rootMeta.name)) return;
    const status = client.status.get();
    if (status.pendingMutations || status.queuedMutations) return;
    try {
      const tables = new Map<string, Row[]>();
      for (const { meta } of runtime.allMirrors()) {
        const rows = entry.tables.get(meta.name);
        if (!rows) return;
        for (const [key, row] of rows) if (String(meta.getKey(row)) !== key) return;
        tables.set(meta.name, [...rows.values()]);
      }
      runtime.seedFromHydration(tables, { hasMore: entry.record.hasMore });
    } catch (error) { report(error); }
  }

  async function restore() {
    const barrier = clearing.get(namespace);
    if (barrier) await barrier;
    const records = await adapter.read(namespace);
    if (generation || disposed) return;
    const now = Date.now();
    const drops: RouteStorageChange[] = [];
    for (const { record, rows } of [...records].sort((a, b) => b.record.savedAt - a.record.savedAt)) {
      const route = identity(record.view, record.paramsKey);
      if (cache.has(route)) continue;
      const expiresAt = Math.min(record.expiresAt, record.savedAt + ttlMs);
      if (!views.includes(record.view) || cache.size >= maxEntries || record.savedAt > now || !(expiresAt > now)) {
        drops.push({ type: "drop", route });
        continue;
      }
      // Keep eviction metadata even when a previous session cannot seed rows.
      if (options.restore === false) {
        cache.set(route, { record: { ...record, expiresAt }, tables: new Map() });
        continue;
      }
      const tables = new Map(record.tables.map(name => [name, new Map<string, Row>()]));
      for (const row of rows) tables.get(row.table)?.set(row.key, row.value);
      cache.set(route, { record: { ...record, expiresAt }, tables });
    }
    for (const runtime of mounts?.values() ?? []) preview(runtime);
    if (drops.length) await adapter.apply(namespace, drops);
  }

  function capture(runtime: Runtime, route: string, paramsKey: string, now: number) {
    let observer = observers.get(route);
    const previous = cache.get(route);
    const initial = observer?.cutId !== runtime.cutId;
    if (!observer || initial) {
      observer?.dispose();
      observer = observe(runtime);
      observers.set(route, observer);
    }
    const tables = previous?.tables ?? new Map<string, Map<string, Row>>();
    const puts: RouteRow[] = [], deletes: RouteRowKey[] = [];
    const limit = runtime.plan.server.limit?.count;
    let hasMore = runtime.hasMore.get();
    for (const { table, keys, collection } of observer.tables) {
      const rows = tables.get(table) ?? new Map<string, Row>();
      tables.set(table, rows);
      const base = collection.base;
      // A new cut starts at its declared limit, even after loadMore.
      const clipped = limit && table === runtime.rootMeta.name && base.size > limit;
      if (clipped) {
        hasMore = true;
        if (observer.clipped && !keys.size) continue;
        const visible = new Set(runtime.rows.keys().slice(0, limit));
        for (const key of rows.keys()) if (!visible.has(key)) {
          rows.delete(key);
          deletes.push({ table, key });
        }
        keys.clear();
        for (const key of visible) keys.add(key);
      } else if (initial || (observer.clipped && table === runtime.rootMeta.name)) {
        for (const key of rows.keys()) keys.add(key);
        for (const key of base.keys()) keys.add(key);
      }
      if (table === runtime.rootMeta.name) observer.clipped = Boolean(clipped);
      for (const key of keys) {
        const value = base.get(key);
        if (value === undefined) {
          if (rows.delete(key)) deletes.push({ table, key });
        } else if (!unchanged(rows.get(key), value)) {
          const row = cleanRow(value);
          rows.set(key, row);
          puts.push({ table, key, value: row });
        }
      }
      keys.clear();
    }
    if (!initial && !puts.length && !deletes.length && previous?.record.hasMore === hasMore &&
        previous.record.expiresAt > now) return;
    const record = {
      view: runtime.view.name, paramsKey, tables: [...tables.keys()], hasMore,
      savedAt: now, expiresAt: now + ttlMs,
    };
    cache.set(route, { record, tables });
    return { type: previous?.tables.size ? "patch" : "replace", route, record, puts, deletes } as const;
  }

  function retire(runtime: Runtime) {
    if (!runtime.remote || !views.includes(runtime.view.name) || (!options.includeWarm && !runtime.foreground()) ||
        runtime.detailPhase() !== "confirmed" || runtime.hasOverlay()) return;
    const meta = runtime.inspectMeta();
    if (meta.freshness !== "live" || meta.error || meta.expanding) return;
    const paramsKey = canonicalParams(runtime.params());
    const route = identity(runtime.view.name, paramsKey);
    const change = capture(runtime, route, paramsKey, Date.now());
    if (change) {
      staged.push(change);
      timer ??= setTimeout(flush, writeDelayMs);
    }
  }
  access?.terminal.add(retire);
  const ready = restore().catch(report);
  let tail = ready;
  function flush(): Promise<void> {
    clearTimeout(timer);
    timer = undefined;
    const epoch = generation;
    tail = tail.then(async () => {
      if (disposed || epoch !== generation || !mounts) return;
      const snapshot = client.inspect();
      if (snapshot.pendingMutations.length || snapshot.status.queuedMutations) return;
      const now = Date.now();
      const changes = staged.splice(0);
      const active = new Set<string>();
      // Prefer an exact foreground mount over a duplicate parked cut.
      const eligible = snapshot.activeCuts.filter(c => views.includes(c.view) &&
        (options.includeWarm || c.role === "foreground") && c.freshness === "live" && !c.error && !c.expanding);
      eligible.sort((a, b) => Number(b.role === "foreground") - Number(a.role === "foreground"));
      for (const cut of eligible) {
        if (active.size >= maxEntries) break;
        const runtime = mounts.get(cut.cutId);
        if (!runtime?.remote || runtime.detailPhase() !== "confirmed") continue;
        const paramsKey = canonicalParams(cut.params);
        const route = identity(cut.view, paramsKey);
        if (active.has(route)) continue;
        active.add(route);
        const change = capture(runtime, route, paramsKey, now);
        if (change) changes.push(change);
      }
      const inactive = [...cache].filter(([key]) => !active.has(key))
        .sort((a, b) => a[1].record.savedAt - b[1].record.savedAt);
      for (const [route, entry] of inactive) {
        observers.get(route)?.dispose();
        observers.delete(route);
        if (entry.record.expiresAt <= now || cache.size > maxEntries) {
          forget(route);
          changes.push({ type: "drop", route });
        }
      }
      if (changes.length) await adapter.apply(namespace, changes);
    }).catch(async error => {
      report(error);
      if (disposed || generation !== epoch) return;
      // A failed transaction invalidates the delta baseline.
      releaseAll();
      try { await adapter.clear(namespace); } catch (error) { report(error); }
    });
    return tail;
  }
  function clear() {
    generation++;
    clearTimeout(timer);
    timer = undefined;
    releaseAll();
    const prior = clearing.get(namespace);
    const barrier = Promise.all([tail, prior]).then(() => adapter.clear(namespace));
    clearing.set(namespace, barrier);
    tail = barrier.catch(report).then(() => {
      if (clearing.get(namespace) === barrier) clearing.delete(namespace);
    });
    return tail;
  }
  const off = client.subscribeEvents(event => {
    if (event.type === "session:reset") {
      void clear();
      dispose();
      return;
    }
    if (event.type === "cut:dispose") {
      for (const [key, observer] of observers) if (observer.cutId === event.cutId) {
        observer.dispose();
        observers.delete(key);
      }
    }
    if (event.type === "cut:mount" && views.includes(event.view)) {
      const runtime = mounts?.get(event.cutId);
      if (runtime) preview(runtime);
    }
    if (!timer && ((event.type === "cut:frame" && views.includes(event.view)) || event.type.endsWith(":ack"))) {
      timer = setTimeout(flush, writeDelayMs);
    }
  });
  const win = typeof window === "undefined" ? undefined : window;
  win?.addEventListener("pagehide", flush);
  function dispose() {
    disposed = true;
    access?.terminal.delete(retire);
    access?.previews.delete(hasPreview);
    clearTimeout(timer);
    off();
    win?.removeEventListener("pagehide", flush);
    releaseAll();
  }
  return { ready, flush, clear, dispose };
}
