import type { IvmClient } from "./client.js";
import type { ListDetailDef } from "./list-detail.js";
import type { RouteDef, RouteIdOf, RouteMatch } from "./router.js";
import type { PreloadHandle } from "./scheduler.js";
import { bindDetailSweep, type DetailSweepOptions } from "./detail-sweep.js";

type Route = RouteDef<any, any, any, any, any>;
export interface NavigationPolicy<Routes extends readonly Route[]> {
  routes: Routes;
  /** Only these routes may be explored across authorized scopes. */
  destinations: readonly RouteIdOf<Routes>[];
  navigation: ListDetailDef;
  sweep: DetailSweepOptions;
  /** Omit for the fixed policy. Observe records decisions without applying them. */
  warm?: "auto" | "observe";
  ttlMs?: number;
}

/** Compile a navigation policy once. No loader, route guard or arbitrary params
 * mapper is executed speculatively. Update from the app shell's route effect. */
export function bindNavigationWarming<const Routes extends readonly Route[]>(
  client: IvmClient, policy: NavigationPolicy<Routes>,
) {
  const { list, detail } = policy.navigation;
  const scope = list.plan.params[0]?.column;
  const identity = detail.plan.params.find(p => p.serverColumn === detail.plan.rootKeyColumn)?.column;
  if (!scope || !identity) throw new TypeError("Expected a scoped list and a detail key");
  const shared = new Set<string>(), scoped = new Set<string>();
  const destinations = new Set<string>(policy.destinations);
  const lists = new Set<string>(), details = new Set<string>();
  function visit(routes: readonly Route[]) {
    for (const route of routes) {
      for (const view of route.views ?? []) {
        if (view.name === detail.name) details.add(route.id);
        if (view.plan.root === list.plan.root && view.plan.params.length === 1 &&
            view.plan.params[0]?.column === scope) lists.add(route.id);
        if (!destinations.has(route.id) || route.cutParams) continue;
        if (!view.plan.params.length) shared.add(view.name);
        else if (view.plan.params.every(p => p.column === scope)) scoped.add(view.name);
      }
      if (route.children) visit(route.children);
    }
  }
  visit(policy.routes);
  const sweep = policy.navigation.warm !== false && bindDetailSweep(client, policy.navigation, policy.sweep, policy.warm);
  const jobs = new Map<string, { handle: PreloadHandle; priority: "idle" | "background" }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let latest: [RouteMatch<string>, readonly string[]] | undefined;
  function update(match: RouteMatch<string>, available: readonly string[]) {
    if (disposed) return;
    const ids = available.slice(0, policy.sweep.maxScopes);
    latest = [match, ids];
    // The sweep enforces its own cooldown. Keep its scope current so its
    // timer cannot resume the previous route before the sidebar timer fires.
    const current = !match.notFound && match.chain.some(layer => layer.route.path.split("/").includes(":" + scope))
      ? match.params[scope!] : undefined;
    if (sweep) sweep.update(current ?? "", details.has(match.id) ? match.params[identity!] ?? "" : "", ids);
    if (timer) return;
    const required = new Set(match.chain.flatMap(layer => layer.route.views ?? []).map(v => v.name));
    const wanted = new Set<string>();
    function warm(view: string, owner?: string) {
      const key = JSON.stringify([view, owner]);
      wanted.add(key);
      if (required.has(view) && (!owner || owner === current)) return;
      const priority = current && owner && current !== owner ? "idle" : "background";
      const previous = jobs.get(key);
      if (previous?.priority === priority) return;
      const params = owner ? { [scope!]: owner } : undefined;
      if (client.hasForegroundCut(view, params)) return;
      if (previous && priority === "background") {
        previous.handle.promote(priority);
        previous.priority = priority;
        return;
      }
      try {
        // Recheck actual coverage on every route change. A TTL alone cannot
        // distinguish an evicted entry from a retained one.
        const coverage = client.coverage(view, params);
        if (coverage.freshness === "live" && (coverage.state === "complete" || coverage.state === "empty")) return;
        const handle = client.demand(view, params, { priority, reason: "route", ttlMs: policy.ttlMs ?? 120000 });
        jobs.set(key, { handle, priority });
        previous?.handle.release();
        // Observing .done inside a transition means it is a foreground
        // dependency. Sidebar reads are independent, so watch passively.
        const settled = ({ state }: ReturnType<typeof handle.status.get>) => {
          if (state === "running" || state === "queued" || state === "suspended") return;
          if (jobs.get(key)?.handle === handle) jobs.delete(key);
        };
        handle.status.subscribe(settled);
        settled(handle.status.get());
      } catch { /* Speculation must never prevent a foreground mount. */ }
    }
    if (!match.notFound) {
      if (current) {
        for (const view of scoped) warm(view, current);
        if (lists.has(match.id) && !details.has(match.id)) warm(list.name, current);
      }
      for (const view of shared) warm(view);
      for (const owner of ids) if (owner !== current) for (const view of scoped) warm(view, owner);
    }
    for (const [key, job] of jobs) if (!wanted.has(key)) {
      jobs.delete(key);
      job.handle.release();
    }
  }
  function cancel(clearTimer = true) {
    if (clearTimer) clearTimeout(timer);
    for (const job of jobs.values()) job.handle.release();
    jobs.clear();
  }
  const off = client.subscribeEvents(event => {
    if (event.type !== "session:reset") return;
    // A reset listener may have already requested a cooldown in this turn.
    // Retain the barrier but drop every scope and job from the previous session.
    latest = undefined;
    cancel(false);
  });
  return {
    inspect: () => sweep ? sweep.inspect() : undefined,
    /** Change an instrumented sweep without dropping its budget or restarting live reads. */
    setMode(mode: "auto" | "observe") { if (sweep) sweep.setMode(mode); },
    update,
    clear({ cooldownMs }: { cooldownMs: number }) {
      if (disposed) return;
      cancel();
      if (sweep) sweep.clear({ cooldownMs });
      timer = setTimeout(() => { timer = undefined; if (latest) update(...latest); }, cooldownMs);
    },
    dispose() { disposed = true; off(); cancel(); if (sweep) sweep.dispose(); },
  };
}
