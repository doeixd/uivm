import type {
  IvmClient,
  MountedView,
  PreloadHandle,
  Priority,
} from "@doeixd/uivm/client";
import type { IssuePriority, IssueStatus } from "../db/schema.js";
import { issueDetailView, projectIssueDetailsView } from "../shared/views.js";
import type { PulseRouter } from "./services.js";

const SSR_FLAG = Symbol.for("uivm.ssr.active");

const DEFAULT_HOVER_DWELL_MS = 50;
const DEFAULT_STEP_REPEAT_INTERVAL_MS = 85;
const DEFAULT_CLEAR_CACHE_COOLDOWN_MS = 750;
const LIST_WARM_SETTLE_MS = 280;
const BULK_DETAIL_WARM_SETTLE_MS = 320;
const TOUCH_WARM_SETTLE_MS = 350;
const DETAIL_LEASE_TTL_MS = 120_000;
const USER_VISIBLE_DEADLINE_MS = 15_000;
const DESTINATION_HANDOFF_GRACE_MS = 15_000;
const STEP_DIRECTION_TTL_MS = 2_500;

export type WarmableMountedView<RowType = unknown> = MountedView<RowType> & {
  prefetchMore(delta: number, options?: { readonly priority?: Priority }): void;
  warmWindow?(options: {
    readonly maxRows: number;
    readonly chunkSize?: number;
    readonly priority?: Priority;
    readonly signal?: AbortSignal;
  }): PreloadHandle;
};

export interface WarmedIssueComment {
  readonly id: string;
  readonly issueId: string;
  readonly author: string;
  readonly body: string;
  readonly createdAt: string;
}

export interface WarmedIssueDetail {
  readonly id: string;
  readonly projectId: string;
  readonly key: string;
  readonly title: string;
  readonly status: IssueStatus;
  readonly priority: IssuePriority;
  readonly assignee: string;
  readonly done: boolean;
  readonly createdAt: string;
  readonly description: string;
  readonly comments: readonly WarmedIssueComment[];
}

export interface IssueWarmingCoordinator {
  warmProjectList(projectId: string, projectIssues: MountedView<any>): void;
  scheduleProjectDetailWarm(projectId: string): void;
  getWarmedDetail(projectId: string, issueId: string): WarmedIssueDetail | undefined;
  scheduleIssueHover(
    projectId: string,
    issueId: string,
    options?: { readonly immediate?: boolean; readonly dwellMs?: number },
  ): void;
  cancelIssueHover(projectId?: string, issueId?: string): void;
  prepareDetailNavigation(
    projectId: string,
    issueId: string,
    direction?: -1 | 1,
  ): void;
  reconcileDetailWindow(
    projectId: string,
    ids: readonly string[],
    currentIndex: number,
  ): void;
  clearDetailWindow(): void;
  shouldAllowStepRepeat(isRepeat: boolean, intervalMs?: number): boolean;
  scheduleTouchWarm(projectId: string, issueIds: readonly string[]): void;
  cancelTouchWarm(): void;
  onClearCache(cooldownMs?: number): void;
  dispose(): void;
}

export const NOOP_WARMING_COORDINATOR: IssueWarmingCoordinator = {
  warmProjectList() {},
  scheduleProjectDetailWarm() {},
  getWarmedDetail: () => undefined,
  scheduleIssueHover() {},
  cancelIssueHover() {},
  prepareDetailNavigation() {},
  reconcileDetailWindow() {},
  clearDetailWindow() {},
  shouldAllowStepRepeat: () => true,
  scheduleTouchWarm() {},
  cancelTouchWarm() {},
  onClearCache() {},
  dispose() {},
};

interface ManagedLease {
  readonly key: string;
  priority: Priority;
  cancel: () => void;
}

interface BulkDetailJob {
  readonly projectId: string;
  readonly controller: AbortController;
  readonly handle: PreloadHandle;
  completed: boolean;
}

interface ListWarmJob {
  readonly projectId: string;
  readonly cutId: string;
  readonly controller: AbortController;
  readonly handle: PreloadHandle;
}

