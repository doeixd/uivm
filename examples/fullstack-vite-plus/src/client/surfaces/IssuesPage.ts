import { AsyncResult } from "@doeixd/uivm/core";
import { defineSurface } from "@doeixd/uivm/client";
import { createDraft, createTxState, h, useHead } from "@doeixd/uivm/dom";
import { routerLink } from "@doeixd/uivm/router";
import { comments, filters, issueDraft, issues, ui } from "../../shared/tables.js";
import { bindHotkeys } from "../hotkeys.js";
import { activeProjectView, filteredIssuesView } from "../../shared/views.js";
import {
  AlertCircleIcon,
  CommentIcon,
  IssuesIcon,
  PlusIcon,
  PriorityIcon,
  SearchIcon,
  ShieldAlertIcon,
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

const STATUS_LABEL = {
  backlog: "Backlog",
  in_progress: "In Progress",
  done: "Done",
} as const;

export const IssuesPage = defineSurface(
  {
    views: {
      project: activeProjectView,
      issues: filteredIssuesView,
    },
    writes: { issues, comments },
    state: { filters, ui, issueDraft },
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

    const getFocusedRow = () => {
      const id = (req.state.ui().focusedIssueId || null) ?? req.views.issues.rows.keys()[0] ?? null;
      if (!id) return undefined;
      const row = req.views.issues.value(id);
      return row ? { id, row } : undefined;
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
      o: () => {
        const focused = getFocusedRow();
        if (focused) {
          req.services.router.navigate("issueDetail", {
            projectId: focused.row.projectId,
            issueId: focused.id,
          });
        }
      },
      Enter: () => {
        const focused = getFocusedRow();
        if (focused) {
          req.services.router.navigate("issueDetail", {
            projectId: focused.row.projectId,
            issueId: focused.id,
          });
        }
      },
      x: () => {
        const focused = getFocusedRow();
        if (!focused) return;
        const done = !focused.row.done;
        rowTx.track(
          req.writes.issues.patch(focused.id, { done, status: done ? "done" : "in_progress" }),
        );
      },
      s: () => {
        const focused = getFocusedRow();
        if (!focused) return;
        const next = NEXT_STATUS[focused.row.status];
        rowTx.track(req.writes.issues.patch(focused.id, { status: next, done: next === "done" }));
      },
      d: () => {
        const focused = getFocusedRow();
        if (focused) rowTx.track(req.writes.issues.delete(focused.id));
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
      const title = (titleInputEl?.value ?? draft().title).trim();
      if (!title) {
        draft.setValidationIssues(
          [{ path: "title", message: "Enter an issue title (at least 3 characters)." }],
          "Enter an issue title (at least 3 characters).",
        );
        pulseAttention();
        return;
      }

      const projectId = req.services.router.params().projectId || "p-core";
      const prefix = projectId.replace(/^p-/, "").slice(0, 4).toUpperCase() || "ISS";
      const candidate = {
        id: `i-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
        projectId,
        key: `${prefix}-${100 + Math.floor(Math.random() * 900)}`,
        title,
        description: "Created live from Pulse full-stack template.",
        status: "backlog" as const,
        priority: draft().priority,
        assignee: "Ada",
        done: false,
        createdAt: new Date().toISOString(),
      };

      const tx = draft.submit(
        issues,
        candidate,
        (newIssue) => {
          const f = req.state.filters();
          if (
            (f.status !== "all" && f.status !== "backlog") ||
            (f.priority !== "all" && f.priority !== newIssue.priority) ||
            (f.search.trim() !== "" && !title.toLowerCase().includes(f.search.trim().toLowerCase()))
          ) {
            req.state.filters.set({ status: "all", priority: "all", search: "" });
          }
          if (withWelcomeComment) {
            return req.tx.batch((b) => {
              b.insert(issues, newIssue);
              b.insert(comments, {
                id: `c-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
                issueId: newIssue.id,
                author: "Pulse Bot",
                body: "Issue created atomically with initial comment via `tx.batch` (1 LSN).",
                createdAt: new Date().toISOString(),
              });
            });
          }
          return req.writes.issues.insert(newIssue);
        },
        {
          label: withWelcomeComment
            ? `Created ${candidate.key} + welcome note`
            : `Created ${candidate.key}`,
          reset: { title: "" },
        },
      );
      if (!tx) {
        pulseAttention();
        return;
      }
      if (titleInputEl) titleInputEl.value = "";
    };

    return h.div([h.Class("page")], [
      // Compact page heading with live project name & unfiltered count via `req.views.issues.parent.count()`!
      h.div([h.Class("issues-page-head")], [
        h.matchOne(req.views.project, {
          onEmpty: () => h.h1([], ["Issues"]),
          onSuccess: (p) =>
            h.div([h.Class("issues-page-title-group")], [
              h.h1([], [h.text(() => p().name)]),
              h.span([h.Class("issues-count-badge")], [
                h.text(() => {
                  const total = req.views.issues.parent.count();
                  return `${total} ${total === 1 ? "issue" : "issues"}`;
                }),
              ]),
            ]),
        }),
      ]),

      // Grouped create + filter toolbar
      h.div([h.Class("issues-toolbar")], [
        h.form(
          [
            ...draft.formAttrs("/api/uivm/form/issue", () => handleCreate(false)),
            h.Class(() => ({
              "create-bar": true,
              "has-error": Boolean(draft.errorMessage()),
            })),
            h.ref((el) => {
              formEl = el as HTMLFormElement;
            }),
          ],
          [
            h.input([
              h.Type("hidden"),
              h.Name("projectId"),
              h.Value(() => req.services.router.params().projectId || "p-core"),
            ]),
            h.span([h.Class("create-bar-icon")], [PlusIcon(14)]),
            h.input([
              h.Type("text"),
              h.Class("create-bar-input"),
              h.Attr("data-new-issue-input", "true"),
              h.Placeholder("New issue title…"),
              h.ref((el) => {
                titleInputEl = el as HTMLInputElement;
              }),
              ...draft.field("title"),
            ]),
            h.span([h.Class("create-bar-divider")]),
            h.select(
              [
                h.Class("select create-bar-select"),
                h.Attr("aria-label", "Priority"),
                ...draft.select("priority"),
              ],
              [
                h.option([h.Value("low")], ["Low"]),
                h.option([h.Value("medium")], ["Medium"]),
                h.option([h.Value("high")], ["High"]),
              ],
            ),
            h.button(
              [
                h.Type("button"),
                h.Class("btn btn-sm"),
                h.Attr("data-create-batch", "true"),
                h.Attr("aria-busy", () => (draft.pending() ? "true" : "false")),
                h.Title("Atomically insert issue + initial comment under 1 LSN"),
                h.OnClick(() => handleCreate(true)),
              ],
              ["Batch w/ Note"],
            ),
            h.button(
              [
                h.Type("submit"),
                h.Class("btn btn-primary btn-sm"),
                h.Attr("data-create-issue", "true"),
                h.Attr("aria-busy", () => (draft.pending() ? "true" : "false")),
              ],
              [
                () => (draft.pending() ? SpinnerIcon(12) : null),
                h.span([], [h.text(() => (draft.pending() ? "Adding…" : "Add Issue"))]),
              ],
            ),
          ],
        ),

        h.when(
          () => Boolean(draft.errorMessage()),
          () =>
            h.div([h.Class("field-error"), h.Role("alert"), h.Attr("data-validation-error", "true")], [
              AlertCircleIcon(14),
              h.span([], [h.text(() => draft.error("title") ?? draft.errorMessage() ?? "")]),
            ]),
        ),

        // Segmented status filter bar (progressive <a href> works even with JS disabled!)
        h.div([h.Class("filter-bar")], [
          h.div(
            [h.Class("segmented"), h.Role("tablist")],
            (["all", "backlog", "in_progress", "done"] as const).map((status) => {
              const pid = req.services.router.params().projectId || "p-core";
              const filterHref =
                status === "all"
                  ? `/projects/${encodeURIComponent(pid)}/issues`
                  : `/projects/${encodeURIComponent(pid)}/issues?status=${status}`;
              return h.a(
                [
                  h.Href(filterHref),
                  h.Class(() => ({ "seg-btn": true, active: req.state.filters().status === status })),
                  h.OnClick((e) => {
                    e.preventDefault();
                    req.state.filters.set({ status });
                  }),
                ],
                [status === "in_progress" ? "In Progress" : status[0]!.toUpperCase() + status.slice(1)],
              );
            }),
          ),
          h.div([h.Class("search-wrap")], [
            h.span([h.Class("search-icon")], [SearchIcon(13)]),
            h.input([
              h.Type("search"),
              h.Class("input search-input"),
              h.Placeholder("Filter issues…"),
              h.ref((el) => {
                searchInputEl = el as HTMLInputElement;
              }),
              h.bindInput(
                () => req.state.filters().search,
                (search) => req.state.filters.set({ search }),
              ),
            ]),
          ]),
        ]),
      ]),

      // Linear-style continuous hairline issues list driven directly by client-derived `filteredIssuesView`!
      h.list(req.views.issues, {
        tag: "ul",
        attrs: [
          h.Class(() => ({
            "issue-list": true,
            hidden: req.views.issues.parent.count() > 0 && req.views.issues.count() === 0,
          })),
          h.ref((el) => {
            listEl = el as HTMLUListElement;
          }),
        ],
        loading: () => h.li([h.Class("empty-box")], ["Loading issues…"]),
        empty: () =>
          req.views.issues.parent.count() === 0
            ? h.li(
                [],
                [
                  EmptyState({
                    icon: IssuesIcon(16),
                    title: "No issues in this project yet",
                    description:
                      "Capture bugs, tasks, or specs above — every write syncs live to SQLite.",
                    inList: true,
                    testId: "issues-empty",
                    action: h.button(
                      [
                        h.Type("button"),
                        h.Class("btn btn-primary btn-sm"),
                        h.OnClick(() => titleInputEl?.focus()),
                      ],
                      [PlusIcon(12), h.span([], ["Create first issue"]), h.span([h.Class("kbd")], ["c"])],
                    ),
                  }),
                ],
              )
            : null,
        render: (entry, id) =>
          h.li(
            [
              h.Attr("data-issue-row", id),
              h.Attr("data-kb-focused", () => (req.state.ui().focusedIssueId === id ? "true" : "false")),
              h.OnMouseEnter(() => {
                if (req.state.ui().focusedIssueId !== id) req.state.ui.set({ focusedIssueId: id });
                req.services.router.prefetch("issueDetail", {
                  projectId: req.services.router.params().projectId || "p-core",
                  issueId: id,
                });
              }),
              h.OnClick((e) => {
                const me = e as MouseEvent;
                if (me.defaultPrevented || me.button !== 0) return;
                const target = me.target as Element | null;
                if (target?.closest("a, button, input, select, textarea, label")) return;
                if (typeof window !== "undefined" && window.getSelection?.()?.toString()) return;
                const cur = entry();
                if (!AsyncResult.isSuccess(cur)) return;
                const projectId = cur.value.projectId;
                if (me.metaKey || me.ctrlKey) {
                  window.open(
                    req.services.router.href("issueDetail", { projectId, issueId: id }),
                    "_blank",
                    "noopener",
                  );
                  return;
                }
                req.state.ui.set({ focusedIssueId: id });
                req.services.router.navigate("issueDetail", { projectId, issueId: id });
              }),
              h.Class(() => {
                const e = entry();
                return {
                  "issue-row": true,
                  "kb-focus": req.state.ui().focusedIssueId === id,
                  done: AsyncResult.isSuccess(e) && e.value.done,
                  waiting: e.waiting,
                };
              }),
            ],
            [
              h.matchEntry(entry, {
                onInitial: () => h.span([h.Class("subtle")], ["Loading issue…"]),
                onFailure: (cause, res) =>
                  h.div([h.Class("issue-error")], [
                    ShieldAlertIcon(14),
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
                onSuccess: (issue, res) => [
                  h.input([
                    h.Class("issue-checkbox"),
                    h.Attr("aria-label", "Toggle done"),
                    h.bindCheckbox(() => issue().done, (done) =>
                      rowTx.track(
                        req.writes.issues.patch(id, { done, status: done ? "done" : "in_progress" }),
                      ),
                    ),
                  ]),
                  h.span(
                    [h.Class("prio-cell"), h.Title(() => `Priority: ${issue().priority}`)],
                    [PriorityIcon(() => issue().priority, 13)],
                  ),
                  h.span([h.Class("issue-key")], [h.text(() => issue().key)]),
                  h.button(
                    [
                      h.Type("button"),
                      h.Class("status-btn"),
                      h.Title(() => `Status: ${STATUS_LABEL[issue().status]} (click or press s)`),
                      h.OnClick(() => {
                        const next = NEXT_STATUS[issue().status];
                        rowTx.track(
                          req.writes.issues.patch(id, { status: next, done: next === "done" }),
                        );
                      }),
                    ],
                    [StatusIcon(() => issue().status, 14)],
                  ),
                  h.a(
                    [
                      h.Class("issue-title-link"),
                      h.Attr("data-open-issue", id),
                      ...routerLink(req.services.router, "issueDetail", {
                        projectId: req.services.router.params().projectId || "p-core",
                        issueId: id,
                      }),
                    ],
                    [h.text(() => issue().title)],
                  ),
                  h.div([h.Class("issue-meta-right")], [
                    h.span(
                      [h.Class("comment-pill"), h.Title("Comments")],
                      [
                        CommentIcon(12),
                        h.span([h.Attr("data-comment-count", "true")], [
                          h.text(() => issue().comments.keys().length),
                        ]),
                      ],
                    ),
                    h.span(
                      [
                        h.Class(() => ({
                          "sync-tag": true,
                          "sync-tag-waiting": res().waiting,
                        })),
                      ],
                      [
                        () => (res().waiting ? SpinnerIcon(11) : null),
                        h.text(() => (res().waiting ? "saving…" : "synced")),
                      ],
                    ),
                    h.button(
                      [
                        h.Type("button"),
                        h.Class("btn-icon danger issue-delete-btn"),
                        h.Attr("data-delete-issue", id),
                        h.Attr("aria-label", "Delete issue"),
                        h.Title("Delete issue (shortcut: d — denied when role=member)"),
                        h.OnClick(() => rowTx.track(req.writes.issues.delete(id))),
                      ],
                      [TrashIcon(13)],
                    ),
                  ]),
                ],
              }),
            ],
          ),
      }),

      // Filtered-to-zero empty state
      h.when(
        () => req.views.issues.parent.count() > 0 && req.views.issues.count() === 0,
        () =>
          EmptyState({
            icon: SearchIcon(16),
            title: "No matching issues",
            description: "No issues match your current status or search filter.",
            compact: true,
            testId: "issues-filtered-empty",
            action: h.button(
              [
                h.Type("button"),
                h.Class("btn btn-sm"),
                h.Attr("data-clear-filters", "true"),
                h.OnClick(() => req.state.filters.set({ status: "all", priority: "all", search: "" })),
              ],
              ["Clear filters"],
            ),
          }),
      ),

      // Subtle Vim / keyboard discoverability footer
      h.div([h.Class("kb-hint-bar")], [
        h.span([h.Class("kb-hint-item")], [h.span([h.Class("kbd")], ["j/k"]), "move"]),
        h.span([h.Class("kb-hint-item")], [h.span([h.Class("kbd")], ["o"]), "open"]),
        h.span([h.Class("kb-hint-item")], [h.span([h.Class("kbd")], ["x"]), "done"]),
        h.span([h.Class("kb-hint-item")], [h.span([h.Class("kbd")], ["s"]), "status"]),
        h.span([h.Class("kb-hint-item")], [h.span([h.Class("kbd")], ["d"]), "delete"]),
        h.span([h.Class("kb-hint-item")], [h.span([h.Class("kbd")], ["c"]), "new"]),
        h.span([h.Class("kb-hint-item")], [h.span([h.Class("kbd")], ["/"]), "filter"]),
        h.span([h.Class("kb-hint-item")], [h.span([h.Class("kbd")], ["?"]), "all shortcuts"]),
      ]),
    ]);
  },
);
