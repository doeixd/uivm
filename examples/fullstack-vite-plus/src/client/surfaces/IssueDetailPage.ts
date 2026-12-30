import { createEffect, createMemo, createSignal } from "solid-js";
import { defineSurface } from "@doeixd/uivm/client";
import { bindHotkeys, createDraft, createTxState, effect, h, onCleanup, useHead } from "@doeixd/uivm/dom";
import { routerLink } from "@doeixd/uivm/router";
import { commentDraft, comments, filters, issues, pins, ui } from "../../shared/tables.js";
import { filteredIssueIndexView, issueDetailView } from "../../shared/views.js";
import {
  AlertCircleIcon,
  ChevronLeftIcon,
  CommentIcon,
  PriorityIcon,
  SpinnerIcon,
  StatusIcon,
  TrashIcon,
} from "../icons.js";
import { EmptyState } from "../EmptyState.js";
import { FeedbackService, RouterService, WarmingService } from "../services.js";

const NEXT_STATUS = {
  backlog: "in_progress",
  in_progress: "done",
  done: "backlog",
} as const;

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ""}${parts[parts.length - 1]![0] ?? ""}`.toUpperCase();
}

function syncTitleHeight(el: HTMLTextAreaElement): void {
  if (!el.isConnected) return;
  el.style.height = "auto";
  const scrollH = el.scrollHeight;
  if (scrollH > 0) {
    const borderY = el.offsetHeight - el.clientHeight;
    el.style.height = `${scrollH + Math.max(0, borderY)}px`;
  }
}

function attachTitleAutoSize(el: HTMLTextAreaElement, getTitle: () => string): () => void {
  // Native field sizing avoids forced layout on every detail mount and edit.
  if (typeof CSS !== "undefined" && CSS.supports?.("field-sizing", "content")) return () => {};
  let disposed = false;
  let rafId: number | undefined;

  const scheduleSync = () => {
    if (disposed) return;
    syncTitleHeight(el);
    if (typeof requestAnimationFrame === "function" && rafId === undefined) {
      rafId = requestAnimationFrame(() => {
        rafId = undefined;
        if (!disposed) syncTitleHeight(el);
      });
    }
  };

  let ro: ResizeObserver | undefined;
  if (typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver(() => {
      if (!disposed) syncTitleHeight(el);
    });
    ro.observe(el);
  }

  const onWindowResize = () => {
    if (!disposed) syncTitleHeight(el);
  };
  if (typeof window !== "undefined") {
    window.addEventListener("resize", onWindowResize);
  }

  if (typeof document !== "undefined" && document.fonts?.ready) {
    void document.fonts.ready.then(() => {
      if (!disposed) syncTitleHeight(el);
    });
  }

  effect(() => {
    void getTitle();
    queueMicrotask(scheduleSync);
  });

  scheduleSync();

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    if (rafId !== undefined && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
      rafId = undefined;
    }
    ro?.disconnect();
    if (typeof window !== "undefined") {
      window.removeEventListener("resize", onWindowResize);
    }
  };

  onCleanup(cleanup);
  return cleanup;
}

/** Decorative, non-focusable skeleton shown while `issueDetailView` is loading after hold expiry. */
function IssueDetailSkeleton(): HTMLElement {
  return h.div(
    {
      class: "detail-skeleton detail-skeleton-delayed",
      "aria-hidden": "true",
      "data-issue-detail-skeleton": "true",
    },
    h.div(
      { class: "breadcrumb" },
      h.span({ class: "skel-box skel-crumb" }),
      h.span({ class: "skel-box skel-key" }),
    ),
    h.div(
      { class: "detail-split" },
      h.div(
        { class: "detail-main detail-skeleton-main" },
        h.span({ class: "skel-box skel-detail-title" }),
        h.span({ class: "skel-box skel-detail-line", style: { width: "92%" } }),
        h.span({ class: "skel-box skel-detail-line", style: { width: "78%" } }),
        h.span({ class: "skel-box skel-detail-line", style: { width: "61%" } }),
      ),
      h.aside(
        { class: "properties-rail" },
        h.span({ class: "skel-box skel-prop-heading" }),
        h.div(
          { class: "prop-list" },
          h.repeat(4, () =>
            h.div(
              { class: "prop-row" },
              h.span({ class: "skel-box skel-prop-label" }),
              h.span({ class: "skel-box skel-prop-value" }),
            ),
          ),
        ),
      ),
    ),
  );
}

export const IssueDetailPage = defineSurface(
  {
    views: {
      detail: issueDetailView,
      siblings: filteredIssueIndexView,
    },
    writes: { issues, comments },
    state: { ui, commentDraft, pins, filters },
    services: {
      router: RouterService,
      feedback: FeedbackService,
      warming: WarmingService,
    },
  },
  (req, props?: { readonly params?: Readonly<Record<string, string>> }) => {
    const pinnedIssueId = () => props?.params?.issueId || req.services.router.params().issueId || "";
    const pinnedProjectId = () =>
      props?.params?.projectId || req.services.router.params().projectId || "p-core";

    const warmedDetail = createMemo(() => {
      if (!req.views.detail.loading()) return undefined;
      return req.services.warming.getWarmedDetail(pinnedProjectId(), pinnedIssueId());
    });

    const cachedSummary = () => {
      const id = pinnedIssueId();
      const pid = pinnedProjectId();
      if (!id) return undefined;
      const fromSiblings = req.views.siblings.parent.value(id);
      if (fromSiblings && fromSiblings.projectId === pid) return fromSiblings;
      const uiState = req.state.ui();
      const preview = uiState.previewIssue;
      if (preview && preview.id === id && preview.projectId === pid) return preview;
      const fromList = uiState.siblingList?.projectId === pid ? uiState.siblingList.previews[id] : undefined;
      if (fromList && fromList.projectId === pid) return fromList;
      const warmed = warmedDetail();
      if (warmed && warmed.projectId === pid) return warmed;
      return undefined;
    };

    useHead(() => {
      const cur = req.views.detail.first() ?? cachedSummary();
      return {
        title: `${cur?.key ?? "Issue"} · ${cur?.title ?? "Detail"} — Pulse`,
      };
    });

    // Keep cached previewIssue & pinned chip title fresh with live detail updates,
    // and clear stale preview/pin if this issue is confirmed absent.
    let detailSyncDisposed = false;
    onCleanup(() => {
      detailSyncDisposed = true;
    });
    createEffect(
      () => ({
        id: pinnedIssueId(),
        cur: req.views.detail.first(),
        loading: req.views.detail.loading(),
      }),
      ({ id, cur, loading }) => {
        queueMicrotask(() => {
          if (detailSyncDisposed) return;
          if (cur) {
            const prev = req.state.ui.get().previewIssue;
            if (
              !prev ||
              prev.id !== cur.id ||
              prev.projectId !== cur.projectId ||
              prev.key !== cur.key ||
              prev.title !== cur.title ||
              prev.status !== cur.status ||
              prev.priority !== cur.priority ||
              prev.assignee !== cur.assignee
            ) {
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
            }
            const existingPin = req.state.pins.get(cur.id);
            if (existingPin && existingPin.title !== cur.title) {
              req.state.pins.update(cur.id, (draft) => {
                draft.title = cur.title;
              });
            }
          } else if (id && !loading) {
            const prev = req.state.ui.get().previewIssue;
            if (prev && prev.id === id) {
              req.state.ui.set({ previewIssue: null });
            }
            if (req.state.pins.has(id)) {
              req.state.pins.delete(id);
            }
          }
        });
      },
    );

    let commentInputEl: HTMLInputElement | undefined;

    const getPositionFor = (issueId: string, projectId: string) => {
      const filteredIds = req.views.siblings.rows.keys();
      const saved = req.views.siblings.loading() ? req.state.ui().siblingList : null;
      const ids = saved?.projectId === projectId && saved.ids.includes(issueId)
        ? saved.ids : filteredIds;
      const index = ids.indexOf(issueId);
      return {
        ids,
        index,
        total: ids.length,
        projectId,
        prevId: index > 0 ? ids[index - 1] : undefined,
        nextId: index >= 0 && index < ids.length - 1 ? ids[index + 1] : undefined,
      };
    };

    const [revision, setRevision] = createSignal(0);
    const invalidate = () => setRevision(n => n + 1);
    onCleanup(req.views.siblings.rows.subscribe(invalidate));
    const getSiblingPosition = createMemo(() => {
      revision();
      return getPositionFor(pinnedIssueId(), pinnedProjectId());
    });

    // Persistent sliding detail window owned by the app-level warming coordinator:
    // acquires overlapping leases BEFORE releasing out-of-window leases and survives
    // Issue A -> Issue B unmount -> mount handoffs without cancelling in-flight cuts!
    effect(() => {
      const { ids, index, projectId } = getSiblingPosition();
      if (!projectId || index < 0) return;
      req.services.warming.reconcileDetailWindow(projectId, ids, index);
    });

    const promoteStepperNeighbor = (direction: -1 | 1, immediate: boolean) => {
      const pos = getSiblingPosition();
      const targetId = direction === -1 ? pos.prevId : pos.nextId;
      if (!targetId || !pos.projectId) return;
      req.services.warming.scheduleIssueHover(pos.projectId, targetId, {
        immediate,
        dwellMs: 50,
      });
    };

    const cancelStepperNeighbor = (direction: -1 | 1) => {
      const pos = getSiblingPosition();
      const targetId = direction === -1 ? pos.prevId : pos.nextId;
      if (!targetId || !pos.projectId) return;
      req.services.warming.cancelIssueHover(pos.projectId, targetId);
    };

    const stepperPosition = () => h.span({
      class: "stepper-pos",
      // Size for the widest possible position, then center the visible label.
      style: () => ({ width: `${2 * String(getSiblingPosition().total).length + 3}ch` }),
    }, () => {
      const { index, total } = getSiblingPosition();
      const current = index >= 0 ? String(index + 1) : "–";
      return `${current} / ${total}`;
    });

    const stepSibling = (delta: -1 | 1) => {
      const r = req.services.router.params();
      const currentId = r.issueId || pinnedIssueId();
      const projectId = r.projectId || pinnedProjectId();
      const { ids, index } = getPositionFor(currentId, projectId);
      if (index < 0) return;
      const targetId = ids[index + delta];
      if (!targetId) return;

      // Acquire persistent user-visible destination lease BEFORE navigating so exiting
      // Issue A NEVER cancels in-flight Issue B before Issue B mounts!
      req.services.warming.prepareDetailNavigation(projectId, targetId, delta);

      const uiState = req.state.ui.get();
      const warmedTarget = req.services.warming.getWarmedDetail(projectId, targetId);
      const targetSummary =
        req.views.siblings.parent.value(targetId) ??
        (uiState.siblingList?.projectId === projectId
          ? uiState.siblingList.previews[targetId]
          : undefined) ??
        warmedTarget;
      req.state.ui.set({
        focusedIssueId: targetId,
        ...(targetSummary && targetSummary.projectId === projectId
          ? {
              previewIssue: {
                id: targetSummary.id,
                projectId: targetSummary.projectId,
                key: targetSummary.key,
                title: targetSummary.title,
                status: targetSummary.status,
                priority: targetSummary.priority,
                assignee: targetSummary.assignee,
              },
            }
          : {}),
      });
      const hasCachedSummary = Boolean(targetSummary && targetSummary.projectId === projectId);
      req.services.router.navigate(
        "issueDetail",
        { projectId, issueId: targetId },
        req.state.filters.get(),
        hasCachedSummary ? { transition: { holdMs: 0, waitFor: [] } } : undefined,
      );
    };

    const scopedCommentDraft = Object.assign(
      () => {
        const state = req.state.commentDraft();
        return {
          author: state.author,
          body: state.byIssue[pinnedIssueId()] ?? "",
        };
      },
      {
        get: () => {
          const state = req.state.commentDraft.get();
          return {
            author: state.author,
            body: state.byIssue[pinnedIssueId()] ?? "",
          };
        },
        set: (partial: Partial<{ body: string; author: string }>) => {
          const cur = req.state.commentDraft.get();
          const id = pinnedIssueId();
          const nextAuthor = partial.author !== undefined ? partial.author : cur.author;
          let nextByIssue = cur.byIssue;
          if (partial.body !== undefined && id) {
            const copy = { ...cur.byIssue };
            if (partial.body === "") {
              delete copy[id];
            } else {
              copy[id] = partial.body;
            }
            nextByIssue = copy;
          }
          req.state.commentDraft.set({ author: nextAuthor, byIssue: nextByIssue });
        },
      },
    );

    const commentForm = createDraft(scopedCommentDraft, {
      onError: (_err, message) => req.services.feedback.notify("error", message),
    });

    const editTx = createTxState({
      onError: (_err, message) => req.services.feedback.notify("error", message),
    });

    const savedBackQuery = () => req.state.filters();

    const goBack = () =>
      req.services.router.navigate(
        "issues",
        { projectId: pinnedProjectId() },
        savedBackQuery(),
      );

    const activeIssue = () => req.views.detail.first();

    bindHotkeys(
      {
        j: {
          allowRepeat: true,
          handler: (e) => {
            if (!req.services.warming.shouldAllowStepRepeat(e.repeat, 85)) return;
            stepSibling(1);
          },
        },
        ArrowDown: {
          allowRepeat: true,
          handler: (e) => {
            if (!req.services.warming.shouldAllowStepRepeat(e.repeat, 85)) return;
            stepSibling(1);
          },
        },
        k: {
          allowRepeat: true,
          handler: (e) => {
            if (!req.services.warming.shouldAllowStepRepeat(e.repeat, 85)) return;
            stepSibling(-1);
          },
        },
        ArrowUp: {
          allowRepeat: true,
          handler: (e) => {
            if (!req.services.warming.shouldAllowStepRepeat(e.repeat, 85)) return;
            stepSibling(-1);
          },
        },
        u: () => goBack(),
        h: () => goBack(),
        c: () => commentInputEl?.focus(),
        x: () => {
          const cur = activeIssue();
          if (!cur) return;
          const done = !cur.done;
          editTx.track(
            req.writes.issues.patch(cur.id, { done, status: done ? "done" : "in_progress" }),
          );
        },
        s: () => {
          const cur = activeIssue();
          if (!cur) return;
          const next = NEXT_STATUS[cur.status];
          editTx.track(req.writes.issues.patch(cur.id, { status: next, done: next === "done" }));
        },
      },
      {
        enabled: () => {
          const u = req.state.ui();
          return !u.paletteOpen && !u.shortcutsOpen && !u.sidebarOpen;
        },
      },
    );

    const renderCachedSummaryShell = (summary: () => NonNullable<ReturnType<typeof cachedSummary>>) => [
      h.div(
        { class: "breadcrumb" },
        h.a(
          {
            class: "link-btn",
            attrs: routerLink(
              req.services.router,
              "issues",
              () => ({ projectId: pinnedProjectId() }),
              savedBackQuery,
            ),
          },
          ChevronLeftIcon(14),
          h.span("Issues"),
          h.span({ class: "kbd" }, "u"),
        ),
        h.span({ class: "crumb-sep" }, "/"),
        h.span({ class: "issue-key" }, () => summary().key),
        h.show(
          () => {
            const pos = getSiblingPosition();
            return pos.total > 1 && pos.index >= 0;
          },
          () =>
            h.div(
              { class: "detail-stepper", "data-issue-stepper": "true" },
              h.button(
                {
                  type: "button",
                  class: "stepper-btn",
                  "data-prev-issue": "true",
                  "aria-label": "Previous issue",
                  disabled: () => !getSiblingPosition().prevId,
                  onPointerEnter: (pe) => {
                    if (pe.pointerType === "mouse") promoteStepperNeighbor(-1, false);
                  },
                  onPointerLeave: (pe) => {
                    if (pe.pointerType === "mouse") cancelStepperNeighbor(-1);
                  },
                  onFocus: () => promoteStepperNeighbor(-1, true),
                  onBlur: () => cancelStepperNeighbor(-1),
                  onClick: () => stepSibling(-1),
                },
                ChevronLeftIcon(12),
              ),
              stepperPosition(),
              h.button(
                {
                  type: "button",
                  class: "stepper-btn",
                  "data-next-issue": "true",
                  "aria-label": "Next issue",
                  disabled: () => !getSiblingPosition().nextId,
                  onPointerEnter: (pe) => {
                    if (pe.pointerType === "mouse") promoteStepperNeighbor(1, false);
                  },
                  onPointerLeave: (pe) => {
                    if (pe.pointerType === "mouse") cancelStepperNeighbor(1);
                  },
                  onFocus: () => promoteStepperNeighbor(1, true),
                  onBlur: () => cancelStepperNeighbor(1),
                  onClick: () => stepSibling(1),
                },
                ChevronLeftIcon(12),
              ),
            ),
        ),
        h.span(
          { class: "sync-tag breadcrumb-sync" },
          h.span({ class: "sync-dot waiting" }),
          () => (warmedDetail() ? "syncing…" : "loading thread…"),
        ),
      ),
      h.div(
        { class: "detail-split" },
        h.div(
          { class: "detail-main" },
          h.textarea({
            rows: 1,
            class: "detail-title-input",
            "data-detail-title": "true",
            value: () => summary().title,
            readOnly: true,
            ref: (el) => attachTitleAutoSize(el, () => summary().title),
          }),
          h.show(
            warmedDetail,
            (warmed) =>
              h.div(
                { "data-warmed-detail": "true" },
                h.textarea({
                  class: "detail-textarea detail-description",
                  rows: 5,
                  readOnly: true,
                  value: () => warmed().description,
                }),
                h.div({ class: "detail-divider" }),
                h.div(
                  { class: "comments-section" },
                  h.div(
                    { class: "section-header" },
                    h.h2({ class: "section-title" }, "Discussion"),
                  ),
                  h.ul(
                    { class: "comment-list" },
                    h.for(() => warmed().comments, {
                      keyed: (c) => c.id,
                      fallback: () =>
                        h.li(
                          EmptyState({
                            icon: CommentIcon(15),
                            title: "No discussion yet",
                            description:
                              "Leave a note or status update to start the conversation.",
                            compact: true,
                            testId: "comments-empty",
                          }),
                        ),
                      render: (c) =>
                        h.li(
                          { class: "comment-card", "data-comment-id": () => c().id },
                          h.div(
                            { class: "comment-header" },
                            h.span({ class: "avatar-circle" }, () => initialsOf(c().author)),
                            h.span({ class: "comment-author" }, () => c().author),
                            h.span({ class: "comment-time" }, () => c().createdAt.slice(0, 10)),
                          ),
                          h.p({ class: "comment-body" }, () => c().body),
                        ),
                    }),
                  ),
                ),
              ),
            () =>
              h.div(
                {
                  class: "detail-skeleton-main detail-skeleton-delayed",
                  "aria-hidden": "true",
                  "data-issue-comments-loading": "true",
                },
                h.span({ class: "skel-box skel-detail-line", style: { width: "86%" } }),
                h.span({ class: "skel-box skel-detail-line", style: { width: "64%" } }),
              ),
          ),
        ),
        h.aside(
          { class: "properties-rail" },
          h.h3({ class: "rail-heading" }, "Properties"),
          h.div(
            { class: "prop-list" },
            h.div({ class: "prop-row" }, h.span({ class: "prop-label" }, "Status"), h.span({ class: "prop-value" }, () => summary().status)),
            h.div({ class: "prop-row" }, h.span({ class: "prop-label" }, "Priority"), h.span({ class: "prop-value" }, () => summary().priority)),
            h.div({ class: "prop-row" }, h.span({ class: "prop-label" }, "Assignee"), h.span({ class: "prop-value" }, () => summary().assignee)),
          ),
        ),
      ),
    ];

    return h.div(
      { class: "page" },
      h.matchOne(req.views.detail, {
        onInitial: () =>
          h.show(
            cachedSummary,
            (summary) => renderCachedSummaryShell(summary),
            () => IssueDetailSkeleton(),
          ),
        onEmpty: () =>
          EmptyState({
            icon: AlertCircleIcon(16),
            title: "Issue not found",
            description: "This issue may have been deleted or moved to another project.",
            testId: "issue-not-found",
            action: h.button(
              { type: "button", class: "btn btn-sm", onClick: () => goBack() },
              ChevronLeftIcon(13),
              h.span("Back to Issues"),
              h.span({ class: "kbd" }, "u"),
            ),
          }),
        onSuccess: (issue, res) => [
          h.div(
            { class: "breadcrumb" },
            h.a(
              {
                class: "link-btn",
                attrs: routerLink(
                  req.services.router,
                  "issues",
                  () => ({ projectId: pinnedProjectId() }),
                  savedBackQuery,
                ),
              },
              ChevronLeftIcon(14),
              h.span("Issues"),
              h.span({ class: "kbd" }, "u"),
            ),
            h.span({ class: "crumb-sep" }, "/"),
            h.span({ class: "issue-key" }, () => issue().key),
            h.show(
              () => {
                const pos = getSiblingPosition();
                return pos.total > 1 && pos.index >= 0;
              },
              () =>
                h.div(
                  { class: "detail-stepper", "data-issue-stepper": "true" },
                  h.button(
                    {
                      type: "button",
                      class: "stepper-btn",
                      "data-prev-issue": "true",
                      "aria-label": "Previous issue",
                      title: "Previous issue (k — hold to scan)",
                      disabled: () => !getSiblingPosition().prevId,
                      onPointerEnter: (pe) => {
                        if (pe.pointerType === "mouse") promoteStepperNeighbor(-1, false);
                      },
                      onPointerLeave: (pe) => {
                        if (pe.pointerType === "mouse") cancelStepperNeighbor(-1);
                      },
                      onFocus: () => promoteStepperNeighbor(-1, true),
                      onBlur: () => cancelStepperNeighbor(-1),
                      onClick: () => stepSibling(-1),
                    },
                    ChevronLeftIcon(12),
                  ),
                  stepperPosition(),
                  h.button(
                    {
                      type: "button",
                      class: "stepper-btn",
                      "data-next-issue": "true",
                      "aria-label": "Next issue",
                      title: "Next issue (j — hold to scan)",
                      disabled: () => !getSiblingPosition().nextId,
                      onPointerEnter: (pe) => {
                        if (pe.pointerType === "mouse") promoteStepperNeighbor(1, false);
                      },
                      onPointerLeave: (pe) => {
                        if (pe.pointerType === "mouse") cancelStepperNeighbor(1);
                      },
                      onFocus: () => promoteStepperNeighbor(1, true),
                      onBlur: () => cancelStepperNeighbor(1),
                      onClick: () => stepSibling(1),
                    },
                    ChevronLeftIcon(12),
                  ),
                ),
            ),
            h.span(
              { class: "sync-tag breadcrumb-sync" },
              h.span({
                class: () => ({
                  "sync-dot": true,
                  waiting: res().waiting || editTx.pending(),
                }),
              }),
              () => (res().waiting || editTx.pending() ? "syncing…" : "saved to SQLite"),
            ),
          ),

          h.div(
            { class: "detail-split" },
            h.div(
              { class: "detail-main" },
              h.textarea({
                rows: 1,
                class: "detail-title-input",
                "data-detail-title": "true",
                placeholder: "Issue title",
                onKeyDown: (e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    e.currentTarget.blur();
                  }
                },
                onInput: (_val, ev) => {
                  const el = ev.currentTarget as HTMLTextAreaElement | null;
                  if (el && !(typeof CSS !== "undefined" && CSS.supports?.("field-sizing", "content"))) syncTitleHeight(el);
                },
                ref: (el) => attachTitleAutoSize(el, () => issue().title),
                attrs: editTx.field(req.writes.issues, issue, "title", { trim: true }),
              }),
              h.show(
                () => editTx.fieldError("title"),
                (msg) =>
                  h.div({ class: "field-error", role: "alert" }, AlertCircleIcon(14), msg),
              ),

              h.textarea({
                class: "detail-textarea detail-description",
                rows: 5,
                placeholder: "Add a description…",
                attrs: editTx.field(req.writes.issues, issue, "description"),
              }),

              h.div({ class: "detail-divider" }),

              // Nested live comments thread — `() => issue().comments` auto-untracks!
              h.div(
                { class: "comments-section" },
                h.div(
                  { class: "section-header" },
                  h.h2({ class: "section-title" }, "Discussion"),
                ),
                h.for(() => issue().comments, {
                  tag: "ul",
                  itemTag: "li",
                  attrs: { class: "comment-list" },
                  itemAttrs: (cId) => ({ class: "comment-card", "data-comment-id": cId }),
                  empty: () =>
                    h.li(
                      EmptyState({
                        icon: CommentIcon(15),
                        title: "No discussion yet",
                        description: "Leave a note or status update to start the conversation.",
                        compact: true,
                        testId: "comments-empty",
                        action: h.button(
                          {
                            type: "button",
                            class: "btn btn-sm",
                            onClick: () => commentInputEl?.focus(),
                          },
                          h.span("Write a comment"),
                          h.span({ class: "kbd" }, "c"),
                        ),
                      }),
                    ),
                  render: (c, cId, cRes) => [
                    h.div(
                      { class: "comment-header" },
                      h.span({ class: "avatar-circle" }, () => initialsOf(c().author)),
                      h.span({ class: "comment-author" }, () => c().author),
                      h.span({ class: "comment-time" }, () =>
                        cRes().waiting ? "sending…" : c().createdAt.slice(0, 10),
                      ),
                      h.button(
                        {
                          type: "button",
                          class: "btn-icon danger",
                          "aria-label": "Delete comment",
                          onClick: () => editTx.track(req.writes.comments.delete(cId)),
                        },
                        TrashIcon(12),
                      ),
                    ),
                    h.p({ class: "comment-body" }, () => c().body),
                  ],
                }),
                h.form(
                  {
                    class: () => ({
                      "comment-composer": true,
                      "has-error": Boolean(commentForm.errorMessage()),
                    }),
                    attrs: commentForm.formAttrs("/api/uivm/form/comment", () => {
                      const targetIssueId = issue().id;
                      const submittedAuthor = commentForm().author.trim() || "Ada";
                      const submittedBody = commentForm().body.trim();
                      const tx = commentForm.insert(
                        req.writes.comments,
                        {
                          issueId: targetIssueId,
                          author: submittedAuthor,
                          body: submittedBody,
                        },
                        { reset: { body: "" } },
                      );
                      if (!tx) {
                        commentInputEl?.focus();
                        return;
                      }
                      if (commentInputEl) commentInputEl.value = "";
                      void tx.settled?.then(undefined, () => {
                        const cur = req.state.commentDraft.get();
                        if (!cur.byIssue[targetIssueId]) {
                          req.state.commentDraft.set({
                            byIssue: { ...cur.byIssue, [targetIssueId]: submittedBody },
                          });
                          if (
                            !detailSyncDisposed &&
                            pinnedIssueId() === targetIssueId &&
                            commentInputEl &&
                            commentInputEl.value === ""
                          ) {
                            commentInputEl.value = submittedBody;
                          }
                        }
                      });
                    }),
                  },
                  h.input({
                    type: "hidden",
                    name: "projectId",
                    value: () => issue().projectId,
                  }),
                  h.input({
                    type: "hidden",
                    name: "issueId",
                    value: () => issue().id,
                  }),
                  h.input({
                    type: "text",
                    class: "input author-input",
                    placeholder: "Author",
                    attrs: commentForm.field("author"),
                  }),
                  h.input({
                    type: "text",
                    class: "comment-composer-input",
                    "data-comment-input": "true",
                    placeholder: "Leave a comment… (press c)",
                    ref: (el) => {
                      commentInputEl = el;
                    },
                    attrs: commentForm.field("body"),
                  }),
                  h.button(
                    {
                      type: "submit",
                      class: "btn btn-primary btn-sm",
                      "data-add-comment": "true",
                      "aria-busy": () => (commentForm.pending() ? "true" : "false"),
                    },
                    h.show(
                      () => commentForm.pending(),
                      () => SpinnerIcon(12),
                    ),
                    "Comment",
                  ),
                ),
                h.show(
                  () => commentForm.error("body") ?? commentForm.errorMessage(),
                  (msg) =>
                    h.div({ class: "field-error", role: "alert" }, AlertCircleIcon(14), msg),
                ),
              ),
            ),

            // Right Properties Rail
            h.aside(
              { class: "properties-rail" },
              h.h2({ class: "section-title" }, "Properties"),
              h.div(
                { class: "prop-list" },
                h.div(
                  { class: "prop-row" },
                  h.span({ class: "prop-label" }, "Status"),
                  h.div(
                    { class: "prop-control" },
                    StatusIcon(() => issue().status, 14),
                    h.select(
                      {
                        class: "select prop-select",
                        "aria-label": "Status",
                        value: () => issue().status,
                        onChange: (status) => {
                          const next = status as "backlog" | "in_progress" | "done";
                          editTx.track(
                            req.writes.issues.patch(issue().id, {
                              status: next,
                              done: next === "done",
                            }),
                          );
                        },
                      },
                      h.option({ value: "backlog" }, "Backlog"),
                      h.option({ value: "in_progress" }, "In Progress"),
                      h.option({ value: "done" }, "Done"),
                    ),
                  ),
                ),
                h.div(
                  { class: "prop-row" },
                  h.span({ class: "prop-label" }, "Priority"),
                  h.div(
                    { class: "prop-control" },
                    PriorityIcon(() => issue().priority, 13),
                    h.select(
                      {
                        class: "select prop-select",
                        "aria-label": "Priority",
                        value: () => issue().priority,
                        onChange: (priority) =>
                          editTx.track(
                            req.writes.issues.patch(issue().id, {
                              priority: priority as "low" | "medium" | "high",
                            }),
                          ),
                      },
                      h.option({ value: "low" }, "Low"),
                      h.option({ value: "medium" }, "Medium"),
                      h.option({ value: "high" }, "High"),
                    ),
                  ),
                ),
                h.div(
                  { class: "prop-row" },
                  h.span({ class: "prop-label" }, "Assignee"),
                  h.div(
                    { class: "prop-control" },
                    h.span({ class: "avatar-circle avatar-sm" }, () =>
                      initialsOf(issue().assignee),
                    ),
                    h.span({ class: "prop-value" }, () => issue().assignee),
                  ),
                ),
                h.div(
                  { class: "prop-row" },
                  h.span({ class: "prop-label" }, "Sync"),
                  h.div(
                    { class: "prop-control" },
                    h.span({
                      class: () => ({
                        "sync-dot": true,
                        waiting: res().waiting,
                      }),
                    }),
                    h.span({ class: "prop-value muted" }, () =>
                      res().waiting ? "Syncing" : "Confirmed",
                    ),
                  ),
                ),
                h.div(
                  { class: "prop-row" },
                  h.span({ class: "prop-label" }, "Issue ID"),
                  h.span({ class: "prop-value mono muted" }, () => issue().key),
                ),
              ),
            ),
          ),
        ],
      }),
    );
  },
);