const isSsrRuntime = (): boolean =>
  Boolean((globalThis as Record<PropertyKey, unknown>)[SSR_FLAG]) ||
  typeof document === "undefined";

const unrefTimer = (timer: ReturnType<typeof setTimeout>): void => {
  (timer as { unref?: () => void }).unref?.();
};

const detailKey = (projectId: string, issueId: string): string => `${projectId}:${issueId}`;

const cancelHandle = (handle: PreloadHandle | (() => void) | undefined): void => {
  if (!handle) return;
  try {
    if ("cancel" in handle && typeof handle.cancel === "function") {
      handle.cancel("coordinator");
    } else {
      handle();
    }
  } catch {
    /* ignore */
  }
};

const extractRawComments = (commentsField: unknown): readonly any[] => {
  if (Array.isArray(commentsField)) return commentsField;
  if (
    commentsField &&
    typeof commentsField === "object" &&
    "values" in commentsField &&
    typeof (commentsField as { values?: unknown }).values === "function"
  ) {
    return (commentsField as { values(): readonly any[] }).values();
  }
  return [];
};

const cloneWarmedDetail = (raw: any): WarmedIssueDetail => ({
  id: String(raw.id),
  projectId: String(raw.projectId),
  key: String(raw.key),
  title: String(raw.title),
  status: raw.status as IssueStatus,
  priority: raw.priority as IssuePriority,
  assignee: String(raw.assignee ?? ""),
  done: Boolean(raw.done),
  createdAt: String(raw.createdAt ?? ""),
  description: String(raw.description ?? ""),
  comments: extractRawComments(raw.comments).map((c: any) => ({
    id: String(c.id),
    issueId: String(c.issueId),
    author: String(c.author ?? ""),
    body: String(c.body ?? ""),
    createdAt: String(c.createdAt ?? ""),
  })),
});

const priorityWeight = (p: Priority): number =>
  p === "critical" ? 4 : p === "user-visible" ? 3 : p === "background" ? 2 : 1;

/**
 * Persistent application-level coordinator for Pulse's generous background warming,
 * priority promotion, hover intent, sliding detail leases, and `j`/`k` handoff.
 *
 * Lives at app level so leases and repeat-throttle timestamps survive
 * `IssueDetailPage` unmount -> mount transitions without cancelling in-flight cuts!
 */
