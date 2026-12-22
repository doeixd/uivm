# `@doeixd/uivm`

**UI View Maintenance — one relational query graph from database to DOM.**

`@doeixd/uivm` is a unified Incremental View Maintenance (IVM) frontend/server runtime where the server and browser execute the same live relational query, split automatically by a cut-line planner, and a fine-grained **SolidJS 2.0** DOM graph acts as the terminal view operator.

1. **<u>No component state.</u>**
2. **<u>No reducers or action boilerplate.</u>**
3. **<u>No REST endpoints.</u>**
4. **<u>No VDOM diffing.</u>**
5. **<u>No N+1 subscriptions.</u>**

Two things stay explicit in your types:
1. **Table ownership** — `table` (server-owned) vs. `localTable` (browser-owned).
2. **Epistemic state** — every row is an Effect `AsyncResult<A, E>` (`Initial`, `Success` with `waiting`, or `Failure` with `previousSuccess`).

---

## Install

```bash
npm install @doeixd/uivm
```

### Agent Skill (`agentskills.io`)

Install the bundled `@doeixd/uivm` agent skill and progressive-disclosure reference docs ([skills/uivm/SKILL.md](./skills/uivm/SKILL.md)):

```bash
npx skills add doeixd/uivm --skill uivm
```

---

## Get Started with a Template

Scaffold the full-stack **Pulse** template (**Vite+**, **Drizzle ORM**, **SQLite**, **SolidJS 2.0**, HTML SSR, nested `@doeixd/uivm/router`, live BFCache, offline queue, and DevTools) in one command:

```bash
# Option A: Clone the monorepo & launch Pulse right away
git clone --depth 1 https://github.com/doeixd/uivm.git && cd uivm && npm install && npm run build && cd examples/fullstack-vite-plus && npm install && npm run dev

# Option B: Copy just the template folder with degit (switch `@doeixd/uivm` in package.json once published)
npx degit doeixd/uivm/examples/fullstack-vite-plus my-uivm-app
```

Or try the **SolidJS 2.0 JSX + `@solidjs/router` 2.x** starter:

```bash
npx degit doeixd/uivm/examples/solid-router-starter my-solid-uivm-app
```

---

## Architecture

Instead of reimplementing databases, serialization, or reactivity from scratch, `@doeixd/uivm` is a thin, strictly typed packaging layer over three foundations:

| Layer | Powered By | What You Get |
|---|---|---|
| **Relational IVM & Optimistic Tx** | **`@tanstack/db`** | Native SQL-like live queries (`where`, `innerJoin`, `leftJoin`, `orderBy`, `limit`, `include()`), eager auto-indexing (`BasicIndex`), synchronous local tables, and optimistic mutations with rollback. |
| **Epistemic State & Wire Protocol** | **`effect`** (`effect/reactivity` + `Schema`) | `AsyncResult` (`Initial` / `Success` / `Failure` with `waiting` & `previousSuccess`), algebraic join/filter lifts, typed tagged domain errors (`IvmAuthError`, `IvmValidationError`, …), and BigInt/Error-safe JSON codecs via `effect/Schema`. |
| **Fine-Grained DOM Sink** | **`solid-js` 2.0** *(core only — no JSX compiler, no VDOM)* | Strictly typed Foldkit-style `h` proxy API (`h.div`, `h.Class`, `h.OnClick`, …), `h.keyedList`, `h.matchEntry`, `h.when`, 0 post-mount row/sibling re-renders, and automatic parent-owned cascading cleanup. |

```text
  Server Tables (TanStack DB)              Local Tables (Browser TanStack DB)
  [todos] [comments] [projects]            [route] [formDrafts]
               │                                        │
               ▼                                        │
     ┌───────────────────┐                              │
     │  Server Cut (IVM) │  ◄── parameterized cursor ───┤  (e.g. route.projectId)
     │  top-K + includes │                              │
     └─────────┬─────────┘                              │
               │ 1 multiplexed DeltaFrame stream        │
               │ (single causal watermark + @ack)       │
               ▼                                        ▼
     ┌────────────────────────────────────────────────────┐
     │        Client IVM Graph (TanStack DB)              │
     │  mirrors + local joins + optimistic $hasPending    │
     └─────────────────────────┬──────────────────────────┘
                               │ keyed AsyncResult deltas
                               ▼
     ┌────────────────────────────────────────────────────┐
     │      Fine-Grained DOM Sink (SolidJS 2.0 + h)       │
     │  per-key createRoot • 0 sibling renders • auto-GC  │
     └────────────────────────────────────────────────────┘
```

