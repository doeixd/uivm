import { createEffect, createProjection, createSignal } from "solid-js";
import { AsyncResult, type Cause } from "@doeixd/uivm/core";
import { defineSurface, type Priority } from "@doeixd/uivm/client";
import { bindHotkeys, createDraft, createTxState, effect, h, onCleanup, row, useHead } from "@doeixd/uivm/dom";
import { routerLink } from "@doeixd/uivm/router";
import {
  priorities,
  statuses,
  type IssuePriority,
  type IssueStatus,
} from "../../db/schema.js";
import { comments, filters, issueDraft, issues, pins, ui } from "../../shared/tables.js";
import {
  activeProjectView,
  filteredIssuesView,
  issueCommentCountsView,
  projectIssuesView,
  projectStatsView,
} from "../../shared/views.js";
import {
  AlertCircleIcon,
  CommentIcon,
  IssuesIcon,
  PlusIcon,
  PriorityIcon,
  SearchIcon,
  ShieldAlertIcon,
  SpinnerIcon,
  StarIcon,
  StatusIcon,
  TrashIcon,
} from "../icons.js";
import { EmptyState } from "../EmptyState.js";
import type { WarmableMountedView } from "../issue-warming.js";
import { FeedbackService, RouterService, WarmingService } from "../services.js";

const NEXT_STATUS: Record<IssueStatus, IssueStatus> = {
  backlog: "in_progress",
  in_progress: "done",
  done: "backlog",
};

const STATUS_LABEL: Record<IssueStatus, string> = {
  backlog: "Backlog",
  in_progress: "In Progress",
  done: "Done",
};

const PRIORITY_LABEL: Record<IssuePriority, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
};

/** Shared row-level mutations used by both keyboard hotkeys and pointer controls. */
function createIssueActions(
  writes: {
    patch(key: string, partial: { done?: boolean; status?: IssueStatus }): any;
    delete(key: string): any;
  },
  rowTx: ReturnType<typeof createTxState>,
  onDelete?: (id: string, tx: { readonly settled?: Promise<unknown> } | undefined) => void,
) {
  return {
    setDone(id: string, done: boolean) {
      rowTx.track(writes.patch(id, { done, status: done ? "done" : "in_progress" }));
    },
    cycleStatus(id: string, current: IssueStatus) {
      const next = NEXT_STATUS[current];
      rowTx.track(writes.patch(id, { status: next, done: next === "done" }));
    },
    remove(id: string) {
      const tx = writes.delete(id);
      rowTx.track(tx);
      onDelete?.(id, tx);
    },
  };
}

const SKELETON_TITLE_WIDTHS = ["56%", "42%", "64%", "48%", "52%", "38%"] as const;

/** Decorative, non-focusable list-shaped skeleton row shown while `projectIssuesView` is loading. */
function IssueSkeletonLi(index: number): HTMLElement {
  const titleWidth = SKELETON_TITLE_WIDTHS[index % SKELETON_TITLE_WIDTHS.length] ?? "50%";
  return h.li(
    {
      class: "issue-row issue-skeleton-row",
      "aria-hidden": "true",
      "data-issue-skeleton": "true",
    },
    h.span({ class: "skel-box skel-checkbox" }),
    h.span({ class: "skel-box skel-icon" }),
    h.span({ class: "skel-box skel-key" }),
    h.span({ class: "skel-box skel-dot" }),
    h.span({ class: "skel-box skel-title", style: { width: titleWidth } }),
    h.span(
      { class: "issue-meta-right" },
      h.span({ class: "skel-box skel-pill" }),
      h.span({ class: "skel-box skel-sync" }),
    ),
  );
}

/** Shared row loading / rollback-error states passed cleanly into `h.for`. */
const issueRowStates = {
  onInitial: () => h.span({ class: "skel-box skel-title", "aria-hidden": "true" }),
  onFailure: (cause: () => Cause.Cause<unknown>, res: () => any) =>
    h.div(
      { class: "issue-error" },
      ShieldAlertIcon(14),
      h.matchError(cause, {
        IvmAuthError: (e) =>
          h.span({ class: "err-badge" }, `RBAC Denied: ${e.message} (rolled back)`),
        IvmValidationError: (e) => h.span({ class: "err-badge" }, `Validation: ${e.message}`),
        _: (e) => h.span({ class: "err-badge" }, String(e)),
      }),
      h.span({ class: "muted" }, () => {
        const prev = AsyncResult.value(res());
        return prev._tag === "Some" ? ` — kept "${(prev.value as { title: string }).title}"` : "";
      }),
    ),
};

