// @vitest-environment node
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { h } from "@doeixd/uivm-dom";
import {
  createDb,
  createServer,
  createUivmHandler,
  defineSurface,
  defineView,
  table,
} from "@doeixd/uivm-planner";
import { defineRoute, defineRouter } from "@doeixd/uivm-planner/router";
import {
  createStaticHandler,
  startNodeServer,
  toNodeHandler,
  type NodeServerHandle,
} from "../src/node.js";
import { createSsrRenderer } from "../src/ssr.js";

interface ItemRow {
  readonly id: string;
  readonly title: string;
}

const items = table<ItemRow>("items");
const db = createDb({ items });

const allItemsView = defineView({
  name: "allItems",
  tables: { items },
  query: (q, t) => q.from({ items: t.items }).select(({ items: r }) => ({ ...r })),
});

const HomeSurface = defineSurface(
  { views: { allItems: allItemsView } },
  () => h.div([], []),
);

const TEMPLATE = [
  "<!doctype html>",
  "<html>",
  "<head><!--uivm-ssr-head--></head>",
  '<body><div id="app"><!--uivm-ssr-html--></div><!--uivm-ssr--></body>',
  "</html>",
].join("");

function createAppRouter() {
  return defineRouter({
    routes: [
      defineRoute({
        id: "home",
        path: "/",
        surface: HomeSurface,
        head: { title: "Node SSR Home" },
      }),
    ],
  });
}

