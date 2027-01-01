import type { ClientHydrationAccess, IvmClient } from "./client.js";
import type { ListDetailDef } from "./list-detail.js";
import type { PreloadHandle } from "./scheduler.js";
import { createAdaptiveSweep, type AdaptiveMode } from "./adaptive-warming.js";

export interface DetailSweepOptions {
  /** Includes the active scope. */
  maxScopes: number;
  /** Maximum additional detail keys per pass, excluding already live rows. */
  maxRows: number;
  batchSize: number;
  /** Cap simultaneous batches. One keeps strictly sequential delivery. */
  pipeline?: number;
  /** Use measured bytes per row to size subsequent batches, up to batchSize. */
  targetBatchBytes?: number;
  /** Estimated detail payload budget per pass, including in-flight batches. */
  maxBytes?: number;
  /** One-second burst allowance for predicted detail payloads across route changes. */
  maxBytesPerSecond?: number;
  settleMs: number;
  ttlMs: number;
}

/** Opt in for unwindowed, string-keyed lists with one scope and a detail
 * constrained by that same scope and primary key. Only direct children are
 * supported. Never infer scope values by enumerating routes or running loaders. */
export function bindDetailSweep(client: IvmClient, definition: ListDetailDef, options: DetailSweepOptions, warm?: AdaptiveMode) {
  const { list, detail } = definition;
  const plan = detail.plan;
  const [scopeParam] = list.plan.params;
  const idParam = plan.params.find(p => p.serverColumn === plan.rootKeyColumn);
  const groupParam = plan.params.find(p => p.column === scopeParam?.column);
  const access = (client as IvmClient & { __ivmHydrationAccess?: ClientHydrationAccess }).__ivmHydrationAccess;
  const registry = access?.mounts;
  if (!registry || !scopeParam || !idParam || !groupParam || groupParam === idParam || list.plan.params.length !== 1 ||
      plan.params.length !== 2 || plan.root !== list.plan.root || groupParam.serverColumn !== scopeParam.serverColumn ||
      list.plan.server.limit || plan.server.limit || plan.serverAggregate || plan.server.joins.length ||
      list.plan.serverAggregate || list.plan.server.joins.length || list.plan.rootKeyColumn !== plan.rootKeyColumn ||
      idParam.serverAlias !== plan.rootAlias || groupParam.serverAlias !== plan.rootAlias ||
      plan.server.includes.some(c => c.parentAlias !== plan.rootAlias || c.table === plan.root) ||
      new Set(plan.server.includes.map(c => c.table)).size !== plan.server.includes.length) {
    throw new TypeError("Detail sweep requires a scoped index and primary-key detail with direct includes");
  }
  const capacity = options.pipeline ?? 1;
  for (const n of [options.maxScopes, options.maxRows, options.batchSize, options.ttlMs, capacity, options.targetBatchBytes ?? 1, options.maxBytes ?? 1, options.maxBytesPerSecond ?? 1]) {
    if (!Number.isSafeInteger(n) || n <= 0) throw new RangeError("Expected a positive detail sweep budget");
  }
  if (!Number.isSafeInteger(options.settleMs) || options.settleMs < 0 ||
      options.settleMs > 2_147_483_647 || options.ttlMs > 2_147_483_647) {
    throw new RangeError("Invalid detail sweep timing");
  }
  const mounts = registry, scope = scopeParam, id = idParam, group = groupParam;
  const adaptive = warm || options.maxBytes !== undefined || options.maxBytesPerSecond !== undefined
    ? createAdaptiveSweep(client, mounts, detail.name, group.key, id.key, options, warm ?? "observe")
    : undefined;
  type Runtime = NonNullable<ReturnType<typeof mounts.get>>;
  const confirmed = (r: Runtime) => r.detailPhase() === "confirmed" && r.coverage().freshness === "live" && !r.hasMore.get();
  const matches = (r: Runtime, key: string, value: string) => {
    const values = r.params()[key];
    return values?.length === 1 && values[0] === value;
  };

  let scopes: string[] = [], active = "", signature = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let renewal: ReturnType<typeof setTimeout> | undefined;
  const jobs = new Map<PreloadHandle, string>();
  const retries: Array<{ run(): void; at: number; rows: number }> = [];
  let batchSize = options.batchSize;
  let disposed = false;
  const attempted = new Set<string>();
  const indexes = new Set<string>();
  let remaining = options.maxRows;
  let stopped = false;
  let cooldown = 0;
  function schedule(ms: number) {
    if (disposed || timer || jobs.size >= capacity || !active || (!retries.length && remaining <= 0)) return;
    timer = setTimeout(() => {
      timer = undefined;
      advance();
    }, Math.max(ms, cooldown - Date.now()));
  }
  function run(view: typeof list, params: Record<string, unknown>, retry = true, distances: number[] = []) {
    const keys = params[id.key] as string[] | undefined;
    const finish = keys && adaptive?.reserve(String(params[group.key]), keys, distances);
    const handle = client.demand(view, params, {
      priority: "idle", ttlMs: options.ttlMs, reason: view === list ? "index" : "sweep",
    });
    jobs.set(handle, String(params[view === list ? scope.key : group.key]));
    // Reading done during a scoped foreground hold would promote speculation.
    const observe = ({ state }: ReturnType<typeof handle.status.get>) => {
      if (state === "running" || state === "queued" || state === "suspended") return;
      void handle.done.then(settle);
    };
    handle.status.subscribe(observe);
    observe(handle.status.get());
    function settle(result: Awaited<PreloadHandle["done"]>) {
      if (!jobs.delete(handle)) return;
      finish?.(result.state === "completed", handle.status.get().bytes);
      renewAfterExpiry();
      if (stopped) return;
      if (result.state === "completed" && result.reason === "budget") {
        stopped = true;
        retries.length = 0;
        remaining = 0;
        return;
      }
      if (result.state === "failed" && retry) {
        retries.push({ at: Date.now() + 1000, rows: keys?.length ?? 0, run: () => run(view, params, false, distances) });
        schedule(1000);
        return;
      }
      const { bytes, loadedRows } = handle.status.get();
      if (view === detail && options.targetBatchBytes && bytes && loadedRows && result.state === "completed") {
        const target = Math.floor(options.targetBatchBytes * loadedRows / bytes);
        // Shrink immediately for expensive threads. Grow gradually after a light frame.
        batchSize = Math.max(1, Math.min(options.batchSize, Math.ceil(batchSize * 1.5), target));
      }
      schedule(0);
    }
  }
  function advance() {
    if (stopped || jobs.size >= capacity || adaptive?.paused()) return;
    const retry = retries[0];
    if (retry && retry.at > Date.now()) return schedule(retry.at - Date.now());
    if (adaptive && adaptive.capacity() < (retry?.rows ?? 1)) {
      const ms = adaptive.delay(retry?.rows);
      if (ms !== undefined) schedule(ms);
      // If the request no longer fits, keep going with smaller batches.
      else if (retry && !jobs.size) { retries.shift(); schedule(0); }
      return;
    }
    if (retry) return retries.shift()!.run();
    const live = [...mounts.values()];

    for (const project of scopes) {
      const index = live.find(r => r.view.name === list.name && matches(r, scope.key, project) && confirmed(r));
      if (!index) {
        if (project === scopes[0] || jobs.size) return;
        if (indexes.has(project)) continue;
        indexes.add(project);
        return run(list, { [scope.key]: project });
      }
      const keys = index.rows.keys();
      const at = project === scopes[0] ? keys.indexOf(active) : -1;
      if (project === scopes[0] && at < 0) return;
      const known = new Set<unknown>();
      // Sequential sweeps wait for neighbors. Pipelined sweeps can fill
      // spare slots, but must skip keys already traveling on another read.
      let waiting = false;
      for (const r of live) {
        if (r.view !== detail || !matches(r, group.key, project)) continue;
        if (r.detailPhase() === "waiting") {
          if (capacity === 1) return;
          waiting = true;
        } else if (!confirmed(r)) continue;
        for (const key of r.params()[id.key] ?? []) known.add(key);
      }
      let batch: string[] = [];
      let distances: number[] = [];
      let blocked = false;
      const take = (key: string | undefined, distance: number) => {
        if (blocked || !key || known.has(key) || jobs.size >= capacity) return;
        const token = JSON.stringify([project, key]);
        if (attempted.has(token) || remaining <= 0) return;
        attempted.add(token);
        remaining--;
        batch.push(key);
        distances.push(distance);
        if (batch.length >= Math.min(batchSize, adaptive?.capacity() ?? Infinity)) {
          run(detail, { [group.key]: project, [id.key]: batch }, true, distances);
          batch = [];
          distances = [];
          if (adaptive && !adaptive.capacity()) blocked = true;
        }
      };
      const ranges = at > -1 && adaptive?.farFirst() ? [[1, 4], [13, keys.length], [4, 13]] as const : [[0, keys.length]] as const;
      for (const [lo, hi] of ranges) for (let i = lo; i < hi && remaining > 0; i++) {
        if (at < 0) take(keys[i], -1);
        else if (i) { take(keys[at - i], i); take(keys[at + i], i); }
        if (blocked || jobs.size >= capacity) return;
      }
      if (batch.length) return run(detail, { [group.key]: project, [id.key]: batch }, true, distances);
      if (waiting || [...jobs.values()].includes(project)) return;
    }
  }
  // A cancelled or failed adjacent read may never deliver a frame.
  const wake = (r: Runtime) => { if (r.view === detail) schedule(50); };
  access.terminal.add(wake);
  const resume = () => { if (active && !adaptive?.paused()) schedule(0); };
  const doc = adaptive && typeof document !== "undefined" ? document : undefined;
  const connection = adaptive && typeof navigator !== "undefined" ? (navigator as Navigator & { connection?: EventTarget }).connection : undefined;
  doc?.addEventListener("visibilitychange", resume);
  connection?.addEventListener?.("change", resume);
  const off = client.subscribeEvents(event => {
    if (event.type === "cut:frame" && (event.view === list.name || event.view === detail.name)) schedule(50);
    if (event.type === "session:reset") {
      reset();
      signature = active = "";
      cooldown = 0;
      batchSize = options.batchSize;
      scopes = [];
    }
  });
  function reset() {
    clearTimeout(renewal);
    clearTimeout(timer);
    timer = undefined;
    retries.length = 0;
    for (const job of jobs.keys()) job.release();
    jobs.clear();
    adaptive?.cancel();
    attempted.clear();
    indexes.clear();
    remaining = options.maxRows;
  }
  function renewAfterExpiry() {
    clearTimeout(renewal);
    // Revisit expired batches on a long-lived page. A suspended request
    // retains its scheduler position until it can finish.
    renewal = setTimeout(() => {
      if (jobs.size || retries.length) return renewAfterExpiry();
      attempted.clear();
      indexes.clear();
      start();
    }, options.ttlMs);
  }
  function start() {
    if (disposed || !active) return;
    stopped = false;
    remaining = adaptive?.begin() ?? options.maxRows;
    schedule(options.settleMs);
    renewAfterExpiry();
  }
  return {
    inspect: () => adaptive?.snapshot(),
    setMode(mode: AdaptiveMode) {
      if (adaptive) {
        const limit = adaptive.setMode(mode);
        if (!stopped) remaining = limit - attempted.size;
      }
      resume();
    },
    update(project: string, key: string, available: readonly string[]) {
      const next = [...new Set([project, ...available])].slice(0, options.maxScopes);
      // Recenter within the same allowed projects. The next free slot
      // uses the latest order, retaining leases, deadlines and byte debits.
      const token = JSON.stringify(next);
      if (token === signature && active && key) {
        if (active !== key) {
          active = key;
          schedule(0);
        }
        return;
      }
      signature = token;
      reset();
      scopes = next;
      active = project ? key : "";
      start();
    },
    clear({ cooldownMs }: { cooldownMs: number }) {
      cooldown = Date.now() + cooldownMs;
      reset();
      start();
    },
    dispose() {
      disposed = true;
      doc?.removeEventListener("visibilitychange", resume);
      connection?.removeEventListener?.("change", resume);
      adaptive?.dispose();
      access.terminal.delete(wake);
      off();
      reset();
    },
  };
}
