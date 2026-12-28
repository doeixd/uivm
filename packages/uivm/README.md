# `@doeixd/uivm`


**UI View Maintenance — write one live relational query, stream minimal deltas straight from your database to the DOM.**

`@doeixd/uivm` lets your server and browser share a single reactive relational query. A cut-line planner splits server work from browser work automatically, multiplexes minimal row deltas over one connection, and patches exact DOM properties in place with fine-grained **SolidJS 2.0** reactivity.

- **No component state** — derive UI directly from live relational views.
- **No REST endpoints or cache wiring** — mutations and queries flow over one typed delta protocol.
- **No VDOM diffing** — column-granular projections patch only the changed text node or attribute.
- **No N+1 subscriptions** — joins, nested collections, and aggregates stream through one shared cut.

## Why UIVM?

Most web apps are written three separate times:

- **Server:** write endpoints, pagination, joins, and cache invalidation.
- **Client data layer:** fetch JSON, normalize stores, wire optimistic updates, and roll them back on error.
- **UI components:** copy rows into local state, manage subscriptions, and diff virtual DOM trees on every update.

Every new filter, sort order, or nested relation means updating all three layers and keeping them in sync.

**UIVM treats your UI as an incrementally maintained relational view.** You declare *what data a screen needs* once, and keep only two boundaries explicit in your types:

1. **Where data lives** — `table()` (server-owned) vs. `localTable()` / `localSingleton()` (browser-owned routes, filters, and drafts).
2. **What is known about a row right now** — every row is an Effect `AsyncResult<Row, Error>` (`Initial`, `Success` with `waiting`, or `Failure` with `previousSuccess` for automatic rollback).

```text
  Server Tables (SQL / memory)          Local Tables (route, filters, drafts)
  [todos]  [comments]                   [route]
        │                                     │
        ▼                                     │
  ┌────────────────────────┐                  │
  │   Shared Server Cut    │ ◄── route.projectId (incremental reactive param)
  │ joins • agg • top-K    │                  │
  └───────────┬────────────┘                  │
              │ 1 multiplexed DeltaFrame      │
              ▼                               ▼
  ┌───────────────────────────────────────────────────┐
  │          Client Live Query (TanStack DB)          │  O(Δ) mirrors + optimistic writes
  └────────────────────────┬──────────────────────────┘
                           │ keyed AsyncResult deltas
                           ▼
  ┌───────────────────────────────────────────────────┐
  │       Fine-Grained DOM Sink (SolidJS 2.0)         │  0 sibling renders • auto-cleanup
  └───────────────────────────────────────────────────┘
```

## Quick Start in 60 Seconds

### 1. Declare your tables

Separate server-owned data from browser-owned UI state. Validation and authorization live directly on the table definition.

```ts
import { table, localSingleton } from "@doeixd/uivm/client";

interface Todo {
  id: string;
  projectId: string;
  title: string;
  done: boolean;
}

export const todos = table<Todo>("todos", {
  key: "id",
  validate: (row) => row.title.trim().length > 0,
  authorize: ({ op }) => op !== "delete",
});

// Browser-owned state (first-class TanStack DB table, zero dummy id boilerplate)
export const route = localSingleton("route", { projectId: "p1" });
```

### 2. Define one shared view

Join server tables and browser state in a single TanStack DB query. The planner compiles `eq(todo.projectId, r.projectId)` into a parameterized server cut so only matching rows ever cross the wire.

```ts
import { defineView, eq } from "@doeixd/uivm/client";

export const projectTodos = defineView({
  name: "projectTodos",
  tables: { todos, route },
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
      }))
      .orderBy(({ todos: todo }) => todo.id),
});
```

### 3. Connect, render, and mutate

`h` is a strictly typed, zero-JSX SolidJS 2.0 proxy. `render` executes **once per row key**—subsequent updates patch only the affected DOM property in place.

