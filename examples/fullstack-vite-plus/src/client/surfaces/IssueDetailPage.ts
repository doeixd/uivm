import { createSignal, untrack } from "solid-js";
import { AsyncResult } from "@doeixd/uivm/core";
import { defineSurface, validateTableRow } from "@doeixd/uivm/client";
import { createTxState, flush, h } from "@doeixd/uivm/dom";
import { comments, issues } from "../../shared/tables.js";
import { bindHotkeys } from "../hotkeys.js";
import { issueDetailView } from "../../shared/views.js";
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
import { FeedbackService, RouterService } from "../router.js";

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
    views: { detail: issueDetailView },
    writes: { issues, comments },
    services: {
      router: RouterService,
      feedback: FeedbackService,
    },
  },
  (req) => {
    const [commentBody, setCommentBody] = createSignal("");
    const [commentAuthor, setCommentAuthor] = createSignal("Ada");
    let commentInputEl: HTMLInputElement | undefined;
    let authorInputEl: HTMLInputElement | undefined;

    const commentTx = createTxState({
      onSuccess: () => req.services.feedback.setPendingDelta(-1),
      onError: (_err, message) => {
        req.services.feedback.setPendingDelta(-1);
        req.services.feedback.notify("error", message);
      },
    });

    const editTx = createTxState({
      onSuccess: () => req.services.feedback.setPendingDelta(-1),
      onError: (_err, message) => {
        req.services.feedback.setPendingDelta(-1);
        req.services.feedback.notify("error", message);
      },
    });

    const goBack = () =>
      req.services.router.navigate({
        page: "issues",
        projectId: req.services.router.current().projectId,
        issueId: "",
      });

    const activeIssue = () => {
      const entry = req.views.detail.one.get();
      return entry && AsyncResult.isSuccess(entry) ? entry.value : undefined;
    };

    bindHotkeys({
      u: () => goBack(),
      h: () => goBack(),
      c: () => commentInputEl?.focus(),
      x: () => {
        const cur = activeIssue();
        if (!cur) return;
        const done = !cur.done;
        req.services.feedback.setPendingDelta(1);
        editTx.track(
          req.writes.issues.patch(cur.id, {
            done,
            status: done ? "done" : "in_progress",
          }),
        );
      },
      s: () => {
        const cur = activeIssue();
        if (!cur) return;
        const next = NEXT_STATUS[cur.status];
        req.services.feedback.setPendingDelta(1);
        editTx.track(
          req.writes.issues.patch(cur.id, {
            status: next,
            done: next === "done",
          }),
        );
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
              [
                h.Type("button"),
                h.Class("btn btn-sm"),
                h.OnClick(() => goBack()),
              ],
              [ChevronLeftIcon(13), h.span([], ["Back to Issues"]), h.span([h.Class("kbd")], ["u"])],
            ),
          }),
        onSuccess: (issue, res) => [
          h.div([h.Class("breadcrumb")], [
            h.button(
              [
                h.Type("button"),
                h.Class("link-btn"),
                h.OnClick(() => goBack()),
              ],
              [ChevronLeftIcon(14), h.span([], ["Issues"]), h.span([h.Class("kbd")], ["u"])],
            ),
            h.span([h.Class("crumb-sep")], ["/"]),
            h.span([h.Class("issue-key")], [h.text(() => issue().key)]),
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

          // Linear-style 2-column split layout (main editor + discussion | properties rail)
          h.div([h.Class("detail-split")], [
            // Main column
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
                  req.services.feedback.setPendingDelta(1);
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
                h.OnChange((description) => {
                  req.services.feedback.setPendingDelta(1);
                  editTx.track(
                    req.writes.issues.patch(issue().id, { description: String(description) }),
                  );
                }),
              ]),

              h.div([h.Class("detail-divider")]),

              // Nested live comments thread from IssueDetailFragment.comments
              h.div([h.Class("comments-section")], [
                h.div([h.Class("section-header")], [
                  h.h2([h.Class("section-title")], ["Discussion"]),
                ]),
                h.list(untrack(() => issue().comments), {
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
                                h.OnClick(() => {
                                  req.services.feedback.setPendingDelta(1);
                                  commentTx.track(req.writes.comments.delete(cId));
                                }),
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
                    h.Class(() => ({
                      "comment-composer": true,
                      "has-error": Boolean(commentTx.errorMessage()),
                    })),
                    h.OnSubmit((e) => {
                      e.preventDefault();
                      const body = (commentInputEl?.value ?? commentBody()).trim();
                      const candidate = {
                        id: `c-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
                        issueId: issue().id,
                        author: (authorInputEl?.value ?? commentAuthor()).trim() || "Ada",
                        body,
                        createdAt: new Date().toISOString(),
                      };
                      const check = validateTableRow(comments, candidate);
                      if (!check.ok) {
                        commentTx.setValidationIssues(check.issues, check.message);
                        commentInputEl?.focus();
                        return;
                      }
                      commentTx.clear();
                      req.services.feedback.setPendingDelta(1);
                      commentTx.track(req.writes.comments.insert(candidate));
                      if (commentInputEl) commentInputEl.value = "";
                      setCommentBody("");
                      flush();
                    }),
                  ],
                  [
                    h.input([
                      h.Type("text"),
                      h.Class("input author-input"),
                      h.Placeholder("Author"),
                      h.ref((el) => {
                        authorInputEl = el as HTMLInputElement;
                      }),
                      h.bindInput(() => commentAuthor(), (v) => setCommentAuthor(v)),
                    ]),
                    h.input([
                      h.Type("text"),
                      h.Class("comment-composer-input"),
                      h.Attr("data-comment-input", "true"),
                      h.Placeholder("Leave a comment… (press c)"),
                      h.ref((el) => {
                        commentInputEl = el as HTMLInputElement;
                      }),
                      h.bindInput(
                        () => commentBody(),
                        (v) => {
                          setCommentBody(v);
                          if (commentTx.errorMessage()) commentTx.clear();
                        },
                      ),
                    ]),
                    h.button(
                      [
                        h.Type("submit"),
                        h.Class("btn btn-primary btn-sm"),
                        h.Attr("data-add-comment", "true"),
                        h.Attr("aria-busy", () => (commentTx.pending() ? "true" : "false")),
                      ],
                      [
                        () => (commentTx.pending() ? SpinnerIcon(12) : null),
                        "Comment",
                      ],
                    ),
                  ],
                ),
                h.when(
                  () => Boolean(commentTx.errorMessage()),
                  () =>
                    h.div([h.Class("field-error"), h.Role("alert")], [
                      AlertCircleIcon(14),
                      h.text(() => commentTx.fieldError("body") ?? commentTx.errorMessage() ?? ""),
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
                        h.Value(() => issue().status),
                        h.OnChange((status) => {
                          const next = String(status) as "backlog" | "in_progress" | "done";
                          req.services.feedback.setPendingDelta(1);
                          editTx.track(
                            req.writes.issues.patch(issue().id, {
                              status: next,
                              done: next === "done",
                            }),
                          );
                        }),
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
                        h.Value(() => issue().priority),
                        h.OnChange((priority) => {
                          req.services.feedback.setPendingDelta(1);
                          editTx.track(
                            req.writes.issues.patch(issue().id, {
                              priority: String(priority) as "low" | "medium" | "high",
                            }),
                          );
                        }),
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
