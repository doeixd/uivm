/**
 * Standalone production Node HTTP server for Pulse (serves Vite+ `dist/` assets,
 * streams confirmed-only SSR HTML via `startNodeServer({ handler, ssr, getExtra })`
 * from `@doeixd/uivm/node` — identical contract to `src/server/dev-entry.ts`!).
 *
 * Run after `vp build`:
 *   node --conditions=browser src/server/prod.ts
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startNodeServer } from "@doeixd/uivm/node";
import { createPulseRuntime } from "./runtime.js";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const distDir = resolve(__dirname, "../../dist");
const port = Number(process.env.PORT ?? 4173);
const dbPath = process.env.PULSE_DB_PATH ?? resolve(__dirname, "../../data/pulse.db");

const runtime = createPulseRuntime({ dbPath });

const { url } = await startNodeServer({
  handler: runtime.handler,
  ssr: runtime.ssr,
  getExtra: () => ({ role: runtime.getRole(), apiDelayMs: runtime.getDelayMs() }),
  staticDir: distDir,
  port,
  onClose: () => runtime.close(),
});

console.log(`Pulse full-stack server listening on ${url}`);
console.log(`SQLite database: ${dbPath}`);
