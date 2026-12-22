import { createEffect, getOwner, onCleanup, runWithOwner } from "solid-js";
import type { IvmClient } from "@doeixd/uivm/client";
import { h, mountSurface, type SurfaceMountHandle } from "@doeixd/uivm/dom";
import { activeProjectView, allProjectsView } from "../shared/views.js";
import { type AppControls, type PulseRouter } from "./router.js";
import { OverviewPage } from "./surfaces/OverviewPage.js";
import { IssuesPage } from "./surfaces/IssuesPage.js";
import { IssueDetailPage } from "./surfaces/IssueDetailPage.js";
import { SettingsPage } from "./surfaces/SettingsPage.js";

/**
 * Root persistent shell + nested route outlet:
 *   /                                      -> OverviewPage
 *   /projects/:projectId/issues            -> Project Shell + IssuesPage
 *   /projects/:projectId/issues/:issueId   -> Project Shell + IssueDetailPage
 *   /projects/:projectId/settings          -> Project Shell + SettingsPage
 */
export function createPulseApp(
  client: IvmClient,
  router: PulseRouter,
  controls: AppControls,
): HTMLElement {
  const sidebarProjects = client.mount(allProjectsView);
  const headerProject = client.mount(activeProjectView);
  onCleanup(() => {
    sidebarProjects.dispose();
    headerProject.dispose();
  });

  const owner = getOwner();
  const outlet = h.div([h.Class("route-outlet")]);
  let activePageHandle: SurfaceMountHandle<any> | undefined;

  // Mount/unmount nested page surfaces cleanly as `router.current().page` changes
  createEffect(
    () => router.current().page,
    (page) => {
      activePageHandle?.unmount();
      activePageHandle = undefined;
      outlet.textContent = "";

      const services = { router, controls };
      activePageHandle = runWithOwner(owner, () => {
        if (page === "overview") {
          return mountSurface(outlet, OverviewPage, client, { services });
        }
        if (page === "issues") {
          return mountSurface(outlet, IssuesPage, client, { services });
        }
        if (page === "issueDetail") {
          return mountSurface(outlet, IssueDetailPage, client, { services });
        }
        if (page === "settings") {
          return mountSurface(outlet, SettingsPage, client, { services });
        }
        return undefined;
      });
      return () => {
        activePageHandle?.unmount();
        activePageHandle = undefined;
      };
    },
  );

  return h.div([h.Class("shell")], [
    // Persistent left sidebar
    h.aside([h.Class("sidebar")], [
      h.button(
        [
          h.Type("button"),
          h.Class("brand"),
          h.OnClick(() => router.navigate({ page: "overview", projectId: "p-core", issueId: "" })),
        ],
        [
          h.span([h.Class("brand-mark")], ["⚡"]),
          h.span([], ["Pulse"]),
          h.span([h.Class("brand-tag")], ["uivm"]),
        ],
      ),

      h.div([h.Class("nav-section")], [
        h.button(
          [
            h.Type("button"),
            h.Class(() => ({
              "nav-item": true,
              active: router.current().page === "overview",
            })),
            h.OnClick(() =>
              router.navigate({ page: "overview", projectId: router.current().projectId, issueId: "" }),
            ),
          ],
          ["Overview"],
        ),
      ]),

      h.div([h.Class("nav-section")], [
        h.div([h.Class("nav-heading")], ["Projects"]),
        h.list(sidebarProjects, {
          tag: "div",
          attrs: h.Class("nav-list"),
          render: (entry, id) =>
            h.button(
              [
                h.Type("button"),
                h.Attr("data-nav-project", id),
                h.Class(() => ({
                  "nav-item": true,
                  active: router.current().page !== "overview" && router.current().projectId === id,
                })),
                h.OnMouseEnter(() => router.preloadProject(id)),
                h.OnClick(() => router.navigate({ page: "issues", projectId: id, issueId: "" })),
              ],
              [
                h.matchEntry(entry, {
                  onSuccess: (p) => [
                    h.span([
                      h.Class("dot"),
                      h.Style(() => ({ background: p().color })),
                    ]),
                    h.span([], [h.text(() => p().name)]),
                  ],
                }),
              ],
            ),
        }),
      ]),

      h.div([h.Class("sidebar-footer")], [
        h.div([h.Class("status-row")], [
          h.span([
            h.Class(() => ({
              "status-dot": true,
              online: controls.online(),
              offline: !controls.online(),
            })),
          ]),
          h.span([], [
            h.text(() =>
              controls.online()
                ? "Connected (SSE + SQLite)"
                : `Offline (${controls.queuedCount()} queued)`,
            ),
          ]),
        ]),
        h.div([h.Class("status-row")], [
          h.span([h.Class("muted")], [h.text(() => `Role: ${controls.role()}`)]),
          h.button(
            [
              h.Type("button"),
              h.Class("mini-btn"),
              h.OnClick(() =>
                void controls.setRole(controls.role() === "admin" ? "member" : "admin"),
              ),
            ],
            ["Switch"],
          ),
        ]),
      ]),
    ]),

    // Main content column with nested Project header tabs when inside /projects/:id/*
    h.main([h.Class("main")], [
      h.when(
        () => router.current().page !== "overview",
        () =>
          h.header([h.Class("project-header")], [
            h.div([h.Class("project-header-title")], [
              h.matchOne(headerProject, {
                onEmpty: () => h.strong([], ["Project"]),
                onSuccess: (p) => [
                  h.span([h.Class("dot"), h.Style(() => ({ background: p().color }))]),
                  h.strong([], [h.text(() => p().name)]),
                  h.span([h.Class("muted")], [h.text(() => p().description)]),
                ],
              }),
            ]),
            h.nav([h.Class("tabs")], [
              h.button(
                [
                  h.Type("button"),
                  h.Class(() => ({
                    tab: true,
                    active:
                      router.current().page === "issues" ||
                      router.current().page === "issueDetail",
                  })),
                  h.OnClick(() =>
                    router.navigate({
                      page: "issues",
                      projectId: router.current().projectId,
                      issueId: "",
                    }),
                  ),
                ],
                ["Issues"],
              ),
              h.button(
                [
                  h.Type("button"),
                  h.Class(() => ({
                    tab: true,
                    active: router.current().page === "settings",
                  })),
                  h.Attr("data-nav-settings", "true"),
                  h.OnClick(() =>
                    router.navigate({
                      page: "settings",
                      projectId: router.current().projectId,
                      issueId: "",
                    }),
                  ),
                ],
                ["Settings"],
              ),
            ]),
          ]),
      ),
      outlet,
    ]),
  ]);
}
