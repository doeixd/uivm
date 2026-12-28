import { AsyncResult } from "@doeixd/uivm/core";
import { defineSurface, validateTableRow } from "@doeixd/uivm/client";
import { createDraft, createTxState, h, onCleanup } from "@doeixd/uivm/dom";
import { routerLink } from "@doeixd/uivm/router";
import { commentDraft, comments, issues, route, ui } from "../../shared/tables.js";
import { bindHotkeys } from "../hotkeys.js";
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
    state: { route, ui, commentDraft },
    services: {
      router: RouterService,
      feedback: FeedbackService,
    },
  },
  (req) => {
    let commentInputEl: HTMLInputElement | undefined;
    let authorInputEl: HTMLInputElement | undefined;

    const getSiblingPosition = () => {
      const r = req.state.route();
      const filteredIds = req.views.siblings.rows.keys();
      const ids =
        r.issueId && filteredIds.includes(r.issueId)
          ? filteredIds
          : req.views.siblings.parent.rows.keys();
      const index = ids.indexOf(r.issueId);
      return {
        ids,
        index,
        total: ids.length,
        projectId: r.projectId,
        prevId: index > 0 ? ids[index - 1] : undefined,
        nextId: index >= 0 && index < ids.length - 1 ? ids[index + 1] : undefined,
      };
    };

    // Prefetch immediate prev & next neighbor issues in parallel (microtask-deferred)
    let disposed = false;
    let prefetchQueued = false;
    const scheduleNeighborPrefetch = () => {
      if (disposed || prefetchQueued) return;
      prefetchQueued = true;
      queueMicrotask(() => {
        prefetchQueued = false;
        if (disposed) return;
        const { ids, index, projectId } = getSiblingPosition();
        if (index < 0 || !projectId) return;
        const targets: string[] = [];
        for (const offset of [-1, 1]) {
          const neighborId = ids[index + offset];
          if (neighborId) {
            targets.push(req.services.router.href("issueDetail", { projectId, issueId: neighborId }));
          }
        }
        if (targets.length > 0) req.services.router.prefetchAll(targets);
      });
    };

    onCleanup(() => {
      disposed = true;
    });
    onCleanup(req.views.siblings.rows.subscribe(() => scheduleNeighborPrefetch()));
    scheduleNeighborPrefetch();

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

    const goBack = () => req.services.router.navigate("issues", { projectId: req.state.route().projectId });

    const activeIssue = () => {
      const entry = req.views.detail.one();
      return entry && AsyncResult.isSuccess(entry) ? entry.value : undefined;
    };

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

    return h.div([h.Class("page")], [
      h.matchOne(req.views.detail, {
        onEmpty: () =>
          EmptyState({
            icon: AlertCircleIcon(16),
            title: "Issue not found",
            description: "This issue may have been deleted or moved to another project.",
            testId: "issue-not-found",
            action: h.button(
              [h.Type("button"), h.Class("btn btn-sm"), h.OnClick(() => goBack())],
              [ChevronLeftIcon(13), h.span([], ["Back to Issues"]), h.span([h.Class("kbd")], ["u"])],
            ),
          }),
        onSuccess: (issue, res) => [
          h.div([h.Class("breadcrumb")], [
            h.a(
              [
                h.Class("link-btn"),
                ...routerLink(req.services.router, "issues", {
                  projectId: req.state.route().projectId,
                }),
              ],
              [ChevronLeftIcon(14), h.span([], ["Issues"]), h.span([h.Class("kbd")], ["u"])],
            ),
            h.span([h.Class("crumb-sep")], ["/"]),
            h.span([h.Class("issue-key")], [h.text(() => issue().key)]),
            h.when(
              () => getSiblingPosition().total > 1,
              () =>
                h.div([h.Class("detail-stepper"), h.Attr("data-issue-stepper", "true")], [
                  h.button(
                    [
                      h.Type("button"),
                      h.Class("stepper-btn"),
                      h.Attr("data-prev-issue", "true"),
                      h.Attr("aria-label", "Previous issue"),
                      h.Title("Previous issue (k — hold to scan)"),
                      h.Disabled(() => !getSiblingPosition().prevId),
                      h.OnClick(() => stepSibling(-1)),
                    ],
                    ["‹"],
                  ),
                  h.span([h.Class("stepper-pos")], [
                    h.text(() => {
                      const { index, total } = getSiblingPosition();
                      return index >= 0 ? `${index + 1} / ${total}` : `– / ${total}`;
                    }),
                  ]),
                  h.button(
                    [
                      h.Type("button"),
                      h.Class("stepper-btn"),
                      h.Attr("data-next-issue", "true"),
                      h.Attr("aria-label", "Next issue"),
                      h.Title("Next issue (j — hold to scan)"),
                      h.Disabled(() => !getSiblingPosition().nextId),
                      h.OnClick(() => stepSibling(1)),
                    ],
                    ["›"],
                  ),
                ]),
            ),
            h.span([h.Class("sync-tag breadcrumb-sync")], [
              h.span([
                h.Class(() => ({
                  "sync-dot": true,
                  waiting: res().waiting || editTx.pending(),
                })),
              ]),
              h.text(() => (res().waiting || editTx.pending() ? "syncing…" : "saved to SQLite")),
            ]),
          ]),

          h.div([h.Class("detail-split")], [
            h.div([h.Class("detail-main")], [
              h.input([
                h.Type("text"),
                h.Class("detail-title-input"),
                h.Attr("data-detail-title", "true"),
                h.Placeholder("Issue title"),
                h.Value(() => issue().title),
                h.OnChange((title) => {
                  const trimmed = String(title).trim();
                  const cur = issue();
                  const check = validateTableRow(issues, { ...cur, title: trimmed });
                  if (!check.ok) {
                    editTx.setValidationIssues(check.issues, check.message);
                    return;
                  }
                  editTx.clear();
                  editTx.track(req.writes.issues.patch(cur.id, { title: trimmed }));
                }),
              ]),
              h.when(
                () => Boolean(editTx.fieldError("title")),
                () =>
                  h.div([h.Class("field-error"), h.Role("alert")], [
                    AlertCircleIcon(14),
                    h.text(() => editTx.fieldError("title") ?? ""),
                  ]),
              ),

              h.textarea([
                h.Class("detail-textarea detail-description"),
                h.Rows(5),
                h.Placeholder("Add a description…"),
                h.Value(() => issue().description),
                h.OnChange((description) =>
                  editTx.track(
                    req.writes.issues.patch(issue().id, { description: String(description) }),
                  ),
                ),
              ]),

              h.div([h.Class("detail-divider")]),

              // Nested live comments thread — `() => issue().comments` auto-untracks!
              h.div([h.Class("comments-section")], [
                h.div([h.Class("section-header")], [
                  h.h2([h.Class("section-title")], ["Discussion"]),
                ]),
                h.list(() => issue().comments, {
                  tag: "ul",
                  attrs: h.Class("comment-list"),
                  empty: () =>
                    h.li(
                      [],
                      [
                        EmptyState({
                          icon: CommentIcon(15),
                          title: "No discussion yet",
                          description: "Leave a note or status update to start the conversation.",
                          compact: true,
                          testId: "comments-empty",
                          action: h.button(
                            [
                              h.Type("button"),
                              h.Class("btn btn-sm"),
                              h.OnClick(() => commentInputEl?.focus()),
                            ],
                            [h.span([], ["Write a comment"]), h.span([h.Class("kbd")], ["c"])],
                          ),
                        }),
                      ],
                    ),
                  render: (cEntry, cId) =>
                    h.li([h.Class("comment-card"), h.Attr("data-comment-id", cId)], [
                      h.matchEntry(cEntry, {
                        onSuccess: (c, cRes) => [
                          h.div([h.Class("comment-header")], [
                            h.span([h.Class("avatar-circle")], [
                              h.text(() => initialsOf(c().author)),
                            ]),
                            h.span([h.Class("comment-author")], [h.text(() => c().author)]),
                            h.span([h.Class("comment-time")], [
                              h.text(() =>
                                cRes().waiting ? "sending…" : c().createdAt.slice(0, 10),
                              ),
                            ]),
                            h.button(
                              [
                                h.Type("button"),
                                h.Class("btn-icon danger"),
                                h.Attr("aria-label", "Delete comment"),
                                h.OnClick(() => editTx.track(req.writes.comments.delete(cId))),
                              ],
                              [TrashIcon(12)],
                            ),
                          ]),
                          h.p([h.Class("comment-body")], [h.text(() => c().body)]),
                        ],
                      }),
                    ]),
                }),
                h.form(
                  [
                    h.Attr("method", "post"),
                    h.Attr("action", "/api/uivm/form/comment"),
                    h.Class(() => ({
                      "comment-composer": true,
                      "has-error": Boolean(commentForm.errorMessage()),
                    })),
                    h.OnSubmit((e) => {
                      e.preventDefault();
                      const candidate = {
                        id: `c-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
                        issueId: issue().id,
                        author: (authorInputEl?.value ?? commentForm().author).trim() || "Ada",
                        body: (commentInputEl?.value ?? commentForm().body).trim(),
                        createdAt: new Date().toISOString(),
                      };
                      const tx = commentForm.submit(
                        comments,
                        candidate,
                        (valid) => req.writes.comments.insert(valid),
                        { reset: { body: "" } },
                      );
                      if (!tx) {
                        commentInputEl?.focus();
                        return;
                      }
                      if (commentInputEl) commentInputEl.value = "";
                    }),
                  ],
                  [
                    h.input([
                      h.Type("hidden"),
                      h.Name("projectId"),
                      h.Value(() => issue().projectId),
                    ]),
                    h.input([
                      h.Type("hidden"),
                      h.Name("issueId"),
                      h.Value(() => issue().id),
                    ]),
                    h.input([
                      h.Type("text"),
                      h.Class("input author-input"),
                      h.Placeholder("Author"),
                      h.ref((el) => {
                        authorInputEl = el as HTMLInputElement;
                      }),
                      ...commentForm.field("author"),
                    ]),
                    h.input([
                      h.Type("text"),
                      h.Class("comment-composer-input"),
                      h.Attr("data-comment-input", "true"),
                      h.Placeholder("Leave a comment… (press c)"),
                      h.ref((el) => {
                        commentInputEl = el as HTMLInputElement;
                      }),
                      ...commentForm.field("body"),
                    ]),
                    h.button(
                      [
                        h.Type("submit"),
                        h.Class("btn btn-primary btn-sm"),
                        h.Attr("data-add-comment", "true"),
                        h.Attr("aria-busy", () => (commentForm.pending() ? "true" : "false")),
                      ],
                      [() => (commentForm.pending() ? SpinnerIcon(12) : null), "Comment"],
                    ),
                  ],
                ),
                h.when(
                  () => Boolean(commentForm.errorMessage()),
                  () =>
                    h.div([h.Class("field-error"), h.Role("alert")], [
                      AlertCircleIcon(14),
                      h.text(() => commentForm.error("body") ?? commentForm.errorMessage() ?? ""),
                    ]),
                ),
              ]),
            ]),

            // Right Properties Rail
            h.aside([h.Class("properties-rail")], [
              h.h2([h.Class("section-title")], ["Properties"]),
              h.div([h.Class("prop-list")], [
                h.div([h.Class("prop-row")], [
                  h.span([h.Class("prop-label")], ["Status"]),
                  h.div([h.Class("prop-control")], [
                    StatusIcon(() => issue().status, 14),
                    h.select(
                      [
                        h.Class("select prop-select"),
                        h.Attr("aria-label", "Status"),
                        ...h.bindSelect(
                          () => issue().status,
                          (status: "backlog" | "in_progress" | "done") =>
                            editTx.track(
                              req.writes.issues.patch(issue().id, { status, done: status === "done" }),
                            ),
                        ),
                      ],
                      [
                        h.option([h.Value("backlog")], ["Backlog"]),
                        h.option([h.Value("in_progress")], ["In Progress"]),
                        h.option([h.Value("done")], ["Done"]),
                      ],
                    ),
                  ]),
                ]),
                h.div([h.Class("prop-row")], [
                  h.span([h.Class("prop-label")], ["Priority"]),
                  h.div([h.Class("prop-control")], [
                    PriorityIcon(() => issue().priority, 13),
                    h.select(
                      [
                        h.Class("select prop-select"),
                        h.Attr("aria-label", "Priority"),
                        ...h.bindSelect(
                          () => issue().priority,
                          (priority: "low" | "medium" | "high") =>
                            editTx.track(req.writes.issues.patch(issue().id, { priority })),
                        ),
                      ],
                      [
                        h.option([h.Value("low")], ["Low"]),
                        h.option([h.Value("medium")], ["Medium"]),
                        h.option([h.Value("high")], ["High"]),
                      ],
                    ),
                  ]),
                ]),
                h.div([h.Class("prop-row")], [
                  h.span([h.Class("prop-label")], ["Assignee"]),
                  h.div([h.Class("prop-control")], [
                    h.span([h.Class("avatar-circle avatar-sm")], [
                      h.text(() => initialsOf(issue().assignee)),
                    ]),
                    h.span([h.Class("prop-value")], [h.text(() => issue().assignee)]),
                  ]),
                ]),
                h.div([h.Class("prop-row")], [
                  h.span([h.Class("prop-label")], ["Sync"]),
                  h.div([h.Class("prop-control")], [
                    h.span([
                      h.Class(() => ({
                        "sync-dot": true,
                        waiting: res().waiting,
                      })),
                    ]),
                    h.span([h.Class("prop-value muted")], [
                      h.text(() => (res().waiting ? "Syncing" : "Confirmed")),
                    ]),
                  ]),
                ]),
                h.div([h.Class("prop-row")], [
                  h.span([h.Class("prop-label")], ["Issue ID"]),
                  h.span([h.Class("prop-value mono muted")], [h.text(() => issue().key)]),
                ]),
              ]),
            ]),
          ]),
        ],
      }),
    ]);
  },
);
