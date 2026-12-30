---
name: uivm
description: Build, query, render, route, optimize, analyze, secure, and debug full-stack reactive apps with `@doeixd/uivm` (UI View Maintenance) — the unified single-graph Incremental View Maintenance runtime built on TanStack DB, Effect (`AsyncResult` + `Schema`), and SolidJS 2.0. Use whenever working with `@doeixd/uivm` or its 17 subpaths (`/core`, `/client`, `/server`, `/node`, `/dom`, `/solid`, `/solid-router`, `/router`, `/ssr`, `/vite`, `/compiler`, `/solid-compiler`, `/devtools`, `/testing`, `/drizzle`, `/rpc`), declaring `defineDb`/`createDb` (`server`/`local`/`singleton`/`persistent`/`retainLast`/`expireAfter`, `db.relations`/`db.q`/`db.projection`/`relCount`/`mask`/`client.a`, `.actions`/`.withActions`), `createCursorWindow`, `client.pending`/`client.submissions`, native TanStack DB `Collection`/`collectionOptions`/`DbClient`, `table`/`localTable`/`localSingleton`, unified `view()`, `View.make`, `defineView`, `defineDerivedView`/`defineDerivedValue`, `defineAction`/`Action.make`, `fragment`/`Fragment.make`, `defineSurface`/`Surface.make`/`Surface.Class`, `client.mount(view, { params })`, priority-aware `client.preload` scheduler (`scheduledWindowsV1`, foreground promotion, `ServerConfig.scheduler`), optimistic `tx.batch`/`patch`/`upsert`, `mounted.loadMore`, `client.park` BFCache, `client.presence`, `createUndoHistory`, `defineUrlState`/`urlParam`, `createBrowserClient`, props-object & descriptor SolidJS 2.0 `h`, Template Engine v2 (`Template.make`/`h.template`/`createTemplate`, `<template>.innerHTML` hoisting, walker, delegated events, SSR fast-path, hydration adoption), `Component.make`/`Component.Class`/`defineComponent`, `withDevtools`, `row()`, `h.formFor`/`h.filterBar`/`createAsyncView`, router-free Solid 2 JSX `@doeixd/uivm/solid` (`UivmProvider`, `useClient`, `useView`, `adaptMountedView`, `useSurface`, `createSolidForm`), custom Solid 2 compiler frontend `@doeixd/uivm/solid-compiler` (`compileSolidModule`, `compileSolidApp`, `UIVM401`–`UIVM403`), single-definition `defineRouter` + `routerDef.withSurfaces`, progressive `routerOutlet` `transition` policy (`createTransitionCoordinator`, `createManagedSkeleton`, `outlet.transition()`, route `.prefetch()`), unified `route()`/`routeFragment`/`defineContractRouter`, `@solidjs/router` 2.x `createSolidRouterBridge`, `createUivmHandler`, `toNodeHandler`, `startNodeServer`, `createSsrRenderer`, `uivmVitePlugin` (`solid: "standalone" | "integrated" | "uivm"`, `optimizer: true`, `aotTemplates: true`, `createDevRuntimeManager`, `virtual:uivm/*`, `UIVM103`), build-only `@doeixd/uivm/compiler` (`analyzeApplication`, `optimizeApplication`, `compiledPlans`, `explainView`, `explainRoute`, `diffGraphs`, `compileApplication`, `profileTrace`, `runUivmCli`, `UIVM101`–`UIVM301`), Drizzle `fromDrizzle`/`defineResource`/`createForm`/`createFilters`/`createDrizzlePersistence`/`createSqlitePersistence`, RLS `scope`/`authorize`, SSR `dehydrateCut`/`hydrateClient`, `@doeixd/uivm/testing` (`createMultiClientTestApp`), or `mountDevtools` (Scheduler & Navigation lanes) + `TraceEvent` v1 (`createTraceRecorder`, `explainClientState`, Element Picker).
license: MIT
metadata:
  author: doeixd
  version: "0.4.0"
  repository: "https://github.com/doeixd/uivm"
---

# `@doeixd/uivm` — UI View Maintenance

One live relational query graph runs from server tables through a cut-line planner into a fine-grained **SolidJS 2.0** DOM sink (no JSX compiler, no VDOM, no component state, no REST boilerplate, no N+1 subscriptions).

Two concepts stay explicit in every type:
1. **Table ownership** — `table()` (server-owned, left of the cut line) vs. `localTable()` / `localSingleton()` (browser-owned, right of the cut line, synchronous commits).
2. **Epistemic state** — every view row is an Effect `AsyncResult<A, E>` (`Initial`, `Success` with `waiting`, or `Failure` with `previousSuccess`).

