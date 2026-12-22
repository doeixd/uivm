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
      h.div([h.Class("page-header")], [
        h.div([h.Class("page-header-copy")], [
          h.h1([], ["Project Settings"]),
          h.p([h.Class("page-subtitle")], [
            "Manage workspace metadata, offline mutation replay, and RBAC authorization simulation.",
          ]),
        ]),
      ]),

      h.matchOne(req.views.project, {
        onEmpty: () => h.div([h.Class("empty-box")], ["Select a project to configure."]),
        onSuccess: (project, res) => [
          // Panel 1: General Project Settings
          h.section([h.Class("settings-panel")], [
            h.div([h.Class("settings-panel-header")], [
              h.div([], [
                h.h2([], ["General"]),
                h.p([], ["Name and description displayed across the workspace sidebar and overview."]),
              ]),
              h.span([h.Class("sync-tag")], [
                h.span([
                  h.Class(() => ({
                    "sync-dot": true,
                    waiting: res().waiting,
                  })),
                ]),
                h.text(() => (res().waiting ? "saving…" : "persisted in SQLite")),
              ]),
            ]),
            h.div([h.Class("settings-panel-body")], [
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
            h.div([h.Class("settings-panel-footer")], [
              "Edits commit optimistically and persist directly to SQLite on blur or change.",
            ]),
          ]),

          // Panel 2: Runtime & Resilience Controls
          h.section([h.Class("settings-panel")], [
            h.div([h.Class("settings-panel-header")], [
              h.div([], [
                h.h2([], ["Runtime & Resilience"]),
                h.p([], [
                  "Simulate offline queueing and server-enforced RBAC rollbacks in real time.",
                ]),
              ]),
            ]),
            h.div([h.Class("settings-row")], [
              h.div([h.Class("settings-row-info")], [
                h.span([h.Class("settings-row-title")], ["Offline Queue Mode"]),
                h.span([h.Class("settings-row-desc")], [
                  "Buffer mutations locally in createOfflineTransport while disconnected, then replay FIFO on reconnect.",
                ]),
              ]),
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
                  h.span([
                    h.Class(() => ({
                      "status-dot": true,
                      online: req.services.controls.online(),
                      offline: !req.services.controls.online(),
                    })),
                  ]),
                  h.text(() =>
                    req.services.controls.online()
                      ? "Go Offline"
                      : `Reconnect (${req.services.controls.queuedCount()} queued)`,
                  ),
                ],
              ),
            ]),
            h.div([h.Class("settings-row")], [
              h.div([h.Class("settings-row-info")], [
                h.span([h.Class("settings-row-title")], ["RBAC Authorization Role"]),
                h.span([h.Class("settings-row-desc")], [
                  "Switch to member to observe server-side IvmAuthError rejection and automatic optimistic rollback on deletes.",
                ]),
              ]),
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
                      `Role: ${req.services.controls.role()} → ${req.services.controls.role() === "admin" ? "member" : "admin"}`,
                  ),
                ],
              ),
            ]),
          ]),
        ],
      }),
    ]),
);
