---
name: uivm
description: Build, query, render, route, secure, and debug full-stack reactive apps with `@doeixd/uivm` (UI View Maintenance) — the unified single-graph Incremental View Maintenance runtime built on TanStack DB, Effect (`AsyncResult` + `Schema`), and SolidJS 2.0. Use whenever working with `@doeixd/uivm` or its 14 subpaths (`/core`, `/client`, `/server`, `/node`, `/dom`, `/ssr`, `/vite`, `/router`, `/solid-router`, `/devtools`, `/testing`, `/drizzle`, `/rpc`), declaring `table` (context-aware `defaults(partial)`, `rules`, `defaultId`, `versionColumn`)/`localTable` (`maxRows`, `ttlMs`, `persist`, `broadcast`)/`localSingleton`/`createDb`, authoring `defineView`, `defineDerivedView`, `defineDerivedValue`, `defineAction`, `fragment`, `defineSurface`, optimistic `tx.batch`/`patch`/`upsert`, `mounted.loadMore`, `client.park` BFCache, `client.presence`, `createUndoHistory`, `defineUrlState`/`urlParam`, `createBrowserClient`, SolidJS 2.0 `h.show`/`h.list`/`h.matchEntry`/`h.matchOne`/`h.catchError`/`h.dialog`/`bindHotkeys`/`createDraft`/`createTxState` (`txState.field`), single-definition `defineRouter` + `routerDef.withSurfaces` + `LazySurface`/`mountRouterOutlet`/`routerOutlet`/reactive `routerLink`, `@solidjs/router` 2.x `createSolidRouterBridge`, `createUivmHandler`, `toNodeHandler`, `startNodeServer`, `createStaticHandler`, `server.attachTransport`, `createSsrRenderer`, `hydrateFromWindow`, `uivmVitePlugin`, SSE/WebSocket/Effect RPC/offline/multi-tab transports, Drizzle `createDrizzlePersistence`/`createSqlitePersistence`/lazy `loadSubset`/multi-node `pubsub`, RLS `scope`/`authorize`, SSR `dehydrateCut`/`hydrateClient`, or `mountDevtools`.
license: MIT
metadata:
  author: doeixd
  version: "0.3.2"
  repository: "https://github.com/doeixd/uivm"
---

# `@doeixd/uivm` — UI View Maintenance

One live relational query graph runs from server tables through a cut-line planner into a fine-grained **SolidJS 2.0** DOM sink (no JSX compiler, no VDOM, no component state, no REST boilerplate, no N+1 subscriptions).

Two concepts stay explicit in every type:
1. **Table ownership** — `table()` (server-owned, left of the cut line) vs. `localTable()` / `localSingleton()` (browser-owned, right of the cut line, synchronous commits).
2. **Epistemic state** — every view row is an Effect `AsyncResult<A, E>` (`Initial`, `Success` with `waiting`, or `Failure` with `previousSuccess`).

---

## Subpath Imports (14 ESM-only subpaths, `"sideEffects": false`)

Always prefer narrow subpaths in application code so bundlers tree-shake server code out of browser bundles and optional integrations out of core bundles:

| Import Path | Use For |
|---|---|
| `@doeixd/uivm/core` | `AsyncResult`, `Cause`, `Option`, `Schema`, `Equal`, wire `DeltaFrame` codecs, `LiveStream`, `Ivm*Error` classes & `isIvm*Error` guards, `mapEntry`/`matchesFilter`/`liftInnerJoin`/`liftLeftJoin`. |
| `@doeixd/uivm/client` | Browser runtime: `createBrowserClient`, `table` (context-aware `defaults(partial)`, `rules`, `defaultId`, `versionColumn`), `applyTableDefaults`, `localTable` (`persist`, `broadcast`, `maxRows`, `ttlMs`, `collection`), `fromCollection` (wrap any external TanStack DB `Collection` like ElectricSQL/PowerSync/TanStack Query/PGlite), `localSingleton`/`localAtom` (callable & auto-tracked!), `createDb` (`broadcast`, `persist`, `client.db.x.stream`), `defineView` (`params: { k: param.string() }`), `defineDerivedView`, `defineDerivedValue`, `defineAction`, `validateTableRow`, `defineUrlState`/`urlParam`/`syncUrlTable`, `createUndoHistory`, `fragment`/`includeFragment`, `defineSurface`/`withRequirements`/`service`, `createClient` (`status`, `resetSession`, `park`, `presence`, `localStream`, `mounted.loadMore`), `hydrateClient`/`dehydrateClient`/`hydrateFromWindow`, transports (`onAuthExpired`, `@resync`), `createOfflineTransport`, `attachBroadcastSync`, `createBroadcastTabTransport`, `persistLocalTable`. |
| `@doeixd/uivm/server` | Edge-safe server runtime (zero `node:http`/`node:fs` deps): `table`, `localTable`, `fromCollection`, `applyTableDefaults`, `defineView`, `fragment`, `defineSurface`, `createServer` (optional `transport`, `server.attachTransport`, external TanStack DB `collections`, `actions`, `persistence`, `loadSubset`, `subsetIdleTtlMs`, `pubsub`), `implementAction`, `createFormHandler` (`trim`/`emptyAsUndefined`), `createUivmHandler` (unified `/events`, `/control`, `/form/*`, `/ssr`, CORS, custom routes, HTML SSR), `toNodeHandler` (Node/Express/Vite middleware adapter), `createMemoryPubSub`, `createPostgresPubSub`, `createRedisPubSub`, `dehydrateCut`, `createInMemoryTransport`, `createTransportFromSocket`, `createSseTransportHandler` (`maxHistoryFrames`). |
| `@doeixd/uivm/node` | **Node-only** production server utilities (`node:fs`, `node:http`, `node:path`): `startNodeServer` (static assets + `toNodeHandler` + graceful `SIGINT`/`SIGTERM` shutdown), `createStaticHandler` (path-traversal-safe MIME & immutable cache headers), and re-exported `toNodeHandler`. Keeps `@doeixd/uivm/server` 100% Edge-safe. |
| `@doeixd/uivm/dom` | SolidJS 2.0 core-only `h` proxy (`h.div`, `h.Class`, `h.OnClick`, `h.show`, `h.keyedList`, `h.list` with thunk/localTable/`loading` support, `h.matchEntry`, `h.matchOne`, `h.matchError`, `h.when`, `h.catchError`, `h.dialog`, `h.intersect`, `h.text`, `h.portal`, `h.ref`, `h.bindInput`, `h.bindCheckbox`, `h.bindSelect`), auto-tracked reactive bridge, `effect`, `useHead`, `bindHotkeys` (single combos & 2-key chords), `createDialog`, `createDraft`, `createTxState` (`txState.field`, `patch`, `insert`, `conflict`), `mount`, `hydrate`, `mountSurface`, `flush`, `onCleanup`, `activeKeyedListCount`. |
| `@doeixd/uivm/router` | Zero-dep type-safe nested router (`defineRoute`, `defineRouter` with `.views` & `.withSurfaces(...)`, `LazySurface`, `redirect`, `notFound`, `blockNavigation`, `createRouter`, `mountRouterOutlet`, `routerOutlet` with `loadingFallback`/`transitionHoldMs`/`errorSurface`, `routerLink` with reactive `params`/`query` accessors & `activeIds`) with persistent layouts, auto-tracked `router.current()`/`params()`/`query()`/`head()`/`isActive()`, parallel async `loader()`s + `invalidateLoader()`, `prefetchAll()`, live `client.park()` BFCache, scroll restoration, and SSR `dehydrate()` / `resolve()`. |
| `@doeixd/uivm/solid-router` | Zero-dep `@solidjs/router` 2.x adapter (`createSolidRouterBridge`, `withUivmRoute`, `createSolidRoutePreload`, `syncSolidRouterState`, `useIvmView`, `useIvmSurface`, `dehydrateSolidRouter`) preserving `Router.paths` literal types, `intentPreload()`, live BFCache on unmount, and SSR dehydration. |
| `@doeixd/uivm/ssr` | Zero-dep server HTML SSR & streaming (`createSsrRenderer` with `render`/`injectTemplate`/`toResponse` buffered & streaming modes, `renderToHtml`, `renderToHtmlWithHead`, `renderHeadToHtml`, `mergeHeadDescriptors`, `renderToHtmlStream`, `createSsrDocument`, `escapeHtml`) — renders `h` / `routerOutlet` on Node/Workers without jsdom or `@solidjs/web`, paired with `hydrateFromWindow()` + zero-flash `hydrate()`. |
| `@doeixd/uivm/vite` | Zero-dep Vite plugin (`uivmVitePlugin`) — auto-configures SolidJS 2.0 `"browser"` resolve conditions, `resolve.dedupe`, optional `devServer: { entry }` middleware (`toNodeHandler`), and live SSR `transformIndexHtml`. |
| `@doeixd/uivm/devtools` | Zero-dep floating DevTools drawer (`mountDevtools(client)`). Import only in dev. |
| `@doeixd/uivm/rpc` | Optional Effect RPC (`effect/rpc`) adapter: `IvmRpcGroup`, `createRpcServerBridge`, `createTransportFromRpcClient`. |
| `@doeixd/uivm/drizzle` | Structural Drizzle ORM & synchronous SQLite seam (`tableFromDrizzle`, `createDrizzlePersistence`, `createSqlitePersistence`, `drizzleWhereAst`, `drizzleOrderBy`, `drizzleLoadSubset`) — zero runtime `drizzle-orm` or SQLite driver dependency. |
| `@doeixd/uivm/testing` | `createMemoryHarness`, `createTestApp`, `resolveTestSurface`, `fixture`, `ViewRow`. |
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

