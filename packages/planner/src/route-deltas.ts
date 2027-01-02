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
  /** Sum of UTF-8 JSON bytes of each stored { record, rows } in this namespace. */
  readonly maxBytes?: number;
  readonly onError?: (error: unknown) => void;
}

type Runtime = NonNullable<ReturnType<ClientHydrationAccess["mounts"]["get"]>>;
type Row = RouteRow["value"];
type Entry = {
  record: RouteRecord;
  tables: Map<string, Map<string, Row>>;
  payload: number;
  bytes: number;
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
    blocked: -1,
    tables,
    dispose() { for (const { sub } of tables) sub.unsubscribe(); },
  };
}

/** Asynchronous cache for opt-in confirmed remote views. Install before mounting
 * for the earliest preview. A late disk read never overwrites a live response. */
export function persistRouteDeltas(client: IvmClient, options: RouteDeltaOptions) {
  const { adapter, views, maxEntries = 64, ttlMs = 120_000, writeDelayMs = 250,
    maxBytes = Number.MAX_SAFE_INTEGER } = options;
  const namespace = JSON.stringify([options.key, options.version, options.scope]);
  if (!options.scope || !Number.isSafeInteger(maxEntries) || maxEntries < 1 ||
      !Number.isSafeInteger(ttlMs) || ttlMs < 1 || !Number.isSafeInteger(writeDelayMs) ||
      writeDelayMs < 0 || writeDelayMs > 2_147_483_647 ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new RangeError("Invalid route cache scope or budget");
  }
  const access = (client as IvmClient & { __ivmHydrationAccess?: ClientHydrationAccess }).__ivmHydrationAccess;
  const mounts = access?.mounts;
  const cache = new Map<string, Entry>();
  const staged = new Map<string, RouteStorageChange>();
  let written: Set<string> | undefined;
  const encoder = options.maxBytes ? new TextEncoder() : undefined;
  function size(value: unknown) {
    try { return encoder?.encode(JSON.stringify(value)).length ?? 0; }
    catch { return Infinity; }
  }
  // Charge each row one comma, then subtract the last one for nonempty arrays.
  const total = (record: RouteRecord, payload: number) =>
    size({ record, rows: [] }) + Math.max(0, payload - 1);
  const charge = (table: string, key: string, value: Row) => encoder ? size({ table, key, value }) + 1 : 0;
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
  function drop(route: string) {
    cache.delete(route);
    if (written?.has(route) !== false) staged.set(route, { type: "drop", route });
    else staged.delete(route);
  }
  function detach(route: string) {
    observers.get(route)?.dispose();
    observers.delete(route);
  }
  function releaseAll() {
    for (const observer of observers.values()) observer.dispose();
    staged.clear();
    observers.clear();
    cache.clear();
    written?.clear();
  }
  function pending() {
    const status = client.status.get();
    return status.pendingMutations || status.queuedMutations;
  }
  function preview(runtime: Runtime) {
    if (!runtime.remote || !runtime.loading.get() || runtime.detailPhase() !== "waiting") return;
    const entry = cache.get(identity(runtime.view.name, canonicalParams(runtime.params())));
    if (!entry || entry.record.expiresAt <= Date.now() || !entry.tables.has(runtime.rootMeta.name)) return;
    if (pending()) return;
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
    let remaining = maxBytes;
    for (const entry of cache.values()) remaining -= entry.bytes;
    for (const { record, rows } of [...records].sort((a, b) => b.record.savedAt - a.record.savedAt)) {
      const route = identity(record.view, record.paramsKey);
      if (cache.has(route) || staged.has(route)) continue;
      const expiresAt = Math.min(record.expiresAt, record.savedAt + ttlMs);
      if (!views.includes(record.view) || cache.size >= maxEntries || record.savedAt > now || !(expiresAt > now)) {
        drops.push({ type: "drop", route });
        continue;
      }
      // Keep eviction metadata even when a previous session cannot seed rows.
      const tables = new Map<string, Map<string, Row>>();
      if (options.restore !== false) for (const table of record.tables) tables.set(table, new Map());
      let payload = 0;
      for (const { table, key, value } of rows) {
        payload += charge(table, key, value);
        if (payload > remaining) break;
        tables.get(table)?.set(key, value);
      }
      const bytes = total(record, payload);
      if (bytes > remaining) {
        drops.push({ type: "drop", route });
        continue;
      }
      remaining -= bytes;
      cache.set(route, { record: { ...record, expiresAt }, tables, bytes, payload });
    }
    written = new Set(cache.keys());
    for (const runtime of mounts?.values() ?? []) preview(runtime);
    if (drops.length) await adapter.apply(namespace, drops);
  }

  function capture(runtime: Runtime, route: string, paramsKey: string, now: number, remaining: number) {
    let observer = observers.get(route);
    const initial = observer?.cutId !== runtime.cutId || observer.blocked >= 0 || staged.has(route);
    if (observer?.cutId === runtime.cutId && observer.blocked >= remaining &&
        !observer.tables.some(t => t.keys.size)) return;
    if (!observer || initial) {
      observer?.dispose();
      observer = observe(runtime);
      observers.set(route, observer);
    }
    // If an earlier visit hasn't flushed yet, replace it instead of retaining
    // superseded values or patching a baseline the adapter has never seen.
    const previous = staged.has(route) ? undefined : cache.get(route);
    const tables = previous?.tables ?? new Map<string, Map<string, Row>>();
    let payload = previous?.tables.size ? previous.payload : 0;
    let added = 0;
    const overflow = () => {
      // Keep a change subscription, never an incomplete snapshot.
      observer.blocked = remaining;
      for (const table of observer.tables) table.keys.clear();
      drop(route);
    };
    const puts: RouteRow[] = [], deletes: RouteRowKey[] = [];
    const limit = runtime.plan.server.limit?.count;
    let hasMore = runtime.hasMore.get();
    for (const { table, keys, collection } of observer.tables) {
      const rows = tables.get(table) ?? new Map<string, Row>();
      tables.set(table, rows);
      const base = collection.base;
      let dirty: Iterable<string> = keys;
      let visible: Set<string> | undefined;
      // A new cut starts at its declared limit, even after loadMore.
      const root = table === runtime.rootMeta.name;
      if (limit && root && base.size > limit) {
        hasMore = true;
        if (observer.clipped && !keys.size) continue;
        visible = new Set(runtime.rows.keys().slice(0, limit));
      }
      if (visible || initial || (observer.clipped && root)) {
        dirty = visible ?? base.keys();
        if (rows.size) dirty = new Set([...rows.keys(), ...dirty]);
      }
      if (root) observer.clipped = !!visible;
      for (const key of dirty) {
        const value = visible && !visible.has(key) ? undefined : base.get(key);
        const old = rows.get(key);
        if (value !== undefined && unchanged(old, value)) continue;
        if (old) payload -= charge(table, key, old);
        if (value === undefined) {
          if (rows.delete(key)) deletes.push({ table, key });
        } else {
          const row = cleanRow(value);
          added += charge(table, key, row);
          if (added > remaining) return overflow();
          rows.set(key, row);
          puts.push({ table, key, value: row });
        }
      }
      keys.clear();
    }
    if (!initial && !puts.length && !deletes.length && previous?.record.hasMore === hasMore &&
        previous.record.expiresAt > now && previous.bytes <= remaining) return;
    const record = {
      view: runtime.view.name, paramsKey, tables: [...tables.keys()], hasMore,
      savedAt: now, expiresAt: now + ttlMs,
    };
    payload += added;
    const bytes = total(record, payload);
    if (bytes > remaining) return overflow();
    cache.set(route, { record, tables, bytes, payload });
    staged.set(route, { type: previous?.tables.size ? "patch" : "replace", route, record, puts, deletes });
  }

  function trim(now: number, active?: Set<string>, remaining = maxBytes, slots = maxEntries) {
    for (const [route, entry] of [...cache].sort((a, b) => b[1].record.savedAt - a[1].record.savedAt)) {
      if (active?.has(route)) continue;
      if (entry.record.expiresAt <= now || !slots || entry.bytes > remaining) {
        detach(route);
        drop(route);
      }
      else { slots--; remaining -= entry.bytes; }
    }
  }

  function eligible(runtime: Runtime) {
    if (!runtime.remote || !views.includes(runtime.view.name) || (!options.includeWarm && !runtime.foreground()) ||
        runtime.detailPhase() !== "confirmed" || runtime.hasOverlay()) return false;
    const meta = runtime.inspectMeta();
    return meta.freshness === "live" && !meta.error && !meta.expanding;
  }
  function retire(runtime: Runtime) {
    if (!eligible(runtime)) return;
    const paramsKey = canonicalParams(runtime.params());
    const route = identity(runtime.view.name, paramsKey);
    const now = Date.now();
    capture(runtime, route, paramsKey, now, maxBytes);
    if (staged.size) {
      if (encoder) trim(now);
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
      if (disposed || epoch !== generation || !mounts || pending()) return;
      const now = Date.now();
      let remaining = maxBytes;
      let slots = maxEntries;
      const active = new Set<string>();
      // Prefer an exact foreground mount over a duplicate parked cut.
      const candidates = [...mounts.values()].filter(eligible);
      candidates.sort((a, b) => Number(b.foreground()) - Number(a.foreground()));
      for (const runtime of candidates) {
        if (!slots) break;
        const paramsKey = canonicalParams(runtime.params());
        const route = identity(runtime.view.name, paramsKey);
        if (active.has(route)) continue;
        capture(runtime, route, paramsKey, now, remaining);
        active.add(route);
        const entry = cache.get(route);
        if (entry) {
          remaining -= entry.bytes;
          slots--;
        }
      }
      for (const key of observers.keys()) if (!active.has(key)) detach(key);
      trim(now, active, remaining, slots);
      if (!staged.size) return;
      const changes = [...staged.values()];
      staged.clear();
      written = new Set(cache.keys());
      await adapter.apply(namespace, changes);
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
      for (const [key, observer] of observers) if (observer.cutId === event.cutId) detach(key);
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
