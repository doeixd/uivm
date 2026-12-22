import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";
import type { PulseServerRuntime } from "./src/server/runtime.js";

const fromHere = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));

/**
 * Dev-server plugin that mounts the real SQLite + Drizzle + @doeixd/uivm SSE server
 * directly inside `vp dev` (single command starts both backend and frontend + SSR hydration!).
 */
function pulseFullstackPlugin() {
  let runtime: PulseServerRuntime | undefined;
  return {
    name: "pulse-uivm-fullstack",
    async configureServer(server: any) {
      const { createPulseRuntime } = await import("./src/server/runtime.js");
      runtime = createPulseRuntime({
        dbPath: process.env.PULSE_DB_PATH ?? fromHere("./data/pulse.db"),
      });
      server.middlewares.use((req: any, res: any, next: any) => {
        if (!req.url?.startsWith("/api/uivm/")) return next();
        void runtime!.handleNodeRequest(req, res).catch(next);
      });
      server.httpServer?.once("close", () => {
        runtime?.close();
        runtime = undefined;
      });
    },
    transformIndexHtml(html: string, ctx: { originalUrl?: string }) {
      if (!runtime) return html;
      const pathname = new URL(ctx.originalUrl ?? "/", "http://localhost").pathname;
      const snap = runtime.ssrSnapshotForPath(pathname);
      const ssrScript = `<script>window.__UIVM_SSR__=${JSON.stringify({
        snapshot: snap,
        role: runtime.getRole(),
      }).replace(/</g, "\\u003c")};</script>`;
      return html.replace("<!--uivm-ssr-->", ssrScript);
    },
  };
}

export default defineConfig(({ mode }) => {
  const isProd = mode === "production";
  return {
    plugins: [pulseFullstackPlugin()],
    resolve: {
      conditions: isProd ? ["browser"] : ["browser", "development"],
      dedupe: ["solid-js", "@solidjs/signals", "@tanstack/db", "effect"],
      alias: [
        {
          find: /^solid-js$/,
          replacement: fromHere(
            isProd
              ? "./node_modules/solid-js/dist/solid.js"
              : "./node_modules/solid-js/dist/solid.dev.js",
          ),
        },
        {
          find: /^@solidjs\/signals$/,
          replacement: fromHere(
            isProd
              ? "./node_modules/@solidjs/signals/dist/prod/index.js"
              : "./node_modules/@solidjs/signals/dist/dev.js",
          ),
        },
      { find: "@doeixd/uivm/core", replacement: fromHere("../../packages/uivm/src/core.ts") },
      { find: "@doeixd/uivm/client", replacement: fromHere("../../packages/uivm/src/client.ts") },
      { find: "@doeixd/uivm/server", replacement: fromHere("../../packages/uivm/src/server.ts") },
      { find: "@doeixd/uivm/dom", replacement: fromHere("../../packages/uivm/src/dom.ts") },
      { find: "@doeixd/uivm/devtools", replacement: fromHere("../../packages/uivm/src/devtools.ts") },
      { find: "@doeixd/uivm/testing", replacement: fromHere("../../packages/uivm/src/testing.ts") },
      { find: "@doeixd/uivm/drizzle", replacement: fromHere("../../packages/uivm/src/drizzle.ts") },
      { find: "@doeixd/uivm/rpc", replacement: fromHere("../../packages/uivm/src/rpc.ts") },
      { find: "@doeixd/uivm/router", replacement: fromHere("../../packages/uivm/src/router.ts") },
      { find: /^@doeixd\/uivm$/, replacement: fromHere("../../packages/uivm/src/index.ts") },
      { find: "@doeixd/uivm-core", replacement: fromHere("../../packages/core/src/index.ts") },
      { find: "@doeixd/uivm-planner/client", replacement: fromHere("../../packages/planner/src/client-entry.ts") },
      { find: "@doeixd/uivm-planner/server", replacement: fromHere("../../packages/planner/src/server-entry.ts") },
      { find: "@doeixd/uivm-planner/testing", replacement: fromHere("../../packages/planner/src/testing.ts") },
      { find: "@doeixd/uivm-planner/drizzle", replacement: fromHere("../../packages/planner/src/drizzle.ts") },
      { find: "@doeixd/uivm-planner/rpc", replacement: fromHere("../../packages/planner/src/rpc.ts") },
      { find: "@doeixd/uivm-planner/router", replacement: fromHere("../../packages/planner/src/router.ts") },
      { find: /^@doeixd\/uivm-planner$/, replacement: fromHere("../../packages/planner/src/index.ts") },
      { find: "@doeixd/uivm-dom/devtools", replacement: fromHere("../../packages/dom/src/devtools.ts") },
      { find: "@doeixd/uivm-dom/router", replacement: fromHere("../../packages/dom/src/router.ts") },
      { find: /^@doeixd\/uivm-dom$/, replacement: fromHere("../../packages/dom/src/index.ts") },
    ],
  },
  server: {
    port: 5179,
  },
  build: {
    target: "esnext",
  },
  // Vite+ unified toolchain configuration
  fmt: {
    printWidth: 100,
    singleQuote: false,
  },
  lint: {
    options: {
      typeAware: false,
    },
  },
    test: {
      environment: "happy-dom",
      include: ["test/**/*.test.ts"],
    },
  };
});