function rawHttpRequest(
  port: number,
  rawPath: string,
  method = "GET",
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: rawPath,
        method,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function createFixtureDirs(): {
  parentDir: string;
  staticDir: string;
  cleanup: () => void;
} {
  const parentDir = fs.mkdtempSync(path.join(os.tmpdir(), "uivm-node-test-"));
  const staticDir = path.join(parentDir, "dist");
  fs.mkdirSync(path.join(staticDir, "assets"), { recursive: true });
  fs.mkdirSync(path.join(staticDir, ".hidden"), { recursive: true });
  fs.mkdirSync(path.join(staticDir, ".well-known"), { recursive: true });

  // Sensitive file OUTSIDE staticDir to verify path traversal protection
  fs.writeFileSync(path.join(parentDir, "secret.txt"), "TOP_SECRET_VALUE", "utf8");

  // Static assets inside staticDir
  fs.writeFileSync(path.join(staticDir, "index.html"), "<html><body>STATIC_INDEX</body></html>", "utf8");
  fs.writeFileSync(path.join(staticDir, "about.html"), "<html><body>ABOUT_PAGE</body></html>", "utf8");
  fs.writeFileSync(path.join(staticDir, "robots.txt"), "User-agent: *\nDisallow:\n", "utf8");
  fs.writeFileSync(path.join(staticDir, "manifest.json"), '{"name":"uivm"}', "utf8");
  fs.writeFileSync(path.join(staticDir, "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>', "utf8");
  fs.writeFileSync(path.join(staticDir, "app.custom"), "custom-format", "utf8");
  fs.writeFileSync(path.join(staticDir, "blob.unknownext"), "raw-bytes", "utf8");
  fs.writeFileSync(
    path.join(staticDir, "assets", "app-abc123.js"),
    'console.log("uivm");',
    "utf8",
  );
  fs.writeFileSync(
    path.join(staticDir, "assets", "styles-abc123.css"),
    "body { color: #111; }",
    "utf8",
  );
  fs.writeFileSync(
    path.join(staticDir, "assets", "module.mjs"),
    "export const ok = true;",
    "utf8",
  );
  fs.writeFileSync(
    path.join(staticDir, "assets", "core.wasm"),
    Buffer.from([0x00, 0x61, 0x73, 0x6d]),
  );

  // Dotfiles inside staticDir
  fs.writeFileSync(path.join(staticDir, ".env"), "SECRET_KEY=do-not-leak", "utf8");
  fs.writeFileSync(path.join(staticDir, ".hidden", "token.txt"), "HIDDEN_TOKEN", "utf8");
  fs.writeFileSync(path.join(staticDir, ".well-known", "health.txt"), "ok", "utf8");

  return {
    parentDir,
    staticDir,
    cleanup: () => {
      fs.rmSync(parentDir, { recursive: true, force: true });
    },
  };
}

describe("@doeixd/uivm/node — createStaticHandler & startNodeServer", () => {
  const handles: NodeServerHandle[] = [];
  const cleanups: Array<() => void> = [];

  afterEach(async () => {
    while (handles.length > 0) {
      const hdl = handles.pop()!;
      await hdl.close();
    }
    while (cleanups.length > 0) {
      cleanups.pop()!();
    }
  });

  it("re-exports toNodeHandler", () => {
    expect(typeof toNodeHandler).toBe("function");
    expect(typeof createStaticHandler).toBe("function");
    expect(typeof startNodeServer).toBe("function");
  });

  it("serves static files with proper content-type, cache-control, GET and HEAD", async () => {
    const fixture = createFixtureDirs();
    cleanups.push(fixture.cleanup);

    const handle = await startNodeServer({
      handler: () => null,
      staticDir: fixture.staticDir,
      staticOptions: {
        mimeTypes: { ".custom": "application/x-uivm-custom" },
      },
      host: "127.0.0.1",
      port: 0,
      handleSignals: false,
    });
    handles.push(handle);

    expect(handle.port).toBeGreaterThan(0);
    expect(handle.host).toBe("127.0.0.1");
    expect(handle.url).toBe(`http://127.0.0.1:${handle.port}`);

    // 1. Immutable hashed asset under /assets/
    const jsRes = await fetch(`${handle.url}/assets/app-abc123.js`);
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(jsRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(jsRes.headers.get("content-length")).toBe(String('console.log("uivm");'.length));
    expect(await jsRes.text()).toBe('console.log("uivm");');

    // 2. HEAD returns headers & content-length with empty body
    const headRes = await fetch(`${handle.url}/assets/styles-abc123.css`, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(headRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(headRes.headers.get("content-length")).toBe(String("body { color: #111; }".length));
    expect(await headRes.text()).toBe("");

    // 3. Other built-in MIME types & cache defaults
    const mjsRes = await fetch(`${handle.url}/assets/module.mjs`);
    expect(mjsRes.headers.get("content-type")).toBe("text/javascript; charset=utf-8");

    const wasmRes = await fetch(`${handle.url}/assets/core.wasm`);
    expect(wasmRes.headers.get("content-type")).toBe("application/wasm");
    expect(new Uint8Array(await wasmRes.arrayBuffer())).toEqual(new Uint8Array([0x00, 0x61, 0x73, 0x6d]));

    const txtRes = await fetch(`${handle.url}/robots.txt`);
    expect(txtRes.status).toBe(200);
    expect(txtRes.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(txtRes.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(await txtRes.text()).toContain("User-agent: *");

    const jsonRes = await fetch(`${handle.url}/manifest.json`);
    expect(jsonRes.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(jsonRes.headers.get("cache-control")).toBe("public, max-age=3600");

    const svgRes = await fetch(`${handle.url}/logo.svg`);
    expect(svgRes.headers.get("content-type")).toBe("image/svg+xml");

    const htmlRes = await fetch(`${handle.url}/about.html`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(htmlRes.headers.get("cache-control")).toBe("no-cache");
    expect(await htmlRes.text()).toContain("ABOUT_PAGE");

    // 4. Custom mimeTypes override & unknown extension fallback
    const customRes = await fetch(`${handle.url}/app.custom`);
    expect(customRes.headers.get("content-type")).toBe("application/x-uivm-custom");

    const unknownRes = await fetch(`${handle.url}/blob.unknownext`);
    expect(unknownRes.headers.get("content-type")).toBe("application/octet-stream");

    // 5. Non-GET/HEAD falls through to handler (returns 404 from null handler)
    const postRes = await fetch(`${handle.url}/robots.txt`, { method: "POST" });
    expect(postRes.status).toBe(404);

    // 6. Directory path without trailing slash falls through cleanly
    const dirRes = await fetch(`${handle.url}/assets`);
    expect(dirRes.status).toBe(404);
  });

  it("supports serveIndex: true and dotfiles: true when explicitly enabled", async () => {
    const fixture = createFixtureDirs();
    cleanups.push(fixture.cleanup);

    const handle = await startNodeServer({
      handler: () => null,
      staticDir: fixture.staticDir,
      staticOptions: {
        serveIndex: true,
        dotfiles: true,
        cacheControl: "public, max-age=120",
      },
      host: "127.0.0.1",
      port: 0,
      handleSignals: false,
    });
    handles.push(handle);

    const indexRes = await fetch(`${handle.url}/`);
    expect(indexRes.status).toBe(200);
    expect(indexRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await indexRes.text()).toContain("STATIC_INDEX");

    const wellKnownRes = await fetch(`${handle.url}/.well-known/health.txt`);
    expect(wellKnownRes.status).toBe(200);
    expect(wellKnownRes.headers.get("cache-control")).toBe("public, max-age=120");
    expect(await wellKnownRes.text()).toBe("ok");
  });

  it("rejects path traversal, malformed percent-encoding, and dotfiles cleanly without leaking files", async () => {
    const fixture = createFixtureDirs();
    cleanups.push(fixture.cleanup);

    const fallthroughPaths: string[] = [];
    const handle = await startNodeServer({
      handler: (req) => {
        fallthroughPaths.push(new URL(req.url).pathname);
        return null;
      },
      staticDir: fixture.staticDir,
      host: "127.0.0.1",
      port: 0,
      handleSignals: false,
    });
    handles.push(handle);

    const attacks = [
      "/../secret.txt",
      "/%2e%2e/secret.txt",
      "/%2E%2E/secret.txt",
      "/assets/../../secret.txt",
      "/assets/%2e%2e/%2e%2e/secret.txt",
      "/%2e%2e%5csecret.txt",
      "/..%5csecret.txt",
      "/%E0%A4%A",
      "/.env",
      "/.hidden/token.txt",
      "/%2eenv",
    ];

    for (const attackPath of attacks) {
      const res = await rawHttpRequest(handle.port, attackPath);
      expect(res.status, `expected 404 for ${attackPath}`).toBe(404);
      expect(res.body).not.toContain("TOP_SECRET_VALUE");
      expect(res.body).not.toContain("SECRET_KEY");
      expect(res.body).not.toContain("HIDDEN_TOKEN");
    }

    // All rejected requests fell through to the downstream handler (never served statically)
    expect(fallthroughPaths.length).toBe(attacks.length);
  });

  it("routes /, /api/uivm/ssr, /api/uivm/events (SSE), and /api/uivm/control through createUivmHandler", async () => {
    const fixture = createFixtureDirs();
    cleanups.push(fixture.cleanup);

    const router = createAppRouter();
    const server = createServer({
      tables: db,
      views: router.views,
      initialData: {
        items: [{ id: "1", title: "Live Node Item" }],
      },
    });
    cleanups.push(() => server.close());

    const ssr = createSsrRenderer({
      db,
      router,
      renderApp: ({ client }) => {
        const mounted = client.mount(allItemsView);
        const first = mounted.values()[0];
        return h.main([], [h.h1([], [h.text(first?.title ?? "empty")])]);
      },
    });

    const uivmHandler = createUivmHandler({
      server,
      router,
      ssr: (req, { server: srv, session }) =>
        ssr.toResponse(srv, req, TEMPLATE, { session }),
    });

    const handle = await startNodeServer({
      handler: uivmHandler,
      staticDir: fixture.staticDir,
      host: "127.0.0.1",
      port: 0,
      handleSignals: false,
    });
    handles.push(handle);

    // 1. Static asset is still served from staticDir
    const assetRes = await fetch(`${handle.url}/assets/app-abc123.js`);
    expect(assetRes.status).toBe(200);
    expect(await assetRes.text()).toBe('console.log("uivm");');

    // 2. Root "/" skips static index.html by default and renders SSR HTML via createUivmHandler
    const rootRes = await fetch(`${handle.url}/`, {
      headers: { accept: "text/html" },
    });
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get("content-type")).toContain("text/html");
    const rootHtml = await rootRes.text();
    expect(rootHtml).toContain("<title>Node SSR Home</title>");
    expect(rootHtml).toContain("Live Node Item");
    expect(rootHtml).not.toContain("STATIC_INDEX");

    // 3. /api/uivm/ssr returns dehydrated router snapshot JSON
    const ssrJsonRes = await fetch(`${handle.url}/api/uivm/ssr?path=/`);
    expect(ssrJsonRes.status).toBe(200);
    expect(ssrJsonRes.headers.get("content-type")).toContain("application/json");
    const ssrJson = await ssrJsonRes.text();
    expect(ssrJson).toContain("Live Node Item");

    // 4. /api/uivm/events (SSE) + /api/uivm/control live roundtrip
    const ac = new AbortController();
    const sseRes = await fetch(`${handle.url}/api/uivm/events`, {
      signal: ac.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();

    // Read initial ": connected\n\n" comment
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);
    expect(decoder.decode(firstChunk.value)).toContain(": connected");

    // Subscribe via /api/uivm/control and receive the initial IVM frame over SSE
    const controlRes = await fetch(`${handle.url}/api/uivm/control`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "subscribe",
        cutId: "cut-1",
        view: "allItems",
        params: {},
      }),
    });
    expect(controlRes.status).toBe(200);

    let sseBuffer = "";
    while (!sseBuffer.includes("Live Node Item")) {
      const next = await reader.read();
      if (next.done) break;
      sseBuffer += decoder.decode(next.value, { stream: true });
    }
    expect(sseBuffer).toContain("cut-1");
    expect(sseBuffer).toContain("Live Node Item");

    ac.abort();
    await reader.cancel().catch(() => {});
  });

  it("supports ephemeral port: 0 startup, idempotent close(), ordered onClose, and clean signal listener removal", async () => {
    const order: string[] = [];
    const server = createServer({ tables: db, views: [allItemsView] });
    cleanups.push(() => server.close());
    const uivmHandler = createUivmHandler({ server });
    const origClose = uivmHandler.close.bind(uivmHandler);
    const handlerCloseSpy = vi.fn(() => {
      order.push("handler.close");
      origClose();
    });
    const trackedHandler = {
      ...uivmHandler,
      close: handlerCloseSpy,
    };

    const sigintBefore = process.listenerCount("SIGINT");
    const sigtermBefore = process.listenerCount("SIGTERM");

    const onCloseSpy = vi.fn(async () => {
      expect(handle.server.listening).toBe(false);
      order.push("onClose");
    });

    const handle = await startNodeServer({
      handler: trackedHandler,
      port: 0,
      host: "127.0.0.1",
      handleSignals: true,
      onClose: onCloseSpy,
    });
    handles.push(handle);

    expect(handle.port).toBeGreaterThan(0);
    expect(handle.server.listening).toBe(true);
    expect(process.listenerCount("SIGINT")).toBe(sigintBefore + 1);
    expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore + 1);

    // Concurrent + repeated close() calls must be strictly idempotent
    await Promise.all([handle.close(), handle.close()]);
    await handle.close();

    expect(handle.server.listening).toBe(false);
    expect(handlerCloseSpy).toHaveBeenCalledTimes(1);
    expect(onCloseSpy).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["handler.close", "onClose"]);
    expect(process.listenerCount("SIGINT")).toBe(sigintBefore);
    expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore);
  });

  it("wires { handler, ssr, getExtra } identically to uivmVitePlugin and auto-reads staticDir/index.html", async () => {
    const fixture = createFixtureDirs();
    cleanups.push(fixture.cleanup);
    fs.writeFileSync(
      path.join(fixture.staticDir, "index.html"),
      "<!doctype html><html><head><!--uivm-ssr-head--></head><body><div id=\"app\"><!--uivm-ssr-html--></div><!--uivm-ssr--></body></html>",
      "utf8",
    );

    const server = createServer({ views: [], tables: [] });
    const handler = createUivmHandler({ server });
    const fakeSsr = {
      render: vi.fn(),
      injectTemplate: vi.fn(),
      toResponse: vi.fn(async (_srv: unknown, _req: Request, templateHtml: string, opts?: { extra?: { role: string } }) => {
        const html = templateHtml
          .replace("<!--uivm-ssr-head-->", "<title>Prod SSR</title>")
          .replace("<!--uivm-ssr-html-->", `<main>role:${opts?.extra?.role}</main>`)
          .replace("<!--uivm-ssr-->", "");
        return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
      }),
    };

    const handle = await startNodeServer({
      handler,
      ssr: fakeSsr as any,
      getExtra: () => ({ role: "admin" }),
      staticDir: fixture.staticDir,
      host: "127.0.0.1",
      port: 0,
      handleSignals: false,
      onClose: () => server.close(),
    });
    handles.push(handle);

    const htmlRes = await fetch(`${handle.url}/`);
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain("<title>Prod SSR</title>");
    expect(html).toContain("<main>role:admin</main>");
    expect(fakeSsr.toResponse).toHaveBeenCalledTimes(1);

    // Static assets still bypass SSR
    const jsRes = await fetch(`${handle.url}/assets/app-abc123.js`);
    expect(jsRes.status).toBe(200);
    expect(await jsRes.text()).toContain("console.log");
  });
});