---

## Entrypoints & Packages

All packages are ESM-only and marked `"sideEffects": false`:

| Import Path | Contents |
|---|---|
| **`@doeixd/uivm`** | Full umbrella export (`core` + `planner` + `dom`). |
| **`@doeixd/uivm/core`** | Wire protocol `Schema` (`Clock`, `KeyPath`, `Entry`, `Delta`, `DeltaFrame`, `stringifyDeltaFrame` / `parseDeltaFrame`), `LiveStream<A, E>`, typed tagged errors (`IvmAuthError`, `IvmValidationError`, `IvmNotFoundError`, `IvmConflictError`, `IvmOfflineError`, `IvmHydrationError`), and `AsyncResult` relational lifts (`matchesFilter`, `liftInnerJoin`, `liftLeftJoin`, `mapEntry`). |
| **`@doeixd/uivm/client`** | Browser-only bundle (`table`, `localTable`, `defineView`, `createClient`, `hydrateClient`, `dehydrateClient`, transports) — tree-shakes server code out of client bundles. |
| **`@doeixd/uivm/server`** | Server-only bundle (`table`, `defineView`, `createServer`, `dehydrateCut`, transports) — tree-shakes client code out of server bundles. |
| **`@doeixd/uivm/dom`** | Strictly typed SolidJS 2.0 `h` proxy API, `h.keyedList`, `h.matchEntry`, `h.when`, `h.text`, `mount`, `flush`, and `activeKeyedListCount`. |
| **`@doeixd/uivm/testing`** | Zero-production-cost test helpers (`createMemoryHarness`, `fixture`). |
| **`@doeixd/uivm/drizzle`** | Structural Drizzle ORM helpers (`tableFromDrizzle`, `drizzleWhereAst`, `drizzleOrderBy`, `drizzleLoadSubset`) with zero runtime dependency on `drizzle-orm`. |
| **`@doeixd/uivm/rpc`** | Optional Effect RPC (`effect/rpc`) transport adapter (`IvmRpcGroup`, `createRpcServerBridge`, `createTransportFromRpcClient`) supporting WebSocket, HTTP/NDJSON, Web Workers, and binary `SchemaBinary`. |
| **`@doeixd/uivm/devtools`** | Zero-dependency floating DevTools overlay (`mountDevtools(client)`) powered by `client.inspect()` and `client.subscribeEvents()`, built with `h` itself and tree-shaken out of production unless imported. |
| **`@doeixd/uivm/router`** | Zero-dependency type-safe nested router (`defineRoute`, `defineRouter`, `mountRouterOutlet`, `routerLink`) with persistent layouts, parallel async `loader()`s, hover/intent prefetching, live BFCache (`client.park()`), scroll restoration, and one-line SSR `dehydrate()`. |
| **`@doeixd/uivm/solid-router`** | Zero-dependency `@solidjs/router` 2.x adapter (`createSolidRouterBridge`, `withUivmRoute`, `createSolidRoutePreload`, `syncSolidRouterState`, `useIvmView`, `useIvmSurface`, `dehydrateSolidRouter`) preserving `Router.paths` literal types, `intentPreload()`, live BFCache on unmount, and SSR dehydration. |
| **`@doeixd/uivm/ssr`** | Zero-dependency HTML SSR & streaming renderer (`renderToHtml`, `renderToHtmlStream`, `createSsrDocument`, `escapeHtml`) — renders `h`, `keyedList`, `mountSurface`, and `mountRouterOutlet` directly to XSS-escaped HTML on Node/Bun/Deno/Edge without jsdom or `@solidjs/web`, paired with atomic zero-flash `hydrate()`. |

Modular underlying packages are also available individually: `@doeixd/uivm-core`, `@doeixd/uivm-planner`, and `@doeixd/uivm-dom`.

---

## Quick Start

### 1. Declare Server & Local Tables

