import { createSignal, onCleanup, untrack } from "solid-js";
import { AsyncResult } from "@doeixd/uivm/core";
import { defineSurface } from "@doeixd/uivm/client";
import { flush, h } from "@doeixd/uivm/dom";
import { comments, filters, issues, route } from "../../shared/tables.js";
import { activeProjectView, projectIssuesView } from "../../shared/views.js";
import { RouterService } from "../router.js";

const NEXT_STATUS = {
  backlog: "in_progress",
  in_progress: "done",
  done: "backlog",
} as const;

export const IssuesPage = defineSurface(
  {
    views: {
      project: activeProjectView,
      issues: projectIssuesView,
    },
    writes: { issues, comments },
    state: { filters, route },
    services: { router: RouterService },
  },
  (req) => {
    const [draftTitle, setDraftTitle] = createSignal("");
    const [draftPriority, setDraftPriority] = createSignal<"low" | "medium" | "high">("medium");
    const [filterState, setFilterState] = createSignal(req.state.filters.get());

    onCleanup(
      req.state.filters.subscribe((next) => {
        setFilterState({ ...next });
        flush();
      }),
    );

    const matchesFilters = (row: { status: string; priority: string; title: string; key: string }) => {
      const f = filterState();
      if (f.status !== "all" && row.status !== f.status) return false;
      if (f.priority !== "all" && row.priority !== f.priority) return false;
      if (f.search.trim()) {
        const q = f.search.trim().toLowerCase();
        if (!row.title.toLowerCase().includes(q) && !row.key.toLowerCase().includes(q)) {
          return false;
        }
      }
      return true;
    };

    const makeIssuePayload = (title: string) => {
      const projectId = req.state.route.get().projectId;
      const prefix = projectId.replace(/^p-/, "").slice(0, 4).toUpperCase() || "ISS";
      const num = 100 + Math.floor(Math.random() * 900);
      return {
        id: `i-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
        projectId,
        key: `${prefix}-${num}`,
        title,
        description: "Created live from Pulse full-stack template.",
        status: "backlog" as const,
        priority: draftPriority(),
        assignee: "Ada",
        done: false,
        createdAt: new Date().toISOString(),
      };
    };

    const handleCreate = (withWelcomeComment: boolean) => {
      const title = draftTitle().trim();
      if (!title) return;
      const newIssue = makeIssuePayload(title);
      if (withWelcomeComment) {
        // Multi-table atomic tx.batch: inserts issue + welcome comment under 1 server LSN!
        req.tx.batch((tx) => {
          tx.insert(issues, newIssue);
          tx.insert(comments, {
            id: `c-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
            issueId: newIssue.id,
            author: "Pulse Bot",
            body: "Issue created atomically with initial comment via `tx.batch` (1 LSN).",
            createdAt: new Date().toISOString(),
          });
        });
      } else {
        req.writes.issues.insert(newIssue);
      }
      setDraftTitle("");
      flush();
    };

    return h.div([h.Class("page")], [
      // Inline create bar
      h.form(
        [
          h.Class("create-bar"),
          h.OnSubmit((e) => {
            e.preventDefault();
            handleCreate(false);
          }),
        ],
        [
          h.input([
            h.Type("text"),
            h.Class("input grow"),
            h.Attr("data-new-issue-input", "true"),
            h.Placeholder("Add an issue to this project…"),
            h.bindInput(() => draftTitle(), (v) => setDraftTitle(v)),
          ]),
          h.select(
            [
              h.Class("select"),
              h.Value(() => draftPriority()),
              h.OnChange((v) => {
                setDraftPriority(String(v) as "low" | "medium" | "high");
                flush();
              }),
            ],
            [
              h.option([h.Value("low")], ["Low"]),
              h.option([h.Value("medium")], ["Medium"]),
              h.option([h.Value("high")], ["High"]),
            ],
          ),
          h.button(
            [h.Type("submit"), h.Class("btn btn-primary"), h.Attr("data-create-issue", "true")],
            ["Add Issue"],
          ),
          h.button(
            [
              h.Type("button"),
              h.Class("btn"),
              h.Attr("data-create-batch", "true"),
              h.Title("Atomically insert issue + initial comment under 1 LSN"),
              h.OnClick(() => handleCreate(true)),
            ],
            ["+ Batch w/ Note"],
          ),
        ],
      ),

      // Reactive localSingleton filter bar
      h.div([h.Class("filter-bar")], [
        h.div([h.Class("pill-group")], [
          ...(["all", "backlog", "in_progress", "done"] as const).map((status) =>
            h.button(
              [
                h.Type("button"),
                h.Class(() => ({ pill: true, active: filterState().status === status })),
                h.OnClick(() => req.state.filters.set({ status })),
              ],
              [status === "in_progress" ? "In Progress" : status[0]!.toUpperCase() + status.slice(1)],
            ),
          ),
        ]),
        h.input([
          h.Type("search"),
          h.Class("input search-input"),
          h.Placeholder("Filter by key or title…"),
          h.bindInput(
            () => filterState().search,
            (search) => req.state.filters.set({ search }),
          ),
        ]),
      ]),

      // Issues list (column-granular Solid 2.0 projection store per row)
      h.list(req.views.issues, {
        tag: "ul",
        attrs: h.Class("issue-list"),
        empty: () => h.li([h.Class("empty-box")], ["No issues in this project yet."]),
        render: (entry, id) =>
          h.li(
            [
              h.Attr("data-issue-row", id),
              h.Class(() => {
                const e = entry();
                const visible = !AsyncResult.isSuccess(e) || matchesFilters(e.value);
                return {
                  "issue-row": true,
                  done: AsyncResult.isSuccess(e) && e.value.done,
                  waiting: e.waiting,
                  hidden: !visible,
                };
              }),
            ],
            [
              h.matchEntry(entry, {
                onInitial: () => h.span([h.Class("muted")], ["Loading issue…"]),
                onFailure: (cause, res) =>
                  h.div([h.Class("issue-error")], [
                    h.matchError(cause, {
                      IvmAuthError: (e) =>
                        h.span([h.Class("err-badge")], [`RBAC Denied: ${e.message} (rolled back)`]),
                      IvmValidationError: (e) =>
                        h.span([h.Class("err-badge")], [`Validation: ${e.message}`]),
                      _: (e) => h.span([h.Class("err-badge")], [String(e)]),
                    }),
                    h.span([h.Class("muted")], [
                      h.text(() => {
                        const prev = AsyncResult.value(res());
                        return prev._tag === "Some" ? ` — kept "${prev.value.title}"` : "";
                      }),
                    ]),
                  ]),
                onSuccess: (issue, res) => {
                  const [commentCount, setCommentCount] = createSignal(
                    untrack(() => issue().comments.keys().length),
                  );
                  const childStream = untrack(() => issue().comments);
                  onCleanup(
                    childStream.subscribe(() => {
                      setCommentCount(childStream.keys().length);
                      flush();
                    }),
                  );

                  return [
                    h.input([
                      h.bindCheckbox(
                        () => issue().done,
                        (done) =>
                          req.writes.issues.patch(id, {
                            done,
                            status: done ? "done" : "in_progress",
                          }),
                      ),
                    ]),
                    h.span([h.Class("issue-key")], [h.text(() => issue().key)]),
                    h.button(
                      [
                        h.Type("button"),
                        h.Class("issue-title-link"),
                        h.Attr("data-open-issue", id),
                        h.OnMouseEnter(() => req.services.router.preloadIssue(id)),
                        h.OnClick(() =>
                          req.services.router.navigate({
                            page: "issueDetail",
                            projectId: issue().projectId,
                            issueId: id,
                          }),
                        ),
                      ],
                      [h.text(() => issue().title)],
                    ),
                    h.button(
                      [
                        h.Type("button"),
                        h.Class(() => `status-chip status-${issue().status}`),
                        h.OnClick(() => {
                          const next = NEXT_STATUS[issue().status];
                          req.writes.issues.patch(id, {
                            status: next,
                            done: next === "done",
                          });
                        }),
                      ],
                      [h.text(() => issue().status.replace("_", " "))],
                    ),
                    h.span(
                      [h.Class(() => `prio-chip prio-${issue().priority}`)],
                      [h.text(() => issue().priority)],
                    ),
                    h.span([h.Class("comment-pill")], [
                      h.text(() => `💬 ${commentCount()}`),
                    ]),
                    h.span([h.Class("sync-tag")], [
                      h.text(() => (res().waiting ? "saving…" : "synced")),
                    ]),
                    h.button(
                      [
                        h.Type("button"),
                        h.Class("btn-icon danger"),
                        h.Attr("data-delete-issue", id),
                        h.Title("Delete issue (denied when role=member)"),
                        h.OnClick(() => req.writes.issues.delete(id)),
                      ],
                      ["✕"],
                    ),
                  ];
                },
              }),
            ],
          ),
      }),
    ]);
  },
);
