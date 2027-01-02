import { createLookahead } from "./lookahead.js";
import { untrack } from "solid-js";
import { bindNavigationWarming } from "@doeixd/uivm/warming";
import { detailSweep, siblingNavigation, sweepMode } from "../shared/issue-navigation.js";
import { issueCommentCountsView, projectStatsView } from "../shared/views.js";
import type { IvmClient } from "@doeixd/uivm/client";
import { pulseHierarchy, pulseRoutes } from "../shared/routes.js";
import type { PulseRouter } from "./services.js";

/** Sidebar preloads can finish before the SSR list gets its first frame. */
export function projectListConfirmed(client: IvmClient, projectId: string | undefined) {
  return !!projectId && client.inspect().activeCuts.some(cut =>
    cut.view === "projectIssues" && cut.role === "foreground" &&
    cut.plan.params.some(param => param.column === "projectId" && cut.params[param.key]?.includes(projectId)) &&
    cut.freshness === "live" && !cut.error && cut.confirmedRows > 0);
}

interface Navigation {
  clear(options: { cooldownMs: number }): void;
  dispose(): void;
}

// Six small project reads plus one shared count query fit in the same wave.
// List warming and the six detail neighbors have separate limits in issue-navigation.ts.
const projectLimit = pulseHierarchy.sidebarLimit;

export const pulseScheduler = {
  cache: { maxViews: 64, maxBytes: 8 * 1024 * 1024, eviction: "lru" },
  background: {
    concurrency: 2 * projectLimit + 1,
    chunkSize: 50,
    // The scheduler already prioritizes foreground work. Repeated steps
    // should not restart a quiet period after each navigation.
    resumeDelayMs: 0,
    progressDuringSubscribe: sweepMode === "auto",
    maxBytesPerSecond: 512 * 1024,
    maxBufferedBytes: 12 * 1024 * 1024,
  },
  idle: { pauseWhenHidden: true, respectSaveData: true },
} as const;

/** Warm the next route layer without making its data a route dependency.
 * Keep ownership above the outlet so switching surfaces can adopt in-flight reads. */
export function workspaceWarming(client: IvmClient, router: PulseRouter, projects: () => readonly string[], predict?: (scope: string, active: string, coldMs: number) => readonly string[], pending?: IssueWarmingCoordinator["pendingPage"]) {
  const warming = bindNavigationWarming(client, {
    ...(pending && { pending }),
    routes: pulseRoutes,
    destinations: pulseHierarchy.sidebar,
    navigation: siblingNavigation,
    warm: sweepMode,
    sweep: { ...detailSweep, maxScopes: projectLimit, ...(predict && { predict }) },
  });
  // The initial foreground route holds background requests until its first
  // response. Start the two unscoped dependencies of the bundled list in
  // that same exchange. Normal sidebar warming adopts the same scheduler jobs.
  const initial: ReturnType<IvmClient["demand"]>[] = [];
  if (pending && router.current().id === "settings" && !globalThis.document?.hidden &&
      globalThis.navigator?.onLine !== false &&
      !(globalThis.navigator as Navigator & { connection?: { saveData?: boolean } })?.connection?.saveData) {
    for (const view of [issueCommentCountsView.name, projectStatsView.name]) {
      if (client.hasForegroundCut(view) || client.coverage(view).freshness === "live") continue;
      initial.push(client.demand(view, undefined, { priority: "user-visible", reason: "route", ttlMs: 120_000 }));
    }
  }
  const release = () => { for (const handle of initial.splice(0)) handle.release(); };
  return {
    ...warming,
    clear(options: { cooldownMs: number }) { release(); warming.clear(options); },
    dispose() { release(); warming.dispose(); },
    update() {
      const match = router.current(), ids = projects();
      // Wait for the parent subscription before scheduling another page read.
      if (pending && match.id === "settings" && !ids.length) return;
      untrack(() => warming.update(match, ids));
      release();
    },
  };
}

/** Pulse owns keyboard repeat and the cache button across route changes.
 * Per-view timers, demand and leases belong to bindListDetail. */
export interface IssueWarmingCoordinator {
  pendingPage?(view: string, owner?: string): boolean;
  readonly enabled: boolean;
  readonly lookahead?: ReturnType<typeof createLookahead>;
  attach(nav: Navigation): () => void;
  shouldAllowStepRepeat(isRepeat: boolean, intervalMs?: number): boolean;
  onClearCache(cooldownMs?: number): void;
  dispose(): void;
}

export const NOOP_WARMING_COORDINATOR: IssueWarmingCoordinator = {
  enabled: false,
  attach: nav => () => nav.dispose(),
  shouldAllowStepRepeat: () => true,
  onClearCache() {},
  dispose() {},
};

export function createIssueWarmingCoordinator(client: IvmClient, _router: PulseRouter, bundle?: Pick<IssueWarmingCoordinator, "pendingPage">): IssueWarmingCoordinator {
  const lookahead = sweepMode === "auto" ? createLookahead() : undefined;
  const bindings = new Set<Navigation>();
  let cooldownUntil = 0;
  let lastStep = -Infinity;
  const onClearCache = (cooldownMs = 750) => {
    lookahead?.reset();
    cooldownUntil = Date.now() + cooldownMs;
    for (const nav of bindings) nav.clear({ cooldownMs });
  };
  const unsubscribe = client.subscribeEvents(event => {
    if (event.type === "session:reset") onClearCache();
  });
  return {
    enabled: true,
    ...(bundle?.pendingPage && { pendingPage: bundle.pendingPage }),
    ...(lookahead && { lookahead }),
    attach(nav) {
      bindings.add(nav);
      const remaining = cooldownUntil - Date.now();
      if (remaining > 0) nav.clear({ cooldownMs: remaining });
      return () => { bindings.delete(nav); nav.dispose(); };
    },
    shouldAllowStepRepeat(repeat, intervalMs = 85) {
      const now = Date.now();
      if (repeat && now - lastStep < intervalMs) return false;
      lastStep = now;
      return true;
    },
    onClearCache,
    dispose() {
      unsubscribe();
      for (const nav of bindings) nav.dispose();
      bindings.clear();
    },
  };
}
