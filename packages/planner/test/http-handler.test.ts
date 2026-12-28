// @vitest-environment node
import { createServer as createHttpServer, type AddressInfo } from "node:http";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  createClient,
  createFormHandler,
  createInMemoryTransport,
  createServer,
  createSseTransportHandler,
  createUivmHandler,
  defineView,
  dehydrateCut,
  table,
  toNodeHandler,
  type NodeIncomingMessageLike,
  type NodeServerResponseLike,
} from "../src/index.js";
import { defineRoute, defineRouter } from "../src/router.js";

interface TodoRow {
  readonly id: string;
  readonly title: string;
  readonly done: boolean;
}

const todos = table<TodoRow>("todos", {
  defaultId: () => "t-auto",
});

const allTodosView = defineView({
  name: "allTodos",
  tables: { todos },
  query: (q, t) => q.from({ todos: t.todos }).select(({ todos: r }) => ({ ...r })),
});

const todoRouter = defineRouter({
  routes: [
    defineRoute({
      id: "home",
      path: "/",
      views: [allTodosView],
    }),
  ],
});

function createMockNodeReqRes(opts: {
  method?: string;
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
  body?: string | Uint8Array;
  encrypted?: boolean;
  backpressureOnFirstWrite?: boolean;
}) {
  const reqEmitter = new EventEmitter();
  const req: NodeIncomingMessageLike & EventEmitter = Object.assign(reqEmitter, {
    method: opts.method ?? "GET",
    url: opts.url ?? "/",
    headers: opts.headers ?? { host: "localhost:3000" },
    socket: { encrypted: opts.encrypted ?? false },
  });

  const resEmitter = new EventEmitter();
  const headers = new Map<string, string | number | readonly string[]>();
  const chunks: Uint8Array[] = [];
  let writeCount = 0;

  const res: NodeServerResponseLike &
    EventEmitter & {
      headers: Map<string, string | number | readonly string[]>;
      chunks: Uint8Array[];
      flushedHeaders: boolean;
      text: () => string;
    } = Object.assign(resEmitter, {
    statusCode: 200,
    writableEnded: false,
    destroyed: false,
    headers,
    chunks,
    flushedHeaders: false,
    setHeader(name: string, value: string | number | readonly string[]) {
      headers.set(name.toLowerCase(), value);
      return res;
    },
    flushHeaders() {
      res.flushedHeaders = true;
    },
    write(chunk: Uint8Array | string) {
      writeCount++;
      const bytes = typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk;
      chunks.push(bytes);
      if (opts.backpressureOnFirstWrite && writeCount === 1) {
        return false;
      }
      return true;
    },
    end(chunk?: Uint8Array | string) {
      if (chunk !== undefined) {
        const bytes = typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk;
        chunks.push(bytes);
      }
      res.writableEnded = true;
      resEmitter.emit("finish");
      return res;
    },
    text() {
      const total = chunks.reduce((n, c) => n + c.byteLength, 0);
      const out = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        out.set(c, off);
        off += c.byteLength;
      }
      return new TextDecoder().decode(out);
    },
  });

  const emitBody = () => {
    queueMicrotask(() => {
      if (opts.body !== undefined) {
        reqEmitter.emit("data", opts.body);
      }
      reqEmitter.emit("end");
    });
  };

  return { req, res, emitBody };
}

describe("ServerConfig.transport optional + IvmServer.attachTransport", () => {
  it("operates cleanly without a transport for SSR/direct writes, then attaches & detaches a transport", async () => {
    const server = createServer({
      tables: [todos],
      views: [allTodosView],
      initialData: {
        todos: [{ id: "t1", title: "Initial", done: false }],
      },
    });

    // Direct writes and dehydration work without any transport
    server.insert(todos, { id: "t2", title: "Direct write", done: true });
    const snap = dehydrateCut(server, allTodosView);
    expect(snap.tables.todos?.map((r) => r.id)).toEqual(["t1", "t2"]);

    // Attach transport dynamically
    const mem = createInMemoryTransport();
    const detach = server.attachTransport(mem.server);
    // Idempotent duplicate attach returns same detach and does not double-wire
    const detachAgain = server.attachTransport(mem.server);
    expect(detachAgain).toBe(detach);

    const client = createClient({
      transport: mem.client,
      views: [allTodosView],
    });
    const mounted = client.mount(allTodosView);
    await mem.idle();
    expect(mounted.values().map((r) => r.id)).toEqual(["t1", "t2"]);

    server.insert(todos, { id: "t3", title: "Live push", done: false });
    await mem.idle();
    expect(mounted.values().map((r) => r.id)).toEqual(["t1", "t2", "t3"]);

    // Detach transport: further writes should not propagate to detached client
    detach();
    server.insert(todos, { id: "t4", title: "After detach", done: false });
    await mem.idle();
    expect(mounted.values().map((r) => r.id)).toEqual(["t1", "t2", "t3"]);

    mounted.dispose();
    client.dispose();
    server.close();
  });

  it("preserves existing createServer({ transport }) behavior and detaches on server.close()", async () => {
    const mem = createInMemoryTransport();
    const server = createServer({
      transport: mem.server,
      tables: [todos],
      views: [allTodosView],
      initialData: {
        todos: [{ id: "t1", title: "Hello", done: false }],
      },
    });
    const client = createClient({ transport: mem.client, views: [allTodosView] });
    const mounted = client.mount(allTodosView);
    await mem.idle();
    expect(mounted.values()).toHaveLength(1);

    server.close();
    // Attaching after close returns no-op safely
    const noop = server.attachTransport(mem.server);
    expect(() => noop()).not.toThrow();

    mounted.dispose();
    client.dispose();
  });
});

