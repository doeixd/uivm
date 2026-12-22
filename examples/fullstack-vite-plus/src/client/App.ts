import { createSignal, onCleanup } from "solid-js";
import { AsyncResult } from "@doeixd/uivm/core";
import type { IvmClient } from "@doeixd/uivm/client";
import {
  createSurfaceOutlet,
  flush,
  h,
} from "@doeixd/uivm/dom";
import { theme, ui } from "../shared/tables.js";
import { bindHotkeys } from "./hotkeys.js";
import { activeProjectView, allProjectsView } from "../shared/views.js";
import {
  type AppControls,
  type FeedbackHandle,
  type PulseRouter,
} from "./router.js";
import {
  AlertCircleIcon,
  CheckCircleIcon,
  CloseIcon,
  CommandIcon,
  IssuesIcon,
  MoonIcon,
  OverviewGridIcon,
  PulseMarkIcon,
  SearchIcon,
  SettingsIcon,
  SunIcon,
  WifiIcon,
  WifiOffIcon,
} from "./icons.js";
import { OverviewPage } from "./surfaces/OverviewPage.js";
import { IssuesPage } from "./surfaces/IssuesPage.js";
import { IssueDetailPage } from "./surfaces/IssueDetailPage.js";
import { SettingsPage } from "./surfaces/SettingsPage.js";

