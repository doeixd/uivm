import { untrack } from "solid-js";
import type { IvmClient } from "@doeixd/uivm/client";
import { bindHotkeys, effect, h, onCleanup, row } from "@doeixd/uivm/dom";
import { routerLink, routerOutlet } from "@doeixd/uivm/router";
import { runtime, theme, toasts, ui } from "../shared/tables.js";
import { allProjectsView } from "../shared/views.js";
import { createIssueWarmingCoordinator, workspaceWarming } from "./issue-warming.js";
import {
  type AppControls,
  type FeedbackHandle,
  type IssueWarmingCoordinator,
  type PulseRouter,
} from "./services.js";
import {
  AlertCircleIcon,
  ArrowUpRightIcon,
  CheckCircleIcon,
  CloseIcon,
  CommandIcon,
  GitHubIcon,
  IssuesIcon,
  MenuIcon,
  MoonIcon,
  OverviewGridIcon,
  PulseMarkIcon,
  RotateCcwIcon,
  SearchIcon,
  SettingsIcon,
  SunIcon,
  WifiIcon,
  WifiOffIcon,
} from "./icons.js";

const SOURCE_URL = "https://github.com/doeixd/uivm/tree/main/examples/fullstack-vite-plus";

interface PaletteCommand {
  readonly id: string;
  readonly label: string;
  readonly group: string;
  readonly shortcut?: string;
  readonly prefetch?: () => void;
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
  /** Optional app-level warming coordinator (created & disposed automatically when omitted). */
  readonly warming?: IssueWarmingCoordinator;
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
  const ownsWarming = !options?.warming;
  const warming = options?.warming ?? createIssueWarmingCoordinator(client, router);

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
    const themeMeta = document.querySelector('meta[name="theme-color"]');
    if (themeMeta) themeMeta.setAttribute("content", next === "light" ? "#ffffff" : "#0a0a0a");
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

  const closeSidebar = () => {
    if (uiState.get().sidebarOpen) uiState.set({ sidebarOpen: false });
  };
  let menuTrigger: HTMLElement | undefined;
  let menuClose: HTMLElement | undefined;
  const toggleSidebar = (event: MouseEvent) => {
    if (event.currentTarget instanceof HTMLElement) menuTrigger = event.currentTarget;
    uiState.update((prev) => ({ ...prev, sidebarOpen: !prev.sidebarOpen }));
  };

  // Auto-close mobile drawer whenever the route changes
  effect(() => {
    router.current();
    // Reading uiState here would make opening the drawer close it again.
    untrack(closeSidebar);
  });

  let drawerOpen = false;
  const drawerVisible = () => uiState().sidebarOpen;
  effect(() => {
    if (typeof document === "undefined") return;
    const open = drawerVisible();
    if (drawerOpen === open) return;
    drawerOpen = open;
    document.body.classList.toggle("drawer-open", open);
    const target = open ? menuClose : menuTrigger;
    if (!open) menuTrigger = undefined;
    queueMicrotask(() => {
      if (target?.isConnected && drawerOpen === open) target.focus({ preventScroll: true });
    });
  });

  // Auto-close mobile drawer if viewport grows past 768px
  if (typeof window !== "undefined") {
    const mq = window.matchMedia?.("(min-width: 769px)");
    const syncDesktopDrawer = () => {
      if (mq ? mq.matches : window.innerWidth > 768) {
        closeSidebar();
      }
    };
    mq?.addEventListener?.("change", syncDesktopDrawer);
    window.addEventListener("resize", syncDesktopDrawer);
    onCleanup(() => {
      mq?.removeEventListener?.("change", syncDesktopDrawer);
      window.removeEventListener("resize", syncDesktopDrawer);
    });
  }

