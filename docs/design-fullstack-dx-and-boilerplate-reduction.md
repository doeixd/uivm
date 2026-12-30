# Design & Plan: Fullstack DX & End-User Boilerplate Reduction

> **Historical design document.** The examples, version numbers and constraints below describe the original design. For current behavior, use the [project README](../README.md), [agent skill](../skills/uivm/SKILL.md) and [public exports](../skills/uivm/references/api-reference.md).

**Status**: Implemented (v0.3.x — shipped across all 5 phases; see implementation notes below)  
**Target Release**: `@doeixd/uivm` v0.3.x  
**Goal**: Eliminate ~550–650 lines of repetitive server, router, SSR, Vite, schema, and persistence glue from a typical fullstack UIVM application (measured directly against `examples/fullstack-vite-plus`) while keeping every browser bundle tiny, every API strictly typed, and every runtime boundary (Node, Bun, Deno, Edge/Workers, Vite) clean and explicit.

> **Shipped API alignment notes:** This design document is preserved for historical context. Notable shipped refinements compared to early draft snippets below:
> - `createServer({ tables: db, ... })` accepts `db` directly (`db` stays browser-safe and exposes `db.createClient`, not `db.createServer`).
> - The shipped client SSR hydration helper is `hydrateFromWindow(client)` on `@doeixd/uivm/client` (not `readSsrPayload`).
> - Standalone Node static-asset + SSR server utilities live on `@doeixd/uivm/node` (`startNodeServer`, `createStaticHandler`) so `@doeixd/uivm/server` stays 100% Edge-safe.
> - Current agent reference files live under `skills/uivm/references/` (`architecture-and-protocol.md`, `queries-fragments-surfaces.md`, `dom-and-devtools.md`, `routing-bfcache-url.md`, `transports-security-persistence.md`).

---

## 1. Motivation & Empirical Audit (`examples/fullstack-vite-plus`)

The core reactive engine, IVM planner, router, progressive forms, actions, and SolidJS 2.0 DOM bindings are now cohesive. However, auditing our reference fullstack app (`examples/fullstack-vite-plus`) reveals that **the majority of non-UI code is still hand-written wiring** repeated across every real app:

| File | Current Lines | Boilerplate / Duplication Identified |
|---|---:|---|
| `src/db/sqlite.ts` | 331 | Hand-written `CREATE TABLE`, 3× `upsert*`, 3× `delete*`, `loadAll()`, row-mapping SQL — even though `src/db/schema.ts` already defines Drizzle `sqliteTable`s. |
| `src/server/runtime.ts` | 298 | Manual `/api/uivm/events`, `/api/uivm/control`, `/api/uivm/form/*`, `/api/uivm/ssr` URL routing, CORS headers, `OPTIONS`, and manual persistence wiring. |
| `src/shared/tables.ts` | 215 | Duplicates every column of `projects`, `issues`, `comments` in parallel Effect `Schema.Struct`s just to validate 1–2 fields; manually defines a `route` `localSingleton` that `defineView({ params })` now supersedes. |
| `vite.config.ts` | 158 | Copy-pasted SolidJS 2.0 `"browser"` conditions, `dedupe`, `optimizeDeps`, Node↔Web `Request`/`Response` bridge, dev middleware mounting, and `transformIndexHtml` SSR hook. |
| `src/server/ssr.ts` | 111 | Manual dummy no-op transport, `hydrateClient`, memory router, `<!--uivm-ssr-->` / `<!--uivm-ssr-html-->` slicing, `<script>` escaping, fragile `queueMicrotask(cleanup)`, and missing 302/404 `router.resolve()` handling. |
| `src/client/router.ts` | 109 | Re-declares the entire route tree from `src/shared/routes.ts` a **second** time just to attach `Surface` components. |
| `src/shared/routes.ts` | 82 | Declares routes once for SSR views + manual `toPulseRouteState` mapper. |
| `src/server/prod.ts` | 77 | Copy-pastes the Node `(IncomingMessage, ServerResponse) <-> Web Request/Response` streaming bridge a **second** time (already in `vite.config.ts`). |
| `src/shared/url.ts` | 30 | Declares the same route URL patterns a **third** time (`routeUrl`) for `parse`/`format`. |
| `src/client/App.ts` | 612 | Manual toast eviction loop, `toastSeq`, and `setTimeout` cleanup (~25 lines). |
| `IssuesPage.ts` / `IssueDetailPage.ts` / `SettingsPage.ts` | 1,248 | Repetitive default row field filling (`id`, `createdAt`, `status`, `priority`, `version`) duplicated between client `draft.insert` and server `createFormHandler`, plus verbose 5-line `h.when(() => Boolean(draft.fieldError(...)), ...)` blocks. |

### Target Reduction on `examples/fullstack-vite-plus`

| Area | Before | After (Target) | Saved |
|---|---:|---:|---:|
| `src/db/sqlite.ts` | 331 | ~75 (mostly seed data) | ~255 |
| `src/server/runtime.ts` | 298 | ~125 | ~173 |
| `vite.config.ts` | 158 | ~20 | ~138 |
| `src/server/ssr.ts` | 111 | ~25 (or folded into `runtime.ts`) | ~86 |
| `src/client/router.ts` | 109 | ~28 | ~81 |
| `src/shared/tables.ts` | 215 | ~130 | ~85 |
| `src/server/prod.ts` | 77 | ~30 | ~47 |
| `src/shared/url.ts` | 30 | 0 (deleted; `filtersUrl` kept or in `routes.ts`) | ~30 |
| `src/shared/routes.ts` | 82 | ~60 | ~22 |
| `src/client/App.ts` + Surfaces | — | Cleaner toasts, defaults, `h.show` | ~55 |
| **Total Glue Eliminated** | **~1,411** | **~493** | **~900+ lines** |

### Design Principles

1. **Web Standard First**: Every HTTP primitive operates on Web Standard `Request -> Response` and `ReadableStream<Uint8Array>` so it works identically on Cloudflare Workers, Deno, Bun, Hono, Next/SolidStart endpoints, and Node.js. Node adaptation is one composable wrapper (`toNodeHandler`).
2. **Strict Subpath Separation**: Server handlers, Node adapters, SQLite/Drizzle persistence, SSR orchestration, and the Vite plugin NEVER leak into `@doeixd/uivm/client`, `@doeixd/uivm/dom`, or `@doeixd/uivm/core`.
3. **Zero Runtime Bloat Dependencies**: No runtime dependency on `vite`, `drizzle-orm`, `node:http`, `node:sqlite`, or `jsdom`. All host integrations use minimal structural TypeScript interfaces.
4. **Single Source of Truth**: Route trees, row defaults, field validation rules, and HTTP route tables are declared **once** and reused across client UI, optimistic transactions, SSR, and progressive no-JS HTML forms.
5. **SolidJS 2.0 & Security Invariants**: No `createSignal`/`useValue`/`useStream`/`untrack` in apps; no `Errored` or reactive writes inside effect callbacks; strict SQL identifier whitelisting, body size limits, open-redirect sanitization, and XSS-safe template injection.

---

## 2. Pillar 1: Single-Definition Router — `routerDef.withSurfaces(...)`

**Package**: `@doeixd/uivm/router` (`packages/planner/src/router.ts`)

### Problem
Today, apps split route definitions to keep server bundles free of DOM `Surface` imports:
- `shared/routes.ts` defines routes with `views` for `routerDef.dehydrate()` / `resolve()`.
- `client/router.ts` duplicates every `defineRoute({ id, path, query, children })` to attach `surface`.
- `shared/url.ts` often adds a third `defineUrlState` copy just for URL formatting.

