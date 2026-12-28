import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { h, useHead } from "@doeixd/uivm-dom";
import {
  createDb,
  createServer,
  createUivmHandler,
  defineSurface,
  defineView,
  table,
  type NodeIncomingMessageLike,
  type NodeServerResponseLike,
} from "@doeixd/uivm-planner";
import { defineRoute, defineRouter, notFound, redirect } from "@doeixd/uivm-planner/router";
import * as ssrMod from "../src/ssr.js";
import { createSsrRenderer } from "../src/ssr.js";
import { uivmVitePlugin, type ViteDevServerLike } from "../src/vite.js";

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

const NotFoundSurface = defineSurface({}, () => h.div([], [h.text("Not Found Page")]));

const TEMPLATE = [
  "<!doctype html>",
  "<html>",
  "<head><!--uivm-ssr-head--></head>",
  '<body><div id="app"><!--uivm-ssr-html--></div><!--uivm-ssr--></body>',
  "</html>",
].join("");

function createAppRouter() {
  return defineRouter({
    notFoundSurface: NotFoundSurface,
    routes: [
      defineRoute({
        id: "root",
        path: "/",
        head: {
          titleTemplate: "%s | UIVM App",
          meta: [{ name: "description", content: "Root description" }],
        },
        children: [
          defineRoute({
            id: "home",
            path: "/",
            surface: HomeSurface,
            head: {
              title: "Home",
              meta: [{ name: "og:type", content: "website" }],
            },
          }),
          defineRoute({
            id: "admin",
            path: "/admin",
            beforeEnter: ({ session }) => {
              const role = (session as { role?: string } | undefined)?.role;
              if (role !== "admin") return redirect("/login?next=%2Fadmin", { status: 302 });
            },
            surface: HomeSurface,
          }),
          defineRoute({
            id: "evilRedirect",
            path: "/evil-redirect",
            beforeEnter: () => redirect("//evil.example/phish", { status: 301 }),
            surface: HomeSurface,
          }),
          defineRoute({
            id: "missingGuard",
            path: "/missing",
            beforeEnter: () => notFound("Item gone"),
            surface: HomeSurface,
          }),
        ],
      }),
    ],
  });
}

