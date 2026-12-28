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
  let viteServer: any;
  return {
    name: "pulse-uivm-fullstack",
    async configureServer(server: any) {
      viteServer = server;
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
    async transformIndexHtml(html: string, ctx: { originalUrl?: string }) {
      if (!runtime) return html;
      const originalUrl = ctx.originalUrl ?? "/";
      let appHtml = "";
      let headHtml = "";
      let snap = runtime.ssrSnapshotForPath(new URL(originalUrl, "http://localhost").pathname);
      let role = runtime.getRole();
      try {
        const ssrMod = await viteServer.ssrLoadModule("/src/server/ssr.ts");
        const rendered = ssrMod.renderPulsePageHtml(runtime, originalUrl);
        appHtml = rendered.html;
        headHtml = rendered.headHtml ?? "";
        snap = rendered.snapshot;
        role = rendered.role;
      } catch (err) {
        console.error("[pulse-ssr] fallback to JSON-only SSR:", err);
      }
      const ssrScript = `<script>window.__UIVM_SSR__=${JSON.stringify({
        snapshot: snap,
        role,
      }).replace(/</g, "\\u003c")};</script>`;
      let out = html
        .replace("<!--uivm-ssr-->", ssrScript)
        .replace("<!--uivm-ssr-html-->", appHtml);
      if (headHtml) {
        out = headHtml.includes("<title>")
          ? out.replace("<title>Pulse — Workspace</title>", headHtml).replace("<!--uivm-ssr-head-->", "")
          : out.replace("<!--uivm-ssr-head-->", headHtml);
      }
      return out;
    },
  };
}

/**
 * Ensures `node:sqlite` stays external in Vitest environments even on Node 22,
 * where `module.builtinModules` omits `node:sqlite` while Vite 8 recognizes it as a Node built-in.
 */
function ensureNodeSqliteExternalPlugin() {
  return {
    name: "pulse-node-sqlite-external",
    configEnvironment: {
      order: "post" as const,
      handler(_name: string, envConfig: any) {
        if (
          Array.isArray(envConfig.resolve?.external) &&
          !envConfig.resolve.external.includes("node:sqlite")
        ) {
          envConfig.resolve.external.push("node:sqlite");
        }
      },
    },
  };
}

export default defineConfig(({ mode }) => {
  const isProd = mode === "production";
  return {
    plugins: [pulseFullstackPlugin(), ensureNodeSqliteExternalPlugin()],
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
      { find: "@doeixd/uivm/solid-router", replacement: fromHere("../../packages/uivm/src/solid-router.ts") },
      { find: "@doeixd/uivm/ssr", replacement: fromHere("../../packages/uivm/src/ssr.ts") },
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
      { find: "@doeixd/uivm-dom/solid-router", replacement: fromHere("../../packages/dom/src/solid-router.ts") },
      { find: "@doeixd/uivm-dom/ssr", replacement: fromHere("../../packages/dom/src/ssr.ts") },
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
