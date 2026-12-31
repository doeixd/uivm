# Transports, Security (RLS & Validation), Persistence & Observability

> **Bundle-boundary guardrail:** In deployed browser modules, avoid importing `@doeixd/uivm/server`, `@doeixd/uivm/node`, `@doeixd/uivm/ssr`, `@doeixd/uivm/vite`, `@doeixd/uivm/compiler`, or server-only persistence helpers (`createSqlitePersistence`, `createDrizzlePersistence`) (`uivmVitePlugin` checks `UIVM103`). Structural schema helpers on `@doeixd/uivm/drizzle` (`fromDrizzle`, `createForm`, `createFilters`, `defineResource`) have zero Node/Drizzle runtime deps and are safe in shared/client modules.

## 1. One-Call Browser Bootstrap, Unified Fullstack Server, Node Server, SSR & Vite Plugin

### One-Call Browser Bootstrap (`createBrowserClient` on `@doeixd/uivm/client`)
Wires `createSseTransport` (`${basePath}/events` & `${basePath}/control`), persistent `createOfflineTransport` (enabled by default, guarded safely for browser & Node/happy-dom environments), `db.createClient(...)` (auto-deriving `views` from `router.views`), `hydrateFromWindow` (enabled by default), and `router.createClientRouter(...)` in a single call:

```ts
import { createBrowserClient } from "@doeixd/uivm/client";
import { hydrate } from "@doeixd/uivm/dom";

const app = createBrowserClient(db, {
  router: clientRouterDef,       // optional: auto-derives `views` & creates typed `app.router`
  basePath: "/api/uivm",         // default: "/api/uivm" (`${basePath}/events`, `${basePath}/control`)
  offline: true,                 // default: true ("uivm:offline-queue"), string custom key, options object, or false
  broadcast: true,               // default: false; `true` -> "uivm:local", or custom channel string
  hydrate: true,                 // default: true (`window.__UIVM_SSR__`), `{ globalKey?, consume? }`, or false
  ssrExtra: { role: "admin" as "admin" | "member" }, // optional typed default/fallback for `app.ssrExtra`
  // Optional overrides: `sse`, `views`, `cutIdPrefix`, `urlAdapter`, `clientOptions`
});

// Returns `BrowserClientHandle`:
// { client, router, sse, offline, transport, ssr, ssrExtra, setOnline(online), dispose() }
hydrate("#app", () => renderAppShell(app.client, app.router, app.ssrExtra));
```

### Optional `ServerConfig.transport` & `server.attachTransport(transport)`
`ServerConfig.transport` is optional — you can create `server` first and attach one or more transports later (eliminating circular `sse` ↔ `server` setup). `server.attachTransport(transport)` returns an idempotent detach function, and all attached transports detach automatically on `server.close()`.

### Unified HTTP Handler (`createUivmHandler`) & Node Adapter (`toNodeHandler`)
Both live on `@doeixd/uivm/server` with **zero `node:http` / `node:fs` dependencies** (works on Node, Bun, Deno, Cloudflare Workers, Hono, Express, and Vite):

