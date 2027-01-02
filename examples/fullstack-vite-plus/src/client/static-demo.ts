import { orderedControl, demoClientId } from "./services.js";
import { issueBundle } from "../shared/issue-bundle.js";
import { createIssueBundleClient } from "./issue-bundle.js";
/**
 * Self-contained browser demo runtime for static hosts (e.g. Cloudflare Pages).
 *
 * Uses `@doeixd/uivm/server`'s 100% browser/Edge-safe `createServer` over an
 * in-memory transport composed via `@doeixd/uivm/pipeline` (`delayTransport` +
 * `offline`) so every single feature — 361 real SolidJS issues, incremental
 * pagination (`loadMore`), progressive transitions, optimistic mutations, RBAC
 * rollback, offline replay, BroadcastChannel, and DevTools — runs identically
 * without a Node server.
 */
import { createInMemoryTransport } from "@doeixd/uivm/client";
import { mount, type MountHandle } from "@doeixd/uivm/dom";
import { delayTransport, offline, pipeTransport } from "@doeixd/uivm/pipeline";
import { createServer, implementAction } from "@doeixd/uivm/server";
import { SEED_COMMENTS, SEED_ISSUES, SEED_PROJECTS } from "../db/solid-seed.js";
import { setApiDelayAction, switchRoleAction } from "../shared/actions.js";
import {
  clampPulseDelayMs,
  createPulseLatency,
  isDelayAction,
} from "../shared/latency.js";
import { pulseRouterDef } from "../shared/routes.js";
import { pulseDb } from "../shared/tables.js";
import { issueBodyView, issueDiscussionView, projectIssueDetailsView } from "../shared/views.js";
import { createPulseApp, type PulseAppOutlet } from "./App.js";
import { createIssueWarmingCoordinator, pulseScheduler } from "./issue-warming.js";
import { pulseBrowserRouterDef, warmInitialBrowserSurfaces } from "./router-browser.js";
import type { AppControls } from "./services.js";

export function bootstrapStaticDemo(): void {
  const pulseClientId = demoClientId();
  let currentRole: "admin" | "member" = "admin";
  const latency = createPulseLatency();

  const server = createServer({
    views: [...pulseRouterDef.views, projectIssueDetailsView, issueBodyView, issueDiscussionView],
    bundles: [issueBundle],
    tables: pulseDb,
    initialData: {
      projects: SEED_PROJECTS,
      issues: SEED_ISSUES,
      comments: SEED_COMMENTS,
    },
    scheduler: {
      maxBackgroundQueries: 8,
      maxBackgroundQueriesPerClient: 2,
      maxBackgroundBytesPerSecond: 512 * 1024,
    },
    actions: [
      implementAction(switchRoleAction, {
        handler: ({ input }) => {
          currentRole = input.role;
          return { role: currentRole };
        },
      }),
      implementAction(setApiDelayAction, {
        handler: ({ input }) => ({
          delayMs: latency.set(clampPulseDelayMs(input.delayMs)),
        }),
      }),
    ],
    authorize: ({ op, table }) =>
      !(currentRole === "member" && op === "delete" && (table === "issues" || table === "projects")),
  });

  const memory = createInMemoryTransport();
  server.attachTransport(memory.server);

  const transport = pipeTransport(
    memory.client,
    delayTransport(latency, { bypass: isDelayAction }),
    offline({
      storageKey: `pulse:demo:offline-queue:${pulseClientId}`,
      ...(typeof window !== "undefined" && window.localStorage
        ? { storage: window.localStorage }
        : {}),
    }),
  );

  const bundle = createIssueBundleClient();
  const client = pulseDb.createClient({
    transport: bundle ? bundle.wrap(transport) : transport,
    views: [...pulseBrowserRouterDef.views, projectIssueDetailsView, issueBodyView, issueDiscussionView],
    broadcast: `pulse:demo:local:${pulseClientId}`,
    scheduler: pulseScheduler,
  });

  bundle?.bind(client);
  const router = pulseBrowserRouterDef.createClientRouter(client);
  const warming = createIssueWarmingCoordinator(client, router, bundle);
  if (bundle) warming.attach({ clear: bundle.cancelPending, dispose: bundle.cancelPending });

  client.db.theme.set({
    mode: document.documentElement.dataset.theme === "light" ? "light" : "dark",
  });
  client.db.runtime.set({ role: currentRole, apiDelayMs: latency.get() });

  const writeRole = orderedControl();
  const writeDelay = orderedControl();
  let roleGen = 0;
  let delayGen = 0;
  let confirmedRole: "admin" | "member" = currentRole;
  let confirmedDelayMs: number = latency.get();

  const controls: AppControls = {
    setOnline(online) {
      transport.setConnected(online);
      transport.setOnline(online);
    },
    async setRole(role) {
      const gen = ++roleGen;
      client.db.runtime.set({ role });
      try {
        const res = await writeRole(() => client.action(switchRoleAction, { role }));
        confirmedRole = res.role;
        if (gen === roleGen) {
          client.db.runtime.set({ role: res.role });
        }
      } catch (err) {
        if (gen === roleGen) {
          client.db.runtime.set({ role: confirmedRole });
        }
        throw err;
      }
    },
    async setApiDelay(delayMs) {
      const clamped = clampPulseDelayMs(delayMs);
      const gen = ++delayGen;
      client.db.runtime.set({ apiDelayMs: clamped });
      if (!client.status().online) {
        latency.set(clamped);
        if (gen === delayGen) confirmedDelayMs = clamped;
        return;
      }
      try {
        const res = await writeDelay(() => client.action(setApiDelayAction, { delayMs: clamped }));
        confirmedDelayMs = res.delayMs;
        if (gen === delayGen) {
          client.db.runtime.set({ apiDelayMs: res.delayMs });
        }
      } catch (err) {
        if (gen === delayGen) {
          client.db.runtime.set({ apiDelayMs: confirmedDelayMs });
        }
        throw err;
      }
    },
  };

  let disposed = false;
  let appOutlet: PulseAppOutlet | undefined;
  let appHandle: MountHandle | undefined;
  let dtDispose: (() => void) | undefined;
  let dtThemeUnsub: (() => void) | undefined;

  const mountApp = () => {
    if (disposed) return;
    appHandle = mount("#app", () =>
      createPulseApp(client, router, controls, {
        warming,
        onOutlet: (outlet) => {
          appOutlet = outlet;
        },
      }),
    );

    // Include live UIVM DevTools in the hosted interactive demo so visitors can inspect cuts & scheduler!
    void import("@doeixd/uivm/devtools").then(({ mountDevtools }) => {
      if (disposed) return;
      const dt = mountDevtools(client, {
        position: "bottom-right",
        outlet: appOutlet,
        theme: client.db.theme.get().mode === "light" ? "light" : "dark",
      });
      dtDispose = () => dt.unmount();
      dtThemeUnsub = client.db.theme.subscribe((state) => {
        dt.setTheme(state.mode === "light" ? "light" : "dark");
      });
    });
  };

  const warmPromise = warmInitialBrowserSurfaces(router);
  if (warmPromise) {
    void warmPromise.then(mountApp, mountApp);
  } else {
    mountApp();
  }

  import.meta.hot?.dispose(() => {
    disposed = true;
    dtThemeUnsub?.();
    dtDispose?.();
    appHandle?.unmount();
    warming.dispose();
    router.dispose();
    client.dispose();
    transport.close();
    latency.close();
    server.close();
  });
}
