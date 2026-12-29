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
import { defineRoute, defineRouter } from "@doeixd/uivm-planner/router";
import { createSsrRenderer } from "../src/ssr.js";
import {
  UIVM_VIRTUAL_MODULE_NAMES,
  createDevRuntimeManager,
  uivmVitePlugin,
  type UivmDevServerEntry,
  type ViteDevServerLike,
  type ViteModuleNodeLike,
} from "../src/vite.js";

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
      }),
    ],
  });
}

function createGenerationFixture(
  label: string,
  opts?: { withDispose?: boolean; asyncDisposeMs?: number; slowHandleMs?: number },
) {
  const router = createAppRouter();
  const server = createServer({
    tables: db,
    views: router.views,
    initialData: {
      items: [{ id: "1", title: label }],
    },
  });
  const baseHandler = createUivmHandler({ server, router });
  const handlerCloseSpy = vi.spyOn(baseHandler, "close");

  const handler =
    opts?.slowHandleMs && opts.slowHandleMs > 0
      ? {
          ...baseHandler,
          matches: baseHandler.matches.bind(baseHandler),
          close: () => baseHandler.close(),
          async tryHandle(req: Request) {
            await new Promise((r) => setTimeout(r, opts.slowHandleMs));
            return baseHandler.tryHandle(req);
          },
        }
      : baseHandler;

  const ssr = createSsrRenderer({
    db,
    router,
    renderApp: ({ client }) => {
      const mounted = client.mount(allItemsView);
      useHead({ title: `Title: ${label}` });
      return h.main([], [h.text(mounted.values()[0]?.title ?? "empty")]);
    },
  });

  const disposeSpy = vi.fn(async () => {
    if (opts?.asyncDisposeMs) {
      await new Promise((r) => setTimeout(r, opts.asyncDisposeMs));
    }
    baseHandler.close();
    server.close();
  });

  const entry: UivmDevServerEntry = {
    handler,
    ssr,
    ...(opts?.withDispose !== false ? { dispose: disposeSpy } : {}),
  };

  return {
    entry,
    server,
    handler,
    disposeSpy,
    handlerCloseSpy,
    cleanup() {
      try {
        baseHandler.close();
      } catch {
        /* ignore */
      }
      try {
        server.close();
      } catch {
        /* ignore */
      }
    },
  };
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockRequest(url: string, method = "GET"): NodeIncomingMessageLike & EventEmitter {
  return Object.assign(new EventEmitter(), {
    method,
    url,
    headers: { host: "localhost:5173" },
  }) as unknown as NodeIncomingMessageLike & EventEmitter;
}

function createMockResponse() {
  const chunks: Uint8Array[] = [];
  const emitter = new EventEmitter();
  const res: NodeServerResponseLike & EventEmitter = Object.assign(emitter, {
    statusCode: 200,
    writableEnded: false,
    destroyed: false,
    setHeader() {
      return res;
    },
    write(chunk: Uint8Array | string) {
      chunks.push(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
      return true;
    },
    end(chunk?: Uint8Array | string) {
      if (chunk !== undefined) {
        chunks.push(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
      }
      res.writableEnded = true;
      emitter.emit("finish");
      return res;
    },
  });
  return {
    res,
    emitter,
    getBody() {
      return new TextDecoder().decode(Buffer.concat(chunks));
    },
  };
}

type MiddlewareFn = (
  req: NodeIncomingMessageLike,
  res: NodeServerResponseLike,
  next: (err?: unknown) => void,
) => void;

function invokeMiddleware(mw: MiddlewareFn, url: string) {
  const req = createMockRequest(url);
  const { res, emitter, getBody } = createMockResponse();
  return new Promise<{ body: string; nextErr?: unknown; passedThrough: boolean }>((resolve) => {
    emitter.once("finish", () => resolve({ body: getBody(), passedThrough: false }));
    mw(req, res, (err?: unknown) => {
      resolve({ body: getBody(), nextErr: err, passedThrough: true });
    });
  });
}

describe("@doeixd/uivm/vite — Generational HMR dev runtime lifecycle", () => {
  it("1. coalesces concurrent requests during initial load into exactly 1 ssrLoadModule call", async () => {
    const gen1 = createGenerationFixture("Gen1-Concurrent");
    const deferred = createDeferred<{ default: UivmDevServerEntry }>();
    const ssrLoadModule = vi.fn(() => deferred.promise);

    const middlewares: MiddlewareFn[] = [];
    const httpServerEmitter = new EventEmitter();
    const fakeServer: ViteDevServerLike = {
      middlewares: { use: (fn) => middlewares.push(fn) },
      httpServer: { once: (ev, fn) => httpServerEmitter.once(ev, fn) },
      ssrLoadModule,
    };

    const plugin = uivmVitePlugin({
      devServer: { entry: "/src/server/dev-entry.ts" },
    });
    plugin.configureServer!(fakeServer);

    // Fire 3 concurrent HTTP requests + 2 concurrent SSR transformIndexHtml calls before load resolves
    const pReq1 = invokeMiddleware(middlewares[0]!, "/api/uivm/ssr?path=/");
    const pReq2 = invokeMiddleware(middlewares[0]!, "/api/uivm/ssr?path=/");
    const pReq3 = invokeMiddleware(middlewares[0]!, "/api/uivm/ssr?path=/");
    const pSsr1 = plugin.transformIndexHtml!(TEMPLATE, { originalUrl: "/", server: fakeServer });
    const pSsr2 = plugin.transformIndexHtml!(TEMPLATE, { originalUrl: "/", server: fakeServer });

    // Only ONE ssrLoadModule invocation should be in flight
    expect(ssrLoadModule).toHaveBeenCalledTimes(1);

    deferred.resolve({ default: gen1.entry });
    const [r1, r2, r3, s1, s2] = await Promise.all([pReq1, pReq2, pReq3, pSsr1, pSsr2]);

    expect(ssrLoadModule).toHaveBeenCalledTimes(1);
    expect(r1.body).toContain("Gen1-Concurrent");
    expect(r2.body).toContain("Gen1-Concurrent");
    expect(r3.body).toContain("Gen1-Concurrent");
    expect(s1).toContain("Gen1-Concurrent");
    expect(s2).toContain("Gen1-Concurrent");

    httpServerEmitter.emit("close");
    expect(gen1.disposeSpy).toHaveBeenCalledTimes(1);
    gen1.cleanup();
  });

  it("2. slow load racing against a hot edit: stale generation self-disposes and NEVER overwrites newer generation", async () => {
    const gen1 = createGenerationFixture("Stale-Gen1");
    const gen2 = createGenerationFixture("Fresh-Gen2");

    const load1 = createDeferred<{ default: UivmDevServerEntry }>();
    const load2 = createDeferred<{ default: UivmDevServerEntry }>();
    const ssrLoadModule = vi
      .fn<ViteDevServerLike["ssrLoadModule"]>()
      .mockImplementationOnce(() => load1.promise)
      .mockImplementationOnce(() => load2.promise);

    const fakeServer: ViteDevServerLike = {
      middlewares: { use: () => {} },
      ssrLoadModule,
    };

    const manager = createDevRuntimeManager({ entry: "/src/server/dev-entry.ts" });

    // Start slow load for generation 1
    const p1 = manager.load(fakeServer);
    expect(ssrLoadModule).toHaveBeenCalledTimes(1);
    expect(manager.generation).toBe(1);

    // Hot edit arrives before generation 1 finishes loading -> bumps generation to 2
    await manager.invalidate("hmr:edit");
    expect(manager.generation).toBe(2);

    // New request starts loading generation 2 and finishes fast
    const p2 = manager.load(fakeServer);
    expect(ssrLoadModule).toHaveBeenCalledTimes(2);
    load2.resolve({ default: gen2.entry });

    const resolved2 = await p2;
    expect(resolved2).toBe(gen2.entry);
    expect(manager.activeGeneration).toBe(2);
    expect(manager.currentEntry).toBe(gen2.entry);

    // Now the slow generation 1 load finally resolves late!
    load1.resolve({ default: gen1.entry });
    const resolved1 = await p1;

    // Stale gen1 MUST have self-disposed immediately and NEVER overwritten gen2
    expect(gen1.disposeSpy).toHaveBeenCalledTimes(1);
    expect(gen2.disposeSpy).toHaveBeenCalledTimes(0);
    expect(manager.currentEntry).toBe(gen2.entry);
    expect(manager.activeGeneration).toBe(2);
    // Caller waiting on p1 seamlessly receives the active gen2 entry without a 3rd load
    expect(resolved1).toBe(gen2.entry);
    expect(ssrLoadModule).toHaveBeenCalledTimes(2);

    await manager.close();
    expect(gen1.disposeSpy).toHaveBeenCalledTimes(1);
    expect(gen2.disposeSpy).toHaveBeenCalledTimes(1);
    gen1.cleanup();
    gen2.cleanup();
  });

  it("2b. stale load resolving after close() self-disposes and rejects cleanly", async () => {
    const gen1 = createGenerationFixture("Closing-Gen1");
    const load1 = createDeferred<{ default: UivmDevServerEntry }>();
    const fakeServer: ViteDevServerLike = {
      middlewares: { use: () => {} },
      ssrLoadModule: vi.fn(() => load1.promise),
    };

    const manager = createDevRuntimeManager({ entry: "/src/server/dev-entry.ts" });
    const p1 = manager.load(fakeServer);
    await manager.close();

    load1.resolve({ default: gen1.entry });
    await expect(p1).rejects.toThrow(/closed/i);
    expect(gen1.disposeSpy).toHaveBeenCalledTimes(1);
    expect(manager.currentEntry).toBeUndefined();
    gen1.cleanup();
  });

  it("3. two edits + transitive dependency invalidation: fresh HTTP & SSR output, 1 dispose() per retired gen, legacy handler.close() fallback, and coalesced HMR notifications", async () => {
    // Gen 1 uses custom dispose(); Gen 2 omits dispose() to test legacy handler.close() fallback; Gen 3 uses custom dispose()
    const gen1 = createGenerationFixture("Version-One", { withDispose: true });
    const gen2 = createGenerationFixture("Version-Two", { withDispose: false });
    const gen3 = createGenerationFixture("Version-Three", { withDispose: true });

    let currentFixture = gen1;
    const ssrLoadModule = vi.fn(async () => ({ default: currentFixture.entry }));

    // Build a transitive module graph:
    // dev-entry.ts -> rules.ts -> db.ts
    // client-only: styles.css (not connected to dev-entry.ts)
    const dbNode: ViteModuleNodeLike = {
      id: "/repo/src/server/db.ts",
      file: "/repo/src/server/db.ts",
      importers: new Set<ViteModuleNodeLike>(),
      importedModules: new Set<ViteModuleNodeLike>(),
    };
    const rulesNode: ViteModuleNodeLike = {
      id: "/repo/src/server/rules.ts",
      file: "/repo/src/server/rules.ts",
      importers: new Set<ViteModuleNodeLike>(),
      importedModules: new Set<ViteModuleNodeLike>([dbNode]),
    };
    const entryNode: ViteModuleNodeLike = {
      id: "/repo/src/server/dev-entry.ts",
      file: "/repo/src/server/dev-entry.ts",
      url: "/src/server/dev-entry.ts",
      importers: new Set<ViteModuleNodeLike>(),
      importedModules: new Set<ViteModuleNodeLike>([rulesNode]),
    };
    (rulesNode.importers as Set<ViteModuleNodeLike>).add(entryNode);
    (dbNode.importers as Set<ViteModuleNodeLike>).add(rulesNode);

    const clientCssNode: ViteModuleNodeLike = {
      id: "/repo/src/client/styles.css",
      file: "/repo/src/client/styles.css",
      importers: new Set<ViteModuleNodeLike>(),
      importedModules: new Set<ViteModuleNodeLike>(),
    };

    const byId = new Map<string, ViteModuleNodeLike>([
      ["/src/server/dev-entry.ts", entryNode],
      ["/repo/src/server/dev-entry.ts", entryNode],
      ["/repo/src/server/rules.ts", rulesNode],
      ["/repo/src/server/db.ts", dbNode],
      ["/repo/src/client/styles.css", clientCssNode],
    ]);

    const middlewares: MiddlewareFn[] = [];
    const httpServerEmitter = new EventEmitter();
    const fakeServer: ViteDevServerLike = {
      config: { root: "/repo" },
      middlewares: { use: (fn) => middlewares.push(fn) },
      httpServer: { once: (ev, fn) => httpServerEmitter.once(ev, fn) },
      moduleGraph: {
        getModuleById: (id) => byId.get(id),
        getModulesByFile: (file) => {
          const m = byId.get(file);
          return m ? new Set([m]) : undefined;
        },
      },
      ssrLoadModule,
    };

    const plugin = uivmVitePlugin({
      devServer: { entry: "/src/server/dev-entry.ts" },
    });
    plugin.configureServer!(fakeServer);

    // Generation 1: HTTP + SSR
    const http1 = await invokeMiddleware(middlewares[0]!, "/api/uivm/ssr?path=/");
    const ssr1 = await plugin.transformIndexHtml!(TEMPLATE, { originalUrl: "/", server: fakeServer });
    expect(http1.body).toContain("Version-One");
    expect(ssr1).toContain("Version-One");
    expect(ssrLoadModule).toHaveBeenCalledTimes(1);

    // Client-only edit must NOT invalidate server runtime
    await plugin.handleHotUpdate!({
      file: "/repo/src/client/styles.css",
      timestamp: 1000,
      modules: [clientCssNode],
      server: fakeServer,
    });
    expect(plugin.devRuntime!.generation).toBe(1);
    expect(gen1.disposeSpy).toHaveBeenCalledTimes(0);

    // Edit 1: transitive dependency db.ts changed -> Vite 6 fires hotUpdate for BOTH ssr & client + handleHotUpdate with same timestamp!
    // Must coalesce into a SINGLE generation increment!
    currentFixture = gen2;
    await Promise.all([
      plugin.hotUpdate!({
        file: "/repo/src/server/db.ts",
        timestamp: 2000,
        modules: [dbNode],
        environment: { name: "ssr", moduleGraph: fakeServer.moduleGraph },
        server: fakeServer,
      }),
      plugin.hotUpdate!({
        file: "/repo/src/server/db.ts",
        timestamp: 2000,
        modules: [dbNode],
        environment: { name: "client", moduleGraph: fakeServer.moduleGraph },
        server: fakeServer,
      }),
      plugin.handleHotUpdate!({
        file: "/repo/src/server/db.ts",
        timestamp: 2000,
        modules: [dbNode],
        server: fakeServer,
      }),
    ]);

    expect(plugin.devRuntime!.generation).toBe(2);
    expect(gen1.disposeSpy).toHaveBeenCalledTimes(1);

    // Generation 2: fresh HTTP + SSR output
    const http2 = await invokeMiddleware(middlewares[0]!, "/api/uivm/ssr?path=/");
    const ssr2 = await plugin.transformIndexHtml!(TEMPLATE, { originalUrl: "/", server: fakeServer });
    expect(http2.body).toContain("Version-Two");
    expect(ssr2).toContain("Version-Two");
    expect(ssrLoadModule).toHaveBeenCalledTimes(2);

    // Edit 2: rules.ts changed -> retires Generation 2 (which has no dispose(), so legacy handler.close() MUST run once!)
    currentFixture = gen3;
    await plugin.handleHotUpdate!({
      file: "/repo/src/server/rules.ts",
      timestamp: 3000,
      modules: [rulesNode],
      server: fakeServer,
    });

    expect(plugin.devRuntime!.generation).toBe(3);
    expect(gen2.handlerCloseSpy).toHaveBeenCalledTimes(1);
    expect(gen1.disposeSpy).toHaveBeenCalledTimes(1); // still 1

    // Generation 3: fresh HTTP + SSR output
    const http3 = await invokeMiddleware(middlewares[0]!, "/api/uivm/ssr?path=/");
    const ssr3 = await plugin.transformIndexHtml!(TEMPLATE, { originalUrl: "/", server: fakeServer });
    expect(http3.body).toContain("Version-Three");
    expect(ssr3).toContain("Version-Three");
    expect(ssrLoadModule).toHaveBeenCalledTimes(3);

    // Shutdown disposes Gen 3 once, never re-disposes Gen 1 or Gen 2
    httpServerEmitter.emit("close");
    expect(gen3.disposeSpy).toHaveBeenCalledTimes(1);
    expect(gen2.handlerCloseSpy).toHaveBeenCalledTimes(1);
    expect(gen1.disposeSpy).toHaveBeenCalledTimes(1);

    gen1.cleanup();
    gen2.cleanup();
    gen3.cleanup();
  });

  it("3b. supports watchFiles, forward-only importedModules graphs, and same-turn HMR coalescing without timestamps", async () => {
    const gen1 = createGenerationFixture("Graph-V1");
    const gen2 = createGenerationFixture("Graph-V2");
    const gen3 = createGenerationFixture("Graph-V3");

    let current = gen1;
    const depLeaf: ViteModuleNodeLike = {
      id: "/repo/src/server/schema.ts",
      file: "/repo/src/server/schema.ts",
    };
    const entryOnlyForward: ViteModuleNodeLike = {
      id: "/src/server/dev-entry.ts",
      file: "/repo/src/server/dev-entry.ts",
      importedModules: new Set([depLeaf]),
    };

    const fakeServer: ViteDevServerLike = {
      config: { root: "/repo" },
      middlewares: { use: () => {} },
      moduleGraph: {
        getModuleById: (id) => (id === "/src/server/dev-entry.ts" ? entryOnlyForward : undefined),
      },
      ssrLoadModule: vi.fn(async () => ({ default: current.entry })),
    };

    const plugin = uivmVitePlugin({
      devServer: {
        entry: "/src/server/dev-entry.ts",
        watchFiles: ["/repo/src/shared/contracts.ts"],
      },
    });
    plugin.configureServer!(fakeServer);

    await plugin.devRuntime!.load(fakeServer);
    expect(plugin.devRuntime!.generation).toBe(1);

    // Same-turn duplicate hotUpdate + handleHotUpdate WITHOUT timestamps coalesce into ONE increment
    current = gen2;
    await Promise.all([
      plugin.hotUpdate!({ file: "/repo/src/server/schema.ts", server: fakeServer }),
      plugin.handleHotUpdate!({ file: "/repo/src/server/schema.ts", server: fakeServer }),
    ]);
    expect(plugin.devRuntime!.generation).toBe(2);
    expect(gen1.disposeSpy).toHaveBeenCalledTimes(1);

    await plugin.devRuntime!.load(fakeServer);

    // Next edit via explicit watchFiles (in a separate turn) triggers a fresh invalidation
    current = gen3;
    await plugin.handleHotUpdate!({ file: "/repo/src/shared/contracts.ts", server: fakeServer });
    expect(plugin.devRuntime!.generation).toBe(3);
    expect(gen2.disposeSpy).toHaveBeenCalledTimes(1);

    await plugin.devRuntime!.close();
    gen1.cleanup();
    gen2.cleanup();
    gen3.cleanup();
  });

  it("4. drains active request leases on retirement and forces teardown after drainTimeoutMs so SSE cannot hang reload", async () => {
    const gen1 = createGenerationFixture("Drain-Gen1");
    const gen2 = createGenerationFixture("Drain-Gen2");

    let active = gen1;
    const fakeServer: ViteDevServerLike = {
      middlewares: { use: () => {} },
      ssrLoadModule: vi.fn(async () => ({ default: active.entry })),
    };

    // Part A: Ordinary in-flight request drains cleanly before disposal
    const manager = createDevRuntimeManager({
      entry: "/src/server/dev-entry.ts",
      drainTimeoutMs: 500,
    });

    const lease1 = await manager.acquireLease(fakeServer);
    expect(lease1.generation).toBe(1);
    expect(manager.activeLeases(1)).toBe(1);

    // Invalidate while lease1 is active
    active = gen2;
    const retirePromise = manager.invalidate("hmr");

    // Retiring generation MUST NOT dispose yet while ordinary request holds lease
    expect(gen1.disposeSpy).not.toHaveBeenCalled();

    // New request immediately skips retiring Gen 1 and acquires Gen 2!
    const lease2 = await manager.acquireLease(fakeServer);
    expect(lease2.generation).toBe(2);
    expect(lease2.entry).toBe(gen2.entry);
    expect(gen1.disposeSpy).not.toHaveBeenCalled();

    // Release Gen 1's lease -> Gen 1 immediately finishes draining and disposes once!
    lease1.release();
    await retirePromise;
    expect(gen1.disposeSpy).toHaveBeenCalledTimes(1);

    // Part B: Long-lived SSE lease NEVER releases on its own -> drainTimeoutMs forces teardown!
    const gen3 = createGenerationFixture("Post-SSE-Gen3");
    const sseManager = createDevRuntimeManager({
      entry: "/src/server/dev-entry.ts",
      drainTimeoutMs: 40,
    });

    let sseResClosed = false;
    const sseEntry = createGenerationFixture("SSE-Gen");
    const sseDispose = vi.fn(() => {
      sseResClosed = true;
      sseEntry.cleanup();
    });
    const sseServer: ViteDevServerLike = {
      middlewares: { use: () => {} },
      ssrLoadModule: vi
        .fn<ViteDevServerLike["ssrLoadModule"]>()
        .mockResolvedValueOnce({ default: { ...sseEntry.entry, dispose: sseDispose } })
        .mockResolvedValueOnce({ default: gen3.entry }),
    };

    const sseLease = await sseManager.acquireLease(sseServer);
    expect(sseLease.generation).toBe(1);

    const start = Date.now();
    await sseManager.invalidate("hmr:sse");
    const elapsed = Date.now() - start;

    // Forced teardown ran after timeout without hanging forever
    expect(sseResClosed).toBe(true);
    expect(sseDispose).toHaveBeenCalledTimes(1);
    expect(elapsed).toBeLessThan(1000);

    // Releasing the lease AFTER forced teardown must NOT trigger a second dispose()
    sseLease.release();
    expect(sseDispose).toHaveBeenCalledTimes(1);

    // Next generation loads cleanly
    const nextLease = await sseManager.acquireLease(sseServer);
    expect(nextLease.generation).toBe(2);
    nextLease.release();

    lease2.release();
    await manager.close();
    await sseManager.close();
    gen1.cleanup();
    gen2.cleanup();
    gen3.cleanup();
  });

  it("4b. drains in-flight HTTP middleware requests cleanly through uivmVitePlugin before retiring old generation", async () => {
    const gen1 = createGenerationFixture("Slow-HTTP-Gen1", { slowHandleMs: 40 });
    const gen2 = createGenerationFixture("Fast-HTTP-Gen2");

    let active = gen1;
    const middlewares: MiddlewareFn[] = [];
    const httpServerEmitter = new EventEmitter();
    const fakeServer: ViteDevServerLike = {
      middlewares: { use: (fn) => middlewares.push(fn) },
      httpServer: { once: (ev, fn) => httpServerEmitter.once(ev, fn) },
      ssrLoadModule: vi.fn(async () => ({ default: active.entry })),
    };

    const plugin = uivmVitePlugin({
      devServer: { entry: "/src/server/dev-entry.ts", drainTimeoutMs: 500 },
    });
    plugin.configureServer!(fakeServer);

    // Warm up Gen 1
    const warmup = await invokeMiddleware(middlewares[0]!, "/api/uivm/ssr?path=/");
    expect(warmup.body).toContain("Slow-HTTP-Gen1");

    // Start slow Gen 1 HTTP request, then immediately trigger HMR edit
    const inFlightReq = invokeMiddleware(middlewares[0]!, "/api/uivm/ssr?path=/");
    expect(plugin.devRuntime!.activeLeases(1)).toBe(1);

    active = gen2;
    const hmrDone = plugin.handleHotUpdate!({
      file: "/src/server/dev-entry.ts",
      timestamp: 500,
      server: fakeServer,
    });

    // Gen 1 must still be alive while the in-flight HTTP response hasn't finished
    expect(gen1.disposeSpy).not.toHaveBeenCalled();

    // Concurrent new request during drain hits Gen 2 immediately!
    const freshReq = await invokeMiddleware(middlewares[0]!, "/api/uivm/ssr?path=/");
    expect(freshReq.body).toContain("Fast-HTTP-Gen2");

    // Wait for slow Gen 1 request to finish and HMR drain to dispose Gen 1
    const slowRes = await inFlightReq;
    await hmrDone;
    expect(slowRes.body).toContain("Slow-HTTP-Gen1");
    expect(gen1.disposeSpy).toHaveBeenCalledTimes(1);

    httpServerEmitter.emit("close");
    expect(gen2.disposeSpy).toHaveBeenCalledTimes(1);
    gen1.cleanup();
    gen2.cleanup();
  });

  it("5. failed reload surfaces error with ssrFixStacktrace and recovers cleanly on next edit", async () => {
    const gen1 = createGenerationFixture("Before-Error");
    const gen3 = createGenerationFixture("Recovered-After-Error");

    let mode: "gen1" | "fail" | "gen3" = "gen1";
    const ssrFixStacktrace = vi.fn();
    const ssrLoadModule = vi.fn(async () => {
      if (mode === "fail") {
        throw new SyntaxError("Unexpected token in dev-entry.ts");
      }
      return { default: mode === "gen1" ? gen1.entry : gen3.entry };
    });

    const middlewares: MiddlewareFn[] = [];
    const httpServerEmitter = new EventEmitter();
    const fakeServer: ViteDevServerLike = {
      middlewares: { use: (fn) => middlewares.push(fn) },
      httpServer: { once: (ev, fn) => httpServerEmitter.once(ev, fn) },
      ssrLoadModule,
      ssrFixStacktrace,
    };

    const plugin = uivmVitePlugin({
      devServer: { entry: "/src/server/dev-entry.ts" },
    });
    plugin.configureServer!(fakeServer);

    // 1. Initial load succeeds
    const r1 = await invokeMiddleware(middlewares[0]!, "/api/uivm/ssr?path=/");
    expect(r1.body).toContain("Before-Error");

    // 2. Broken edit invalidates Gen 1 -> next request fails and surfaces error via next(err) + ssrFixStacktrace
    mode = "fail";
    await plugin.handleHotUpdate!({
      file: "/src/server/dev-entry.ts",
      timestamp: 100,
      server: fakeServer,
    });
    expect(gen1.disposeSpy).toHaveBeenCalledTimes(1);

    const rFail = await invokeMiddleware(middlewares[0]!, "/api/uivm/ssr?path=/");
    expect(rFail.passedThrough).toBe(true);
    expect(rFail.nextErr).toBeInstanceOf(SyntaxError);
    expect((rFail.nextErr as Error).message).toContain("Unexpected token");
    expect(ssrFixStacktrace).toHaveBeenCalledTimes(1);

    // 3. Fixed edit recovers cleanly — runtime is NOT bricked!
    mode = "gen3";
    await plugin.handleHotUpdate!({
      file: "/src/server/dev-entry.ts",
      timestamp: 200,
      server: fakeServer,
    });

    const r3 = await invokeMiddleware(middlewares[0]!, "/api/uivm/ssr?path=/");
    expect(r3.nextErr).toBeUndefined();
    expect(r3.body).toContain("Recovered-After-Error");

    const ssr3 = await plugin.transformIndexHtml!(TEMPLATE, {
      originalUrl: "/",
      server: fakeServer,
    });
    expect(ssr3).toContain("Recovered-After-Error");

    httpServerEmitter.emit("close");
    expect(gen3.disposeSpy).toHaveBeenCalledTimes(1);
    gen1.cleanup();
    gen3.cleanup();
  });

  it("6. httpServer close disposes active runtime once with zero duplicate closes", async () => {
    const gen1 = createGenerationFixture("Close-Once");
    const middlewares: MiddlewareFn[] = [];
    const httpServerEmitter = new EventEmitter();
    const fakeServer: ViteDevServerLike = {
      middlewares: { use: (fn) => middlewares.push(fn) },
      httpServer: { once: (ev, fn) => httpServerEmitter.once(ev, fn) },
      ssrLoadModule: vi.fn(async () => ({ default: gen1.entry })),
    };

    const plugin = uivmVitePlugin({
      devServer: { entry: "/src/server/dev-entry.ts" },
    });
    plugin.configureServer!(fakeServer);

    await invokeMiddleware(middlewares[0]!, "/api/uivm/ssr?path=/");
    expect(gen1.disposeSpy).toHaveBeenCalledTimes(0);

    // Emit close and also call devRuntime.close() repeatedly -> still exactly 1 dispose()
    httpServerEmitter.emit("close");
    await plugin.devRuntime!.close();
    await plugin.devRuntime!.close();

    expect(gen1.disposeSpy).toHaveBeenCalledTimes(1);
    expect(plugin.devRuntime!.closed).toBe(true);
    gen1.cleanup();
  });
});

describe("@doeixd/uivm/vite — Solid 2 plugin composition", () => {
  it("7. solid: 'integrated' preserves host conditions, merges dedupe, and validates Solid plugin presence", () => {
    const plugin = uivmVitePlugin({
      solid: "integrated",
      app: "./src/uivm.app.ts",
      schema: "./src/db/schema.ts",
      devtools: { host: "vite", capture: "metadata", solid: "auto" },
      compiler: {
        types: true,
        plans: "analyze",
        projections: "report",
        splitSurfaces: "explicit",
        dom: false,
      },
      diagnostics: { UIVM103: "error", unusedProjection: "warn" },
      dedupe: ["custom-pkg"],
    });

    // Does NOT inject "browser" conditions, still merges dedupe cleanly
    const cfg = plugin.config(
      {
        resolve: {
          conditions: ["development", "solid"],
          dedupe: ["host-pkg", "effect"],
        },
      },
      { command: "serve", isSsrBuild: false },
    );
    expect(cfg.resolve?.conditions).toBeUndefined();
    expect(cfg.resolve?.dedupe).toEqual([
      "host-pkg",
      "effect",
      "solid-js",
      "@solidjs/signals",
      "@tanstack/db",
      "custom-pkg",
    ]);

    // Throws ONE clear actionable error if no Solid plugin is registered
    expect(() =>
      plugin.configResolved!({
        command: "serve",
        plugins: [{ name: "uivm" }, { name: "vite:resolve" }],
      }),
    ).toThrow(/@solidjs\/vite-plugin/);

    // Succeeds when Solid's Vite plugin IS registered (and UIVM never registers a second Solid plugin)
    expect(() =>
      plugin.configResolved!({
        command: "serve",
        plugins: [{ name: "solid" }, { name: "uivm" }],
      }),
    ).not.toThrow();

    expect(() =>
      plugin.configResolved!({
        command: "build",
        plugins: [{ name: "vite-plugin-solid" }, { name: "uivm" }],
      }),
    ).not.toThrow();

    expect(plugin.name).toBe("uivm");
  });

  it("7b. standalone mode (default) continues to inject browser conditions and does not require a Solid plugin", () => {
    const plugin = uivmVitePlugin();
    const cfg = plugin.config({}, { command: "serve" });
    expect(cfg.resolve?.conditions).toEqual(["browser", "module", "import", "default"]);

    expect(() =>
      plugin.configResolved!({
        command: "serve",
        plugins: [{ name: "uivm" }],
      }),
    ).not.toThrow();
  });
});

describe("@doeixd/uivm/vite — virtual:uivm/* modules & UIVM103 import guard", () => {
  it("8a. resolves and loads all virtual:uivm/* modules and custom providers", async () => {
    const plugin = uivmVitePlugin({
      app: "./src/uivm.app.ts",
      schema: "./src/db/schema.ts",
      virtualModules: {
        "virtual:uivm/queries": "export const projectIssues = () => ({ id: 'projectIssues' });",
        forms: async () => "export const createIssue = { name: 'createIssue' };",
      },
    });
    plugin.configResolved!({ command: "serve", plugins: [{ name: "uivm" }] });

    for (const name of UIVM_VIRTUAL_MODULE_NAMES) {
      const virtualId = `virtual:uivm/${name}`;
      const resolved = plugin.resolveId!(virtualId, "/repo/src/client/main.ts");
      expect(resolved).toBe(`\0${virtualId}`);

      const loaded = await plugin.load!(resolved!);
      expect(typeof loaded).toBe("string");
      expect(loaded!.length).toBeGreaterThan(0);
    }

    // Custom providers override defaults
    const queriesCode = await plugin.load!("\0virtual:uivm/queries");
    expect(queriesCode).toContain("export const projectIssues");

    const formsCode = await plugin.load!("\0virtual:uivm/forms");
    expect(formsCode).toContain("export const createIssue");

    // In serve mode, devtools virtual module is enabled by default
    const devDevtoolsCode = await plugin.load!("\0virtual:uivm/devtools");
    expect(devDevtoolsCode).toContain("export const enabled = true;");

    // Non-virtual IDs return undefined
    expect(plugin.resolveId!("./local.ts", "/repo/src/client/main.ts")).toBeUndefined();
    expect(plugin.load!("/repo/src/client/main.ts")).toBeUndefined();
  });

  it("8b. emits a zero-cost no-op stub for virtual:uivm/devtools in production builds", async () => {
    const plugin = uivmVitePlugin({
      devtools: { host: "overlay", capture: "public" },
      // Even if a custom devtools provider exists, production build MUST strip DevTools!
      virtualModules: {
        "virtual:uivm/devtools": "export const enabled = true; export function mountDevtools() { throw new Error('leaked'); }",
      },
    });
    plugin.configResolved!({ command: "build", plugins: [{ name: "uivm" }] });

    const resolved = plugin.resolveId!("virtual:uivm/devtools", "/repo/src/client/main.ts");
    expect(resolved).toBe("\0virtual:uivm/devtools");

    const prodCode = await plugin.load!(resolved!);
    expect(prodCode).toContain("export function mountDevtools() { return { unmount() {} }; }");
    expect(prodCode).toContain("export const enabled = false;");
    expect(prodCode).not.toContain("leaked");
  });

  it("8c. rejects browser imports of server-only entries with UIVM103 in client production builds", () => {
    const plugin = uivmVitePlugin({
      devServer: { entry: "/src/server/dev-entry.ts" },
    });
    plugin.configResolved!({
      command: "build",
      root: "/repo",
      plugins: [{ name: "uivm" }],
    });

    const importer = "/repo/src/client/IssuesPage.ts";

    // Reject @doeixd/uivm/server
    expect(() => plugin.resolveId!("@doeixd/uivm/server", importer, { ssr: false })).toThrow(
      /UIVM103[\s\S]*IssuesPage\.ts -> @doeixd\/uivm\/server/,
    );

    // Reject @doeixd/uivm/node
    expect(() => plugin.resolveId!("@doeixd/uivm/node", importer, { ssr: false })).toThrow(
      /UIVM103[\s\S]*IssuesPage\.ts -> @doeixd\/uivm\/node/,
    );

    // Reject direct import of devServer.entry
    expect(() =>
      plugin.resolveId!("/src/server/dev-entry.ts", importer, { ssr: false }),
    ).toThrow(/UIVM103[\s\S]*IssuesPage\.ts -> \/src\/server\/dev-entry\.ts/);

    // Reject relative import resolving to devServer.entry (including .js TS-ESM specifier)
    expect(() =>
      plugin.resolveId!("../server/dev-entry.js", importer, { ssr: false }),
    ).toThrow(/UIVM103[\s\S]*IssuesPage\.ts -> \.\.\/server\/dev-entry\.js/);

    // Allowed when ssr: true!
    expect(() =>
      plugin.resolveId!("@doeixd/uivm/server", importer, { ssr: true }),
    ).not.toThrow();
    expect(() =>
      plugin.resolveId!("../server/dev-entry.ts", importer, { ssr: true }),
    ).not.toThrow();

    // Allowed during SSR build (build.ssr: true)
    const ssrBuildPlugin = uivmVitePlugin({
      devServer: { entry: "/src/server/dev-entry.ts" },
    });
    ssrBuildPlugin.configResolved!({
      command: "build",
      root: "/repo",
      build: { ssr: true },
      plugins: [{ name: "uivm" }],
    });
    expect(() =>
      ssrBuildPlugin.resolveId!("@doeixd/uivm/server", importer),
    ).not.toThrow();
  });

  it("9. rapid double-reload with concurrent HTTP + open SSE leases keeps lease accounting non-negative and disposes every generation once", async () => {
    const gen1 = createGenerationFixture("DoubleReload-Gen1");
    const gen2 = createGenerationFixture("DoubleReload-Gen2");
    const gen3 = createGenerationFixture("DoubleReload-Gen3");

    let active = gen1;
    const fakeServer: ViteDevServerLike = {
      middlewares: { use: () => {} },
      ssrLoadModule: vi.fn(async () => ({ default: active.entry })),
    };

    const manager = createDevRuntimeManager({
      entry: "/src/server/dev-entry.ts",
      drainTimeoutMs: 40,
    });

    // Gen 1 has 1 ordinary HTTP lease + 1 open SSE lease that never releases on its own
    const gen1Http = await manager.acquireLease(fakeServer);
    const gen1Sse = await manager.acquireLease(fakeServer);
    expect(manager.activeLeases(1)).toBe(2);

    // Edit 1: retire Gen 1 while both leases are open
    active = gen2;
    const retire1 = manager.invalidate("edit-1");
    expect(manager.generation).toBe(2);
    expect(gen1.disposeSpy).not.toHaveBeenCalled();

    // Ordinary HTTP lease releases promptly, SSE stays open
    gen1Http.release();
    gen1Http.release(); // duplicate release must never underflow
    expect(manager.activeLeases(1)).toBe(1);

    // Concurrent request acquires Gen 2 while Gen 1 is still waiting for SSE timeout
    const gen2Http = await manager.acquireLease(fakeServer);
    expect(gen2Http.generation).toBe(2);
    expect(manager.activeLeases(2)).toBe(1);

    // Edit 2 (rapid double-reload before Gen 1's drainTimeoutMs fires): retire Gen 2!
    active = gen3;
    const retire2 = manager.invalidate("edit-2");
    expect(manager.generation).toBe(3);

    // New request immediately hits Gen 3
    const gen3Http = await manager.acquireLease(fakeServer);
    expect(gen3Http.generation).toBe(3);
    expect(gen3Http.entry).toBe(gen3.entry);

    // Gen 2 drains cleanly as soon as its HTTP lease finishes
    gen2Http.release();
    await retire2;
    expect(gen2.disposeSpy).toHaveBeenCalledTimes(1);

    // Gen 1 force-disposes after drainTimeoutMs (SSE never hung reload)
    await retire1;
    expect(gen1.disposeSpy).toHaveBeenCalledTimes(1);

    // Late SSE release after forced teardown never underflows or double-disposes
    gen1Sse.release();
    expect(manager.activeLeases(1)).toBe(0);
    expect(gen1.disposeSpy).toHaveBeenCalledTimes(1);

    // Shutdown while Gen 3 lease is active force-disposes Gen 3 once
    await manager.close();
    expect(gen3.disposeSpy).toHaveBeenCalledTimes(1);
    gen3Http.release();
    expect(gen3.disposeSpy).toHaveBeenCalledTimes(1);

    gen1.cleanup();
    gen2.cleanup();
    gen3.cleanup();
  });

  it("10. client disconnect while awaiting slow acquireLease releases lease immediately (zero lease leak)", async () => {
    const gen1 = createGenerationFixture("AbortBeforeLoad-Gen1");
    const loadDeferred = createDeferred<{ default: UivmDevServerEntry }>();
    const middlewares: MiddlewareFn[] = [];
    const fakeServer: ViteDevServerLike = {
      middlewares: { use: (fn) => middlewares.push(fn) },
      ssrLoadModule: vi.fn(() => loadDeferred.promise),
    };

    const plugin = uivmVitePlugin({
      devServer: { entry: "/src/server/dev-entry.ts", drainTimeoutMs: 5000 },
    });
    plugin.configureServer!(fakeServer);

    const req = createMockRequest("/api/uivm/ssr?path=/");
    const { res } = createMockResponse();
    const next = vi.fn();
    middlewares[0]!(req, res, next);

    // Client disconnects BEFORE ssrLoadModule resolves
    res.destroyed = true;
    res.emit("close");

    loadDeferred.resolve({ default: gen1.entry });
    await new Promise((r) => setTimeout(r, 10));

    // Lease MUST NOT be leaked; invalidation disposes immediately without hitting 5000ms timeout
    expect(plugin.devRuntime!.activeLeases(1)).toBe(0);
    const start = Date.now();
    await plugin.devRuntime!.invalidate("hmr:after-abort");
    expect(Date.now() - start).toBeLessThan(500);
    expect(gen1.disposeSpy).toHaveBeenCalledTimes(1);

    await plugin.devRuntime!.close();
    gen1.cleanup();
  });

  it("11. throwing or rejecting dispose() never bricks subsequent reloads or corrupts manager state", async () => {
    const gen1 = createGenerationFixture("SyncThrowDispose");
    const gen2 = createGenerationFixture("AsyncRejectDispose");
    const gen3 = createGenerationFixture("HealthyGen3");

    const syncThrowDispose = vi.fn(() => {
      gen1.cleanup();
      throw new Error("boom: sync dispose failure");
    });
    const asyncRejectDispose = vi.fn(async () => {
      gen2.cleanup();
      throw new Error("boom: async dispose failure");
    });

    const entries: UivmDevServerEntry[] = [
      { ...gen1.entry, dispose: syncThrowDispose },
      { ...gen2.entry, dispose: asyncRejectDispose },
      gen3.entry,
    ];
    let idx = 0;

    const fakeServer: ViteDevServerLike = {
      middlewares: { use: () => {} },
      ssrLoadModule: vi.fn(async () => ({ default: entries[idx++]! })),
    };

    const manager = createDevRuntimeManager({ entry: "/src/server/dev-entry.ts" });

    // Load Gen 1, then invalidate -> sync throw in dispose() must be swallowed cleanly
    const l1 = await manager.acquireLease(fakeServer);
    l1.release();
    await expect(manager.invalidate("edit-1")).resolves.toBeUndefined();
    expect(syncThrowDispose).toHaveBeenCalledTimes(1);

    // Load Gen 2, then invalidate -> async rejection in dispose() must be swallowed cleanly
    const l2 = await manager.acquireLease(fakeServer);
    expect(l2.generation).toBe(2);
    l2.release();
    await expect(manager.invalidate("edit-2")).resolves.toBeUndefined();
    expect(asyncRejectDispose).toHaveBeenCalledTimes(1);

    // Load Gen 3 -> manager is completely healthy
    const l3 = await manager.acquireLease(fakeServer);
    expect(l3.generation).toBe(3);
    expect(l3.entry).toBe(gen3.entry);
    l3.release();

    await expect(manager.close()).resolves.toBeUndefined();
    expect(gen3.disposeSpy).toHaveBeenCalledTimes(1);
    gen3.cleanup();
  });

  it("12. triple-race stale async loads self-dispose in reverse completion order without overwriting active generation", async () => {
    const gen1 = createGenerationFixture("Triple-Gen1");
    const gen2 = createGenerationFixture("Triple-Gen2");
    const gen3 = createGenerationFixture("Triple-Gen3");

    const d1 = createDeferred<{ default: UivmDevServerEntry }>();
    const d2 = createDeferred<{ default: UivmDevServerEntry }>();
    const d3 = createDeferred<{ default: UivmDevServerEntry }>();

    const ssrLoadModule = vi
      .fn<ViteDevServerLike["ssrLoadModule"]>()
      .mockImplementationOnce(() => d1.promise)
      .mockImplementationOnce(() => d2.promise)
      .mockImplementationOnce(() => d3.promise);

    const fakeServer: ViteDevServerLike = {
      middlewares: { use: () => {} },
      ssrLoadModule,
    };

    const manager = createDevRuntimeManager({ entry: "/src/server/dev-entry.ts" });

    const p1 = manager.load(fakeServer);
    await manager.invalidate("edit-1");
    const p2 = manager.load(fakeServer);
    await manager.invalidate("edit-2");
    const p3 = manager.load(fakeServer);

    // Gen 3 finishes first
    d3.resolve({ default: gen3.entry });
    expect(await p3).toBe(gen3.entry);
    expect(manager.activeGeneration).toBe(3);

    // Gen 2 finishes late -> self-disposes, caller gets Gen 3
    d2.resolve({ default: gen2.entry });
    expect(await p2).toBe(gen3.entry);
    expect(gen2.disposeSpy).toHaveBeenCalledTimes(1);
    expect(manager.currentEntry).toBe(gen3.entry);

    // Gen 1 finishes latest -> self-disposes, caller gets Gen 3
    d1.resolve({ default: gen1.entry });
    expect(await p1).toBe(gen3.entry);
    expect(gen1.disposeSpy).toHaveBeenCalledTimes(1);
    expect(gen3.disposeSpy).toHaveBeenCalledTimes(0);
    expect(manager.activeGeneration).toBe(3);

    await manager.close();
    expect(gen3.disposeSpy).toHaveBeenCalledTimes(1);
    gen1.cleanup();
    gen2.cleanup();
    gen3.cleanup();
  });

  it("13. handles Windows backslash paths, drive-letter casing, multi-file HMR timestamp coalescing, and UIVM103 edge cases", async () => {
    const gen1 = createGenerationFixture("Win-Gen1");
    const gen2 = createGenerationFixture("Win-Gen2");
    let current = gen1;

    // Simulate real Vite on Windows: moduleGraph keys use UPPERCASE drive + forward slashes
    const dbNode: ViteModuleNodeLike = {
      id: "C:/Users/Dev/pulse/src/server/db.ts",
      file: "C:/Users/Dev/pulse/src/server/db.ts",
      importers: new Set<ViteModuleNodeLike>(),
      importedModules: new Set<ViteModuleNodeLike>(),
    };
    const rulesNode: ViteModuleNodeLike = {
      id: "C:/Users/Dev/pulse/src/server/rules.ts",
      file: "C:/Users/Dev/pulse/src/server/rules.ts",
      importers: new Set<ViteModuleNodeLike>(),
      importedModules: new Set<ViteModuleNodeLike>([dbNode]),
    };
    const entryNode: ViteModuleNodeLike = {
      id: "C:/Users/Dev/pulse/src/server/index.ts",
      file: "C:/Users/Dev/pulse/src/server/index.ts",
      url: "/src/server/index.ts",
      importers: new Set<ViteModuleNodeLike>(),
      importedModules: new Set<ViteModuleNodeLike>([rulesNode]),
    };
    (rulesNode.importers as Set<ViteModuleNodeLike>).add(entryNode);
    (dbNode.importers as Set<ViteModuleNodeLike>).add(rulesNode);

    const byFile = new Map<string, Set<ViteModuleNodeLike>>([
      ["C:/Users/Dev/pulse/src/server/db.ts", new Set([dbNode])],
      ["C:/Users/Dev/pulse/src/server/rules.ts", new Set([rulesNode])],
      ["C:/Users/Dev/pulse/src/server/index.ts", new Set([entryNode])],
    ]);

    const fakeServer: ViteDevServerLike = {
      config: { root: "C:\\Users\\Dev\\pulse" },
      middlewares: { use: () => {} },
      moduleGraph: {
        getModulesByFile: (f) => byFile.get(f),
      },
      ssrLoadModule: vi.fn(async () => ({ default: current.entry })),
    };

    const plugin = uivmVitePlugin({
      solid: "integrated",
      devServer: { entry: "/src/server/index.ts" },
    });
    plugin.configResolved!({
      command: "serve",
      root: "C:\\Users\\Dev\\pulse",
      plugins: [{ name: "solid" }, { name: "uivm" }],
    });
    plugin.configureServer!(fakeServer);
    await plugin.devRuntime!.load(fakeServer);

    // Serve-mode virtual:uivm/devtools defaults solid bridge to "auto" under solid: "integrated"
    const devDt = await plugin.load!("\0virtual:uivm/devtools");
    expect(devDt).toContain('"solid":"auto"');

    // Interleaved multi-file HMR notifications with backslashes & same timestamp:
    // db.ts@9000 + rules.ts@9000 + duplicate db.ts@9000 -> db.ts@9000 coalesces, rules.ts@9000 increments once -> gen 3 (not 4!)
    current = gen2;
    await Promise.all([
      plugin.hotUpdate!({
        file: "C:\\Users\\Dev\\pulse\\src\\server\\db.ts",
        timestamp: 9000,
        server: fakeServer,
      }),
      plugin.hotUpdate!({
        file: "C:\\Users\\Dev\\pulse\\src\\server\\rules.ts",
        timestamp: 9000,
        server: fakeServer,
      }),
      plugin.handleHotUpdate!({
        file: "c:/Users/Dev/pulse/src/server/db.ts",
        timestamp: 9000,
        server: fakeServer,
      }),
    ]);
    expect(plugin.devRuntime!.generation).toBe(3);
    expect(gen1.disposeSpy).toHaveBeenCalledTimes(1);

    // Switch to client build mode and test Windows UIVM103 guards
    plugin.configResolved!({
      command: "build",
      root: "C:\\Users\\Dev\\pulse",
      plugins: [{ name: "solid" }, { name: "uivm" }],
    });

    // Production build strips virtual:uivm/devtools to no-op stub
    const prodDt = await plugin.load!("\0virtual:uivm/devtools");
    expect(prodDt).toContain("export const enabled = false;");

    const winImporter = "C:\\Users\\Dev\\pulse\\src\\client\\Page.ts";
    // Subpath & query-string bypass attempts must still throw UIVM103
    expect(() =>
      plugin.resolveId!("@doeixd/uivm/server/internal", winImporter, { ssr: false }),
    ).toThrow(/UIVM103/);
    expect(() =>
      plugin.resolveId!("@doeixd/uivm/server?raw", winImporter, { ssr: false }),
    ).toThrow(/UIVM103/);
    // Directory index import `../server` matching `/src/server/index.ts`
    expect(() =>
      plugin.resolveId!("../server", winImporter, { ssr: false }),
    ).toThrow(/UIVM103/);
    // Unrelated nested path must NOT falsely trigger UIVM103 when root is known
    expect(() =>
      plugin.resolveId!("./src/server/index.ts", winImporter, { ssr: false }),
    ).not.toThrow();

    // Diagnostics override: UIVM103 = "off" suppresses the throw
    const mutedPlugin = uivmVitePlugin({
      devServer: { entry: "/src/server/index.ts" },
      diagnostics: { UIVM103: "off" },
    });
    mutedPlugin.configResolved!({
      command: "build",
      root: "C:\\Users\\Dev\\pulse",
      plugins: [{ name: "uivm" }],
    });
    expect(() =>
      mutedPlugin.resolveId!("@doeixd/uivm/server", winImporter, { ssr: false }),
    ).not.toThrow();

    await plugin.devRuntime!.close();
    gen1.cleanup();
    gen2.cleanup();
  });
});