```ts
import { createServer, createUivmHandler, toNodeHandler } from "@doeixd/uivm/server";

const server = createServer({ views: routerDef.views, tables: db, persistence, initialData });

const handler = createUivmHandler({
  server,
  basePath: "/api/uivm",         // default: "/api/uivm"
  sse: { heartbeatMs: 30_000 },  // optional SseTransportHandler OR SseTransportHandlerOptions (auto-attached!)
  router: sharedRouterDef,       // mounts `GET ${basePath}/ssr?path=...` JSON snapshots
  forms: {                       // optional FormHandler OR inline `forms` map -> `POST ${basePath}/form/*`
    issue: { table: issues, redirectTo: "/issues" },
  },
  getSession: (req) => readSession(req), // shared across /ssr, /form/*, custom routes, and html ssr
  cors: true,                    // `true` -> "*", or explicit origin string (handles OPTIONS 204)
  routes: [                      // matched in order BEFORE `ssr`
    { method: "GET", path: "/health", handle: () => new Response("ok") },
  ],
  ssr: (req, { server, session }) => ssr.toResponse(server, req, indexHtml, { session }),
});

// Web Standard runtimes (Bun, Deno, Workers, Hono):
//   handler.matches(req), await handler.handle(req), await handler.tryHandle(req), handler.close()

// Node.js `http.createServer`, Express, Connect, or Vite middleware:
const nodeMiddleware = toNodeHandler(handler, {
  maxBodyBytes: 2_097_152, // default 2 MiB -> HTTP 413
  trustProxy: false,       // default false (opt in for x-forwarded-proto / x-forwarded-host)
  onError: (err, req, res) => console.error(err),
});
// `http.createServer(nodeMiddleware)` or `app.use(nodeMiddleware)`
// Calls `next()` synchronously when `!handler.matches(req)`, flushes SSE headers, handles `drain`
// backpressure, preserves multiple `set-cookie` headers, and forwards client disconnects via AbortSignal.
```

Endpoints mounted automatically by `createUivmHandler`:
- `GET ${basePath}/events` — SSE event stream
- `POST ${basePath}/control` — client control messages (`subscribe`, `updateParams`, `mutate`, `mutateBatch`, `action`, `presence`)
- `POST ${basePath}/form/*` — progressive form submissions (when `forms` is set)
- `GET ${basePath}/ssr?path=...` — confirmed JSON snapshot (when `router` is set)
- `OPTIONS` — CORS preflight (when `cors` is set)
- Custom `routes` (matched by `method` and string/`RegExp` `path`)
- HTML `ssr` responder (GET HTML requests only; automatically skips `/@`, `/__vite`, `basePath`, static file extensions, and non-HTML `Accept` headers)

### Standalone Production Node Server (`@doeixd/uivm/node`)
Explicitly **Node-only** (`node:fs`, `node:http`, `node:path`) so `@doeixd/uivm/server` remains 100% Edge-safe (Cloudflare Workers, Deno, Bun) with zero Node builtins. Exports `startNodeServer`, `createStaticHandler`, and re-exports `toNodeHandler`:

```ts
import { startNodeServer, createStaticHandler } from "@doeixd/uivm/node";

// 1-call production Node HTTP server (static assets -> `toNodeHandler(handler)` + graceful SIGINT/SIGTERM):
const srv = await startNodeServer({
  handler,                       // UivmHandler or `(req: Request) => Response | null | Promise<...>`
  ssr,                           // optional SsrRenderer (same `{ handler, ssr, getExtra }` contract as `uivmVitePlugin`!)
  getExtra: () => ({ role }),    // optional per-request extra payload for `ssr.toResponse(...)`
  // getSession: (req) => ...,   // optional per-request session for `ssr.toResponse(...)`
  // templateHtml,               // auto-read from `join(staticDir, "index.html")` when omitted
  // streamSsr: true,            // default: true
  staticDir: "./dist/client",    // optional built static directory served before `handler`
  staticOptions: {
    // immutablePrefix: "/assets/",       // default: `public, max-age=31536000, immutable` (or `false`)
    // cacheControl: "public, max-age=3600", // default for non-HTML; `.html` defaults to `"no-cache"`
    // mimeTypes: { ".avif": "image/avif" },
    // dotfiles: false,                   // rejects dotfiles/dot-dirs by default
    // serveIndex: false,                 // default false so SSR handles `"/"`
  },
  port: Number(process.env.PORT ?? 3000), // `0` for ephemeral test port
  host: "0.0.0.0",                        // default: `"0.0.0.0"`
  handleSignals: true,                    // default: true (set `false` in tests)
  // nodeHandlerOptions: { maxBodyBytes, trustProxy, onError },
  onClose: () => sqlite.close(),          // called during graceful shutdown after closing handler & HTTP server
});
console.log(`Listening at ${srv.url}`);   // `{ server, port, host, url, close() }`

// Or use `createStaticHandler(dir, options?)` directly inside a custom `http.createServer`:
const assets = createStaticHandler("./dist/client");
// Enforces path-traversal protection (`..`, `\0`, `\\`), rejects dotfiles, supports GET/HEAD, sets `nosniff`.
// Returns `{ rootDir, serve(req, res): boolean }`.
```

### One-Call SSR (`createSsrRenderer` on `@doeixd/uivm/ssr`) & `hydrateFromWindow` (`@doeixd/uivm/client`)
```ts
// server/ssr.ts
import { createSsrRenderer } from "@doeixd/uivm/ssr";

export const ssr = createSsrRenderer({
  db,
  router: clientRouterDef,                 // typically `sharedRouterDef.withSurfaces(...)`
  renderApp: ({ client, router, extra }) => renderAppShell(client, router, extra),
  // Optional overrides & defaults:
  // views: clientRouterDef.views,         // defaults to `router.views`
  // onClient: ({ client, router, extra, session, match, url }) => { ... },
  // globalKey: "__UIVM_SSR__",            // defaults to "__UIVM_SSR__"
  // theme: ({ extra }) => extra.theme,    // sets virtual documentElement data-theme
  // markers: {
  //   head: "<!--uivm-ssr-head-->",
  //   html: "<!--uivm-ssr-html-->",
  //   script: "<!--uivm-ssr-->",
  // },
});

// 1-call Response (handles 301/302 redirects, 404 notFound, merged route + `useHead` tags,
// XSS-escaped JSON script tag, and `$&`-safe template splicing):
const res = await ssr.toResponse(server, req, indexHtml, {
  session,
  extra: { theme: "dark" },
  stream: false, // set `true` for Web `ReadableStream` streaming HTML!
  headers: { "cache-control": "no-store" },
});
// Or lower-level: `const result = await ssr.render(server, url, { session, signal, extra })`
// and `ssr.injectTemplate(indexHtml, result)`.

// client/main.ts
import { hydrateFromWindow } from "@doeixd/uivm/client";
import { hydrate } from "@doeixd/uivm/dom";

const client = db.createClient({ transport, views: clientRouterDef.views });
const payload = hydrateFromWindow<{ theme: string }>(client); // reads & deletes `window.__UIVM_SSR__` (pass `{ globalKey, consume: false }` to customize)
const router = clientRouterDef.createClientRouter(client);
hydrate("#app", () => renderAppShell(client, router, payload?.extra));
```

### First-Party Vite Plugin (`uivmVitePlugin` & `createDevRuntimeManager` on `@doeixd/uivm/vite`)
Zero runtime `vite` or `@solidjs/vite-plugin` dependency (structural interfaces only). Configures SolidJS 2.0 `"browser"` resolve conditions (or clean `"integrated"` composition with `@solidjs/vite-plugin`), `resolve.dedupe` (`solid-js`, `@solidjs/signals`, `@tanstack/db`, `effect`, plus any extra `dedupe`), generational HMR dev-server runtime management (`createDevRuntimeManager`), `virtual:uivm/*` modules, zero-cost production DevTools no-op stubs, `UIVM103` browser→server build guards, and live SSR `transformIndexHtml`:

```ts
// vite.config.ts
import { defineConfig } from "vite";
import { uivmVitePlugin } from "@doeixd/uivm/vite";

export default defineConfig({
  plugins: [
    uivmVitePlugin({
      // Composition mode with Solid 2:
      // - "standalone" (default): UIVM manages `"browser"` resolve conditions for client builds
      // - "integrated": defers conditions to `@solidjs/vite-plugin`, merges `dedupe`, validates plugin presence in `configResolved`
      // - "uivm": compiles `.tsx`/`.jsx` (and `.ts` with `aotTemplates: true`) via `@doeixd/uivm/solid-compiler`
      //   with automatic keyed list lowering, AOT `<template>` hoisting, dual DOM/SSR codegen, and warm-cut HMR
      solid: "standalone",
      aotTemplates: false,                 // set `true` to hoist static `h.*` subtrees in `.ts`/`.js` files
      optimizer: true,                     // enables automatic whole-app `optimizeApplication` for `virtual:uivm/plans`
      // solidCompiler: { generate: "dom", uivmPasses: true, sourceMap: true, hmr: true },
      devServer: {
        entry: "/src/server/dev-entry.ts", // exports `UivmHandler` or `{ handler, ssr?, getSession?, getExtra?, dispose? }`
        // exportName: "default",          // default: "default"
        // ssr: true,                      // default: true when `entry.ssr` is exported
        // drainTimeoutMs: 2_000,          // default: 2000ms lease drain before forcing retired generation teardown
        // watchFiles: ["./src/db/schema.ts"], // extra files triggering generational invalidation
      },
      app: "./src/uivm.app.ts",            // optional side-effect-free entry for static analysis & virtual modules
      schema: "./src/db/schema.ts",        // optional schema entry
      devtools: { host: "overlay", capture: "metadata", solid: "auto" }, // host: "overlay" | "vite" | "none"
      compiler: { types: true, plans: "analyze", projections: "report", splitSurfaces: "explicit", dom: false },
      diagnostics: { UIVM103: "error" },   // "error" | "warn" | "off" (blocks client builds importing /server, /node, or devServer.entry)
      // virtualModules: { "virtual:uivm/plans": () => compiled.modules.plans.code },
      // dedupe: ["my-extra-pkg"],
      // browserConditions: true,
    }),
  ],
});
```

- **Generational dev runtime (`createDevRuntimeManager`):** Tracks monotonic load generations, shares one `ssrLoadModule` per generation, admits request leases (`acquireLease` / `tryAcquireLeaseSync`), stops admitting new requests immediately on HMR invalidation, drains active leases up to `drainTimeoutMs`, self-disposes stale loads, and invokes `entry.dispose()` (or fallback `handler.close()`) at most once per generation.
- **Built-in `virtual:uivm/*` modules (`UIVM_VIRTUAL_MODULE_NAMES`):** `schema`, `validators`, `forms`, `db`, `collections`, `queries`, `actions`, `routes`, `plans`, and `devtools`. In production builds (`command === "build"`), `virtual:uivm/devtools` ALWAYS emits a zero-cost no-op stub (`enabled = false`).

### Priority-Aware Background Preload Scheduler (`client.preload` & `ServerConfig.scheduler`)
Cooperative priority-aware background warming across `@doeixd/uivm/client` and `@doeixd/uivm/server` (RFC #4):
- **Client `client.preload(view, params?, options?)`:** Accepts `PreloadOptions` (`priority: "critical" | "user-visible" | "background" | "idle"`, `strategy: "eager" | "expand"`, `chunkSize`, `maxRows`, `ttlMs`, `signal`, `deadlineMs`, `fallback: "eager" | "error"`). Returns a callable `PreloadHandle` (`handle()` cancels; also exposes `id`, reactive `status: LiveValue<WarmStatus>`, `pause()`, `resume()`, `cancel(reason?)`, and `done: Promise<WarmResult>`).
- **Negotiated `scheduledWindowsV1` & foreground promotion:** When the server advertises `"scheduledWindowsV1"`, `"expand"` jobs warm rows in cooperative chunks that pause automatically during foreground holds (`client.withPriority("critical", ...)` / `enterPriorityScope`), offline periods, hidden tabs (`idle.pauseWhenHidden`), or `Save-Data`. Mounting a view that is queued or warming **promotes** it immediately to foreground priority (`0` wasted work) and adopts confirmed rows instantaneously. Configure client budgets via `createClient({ scheduler: { background: { concurrency, chunkSize, maxBytesPerSecond }, idle, cache: { maxViews, maxBytes } } })` and inspect passively via `client.inspect().scheduler`.
- **Server fairness (`ServerConfig.scheduler`):** Pass `scheduler: { maxBackgroundQueries, maxBackgroundQueriesPerClient, maxBackgroundBytesPerSecond, advertisedCapabilities }` to `createServer(...)` so background warming never starves interactive cuts.

---

## 1B. Portable Build-Only Static Compiler, Whole-App Query Optimizer & CLI (`@doeixd/uivm/compiler`)

Strictly zero dependency on Vite, DOM, browser APIs, or SQLite — uses only Node built-ins (`node:crypto`, `node:fs`, `node:path`) and supports pure in-memory analysis via `options.files`. **Never boots app code, SQLite, or user callbacks.**

```ts
import {
  analyzeApplication,
  optimizeApplication,
  explainView,
  explainRoute,
  diffGraphs,
  compileApplication,
  profileTrace,
  runUivmCli,
} from "@doeixd/uivm/compiler";

const graph = analyzeApplication({
  entry: "./src/uivm.app.ts", // side-effect-free declaration entry (or pass in-memory `files`)
  diagnostics: { UIVM201: "error" }, // per-code overrides: "off" | "info" | "warn" | "error"
});

// 5-pass Automatic Whole-App Query Optimizer (opt-in via `virtual:uivm/plans` or `compiledPlans`):
// 1. UI->SQL `FieldDemand` fixpoint projection pruning  2. Dead `include()` pruning & `include()` -> pure-server `relCount`
// 3. Route-level cross-view cut merging (MQO)           4. Safe derived-view predicate pushdown (IR-only)
// 5. Profile-Guided Optimization (PGO) from `TraceEvent` v1 exports
const opt = optimizeApplication({ graph, externalDemands, trace });
// Pass `opt.bundle` (or `import plans from "virtual:uivm/plans"`) to `createServer({ compiledPlans })` & `createClient({ compiledPlans })`.
// Inspect before/after transformations: `opt.explainOptimizedView("projectIssues")`.

const viewPlan = explainView(graph, "projectIssues"); // ordered server/client/dom stages, tables, params, consumers
const routePlan = explainRoute(graph, "issues");      // layoutChain, directViews, inheritedViews, candidateUnusedViews
const diff = diffGraphs(prevGraph, graph);            // placementShifts, expandedProjections, breakingChanges
const compiled = compileApplication(graph, { target: "client", optimize: true }); // deterministic virtual:uivm/{schema,forms,queries,routes,plans}
const report = profileTrace(exportedTraceJson);       // latency percentiles, bytes, rows, retainedBinds per definition
```

### Structured Diagnostics (`UIVM101`–`UIVM301`) & Inline Suppressions
| Code | Checks |
|---|---|
| `UIVM101` | Missing projected fields, invalid relation `on` keys, unknown table/view references, or derived reads missing from parent projection. |
| `UIVM102` | Form writes unpublished/read-only fields, omits required context, or has incomplete enum options. |
| `UIVM103` | Client module transitively imports server-only module (`/server`, `/node`, `devServer.entry`) or shared module captures browser globals. |
| `UIVM201` | Client-side local filter applied *after* server `.limit(N)` (risk of under-filled pages without overscan). |
| `UIVM202` | Nested `include()` projects full child columns when consumers only read `.keys().length` (suggests `relCount` / grouped aggregate). |
| `UIVM203` | Candidate unused route view, duplicate compatible subscriptions, or unbounded `include()`. |
| `UIVM204` | Colliding `persist` storage keys or unbounded append-only `localTable` (missing `maxRows`/`retainLast` or `ttlMs`/`expireAfter`). |
| `UIVM301` | Hydration/plan fingerprint mismatch or uncleaned `client.mount(...)` resource handle. |

Suppress a specific finding inline (on the same line or up to 2 lines above) with a mandatory reason:
```ts
// uivm-ignore-next-line UIVM201: intentional small client filter over top-100 window
```

### Headless CLI (`runUivmCli(argv, options?)`)
Commands:
- `uivm inspect [--json] [--entry <path>]` — inspect analyzed application graph & fingerprint
- `uivm explain <view> [--json] [--entry <path>]` — explain execution stages, placement & diagnostics
- `uivm routes [--json] [--entry <path>]` — list routes, layouts, owned & candidate unused views
- `uivm schema [--json] [--entry <path>]` — list tables, local state, columns & codecs
- `uivm generate [--check] [--target client|server]` — generate or verify deterministic virtual modules
- `uivm check [--strict] [--json] [--entry <path>]` — run static diagnostics (`UIVM101`–`UIVM301`)
- `uivm analyze [--json] [--entry <path>]` — full static analysis report
- `uivm profile --trace <file> [--json]` — analyze a redacted `TraceEvent` v1 JSON export

---

## 2. Transports

Every transport implements the minimal `Transport` interface:
```ts
interface Transport {
  send(message: ClientMessage | ServerMessage): void;
  onMessage(listener: (message: any) => void): () => void;
  readonly status?: "idle" | "connecting" | "open" | "reconnecting" | "closed" | "error";
  readonly lastWatermark?: bigint;
}
```
### Choose a transport

A transport carries client and server messages. Match the client and server adapters to the same protocol. Packet codecs, connection setup, and replay behavior depend on the adapter.

| Environment | Client | Server |
| --- | --- | --- |
| HTTP with an event stream and control requests | `createSseTransport` | `createSseTransportHandler` |
| WebSocket packets | `createWebSocketTransport` | `createWebSocketTransportHandler` |
| MessagePort | `fromMessagePort` | `createMessagePortTransportHandler` |
| Cloudflare Durable Objects | WebSocket client | `createDurableObjectTransportHandler` from `@doeixd/uivm/cloudflare` |
| Effect Socket or Worker | `fromEffectSocket` or `fromEffectWorker` | `fromEffectSocketServer` or `fromEffectWorkerRunner` |

For the first three rows import clients from `@doeixd/uivm/transports` and handlers from `@doeixd/uivm/transports/server`. The Effect pairs use `@doeixd/uivm/effect/socket` and `@doeixd/uivm/effect/worker`. For Effect RPC v2 use `@doeixd/uivm/effect/rpc` on both ends. The older `@doeixd/uivm/rpc` API below has a different contract.

- **Validate packets** with the schemas and JSON or structured codecs in `@doeixd/uivm/protocol`. Binary codecs live under `@doeixd/uivm/codecs/binary`. Agree on framing and codec at both ends.
- **Compose middleware** with `pipeTransport` from `@doeixd/uivm/pipeline`. Use `observeTransport` to inspect events or `delayTransport` for latency tests. Avoid wrapping a browser client in two offline queues.
- **Persist to D1** with `createD1Persistence` from `@doeixd/uivm/drizzle`. Storage and connection handling are independent choices.

### In-Memory Transport (Tests & Demos)
```ts
import { createInMemoryTransport } from "@doeixd/uivm/client"; // also on /server

const transport = createInMemoryTransport();
// Pass transport.server to createServer, transport.client to createClient.
// Delivers asynchronously via microtask mailboxes so optimistic states are observable.
await transport.idle(); // waits for both mailboxes + TanStack DB tx finalization to settle
```

### WebSocket Adapter (`createTransportFromSocket`)
```ts
import { createTransportFromSocket } from "@doeixd/uivm/client"; // also on /server

const transport = createTransportFromSocket(ws); // any SocketLike (browser WebSocket or ws)
// Exposes `transport.status` and `transport.lastWatermark`.
```

### Server-Sent Events + Control POST (`createSseTransportHandler` & `createSseTransport`)
Web Standard `Request -> Response` handler (works in Node, Deno, Bun, Cloudflare Workers, Next/Hono/SvelteKit routes) paired with a browser client:

```ts
// Server (@doeixd/uivm/server):
import { createServer, createSseTransportHandler } from "@doeixd/uivm/server";

const sse = createSseTransportHandler({
  maxQueueSize: 1000,         // per-connection & backlog cap (default: 1000; slow clients closed)
  maxBodyBytes: 1_048_576,    // control POST limit in bytes (default: 1 MiB -> HTTP 413)
  heartbeatMs: 30_000,        // `: heartbeat\n\n` keepalive (default: 30_000)
  cors: "https://app.example",// `true` -> "*", or explicit origin string (handles OPTIONS 204)
  onConnect: ({ lastWatermark }) => { /* optional resume hook */ },
});
const server = createServer({ transport: sse.serverTransport, views, tables });

