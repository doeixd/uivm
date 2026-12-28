import { defineSurface, validateTableRow } from "@doeixd/uivm/client";
import { createTxState, h, useStream, useValue } from "@doeixd/uivm/dom";
import { routerLink } from "@doeixd/uivm/router";
import { projectModal, projects } from "../../shared/tables.js";
import { bindHotkeys } from "../hotkeys.js";
import { allProjectsView, projectStatsView } from "../../shared/views.js";
import {
  AlertCircleIcon,
  ArrowUpRightIcon,
  CloseIcon,
  OverviewGridIcon,
  PlusIcon,
  SearchIcon,
  SpinnerIcon,
} from "../icons.js";
import { EmptyState } from "../EmptyState.js";
import { FeedbackService, RouterService } from "../services.js";

const COLORS = ["#38bdf8", "#a78bfa", "#22c55e", "#eab308", "#f43f5e"] as const;

export const OverviewPage = defineSurface(
  {
    views: {
      projects: allProjectsView,
      stats: projectStatsView,
    },
    writes: { projects },
    state: { projectModal },
    services: {
      router: RouterService,
      feedback: FeedbackService,
    },
  },
  (req) => {
    const modal = useValue(req.state.projectModal);
    const projectCount = useValue(req.views.projects.count);
    const stats = useStream(req.views.stats);
    let nameInputEl: HTMLInputElement | undefined;
    let descInputEl: HTMLInputElement | undefined;

    const projectTx = createTxState({
      onSuccess: (label) => {
        req.services.feedback.setPendingDelta(-1);
        if (label) req.services.feedback.notify("success", label);
      },
      onError: (_err, message) => {
        req.services.feedback.setPendingDelta(-1);
        req.services.feedback.notify("error", message);
      },
    });

    const openModal = () => {
      projectTx.clear();
      req.state.projectModal.set({ open: true });
      queueMicrotask(() => nameInputEl?.focus());
    };

    bindHotkeys({
      c: () => openModal(),
      n: () => openModal(),
      Escape: {
        allowInInputs: true,
        preventDefault: false,
        handler: () => {
          if (req.state.projectModal.get().open) {
            req.state.projectModal.set({ open: false });
          }
        },
      },
    });

    const countForProject = (projectId: string): number => {
      const row = stats.rows().find((r) => r.projectId === projectId);
      return row ? Number(row.total) : 0;
    };

    const totalIssues = (): number =>
      stats.rows().reduce((sum, r) => sum + Number(r.total), 0);

    const createProject = (e: Event) => {
      e.preventDefault();
      const draft = req.state.projectModal.get();
      const name = (nameInputEl?.value ?? draft.name).trim();
      const slug =
        name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/(^-|-$)/g, "") || "";
      const id = `p-${slug || Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
      const candidate = {
        id,
        slug: slug || `project-${Date.now()}`,
        name,
        description:
          (descInputEl?.value ?? draft.description).trim() || "New @doeixd/uivm project workspace.",
        color: draft.color || COLORS[0],
        createdAt: new Date().toISOString(),
      };
      const check = validateTableRow(projects, candidate);
      if (!check.ok) {
        projectTx.setValidationIssues(check.issues, check.message);
        nameInputEl?.focus();
        return;
      }

      req.services.feedback.setPendingDelta(1);
      projectTx.track(req.writes.projects.insert(candidate), {
        label: `Created project "${name}"`,
      });
      req.state.projectModal.set({ open: false, name: "", description: "" });
      req.services.router.navigate({ page: "issues", projectId: id, issueId: "" });
    };

    return h.div([h.Class("overview-shell")], [
      h.header([h.Class("project-header")], [
        h.div([h.Class("project-header-inner")], [
          h.div([h.Class("project-header-title")], [
            h.a(
              [
                h.Class("header-crumb-link"),
                ...routerLink(req.services.router.ivm, "overview"),
              ],
              ["Workspace"],
            ),
            h.span([h.Class("crumb-sep")], ["/"]),
            h.span([h.Class("header-project-name")], ["Overview"]),
          ]),
          h.div([h.Class("header-actions")], [
            h.button(
              [
                h.Type("button"),
                h.Class("header-cmd-btn"),
                h.Attr("data-open-palette", "true"),
                h.Title("Command Palette (Ctrl/Cmd + K)"),
                h.OnClick(() => req.services.feedback.openPalette()),
              ],
              [SearchIcon(12), h.span([h.Class("header-cmd-key")], ["⌘K"])],
            ),
            h.button(
              [
                h.Type("button"),
                h.Class("header-help-btn"),
                h.Attr("data-open-shortcuts", "true"),
                h.Attr("aria-label", "Keyboard & Vim Shortcuts"),
                h.Title("Keyboard & Vim Shortcuts (?)"),
                h.OnClick(() => req.services.feedback.toggleShortcuts()),
              ],
              ["?"],
            ),
          ]),
        ]),
      ]),
      h.div([h.Class("page")], [
      h.div([h.Class("page-header")], [
        h.div([h.Class("page-header-copy")], [
          h.h1([], ["Workspace Overview"]),
          h.p([h.Class("page-subtitle")], [
            "Live Drizzle + SQLite projections synced through a multiplexed @doeixd/uivm cut graph.",
          ]),
        ]),
        h.button(
          [
            h.Type("button"),
            h.Class("btn btn-primary"),
            h.Attr("data-open-project-modal", "true"),
            h.OnClick(() => openModal()),
          ],
          [PlusIcon(13), h.span([], ["New Project"]), h.span([h.Class("kbd")], ["c"])],
        ),
      ]),

      // Vercel-style hairline KPI bar with 1px vertical dividers
      h.div([h.Class("kpi-bar")], [
        h.div([h.Class("kpi-cell")], [
          h.span([h.Class("kpi-label")], ["Projects"]),
          h.strong([h.Class("kpi-value")], [
            h.text(() => projectCount()),
          ]),
        ]),
        h.div([h.Class("kpi-cell")], [
          h.span([h.Class("kpi-label")], ["Total Issues"]),
          h.strong([h.Class("kpi-value"), h.Attr("data-total-issues", "true")], [
            h.text(() => totalIssues()),
          ]),
        ]),
        h.div([h.Class("kpi-cell")], [
          h.span([h.Class("kpi-label")], ["Active Subscriptions"]),
          h.strong([h.Class("kpi-value kpi-value-mono")], ["1 cut / view"]),
        ]),
      ]),

      h.div([h.Class("section-header")], [
        h.h2([h.Class("section-title")], ["Projects"]),
      ]),

      h.list(req.views.projects, {
        tag: "div",
        attrs: h.Class("project-grid"),
        empty: () =>
          EmptyState({
            icon: OverviewGridIcon(16),
            title: "No projects yet",
            description: "Create a project workspace to track issues and live cuts.",
            testId: "projects-empty",
            action: h.button(
              [
                h.Type("button"),
                h.Class("btn btn-primary btn-sm"),
                h.OnClick(() => openModal()),
              ],
              [PlusIcon(12), h.span([], ["New Project"]), h.span([h.Class("kbd")], ["c"])],
            ),
          }),
        render: (entry, key) =>
          h.a(
            [
              h.Class("project-card"),
              h.Attr("data-project-card", key),
              ...routerLink(req.services.router.ivm, "issues", { projectId: key }),
            ],
            [
              h.matchEntry(entry, {
                onSuccess: (p, res) => [
                  h.div([h.Class("project-card-top")], [
                    h.span([
                      h.Class("dot"),
                      h.Style(() => ({ background: p().color })),
                    ]),
                    h.h3([], [h.text(() => p().name)]),
                    h.span([h.Class("project-card-arrow")], [ArrowUpRightIcon(13)]),
                  ]),
                  h.p([h.Class("project-card-desc")], [h.text(() => p().description)]),
                  h.div([h.Class("project-card-foot")], [
                    h.span([h.Class("slug")], [h.text(() => `/${p().slug}`)]),
                    h.span([h.Class("count-pill")], [
                      h.text(() => `${countForProject(key)} issues`),
                      h.text(() => (res().waiting ? " · syncing…" : "")),
                    ]),
                  ]),
                ],
              }),
            ],
          ),
      }),

      // Create Project Modal rendered into document.body via h.portal
      h.when(
        () => modal().open,
        () =>
          h.portal(document.body, () =>
            h.div(
              [
                h.Class("modal-backdrop"),
                h.OnClick((e) => {
                  if (e.target === e.currentTarget) {
                    req.state.projectModal.set({ open: false });
                  }
                }),
              ],
              [
                h.form(
                  [h.Class("modal-card"), h.Novalidate(true), h.OnSubmit(createProject)],
                  [
                    h.div([h.Class("modal-header")], [
                      h.h2([], ["New Project"]),
                      h.button(
                        [
                          h.Type("button"),
                          h.Class("btn-icon"),
                          h.Attr("aria-label", "Close modal"),
                          h.OnClick(() => {
                            req.state.projectModal.set({ open: false });
                          }),
                        ],
                        [CloseIcon(14)],
                      ),
                    ]),
                    h.div([h.Class("modal-body")], [
                      h.label([h.Class("field")], [
                        h.span([], ["Project Name"]),
                        h.input([
                          h.Type("text"),
                          h.Class(() => ({
                            input: true,
                            "input-invalid": Boolean(projectTx.fieldError("name")),
                          })),
                          h.Placeholder("e.g. Mobile App"),
                          h.Attr("aria-invalid", () =>
                            projectTx.fieldError("name") ? "true" : "false",
                          ),
                          h.ref((el) => {
                            nameInputEl = el as HTMLInputElement;
                          }),
                          h.bindInput(
                            () => modal().name,
                            (name) => {
                              req.state.projectModal.set({ name });
                              if (projectTx.errorMessage()) projectTx.clear();
                            },
                          ),
                        ]),
                        h.when(
                          () => Boolean(projectTx.fieldError("name")),
                          () =>
                            h.span([h.Class("field-error-inline"), h.Role("alert")], [
                              AlertCircleIcon(12),
                              h.text(() => projectTx.fieldError("name") ?? ""),
                            ]),
                        ),
                      ]),
                      h.label([h.Class("field")], [
                        h.span([], ["Description"]),
                        h.input([
                          h.Type("text"),
                          h.Class("input"),
                          h.Placeholder("What is this project tracking?"),
                          h.ref((el) => {
                            descInputEl = el as HTMLInputElement;
                          }),
                          h.bindInput(
                            () => modal().description,
                            (description) => req.state.projectModal.set({ description }),
                          ),
                        ]),
                      ]),
                      h.div([h.Class("field")], [
                        h.span([], ["Accent"]),
                        h.div([h.Class("color-picker")], [
                          ...COLORS.map((color) =>
                            h.button(
                              [
                                h.Type("button"),
                                h.Class(() => ({
                                  "color-swatch": true,
                                  active: modal().color === color,
                                })),
                                h.Style({ background: color }),
                                h.OnClick(() => {
                                  req.state.projectModal.set({ color });
                                }),
                              ],
                              [],
                            ),
                          ),
                        ]),
                      ]),
                    ]),
                    h.div([h.Class("modal-actions")], [
                      h.button(
                        [
                          h.Type("button"),
                          h.Class("btn btn-ghost"),
                          h.OnClick(() => {
                            req.state.projectModal.set({ open: false });
                          }),
                        ],
                        ["Cancel"],
                      ),
                      h.button(
                        [
                          h.Type("submit"),
                          h.Class("btn btn-primary"),
                          h.Attr("aria-busy", () => (projectTx.pending() ? "true" : "false")),
                        ],
                        [
                          () => (projectTx.pending() ? SpinnerIcon(12) : null),
                          "Create Project",
                        ],
                      ),
                    ]),
                  ],
                ),
              ],
            ),
          ),
      ),
      ]),
    ]);
  },
);