```ts
import { table, localTable } from "@doeixd/uivm/client";

interface Todo {
  id: string;
  projectId: string;
  title: string;
  done: boolean;
}

interface Comment {
  id: string;
  todoId: string;
  body: string;
}

// Server-owned tables (pinned left of the cut line)
export const todos = table<Todo>("todos", {
  key: "id",
  // Optional Standard Schema v1 validator (Effect Schema, Zod, Valibot, ArkType) or predicate:
  validate: (row) => row.title.trim().length > 0,
  // Optional narrow write gate (returns false -> IvmAuthError before validation/mutation):
  authorize: ({ op }) => op !== "delete",
});

export const comments = table<Comment>("comments", { key: "id" });

// Browser-owned local table (pinned right of the cut line, synchronous commits)
export const route = localTable<{ id: string; projectId: string }>("route", {
  key: "id",
});
```

### 2. Define One Shared View

Author views directly with **TanStack DB's native query builder** — including correlated nested `include()` subqueries and joins across server and local tables:

```ts
import { defineView, eq, include } from "@doeixd/uivm/client";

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
            .where(({ comments: comment }) => eq(comment.todoId, todo.id))
            .select(({ comments: comment }) => ({
              id: comment.id,
              body: comment.body,
            }))
            .orderBy(({ comments: comment }) => comment.id),
        ),
      }))
      .orderBy(({ todos: todo }) => todo.id)
      .limit(50),
});
```

### 3. Connect Server & Client

```ts
import { createServer } from "@doeixd/uivm/server";
import { createClient, createInMemoryTransport } from "@doeixd/uivm/client";

const transport = createInMemoryTransport(); // or createTransportFromSocket(ws) / createSseTransportHandler()

const server = createServer({
  transport: transport.server,
  views: [projectTodos],
  tables: [todos, comments],
  initialData: {
    todos: [{ id: "t1", projectId: "p1", title: "Ship v0.1", done: false }],
    comments: [{ id: "c1", todoId: "t1", body: "Looking sharp!" }],
  },
});

const client = createClient({
  transport: transport.client,
  views: [projectTodos],
  localData: { route: [{ id: "active", projectId: "p1" }] },
});

// Fully inferred deeply-readonly row type:
// { readonly id: string; readonly title: string; readonly done: boolean; readonly comments: LiveStream<...> }
const mounted = client.mount(projectTodos);
```

### 4. Render with the Strictly Typed `h` Proxy (Zero JSX, Zero VDOM)

```ts
import { untrack } from "solid-js";
import { AsyncResult, Cause, Option } from "@doeixd/uivm/core";
import { h, mount } from "@doeixd/uivm/dom";

const handle = mount("#app", () =>
  h.div([h.Class("app")], [
    h.keyedList(mounted.rows, {
      tag: "ul",
      attrs: h.Class("todo-list"),
      render: (entry, key) =>
        // Called ONCE when `key` enters. Subsequent deltas patch reactive bindings in place.
        h.li(
          [
            h.DataKey(key),
            h.Class(() => ({
              row: true,
              done: AsyncResult.isSuccess(entry()) && entry().value.done,
            })),
          ],
          [
            h.matchEntry(entry, {
              onInitial: () => h.span([h.Class("skeleton")], ["Loading…"]),
              onFailure: (cause) =>
                h.span([h.Class("error")], [
                  h.text(() => {
                    const err = Cause.findErrorOption(cause());
                    return Option.isSome(err) ? String(err.value) : "Save failed";
                  }),
                ]),
              onSuccess: (todo, res) => [
                h.input([
                  h.Type("checkbox"),
                  h.Checked(() => todo().done),
                  // Direct optimistic transaction (`row` is inferred as Readonly<Todo>)
                  h.OnChange((checked: boolean) => {
                    client.tx.update(todos, key, (row) => ({ ...row, done: checked }));
                  }),
                ]),
                h.span([h.Class("title")], [h.text(() => todo().title)]),
                h.small([h.Class("state")], [h.text(() => (res().waiting ? "saving…" : "saved"))]),

                // Nested live stream stays mounted across parent updates & auto-disposes on parent delete
                h.keyedList(untrack(() => todo().comments), {
                  tag: "ul",
                  attrs: h.Class("comments"),
                  render: (comment) =>
                    h.li([], [
                      h.matchEntry(comment, {
                        onSuccess: (c) => h.text(() => c().body),
                        onInitial: () => "…",
                      }),
                    ]),
                }),
              ],
            }),
          ],
        ),
    }),
  ]),
);

// Navigate projects synchronously: old rows flip to `waiting: true` until the new cut watermark lands
client.tx.update(route, "active", (r) => ({ ...r, projectId: "p2" }));

// Clean teardown: disposes all Solid owners, nested keyed lists, and server cuts
handle.unmount();
mounted.dispose();
```