interface ToastItem {
  readonly id: number;
  readonly kind: "error" | "success" | "info";
  readonly message: string;
}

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
  const headerProject = client.mount(activeProjectView);
  const themeSingleton = client.singleton(theme);
  const uiSingleton = client.singleton(ui);

  const initialTheme: "dark" | "light" =
    themeSingleton.get().mode === "light" ||
    (typeof document !== "undefined" && document.documentElement.dataset.theme === "light")
      ? "light"
      : "dark";
  const [themeMode, setThemeMode] = createSignal<"dark" | "light">(initialTheme);
  if (typeof document !== "undefined") {
    document.documentElement.dataset.theme = initialTheme;
  }

  const unsubTheme = themeSingleton.subscribe((next) => {
    const mode = next.mode === "light" ? "light" : "dark";
    setThemeMode(mode);
    if (typeof document !== "undefined") {
      document.documentElement.dataset.theme = mode;
    }
    flush();
  });

  const toggleTheme = () => {
    const next = themeMode() === "dark" ? "light" : "dark";
    themeSingleton.set({ mode: next });
    if (typeof document !== "undefined") {
      document.documentElement.dataset.theme = next;
    }
    setThemeMode(next);
    flush();
  };

  // Global toast notifications + pending mutation counter (drives top progress bar)
  let toastSeq = 0;
  const [toasts, setToasts] = createSignal<readonly ToastItem[]>([]);
  const [pendingOps, setPendingOps] = createSignal(0);
  const [chordPrefix, setChordPrefix] = createSignal<string | null>(null);
  const [paletteOpen, setPaletteOpen] = createSignal(false);
  const [paletteQuery, setPaletteQuery] = createSignal("");
  const [paletteIndex, setPaletteIndex] = createSignal(0);
  const [shortcutsOpen, setShortcutsOpen] = createSignal(false);
  let paletteInputEl: HTMLInputElement | undefined;

  const dismissToast = (id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
    flush();
  };

  const notify = (kind: "error" | "success" | "info", message: string) => {
    const id = ++toastSeq;
    setToasts((prev) => [...prev.slice(-2), { id, kind, message }]);
    flush();
    const timer = setTimeout(() => dismissToast(id), kind === "error" ? 5000 : 3200);
    (timer as { unref?: () => void }).unref?.();
  };

  const feedback: FeedbackHandle = {
    notify,
    setPendingDelta(delta: number) {
      setPendingOps((n) => Math.max(0, n + delta));
      flush();
    },
  };

  const openPalette = () => {
    setShortcutsOpen(false);
    setPaletteQuery("");
    setPaletteIndex(0);
    setPaletteOpen(true);
    flush();
    queueMicrotask(() => paletteInputEl?.focus());
  };

  const closeOverlays = () => {
    let closedAny = false;
    if (paletteOpen()) {
      setPaletteOpen(false);
      closedAny = true;
    }
    if (shortcutsOpen()) {
      setShortcutsOpen(false);
      closedAny = true;
    }
    if (closedAny) flush();
    return closedAny;
  };

  const buildCommands = (): PaletteCommand[] => {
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
        label: `Switch to ${themeMode() === "dark" ? "Light" : "Dark"} Theme`,
        group: "Appearance",
        shortcut: "t",
        run: () => {
          toggleTheme();
          notify("info", `Switched to ${themeMode()} theme`);
        },
      },
      {
        id: "toggle-offline",
        label: controls.online() ? "Simulate Offline Queue Mode" : "Reconnect Online & Replay Queue",
        group: "Runtime",
        run: () => {
          const next = !controls.online();
          controls.setOnline(next);
          notify("info", next ? "Back online — replaying queued writes" : "Offline mode — writes will queue");
        },
      },
      {
        id: "toggle-role",
        label: `Switch RBAC Role to ${controls.role() === "admin" ? "Member (Read/Write, No Delete)" : "Admin (Full Access)"}`,
        group: "Security",
        run: () => {
          const next = controls.role() === "admin" ? "member" : "admin";
          void controls.setRole(next).then(() => notify("info", `RBAC role set to ${next}`));
        },
      },
      {
        id: "open-shortcuts",
        label: "Show Keyboard & Vim Shortcuts",
        group: "Help",
        shortcut: "?",
        run: () => {
          setShortcutsOpen(true);
          flush();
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

    const q = paletteQuery().trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (c) => c.label.toLowerCase().includes(q) || c.group.toLowerCase().includes(q),
    );
  };

  // Global keyboard & Vim navigation chords (automatically torn down on Solid 2.0 onCleanup!)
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
        notify("info", `Switched to ${themeMode()} theme`);
      },
      "?": () => {
        setPaletteOpen(false);
        setShortcutsOpen((v) => !v);
        flush();
      },
      "mod+k": {
        allowInInputs: true,
        handler: () => {
          if (paletteOpen()) {
            setPaletteOpen(false);
            flush();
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
        setChordPrefix(prefix);
        uiSingleton.set({ chord: prefix ?? "" });
        flush();
      },
    },
  );

  // Zero-flicker atomic surface outlet (mounts next surface off-DOM, swaps in 1 frame!)
  const outlet = h.div([h.Class("route-outlet")]);
  const services = { router, controls, feedback };
  const outletHandle = createSurfaceOutlet(
    outlet,
    () => router.current(),
    (current) => {
      if (current.page === "overview") return { surface: OverviewPage };
      if (current.page === "issues") return { surface: IssuesPage };
      if (current.page === "issueDetail") return { surface: IssueDetailPage };
      if (current.page === "settings") return { surface: SettingsPage };
      return undefined;
    },
    client,
    {
      services,
      key: (r) => r.page,
    },
  );

  onCleanup(() => {
    unsubTheme();
    outletHandle.dispose();
    sidebarProjects.dispose();
    headerProject.dispose();
  });

  return h.div([h.Class("shell")], [
    // 2px indeterminate top progress hairline during cut transitions or pending writes
    h.div(
      [
        h.Class(() => ({
          "top-progress": true,
          active: outletHandle.isTransitioning() || pendingOps() > 0,
        })),
        h.Attr("aria-hidden", "true"),
      ],
      [h.div([h.Class("top-progress-bar")])],
    ),

    // Persistent left sidebar
    h.aside([h.Class("sidebar")], [
      h.div([h.Class("sidebar-header")], [
        h.button(
          [
            h.Type("button"),
            h.Class("brand"),
            h.OnClick(() => router.navigate({ page: "overview", projectId: "p-core", issueId: "" })),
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
          h.button(
            [
              h.Type("button"),
              h.Class(() => ({
                "nav-item": true,
                active: router.current().page === "overview",
              })),
              h.OnClick(() =>
                router.navigate({
                  page: "overview",
                  projectId: router.current().projectId,
                  issueId: "",
                }),
              ),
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
                  online: controls.online(),
                  offline: !controls.online(),
                })),
                h.Attr("data-connection-state", () => (controls.online() ? "online" : "offline")),
              ],
              [() => (controls.online() ? WifiIcon(13) : WifiOffIcon(13))],
            ),
            h.span(
              [
                h.Class(() => ({
                  "status-indicator-text": true,
                  online: controls.online(),
                  offline: !controls.online(),
                })),
              ],
              [
                h.text(() =>
                  controls.online()
                    ? "Live · SSE"
                    : `Offline · ${controls.queuedCount()}`,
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
              () => (themeMode() === "dark" ? SunIcon(12) : MoonIcon(12)),
              h.span([], [h.text(() => (themeMode() === "dark" ? "Light" : "Dark"))]),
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
                  active: controls.role() === "admin",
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
                  active: controls.role() === "member",
                })),
                h.OnClick(() => void controls.setRole("member")),
              ],
              ["Member"],
            ),
          ]),
        ]),
      ]),
    ]),

    // Main content column with ALWAYS-PRESENT 48px sticky header aligned to exact page container edges
    h.main([h.Class("main")], [
      h.header([h.Class("project-header")], [
        h.div([h.Class("project-header-inner")], [
          h.div([h.Class("project-header-title")], [
            h.button(
              [
                h.Type("button"),
                h.Class("header-crumb-link"),
                h.OnClick(() =>
                  router.navigate({
                    page: "overview",
                    projectId: router.current().projectId,
                    issueId: "",
                  }),
                ),
              ],
              ["Workspace"],
            ),
            h.span([h.Class("crumb-sep")], ["/"]),
            h.when(
              () => router.current().page === "overview",
              () => h.span([h.Class("header-project-name")], ["Overview"]),
              () =>
                h.matchOne(headerProject, {
                  onEmpty: () => h.span([h.Class("header-project-name")], ["Project"]),
                  onSuccess: (p) => [
                    h.span([h.Class("dot"), h.Style(() => ({ background: p().color }))]),
                    h.span([h.Class("header-project-name")], [h.text(() => p().name)]),
                  ],
                }),
            ),
          ]),
          h.div([h.Class("header-actions")], [
            h.when(
              () => router.current().page !== "overview",
              () =>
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
                    [IssuesIcon(13), h.span([], ["Issues"])],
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
                    [SettingsIcon(13), h.span([], ["Settings"])],
                  ),
                ]),
            ),
            h.when(
              () => router.current().page !== "overview",
              () => h.span([h.Class("header-divider"), h.Attr("aria-hidden", "true")]),
            ),
            h.button(
              [
                h.Type("button"),
                h.Class("header-cmd-btn"),
                h.Attr("data-open-palette", "true"),
                h.Title("Command Palette (Ctrl/Cmd + K)"),
                h.OnClick(() => openPalette()),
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
                h.OnClick(() => {
                  setShortcutsOpen((v) => !v);
                  flush();
                }),
              ],
              ["?"],
            ),
          ]),
        ]),
      ]),
      outlet,
    ]),

    // Command Palette Modal (Cmd/Ctrl + K) via h.portal
    h.when(
      () => paletteOpen(),
      () =>
        h.portal(document.body, () =>
          h.div(
            [
              h.Class("modal-backdrop"),
              h.Attr("data-command-palette", "true"),
              h.OnClick((e) => {
                if (e.target === e.currentTarget) {
                  setPaletteOpen(false);
                  flush();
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
                      () => paletteQuery(),
                      (v) => {
                        setPaletteQuery(v);
                        setPaletteIndex(0);
                        flush();
                      },
                    ),
                    h.OnKeyDown((e) => {
                      const items = buildCommands();
                      if (e.key === "ArrowDown") {
                        e.preventDefault();
                        if (items.length > 0) setPaletteIndex((i) => (i + 1) % items.length);
                        flush();
                      } else if (e.key === "ArrowUp") {
                        e.preventDefault();
                        if (items.length > 0)
                          setPaletteIndex((i) => (i - 1 + items.length) % items.length);
                        flush();
                      } else if (e.key === "Enter") {
                        e.preventDefault();
                        const chosen = items[paletteIndex()];
                        if (chosen) {
                          setPaletteOpen(false);
                          flush();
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
                              active: paletteIndex() === idx,
                            })),
                            h.OnMouseEnter(() => {
                              setPaletteIndex(idx);
                              flush();
                            }),
                            h.OnClick(() => {
                              setPaletteOpen(false);
                              flush();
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
      () => shortcutsOpen(),
      () =>
        h.portal(document.body, () =>
          h.div(
            [
              h.Class("modal-backdrop"),
              h.Attr("data-shortcuts-modal", "true"),
              h.OnClick((e) => {
                if (e.target === e.currentTarget) {
                  setShortcutsOpen(false);
                  flush();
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
                        setShortcutsOpen(false);
                        flush();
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
                      ["Next / Prev issue", ["j", "k"]],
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
      () => chordPrefix() !== null,
      () =>
        h.div([h.Class("chord-pill"), h.Attr("data-chord-pill", "true")], [
          h.span([h.Class("kbd")], [h.text(() => chordPrefix() ?? "")]),
          h.span([h.Class("subtle")], ["awaiting next key… (o / i / s / g)"]),
        ]),
    ),

    // Bottom-left Toast notification stack
    h.when(
      () => toasts().length > 0 && chordPrefix() === null,
      () =>
        h.div([h.Class("toast-stack"), h.Role("status")], [
          () =>
            toasts().map((t) =>
              h.div([h.Class(`toast ${t.kind}`), h.Attr("data-toast", t.kind)], [
                t.kind === "error"
                  ? AlertCircleIcon(14)
                  : t.kind === "success"
                    ? CheckCircleIcon(14)
                    : CommandIcon(13),
                h.span([], [t.message]),
                h.button(
                  [
                    h.Type("button"),
                    h.Class("toast-dismiss"),
                    h.Attr("aria-label", "Dismiss notification"),
                    h.OnClick(() => dismissToast(t.id)),
                  ],
                  [CloseIcon(12)],
                ),
              ]),
            ),
        ]),
    ),
  ]);
}
