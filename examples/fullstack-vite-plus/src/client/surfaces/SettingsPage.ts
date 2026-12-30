import { defineSurface } from "@doeixd/uivm/client";
import {
  createTxState,
  defineComponent,
  h,
  useHead,
  type DomChild,
  type Html,
} from "@doeixd/uivm/dom";
import { projects, runtime, theme } from "../../shared/tables.js";
import { activeProjectView } from "../../shared/views.js";
import { AlertCircleIcon, WifiIcon, WifiOffIcon } from "../icons.js";
import { AppControlsService, ClientService, FeedbackService } from "../services.js";

interface SettingsRowProps {
  readonly title: string;
  readonly description: string;
  readonly control: DomChild;
}

const SettingsRow = defineComponent<SettingsRowProps, Html, HTMLDivElement>(
  "SettingsRow",
  (b, props) =>
    b.div(
      { class: "settings-row" },
      b.div(
        { class: "settings-row-info" },
        b.span({ class: "settings-row-title" }, props.title),
        b.span({ class: "settings-row-desc" }, props.description),
      ),
      props.control,
    ),
);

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
    useHead(() => ({
      title: `${req.views.project.first()?.name ?? "Settings"} · Settings — Pulse`,
    }));

    const saveTx = createTxState({
      onError: (_err, message) => req.services.feedback.notify("error", message),
    });

    return h.div(
      { class: "page" },
      h.div(
        { class: "page-header" },
        h.div(
          { class: "page-header-copy" },
          h.h1("Project Settings"),
          h.p(
            { class: "page-subtitle" },
            "Manage workspace metadata, theme preference, offline mutation replay, and RBAC authorization simulation.",
          ),
        ),
      ),

      h.matchOne(req.views.project, {
        onEmpty: () => h.div({ class: "empty-box" }, "Select a project to configure."),
        onSuccess: (project, res) => [
          // Panel 1: General Project Settings
          h.section(
            { class: "settings-panel" },
            h.div(
              { class: "settings-panel-header" },
              h.div(
                h.h2("General"),
                h.p("Name and description displayed across the workspace sidebar and overview."),
              ),
              h.span(
                { class: "sync-tag" },
                h.span({
                  class: () => ({
                    "sync-dot": true,
                    waiting: res().waiting || saveTx.pending(),
                  }),
                }),
                () => (res().waiting || saveTx.pending() ? "saving…" : "persisted in SQLite"),
              ),
            ),
            h.div(
              { class: "settings-panel-body" },
              h.label(
                { class: "field" },
                h.span("Project Name"),
                h.input({
                  type: "text",
                  class: () => ({
                    input: true,
                    "input-invalid": Boolean(saveTx.fieldError("name")),
                  }),
                  "data-settings-name": "true",
                  attrs: saveTx.field(req.writes.projects, project, "name", { trim: true }),
                }),
                h.show(
                  () => saveTx.fieldError("name"),
                  (msg) =>
                    h.span(
                      { class: "field-error-inline", role: "alert" },
                      AlertCircleIcon(12),
                      msg,
                    ),
                ),
              ),
              h.label(
                { class: "field" },
                h.span("Description"),
                h.textarea({
                  class: "detail-textarea",
                  rows: 3,
                  attrs: saveTx.field(req.writes.projects, project, "description"),
                }),
              ),
            ),
            h.div(
              { class: "settings-panel-footer" },
              "Edits validate against shared Drizzle table rules, commit optimistically, and persist directly to SQLite.",
            ),
          ),

          // Panel 2: Runtime, Theme & Resilience Controls
          h.section(
            { class: "settings-panel" },
            h.div(
              { class: "settings-panel-header" },
              h.div(
                h.h2("Runtime & Resilience"),
                h.p(
                  "Simulate offline queueing, server-enforced RBAC rollbacks, and cross-tab persisted theme sync.",
                ),
              ),
            ),
            SettingsRow({
              title: "Offline Queue Mode",
              description:
                "Buffer mutations locally in createOfflineTransport while disconnected, then replay FIFO on reconnect.",
              control: h.button(
                {
                  type: "button",
                  class: () => ({
                    btn: true,
                    "btn-warn": !req.services.client.status().online,
                  }),
                  "data-toggle-offline": "true",
                  onClick: () =>
                    req.services.controls.setOnline(!req.services.client.status().online),
                },
                h.span(
                  {
                    class: () => ({
                      "conn-icon": true,
                      online: req.services.client.status().online,
                      offline: !req.services.client.status().online,
                    }),
                  },
                  () => (req.services.client.status().online ? WifiIcon(13) : WifiOffIcon(13)),
                ),
                () =>
                  req.services.client.status().online
                    ? "Go Offline"
                    : `Reconnect (${req.services.client.status().queuedMutations} queued)`,
              ),
            }),
            SettingsRow({
              title: "RBAC Authorization Role",
              description:
                "Switch to member to observe server-side IvmAuthError rejection and automatic optimistic rollback on deletes.",
              control: h.button(
                {
                  type: "button",
                  class: "btn",
                  "data-toggle-role": "true",
                  onClick: () => {
                    const prev = req.state.runtime.get().role;
                    const next = prev === "admin" ? "member" : "admin";
                    void req.services.controls.setRole(next).catch((err) => {
                      req.state.runtime.set({ role: prev });
                      req.services.feedback.notify(
                        "error",
                        `Failed to switch RBAC role: ${err instanceof Error ? err.message : String(err)}`,
                      );
                    });
                  },
                },
                () =>
                  `Role: ${req.state.runtime().role} → ${req.state.runtime().role === "admin" ? "member" : "admin"}`,
              ),
            }),
            SettingsRow({
              title: "Theme (localSingleton + persist)",
              description:
                "Stored in localStorage and broadcast across tabs with zero FOUC on reload (shortcut: t).",
              control: h.button(
                {
                  type: "button",
                  class: "btn",
                  onClick: () =>
                    req.state.theme.set({
                      mode: req.state.theme().mode === "dark" ? "light" : "dark",
                    }),
                },
                "Toggle Theme (t)",
              ),
            }),
          ),
        ],
      }),
    );
  },
);
