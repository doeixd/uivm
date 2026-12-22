import { defineSurface } from "@doeixd/uivm/client";
import { h } from "@doeixd/uivm/dom";
import { projects } from "../../shared/tables.js";
import { activeProjectView } from "../../shared/views.js";
import { AppControlsService, RouterService } from "../router.js";

export const SettingsPage = defineSurface(
  {
    views: { project: activeProjectView },
    writes: { projects },
    services: {
      router: RouterService,
      controls: AppControlsService,
    },
  },
  (req) =>
    h.div([h.Class("page")], [
      h.matchOne(req.views.project, {
        onEmpty: () => h.div([h.Class("empty-box")], ["Select a project to configure."]),
        onSuccess: (project, res) => [
          h.div([h.Class("detail-card")], [
            h.div([h.Class("project-card-top")], [
              h.h2([], ["Project Settings"]),
              h.span([h.Class("sync-tag")], [
                h.text(() => (res().waiting ? "saving…" : "persisted in SQLite")),
              ]),
            ]),
            h.label([h.Class("field")], [
              h.span([], ["Project Name"]),
              h.input([
                h.Type("text"),
                h.Class("input"),
                h.Attr("data-settings-name", "true"),
                h.Value(() => project().name),
                h.OnChange((name) => {
                  const trimmed = String(name).trim();
                  if (trimmed) req.writes.projects.patch(project().id, { name: trimmed });
                }),
              ]),
            ]),
            h.label([h.Class("field")], [
              h.span([], ["Description"]),
              h.textarea([
                h.Class("detail-textarea"),
                h.Rows(3),
                h.Value(() => project().description),
                h.OnChange((description) =>
                  req.writes.projects.patch(project().id, { description: String(description) }),
                ),
              ]),
            ]),
          ]),

          // Interactive runtime resilience controls (offline queue + RBAC)
          h.div([h.Class("detail-card")], [
            h.h2([], ["Runtime & Resilience Controls"]),
            h.p([h.Class("muted")], [
              "Toggle Offline Mode to buffer mutations in `createOfflineTransport` and replay them FIFO on reconnect, or switch Role to `member` to observe `IvmAuthError` optimistic rollback.",
            ]),
            h.div([h.Class("controls-row")], [
              h.button(
                [
                  h.Type("button"),
                  h.Class(() => ({
                    btn: true,
                    "btn-warn": !req.services.controls.online(),
                  })),
                  h.Attr("data-toggle-offline", "true"),
                  h.OnClick(() =>
                    req.services.controls.setOnline(!req.services.controls.online()),
                  ),
                ],
                [
                  h.text(() =>
                    req.services.controls.online()
                      ? "Go Offline (Buffer Queue)"
                      : `Reconnect & Replay (${req.services.controls.queuedCount()} queued)`,
                  ),
                ],
              ),
              h.button(
                [
                  h.Type("button"),
                  h.Class("btn"),
                  h.Attr("data-toggle-role", "true"),
                  h.OnClick(() =>
                    void req.services.controls.setRole(
                      req.services.controls.role() === "admin" ? "member" : "admin",
                    ),
                  ),
                ],
                [
                  h.text(
                    () =>
                      `Role: ${req.services.controls.role()} (click to switch to ${req.services.controls.role() === "admin" ? "member" : "admin"})`,
                  ),
                ],
              ),
            ]),
          ]),
        ],
      }),
    ]),
);
