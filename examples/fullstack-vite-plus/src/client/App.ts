import { AsyncResult } from "@doeixd/uivm/core";
import type { IvmClient } from "@doeixd/uivm/client";
import { h, onCleanup } from "@doeixd/uivm/dom";
import { routerLink, routerOutlet } from "@doeixd/uivm/router";
import { route, runtime, theme, toasts, ui } from "../shared/tables.js";
import { bindHotkeys } from "./hotkeys.js";
import { allProjectsView } from "../shared/views.js";
import {
  type AppControls,
  type FeedbackHandle,
  type PulseRouter,
} from "./services.js";
import {
  AlertCircleIcon,
  CheckCircleIcon,
  CloseIcon,
  CommandIcon,
  MoonIcon,
  OverviewGridIcon,
  PulseMarkIcon,
  SearchIcon,
  SunIcon,
  WifiIcon,
  WifiOffIcon,
} from "./icons.js";

interface PaletteCommand {
  readonly id: string;
  readonly label: string;
  readonly group: string;
  readonly shortcut?: string;
  readonly run: () => void;
}

/**
 * Root persistent shell + declarative nested router outlet:
 *   /                                      -> OverviewPage
 *   /projects/:projectId/issues            -> IssuesPage
 *   /projects/:projectId/issues/:issueId   -> IssueDetailPage
 *   /projects/:projectId/settings          -> SettingsPage
 */