---

## Subpath Imports (17 ESM-only subpaths, `"sideEffects": false`)

Always prefer narrow subpaths in application code so bundlers tree-shake server code out of browser bundles and optional integrations out of core bundles:

| Import Path | Use For |
|---|---|
| `@doeixd/uivm/core` | `AsyncResult`, `Cause`, `Option`, `Schema`, `Equal`, wire `DeltaFrame` codecs (`PROTOCOL_VERSION`, `Priority`, `WindowReadyMeta`), `LiveStream`, `Ivm*Error` classes & `isIvm*Error` guards, `mapEntry`/`matchesFilter`/`liftInnerJoin`/`liftLeftJoin`. |
| `@doeixd/uivm/client` | Browser runtime: `createBrowserClient`, declarative `defineDb`/`createDb` (`server`, `local`, `singleton`, `persistent`, `retainLast`, `expireAfter`, `.relations()` -> `db.q` / `db.projection` / `relCount` / `mask` / `client.a`, `.actions()` / `.withActions()` -> `.with(...)`), `createCursorWindow` (bidirectional bounded cursor pagination), `client.pending` / `client.submissions` (fine-grained field/row/table/action/view tracker), native TanStack DB `Collection`/`collectionOptions`/`createCollection`/`DbClient`, `table`/`localTable`/`fromCollection`/`localSingleton` (`.field(key)` `WritableField`), unified `view()`/`View.make`, `defineView`, `defineDerivedView`/`defineDerivedValue`, `defineAction`/`Action.make`, `fragment`/`Fragment.make`/`includeFragment`, `defineSurface`/`Surface.make`/`Surface.Class`, `createClient` (with `compiledPlans` & priority-aware `client.preload` scheduler / `scheduledWindowsV1` / foreground promotion), `hydrateClient`/`hydrateFromWindow`, transports, offline & multi-tab sync. |
| `@doeixd/uivm/server` | Edge-safe server runtime (zero `node:http`/`node:fs` deps): `table`, `localTable`, `fromCollection`, `applyTableDefaults`, `defineView`/`View`, `fragment`/`Fragment`, `defineSurface`/`Surface`, `createServer` (optional `transport`, `server.attachTransport`, external TanStack DB `collections`, `actions`, `persistence`, `loadSubset`, `subsetIdleTtlMs`, `pubsub`, `scheduler`, `compiledPlans`), `implementAction`, `createFormHandler` (`trim`/`emptyAsUndefined`), `createUivmHandler` (unified `/events`, `/control`, `/form/*`, `/ssr`, CORS, custom routes, HTML SSR), `toNodeHandler` (Node/Express/Vite middleware adapter), `createMemoryPubSub`, `createPostgresPubSub`, `createRedisPubSub`, `dehydrateCut`, `createInMemoryTransport`, `createTransportFromSocket`, `createSseTransportHandler` (`maxHistoryFrames`). |
| `@doeixd/uivm/node` | **Node-only** production server utilities (`node:fs`, `node:http`, `node:path`): `startNodeServer` (static assets + `toNodeHandler` + graceful `SIGINT`/`SIGTERM` shutdown), `createStaticHandler` (path-traversal-safe MIME & immutable cache headers), and re-exported `toNodeHandler`. Keeps `@doeixd/uivm/server` 100% Edge-safe. |
| `@doeixd/uivm/dom` | SolidJS 2.0 core-only `h` proxy with **typed props-object + variadic children** (`h.button({ type: "button", class, onClick, attrs, bind }, "Save")` — backwards-compatible with descriptor arrays), `h.for` (4 modes incl. live view/stream/native `Collection`), `h.repeat`, `h.show` (retained & keyed, admits `0`), `h.switch`/`h.match`, `h.matchTag`, headless form/filter renderers (`h.formFor`, `h.field`, `h.submit`, `h.filterBar`, `h.search`, `h.selectField`, `h.resetFilters`, `defineControls`), `createAsyncView` (Solid 2.0 `<Loading>`/`<Errored>` adapter), higher-order `Component.make`/`Component.Class`/`defineComponent`, passive `withDevtools`/`createDevtoolsRecorder`/`getNodeAttribution`/`getDirectNodeAttribution`/`trackFieldReads`, **Template Engine v2** (`Template.make`/`h.template`/`createTemplate`, `<template>.innerHTML` hoisting, linear walker, delegated events, structural anchor slots `slot.child`/`slot.show`/`slot.for`, SSR string fast-path `_$ssr`, hydration adoption `_$hydrateAdopt`), `row()` lens, `h.list`, `h.matchEntry`, `h.matchOne`, `h.matchError`, `h.catchError`, `h.dialog`, `h.intersect`, `h.text`, `h.portal`, `h.ref`, `h.bindInput`/`h.bindCheckbox`/`h.bindSelect`, `effect`, `useHead`, `bindHotkeys`, `createDraft`, `createTxState`, `mount`, `hydrate`, `mountSurface`, `flush`. |
| `@doeixd/uivm/router` | Zero-dep type-safe nested router (`defineRoute`, `defineRouter` with `.views` & `.withSurfaces(...)`, `LazySurface`, `redirect`, `notFound`, `blockNavigation`, `createRouter`, `mountRouterOutlet`, `routerOutlet` with progressive `transition` policy & `outlet.transition()`, reactive `routerLink`), progressive transition timing (`createTransitionCoordinator`, `resolveTransitionPolicy`, `createManagedSkeleton`, `createManagedSkeletonTimer`), PLUS unified route requirement contracts (`route(path).use(routeFragment).views(...).state(...).actions(...).transition(...).prefetch(...).surface(...)`, `.required()`/`.defer()`/`.preloadOnly()`/`.static()`/`.retain(ms)`, `defineContractRouter`, staged DAG fragment resolution). |
| `@doeixd/uivm/solid` | **First-class router-free Solid 2 JSX adapter** (`UivmProvider`, `UivmClientContext`, `useClient`, `useView` & `adaptMountedView` with incremental keyed `successKeys()` + lazy `row(id)` cells & reactive `params`, `useSurface` data-only contract resolution, `createSolidForm` JSX spread `props()`) — zero `@tanstack/db`, planner, router, or Vite runtime deps. |
| `@doeixd/uivm/solid-router` | Zero-dep `@solidjs/router` 2.x adapter (`createSolidRouterBridge`, `bridge.route({ contract, component })`, `createContractRouteConfig`, `withUivmRoute`, `createSolidRoutePreload`, `syncSolidRouterState`, `useIvmView`, `useIvmSurface`, `dehydrateSolidRouter`) preserving `Router.paths` literal types, `intentPreload()`, live BFCache on unmount, and SSR dehydration. |
| `@doeixd/uivm/ssr` | Zero-dep server HTML SSR & streaming (`createSsrRenderer` with `render`/`injectTemplate`/`toResponse` buffered & streaming modes, `renderToHtml`, `renderToHtmlWithHead`, `renderHeadToHtml`, `mergeHeadDescriptors`, `renderToHtmlStream`, `createSsrDocument`, `escapeHtml`) — renders `h` / Template Engine v2 / `routerOutlet` on Node/Workers without jsdom or `@solidjs/web`, paired with `hydrateFromWindow()` + zero-flash `hydrate()`. |
| `@doeixd/uivm/vite` | Zero-dep Vite plugin (`uivmVitePlugin`, `createDevRuntimeManager`) — generational HMR dev-runtime leases/draining/`dispose()`, `solid: "standalone" \| "integrated" \| "uivm"` (first-party Solid 2 compiler frontend), `aotTemplates: true`, `optimizer: true` (automatic whole-app `virtual:uivm/plans`), `virtual:uivm/*` modules (dev-only `virtual:uivm/devtools` prod no-op), `UIVM103` client→server build guard, and live SSR `transformIndexHtml`. |
| `@doeixd/uivm/compiler` | Portable build-only static analyzer, **Whole-App Query Optimizer**, & CLI (zero Vite/DOM/SQLite deps, never boots app code): `analyzeApplication`, `optimizeApplication` (`CompiledPlanBundle`, UI→SQL `FieldDemand` pruning, `include()`→`relCount`, cut merging, safe pushdown, PGO), `explainView`, `explainRoute`, `diffGraphs`, `compileApplication` (`client`/`server`), `UIVM101`–`UIVM301` diagnostics (with inline `// uivm-ignore` & severity overrides), `profileTrace`, and `runUivmCli` (`inspect`, `explain`, `routes`, `schema`, `check --strict`, `generate --check`, `profile`). |
| `@doeixd/uivm/solid-compiler` | **Build-only custom Solid 2 JSX compiler frontend** (zero Vite/DOM/SQLite deps): `compileSolidModule`, closed-loop `compileSolidApp` (FieldDemand extraction → `analyzeApplication` → `optimizeApplication` → Solid DOM/SSR/hydrate codegen), auto `<For each={list.rows()}>` → incremental keyed `row(id)` lowering, AOT `h.*` template hoisting, static `extractFieldDemands`/`extractProjectFieldDemands`, and `UIVM401`–`UIVM403` UI diagnostics. |
| `@doeixd/uivm/devtools` | Zero-dep floating DevTools drawer (`mountDevtools(client, { outlet? })` with Views, State, Activity, **Scheduler** & **Navigation** lanes) + versioned passive `TraceEvent` v1 protocol (`createTraceRecorder`, `redactTraceValue`, `registerDomAttribution`, `inspectDomNode`, Element Picker, `explainClientState`, Profiler/Redacted Export, `createViteDevtoolsAdapter`). Gate behind `import.meta.env.DEV` dynamic import so production bundles stay clean. |
| `@doeixd/uivm/rpc` | Optional Effect RPC (`effect/rpc`) adapter: `IvmRpcGroup`, `createRpcServerBridge`, `createTransportFromRpcClient`. |
| `@doeixd/uivm/drizzle` | Structural Drizzle ORM & SQLite derivation seam (zero `drizzle-orm` runtime dep): `fromDrizzle(schema).configure({ entities })` (private-by-default `publish`, derived `tables`, `collections`/`collectionFromDrizzle`, `fields`, `schemas`, `relations`, `persistence.bindings`, headless `.form()`/`createForm`, `.filters()`/`createFilters`, `.grid()`/`toTanStackColumns`, `defineResource`, deterministic `compileDrizzleArtifacts`), plus `tableFromDrizzle`, `createDrizzlePersistence`, `createSqlitePersistence`, `drizzleLoadSubset`. |
| `@doeixd/uivm/testing` | `createMemoryHarness`, `createTestApp`, `createMultiClientTestApp` (named clients, per-client `network.disconnect()`/`reconnect()`, versioned conflict testing), `resolveTestSurface`, `fixture`, `ViewRow`. |
| `@doeixd/uivm` | Full umbrella (`core` + `planner` + `dom`; re-exports DOM `MountStats` as `DomMountStats`). |

