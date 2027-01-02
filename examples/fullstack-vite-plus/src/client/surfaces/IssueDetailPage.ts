import { createEffect, createMemo, createSignal, untrack } from "solid-js";
import { defineSurface, type IvmClient, type ViewRowOf } from "@doeixd/uivm/client";
import { bindHotkeys, createDraft, createTxState, effect, h, onCleanup, useHead } from "@doeixd/uivm/dom";
import { mountDetailParts } from "@doeixd/uivm/pipeline";
import { routerLink } from "@doeixd/uivm/router";
import { bundleEnabled, issueBodyNavigation, siblingNavigation, type IssuePreview } from "../../shared/issue-navigation.js";
import { commentDraft, comments, filters, issues, pins, ui } from "../../shared/tables.js";
import { filteredIssueIndexView, issueBodyView, issueDetailView, issueDiscussionView } from "../../shared/views.js";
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
import { ClientService, FeedbackService, RouterService, WarmingService } from "../services.js";

// Normal navigation needs only the combined read. Isolate later retries
// after a failure so the issue editor stays mounted during discussion retries.
function mountIssueRecovery(client: IvmClient, params: () => { projectId: string; issueId: string }) {
  const group = mountDetailParts(client, { body: issueBodyView, discussion: issueDiscussionView }, params);
  const { body, discussion } = group.parts;
  return { ...group, body: body.target, issueRead: body.read,
    discussion: discussion.target, threadRead: discussion.read };
}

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

// Keep row geometry identical for an empty skeleton, cached preview and live issue.
function PropertiesRail(
  issue?: () => IssuePreview,
  actions?: {
    waiting: () => boolean;
    setStatus: (status: IssuePreview["status"]) => void;
    setPriority: (priority: IssuePreview["priority"]) => void;
  },
) {
  const row = (label: string, value: HTMLElement) =>
    h.div({ class: "prop-row" }, h.span({ class: "prop-label" }, label), value);
  const control = (...children: Element[]) => h.div({ class: "prop-control" }, children);
  const placeholder = (classes: string) =>
    h.span({ class: `skel-box ${classes}`, "aria-hidden": "true" });
  const pendingSelect = (size: number) => control(
    h.span({ class: "skel-box skel-prop-icon", style: { width: `${size}px` } }),
    placeholder("prop-select"),
  );

  return h.aside(
    { class: "properties-rail", "aria-busy": !actions },
    h.h2({ class: "section-title" }, "Properties"),
    h.div(
      { class: "prop-list" },
      row("Status", issue ? control(
        StatusIcon(() => issue().status, 14),
        h.select(
          {
            class: "select prop-select",
            "aria-label": "Status",
            disabled: !actions,
            value: () => issue().status,
            onChange: (status) => actions?.setStatus(status as IssuePreview["status"]),
          },
          h.option({ value: "backlog" }, "Backlog"),
          h.option({ value: "in_progress" }, "In Progress"),
          h.option({ value: "done" }, "Done"),
        ),
      ) : pendingSelect(14)),
      row("Priority", issue ? control(
        PriorityIcon(() => issue().priority, 13),
        h.select(
          {
            class: "select prop-select",
            "aria-label": "Priority",
            disabled: !actions,
            value: () => issue().priority,
            onChange: (priority) => actions?.setPriority(priority as IssuePreview["priority"]),
          },
          h.option({ value: "low" }, "Low"),
          h.option({ value: "medium" }, "Medium"),
          h.option({ value: "high" }, "High"),
        ),
      ) : pendingSelect(13)),
      row("Assignee", issue ? control(
        h.span({ class: "avatar-circle avatar-sm" }, () => initialsOf(issue().assignee)),
        h.span({ class: "prop-value" }, () => issue().assignee),
      ) : control(placeholder("avatar-circle avatar-sm"), placeholder("skel-prop-value"))),
      row("Sync", actions ? control(
        h.span({ class: () => ({ "sync-dot": true, waiting: actions.waiting() }) }),
        h.span({ class: "prop-value muted" }, () => actions.waiting() ? "Syncing" : "Confirmed"),
      ) : control(placeholder("sync-dot"), placeholder("skel-prop-value"))),
      row("Issue ID", issue
        ? h.span({ class: "prop-value mono muted" }, () => issue().key)
        : placeholder("mono skel-prop-value")),
    ),
  );
}

