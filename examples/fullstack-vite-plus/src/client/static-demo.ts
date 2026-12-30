/**
 * Self-contained browser demo runtime for static hosts (e.g. Cloudflare Pages).
 *
 * Uses `@doeixd/uivm/server`'s 100% browser/Edge-safe `createServer` over an
 * in-memory transport wrapped with `createOfflineTransport` + configurable
 * artificial latency so every single feature — 361 real SolidJS issues,
 * incremental pagination (`loadMore`), progressive transitions, optimistic
 * mutations, RBAC rollback, offline replay, BroadcastChannel, and DevTools —
 * runs identically without a Node server.
 */
import {
  createInMemoryTransport,
  createOfflineTransport,
  type ClientMessage,
  type Transport,
} from "@doeixd/uivm/client";
import { mount } from "@doeixd/uivm/dom";
import { createServer, implementAction } from "@doeixd/uivm/server";
import { SEED_COMMENTS, SEED_ISSUES, SEED_PROJECTS } from "../db/solid-seed.js";
import { setApiDelayAction, switchRoleAction } from "../shared/actions.js";
import { pulseRouterDef } from "../shared/routes.js";
import { pulseDb } from "../shared/tables.js";
import { createPulseApp, type PulseAppOutlet } from "./App.js";
import { pulseClientRouterDef, type AppControls } from "./router.js";

function createDelayedTransport(inner: Transport, getDelayMs: () => number): Transport {
  return {
    send(msg: ClientMessage): void {
      const delay = getDelayMs();
      const skip =
        msg.type === "action" &&
        ((msg as { name?: string }).name === "demo.setApiDelay" ||
          (msg as { action?: string }).action === "demo.setApiDelay");
      if (delay > 0 && !skip) {
        setTimeout(() => inner.send(msg), delay);
      } else {
        inner.send(msg);
      }
    },
    onMessage(handler) {
      return inner.onMessage(handler);
    },
    ...(inner.status ? { status: inner.status } : {}),
  };
}

export function bootstrapStaticDemo(): void {
  let currentRole: "admin" | "member" = "admin";
  let currentDelayMs = 0;

  const server = createServer({
    views: pulseRouterDef.views,
    tables: pulseDb,
    initialData: {
      projects: SEED_PROJECTS,
      issues: SEED_ISSUES,
      comments: SEED_COMMENTS,
    },
    actions: [
      implementAction(switchRoleAction, {
        handler: ({ input }) => {
          currentRole = input.role;
          return { role: currentRole };
        },
      }),
      implementAction(setApiDelayAction, {
        handler: ({ input }) => {
          const n = Number(input.delayMs);
          currentDelayMs = Number.isFinite(n) && n > 0 ? Math.min(5000, Math.round(n)) : 0;
          return { delayMs: currentDelayMs };
        },
      }),
    ],
    authorize: ({ op, table }) =>
      !(currentRole === "member" && op === "delete" && (table === "issues" || table === "projects")),
  });

  const mem = createInMemoryTransport();
  server.attachTransport(mem.server);

  const delayed = createDelayedTransport(mem.client, () => currentDelayMs);
  const offline = createOfflineTransport(delayed, {
    storageKey: "pulse:demo:offline-queue",
    ...(typeof window !== "undefined" && window.localStorage
      ? { storage: window.localStorage }
      : {}),
  });

  const client = pulseDb.createClient({
    transport: offline,
    views: pulseClientRouterDef.views,
    broadcast: "pulse:local",
    scheduler: {
      cache: { maxViews: 40 },
      background: { concurrency: 3, resumeDelayMs: 60 },
    },
  });

  const router = pulseClientRouterDef.createClientRouter(client);

  client.db.theme.set({
    mode: document.documentElement.dataset.theme === "light" ? "light" : "dark",
  });
  client.db.runtime.set({ role: currentRole, apiDelayMs: currentDelayMs });

  const controls: AppControls = {
    setOnline(online) {
      offline.setOnline(online);
    },
    async setRole(role) {
      const res = await client.action(switchRoleAction, { role });
      client.db.runtime.set({ role: res.role });
    },
    async setApiDelay(delayMs) {
      client.db.runtime.set({ apiDelayMs: delayMs });
      const res = await client.action(setApiDelayAction, { delayMs });
      client.db.runtime.set({ apiDelayMs: res.delayMs });
    },
  };

  let appOutlet: PulseAppOutlet | undefined;

  mount("#app", () =>
    createPulseApp(client, router, controls, {
      onOutlet: (outlet) => {
        appOutlet = outlet;
      },
    }),
  );

  // Include live UIVM DevTools in the hosted interactive demo so visitors can inspect cuts & scheduler!
  void import("@doeixd/uivm/devtools").then(({ mountDevtools }) => {
    const dt = mountDevtools(client, {
      position: "bottom-right",
      outlet: appOutlet,
      theme: client.db.theme.get().mode === "light" ? "light" : "dark",
    });
    client.db.theme.subscribe((state) => {
      dt.setTheme(state.mode === "light" ? "light" : "dark");
    });
  });
}
