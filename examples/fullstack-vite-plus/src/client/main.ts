import {
  createOfflineTransport,
  createSseTransport,
  hydrateClient,
  type ConfirmedSnapshot,
} from "@doeixd/uivm/client";
import { hydrate } from "@doeixd/uivm/dom";
import { mountDevtools } from "@doeixd/uivm/devtools";
import { pulseDb } from "../shared/tables.js";
import { createPulseApp } from "./App.js";
import { createPulseRouter, pulseClientRouterDef, type AppControls } from "./router.js";

declare global {
  interface Window {
    __UIVM_SSR__?: {
      snapshot: ConfirmedSnapshot;
      role: "admin" | "member";
    };
  }
}

const sseTransport = createSseTransport({
  url: "/api/uivm/events",
  controlUrl: "/api/uivm/control",
  reconnectDelayMs: 400,
  maxReconnectDelayMs: 5_000,
});

const offlineTransport = createOfflineTransport(sseTransport, {
  storage: typeof localStorage !== "undefined" ? localStorage : undefined,
  storageKey: "pulse:offline-queue",
});

// Auto-persists `theme` (`persist: "pulse:theme"`), auto-broadcasts only `filters` & `theme` (`broadcast: true`),
// and derives the registered view list directly from `pulseClientRouterDef.views`!
const client = pulseDb.createClient({
  transport: offlineTransport,
  views: pulseClientRouterDef.views,
  broadcast: "pulse:local",
  cutIdPrefix: `cut-${Math.random().toString(36).slice(2, 8)}`,
});

// Zero-flash SSR hydration from server-injected confirmed snapshot
if (window.__UIVM_SSR__?.snapshot) {
  hydrateClient(client, window.__UIVM_SSR__.snapshot);
}

// Sync initial pre-paint theme attribute & SSR role
client.db.theme.set({
  mode: document.documentElement.dataset.theme === "light" ? "light" : "dark",
});
client.db.runtime.set({ role: window.__UIVM_SSR__?.role ?? "admin" });

const router = createPulseRouter(client);

const controls: AppControls = {
  setOnline: (online) => offlineTransport.setOnline(online),
  async setRole(role) {
    const res = await fetch("/api/uivm/role", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role }),
    });
    if (res.ok) client.db.runtime.set({ role });
  },
};

hydrate("#app", () => createPulseApp(client, router, controls));
mountDevtools(client, { position: "bottom-right" });
