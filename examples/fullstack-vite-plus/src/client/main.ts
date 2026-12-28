import {
  attachBroadcastSync,
  createOfflineTransport,
  createSseTransport,
  hydrateClient,
  persistLocalTable,
  type ConfirmedSnapshot,
} from "@doeixd/uivm/client";
import { hydrate } from "@doeixd/uivm/dom";
import { mountDevtools } from "@doeixd/uivm/devtools";
import { pulseDb, theme } from "../shared/tables.js";
import { allPulseViews } from "../shared/views.js";
import { createPulseApp } from "./App.js";
import { createPulseRouter, type AppControls } from "./router.js";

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

const client = pulseDb.createClient({
  transport: offlineTransport,
  views: allPulseViews,
  cutIdPrefix: `cut-${Math.random().toString(36).slice(2, 8)}`,
});

// Zero-flash SSR hydration from server-injected confirmed snapshot
if (window.__UIVM_SSR__?.snapshot) {
  hydrateClient(client, window.__UIVM_SSR__.snapshot);
}

// Persist & hydrate Dark/Light theme via localStorage (synced with pre-paint script in index.html)
const initialDomTheme =
  document.documentElement.dataset.theme === "light" ? "light" : "dark";
client.db.theme.set({ mode: initialDomTheme });
persistLocalTable(client, theme, { key: "pulse:theme" });

// Mirror shared local filters and theme across browser tabs (keep ephemeral UI/drafts tab-local)
attachBroadcastSync(client, {
  channelName: "pulse:local",
  tables: ["filters", "theme"],
});

const router = createPulseRouter(client);

client.db.runtime.set({
  online: true,
  queuedCount: offlineTransport.queuedCount(),
  role: window.__UIVM_SSR__?.role ?? "admin",
});

offlineTransport.onQueueChange((queuedCount) => {
  client.db.runtime.set({ queuedCount });
});

const controls: AppControls = {
  setOnline(online: boolean) {
    offlineTransport.setOnline(online);
    client.db.runtime.set({ online });
  },
  async setRole(role: "admin" | "member") {
    const res = await fetch("/api/uivm/role", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role }),
    });
    if (res.ok) {
      client.db.runtime.set({ role });
    }
  },
};

hydrate("#app", () => createPulseApp(client, router, controls));
mountDevtools(client, { position: "bottom-right" });
