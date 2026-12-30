import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const fromRoot = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));

export default defineConfig({
  resolve: {
    conditions: ["browser", "development"],
    alias: {
      "@doeixd/uivm/core": fromRoot("./packages/uivm/src/core.ts"),
      "@doeixd/uivm/client": fromRoot("./packages/uivm/src/client.ts"),
      "@doeixd/uivm/server": fromRoot("./packages/uivm/src/server.ts"),
      "@doeixd/uivm/dom": fromRoot("./packages/uivm/src/dom.ts"),
      "@doeixd/uivm/testing": fromRoot("./packages/uivm/src/testing.ts"),
      "@doeixd/uivm/drizzle": fromRoot("./packages/uivm/src/drizzle.ts"),
      "@doeixd/uivm/rpc": fromRoot("./packages/uivm/src/rpc.ts"),
      "@doeixd/uivm/devtools": fromRoot("./packages/uivm/src/devtools.ts"),
      "@doeixd/uivm/router": fromRoot("./packages/uivm/src/router.ts"),
      "@doeixd/uivm/solid": fromRoot("./packages/uivm/src/solid.ts"),
      "@doeixd/uivm/solid-router": fromRoot("./packages/uivm/src/solid-router.ts"),
      "@doeixd/uivm/ssr": fromRoot("./packages/uivm/src/ssr.ts"),
      "@doeixd/uivm/vite": fromRoot("./packages/uivm/src/vite.ts"),
      "@doeixd/uivm/node": fromRoot("./packages/uivm/src/node.ts"),
      "@doeixd/uivm/compiler": fromRoot("./packages/uivm/src/compiler.ts"),
      "@doeixd/uivm/solid-compiler": fromRoot("./packages/uivm/src/solid-compiler.ts"),
      "@doeixd/uivm": fromRoot("./packages/uivm/src/index.ts"),
      "@doeixd/uivm-core": fromRoot("./packages/core/src/index.ts"),
      "@doeixd/uivm-solid-compiler": fromRoot("./packages/solid-compiler/src/index.ts"),
      "@doeixd/uivm-planner/client": fromRoot("./packages/planner/src/client-entry.ts"),
      "@doeixd/uivm-planner/server": fromRoot("./packages/planner/src/server-entry.ts"),
      "@doeixd/uivm-planner/testing": fromRoot("./packages/planner/src/testing.ts"),
      "@doeixd/uivm-planner/drizzle": fromRoot("./packages/planner/src/drizzle.ts"),
      "@doeixd/uivm-planner/rpc": fromRoot("./packages/planner/src/rpc.ts"),
      "@doeixd/uivm-planner/router": fromRoot("./packages/planner/src/router.ts"),
      "@doeixd/uivm-planner/solid-router": fromRoot("./packages/planner/src/solid-router.ts"),
      "@doeixd/uivm-planner/compiler": fromRoot("./packages/planner/src/compiler.ts"),
      "@doeixd/uivm-planner": fromRoot("./packages/planner/src/index.ts"),
      "@doeixd/uivm-dom/devtools": fromRoot("./packages/dom/src/devtools.ts"),
      "@doeixd/uivm-dom/router": fromRoot("./packages/dom/src/router.ts"),
      "@doeixd/uivm-dom/solid": fromRoot("./packages/dom/src/solid.ts"),
      "@doeixd/uivm-dom/solid-router": fromRoot("./packages/dom/src/solid-router.ts"),
      "@doeixd/uivm-dom/ssr": fromRoot("./packages/dom/src/ssr.ts"),
      "@doeixd/uivm-dom": fromRoot("./packages/dom/src/index.ts"),
    },
  },
  test: {
    environment: "happy-dom",
    include: ["packages/*/test/**/*.test.ts"],
  },
});
