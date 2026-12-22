# `@doeixd/uivm`

**UI View Maintenance — write one relational query, stream deltas straight from your database to the DOM.**

`@doeixd/uivm` lets your server and browser share a single live relational query. A build-time cut-line planner splits server work from browser work automatically, streams only minimal row deltas over one connection, and patches exact DOM nodes with fine-grained **SolidJS 2.0** reactivity.

1. **<u>No component state.</u>**
2. **<u>No reducers or action boilerplate.</u>**
3. **<u>No REST endpoints.</u>**
4. **<u>No VDOM diffing.</u>**
5. **<u>No N+1 subscriptions.</u>**

---

## Why UIVM?

Most web apps are written three separate times:
- **Server:** write endpoints, pagination, joins, and cache invalidation.
- **Client data layer:** fetch JSON, normalize caches, wire optimistic updates, and roll them back on error.
- **UI components:** copy data into component state, subscribe to stores, and diff virtual DOM trees on every change.

Every new filter, sort order, or nested relation means updating all three layers and hoping they stay in sync.

**UIVM treats your entire UI as a single incrementally maintained view.** You describe *what data your screen needs* once, and keep only two things explicit in your types:

1. **Where data lives** — `table()` (server-owned) vs. `localTable()` / `localSingleton()` (browser-owned routes, filters, and drafts).
2. **What you know about a row right now** — every row is an Effect `AsyncResult<Row, Error>` (`Initial`, `Success` with `waiting`, or `Failure` with `previousSuccess` for rollback).

```text
  Server Tables (SQL / memory)          Local Tables (route, filters, drafts)
  [todos]  [comments]                   [route]
        │                                     │
        ▼                                     │
  ┌─────────────────┐                         │
  │   Server Cut    │ ◄── route.projectId ────┤  (parameterized live cut)
  │ joins • top-K   │                         │
  └────────┬────────┘                         │
           │ 1 multiplexed DeltaFrame stream  │
           ▼                                  ▼
  ┌──────────────────────────────────────────────┐
  │       Client Live Query (TanStack DB)        │  O(Δ) mirrors + optimistic writes
  └──────────────────────┬───────────────────────┘
                         │ keyed AsyncResult deltas
                         ▼
  ┌──────────────────────────────────────────────┐
  │    Fine-Grained DOM Sink (SolidJS 2.0)       │  0 sibling renders • auto-cleanup
  └──────────────────────────────────────────────┘
```

---

## How It Works (in 60 Seconds)

### 1. Declare your tables

Separate server-owned data from browser-owned UI state. Validation and authorization live right on the table.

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

// Browser-owned state (genuine TanStack DB table, zero dummy id boilerplate)
export const route = localSingleton("route", { projectId: "p1" });
```

### 2. Define one shared view

Join server tables and browser state in one TanStack DB query. The planner automatically turns `eq(todo.projectId, r.projectId)` into a parameterized server cut—only matching rows ever cross the wire.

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

`h` is a strictly typed, zero-JSX SolidJS 2.0 proxy. `render` runs **once per key**—updates patch only the affected DOM property in place.

```ts
import { AsyncResult } from "@doeixd/uivm/core";
import { createClient, createInMemoryTransport } from "@doeixd/uivm/client";
import { createServer } from "@doeixd/uivm/server";
import { h, mount } from "@doeixd/uivm/dom";

const transport = createInMemoryTransport(); // swap for SSE, WebSocket, or Effect RPC

