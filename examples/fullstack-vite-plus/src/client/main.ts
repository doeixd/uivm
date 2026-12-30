import { createBrowserClient } from "@doeixd/uivm/client";
import { hydrate } from "@doeixd/uivm/dom";
import { setApiDelayAction, switchRoleAction } from "../shared/actions.js";
import { pulseDb } from "../shared/tables.js";
import { createPulseApp, type PulseAppOutlet } from "./App.js";
import { pulseClientRouterDef, type AppControls } from "./router.js";

if (import.meta.env.VITE_STATIC_DEMO === "true") {
  void import("./static-demo.js").then(({ bootstrapStaticDemo }) => bootstrapStaticDemo());
} else {
  // One-call browser bootstrap: SSE + persistent offline queue + BroadcastChannel + SSR hydration + router!
  const { client, router, ssrExtra, setOnline } = createBrowserClient(pulseDb, {
    router: pulseClientRouterDef,
    offline: "pulse:offline-queue",
    broadcast: "pulse:local",
    ssrExtra: { role: "admin" as "admin" | "member", apiDelayMs: 0 },
    clientOptions: {
      scheduler: {
        cache: { maxViews: 40 },
        background: { concurrency: 3, resumeDelayMs: 60 },
      },
    },
  });

  // Sync initial pre-paint theme attribute, SSR role, and artificial API delay
  client.db.theme.set({
    mode: document.documentElement.dataset.theme === "light" ? "light" : "dark",
  });
  client.db.runtime.set({ role: ssrExtra.role, apiDelayMs: ssrExtra.apiDelayMs });

  const controls: AppControls = {
    setOnline,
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
      const prev = client.db.runtime.get().apiDelayMs;
      client.db.runtime.set({ apiDelayMs: delayMs });
      try {
        const res = await client.action(setApiDelayAction, { delayMs });
        client.db.runtime.set({ apiDelayMs: res.delayMs });
      } catch (err) {
        client.db.runtime.set({ apiDelayMs: prev });
        throw err;
      }
    },
  };

  let appOutlet: PulseAppOutlet | undefined;

  hydrate("#app", () =>
    createPulseApp(client, router, controls, {
      onOutlet: (outlet) => {
        appOutlet = outlet;
      },
    }),
  );

  if (import.meta.env.DEV || import.meta.env.VITE_ENABLE_DEVTOOLS === "true") {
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
}