describe("createUivmHandler", () => {
  it("auto-creates & attaches SSE, handles /events, /control, /form/*, /ssr, CORS, custom routes, and SSR", async () => {
    const server = createServer({
      tables: [todos],
      views: [allTodosView],
      initialData: {
        todos: [{ id: "t1", title: "Seed", done: false }],
      },
    });

    const handler = createUivmHandler({
      server,
      router: todoRouter,
      cors: "https://app.example",
      getSession: (req) => ({ role: req.headers.get("x-role") ?? "guest" }),
      forms: {
        createTodo: {
          table: todos,
          parse: (fields) => ({
            id: String(fields.id || "t-form"),
            title: String(fields.title || ""),
            done: false,
          }),
          redirectTo: "/todos",
        },
      },
      routes: [
        {
          method: "POST",
          path: "/api/custom/ping",
          handle: (_req, { session }) =>
            new Response(JSON.stringify({ pong: true, session }), {
              headers: { "content-type": "application/json" },
            }),
        },
        {
          method: ["GET", "POST"],
          path: /^\/api\/items\/(\d+)$/,
          handle: (req) => new Response(`matched:${new URL(req.url).pathname}`),
        },
      ],
      ssr: (req, { session }) =>
        new Response(`<html>SSR:${new URL(req.url).pathname}:${JSON.stringify(session)}</html>`, {
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    });

    expect(handler.basePath).toBe("/api/uivm");
    expect(handler.forms).toBeDefined();

    // 1. CORS OPTIONS preflight
    const preflight = await handler.handle(
      new Request("http://localhost/api/uivm/control", { method: "OPTIONS" }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("https://app.example");

    // 2. GET /api/uivm/ssr with no-store & path sanitization
    const ssrJsonRes = await handler.handle(
      new Request("http://localhost/api/uivm/ssr?path=//evil.com/steal"),
    );
    expect(ssrJsonRes.status).toBe(200);
    expect(ssrJsonRes.headers.get("cache-control")).toBe("no-store");
    expect(ssrJsonRes.headers.get("access-control-allow-origin")).toBe("https://app.example");
    const snap = (await ssrJsonRes.json()) as { watermark: string; tables: { todos: TodoRow[] } };
    expect(snap.tables.todos).toHaveLength(1);
    expect(snap.tables.todos[0]?.id).toBe("t1");

    // 3. POST /api/uivm/form/createTodo (progressive JSON mode)
    const formRes = await handler.handle(
      new Request("http://localhost/api/uivm/form/createTodo", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: "id=t-form-1&title=FromForm",
      }),
    );
    expect(formRes.status).toBe(200);
    expect(formRes.headers.get("access-control-allow-origin")).toBe("https://app.example");
    const formJson = (await formRes.json()) as { ok: boolean; value: TodoRow };
    expect(formJson.ok).toBe(true);
    expect(formJson.value.title).toBe("FromForm");

    // 4. GET /api/uivm/events + POST /api/uivm/control live SSE round-trip
    const ac = new AbortController();
    const eventsRes = await handler.handle(
      new Request("http://localhost/api/uivm/events", { signal: ac.signal }),
    );
    expect(eventsRes.status).toBe(200);
    expect(eventsRes.headers.get("content-type")).toContain("text/event-stream");
    const reader = eventsRes.body!.getReader();
    const decoder = new TextDecoder();
    const firstChunk = await reader.read();
    expect(decoder.decode(firstChunk.value)).toContain(": connected");

    const controlRes = await handler.handle(
      new Request("http://localhost/api/uivm/control", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "subscribe",
          cutId: "cut-1",
          view: "allTodos",
          params: {},
        }),
      }),
    );
    expect(controlRes.status).toBe(200);

    const frameChunk = await reader.read();
    const frameText = decoder.decode(frameChunk.value);
    expect(frameText).toContain("data:");
    expect(frameText).toContain("FromForm");
    ac.abort();
    await reader.cancel();

    // 5. Custom routes (string & RegExp)
    const customRes = await handler.handle(
      new Request("http://localhost/api/custom/ping", {
        method: "POST",
        headers: { "x-role": "admin" },
      }),
    );
    expect(customRes.status).toBe(200);
    expect(await customRes.json()).toEqual({ pong: true, session: { role: "admin" } });

    const regexRes = await handler.handle(new Request("http://localhost/api/items/42"));
    expect(await regexRes.text()).toBe("matched:/api/items/42");

    // 6. SSR HTML route matches HTML pages but skips static assets & /@ Vite paths
    expect(handler.matches({ url: "/projects/1", method: "GET" })).toBe(true);
    expect(handler.matches({ url: "/assets/app.js", method: "GET" })).toBe(false);
    expect(handler.matches({ url: "/@vite/client", method: "GET" })).toBe(false);
    expect(
      handler.matches(
        new Request("http://localhost/projects/1", { headers: { accept: "application/json" } }),
      ),
    ).toBe(false);

    const ssrHtmlRes = await handler.handle(
      new Request("http://localhost/projects/1", {
        headers: { accept: "text/html", "x-role": "editor" },
      }),
    );
    expect(ssrHtmlRes.status).toBe(200);
    expect(await ssrHtmlRes.text()).toContain('SSR:/projects/1:{"role":"editor"}');

    // Unmatched static file returns null from tryHandle and 404 from handle
    expect(await handler.tryHandle(new Request("http://localhost/assets/app.js"))).toBeNull();
    const notFoundRes = await handler.handle(new Request("http://localhost/assets/app.js"));
    expect(notFoundRes.status).toBe(404);

    // 7. handler.close() closes SSE and detaches transport cleanly
    handler.close();
    const afterClose = await handler.handle(new Request("http://localhost/api/uivm/events"));
    expect(afterClose.status).toBe(503);
    server.close();
  });

  it("supports passing an existing SseTransportHandler and existing FormHandler", async () => {
    const existingSse = createSseTransportHandler();
    const server = createServer({
      transport: existingSse.serverTransport,
      tables: [todos],
      views: [allTodosView],
    });
    const existingForms = createFormHandler(server, {
      basePath: "/forms",
      forms: {
        add: {
          table: todos,
          parse: (f) => ({ id: "f1", title: String(f.title), done: false }),
        },
      },
    });
    const handler = createUivmHandler({
      server,
      sse: existingSse,
      forms: existingForms,
      basePath: "/custom",
    });

    expect(handler.sse).toBe(existingSse);
    expect(handler.forms).toBe(existingForms);
    expect(handler.basePath).toBe("/custom");

    const formRes = await handler.handle(
      new Request("http://localhost/forms/add", {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({ title: "CustomForm" }),
      }),
    );
    expect(formRes.status).toBe(200);

    handler.close();
    server.close();
  });
});