```ts
import { createClient, createInMemoryTransport } from "@doeixd/uivm/client";
import { createServer } from "@doeixd/uivm/server";
import { h, mount } from "@doeixd/uivm/dom";

const transport = createInMemoryTransport(); // swap for SSE, WebSocket, or Effect RPC

const server = createServer({
  transport: transport.server,
  views: [projectTodos],
  tables: [todos],
  initialData: {
    todos: [{ id: "t1", projectId: "p1", title: "Ship live query", done: false }],
  },
});

const client = createClient({
  transport: transport.client,
  views: [projectTodos],
  localTables: [route],
});

const mounted = client.mount(projectTodos);

mount("#app", () =>
  h.list(mounted, {
    tag: "ul",
    empty: () => h.li("No tasks in this project yet."),
    render: (entry, key) =>
      h.li([], [
        h.matchEntry(entry, {
          onInitial: () => h.span("Loading…"),
          onFailure: (cause) =>
            h.matchError(cause, {
              IvmAuthError: () => h.span("Permission denied"),
              IvmValidationError: (e) => h.span(e.message),
              _: () => h.span("Could not save"),
            }),
          onSuccess: (todo, res) => [
            h.input([
              h.Type("checkbox"),
              h.Checked(() => todo().done),
              h.OnChange((done: boolean) => {
                client.tx.patch(todos, key, { done });
              }),
            ]),
            h.span(h.text(() => todo().title)),
            h.small(h.text(() => (res().waiting ? "saving…" : "saved"))),
          ],
        }),
      ]),
  }),
);

// Switch projects: existing rows mark `waiting: true` until the new cut lands,
// then swap atomically with 0 extra subscriptions and 0 server query rebuilds.
client.singleton(route).set({ projectId: "p2" });
```

What happens automatically on each interaction:

- **Optimistic writes with typed rollback:** toggling a checkbox updates *only* that checkbox and its `"saving…"` text immediately, sends a ~625 B delta, and rolls back with a typed `Failure` if `validate` or `authorize` rejects it.
- **Zero sibling work:** updating 1 row in a 10,000-row list never scans the other 9,999 rows, never re-runs `render`, and never re-evaluates `() => todo().title`.
- **Cascading disposal:** when a row leaves the view, its Solid reactive root and any nested lists clean up automatically.

## Get Started

### Install

```bash
npm install @doeixd/uivm
```

### Start from a template

Run **Pulse**, the full-stack issue tracker template (**Vite+**, **Drizzle ORM**, **SQLite**, **SolidJS 2.0**, HTML SSR, nested routing, live BFCache, offline replay, RBAC, and DevTools):

```bash
git clone --depth 1 https://github.com/doeixd/uivm.git
cd uivm && npm install && npm run build
cd examples/fullstack-vite-plus && npm install && npm run dev
```

Or scaffold just a starter directory with `degit`:

```bash
# Full-stack Vite+ + Drizzle + SQLite + SolidJS 2.0 template
npx degit doeixd/uivm/examples/fullstack-vite-plus my-uivm-app

# JSX + @solidjs/router 2.x starter
npx degit doeixd/uivm/examples/solid-router-starter my-solid-uivm-app
```

### Using an AI coding agent?

