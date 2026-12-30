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

export interface DelayedTransport extends Transport {
  dropPending(): void;
  setOnline(online: boolean): void;
  reschedule(): void;
  close(): void;
}

export function createDelayedTransport(
  inner: Transport,
  getDelayMs: () => number,
): DelayedTransport {
  let online = true;
  let flushing = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const queue: Array<{ readonly msg: ClientMessage; dueAt: number }> = [];

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const dropPending = () => {
    clearTimer();
    queue.length = 0;
  };

  const reclamp = (now: number, delay: number) => {
    const cap = now + delay;
    for (const entry of queue) {
      if (entry.dueAt > cap) entry.dueAt = cap;
    }
  };

  const flushDue = () => {
    if (flushing) return;
    flushing = true;
    try {
      clearTimer();
      while (online && queue.length > 0) {
        const now = Date.now();
        if (queue[0]!.dueAt > now) break;
        const next = queue.shift()!;
        inner.send(next.msg);
      }
      if (online && queue.length > 0) {
        const waitMs = Math.max(0, queue[0]!.dueAt - Date.now());
        timer = setTimeout(flushDue, waitMs);
      }
    } finally {
      flushing = false;
    }
  };

  const reschedule = () => {
    if (!online || queue.length === 0) return;
    const delay = Math.max(0, getDelayMs());
    reclamp(Date.now(), delay);
    flushDue();
  };

  return {
    send(msg: ClientMessage): void {
      if (!online) return;
      const skip =
        msg.type === "action" &&
        ((msg as { name?: string }).name === "demo.setApiDelay" ||
          (msg as { action?: string }).action === "demo.setApiDelay");
      if (skip) {
        inner.send(msg);
        return;
      }
      const delay = Math.max(0, getDelayMs());
      const now = Date.now();
      if (delay === 0 && queue.length === 0) {
        inner.send(msg);
        return;
      }
      reclamp(now, delay);
      const lastDue = queue.length > 0 ? queue[queue.length - 1]!.dueAt : now;
      queue.push({ msg, dueAt: Math.max(lastDue, now + delay) });
      flushDue();
    },
    onMessage(handler) {
      return inner.onMessage((msg) => {
        if (!online) return;
        handler(msg);
      });
    },
    dropPending,
    setOnline(next: boolean) {
      online = next;
      if (!online) dropPending();
    },
    reschedule,
    close() {
      dropPending();
      (inner as { close?: () => void }).close?.();
    },
    ...(inner.status ? { status: inner.status } : {}),
  };
}

export function bootstrapStaticDemo(): void {
  let currentRole: "admin" | "member" = "admin";
  let currentDelayMs = 0;
  let delayed: DelayedTransport | undefined;

  const clampDelay = (value: unknown): number => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.min(2000, Math.round(n)) : 0;
  };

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
          currentDelayMs = clampDelay(input.delayMs);
          delayed?.reschedule();
          return { delayMs: currentDelayMs };
        },
      }),
    ],
    authorize: ({ op, table }) =>
      !(currentRole === "member" && op === "delete" && (table === "issues" || table === "projects")),
  });

  const mem = createInMemoryTransport();
  server.attachTransport(mem.server);

  delayed = createDelayedTransport(mem.client, () => currentDelayMs);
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

  const originalResetSession = client.resetSession.bind(client);
  client.resetSession = (options) => {
    delayed?.dropPending();
    originalResetSession(options);
  };

  const router = pulseClientRouterDef.createClientRouter(client);

  client.db.theme.set({
    mode: document.documentElement.dataset.theme === "light" ? "light" : "dark",
  });
  client.db.runtime.set({ role: currentRole, apiDelayMs: currentDelayMs });

  const controls: AppControls = {
    setOnline(online) {
      delayed?.setOnline(online);
      offline.setOnline(online);
    },
    async setRole(role) {
      const prev = client.db.runtime.get().role;
      try {
        const res = await client.action(switchRoleAction, { role });
        client.db.runtime.set({ role: res.role });
      } catch (err) {
        client.db.runtime.set({ role: prev });
        throw err;
      }
    },
    async setApiDelay(delayMs) {
      const clamped = clampDelay(delayMs);
      const prev = client.db.runtime.get().apiDelayMs;
      client.db.runtime.set({ apiDelayMs: clamped });
      if (!client.status().online) {
        currentDelayMs = clamped;
        delayed?.reschedule();
        return;
      }
      try {
        const res = await client.action(setApiDelayAction, { delayMs: clamped });
        client.db.runtime.set({ apiDelayMs: res.delayMs });
      } catch (err) {
        client.db.runtime.set({ apiDelayMs: prev });
        throw err;
      }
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
