import { defineSurface, validateTableRow } from "@doeixd/uivm/client";
import { createTxState, h } from "@doeixd/uivm/dom";
import { projects, runtime, theme } from "../../shared/tables.js";
import { activeProjectView } from "../../shared/views.js";
import { AlertCircleIcon, WifiIcon, WifiOffIcon } from "../icons.js";
import { AppControlsService, ClientService, FeedbackService } from "../services.js";

export const SettingsPage = defineSurface(
  {
    views: { project: activeProjectView },
    writes: { projects },
    state: { theme, runtime },
    services: {
      client: ClientService,
      controls: AppControlsService,
      feedback: FeedbackService,
    },
  },
  (req) => {
    const saveTx = createTxState({
      onError: (_err, message) => req.services.feedback.notify("error", message),
    });

    return h.div([h.Class("page")], [
      h.div([h.Class("page-header")], [
        h.div([h.Class("page-header-copy")], [
          h.h1([], ["Project Settings"]),
          h.p([h.Class("page-subtitle")], [
            "Manage workspace metadata, theme preference, offline mutation replay, and RBAC authorization simulation.",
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
                    waiting: res().waiting || saveTx.pending(),
                  })),
                ]),
                h.text(() => (res().waiting || saveTx.pending() ? "saving…" : "persisted in SQLite")),
              ]),
            ]),
            h.div([h.Class("settings-panel-body")], [
              h.label([h.Class("field")], [
                h.span([], ["Project Name"]),
                h.input([
                  h.Type("text"),
                  h.Class(() => ({
                    input: true,
                    "input-invalid": Boolean(saveTx.fieldError("name")),
                  })),
                  h.Attr("data-settings-name", "true"),
                  h.Value(() => project().name),
                  h.OnChange((name) => {
                    const trimmed = String(name).trim();
                    const cur = project();
                    const check = validateTableRow(projects, { ...cur, name: trimmed });
                    if (!check.ok) {
                      saveTx.setValidationIssues(check.issues, check.message);
                      return;
                    }
                    saveTx.clear();
                    saveTx.track(req.writes.projects.patch(cur.id, { name: trimmed }));
                  }),
                ]),
                h.when(
                  () => Boolean(saveTx.fieldError("name")),
                  () =>
                    h.span([h.Class("field-error-inline"), h.Role("alert")], [
                      AlertCircleIcon(12),
                      h.text(() => saveTx.fieldError("name") ?? ""),
                    ]),
                ),
              ]),
              h.label([h.Class("field")], [
                h.span([], ["Description"]),
                h.textarea([
                  h.Class("detail-textarea"),
                  h.Rows(3),
                  h.Value(() => project().description),
                  h.OnChange((description) =>
                    saveTx.track(
                      req.writes.projects.patch(project().id, { description: String(description) }),
                    ),
                  ),
                ]),
              ]),
            ]),
            h.div([h.Class("settings-panel-footer")], [
              "Edits validate against shared Drizzle table rules, commit optimistically, and persist directly to SQLite.",
            ]),
          ]),

          // Panel 2: Runtime, Theme & Resilience Controls
          h.section([h.Class("settings-panel")], [
            h.div([h.Class("settings-panel-header")], [
              h.div([], [
                h.h2([], ["Runtime & Resilience"]),
                h.p([], [
                  "Simulate offline queueing, server-enforced RBAC rollbacks, and cross-tab persisted theme sync.",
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
                    "btn-warn": !req.services.client.status().online,
                  })),
                  h.Attr("data-toggle-offline", "true"),
                  h.OnClick(() =>
                    req.services.controls.setOnline(!req.services.client.status().online),
                  ),
                ],
                [
                  h.span(
                    [
                      h.Class(() => ({
                        "conn-icon": true,
                        online: req.services.client.status().online,
                        offline: !req.services.client.status().online,
                      })),
                    ],
                    [() => (req.services.client.status().online ? WifiIcon(13) : WifiOffIcon(13))],
                  ),
                  h.text(() =>
                    req.services.client.status().online
                      ? "Go Offline"
                      : `Reconnect (${req.services.client.status().queuedMutations} queued)`,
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
                      req.state.runtime().role === "admin" ? "member" : "admin",
                    ),
                  ),
                ],
                [
                  h.text(
                    () =>
                      `Role: ${req.state.runtime().role} → ${req.state.runtime().role === "admin" ? "member" : "admin"}`,
                  ),
                ],
              ),
            ]),
            h.div([h.Class("settings-row")], [
              h.div([h.Class("settings-row-info")], [
                h.span([h.Class("settings-row-title")], ["Theme (localSingleton + persist)"]),
                h.span([h.Class("settings-row-desc")], [
                  "Stored in localStorage and broadcast across tabs with zero FOUC on reload (shortcut: t).",
                ]),
              ]),
              h.button(
                [
                  h.Type("button"),
                  h.Class("btn"),
                  h.OnClick(() =>
                    req.state.theme.set({ mode: req.state.theme().mode === "dark" ? "light" : "dark" }),
                  ),
                ],
                ["Toggle Theme (t)"],
              ),
            ]),
          ]),
        ],
      }),
    ]);
  },
);
