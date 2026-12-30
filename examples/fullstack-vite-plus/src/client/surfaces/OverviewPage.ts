import { defineSurface } from "@doeixd/uivm/client";
import {
  bindHotkeys,
  createDraft,
  defineComponent,
  h,
  onCleanup,
  useHead,
  type DomChild,
  type Html,
} from "@doeixd/uivm/dom";
import { routerLink } from "@doeixd/uivm/router";
import { projectModal, projects, ui } from "../../shared/tables.js";
import { overviewProjectsView, totalIssuesValue } from "../../shared/views.js";
import {
  AlertCircleIcon,
  ArrowUpRightIcon,
  CloseIcon,
  OverviewGridIcon,
  PlusIcon,
  CommandKeyIcon,
  SearchIcon,
  SpinnerIcon,
} from "../icons.js";
import { EmptyState } from "../EmptyState.js";
import { FeedbackService, RouterService } from "../services.js";

const COLORS = ["#38bdf8", "#a78bfa", "#22c55e", "#eab308", "#f43f5e"] as const;

interface StatCardProps {
  readonly label: string;
  readonly value: DomChild;
  readonly mono?: boolean;
  readonly testAttr?: "data-total-issues";
}

const StatCard = defineComponent<StatCardProps, Html, HTMLDivElement>(
  "StatCard",
  (b, props) =>
    b.div(
      { class: "kpi-cell" },
      b.span({ class: "kpi-label" }, props.label),
      b.strong(
        {
          class: {
            "kpi-value": true,
            "kpi-value-mono": Boolean(props.mono),
          },
          ...(props.testAttr ? { [props.testAttr]: "true" } : {}),
        },
        props.value,
      ),
    ),
);