This creates drift risk (renaming a `:param` or adding a child route in one file silently breaks the other) and doubles boilerplate.

### Proposed API

Add `withSurfaces` directly to `RouterDefinition<Routes>`:

```ts
export type LazySurface<TProps = any> = () => Promise<
  Surface<any, any, TProps> | { readonly default: Surface<any, any, TProps> }
>;

export type RouteSurfaceBinding =
  | Surface<any, any, any>
  | LazySurface<any>
  | {
      readonly surface?: Surface<any, any, any> | LazySurface<any>;
      readonly errorSurface?: Surface<any, any, any>;
      readonly loader?: RouteDef["loader"];
    };

export interface WithSurfacesOverrides<Routes extends readonly RouteDef<any, any, any, any>[]>
  extends Partial<
    Pick<
      RouterConfig<Routes, any>,
      | "queryTables"
      | "cache"
      | "notFoundSurface"
      | "basePath"
      | "defaultParams"
      | "globalViews"
      | "fallbackId"
    >
  > {}

export interface RouterDefinition<Routes extends readonly RouteDef<any, any, any, any>[]> {
  // ...existing properties & methods...

  /**
   * Returns a new `RouterDefinition<Routes>` with `surface` / `errorSurface` /
   * `loader` attached to matching route IDs (compile-time checked against
   * `RouteIdOf<Routes>`), automatically recomputing `routerDef.views` to include
   * every attached surface's `requires.views` & `requires.values`!
   */
  withSurfaces(
    surfaces: Partial<Record<RouteIdOf<Routes>, RouteSurfaceBinding>>,
    overrides?: WithSurfacesOverrides<Routes>,
  ): RouterDefinition<Routes>;
}
```

### Semantics & Edge Cases
1. **Compile-time route ID checking**: Passing a typo like `{ isues: IssuesPage }` is a TypeScript error because keys are constrained to `RouteIdOf<Routes>`.
2. **Recursive immutable cloning**: Walks `config.routes` (and nested `children`), cloning each `RouteDef` node and merging `surface` / `errorSurface` / `loader` without mutating the base `pulseRouterDef`.
3. **Automatic `views` recomputation**: The returned `RouterDefinition` re-runs `defineRouter(...)` so `clientRouterDef.views` automatically collects every `surface.requires.views` and `surface.requires.values` — apps can pass `views: pulseClientRouterDef.views` to `db.createClient(...)` instead of hand-maintaining `allPulseViews`!
4. **Optional code-split lazy surfaces**:
   - If a route's `surface` is a function `() => Promise<Surface | { default: Surface }>`, `mountRouterOutlet` resolves it once and caches the resolved `Surface` by route ID.
   - While loading, renders `options.loadingFallback?.()` (or preserves the previous screen during `transitionHoldMs` so navigation feels instant!).
   - Calling `router.prefetch(id, ...)` / hovering a `routerLink` automatically invokes the lazy factory in parallel with view cut prefetching and route `loader()`s, so the JS chunk is already warm before click!
   - Guardrail: lazy resolution updates an internal router/outlet reactive slot via `scheduleBridgeWrite` (never writing directly inside an owned computation) and handles errors via the route's `errorSurface` / `errorFallback`.
5. **Eliminates `routeUrl` duplication**: `routerDef.match(pathname)` and `routerDef.href(id, params, query)` already perform bidirectional parsing/formatting with compile-time param checks, making a separate `routeUrl` in `shared/url.ts` redundant.

### Before vs. After (`examples/fullstack-vite-plus/src/client/router.ts`)
```ts
// Before: 109 lines re-declaring every nested route + path + query
// After: ~22 lines
export const pulseClientRouterDef = pulseRouterDef.withSurfaces(
  {
    overview: OverviewPage,
    project: ProjectLayout,
    projectIndex: IssuesPage,
    issues: IssuesPage,
    issueDetail: IssueDetailPage,
    settings: SettingsPage,
  },
  {
    queryTables: [filtersUrl],
    cache: { parkMs: 30_000, maxParked: 12, prefetchTtlMs: 8_000, restoreScroll: true },
  },
);
```

---

## 3. Pillar 2: Unified HTTP Handler & Node Adapter

**Package**: `@doeixd/uivm/server` (`packages/planner/src/http-handler.ts`, re-exported from `packages/planner/src/server-entry.ts` and `packages/uivm/src/server.ts`)

### Problem
Every fullstack app currently re-implements:
1. URL dispatching for `/api/uivm/events`, `/api/uivm/control`, `/api/uivm/form/*`, `/api/uivm/ssr`, and CORS `OPTIONS`.
2. A Node `(IncomingMessage, ServerResponse)` ↔ Web `Request`/`Response` streaming bridge (currently duplicated verbatim in `vite.config.ts` and `src/server/prod.ts`!).
3. Disconnect propagation (`req.on("close")` → `AbortController`) and streaming backpressure (`res.write` returning `false` → wait for `"drain"`).

### 3A. `createUivmHandler` (Web Standard `Request -> Response`) + `server.attachTransport`

To avoid chicken-and-egg wiring between `createSseTransportHandler()` and `createServer({ transport })`, `ServerConfig.transport` becomes **optional** and `IvmServer` gains `attachTransport(transport: Transport): () => void`. When `sse` is omitted (or passed as `SseTransportHandlerOptions`), `createUivmHandler` creates the SSE handler and attaches it to `server` automatically:

```ts
export interface UivmCustomRoute {
  readonly method?: string | readonly string[];
  readonly path: string | RegExp;
  readonly handle: (req: Request, ctx: { readonly server: IvmServer; readonly session: unknown }) => Response | Promise<Response>;
}

export interface UivmHandlerOptions {
  readonly server: IvmServer;
  /**
   * Optional existing `SseTransportHandler`, or `SseTransportHandlerOptions` to
   * auto-create and attach via `server.attachTransport(...)`. Defaults to `{}`.
   */
  readonly sse?: SseTransportHandler | SseTransportHandlerOptions;
  /** Base API prefix. Defaults to `"/api/uivm"`. */
  readonly basePath?: string;
  /** Optional router definition enabling `GET ${basePath}/ssr?path=...` JSON snapshots. */
  readonly router?: RouterDefinition<any>;
  /** Optional progressive form handler or inline `forms` map (auto-mounted at `${basePath}/form/*`). */
  readonly forms?: FormHandler | FormHandlerOptions["forms"];
  /** Optional SSR page responder (mounted for GET HTML requests when `ssr` is provided). */
  readonly ssr?: (req: Request, ctx: { readonly server: IvmServer; readonly session: unknown }) => Response | Promise<Response>;
  /** Session extractor shared across `/ssr`, `/form/*`, and custom `routes`. */
  readonly getSession?: (req: Request) => unknown | Promise<unknown>;
  /** Optional CORS configuration (`true` -> `"*"`, or explicit origin string). */
  readonly cors?: boolean | string;
  /** Optional small app-specific HTTP routes (e.g. `POST /api/pulse/role`). */
  readonly routes?: readonly UivmCustomRoute[];
}

export interface UivmHandler {
  readonly basePath: string;
  readonly server: IvmServer;
  readonly sse: SseTransportHandler;
  readonly forms?: FormHandler;
  /** Fast synchronous check whether this handler owns the request URL (ideal for Vite/Express `next()`). */
  matches(req: Request | { readonly url?: string; readonly method?: string }): boolean;
  /** Handles any matched Web Standard Request and returns a Response (or 404 if unmatched). */
  handle(req: Request): Promise<Response>;
  /** Handles a request, returning `null` if unmatched so middleware chains can fall through. */
  tryHandle(req: Request): Promise<Response | null>;
  /** Closes the SSE transport, detaches it from `server`, and cleans up timers/connections. */
  close(): void;
}

