---
name: uivm
description: Build, query, render, route, secure, and debug full-stack reactive apps with `@doeixd/uivm` (UI View Maintenance) — the unified single-graph Incremental View Maintenance runtime built on TanStack DB, Effect (`AsyncResult` + `Schema`), and SolidJS 2.0. Use whenever working with `@doeixd/uivm` or its subpaths (`/core`, `/client`, `/server`, `/dom`, `/router`, `/solid-router`, `/devtools`, `/testing`, `/drizzle`, `/rpc`), declaring `table`/`localTable`/`localSingleton`/`createDb`, authoring `defineView`, `fragment`, `defineSurface`, optimistic `tx.batch`/`patch`/`upsert`, `mounted.loadMore`, `client.park` BFCache, `client.presence`, `createUndoHistory`, `defineUrlState`/`urlParam`, SolidJS 2.0 `h.keyedList`/`h.matchEntry`/`h.matchOne`/`createTxState`, nested `defineRouter`/`mountRouterOutlet`/`routerLink`, `@solidjs/router` 2.x `createSolidRouterBridge`, SSE/WebSocket/Effect RPC/offline/multi-tab transports, Drizzle `createDrizzlePersistence`/lazy `loadSubset`/multi-node `pubsub`, RLS `scope`/`authorize`, SSR `dehydrateCut`/`hydrateClient`, or `mountDevtools`.
license: MIT
metadata:
  author: doeixd
  version: "0.1.0"
  repository: "https://github.com/doeixd/uivm"
---

# `@doeixd/uivm` — UI View Maintenance

One live relational query graph runs from server tables through a cut-line planner into a fine-grained **SolidJS 2.0** DOM sink (no JSX compiler, no VDOM, no component state, no REST boilerplate, no N+1 subscriptions).

Two concepts stay explicit in every type:
1. **Table ownership** — `table()` (server-owned, left of the cut line) vs. `localTable()` / `localSingleton()` (browser-owned, right of the cut line, synchronous commits).
2. **Epistemic state** — every view row is an Effect `AsyncResult<A, E>` (`Initial`, `Success` with `waiting`, or `Failure` with `previousSuccess`).

---

## Subpath Imports (ESM-only, `"sideEffects": false`)

Always prefer narrow subpaths in application code so bundlers tree-shake server code out of browser bundles and optional integrations out of core bundles:

| Import Path | Use For |
|---|---|
| `@doeixd/uivm/core` | `AsyncResult`, `Cause`, `Option`, `Schema`, `Equal`, wire `DeltaFrame` codecs, `LiveStream`, `Ivm*Error` classes & `isIvm*Error` guards, `mapEntry`/`matchesFilter`/`liftInnerJoin`/`liftLeftJoin`. |
| `@doeixd/uivm/client` | Browser runtime: `table`, `localTable` (`persist`, `broadcast`), `localSingleton`/`localAtom` (callable & auto-tracked!), `createDb` (`broadcast`, `persist`, `client.db.x.stream`), `defineView`, `defineDerivedView` (client-side filter/enrich views), `validateTableRow`, `defineUrlState`/`urlParam`/`syncUrlTable`, `createUndoHistory`, `fragment`/`includeFragment`, `defineSurface`/`withRequirements`/`service`, `createClient` (`status`, `park`, `presence`, `localStream`, `mounted.loadMore`), `hydrateClient`/`dehydrateClient`, transports (`onAuthExpired`, `@resync`), `createOfflineTransport`, `attachBroadcastSync`, `createBroadcastTabTransport`, `persistLocalTable`. |
| `@doeixd/uivm/server` | Server runtime: `table`, `localTable`, `defineView`, `fragment`, `defineSurface`, `createServer` (`persistence`, `loadSubset`, `subsetIdleTtlMs`, `pubsub`), `createMemoryPubSub`, `createPostgresPubSub`, `createRedisPubSub`, `dehydrateCut`, `createInMemoryTransport`, `createTransportFromSocket`, `createSseTransportHandler` (`maxHistoryFrames`). |
| `@doeixd/uivm/dom` | SolidJS 2.0 core-only `h` proxy (`h.div`, `h.Class`, `h.OnClick`, `h.keyedList`, `h.list` with thunk/localTable support, `h.matchEntry`, `h.matchOne`, `h.matchError`, `h.when`, `h.text`, `h.portal`, `h.ref`, `h.bindInput`, `h.bindCheckbox`, `h.bindSelect`), auto-tracked reactive bridge, `createDraft`, `useValue`, `useStream`, `mount`, `mountSurface`, `createSurfaceOutlet`, `createTxState`, `flush`, `untrack`, `onCleanup`, `activeKeyedListCount`. |
| `@doeixd/uivm/router` | Zero-dep type-safe nested router (`defineRoute`, `defineRouter` with `.views`, `createRouter`, `mountRouterOutlet`, `routerOutlet`, `routerLink` with `activeIds`) with persistent layouts, auto-tracked `router.current()`/`isActive()`, parallel async `loader()`s, `prefetchAll()`, live `client.park()` BFCache, scroll restoration, and one-line SSR `dehydrate()`. |
| `@doeixd/uivm/solid-router` | Zero-dep `@solidjs/router` 2.x adapter (`createSolidRouterBridge`, `withUivmRoute`, `createSolidRoutePreload`, `syncSolidRouterState`, `useIvmView`, `useIvmSurface`, `dehydrateSolidRouter`) preserving `Router.paths` literal types, `intentPreload()`, live BFCache on unmount, and SSR dehydration. |
| `@doeixd/uivm/ssr` | Zero-dep server HTML SSR & streaming (`renderToHtml`, `renderToHtmlStream`, `createSsrDocument`, `escapeHtml`) — renders `h` / `mountRouterOutlet` on Node/Workers without jsdom or `@solidjs/web`, paired with zero-flash `hydrate()`. |
| `@doeixd/uivm/devtools` | Zero-dep floating DevTools drawer (`mountDevtools(client)`). Import only in dev. |
| `@doeixd/uivm/rpc` | Optional Effect RPC (`effect/rpc`) adapter: `IvmRpcGroup`, `createRpcServerBridge`, `createTransportFromRpcClient`. |
| `@doeixd/uivm/drizzle` | Structural Drizzle ORM seam (`tableFromDrizzle`, `createDrizzlePersistence`, `drizzleWhereAst`, `drizzleOrderBy`, `drizzleLoadSubset`) — zero runtime `drizzle-orm` dependency. |
| `@doeixd/uivm/testing` | `createMemoryHarness`, `fixture`, `ViewRow`. |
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
import { untrack } from "solid-js";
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
              h.keyedList(untrack(() => todo().comments), {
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

- **Start simple, scale optionally:** Raw `defineView` + `client.mount` + `mount` is the complete core. Opt into `createDb` for table-bound mutations (`client.db.todos.patch`), `defineDerivedView` / `defineDerivedValue` for zero-extra-cut client projections & KPIs, `fragment` / `includeFragment` for Fate/GraphQL-style co-located field selection under one cut, and `defineSurface` (`views`, `values`, `writes`, `state`, `services`) / `mountSurface` for upward-composed multi-view `preload`, SSR `dehydrate`, and typed DI. Use `effect()` for auto-tracked side effects, `mounted.values()` / `.first()` for unwrapped row reads, and `txState.patch` / `draft.insert` for schema-validated writes.
- **Transport selection:**
  - Tests / local demos → `createInMemoryTransport()` (or `createMemoryHarness` from `@doeixd/uivm/testing`).
  - Standard HTTP/serverless (Node, Bun, Deno, Workers, Next/Hono) → `createSseTransportHandler` + `createSseTransport` (automatic backoff reconnect + `Last-Event-ID` / `?lastWatermark=` resume).
  - Existing WebSocket → `createTransportFromSocket(ws)`.
  - Effect ecosystem (WS, HTTP/NDJSON, Workers, binary `SchemaBinary`) → `@doeixd/uivm/rpc` (`IvmRpcGroup`, `createRpcServerBridge`, `createTransportFromRpcClient`).
  - Offline resilience & multi-tab → wrap with `createOfflineTransport(base, { storage })`; add `attachBroadcastSync(client)` for local tables or `createBroadcastTabTransport({ role: "leader" | "follower" })` to share one upstream connection.
- **Persistence & Drizzle:** Use `@doeixd/uivm/drizzle` (`tableFromDrizzle`, `drizzleWhereAst`, `drizzleOrderBy`, `drizzleLoadSubset`) to derive typed tables and query plans with zero runtime `drizzle-orm` dependency.

---

## Key Architectural Rules ("Why" Matters)

- **Why `table` vs `localTable` splits the cut line:** `defineView` analyzes TanStack DB's IR once. Equi-joins (`eq(server.col, local.col)`) become parameterized server cut predicates (`params`), pushing pure-server filters, server joins, correlated `include()`s, and root-column `orderBy + limit (+ overscan)` onto the server so only matching rows cross the wire in **1 multiplexed `DeltaFrame` stream** (never N+1).
- **Why `untrack(() => todo().comments)` is used for nested `h.keyedList`:** `h.matchEntry` backs `Success` object rows with a column-granular SolidJS 2.0 `createProjection` store (marking nested `LiveStream` instances with `markRaw`). Wrapping the one-time lookup of the stable child `LiveStream` in `untrack(...)` avoids subscribing to projection reads at setup time so the nested list stays mounted across parent field updates and auto-disposes when its parent key leaves.
- **Why Node scripts using `@doeixd/uivm/dom` need `--conditions=browser`:** `solid-js` 2.0 exports a non-reactive SSR stub under default Node export conditions and its reactive runtime under `"browser"`. Vite/browsers resolve `"browser"` automatically; standalone `node` scripts with Happy-DOM must run `node --conditions=browser script.mjs`.
- **Why RLS `scope` filters before `limit`:** Server cuts inject `scope` as a `rootFilter` (`fnWhere`) inside the root live query *before* `orderBy`/`limit`. Filtering after `limit` would starve Tenant B's page whenever Tenant A owns the top-K rows.
- **Why `tx.batch` commits under 1 LSN:** `client.tx.batch(tx => ...)` emits one `mutateBatch` message. The server runs all async `authorize` hooks first, then validates and commits all table changes synchronously under **1 LSN increment** and 1 `@ack` frame—eliminating TOCTOU races and rolling back all optimistic overlays atomically on any failure.
- **Why SSR snapshots are confirmed-only:** `dehydrateCut` and `dehydrateClient` read confirmed base rows (never in-flight optimistic overlays) and validate snapshots strictly via `hydrateClient`, throwing `IvmHydrationError` on malformed input.

---

## When to Read Which Reference

| Task / Topic | Read Reference |
|---|---|
| Cut-line planner (`CutPlan`, `overscan`, `params`), wire `DeltaFrame` codecs, `AsyncResult` lifts, `Ivm*Error`, SSR hydration, `preload`, TLA+ invariants (`paramEpoch`, `clientSeq` idempotency, batch atomicity) | [references/architecture-and-protocol.md](references/architecture-and-protocol.md) |
| `table`, `localTable`, `localSingleton`/`localAtom`, `createDb`, `defineView`, aggregates (`groupBy`/`count`/`sum`), `mounted.one`/`count`, `fragment`/`includeFragment`, `defineSurface`/`withRequirements`/`service`, `tx.patch`/`upsert`/`batch`, escape hatches | [references/queries-fragments-surfaces.md](references/queries-fragments-surfaces.md) |
| SolidJS 2.0 `h` proxy API, column-granular `createProjection` rows, `h.keyedList`/`h.list`/`h.matchEntry`/`h.matchOne`/`h.matchError`/`h.when`/`h.portal`/`h.Ref`/`h.bindInput`/`h.bindCheckbox`, `mount`/`mountSurface`/`flush`, `@doeixd/uivm/devtools`, Solid 2.0 gotchas | [references/dom-and-devtools.md](references/dom-and-devtools.md) |
| In-memory / WebSocket / SSE (`createSseTransport` + `onAuthExpired` + `@resync`), `@doeixd/uivm/rpc`, `createOfflineTransport`, `attachBroadcastSync`, `createDrizzlePersistence`, lazy `loadSubset`, multi-node `pubsub`, `client.presence`, `createUndoHistory`, `mounted.loadMore`, RLS/Effect Schema v4 | [references/transports-security-persistence.md](references/transports-security-persistence.md) |
| Nested `@doeixd/uivm/router` (persistent layouts, parallel `loader()`s, `routerLink`, live BFCache `client.park()`, scroll restore, SSR `dehydrate`), `@doeixd/uivm/solid-router` (`@solidjs/router` 2.x bridge), typed URL state (`defineUrlState`, `urlParam`, `syncUrlTable`) | [references/routing-bfcache-url.md](references/routing-bfcache-url.md) |

---

## Common Pitfalls

| Pitfall / Symptom | Cause | Fix |
|---|---|---|
| Row DOM never updates after initial render | Reading `entry()` or `todo().title` eagerly inside `render` / `onSuccess` instead of inside a reactive closure | Wrap dynamic reads in thunks: `h.text(() => todo().title)`, `h.Class(() => ...)`, `h.Checked(() => todo().done)`. |
| `h.OnInput` / `h.OnChange` receives a string/boolean instead of an `Event` | By design, `OnInput` and `OnChange` unpack `(value, event)` as `(string \| boolean, Event)`; other `On*` handlers pass `(event)` | Use `h.OnInput((value, e) => ...)` / `h.OnChange((checked: boolean, e) => ...)`, or use `h.bindInput` / `h.bindCheckbox`. |
| Solid effects never fire in a standalone Node + Happy-DOM script | Node loaded `solid-js` 2.0's non-reactive SSR export instead of its browser runtime | Run with `node --conditions=browser ...` (or configure Vitest with browser conditions). |
| DOM assertion immediately after `setSignal(...)` sees stale text | SolidJS 2.0 batches effects onto microtasks | Call `flush()` (imported from `@doeixd/uivm/dom`) before synchronous DOM assertions. |
| Async `authorize` throws on `server.insert()` / `server.update()` | Direct server API methods are synchronous; async `authorize` is only supported for client-originated wire mutations | Keep `authorize` sync if using `server.insert/update/delete`, or use async `authorize` only with client `tx` mutations. |
| Bundle pulls server code into browser | Importing from `@doeixd/uivm` umbrella or `@doeixd/uivm/server` in browser modules | Import client code from `@doeixd/uivm/client`, DOM from `@doeixd/uivm/dom`, and DevTools from `@doeixd/uivm/devtools` (dev-only). |
| `defineView` with `.limit(N)` but no `.orderBy()` fails or orders weirdly | TanStack DB requires an `orderBy` with `limit`; uivm falls back to root PK ascending only when `orderBy` is empty | Always specify an explicit `.orderBy(...)` on root columns for predictable server-side top-K cuts. |
| Forgetting to dispose views/handles leaks server cuts or Solid owners | `client.mount(view)` and `mount(...)` hold live subscriptions until disposed | Call both `handle.unmount()` and `mounted.dispose()` (or use `mountSurface(...)`, whose `unmount()` disposes both). |