  const openPalette = () => {
    uiState.set({
      sidebarOpen: false,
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

  const formatErr = (err: unknown) => (err instanceof Error ? err.message : String(err));

  let roleGen = 0;
  let delayGen = 0;
  let appliedRole = 0, appliedDelay = 0;
  let confirmedRole: "admin" | "member" = runtimeState.get().role;
  let confirmedDelayMs: number = runtimeState.get().apiDelayMs;

  const guardedControls: AppControls = {
    setOnline: (online) => controls.setOnline(online),
    async setRole(role) {
      const gen = ++roleGen;
      runtimeState.set({ role });
      try {
        await controls.setRole(role);
        if (gen > appliedRole) {
          appliedRole = gen;
          confirmedRole = role;
        }
      } catch (err) {
        if (gen === roleGen) {
          runtimeState.set({ role: confirmedRole });
        }
        throw err;
      }
    },
    async setApiDelay(delayMs) {
      const gen = ++delayGen;
      runtimeState.set({ apiDelayMs: delayMs });
      if (!controls.setApiDelay) {
        if (gen === delayGen) confirmedDelayMs = delayMs;
        return;
      }
      try {
        await controls.setApiDelay(delayMs);
        if (gen > appliedDelay) {
          appliedDelay = gen;
          confirmedDelayMs = delayMs;
        }
      } catch (err) {
        if (gen === delayGen) {
          runtimeState.set({ apiDelayMs: confirmedDelayMs });
        }
        throw err;
      }
    },
  };

  const setDelay = (delayMs: number, announce = false) => {
    const gen = delayGen + 1;
    void guardedControls.setApiDelay!(delayMs).then(
      () => {
        if (announce && gen === delayGen) {
          const applied = runtimeState.get().apiDelayMs;
          notify(
            "info",
            applied > 0 ? `API delay enabled (+${applied}ms)` : "API delay disabled (0ms)",
          );
        }
      },
      (err) => {
        if (gen === delayGen) {
          notify("error", `Failed to update API delay: ${formatErr(err)}`);
        }
      },
    );
  };

  const setRole = (role: "admin" | "member", announce = false) => {
    const gen = roleGen + 1;
    void guardedControls.setRole(role).then(
      () => {
        if (announce && gen === roleGen) {
          notify("info", `RBAC role set to ${runtimeState.get().role}`);
        }
      },
      (err) => {
        if (gen === roleGen) {
          notify("error", `Failed to switch RBAC role: ${formatErr(err)}`);
        }
      },
    );
  };

  const hasPendingWrites = () =>
    client.status().pendingMutations > 0 || client.status().queuedMutations > 0;

  const clearCache = () => {
    if (hasPendingWrites()) {
      notify("info", "Wait for pending writes to finish before clearing cache");
      return;
    }
    warming.onClearCache(750);
    uiState.set({
      siblingList: null,
      visibleLimitByProject: {},
      focusedIssueId: "",
    });
    client.resetSession();
    void router.invalidateLoader();
    notify("info", "Cache cleared — preloads & mirrors evicted");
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
        prefetch: () => router.prefetch("overview"),
        run: () => router.navigate("overview"),
      },
      {
        id: "nav-issues",
        label: "Go to Active Project Issues",
        group: "Navigation",
        shortcut: "g i",
        prefetch: () => router.prefetch("issues", { projectId }),
        run: () => router.navigate("issues", { projectId }),
      },
      {
        id: "nav-settings",
        label: "Go to Active Project Settings",
        group: "Navigation",
        shortcut: "g s",
        prefetch: () => router.prefetch("settings", { projectId }),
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
            : "Enable Artificial API Delay (+500ms)",
        group: "Runtime",
        run: () => {
          const next = apiDelayMs > 0 ? 0 : 500;
          setDelay(next, true);
        },
      },
      {
        id: "clear-cache",
        label: "Clear Client Cache (Evict Preloads & Mirrors)",
        group: "Runtime",
        run: () => clearCache(),
      },
      {
        id: "toggle-role",
        label: `Switch RBAC Role to ${role === "admin" ? "Member (Read/Write, No Delete)" : "Admin (Full Access)"}`,
        group: "Security",
        run: () => {
          const next = runtimeState().role === "admin" ? "member" : "admin";
          setRole(next, true);
        },
      },
      {
        id: "open-source",
        label: "View Demo Source on GitHub",
        group: "Help",
        run: () => {
          if (typeof window !== "undefined") window.open(SOURCE_URL, "_blank", "noopener,noreferrer");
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
        prefetch: () => router.prefetch("issues", { projectId: proj.id }),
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
    },
    {
      enabled: () => {
        const u = uiState();
        return !u.paletteOpen && !u.shortcutsOpen && !u.sidebarOpen;
      },
      onChordChange: (prefix) => uiState.set({ chord: prefix ?? "" }),
    },
  );

  // Command palette toggle and Escape remain active even while overlays/drawers are open
  bindHotkeys({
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
        if (uiState.get().sidebarOpen) {
          closeSidebar();
          return;
        }
        if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
          const tag = document.activeElement.tagName;
          if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
            document.activeElement.blur();
          }
        }
      },
    },
  });

  // Declarative zero-flicker nested router outlet with progressive hold/indicator policy & route-level fault isolation!
  const outlet = routerOutlet(router, {
    services: {
      client, router, controls: guardedControls, feedback, warming,
      projectName: (id: string) => sidebarProjects.value(id)?.name,
    },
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

  if (warming.enabled && typeof window !== "undefined") {
    const { lookahead } = warming;
    const workspace = workspaceWarming(client, router, () => sidebarProjects.values().map(p => p.id),
      lookahead && ((scope, active, coldMs) => lookahead.predict(scope, active, coldMs || runtimeState.get().apiDelayMs)), warming.pendingPage);
    onCleanup(warming.attach(workspace));
    effect(workspace.update);
  }

  onCleanup(() => {
    if (ownsWarming) warming.dispose();
    sidebarProjects.dispose();
    toastsStream.dispose?.();
    if (typeof document !== "undefined") {
      document.body.classList.remove("drawer-open");
    }
  });

  const activeProjectId = () => router.params().projectId || "p-core";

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

    // Native-style sticky mobile top bar (hidden on desktop > 768px)
    h.header(
      { class: "mobile-topbar", inert: drawerVisible },
      h.div(
        { class: "mobile-topbar-left" },
        h.button(
          {
            type: "button",
            class: "mobile-icon-btn",
            "aria-label": "Open navigation menu",
            "aria-expanded": () => (uiState().sidebarOpen ? "true" : "false"),
            "aria-controls": "pulse-sidebar",
            "data-mobile-menu-toggle": "true",
            onClick: toggleSidebar,
          },
          MenuIcon(18),
        ),
        h.a(
          { class: "mobile-brand", attrs: routerLink(router, "overview") },
          h.span({ class: "brand-mark" }, PulseMarkIcon(12)),
          h.span("Pulse"),
        ),
      ),
      h.div(
        { class: "mobile-topbar-right" },
        h.show(
          () => {
            const st = client.status();
            if (!st.online) return "Offline";
            if (st.pendingMutations > 0) return "Saving";
            const delay = runtimeState().apiDelayMs;
            if (delay > 0) return delay % 1000 === 0 ? `+${delay / 1000}s` : `+${delay}ms`;
          },
          (label) => h.span(
            {
              class: () => ({
                "mobile-status-pill": true,
                offline: !client.status().online,
                delayed: client.status().online && runtimeState().apiDelayMs > 0,
              }),
            },
            h.span({
              class: () => ({
                "status-dot": true,
                online: client.status().online,
                offline: !client.status().online,
              }),
            }),
            label,
          ),
        ),
        h.button(
          {
            type: "button",
            class: "mobile-icon-btn",
            "aria-label": "Open command palette",
            onClick: openPalette,
          },
          SearchIcon(16),
        ),
        h.button(
          {
            type: "button",
            class: "mobile-icon-btn",
            "aria-label": "Toggle theme",
            onClick: toggleTheme,
          },
          () => (themeState().mode === "dark" ? SunIcon(16) : MoonIcon(16)),
        ),
        h.a(
          {
            href: SOURCE_URL,
            target: "_blank",
            rel: "noopener noreferrer",
            class: "mobile-icon-btn",
            "aria-label": "View demo source on GitHub",
            title: "View demo source on GitHub",
          },
          GitHubIcon(15),
        ),
      ),
    ),

    // Mobile drawer backdrop scrim
    h.div({
      class: () => ({
        "mobile-drawer-backdrop": true,
        open: uiState().sidebarOpen,
      }),
      "aria-hidden": "true",
      onClick: closeSidebar,
    }),

    // Persistent left sidebar (slides in as a native drawer on mobile <= 768px)
    h.aside(
      {
        id: "pulse-sidebar",
        "aria-label": "Workspace navigation",
        class: () => ({
          sidebar: true,
          open: uiState().sidebarOpen,
        }),
        onClick: (e) => {
          if ((e.target as Element | null)?.closest("a")) closeSidebar();
        },
      },
      h.div(
        { class: "sidebar-header" },
        h.a(
          { class: "brand", attrs: routerLink(router, "overview") },
          h.span({ class: "brand-mark" }, PulseMarkIcon(13)),
          h.span("Pulse"),
          h.span({ class: "brand-tag" }, "uivm"),
        ),
        h.button(
          {
            type: "button",
            ref: el => { menuClose = el; },
            class: "mobile-icon-btn sidebar-close-btn",
            "aria-label": "Close navigation menu",
            onClick: closeSidebar,
          },
          CloseIcon(16),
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
                if (delay > 0) {
                  return `Live · +${delay >= 1000 && delay % 1000 === 0 ? `${delay / 1000}s` : `${delay}ms`}`;
                }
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
              [500, "500ms"],
              [2000, "2s"],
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
          h.span({ class: "footer-label" }, "Cache"),
          h.button(
            {
              type: "button",
              class: "theme-toggle-btn",
              "data-clear-cache": "true",
              disabled: () => hasPendingWrites(),
              "aria-disabled": () => (hasPendingWrites() ? "true" : "false"),
              title: () =>
                hasPendingWrites()
                  ? "Disabled while writes or actions are pending"
                  : "Evict parked preloads, hydration cache & mirror cuts",
              onClick: clearCache,
            },
            RotateCcwIcon(12),
            h.span("Clear Cache"),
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
                onClick: () => setRole("admin"),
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
                onClick: () => setRole("member"),
              },
              "Member",
            ),
          ),
        ),
        h.a(
          {
            href: SOURCE_URL,
            target: "_blank",
            rel: "noopener noreferrer",
            class: "sidebar-source-link",
            "data-source-link": "true",
            title: "View Pulse demo source on GitHub",
          },
          h.span({ class: "sidebar-source-left" }, GitHubIcon(13), h.span("Demo Source")),
          ArrowUpRightIcon(12),
        ),
      ),
    ),

    // Main content column hosting declarative nested router outlet
    h.main({ class: "main", inert: drawerVisible }, outlet.el),

    // Native-style mobile bottom tab bar (hidden on desktop > 768px)
    h.nav(
      { class: "mobile-tabbar", inert: drawerVisible, "aria-label": "Primary mobile navigation" },
      h.a(
        {
          class: "mobile-tab",
          attrs: routerLink(router, "overview", undefined, undefined, { activeClass: "active" }),
        },
        OverviewGridIcon(18),
        h.span("Overview"),
      ),
      h.a(
        {
          class: "mobile-tab",
          attrs: routerLink(
            router,
            "issues",
            () => ({ projectId: activeProjectId() }),
            undefined,
            { activeClass: "active", activeIds: ["projectIndex", "issues", "issueDetail"] },
          ),
        },
        IssuesIcon(18),
        h.span("Issues"),
      ),
      h.a(
        {
          class: "mobile-tab",
          attrs: routerLink(
            router,
            "settings",
            () => ({ projectId: activeProjectId() }),
            undefined,
            { activeClass: "active" },
          ),
        },
        SettingsIcon(18),
        h.span("Settings"),
      ),
      h.button(
        {
          type: "button",
          class: () => ({
            "mobile-tab": true,
            active: uiState().sidebarOpen,
          }),
          "aria-expanded": () => drawerVisible() ? "true" : "false",
          "aria-controls": "pulse-sidebar",
          onClick: toggleSidebar,
        },
        MenuIcon(18),
        h.span("Projects"),
      ),
    ),

    // Command Palette Modal (Cmd/Ctrl + K) via accessible `h.dialog`
    h.dialog({
      open: () => uiState().paletteOpen,
      onClose: () => uiState.set({ paletteOpen: false }),
      backdropClass: "modal-backdrop",
      ariaLabel: "Command Palette",
      initialFocus: () => paletteInputEl,
      content: () => {
        let paletteListEl: HTMLUListElement | undefined;
        const scrollActiveIntoView = (targetIdx: number) => {
          queueMicrotask(() => {
            const active =
              paletteListEl?.querySelector(".palette-item.active") ??
              paletteListEl?.querySelectorAll(".palette-item")[targetIdx];
            if (active && typeof (active as HTMLElement).scrollIntoView === "function") {
              (active as HTMLElement).scrollIntoView({ block: "nearest" });
            }
          });
        };

        return h.div(
          {
            class: "palette-card",
            "data-command-palette": "true",
            onKeyDown: (e) => {
              const items = buildCommands();
              if (e.key === "ArrowDown") {
                e.preventDefault();
                if (items.length > 0) {
                  const nextIdx = (uiState().paletteIndex + 1) % items.length;
                  uiState.set({ paletteIndex: nextIdx });
                  items[nextIdx]?.prefetch?.();
                  scrollActiveIntoView(nextIdx);
                }
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                if (items.length > 0) {
                  const nextIdx = (uiState().paletteIndex - 1 + items.length) % items.length;
                  uiState.set({ paletteIndex: nextIdx });
                  items[nextIdx]?.prefetch?.();
                  scrollActiveIntoView(nextIdx);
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
          },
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
            }),
            h.span({ class: "kbd" }, "esc"),
          ),
          h.ul(
            {
              class: "palette-list",
              ref: (el) => {
                paletteListEl = el;
              },
            },
            h.for(buildCommands, {
              keyed: (cmd) => cmd.id,
              fallback: () => h.li({ class: "empty-box" }, "No matching commands."),
              render: (cmd, idx) =>
                h.li(
                  h.button(
                    {
                      type: "button",
                      tabIndex: -1,
                      class: () => ({
                        "palette-item": true,
                        active: uiState().paletteIndex === idx(),
                      }),
                      onPointerEnter: (pe) => {
                        if (pe.pointerType !== "mouse") return;
                        uiState.set({ paletteIndex: idx() });
                        cmd().prefetch?.();
                      },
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
        );
      },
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