---

## Quick Start Pattern

### 1. Shared Schema & View
```ts
import {
  table, localSingleton, createDb, defineView, eq, include,
} from "@doeixd/uivm/client";

export interface Todo { id: string; projectId: string; title: string; done: boolean }
export interface Comment { id: string; todoId: string; body: string }

export const todos = table<Todo>("todos", {
  key: "id",
  validate: (row) => row.title.trim().length > 0,
  authorize: ({ op }) => op !== "delete",
});
export const comments = table<Comment>("comments", { key: "id" });
export const route = localSingleton("route", { projectId: "p1" });

export const db = createDb({ todos, comments, route });

export const projectTodos = defineView({
  name: "projectTodos",
  tables: { todos, comments, route },
  query: (q, t) =>
    q
      .from({ todos: t.todos })
      .innerJoin({ route: t.route }, ({ todos: todo, route: r }) =>
        eq(todo.projectId, r.projectId),
      )
      .select(({ todos: todo }) => ({
        id: todo.id,
        title: todo.title,
        done: todo.done,
        comments: include(
          q
            .from({ comments: t.comments })
            .where(({ comments: c }) => eq(c.todoId, todo.id))
            .select(({ comments: c }) => ({ id: c.id, body: c.body }))
            .orderBy(({ comments: c }) => c.id),
        ),
      }))
      .orderBy(({ todos: todo }) => todo.id)
      .limit(50),
});
```