// Route handler: `sse.handle(req)` dispatches GET (SSE), POST (control), OPTIONS (CORS), else 405.
// Or mount `sse.GET(req)` and `sse.POST(req)` separately.
// Call `sse.close()` on shutdown.

// Client (@doeixd/uivm/client):
import { createSseTransport } from "@doeixd/uivm/client";

const transport = createSseTransport({
  url: "/api/uivm/events",
  controlUrl: "/api/uivm/control", // defaults to `url`
  withCredentials: true,
  headers: { authorization: "Bearer ..." },
  reconnect: true,                 // exponential backoff (default: true)
  reconnectDelayMs: 500,           // initial delay (default: 500ms)
  maxReconnectDelayMs: 30_000,     // cap (default: 30s)
  reconnectOnVisible: true,        // auto-resync/reconnect after laptop sleep/tab hide (default: true in browser)
  staleAfterMs: 15_000,            // hidden threshold before visibility resync (default: 15_000)
  onError: (err, kind) => { /* kind: "sse" | "send" | "decode" */ },
});
// Automatically tracks `lastWatermark` (from `Last-Event-ID` & frames) and appends
// `?lastWatermark=<n>` on reconnect. Exposes `onStatusChange`, `reconnect()`, `close()`.
```

### Effect RPC Transport (`@doeixd/uivm/rpc`)
Optional subpath so core browser bundles never pay for `effect/rpc` unless opted in. Supports every Effect RPC protocol layer (`layerProtocolSocket`, `layerProtocolHttp`, `layerProtocolWorker`, `RpcTest.makeClient`) and serializer (`layerJson`, `layerNdjson`, `layerSchemaBinary`):

```ts
import {
  IvmRpcGroup,
  createRpcServerBridge,
  createTransportFromRpcClient,
} from "@doeixd/uivm/rpc";
import { createServer } from "@doeixd/uivm/server";
import { createClient } from "@doeixd/uivm/client";

