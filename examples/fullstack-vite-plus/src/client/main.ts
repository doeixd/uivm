import { createSignal } from "solid-js";
import {
  attachBroadcastSync,
  createOfflineTransport,
  createSseTransport,
  hydrateClient,
  persistLocalTable,
  type ConfirmedSnapshot,
} from "@doeixd/uivm/client";
import { flush, mount } from "@doeixd/uivm/dom";
import { mountDevtools } from "@doeixd/uivm/devtools";
import { pulseDb, theme } from "../shared/tables.js";
import { allPulseViews } from "../shared/views.js";
import { createPulseApp } from "./App.js";
import { createPulseRouter, type AppControls } from "./router.js";
import "./styles.css";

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
client.singleton(theme).set({ mode: initialDomTheme });
persistLocalTable(client, theme, { key: "pulse:theme" });

// Mirror local filters, theme, and route seamlessly across browser tabs
attachBroadcastSync(client, { channelName: "pulse:local" });

const router = createPulseRouter(client);

const [online, setOnlineSignal] = createSignal(true);
const [queuedCount, setQueuedCount] = createSignal(offlineTransport.queuedCount());
const [role, setRoleSignal] = createSignal<"admin" | "member">(
  window.__UIVM_SSR__?.role ?? "admin",
);

offlineTransport.onQueueChange((count) => {
  setQueuedCount(count);
  flush();
});

const controls: AppControls = {
  online,
  queuedCount,
  role,
  setOnline(next: boolean) {
    offlineTransport.setOnline(next);
    setOnlineSignal(next);
    flush();
  },
  async setRole(next: "admin" | "member") {
    const res = await fetch("/api/uivm/role", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role: next }),
    });
    if (res.ok) {
      setRoleSignal(next);
      flush();
    }
  },
};

mount("#app", () => createPulseApp(client, router, controls));
mountDevtools(client, { position: "bottom-right" });