### 2. Boot Server & Client (with Optional SSR Hydration)
```ts
import { createServer, dehydrateCut } from "@doeixd/uivm/server";
import { createInMemoryTransport, hydrateClient } from "@doeixd/uivm/client";

const transport = createInMemoryTransport();
const server = createServer({
  transport: transport.server,
  views: [projectTodos],
  tables: db, // accepts DbSchema or Table[]
  initialData: {
    todos: [{ id: "t1", projectId: "p1", title: "Ship v0.1", done: false }],
    comments: [{ id: "c1", todoId: "t1", body: "1 multiplexed cut" }],
  },
});

const snapshot = dehydrateCut(server, projectTodos, { "route.projectId": ["p1"] });
const client = db.createClient({ transport: transport.client, views: [projectTodos] });
hydrateClient(client, snapshot);

const mounted = client.mount(projectTodos);
```

### 3. Render with SolidJS 2.0 `h` Proxy
```ts
import { AsyncResult } from "@doeixd/uivm/core";
import { h, mount } from "@doeixd/uivm/dom";

const handle = mount("#app", () =>
  h.list(mounted, {
    tag: "ul",
    empty: () => h.li(["No todos in this project."]),
    render: (entry, key) =>
      // Called ONCE when `key` mounts. Read `entry()` only inside reactive closures or `matchEntry`.
      h.li(
        [
          h.DataKey(key),
          h.Class(() => ({ done: AsyncResult.isSuccess(entry()) && entry().value.done })),
        ],
        [
          h.matchEntry(entry, {
            onInitial: () => h.span(["Loading…"]),
            onFailure: (cause) =>
              h.span([h.Class("error")], [
                h.matchError(cause, {
                  IvmAuthError: (e) => `Forbidden: ${e.message}`,
                  IvmValidationError: (e) => `Invalid: ${e.message}`,
                  _: (e) => String(e),
                }),
              ]),
            onSuccess: (todo, res) => [
              h.input(h.bindCheckbox(() => todo().done, (done) => client.db.todos.patch(key, { done }))),
              h.span([h.text(() => todo().title)]),
              h.small([h.text(() => (res().waiting ? "saving…" : "saved"))]),
              h.list(() => todo().comments, {
                tag: "ul",
                render: (c) => h.li([h.matchEntry(c, { onSuccess: (v) => h.text(() => v().body) })]),
              }),
            ],
          }),
        ],
      ),
  }),
);

// Synchronous local route switch: old rows flip to `waiting: true` until new cut lands
client.db.route.set({ projectId: "p2" });

// Clean teardown:
handle.unmount();
mounted.dispose();
```