- **Start simple, scale optionally:** Raw `defineView` + `client.mount` + `mount` is the complete core. Opt into `table({ defaults, rules, defaultId, versionColumn })` and `localTable({ maxRows, ttlMs, persist, broadcast })` for zero-duplication defaults/validation and auto-expiring local state, `createDb` for table-bound mutations (`client.db.todos.patch`), `defineDerivedView` / `defineDerivedValue` for zero-extra-cut client projections & KPIs, `defineAction` / `implementAction` for typed non-CRUD server commands (with causal watermark ordering), `fragment` / `includeFragment` for co-located field selection under one cut, and `defineSurface` (`views`, `values`, `writes`, `state`, `services`, `actions`) / `mountSurface` for upward-composed multi-view `preload`, SSR `dehydrate`, and typed DI. Use `effect()`, `useHead()`, `h.show()`, `h.catchError()`, `h.dialog()`, `h.list({ loading, empty, render })` + `h.intersect()`, `mounted.loading()` / `.hasMore()` / `.values()` / `.first()`, `txState.patch` / `.conflict()` / `.resolveConflict()`, and `draft.insert` / `.isDirty()`.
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
| Cut-line planner (`CutPlan`, `overscan`, `params`), wire `DeltaFrame` codecs, `AsyncResult` lifts, `Ivm*Error`, SSR hydration (`dehydrateCut`, `hydrateClient`, `hydrateFromWindow`), `preload`, TLA+ invariants (`paramEpoch`, `clientSeq` idempotency, batch atomicity) | [references/architecture-and-protocol.md](references/architecture-and-protocol.md) |
| `table` (context-aware `defaults(partial)`, `rules`, `versionColumn`, `defaultId`), `applyTableDefaults`, `createId`, `localTable` (`maxRows`, `ttlMs`, `persist`, `broadcast`), `localSingleton`/`localAtom`, `createDb`, `defineView` (`params: { k: param.string() }`), `defineDerivedView`, `defineDerivedValue`, `defineAction`/`implementAction`, `mounted.one`/`count`/`loading`/`hasMore`/`values`/`first`, `client.status`/`resetSession`, `fragment`, `defineSurface`, `tx.batch` | [references/queries-fragments-surfaces.md](references/queries-fragments-surfaces.md) |
| SolidJS 2.0 `h` proxy API, auto-tracked reactive bridge, `h.show()`, `effect()`, `useHead()`, `bindHotkeys()`, `renderToHtmlWithHead()`, `h.catchError()`, `h.dialog()`, `h.intersect()`, `h.list({ loading, empty })`, `createDraft` (`formAttrs`/`isDirty`/`dirtyFields`), `createTxState` (`txState.field`/`patch`/`insert`/`conflict`/`resolveConflict`), debounced `h.bindInput`, `@doeixd/uivm/devtools` | [references/dom-and-devtools.md](references/dom-and-devtools.md) |
| One-call `createBrowserClient`, unified fullstack server (`server.attachTransport`, `createUivmHandler`, `toNodeHandler`), Node production server (`@doeixd/uivm/node`: `startNodeServer`, `createStaticHandler`), one-call SSR (`createSsrRenderer`, `hydrateFromWindow`), Vite plugin (`uivmVitePlugin`), In-memory / WebSocket / SSE (`createSseTransport` + `reconnectOnVisible` + `onAuthExpired`), `createFormHandler` (`trim`/`emptyAsUndefined`), `@doeixd/uivm/rpc`, `createOfflineTransport`, `attachBroadcastSync`, `client.resetSession()`, `createSqlitePersistence` & `createDrizzlePersistence`, `loadSubset`, `pubsub`, auto-tracked `client.presence` & `createUndoHistory`, `versionColumn` RLS conflicts, `@doeixd/uivm/testing` (`resolveTestSurface`) | [references/transports-security-persistence.md](references/transports-security-persistence.md) |
| Single-definition nested `@doeixd/uivm/router` (`routerDef.withSurfaces`, `LazySurface`, `loadingFallback`, `beforeEnter`, `redirect()`, `notFound()`, `notFoundSurface`, `routerDef.resolve()`, `router.block` / `blockNavigation`, `errorSurface`, route `head`, parallel `loader()`s + `router.invalidateLoader()`, held transitions `transitionHoldMs`, `routerOutlet`, reactive `routerLink` `params`/`query` accessors, live BFCache `client.park()`, scroll restore, SSR `dehydrate`), `@doeixd/uivm/solid-router`, typed URL state | [references/routing-bfcache-url.md](references/routing-bfcache-url.md) |