---

## Key Capabilities

### Parameterized Cuts & Router Integration
Route state (`pathname`, `params`, `search`) lives in a `localTable`. Updating `route` updates the parameterized cut in place (`waiting: true` → atomic `DeltaFrame` swap → stale keys and nested lists disposed) without remounting the view or opening a new subscription.

For link hover/intent preloading, call `client.preload(view, params, { ttlMs: 5_000 })`. When `client.mount(view)` runs with matching params, it adopts the warm cut with 0 ms latency and 1 total server subscription (or auto-disposes when the TTL expires).

### Confirmed-Only SSR Hydration
```ts
import { dehydrateCut } from "@doeixd/uivm/server";
import { hydrateClient } from "@doeixd/uivm/client";

// On the server: captures ONLY confirmed rows matching the cut params + watermark
const snapshot = dehydrateCut(server, projectTodos, { "route.projectId": ["p1"] });

// On the client: seeds mirrors synchronously before first paint (zero Initial flash)
hydrateClient(client, snapshot);
```
`dehydrateClient(client)` also serializes confirmed rows only — never promoting in-flight optimistic overlays to authoritative state.

### Typed Domain Errors Across the Wire
`@doeixd/uivm/core` ships Effect `Schema.TaggedError` classes (`IvmAuthError`, `IvmValidationError`, `IvmNotFoundError`, `IvmConflictError`, `IvmOfflineError`, `IvmHydrationError`) wired into `DeltaFrameSchema`. Their `_tag`, `table`, `key`, and `message` fields survive JSON serialization intact, so templates can branch exhaustively with `AsyncResult.builder(entry()).onErrorTag("IvmAuthError", ...)`.

### Pluggable Transports
- `createInMemoryTransport()` — deterministic in-process transport for tests & demos.
- `createTransportFromSocket(ws)` — WebSocket adapter using `effect/Schema` `DeltaFrame` encoding, exposing `status` and `lastWatermark`.
- `createSseTransport({ url, controlUrl })` + `createSseTransportHandler({ maxQueueSize, heartbeatMs, cors })` — full browser ↔ server Web Standard SSE + control POST transport with automatic exponential backoff reconnect, `Last-Event-ID` / `?lastWatermark=` resume, and bounded backpressure.
- **`@doeixd/uivm/rpc` (`effect/rpc`):** `IvmRpcGroup` + `createRpcServerBridge()` + `createTransportFromRpcClient(rpcClient)` — stream `DeltaFrame` cuts and `@ack` mutations over WebSockets, HTTP/NDJSON, Web Workers, or binary `SchemaBinary`.
- **Read-side row-level security (`scope`):** Pass `scope: ({ session }) => (row) => row.tenantId === session.tenantId` on `table(...)` (or `createServer({ scope })`) to enforce multi-tenant isolation on every live cut, nested `include()`, and `dehydrateCut(server, view, params, { session })` SSR snapshot.
- **Optional co-located fragments & surfaces:** Declare Fate-style co-located data requirements (`fragment`, `includeFragment`, `.extend()`, `.merge()`, `.mask()`) that compile straight into TanStack DB's `.select()` + `include()` under one server cut, and compose upward Effect-style component/screen requirements (`defineSurface` / `withRequirements`, `mergeRequirements`, `service()`, `mountSurface`) for automatic multi-view `preload(client)`, SSR `dehydrate(server)`, and zero-prop-drilling DI.
- **Ergonomic schema & transaction sugar:** `createDb({ todos, comments, route })` for typed table-bound helpers (`client.db.todos.patch(id, { done: true })`, `.upsert(row)`, `createServer({ tables: db })`), `localSingleton` / `localAtom` for zero-key-boilerplate local state, and `client.tx.batch((tx) => ...)` for atomic multi-table transactions with a single server LSN and all-or-nothing rollback.
- **Single-row & aggregate views:** `mounted.one` and `mounted.count` live handles plus TanStack DB `groupBy()` / `count()` / `sum()` aggregates and `h.matchOne(mounted, ...)`.
- **DOM sugar:** `h.bindInput`, `h.bindCheckbox`, `h.list(mounted, { empty, render })`, `h.matchOne`, exhaustive `h.matchError(cause, { IvmAuthError, ... })`, `h.portal(target, child)`, and `h.Ref` / `h.ref` with automatic Solid 2.0 `onCleanup`.
- **Offline queue & multi-tab sync:** `createOfflineTransport(transport, { storage })` buffers mutations while offline and replays them in FIFO order on reconnect; `attachBroadcastSync(client)` mirrors local tables across tabs; `createBroadcastTabTransport({ role: "leader" | "follower" })` shares one upstream connection across browser tabs.
- **Observability & DevTools overlay:** Pass `onEvent` to `createClient` / `createServer`, call `client.inspect()` / `server.inspect()`, or mount `@doeixd/uivm/devtools` (`mountDevtools(client)`) for a live Cuts / CutPlan / Event Waterfall / Local State drawer.
- **Escape hatches:** `mounted.result` (raw TanStack DB live query `Collection`), `client.localTable(t)`, and `createClient({ nativeCollections })` let you plug in Electric, PowerSync, or Query collections without fighting the framework.