export const OverviewPage = defineSurface(
  {
    views: {
      projects: overviewProjectsView,
    },
    values: {
      totalIssues: totalIssuesValue,
    },
    writes: { projects },
    state: { projectModal, ui },
    services: {
      router: RouterService,
      feedback: FeedbackService,
    },
  },
  (req) => {
    useHead(() => ({
      title: "Workspace Overview — Pulse",
      meta: [{ name: "description", content: "Live Drizzle + SQLite workspace overview." }],
    }));

    let nameInputEl: HTMLInputElement | undefined;
    let descInputEl: HTMLInputElement | undefined;

    const modal = createDraft(req.state.projectModal, {
      onSuccess: (label) => {
        if (label) req.services.feedback.notify("success", label);
      },
      onError: (_err, message) => req.services.feedback.notify("error", message),
    });

    const openModal = () => {
      modal.clearErrors();
      modal.set({ open: true });
    };

    bindHotkeys(
      {
        c: () => openModal(),
        n: () => openModal(),
      },
      {
        enabled: () => {
          const u = req.state.ui();
          return !u.paletteOpen && !u.shortcutsOpen && !u.sidebarOpen && !modal().open;
        },
      },
    );

    let disposed = false;
    onCleanup(() => {
      disposed = true;
    });

    const createProject = (e: Event) => {
      e.preventDefault();
      if (modal.pending()) return;
      const name = (nameInputEl?.value ?? modal().name).trim();
      const desc = (descInputEl?.value ?? modal().description).trim();
      const color = modal().color || COLORS[0];
      const snapshot = { name, description: desc, color };
      let createdId = "";
      const tx = modal.submit(
        projects,
        {
          name,
          ...(desc ? { description: desc } : {}),
          color,
        },
        (created) => {
          createdId = created.id;
          return req.writes.projects.insert(created);
        },
        {
          label: `Created project "${name}"`,
        },
      );
      if (!tx) {
        nameInputEl?.focus();
        return;
      }
      const settled = tx.settled;
      if (settled) {
        void settled.then(
          () => {
            modal.set({ open: false, name: "", description: "" });
            if (!disposed && createdId) {
              req.services.router.navigate("issues", { projectId: createdId });
            }
          },
          () => {
            modal.set({
              open: true,
              name: snapshot.name,
              description: snapshot.description,
              color: snapshot.color,
            });
          },
        );
      } else {
        modal.set({ open: false, name: "", description: "" });
        req.services.router.navigate("issues", { projectId: createdId });
      }
    };

    return h.div(
      { class: "overview-shell" },
      h.header(
        { class: "project-header" },
        h.div(
          { class: "project-header-inner" },
          h.div(
            { class: "project-header-title" },
            h.a(
              {
                class: "header-crumb-link",
                attrs: routerLink(req.services.router, "overview"),
              },
              "Workspace",
            ),
            h.span({ class: "crumb-sep" }, "/"),
            h.span({ class: "header-project-name" }, "Overview"),
          ),
          h.div(
            { class: "header-actions" },
            h.button(
              {
                type: "button",
                class: "header-cmd-btn",
                "data-open-palette": "true",
                "aria-label": "Open command palette",
                title: "Command Palette (Ctrl/Cmd + K)",
                onClick: () => req.services.feedback.openPalette(),
              },
              SearchIcon(14),
              h.span({ class: "header-cmd-key" }, CommandKeyIcon(), "K"),
            ),
            h.button(
              {
                type: "button",
                class: "header-help-btn",
                "data-open-shortcuts": "true",
                "aria-label": "Keyboard & Vim Shortcuts",
                title: "Keyboard & Vim Shortcuts (?)",
                onClick: () => req.services.feedback.toggleShortcuts(),
              },
              "?",
            ),
          ),
        ),
      ),
      h.div(
        { class: "page" },
        h.div(
          { class: "page-header" },
          h.div(
            { class: "page-header-copy" },
            h.h1("Workspace Overview"),
            h.p(
              { class: "page-subtitle" },
              "Live Drizzle + SQLite projections synced through a multiplexed @doeixd/uivm cut graph.",
            ),
          ),
          h.button(
            {
              type: "button",
              class: "btn btn-primary",
              "data-open-project-modal": "true",
              onClick: () => openModal(),
            },
            PlusIcon(13),
            h.span("New Project"),
            h.span({ class: "kbd" }, "c"),
          ),
        ),

        h.div(
          { class: "kpi-bar" },
          StatCard({
            label: "Projects",
            value: () => req.views.projects.count(),
          }),
          StatCard({
            label: "Total Issues",
            value: req.values.totalIssues,
            testAttr: "data-total-issues",
          }),
          StatCard({
            label: "Active Subscriptions",
            value: "1 cut / view",
            mono: true,
          }),
        ),

        h.div(
          { class: "section-header" },
          h.h2({ class: "section-title" }, "Projects"),
        ),

        h.for(req.views.projects, {
          tag: "div",
          itemTag: "a",
          attrs: { class: "project-grid" },
          loading: () => h.div({ class: "empty-box" }, "Loading projects…"),
          empty: () =>
            EmptyState({
              icon: OverviewGridIcon(16),
              title: "No projects yet",
              description: "Create a project workspace to track issues and live cuts.",
              testId: "projects-empty",
              action: h.button(
                {
                  type: "button",
                  class: "btn btn-primary btn-sm",
                  onClick: () => openModal(),
                },
                PlusIcon(12),
                h.span("New Project"),
                h.span({ class: "kbd" }, "c"),
              ),
            }),
          itemAttrs: (key) => ({
            class: "project-card",
            "data-project-card": key,
            attrs: routerLink(req.services.router, "issues", { projectId: key }),
          }),
          render: (p, _key, res) => [
            h.div(
              { class: "project-card-top" },
              h.span({ class: "dot", style: () => ({ background: p().color }) }),
              h.h3(() => p().name),
              h.span({ class: "project-card-arrow" }, ArrowUpRightIcon(13)),
            ),
            h.p({ class: "project-card-desc" }, () => p().description),
            h.div(
              { class: "project-card-foot" },
              h.span({ class: "slug" }, () => `/${p().slug}`),
              h.span(
                { class: "count-pill" },
                () => `${p().issueCount} issues`,
                () => (res().waiting ? " · syncing…" : ""),
              ),
            ),
          ],
        }),

        // Create Project Modal via accessible h.dialog primitive
        h.dialog({
          open: () => modal().open,
          onClose: () => modal.set({ open: false }),
          backdropClass: "modal-backdrop",
          ariaLabel: "New Project",
          initialFocus: () => nameInputEl,
          content: () =>
            h.form(
              {
                class: "modal-card",
                "data-project-modal": "true",
                noValidate: true,
                onSubmit: createProject,
              },
              h.div(
                { class: "modal-header" },
                h.h2("New Project"),
                h.button(
                  {
                    type: "button",
                    class: "btn-icon",
                    "aria-label": "Close modal",
                    onClick: () => modal.set({ open: false }),
                  },
                  CloseIcon(14),
                ),
              ),
              h.div(
                { class: "modal-body" },
                h.label(
                  { class: "field" },
                  h.span("Project Name"),
                  h.input({
                    type: "text",
                    class: () => ({
                      input: true,
                      "input-invalid": Boolean(modal.error("name")),
                    }),
                    placeholder: "e.g. Mobile App",
                    ref: (el) => {
                      nameInputEl = el;
                    },
                    attrs: modal.field("name"),
                  }),
                  h.show(
                    () => modal.error("name"),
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
                  h.input({
                    type: "text",
                    class: "input",
                    placeholder: "What is this project tracking?",
                    ref: (el) => {
                      descInputEl = el;
                    },
                    attrs: modal.field("description"),
                  }),
                ),
                h.div(
                  { class: "field" },
                  h.span("Accent"),
                  h.div(
                    { class: "color-picker" },
                    ...COLORS.map((color) =>
                      h.button({
                        type: "button",
                        class: () => ({
                          "color-swatch": true,
                          active: modal().color === color,
                        }),
                        style: { background: color },
                        onClick: () => modal.set({ color }),
                      }),
                    ),
                  ),
                ),
              ),
              h.div(
                { class: "modal-actions" },
                h.button(
                  {
                    type: "button",
                    class: "btn btn-ghost",
                    onClick: () => modal.set({ open: false }),
                  },
                  "Cancel",
                ),
                h.button(
                  {
                    type: "submit",
                    class: "btn btn-primary",
                    disabled: () => modal.pending(),
                    "aria-busy": () => (modal.pending() ? "true" : "false"),
                  },
                  h.show(
                    () => modal.pending(),
                    () => SpinnerIcon(12),
                  ),
                  "Create Project",
                ),
              ),
            ),
        }),
      ),
    );
  },
);