describe("@doeixd/uivm/ssr — createSsrRenderer", () => {
  it("preserves all low-level @doeixd/uivm-dom/ssr re-exports", () => {
    expect(typeof ssrMod.createSsrDocument).toBe("function");
    expect(typeof ssrMod.escapeHtml).toBe("function");
    expect(typeof ssrMod.escapeAttr).toBe("function");
    expect(typeof ssrMod.mergeHeadDescriptors).toBe("function");
    expect(typeof ssrMod.renderHeadToHtml).toBe("function");
    expect(typeof ssrMod.renderToHtml).toBe("function");
    expect(typeof ssrMod.renderToHtmlWithHead).toBe("function");
    expect(typeof ssrMod.renderToHtmlStream).toBe("function");
  });

  it("renders 200 HTML with merged route + useHead metadata and cleans up SSR client", async () => {
    const router = createAppRouter();
    const server = createServer({
      tables: db,
      views: router.views,
      initialData: {
        items: [{ id: "1", title: "Alpha Item" }],
      },
    });

    let created = 0;
    let disposed = 0;
    const trackedDb = {
      createClient(opts: any) {
        created++;
        const client = db.createClient(opts);
        const origDispose = client.dispose.bind(client);
        client.dispose = () => {
          disposed++;
          origDispose();
        };
        return client;
      },
    };

    const onClientSpy = vi.fn();

    const ssr = createSsrRenderer<ReturnType<typeof db.createClient>, any, { role: string }>({
      db: trackedDb,
      router,
      onClient: onClientSpy,
      theme: ({ extra }) => (extra.role === "dark" ? "dark" : "light"),
      renderApp: ({ client, extra }) => {
        const mounted = client.mount(allItemsView);
        const first = mounted.values()[0];
        useHead({
          title: first ? `Item: ${first.title}` : "Empty",
          meta: [{ name: "description", content: "Component override description" }],
        });
        return h.main([h.DataRole(extra.role)], [h.h1([], [h.text(first?.title ?? "none")])]);
      },
    });

    const result = await ssr.render(server, "/", {
      session: { user: "alice" },
      extra: { role: "dark" },
    });

    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") throw new Error("expected ok");
    expect(result.status).toBe(200);
    expect(result.html).toContain("Alpha Item");
    expect(result.html).toContain('data-role="dark"');
    // Merged head: component useHead title uses route titleTemplate, overrides description, keeps og:type from route
    expect(result.headHtml).toContain("<title>Item: Alpha Item | UIVM App</title>");
    expect(result.headHtml).toContain('content="Component override description"');
    expect(result.headHtml).toContain('name="og:type" content="website"');
    expect(result.scriptTag).toContain('window["__UIVM_SSR__"]=');
    expect(result.scriptTag).toContain('"role":"dark"');
    expect(onClientSpy).toHaveBeenCalledTimes(1);
    expect(created).toBe(1);
    expect(disposed).toBe(1);

    const html = ssr.injectTemplate(TEMPLATE, result);
    expect(html).toContain("<head><title>Item: Alpha Item | UIVM App</title>");
    expect(html).toContain('<div id="app"><main');
    expect(html).toContain("<script>window[");

    server.close();
  });

  it("handles 302/301 redirects without creating a client and sanitizes unsafe redirect locations", async () => {
    const router = createAppRouter();
    const server = createServer({ tables: db, views: router.views });
    const createClientSpy = vi.fn((opts: any) => db.createClient(opts));
    const renderAppSpy = vi.fn(() => h.div([], []));

    const ssr = createSsrRenderer({
      db: { createClient: createClientSpy },
      router,
      renderApp: renderAppSpy,
    });

    const res302 = await ssr.render(server, "/admin", { session: { role: "guest" } });
    expect(res302).toEqual({
      kind: "redirect",
      status: 302,
      location: "/login?next=%2Fadmin",
    });
    expect(createClientSpy).not.toHaveBeenCalled();
    expect(renderAppSpy).not.toHaveBeenCalled();

    // Unsafe protocol-relative redirect sanitized to "/"
    const resEvil = await ssr.toResponse(server, "http://localhost/evil-redirect", TEMPLATE);
    expect(resEvil.status).toBe(301);
    expect(resEvil.headers.get("location")).toBe("/");
    expect(createClientSpy).not.toHaveBeenCalled();

    // Streaming mode also returns redirect Response directly
    const resStreamRedirect = await ssr.toResponse(
      server,
      new Request("http://localhost/admin"),
      TEMPLATE,
      { stream: true },
    );
    expect(resStreamRedirect.status).toBe(302);
    expect(resStreamRedirect.headers.get("location")).toBe("/login?next=%2Fadmin");

    server.close();
  });

  it("returns 404 for unmatched routes and beforeEnter notFound()", async () => {
    const router = createAppRouter();
    const server = createServer({ tables: db, views: router.views });
    const ssr = createSsrRenderer({
      db,
      router,
      renderApp: ({ router: r }) =>
        h.div([], [h.text(r.current().notFound ? "404-view" : "ok-view")]),
    });

    const unmatched = await ssr.toResponse(server, "/does-not-exist", TEMPLATE);
    expect(unmatched.status).toBe(404);
    expect(await unmatched.text()).toContain("404-view");

    const guarded = await ssr.toResponse(server, "/missing", TEMPLATE);
    expect(guarded.status).toBe(404);

    server.close();
  });

  it("escapes XSS payloads and preserves $& / $' / $$ sequences verbatim during template injection", async () => {
    const router = createAppRouter();
    const nastyTitle = `</script><script>alert(1)</script> & $& $' $$ \u2028\u2029`;
    const server = createServer({
      tables: db,
      views: router.views,
      initialData: {
        items: [{ id: "xss", title: nastyTitle }],
      },
    });

    // Reject invalid globalKey
    expect(() =>
      createSsrRenderer({
        db,
        router,
        globalKey: "foo;alert(1)",
        renderApp: () => h.div([], []),
      }),
    ).toThrow(TypeError);

    const ssr = createSsrRenderer({
      db,
      router,
      globalKey: "__CUSTOM_SSR__",
      renderApp: ({ client }) => {
        const mounted = client.mount(allItemsView);
        const title = mounted.values()[0]?.title ?? "";
        return h.p([], [h.text(title)]);
      },
    });

    const res = await ssr.render(server, "/");
    expect(res.kind).toBe("ok");
    if (res.kind !== "ok") throw new Error("expected ok");

    // Inline script must contain zero raw <, >, &, U+2028, U+2029 inside JSON payload
    const innerScript = res.scriptTag
      .replace(/^<script>window\["__CUSTOM_SSR__"\]=/, "")
      .replace(/;<\/script>$/, "");
    expect(innerScript).not.toContain("<");
    expect(innerScript).not.toContain(">");
    expect(innerScript).not.toContain("&");
    expect(innerScript).not.toContain("\u2028");
    expect(innerScript).not.toContain("\u2029");
    expect(innerScript).toContain("\\u003c/script\\u003e");

    // injectTemplate uses function replacers so $&, $', $$ are NOT expanded into markers/suffixes,
    // and route titleTemplate is applied once (never double-templated)
    const full = ssr.injectTemplate(TEMPLATE, res);
    expect(full).toContain("<title>Home | UIVM App</title>");
    expect(full).not.toContain("UIVM App | UIVM App");
    expect(full).not.toContain("<!--uivm-ssr-html-->");
    expect(full).not.toContain("<!--uivm-ssr-->");
    expect(full).toContain("$&amp; $' $$");
    expect(full).toContain("$\\u0026 $' $$");

    server.close();
  });

  it("streams HTML with deterministic client cleanup on normal completion, error, and cancel", async () => {
    const router = createAppRouter();
    const server = createServer({
      tables: db,
      views: router.views,
      initialData: {
        items: [{ id: "s1", title: "Streamed Item" }],
      },
    });

    let activeClients = 0;
    const trackedDb = {
      createClient(opts: any) {
        activeClients++;
        const client = db.createClient(opts);
        const origDispose = client.dispose.bind(client);
        client.dispose = () => {
          activeClients--;
          origDispose();
        };
        return client;
      },
    };

    let shouldThrow = false;
    const ssr = createSsrRenderer({
      db: trackedDb,
      router,
      renderApp: ({ client }) => {
        if (shouldThrow) throw new Error("render boom");
        const mounted = client.mount(allItemsView);
        useHead({ title: "Streamed Title" });
        return h.section([], [h.text(mounted.values()[0]?.title ?? "")]);
      },
    });

    // 1. Normal streamed response matches buffered HTML
    const buffered = await ssr.toResponse(server, "/", TEMPLATE, {
      headers: { "x-ssr": "buffered" },
    });
    const streamed = await ssr.toResponse(server, "/", TEMPLATE, {
      stream: true,
      headers: { "x-ssr": "streamed" },
    });
    expect(streamed.status).toBe(200);
    expect(streamed.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(streamed.headers.get("x-ssr")).toBe("streamed");
    expect(await streamed.text()).toBe(await buffered.text());
    expect(activeClients).toBe(0);

    // 2. Cancelled stream still has 0 leaked clients
    const cancelledRes = await ssr.toResponse(server, "/", TEMPLATE, { stream: true });
    await cancelledRes.body!.cancel();
    expect(activeClients).toBe(0);

    // 3. Throwing renderApp still cleans up client deterministically
    shouldThrow = true;
    await expect(ssr.render(server, "/")).rejects.toThrow("render boom");
    expect(activeClients).toBe(0);

    server.close();
  });
});

describe("@doeixd/uivm/vite — uivmVitePlugin", () => {
  it("configures SolidJS 2.0 browser conditions and dedupe packages properly", () => {
    const plugin = uivmVitePlugin({ dedupe: ["my-lib"] });

    // Client build adds "browser" condition & merges dedupe
    const clientCfg = plugin.config(
      {
        resolve: {
          conditions: ["custom"],
          dedupe: ["effect", "custom-dep"],
        },
      },
      { command: "serve", isSsrBuild: false },
    );
    expect(clientCfg.resolve?.conditions).toEqual(["browser", "custom"]);
    expect(clientCfg.resolve?.dedupe).toEqual([
      "effect",
      "custom-dep",
      "solid-js",
      "@solidjs/signals",
      "@tanstack/db",
      "my-lib",
    ]);

    // Default conditions when userConfig has none
    const defaultClientCfg = plugin.config({}, { command: "build" });
    expect(defaultClientCfg.resolve?.conditions).toEqual([
      "browser",
      "module",
      "import",
      "default",
    ]);

    // SSR build does not inject browser conditions
    const ssrCfg = plugin.config({}, { command: "build", isSsrBuild: true });
    expect(ssrCfg.resolve?.conditions).toBeUndefined();
    expect(ssrCfg.resolve?.dedupe).toContain("solid-js");

    // browserConditions: false disables browser conditions even on client build
    const disabledPlugin = uivmVitePlugin({ browserConditions: false });
    expect(disabledPlugin.config({}, { command: "serve" }).resolve?.conditions).toBeUndefined();
  });

  it("lazily loads devServer.entry once, mounts middleware, transforms index.html with SSR, and closes on httpServer close", async () => {
    const router = createAppRouter();
    const server = createServer({
      tables: db,
      views: router.views,
      initialData: {
        items: [{ id: "v1", title: "Vite SSR Item" }],
      },
    });
    const handler = createUivmHandler({ server, router });
    const closeSpy = vi.spyOn(handler, "close");
    const ssr = createSsrRenderer({
      db,
      router,
      renderApp: ({ client }) => {
        const mounted = client.mount(allItemsView);
        useHead({ title: "Vite Title" });
        return h.div([], [h.text(mounted.values()[0]?.title ?? "")]);
      },
    });

    const middlewares: Array<
      (req: NodeIncomingMessageLike, res: NodeServerResponseLike, next: (err?: unknown) => void) => void
    > = [];
    const httpServerEmitter = new EventEmitter();
    const ssrLoadModule = vi.fn(async () => ({
      default: { handler, ssr },
    }));

    const fakeViteServer: ViteDevServerLike = {
      middlewares: {
        use(fn) {
          middlewares.push(fn);
        },
      },
      httpServer: {
        once(event, listener) {
          httpServerEmitter.once(event, listener);
        },
      },
      ssrLoadModule,
    };

    const plugin = uivmVitePlugin({
      devServer: { entry: "/src/server/dev-entry.ts" },
    });

    plugin.configureServer!(fakeViteServer);
    expect(middlewares).toHaveLength(1);
    expect(ssrLoadModule).not.toHaveBeenCalled();

    // 1. First API request loads entry and responds with JSON snapshot
    const req1 = Object.assign(new EventEmitter(), {
      method: "GET",
      url: "/api/uivm/ssr?path=/",
      headers: { host: "localhost:5173" },
    }) as unknown as NodeIncomingMessageLike;

    const chunks: Uint8Array[] = [];
    const resEmitter = new EventEmitter();
    const res1: NodeServerResponseLike & EventEmitter = Object.assign(resEmitter, {
      statusCode: 200,
      writableEnded: false,
      setHeader() {
        return res1;
      },
      write(chunk: Uint8Array | string) {
        chunks.push(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
        return true;
      },
      end(chunk?: Uint8Array | string) {
        if (chunk !== undefined) {
          chunks.push(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
        }
        res1.writableEnded = true;
        resEmitter.emit("finish");
        return res1;
      },
    });

    await new Promise<void>((resolve) => {
      resEmitter.once("finish", resolve);
      middlewares[0]!(req1, res1, () => resolve());
    });
    expect(ssrLoadModule).toHaveBeenCalledTimes(1);
    const bodyText = new TextDecoder().decode(Buffer.concat(chunks));
    expect(bodyText).toContain("Vite SSR Item");

    // 2. Unmatched request calls next() and reuses cached module (still only 1 ssrLoadModule call!)
    const req2 = Object.assign(new EventEmitter(), {
      method: "GET",
      url: "/src/main.ts",
      headers: { host: "localhost:5173" },
    }) as unknown as NodeIncomingMessageLike;
    const nextSpy = vi.fn();
    middlewares[0]!(req2, res1, nextSpy);
    expect(nextSpy).toHaveBeenCalledTimes(1);
    expect(ssrLoadModule).toHaveBeenCalledTimes(1);

    // 3. transformIndexHtml renders & injects SSR HTML
    const transformed = await plugin.transformIndexHtml!(TEMPLATE, {
      originalUrl: "/",
      server: fakeViteServer,
    });
    expect(transformed).toContain("<title>Vite Title | UIVM App</title>");
    expect(transformed).toContain("Vite SSR Item");
    expect(transformed).toContain('window["__UIVM_SSR__"]=');
    expect(ssrLoadModule).toHaveBeenCalledTimes(1);

    // 4. transformIndexHtml falls back cleanly to original HTML on redirect
    const redirectFallback = await plugin.transformIndexHtml!(TEMPLATE, {
      originalUrl: "/admin",
      server: fakeViteServer,
    });
    expect(redirectFallback).toBe(TEMPLATE);

    // 5. transformIndexHtml falls back cleanly on SSR error without throwing
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const renderSpy = vi.spyOn(ssr, "render").mockRejectedValueOnce(new Error("boom"));
    const errorFallback = await plugin.transformIndexHtml!(TEMPLATE, {
      originalUrl: "/",
      server: fakeViteServer,
    });
    expect(errorFallback).toBe(TEMPLATE);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    renderSpy.mockRestore();
    warnSpy.mockRestore();

    // 6. httpServer close closes the UivmHandler
    httpServerEmitter.emit("close");
    expect(closeSpy).toHaveBeenCalledTimes(1);

    server.close();
  });

  it("omits transformIndexHtml when devServer.ssr is false", () => {
    const plugin = uivmVitePlugin({
      devServer: { entry: "/src/server/dev-entry.ts", ssr: false },
    });
    expect(plugin.configureServer).toBeDefined();
    expect(plugin.transformIndexHtml).toBeUndefined();
  });
});