// Server:
const bridge = createRpcServerBridge();
const server = createServer({ transport: bridge.serverTransport, views, tables });
// Provide `bridge.handlersLayer` to `RpcServer.layer(IvmRpcGroup)` or `RpcTest.makeClient(IvmRpcGroup)`.
// RPC names in IvmRpcGroup: "uivm.subscribe" (stream), "uivm.updateParams", "uivm.unsubscribe",
// "uivm.mutate", "uivm.mutateBatch".

// Client:
const transport = createTransportFromRpcClient(rpcClient, { onError: console.error });
const client = createClient({ transport, views });
// Call `await transport.close()` on shutdown to interrupt active cut fibers.
```

---

## 3. Offline Queue & Multi-Tab Sync (`@doeixd/uivm/client`)

### Offline Mutation Queue (`createOfflineTransport`)
Wraps any `Transport` (especially `createSseTransport` or WebSocket) to buffer mutations offline and replay them in strict FIFO order on reconnect:

```ts
import { createOfflineTransport } from "@doeixd/uivm/client";

const offline = createOfflineTransport(baseTransport, {
  storage: window.localStorage,        // optional StorageLike persistence
  storageKey: "uivm:offline-queue",    // default
  resubscribeOnReconnect: true,        // re-sends active `subscribe` cuts on reconnect
  retryUnackedOnDrop: true,            // moves in-flight unacked mutations to front on drop
  maxQueueSize: 500,                   // default: 500
  autoDetectOnline: true,              // default true in browser when initialOnline omitted (auto-hooks window online/offline!)
  initialOnline: navigator.onLine,     // optional explicit starting state
});

