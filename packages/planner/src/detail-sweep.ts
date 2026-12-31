import type { ClientHydrationAccess, IvmClient } from "./client.js";
import type { ListDetailDef } from "./list-detail.js";
import type { PreloadHandle } from "./scheduler.js";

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
  settleMs: number;
  ttlMs: number;
}

/** Opt in for unwindowed, string-keyed lists with one scope and a detail
 * constrained by that same scope and primary key. Only direct children are
 * supported. Never infer scope values by enumerating routes or running loaders. */
export function bindDetailSweep(client: IvmClient, definition: ListDetailDef, options: DetailSweepOptions) {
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
  for (const n of [options.maxScopes, options.maxRows, options.batchSize, options.ttlMs, capacity, options.targetBatchBytes ?? 1]) {
    if (!Number.isSafeInteger(n) || n <= 0) throw new RangeError("Expected a positive detail sweep budget");
  }
  if (!Number.isSafeInteger(options.settleMs) || options.settleMs < 0 ||
      options.settleMs > 2_147_483_647 || options.ttlMs > 2_147_483_647) {
    throw new RangeError("Invalid detail sweep timing");
  }
  const mounts = registry, scope = scopeParam, id = idParam, group = groupParam;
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
  const retries = new Set<ReturnType<typeof setTimeout>>();
  let batchSize = options.batchSize;
  let disposed = false;
  const attempted = new Set<string>();
  const indexes = new Set<string>();
  let remaining = options.maxRows;
  let cooldown = 0;
  function schedule(ms: number) {
    if (disposed || timer || jobs.size >= capacity || !active || remaining <= 0) return;
    timer = setTimeout(() => {
      timer = undefined;
      advance();
    }, Math.max(ms, cooldown - Date.now()));
  }
  function run(view: typeof list, params: Record<string, unknown>, retry = true) {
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
      renewAfterExpiry();
      if (result.state === "completed" && result.reason === "budget") {
        remaining = 0;
        return;
      }
      if (result.state === "failed" && retry) {
        const retryTimer = setTimeout(() => {
          retries.delete(retryTimer);
          if (disposed) return;
          run(view, params, false);
        }, 1000);
        retries.add(retryTimer);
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
    if (retries.size || jobs.size >= capacity) return;
    const live = [...mounts.values()];
    // Let the existing adjacent/intent policy finish its higher-priority wave.
    if (live.some(r => r.view.name === detail.name && matches(r, group.key, scopes[0]!) &&
        r.params()[id.key]?.length === 1 && r.detailPhase() === "waiting")) return;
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
      for (const r of live) {
        if (r.view.name !== detail.name || !matches(r, group.key, project) || !confirmed(r)) continue;
        for (const key of r.params()[id.key] ?? []) known.add(key);
      }
      let batch: string[] = [];
      const take = (key: string | undefined) => {
        if (!key || known.has(key) || jobs.size >= capacity) return;
        const token = JSON.stringify([project, key]);
        if (attempted.has(token) || remaining <= 0) return;
        attempted.add(token);
        remaining--;
        batch.push(key);
        if (batch.length === batchSize) {
          run(detail, { [group.key]: project, [id.key]: batch });
          batch = [];
        }
      };
      for (let i = 0; i < keys.length && remaining > 0; i++) {
        if (at < 0) take(keys[i]);
        else if (i) { take(keys[at - i]); take(keys[at + i]); }
        if (jobs.size >= capacity) return;
      }
      if (batch.length) return run(detail, { [group.key]: project, [id.key]: batch });
      if ([...jobs.values()].includes(project)) return;
    }
  }
  // A cancelled or failed adjacent read may never deliver a frame.
  const wake = (r: Runtime) => { if (r.view === detail) schedule(50); };
  access.terminal.add(wake);
  const off = client.subscribeEvents(event => {
    if (event.type === "cut:frame" && (event.view === list.name || event.view === detail.name)) schedule(50);
    if (event.type === "session:reset") {
      reset();
      signature = active = "";
    }
  });
  function reset() {
    clearTimeout(renewal);
    clearTimeout(timer);
    timer = undefined;
    for (const retry of retries) clearTimeout(retry);
    retries.clear();
    for (const job of jobs.keys()) job.release();
    jobs.clear();
    attempted.clear();
    indexes.clear();
    remaining = options.maxRows;
  }
  function renewAfterExpiry() {
    clearTimeout(renewal);
    // Revisit expired batches on a long-lived page. A suspended request
    // retains its scheduler position until it can finish.
    renewal = setTimeout(() => {
      attempted.clear();
      indexes.clear();
      remaining = options.maxRows;
      start();
    }, options.ttlMs);
  }
  function start() {
    if (disposed || !active) return;
    schedule(options.settleMs);
    renewAfterExpiry();
  }
  return {
    update(project: string, key: string, available: readonly string[]) {
      const next = [...new Set([project, ...available])].slice(0, options.maxScopes);
      const token = JSON.stringify([next, key]);
      if (token === signature) return;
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
    dispose() { disposed = true; access.terminal.delete(wake); off(); reset(); },
  };
}
