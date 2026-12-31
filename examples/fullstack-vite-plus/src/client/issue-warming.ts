import { untrack } from "solid-js";
import type { IvmClient, PreloadHandle } from "@doeixd/uivm/client";
import {
  activeProjectView, issueCommentCountsView, projectIssueIndexView, projectIssuesView, projectStatsView,
} from "../shared/views.js";
import type { PulseRouter } from "./services.js";

interface Navigation {
  clear(options: { cooldownMs: number }): void;
  dispose(): void;
}

// Six small project reads plus one shared count query fit in the same wave.
// Detail threads still have their own two-slot budget in issue-navigation.ts.
const projectLimit = 3;
export const pulseScheduler = {
  cache: { maxViews: 64, maxBytes: 8 * 1024 * 1024, eviction: "lru" },
  background: {
    concurrency: 2 * projectLimit + 1,
    chunkSize: 50,
    resumeDelayMs: 100,
    maxBytesPerSecond: 512 * 1024,
    maxBufferedBytes: 12 * 1024 * 1024,
  },
  idle: { pauseWhenHidden: true, respectSaveData: true },
} as const;

/** Warm the next route layer without making its data a route dependency.
 * Keep ownership above the outlet so switching surfaces can adopt in-flight reads. */
export function workspaceWarming(client: IvmClient, router: PulseRouter, projects: () => readonly string[]) {
  // Retain only an expiry after completion. A handle captures its live runtime.
  const jobs = new Map<string, PreloadHandle | number>();
  const ttlMs = 120_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  function update() {
    const match = router.current();
    const ids = projects().slice(0, projectLimit);
    if (disposed || timer || match.notFound) return;
    const required = new Set(match.chain.flatMap(layer => layer.route.views ?? []).map(view => view.name));
    const current = match.id === "overview" ? undefined : match.params.projectId;
    const wanted = new Set<string>();
    function warm(view: string, projectId?: string) {
      const key = JSON.stringify([view, projectId]);
      wanted.add(key);
      if (required.has(view) && (!projectId || projectId === current)) return;
      const previous = jobs.get(key);
      if (previous !== undefined && (typeof previous !== "number" || previous > Date.now())) return;
      const params = projectId ? { projectId } : undefined;
      if (client.hasForegroundCut(view, params)) return;
      try {
        // On the overview every project is one click away. Deeper in a
        // project, give its viewport and stepper precedence over the sidebar.
        const priority = current && projectId && projectId !== current ? "idle" : "background";
        const job = client.preload(view, params, { priority, ttlMs });
        jobs.set(key, job);
        const settle = ({ state }: ReturnType<typeof job.status.get>) => {
          if (jobs.get(key) !== job) return;
          if (state === "completed" || state === "promoted") jobs.set(key, Date.now() + ttlMs);
          if (state === "failed" || state === "cancelled") jobs.delete(key);
        };
        job.status.subscribe(settle);
        settle(untrack(() => job.status.get()));
      } catch {
        // A speculative read must not take down the current route. Retry on the next change.
      }
    }
    // The URL is known before the sidebar arrives. Start the active branch first.
    if (current) {
      warm(activeProjectView.name, current);
      warm(projectIssuesView.name, current);
      if (required.has(projectIssuesView.name) || required.has(projectIssueIndexView.name)) {
        warm(projectIssueIndexView.name, current);
      }
    }
    warm(projectStatsView.name);
    warm(issueCommentCountsView.name);
    for (const id of ids) {
      if (id === current) continue;
      warm(activeProjectView.name, id);
      warm(projectIssuesView.name, id);
    }
    // Required keys stay wanted through lazy route adoption. An obsolete
    // index or a removed sidebar project should release its pending work.
    for (const [key, job] of jobs) {
      if (wanted.has(key) && (typeof job !== "number" || job > Date.now())) continue;
      jobs.delete(key);
      if (typeof job !== "number") job.cancel();
    }
  }
  function cancel() {
    const pending = [...jobs.values()];
    jobs.clear();
    for (const job of pending) if (typeof job !== "number") job.cancel();
  }
  return {
    update,
    clear({ cooldownMs }: { cooldownMs: number }) {
      clearTimeout(timer);
      timer = setTimeout(() => { timer = undefined; update(); }, cooldownMs);
      cancel();
    },
    dispose() { disposed = true; clearTimeout(timer); cancel(); },
  };
}

/** Pulse owns keyboard repeat and the cache button across route changes.
 * Per-view timers, demand and leases belong to bindListDetail. */
export interface IssueWarmingCoordinator {
  readonly enabled: boolean;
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

export function createIssueWarmingCoordinator(client: IvmClient, _router: PulseRouter): IssueWarmingCoordinator {
  const bindings = new Set<Navigation>();
  let cooldownUntil = 0;
  let lastStep = -Infinity;
  const onClearCache = (cooldownMs = 750) => {
    cooldownUntil = Date.now() + cooldownMs;
    for (const nav of bindings) nav.clear({ cooldownMs });
  };
  const unsubscribe = client.subscribeEvents(event => {
    if (event.type === "session:reset") onClearCache();
  });
  return {
    enabled: true,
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