// On narrow screens the properties panel follows the thread. Reserve the
// five-line description, a representative comment and the composer above it.
function ThreadSkeleton(includeDescription = true) {
  const lines = () => ["92%", "78%", "61%"].map(width =>
    h.span({ class: "skel-box skel-detail-line", style: { width } }),
  );
  return [
    ...(includeDescription ? [h.div({ class: "detail-textarea detail-description skel-description" }, lines())] : []),
    h.div({ class: "detail-divider" }),
    h.div(
      { class: "comments-section" },
      h.h2({ class: "section-title" }, "Discussion"),
      h.div(
        { class: "comment-card" },
        h.div(
          { class: "comment-header" },
          h.span({ class: "avatar-circle skel-box" }),
          h.span({ class: "skel-box skel-prop-value" }),
        ),
        lines(),
      ),
      h.div({ class: "skel-box skel-composer" }),
    ),
  ];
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
        { class: "detail-main" },
        h.span({ class: "skel-box skel-detail-title" }),
        ThreadSkeleton(),
      ),
      PropertiesRail(),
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
      client: ClientService,
    },
  },
  (req, props?: { readonly params?: Readonly<Record<string, string>> }) => {
    const pinnedIssueId = () => props?.params?.issueId || req.services.router.params().issueId || "";
    const pinnedProjectId = () =>
      props?.params?.projectId || req.services.router.params().projectId || "p-core";

    const params = () => ({ projectId: pinnedProjectId(), issueId: pinnedIssueId() });
    const detail = req.services.client.resolveDetail(siblingNavigation, {
      target: req.views.detail,
      source: req.views.siblings.parent,
      params,
    });
    const body = bundleEnabled ? req.services.client.resolveDetail(issueBodyNavigation, {
      target: req.views.detail, params,
    }) : undefined;
    onCleanup(() => { body?.dispose(); detail.dispose(); });
    // Choose one confirmed source for the whole preview. The title, body and
    // properties must change together if the parked row arrives or expires.
    const cachedSummary = (): (IssuePreview & { description?: string }) | undefined =>
      body?.preview() ?? detail.preview();
    // Keep ownership synchronous even when Solid batches two clicks or
    // tears down the route before committing the signal.
    type Recovery = ReturnType<typeof mountIssueRecovery>;
    let owned: Recovery | null = null;
    const [parts, setParts] = createSignal<Recovery | null>(null);
    const recovery = () => {
      const current = parts();
      return current?.matches() ? current : null;
    };
    onCleanup(() => owned?.dispose());
    createEffect(
      () => { const current = parts(); return current && !current.matches() ? current : null; },
      stale => {
        if (stale && stale === owned) {
          owned = null;
          setParts(null);
          stale.dispose();
        }
      },
    );
    const retryIssue = () => {
      if (owned?.matches()) owned.issueRead.retry();
      else if (detail.coverage().reason === "target-failed") {
        owned?.dispose();
        owned = mountIssueRecovery(req.services.client, params);
        setParts(owned);
      }
    };
    // Subscription errors are distinct from row-level mutation rejections.
    // A failed target cannot establish either authorization or absence.
    const readPhase = createMemo<"failed" | "retrying" | "empty" | "normal">((previous) => {
      const current = recovery();
      const { state, reason } = (current?.issueRead ?? detail).coverage();
      if (reason === "target-failed") return "failed";
      // Refreshes can retain an old row while re-subscribing. Once a read
      // fails, only a settled result for this route may reveal the editor.
      const row = (current?.body ?? req.views.detail).first();
      if (current && state !== "ready" && reason !== "row-failed") return "retrying";
      if (reason === "params-mismatch" || (row && (row.id !== pinnedIssueId() || row.projectId !== pinnedProjectId())))
        return "retrying";
      if ((previous === "failed" || previous === "retrying") && state !== "ready" && reason !== "row-failed")
        return "retrying";
      return reason === "empty" ? "empty" : "normal";
    });
    const activeIssue = () => readPhase() === "normal" ? (recovery()?.body ?? req.views.detail).first() : undefined;

    useHead(() => {
      const cur = readPhase() === "normal" ? activeIssue() ?? cachedSummary() : undefined;
      return {
        title: `${cur?.key ?? "Issue"} · ${cur?.title ?? "Detail"} — Pulse`,
      };
    });

    // Pins belong to Pulse. Only update them from the live target.
    let detailSyncDisposed = false;
    onCleanup(() => {
      detailSyncDisposed = true;
    });
    createEffect(
      () => ({
        id: pinnedIssueId(),
        cur: activeIssue(),
        empty: readPhase() === "empty",
      }),
      ({ id, cur, empty }) => {
        queueMicrotask(() => {
          if (detailSyncDisposed) return;
          if (cur) {
            const existingPin = req.state.pins.get(cur.id);
            if (existingPin && existingPin.title !== cur.title) {
              req.state.pins.update(cur.id, (draft) => {
                draft.title = cur.title;
              });
            }
          } else if (id && empty) {
            if (req.state.pins.has(id)) {
              req.state.pins.delete(id);
            }
          }
        });
      },
    );

    let commentInputEl: HTMLInputElement | undefined;

    const siblings = req.views.siblings;
    const orderVersion = siblings.rows.orderVersion;
    const [revision, setRevision] = createSignal(orderVersion?.() ?? 0);
    onCleanup(siblings.rows.subscribe(() => {
      if (orderVersion) setRevision(orderVersion());
      else setRevision(n => n + 1);
    }));

    const getPositionFor = (issueId: string, projectId: string) => {
      const saved = siblings.loading() ? req.state.ui().siblingList : null;
      const savedIndex = saved?.projectId === projectId ? saved.ids.indexOf(issueId) : -1;
      // The order subscription above already covers membership and reordering.
      const ids = saved && savedIndex >= 0 ? saved.ids : untrack(() => siblings.rows.keys());
      const index = savedIndex >= 0 ? savedIndex : ids.indexOf(issueId);
      return {
        ids,
        index,
        total: ids.length,
        projectId,
        prevId: index > 0 ? ids[index - 1] : undefined,
        nextId: index >= 0 && index < ids.length - 1 ? ids[index + 1] : undefined,
      };
    };

    const getSiblingPosition = createMemo(() => {
      revision();
      return getPositionFor(pinnedIssueId(), pinnedProjectId());
    });

    const nav = req.services.client.bindListDetail(
      req.services.warming.enabled ? siblingNavigation : { ...siblingNavigation, warm: false },
      {
        list: req.views.siblings.parent,
        orderSource: req.views.siblings.rows,
        order: () => getSiblingPosition().ids,
        router: req.services.router,
        route: "issueDetail",
        query: () => req.state.filters.get(),
      },
    );
    onCleanup(req.services.warming.attach(nav));
    effect(() => {
      const { ids, index } = getSiblingPosition();
      nav.active(ids[index]);
    });

    const stepperIntent = (direction: -1 | 1, kind: "hover" | "focus", entering: boolean) => {
      const pos = getSiblingPosition();
      const targetId = direction === -1 ? pos.prevId : pos.nextId;
      if (!targetId || !pos.projectId) return;
      if (entering) nav.intent(targetId, kind);
      else nav.cancelIntent(targetId, kind);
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

      req.services.warming.lookahead?.step(projectId, ids, index, delta);
      nav.direction(delta);
      req.state.ui.set({ focusedIssueId: targetId });
      // While the index loads we may only have ordered IDs from the previous list.
      if (!nav.open(targetId)) {
        req.services.router.navigate(
          "issueDetail", { projectId, issueId: targetId }, req.state.filters.get(),
        );
      }
    };

    const stepperButton = (direction: -1 | 1) => {
      const prev = direction === -1;
      return h.button({
        type: "button",
        class: "stepper-btn",
        ...(prev ? { "data-prev-issue": "true" } : { "data-next-issue": "true" }),
        ...(import.meta.env.MODE === "benchmark" ? {
          "data-trace-target": () => prev ? getSiblingPosition().prevId : getSiblingPosition().nextId,
        } : {}),
        "aria-label": prev ? "Previous issue" : "Next issue",
        title: prev ? "Previous issue (k — hold to scan)" : "Next issue (j — hold to scan)",
        disabled: () => !(prev ? getSiblingPosition().prevId : getSiblingPosition().nextId),
        onPointerEnter: (e) => {
          if (e.pointerType === "mouse") stepperIntent(direction, "hover", true);
        },
        onPointerLeave: (e) => {
          if (e.pointerType === "mouse") stepperIntent(direction, "hover", false);
        },
        onFocus: () => stepperIntent(direction, "focus", true),
        onBlur: () => stepperIntent(direction, "focus", false),
        onClick: () => stepSibling(direction),
      }, ChevronLeftIcon(12));
    };
    const renderStepper = () => h.show(
      () => {
        const pos = getSiblingPosition();
        return pos.total > 1 && pos.index >= 0;
      },
      () => h.div(
        { class: "detail-stepper", "data-issue-stepper": "true" },
        stepperButton(-1), stepperPosition(), stepperButton(1),
      ),
    );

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
        renderStepper(),
        h.span(
          { class: "sync-tag breadcrumb-sync" },
          h.span({ class: "sync-dot waiting" }),
          "loading thread…",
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
            () => summary().description !== undefined,
            () => h.textarea({
              class: "detail-textarea detail-description",
              "aria-label": "Issue description",
              rows: 5,
              readOnly: true,
              value: () => summary().description ?? "",
            }),
          ),
          h.div(
            {
              class: "detail-main detail-skeleton-delayed",
              "aria-hidden": "true",
              "data-issue-comments-loading": "true",
            },
            h.show(
              () => summary().description === undefined,
              () => ThreadSkeleton(),
              () => ThreadSkeleton(false),
            ),
          ),
        ),
        PropertiesRail(summary),
      ),
    ];

    const backToIssues = () => h.button(
      { type: "button", class: "btn btn-sm", onClick: () => goBack() },
      ChevronLeftIcon(13),
      h.span("Back to Issues"),
      h.span({ class: "kbd" }, "u"),
    );

    const missingIssue = () =>
      EmptyState({
        icon: AlertCircleIcon(16),
        title: "Issue not found",
        description: "This issue may have been deleted or moved to another project.",
        testId: "issue-not-found",
        action: backToIssues(),
      });

    const renderComments = (issue: () => ViewRowOf<typeof issueDiscussionView>) =>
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
      );

    const renderRecoveryDiscussion = (current: ReturnType<typeof mountIssueRecovery>) => {
      const phase = createMemo(() => {
        const { reason, state } = current.threadRead.coverage();
        if (reason === "target-failed") return "failed";
        if (reason === "empty" || reason === "row-failed") return "unavailable";
        return state === "ready" ? "ready" : "waiting";
      });
      return h.show(
        () => phase() === "ready",
        () => h.matchOne(current.discussion, { onSuccess: renderComments }),
        () => h.show(
          () => phase() === "waiting",
          () => h.div({ "data-issue-comments-loading": "true", "aria-busy": "true" }, ThreadSkeleton(false)),
          () => h.div(
            { class: "comments-section" },
            h.h2({ class: "section-title" }, "Discussion"),
            h.p({ role: "alert" }, "Discussion unavailable."),
            h.show(() => phase() === "failed", () => h.button({
              type: "button", class: "btn btn-sm", "data-retry-discussion": "true",
              onClick: () => { current.threadRead.retry(); },
            }, "Retry discussion")),
          ),
        ),
      );
    };

    const renderEditor = (
      issue: () => ViewRowOf<typeof issueBodyView>,
      res: () => { waiting: boolean },
      discussion: () => Node,
    ) => [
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
          renderStepper(),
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

            discussion(),
          ),

          PropertiesRail(issue, {
            waiting: () => res().waiting,
            setStatus: (status) => editTx.track(
              req.writes.issues.patch(issue().id, { status, done: status === "done" }),
            ),
            setPriority: (priority) => editTx.track(
              req.writes.issues.patch(issue().id, { priority }),
            ),
          }),
        ),
      ];

    const renderDetail = () => {
      const current = untrack(recovery);
      if (current) return h.matchOne(current.body, {
        onEmpty: missingIssue,
        onInitial: IssueDetailSkeleton,
        onSuccess: (issue, res) => renderEditor(issue, res, () => renderRecoveryDiscussion(current)),
      });
      return h.matchOne(req.views.detail, {
        onInitial: () => h.show(cachedSummary, renderCachedSummaryShell, IssueDetailSkeleton),
        onEmpty: missingIssue,
        onSuccess: (issue, res) => renderEditor(issue, res, () => renderComments(issue)),
      });
    };

    return h.div(
      { class: "page" },
      h.show(() => readPhase() === "failed", () => EmptyState({
        icon: AlertCircleIcon(16),
        title: h.span({ role: "alert" }, "Couldn’t load this issue"),
        description: "Try again to load the issue and its discussion.",
        testId: "issue-load-error",
        action: [
          h.button({
            type: "button", class: "btn btn-sm btn-primary", "data-retry-issue": "true",
            onClick: retryIssue,
          }, "Retry"),
          backToIssues(),
        ],
      }), () => h.show(() => readPhase() === "retrying", IssueDetailSkeleton, renderDetail)),
    );
  },
);
