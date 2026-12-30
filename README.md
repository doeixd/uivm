# `@doeixd/uivm`

**UI View Maintenance — write one live relational query, stream minimal deltas straight from your database to the DOM.**

> **Live Demo:** [**Pulse Issue Tracker (`uivm-pulse-demo.pages.dev`)**](https://uivm-pulse-demo.pages.dev) — 361 real SolidJS 2.0 issues, incremental `loadMore` pagination, artificial API delay toggle (`Off` / `350ms` / `900ms`), progressive transitions, offline queue replay, RBAC rollback, Vim `j`/`k` navigation, and live UIVM DevTools.

`@doeixd/uivm` lets your server and browser share a single reactive relational query. A cut-line planner splits server work from browser work automatically, multiplexes minimal row deltas over one connection, and patches exact DOM properties in place with fine-grained **SolidJS 2.0** reactivity—using either **Solid 2 JSX** (`@doeixd/uivm/solid`) or the zero-JSX **`h` proxy** (`@doeixd/uivm/dom`).

- **No manual cache wiring** — queries, joins, aggregates, and optimistic writes flow over one typed delta protocol.
- **No VDOM diffing** — column-granular projections and keyed row cells patch only the changed text node or attribute.
- **No N+1 subscriptions** — joins, nested relations, and server `groupBy` aggregates share one ref-counted server cut.
- **Incremental adoption** — drop `<UivmProvider>` + `useView()` into any Solid 2 JSX app, or go full-stack with Drizzle, Vite HMR, SSR, and passive DevTools.

## Why UIVM?

Most web apps are written three separate times:

- **Server:** write endpoints, pagination, joins, and cache invalidation.
- **Client data layer:** fetch JSON, normalize stores, wire optimistic updates, and roll them back on error.
- **UI components:** copy rows into local state, manage subscriptions, and diff trees on every update.

**UIVM treats your UI as an incrementally maintained relational view.** You declare *what data a screen needs* once, and keep only two boundaries explicit in your types:

1. **Where data lives** — `server()` tables (database-backed) vs. `local()` / `singleton()` / `persistent()` / native TanStack DB `collectionOptions()` (browser-owned UI state, drafts, pins, and synced collections).
2. **What is known about a row right now** — every row is an Effect `AsyncResult<Row, Error>` (`Initial`, `Success` with `waiting`, or `Failure` with `previousSuccess` for automatic rollback).

```text
  Server Tables (SQL / memory)          Local State (filters, drafts, pins)
  [todos]  [comments]                   [filters]
        │                                     │
        ▼                                     │
  ┌────────────────────────┐                  │
  │   Shared Server Cut    │ ◄── params.projectId (incremental reactive param)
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
  │   SolidJS 2.0 JSX (@doeixd/uivm/solid) or h DOM   │  0 sibling renders • auto-cleanup
  └───────────────────────────────────────────────────┘
```

## Quick Start in 60 Seconds

### 1. Declare your schema with `defineDb`

Server tables, local singletons, validation, and authorization live together in one shared module.

```ts
import { defineDb, server, singleton } from "@doeixd/uivm/client";

interface Todo {
  id: string;
  projectId: string;
  title: string;
  done: boolean;
}

export const db = defineDb({
  todos: server<Todo>({
    key: "id",
    validate: (row) => row.title.trim().length > 0,
    authorize: ({ op }) => op !== "delete",
  }),
  filters: singleton({ status: "all" as "all" | "open" | "done" }),
});
```

### 2. Define a parameterized server view + zero-round-trip derived filter

`view()` compiles parameterized server cuts automatically, and client-side derived views filter live rows locally with **0 extra server subscriptions**.

```ts
import { eq, param, view } from "@doeixd/uivm/client";
import { db } from "./db.js";

export const projectTodos = view("projectTodos", {
  from: { todos: db.tables.todos },
  params: { projectId: param.string("p1") },
  query: (q, t, p) =>
    q
      .from({ todos: t.todos })
      .where(({ todos: todo }) => eq(todo.projectId, p.projectId))
      .select(({ todos: todo }) => ({
        id: todo.id,
        title: todo.title,
        done: todo.done,
      }))
      .orderBy(({ todos: todo }) => todo.id),
});

export const filteredTodos = view("filteredTodos", {
  from: projectTodos,
  state: { filters: db.tables.filters },
  filter: (todo, { filters }) =>
    filters.status === "all" || (filters.status === "done" ? todo.done : !todo.done),
});
```

### 3. Connect and render — choose Solid 2 JSX or zero-JSX `h`

```ts
import { createInMemoryTransport } from "@doeixd/uivm/client";
import { createServer } from "@doeixd/uivm/server";

const transport = createInMemoryTransport(); // swap for SSE, WebSocket, or Effect RPC

const server = createServer({
  transport: transport.server,
  views: [projectTodos],
  tables: db,
  initialData: {
    todos: [{ id: "t1", projectId: "p1", title: "Ship live query", done: false }],
  },
});

const client = db.createClient({
  transport: transport.client,
  views: [projectTodos],
});
```

#### Option A: Solid 2 JSX (`@doeixd/uivm/solid`)

Router-free, incremental keyed cells (`successKeys()` + `row(id)`): toggling one todo notifies **only** that row's cell.

```tsx
import { For, Show } from "solid-js";
import { UivmProvider, useView } from "@doeixd/uivm/solid";

function TodoList(props: { projectId: () => string }) {
  const list = useView(filteredTodos, { params: () => ({ projectId: props.projectId() }) });

  return (
    <Show when={list.ready()} fallback={<p>Loading…</p>}>
      <ul>
        <For each={list.successKeys()}>
          {(id) => {
            const cell = list.row(id);
            return (
              <li>
                <input
                  type="checkbox"
                  checked={Boolean(cell.value()?.done)}
                  onChange={(e) => client.db.todos.patch(id, { done: e.currentTarget.checked })}
                />
                <span>{cell.value()?.title}</span>
                <small>{cell.waiting() ? "saving…" : "saved"}</small>
              </li>
            );
          }}
        </For>
      </ul>
    </Show>
  );
}

// Wrap any Solid 2 subtree — borrows `client` by default (no router or custom Vite setup required)
export const App = () => (
  <UivmProvider client={client}>
    <TodoList projectId={() => "p1"} />
  </UivmProvider>
);
```

#### Option B: Zero-JSX props-object `h` (`@doeixd/uivm/dom`)

Strictly typed HTML-shaped TypeScript with `h.for`, `h.show`, and `h.matchEntry`—`render` runs **once per row key**.

```ts
import { h, mount } from "@doeixd/uivm/dom";

const mounted = client.mount(filteredTodos);

mount("#app", () =>
  h.for(mounted, {
    tag: "ul",
    empty: () => h.li("No tasks in this project yet."),
    render: (entry, key) =>
      h.li(
        { "data-key": key },
        h.matchEntry(entry, {
          onInitial: () => h.span("Loading…"),
          onFailure: (cause) =>
            h.matchError(cause, {
              IvmAuthError: () => h.span("Permission denied"),
              IvmValidationError: (e) => h.span(e.message),
              _: () => h.span("Could not save"),
            }),
          onSuccess: (todo, res) => [
            h.input({
              type: "checkbox",
              checked: () => todo().done,
              onChange: (done: boolean) => client.db.todos.patch(key, { done }),
            }),
            h.span(() => todo().title),
            h.small(() => (res().waiting ? "saving…" : "saved")),
          ],
        }),
      ),
  }),
);

// Switch projects: existing rows stay visible (`waiting: true`) until the new cut lands,
// then swap atomically with 0 extra subscriptions and 0 server query rebuilds.
mounted.updateParams({ projectId: ["p2"] });
```

What happens automatically on each interaction:

- **Optimistic writes with typed rollback:** toggling a checkbox updates *only* that row immediately, sends a ~625 B delta, and rolls back to `Failure(previousSuccess)` if `validate` or `authorize` rejects it.
- **Zero sibling work:** updating 1 row in a 10,000-row list never scans the other 9,999 rows and never re-renders siblings.
- **Cascading disposal:** when a row leaves the view, its Solid reactive root and nested lists clean up automatically.

## Get Started

### Install

```bash
npm install @doeixd/uivm
```

### Start from a template

Run **Pulse**, the flagship full-stack issue tracker (**Vite+**, **Drizzle ORM**, **SQLite**, **SolidJS 2.0**, HTML SSR, nested routing + BFCache, progressive forms, RBAC, offline replay, static `uivm.app.ts`, and DevTools):

```bash
git clone --depth 1 https://github.com/doeixd/uivm.git
cd uivm && npm install && npm run build
cd examples/fullstack-vite-plus && npm install && npm run dev
```

Or scaffold a starter directly with `degit`:

```bash
# Full-stack Vite+ + Drizzle + SQLite + SolidJS 2.0 template
npx degit doeixd/uivm/examples/fullstack-vite-plus my-uivm-app

# Solid 2 JSX + @solidjs/router 2.x + @doeixd/uivm/solid starter
npx degit doeixd/uivm/examples/solid-router-starter my-solid-uivm-app
```

### Using an AI coding agent?

Install the bundled [Agent Skill](https://github.com/doeixd/uivm/tree/main/skills/uivm) with progressive-disclosure reference guides:

```bash
npx skills add doeixd/uivm --skill uivm
```

## Capabilities

Start with just `defineDb`, `view`, `createServer`, and `useView` / `mount`. Everything else is opt-in and tree-shakeable (`"sideEffects": false`):

- **Unified Schema, Views, Effect-Style Aliases & Native TanStack DB Collections:** `defineDb` (`server`, `local` with `retainLast`/`expireAfter`, `singleton`, `persistent` with `"device"`/`"session"` scopes, and native TanStack DB `Collection` / `collectionOptions()` descriptors via owned or injected `DbClient`), unified `view()` with typed `p.<name>` params, composable read-only views, client-side derived views & KPIs (`defineDerivedView` / `defineDerivedValue`), `db.relations` / `db.q` / `relCount()` pure-server relationship counts, `mask()`, `createCursorWindow`, and **Effect-style companion namespaces** (`Component.make`/`Component.Class`, `Surface.make`/`Surface.Class`, `View.make`, `Action.make`, `Fragment.make`, `Template.make`).
- **Two First-Class SolidJS 2.0 UI Paths & Template Engine v2:**
  - **Solid 2 JSX (`@doeixd/uivm/solid` & `@doeixd/uivm/solid-router`):** Router-free `UivmProvider`, `useClient`, ref-counted incremental `useView` (`successKeys()`, `row(id)`, `rows()`, `ready()`, `refreshing()`, `waiting()`, `error()`, `retry()`), data-only `useSurface`, JSX `createSolidForm(...).props()`, and `bridge.route({ contract, component })`.
  - **Zero-JSX `h` Proxy & Template Engine v2 (`@doeixd/uivm/dom`):** Typed HTML props-object + variadic children (`h.button({ class: "btn", onClick }, "Save")`), `h.for` / `h.repeat` / `h.show` / `h.switch` / `h.matchTag`, `row()` lens, `Component.make` / `defineComponent` + passive `withDevtools(h, recorder)`, **Template Engine v2** (`Template.make` / `h.template` with `<template>.innerHTML` hoisting, single-pass linear walker, delegated events, structural anchor slots `slot.child`/`slot.show`/`slot.for`, zero-DOM SSR string fast-path, and in-place hydration adoption), `createAsyncView` (`<Loading>`/`<Errored>` bridge), `h.formFor` / `h.filterBar`, `createDraft`, `createTxState`, `bindHotkeys`, `h.dialog`, `h.catchError`, and `useHead`.
- **Custom Solid 2 Compiler Frontend (`@doeixd/uivm/solid-compiler`):** Build-only compiler frontend (`solid: "uivm"` in `uivmVitePlugin`, `compileSolidModule`, closed-loop `compileSolidApp`) with automatic `<For each={list.rows()}>` → incremental keyed `row(id)` lowering, AOT `h.*` template hoisting (`aotTemplates: true`), dual DOM/SSR/hydrate codegen with warm-cut Vite HMR preservation, and static UI diagnostics (`UIVM401`–`UIVM403`).
- **Automatic Whole-App Query Optimizer (`@doeixd/uivm/compiler`):** Opt-in 5-pass build-time optimizer (`optimizeApplication`, `optimizer: true` → `virtual:uivm/plans` / `compiledPlans`) combining UI→SQL `FieldDemand` projection pruning, dead `include()` pruning & `include()`→pure-server `relCount` rewrites, route-level cross-view cut merging (MQO), safe derived-view predicate pushdown, and Profile-Guided Optimization (PGO) from `TraceEvent` v1 exports.
- **Priority-Aware Background Preloading & Progressive Transitions:** Cooperative `client.preload` priority scheduler (`"critical"` / `"user-visible"` / `"background"` / `"idle"`), negotiated `scheduledWindowsV1` chunked expansion, instant foreground promotion (`0` wasted work), server fairness (`ServerConfig.scheduler`), layered `routerOutlet` `transition: { holdMs, indicatorDelayMs, minimumIndicatorMs, minimumSkeletonMs, waitFor }` policy (`createTransitionCoordinator`, `createManagedSkeleton`, `outlet.transition()`, route `.prefetch()`), and passive **Scheduler + Navigation DevTools lanes**.
- **Drizzle Structural Derivation & Progressive Forms:** `fromDrizzle(schema).configure(...)` derives private-by-default tables, lazy collections, Effect/Standard validation, SQLite persistence (`createSqlitePersistence` / `createDrizzlePersistence`), headless forms (`createForm` + zero-JS `FormData` → `303` PRG `createFormHandler`), filter/URL codecs (`createFilters`), headless grids (`toTanStackColumns`), `defineResource`, and `compileDrizzleArtifacts`.
- **Unified Routing, SSR & One-Call Full-Stack Servers:** Single-definition `defineRouter` + `routerDef.withSurfaces(...)` (with lazy code-split surfaces, hover pre-warming, guards, `redirect()`/`notFound()`, parallel loaders, and live `client.park()` BFCache), unified route contracts (`route()`, `routeFragment()`, `defineContractRouter()`), `createBrowserClient` (one-call browser bootstrap), Edge-safe `createUivmHandler` + `toNodeHandler`, standalone Node `startNodeServer` (`@doeixd/uivm/node`), and `createSsrRenderer` (`@doeixd/uivm/ssr`) + `hydrateFromWindow`.
- **Generational Vite HMR, Static Compiler/CLI & Passive DevTools:** `uivmVitePlugin` (`@doeixd/uivm/vite`) with `createDevRuntimeManager` (request leases, SSE draining, `dispose()` ownership), `solid: "standalone" | "integrated" | "uivm"`, `optimizer: true`, `virtual:uivm/*` modules (prod no-op `virtual:uivm/devtools`), and `UIVM103` client→server guards; zero-DB `@doeixd/uivm/compiler` (`analyzeApplication`, `explainView`, `explainRoute`, `diffGraphs`, `compileApplication`, `profileTrace`, `UIVM101`–`UIVM301`, `runUivmCli`); and `@doeixd/uivm/devtools` (`mountDevtools`, versioned `TraceEvent` v1 protocol, private-by-default `redactTraceValue`, WeakMap DOM Element Picker, Scheduler & Navigation lanes, Profiler, and `explainClientState`).
- **Production Scale, Actions, Concurrency & Resilience:** Shared ref-counted server query arrangements with RLS `scope`/`scopeKey`, incremental `updateParams` (0 rebuilds), server-side `groupBy` pushdown, `loadMore()`, multi-node Postgres/Redis pubsub, typed `defineAction` / `implementAction` & composed commands (`defineCommands`, `client.a`, `client.pending`/`client.submissions`), `versionColumn` optimistic concurrency (`IvmConflictError`), offline FIFO replay, multi-tab `BroadcastChannel`, `client.presence()`, `createUndoHistory`, `client.resetSession()`, and deterministic `@doeixd/uivm/testing` (`createMemoryHarness`, `createTestApp`, `createMultiClientTestApp`).

<details>
<summary><strong>Built on three foundations (not reinvented from scratch)</strong></summary>

| Layer | Powered By | What You Get |
|---|---|---|
| **Relational IVM & Optimistic Tx** | **`@tanstack/db`** | SQL-like live queries (`where`, `innerJoin`, `leftJoin`, `orderBy`, `limit`, `groupBy`, `include()`), eager `BasicIndex` indexing, synchronous local tables, and optimistic transactions with rollback. |
| **Epistemic State & Protocol** | **`effect`** (`AsyncResult` + `Schema`) | `AsyncResult` (`Initial` / `Success` / `Failure`), typed tagged domain errors (`IvmAuthError`, `IvmValidationError`, …), and BigInt/Error-safe wire codecs. |
| **Fine-Grained DOM Sink** | **`solid-js` 2.0** *(core only)* | First-class JSX adapter (`@doeixd/uivm/solid`) + strictly typed `h` proxy API, column-granular `createProjection` rows, `O(1)` keyed updates, and cascading owner cleanup. |

</details>

<details>
<summary><strong>All 17 tree-shakeable subpath exports (<code>"sideEffects": false</code>)</strong></summary>

| Import Path | Purpose |
|---|---|
| `@doeixd/uivm` | Full umbrella (`core` + `planner` + `dom`) |
| `@doeixd/uivm/core` | Wire `DeltaFrame` schemas (`PROTOCOL_VERSION`, `Priority`, `WindowReadyMeta`), `AsyncResult` lifts, `LiveStream`, `LiveValue` reactive bridge seam, `Ivm*Error` classes & guards |
| `@doeixd/uivm/client` | Browser runtime (`createBrowserClient`, `defineDb`/`createDb` with `server`/`local`/`singleton`/`persistent`/`retainLast`/`expireAfter`, `db.relations`/`db.q`/`db.projection`/`relCount`/`mask`/`client.a`, `defineCommands`, `createCursorWindow`, `client.pending`/`client.submissions`, native `Collection`/`collectionOptions`/`DbClient`, unified `view()`/`View.make`, `defineView`, `param`, `defineDerivedView`/`defineDerivedValue`, `defineAction`/`Action.make`, `fragment`/`Fragment.make`, `defineSurface`/`Surface.make`/`Surface.Class`, `createClient`, priority-aware `client.preload` scheduler / `scheduledWindowsV1`, `hydrateFromWindow`, `client.status`, `client.resetSession`, transports, offline/multi-tab sync, URL state, undo/redo) |
| `@doeixd/uivm/server` | Edge-safe server runtime (`createServer` with optional `transport`, `attachTransport`, `scheduler`, `compiledPlans`, & external TanStack DB `collections`, `createUivmHandler`, `toNodeHandler`, `implementAction`, `createFormHandler`, `dehydrateCut`, SSE/WS handlers, Postgres/Redis pubsub) |
| `@doeixd/uivm/node` | Node-only production server utilities (`startNodeServer`, `createStaticHandler`, `toNodeHandler`) — keeps `/server` 100% Edge-safe |
| `@doeixd/uivm/dom` | SolidJS 2.0 `h` proxy (props-object + variadic children & descriptor arrays), `h.for`/`h.repeat`/`h.show`/`h.switch`/`h.match`/`h.matchTag`, `row()` lens, `h.formFor`/`h.field`/`h.submit`/`h.filterBar`/`defineControls`, `createAsyncView`, `Component.make`/`Component.Class`/`defineComponent`, `withDevtools`, `createDevtoolsRecorder`, `getNodeAttribution`, `trackFieldReads`, **Template Engine v2** (`Template.make`/`h.template`/`createTemplate`, `<template>.innerHTML` hoisting, walker, delegated events, structural anchor slots, SSR string fast-path, hydration adoption), `effect`, `useHead`, `bindHotkeys`, `createDialog`, `createDraft`, `createTxState`, `h.catchError`, `h.dialog`, `h.intersect`, `h.matchEntry`, `h.matchOne`, `h.matchError`, `mount`, `hydrate`, `mountSurface` |
| `@doeixd/uivm/solid` | First-class, router-free SolidJS 2.0 JSX adapter (`UivmProvider`, `UivmClientContext`, `useClient`, incremental `useView`/`adaptMountedView`, data-only `useSurface`, JSX `createSolidForm`) — zero `@tanstack/db`, planner, router, or Vite runtime deps |
| `@doeixd/uivm/solid-router` | `@solidjs/router` 2.x adapter (`createSolidRouterBridge`, `bridge.route({ contract, component })`, `createContractRouteConfig`, `withUivmRoute`, `syncSolidRouterState`, `useIvmView`, `useIvmSurface`, `dehydrateSolidRouter`) |
| `@doeixd/uivm/router` | Type-safe nested router (`defineRoute`, `defineRouter`, `withSurfaces`, `LazySurface`, `redirect`, `notFound`, `blockNavigation`, `routerOutlet`, `mountRouterOutlet`, `routerLink`, live BFCache), progressive transitions (`createTransitionCoordinator`, `resolveTransitionPolicy`, `createManagedSkeleton`), & unified route contracts (`route`, `.prefetch()`, `routeFragment`, `routeView`, `defineContractRouter`) |
| `@doeixd/uivm/ssr` | Zero-dependency HTML SSR, `createSsrRenderer` (`render`, `injectTemplate`, `toResponse` buffered & streaming), isomorphic head (`renderToHtmlWithHead`, `renderHeadToHtml`), & Web `ReadableStream` renderer |
| `@doeixd/uivm/vite` | Zero-dependency Vite plugin (`uivmVitePlugin`, `createDevRuntimeManager`) — generational HMR dev-server leases/draining/`dispose()`, `solid: "standalone" \| "integrated" \| "uivm"`, `aotTemplates`, `optimizer`, `virtual:uivm/*` modules (prod no-op `virtual:uivm/devtools`), `UIVM103` client→server build guard, & live SSR `transformIndexHtml` |
| `@doeixd/uivm/compiler` | Portable build-only static analyzer, whole-app query optimizer, & CLI (zero Vite/DOM/SQLite deps): `analyzeApplication`, `optimizeApplication`, `CompiledPlanBundle`, `explainView`, `explainRoute`, `diffGraphs`, `compileApplication`, `profileTrace`, `runUivmCli`, diagnostics `UIVM101`–`UIVM301`, inline `// uivm-ignore` |
| `@doeixd/uivm/solid-compiler` | Build-only custom Solid 2 JSX compiler frontend (`compileSolidModule`, `compileSolidApp`, `extractFieldDemands`, `extractProjectFieldDemands`, auto `<For each={list.rows()}>` → keyed `row(id)`, AOT `h.*` hoisting, `UIVM401`–`UIVM403`) |
| `@doeixd/uivm/drizzle` | Structural Drizzle ORM & SQLite helpers (`fromDrizzle`, `defineResource`, `createForm`, `createFilters`, `defineModelGrid`/`toTanStackColumns`, `collectionFromDrizzle`, `compileDrizzleArtifacts`, `tableFromDrizzle`, `createDrizzlePersistence`, `createSqlitePersistence`, `drizzleLoadSubset`) |
| `@doeixd/uivm/rpc` | Optional Effect RPC (`effect/rpc`) transport adapter (`IvmRpcGroup`, `createRpcServerBridge`, `createTransportFromRpcClient`) |
| `@doeixd/uivm/devtools` | Zero-dependency floating DevTools overlay (`mountDevtools` with Views, State, Activity, Scheduler & Navigation lanes) + passive `TraceEvent` v1 protocol (`createTraceRecorder`, `redactTraceValue`, `registerDomAttribution`, `inspectDomNode`, `explainClientState`, `createViteDevtoolsAdapter`) |
| `@doeixd/uivm/testing` | Deterministic `createMemoryHarness`, `createTestApp`, `createMultiClientTestApp`, `resolveTestSurface`/`mountTestSurface`, & `fixture` helpers |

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

- **True end-to-end `O(Δ)`:** Every stage—TanStack DB IVM, shared server arrangements, wire frames, client `subscribeChanges` reconciliation, DOM `orderVersion` fast path, and SolidJS 2.0 `createProjection` / keyed row cells—scales with the size of the delta (`Δ`), not the size of the view.
- **Formally checked & differentially tested:** Critical wire and server protocols (`paramEpoch` transitions, in-flight param updates, shared arrangements, server aggregate pushdown, atomic `tx.batch`, offline queue replay, SSE `@resync`, and persistence visibility) are model-checked with TLA+ (`tla-ts`), and the cut-line planner is verified by a differential semantic-equivalence oracle (including a 60-step randomized fuzzer) against full-data local TanStack DB execution.

## Examples & Documentation

- [**Pulse Full-Stack Template**](https://github.com/doeixd/uivm/tree/main/examples/fullstack-vite-plus) ([**Live Demo**](https://uivm-pulse-demo.pages.dev)) — Vite+, Drizzle ORM, SQLite, SolidJS 2.0 props-object `h` + `defineComponent`, 361 real SolidJS 2.0 issues with incremental pagination, artificial API delay toggle, HTML SSR, nested router + BFCache, progressive forms, RBAC, Vim chords, `uivm.app.ts` static analysis, and DevTools.
- [**Solid 2.0 JSX + `@solidjs/router` Starter**](https://github.com/doeixd/uivm/tree/main/examples/solid-router-starter) — Route contracts (`route()` + `bridge.route({ contract, component })`), incremental `successKeys()` + `row(id)` cells, `intentPreload()`, SSR dehydration, and router-free `@doeixd/uivm/solid` (`npm run example:solid-router`).
- [**Interactive Browser Demo**](https://github.com/doeixd/uivm/tree/main/examples/browser-demo) — Zero-round-trip client-derived filtering, network latency slider, live render counts (`render #1`), optimistic rollbacks, `defineComponent` + `withDevtools(h)` Element Picker, and Trace Profiler (`npm run demo`).
- [**Headless & Server Examples**](https://github.com/doeixd/uivm/tree/main/examples) — Parameterized Todo + SSR + `withDevtools` attribution (`npm run example:todo`), SQLite + Drizzle native `persistence` + `drizzleLoadSubset` (`npm run example:sqlite`), and minimal SSE + progressive-form Node server (`createUivmHandler` + `startNodeServer`).
- **Reference Guides:** [Complete API Reference (17 Subpaths)](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/api-reference.md) · [Architecture & Protocol](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/architecture-and-protocol.md) · [Queries, Fragments & Surfaces](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/queries-fragments-surfaces.md) · [DOM & DevTools](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/dom-and-devtools.md) · [Transports, Persistence & Security](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/transports-security-persistence.md) · [Routing, BFCache & URL State](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/routing-bfcache-url.md) · [Changelog](https://github.com/doeixd/uivm/blob/main/CHANGELOG.md)

## Development

```bash
npm install
npm run check   # Build all workspaces (tsc -b) and run full Vitest suite (500+ tests)
npm run size    # Verify gzipped bundle size budgets across all 12 targets (9 browser/SSR entrypoints)
npm run bench   # Run reproducible 1k/10k-row E2E, wire-size, aggregate, loadMore & BFCache benchmarks
```

MIT © [doeixd](https://github.com/doeixd)
