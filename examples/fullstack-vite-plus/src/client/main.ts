import { createBrowserClient } from "@doeixd/uivm/client";
import { hydrate } from "@doeixd/uivm/dom";
import { switchRoleAction } from "../shared/actions.js";
import { pulseDb } from "../shared/tables.js";
import { createPulseApp } from "./App.js";
import { pulseClientRouterDef, type AppControls } from "./router.js";

// One-call browser bootstrap: SSE + persistent offline queue + BroadcastChannel + SSR hydration + router!
const { client, router, ssrExtra, setOnline } = createBrowserClient(pulseDb, {
  router: pulseClientRouterDef,
  offline: "pulse:offline-queue",
  broadcast: "pulse:local",
  ssrExtra: { role: "admin" as "admin" | "member" },
});

// Sync initial pre-paint theme attribute & SSR role
client.db.theme.set({
  mode: document.documentElement.dataset.theme === "light" ? "light" : "dark",
});
client.db.runtime.set({ role: ssrExtra.role });

const controls: AppControls = {
  setOnline,
  async setRole(role) {
    const res = await client.action(switchRoleAction, { role });
    client.db.runtime.set({ role: res.role });
  },
};

hydrate("#app", () => createPulseApp(client, router, controls));

if (import.meta.env.DEV) {
  void import("@doeixd/uivm/devtools").then(({ mountDevtools }) => {
    mountDevtools(client, { position: "bottom-right" });
  });
}