// Offline action safety: non-idempotent `defineAction` calls reject immediately with `IvmOfflineError`
// when offline (never queued); actions marked `{ idempotent: true }` queue FIFO and replay on reconnect!

offline.queuedCount();
offline.queuedMutations();
offline.flushQueue();
const unsubQ = offline.onQueueChange((count) => console.log("queued:", count));
const unsubS = offline.onStatusChange((status) => console.log("status:", status));
// Note: `client.status()` (`online`, `queuedMutations`, `pendingMutations`, `activeCuts`, `watermark`)
// automatically wires to `offline.onStatusChange` & `offline.onQueueChange` with zero manual glue!
```
- **Replay limits.** The queue replays writes in order. The server caches up to 512 acknowledgements by scope generation, target, client ID and sequence. The cache is in memory. Use durable idempotency keys when duplicates after a restart, scope change or eviction would be harmful.

### Multi-Tab Local Sync (`attachBroadcastSync` & Declarative `broadcast` / `persist` Traits)
Mark local tables/singletons declaratively with `persist: true | "<key>"` and/or `broadcast: true`, and `db.createClient({ persist, broadcast })` wires and tears them down automatically on `client.dispose()`. Or attach manually:
```ts
import { attachBroadcastSync } from "@doeixd/uivm/client";

const sync = attachBroadcastSync(client, {
  channelName: "uivm:local", // default
  // Optional subset; when omitted, automatically syncs local tables marked `broadcast: true`
  // (falling back to all local tables only if none declared `broadcast: true`).
  tables: [theme],
});
sync.close();
```

### Multi-Tab Shared Upstream Connection (`createBroadcastTabTransport`)
Eliminates duplicate SSE/WebSocket connections across browser tabs by multiplexing follower tabs through one leader tab:
```ts
import { createBroadcastTabTransport } from "@doeixd/uivm/client";

// Leader tab (owns the real upstream SSE/WS transport):
const leaderTransport = createBroadcastTabTransport({
  role: "leader",
  upstream: sseTransport,
  channelName: "uivm:transport",
});

// Follower tab (0 extra server connections; leader namespaces cutIds & clientSeqs):
const followerTransport = createBroadcastTabTransport({
  role: "follower",
  channelName: "uivm:transport",
});
// On follower tab close, `followerTransport.close()` sends a `bye` packet so the leader
// unsubscribes all of that follower's upstream cuts cleanly.
```

---

### Mirroring native collections

Use `withCollectionMirror` from `@doeixd/uivm/persistence` inside TanStack DB's `collectionOptions(id, factory)`. The wrapper runs when a DbClient starts syncing a collection. It keeps the adapter's utilities, mutation handlers, subset loading and cleanup. Plan analysis does no storage I/O.

```ts
import { collectionOptions, localOnlyCollectionOptions } from "@tanstack/db";
import { withCollectionMirror } from "@doeixd/uivm/persistence";