Install the bundled [Agent Skill](https://github.com/doeixd/uivm/tree/main/skills/uivm) with progressive-disclosure reference guides:

```bash
npx skills add doeixd/uivm --skill uivm
```

## Capabilities

Start with just `table`, `defineView`, `createClient`, `createServer`, and `mount`. Everything else is opt-in, tree-shakeable (`"sideEffects": false`), and built on the same primitives:

- **Unified auto-tracked reactivity (zero `createSignal` glue):** Singletons (`client.db.filters().status`), `client.status()` (`online`, `queuedMutations`, `pendingMutations`, `activeCuts`, `watermark`), `router.params()`, `mounted.count()`, `mounted.loading()`, `mounted.hasMore()`, `mounted.values()` / `.first()`, `client.presence(room)` (`peers()`, `count()`, `others()`), `createUndoHistory` (`canUndo()`, `canRedo()`), and `localTable` streams (`h.list(client.db.toasts, ...)`) auto-track natively inside `h.*` and `effect()`, while `h.list(() => todo().comments, ...)` auto-untracks nested `include()` streams.
- **Client-side derived views & KPIs (`defineDerivedView` / `defineDerivedValue`):** Filter, enrich, or compute scalar aggregates right of the cut line with **0** extra server cuts and **0** round-trips on local filter edits — with full `AsyncResult` preservation and `defineSurface({ views, values, actions })` / SSR `dehydrate` support.
- **Schema defaults, per-field `rules`, progressive forms, fault isolation, hotkeys & accessible modals:** Declare context-aware `defaults(partial)`, `rules`, `defaultId`, and `versionColumn` once on `table()` (shared across `client.tx.insert`/`upsert`/`batch`, `client.db.*.insert`, `draft.insert`, `server.insert`, and `createFormHandler` with automatic `trim` & `emptyAsUndefined`) and `maxRows` / `ttlMs` on `localTable()` for bounded FIFO & auto-expiring local tables (1-line toast notifications); `createDraft` (`field()`, `select()`, `formAttrs()`, `insert()`, `error()`, `isDirty()`, `dirtyFields()`) pairs with `createFormHandler` for zero-JS `FormData` → `303` PRG fallback + instant optimistic submits; `createTxState` (`patch()`, `insert()`, `field()` for inline row editing with `trim`/`parse`/`debounceMs`, `conflict()`, `resolveConflict()`), debounced `h.bindInput(..., { debounceMs })`, `bindHotkeys` (single combos & 2-key chords, SSR-safe with auto-cleanup), `h.show` (node-preserving conditional rendering for DOM + SSR), `h.list({ loading, empty, render })` + `h.intersect` infinite scroll, `h.catchError` error boundaries, and accessible `h.dialog` (LIFO Escape stack, focus trap, focus restoration).
- **Typed non-CRUD actions & optimistic concurrency:** `defineAction` / `implementAction` multiplexes domain commands over the same transport with Standard Schema validation, `authorize`, causal watermark ordering, and offline non-idempotent safety; `versionColumn` adds automatic version increments and RLS-safe `IvmConflictError` detection + recovery.
- **Nested relations & co-located UI:** Use TanStack DB's `include()` inside `defineView` (plus declarative `params: { projectId: param.string() }` and `defaultId: createId`)—or co-locate component fields with `fragment`, `includeFragment`, `defineSurface`, and `mountSurface`—so parent and child rows stream together over **1 multiplexed cut**.
- **Incremental server scalability:**
  - **Shared query arrangements:** Concurrent clients subscribing to the same `(view, params, limit, scopeKey)` share **1** ref-counted server query graph with automatic fan-out and tenant-level RLS isolation via `scopeKey`.
  - **Reactive parameter relations:** `updateParams()` mutates server parameter relations in place with **0** query-graph rebuilds.
  - **Server-side `groupBy` pushdown:** Pure-server aggregates (`count`, `sum`, `avg`, `min`, `max`) execute incrementally on the server and ship only group rows over the wire and in SSR snapshots.
  - **Wire & memory controls:** `wireProjection: "minimal"`, lazy `loadSubset` with idle eviction, incremental `mounted.loadMore(delta)` + `hasMore()`, and multi-node `pubsub` (Postgres `LISTEN/NOTIFY` / Redis).
- **Unified fullstack server, one-call browser/Node bootstrap, SSR & Vite plugin:** Bootstrap browser apps in one call with `createBrowserClient(db, { router, offline, broadcast, hydrate })` (`@doeixd/uivm/client`); wire server transport lazily with `server.attachTransport()` (optional `ServerConfig.transport`), mount `/events`, `/control`, `/form/*`, `/ssr`, CORS, custom routes, and HTML SSR in one call with `createUivmHandler` + Edge-safe `toNodeHandler`, and launch standalone production Node servers with static asset serving + graceful shutdown via `startNodeServer` & `createStaticHandler` (`@doeixd/uivm/node`, keeping `/server` 100% Edge-safe); render `h` trees + merged route/`useHead` tags to buffered or streaming `Response`s (with automatic 301/302 redirects, 404s, and XSS/`$&`-safe template splicing) via `createSsrRenderer` (`@doeixd/uivm/ssr`) + `hydrateFromWindow(client)`, and configure SolidJS 2.0 `"browser"` conditions, `resolve.dedupe`, dev middleware, and live SSR HTML transforms with `uivmVitePlugin` (`@doeixd/uivm/vite`).
- **Single-definition routing, lazy surfaces, live BFCache & URL state:** Define routes once in shared code and attach eager or code-split `LazySurface` factories (`() => import("./pages/SettingsPage.js")`) on the client with compile-time checked `routerDef.withSurfaces(...)` (auto-recomputing `routerDef.views`, hover pre-warming lazy chunks, plus `loadingFallback`, `transitionHoldMs`, and `errorSurface`), alongside persistent nested layouts, `beforeEnter` guards, `redirect()`, `notFound()` / `notFoundSurface`, `routerDef.resolve()`, `router.block` / `blockNavigation`, route `head`, parallel `loader()`s + `router.invalidateLoader()`, `routerOutlet`, reactive `routerLink` `params`/`query` accessors, `router.params()`, `client.park()` live BFCache, `@doeixd/uivm/solid-router` for `@solidjs/router` 2.x, and `defineUrlState` / `urlParam`.
- **Persistence, external TanStack DB collections, session hygiene, resilience & DX:** Plug **any** TanStack DB `Collection` (`@tanstack/electric-db-collection`, `@tanstack/powersync-db-collection`, `@tanstack/query-db-collection`, PGlite, IndexedDB) directly into UIVM via client-side `fromCollection(name, collection)` / `localTable(name, { collection })` or server-side `createServer({ collections })` (external writes stream automatically through joins, aggregates, RLS `scope`, and SSR `dehydrateCut` without destroying user-owned collections); `createSqlitePersistence(db, bindings, { autoMigrate, wal })` for `node:sqlite`, `better-sqlite3`, and `bun:sqlite` (`ensureTables`, `seedIfEmpty`, synchronous `loadInitial`, `loadSubset`, transactional `persist`) alongside `createDrizzlePersistence` / `tableFromDrizzle`; `client.resetSession({ clearLocal, storagePrefix })` for logout/tenant switches; declarative `persist`, `broadcast`, `maxRows`, and `ttlMs` traits on `localTable`/`localSingleton`; browser `online`/`offline` & `visibilitychange` auto-recovery; SSE/WebSocket/Effect RPC transports; offline FIFO replay; ephemeral `client.presence(room)`; `createUndoHistory`; row-level security `scope`; `@doeixd/uivm/testing` (`createMemoryHarness`, `resolveTestSurface`); and floating `mountDevtools(client)`.

<details>
<summary><strong>Built on three foundations (not reinvented from scratch)</strong></summary>

| Layer | Powered By | What You Get |
|---|---|---|
| **Relational IVM & Optimistic Tx** | **`@tanstack/db`** | SQL-like live queries (`where`, `innerJoin`, `leftJoin`, `orderBy`, `limit`, `groupBy`, `include()`), eager `BasicIndex` indexing, synchronous local tables, and optimistic transactions with rollback. |
| **Epistemic State & Protocol** | **`effect`** (`AsyncResult` + `Schema`) | `AsyncResult` (`Initial` / `Success` / `Failure`), typed tagged domain errors (`IvmAuthError`, `IvmValidationError`, …), and BigInt/Error-safe wire codecs. |
| **Fine-Grained DOM Sink** | **`solid-js` 2.0** *(core only)* | Strictly typed `h` proxy API, column-granular `createProjection` rows, `h.keyedList` with `O(1)` in-place updates, and cascading owner cleanup. |

</details>

<details>
<summary><strong>All 14 tree-shakeable subpath exports (<code>"sideEffects": false</code>)</strong></summary>

| Import Path | Purpose |
|---|---|
| `@doeixd/uivm` | Full umbrella (`core` + `planner` + `dom`) |
| `@doeixd/uivm/client` | Browser runtime (`createBrowserClient`, `table` with `defaults(partial)`/`rules`, `localTable` with `maxRows`/`ttlMs`/`collection`, `fromCollection` for external TanStack DB collections, `localSingleton`, `applyTableDefaults`, `createDb`, `defineView`, `param`, `defineDerivedView`, `defineDerivedValue`, `defineAction`, `createClient`, `hydrateFromWindow`, `client.status`, `client.resetSession`, transports, offline/multi-tab sync, URL state, undo/redo) |
| `@doeixd/uivm/server` | Edge-safe server runtime (`createServer` with optional `transport`, `attachTransport`, & external TanStack DB `collections`, `createUivmHandler`, `toNodeHandler`, `implementAction`, `createFormHandler` with `trim`/`emptyAsUndefined`, `dehydrateCut`, SSE/WS handlers, Postgres/Redis pubsub) |
| `@doeixd/uivm/node` | Node-only production server utilities (`startNodeServer`, `createStaticHandler`, `toNodeHandler`) — uses `node:fs`/`node:http`/`node:path` while keeping `/server` 100% Edge-safe |
| `@doeixd/uivm/dom` | SolidJS 2.0 `h` proxy, `effect`, `useHead`, `bindHotkeys`, `createDialog`, `createDraft`, `createTxState` (`txState.field`, `patch`, `insert`, `conflict`), `h.show`, `h.list`, `h.catchError`, `h.dialog`, `h.intersect`, `h.matchEntry`, `h.matchOne`, `h.matchError`, `mount`, `hydrate`, `mountSurface` |
| `@doeixd/uivm/ssr` | Zero-dependency HTML SSR, `createSsrRenderer` (`render`, `injectTemplate`, `toResponse` buffered & streaming), isomorphic head (`renderToHtmlWithHead`, `renderHeadToHtml`), & Web `ReadableStream` renderer |
| `@doeixd/uivm/vite` | Zero-dependency Vite plugin (`uivmVitePlugin`) configuring SolidJS 2.0 `"browser"` conditions, `resolve.dedupe`, dev middleware, & live SSR `transformIndexHtml` |
| `@doeixd/uivm/router` | Type-safe nested router (`defineRoute`, `defineRouter`, `withSurfaces`, `LazySurface`, `redirect`, `notFound`, `blockNavigation`, `routerOutlet` with `loadingFallback` / `transitionHoldMs`, `mountRouterOutlet`, `routerLink` with reactive `params`/`query` accessors, live BFCache) |
| `@doeixd/uivm/solid-router` | `@solidjs/router` 2.x adapter (`createSolidRouterBridge`) |
| `@doeixd/uivm/core` | Wire `DeltaFrame` schemas, `AsyncResult` lifts, `LiveStream`, `Ivm*Error` classes |
| `@doeixd/uivm/drizzle` | Structural Drizzle ORM & SQLite helpers (`tableFromDrizzle`, `createDrizzlePersistence`, `createSqlitePersistence`, `drizzleLoadSubset`) |
| `@doeixd/uivm/rpc` | Optional Effect RPC (`effect/rpc`) transport adapter |
| `@doeixd/uivm/devtools` | Zero-dependency floating DevTools overlay (`mountDevtools`) |
| `@doeixd/uivm/testing` | Deterministic `createMemoryHarness`, `createTestApp`, `resolveTestSurface`, & `fixture` helpers |

</details>

## Performance & Verification

Measured with `npm run bench` (Node.js v26.5.0):

| Metric | Result |
|---|---|
| 1-row mutation E2E on **1,000-row** live view (avg of 50) | **0.98 ms** (`0` full scans) |
| 1-row mutation E2E on **10,000-row** live view (avg of 50) | **0.59 ms** (`0` full scans) |
| Wire delta vs. full refetch (1k / 10k rows) | **625 B** vs. 129.1 KB (**99.5%**) / 1,301 KB (**99.95%**) |
| Incremental `updateParams` on 2,000-row top-25 cut (avg of 20) | **9.09 ms** (**0** query rebuilds) |
| Server-side `groupBy` pushdown (10,000 rows → 5 group counts) | **1,120 B** vs. 891 KB (**99.88% smaller**) |
| Live `loadMore(25)` incremental expansion (25 → 50 rows) | **11.56 ms** |
| BFCache `client.park()` Back adoption | **0.12 ms** (`0` extra server subscribes) |

- **True end-to-end `O(Δ)`:** Every stage—TanStack DB IVM, shared server arrangements, wire frames, client `subscribeChanges` reconciliation, DOM `orderVersion` fast path, and SolidJS 2.0 `createProjection` leaf updates—scales with the size of the delta (`Δ`), not the size of the view.
- **Formally checked & differentially tested:** Critical wire and server protocols (`paramEpoch` transitions, in-flight param updates, shared arrangements, server aggregate pushdown, atomic `tx.batch`, offline queue replay, SSE `@resync`, and persistence visibility) are model-checked with TLA+ (`tla-ts`), and the cut-line planner is verified by a differential semantic-equivalence oracle (including a 60-step randomized fuzzer) against full-data local TanStack DB execution.

## Examples & Documentation

- [**Pulse Full-Stack Template**](https://github.com/doeixd/uivm/tree/main/examples/fullstack-vite-plus) — Vite+, Drizzle ORM, SQLite, SolidJS 2.0, HTML SSR, nested router + BFCache, RBAC, Effect Schema validation, Vim chords, and DevTools.
- [**Solid 2.0 + `@solidjs/router` Starter**](https://github.com/doeixd/uivm/tree/main/examples/solid-router-starter) — JSX + `@solidjs/router` 2.x integration with `intentPreload()` and SSR.
- [**Interactive Browser Demo**](https://github.com/doeixd/uivm/tree/main/examples/browser-demo) — Toggle latency, inspect live render counts (`render #1`), optimistic rollbacks, and route cuts (`npm run demo`).
- [**Headless Examples**](https://github.com/doeixd/uivm/tree/main/examples) — Todo + SSR (`npm run example:todo`), SQLite + Drizzle (`npm run example:sqlite`), and standalone SSE server.
- **Reference Guides:** [Architecture & Protocol](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/architecture-and-protocol.md) · [Queries, Fragments & Surfaces](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/queries-fragments-surfaces.md) · [DOM & DevTools](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/dom-and-devtools.md) · [Transports, Persistence & Security](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/transports-security-persistence.md) · [Routing, BFCache & URL State](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/routing-bfcache-url.md) · [Changelog](https://github.com/doeixd/uivm/blob/main/CHANGELOG.md)

## Development

```bash
npm install
npm run check   # Build all workspaces (tsc -b) and run full Vitest suite (117 tests)
npm run size    # Verify gzipped bundle size budgets across all 8 browser entrypoints
npm run bench   # Run reproducible 1k/10k-row E2E, wire-size, aggregate, loadMore & BFCache benchmarks
```

MIT © [doeixd](https://github.com/doeixd)
