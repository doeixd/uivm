import { createSignal, untrack } from "solid-js";
import { defineSurface } from "@doeixd/uivm/client";
import { flush, h } from "@doeixd/uivm/dom";
import { comments, issues } from "../../shared/tables.js";
import { issueDetailView } from "../../shared/views.js";
import {
  ChevronLeftIcon,
  PriorityIcon,
  StatusIcon,
  TrashIcon,
} from "../icons.js";
import { RouterService } from "../router.js";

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
    services: { router: RouterService },
  },
  (req) => {
    const [commentBody, setCommentBody] = createSignal("");
    const [commentAuthor, setCommentAuthor] = createSignal("Ada");
    let commentInputEl: HTMLInputElement | undefined;
    let authorInputEl: HTMLInputElement | undefined;

    return h.div([h.Class("page page-wide")], [
      h.matchOne(req.views.detail, {
        onEmpty: () =>
          h.div([h.Class("empty-box")], [
            h.p([], ["Issue not found (it may have been deleted)."]),
            h.button(
              [
                h.Type("button"),
                h.Class("btn"),
                h.OnClick(() =>
                  req.services.router.navigate({
                    page: "issues",
                    projectId: req.services.router.current().projectId,
                    issueId: "",
                  }),
                ),
              ],
              [ChevronLeftIcon(14), h.span([], ["Back to Issues"])],
            ),
          ]),
        onSuccess: (issue, res) => [
          h.div([h.Class("breadcrumb")], [
            h.button(
              [
                h.Type("button"),
                h.Class("link-btn"),
                h.OnClick(() =>
                  req.services.router.navigate({
                    page: "issues",
                    projectId: issue().projectId,
                    issueId: "",
                  }),
                ),
              ],
              [ChevronLeftIcon(14), h.span([], ["Issues"])],
            ),
            h.span([h.Class("crumb-sep")], ["/"]),
            h.span([h.Class("issue-key")], [h.text(() => issue().key)]),
            h.span([h.Class("sync-tag breadcrumb-sync")], [
              h.span([
                h.Class(() => ({
                  "sync-dot": true,
                  waiting: res().waiting,
                })),
              ]),
              h.text(() => (res().waiting ? "syncing…" : "saved to SQLite")),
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
                  if (trimmed) req.writes.issues.patch(issue().id, { title: trimmed });
                }),
              ]),

              h.textarea([
                h.Class("detail-textarea detail-description"),
                h.Rows(5),
                h.Placeholder("Add a description…"),
                h.Value(() => issue().description),
                h.OnChange((description) =>
                  req.writes.issues.patch(issue().id, { description: String(description) }),
                ),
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
                    h.li([h.Class("empty-box")], ["No comments yet. Start the discussion."]),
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
                                h.OnClick(() => req.writes.comments.delete(cId)),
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
                    h.Class("comment-composer"),
                    h.OnSubmit((e) => {
                      e.preventDefault();
                      const body = (commentInputEl?.value ?? commentBody()).trim();
                      if (!body) {
                        commentInputEl?.focus();
                        return;
                      }
                      req.writes.comments.insert({
                        id: `c-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
                        issueId: issue().id,
                        author: (authorInputEl?.value ?? commentAuthor()).trim() || "Ada",
                        body,
                        createdAt: new Date().toISOString(),
                      });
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
                      h.Placeholder("Leave a comment…"),
                      h.ref((el) => {
                        commentInputEl = el as HTMLInputElement;
                      }),
                      h.bindInput(() => commentBody(), (v) => setCommentBody(v)),
                    ]),
                    h.button(
                      [
                        h.Type("submit"),
                        h.Class("btn btn-primary btn-sm"),
                        h.Attr("data-add-comment", "true"),
                      ],
                      ["Comment"],
                    ),
                  ],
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
                          req.writes.issues.patch(issue().id, {
                            status: next,
                            done: next === "done",
                          });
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
                          req.writes.issues.patch(issue().id, {
                            priority: String(priority) as "low" | "medium" | "high",
                          });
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
                    h.span([h.Class("avatar-circle")], [
                      h.text(() => initialsOf(issue().assignee)),
                    ]),
                    h.input([
                      h.Type("text"),
                      h.Class("input prop-input"),
                      h.Attr("aria-label", "Assignee"),
                      h.Value(() => issue().assignee),
                      h.OnChange((assignee) =>
                        req.writes.issues.patch(issue().id, { assignee: String(assignee) }),
                      ),
                    ]),
                  ]),
                ]),
                h.div([h.Class("prop-row")], [
                  h.span([h.Class("prop-label")], ["Sync"]),
                  h.div([h.Class("prop-control")], [
                    h.span([h.Class("sync-tag")], [
                      h.span([
                        h.Class(() => ({
                          "sync-dot": true,
                          waiting: res().waiting,
                        })),
                      ]),
                      h.text(() => (res().waiting ? "Syncing…" : "Synced")),
                    ]),
                  ]),
                ]),
                h.div([h.Class("prop-row")], [
                  h.span([h.Class("prop-label")], ["Issue ID"]),
                  h.div([h.Class("prop-control")], [
                    h.span([h.Class("prop-value-mono")], [h.text(() => issue().id)]),
                  ]),
                ]),
              ]),
            ]),
          ]),
        ],
      }),
    ]);
  },
);