const pins = collectionOptions("pins", withCollectionMirror(
  () => localOnlyCollectionOptions<{ id: string }>({ id: "pins", getKey: row => row.id }),
  { storage: "session", key: `pins:v2:${accountId}`, ttlMs: 60_000 },
));
```

The mirror uses a synchronous `StorageLike` adapter or the `"session"` and `"device"` shortcuts. It saves a full JSON snapshot of `collection.base` after applied commits, coalesced over 750 ms by default, and flushes pending writes on pagehide and cleanup. Defaults are a two-minute lifetime and 524,288 characters. Use it for small, JSON-compatible collections. Do not use it as a durable write log or for sensitive data. Scope keys per user, tenant, collection and schema version. Dispose the owning DbClient before removing the account's stored keys.

Nonempty rows supplied to DbClient during materialization or SSR take precedence. Set `restore: false` for an authoritative empty SSR result. For `localOnlyCollectionOptions`, adapter `initialData` supplies first-run defaults. A saved collection, including an empty one, replaces those defaults until expiry. Change the storage key to reset the defaults.

On a cold start the seed supplies rows while the provider retains control of readiness. A remote provider should publish its authoritative initial set with `begin({ snapshot: true })`, truncate, or send explicit deletes. A partial feed alone cannot evict missing rows. The mirror does not save provider cursors or row metadata. For UIVM route subscriptions use [persistRouteData](routing-bfcache-url.md#restoring-data-after-a-reload).

## 4. Security: RLS `scope`, `authorize`, Validation & Backpressure

### Read-Side Row-Level Security (`scope`)
Resolve session data on the server for each connection. Keep server-rendered snapshots under the same read scope. Scoped cuts are isolated by default. Supply `scopeKey` only when every session with a given key can read the same records. Test with two sessions that should see different rows.

The default wire projection is `full`. A narrow `.select()` or a hidden UI field can still leave private columns on the wire. Expose only client-safe source fields and verify actual frames and SSR snapshots.

Configure per-table (`table("todos", { scope })`) and/or server-wide (`createServer({ session, scope })`):

```ts
const todos = table<Todo>("todos", {
  key: "id",
  scope: ({ session }) => {
    const tenantId = (session as { tenantId?: string } | undefined)?.tenantId;
    return (row) => Boolean(tenantId) && row.tenantId === tenantId;
  },
});

const server = createServer({
  transport,
  views: [projectTodos],
  tables: [todos],
  session: trustedSession, // single-session example
  // Optional server-wide scope applied in addition to table scopes:
  scope: ({ session }) => {
    const tenantId = (session as { tenantId?: string } | undefined)?.tenantId;
    return row => Boolean(tenantId) && row.tenantId === tenantId;
  },
});
```
- **Applied BEFORE `limit`:** Root cuts inject `scope` as a `rootFilter` (`fnWhere`) inside the root live query before `orderBy`/`limit`, preventing cross-tenant page starvation.
- **Applies everywhere:** Enforced on root rows, side joins, nested `include()` children, AND `dehydrateCut(server, view, params, { session })` SSR snapshots.

### Write Authorization (`authorize`), Defaults & Validation (`defaults` / `schema` / `rules` / `validate`)
Execution order on every mutation:
1. **`authorize`** (table `authorize` AND server `config.authorize`) — short-circuits *before* validation or state access with `IvmAuthError`.
   - Client wire mutations support `boolean | Promise<boolean>`.
   - Direct synchronous `server.insert/update/delete` only allows synchronous `authorize` (throwing if a Promise is returned).
2. **`cleanRow` & `applyTableDefaults`** — strips `$*` virtual keys and prototype-pollution keys (`__proto__`, `constructor`, `prototype`); on inserts, merges table `defaults` (object or factory), fills `defaultId()` when the key is missing/null/`""`, and initializes `versionColumn = 1` when undefined. `sanitizeParams` strips unsafe keys on cut params.
3. **Standard Schema v1 `schema`** (e.g. Effect `Schema.toStandardSchemaV1(...)`, raw Effect v4 `Schema`, Zod, Valibot, ArkType) — runs synchronously; issues map to `IvmValidationError`.
4. **Per-field `rules` & `validate(row)`** — sync field rules (`(value, row) => true | void | string` emitting `path: fieldName` issues) and optional row-level `validate(row)` (`false`, non-empty `string`, `ValidationIssue[]`, or throw → `IvmValidationError` with structured field `issues`).
5. **Key integrity & existence checks** — duplicate insert → `IvmConflictError`; missing update/delete → `IvmNotFoundError`; validated key mismatch → `IvmValidationError`.

### Session Switch & Logout Hygiene (`client.resetSession`)
Evicts all warm BFCache cuts, clears hydration/mirror caches, optionally wipes or re-prefixes persisted local tables (`persistLocalTable` `storagePrefix`), and resubscribes active cuts under the new session:
```ts
client.resetSession({
  clearLocal: { keep: [theme] },    // wipe user-scoped local tables, keep theme preference
  storagePrefix: `uivm:${userId}:`, // isolate future localStorage keys per account
});
```

### Progressively Enhanced Server Form Handler (`createFormHandler` on `@doeixd/uivm/server`)
Pair `draft.formAttrs("/api/uivm/form/issue", onSubmit)` with `createFormHandler(server, { forms })` (or pass `forms` directly to `createUivmHandler({ forms })`) so `<form method="post">` works even with JS disabled (`303 See Other` PRG redirect with `safeRedirectUrl` open-redirect protection, or JSON for `Accept: application/json`), reusing your table `defaults(partial)`/`schema`/`rules`/`validate`/`authorize` or `ActionImpl` handlers directly:
```ts
import { createFormHandler } from "@doeixd/uivm/server";