const server = createServer({
  transport: transport.server,
  views: [projectTodos],
  tables: [todos],
  initialData: {
    todos: [{ id: "t1", projectId: "p1", title: "Ship v0.1", done: false }],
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

// Switch projects: existing rows flip to `waiting: true` until the new cut frame lands,
// then swap atomically with 0 extra subscriptions.
client.singleton(route).set({ projectId: "p2" });
```

What just happened behind the scenes:
- **Optimistic by default:** checking a box updates *only* that checkbox and its `"saving…"` label immediately, sends a ~600 B delta, and rolls back with a typed `Failure` if validation or `authorize` rejects it.
- **No sibling work:** toggling 1 row in a 10,000-row list never scans the other 9,999 rows, never re-runs `render`, and doesn't even re-evaluate `() => todo().title`.
- **Automatic cleanup:** when a row leaves the view, its Solid reactive root and any nested lists dispose automatically.

---

## Get Started

### Install

```bash
npm install @doeixd/uivm
```

### Start from a template

Launch the full-stack **Pulse** issue tracker (**Vite+**, **Drizzle ORM**, **SQLite**, **SolidJS 2.0**, HTML SSR, nested routing, live BFCache, offline queue, and DevTools):

```bash
# Clone & run locally right away
git clone --depth 1 https://github.com/doeixd/uivm.git && cd uivm && npm install && npm run build && cd examples/fullstack-vite-plus && npm install && npm run dev

# Or scaffold just the template folder
npx degit doeixd/uivm/examples/fullstack-vite-plus my-uivm-app
```

Prefer JSX with **`@solidjs/router` 2.x**?

```bash
npx degit doeixd/uivm/examples/solid-router-starter my-solid-uivm-app
```

### Using an AI coding agent?

Install the bundled [Agent Skill](https://github.com/doeixd/uivm/tree/main/skills/uivm) with progressive-disclosure reference docs:

```bash
npx skills add doeixd/uivm --skill uivm
```

---

## Grow Only When You Need It

The core (`table`, `defineView`, `createClient`, `createServer`, `mount`) is all you need to start. Everything else is opt-in, tree-shakeable, and built on the same primitives:

- **Nested relations without N+1:** Use TanStack DB's `include()` inside `defineView` (or co-locate fields with `fragment` / `defineSurface`)—parent and child rows stream together over **1 multiplexed cut**.
- **True HTML SSR & zero-flash hydration:** Render `h` trees and router outlets directly to HTML or a Web `ReadableStream` on Node/Workers via `@doeixd/uivm/ssr`, seed confirmed snapshots via `dehydrateCut` + `hydrateClient`, and hydrate atomically with `hydrate()`.
- **Routing, BFCache & URL state:** Use `@doeixd/uivm/router` (persistent nested layouts, parallel `loader()`s, hover prefetch, `client.park()` live BFCache) or `@doeixd/uivm/solid-router` for `@solidjs/router` 2.x, plus `defineUrlState` / `urlParam` to bind query params straight to `localSingleton` tables.
- **Production persistence & scale:** Plug in Drizzle ORM (`createDrizzlePersistence`, `tableFromDrizzle`), lazy `loadSubset` + idle eviction, multi-node `pubsub` (Postgres `LISTEN/NOTIFY` / Redis), **shared server query arrangements** (1 live graph fanned out across all users with the same view, params, and `scopeKey`), **incremental reactive parameter relations** (`0` query rebuilds on `updateParams`), **server-side `groupBy` aggregate pushdown**, incremental `mounted.loadMore(delta)`, ephemeral `client.presence(room)`, offline replay, multi-tab sync, row-level security (`scope`), and `wireProjection: "minimal"`.
- **Built-in DevTools:** Drop in `mountDevtools(client)` from `@doeixd/uivm/devtools` during development to inspect active cuts, server/client cut plans, watermarks, and live delta frames.

<details>
<summary><strong>Built on three foundations (not reinvented from scratch)</strong></summary>

| Layer | Powered By | What You Get |
|---|---|---|
| **Relational IVM & Optimistic Tx** | **`@tanstack/db`** | SQL-like live queries (`where`, `innerJoin`, `leftJoin`, `orderBy`, `limit`, `groupBy`, `include()`), eager `BasicIndex` indexing, synchronous local tables, and optimistic mutations with rollback. |
| **Epistemic State & Protocol** | **`effect`** (`AsyncResult` + `Schema`) | `AsyncResult` (`Initial` / `Success` / `Failure`), typed tagged domain errors (`IvmAuthError`, `IvmValidationError`, …), and BigInt/Error-safe wire codecs. |
| **Fine-Grained DOM Sink** | **`solid-js` 2.0** *(core only)* | Strictly typed `h` proxy API, column-granular `createProjection` rows, `h.keyedList` with `O(1)` in-place updates, and cascading owner cleanup. |

</details>

<details>
<summary><strong>All tree-shakeable subpath exports (12 entrypoints, <code>"sideEffects": false</code>)</strong></summary>

| Import Path | Purpose |
|---|---|
| `@doeixd/uivm` | Full umbrella (`core` + `planner` + `dom`) |
| `@doeixd/uivm/client` | Browser-only runtime (`table`, `localSingleton`, `createDb`, `defineView`, `createClient`, transports, offline/multi-tab sync, URL state, undo/redo) |
| `@doeixd/uivm/server` | Server-only runtime (`createServer`, `dehydrateCut`, SSE/WS handlers, Postgres/Redis pubsub) |
| `@doeixd/uivm/dom` | SolidJS 2.0 `h` proxy, `h.list`, `h.keyedList`, `h.matchEntry`, `h.matchOne`, `h.matchError`, `mount`, `hydrate`, `mountSurface` |
| `@doeixd/uivm/ssr` | Zero-dependency HTML SSR & Web `ReadableStream` renderer (`renderToHtml`, `renderToHtmlStream`) |
| `@doeixd/uivm/router` | Type-safe nested router (`defineRoute`, `defineRouter`, `mountRouterOutlet`, `routerLink`, live BFCache) |
| `@doeixd/uivm/solid-router` | `@solidjs/router` 2.x adapter (`createSolidRouterBridge`) |
| `@doeixd/uivm/core` | Wire `DeltaFrame` schemas, `AsyncResult` lifts, `LiveStream`, `Ivm*Error` classes |
| `@doeixd/uivm/drizzle` | Structural Drizzle ORM helpers (`tableFromDrizzle`, `createDrizzlePersistence`, `drizzleLoadSubset`) |
| `@doeixd/uivm/rpc` | Optional Effect RPC (`effect/rpc`) transport adapter |
| `@doeixd/uivm/devtools` | Zero-dependency floating DevTools overlay (`mountDevtools`) |
| `@doeixd/uivm/testing` | Deterministic `createMemoryHarness` & `fixture` helpers |

</details>

---

## Performance & Correctness

Measured with `npm run bench` (Node.js v26.5.0):

| Metric | Result |
|---|---|
| 1-row mutation E2E on **1,000-row** live view (avg of 50) | **1.86 ms** (`0` full scans) |
| 1-row mutation E2E on **10,000-row** live view (avg of 50) | **0.79 ms** (`0` full scans) |
| Wire delta vs. full refetch (1k / 10k rows) | **625 B** vs. 129 KB (**99.5%**) / 1.3 MB (**99.95%**) |
| Incremental `updateParams` on 2,000-row top-25 cut (avg of 20) | **13.24 ms** (**0** query rebuilds) |
| Server-side `groupBy` pushdown (10,000 rows → group counts) | **1.1 KB** vs. 891 KB (**99.88% smaller**) |
| BFCache `client.park()` Back adoption | **0.25 ms** (`0` extra server subscribes) |

- **True end-to-end `O(Δ)`:** Every stage—TanStack DB IVM, server wire frames, client `subscribeChanges` reconciliation, DOM `orderVersion` fast path, and SolidJS 2.0 `createProjection` leaf updates—scales with the size of the change (`Δ`), not the size of the view.
- **Formally checked & differentially tested:** Critical wire protocols (`paramEpoch`, atomic `tx.batch`, offline queue replay, SSE `@resync`, persistence visibility) are model-checked with TLA+ (`tla-ts`), and the cut-line planner is verified by a differential semantic-equivalence oracle (including a 60-step randomized fuzzer) against complete-data local TanStack DB execution.

---

## Examples & Deep-Dive Guides

- [**Pulse Full-Stack Template**](https://github.com/doeixd/uivm/tree/main/examples/fullstack-vite-plus) — Vite+, Drizzle ORM, SQLite, SolidJS 2.0, HTML SSR, nested router + BFCache, RBAC, Effect Schema v4 validation, Vim chords, and DevTools.
- [**Solid 2.0 + `@solidjs/router` Starter**](https://github.com/doeixd/uivm/tree/main/examples/solid-router-starter) — JSX + `@solidjs/router` 2.x integration with `intentPreload()` and SSR.
- [**Interactive Browser Demo**](https://github.com/doeixd/uivm/tree/main/examples/browser-demo) — Toggle latency, inspect live render counts (`render #1`), optimistic rollbacks, and route cuts (`npm run demo`).
- [**Headless Scripts**](https://github.com/doeixd/uivm/tree/main/examples) — Todo + SSR (`npm run example:todo`), SQLite + Drizzle (`npm run example:sqlite`), and standalone SSE server.
- **Reference Guides:** [Architecture & Protocol](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/architecture-and-protocol.md) • [Queries, Fragments & Surfaces](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/queries-fragments-surfaces.md) • [DOM & DevTools](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/dom-and-devtools.md) • [Transports, Persistence & Security](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/transports-security-persistence.md) • [Routing, BFCache & URL State](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/routing-bfcache-url.md) • [Changelog](https://github.com/doeixd/uivm/blob/main/CHANGELOG.md)

---

## Development

```bash
npm install
npm run check   # Build all workspaces (tsc -b) and run full Vitest suite (112 tests)
npm run size    # Verify gzipped bundle size budgets across all 8 browser entrypoints
npm run bench   # Run reproducible 1k/10k-row E2E, wire-size, loadMore & BFCache benchmarks
```

MIT © [doeixd](https://github.com/doeixd)