### Optional Drizzle ORM Persistence, Lazy Subsets & Multi-Node Fan-Out
```ts
import { tableFromDrizzle, createDrizzlePersistence } from "@doeixd/uivm/drizzle";
import { createServer, createPostgresPubSub } from "@doeixd/uivm/server";
import { eq } from "drizzle-orm";

const todos = tableFromDrizzle(pgTodos); // infers Row, InputRow, table name & PK
const persistence = createDrizzlePersistence(db, { todos: pgTodos }, { eq });

const server = createServer({
  transport: sse.serverTransport,
  views: [projectTodos],
  tables: [todos],
  persistence,                       // transactional write-through + SQL rollback on errors
  subsetIdleTtlMs: 60_000,           // lazy `loadSubset` on subscribe + idle RAM eviction
  pubsub: createPostgresPubSub(pg),  // multi-node fan-out (or createRedisPubSub / createMemoryPubSub)
});
```

### Live Pagination, Ephemeral Presence, Auth Refresh & Undo/Redo
- **Incremental top-K pagination:** `mounted.loadMore(25)` expands a `.limit(K)` live cut on the server without retracting or re-rendering already-mounted rows.
- **Ephemeral Presence:** `const room = client.presence("issue:i-102", { user: "Ada" })` multiplexes live peer cursors/viewers over the existing transport without touching SQL or bumping LSN.
- **Resilient SSE reconnects:** `createSseTransport({ onAuthExpired })` refreshes expired tokens on HTTP 401/403 and retries once; `createSseTransportHandler({ maxHistoryFrames })` replays missed frames or emits `@resync` for transparent full re-subscription after long sleeps.
- **Undo/Redo & remote conflict notices:** `createUndoHistory(client, { onConflict })` provides bounded `undo()`/`redo()` stacks and remote-edit conflict detection via `trackEditing(...)`.
- **Nested routing & `@solidjs/router` 2.x:** Use `@doeixd/uivm/router` (`defineRoute`, `defineRouter`, `mountRouterOutlet`, `routerLink`, parallel `loader()`s, `client.park()` live BFCache) or `@doeixd/uivm/solid-router` (`createSolidRouterBridge`, `bridge.route`, `bridge.sync`, `bridge.useView`, `bridge.dehydrate`) for Solid 2.0 JSX + `@solidjs/router` 2.x apps.
- **Typed URL state:** `defineUrlState` + `urlParam` codecs (`string`, `number`, `boolean`, `enum`, `array`, `schema`) + `syncUrlTable` keep `localSingleton` tables synced bidirectionally with URL paths and query params.
- **Optional wire column pruning (`wireProjection: "minimal"`):** For read-heavy views over wide tables, pass `wireProjection: "minimal"` to `defineView(...)` so the server strips unreferenced columns from wire `DeltaFrame`s and `dehydrateCut` snapshots (default `"full"` preserves complete source rows for lossless optimistic `tx.update` mutations).

---

## Benchmarks & Performance Guarantees

Measured with `npm run bench` (Node.js v26.5.0):

| Metric | Result |
|---|---|
| 1,000-row initial cut subscribe + hydrate | **193.23 ms** |
| 1-row mutation E2E on 1,000-row live view (avg of 50) | **1.54 ms (0 full scans)** |
| 1-row mutation E2E on 10,000-row live view (avg of 50) | **1.29 ms (0 full scans)** |
| Wire delta size (1-row update vs 1,000-row / 10,000-row refetch) | **625 B vs 129.1 KB (99.5%) / 1,301 KB (99.95%)** |
| Live `loadMore(25)` incremental expansion (25 → 50 rows) | **14.59 ms** |
| BFCache `client.park()` Back adoption latency | **0.44 ms (0 extra server subscribes)** |