---

## Choosing Transports, Composition & Persistence

- **Start simple, scale optionally:** Raw `defineView` + `client.mount` + `mount` is the complete core. Effect-style companion namespaces (`View.make`, `Action.make`, `Fragment.make`, `Surface.make`/`Surface.Class`, `Component.make`/`Component.Class`, `Template.make`) work seamlessly alongside the functional APIs. Opt into `table({ defaults, rules, defaultId, versionColumn })` and `localTable({ maxRows, ttlMs, persist, broadcast })` for zero-duplication defaults/validation and auto-expiring local state, `createDb` for table-bound mutations (`client.db.todos.patch`), `defineDerivedView` / `defineDerivedValue` for zero-extra-cut client projections & KPIs, `defineAction` / `implementAction` for typed non-CRUD server commands (with causal watermark ordering), `fragment` / `includeFragment` for co-located field selection under one cut, and `defineSurface` (`views`, `values`, `writes`, `state`, `services`, `actions`) / `mountSurface` for upward-composed multi-view `preload`, SSR `dehydrate`, and typed DI. Scale further with **Template Engine v2** (`Template.make`/`h.template`), the **Whole-App Query Optimizer** (`optimizeApplication`, `compiledPlans`, `optimizer: true`), the **priority-aware `client.preload` scheduler** + `routerOutlet` `transition` policy, and the custom Solid 2 compiler (`solid: "uivm"` / `@doeixd/uivm/solid-compiler`).
- **Fullstack HTTP, Node server, Browser bootstrap, SSR & Vite:** Bootstrap browser apps in one call with `createBrowserClient(db, { router, basePath, offline, broadcast, hydrate })` (`@doeixd/uivm/client`). Omit `transport` on `createServer(...)` and attach it lazily with `server.attachTransport(...)` or let `createUivmHandler({ server, router, forms, ssr, routes, cors, basePath })` wire `/events`, `/control`, `/form/*`, `/ssr`, CORS, custom routes, and HTML SSR in one call. Bridge to Node `http.createServer` / Express / Vite middleware with `toNodeHandler(handler)` or start a standalone Node production server with static asset serving + graceful shutdown via `startNodeServer` / `createStaticHandler` (`@doeixd/uivm/node`). Use `createSsrRenderer` (`@doeixd/uivm/ssr`) + `hydrateFromWindow(client)` (`@doeixd/uivm/client`) for one-call SSR (buffered or streaming), and `uivmVitePlugin({ devServer: { entry } })` (`@doeixd/uivm/vite`) for automatic SolidJS 2.0 `"browser"` conditions, `resolve.dedupe`, and dev SSR.
- **Single-definition routing:** Define routes once in shared code (`defineRouter`) and attach eager or code-split `LazySurface` factories on the client via `routerDef.withSurfaces(...)` (compile-time checked against `RouteIdOf<Routes>`, auto-recomputing `routerDef.views` and pre-warming lazy chunks on hover).
- **Transport selection:**
  - Tests / local demos → `createInMemoryTransport()` (or `createMemoryHarness` / `createTestApp` from `@doeixd/uivm/testing`).
  - Standard HTTP/serverless (Node, Bun, Deno, Workers, Next/Hono) → `createUivmHandler` (wraps `createSseTransportHandler`) + `createSseTransport` (automatic backoff reconnect + `Last-Event-ID` / `?lastWatermark=` resume).
  - Existing WebSocket → `createTransportFromSocket(ws)`.
  - Effect ecosystem (WS, HTTP/NDJSON, Workers, binary `SchemaBinary`) → `@doeixd/uivm/rpc` (`IvmRpcGroup`, `createRpcServerBridge`, `createTransportFromRpcClient`).
  - Offline resilience & multi-tab → wrap with `createOfflineTransport(base, { storage })`; add `attachBroadcastSync(client)` for local tables or `createBroadcastTabTransport({ role: "leader" | "follower" })` to share one upstream connection.