export function createPulseApp(
  client: IvmClient,
  router: PulseRouter,
  controls: AppControls,
): HTMLElement {
  const sidebarProjects = client.mount(allProjectsView);
  const toastsStream = client.localStream(toasts);
  const themeState = client.singleton(theme);
  const routeState = client.singleton(route);
  const runtimeState = client.singleton(runtime);
  const uiState = client.singleton(ui);

  const initialTheme: "dark" | "light" =
    themeState().mode === "light" ||
    (typeof document !== "undefined" && document.documentElement.dataset.theme === "light")
      ? "light"
      : "dark";
  if (themeState().mode !== initialTheme) themeState.set({ mode: initialTheme });
  if (typeof document !== "undefined") document.documentElement.dataset.theme = initialTheme;

  const unsubTheme = themeState.subscribe((next) => {
    if (typeof document !== "undefined") {
      document.documentElement.dataset.theme = next.mode === "light" ? "light" : "dark";
    }
  });

  const toggleTheme = () => {
    const next = themeState().mode === "dark" ? "light" : "dark";
    themeState.set({ mode: next });
    if (typeof document !== "undefined") document.documentElement.dataset.theme = next;
  };

  let toastSeq = 0;
  let paletteInputEl: HTMLInputElement | undefined;

  const dismissToast = (id: string) => client.tx.delete(toasts, id);

  const notify = (kind: "error" | "success" | "info", message: string) => {
    const seq = ++toastSeq;
    const id = `toast-${seq}`;
    const existing = toastsStream.keys();
    for (const stale of existing.slice(0, Math.max(0, existing.length - 2))) {
      client.tx.delete(toasts, stale);
    }
    client.tx.insert(toasts, { id, seq, kind, message });
    const timer = setTimeout(() => dismissToast(id), kind === "error" ? 5000 : 3200);
    (timer as { unref?: () => void }).unref?.();
  };

  const openPalette = () => {
    uiState.set({
      shortcutsOpen: false,
      paletteQuery: "",
      paletteIndex: 0,
      paletteOpen: true,
    });
    queueMicrotask(() => paletteInputEl?.focus());
  };

  const toggleShortcuts = () => {
    uiState.update((prev) => ({
      ...prev,
      paletteOpen: false,
      shortcutsOpen: !prev.shortcutsOpen,
    }));
  };

  const feedback: FeedbackHandle = { notify, openPalette, toggleShortcuts };

  const closeOverlays = () => {
    const cur = uiState();
    if (!cur.paletteOpen && !cur.shortcutsOpen) return false;
    uiState.set({ paletteOpen: false, shortcutsOpen: false });
    return true;
  };

  const buildCommands = (): PaletteCommand[] => {
    const mode = themeState().mode;
    const online = client.status().online;
    const role = runtimeState().role;
    const projectId = routeState().projectId;
    const list: PaletteCommand[] = [
      {
        id: "nav-overview",
        label: "Go to Workspace Overview",
        group: "Navigation",
        shortcut: "g o",
        run: () => router.navigate("overview"),
      },
      {
        id: "nav-issues",
        label: "Go to Active Project Issues",
        group: "Navigation",
        shortcut: "g i",
        run: () => router.navigate("issues", { projectId }),
      },
      {
        id: "nav-settings",
        label: "Go to Active Project Settings",
        group: "Navigation",
        shortcut: "g s",
        run: () => router.navigate("settings", { projectId }),
      },
      {
        id: "toggle-theme",
        label: `Switch to ${mode === "dark" ? "Light" : "Dark"} Theme`,
        group: "Appearance",
        shortcut: "t",
        run: () => {
          toggleTheme();
          notify("info", `Switched to ${themeState().mode} theme`);
        },
      },
      {
        id: "toggle-offline",
        label: online ? "Simulate Offline Queue Mode" : "Reconnect Online & Replay Queue",
        group: "Runtime",
        run: () => {
          const next = !client.status().online;
          controls.setOnline(next);
          notify("info", next ? "Back online — replaying queued writes" : "Offline mode — writes will queue");
        },
      },
      {
        id: "toggle-role",
        label: `Switch RBAC Role to ${role === "admin" ? "Member (Read/Write, No Delete)" : "Admin (Full Access)"}`,
        group: "Security",
        run: () => {
          const next = runtimeState().role === "admin" ? "member" : "admin";
          void controls.setRole(next).then(() => notify("info", `RBAC role set to ${next}`));
        },
      },
      {
        id: "open-shortcuts",
        label: "Show Keyboard & Vim Shortcuts",
        group: "Help",
        shortcut: "?",
        run: () => uiState.set({ shortcutsOpen: true }),
      },
    ];

    for (const key of sidebarProjects.rows.keys()) {
      const entry = sidebarProjects.rows.get(key);
      if (entry && AsyncResult.isSuccess(entry)) {
        const proj = entry.value;
        list.push({
          id: `proj-${proj.id}`,
          label: `Open project: ${proj.name}`,
          group: "Projects",
          run: () => router.navigate("issues", { projectId: proj.id }),
        });
      }
    }

    const q = uiState().paletteQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (c) => c.label.toLowerCase().includes(q) || c.group.toLowerCase().includes(q),
    );
  };

  // Global keyboard & Vim navigation chords (auto-cleaned on unmount!)
  bindHotkeys(
    {
      "g o": () => router.navigate("overview"),
      "g i": () => router.navigate("issues", { projectId: routeState().projectId }),
      "g s": () => router.navigate("settings", { projectId: routeState().projectId }),
      "1": () => {
        const id = sidebarProjects.rows.keys()[0];
        if (id) router.navigate("issues", { projectId: id });
      },
      "2": () => {
        const id = sidebarProjects.rows.keys()[1];
        if (id) router.navigate("issues", { projectId: id });
      },
      "3": () => {
        const id = sidebarProjects.rows.keys()[2];
        if (id) router.navigate("issues", { projectId: id });
      },
      t: () => {
        toggleTheme();
        notify("info", `Switched to ${themeState().mode} theme`);
      },
      "?": () => toggleShortcuts(),
      "mod+k": {
        allowInInputs: true,
        handler: () => {
          if (uiState().paletteOpen) uiState.set({ paletteOpen: false });
          else openPalette();
        },
      },
      Escape: {
        allowInInputs: true,
        preventDefault: false,
        handler: () => {
          if (closeOverlays()) return;
          if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
            const tag = document.activeElement.tagName;
            if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
              document.activeElement.blur();
            }
          }
        },
      },
    },
    {
      onChordChange: (prefix) => uiState.set({ chord: prefix ?? "" }),
    },
  );

  // Declarative zero-flicker nested router outlet (auto-disposes on owner cleanup!)
  const outlet = routerOutlet(router, {
    services: { client, router, controls, feedback },
  });

  onCleanup(() => {
    unsubTheme();
    sidebarProjects.dispose();
  });

  return h.div([h.Class("shell")], [
    // 2px indeterminate top progress hairline driven automatically by `client.status().pendingMutations`!
    h.div(
      [
        h.Class(() => ({
          "top-progress": true,
          active: outlet.isTransitioning() || client.status().pendingMutations > 0,
        })),
        h.Attr("aria-hidden", "true"),
      ],
      [h.div([h.Class("top-progress-bar")])],
    ),

    // Persistent left sidebar
    h.aside([h.Class("sidebar")], [
      h.div([h.Class("sidebar-header")], [
        h.a([h.Class("brand"), ...routerLink(router, "overview")], [
          h.span([h.Class("brand-mark")], [PulseMarkIcon(13)]),
          h.span([], ["Pulse"]),
          h.span([h.Class("brand-tag")], ["uivm"]),
        ]),
      ]),

      h.div([h.Class("sidebar-body")], [
        h.div([h.Class("nav-section")], [
          h.div([h.Class("nav-heading")], ["Workspace"]),
          h.a(
            [
              h.Class("nav-item"),
              ...routerLink(router, "overview", undefined, undefined, { activeClass: "active" }),
            ],
            [
              OverviewGridIcon(14),
              h.span([h.Class("nav-item-label")], ["Overview"]),
              h.span([h.Class("nav-kbd")], ["g o"]),
            ],
          ),
        ]),

        h.div([h.Class("nav-section")], [
          h.div([h.Class("nav-heading")], ["Projects"]),
          h.list(sidebarProjects, {
            tag: "div",
            attrs: h.Class("nav-list"),
            render: (entry, id) =>
              h.a(
                [
                  h.Attr("data-nav-project", id),
                  h.Class("nav-item"),
                  ...routerLink(router, "issues", { projectId: id }, undefined, {
                    activeClass: "active",
                    activeIds: ["project"],
                  }),
                ],
                [
                  h.matchEntry(entry, {
                    onSuccess: (p) => [
                      h.span([h.Class("dot"), h.Style(() => ({ background: p().color }))]),
                      h.span([h.Class("nav-item-label")], [h.text(() => p().name)]),
                    ],
                  }),
                ],
              ),
          }),
        ]),
      ]),

      h.div([h.Class("sidebar-footer")], [
        h.div([h.Class("status-row")], [
          h.span([h.Class("footer-label")], ["Status"]),
          h.div([h.Class("status-indicator")], [
            h.span(
              [
                h.Class(() => ({
                  "conn-icon": true,
                  online: client.status().online,
                  offline: !client.status().online,
                })),
                h.Attr("data-connection-state", () => (client.status().online ? "online" : "offline")),
              ],
              [() => (client.status().online ? WifiIcon(13) : WifiOffIcon(13))],
            ),
            h.span(
              [
                h.Class(() => ({
                  "status-indicator-text": true,
                  online: client.status().online,
                  offline: !client.status().online,
                })),
              ],
              [
                h.text(() =>
                  client.status().online
                    ? "Live · SSE"
                    : `Offline · ${client.status().queuedMutations}`,
                ),
              ],
            ),
          ]),
        ]),
        h.div([h.Class("status-row")], [
          h.span([h.Class("footer-label")], ["Theme"]),
          h.button(
            [
              h.Type("button"),
              h.Class("theme-toggle-btn"),
              h.Attr("data-theme-toggle", "true"),
              h.Title("Toggle Dark / Light theme (shortcut: t)"),
              h.OnClick(() => toggleTheme()),
            ],
            [
              () => (themeState().mode === "dark" ? SunIcon(12) : MoonIcon(12)),
              h.span([], [h.text(() => (themeState().mode === "dark" ? "Light" : "Dark"))]),
            ],
          ),
        ]),
        h.div([h.Class("status-row")], [
          h.span([h.Class("footer-label")], ["Role"]),
          h.div([h.Class("role-segmented"), h.Role("group"), h.Attr("aria-label", "RBAC role")], [
            h.button(
              [
                h.Type("button"),
                h.Class(() => ({
                  "role-seg-btn": true,
                  active: runtimeState().role === "admin",
                })),
                h.OnClick(() => void controls.setRole("admin")),
              ],
              ["Admin"],
            ),
            h.button(
              [
                h.Type("button"),
                h.Class(() => ({
                  "role-seg-btn": true,
                  active: runtimeState().role === "member",
                })),
                h.OnClick(() => void controls.setRole("member")),
              ],
              ["Member"],
            ),
          ]),
        ]),
      ]),
    ]),

    // Main content column hosting declarative nested router outlet
    h.main([h.Class("main")], [outlet.el]),

    // Command Palette Modal (Cmd/Ctrl + K) via h.portal
    h.when(
      () => uiState().paletteOpen,
      () =>
        h.portal(document.body, () =>
          h.div(
            [
              h.Class("modal-backdrop"),
              h.Attr("data-command-palette", "true"),
              h.OnClick((e) => {
                if (e.target === e.currentTarget) uiState.set({ paletteOpen: false });
              }),
            ],
            [
              h.div([h.Class("palette-card")], [
                h.div([h.Class("palette-search-row")], [
                  SearchIcon(14),
                  h.input([
                    h.Type("text"),
                    h.Class("palette-input"),
                    h.Attr("data-palette-input", "true"),
                    h.Placeholder("Type a command or jump to a project…"),
                    h.ref((el) => {
                      paletteInputEl = el as HTMLInputElement;
                    }),
                    h.bindInput(
                      () => uiState().paletteQuery,
                      (paletteQuery) => uiState.set({ paletteQuery, paletteIndex: 0 }),
                    ),
                    h.OnKeyDown((e) => {
                      const items = buildCommands();
                      if (e.key === "ArrowDown") {
                        e.preventDefault();
                        if (items.length > 0) {
                          uiState.update((prev) => ({
                            ...prev,
                            paletteIndex: (prev.paletteIndex + 1) % items.length,
                          }));
                        }
                      } else if (e.key === "ArrowUp") {
                        e.preventDefault();
                        if (items.length > 0) {
                          uiState.update((prev) => ({
                            ...prev,
                            paletteIndex: (prev.paletteIndex - 1 + items.length) % items.length,
                          }));
                        }
                      } else if (e.key === "Enter") {
                        e.preventDefault();
                        const chosen = items[uiState().paletteIndex];
                        if (chosen) {
                          uiState.set({ paletteOpen: false });
                          chosen.run();
                        }
                      }
                    }),
                  ]),
                  h.span([h.Class("kbd")], ["esc"]),
                ]),
                h.ul([h.Class("palette-list")], [
                  () => {
                    const items = buildCommands();
                    if (items.length === 0) {
                      return h.li([h.Class("empty-box")], ["No matching commands."]);
                    }
                    return items.map((cmd, idx) =>
                      h.li([], [
                        h.button(
                          [
                            h.Type("button"),
                            h.Class(() => ({
                              "palette-item": true,
                              active: uiState().paletteIndex === idx,
                            })),
                            h.OnMouseEnter(() => uiState.set({ paletteIndex: idx })),
                            h.OnClick(() => {
                              uiState.set({ paletteOpen: false });
                              cmd.run();
                            }),
                          ],
                          [
                            h.span([h.Class("palette-item-left")], [cmd.label]),
                            h.span([h.Class("palette-group")], [cmd.group]),
                            cmd.shortcut ? h.span([h.Class("kbd")], [cmd.shortcut]) : null,
                          ],
                        ),
                      ]),
                    );
                  },
                ]),
              ]),
            ],
          ),
        ),
    ),

    // Keyboard & Vim Shortcuts Cheat-Sheet Modal (?) via h.portal
    h.when(
      () => uiState().shortcutsOpen,
      () =>
        h.portal(document.body, () =>
          h.div(
            [
              h.Class("modal-backdrop"),
              h.Attr("data-shortcuts-modal", "true"),
              h.OnClick((e) => {
                if (e.target === e.currentTarget) uiState.set({ shortcutsOpen: false });
              }),
            ],
            [
              h.div([h.Class("modal-card"), h.Style({ width: "520px" })], [
                h.div([h.Class("modal-header")], [
                  h.h2([], ["Keyboard & Vim Shortcuts"]),
                  h.button(
                    [
                      h.Type("button"),
                      h.Class("btn-icon"),
                      h.Attr("aria-label", "Close shortcuts"),
                      h.OnClick(() => uiState.set({ shortcutsOpen: false })),
                    ],
                    [CloseIcon(14)],
                  ),
                ]),
                h.div([h.Class("shortcuts-grid")], [
                  h.div([h.Class("shortcuts-col")], [
                    h.div([h.Class("shortcuts-heading")], ["Global & Navigation"]),
                    ...[
                      ["Go to Overview", ["g", "o"]],
                      ["Go to Issues", ["g", "i"]],
                      ["Go to Settings", ["g", "s"]],
                      ["Jump to Project 1–3", ["1", "3"]],
                      ["Command Palette", ["⌘", "K"]],
                      ["Toggle Theme", ["t"]],
                      ["Shortcuts Help", ["?"]],
                    ].map(([label, keys]) =>
                      h.div([h.Class("shortcut-row")], [
                        h.span([], [label as string]),
                        h.span(
                          [h.Class("shortcut-keys")],
                          (keys as string[]).map((k) => h.span([h.Class("kbd")], [k])),
                        ),
                      ]),
                    ),
                  ]),
                  h.div([h.Class("shortcuts-col")], [
                    h.div([h.Class("shortcuts-heading")], ["Issues & Detail (Vim)"]),
                    ...[
                      ["Next / Prev issue (holdable)", ["j", "k"]],
                      ["Top / Bottom", ["g g", "G"]],
                      ["Open focused issue", ["o", "↵"]],
                      ["Toggle done", ["x"]],
                      ["Cycle status", ["s"]],
                      ["Delete focused", ["d"]],
                      ["New issue / Search", ["c", "/"]],
                      ["Back from detail", ["u", "esc"]],
                    ].map(([label, keys]) =>
                      h.div([h.Class("shortcut-row")], [
                        h.span([], [label as string]),
                        h.span(
                          [h.Class("shortcut-keys")],
                          (keys as string[]).map((k) => h.span([h.Class("kbd")], [k])),
                        ),
                      ]),
                    ),
                  ]),
                ]),
              ]),
            ],
          ),
        ),
    ),

    // Pending Vim chord indicator (`g …`)
    h.when(
      () => uiState().chord !== "",
      () =>
        h.div([h.Class("chord-pill"), h.Attr("data-chord-pill", "true")], [
          h.span([h.Class("kbd")], [h.text(() => uiState().chord)]),
          h.span([h.Class("subtle")], ["awaiting next key… (o / i / s / g)"]),
        ]),
    ),

    // Bottom-left Toast stack rendered directly from the `toasts` localTable stream (0 views!)
    h.when(
      () => toastsStream.keys().length > 0 && uiState().chord === "",
      () =>
        h.list(toastsStream, {
          tag: "div",
          attrs: [h.Class("toast-stack"), h.Role("status")],
          render: (entry, id) =>
            h.matchEntry(entry, {
              onSuccess: (t) =>
                h.div([h.Class(() => `toast ${t().kind}`), h.Attr("data-toast", () => t().kind)], [
                  () =>
                    t().kind === "error"
                      ? AlertCircleIcon(14)
                      : t().kind === "success"
                        ? CheckCircleIcon(14)
                        : CommandIcon(13),
                  h.span([], [h.text(() => t().message)]),
                  h.button(
                    [
                      h.Type("button"),
                      h.Class("toast-dismiss"),
                      h.Attr("aria-label", "Dismiss notification"),
                      h.OnClick(() => dismissToast(id)),
                    ],
                    [CloseIcon(12)],
                  ),
                ]),
            }),
        }),
    ),
  ]);
}