- **True end-to-end `O(Δ)` incremental pipeline:** Client reconciliation consumes TanStack DB's `subscribeChanges` deltas directly (zero `result.toArray` full-result scans; `mounted.stats().fullScans === 0`), reads ordered keys/first-row directly from TanStack DB's B-tree iterator (`result.keys()`), and `h.keyedList` uses `orderVersion` to skip `stream.keys()` and DOM order checks completely on in-place updates — keeping 1-row mutations flat (~`1.3 ms`) from 1,000 rows to 10,000+ rows.
- **Bounded memory (NFR-1):** Unmounting or filtering a 50-row × 10-comment view (51 keyed lists, 550 DOM slots) down to 0 rows returns active client arrangements, Solid owners, and DOM slot maps to `0`.
- **Single multiplexed cut (NFR-2):** 50 parent rows projecting nested comments open exactly `1` server cut subscription — never `51`.
- **Zero post-mount row or sibling re-renders (NFR-3):** Toggling `done` on 1 row in a 50-row list invokes `render` `0` additional times across all 50 rows; in-place updates skip DOM order reconciliation completely (`O(1)`), and `h.matchEntry` backs `Success` rows with a column-granular SolidJS 2.0 `createProjection` store so updating `done` doesn't even re-run `() => todo().title`.
- **Indexed by default (NFR-4):** All collections run with `autoIndex: "eager"` and `BasicIndex` (zero scan-fallback warnings).

---

## Examples & Development

```bash
npm install
npm run build                # Compile all workspace packages (tsc -b)
npm test                     # Run full Vitest suite (core, planner, dom, router, solid-router, rpc, sse, security)
npm run bench                # Run reproducible E2E IVM, wire-size, loadMore & BFCache benchmarks
npm run check                # Build + test
npm run size                 # Check minified & gzipped bundle sizes across all 8 browser entrypoints
npm run demo                 # Launch interactive Vite browser demo (examples/browser-demo)
npm run example:todo         # End-to-end headless Todo + Comments + SSR Hydration + SolidJS 2.0 DOM demo
npm run example:sqlite       # End-to-end node:sqlite + Drizzle schema persistence demo
npm run example:solid-router # End-to-end Solid 2.0 + @solidjs/router 2.x adapter demo
```

See also:
- [examples/fullstack-vite-plus/](./examples/fullstack-vite-plus/) — **Full-stack template ("Pulse" Issue Tracker)** using **Vite+ (`vp`)**, **Drizzle ORM**, **SQLite (`node:sqlite`)**, **SolidJS 2.0**, `@doeixd/uivm/router` nested `ProjectLayout` + live BFCache + `<a href>` `routerLink`, SSR hydration, Effect Schema v4 validation, Dark/Light themes, Vim chords (`j`/`k` holdable stepping), atomic `tx.batch`, offline queue, and live DevTools.
- [examples/solid-router-starter/](./examples/solid-router-starter/) — **SolidJS 2.0 JSX + `@solidjs/router` 2.x starter** showcasing `createSolidRouterBridge`, `bridge.route` (preserving `Router.paths`), `intentPreload()`, `bridge.useView` + live BFCache, `loadMore()`, undo/redo, and one-line SSR `bridge.dehydrate()`.
- [examples/browser-demo/](./examples/browser-demo/) — Interactive Vite browser app with configurable latency, live render counters (`render #1`), optimistic toggles, `IvmAuthError` rollback, and project route switching.
- [examples/todo-app/run.mjs](./examples/todo-app/run.mjs) — Headless end-to-end demo exercising SSR hydration, SolidJS 2.0 DOM patching, optimistic updates, validation/auth rollback, and route transitions.
- [examples/sqlite-drizzle/run.mjs](./examples/sqlite-drizzle/run.mjs) — Real `node:sqlite` + `@doeixd/uivm/drizzle` persistence demo surviving server restarts.
- [examples/sse-server/server.mjs](./examples/sse-server/server.mjs) — Standalone Web Standard SSE + control POST server using `createSseTransportHandler`.
- [PLAN.md](./PLAN.md) — Full technical specification and architectural invariants.
