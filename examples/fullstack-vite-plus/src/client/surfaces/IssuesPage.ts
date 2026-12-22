import { createSignal, onCleanup, untrack } from "solid-js";
import { AsyncResult } from "@doeixd/uivm/core";
import { defineSurface, validateTableRow } from "@doeixd/uivm/client";
import { createTxState, flush, h } from "@doeixd/uivm/dom";
import { routerLink } from "@doeixd/uivm/router";
import { comments, filters, issues, route, ui } from "../../shared/tables.js";
import { bindHotkeys } from "../hotkeys.js";
import { activeProjectView, projectIssuesView } from "../../shared/views.js";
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
      issues: projectIssuesView,
    },
    writes: { issues, comments },
    state: { filters, route, ui },
    services: {
      router: RouterService,
      feedback: FeedbackService,
    },
  },
  (req) => {
    const [draftTitle, setDraftTitle] = createSignal("");
    const [draftPriority, setDraftPriority] = createSignal<"low" | "medium" | "high">("medium");
    const [filterState, setFilterState] = createSignal(req.state.filters.get());
    const [focusedId, setFocusedId] = createSignal<string | null>(
      req.state.ui.get().focusedIssueId || null,
    );
    const [listVersion, setListVersion] = createSignal(0);
    let titleInputEl: HTMLInputElement | undefined;
    let searchInputEl: HTMLInputElement | undefined;
    let formEl: HTMLFormElement | undefined;
    let listEl: HTMLUListElement | undefined;

    onCleanup(
      req.views.issues.rows.subscribe(() => {
        setListVersion((v) => v + 1);
        flush();
      }),
    );

    const createTx = createTxState({
      onSuccess: (label) => {
        req.services.feedback.setPendingDelta(-1);
        if (label) req.services.feedback.notify("success", label);
      },
      onError: (_err, message) => {
        req.services.feedback.setPendingDelta(-1);
        req.services.feedback.notify("error", message);
      },
    });

    const rowTx = createTxState({
      onSuccess: () => req.services.feedback.setPendingDelta(-1),
      onError: (_err, message) => {
        req.services.feedback.setPendingDelta(-1);
        req.services.feedback.notify("error", message);
      },
    });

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

    const visibleIssueIds = (): string[] => {
      const out: string[] = [];
      for (const id of req.views.issues.rows.keys()) {
        const entry = req.views.issues.rows.get(id);
        if (!entry) continue;
        if (!AsyncResult.isSuccess(entry) || matchesFilters(entry.value)) {
          out.push(id);
        }
      }
      return out;
    };

    const focusRowById = (id: string | null) => {
      setFocusedId(id);
      req.state.ui.set({ focusedIssueId: id ?? "" });
      flush();
      if (id) {
        req.services.router.preloadIssue(id);
        const rowEl = listEl?.querySelector(`[data-issue-row="${id}"]`);
        if (rowEl && typeof (rowEl as HTMLElement).scrollIntoView === "function") {
          (rowEl as HTMLElement).scrollIntoView({ block: "nearest" });
        }
      }
    };

    const moveFocus = (delta: number) => {
      const ids = visibleIssueIds();
      if (ids.length === 0) {
        focusRowById(null);
        return;
      }
      const cur = focusedId();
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
      const id = focusedId() ?? visibleIssueIds()[0] ?? null;
      if (!id) return undefined;
      const entry = req.views.issues.rows.get(id);
      if (!entry || !AsyncResult.isSuccess(entry)) return undefined;
      return { id, row: entry.value };
    };

    const trackRowMutation = <T extends { readonly settled: Promise<unknown> }>(
      tx: T,
      label?: string,
    ) => {
      req.services.feedback.setPendingDelta(1);
      return rowTx.track(tx, label ? { label } : undefined);
    };

    // Page-scoped Vim & keyboard navigation (auto-disposed on route exit via Solid 2.0 onCleanup!)
    bindHotkeys({
      j: { allowRepeat: true, repeatIntervalMs: 70, handler: () => moveFocus(1) },
      ArrowDown: { allowRepeat: true, repeatIntervalMs: 70, handler: () => moveFocus(1) },
      k: { allowRepeat: true, repeatIntervalMs: 70, handler: () => moveFocus(-1) },
      ArrowUp: { allowRepeat: true, repeatIntervalMs: 70, handler: () => moveFocus(-1) },
      "g g": () => {
        const ids = visibleIssueIds();
        if (ids[0]) focusRowById(ids[0]);
      },
      G: () => {
        const ids = visibleIssueIds();
        if (ids.length > 0) focusRowById(ids[ids.length - 1]!);
      },
      o: () => {
        const focused = getFocusedRow();
        if (!focused) return;
        req.services.router.navigate({
          page: "issueDetail",
          projectId: focused.row.projectId,
          issueId: focused.id,
        });
      },
      Enter: () => {
        const focused = getFocusedRow();
        if (!focused) return;
        req.services.router.navigate({
          page: "issueDetail",
          projectId: focused.row.projectId,
          issueId: focused.id,
        });
      },
      x: () => {
        const focused = getFocusedRow();
        if (!focused) return;
        const done = !focused.row.done;
        trackRowMutation(
          req.writes.issues.patch(focused.id, {
            done,
            status: done ? "done" : "in_progress",
          }),
        );
      },
      s: () => {
        const focused = getFocusedRow();
        if (!focused) return;
        const next = NEXT_STATUS[focused.row.status];
        trackRowMutation(
          req.writes.issues.patch(focused.id, {
            status: next,
            done: next === "done",
          }),
        );
      },
      d: () => {
        const focused = getFocusedRow();
        if (!focused) return;
        trackRowMutation(req.writes.issues.delete(focused.id));
      },
      c: () => {
        titleInputEl?.focus();
      },
      "/": () => {
        searchInputEl?.focus();
      },
    });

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
      // Read live input value directly so instant submit/Enter never sees a stale Solid 2.0 microtask signal.
      const title = (titleInputEl?.value ?? draftTitle()).trim();
      if (!title) {
        createTx.setValidationIssues(
          [{ path: "title", message: "Enter an issue title (at least 3 characters)." }],
          "Enter an issue title (at least 3 characters).",
        );
        pulseAttention();
        return;
      }

      const newIssue = makeIssuePayload(title);
      // Run shared table validation rules synchronously on client before firing mutation!
      const check = validateTableRow(issues, newIssue);
      if (!check.ok) {
        createTx.setValidationIssues(check.issues, check.message);
        pulseAttention();
        return;
      }

      createTx.clear();

      // If active filters would immediately hide the newly created "backlog" issue, reset them so it appears right away.
      const currentFilters = req.state.filters.get();
      if (
        (currentFilters.status !== "all" && currentFilters.status !== "backlog") ||
        (currentFilters.priority !== "all" && currentFilters.priority !== draftPriority()) ||
        (currentFilters.search.trim() !== "" &&
          !title.toLowerCase().includes(currentFilters.search.trim().toLowerCase()))
      ) {
        req.state.filters.set({ status: "all", priority: "all", search: "" });
      }

      req.services.feedback.setPendingDelta(1);
      if (withWelcomeComment) {
        // Multi-table atomic tx.batch: inserts issue + welcome comment under 1 server LSN!
        createTx.track(
          req.tx.batch((tx) => {
            tx.insert(issues, newIssue);
            tx.insert(comments, {
              id: `c-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
              issueId: newIssue.id,
              author: "Pulse Bot",
              body: "Issue created atomically with initial comment via `tx.batch` (1 LSN).",
              createdAt: new Date().toISOString(),
            });
          }),
          { label: `Created ${newIssue.key} + welcome note` },
        );
      } else {
        createTx.track(req.writes.issues.insert(newIssue), {
          label: `Created ${newIssue.key}`,
        });
      }
      if (titleInputEl) titleInputEl.value = "";
      setDraftTitle("");
      flush();
    };

    return h.div([h.Class("page")], [
      // Compact page heading with live project name & count for clear hierarchy
      h.div([h.Class("issues-page-head")], [
        h.matchOne(req.views.project, {
          onEmpty: () => h.h1([], ["Issues"]),
          onSuccess: (p) =>
            h.div([h.Class("issues-page-title-group")], [
              h.h1([], [h.text(() => p().name)]),
              h.span([h.Class("issues-count-badge")], [
                h.text(() => {
                  listVersion();
                  const total = req.views.issues.rows.keys().length;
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
            h.Attr("method", "post"),
            h.Attr("action", "/api/uivm/form/issue"),
            h.Class(() => ({
              "create-bar": true,
              "has-error": Boolean(createTx.errorMessage()),
            })),
            h.ref((el) => {
              formEl = el as HTMLFormElement;
            }),
            h.OnSubmit((e) => {
              e.preventDefault();
              handleCreate(false);
            }),
          ],
          [
            h.input([
              h.Type("hidden"),
              h.Name("projectId"),
              h.Value(() => req.state.route.get().projectId),
            ]),
            h.span([h.Class("create-bar-icon")], [PlusIcon(14)]),
            h.input([
              h.Type("text"),
              h.Name("title"),
              h.Class("create-bar-input"),
              h.Attr("data-new-issue-input", "true"),
              h.Attr("aria-invalid", () => (createTx.fieldError("title") ? "true" : "false")),
              h.Placeholder("New issue title…"),
              h.ref((el) => {
                titleInputEl = el as HTMLInputElement;
              }),
              h.bindInput(
                () => draftTitle(),
                (v) => {
                  setDraftTitle(v);
                  if (createTx.errorMessage()) createTx.clear();
                },
              ),
            ]),
            h.span([h.Class("create-bar-divider")]),
            h.select(
              [
                h.Name("priority"),
                h.Class("select create-bar-select"),
                h.Attr("aria-label", "Priority"),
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
              [
                h.Type("button"),
                h.Class("btn btn-sm"),
                h.Attr("data-create-batch", "true"),
                h.Attr("aria-busy", () => (createTx.pending() ? "true" : "false")),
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
                h.Attr("aria-busy", () => (createTx.pending() ? "true" : "false")),
              ],
              [
                () => (createTx.pending() ? SpinnerIcon(12) : null),
                h.span([], [h.text(() => (createTx.pending() ? "Adding…" : "Add Issue"))]),
              ],
            ),
          ],
        ),

        // Inline field validation / server error banner
        h.when(
          () => Boolean(createTx.errorMessage()),
          () =>
            h.div([h.Class("field-error"), h.Role("alert"), h.Attr("data-validation-error", "true")], [
              AlertCircleIcon(14),
              h.span([], [h.text(() => createTx.fieldError("title") ?? createTx.errorMessage() ?? "")]),
            ]),
        ),

        // Minimal segmented status filter bar (progressive <a href> works even with JS disabled!)
        h.div([h.Class("filter-bar")], [
          h.div([h.Class("segmented"), h.Role("tablist")], [
            ...(["all", "backlog", "in_progress", "done"] as const).map((status) => {
              const pid = req.state.route.get().projectId;
              const filterHref =
                status === "all"
                  ? `/projects/${encodeURIComponent(pid)}/issues`
                  : `/projects/${encodeURIComponent(pid)}/issues?status=${status}`;
              return h.a(
                [
                  h.Href(filterHref),
                  h.Class(() => ({ "seg-btn": true, active: filterState().status === status })),
                  h.OnClick((e) => {
                    e.preventDefault();
                    req.state.filters.set({ status });
                  }),
                ],
                [status === "in_progress" ? "In Progress" : status[0]!.toUpperCase() + status.slice(1)],
              );
            }),
          ]),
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
                () => filterState().search,
                (search) => req.state.filters.set({ search }),
              ),
            ]),
          ]),
        ]),
      ]),

      // Linear-style continuous hairline issues list
      h.list(req.views.issues, {
        tag: "ul",
        attrs: [
          h.Class(() => {
            listVersion();
            filterState();
            const total = req.views.issues.rows.keys().length;
            return {
              "issue-list": true,
              hidden: total > 0 && visibleIssueIds().length === 0,
            };
          }),
          h.ref((el) => {
            listEl = el as HTMLUListElement;
          }),
        ],
        empty: () =>
          h.li(
            [],
            [
              EmptyState({
                icon: IssuesIcon(16),
                title: "No issues in this project yet",
                description: "Capture bugs, tasks, or specs above — every write syncs live to SQLite.",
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
          ),
        render: (entry, id) =>
          h.li(
            [
              h.Attr("data-issue-row", id),
              h.Attr("data-kb-focused", () => (focusedId() === id ? "true" : "false")),
              h.OnMouseEnter(() => {
                if (focusedId() !== id) {
                  setFocusedId(id);
                  flush();
                }
                req.services.router.preloadIssue(id);
              }),
              h.OnClick((e) => {
                const me = e as MouseEvent;
                if (me.defaultPrevented || me.button !== 0) return;
                const target = me.target as Element | null;
                if (target?.closest("a, button, input, select, textarea, label")) return;
                if (typeof window !== "undefined" && window.getSelection?.()?.toString()) return;
                const cur = untrack(() => entry());
                if (!AsyncResult.isSuccess(cur)) return;
                const projectId = cur.value.projectId;
                if (me.metaKey || me.ctrlKey) {
                  const url = req.services.router.ivm.href("issueDetail", { projectId, issueId: id });
                  window.open(url, "_blank", "noopener");
                  return;
                }
                req.state.ui.set({ focusedIssueId: id });
                req.services.router.navigate({
                  page: "issueDetail",
                  projectId,
                  issueId: id,
                });
              }),
              h.Class(() => {
                const e = entry();
                const visible = !AsyncResult.isSuccess(e) || matchesFilters(e.value);
                return {
                  "issue-row": true,
                  "kb-focus": focusedId() === id,
                  done: AsyncResult.isSuccess(e) && e.value.done,
                  waiting: e.waiting,
                  hidden: !visible,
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
                      h.Class("issue-checkbox"),
                      h.Attr("aria-label", "Toggle done"),
                      h.bindCheckbox(
                        () => issue().done,
                        (done) =>
                          trackRowMutation(
                            req.writes.issues.patch(id, {
                              done,
                              status: done ? "done" : "in_progress",
                            }),
                          ),
                      ),
                    ]),
                    h.span(
                      [
                        h.Class("prio-cell"),
                        h.Title(() => `Priority: ${issue().priority}`),
                      ],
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
                          trackRowMutation(
                            req.writes.issues.patch(id, {
                              status: next,
                              done: next === "done",
                            }),
                          );
                        }),
                      ],
                      [StatusIcon(() => issue().status, 14)],
                    ),
                    h.a(
                      [
                        h.Class("issue-title-link"),
                        h.Attr("data-open-issue", id),
                        ...routerLink(req.services.router.ivm, "issueDetail", {
                          projectId: untrack(() => issue().projectId),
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
                            h.text(() => commentCount()),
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
                          h.OnClick(() => trackRowMutation(req.writes.issues.delete(id))),
                        ],
                        [TrashIcon(13)],
                      ),
                    ]),
                  ];
                },
              }),
            ],
          ),
      }),

      // Filtered-to-zero empty state (when project has issues, but active status/search filter hides all of them)
      h.when(
        () => {
          listVersion();
          filterState();
          const total = req.views.issues.rows.keys().length;
          return total > 0 && visibleIssueIds().length === 0;
        },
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
