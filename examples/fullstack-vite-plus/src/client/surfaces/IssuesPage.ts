import { AsyncResult, type Cause } from "@doeixd/uivm/core";
import { defineSurface } from "@doeixd/uivm/client";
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
  issueDetailView,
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
import { FeedbackService, RouterService } from "../services.js";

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
      rowTx.track(writes.delete(id));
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
    },
  },
  (req) => {
    useHead(() => ({
      title: `${req.views.project.first()?.name ?? "Issues"} · Issues — Pulse`,
    }));

    let titleInputEl: HTMLInputElement | undefined;
    let searchInputEl: HTMLInputElement | undefined;
    let formEl: HTMLFormElement | undefined;
    let listEl: HTMLUListElement | undefined;

    const draft = createDraft(req.state.issueDraft, {
      onSuccess: (label) => {
        if (label) req.services.feedback.notify("success", label);
      },
      onError: (_err, message) => req.services.feedback.notify("error", message),
    });

    const rowTx = createTxState({
      onError: (_err, message) => req.services.feedback.notify("error", message),
    });

    const actions = createIssueActions(req.writes.issues, rowTx);

    // Reactive row lens for the explicitly focused visible issue:
    // returns `undefined` if the focused row disappears under a filter so destructive
    // shortcuts (`x`, `s`, `d`) never silently retarget the next row.
    const focusedIssue = row(req.views.issues, () => req.state.ui().focusedIssueId || undefined);

    const focusRowById = (id: string | null) => {
      req.state.ui.set({ focusedIssueId: id ?? "" });
      if (id) {
        req.services.router.prefetch("issueDetail", {
          projectId: req.services.router.params().projectId || "p-core",
          issueId: id,
        });
        const rowEl = listEl?.querySelector(`[data-issue-row="${id}"]`);
        if (rowEl && typeof (rowEl as HTMLElement).scrollIntoView === "function") {
          (rowEl as HTMLElement).scrollIntoView({ block: "nearest" });
        }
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
      req.state.ui.set({
        previewIssue: {
          id: cur.id,
          projectId: cur.projectId,
          key: cur.key,
          title: cur.title,
          status: cur.status,
          priority: cur.priority,
          assignee: cur.assignee,
        },
      });
    };

    const openFocused = () => {
      const current = focusedIssue.value();
      if (current) {
        rememberPreview(current);
        req.services.router.navigate("issueDetail", {
          projectId: current.projectId,
          issueId: current.id,
        });
        return;
      }
      const firstId = req.views.issues.rows.keys()[0];
      const first = firstId ? req.views.issues.value(firstId) : undefined;
      if (first) {
        rememberPreview(first);
        req.services.router.navigate("issueDetail", {
          projectId: first.projectId,
          issueId: first.id,
        });
      }
    };

    // Page-scoped Vim & keyboard navigation (auto-disposed on route exit!)
    bindHotkeys({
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
      o: openFocused,
      Enter: openFocused,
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
    });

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
      const projectId = req.services.router.params().projectId || "p-core";

      const tx = draft.submit(
        issues,
        {
          projectId,
          title,
          description: "Created live from Pulse full-stack template.",
          priority: draft().priority,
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
    };

    const totalProjectIssues = () => {
      const pid = req.services.router.params().projectId || "p-core";
      const stat = req.views.projectStats.values().find((s) => s.projectId === pid);
      const fromStat = stat ? Number(stat.total) : 0;
      return Math.max(fromStat, req.views.projectIssues.count());
    };

    const isExpandingPage = () => {
      const cov = req.views.projectIssues.coverage();
      const loaded = req.views.projectIssues.count();
      const target = cov.targetRows ?? req.views.projectIssues.windowLimit();
      const total = totalProjectIssues();
      return (
        target !== undefined &&
        target > loaded &&
        loaded < total &&
        !cov.complete
      );
    };

    const loadMoreIssues = (delta: number) => {
      if (delta <= 0) return;
      req.views.projectIssues.loadMore(delta);
    };

    const prefetchMoreIssues = (delta: number) => {
      if (delta <= 0) return;
      if (req.views.projectIssues.hasMore() || req.views.projectIssues.count() < totalProjectIssues()) {
        req.views.projectIssues.prefetchMore(delta);
      }
    };

    // On touch/mobile devices (no mouse hover), cooperatively background-warm the top 6
    // visible issues after a brief settle so tapping any visible issue opens immediately!
    effect(() => {
      if (typeof window === "undefined" || !window.matchMedia?.("(hover: none)").matches) return;
      if (req.views.projectIssues.loading()) return;
      const topIds = req.views.issues.rows.keys().slice(0, 6);
      if (topIds.length === 0) return;
      const timer = setTimeout(() => {
        for (const id of topIds) {
          req.services.router.client.preload(
            issueDetailView,
            { issueId: [id] },
            { priority: "background", ttlMs: 60_000 },
          );
        }
      }, 350);
      (timer as { unref?: () => void }).unref?.();
      onCleanup(() => clearTimeout(timer));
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
                const total = totalProjectIssues();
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
            value: () => req.services.router.params().projectId || "p-core",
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
                  () => ({ projectId: req.services.router.params().projectId || "p-core" }),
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
            onPointerDown: () => {
              const p = pin();
              const existing = req.views.issues.parent.value(p.issueId);
              if (existing) rememberPreview(existing);
              else {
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
            attrs: routerLink(req.services.router, "issueDetail", () => ({
              projectId: pin().projectId,
              issueId: pin().issueId,
            })),
          }, () => `${pin().key} · ${pin().title}`),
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
          ref: (el) => { listEl = el; },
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
        itemAttrs: (id) => {
          const itemLens = row(req.views.issues, id);
          return {
            "data-issue-row": id,
            "data-kb-focused": () => (req.state.ui().focusedIssueId === id ? "true" : "false"),
            class: () => {
              const e = itemLens.entry();
              return {
                "issue-row": true,
                "kb-focus": req.state.ui().focusedIssueId === id,
                done: Boolean(e && AsyncResult.isSuccess(e) && e.value.done),
                waiting: Boolean(e?.waiting),
              };
            },
            onPointerEnter: (pe) => {
              if (pe.pointerType !== "mouse") return;
              if (req.state.ui().focusedIssueId !== id) req.state.ui.set({ focusedIssueId: id });
              req.services.router.prefetch("issueDetail", {
                projectId: req.services.router.params().projectId || "p-core",
                issueId: id,
              });
            },
            onClick: (me) => {
              if (me.defaultPrevented || me.button !== 0) return;
              const target =
                me.target instanceof Element
                  ? me.target
                  : (me.target as Node | null)?.parentElement ?? null;
              if (target?.closest("a, button, input, select, textarea, label")) return;
              if (typeof window !== "undefined" && window.getSelection?.()?.toString()) return;
              const cur = itemLens.value();
              if (!cur) return;
              const projectId = cur.projectId;
              if (me.metaKey || me.ctrlKey) {
                window.open(
                  req.services.router.href("issueDetail", { projectId, issueId: id }),
                  "_blank",
                  "noopener",
                );
                return;
              }
              req.state.ui.set({ focusedIssueId: id });
              rememberPreview(cur);
              req.services.router.navigate("issueDetail", { projectId, issueId: id });
            },
          };
        },
        ...issueRowStates,
        render: (issue, id, res) => {
          const pinLens = row(req.state.pins, id);
          return [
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
            h.a({
              class: "issue-title-link",
              "data-open-issue": id,
              onPointerDown: () => rememberPreview(issue()),
              attrs: routerLink(req.services.router, "issueDetail", () => ({
                projectId: issue().projectId,
                issueId: id,
              })),
            }, () => issue().title),
            h.div({ class: "issue-meta-right" },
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
            ),
          ];
        },
      }),

      // Filtered-to-zero empty state
      h.show(
        () => req.views.issues.parent.count() > 0 && req.views.issues.count() === 0,
        () =>
          EmptyState({
            icon: SearchIcon(16),
            title: "No matching issues",
            description: "No issues match your current status or search filter.",
            compact: true,
            testId: "issues-filtered-empty",
            action: h.button({
              type: "button",
              class: "btn btn-sm",
              "data-clear-filters": "true",
              onClick: () => req.state.filters.set({ status: "all", priority: "all", search: "" }),
            }, "Clear filters"),
          }),
      ),

      // Incremental live-window pagination footer (`req.views.projectIssues.loadMore(delta)`)
      h.show(
        () => !req.views.projectIssues.loading() && totalProjectIssues() > 25,
        () =>
          h.div({ class: "pagination-bar", "data-pagination-bar": "true" },
            h.div({ class: "pagination-info" },
              h.span(() => {
                const loaded = req.views.projectIssues.count();
                const visible = req.views.issues.count();
                const total = totalProjectIssues();
                const filtered = visible !== loaded ? ` (${visible} matching filter)` : "";
                return `Showing ${loaded} of ${total} issues${filtered}`;
              }),
            ),
            h.show(
              () => req.views.projectIssues.hasMore() || req.views.projectIssues.count() < totalProjectIssues(),
              () =>
                h.div({ class: "pagination-actions" },
                  h.button({
                    type: "button",
                    class: "btn btn-sm",
                    "data-load-more": "true",
                    disabled: () => isExpandingPage(),
                    onPointerEnter: (pe) => {
                      if (pe.pointerType === "mouse") prefetchMoreIssues(25);
                    },
                    onFocus: () => prefetchMoreIssues(25),
                    onClick: () => loadMoreIssues(25),
                  },
                    h.show(() => isExpandingPage(), () => SpinnerIcon(12)),
                    h.span(() => (isExpandingPage() ? "Loading…" : "Load 25 more")),
                  ),
                  h.button({
                    type: "button",
                    class: "btn btn-sm",
                    "data-load-more-100": "true",
                    disabled: () => isExpandingPage(),
                    onPointerEnter: (pe) => {
                      if (pe.pointerType === "mouse") prefetchMoreIssues(100);
                    },
                    onFocus: () => prefetchMoreIssues(100),
                    onClick: () => loadMoreIssues(100),
                  }, "+100"),
                  h.button({
                    type: "button",
                    class: "btn btn-ghost btn-sm",
                    "data-load-all": "true",
                    disabled: () => isExpandingPage(),
                    onPointerEnter: (pe) => {
                      if (pe.pointerType === "mouse") {
                        prefetchMoreIssues(Math.max(25, totalProjectIssues() - req.views.projectIssues.count()));
                      }
                    },
                    onFocus: () =>
                      prefetchMoreIssues(Math.max(25, totalProjectIssues() - req.views.projectIssues.count())),
                    onClick: () => {
                      const remaining = Math.max(25, totalProjectIssues() - req.views.projectIssues.count());
                      loadMoreIssues(remaining);
                    },
                  }, "Load all"),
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
