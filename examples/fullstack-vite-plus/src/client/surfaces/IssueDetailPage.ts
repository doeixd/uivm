import { defineSurface } from "@doeixd/uivm/client";
import { bindHotkeys, createDraft, createTxState, effect, h, useHead } from "@doeixd/uivm/dom";
import { routerLink } from "@doeixd/uivm/router";
import { commentDraft, comments, issues, ui } from "../../shared/tables.js";
import { filteredIssuesView, issueDetailView } from "../../shared/views.js";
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
import { FeedbackService, RouterService } from "../services.js";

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

export const IssueDetailPage = defineSurface(
  {
    views: {
      detail: issueDetailView,
      siblings: filteredIssuesView,
    },
    writes: { issues, comments },
    state: { ui, commentDraft },
    services: {
      router: RouterService,
      feedback: FeedbackService,
    },
  },
  (req) => {
    useHead(() => ({
      title: `${req.views.detail.first()?.key ?? "Issue"} · ${req.views.detail.first()?.title ?? "Detail"} — Pulse`,
    }));

    let commentInputEl: HTMLInputElement | undefined;

    const getSiblingPosition = () => {
      const r = req.services.router.params();
      const issueId = r.issueId ?? "";
      const projectId = r.projectId || "p-core";
      const filteredIds = req.views.siblings.rows.keys();
      const ids =
        issueId && filteredIds.includes(issueId)
          ? filteredIds
          : req.views.siblings.parent.rows.keys();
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

    // Prefetch immediate prev & next neighbor issues automatically via auto-tracked `effect()`
    effect(() => {
      const { prevId, nextId, projectId } = getSiblingPosition();
      if (!projectId) return;
      const targets = [prevId, nextId]
        .filter((id): id is string => Boolean(id))
        .map((id) => req.services.router.href("issueDetail", { projectId, issueId: id }));
      if (targets.length === 0) return;
      let cancelled = false;
      queueMicrotask(() => {
        if (!cancelled) req.services.router.prefetchAll(targets);
      });
      return () => {
        cancelled = true;
      };
    });

    const stepSibling = (delta: -1 | 1) => {
      const { ids, index, projectId } = getSiblingPosition();
      if (index < 0) return;
      const targetId = ids[index + delta];
      if (!targetId) return;
      req.state.ui.set({ focusedIssueId: targetId });
      req.services.router.navigate("issueDetail", { projectId, issueId: targetId });
    };

    const commentForm = createDraft(req.state.commentDraft, {
      onError: (_err, message) => req.services.feedback.notify("error", message),
    });

    const editTx = createTxState({
      onError: (_err, message) => req.services.feedback.notify("error", message),
    });

    const goBack = () =>
      req.services.router.navigate("issues", {
        projectId: req.services.router.params().projectId || "p-core",
      });

    const activeIssue = () => req.views.detail.first();

    bindHotkeys({
      j: { allowRepeat: true, repeatIntervalMs: 85, handler: () => stepSibling(1) },
      ArrowDown: { allowRepeat: true, repeatIntervalMs: 85, handler: () => stepSibling(1) },
      k: { allowRepeat: true, repeatIntervalMs: 85, handler: () => stepSibling(-1) },
      ArrowUp: { allowRepeat: true, repeatIntervalMs: 85, handler: () => stepSibling(-1) },
      u: () => goBack(),
      h: () => goBack(),
      c: () => commentInputEl?.focus(),
      x: () => {
        const cur = activeIssue();
        if (!cur) return;
        const done = !cur.done;
        editTx.track(req.writes.issues.patch(cur.id, { done, status: done ? "done" : "in_progress" }));
      },
      s: () => {
        const cur = activeIssue();
        if (!cur) return;
        const next = NEXT_STATUS[cur.status];
        editTx.track(req.writes.issues.patch(cur.id, { status: next, done: next === "done" }));
      },
    });

    return h.div(
      { class: "page" },
      h.matchOne(req.views.detail, {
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
                attrs: routerLink(req.services.router, "issues", () => ({
                  projectId: req.services.router.params().projectId || "p-core",
                })),
              },
              ChevronLeftIcon(14),
              h.span("Issues"),
              h.span({ class: "kbd" }, "u"),
            ),
            h.span({ class: "crumb-sep" }, "/"),
            h.span({ class: "issue-key" }, () => issue().key),
            h.show(
              () => getSiblingPosition().total > 1,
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
                      onClick: () => stepSibling(-1),
                    },
                    "‹",
                  ),
                  h.span({ class: "stepper-pos" }, () => {
                    const { index, total } = getSiblingPosition();
                    return index >= 0 ? `${index + 1} / ${total}` : `– / ${total}`;
                  }),
                  h.button(
                    {
                      type: "button",
                      class: "stepper-btn",
                      "data-next-issue": "true",
                      "aria-label": "Next issue",
                      title: "Next issue (j — hold to scan)",
                      disabled: () => !getSiblingPosition().nextId,
                      onClick: () => stepSibling(1),
                    },
                    "›",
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
              h.input({
                type: "text",
                class: "detail-title-input",
                "data-detail-title": "true",
                placeholder: "Issue title",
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
                      const tx = commentForm.insert(
                        req.writes.comments,
                        {
                          issueId: issue().id,
                          author: commentForm().author.trim() || "Ada",
                          body: commentForm().body.trim(),
                        },
                        { reset: { body: "" } },
                      );
                      if (!tx) {
                        commentInputEl?.focus();
                        return;
                      }
                      if (commentInputEl) commentInputEl.value = "";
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