export function createIssueWarmingCoordinator(
  client: IvmClient,
  router: PulseRouter,
): IssueWarmingCoordinator {
  let disposed = false;
  let generation = 0;
  let cooldownUntil = 0;

  // 1. Background list window warming (`projectIssues.warmWindow`)
  let listWarmTimer: ReturnType<typeof setTimeout> | undefined;
  let activeListWarm: ListWarmJob | undefined;

  // 2. Project-scoped bulk detail warming (`projectIssueDetailsView`, 1 chunked cut per project)
  let pendingBulkProject: string | undefined;
  let bulkDetailTimer: ReturnType<typeof setTimeout> | undefined;
  let activeBulkJob: BulkDetailJob | undefined;
  const completedBulkProjects = new Map<string, string>();

  // Independent leases for the sliding detail window.
  const windowLeases = new Map<string, ManagedLease>();
  let windowBgTimer: ReturnType<typeof setTimeout> | undefined;
  let destinationLease:
    | {
        readonly key: string;
        readonly cancel: () => void;
        timer: ReturnType<typeof setTimeout>;
      }
    | undefined;
  let recentStepHint:
    | { readonly projectId: string; readonly direction: -1 | 1; readonly at: number }
    | undefined;
  let lastStepRepeatAt = -Infinity;

  // 4. Consolidated hover-intent state (IssuesPage rows + IssueDetailPage steppers + pins)
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingHoverKey: string | undefined;
  let hoverLease: { readonly key: string; readonly cancel: () => void } | undefined;

  // 5. Coordinator-managed touch warming (mobile devices without hover)
  let touchTimer: ReturnType<typeof setTimeout> | undefined;
  const touchLeases = new Map<string, () => void>();

  const clearTimer = (t: ReturnType<typeof setTimeout> | undefined): undefined => {
    if (t !== undefined) clearTimeout(t);
    return undefined;
  };

  const stopListWarm = () => {
    listWarmTimer = clearTimer(listWarmTimer);
    if (activeListWarm) {
      const job = activeListWarm;
      activeListWarm = undefined;
      try {
        job.controller.abort();
      } catch {
        /* ignore */
      }
      cancelHandle(job.handle);
    }
  };

  const stopBulkDetailWarm = (cancelActiveJob: boolean) => {
    bulkDetailTimer = clearTimer(bulkDetailTimer);
    if (cancelActiveJob && activeBulkJob) {
      const job = activeBulkJob;
      activeBulkJob = undefined;
      if (!job.completed) {
        try {
          job.controller.abort();
        } catch {
          /* ignore */
        }
        cancelHandle(job.handle);
      }
    }
  };

  const clearHoverState = () => {
    hoverTimer = clearTimer(hoverTimer);
    pendingHoverKey = undefined;
    if (hoverLease) {
      const lease = hoverLease;
      hoverLease = undefined;
      lease.cancel();
    }
  };

  const clearDestinationLease = () => {
    if (!destinationLease) return;
    const prev = destinationLease;
    destinationLease = undefined;
    clearTimeout(prev.timer);
    prev.cancel();
  };

  const cancelTouchWarm = () => {
    touchTimer = clearTimer(touchTimer);
    if (touchLeases.size === 0) return;
    const stops = [...touchLeases.values()];
    touchLeases.clear();
    for (const stop of stops) stop();
  };

  const clearDetailWindow = () => {
    windowBgTimer = clearTimer(windowBgTimer);
    if (windowLeases.size === 0) return;
    const entries = [...windowLeases.values()];
    windowLeases.clear();
    for (const entry of entries) {
      entry.cancel();
    }
  };

  const acquireDetailPreload = (
    projectId: string,
    issueId: string,
    priority: Priority,
    settled?: () => void,
  ): (() => void) => {
    if (disposed || isSsrRuntime()) return () => {};
    try {
      const handle = client.preload(
        issueDetailView,
        { projectId: [projectId], issueId: [issueId] },
        {
          priority,
          ttlMs: DETAIL_LEASE_TTL_MS,
          ...(priority !== "background" ? { deadlineMs: USER_VISIBLE_DEADLINE_MS } : {}),
        },
      );
      if (settled) void handle.done.then(settled, settled);
      return () => cancelHandle(handle);
    } catch {
      return () => {};
    }
  };

  const computeDelayWithCooldown = (baseDelayMs: number): number => {
    const remainingCooldown = Math.max(0, cooldownUntil - Date.now());
    return Math.max(baseDelayMs, remainingCooldown);
  };

  const parkedBulkId = (projectId: string) =>
    client.inspect().activeCuts.find(cut => {
      const ids = cut.params["__uivm_route.projectId"] ?? cut.params.projectId;
      return cut.role === "parked" && cut.view === projectIssueDetailsView.name &&
        Object.keys(cut.params).length === 1 && Array.isArray(ids) &&
        ids.length === 1 && ids[0] === projectId;
    })?.cutId;

  const hasParkedBulkCutForProject = (projectId: string) =>
    completedBulkProjects.get(projectId) === parkedBulkId(projectId);

  const scheduleProjectDetailWarm = (projectId: string): void => {
    if (disposed || isSsrRuntime() || !projectId) return;

    if (bulkDetailTimer !== undefined && pendingBulkProject === projectId) return;

    // Already warmed and still alive in cache -> nothing to do!
    if (completedBulkProjects.has(projectId) && hasParkedBulkCutForProject(projectId)) {
      return;
    }

    // Already warming this exact project in-flight -> keep running!
    if (activeBulkJob && activeBulkJob.projectId === projectId && !activeBulkJob.completed) {
      return;
    }

    // Switching projects -> cancel any obsolete in-flight bulk warm for another project
    if (activeBulkJob && activeBulkJob.projectId !== projectId) {
      stopBulkDetailWarm(true);
    }

    bulkDetailTimer = clearTimer(bulkDetailTimer);
    const expectedGen = generation;
    const delayMs = computeDelayWithCooldown(BULK_DETAIL_WARM_SETTLE_MS);

    pendingBulkProject = projectId;
    bulkDetailTimer = setTimeout(() => {
      bulkDetailTimer = undefined;
      if (disposed || expectedGen !== generation) return;
      const route = router.current();
      if (
        route.id !== "issues" &&
        route.id !== "projectIndex" &&
        route.id !== "issueDetail"
      ) {
        return;
      }
      if ((route.params.projectId || "p-core") !== projectId) return;
      if (completedBulkProjects.has(projectId) && hasParkedBulkCutForProject(projectId)) {
        return;
      }

      const controller = new AbortController();
      let handle: PreloadHandle;
      try {
        handle = client.preload(
          projectIssueDetailsView,
          { projectId: [projectId] },
          {
            strategy: "expand",
            priority: "background",
            chunkSize: 150,
            maxRows: 400,
            ttlMs: DETAIL_LEASE_TTL_MS,
            signal: controller.signal,
          },
        );
      } catch {
        return;
      }

      const job: BulkDetailJob = {
        projectId,
        controller,
        handle,
        completed: false,
      };
      activeBulkJob = job;

      void handle.done.then(
        (result) => {
          if (disposed || expectedGen !== generation) return;
          if (result.state === "completed") {
            job.completed = true;
            const id = parkedBulkId(projectId);
            if (id) completedBulkProjects.set(projectId, id);
          }
          if (activeBulkJob === job) {
            activeBulkJob = undefined;
          }
        },
        () => {
          if (activeBulkJob === job) {
            activeBulkJob = undefined;
          }
        },
      );
    }, delayMs);
    unrefTimer(bulkDetailTimer);
  };

  const warmProjectList = (projectId: string, projectIssues: MountedView<any>): void => {
    if (disposed || isSsrRuntime() || !projectId) return;
    if (projectIssues.loading()) return;

    // Schedule bulk project detail warming alongside list warming (both respect cooldown!)
    scheduleProjectDetailWarm(projectId);

    const warmable = projectIssues as WarmableMountedView;
    if (typeof warmable.warmWindow !== "function") return;
    if (!projectIssues.hasMore()) return;

    // Already warming this exact cut -> avoid restarting!
    if (
      activeListWarm &&
      activeListWarm.projectId === projectId &&
      activeListWarm.cutId === projectIssues.cutId
    ) {
      return;
    }

    stopListWarm();
    const expectedGen = generation;
    const expectedCutId = projectIssues.cutId;
    const delayMs = computeDelayWithCooldown(LIST_WARM_SETTLE_MS);

    listWarmTimer = setTimeout(() => {
      listWarmTimer = undefined;
      if (disposed || expectedGen !== generation) return;
      const route = router.current();
      if (route.id !== "issues" && route.id !== "projectIndex") return;
      if ((route.params.projectId || "p-core") !== projectId) return;
      if (projectIssues.cutId !== expectedCutId || projectIssues.loading() || !projectIssues.hasMore()) {
        return;
      }

      const controller = new AbortController();
      let handle: PreloadHandle;
      try {
        handle = warmable.warmWindow!({
          maxRows: 400,
          chunkSize: 75,
          priority: "background",
          signal: controller.signal,
        });
      } catch {
        return;
      }

      const job: ListWarmJob = {
        projectId,
        cutId: expectedCutId,
        controller,
        handle,
      };
      activeListWarm = job;

      void handle.done.then(
        () => {
          if (activeListWarm === job) activeListWarm = undefined;
        },
        () => {
          if (activeListWarm === job) activeListWarm = undefined;
        },
      );
    }, delayMs);
    unrefTimer(listWarmTimer);
  };

  const getWarmedDetail = (projectId: string, issueId: string): WarmedIssueDetail | undefined => {
    if (disposed || !projectId || !issueId) return undefined;

    const id = completedBulkProjects.get(projectId);
    if (!id) return undefined;
    const row = client.peekParkedRow(id, issueId);
    if (!row || typeof row !== "object" || !("projectId" in row) || row.projectId !== projectId) return undefined;
    return cloneWarmedDetail(row);
  };

  const scheduleIssueHover = (
    projectId: string,
    issueId: string,
    options?: { readonly immediate?: boolean; readonly dwellMs?: number },
  ): void => {
    if (disposed || isSsrRuntime() || !projectId || !issueId) return;
    const key = detailKey(projectId, issueId);

    // Already holding an active hover lease or committing destination for this exact issue
    if (hoverLease?.key === key || destinationLease?.key === key) {
      hoverTimer = clearTimer(hoverTimer);
      pendingHoverKey = undefined;
      return;
    }

    // Already scheduled for this exact issue (unless upgrading to immediate)
    if (!options?.immediate && pendingHoverKey === key && hoverTimer !== undefined) {
      return;
    }

    hoverTimer = clearTimer(hoverTimer);
    pendingHoverKey = key;

    const commitHover = () => {
      hoverTimer = undefined;
      pendingHoverKey = undefined;
      if (disposed) return;

      // Acquire the new hover lease BEFORE releasing the obsolete one
      const nextCancel = acquireDetailPreload(projectId, issueId, "user-visible");
      const prev = hoverLease;
      hoverLease = { key, cancel: nextCancel };

      if (prev) {
        prev.cancel();
      }
    };

    if (options?.immediate) {
      commitHover();
      return;
    }

    const dwellMs = options?.dwellMs ?? DEFAULT_HOVER_DWELL_MS;
    const expectedGen = generation;
    hoverTimer = setTimeout(() => {
      if (disposed || expectedGen !== generation) return;
      commitHover();
    }, dwellMs);
    unrefTimer(hoverTimer);
  };

  const cancelIssueHover = (projectId?: string, issueId?: string): void => {
    const targetKey = projectId && issueId ? detailKey(projectId, issueId) : undefined;
    if (targetKey) {
      if (pendingHoverKey === targetKey) {
        hoverTimer = clearTimer(hoverTimer);
        pendingHoverKey = undefined;
      }
      if (hoverLease && hoverLease.key === targetKey) {
        const prev = hoverLease;
        hoverLease = undefined;
        prev.cancel();
      }
      return;
    }
    clearHoverState();
  };

  const prepareDetailNavigation = (
    projectId: string,
    issueId: string,
    direction?: -1 | 1,
  ): void => {
    if (disposed || isSsrRuntime() || !projectId || !issueId) return;
    if (direction !== undefined) {
      recentStepHint = { projectId, direction, at: Date.now() };
    }

    const key = detailKey(projectId, issueId);

    // Cancel any pending mouse hover timer that was targeting something else
    hoverTimer = clearTimer(hoverTimer);
    pendingHoverKey = undefined;

    // Acquire the persistent user-visible destination lease BEFORE releasing the old one!
    const nextCancel = acquireDetailPreload(projectId, issueId, "user-visible");
    const prevDest = destinationLease;

    const timer = setTimeout(() => {
      if (destinationLease && destinationLease.key === key && destinationLease.cancel === nextCancel) {
        destinationLease = undefined;
        nextCancel();
      }
    }, DESTINATION_HANDOFF_GRACE_MS);
    unrefTimer(timer);

    destinationLease = { key, cancel: nextCancel, timer };

    if (prevDest) {
      clearTimeout(prevDest.timer);
      prevDest.cancel();
    }

    if (hoverLease) {
      const oldHover = hoverLease;
      hoverLease = undefined;
      oldHover.cancel();
    }
  };

  const applyWindowDesired = (
    projectId: string,
    desired: ReadonlyMap<string, { readonly issueId: string; readonly priority: Priority }>,
    pruneMissing: boolean,
  ): void => {
    // 1. Acquire/upgrade ALL desired leases FIRST so overlapping cuts never disconnect!
    for (const [key, spec] of desired) {
      const existing = windowLeases.get(key);
      if (existing && priorityWeight(existing.priority) >= priorityWeight(spec.priority)) continue;
      const cancel = acquireDetailPreload(projectId, spec.issueId, spec.priority, () => {
        if (windowLeases.get(key)?.cancel === cancel) windowLeases.delete(key);
      });
      windowLeases.set(key, { key, priority: spec.priority, cancel });
      existing?.cancel();
    }

    // 2. Release out-of-window leases AFTER acquiring new overlapping ones!
    if (pruneMissing) {
      for (const [existingKey, existing] of [...windowLeases.entries()]) {
        if (desired.has(existingKey)) continue;
        windowLeases.delete(existingKey);
        existing.cancel();
      }
    }
  };

  const reconcileDetailWindow = (
    projectId: string,
    ids: readonly string[],
    currentIndex: number,
  ): void => {
    if (disposed || isSsrRuntime() || !projectId || currentIndex < 0 || currentIndex >= ids.length) {
      return;
    }

    // Repeated sibling steps must not restart the bulk timer.
    scheduleProjectDetailWarm(projectId);

    const now = Date.now();
    const isDirectionalStep =
      recentStepHint !== undefined &&
      recentStepHint.projectId === projectId &&
      now - recentStepHint.at < STEP_DIRECTION_TTL_MS;

    // `[-1, +1]` + next 2 in active `j`/`k` direction at `"user-visible"`
    const eagerOffsets: readonly number[] = isDirectionalStep
      ? recentStepHint!.direction === 1
        ? [-1, 1, 2, 3]
        : [-3, -2, -1, 1]
      : [-1, 1];

    // `~8` ahead / `~4` behind at `"background"`
    // The live bulk cut already supplies bodies and comments for covered rows.
    // Only open speculative detail cuts outside that window.
    const bulkId = completedBulkProjects.get(projectId);
    const bgOffsets: readonly number[] = isDirectionalStep
      ? recentStepHint!.direction === 1
        ? [4, 5, 6, 7, 8, 9, 10, 11, -2, -3, -4, -5]
        : [-4, -5, -6, -7, -8, -9, -10, -11, 2, 3, 4, 5]
      : [2, 3, 4, 5, 6, 7, 8, 9, -2, -3, -4, -5];

    const currentId = ids[currentIndex]!;
    const seen = new Set<string>([currentId]);
    const eagerDesired = new Map<string, { readonly issueId: string; readonly priority: Priority }>();
    const allDesired = new Map<string, { readonly issueId: string; readonly priority: Priority }>();

    for (const offset of eagerOffsets) {
      const id = ids[currentIndex + offset];
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const key = detailKey(projectId, id);
      const spec = { issueId: id, priority: "user-visible" as const };
      eagerDesired.set(key, spec);
      allDesired.set(key, spec);
    }

    for (const offset of bgOffsets) {
      const id = ids[currentIndex + offset];
      if (!id || seen.has(id) || (bulkId && client.peekParkedRow(bulkId, id))) continue;
      seen.add(id);
      const key = detailKey(projectId, id);
      allDesired.set(key, { issueId: id, priority: "background" });
    }

    windowBgTimer = clearTimer(windowBgTimer);

    const remainingCooldown = Math.max(0, cooldownUntil - now);
    if (remainingCooldown > 0 || allDesired.size > eagerDesired.size) {
      // During Clear Cache cooldown: apply only eager user-visible neighbors immediately,
      // and defer background sliding window until cooldown finishes.
      applyWindowDesired(projectId, eagerDesired, true);
      const expectedGen = generation;
      windowBgTimer = setTimeout(() => {
        windowBgTimer = undefined;
        if (disposed || expectedGen !== generation) return;
        const route = router.current();
        if (route.id !== "issueDetail") return;
        if ((route.params.projectId || "p-core") !== projectId) return;
        if (route.params.issueId !== currentId) return;
        applyWindowDesired(projectId, allDesired, true);
      }, Math.max(remainingCooldown, 180));
      unrefTimer(windowBgTimer);
    } else {
      applyWindowDesired(projectId, allDesired, true);
    }
  };

  const shouldAllowStepRepeat = (
    isRepeat: boolean,
    intervalMs = DEFAULT_STEP_REPEAT_INTERVAL_MS,
  ): boolean => {
    const now = Date.now();
    if (isRepeat && now - lastStepRepeatAt < intervalMs) {
      return false;
    }
    lastStepRepeatAt = now;
    return true;
  };

  const scheduleTouchWarm = (projectId: string, issueIds: readonly string[]): void => {
    if (disposed || isSsrRuntime()) return;
    cancelTouchWarm();
    if (!projectId || issueIds.length === 0) return;

    const expectedGen = generation;
    const targets = issueIds.slice(0, 6);
    const delayMs = computeDelayWithCooldown(TOUCH_WARM_SETTLE_MS);

    touchTimer = setTimeout(() => {
      touchTimer = undefined;
      if (disposed || expectedGen !== generation) return;
      const route = router.current();
      if (route.id !== "issues" && route.id !== "projectIndex") return;
      if ((route.params.projectId || "p-core") !== projectId) return;

      for (const id of targets) {
        const key = detailKey(projectId, id);
        if (touchLeases.has(key)) continue;
        const cancel = acquireDetailPreload(projectId, id, "background");
        touchLeases.set(key, cancel);
      }
    }, delayMs);
    unrefTimer(touchTimer);
  };

  const onClearCache = (cooldownMs = DEFAULT_CLEAR_CACHE_COOLDOWN_MS): void => {
    generation += 1;
    cooldownUntil = Date.now() + Math.max(0, cooldownMs);
    recentStepHint = undefined;
    lastStepRepeatAt = -Infinity;

    stopListWarm();
    stopBulkDetailWarm(true);
    completedBulkProjects.clear();

    clearHoverState();
    clearDestinationLease();
    clearDetailWindow();
    cancelTouchWarm();
  };

  // Watch route changes at app level:
  // - Leaving `issueDetail` completely -> release sliding detail window & destination lease
  // - Leaving issue surfaces (`overview`, `settings`) -> pause pending list/bulk/touch timers
  const unsubRouter = router.subscribe((match) => {
    if (disposed) return;
    if (match.id !== "issueDetail") {
      clearDetailWindow();
      clearDestinationLease();
      recentStepHint = undefined;
    }
    if (
      match.id !== "issues" &&
      match.id !== "projectIndex" &&
      match.id !== "issueDetail"
    ) {
      stopListWarm();
      stopBulkDetailWarm(true);
      clearHoverState();
      cancelTouchWarm();
    } else if (match.id === "issues" || match.id === "projectIndex") {
      // Returning to Issues list clears any stale detail hover lease
      clearHoverState();
    }
  });

  const unsubClientEvents = client.subscribeEvents((event) => {
    if (!disposed && event.type === "session:reset") onClearCache(750);
  });

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    generation += 1;
    unsubRouter();
    unsubClientEvents();
    stopListWarm();
    stopBulkDetailWarm(true);
    clearHoverState();
    clearDestinationLease();
    clearDetailWindow();
    cancelTouchWarm();
    completedBulkProjects.clear();
  };

  return {
    warmProjectList,
    scheduleProjectDetailWarm,
    getWarmedDetail,
    scheduleIssueHover,
    cancelIssueHover,
    prepareDetailNavigation,
    reconcileDetailWindow,
    clearDetailWindow,
    shouldAllowStepRepeat,
    scheduleTouchWarm,
    cancelTouchWarm,
    onClearCache,
    dispose,
  };
}