describe("toNodeHandler", () => {
  it("streams SSE over real node:http, cancels on client abort, enforces 413 maxBodyBytes, and preserves multi Set-Cookie", async () => {
    let abortObserved = false;
    const server = createServer({
      tables: [todos],
      views: [allTodosView],
      initialData: {
        todos: [{ id: "t1", title: "LiveNode", done: false }],
      },
    });

    const handler = createUivmHandler({
      server,
      router: todoRouter,
      routes: [
        {
          method: "GET",
          path: "/api/cookies",
          handle: () => {
            const headers = new Headers({ "content-type": "text/plain" });
            headers.append("set-cookie", "a=1; Path=/; HttpOnly");
            headers.append("set-cookie", "b=2; Path=/; SameSite=Lax");
            return new Response("ok", { status: 200, headers });
          },
        },
        {
          method: "GET",
          path: "/api/echo-url",
          handle: (req) => new Response(req.url),
        },
        {
          method: "GET",
          path: "/api/stream-abort",
          handle: (req) => {
            req.signal.addEventListener("abort", () => {
              abortObserved = true;
            });
            const encoder = new TextEncoder();
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(encoder.encode(": ready\n\n"));
              },
              cancel() {
                abortObserved = true;
              },
            });
            return new Response(stream, {
              headers: { "content-type": "text/event-stream" },
            });
          },
        },
      ],
    });

    const nodeMiddleware = toNodeHandler(handler, { maxBodyBytes: 128 });
    const httpServer = createHttpServer((req, res) => {
      nodeMiddleware(req, res, () => {
        res.statusCode = 418;
        res.end("fallthrough");
      });
    });

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const port = (httpServer.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      // 1. Multi-value Set-Cookie preservation
      const cookieRes = await fetch(`${base}/api/cookies`);
      expect(cookieRes.status).toBe(200);
      const setCookies = cookieRes.headers.getSetCookie();
      expect(setCookies).toEqual(["a=1; Path=/; HttpOnly", "b=2; Path=/; SameSite=Lax"]);

      // 2. next() fallthrough for unmatched routes
      const fallthroughRes = await fetch(`${base}/unmatched-static.js`);
      expect(fallthroughRes.status).toBe(418);
      expect(await fallthroughRes.text()).toBe("fallthrough");

      // 3. 413 Payload Too Large when exceeding maxBodyBytes
      const bigBody = JSON.stringify({ data: "x".repeat(300) });
      const tooLargeRes = await fetch(`${base}/api/uivm/control`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: bigBody,
      });
      expect(tooLargeRes.status).toBe(413);

      // 4. trustProxy defaults to false (ignores x-forwarded-proto/host)
      const echoRes = await fetch(`${base}/api/echo-url`, {
        headers: {
          "x-forwarded-proto": "https",
          "x-forwarded-host": "evil.example",
        },
      });
      const echoed = await echoRes.text();
      expect(echoed.startsWith(`http://127.0.0.1:${port}/api/echo-url`)).toBe(true);

      // 5. Real SSE streaming + live frame push
      const sseAc = new AbortController();
      const sseRes = await fetch(`${base}/api/uivm/events`, { signal: sseAc.signal });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();

      const connectedChunk = await reader.read();
      expect(decoder.decode(connectedChunk.value)).toContain(": connected");

      const postRes = await fetch(`${base}/api/uivm/control`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "subscribe",
          cutId: "node-cut",
          view: "allTodos",
          params: {},
        }),
      });
      expect(postRes.status).toBe(200);

      const frameChunk = await reader.read();
      expect(decoder.decode(frameChunk.value)).toContain("LiveNode");
      sseAc.abort();
      await reader.cancel().catch(() => {});

      // 6. Client disconnect cancels streaming response promptly
      const abortAc = new AbortController();
      const abortRes = await fetch(`${base}/api/stream-abort`, { signal: abortAc.signal });
      const abortReader = abortRes.body!.getReader();
      await abortReader.read();
      abortAc.abort();
      await abortReader.cancel().catch(() => {});

      await vi.waitFor(() => {
        expect(abortObserved).toBe(true);
      });
    } finally {
      handler.close();
      server.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it("supports trustProxy: true, function handler null fallthrough, and stream drain backpressure", async () => {
    // 1. trustProxy: true
    let seenUrl = "";
    const proxyMw = toNodeHandler(
      (req) => {
        seenUrl = req.url;
        return new Response("proxied");
      },
      { trustProxy: true },
    );
    const { req: req1, res: res1 } = createMockNodeReqRes({
      url: "/hello?x=1",
      headers: {
        host: "internal:8080",
        "x-forwarded-proto": "https, http",
        "x-forwarded-host": "public.example.com",
      },
    });
    await new Promise<void>((resolve) => {
      res1.once("finish", resolve);
      proxyMw(req1, res1);
    });
    expect(seenUrl).toBe("https://public.example.com/hello?x=1");
    expect(res1.text()).toBe("proxied");

    // 2. Plain function handler returning null invokes next()
    const nullMw = toNodeHandler(() => null);
    const { req: req2, res: res2 } = createMockNodeReqRes({ url: "/pass" });
    const nextSpy = vi.fn();
    await new Promise<void>((resolve) => {
      nullMw(req2, res2, () => {
        nextSpy();
        resolve();
      });
    });
    expect(nextSpy).toHaveBeenCalledTimes(1);
    expect(res2.writableEnded).toBe(false);

    // 3. Drain backpressure + immediate SSE header flush
    const encoder = new TextEncoder();
    const streamMw = toNodeHandler(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode("chunk-1\n"));
              controller.enqueue(encoder.encode("chunk-2\n"));
              controller.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const { req: req3, res: res3 } = createMockNodeReqRes({
      url: "/sse",
      backpressureOnFirstWrite: true,
    });
    const donePromise = new Promise<void>((resolve) => res3.once("finish", resolve));
    streamMw(req3, res3);
    // Wait until first chunk is written and paused waiting for drain
    await vi.waitFor(() => {
      expect(res3.flushedHeaders).toBe(true);
      expect(res3.chunks.length).toBe(1);
    });
    expect(res3.writableEnded).toBe(false);
    // Emit drain to allow second chunk to proceed
    res3.emit("drain");
    await donePromise;
    expect(res3.text()).toBe("chunk-1\nchunk-2\n");
  });
});
