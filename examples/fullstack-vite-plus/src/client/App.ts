import { AsyncResult } from "@doeixd/uivm/core";
import type { IvmClient } from "@doeixd/uivm/client";
import { h, onCleanup, useStream, useValue } from "@doeixd/uivm/dom";
import { mountRouterOutlet, routerLink } from "@doeixd/uivm/router";
import { route, runtime, theme, toasts, ui } from "../shared/tables.js";
import { bindHotkeys } from "./hotkeys.js";
import { allProjectsView, toastsView } from "../shared/views.js";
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
 * Root persistent shell + zero-flicker atomic surface outlet:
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
  const toastsMounted = client.mount(toastsView);
  const themeSingleton = client.singleton(theme);
  const routeSingleton = client.singleton(route);
  const runtimeSingleton = client.singleton(runtime);
  const uiSingleton = client.singleton(ui);

  const initialTheme: "dark" | "light" =
    themeSingleton.get().mode === "light" ||
    (typeof document !== "undefined" && document.documentElement.dataset.theme === "light")
      ? "light"
      : "dark";
  if (themeSingleton.get().mode !== initialTheme) {
    themeSingleton.set({ mode: initialTheme });
  }
  if (typeof document !== "undefined") {
    document.documentElement.dataset.theme = initialTheme;
  }

  const themeState = useValue(themeSingleton);
  const routeState = useValue(routeSingleton);
  const runtimeState = useValue(runtimeSingleton);
  const uiState = useValue(uiSingleton);
  const toastsStream = useStream(toastsMounted);

  const unsubTheme = themeSingleton.subscribe((next) => {
    const mode = next.mode === "light" ? "light" : "dark";
    if (typeof document !== "undefined") {
      document.documentElement.dataset.theme = mode;
    }
  });

  const toggleTheme = () => {
    const next = themeSingleton.get().mode === "dark" ? "light" : "dark";
    themeSingleton.set({ mode: next });
    if (typeof document !== "undefined") {
      document.documentElement.dataset.theme = next;
    }
  };

  // Global toast notifications stored in UIVM `toasts` localTable + overlays in `ui` localSingleton
  let toastSeq = 0;
  let paletteInputEl: HTMLInputElement | undefined;

  const dismissToast = (id: string) => {
    client.tx.delete(toasts, id);
  };

  const notify = (kind: "error" | "success" | "info", message: string) => {
    const seq = ++toastSeq;
    const id = `toast-${seq}`;
    const existing = toastsMounted.rows.keys();
    for (const stale of existing.slice(0, Math.max(0, existing.length - 2))) {
      client.tx.delete(toasts, stale);
    }
    client.tx.insert(toasts, { id, seq, kind, message });
    const timer = setTimeout(() => dismissToast(id), kind === "error" ? 5000 : 3200);
    (timer as { unref?: () => void }).unref?.();
  };

  const openPalette = () => {
    uiSingleton.set({
      shortcutsOpen: false,
      paletteQuery: "",
      paletteIndex: 0,
      paletteOpen: true,
    });
    queueMicrotask(() => paletteInputEl?.focus());
  };

  const toggleShortcuts = () => {
    uiSingleton.update((prev) => ({
      ...prev,
      paletteOpen: false,
      shortcutsOpen: !prev.shortcutsOpen,
    }));
  };

  const feedback: FeedbackHandle = {
    notify,
    setPendingDelta(delta: number) {
      uiSingleton.update((prev) => ({
        ...prev,
        pendingOps: Math.max(0, prev.pendingOps + delta),
      }));
    },
    openPalette,
    toggleShortcuts,
  };

  const closeOverlays = () => {
    const cur = uiSingleton.get();
    if (!cur.paletteOpen && !cur.shortcutsOpen) return false;
    uiSingleton.set({ paletteOpen: false, shortcutsOpen: false });
    return true;
  };

  const buildCommands = (): PaletteCommand[] => {
    const mode = themeState().mode;
    const online = runtimeState().online;
    const role = runtimeState().role;
    const list: PaletteCommand[] = [
      {
        id: "nav-overview",
        label: "Go to Workspace Overview",
        group: "Navigation",
        shortcut: "g o",
        run: () => router.navigate({ page: "overview", projectId: router.current().projectId, issueId: "" }),
      },
      {
        id: "nav-issues",
        label: "Go to Active Project Issues",
        group: "Navigation",
        shortcut: "g i",
        run: () => router.navigate({ page: "issues", projectId: router.current().projectId, issueId: "" }),
      },
      {
        id: "nav-settings",
        label: "Go to Active Project Settings",
        group: "Navigation",
        shortcut: "g s",
        run: () => router.navigate({ page: "settings", projectId: router.current().projectId, issueId: "" }),
      },
      {
        id: "toggle-theme",
        label: `Switch to ${mode === "dark" ? "Light" : "Dark"} Theme`,
        group: "Appearance",
        shortcut: "t",
        run: () => {
          toggleTheme();
          notify("info", `Switched to ${themeSingleton.get().mode} theme`);
        },
      },
      {
        id: "toggle-offline",
        label: online ? "Simulate Offline Queue Mode" : "Reconnect Online & Replay Queue",
        group: "Runtime",
        run: () => {
          const next = !runtimeSingleton.get().online;
          controls.setOnline(next);
          notify("info", next ? "Back online — replaying queued writes" : "Offline mode — writes will queue");
        },
      },
      {
        id: "toggle-role",
        label: `Switch RBAC Role to ${role === "admin" ? "Member (Read/Write, No Delete)" : "Admin (Full Access)"}`,
        group: "Security",
        run: () => {
          const next = runtimeSingleton.get().role === "admin" ? "member" : "admin";
          void controls.setRole(next).then(() => notify("info", `RBAC role set to ${next}`));
        },
      },
      {
        id: "open-shortcuts",
        label: "Show Keyboard & Vim Shortcuts",
        group: "Help",
        shortcut: "?",
        run: () => {
          uiSingleton.set({ shortcutsOpen: true });
        },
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
          run: () => router.navigate({ page: "issues", projectId: proj.id, issueId: "" }),
        });
      }
    }

    const q = uiState().paletteQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (c) => c.label.toLowerCase().includes(q) || c.group.toLowerCase().includes(q),
    );
  };

  // Global keyboard & Vim navigation chords (automatically torn down on owner cleanup!)
  bindHotkeys(
    {
      "g o": () =>
        router.navigate({ page: "overview", projectId: router.current().projectId, issueId: "" }),
      "g i": () =>
        router.navigate({ page: "issues", projectId: router.current().projectId, issueId: "" }),
      "g s": () =>
        router.navigate({ page: "settings", projectId: router.current().projectId, issueId: "" }),
      "1": () => {
        const id = sidebarProjects.rows.keys()[0];
        if (id) router.navigate({ page: "issues", projectId: id, issueId: "" });
      },
      "2": () => {
        const id = sidebarProjects.rows.keys()[1];
        if (id) router.navigate({ page: "issues", projectId: id, issueId: "" });
      },
      "3": () => {
        const id = sidebarProjects.rows.keys()[2];
        if (id) router.navigate({ page: "issues", projectId: id, issueId: "" });
      },
      t: () => {
        toggleTheme();
        notify("info", `Switched to ${themeSingleton.get().mode} theme`);
      },
      "?": () => {
        toggleShortcuts();
      },
      "mod+k": {
        allowInInputs: true,
        handler: () => {
          if (uiSingleton.get().paletteOpen) {
            uiSingleton.set({ paletteOpen: false });
          } else {
            openPalette();
          }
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
      onChordChange: (prefix) => {
        uiSingleton.set({ chord: prefix ?? "" });
      },
    },
  );

  // Nested zero-flicker router outlet with persistent ProjectLayout + live BFCache
  const outlet = h.div([h.Class("route-outlet")]);
  const services = { router, controls, feedback };
  const outletHandle = mountRouterOutlet(outlet, router.ivm, { services });

  onCleanup(() => {
    unsubTheme();
    outletHandle.dispose();
    sidebarProjects.dispose();
    toastsMounted.dispose();
  });

  return h.div([h.Class("shell")], [
    // 2px indeterminate top progress hairline during cut transitions or pending writes
    h.div(
      [
        h.Class(() => ({
          "top-progress": true,
          active: outletHandle.isTransitioning() || uiState().pendingOps > 0,
        })),
        h.Attr("aria-hidden", "true"),
      ],
      [h.div([h.Class("top-progress-bar")])],
    ),

    // Persistent left sidebar
    h.aside([h.Class("sidebar")], [
      h.div([h.Class("sidebar-header")], [
        h.a(
          [
            h.Class("brand"),
            ...routerLink(router.ivm, "overview"),
          ],
          [
            h.span([h.Class("brand-mark")], [PulseMarkIcon(13)]),
            h.span([], ["Pulse"]),
            h.span([h.Class("brand-tag")], ["uivm"]),
          ],
        ),
      ]),

      h.div([h.Class("sidebar-body")], [
        h.div([h.Class("nav-section")], [
          h.div([h.Class("nav-heading")], ["Workspace"]),
          h.a(
            [
              h.Class(() => ({
                "nav-item": true,
                active: routeState().page === "overview",
              })),
              ...routerLink(router.ivm, "overview"),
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
                  h.Class(() => ({
                    "nav-item": true,
                    active: routeState().page !== "overview" && routeState().projectId === id,
                  })),
                  ...routerLink(router.ivm, "issues", { projectId: id }),
                ],
                [
                  h.matchEntry(entry, {
                    onSuccess: (p) => [
                      h.span([
                        h.Class("dot"),
                        h.Style(() => ({ background: p().color })),
                      ]),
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
                  online: runtimeState().online,
                  offline: !runtimeState().online,
                })),
                h.Attr("data-connection-state", () => (runtimeState().online ? "online" : "offline")),
              ],
              [() => (runtimeState().online ? WifiIcon(13) : WifiOffIcon(13))],
            ),
            h.span(
              [
                h.Class(() => ({
                  "status-indicator-text": true,
                  online: runtimeState().online,
                  offline: !runtimeState().online,
                })),
              ],
              [
                h.text(() =>
                  runtimeState().online
                    ? "Live · SSE"
                    : `Offline · ${runtimeState().queuedCount}`,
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

    // Main content column hosting nested router outlet (OverviewPage | ProjectLayout -> Issues/Detail/Settings)
    h.main([h.Class("main")], [outlet]),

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
                if (e.target === e.currentTarget) {
                  uiSingleton.set({ paletteOpen: false });
                }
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
                      (paletteQuery) => {
                        uiSingleton.set({ paletteQuery, paletteIndex: 0 });
                      },
                    ),
                    h.OnKeyDown((e) => {
                      const items = buildCommands();
                      if (e.key === "ArrowDown") {
                        e.preventDefault();
                        if (items.length > 0) {
                          uiSingleton.update((prev) => ({
                            ...prev,
                            paletteIndex: (prev.paletteIndex + 1) % items.length,
                          }));
                        }
                      } else if (e.key === "ArrowUp") {
                        e.preventDefault();
                        if (items.length > 0) {
                          uiSingleton.update((prev) => ({
                            ...prev,
                            paletteIndex: (prev.paletteIndex - 1 + items.length) % items.length,
                          }));
                        }
                      } else if (e.key === "Enter") {
                        e.preventDefault();
                        const chosen = items[uiSingleton.get().paletteIndex];
                        if (chosen) {
                          uiSingleton.set({ paletteOpen: false });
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
                            h.OnMouseEnter(() => {
                              uiSingleton.set({ paletteIndex: idx });
                            }),
                            h.OnClick(() => {
                              uiSingleton.set({ paletteOpen: false });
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
                if (e.target === e.currentTarget) {
                  uiSingleton.set({ shortcutsOpen: false });
                }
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
                      h.OnClick(() => {
                        uiSingleton.set({ shortcutsOpen: false });
                      }),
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

    // Bottom-left Toast notification stack powered by local-only `toastsView`
    h.when(
      () => toastsStream.count() > 0 && uiState().chord === "",
      () =>
        h.list(toastsMounted, {
          tag: "div",
          attrs: [h.Class("toast-stack"), h.Role("status")],
          disposeStream: false,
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