const forms = createFormHandler(server, {
  basePath: "/api/uivm/form",
  getSession: (req) => readSession(req),
  // Defaults on table forms without custom `parse` (also overridable per entry):
  trim: true,             // trims string values & string array elements before defaults/validation
  emptyAsUndefined: true, // blank `""` optional fields fall back to `table.defaults(partial)` when a default
                          // exists for that key, while required fields without defaults stay `""` so `rules` still trigger!
  forms: {
    issue: { table: issues, redirectTo: "/issues" }, // zero boilerplate when table defines `defaults` & `rules`!
    custom: { table: issues, parse: fields => parseIssueFields(fields), emptyAsUndefined: true, redirectTo: "/issues" },
    invite: inviteActionImpl,
  },
});
// In your Web Standard Request router: if (forms.matches(req)) return forms.handle(req);
```
> **Note:** When a form entry supplies a custom `parse` function, `trim` is skipped (your `parse` owns normalization) and `emptyAsUndefined` defaults to `false` unless explicitly set to `true` on the entry.

### App-Level Testing Helpers (`@doeixd/uivm/testing`)
Use `createTestApp(options)` or `resolveTestSurface(surface, options)` (`mountTestSurface` alias) to spin up an in-memory server + offline transport + client + surface in one call, toggle `setOnline(false)`, and automatically assert zero leaked cuts on `dispose({ assertClean: true })`.

### Server Backpressure
`createServer({ maxQueueSize: 1000, ... })` caps the server's outbound frame queue (default `1000`). If a slow transport overflows `maxQueueSize`, the server clears the queue and closes cleanly.

---

## 5. Persistence, Drizzle ORM & SQLite (`@doeixd/uivm/drizzle`)

Zero runtime dependency on `drizzle-orm` or SQLite drivers — uses structural typing against `$inferSelect`, `$inferInsert`, `Symbol.for("drizzle:Name")`, and column `.primary === true`.

### Zero-Boilerplate Synchronous SQLite (`createSqlitePersistence`)
Works directly with Node 22+ `node:sqlite` (`DatabaseSync`), `better-sqlite3`, and `bun:sqlite` via structural `{ exec, prepare }` duck typing:

```ts
import { DatabaseSync } from "node:sqlite";
import { createSqlitePersistence } from "@doeixd/uivm/drizzle";
import { createServer } from "@doeixd/uivm/server";
import { sqliteProjects, sqliteIssues } from "./schema.js"; // Drizzle `sqliteTable(...)` OR `{ tableName, columns }` specs

const sqlite = new DatabaseSync("./data/app.db");
const persistence = createSqlitePersistence(
  sqlite,
  { projects: sqliteProjects, issues: sqliteIssues },
  {
    wal: true,         // runs `PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;` (default: false)
    autoMigrate: true, // runs `ensureTables()` (`CREATE TABLE IF NOT EXISTS ...`) on init (default: false)
  },
);

// Idempotent transactional seeding (runs `INSERT OR IGNORE` only for tables with 0 rows; returns boolean):
persistence.seedIfEmpty({
  projects: [{ id: "p1", name: "Core" }],
  issues: [{ id: "i1", projectId: "p1", title: "Ship SQLite", done: false }],
});

const server = createServer({
  views: routerDef.views,
  tables: db,
  persistence,                       // transactional `BEGIN IMMEDIATE`/`COMMIT`/`ROLLBACK` for `tx.batch` + lazy `loadSubset`
  initialData: persistence.loadInitial(), // synchronous hydration!
});
```

- **Drizzle introspection & explicit specs:** Pass Drizzle `sqliteTable(...)` objects directly, or pass explicit `{ tableName?, keyColumn?, columns: SqliteColumnSpec[], toDbRow?, fromDbRow? }` bindings. Automatically round-trips booleans (`0`/`1`) and JSON columns with 100% `?`-parameterized SQL.
- **Strict SQL identifier guardrail:** All SQL table and column names are validated against `/^[A-Za-z_][A-Za-z0-9_]*$/` (throwing `TypeError` on any invalid identifier) and quoted with `"..."` to prevent SQL injection.
- **Methods:** `ensureTables()`, `seedIfEmpty(data)`, synchronous `loadInitial()`, `loadSubset({ table, params, limit })`, and `persist(ops)`.

### External Server TanStack DB Collections (`ServerConfig.collections`)
Pass any live TanStack DB `Collection` (such as an `@tanstack/electric-db-collection` streaming Postgres WAL changes on your server, PowerSync, or a custom synced collection) directly as the backing store for server tables in `createServer`:

```ts
import { createServer, table } from "@doeixd/uivm/server";

const issues = table<Issue>("issues", {
  scope: ({ session }) => (row) => Boolean((session as Session)?.tenantId) && row.tenantId === (session as Session)?.tenantId,
});

const server = createServer({
  tables: [projects, issues],
  collections: { issues: electricServerIssuesCollection }, // external live TanStack DB Collection!
  views: [issuesWithProjectView, projectStatsView],
});
```
- External changes arriving on the collection coalesce via microtask and automatically broadcast incremental `DeltaFrame`s through multi-table joins, nested `include()`, Top-K, server-side `groupBy` aggregate pushdown, RLS `scope`, and SSR `dehydrateCut`.
- Bidirectional mutations (`client.tx.*`, `server.insert`/`update`/`delete`) apply cleanly into writable external collections with echo suppression (no duplicate broadcasts).
- `server.close()` unsubscribes UIVM's listener without destroying the user-owned external collection.

### Drizzle ORM Derivation & Persistence (`fromDrizzle`, `tableFromDrizzle`, `createDrizzlePersistence`)

- **Schema-first derivation (client- & server-safe):** `fromDrizzle(schema).configure({ entities })` normalizes Drizzle tables with private-by-default `publish` policies (`read`, `create`, `patch`, `filter`) to derive UIVM `tables`, lazy `collections` (`collectionFromDrizzle`), Effect/Standard `schemas`, typed `persistence.bindings`, headless forms (`pulse.form(...)` / `createForm` / `formDef.handler(...)`), filters (`pulse.filters(...)` / `createFilters`), grids (`pulse.grid(...)` / `toTanStackColumns`), `defineResource`, and deterministic `compileDrizzleArtifacts`. See [queries-fragments-surfaces.md](queries-fragments-surfaces.md) for usage examples.
- **Direct table & SQL helpers:**

```ts
import {
  tableFromDrizzle,
  drizzleWhereAst,
  drizzleOrderBy,
  drizzleLoadSubset,
} from "@doeixd/uivm/drizzle";