- **Persistence & Drizzle/SQLite:** Use `@doeixd/uivm/drizzle` — `createSqlitePersistence(db, bindings, { autoMigrate, wal })` for zero-dependency synchronous `node:sqlite` / `better-sqlite3` / `bun:sqlite` (`ensureTables`, `seedIfEmpty`, synchronous `loadInitial`, `loadSubset`, transactional `persist`), or `createDrizzlePersistence` / `tableFromDrizzle` / `drizzleWhereAst` / `drizzleOrderBy` / `drizzleLoadSubset` for any Drizzle client.

---

## Key Architectural Rules ("Why" Matters)

- **Why `table` vs `localTable` splits the cut line:** `defineView` analyzes TanStack DB's IR once. Equi-joins (`eq(server.col, local.col)`) become parameterized server cut predicates (`params`), pushing pure-server filters, server joins, correlated `include()`s, and root-column `orderBy + limit (+ overscan)` onto the server so only matching rows cross the wire in **1 multiplexed `DeltaFrame` stream** (never N+1).
- **Why `h.list(() => todo().comments, ...)` auto-untracks nested streams:** `h.matchEntry` backs `Success` object rows with a column-granular SolidJS 2.0 `createProjection` store (marking nested `LiveStream` instances with `markRaw`). Passing a thunk `() => todo().comments` to `h.list` / `h.keyedList` automatically untracks the one-time lookup of the stable child `LiveStream` so the nested list stays mounted across parent field updates and auto-disposes when its parent key leaves (no manual `untrack(...)` needed).
- **Why UIVM handles auto-track natively:** `@doeixd/uivm/dom` registers a reactive bridge on `@doeixd/uivm/core` guarded by Solid 2.0's `getObserver()`. Calling `singleton()`, `client.status()`, `mounted.count()`, `mounted.values()`, `mounted.first()`, `router.params()`, or `stream.keys()` inside a reactive closure (`h.text`, `h.Class`, `h.when`, `effect()`) subscribes automatically with column-granular tracking and ref-counted cleanup — while reads outside tracking scopes remain plain synchronous calls.
- **Why Node scripts using `@doeixd/uivm/dom` need `--conditions=browser`:** `solid-js` 2.0 exports a non-reactive SSR stub under default Node export conditions and its reactive runtime under `"browser"`. Vite/browsers resolve `"browser"` automatically; standalone `node` scripts with Happy-DOM must run `node --conditions=browser script.mjs`.
- **Why RLS `scope` filters before `limit`:** Server cuts inject `scope` as a `rootFilter` (`fnWhere`) inside the root live query *before* `orderBy`/`limit`. Filtering after `limit` would starve Tenant B's page whenever Tenant A owns the top-K rows.
- **Why `tx.batch` commits under 1 LSN:** `client.tx.batch(tx => ...)` emits one `mutateBatch` message. The server runs all async `authorize` hooks first, then validates and commits all table changes synchronously under **1 LSN increment** and 1 `@ack` frame—eliminating TOCTOU races and rolling back all optimistic overlays atomically on any failure.
- **Why SSR snapshots are confirmed-only:** `dehydrateCut` and `dehydrateClient` read confirmed base rows (never in-flight optimistic overlays) and validate snapshots strictly via `hydrateClient`, throwing `IvmHydrationError` on malformed input.

---

## When to Read Which Reference

