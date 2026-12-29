import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const fromRepo = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));

export default defineConfig({
  root: fromRepo("./"),
  resolve: {
    conditions: ["browser", "development"],
    alias: {
      "@doeixd/uivm/core": fromRepo("../../packages/uivm/src/core.ts"),
      "@doeixd/uivm/client": fromRepo("../../packages/uivm/src/client.ts"),
      "@doeixd/uivm/server": fromRepo("../../packages/uivm/src/server.ts"),
      "@doeixd/uivm/dom": fromRepo("../../packages/uivm/src/dom.ts"),
      "@doeixd/uivm/testing": fromRepo("../../packages/uivm/src/testing.ts"),
      "@doeixd/uivm/drizzle": fromRepo("../../packages/uivm/src/drizzle.ts"),
      "@doeixd/uivm/rpc": fromRepo("../../packages/uivm/src/rpc.ts"),
      "@doeixd/uivm/devtools": fromRepo("../../packages/uivm/src/devtools.ts"),
      "@doeixd/uivm/router": fromRepo("../../packages/uivm/src/router.ts"),
      "@doeixd/uivm/solid": fromRepo("../../packages/uivm/src/solid.ts"),
      "@doeixd/uivm/solid-router": fromRepo("../../packages/uivm/src/solid-router.ts"),
      "@doeixd/uivm/ssr": fromRepo("../../packages/uivm/src/ssr.ts"),
      "@doeixd/uivm/compiler": fromRepo("../../packages/uivm/src/compiler.ts"),
      "@doeixd/uivm/vite": fromRepo("../../packages/uivm/src/vite.ts"),
      "@doeixd/uivm/node": fromRepo("../../packages/uivm/src/node.ts"),
      "@doeixd/uivm": fromRepo("../../packages/uivm/src/index.ts"),
      "@doeixd/uivm-core": fromRepo("../../packages/core/src/index.ts"),
      "@doeixd/uivm-planner/client": fromRepo("../../packages/planner/src/client-entry.ts"),
      "@doeixd/uivm-planner/server": fromRepo("../../packages/planner/src/server-entry.ts"),
      "@doeixd/uivm-planner/testing": fromRepo("../../packages/planner/src/testing.ts"),
      "@doeixd/uivm-planner/drizzle": fromRepo("../../packages/planner/src/drizzle.ts"),
      "@doeixd/uivm-planner/rpc": fromRepo("../../packages/planner/src/rpc.ts"),
      "@doeixd/uivm-planner/router": fromRepo("../../packages/planner/src/router.ts"),
      "@doeixd/uivm-planner/solid-router": fromRepo("../../packages/planner/src/solid-router.ts"),
      "@doeixd/uivm-planner/compiler": fromRepo("../../packages/planner/src/compiler.ts"),
      "@doeixd/uivm-planner": fromRepo("../../packages/planner/src/index.ts"),
      "@doeixd/uivm-dom/devtools": fromRepo("../../packages/dom/src/devtools.ts"),
      "@doeixd/uivm-dom/router": fromRepo("../../packages/dom/src/router.ts"),
      "@doeixd/uivm-dom/solid": fromRepo("../../packages/dom/src/solid.ts"),
      "@doeixd/uivm-dom/solid-router": fromRepo("../../packages/dom/src/solid-router.ts"),
      "@doeixd/uivm-dom/ssr": fromRepo("../../packages/dom/src/ssr.ts"),
      "@doeixd/uivm-dom": fromRepo("../../packages/dom/src/index.ts"),
    },
  },
});
