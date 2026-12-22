/**
 * Standalone production Node HTTP server for Pulse (serves Vite+ `dist/` assets,
 * injects confirmed-only SSR hydration snapshots into HTML, and serves `/api/uivm/*`).
 *
 * Run after `vp build`:
 *   node --conditions=browser src/server/prod.ts
 */
import { createServer as createHttpServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createPulseRuntime } from "./runtime.js";
import { renderPulsePageStream } from "./ssr.js";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const distDir = resolve(__dirname, "../../dist");
const port = Number(process.env.PORT ?? 4173);
const dbPath = process.env.PULSE_DB_PATH ?? resolve(__dirname, "../../data/pulse.db");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
};

const runtime = createPulseRuntime({ dbPath });
const indexHtmlPath = join(distDir, "index.html");

const httpServer = createHttpServer(async (req, res) => {
  const handled = await runtime.handleNodeRequest(req, res);
  if (handled) return;

  const pathname = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`).pathname;
  const candidate = resolve(distDir, `.${pathname}`);
  if (
    pathname !== "/" &&
    candidate.startsWith(distDir) &&
    existsSync(candidate) &&
    extname(candidate) !== ""
  ) {
    res.setHeader("content-type", MIME[extname(candidate)] ?? "application/octet-stream");
    res.end(readFileSync(candidate));
    return;
  }

  if (!existsSync(indexHtmlPath)) {
    res.statusCode = 503;
    res.end("Production bundle missing. Run `vp build` first.");
    return;
  }

  const fullUrl = req.url ?? "/";
  const templateHtml = readFileSync(indexHtmlPath, "utf8");
  const stream = renderPulsePageStream(runtime, fullUrl, templateHtml);
  res.setHeader("content-type", "text/html; charset=utf-8");
  const reader = stream.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!res.writableEnded) res.write(value);
  }
  if (!res.writableEnded) res.end();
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