export function createUivmHandler(options: UivmHandlerOptions): UivmHandler;
```

That collapses typical server setup to:
```ts
const server = pulseDb.createServer({
  views: pulseRouterDef.views,
  persistence,
  initialData: persistence.loadInitial(),
});
const handler = createUivmHandler({ server, router: pulseRouterDef, forms, ssr });
```

> **Note on static file serving in `prod.ts`**: `@doeixd/uivm/server` deliberately avoids importing `node:fs` so it remains 100% Edge/Workers/Bun/Deno compatible. Production Node apps serve `dist/` static assets in ~20 lines of `node:fs` (or via their reverse proxy/CDN/Express/Hono) and delegate everything else to `toNodeHandler(handler)`.

#### Mounted Routes
Given `basePath = "/api/uivm"` (default):
- `OPTIONS ${basePath}/*`: `204 No Content` with CORS headers when `cors` is set.
- `GET ${basePath}/events`: delegates to `sse.GET(req)`.
- `POST ${basePath}/control`: delegates to `sse.POST(req)`.
- `POST ${basePath}/form/*`: delegates to `formHandler.handle(req)` (auto-created via `createFormHandler(server, { basePath: `${basePath}/form`, getSession, forms })` when a raw forms map is passed).
- `GET ${basePath}/ssr`: when `router` is configured, validates `?path=` via `safeRedirectUrl(rawPath, "/")` (rejecting open/protocol-relative paths), resolves `session = await getSession?.(req)`, and returns JSON `router.dehydrate(server, pathname, { session })` with `cache-control: no-store`.
- Custom `routes`: matched in order before `ssr`.
- Optional `ssr`: handles `GET` requests accepting `text/html` (ignoring static asset paths like `/assets/*`, `/@*`, or paths with file extensions unless opted in).

### 3B. `toNodeHandler` (Zero-Dependency Node Adapter)

```ts
export interface NodeIncomingMessageLike {
  readonly method?: string;
  readonly url?: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly socket?: { readonly encrypted?: boolean };
  on(event: string, listener: (...args: any[]) => void): any;
  off?(event: string, listener: (...args: any[]) => void): any;
  removeListener?(event: string, listener: (...args: any[]) => void): any;
}

export interface NodeServerResponseLike {
  statusCode: number;
  writableEnded?: boolean;
  destroyed?: boolean;
  setHeader(name: string, value: string | number | readonly string[]): any;
  writeHead?(statusCode: number, headers?: Record<string, any>): any;
  write(chunk: Uint8Array | string): boolean;
  end(chunk?: Uint8Array | string): any;
  once(event: string, listener: (...args: any[]) => void): any;
  on(event: string, listener: (...args: any[]) => void): any;
}

export interface ToNodeHandlerOptions {
  /** Max buffered request body bytes for non-streaming methods. Defaults to 2 MiB (2_097_152). */
  readonly maxBodyBytes?: number;
  /** Trust `x-forwarded-proto` / `x-forwarded-host` headers when constructing `Request.url`. Defaults to `false`. */
  readonly trustProxy?: boolean;
  /** Optional custom error reporter. */
  readonly onError?: (err: unknown, req: NodeIncomingMessageLike, res: NodeServerResponseLike) => void;
}

export type NodeMiddleware = (
  req: NodeIncomingMessageLike,
  res: NodeServerResponseLike,
  next?: (err?: unknown) => void,
) => void;

export function toNodeHandler(
  handler:
    | UivmHandler
    | ((req: Request) => Response | null | Promise<Response | null>),
  options?: ToNodeHandlerOptions,
): NodeMiddleware;
```

#### Key Implementation Details
- **Middleware fallthrough**: If passed a `UivmHandler` and `next` is provided, calls `handler.matches(req)` synchronously first — non-API requests (Vite HMR, JS modules, static assets) hit `next()` with zero `Request` allocation overhead!
- **Safe `Request` construction**:
  - Builds URL using `http://` or `https://` (`socket.encrypted` or `trustProxy` + `x-forwarded-proto`).
  - Buffers body chunks for `POST`/`PUT`/`PATCH`/`DELETE` up to `maxBodyBytes` (immediately replying `413 Payload Too Large` on overflow without exhausting memory).
  - Wires an `AbortController` to `req.on("aborted")` and `res.on("close")` (when `!res.writableEnded`) so SSE streams cancel promptly on client disconnect.
- **Correct Web `Response` streaming**:
  - Preserves multiple `Set-Cookie` headers via `headers.getSetCookie?.()`.
  - Flushes headers immediately (crucial for SSE `text/event-stream` so browsers fire `onopen` right away!).
  - Streams `response.body.getReader()` with proper backpressure (`if (!res.write(value)) await onceDrain(res)`) and calls `reader.cancel()` on disconnect.
- **Zero `node:http` import**: Structural interfaces keep `@doeixd/uivm/server` completely Edge-safe.

---

## 4. Pillar 3: One-Call SSR Renderer — `createSsrRenderer`

**Package**: `@doeixd/uivm/ssr` (`packages/dom/src/ssr-renderer.ts`, re-exported from `packages/dom/src/ssr.ts` and `packages/uivm/src/ssr.ts`)  
**Client Helper**: `readSsrPayload` in `@doeixd/uivm/client` (`packages/planner/src/hydrate.ts`)

### Problem
`examples/fullstack-vite-plus/src/server/ssr.ts` is 111 lines of delicate plumbing that every SSR app must get right:
- Constructing a no-op transport, `persist: false` client, `hydrateClient`, and memory router.
- Calling `router.resolve()` and handling `301/302/303/307/308` redirects and `404` status codes cleanly (currently omitted in the example!).
- Merging route-level `head` metadata (`router.resolve().head`) with component-level `useHead(...)` calls.
- Safely escaping serialized JSON for inline `<script>` tags (`<`, `\u2028`, `\u2029`) and avoiding `String.prototype.replace` `$&` / `$'` substitution bugs when splicing user HTML into a template.
- Cleaning up `ssrRouter` and `ssrClient` deterministically without leaking Solid owners or timers (avoiding `queueMicrotask(cleanup)` races during streaming).

### Proposed API (`@doeixd/uivm/ssr`)