---

## Common Pitfalls & Guardrails

| Pitfall / Symptom | Cause | Fix |
|---|---|---|
| Using `createSignal`, `useValue`, `useStream`, or `untrack` in UIVM apps | Legacy or React/Solid manual wiring habits | **Never use `createSignal`, `useValue`, `useStream`, or `untrack` in UIVM apps.** UIVM handles (`localSingleton`, `client.status`, `mounted.*`, `router.*`, `client.presence`, `createUndoHistory`, `h.list(() => todo().comments, ...)`, `h.show`) auto-track and auto-untrack natively. |
| Bundle pulls server/Node/build/SQLite code into the browser | Importing from `@doeixd/uivm` umbrella, `@doeixd/uivm/server`, `@doeixd/uivm/node`, `@doeixd/uivm/ssr`, `@doeixd/uivm/drizzle`, or `@doeixd/uivm/vite` in browser modules | Keep `@doeixd/uivm/server`, `@doeixd/uivm/node` (Node-only `node:fs`/`node:http`/`node:path`), `@doeixd/uivm/ssr`, `@doeixd/uivm/drizzle`, and `@doeixd/uivm/vite` strictly out of browser bundles. Import browser code only from `@doeixd/uivm/client`, `@doeixd/uivm/dom`, `@doeixd/uivm/router`, `@doeixd/uivm/core`, and (dev-only) `@doeixd/uivm/devtools`. |
| `createSqlitePersistence` throws `TypeError: Invalid SQLite ... identifier` | Table or column names violate strict SQL identifier whitelisting | `createSqlitePersistence` enforces `/^[A-Za-z_][A-Za-z0-9_]*$/` on all SQL table and column names to prevent SQL injection. Use alphanumeric/underscore names only. |
| Row DOM never updates after initial render | Reading `entry()` or `todo().title` eagerly inside `render` / `onSuccess` instead of inside a reactive closure | Wrap dynamic reads in thunks: `h.text(() => todo().title)`, `h.Class(() => ...)`, `h.Checked(() => todo().done)`. |
| Conditional block remounts DOM when error message or value changes | Using `h.when` or recreating nodes on every non-empty string/object update | Use `h.show(() => draft.error("title"), (msg) => h.div([h.Class("field-error"), h.Role("alert")], [h.text(msg)]))` — preserves the DOM node across consecutive truthy updates in both DOM and SSR. |
| `h.OnInput` / `h.OnChange` receives a string/boolean instead of an `Event` | By design, `OnInput` and `OnChange` unpack `(value, event)` as `(string \| boolean, Event)`; other `On*` handlers pass `(event)` | Use `h.OnInput((value, e) => ...)` / `h.OnChange((checked: boolean, e) => ...)`, or use `h.bindInput` / `h.bindCheckbox`. |
| Solid effects never fire in a standalone Node + Happy-DOM script or Vite dev build | Node loaded `solid-js` 2.0's non-reactive SSR export instead of its browser runtime | Use `uivmVitePlugin()` in Vite, or run standalone Node scripts with `node --conditions=browser ...`. |
| DOM assertion immediately after `setSignal(...)` sees stale text | SolidJS 2.0 batches effects onto microtasks | Call `flush()` (imported from `@doeixd/uivm/dom`) before synchronous DOM assertions. |
| Async `authorize` throws on `server.insert()` / `server.update()` | Direct server API methods are synchronous; async `authorize` is only supported for client-originated wire mutations | Keep `authorize` sync if using `server.insert/update/delete`, or use async `authorize` only with client `tx` mutations. |
| `defineView` with `.limit(N)` but no `.orderBy()` fails or orders weirdly | TanStack DB requires an `orderBy` with `limit`; uivm falls back to root PK ascending only when `orderBy` is empty | Always specify an explicit `.orderBy(...)` on root columns for predictable server-side top-K cuts. |
| Forgetting to dispose views/handles leaks server cuts or Solid owners | `client.mount(view)` and `mount(...)` hold live subscriptions until disposed | Call both `handle.unmount()` and `mounted.dispose()` (or use `mountSurface(...)` / `routerOutlet(...)`, whose `unmount()`/`dispose()` cleans up both). |
