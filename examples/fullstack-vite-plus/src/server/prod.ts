/**
 * Standalone production Node HTTP server for Pulse (serves Vite+ `dist/` assets,
 * streams confirmed-only SSR HTML via `createSsrRenderer`, and mounts `/api/uivm/*`
 * through `toNodeHandler(runtime.handler)`).
 *
 * Run after `vp build`:
 *   node --conditions=browser src/server/prod.ts
 */
import { createServer as createHttpServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { toNodeHandler } from "@doeixd/uivm/server";
import { createPulseRuntime } from "./runtime.js";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const distDir = resolve(__dirname, "../../dist");
const port = Number(process.env.PORT ?? 4173);
const dbPath = process.env.PULSE_DB_PATH ?? resolve(__dirname, "../../data/pulse.db");
const indexHtmlPath = join(distDir, "index.html");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
};

const templateHtml = existsSync(indexHtmlPath) ? readFileSync(indexHtmlPath, "utf8") : undefined;
const runtime = createPulseRuntime({ dbPath, templateHtml });
const nodeHandler = toNodeHandler(runtime.handler);

const httpServer = createHttpServer((req, res) => {
  const pathname = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`).pathname;
  const candidate = resolve(distDir, `.${pathname}`);
  if (pathname !== "/" && candidate.startsWith(distDir) && existsSync(candidate) && extname(candidate)) {
    res.setHeader("content-type", MIME[extname(candidate)] ?? "application/octet-stream");
    res.end(readFileSync(candidate));
    return;
  }
  if (!templateHtml && !pathname.startsWith("/api/")) {
    res.statusCode = 503;
    res.end("Production bundle missing. Run `vp build` first.");
    return;
  }
  nodeHandler(req, res);
});

httpServer.listen(port, () => {
  console.log(`Pulse full-stack server listening on http://localhost:${port}`);
  console.log(`SQLite database: ${dbPath}`);
});

process.on("SIGINT", () => {
  runtime.close();
  httpServer.close();
  process.exit(0);
});