| Task / Topic | Read Reference |
|---|---|
| **Complete 100%-coverage API Reference** — every exported function, class, constant, namespace (`Component`, `Template`, `Surface`, `View`, `Action`, `Fragment`, `h`), interface, and type alias across all **17 subpaths** | [references/api-reference.md](references/api-reference.md) |
| Cut-line planner (`CutPlan`, `overscan`, `params`), wire `DeltaFrame` codecs (`PROTOCOL_VERSION`, `hasMore`), `AsyncResult` lifts, `Ivm*Error` (incl. `versionColumn` conflict fields), reactive bridge seam, SSR hydration (`dehydrateCut`, `hydrateClient`, `hydrateFromWindow`), `preload`, TLA+ invariants | [references/architecture-and-protocol.md](references/architecture-and-protocol.md) |
| Declarative `defineDb`/`createDb` (`server`/`local`/`singleton`/`persistent`/`retainLast`/`expireAfter`), native `Collection`/`collectionOptions`/`DbClient`, unified `view()`/`View.make`, `defineView`, `db.relations`/`db.q`/`db.projection`/`relCount`/`mask`/`client.a`, `createCursorWindow`, `client.pending`/`client.submissions`, `fromDrizzle`/`defineResource`/`createForm`/`createFilters`, `defineDerivedView`/`defineDerivedValue`, `defineAction`/`Action.make`/`implementAction`, `fragment`/`Fragment.make`, `defineSurface`/`Surface.make`/`Surface.Class`, `tx.batch` | [references/queries-fragments-surfaces.md](references/queries-fragments-surfaces.md) |
| Props-object & descriptor SolidJS 2.0 `h`, `h.for`/`h.repeat`/`h.show`/`h.switch`/`h.matchTag`, `row()` lens, `h.formFor`/`h.filterBar`/`createAsyncView`, **Template Engine v2** (`Template.make`/`h.template`/`createTemplate`, `<template>.innerHTML` hoisting, walker, delegated events, SSR fast-path, hydration adoption), `Component.make`/`Component.Class`/`defineComponent`, `withDevtools`/`trackFieldReads`, router-free Solid 2 JSX (`@doeixd/uivm/solid`), custom Solid 2 compiler (`@doeixd/uivm/solid-compiler`, `compileSolidApp`, `UIVM401`–`UIVM403`), `effect()`, `useHead()`, `bindHotkeys()`, `h.catchError()`, `h.dialog()`, `createDraft`, `createTxState`, `@doeixd/uivm/devtools` (`mountDevtools` Scheduler & Navigation lanes, `TraceEvent` v1, Element Picker, `explainClientState`) | [references/dom-and-devtools.md](references/dom-and-devtools.md) |
| One-call `createBrowserClient`, priority-aware `client.preload` scheduler (`scheduledWindowsV1`, `ServerConfig.scheduler`), unified fullstack server (`createUivmHandler`, `toNodeHandler`), Node server (`@doeixd/uivm/node`), one-call SSR (`createSsrRenderer`), Vite plugin (`@doeixd/uivm/vite`: `solid: "uivm" \| "integrated"`, `optimizer: true`, `aotTemplates: true`, `createDevRuntimeManager`, `virtual:uivm/*`, `UIVM103`), build-only static compiler, **Whole-App Query Optimizer** (`optimizeApplication`, `compiledPlans`), & CLI (`@doeixd/uivm/compiler`: `UIVM101`–`UIVM301`), transports, offline/multi-tab sync, `createFormHandler`, `fromDrizzle`/`createSqlitePersistence`/`createDrizzlePersistence`, RLS `scope`/`authorize`, `@doeixd/uivm/testing` (`createTestApp`, `createMultiClientTestApp`, `resolveTestSurface`) | [references/transports-security-persistence.md](references/transports-security-persistence.md) |
| Single-definition nested `@doeixd/uivm/router` (`routerDef.withSurfaces`, `LazySurface`, guards, `redirect()`, `notFound()`, `blockNavigation`, `errorSurface`, `head`, `loader()`, `routerOutlet`, progressive `transition` policy, `createTransitionCoordinator`, `createManagedSkeleton`, `outlet.transition()`, `routerLink`, live BFCache `client.park()`), unified route contracts (`route()`, `.prefetch()`, `routeFragment()`, `defineContractRouter()`), `@doeixd/uivm/solid-router` (`createSolidRouterBridge`, `bridge.route({ contract, component })`), typed URL state | [references/routing-bfcache-url.md](references/routing-bfcache-url.md) |

---

## Common Pitfalls & Guardrails

