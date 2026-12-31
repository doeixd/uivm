import type { ClientHydrationAccess, IvmClient } from "./client.js";
import type { ListDetailDef } from "./list-detail.js";
import type { PreloadHandle } from "./scheduler.js";

export interface DetailSweepOptions {
  /** Includes the active scope. */
  maxScopes: number;
  /** Maximum additional detail keys per pass, excluding already live rows. */
  maxRows: number;
  batchSize: number;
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
  const registry = (client as IvmClient & { __ivmHydrationAccess?: ClientHydrationAccess }).__ivmHydrationAccess?.mounts;
  if (!registry || !scopeParam || !idParam || !groupParam || groupParam === idParam || list.plan.params.length !== 1 ||
      plan.params.length !== 2 || plan.root !== list.plan.root || groupParam.serverColumn !== scopeParam.serverColumn ||
      list.plan.server.limit || plan.server.limit || plan.serverAggregate || plan.server.joins.length ||
      list.plan.serverAggregate || list.plan.server.joins.length || list.plan.rootKeyColumn !== plan.rootKeyColumn ||
      idParam.serverAlias !== plan.rootAlias || groupParam.serverAlias !== plan.rootAlias ||
      plan.server.includes.some(c => c.parentAlias !== plan.rootAlias || c.table === plan.root) ||
      new Set(plan.server.includes.map(c => c.table)).size !== plan.server.includes.length) {
    throw new TypeError("Detail sweep requires a scoped index and primary-key detail with direct includes");
  }
  for (const n of [options.maxScopes, options.maxRows, options.batchSize, options.ttlMs]) {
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

  // Borrow a single confirmed thread from a live batch. The exact foreground
  // subscription still owns writes, freshness, and first-frame reconciliation.
  function seed(target: Runtime) {
    if (!target.loading.get()) return;
    const params = target.params();
    const key = params[id.key]?.[0], project = params[group.key]?.[0];
    if (typeof key !== "string" || typeof project !== "string" || params[id.key]?.length !== 1 ||
        params[group.key]?.length !== 1) return;
    for (const source of mounts.values()) {
      if (source.view.name !== detail.name || source === target || !matches(source, group.key, project) ||
          !source.params()[id.key]?.includes(key) || !confirmed(source)) continue;
      const tables = source.snapshotConfirmedTables();
      const row = tables[plan.root]?.find(r => r[plan.rootKeyColumn] === key && r[group.serverColumn] === project);
      if (!row) continue;
      const subset = new Map([[plan.root, [row]]]);
      for (const child of plan.server.includes) {
        subset.set(child.table, (tables[child.table] ?? []).filter(r => r[child.childColumn] === row[child.parentColumn]));
      }
      target.seedFromHydration(subset);
      return;
    }
  }

  let scopes: string[] = [], active = "", signature = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let renewal: ReturnType<typeof setTimeout> | undefined;
  let job: PreloadHandle | undefined;
  let disposed = false;
  const attempted = new Set<string>();
  const indexes = new Set<string>();
  let remaining = options.maxRows;
  let cooldown = 0;
  function schedule(ms: number) {
    if (disposed || timer || job || !active || remaining <= 0) return;
    timer = setTimeout(() => {
      timer = undefined;
      advance();
    }, Math.max(ms, cooldown - Date.now()));
  }
  function run(view: typeof list, params: Record<string, unknown>, retry = true) {
    const handle = job = client.preload(view, params, { priority: "idle", ttlMs: options.ttlMs });
    void handle.done.then(result => {
      if (job !== handle) return;
      job = undefined;
      renewAfterExpiry();
      if (result.state === "completed" && result.reason === "budget") {
        remaining = 0;
        return;
      }
      if (result.state === "failed" && retry) {
        timer = setTimeout(() => {
          timer = undefined;
          run(view, params, false);
        }, 1000);
        return;
      }
      schedule(0);
    });
  }
  function advance() {
    const live = [...mounts.values()];
    // Let the existing adjacent/intent policy finish its higher-priority wave.
    if (live.some(r => r.view.name === detail.name && matches(r, group.key, scopes[0]!) &&
        r.params()[id.key]?.length === 1 && r.detailPhase() === "waiting")) return;
    for (const project of scopes) {
      const index = live.find(r => r.view.name === list.name && matches(r, scope.key, project) && confirmed(r));
      if (!index) {
        if (project === scopes[0]) return;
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
      const batch: string[] = [];
      const take = (key: string | undefined) => {
        if (!key || known.has(key) || batch.length >= options.batchSize) return;
        const token = JSON.stringify([project, key]);
        if (attempted.has(token) || remaining <= 0) return;
        attempted.add(token);
        remaining--;
        batch.push(key);
      };
      for (let i = 0; i < keys.length && batch.length < options.batchSize && remaining > 0; i++) {
        if (at < 0) take(keys[i]);
        else if (i) { take(keys[at - i]); take(keys[at + i]); }
      }
      if (batch.length) return run(detail, { [group.key]: project, [id.key]: batch });
    }
  }
  const off = client.subscribeEvents(event => {
    if (event.type === "cut:mount" && event.view === detail.name) {
      const target = mounts.get(event.cutId);
      if (target) seed(target);
    }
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
    const previous = job;
    job = undefined;
    previous?.cancel();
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
    dispose() { disposed = true; off(); reset(); },
  };
}
