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
      "@doeixd/uivm": fromRepo("../../packages/uivm/src/index.ts"),
      "@doeixd/uivm-core": fromRepo("../../packages/core/src/index.ts"),
      "@doeixd/uivm-planner/client": fromRepo("../../packages/planner/src/client-entry.ts"),
      "@doeixd/uivm-planner/server": fromRepo("../../packages/planner/src/server-entry.ts"),
      "@doeixd/uivm-planner/testing": fromRepo("../../packages/planner/src/testing.ts"),
      "@doeixd/uivm-planner/drizzle": fromRepo("../../packages/planner/src/drizzle.ts"),
      "@doeixd/uivm-planner/rpc": fromRepo("../../packages/planner/src/rpc.ts"),
      "@doeixd/uivm-planner": fromRepo("../../packages/planner/src/index.ts"),
      "@doeixd/uivm-dom/devtools": fromRepo("../../packages/dom/src/devtools.ts"),
      "@doeixd/uivm-dom": fromRepo("../../packages/dom/src/index.ts"),
    },
  },
});