export const IssuesPage = defineSurface(
  {
    views: {
      project: activeProjectView,
      issues: filteredIssuesView,
      projectIssues: projectIssuesView,
      commentCounts: issueCommentCountsView,
      projectStats: projectStatsView,
    },
    writes: { issues, comments },
    state: { pins, filters, ui, issueDraft },
    services: {
      router: RouterService,
      feedback: FeedbackService,
      warming: WarmingService,
    },
  },
  (req, props?: { readonly params?: Readonly<Record<string, string>> }) => {
    const pinnedProjectId =
      props?.params?.projectId || req.services.router.params().projectId || "p-core";

    useHead(() => ({
      title: `${req.views.project.first()?.name ?? "Issues"} · Issues — Pulse`,
    }));

    let titleInputEl: HTMLInputElement | undefined;
    let searchInputEl: HTMLInputElement | undefined;
    let formEl: HTMLFormElement | undefined;
    let listEl: HTMLUListElement | undefined;

    // Keep the searchable title, keyboard target and row geometry for every
    // loaded issue. Mount the heavier controls only near the viewport.
    const visibility = new WeakMap<Element, (visible: boolean) => void>();
    let rowObserver: IntersectionObserver | undefined;
    let eagerRows = 25;
    onCleanup(() => rowObserver?.disconnect());
    const observeTitle = (el: HTMLElement, setNear: (near: boolean) => void) => {
      const observer = rowObserver ??= new IntersectionObserver(entries => {
        for (const entry of entries) {
          const row = entry.target.parentElement;
          visibility.get(entry.target)?.(entry.isIntersecting || !!row?.contains(document.activeElement));
        }
      }, { rootMargin: "640px 0px" });
      visibility.set(el, setNear);
      observer.observe(el);
      onCleanup(() => {
        visibility.delete(el);
        observer.unobserve(el);
      });
    };

    const DEFAULT_ISSUE_DRAFT: { readonly title: string; readonly priority: IssuePriority } = {
      title: "",
      priority: "medium",
    };
    const scopedIssueDraft = Object.assign(
      () => req.state.issueDraft().byProject[pinnedProjectId] ?? DEFAULT_ISSUE_DRAFT,
      {
        get: () => req.state.issueDraft.get().byProject[pinnedProjectId] ?? DEFAULT_ISSUE_DRAFT,
        set: (partial: Partial<{ title: string; priority: IssuePriority }>) => {
          const prevAll = req.state.issueDraft.get().byProject;
          const prev = prevAll[pinnedProjectId] ?? DEFAULT_ISSUE_DRAFT;
          const next = { ...prev, ...partial };
          const byProject = { ...prevAll };
          if (next.title === "" && next.priority === "medium") {
            delete byProject[pinnedProjectId];
          } else {
            byProject[pinnedProjectId] = next;
          }
          req.state.issueDraft.set({ byProject });
        },
      },
    );

    const draft = createDraft(scopedIssueDraft, {
      onSuccess: (label) => {
        if (label) req.services.feedback.notify("success", label);
      },
      onError: (_err, message) => req.services.feedback.notify("error", message),
    });

    const rowTx = createTxState({
      onError: (_err, message) => req.services.feedback.notify("error", message),
    });

    const actions = createIssueActions(req.writes.issues, rowTx, (id, tx) => {
      if (req.state.ui.get().previewIssue?.id === id) {
        req.state.ui.set({ previewIssue: null });
      }
      const existingPin = req.state.pins.get(id);
      if (existingPin) {
        req.state.pins.delete(id);
        void tx?.settled?.then(undefined, () => {
          if (!req.state.pins.has(id)) {
            req.state.pins.insert(existingPin);
          }
        });
      }
    });

    // Reactive row lens for the explicitly focused visible issue:
    // returns `undefined` if the focused row disappears under a filter so destructive
    // shortcuts (`x`, `s`, `d`) never silently retarget the next row.
    const focusedIssue = row(req.views.issues, () => req.state.ui().focusedIssueId || undefined);

    // Solid 2.0 O(1) selector projection: moving hover / j-k focus across 361 rows
    // only updates the 2 rows losing/gaining focus instead of re-running 722 effects.
    let prevFocusedId = "";
    const focusedRows = createProjection<Record<string, boolean>>((draft) => {
      const id = req.state.ui().focusedIssueId || "";
      if (prevFocusedId && prevFocusedId !== id) {
        delete draft[prevFocusedId];
      }
      if (id) {
        draft[id] = true;
      }
      prevFocusedId = id;
    }, {});
    const isRowFocused = (id: string) => Boolean(focusedRows[id]);

    const focusRowById = (id: string | null) => {
      req.state.ui.set({ focusedIssueId: id ?? "" });
      if (id) {
        req.services.warming.scheduleIssueHover(pinnedProjectId, id, { immediate: true });
        const rowEl = listEl?.querySelector(`[data-issue-row="${id}"]`);
        if (rowEl && typeof (rowEl as HTMLElement).scrollIntoView === "function") {
          (rowEl as HTMLElement).scrollIntoView({ block: "nearest" });
        }
      } else {
        req.services.warming.cancelIssueHover();
      }
    };

    const moveFocus = (delta: number) => {
      const ids = req.views.issues.rows.keys();
      if (ids.length === 0) {
        focusRowById(null);
        return;
      }
      const cur = req.state.ui().focusedIssueId || null;
      const idx = cur ? ids.indexOf(cur) : -1;
      const nextIdx =
        idx === -1
          ? delta > 0
            ? 0
            : ids.length - 1
          : Math.max(0, Math.min(ids.length - 1, idx + delta));
      focusRowById(ids[nextIdx] ?? null);
    };

    const rememberPreview = (cur: {
      readonly id: string;
      readonly projectId: string;
      readonly key: string;
      readonly title: string;
      readonly status: IssueStatus;
      readonly priority: IssuePriority;
      readonly assignee: string;
    }) => {
      const ids = req.views.issues.rows.keys();
      const previews: Record<string, {
        readonly id: string;
        readonly projectId: string;
        readonly key: string;
        readonly title: string;
        readonly status: IssueStatus;
        readonly priority: IssuePriority;
        readonly assignee: string;
      }> = {};
      // Until the live index arrives only nearby stepper targets need previews.
      const index = ids.indexOf(cur.id);
      for (const rowId of ids.slice(Math.max(0, index - 8), index + 9)) {
        const item = req.views.issues.value(rowId);
        if (item) {
          previews[rowId] = {
            id: item.id,
            projectId: item.projectId,
            key: item.key,
            title: item.title,
            status: item.status,
            priority: item.priority,
            assignee: item.assignee,
          };
        }
      }
      req.services.warming.prepareDetailNavigation(cur.projectId, cur.id);
      req.state.ui.set({
        focusedIssueId: cur.id,
        previewIssue: {
          id: cur.id,
          projectId: cur.projectId,
          key: cur.key,
          title: cur.title,
          status: cur.status,
          priority: cur.priority,
          assignee: cur.assignee,
        },
        ...(ids.length > 0 && cur.projectId === pinnedProjectId
          ? { siblingList: { projectId: pinnedProjectId, ids, previews } }
          : {}),
      });
    };

    const openIssue = (issue: Parameters<typeof rememberPreview>[0]) => {
      rememberPreview(issue);
      // A confirmed list row is enough to render the detail shell immediately.
      req.services.router.navigate(
        "issueDetail",
        { projectId: issue.projectId, issueId: issue.id },
        req.state.filters.get(),
        { transition: { holdMs: 0, waitFor: [] } },
      );
    };

    const openFocused = (): boolean => {
      const current = focusedIssue.value() ?? req.views.issues.first();
      if (!current) return false;
      openIssue(current);
      return true;
    };

    // Page-scoped Vim & keyboard navigation (auto-disposed on route exit!)
    bindHotkeys(
      {
        j: { allowRepeat: true, repeatIntervalMs: 70, handler: () => moveFocus(1) },
        ArrowDown: { allowRepeat: true, repeatIntervalMs: 70, handler: () => moveFocus(1) },
        k: { allowRepeat: true, repeatIntervalMs: 70, handler: () => moveFocus(-1) },
        ArrowUp: { allowRepeat: true, repeatIntervalMs: 70, handler: () => moveFocus(-1) },
        "g g": () => {
          const first = req.views.issues.rows.keys()[0];
          if (first) focusRowById(first);
        },
        G: () => {
          const ids = req.views.issues.rows.keys();
          if (ids.length > 0) focusRowById(ids[ids.length - 1]!);
        },
        o: () => {
          openFocused();
        },
        Enter: {
          preventDefault: false,
          handler: (e) => {
            if (
              e.target instanceof Element &&
              e.target.closest(
                "a, button, input, select, textarea, summary, [role='button'], [role='menuitem']",
              )
            ) {
              return;
            }
            if (openFocused()) {
              e.preventDefault();
            }
          },
        },
        x: () => {
          const current = focusedIssue.value();
          if (current) actions.setDone(current.id, !current.done);
        },
        s: () => {
          const current = focusedIssue.value();
          if (current) actions.cycleStatus(current.id, current.status);
        },
        d: () => {
          const current = focusedIssue.value();
          if (current) actions.remove(current.id);
        },
        c: () => titleInputEl?.focus(),
        "/": () => searchInputEl?.focus(),
      },
      {
        enabled: () => {
          const u = req.state.ui();
          return !u.paletteOpen && !u.shortcutsOpen && !u.sidebarOpen;
        },
      },
    );

    const pulseAttention = () => {
      titleInputEl?.focus();
      if (formEl) {
        formEl.classList.remove("attention");
        void formEl.offsetWidth;
        formEl.classList.add("attention");
        setTimeout(() => formEl?.classList.remove("attention"), 420);
      }
    };

    const handleCreate = (withWelcomeComment: boolean) => {
      const title = (draft().title || titleInputEl?.value || "").trim();
      const priority = draft().priority;
      const projectId = pinnedProjectId;

      const tx = draft.submit(
        issues,
        {
          projectId,
          title,
          description: "Created live from Pulse full-stack template.",
          priority,
        },
        (newIssue) => {
          const f = req.state.filters();
          if (
            (f.status !== "all" && f.status !== "backlog") ||
            (f.priority !== "all" && f.priority !== newIssue.priority) ||
            (f.search.trim() !== "" && !newIssue.title.toLowerCase().includes(f.search.trim().toLowerCase()))
          ) {
            req.state.filters.set({ status: "all", priority: "all", search: "" });
          }
          if (withWelcomeComment) {
            return req.tx.batch((b) => {
              b.insert(issues, newIssue);
              b.insert(comments, {
                issueId: newIssue.id,
                author: "Pulse Bot",
                body: "Issue created atomically with initial comment via `tx.batch` (1 LSN).",
              });
            });
          }
          return req.writes.issues.insert(newIssue);
        },
        {
          label: withWelcomeComment ? "Created issue + welcome note" : "Created issue",
          reset: { title: "" },
        },
      );
      if (!tx) {
        pulseAttention();
        return;
      }
      if (titleInputEl) titleInputEl.value = "";
      void tx.settled?.then(undefined, () => {
        const current = req.state.issueDraft.get().byProject[projectId];
        if (!current?.title) {
          req.state.issueDraft.set({
            byProject: {
              ...req.state.issueDraft.get().byProject,
              [projectId]: { title, priority },
            },
          });
          if (!disposed && titleInputEl && titleInputEl.value === "") {
            titleInputEl.value = title;
          }
        }
      });
    };

    type LoadAction = "25" | "100" | "all" | "search-all";
    const isLoadAllAction = (action: LoadAction | null): boolean =>
      action === "all" || action === "search-all";
    const [pendingLimit, setPendingLimit] = createSignal<number | null>(null);
    const [activeLoadAction, setActiveLoadAction] = createSignal<LoadAction | null>(null);
    const [footerNearViewport, setFooterNearViewport] = createSignal(false, {
      ownedWrite: true,
    } as any);

    let loadMore100HoverTimer: ReturnType<typeof setTimeout> | undefined;
    const clearLoadMore100Hover = () => {
      if (loadMore100HoverTimer !== undefined) {
        clearTimeout(loadMore100HoverTimer);
        loadMore100HoverTimer = undefined;
      }
    };
    onCleanup(clearLoadMore100Hover);

    const projectIssuesExpanding = (): boolean | undefined => {
      const view = req.views.projectIssues as typeof req.views.projectIssues & {
        readonly expanding?: () => boolean;
      };
      return view.expanding?.();
    };

    const knownTotalIssues = (): number | undefined => {
      const stat = req.views.projectStats.values().find((s) => s.projectId === pinnedProjectId);
      if (!stat) return undefined;
      return Math.max(Number(stat.total), req.views.projectIssues.count());
    };

    const hasActiveFilters = () => {
      const f = req.state.filters();
      return f.status !== "all" || f.priority !== "all" || Boolean(f.search.trim());
    };

    const isExpandingPage = () => {
      const runtimeExpanding = projectIssuesExpanding();
      if (runtimeExpanding !== undefined) {
        return runtimeExpanding;
      }
      const pending = pendingLimit();
      if (pending === null) return false;
      const loaded = req.views.projectIssues.count();
      const cov = req.views.projectIssues.coverage();
      return (
        loaded < pending &&
        req.views.projectIssues.hasMore() &&
        !cov.complete &&
        !req.views.projectIssues.loading()
      );
    };

    const isButtonLoading = (action: LoadAction) =>
      isExpandingPage() && activeLoadAction() === action;

    const computeLoadAllDelta = () => {
      const loaded = req.views.projectIssues.count();
      const baseLimit = req.views.projectIssues.windowLimit() ?? loaded;
      const targetTotal = knownTotalIssues() ?? loaded + 100;
      return Math.max(25, targetTotal - baseLimit);
    };

    const computeLoadAllPrefetchDelta = () => {
      const loaded = req.views.projectIssues.count();
      const baseLimit = req.views.projectIssues.windowLimit() ?? loaded;
      const targetTotal = Math.min(400, knownTotalIssues() ?? loaded + 100);
      return Math.max(25, targetTotal - baseLimit);
    };

    let disposed = false;
    onCleanup(() => {
      disposed = true;
    });

    let loadGeneration = 0;
    let activeLoadAllGen = -1;
    let activeLoadAllCutId = "";
    let lastLoadAllAttemptCount = -1;

    const rememberVisibleLimit = (nextLimit: number) => {
      if (nextLimit <= 25) return;
      const prevMap = req.state.ui.get().visibleLimitByProject;
      const prev = prevMap[pinnedProjectId] ?? 25;
      if (nextLimit <= prev) return;
      req.state.ui.set({
        visibleLimitByProject: { ...prevMap, [pinnedProjectId]: nextLimit },
      });
    };

    let restoredLimitCutId = "";
    const restoreSavedVisibleLimit = () => {
      if (req.views.projectIssues.loading()) return;
      const saved = req.state.ui.get().visibleLimitByProject[pinnedProjectId];
      if (!saved || saved <= 25) return;
      const cutId = req.views.projectIssues.cutId;
      if (restoredLimitCutId === cutId) return;
      const curLimit = req.views.projectIssues.windowLimit() ?? req.views.projectIssues.count();
      if (curLimit >= saved || !req.views.projectIssues.hasMore()) {
        restoredLimitCutId = cutId;
        return;
      }
      restoredLimitCutId = cutId;
      req.views.projectIssues.loadMore(saved - curLimit);
    };

    // Restore previously expanded issue count immediately on mount (e.g. Back from IssueDetailPage -> IssuesPage)
    // and whenever the cut settles after navigation (cleared cleanly on Clear Cache).
    restoreSavedVisibleLimit();
    createEffect(
      () => ({
        loading: req.views.projectIssues.loading(),
        cutId: req.views.projectIssues.cutId,
        saved: req.state.ui().visibleLimitByProject[pinnedProjectId] ?? 25,
      }),
      ({ loading, saved }) => {
        if (!loading && saved > 25) {
          queueMicrotask(() => {
            if (!disposed) restoreSavedVisibleLimit();
          });
        }
      },
    );

    const loadMoreIssues = (delta: number, action: LoadAction, continuationGen?: number) => {
      if (delta <= 0) return;
      clearLoadMore100Hover();
      const baseLimit = req.views.projectIssues.windowLimit() ?? req.views.projectIssues.count();
      rememberVisibleLimit(baseLimit + delta);
      const gen = continuationGen ?? ++loadGeneration;
      if (isLoadAllAction(action)) {
        activeLoadAllGen = gen;
        activeLoadAllCutId = req.views.projectIssues.cutId;
      } else {
        activeLoadAllGen = -1;
        activeLoadAllCutId = "";
        lastLoadAllAttemptCount = -1;
      }
      setActiveLoadAction(action);
      if (projectIssuesExpanding() === undefined) {
        setPendingLimit(baseLimit + delta);
      }
      req.views.projectIssues.loadMore(delta);
    };

    const triggerLoadAll = (action: "all" | "search-all" = "all") => {
      lastLoadAllAttemptCount = req.views.projectIssues.count();
      loadMoreIssues(computeLoadAllDelta(), action);
    };

    const prefetchMoreIssues = (delta: number, priority: Priority = "user-visible") => {
      if (delta <= 0) return;
      if (req.views.projectIssues.hasMore()) {
        (req.views.projectIssues as WarmableMountedView).prefetchMore(delta, { priority });
      }
    };

    createEffect(
      () => {
        const target = pendingLimit();
        const action = activeLoadAction();
        const loading = req.views.projectIssues.loading();
        const expanding = isExpandingPage();
        const loaded = req.views.projectIssues.count();
        const hasMore = req.views.projectIssues.hasMore();
        const cov = req.views.projectIssues.coverage();
        const runtimeExpanding = projectIssuesExpanding();
        const cutId = req.views.projectIssues.cutId;

        if (loading) {
          return {
            action,
            resetLoading: target !== null || action !== null || activeLoadAllGen !== -1,
            clearPending: target !== null,
            clearAction: action !== null,
            continueLoadAll: false,
            loaded,
            cutId,
          };
        }

        const clearPending =
          target !== null &&
          (loaded >= target || !hasMore || cov.complete || runtimeExpanding === false);

        const continueLoadAll =
          isLoadAllAction(action) &&
          !expanding &&
          hasMore &&
          loaded > lastLoadAllAttemptCount &&
          activeLoadAllGen === loadGeneration &&
          activeLoadAllCutId === cutId;

        const clearAction = action !== null && !expanding && !continueLoadAll;

        return {
          action,
          resetLoading: false,
          clearPending,
          clearAction,
          continueLoadAll,
          loaded,
          cutId,
        };
      },
      ({ action, resetLoading, clearPending, clearAction, continueLoadAll, loaded, cutId }) => {
        if (resetLoading) {
          loadGeneration += 1;
          activeLoadAllGen = -1;
          activeLoadAllCutId = "";
          lastLoadAllAttemptCount = -1;
          clearLoadMore100Hover();
        }
        if (clearPending) {
          setPendingLimit(null);
        }
        if (continueLoadAll) {
          lastLoadAllAttemptCount = loaded;
          const expectedGen = activeLoadAllGen;
          const expectedCutId = cutId;
          const resumeAction: "all" | "search-all" =
            action === "search-all" ? "search-all" : "all";
          queueMicrotask(() => {
            if (disposed) return;
            if (
              expectedGen !== loadGeneration ||
              expectedGen !== activeLoadAllGen ||
              expectedCutId !== req.views.projectIssues.cutId
            ) {
              return;
            }
            if (
              isLoadAllAction(activeLoadAction()) &&
              !req.views.projectIssues.loading() &&
              !isExpandingPage() &&
              req.views.projectIssues.hasMore()
            ) {
              loadMoreIssues(computeLoadAllDelta(), resumeAction, expectedGen);
            }
          });
          return;
        }
        if (clearAction) {
          if (isLoadAllAction(action)) {
            loadGeneration += 1;
            activeLoadAllGen = -1;
            activeLoadAllCutId = "";
          }
          lastLoadAllAttemptCount = -1;
          setActiveLoadAction(null);
        }
      },
    );

    // Cooperative background warming behind the 25-row visible cap + 1 bulk project detail cut!
    effect(() => {
      const loading = req.views.projectIssues.loading();
      const hasMore = req.views.projectIssues.hasMore();
      if (loading) return;
      void hasMore;
      req.services.warming.warmProjectList(pinnedProjectId, req.views.projectIssues);
    });

    let lastIntersectionPrefetchKey: string | null = null;
    effect(() => {
      const near = footerNearViewport();
      const loaded = req.views.projectIssues.count();
      const hasMore = req.views.projectIssues.hasMore();
      const loading = req.views.projectIssues.loading();
      const expanding = isExpandingPage();
      if (!near || loading || expanding || !hasMore) {
        if (!hasMore || loading) {
          lastIntersectionPrefetchKey = null;
        }
        return;
      }
      const key = `${pinnedProjectId}:${loaded}`;
      if (lastIntersectionPrefetchKey === key) return;
      lastIntersectionPrefetchKey = key;
      prefetchMoreIssues(25, "background");
    });

    // On touch/mobile devices (no mouse hover), coordinator-managed warming of top 6 visible issues
    // (automatically cancels obsolete warming when filters/project change or Clear Cache runs!).
    effect(() => {
      if (typeof window === "undefined" || !window.matchMedia?.("(hover: none)").matches) {
        req.services.warming.cancelTouchWarm();
        return;
      }
      if (req.views.projectIssues.loading()) {
        req.services.warming.cancelTouchWarm();
        return;
      }
      const topIds = req.views.issues.rows.keys().slice(0, 6);
      req.services.warming.scheduleTouchWarm(pinnedProjectId, topIds);
    });
    onCleanup(() => {
      req.services.warming.cancelTouchWarm();
      req.services.warming.cancelIssueHover();
    });

    return h.div({ class: "page" },
      // Compact page heading with live project name & exact server total vs loaded window!
      h.div({ class: "issues-page-head" },
        h.matchOne(req.views.project, {
          onEmpty: () => h.h1("Issues"),
          onSuccess: (p) =>
            h.div({ class: "issues-page-title-group" },
              h.h1(() => p().name),
              h.span({ class: "issues-count-badge", "data-issues-count": "true" }, () => {
                const loaded = req.views.projectIssues.count();
                const total = knownTotalIssues();
                if (total === undefined) {
                  return req.views.projectIssues.hasMore()
                    ? `${loaded} issues loaded`
                    : `${loaded} ${loaded === 1 ? "issue" : "issues"}`;
                }
                if (total > loaded) return `${loaded} of ${total} issues`;
                return `${total} ${total === 1 ? "issue" : "issues"}`;
              }),
            ),
        }),
      ),

      // Grouped create + filter toolbar
      h.div({ class: "issues-toolbar" },
        h.form({
          class: () => ({ "create-bar": true, "has-error": Boolean(draft.errorMessage()) }),
          attrs: draft.formAttrs("/api/uivm/form/issue", () => handleCreate(false)),
          ref: (el) => { formEl = el; },
        },
          h.input({
            type: "hidden",
            name: "projectId",
            value: pinnedProjectId,
          }),
          h.span({ class: "create-bar-icon" }, PlusIcon(14)),
          h.input({
            type: "text",
            class: "create-bar-input",
            "data-new-issue-input": "true",
            placeholder: "New issue title…",
            attrs: draft.field("title"),
            ref: (el) => { titleInputEl = el; },
          }),
          h.span({ class: "create-bar-divider" }),
          h.select({
            class: "select create-bar-select",
            "aria-label": "Priority",
            attrs: draft.select("priority"),
          }, ...priorities.map((p) => h.option({ value: p }, PRIORITY_LABEL[p]))),
          h.button({
            type: "button",
            class: "btn btn-sm",
            "data-create-batch": "true",
            "aria-busy": () => (draft.pending() ? "true" : "false"),
            title: "Atomically insert issue + initial comment under 1 LSN",
            onClick: () => handleCreate(true),
          }, "Batch w/ Note"),
          h.button({
            type: "submit",
            class: "btn btn-primary btn-sm",
            "data-create-issue": "true",
            "aria-busy": () => (draft.pending() ? "true" : "false"),
          },
            h.show(() => draft.pending(), () => SpinnerIcon(12)),
            h.span(() => (draft.pending() ? "Adding…" : "Add Issue")),
          ),
        ),

        h.show(
          () => draft.error("title") ?? draft.errorMessage(),
          (msg) =>
            h.div({ class: "field-error", role: "alert", "data-validation-error": "true" },
              AlertCircleIcon(14),
              h.span(msg),
            ),
        ),

        // Segmented status filter bar (progressive <a href> via reactive `routerLink`!)
        h.div({ class: "filter-bar" },
          h.div({ class: "segmented", role: "tablist" },
            ...(["all", ...statuses] as const).map((status) =>
              h.a({
                class: () => ({ "seg-btn": true, active: req.state.filters().status === status }),
                attrs: routerLink(
                  req.services.router,
                  "issues",
                  () => ({ projectId: pinnedProjectId }),
                  () => ({ ...req.state.filters(), status }),
                  { history: "replace", scroll: false },
                ),
              }, status === "all" ? "All" : STATUS_LABEL[status]),
            ),
          ),
          h.div({ class: "search-wrap" },
            h.span({ class: "search-icon" }, SearchIcon(13)),
            h.input({
              type: "search",
              class: "input search-input",
              placeholder: "Filter issues…",
              bind: req.state.filters.field("search"),
              ref: (el) => { searchInputEl = el; },
            }),
          ),
        ),
      ),

      // Direct TanStack DB `Collection` rendering via `h.for(req.state.pins, ...)` (0 wrapper views!)
      h.for(req.state.pins, {
        tag: "div",
        itemTag: "span",
        attrs: { class: "pinned-bar", "data-pinned-bar": "true" },
        itemAttrs: (pinKey) => ({ class: "pinned-chip", "data-pin-key": pinKey }),
        render: (pin) => [
          h.a({
            onPointerEnter: (pe) => {
              if (pe.pointerType !== "mouse") return;
              const p = pin();
              req.services.warming.scheduleIssueHover(p.projectId, p.issueId, { dwellMs: 50 });
            },
            onPointerLeave: (pe) => {
              if (pe.pointerType !== "mouse") return;
              const p = pin();
              req.services.warming.cancelIssueHover(p.projectId, p.issueId);
            },
            onFocus: () => {
              const p = pin();
              req.services.warming.scheduleIssueHover(p.projectId, p.issueId, { immediate: true });
            },
            onBlur: () => {
              const p = pin();
              req.services.warming.cancelIssueHover(p.projectId, p.issueId);
            },
            onPointerDown: () => {
              const p = pin();
              const existing = req.views.issues.parent.value(p.issueId);
              if (existing) rememberPreview(existing);
              else {
                req.services.warming.prepareDetailNavigation(p.projectId, p.issueId);
                req.state.ui.set({
                  previewIssue: {
                    id: p.issueId,
                    projectId: p.projectId,
                    key: p.key,
                    title: p.title,
                    status: "backlog",
                    priority: "medium",
                    assignee: "—",
                  },
                });
              }
            },
            attrs: routerLink(
              req.services.router,
              "issueDetail",
              () => ({
                projectId: pin().projectId,
                issueId: pin().issueId,
              }),
              () => req.state.filters(),
              { prefetch: "none" },
            ),
          }, () => `${pin().key} · ${req.views.issues.parent.value(pin().issueId)?.title ?? pin().title}`),
          h.button({
            type: "button",
            class: "btn-icon",
            title: "Unpin",
            onClick: () => req.state.pins.delete(pin().issueId),
          }, "×"),
        ],
      }),

      // Linear-style continuous hairline issues list driven directly by client-derived `filteredIssuesView`!
      h.for(req.views.issues, {
        tag: "ul",
        itemTag: "li",
        attrs: {
          class: () => ({
            "issue-list": true,
            hidden: req.views.issues.parent.count() > 0 && req.views.issues.count() === 0,
          }),
          ref: (el) => {
            listEl = el;
            // Capture non-bubbling events once instead of installing listeners per row.
            const hover = (event: PointerEvent) => {
              const id = (event.target as HTMLElement).dataset?.issueRow;
              if (!id || event.pointerType !== "mouse") return;
              if (event.type === "pointerleave") {
                req.services.warming.cancelIssueHover(pinnedProjectId, id);
              } else {
                if (req.state.ui.get().focusedIssueId !== id) req.state.ui.set({ focusedIssueId: id });
                req.services.warming.scheduleIssueHover(pinnedProjectId, id);
              }
            };
            el.addEventListener("pointerenter", hover, true);
            el.addEventListener("pointerleave", hover, true);
            onCleanup(() => {
              el.removeEventListener("pointerenter", hover, true);
              el.removeEventListener("pointerleave", hover, true);
            });
          },
          onFocusIn: event => {
            const id = (event.target as HTMLElement).dataset.openIssue;
            if (id) req.services.warming.scheduleIssueHover(pinnedProjectId, id, { immediate: true });
          },
          onFocusOut: event => {
            const id = (event.target as HTMLElement).dataset.openIssue;
            if (id) req.services.warming.cancelIssueHover(pinnedProjectId, id);
          },
          onClick: event => {
            if (event.defaultPrevented || event.button !== 0) return;
            const target = event.target instanceof Element ? event.target : null;
            const id = target?.closest<HTMLElement>("[data-issue-row]")?.dataset.issueRow;
            if (!id || target?.closest("button, input, select, textarea, label")) return;
            const link = target?.closest("a");
            if (link && (!link.hasAttribute("data-open-issue") || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)) return;
            if (!link && window.getSelection()?.toString()) return;
            const issue = req.views.issues.value(id);
            if (!issue) return;
            if (event.metaKey || event.ctrlKey) {
              const params = { projectId: issue.projectId, issueId: id };
              window.open(req.services.router.href("issueDetail", params, req.state.filters.get()), "_blank", "noopener");
              return;
            }
            event.preventDefault();
            openIssue(issue);
          },
        },
        loading: () => h.repeat(6, (i) => IssueSkeletonLi(i)),
        empty: () =>
          req.views.issues.parent.count() === 0
            ? h.li(
                EmptyState({
                  icon: IssuesIcon(16),
                  title: "No issues in this project yet",
                  description:
                    "Capture bugs, tasks, or specs above — every write syncs live to SQLite.",
                  inList: true,
                  testId: "issues-empty",
                  action: h.button({
                    type: "button",
                    class: "btn btn-primary btn-sm",
                    onClick: () => titleInputEl?.focus(),
                  }, PlusIcon(12), h.span("Create first issue"), h.span({ class: "kbd" }, "c")),
                }),
              )
            : null,
        itemAttrs: (id, entry) => {
          return {
            "data-issue-row": id,
            "data-kb-focused": () => (isRowFocused(id) ? "true" : "false"),
            class: () => {
              const e = entry();
              return {
                "issue-row": true,
                "kb-focus": isRowFocused(id),
                done: Boolean(e && AsyncResult.isSuccess(e) && e.value.done),
                waiting: Boolean(e?.waiting),
              };
            },
          };
        },
        ...issueRowStates,
        render: (issue, id, res) => {
          const deferred = eagerRows-- <= 0 && typeof IntersectionObserver !== "undefined";
          const near = deferred ? createSignal(false) : undefined;
          const leading = () => [
            h.input({
              type: "checkbox",
              class: "issue-checkbox",
              "aria-label": "Toggle done",
              checked: () => issue().done,
              onChange: (done) => actions.setDone(id, done),
            }),
            h.span(
              { class: "prio-cell", title: () => `Priority: ${issue().priority}` },
              PriorityIcon(() => issue().priority, 14),
            ),
            h.span({ class: "issue-key" }, () => issue().key),
            h.button({
              type: "button",
              class: "status-btn",
              title: () => `Status: ${STATUS_LABEL[issue().status]} (click or press s)`,
              onClick: () => actions.cycleStatus(id, issue().status),
            }, StatusIcon(() => issue().status, 14)),
          ];
          const title = h.a({
            class: "issue-title-link",
            ...(near ? { ref: (el: HTMLAnchorElement) => observeTitle(el, near[1]) } : {}),
            "data-open-issue": id,
            href: () => req.services.router.href("issueDetail", {
              projectId: pinnedProjectId, issueId: id,
            }, req.state.filters()),
          }, () => issue().title);
          const trailing = () => {
            const pinLens = row(req.state.pins, id);
            return h.div({ class: "issue-meta-right" },
              h.button({
                type: "button",
                class: () => ({ "btn-icon": true, "pin-btn": true, active: pinLens.exists() }),
                "data-pin-issue": id,
                "data-pinned": () => (pinLens.exists() ? "true" : "false"),
                "aria-pressed": () => (pinLens.exists() ? "true" : "false"),
                "aria-label": () => (pinLens.exists() ? "Unpin issue" : "Pin issue"),
                title: () => (pinLens.exists() ? "Unpin issue" : "Pin issue"),
                onClick: () => {
                  if (pinLens.exists()) {
                    req.state.pins.delete(id);
                  } else {
                    const cur = issue();
                    req.state.pins.insert({
                      issueId: id,
                      projectId: cur.projectId,
                      key: cur.key,
                      title: cur.title,
                      position: req.state.pins.size + 1,
                    });
                  }
                },
              }, StarIcon(() => pinLens.exists(), 14)),
              h.span(
                {
                  class: () => ({
                    "comment-pill": true,
                    "comment-pill-loading": req.views.commentCounts.loading(),
                  }),
                  title: () =>
                    req.views.commentCounts.loading() ? "Loading comment count…" : "Comments",
                },
                CommentIcon(13),
                h.span(
                  {
                    "data-comment-count": "true",
                    "data-comment-count-state": () =>
                      req.views.commentCounts.loading() ? "loading" : "ready",
                  },
                  () => (req.views.commentCounts.loading() ? "–" : issue().commentCount),
                ),
              ),
              h.span({
                class: () => ({ "sync-tag": true, "sync-tag-waiting": res().waiting }),
              },
                h.show(() => res().waiting, () => SpinnerIcon(12)),
                () => (res().waiting ? "saving…" : "synced"),
              ),
              h.button({
                type: "button",
                class: "btn-icon danger issue-delete-btn",
                "data-delete-issue": id,
                "aria-label": "Delete issue",
                title: "Delete issue (shortcut: d — denied when role=member)",
                onClick: () => actions.remove(id),
              }, TrashIcon(14)),
            );
          };
          return [
            near ? h.show(near[0], leading, () => h.span({ class: "issue-key" }, () => issue().key)) : leading(),
            title,
            near ? h.show(near[0], trailing) : trailing(),
          ];
        },
      }),

      // Filtered-to-zero empty state
      h.show(
        () => req.views.issues.parent.count() > 0 && req.views.issues.count() === 0,
        () =>
          EmptyState({
            icon: SearchIcon(16),
            title: () =>
              req.views.projectIssues.hasMore()
                ? `No matches in the ${req.views.projectIssues.count()} loaded issues`
                : "No matching issues",
            description: () =>
              req.views.projectIssues.hasMore()
                ? "More issues exist in this project — load more to search them or clear your filters."
                : "No issues match your current status or search filter.",
            compact: true,
            testId: "issues-filtered-empty",
            action: [
              h.show(
                () => req.views.projectIssues.hasMore(),
                () =>
                  h.button({
                    type: "button",
                    class: "btn btn-primary btn-sm",
                    "data-load-all-to-search": "true",
                    disabled: () => isExpandingPage(),
                    onPointerEnter: (pe) => {
                      if (pe.pointerType === "mouse") {
                        prefetchMoreIssues(computeLoadAllPrefetchDelta(), "user-visible");
                      }
                    },
                    onFocus: () =>
                      prefetchMoreIssues(computeLoadAllPrefetchDelta(), "user-visible"),
                    onClick: () => triggerLoadAll("search-all"),
                  },
                    h.show(() => isButtonLoading("search-all"), () => SpinnerIcon(12)),
                    h.span(() => (isButtonLoading("search-all") ? "Loading…" : "Load all to search")),
                  ),
              ),
              h.button({
                type: "button",
                class: "btn btn-sm",
                "data-clear-filters": "true",
                onClick: () => req.state.filters.set({ status: "all", priority: "all", search: "" }),
              }, "Clear filters"),
            ],
          }),
      ),

      // Incremental live-window pagination footer (`req.views.projectIssues.loadMore(delta)`)
      h.show(
        () =>
          !req.views.projectIssues.loading() &&
          (req.views.projectIssues.hasMore() || req.views.projectIssues.count() > 25),
        () =>
          h.div({
            class: "pagination-bar",
            "data-pagination-bar": "true",
            ref: (el) => {
              if (typeof IntersectionObserver === "undefined") return;
              let active = true;
              const observer = new IntersectionObserver(
                (entries) => {
                  if (!active) return;
                  setFooterNearViewport(entries.some((entry) => entry.isIntersecting));
                },
                { rootMargin: "200px" },
              );
              observer.observe(el);
              onCleanup(() => {
                active = false;
                observer.disconnect();
                setFooterNearViewport(false);
                clearLoadMore100Hover();
              });
            },
          },
            h.div({ class: "pagination-info" },
              h.span(() => {
                const loaded = req.views.projectIssues.count();
                const visible = req.views.issues.count();
                const total = knownTotalIssues();
                if (hasActiveFilters()) {
                  return total !== undefined
                    ? `${visible} matching · ${loaded} of ${total} loaded`
                    : `${visible} matching · ${loaded} loaded`;
                }
                return total !== undefined
                  ? `${loaded} of ${total} issues`
                  : `${loaded} issues loaded`;
              }),
            ),
            h.show(
              () => req.views.projectIssues.hasMore(),
              () =>
                h.div({
                  class: "pagination-actions",
                  "aria-busy": () => (isExpandingPage() ? "true" : "false"),
                },
                  h.button({
                    type: "button",
                    class: "btn btn-sm",
                    "data-load-more": "true",
                    disabled: () => isExpandingPage(),
                    onPointerEnter: (pe) => {
                      if (pe.pointerType === "mouse") prefetchMoreIssues(25, "user-visible");
                    },
                    onFocus: () => prefetchMoreIssues(25, "user-visible"),
                    onClick: () => loadMoreIssues(25, "25"),
                  },
                    h.show(() => isButtonLoading("25"), () => SpinnerIcon(12)),
                    h.span(() => (isButtonLoading("25") ? "Loading…" : "Load 25 more")),
                  ),
                  h.button({
                    type: "button",
                    class: "btn btn-sm",
                    "data-load-more-100": "true",
                    disabled: () => isExpandingPage(),
                    onPointerEnter: (pe) => {
                      if (pe.pointerType !== "mouse") return;
                      clearLoadMore100Hover();
                      loadMore100HoverTimer = setTimeout(() => {
                        loadMore100HoverTimer = undefined;
                        prefetchMoreIssues(100, "user-visible");
                      }, 60);
                      (loadMore100HoverTimer as { unref?: () => void }).unref?.();
                    },
                    onPointerLeave: (pe) => {
                      if (pe.pointerType !== "mouse") return;
                      clearLoadMore100Hover();
                    },
                    onFocus: () => prefetchMoreIssues(100, "user-visible"),
                    onClick: () => loadMoreIssues(100, "100"),
                  },
                    h.show(() => isButtonLoading("100"), () => SpinnerIcon(12)),
                    h.span(() => (isButtonLoading("100") ? "Loading…" : "+100")),
                  ),
                  h.button({
                    type: "button",
                    class: "btn btn-ghost btn-sm",
                    "data-load-all": "true",
                    disabled: () => isExpandingPage(),
                    onPointerEnter: (pe) => {
                      if (pe.pointerType === "mouse") {
                        prefetchMoreIssues(computeLoadAllPrefetchDelta(), "user-visible");
                      }
                    },
                    onFocus: () =>
                      prefetchMoreIssues(computeLoadAllPrefetchDelta(), "user-visible"),
                    onClick: () => triggerLoadAll("all"),
                  },
                    h.show(() => isButtonLoading("all"), () => SpinnerIcon(12)),
                    h.span(() => (isButtonLoading("all") ? "Loading…" : "Load all")),
                  ),
                ),
              () => h.span({ class: "pagination-complete" }, "All issues loaded"),
            ),
          ),
      ),

      // Subtle Vim / keyboard discoverability footer
      h.div({ class: "kb-hint-bar" },
        h.span({ class: "kb-hint-item" }, h.span({ class: "kbd" }, "j/k"), "move"),
        h.span({ class: "kb-hint-item" }, h.span({ class: "kbd" }, "o"), "open"),
        h.span({ class: "kb-hint-item" }, h.span({ class: "kbd" }, "x"), "done"),
        h.span({ class: "kb-hint-item" }, h.span({ class: "kbd" }, "s"), "status"),
        h.span({ class: "kb-hint-item" }, h.span({ class: "kbd" }, "d"), "delete"),
        h.span({ class: "kb-hint-item" }, h.span({ class: "kbd" }, "c"), "new"),
        h.span({ class: "kb-hint-item" }, h.span({ class: "kbd" }, "/"), "filter"),
        h.span({ class: "kb-hint-item" }, h.span({ class: "kbd" }, "?"), "all shortcuts"),
      ),
    );
  },
);