| Pitfall / Symptom | Cause | Fix |
|---|---|---|
| Manually bridging UIVM handles with `useValue`, `useStream`, or `untrack` | Legacy habits from manual bridge APIs | UIVM handles (`localSingleton`, `client.status`, `mounted.*`, `router.*`, `client.presence`, `createUndoHistory`, `row()`, `h.for`/`h.list(() => todo().comments, ...)`, `h.show`) auto-track and auto-untrack natively. Use `solid-js` directly (`createSignal`, `createMemo`, `createEffect`, `onCleanup`) for purely local, ephemeral presentation state (hover, disclosure, transient UI) when relational queries/persistence aren't needed, and UIVM tables/singletons/collections for shared, relational, persisted, or server-synced state. |
| Bundle pulls server/Node/build/compiler code into the browser | Importing from `@doeixd/uivm` umbrella, `@doeixd/uivm/server`, `@doeixd/uivm/node`, `@doeixd/uivm/ssr`, `@doeixd/uivm/vite`, `@doeixd/uivm/compiler`, or `@doeixd/uivm/solid-compiler` (or server-only Drizzle persistence helpers) in browser modules | Keep `@doeixd/uivm/server`, `@doeixd/uivm/node`, `@doeixd/uivm/ssr`, `@doeixd/uivm/vite`, `@doeixd/uivm/compiler`, `@doeixd/uivm/solid-compiler`, and `createSqlitePersistence`/`createDrizzlePersistence` strictly out of browser bundles (`uivmVitePlugin` enforces `UIVM103`). Import browser code from `@doeixd/uivm/client`, `@doeixd/uivm/dom`, `@doeixd/uivm/solid`, `@doeixd/uivm/router`, `@doeixd/uivm/solid-router`, `@doeixd/uivm/core`, client-safe `@doeixd/uivm/drizzle` (`fromDrizzle`, `createForm`, `createFilters`), and dev-only `@doeixd/uivm/devtools`. |
| `createSqlitePersistence` throws `TypeError: Invalid SQLite ... identifier` | Table or column names violate strict SQL identifier whitelisting | `createSqlitePersistence` enforces `/^[A-Za-z_][A-Za-z0-9_]*$/` on all SQL table and column names to prevent SQL injection. Use alphanumeric/underscore names only. |
| Row DOM never updates after initial render | Reading `entry()` or `todo().title` eagerly inside `render` / `onSuccess` instead of inside a reactive closure | Wrap dynamic reads in thunks: `h.text(() => todo().title)`, `h.Class(() => ...)`, `h.Checked(() => todo().done)`. |
| Conditional block remounts DOM when error message or value changes | Using `h.when` or recreating nodes on every non-empty string/object update | Use `h.show(() => draft.error("title"), (msg) => h.div([h.Class("field-error"), h.Role("alert")], [h.text(msg)]))` — preserves the DOM node across consecutive truthy updates in both DOM and SSR. |
| `h.OnInput` / `h.OnChange` receives a string/boolean instead of an `Event` | By design, `OnInput` and `OnChange` unpack `(value, event)` as `(string \| boolean, Event)`; other `On*` handlers pass `(event)` | Use `h.OnInput((value, e) => ...)` / `h.OnChange((checked: boolean, e) => ...)`, or use `h.bindInput` / `h.bindCheckbox`. |
| Solid effects never fire in a standalone Node + Happy-DOM script or Vite dev build | Node loaded `solid-js` 2.0's non-reactive SSR export instead of its browser runtime | Use `uivmVitePlugin()` in Vite, or run standalone Node scripts with `node --conditions=browser ...`. |
| DOM assertion immediately after `setSignal(...)` sees stale text | SolidJS 2.0 batches effects onto microtasks | Call `flush()` (imported from `@doeixd/uivm/dom`) before synchronous DOM assertions. |
| Async `authorize` throws on `server.insert()` / `server.update()` | Direct server API methods are synchronous; async `authorize` is only supported for client-originated wire mutations | Keep `authorize` sync if using `server.insert/update/delete`, or use async `authorize` only with client `tx` mutations. |
| `defineView` with `.limit(N)` but no `.orderBy()` fails or orders weirdly | TanStack DB requires an `orderBy` with `limit`; uivm falls back to root PK ascending only when `orderBy` is empty | Always specify an explicit `.orderBy(...)` on root columns for predictable server-side top-K cuts. |
| Forgetting to dispose views/handles leaks server cuts or Solid owners | `client.mount(view)` and `mount(...)` hold live subscriptions until disposed | Call both `handle.unmount()` and `mounted.dispose()` (or use `mountSurface(...)` / `routerOutlet(...)`, whose `unmount()`/`dispose()` cleans up both). |
