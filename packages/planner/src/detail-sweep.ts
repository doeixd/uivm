import type { ClientHydrationAccess, IvmClient } from "./client.js";
import type { ListDetailDef } from "./list-detail.js";
import type { PreloadHandle } from "./scheduler.js";
import { createAdaptiveSweep, type AdaptiveMode } from "./adaptive-warming.js";

/** Observing .done during a scoped hold would promote speculative work. */
export function onTerminal(handle: PreloadHandle, callback: () => void) {
  const observe = ({ state }: ReturnType<typeof handle.status.get>) => {
    if (state !== "running" && state !== "queued" && state !== "suspended") callback();
  };
  handle.status.subscribe(observe);
  observe(handle.status.get());
}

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
  /** Optional hints in stepper order. Only current index members are eligible. */
  predict?: (scope: string, active: string, coldMs: number) => readonly string[];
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
    throw new TypeError("Expected scoped index and keyed detail");
  }
  const capacity = options.pipeline ?? 1;
  for (const n of [options.maxScopes, options.maxRows, options.batchSize, options.ttlMs, capacity, options.targetBatchBytes ?? 1, options.maxBytes ?? 1, options.maxBytesPerSecond ?? 1]) {
    if (!Number.isSafeInteger(n) || n <= 0) throw new RangeError("Invalid sweep budget");
  }
  if (!Number.isSafeInteger(options.settleMs) || options.settleMs < 0 ||
      Math.max(options.settleMs, options.ttlMs) > 2_147_483_647) {
    throw new RangeError("Invalid sweep budget");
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
  // Replan failed keys against the latest index, order and live reads.
  const retries = new Set<string>(), failed = new Set<string>();
  let retryAt = 0;
  let batchSize = options.batchSize;
  let disposed = false;
  const attempted = new Set<string>();
  const indexes = new Set<string>();
  let remaining = options.maxRows;
  let stopped = false;
  let cooldown = 0;
  function schedule(ms: number) {
    if (disposed || timer || jobs.size >= capacity || !active || (!retries.size && remaining <= 0)) return;
    timer = setTimeout(() => {
      timer = undefined;
      advance();
    }, Math.max(ms, cooldown - Date.now()));
  }
  function run(view: typeof list, params: Record<string, unknown>, distances: number[] = []) {
    const keys = params[id.key] as string[] | undefined;
    const project = String(params[keys ? group.key : scope.key]);
    const finish = keys && adaptive?.reserve(project, keys, distances);
    const handle = client.demand(view, params, {
      priority: "idle", ttlMs: options.ttlMs, reason: view === list ? "index" : "sweep",
    });
    jobs.set(handle, project);
    onTerminal(handle, () => void handle.done.then(settle));
    function settle(result: Awaited<PreloadHandle["done"]>) {
      if (!jobs.delete(handle)) return;
      finish?.(result.state === "completed", handle.status.get().bytes);
      renewAfterExpiry();
      if (stopped) return;
      if (result.state === "completed" && result.reason === "budget") {
        stopped = true;
        retries.clear();
        remaining = 0;
        return;
      }
      if (result.state === "failed") {
        for (const key of keys ?? [null]) {
          const token = JSON.stringify([project, key]);
          if (failed.has(token)) continue;
          failed.add(token);
          if (key === null) indexes.delete(project);
          else retries.add(token);
          retryAt = Date.now() + 1000;
        }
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
    if (retryAt > Date.now()) return schedule(retryAt - Date.now());
    if (adaptive && !adaptive.capacity()) {
      const ms = adaptive.delay();
      if (ms !== undefined) schedule(ms);
      return;
    }
    const live = [...mounts.values()];

    let indexing = false;
    for (const project of scopes) {
      const index = live.find(r => r.view.name === list.name && matches(r, scope.key, project) && confirmed(r));
      if (!index) {
        if (project === scopes[0]) return;
        // Fill spare slots with scoped indexes together, but never let a
        // faster later index take the earlier project's detail budget.
        if (!indexes.has(project)) {
          indexes.add(project);
          run(list, { [scope.key]: project });
          if (jobs.size >= capacity) return;
        }
        if ([...jobs.values()].includes(project)) indexing = true;
        continue;
      }
      if (indexing) return;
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
          // Hydrated exact reads already have rows. Genuine foreground
          // holds still gate dispatch in the scheduler.
          if (!r.detailHydrated()) {
            if (capacity === 1) return;
            waiting = true;
          }
        } else if (!confirmed(r)) continue;
        for (const key of r.params()[id.key] ?? []) known.add(key);
      }
      let batch: string[] = [];
      let distances: number[] = [];
      let blocked = false;
      const take = (key: string | undefined, distance: number) => {
        if (blocked || !key || known.has(key) || jobs.size >= capacity) return;
        const token = JSON.stringify([project, key]);
        if (!retries.delete(token)) {
          if (attempted.has(token) || remaining <= 0) return;
          attempted.add(token);
          remaining--;
        }
        batch.push(key);
        distances.push(distance);
        if (batch.length >= Math.min(batchSize, adaptive?.capacity() ?? Infinity)) {
          run(detail, { [group.key]: project, [id.key]: batch }, distances);
          batch = [];
          distances = [];
          if (adaptive && !adaptive.capacity()) blocked = true;
        }
      };
      if (at >= 0) for (const key of options.predict?.(project, active, adaptive?.coldMs() ?? 0).slice(0, 16) ?? []) {
        const pos = keys.indexOf(key);
        if (pos >= 0 && pos !== at) take(key, Math.abs(pos - at));
      }
      const ranges = at > -1 && adaptive?.farFirst() ? [[1, 4], [13, keys.length], [4, 13]] as const : [[0, keys.length]] as const;
      for (const [lo, hi] of ranges) for (let i = lo; i < hi && (remaining > 0 || retries.size); i++) {
        if (at < 0) take(keys[i], -1);
        else if (i) { take(keys[at - i], i); take(keys[at + i], i); }
        if (blocked || jobs.size >= capacity) return;
      }
      if (batch.length) return run(detail, { [group.key]: project, [id.key]: batch }, distances);
      if (waiting || [...jobs.values()].includes(project)) return;
    }
    // A complete walk left only removed or already covered keys.
    if (!indexing) retries.clear();
  }
  // A cancelled or failed adjacent read may never deliver a frame.
  const wake = (r: Runtime) => { if (r.view === detail) schedule(50); };
  access.terminal.add(wake);
  const resume = () => { if (active && !adaptive?.paused()) schedule(0); };
  const doc = adaptive && globalThis.document;
  const connection = adaptive && (globalThis.navigator as Navigator & { connection?: EventTarget })?.connection;
  doc?.addEventListener("visibilitychange", resume);
  connection?.addEventListener?.("change", resume);
  const off = client.subscribeEvents(event => {
    if (event.type === "cut:frame" && (event.view === list.name || event.view === detail.name)) schedule(50);
    if (event.type === "session:reset") {
      reset();
      signature = active = "";
      // Keep an explicit cache-clear barrier across session changes.
      batchSize = options.batchSize;
      scopes = [];
    }
  });
  function reset() {
    clearTimeout(renewal);
    clearTimeout(timer);
    timer = undefined;
    for (const job of jobs.keys()) job.release();
    jobs.clear();
    adaptive?.cancel();
    clearPass();
  }
  function clearPass() {
    attempted.clear();
    indexes.clear();
    retries.clear();
    failed.clear();
    retryAt = 0;
  }
  function renewAfterExpiry() {
    clearTimeout(renewal);
    // Revisit expired batches on a long-lived page. A suspended request
    // retains its scheduler position until it can finish.
    renewal = setTimeout(() => {
      if (jobs.size || retryAt > Date.now()) return renewAfterExpiry();
      clearPass();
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