```ts
export interface SsrTemplateMarkers {
  /** Marker replaced with rendered `<title>/<meta>/<link>` tags. Defaults to `"<!--uivm-ssr-head-->"`. */
  readonly head?: string;
  /** Marker replaced with rendered app HTML inside `<div id="app">`. Defaults to `"<!--uivm-ssr-html-->"`. */
  readonly html?: string;
  /** Marker replaced with `<script>window.__UIVM_SSR__=...</script>`. Defaults to `"<!--uivm-ssr-->"`. */
  readonly script?: string;
}

export interface CreateSsrRendererOptions<
  TClient extends IvmClient = IvmClient,
  TRouter extends IvmRouter<any> = IvmRouter<any>,
  TExtra = undefined,
> {
  /** Database handle (`defineDb(...)`) used to create isolated per-request SSR clients. */
  readonly db: { createClient(opts: any): TClient };
  /** Client-capable `RouterDefinition` (typically `sharedRouterDef.withSurfaces(...)`). */
  readonly router: RouterDefinition<any>;
  /** Renders the root DOM node (identical function passed to `hydrate("#app", ...)` on the browser). */
  readonly renderApp: (ctx: {
    readonly client: TClient;
    readonly router: TRouter;
    readonly extra: TExtra;
    readonly session: unknown;
    readonly url: string;
  }) => Node;
  /** Views registered on the SSR client. Defaults to `router.views`. */
  readonly views?: readonly ViewDef<any, any>[];
  /** Optional hook to seed local singletons/state on the SSR client before rendering (e.g. `client.db.runtime.set({ role })`). */
  readonly onClient?: (ctx: {
    readonly client: TClient;
    readonly router: TRouter;
    readonly extra: TExtra;
    readonly session: unknown;
    readonly match: RouteMatch<any>;
    readonly url: string;
  }) => void;
  /** Global window variable for hydration payload. Defaults to `"__UIVM_SSR__"`. */
  readonly globalKey?: string;
  /** Optional `data-theme` attribute for virtual SSR `documentElement`. */
  readonly theme?: string | ((ctx: { readonly extra: TExtra; readonly session: unknown }) => string | undefined);
  /** Custom HTML template comment markers. */
  readonly markers?: SsrTemplateMarkers;
}

export type SsrRenderResult<TExtra = undefined> =
  | {
      readonly kind: "redirect";
      readonly status: 301 | 302 | 303 | 307 | 308;
      readonly location: string;
    }
  | {
      readonly kind: "ok" | "notFound";
      readonly status: 200 | 404;
      readonly html: string;
      readonly head: HeadDescriptor;
      readonly headHtml: string;
      readonly snapshot: ConfirmedSnapshot;
      readonly scriptTag: string;
      readonly extra: TExtra;
    };

export interface SsrRenderer<TExtra = undefined> {
  /** Resolves guards/redirects, dehydrates cuts, renders HTML + `<head>`, and disposes cleanly. */
  render(
    server: IvmServer,
    urlOrPath: string,
    opts?: { readonly session?: unknown; readonly signal?: AbortSignal; readonly extra?: TExtra },
  ): Promise<SsrRenderResult<TExtra>>;

  /** Safely injects `{ headHtml, html, scriptTag }` into an HTML shell template. */
  injectTemplate(
    templateHtml: string,
    result: Extract<SsrRenderResult<TExtra>, { kind: "ok" | "notFound" }>,
  ): string;

  /**
   * Produces a full Web Standard `Response` (301/302 redirect, or 200/404 HTML —
   * buffered or streamed when `stream: true`) ready for `createUivmHandler({ ssr })` or any server!
   */
  toResponse(
    server: IvmServer,
    reqOrUrl: Request | string,
    templateHtml: string,
    opts?: {
      readonly session?: unknown;
      readonly extra?: TExtra;
      readonly stream?: boolean;
      readonly headers?: Record<string, string>;
    },
  ): Promise<Response>;
}

export function createSsrRenderer<
  TClient extends IvmClient = IvmClient,
  TRouter extends IvmRouter<any> = IvmRouter<any>,
  TExtra = undefined,
>(options: CreateSsrRendererOptions<TClient, TRouter, TExtra>): SsrRenderer<TExtra>;
```

### Safe Serialization & Template Injection Invariants
1. **XSS-safe inline script**:
   ```ts
   function serializeSsrScript(globalKey: string, payload: unknown): string {
     if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(globalKey)) {
       throw new TypeError(`Invalid SSR globalKey: ${globalKey}`);
     }
     const json = JSON.stringify(payload)
       .replace(/</g, "\\u003c")
       .replace(/>/g, "\\u003e")
       .replace(/&/g, "\\u0026")
       .replace(/\u2028/g, "\\u2028")
       .replace(/\u2029/g, "\\u2029");
     return `<script>window[${JSON.stringify(globalKey)}]=${json};</script>`;
   }
   ```
2. **Replacement-pattern-safe splicing**: Always use `template.replace(marker, () => replacement)` (never `template.replace(marker, replacement)`) so strings containing `$&`, `` $` ``, `$'`, or `$$` in user issue titles/comments never corrupt the HTML shell.
3. **Head merging order**: Merges `[resolved.head, componentUseHead]` via `mergeHeadDescriptors`, so a component's `useHead({ title: issue.title })` overrides the route's static/param `head` cleanly while preserving shared `<meta>`/`<link>` tags.
4. **Redirect safety**: `location` is passed through `safeRedirectUrl(resolved.location, "/")` before constructing the `301/302/...` `Response`.
5. **Deterministic streaming cleanup**: In `stream: true` mode, `cleanup()` runs inside the `ReadableStream` `start` `finally` block (and `cancel()` handler) — never via `queueMicrotask`!

### Companion Client Helper (`@doeixd/uivm/client`)
```ts
export interface SsrPayload<TExtra = undefined> {
  readonly snapshot: ConfirmedSnapshot;
  readonly extra?: TExtra;
}

/**
 * Reads (and optionally deletes) `window[globalKey]` written by `createSsrRenderer`,
 * calling `hydrateClient(client, payload.snapshot)` automatically when present.
 */
export function hydrateFromWindow<TExtra = undefined>(
  client: IvmClient,
  options?: { readonly globalKey?: string; readonly consume?: boolean },
): SsrPayload<TExtra> | undefined;
```
Eliminates manual `(window as { __UIVM_SSR__?: ... }).__UIVM_SSR__` boilerplate in `src/client/main.ts`.

### Note on Package Dependency Direction
`packages/dom` does NOT currently depend on `packages/planner` (keeping `@doeixd/uivm/dom` lean and decoupled). Therefore:
- Low-level DOM SSR (`renderToHtml`, `renderToHtmlWithHead`, `renderToHtmlStream`, `createSsrDocument`) stays in `packages/dom/src/ssr.ts`.
- `createSsrRenderer` lives in `packages/uivm/src/ssr.ts` (the umbrella package `@doeixd/uivm`, which already depends on BOTH `@doeixd/uivm-dom` and `@doeixd/uivm-planner`!).
- This preserves clean DAG package boundaries (`core` → `dom` & `planner` → `uivm`) with zero circular dependencies!

---

## 5. Pillar 4: First-Party Vite Plugin (`@doeixd/uivm/vite`)

**Package**: New subpath export `@doeixd/uivm/vite` (`packages/uivm/src/vite.ts`)  
**Browser bundle impact**: **0 bytes** (build/dev-time only; never imported by browser code).

