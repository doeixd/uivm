import { createSignal, onCleanup } from "solid-js";
import { AsyncResult } from "@doeixd/uivm/core";
import { defineSurface } from "@doeixd/uivm/client";
import { flush, h } from "@doeixd/uivm/dom";
import { projects } from "../../shared/tables.js";
import { allProjectsView, projectStatsView } from "../../shared/views.js";
import { RouterService } from "../router.js";

const COLORS = ["#38bdf8", "#a78bfa", "#34d399", "#fbbf24", "#fb7185"] as const;

export const OverviewPage = defineSurface(
  {
    views: {
      projects: allProjectsView,
      stats: projectStatsView,
    },
    writes: { projects },
    services: { router: RouterService },
  },
  (req) => {
    const [modalOpen, setModalOpen] = createSignal(false);
    const [newName, setNewName] = createSignal("");
    const [newDesc, setNewDesc] = createSignal("");
    const [newColor, setNewColor] = createSignal<string>(COLORS[0]);
    const [statsVersion, setStatsVersion] = createSignal(0);

    // Trigger lightweight stats re-read whenever grouped aggregate deltas arrive
    onCleanup(
      req.views.stats.rows.subscribe(() => {
        setStatsVersion((v) => v + 1);
        flush();
      }),
    );

    const countForProject = (projectId: string): number => {
      statsVersion();
      for (const key of req.views.stats.rows.keys()) {
        const entry = req.views.stats.rows.get(key);
        if (entry && AsyncResult.isSuccess(entry) && entry.value.projectId === projectId) {
          return Number(entry.value.total);
        }
      }
      return 0;
    };

    const totalIssues = (): number => {
      statsVersion();
      let sum = 0;
      for (const key of req.views.stats.rows.keys()) {
        const entry = req.views.stats.rows.get(key);
        if (entry && AsyncResult.isSuccess(entry)) sum += Number(entry.value.total);
      }
      return sum;
    };

    const createProject = (e: Event) => {
      e.preventDefault();
      const name = newName().trim();
      if (!name) return;
      const slug = name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/(^-|-$)/g, "") || `project-${Date.now()}`;
      const id = `p-${slug}-${Math.random().toString(36).slice(2, 5)}`;
      req.writes.projects.insert({
        id,
        slug,
        name,
        description: newDesc().trim() || "New @doeixd/uivm project workspace.",
        color: newColor(),
        createdAt: new Date().toISOString(),
      });
      setNewName("");
      setNewDesc("");
      setModalOpen(false);
      flush();
      req.services.router.navigate({ page: "issues", projectId: id, issueId: "" });
    };

    return h.div([h.Class("page")], [
      h.div([h.Class("page-header")], [
        h.div([], [
          h.h1([], ["Workspace Overview"]),
          h.p([h.Class("muted")], [
            "Live Drizzle + SQLite projections backed by a single multiplexed @doeixd/uivm cut graph.",
          ]),
        ]),
        h.button(
          [
            h.Type("button"),
            h.Class("btn btn-primary"),
            h.Attr("data-open-project-modal", "true"),
            h.OnClick(() => {
              setModalOpen(true);
              flush();
            }),
          ],
          ["+ New Project"],
        ),
      ]),

      // Summary metrics powered by live groupBy + count aggregate view
      h.div([h.Class("metrics-grid")], [
        h.div([h.Class("metric-card")], [
          h.span([h.Class("metric-label")], ["Projects"]),
          h.strong([h.Class("metric-value")], [
            h.text(() => {
              statsVersion();
              return req.views.projects.rows.keys().length;
            }),
          ]),
        ]),
        h.div([h.Class("metric-card")], [
          h.span([h.Class("metric-label")], ["Total Issues (Live Aggregate)"]),
          h.strong([h.Class("metric-value"), h.Attr("data-total-issues", "true")], [
            h.text(() => totalIssues()),
          ]),
        ]),
        h.div([h.Class("metric-card")], [
          h.span([h.Class("metric-label")], ["Active Subscriptions"]),
          h.strong([h.Class("metric-value")], ["1 cut / view"]),
        ]),
      ]),

      h.h2([h.Class("section-title")], ["Projects"]),
      h.list(req.views.projects, {
        tag: "div",
        attrs: h.Class("project-grid"),
        empty: () => h.div([h.Class("empty-box")], ["No projects yet. Create one to begin."]),
        render: (entry, key) =>
          h.div(
            [
              h.Class("project-card"),
              h.Attr("data-project-card", key),
              h.OnMouseEnter(() => req.services.router.preloadProject(key)),
              h.OnClick(() =>
                req.services.router.navigate({ page: "issues", projectId: key, issueId: "" }),
              ),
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
                    h.span([h.Class("badge")], [
                      h.text(() => `${countForProject(key)} issues`),
                    ]),
                  ]),
                  h.p([h.Class("muted")], [h.text(() => p().description)]),
                  h.div([h.Class("project-card-foot")], [
                    h.span([h.Class("slug")], [h.text(() => `/${p().slug}`)]),
                    h.span([h.Class("sync-tag")], [
                      h.text(() => (res().waiting ? "saving…" : "synced")),
                    ]),
                  ]),
                ],
              }),
            ],
          ),
      }),

      // Create Project Modal rendered via h.portal into document.body
      h.when(
        () => modalOpen(),
        () =>
          h.portal(document.body, () =>
            h.div(
              [
                h.Class("modal-backdrop"),
                h.OnClick((e) => {
                  if (e.target === e.currentTarget) {
                    setModalOpen(false);
                    flush();
                  }
                }),
              ],
              [
                h.form(
                  [h.Class("modal-card"), h.OnSubmit(createProject)],
                  [
                    h.h2([], ["Create Project"]),
                    h.label([h.Class("field")], [
                      h.span([], ["Name"]),
                      h.input([
                        h.Type("text"),
                        h.Placeholder("e.g. Mobile App"),
                        h.Required(true),
                        h.bindInput(() => newName(), (v) => setNewName(v)),
                      ]),
                    ]),
                    h.label([h.Class("field")], [
                      h.span([], ["Description"]),
                      h.input([
                        h.Type("text"),
                        h.Placeholder("What is this project tracking?"),
                        h.bindInput(() => newDesc(), (v) => setNewDesc(v)),
                      ]),
                    ]),
                    h.div([h.Class("color-picker")], [
                      ...COLORS.map((color) =>
                        h.button(
                          [
                            h.Type("button"),
                            h.Class(() => ({
                              "color-swatch": true,
                              active: newColor() === color,
                            })),
                            h.Style({ background: color }),
                            h.OnClick(() => {
                              setNewColor(color);
                              flush();
                            }),
                          ],
                          [],
                        ),
                      ),
                    ]),
                    h.div([h.Class("modal-actions")], [
                      h.button(
                        [
                          h.Type("button"),
                          h.Class("btn"),
                          h.OnClick(() => {
                            setModalOpen(false);
                            flush();
                          }),
                        ],
                        ["Cancel"],
                      ),
                      h.button([h.Type("submit"), h.Class("btn btn-primary")], ["Create Project"]),
                    ]),
                  ],
                ),
              ],
            ),
          ),
      ),
    ]);
  },
);
