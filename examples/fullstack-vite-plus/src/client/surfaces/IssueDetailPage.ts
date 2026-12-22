import { createSignal, untrack } from "solid-js";
import { defineSurface } from "@doeixd/uivm/client";
import { flush, h } from "@doeixd/uivm/dom";
import { comments, issues } from "../../shared/tables.js";
import { issueDetailView } from "../../shared/views.js";
import { RouterService } from "../router.js";

export const IssueDetailPage = defineSurface(
  {
    views: { detail: issueDetailView },
    writes: { issues, comments },
    services: { router: RouterService },
  },
  (req) => {
    const [commentBody, setCommentBody] = createSignal("");
    const [commentAuthor, setCommentAuthor] = createSignal("Ada");

    return h.div([h.Class("page")], [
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
              ["← Back to Issues"],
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
              ["← Back to Issues"],
            ),
            h.span([h.Class("issue-key")], [h.text(() => issue().key)]),
            h.span([h.Class("sync-tag")], [
              h.text(() => (res().waiting ? "syncing…" : "saved to SQLite")),
            ]),
          ]),

          h.div([h.Class("detail-card")], [
            h.input([
              h.Type("text"),
              h.Class("detail-title-input"),
              h.Attr("data-detail-title", "true"),
              h.Value(() => issue().title),
              h.OnChange((title) => {
                const trimmed = String(title).trim();
                if (trimmed) req.writes.issues.patch(issue().id, { title: trimmed });
              }),
            ]),
            h.div([h.Class("detail-meta")], [
              h.label([h.Class("meta-field")], [
                h.span([], ["Status"]),
                h.select(
                  [
                    h.Class("select"),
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
              h.label([h.Class("meta-field")], [
                h.span([], ["Priority"]),
                h.select(
                  [
                    h.Class("select"),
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
              h.label([h.Class("meta-field")], [
                h.span([], ["Assignee"]),
                h.input([
                  h.Type("text"),
                  h.Class("input"),
                  h.Value(() => issue().assignee),
                  h.OnChange((assignee) =>
                    req.writes.issues.patch(issue().id, { assignee: String(assignee) }),
                  ),
                ]),
              ]),
            ]),
            h.textarea([
              h.Class("detail-textarea"),
              h.Rows(4),
              h.Value(() => issue().description),
              h.OnChange((description) =>
                req.writes.issues.patch(issue().id, { description: String(description) }),
              ),
            ]),
          ]),

          // Nested live comments thread from IssueDetailFragment.comments
          h.div([h.Class("comments-section")], [
            h.h2([h.Class("section-title")], ["Discussion"]),
            h.list(untrack(() => issue().comments), {
              tag: "ul",
              attrs: h.Class("comment-list"),
              empty: () => h.li([h.Class("empty-box")], ["No comments yet. Start the discussion!"]),
              render: (cEntry, cId) =>
                h.li([h.Class("comment-card"), h.Attr("data-comment-id", cId)], [
                  h.matchEntry(cEntry, {
                    onSuccess: (c, cRes) => [
                      h.div([h.Class("comment-header")], [
                        h.strong([], [h.text(() => c().author)]),
                        h.span([h.Class("muted")], [
                          h.text(() => (cRes().waiting ? "sending…" : c().createdAt.slice(0, 10))),
                        ]),
                        h.button(
                          [
                            h.Type("button"),
                            h.Class("btn-icon danger"),
                            h.OnClick(() => req.writes.comments.delete(cId)),
                          ],
                          ["✕"],
                        ),
                      ]),
                      h.p([h.Class("comment-body")], [h.text(() => c().body)]),
                    ],
                  }),
                ]),
            }),
            h.form(
              [
                h.Class("comment-form"),
                h.OnSubmit((e) => {
                  e.preventDefault();
                  const body = commentBody().trim();
                  if (!body) return;
                  req.writes.comments.insert({
                    id: `c-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
                    issueId: issue().id,
                    author: commentAuthor().trim() || "Ada",
                    body,
                    createdAt: new Date().toISOString(),
                  });
                  setCommentBody("");
                  flush();
                }),
              ],
              [
                h.input([
                  h.Type("text"),
                  h.Class("input author-input"),
                  h.Placeholder("Author"),
                  h.bindInput(() => commentAuthor(), (v) => setCommentAuthor(v)),
                ]),
                h.input([
                  h.Type("text"),
                  h.Class("input grow"),
                  h.Attr("data-comment-input", "true"),
                  h.Placeholder("Write a comment…"),
                  h.bindInput(() => commentBody(), (v) => setCommentBody(v)),
                ]),
                h.button(
                  [h.Type("submit"), h.Class("btn btn-primary"), h.Attr("data-add-comment", "true")],
                  ["Comment"],
                ),
              ],
            ),
          ]),
        ],
      }),
    ]);
  },
);