### Problem
Every Vite + UIVM app currently has to know and manually configure:
1. `resolve.conditions: ["browser", "module", "import", "default"]` (required so SolidJS 2.0 `@solidjs/signals` / `solid-js` doesn't resolve the server build in browser dev/prod builds).
2. `resolve.dedupe: ["solid-js", "@solidjs/signals", "@tanstack/db", "effect"]` (prevents duplicate reactive graphs).
3. `devServer` middleware setup with `toNodeHandler`, `ssrLoadModule`, `transformIndexHtml` SSR rendering, and `httpServer.once("close")` teardown.

### Proposed API

```ts
export interface UivmVitePluginOptions {
  /**
   * Optional dev-server integration. Point `entry` at a server module exporting
   * either a `UivmHandler` (default/named export) or `{ handler, ssr?, getExtra? }`.
   */
  readonly devServer?: {
    /** Module path loaded via `viteServer.ssrLoadModule(entry)` (e.g. `"/src/server/dev-entry.ts"`). */
    readonly entry: string;
    /** Export name to read from `entry`. Defaults to `"default"`. */
    readonly exportName?: string;
    /** Enable live SSR HTML injection in `vite dev` via `transformIndexHtml`. Defaults to `true` when `ssr` is exported. */
    readonly ssr?: boolean;
  };
  /** Extra packages to append to `resolve.dedupe`. */
  readonly dedupe?: readonly string[];
  /** Disable SolidJS 2.0 browser condition auto-injection if using custom SSR-only Vite builds. */
  readonly browserConditions?: boolean;
}

/** Structural Vite plugin return type (zero runtime `vite` dependency). */
export function uivmVitePlugin(options?: UivmVitePluginOptions): any;
```

### Behavior
1. **`config(userConfig, env)`**:
   - Automatically adds `"browser"` to `resolve.conditions` for client builds (`!env.isSsrBuild` and `browserConditions !== false`).
   - Merges `["solid-js", "@solidjs/signals", "@tanstack/db", "effect", ...(options?.dedupe ?? [])]` into `resolve.dedupe`.
2. **`configureServer(server)`** (only when `options.devServer` is configured):
   - Lazily loads the user's `devServer.entry` via `server.ssrLoadModule(entry)` on first request (caching per dev server, invalidating cleanly on HMR if desired or keeping singleton DB alive across client HMR).
   - Mounts `toNodeHandler(loaded.handler)` onto `server.middlewares`.
   - Registers `server.httpServer?.once("close", () => loaded.handler.close())`.
3. **`transformIndexHtml(html, ctx)`** (when `devServer.ssr !== false` and `loaded.ssr` is provided):
   - Runs `await loaded.ssr.render(loaded.handler.server, ctx.originalUrl ?? "/", { session, extra })`.
   - On `ok` / `notFound`, splices `headHtml`, `html`, and `scriptTag` into `index.html` via `loaded.ssr.injectTemplate`.
   - On error, logs clearly and falls back to client-only HTML so dev mode stays productive.

### Before vs. After (`examples/fullstack-vite-plus/vite.config.ts`)
```ts
// Before: 158 lines
// After: ~16 lines!
import { defineConfig } from "vite-plus";
import { uivmVitePlugin } from "@doeixd/uivm/vite";

export default defineConfig({
  plugins: [
    uivmVitePlugin({
      devServer: { entry: "/src/server/dev-entry.ts" },
    }),
  ],
  server: { port: 4174, strictPort: true },
  build: { target: "es2022" },
});
```

---

## 6. Pillar 5: Schema, Row Defaults & Zero-Boilerplate SQLite Persistence

### 6A. Declarative Row Defaults — `table({ defaults })`

**Package**: `@doeixd/uivm/client` & `@doeixd/uivm/server` (`packages/planner/src/query.ts`, `client.ts`, `db.ts`, `draft.ts`, `form.ts`)

#### Problem
Every surface (`IssuesPage`, `IssueDetailPage`) and every server form (`createFormHandler`) currently has to repeat default field assembly (`status: "backlog"`, `priority: "medium"`, `assignee: "Unassigned"`, `createdAt: Date.now()`, `version: 1`, `id: createId("iss")`).

#### Proposed API
Extend `TableOptions<Row, InputRow>` with:
```ts
export interface TableOptions<Row extends object, InputRow extends object = Row> {
  // ...existing options...
  /**
   * Default field values applied on `insert` / `upsert` / `draft.insert` /
   * `createFormHandler` before validation. Pass a factory function for dynamic
   * values like `Date.now()` or generated IDs.
   */
  readonly defaults?: Partial<Row> | (() => Partial<Row>);
}
```

#### Shared Helper (`applyTableDefaults`)
```ts
export function applyTableDefaults<Row extends object>(
  tbl: Table<Row, any, any>,
  partial: Record<string, unknown>,
): Record<string, unknown>
```
Precedence order (explicit and predictable):
1. Evaluate `defaults` (`typeof defaults === "function" ? defaults() : defaults`), ignoring prototype-pollution keys (`__proto__`, `constructor`, `prototype`).
2. Overlay all defined (non-`undefined`) caller properties from `partial`.
3. If `meta.keyColumn` is missing/empty and `meta.defaultId` is set, fill `meta.defaultId()`.
4. If `meta.versionColumn` is `undefined`, fill `1`.

#### Where `applyTableDefaults` Runs
1. `client.tx.insert(tbl, row)` & `client.tx.upsert(tbl, row)` & `client.tx.batch(...)`
2. `client.db.<table>.insert(row)` & `txState.insert(tbl, row)` & `draft.insert(tbl, extra?)`
3. `server.insert(tbl, row)` (only filling missing fields so authoritative writes stay deterministic)
4. `createFormHandler` (no-JS HTML `<form method="post">` automatically inherits the exact same defaults as the live JS client — zero duplicate `parse` glue just to set `createdAt`, `status`, `assignee`!)

#### TypeScript Ergonomics
Add a lightweight defaulted-keys type parameter `TDefaults extends Partial<Row> = {}` (or infer from `defaults`) so `InsertRowOf<T>` makes keys returned by `defaults` (as well as `defaultId` and `versionColumn`) **optional** in `client.tx.insert` / `client.db.issues.insert`:
```ts
// `id`, `status`, `priority`, `assignee`, `createdAt`, `version` are all optional!
client.db.issues.insert({ projectId, key: "CORE-10", title: "Ship v0.3", description: "" });
```
*(Backward compatible: callers passing full `Row` objects continue to typecheck with zero changes.)*

---

### 6B. Lightweight Per-Field `rules` on `table(...)` & `tableFromDrizzle(...)`

**Package**: `@doeixd/uivm/client`, `@doeixd/uivm/server`, `@doeixd/uivm/drizzle` (`packages/planner/src/query.ts`)

#### Problem
In `examples/fullstack-vite-plus/src/shared/tables.ts`, `projectsTable`, `issuesTable`, and `commentsTable` already exist in Drizzle (`src/db/schema.ts`), yet the user writes 100+ lines of `Schema.Struct({ id: ..., projectId: ..., key: ..., title: ..., description: ..., status: ..., priority: ..., assignee: ..., createdAt: ..., version: ... })` solely to validate 1–2 fields (`title`, `body`, `name`).

#### Proposed API
Add optional `rules` to `TableOptions<Row, InputRow>` (automatically inherited by `tableFromDrizzle`!):

```ts
export type FieldRule<V, Row extends object = any> = (
  value: V,
  row: Readonly<Row>,
) => true | void | string;

export type TableFieldRules<Row extends object> = {
  readonly [K in keyof Row]?: FieldRule<Row[K], Row>;
};

export interface TableOptions<Row extends object, InputRow extends object = Row> {
  // ...existing options...
  /**
   * Optional per-field sync validation rules. Return `true`/`undefined` when valid,
   * or a non-empty error string. Automatically emits structured `ValidationIssue[]`
   * with `path: [fieldName]` for `draft.error(field)` and `createFormHandler`!
   */
  readonly rules?: TableFieldRules<Row>;
}
```

#### Example (replaces 45 lines of parallel `Schema.Struct` with 8 lines!)
```ts
export const issues = tableFromDrizzle(issuesTable, {
  defaultId: () => createId("iss"),
  versionColumn: "version",
  defaults: () => ({
    description: "",
    status: "backlog",
    priority: "medium",
    assignee: "Unassigned",
    createdAt: Date.now(),
  }),
  rules: {
    title: (v) => (v.trim().length > 0 && v.length <= 140) || "Title must be 1–140 characters",
    projectId: (v) => v.trim().length > 0 || "Project is required",
    key: (v) => v.trim().length > 0 || "Issue key is required",
  },
});
```

#### Composition Order in `validateTableRow`
1. If `meta.schema` is set: run Standard Schema v1 validation first (coercion/parsing).
2. If `meta.rules` is set: evaluate each rule in declaration order; collect every string return value as `{ path: [fieldName], message }`.
3. If `meta.validate` is set: run row-level cross-field validation.
All collected issues merge into a single `IvmValidationError` with structured `issues` so `draft.error("title")` and HTTP 400 form responses work identically whether the user chose `schema`, `rules`, `validate`, or a combination!

---

### 6C. Zero-Boilerplate SQLite Persistence — `createSqlitePersistence`

**Package**: `@doeixd/uivm/drizzle` (`packages/planner/src/drizzle.ts`)

#### Problem
`@doeixd/uivm/drizzle` already ships `createDrizzlePersistence(db, bindings, { eq, inArray, and })` for full Drizzle ORM clients. However, apps using Node 22's built-in zero-dependency `node:sqlite` (`DatabaseSync`), `better-sqlite3`, or `bun:sqlite` directly (like `examples/fullstack-vite-plus/src/db/sqlite.ts` — **331 lines**) still write repetitive `CREATE TABLE`, `INSERT ... ON CONFLICT DO UPDATE`, `DELETE`, `SELECT`, and transaction boilerplate for every table.

#### Proposed API
```ts
export interface SqliteStatementLike {
  run(...params: any[]): unknown;
  all(...params: any[]): Record<string, unknown>[];
  get?(...params: any[]): Record<string, unknown> | undefined;
}

/** Structural interface satisfied by `node:sqlite` (`DatabaseSync`), `better-sqlite3`, and `bun:sqlite`. */
export interface SqliteSyncLike {
  exec(sql: string): unknown;
  prepare(sql: string): SqliteStatementLike;
}

export interface SqliteColumnSpec {
  /** JS property name on the UIVM row. */
  readonly prop: string;
  /** SQLite column name (defaults to `prop`). */
  readonly name?: string;
  /** SQLite affinity type (`TEXT`, `INTEGER`, `REAL`, `BLOB`). */
  readonly sqlType?: "TEXT" | "INTEGER" | "REAL" | "BLOB";
  readonly primary?: boolean;
  readonly notNull?: boolean;
  readonly isBoolean?: boolean;
  readonly isJson?: boolean;
}

export interface SqliteTableBinding<Row extends Record<string, unknown> = Record<string, unknown>> {
  /** Drizzle `sqliteTable(...)` object OR explicit `{ tableName, columns }` spec. */
  readonly table: Record<string, any>;
  readonly keyColumn?: string;
  readonly toDbRow?: (row: Row) => Record<string, unknown>;
  readonly fromDbRow?: (dbRow: Record<string, unknown>) => Row;
}

export interface CreateSqlitePersistenceOptions {
  /**
   * When `true`, executes `CREATE TABLE IF NOT EXISTS ...` for all bound tables
   * immediately using column metadata inferred from Drizzle `sqliteTable` objects.
   * Defaults to `false` (call `persistence.ensureTables()` explicitly or use migrations).
   */
  readonly autoMigrate?: boolean;
  /** Enable `PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;` on init. Defaults to `false`. */
  readonly wal?: boolean;
}

export interface SqlitePersistenceAdapter extends ServerPersistenceAdapter {
  /** Synchronous initial hydration (no `await` needed for `node:sqlite`, `better-sqlite3`, or `bun:sqlite`). */
  loadInitial(): Record<string, readonly Record<string, unknown>[]>;
  /** Runs `CREATE TABLE IF NOT EXISTS` for every bound table. */
  ensureTables(): void;
  /** Inserts seed rows using `INSERT OR IGNORE` only when a table is empty. */
  seedIfEmpty(
    data: Readonly<Record<string, readonly Record<string, unknown>[]>>,
  ): boolean;
}

export function createSqlitePersistence(
  db: SqliteSyncLike,
  bindings: Readonly<Record<string, SqliteTableBinding<any> | Record<string, any>>>,
  options?: CreateSqlitePersistenceOptions,
): SqlitePersistenceAdapter;
```

#### How Structural Drizzle Column Introspection Works (Zero `drizzle-orm` Runtime Import)
Drizzle `sqliteTable(...)` objects expose every column as an enumerable property with stable structural metadata:
- `col.name`: SQL column name (e.g. `"project_id"` or `"projectId"`)
- `col.primary`: `boolean`
- `col.notNull`: `boolean`
- `col.dataType`: `"string" | "number" | "boolean" | "json" | "buffer"`
- `col.columnType` / `col.getSQLType?.()`: e.g. `"text"`, `"integer"`, `"real"`
- Table SQL name: `tbl[Symbol.for("drizzle:Name")]` / `tbl["_"]?.name`

Using these structural fields:
1. **Strict SQL identifier safety**: Every table name and column name is validated against `/^[A-Za-z_][A-Za-z0-9_]*$/` and double-quoted (`"table_name"`) before building any SQL statement. Non-matching identifiers throw a `TypeError` immediately.
2. **Parameterized prepared statements**: Cached per table (`upsertStmt`, `deleteStmt`, `selectAllStmt`) using `?` positional placeholders (100% immune to SQL injection).
3. **Automatic `boolean`/`json` round-tripping**: Boolean columns convert `true/false ↔ 1/0`; JSON columns convert `JSON.stringify/JSON.parse` transparently when `dataType === "boolean"` or `"json"`, with `toDbRow`/`fromDbRow` still available as overrides.
4. **Transactional `tx.batch`**: Multi-op `persist(ops)` wraps in `BEGIN IMMEDIATE` / `COMMIT` with `ROLLBACK` on error, so `IvmServer`'s rollback semantics stay 100% atomic!
5. **`loadSubset` support**: Implements parameterized `WHERE "col" = ?` and `WHERE "col" IN (?, ?)` + `LIMIT ?` for lazy cut loading.

---

## 7. Pillar 6: Local Table Lifecycle & Surface Polish

### 7A. Bounded & Self-Expiring Local Tables — `localTable({ maxRows, ttlMs })`

**Package**: `@doeixd/uivm/client` (`packages/planner/src/query.ts`, `packages/planner/src/client.ts`)

#### Problem
Ephemeral UI collections (toasts, notifications, recent searches, undo banners) always repeat the same manual eviction + timer tracking + cleanup code (e.g., `notify()` in `examples/fullstack-vite-plus/src/client/App.ts`).

#### Proposed API
Extend `LocalTableOptions<Row, InputRow>`:
```ts
export interface LocalTableOptions<Row extends object, InputRow extends object = Row>
  extends TableOptions<Row, InputRow> {
  readonly persist?: boolean | string;
  readonly broadcast?: boolean;
  /**
   * Maximum number of rows retained in this local table (FIFO eviction of the
   * oldest inserted keys when exceeded). Must be >= 1.
   */
  readonly maxRows?: number;
  /**
   * Optional auto-expiration in milliseconds for each inserted/updated row.
   * Accepts a fixed duration or a function of the row (e.g. `(t) => t.kind === "error" ? 5000 : 3200`).
   * Timers use `.unref?.()` and are automatically cleared on manual delete, `resetSession()`, or `client.dispose()`.
   */
  readonly ttlMs?: number | ((row: Readonly<Row>) => number | undefined);
}
```

#### Before vs. After (Toasts in `examples/fullstack-vite-plus`)
```ts
// shared/tables.ts — declare once
export const toasts = localTable<ToastRow>("toasts", {
  defaultId: () => createId("toast"),
  defaults: () => ({ seq: ++toastSeq }),
  maxRows: 3,
  ttlMs: (row) => (row.kind === "error" ? 5000 : 3200),
});

// client/App.ts — 1 line instead of 15!
const notify = (kind: ToastRow["kind"], message: string) => {
  client.db.toasts.insert({ kind, message });
};
```

#### Lifecycle & Reactivity Safety
- Expiration timer callbacks delete via `client.tx.delete(tbl, key)` outside any reactive computation (macrotask `setTimeout`), guarded by a `disposed` flag so timers firing after `client.dispose()` are a no-op.
- Updating an existing row cancels its previous TTL timer and schedules a fresh one; deleting a row cancels its timer immediately.
- `client.resetSession({ clearLocal: true })` and `client.dispose()` clear all active TTL timers for every local table.
- `maxRows` maintains insertion order in a `Set<string>` per local collection; on insert when `order.size > maxRows`, evicts oldest keys synchronously before emitting so subscribers never observe `length > maxRows`.

---

### 7B. Concise Narrowed Conditional Rendering — `h.show(when, render, fallback?)`

**Package**: `@doeixd/uivm/dom` (`packages/dom/src/index.ts`)

#### Problem
Field errors and optional badges currently require verbose double-reads:
```ts
h.when(
  () => Boolean(draft.error("title")),
  () => h.div([h.Class("field-error"), h.Role("alert")], [h.text(() => draft.error("title") ?? "")]),
)
```

#### Proposed API
```ts
h.show<T>(
  when: () => T | null | undefined | false | "",
  render: (value: () => NonNullable<T>) => DomChild,
  fallback?: () => DomChild,
): Comment;
```
- Mounts `render(accessor)` when `when()` is truthy; updates `accessor()` reactively WITHOUT tearing down and recreating the DOM subtree when `when()` transitions from one truthy value to another (e.g. validation message changing from `"Title required"` to `"Title too long"` keeps the same `<div>` DOM node!).
- Unmounts cleanly (and mounts `fallback?.()` if provided) when `when()` becomes falsy (`false | null | undefined | ""`).
- Works identically under `renderToHtml` SSR and `hydrate()`.
- Uses internal bridge signals with `{ ownedWrite: true }` + `scheduleBridgeWrite` (zero SolidJS 2.0 `REACTIVE_WRITE_IN_OWNED_SCOPE` or `PRIMITIVE_IN_EFFECT_CALLBACK` warnings!).

#### Ergonomics Win
```ts
// 1 line instead of 4!
h.show(() => draft.error("title"), (msg) => h.div([h.Class("field-error"), h.Role("alert")], [h.text(msg)]))
```

---

### 7C. Migrate `examples/fullstack-vite-plus` onto `defineView({ params })`

In `examples/fullstack-vite-plus`:
- Delete `route` `localSingleton`, `RouteState`, `toPulseRouteState`, and `routeUrl`.
- Define `activeProjectView`, `projectIssuesView`, and `issueDetailView` using `params: { projectId: param.string("p-core") }` / `params: { issueId: param.string("") }` (`t.$params`).
- Bind `router.params()` automatically (no manual `routeTable` mapping!).

---

## 8. Security, SSR, SolidJS 2.0 & Bundle-Size Analysis

### Subpath Placement & Bundle Budget Impact

| Feature | Package / Subpath | Browser Bundle Impact | Current / Budget | Projected |
|---|---|---|---:|---:|
| `defaults`, `rules`, `maxRows`, `ttlMs`, `hydrateFromWindow` | `@doeixd/uivm/client` | Included only if used (tree-shaken) | 18.53 / 24.0 KB gz | ~19.1 KB gz |
| `routerDef.withSurfaces` + lazy surface | `@doeixd/uivm/router` | Small helper in `router.ts` | 8.49 / 10.0 KB gz | ~8.9 KB gz |
| `h.show` | `@doeixd/uivm/dom` | Tiny helper on `h` | 12.34 / 15.0 KB gz | ~12.5 KB gz |
| `createUivmHandler`, `toNodeHandler` | `@doeixd/uivm/server` | **0 bytes** in browser | Server-only | Server-only |
| `createSqlitePersistence` | `@doeixd/uivm/drizzle` | **0 bytes** in browser | Server-only | Server-only |
| `createSsrRenderer` | `@doeixd/uivm/ssr` | **0 bytes** in browser | 11.06 / 12.0 KB gz* | ~11.8 KB gz* |
| `uivmVitePlugin` | `@doeixd/uivm/vite` | **0 bytes** in browser/server | Dev/build-only | Dev/build-only |

> *Note on `@doeixd/uivm/ssr` budget*: `packages/uivm/src/ssr.ts` is server-only (not shipped to browsers). Currently `scripts/bundle-size.mjs` checks `ssr` at 12 KB gz (`11.06 KB`). Because `createSsrRenderer` imports `hydrateClient` & `createMemoryUrlAdapter` from `@doeixd/uivm-planner`, we will keep `createSsrRenderer` tree-shakeable (zero side effects) and either measure low-level `@doeixd/uivm-dom/ssr` separately or raise the server-only `ssr` budget ceiling cleanly if the full barrel includes planner hydration helpers, while keeping all 7 browser budgets untouched and strictly enforced.

### Security & Reliability Guardrails Checklist
1. **SQL Injection (`createSqlitePersistence`)**: Strict identifier regex `/^[A-Za-z_][A-Za-z0-9_]*$/` + double-quoted identifiers + 100% `?` bound parameters for all values (including `loadSubset` `IN (?, ?)` and `LIMIT ?`).
2. **Prototype Pollution (`applyTableDefaults`, `createUivmHandler`, `createSqlitePersistence`)**: Strip `__proto__`, `constructor`, `prototype` keys before merging defaults or DB rows.
3. **XSS & Template Corruption (`createSsrRenderer`)**: Escape `<`, `>`, `&`, `\u2028`, `\u2029` in inline `<script>` JSON; validate `globalKey` as a safe JS identifier; always pass a function replacer `() => val` to `String.prototype.replace`.
4. **Open Redirect (`createSsrRenderer`, `createUivmHandler`)**: Sanitize `resolved.location` and `/api/uivm/ssr?path=` through `safeRedirectUrl`.
5. **DoS / Memory Safety (`toNodeHandler`)**: Enforce `maxBodyBytes` (default 2 MiB) returning `413 Payload Too Large`; propagate `AbortController` on `req`/`res` close; honor stream backpressure (`drain`) and cancel readers on disconnect.
6. **SolidJS 2.0 Guardrails (`h.show`, lazy surfaces)**: Zero `Errored` inside effect callbacks; zero signal writes inside owned computations (use `{ ownedWrite: true }` + `scheduleBridgeWrite`); zero `createSignal`/`useValue`/`useStream`/`untrack` in examples.

---

## 9. Phased Implementation Plan & Verification Criteria

Each phase is self-contained, can be developed and tested in parallel where independent, and **MUST** update both `README.md` and `skills/uivm/*` (`SKILL.md` + relevant `references/*.md`) before being marked complete.

### Phase 1: Schema Defaults, Field Rules, Local Lifecycle & `h.show`
*(Client/Core/DOM ergonomics — independent of Server/Vite)*
- **Files**:
  - `packages/planner/src/query.ts`: Add `defaults`, `rules`, `applyTableDefaults`, `maxRows`, `ttlMs` to `TableOptions` / `LocalTableOptions` / `TableMeta` and `validateTableRow`.
  - `packages/planner/src/client.ts` & `packages/planner/src/db.ts` & `packages/planner/src/draft.ts` & `packages/planner/src/form.ts` & `packages/planner/src/server.ts`: Apply `applyTableDefaults` consistently on inserts/upserts/forms; enforce `maxRows` (FIFO) and `ttlMs` (`.unref?.()` timers, cleaned up on delete/`resetSession`/`dispose`) on local collections.
  - `packages/planner/src/hydrate.ts`: Export `hydrateFromWindow`.
  - `packages/dom/src/index.ts`: Add `h.show(when, render, fallback?)` (DOM + SSR compatible, preserves subtree across truthy updates).
- **Tests**:
  - Unit tests covering `defaults` (static & factory, precedence, prototype-pollution safety, `draft.insert`, `createFormHandler`), `rules` (field-level `ValidationIssue.path`, composition with `schema`/`validate`), `maxRows` FIFO eviction, `ttlMs` auto-expiry + timer reset on update + cleanup on `dispose()`/`resetSession()`, `hydrateFromWindow`, and `h.show` DOM + SSR reactivity without Solid warnings.
- **Docs & Skill Parity**:
  - Update `README.md` and `skills/uivm/SKILL.md` + `skills/uivm/references/dom-and-ssr.md` + `skills/uivm/references/client-and-forms.md` (or exact reference files in `skills/uivm/references/`).

### Phase 2: Single-Definition Router (`routerDef.withSurfaces` & Lazy Surfaces)
*(Independent of Phase 3 & 4)*
- **Files**:
  - `packages/planner/src/router.ts`: Implement `withSurfaces(surfaces, overrides?)` on `RouterDefinition` (compile-time `RouteIdOf<Routes>` keys, recursive route cloning, `views` recomputation, lazy surface type support, prefetch pre-warming of lazy chunks).
  - `packages/dom/src/router-dom.ts`: Support lazy `() => Promise<Surface | { default: Surface }>` in `mountRouterOutlet` with `transitionHoldMs` / `loadingFallback` / `errorSurface` integration and SolidJS 2.0-safe updates.
- **Tests**:
  - Type-level + runtime tests for `withSurfaces` (nested layouts, `views` recomputation, `dehydrate`/`resolve`, invalid route ID compile error via `@ts-expect-error`, lazy surface resolution + caching + prefetch + error boundary handling).
- **Docs & Skill Parity**:
  - Update `README.md` and `skills/uivm/SKILL.md` + router reference doc.

### Phase 3: Unified HTTP Handler, Node Adapter & One-Call SSR Renderer
*(Builds on existing `createSseTransportHandler`, `createFormHandler`, `router.resolve`, `renderToHtmlWithHead`)*
- **Files**:
  - `packages/planner/src/server.ts`: Make `ServerConfig.transport` optional and add `server.attachTransport(transport: Transport): () => void` so `createUivmHandler` can auto-create and attach SSE without manual transport plumbing.
  - `packages/planner/src/http-handler.ts`: Implement `createUivmHandler` and `toNodeHandler`; export from `packages/planner/src/server-entry.ts` and `packages/uivm/src/server.ts`.
  - `packages/uivm/src/ssr.ts`: Implement `createSsrRenderer` (`render`, `injectTemplate`, `toResponse` buffered + streamed, `safeRedirectUrl`, XSS-safe script serialization, deterministic cleanup).
- **Tests**:
  - Integration tests for `createUivmHandler` (`/events`, `/control`, `/form/*`, `/ssr`, `OPTIONS` CORS, custom routes, `matches`/`tryHandle`, `close()`).
  - Real `node:http` integration tests for `toNodeHandler` (SSE streaming + client abort cancellation, POST control, `413` `maxBodyBytes`, multi-`Set-Cookie`, middleware `next()` fallthrough).
  - Tests for `createSsrRenderer` (200 HTML + merged route & `useHead` tags, 302 redirect from `beforeEnter`, 404 from `notFound()`/`notFoundSurface`, XSS payload escaping including `</script>` & `$&`, streaming cleanup with zero leaked clients).
- **Docs & Skill Parity**:
  - Update `README.md` and `skills/uivm/SKILL.md` + server/SSR reference docs.

### Phase 4: First-Party Vite Plugin & Zero-Boilerplate SQLite Persistence
*(Independent of each other; Vite plugin uses `toNodeHandler` from Phase 3)*
- **Files**:
  - `packages/uivm/src/vite.ts`: Implement `uivmVitePlugin`; add `"./vite"` subpath export to `packages/uivm/package.json` and `packages/uivm/tsup.config.ts` (or build config).
  - `packages/planner/src/drizzle.ts`: Implement `createSqlitePersistence` (`ensureTables`, `seedIfEmpty`, transactional `persist`, `loadInitial`, `loadSubset`, boolean/json auto-conversion, strict SQL identifier validation).
- **Tests**:
  - Unit tests for `uivmVitePlugin` (`config()` browser conditions & dedupe merging, `configureServer` middleware + close hook, `transformIndexHtml` SSR injection & graceful fallback).
  - Real `node:sqlite` (`DatabaseSync`) tests for `createSqlitePersistence` using Drizzle `sqliteTable` schemas: `ensureTables()`, `seedIfEmpty()`, single insert/update/delete, atomic multi-op `tx.batch` rollback on constraint failure, `loadInitial()`, `loadSubset()`, boolean/json round-tripping, and SQL identifier injection rejection.
- **Docs & Skill Parity**:
  - Update `README.md` and `skills/uivm/SKILL.md` + Drizzle/deployment reference docs.

### Phase 5: Refactor `examples/fullstack-vite-plus` & Full Verification
- **Refactor `examples/fullstack-vite-plus`**:
  1. `src/db/sqlite.ts` → powered by `createSqlitePersistence` (~331 → ~75 lines).
  2. `src/shared/tables.ts` → `tableFromDrizzle` with `defaults`, `rules`, `localTable({ maxRows, ttlMs })`; delete manual `route` singleton & redundant `Schema.Struct` boilerplate.
  3. `src/shared/views.ts` → `defineView({ params })` (`t.$params`) instead of joining `route`.
  4. `src/shared/routes.ts` & `src/client/router.ts` → single route definition + `pulseRouterDef.withSurfaces(...)`; delete `src/shared/url.ts`.
  5. `src/server/runtime.ts`, `src/server/ssr.ts`, `src/server/prod.ts`, `vite.config.ts` → powered by `createUivmHandler`, `createSsrRenderer`, `toNodeHandler`, and `uivmVitePlugin`.
  6. `src/client/App.ts`, `main.ts`, `IssuesPage.ts`, `IssueDetailPage.ts`, `SettingsPage.ts` → use `hydrateFromWindow`, 1-line `toasts.insert`, table `defaults`, and `h.show`.
- **Mandatory Final Verification Gate**:
  1. `npm run check` — 100% tests passing, 0 TypeScript errors, 0 SolidJS 2.0 dev warnings.
  2. `npm run size` — all bundle budgets passing with zero browser bloat.
  3. Build & smoke-test all 5 examples (`fullstack-vite-plus`, `browser-demo`, `solid-router-starter`, `realtime-board`, `vite-ssr-todo`) including live `node:sqlite` + SSR + progressive form POST + SSE sync.
  4. Verify zero `createSignal`, `useValue`, `useStream`, or `untrack` across all examples.
  5. Audit `README.md` and `skills/uivm/*` for 100% API and example parity.
  6. Report exact before/after line-count diff on `examples/fullstack-vite-plus`.
