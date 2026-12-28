import {
  createOfflineTransport,
  createSseTransport,
  hydrateFromWindow,
} from "@doeixd/uivm/client";
import { hydrate } from "@doeixd/uivm/dom";
import { mountDevtools } from "@doeixd/uivm/devtools";
import { switchRoleAction } from "../shared/actions.js";
import { pulseDb } from "../shared/tables.js";
import { createPulseApp } from "./App.js";
import { createPulseRouter, pulseClientRouterDef, type AppControls } from "./router.js";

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

// One-line zero-flash SSR hydration from server-injected confirmed snapshot + extra payload
const ssr = hydrateFromWindow<{ role?: "admin" | "member" }>(client);

// Sync initial pre-paint theme attribute & SSR role
client.db.theme.set({
  mode: document.documentElement.dataset.theme === "light" ? "light" : "dark",
});
client.db.runtime.set({ role: ssr?.extra?.role ?? "admin" });

const router = createPulseRouter(client);

const controls: AppControls = {
  setOnline: (online) => offlineTransport.setOnline(online),
  async setRole(role) {
    const res = await client.action(switchRoleAction, { role });
    client.db.runtime.set({ role: res.role });
  },
};

hydrate("#app", () => createPulseApp(client, router, controls));
mountDevtools(client, { position: "bottom-right" });
