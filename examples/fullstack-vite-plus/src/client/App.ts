import type { IvmClient } from "@doeixd/uivm/client";
import { bindHotkeys, effect, h, onCleanup, row } from "@doeixd/uivm/dom";
import { routerLink, routerOutlet } from "@doeixd/uivm/router";
import { runtime, theme, toasts, ui } from "../shared/tables.js";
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

const GLOBAL_SHORTCUTS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["Go to Overview", ["g", "o"]],
  ["Go to Issues", ["g", "i"]],
  ["Go to Settings", ["g", "s"]],
  ["Jump to Project 1–3", ["1", "3"]],
  ["Command Palette", ["⌘", "K"]],
  ["Toggle Theme", ["t"]],
  ["Shortcuts Help", ["?"]],
];

const ISSUE_SHORTCUTS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["Next / Prev issue (holdable)", ["j", "k"]],
  ["Top / Bottom", ["g g", "G"]],
  ["Open focused issue", ["o", "↵"]],
  ["Toggle done", ["x"]],
  ["Cycle status", ["s"]],
  ["Delete focused", ["d"]],
  ["New issue / Search", ["c", "/"]],
  ["Back from detail", ["u", "esc"]],
];

export type PulseAppOutlet = ReturnType<typeof routerOutlet>;

export interface PulseAppOptions {
  /** Optional hook to receive the root `routerOutlet` handle (e.g. for dev-only DevTools Navigation lane). */
  readonly onOutlet?: (outlet: PulseAppOutlet) => void;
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
  options?: PulseAppOptions,
): HTMLElement {
  const sidebarProjects = client.mount(allProjectsView);
  const toastsStream = client.localStream(toasts);
  const themeState = client.singleton(theme);
  const runtimeState = client.singleton(runtime);
  const uiState = client.singleton(ui);

  const initialTheme: "dark" | "light" =
    themeState.get().mode === "light" ||
    (typeof document !== "undefined" && document.documentElement.dataset.theme === "light")
      ? "light"
      : "dark";
  if (themeState.get().mode !== initialTheme) themeState.set({ mode: initialTheme });

  let themeSwitchRaf1: number | undefined;
  let themeSwitchRaf2: number | undefined;
  const clearThemeSwitchRafs = () => {
    if (typeof cancelAnimationFrame === "function") {
      if (themeSwitchRaf1 !== undefined) cancelAnimationFrame(themeSwitchRaf1);
      if (themeSwitchRaf2 !== undefined) cancelAnimationFrame(themeSwitchRaf2);
    }
    themeSwitchRaf1 = undefined;
    themeSwitchRaf2 = undefined;
  };

  effect(() => {
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    const next = themeState().mode === "light" ? "light" : "dark";
    if (root.dataset.theme === next) return;
    clearThemeSwitchRafs();
    root.classList.add("theme-switching");
    root.dataset.theme = next;
    // Commit updated CSS custom properties synchronously with transitions disabled
    void root.offsetWidth;
    if (typeof requestAnimationFrame === "function") {
      themeSwitchRaf1 = requestAnimationFrame(() => {
        themeSwitchRaf1 = undefined;
        themeSwitchRaf2 = requestAnimationFrame(() => {
          themeSwitchRaf2 = undefined;
          root.classList.remove("theme-switching");
        });
      });
    } else {
      root.classList.remove("theme-switching");
    }
  });

  onCleanup(() => {
    clearThemeSwitchRafs();
    if (typeof document !== "undefined") {
      document.documentElement.classList.remove("theme-switching");
    }
  });

  const toggleTheme = () => {
    themeState.set({ mode: themeState().mode === "dark" ? "light" : "dark" });
  };

  let paletteInputEl: HTMLInputElement | undefined;

  const dismissToast = (id: string) => client.tx.delete(toasts, id);

  // `toasts` localTable handles defaultId, seq defaults, maxRows: 3 FIFO eviction, and ttlMs auto-expiry!
  const notify = (kind: "error" | "success" | "info", message: string) => {
    client.tx.insert(toasts, { kind, message });
  };

  const openPalette = () => {
    uiState.set({
      shortcutsOpen: false,
      paletteQuery: "",
      paletteIndex: 0,
      paletteOpen: true,
    });
  };

  const toggleShortcuts = () => {
    uiState.update((prev) => ({
      ...prev,
      paletteOpen: false,
      shortcutsOpen: !prev.shortcutsOpen,
    }));
  };

  const feedback: FeedbackHandle = { notify, openPalette, toggleShortcuts };

  const setDelay = (delayMs: number) => {
    runtimeState.set({ apiDelayMs: delayMs });
    if (controls.setApiDelay) {
      void controls.setApiDelay(delayMs);
    }
  };

  const buildCommands = (): PaletteCommand[] => {
    const mode = themeState().mode;
    const online = client.status().online;
    const role = runtimeState().role;
    const apiDelayMs = runtimeState().apiDelayMs;
    const projectId = router.params().projectId || "p-core";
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
          notify(
            "info",
            next ? "Back online — replaying queued writes" : "Offline mode — writes will queue",
          );
        },
      },
      {
        id: "toggle-delay",
        label:
          apiDelayMs > 0
            ? `Disable Artificial API Delay (currently +${apiDelayMs}ms)`
            : "Enable Artificial API Delay (+400ms)",
        group: "Runtime",
        run: () => {
          const next = apiDelayMs > 0 ? 0 : 400;
          setDelay(next);
          notify("info", next > 0 ? `API delay enabled (+${next}ms)` : "API delay disabled (0ms)");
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

    for (const proj of sidebarProjects.values()) {
      list.push({
        id: `proj-${proj.id}`,
        label: `Open project: ${proj.name}`,
        group: "Projects",
        run: () => router.navigate("issues", { projectId: proj.id }),
      });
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
      "g i": () => router.navigate("issues", { projectId: router.params().projectId || "p-core" }),
      "g s": () => router.navigate("settings", { projectId: router.params().projectId || "p-core" }),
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

  // Declarative zero-flicker nested router outlet with progressive hold/indicator policy & route-level fault isolation!
  const outlet = routerOutlet(router, {
    services: { client, router, controls, feedback },
    transition: {
      holdMs: 150,
      indicatorDelayMs: 50,
      minimumIndicatorMs: 100,
    },
    errorFallback: ({ error, reset }) =>
      h.div(
        { class: "page" },
        h.div(
          { class: "empty-box", role: "alert" },
          AlertCircleIcon(16),
          h.p(`Route error: ${error instanceof Error ? error.message : String(error)}`),
          h.button({ type: "button", class: "btn btn-sm", onClick: reset }, "Retry"),
        ),
      ),
  });
  options?.onOutlet?.(outlet);

  onCleanup(() => {
    sidebarProjects.dispose();
    toastsStream.dispose?.();
  });

  return h.div(
    { class: "shell" },
    // 2px indeterminate top progress hairline driven strictly by navigation transitions (never row mutations!)
    h.div(
      {
        class: () => ({
          "top-progress": true,
          active: outlet.transition().indicatorVisible,
        }),
        "aria-hidden": "true",
      },
      h.div({ class: "top-progress-bar" }),
    ),

    // Persistent left sidebar
    h.aside(
      { class: "sidebar" },
      h.div(
        { class: "sidebar-header" },
        h.a(
          { class: "brand", attrs: routerLink(router, "overview") },
          h.span({ class: "brand-mark" }, PulseMarkIcon(13)),
          h.span("Pulse"),
          h.span({ class: "brand-tag" }, "uivm"),
        ),
      ),

      h.div(
        { class: "sidebar-body" },
        h.div(
          { class: "nav-section" },
          h.div({ class: "nav-heading" }, "Workspace"),
          h.a(
            {
              class: "nav-item",
              attrs: routerLink(router, "overview", undefined, undefined, { activeClass: "active" }),
            },
            OverviewGridIcon(14),
            h.span({ class: "nav-item-label" }, "Overview"),
            h.span({ class: "nav-kbd" }, "g o"),
          ),
        ),

        h.div(
          { class: "nav-section" },
          h.div({ class: "nav-heading" }, "Projects"),
          h.for(sidebarProjects, {
            tag: "div",
            itemTag: "a",
            attrs: { class: "nav-list" },
            itemAttrs: (id) => ({
              "data-nav-project": id,
              class: "nav-item",
              attrs: routerLink(router, "issues", { projectId: id }, undefined, {
                activeClass: "active",
                activeIds: ["project"],
              }),
            }),
            render: (p) => [
              h.span({ class: "dot", style: () => ({ background: p().color }) }),
              h.span({ class: "nav-item-label" }, () => p().name),
            ],
          }),
        ),
      ),

      h.div(
        { class: "sidebar-footer" },
        h.div(
          { class: "status-row" },
          h.span({ class: "footer-label" }, "Status"),
          h.div(
            { class: "status-indicator" },
            h.span(
              {
                class: () => ({
                  "conn-icon": true,
                  online: client.status().online,
                  offline: !client.status().online,
                }),
                "data-connection-state": () => (client.status().online ? "online" : "offline"),
              },
              () => (client.status().online ? WifiIcon(13) : WifiOffIcon(13)),
            ),
            h.span(
              {
                class: () => ({
                  "status-indicator-text": true,
                  online: client.status().online,
                  offline: !client.status().online,
                }),
                "data-mutation-status": () =>
                  client.status().pendingMutations > 0 ? "saving" : "idle",
              },
              () => {
                const st = client.status();
                const delay = runtimeState().apiDelayMs;
                if (!st.online) return `Offline · ${st.queuedMutations}`;
                if (st.pendingMutations > 0) return `Saving · ${st.pendingMutations}`;
                if (delay > 0) return `Live · +${delay}ms`;
                return "Live · SSE";
              },
            ),
          ),
        ),
        h.div(
          { class: "status-row" },
          h.span({ class: "footer-label" }, "Theme"),
          h.button(
            {
              type: "button",
              class: "theme-toggle-btn",
              "data-theme-toggle": "true",
              title: "Toggle Dark / Light theme (shortcut: t)",
              onClick: () => toggleTheme(),
            },
            () => (themeState().mode === "dark" ? SunIcon(12) : MoonIcon(12)),
            h.span(() => (themeState().mode === "dark" ? "Light" : "Dark")),
          ),
        ),
        h.div(
          { class: "status-row" },
          h.span({ class: "footer-label" }, "API Delay"),
          h.div(
            { class: "role-segmented", role: "group", "aria-label": "Artificial API delay" },
            ...([
              [0, "Off"],
              [350, "350ms"],
              [900, "900ms"],
            ] as const).map(([ms, label]) =>
              h.button(
                {
                  type: "button",
                  "data-api-delay": String(ms),
                  class: () => ({
                    "role-seg-btn": true,
                    active: runtimeState().apiDelayMs === ms,
                  }),
                  onClick: () => setDelay(ms),
                },
                label,
              ),
            ),
          ),
        ),
        h.div(
          { class: "status-row" },
          h.span({ class: "footer-label" }, "Role"),
          h.div(
            { class: "role-segmented", role: "group", "aria-label": "RBAC role" },
            h.button(
              {
                type: "button",
                class: () => ({
                  "role-seg-btn": true,
                  active: runtimeState().role === "admin",
                }),
                onClick: () => void controls.setRole("admin"),
              },
              "Admin",
            ),
            h.button(
              {
                type: "button",
                class: () => ({
                  "role-seg-btn": true,
                  active: runtimeState().role === "member",
                }),
                onClick: () => void controls.setRole("member"),
              },
              "Member",
            ),
          ),
        ),
      ),
    ),

    // Main content column hosting declarative nested router outlet
    h.main({ class: "main" }, outlet.el),

    // Command Palette Modal (Cmd/Ctrl + K) via accessible `h.dialog`
    h.dialog({
      open: () => uiState().paletteOpen,
      onClose: () => uiState.set({ paletteOpen: false }),
      backdropClass: "modal-backdrop",
      ariaLabel: "Command Palette",
      initialFocus: () => paletteInputEl,
      content: () =>
        h.div(
          { class: "palette-card", "data-command-palette": "true" },
          h.div(
            { class: "palette-search-row" },
            SearchIcon(14),
            h.input({
              type: "text",
              class: "palette-input",
              "data-palette-input": "true",
              placeholder: "Type a command or jump to a project…",
              ref: (el) => {
                paletteInputEl = el;
              },
              value: () => uiState().paletteQuery,
              onInput: (paletteQuery) => uiState.set({ paletteQuery, paletteIndex: 0 }),
              onKeyDown: (e) => {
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
              },
            }),
            h.span({ class: "kbd" }, "esc"),
          ),
          h.ul(
            { class: "palette-list" },
            h.for(buildCommands, {
              keyed: (cmd) => cmd.id,
              fallback: () => h.li({ class: "empty-box" }, "No matching commands."),
              render: (cmd, idx) =>
                h.li(
                  h.button(
                    {
                      type: "button",
                      class: () => ({
                        "palette-item": true,
                        active: uiState().paletteIndex === idx(),
                      }),
                      onMouseEnter: () => uiState.set({ paletteIndex: idx() }),
                      onClick: () => {
                        uiState.set({ paletteOpen: false });
                        cmd().run();
                      },
                    },
                    h.span({ class: "palette-item-left" }, () => cmd().label),
                    h.span({ class: "palette-group" }, () => cmd().group),
                    h.show(
                      () => cmd().shortcut,
                      (shortcut) => h.span({ class: "kbd" }, shortcut),
                    ),
                  ),
                ),
            }),
          ),
        ),
    }),

    // Keyboard & Vim Shortcuts Cheat-Sheet Modal (?) via accessible `h.dialog`
    h.dialog({
      open: () => uiState().shortcutsOpen,
      onClose: () => uiState.set({ shortcutsOpen: false }),
      backdropClass: "modal-backdrop",
      ariaLabel: "Keyboard & Vim Shortcuts",
      content: () =>
        h.div(
          {
            class: "modal-card",
            "data-shortcuts-modal": "true",
            style: { width: "520px" },
          },
          h.div(
            { class: "modal-header" },
            h.h2("Keyboard & Vim Shortcuts"),
            h.button(
              {
                type: "button",
                class: "btn-icon",
                "aria-label": "Close shortcuts",
                onClick: () => uiState.set({ shortcutsOpen: false }),
              },
              CloseIcon(14),
            ),
          ),
          h.div(
            { class: "shortcuts-grid" },
            h.div(
              { class: "shortcuts-col" },
              h.div({ class: "shortcuts-heading" }, "Global & Navigation"),
              ...GLOBAL_SHORTCUTS.map(([label, keys]) =>
                h.div(
                  { class: "shortcut-row" },
                  h.span(label),
                  h.span(
                    { class: "shortcut-keys" },
                    ...keys.map((k) => h.span({ class: "kbd" }, k)),
                  ),
                ),
              ),
            ),
            h.div(
              { class: "shortcuts-col" },
              h.div({ class: "shortcuts-heading" }, "Issues & Detail (Vim)"),
              ...ISSUE_SHORTCUTS.map(([label, keys]) =>
                h.div(
                  { class: "shortcut-row" },
                  h.span(label),
                  h.span(
                    { class: "shortcut-keys" },
                    ...keys.map((k) => h.span({ class: "kbd" }, k)),
                  ),
                ),
              ),
            ),
          ),
        ),
    }),

    // Pending Vim chord indicator (`g …`)
    h.show(
      () => uiState().chord,
      (chord) =>
        h.div(
          { class: "chord-pill", "data-chord-pill": "true" },
          h.span({ class: "kbd" }, chord),
          h.span({ class: "subtle" }, "awaiting next key… (o / i / s / g)"),
        ),
    ),

    // Bottom-left Toast stack rendered directly from the `toasts` localTable stream (0 views!)
    h.show(
      () => toastsStream.keys().length > 0 && uiState().chord === "",
      () =>
        h.for(toastsStream, {
          tag: "div",
          itemTag: "div",
          disposeStream: false,
          attrs: { class: "toast-stack", role: "status" },
          itemAttrs: (id) => {
            const toastLens = row(toastsStream, id);
            return {
              class: () => `toast ${toastLens()?.kind ?? "info"}`,
              "data-toast": () => toastLens()?.kind ?? "info",
            };
          },
          render: (t, id) => [
            () =>
              t().kind === "error"
                ? AlertCircleIcon(14)
                : t().kind === "success"
                  ? CheckCircleIcon(14)
                  : CommandIcon(13),
            h.span(() => t().message),
            h.button(
              {
                type: "button",
                class: "toast-dismiss",
                "aria-label": "Dismiss notification",
                onClick: () => dismissToast(id),
              },
              CloseIcon(12),
            ),
          ],
        }),
    ),
  );
}