// Infers Row ($inferSelect), InputRow ($inferInsert), table name, and primary key:
const todos = tableFromDrizzle(pgTodos, {
  // Optional overrides: name, keyColumn, schema, validate, authorize, scope
});

// Translate TanStack DB query expressions / loadSubset options into Drizzle-friendly ASTs:
const whereAst = drizzleWhereAst(expr);       // { op, args }
const sorts = drizzleOrderBy(orderByExpr);    // ParsedOrderBy[]
const plan = drizzleLoadSubset(loadOptions);  // { filters, sorts, limit? }
```
To persist server mutations automatically inside real SQL transactions, pass `createDrizzlePersistence(db, bindings, { eq })` to `createServer({ persistence })`:

```ts
import { createDrizzlePersistence } from "@doeixd/uivm/drizzle";
import { createServer, createPostgresPubSub } from "@doeixd/uivm/server";
import { eq, inArray, and } from "drizzle-orm";

const persistence = createDrizzlePersistence(db, { todos: pgTodos }, { eq, inArray, and });

const server = createServer({
  transport,
  views: [projectTodos],
  tables: [todos],
  persistence,                       // runs tx.batch inside db.transaction(), rolls back memory on SQL errors
  subsetIdleTtlMs: 60_000,           // lazy `loadSubset` on subscribe + idle RAM eviction when activeCuts === 0
  pubsub: createPostgresPubSub(pg),  // or createRedisPubSub(pub, sub) / createMemoryPubSub()
});
```

### Live Pagination, Ephemeral Presence, Auth Refresh & Undo/Redo
- **Incremental top-K pagination:** `mounted.loadMore(25)` sends `setLimit` and expands a `.limit(K)` server cut in place (emitting only `+1` deltas for newly revealed rows without retracting existing rows).
- **Ephemeral Presence:** `const room = client.presence("issue:i1", { user: "Ada" })` (`peers()`, `set(partial)`, `subscribe(fn)`, `leave()`) multiplexes live presence over the existing transport without touching SQL or bumping LSN.
- **Auth refresh & sleeping-client `@resync`:** Pass `onAuthExpired: async (status) => ({ Authorization: "Bearer ..." })` to `createSseTransport`; pass `maxHistoryFrames` to `createSseTransportHandler` so clients reconnecting past retention automatically receive `@resync` and re-subscribe cleanly.
- **Undo/Redo & remote conflict detection:** `createUndoHistory(client, { maxDepth, onConflict })` exposes reversible `insert`/`patch`/`delete`/`undo`/`redo` plus `trackEditing(table, key, baseRow, checkCurrentRow)`.
- **Effect Schema v4:** Raw callable Effect v4 `Schema.Struct(...)` schemas can be passed directly to `table(..., { schema })` / `tableFromDrizzle(..., { schema })` and validated synchronously on the client via `validateTableRow(table, candidate)` (emitting structured `ValidationIssue[]` on `IvmValidationError.issues`).

---

## 6. Testing (`@doeixd/uivm/testing`) & Observability

### Zero-Production-Cost Test Harness
```ts
import { createMemoryHarness, fixture, type ViewRow } from "@doeixd/uivm/testing";

const h = createMemoryHarness({
  views: [projectTodos],
  tables: [todos, comments],
  initialData: { todos: [{ id: "t1", projectId: "p1", title: "Test", done: false }] },
  localData: { route: [{ id: "active", projectId: "p1" }] },
  server: { session: { tenantId: "acme" } }, // optional extra ServerConfig
  client: { onEvent: (e) => events.push(e) }, // optional extra ClientConfig
});

const mounted = h.client.mount(projectTodos);
await h.flush(); // drains transport + settles optimistic txs

const typedRow: ViewRow<typeof projectTodos> = fixture(projectTodos, expectedRow);

await h.dispose(); // cleanly disposes client, server, and drains transport
```

### Multi-Client Network & Conflict Test Harness (`createMultiClientTestApp`)
```ts
import { createMultiClientTestApp } from "@doeixd/uivm/testing";

const app = createMultiClientTestApp({
  db,
  views: [projectIssuesView],
  commands,
  initialData: { issues: [{ id: "i1", projectId: "p1", title: "v1", version: 1 }] },
});
const alice = app.client("alice");
const bob = app.client("bob");

alice.network.delayMutations();        // hold outbound mutations in a FIFO gate
bob.network.disconnect();              // simulate offline tab (queues mutations)
alice.network.releaseMutations(1);     // step mutations deterministically
bob.network.reconnect();
await app.settle();                    // flush server + all connected clients
await app.dispose({ assertClean: true });
```

### Observability (`onEvent`, `subscribeEvents`, `inspect()`, `TraceEvent` v1)
- **Client:** Pass `onEvent: (event: ClientDevEvent) => void` to `createClient`, or attach dynamically via `client.subscribeEvents(listener)`. Event types include `"cut:mount"`, `"cut:dispose"`, `"cut:params"`, `"cut:frame"`, `"mutation:write"`, `"mutation:send"`, `"mutation:ack"`, `"action:send"`, `"action:ack"`, and `"session:reset"`. Pair with `createTraceRecorder(client)` / `explainClientState(...)` from `@doeixd/uivm/devtools` for bounded redacted `TraceEvent` v1 profiling and CLI `uivm profile --trace`.
- **Client snapshot:** `client.inspect()` returns `{ lastWatermark, status, activeCuts, derivedViews, pendingMutations, localTables, localTableDetails, preloadCount }`.
- **Server:** Pass `onEvent: (event: ServerDevEvent) => void` to `createServer`. Event types: `"cut:subscribe"`, `"cut:updateParams"`, `"cut:unsubscribe"`, `"frame:send"`, `"mutation"`.
- **Server snapshot:** `server.inspect()` returns `{ lsn, subscribeCount, frameCount, activeCuts, tables }`; `server.stats()` returns `{ subscribeCount, activeCuts, lsn, frameCount }`.
