# UIVM · UI View Maintenance

**Write one live relational query. Stream changes from your database to the DOM.**

[**Live demo · Pulse Issue Tracker**](https://uivm-pulse-demo.pages.dev/projects/p-core/issues) starts with 361 issues from the SolidJS 2.0 project. Set **API Delay** to **500ms** or **2s**, open an issue, and use **j** and **k** to step through the list. Watch the subscriptions in UIVM DevTools. [Try offline replay and permission-based rollback locally](examples/fullstack-vite-plus/README.md#try-writes-and-recovery).

[Quick start](#quick-start) · [How it works](#how-it-works) · [Performance](#performance) · [API reference](#api-reference) · [Changelog](CHANGELOG.md)

A live screen often means writing the same rules in three places. The server decides which rows belong on the page. Client code keeps those rows in sync as filters change and writes succeed or fail. Components manage subscriptions and decide what to display while an edit is pending.

`@doeixd/uivm` treats the screen as an **incrementally maintained relational view**. You declare the result in TypeScript. The planner splits the query between server and browser, TanStack DB maintains the result, and Solid 2 updates the DOM.

- **Share the work.** A list and a counter can reuse one subscription. A query can include related rows or compute grouped counts on the server without opening a subscription per item.
- **Send changes as they happen.** One event stream can carry updates for many views. After the initial result, a title edit can travel as a single changed row and update one text node while sibling DOM nodes stay in place.
- **Keep optimistic edits in the same view.** Show a pending change immediately. If the server rejects it, restore the previous value and display the error beside the row.
- **Adopt one screen at a time.** Use `useView` in an existing Solid 2 JSX app, or add [shared routes](examples/fullstack-vite-plus/src/shared/routes.ts), Drizzle persistence, SSR, Vite integration, and DevTools.

## What does UIVM add to Solid and TanStack DB?

Suppose you’re building a **Pinned issues** sidebar. A user pins three issues from different projects. Their browser owns the pins and the display order. The server owns the issues, and teammates can edit them at any time.

Solid can update the displayed titles. TanStack DB can join the two collections. **How do you keep just the right issues in the browser as the pins change?**

With UIVM, the join itself tells the server which issues to follow. You don’t need a sidebar endpoint, an effect to reconcile subscriptions, or a handler to merge incoming edits.

```tsx
// In a Solid 2 component, using the bound hook from the quick start
function PinnedIssues() {
  const issues = useView(pinnedIssues);
  return (
    <ul>
      <For each={issues.successKeys()}>
        {id => <li>{issues.row(id).value()?.title}</li>}
      </For>
    </ul>
  );
}
```

Here’s the shared view behind that component, simplified from [Pulse](examples/fullstack-vite-plus/src/shared/views.ts).

```ts
// Simplified from Pulse. Both sides register this view.
export const pinnedIssues = defineView({
  name: "pinnedIssues",
  tables: { issues, pins },
  query: (q, t) =>
    q.from({ issue: t.issues })
      .innerJoin({ pin: t.pins }, ({ issue, pin }) => eq(issue.id, pin.issueId))
      .select(({ issue, pin }) => ({
        id: issue.id,
        title: issue.title,
        position: pin.position,
      }))
      .orderBy(({ pin }) => pin.position),
});
```

The [planner](packages/planner/src/plan.ts) sees that `issue.id` belongs to a server table and `pin.issueId` belongs to a local collection. That single equality gives it a plan.

| When… | Work on the server | Work in the browser |
| --- | --- | --- |
| You pin an issue | Update the live query using the pinned IDs, subject to the session’s read scope. | Send the IDs as parameters and join the returned issues with the pins. |
| You drag a pin to the top | The requested IDs stay the same. | Reorder the list using the local positions. |
| A teammate edits a title | Send the changed row to subscribed clients. | Update the title. The ordered keys can stay unchanged. |

A title edit leaves the pin order intact. A change to a sort key or a join can affect many rows.

**Try UIVM** when each new screen means writing more code to coordinate server queries, local state, and live updates. If your existing collections already sync everything you need, or a request and an occasional refetch are enough, you may already have a simpler solution.

## Quick start

Build a task list and a progress counter that share one live source. Complete a task and both components update. The same path handles a server insert or a rejected edit. An in-memory server runs in the browser for this example, so reloading resets the data.

In an existing Solid 2 JSX app, install `@doeixd/uivm`. To run this example from scratch, start in an empty directory with Node.js 24 or later.

```sh
npm init -y
npm install @doeixd/uivm@0.6.0 solid-js@2 @solidjs/web@2
npm install -D vite@8 @solidjs/vite-plugin@3 typescript@5
```

> **Using npm v0.6.0?** The example uses `createSolidHooks` from `main`. Use the [two-line v0.6.0 replacement](#npm-v060-compatibility) in `tasks.ts`. The JSX stays the same.

### Render the subscribers in JSX

Create `main.tsx`. The hook in `./tasks` already knows which client to use. The list reads IDs from the filtered view and write status from the original rows.

```tsx
import { For } from "solid-js";
import { render } from "@solidjs/web";
import { client, openTasks, simulateInsert, tasks, useView } from "./tasks";

function Progress() {
  const all = useView(tasks);
  const open = useView(openTasks);
  return <p>{all.count() - open.count()} of {all.count()} complete</p>;
}

function TaskList() {
  const all = useView(tasks);
  const open = useView(openTasks);
  return (
    <ul>
      <For each={open.allKeys()}>
        {(id) => {
          const task = all.row(id);
          return (
            <li>
              <button onClick={() => client.db.todos.patch(id, { done: true })}>
                Complete
              </button>{" "}
              {task.value()?.title}
              {task.waiting() ? " — saving" : ""}
              {task.error() ? " — Change rejected" : ""}
            </li>
          );
        }}
      </For>
    </ul>
  );
}

render(() => (
  <>
    <Progress />
    <TaskList />
    <button onClick={simulateInsert}>Simulate server insert</button>
  </>
), document.getElementById("app")!);
```

### Define the views and the demo server

Save `tasks.ts` alongside `main.tsx`. The server supplies `tasks`. The browser derives `openTasks` from those rows. The demo server rejects edits to task `1`.

```ts
import { createInMemoryTransport, defineDb, server, view } from "@doeixd/uivm/client";
import { createServer } from "@doeixd/uivm/server";
import { createSolidHooks } from "@doeixd/uivm/solid";

interface Todo {
  id: string;
  title: string;
  done: boolean;
}

const db = defineDb({ todos: server<Todo>({ key: "id" }) });
export const tasks = view("tasks", {
  from: { todos: db.tables.todos },
  query: (q, t) => q.from({ todos: t.todos })
    .select(({ todos }) => ({ id: todos.id, title: todos.title, done: todos.done }))
    .orderBy(({ todos }) => todos.id),
});

export const openTasks = view("openTasks", {
  from: tasks,
  filter: task => !task.done,
});

const transport = createInMemoryTransport();
const api = createServer({
  transport: transport.server,
  tables: db,
  views: [tasks],
  authorize: ({ key }) => key !== "1", // Reject client edits to the locked task.
  initialData: {
    todos: [
      { id: "1", title: "Locked task", done: false },
      { id: "2", title: "Review the PR", done: false },
    ],
  },
});

export const client = db.createClient({ transport: transport.client, views: [tasks] });
export const { useView } = createSolidHooks(client);

export function simulateInsert() {
  api.insert(db.tables.todos, {
    id: crypto.randomUUID(), title: "New server task", done: false,
  });
}
```

### npm v0.6.0 compatibility

Replace the `createSolidHooks` import and the `useView` export in `tasks.ts` with these lines, respectively.

```ts
import { useView as useViewWithClient } from "@doeixd/uivm/solid";
export const useView = (source: typeof tasks | typeof openTasks) => useViewWithClient<Todo>(source, { client });
```

<details>
<summary><strong>Starting from scratch? Add these three Vite, TypeScript, and HTML files.</strong></summary>

**`vite.config.mts`**

```ts
import { defineConfig } from "vite";
import solid from "@solidjs/vite-plugin";

export default defineConfig({ plugins: [solid()] });
```

**`tsconfig.json`**

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "jsx": "preserve",
    "jsxImportSource": "@solidjs/web",
    "strict": true,
    "skipLibCheck": true,
    "noEmit": true
  }
}
```

**`index.html`**

```html
<!doctype html>
<html lang="en">
  <meta charset="utf-8">
  <title>UIVM tasks</title>
  <main id="app"></main>
  <script type="module" src="/main.tsx"></script>
</html>
```

</details>

### Try three changes

Run `npx vite` and open the URL it prints. Start with **0 of 2 complete**.

| Action | What you should see |
| --- | --- |
| Complete **Review the PR** | The task leaves the open list. Progress changes to **1 of 2 complete**. |
| Try to complete **Locked task** | The rejected edit rolls back. The row shows **Change rejected** and progress stays at **1 of 2 complete**. |
| Click **Simulate server insert** | The server adds a task. It appears in the list and progress changes to **1 of 3 complete**. |

The insert button calls the in-memory server directly to simulate a change originating elsewhere. In a deployed app, keep `createServer`, authorization, and database access on the server.

<details>
<summary>Solid development warning in v0.6.0</summary>

With Solid 2.0.6, the adapter’s initial check for an existing reactive bridge can log `STRICT_READ_UNTRACKED`. The three interactions above work with that warning. The adapter on `main` checks for a bridge without making an untracked read. Check the source of any additional warnings in your own components.

</details>

<details>
<summary>Plain TypeScript alternative with <code>h</code></summary>

For a smaller example that lists all tasks, keep `tasks.ts` and change the HTML entry to `/main.ts`. This version needs no JSX compiler.

```ts
import { h, mount } from "@doeixd/uivm/dom";
import { client, simulateInsert, tasks } from "./tasks";

const list = client.mount(tasks);

mount("#app", () =>
  h.div(
    h.for(list, {
      tag: "ul",
      itemTag: "li",
      onFailure: () => h.span("Change rejected"),
      render: (task, id) => h.button({
        onClick: () => client.db.todos.patch(id, { done: !task().done }),
      }, () => task().title, () => task().done ? " — done" : " — open"),
    }),
    h.button({ onClick: simulateInsert }, "Simulate server insert"),
  ),
);
```

`h.for` passes the successful row accessor to `render`. Use `h.list` with `h.matchEntry` when you need the raw entry.

</details>

## How it works

Two questions shape the types you work with.

1. **Where does the data live?** Declare server-owned tables with `server()`. Use `local()`, `singleton()`, `persistent()`, or native TanStack DB collections for browser-owned data such as filters, drafts, and pins. The planner uses that ownership to place joins, filters, aggregates, and limits.
2. **What do we know about a row right now?** Each row entry is an Effect `AsyncResult<Row, Error>`. It can be `Initial`, a `Success` that may still be waiting for confirmation, or a `Failure` that can retain a previous success. The Solid adapter exposes these through `row(id).value()`, `.waiting()`, and `.error()`.

A **cut** is the server portion of a live query. For a project task list, the project ID can change the server subscription while a search box filters the loaded rows locally.

```text
 Server tables                              Browser state
 todos, comments                            project ID, search, drafts
       │                                          │
       ▼                                          │
 ┌──────────────────────────┐                     │
 │ Shared server cut        │ ◄── project ID ─────┤
 │ joins, counts, top 25    │                     │
 └────────────┬─────────────┘                     │
              │ initial rows, then changes        │ search, drafts
              ▼                                   ▼
 ┌─────────────────────────────────────────────────────────┐
 │ Browser live query · TanStack DB                        │
 │ server rows + local state + optimistic writes           │
 └────────────────────────────┬────────────────────────────┘
                              │ keyed row updates
                              ▼
 ┌─────────────────────────────────────────────────────────┐
 │ Solid 2 JSX or the built-in h renderer                  │
 │ update the affected text, attributes, or list positions │
 └─────────────────────────────────────────────────────────┘
```

The typed [`DeltaFrame` protocol](packages/core/src/index.ts) identifies which cut each batch of changes belongs to. Multiple cuts can share a connection. When two components mount the same view with the same client and parameters, the Solid adapter can share the mount. When the last subscriber leaves, it releases the view or keeps it live briefly for a return visit.

### From one view to a screen

[Pulse](examples/fullstack-vite-plus/README.md) is an issue tracker with a project list, detail pages, and a sidebar. Its [view definitions](examples/fullstack-vite-plus/src/shared/views.ts) show how different parts of a screen can use different strategies.

| What the UI needs | How Pulse gets it |
| --- | --- |
| The newest issues | `projectIssuesView` requests a window of 25 issues for the active project. The client can expand the window with `loadMore(25)`. |
| A comment count on every row | `issueCommentCountsView` groups comments on the server. The browser combines the counts with the issue list. The list can show badges without downloading comment bodies. |
| Search as you type | `filteredIssuesView` filters loaded rows in the browser. Searching the entire project requires loading the remaining rows or moving the search to the server. |
| Sidebar counts and a workspace total | `projectStatsView` supplies per-project counts. The browser derives the total from that same result. |

A **fragment** lets components reuse a selection of fields or a nested relation. A **surface** groups a screen’s views, local state, actions, and services. A route can declare those requirements before rendering, so the router can start loading data without waiting for nested components to mount. [Explore fragments and surfaces](skills/uivm/references/queries-fragments-surfaces.md).

### When the user navigates

A route change gives the runtime information about which work matters next. The [preload scheduler](packages/planner/src/scheduler.ts) can pause background work for foreground requests, promote a preload already in flight, and cancel obsolete work. A client can also **park** a view, keeping its subscription live for a bounded time so a return visit can reuse it.

[Pulse decides which issues to preload](examples/fullstack-vite-plus/src/client/issue-warming.ts). Parked views still use memory and server resources, so the [router](examples/fullstack-vite-plus/src/client/router-browser.ts) limits their lifetime and count.

### When the user edits a row

An optimistic write can update the UI before the server responds. UIVM tracks pending work and reconciles the result with the server response. If the server rejects an edit, the row can retain its previous value and expose the error. The quick start uses `allKeys()` so failed rows stay visible. Use `successKeys()` when you only want successful entries.

For workflows that span multiple rows, use transactions, typed commands, and submission tracking. The [SQLite example](examples/sqlite-drizzle/run.mjs) exercises batched writes, and the [Todo example](examples/todo-app/run.mjs) demonstrates rollback.

### What the optional compiler can see

At runtime, UIVM can plan a single view from its query and table ownership. At build time, the [Solid compiler](packages/solid-compiler/src/field-demand.ts) can also inspect which fields components read. The [whole-app optimizer](packages/planner/src/optimizer.ts) traces those requirements back through derived views to their sources.

For example, a list and a counter may use different views of the same issues. With compatible plans, the optimizer can combine their subscriptions, retain the columns needed for keys, filters, and ordering, and omit unused fields and nested relations. If a dynamic property read makes the required fields uncertain, it keeps a wider selection.

This requires generating plans and supplying them to the runtime. Ordinary `useView` calls work without the compiler. See the [Vite integration](packages/uivm/src/vite.ts) and [optimizer tests](packages/planner/test/whole-app-optimizer.test.ts) for the setup and cases where merging is unsafe.

## Integrate one screen

Keep your existing Solid 2 components, router, and JSX toolchain. UIVM’s router, Vite plugin, and compiler are optional. If you use TanStack Start, begin with a browser-only component. There’s no dedicated Start adapter yet.

1. **Share the schema and named views.** Put `defineDb` and `view` in a module both environments can import. [Pulse tables](examples/fullstack-vite-plus/src/shared/tables.ts) and [views](examples/fullstack-vite-plus/src/shared/views.ts) show how to combine server records with browser-owned state.
2. **Connect a server.** Register the views and supply a data source. The [SSE example](examples/sse-server) separates the event stream from control requests. [Pulse’s Node runtime](examples/fullstack-vite-plus/src/server/runtime.ts) adds SQLite, actions, and server rendering.
3. **Connect the browser.** Replace the in-memory transport with [a browser client](examples/fullstack-vite-plus/src/client/main.ts). Export a bound hook as in the quick start, pass `{ client }` to `useView`, or use [`UivmProvider`](examples/solid-router-starter/src/app.tsx).
4. **Choose one owner for each result.** Leave unrelated TanStack Query requests in place. If a UIVM write affects data still served by a Query cache or Start loader, refresh that data explicitly.

### Data sources and writes

**Can I reuse an existing TanStack DB collection?** Yes. On the server, pass `collections` to `createServer`, keyed by table name. On the client, you can supply a `dbClient` or override collections by source ID or alias. The v0.6.0 planner depends on `@tanstack/db@1.0.0-rc.1.10`. Check compatibility with your installed version. See [server collection tests](packages/planner/test/external-collections.test.ts) and [client collection tests](packages/planner/test/native-collections.test.ts).

**Will a background job’s SQL update appear automatically?** Only if that change reaches the running server. A persistence adapter alone does not watch arbitrary SQL writes. Route changes through UIVM or connect a synced collection that emits external changes. For example, [Pulse](examples/fullstack-vite-plus/src/db/sqlite.ts) uses SQLite for durable storage. The server maintains live query state in memory and can load subsets through a configured `loadSubset` adapter.

**Where do permissions belong?** Use a trusted session on the server. See the [server configuration](packages/planner/src/server.ts) and [authorization tests](packages/planner/test/production-primitives.test.ts).

- **Writes** — validate input and use `authorize` to decide whether the session can perform the operation.
- **Rows** — use `scope` to restrict reads. Scoped subscriptions are isolated by default. Set `scopeKey` only when sessions sharing a key have identical read permissions.
- **Columns** — keep private fields out of client-facing sources. The default wire projection is `full`. Selecting fewer fields in a query or hiding them in JSX does not guarantee they stay on the server.

**What if two people edit the same row?** Configure `versionColumn` to detect stale writes and handle `IvmConflictError`. Use `row(id).waiting()` for pending edits and `row(id).error()` for failures.

<details>
<summary>Subscription lifetime, memory, recovery, and SSR</summary>

| Question | Behavior |
| --- | --- |
| What gets shared? | The [Solid adapter](packages/dom/src/solid.ts) can reuse a mount for the same client, view, and parameters. Unmounting releases a reference. The final release disposes the view or parks it for a configured period. |
| How do I manage memory? | Limit page size, the number of parked views, and how long they stay cached. [Pulse’s router](examples/fullstack-vite-plus/src/client/router-browser.ts) sets a two-minute parking window and a maximum of 64 parked views. |
| What happens after a disconnect? | Recovery depends on the transport. When the server sends `@resync`, the client cancels stale preloads and resubscribes live views. [Pulse](examples/fullstack-vite-plus/src/client/main.ts) also enables an offline write queue. |
| Can I use SSR? | Dehydrate confirmed data on the server and hydrate it in the browser. See the [Todo example](examples/todo-app/run.mjs). The quick start above is browser-only. |
| Do I need to learn Effect? | The runtime uses Effect internally. The JSX example uses plain TypeScript callbacks. The [Effect Socket, Worker, and RPC adapters](packages/planner/test/effect-transports-and-rpc.test.ts) are optional. |

</details>

## Performance

The useful questions are how many rows changed, how much data crossed the network, and whether the client could reuse earlier work.

| Scenario | Observed result |
| --- | --- |
| Update one row in a 10,000-row view | 625 B for the change, compared with 1,301 KB for a full refetch |
| Get five group counts from 10,000 rows | 1,158 B for the server aggregate, compared with 891 KB for the rows |
| Open two compatible views with the optional optimizer | 1 subscription and 90.0 KB, down from 2 subscriptions and 658.9 KB |
| Serialize those views for SSR | 31.3 KB with optimization, down from 380.7 KB |
| Change query parameters 20 times on a 2,000-row source with a 25-row window | 5.36 ms on average, no query rebuilds |
| Return to a parked view | 0.34 ms, no additional subscription |

These are results from one local run of [`npm run bench`](scripts/bench.mjs) on Node.js 26.5.0 using an in-memory transport. Timings exclude network latency and browser painting. Query shape, indexes, row size, and the number of affected records all matter.

For fine-grained rendering, iterate over keys and read `row(id).value()` inside each item. Reading `rows()` subscribes the consumer to the whole array. To inspect what changed, use the [DevTools element picker and trace recorder](skills/uivm/references/dom-and-devtools.md).

## Run the examples

The examples use workspace packages. Clone the repository and build from the root with Node.js 24 or later.

```sh
git clone --depth 1 https://github.com/doeixd/uivm.git
cd uivm
npm ci
npm run build
```

### Pulse issue tracker

Pulse uses Vite+, Drizzle, and SQLite locally. Its package manifest links to `../../packages/uivm`, so keep it inside the repository.

```sh
cd examples/fullstack-vite-plus
npm install
npm run dev
```

Open the address printed by Vite. The [Pulse README](examples/fullstack-vite-plus/README.md) covers the demo, deployment, and configuration.

### Other examples

Run these commands from the repository root.

| Command | What it demonstrates |
| --- | --- |
| `npm run demo` | [Interactive browser demo](examples/browser-demo) with latency controls, optimistic updates, and DevTools |
| `npm run example:todo` | [Todo walkthrough](examples/todo-app/run.mjs) with nested comments, rollback, parameter changes, and cleanup |
| `npm run example:sqlite` | [SQLite and Drizzle](examples/sqlite-drizzle) with batched writes and a database restart |
| `npm run example:solid-router` | [Node verification script](examples/solid-router-starter/run.mjs) for both router and router-free views |

The [Solid Router JSX source](examples/solid-router-starter/src/app.tsx) is designed for an existing Solid 2 project with `@solidjs/router`. The verification script runs in Node and does not start a web server.

## API reference

| If you’re building… | Start with… |
| --- | --- |
| A live Solid screen | [Views, queries, and local state](skills/uivm/references/queries-fragments-surfaces.md) and the [Solid adapter](packages/dom/src/solid.ts) |
| A server-rendered app | [Shared routes](examples/fullstack-vite-plus/src/shared/routes.ts), [SSR](examples/fullstack-vite-plus/src/server/runtime.ts), and [browser hydration](examples/fullstack-vite-plus/src/client/main.ts) |
| An app that works through disconnects | [Offline queues and multi-tab sync](packages/planner/src/sync.ts) and [transport middleware](packages/planner/test/pipeline.test.ts) |
| A custom transport or deployment | [WebSocket and MessagePort examples](packages/planner/test/transports-protocol-binary.test.ts), [Effect adapters](packages/planner/test/effect-transports-and-rpc.test.ts), and [Cloudflare Worker](examples/fullstack-vite-plus/cloudflare/worker.ts) |
| Tests for concurrent edits | [Multi-client test harness](packages/planner/src/multi-client-testing.ts) and [server concurrency tests](packages/planner/test/server-concurrency-and-promotion.test.ts) |

<details>
<summary>All 26 package entry points in v0.6.0</summary>

| Import | Purpose |
| --- | --- |
| `@doeixd/uivm` | Combined core, planner, and DOM exports |
| `@doeixd/uivm/client` | Schema and view definitions, client state, writes, and preloading |
| `@doeixd/uivm/server` | Query execution, actions, HTTP handlers, and subscriptions |
| `@doeixd/uivm/core` | Delta frames, streams, async results, and domain errors |
| `@doeixd/uivm/node` | Node server and static file helpers |
| `@doeixd/uivm/dom` | Typed `h` elements, keyed lists, forms, templates, and hydration |
| `@doeixd/uivm/solid` | Solid 2 providers, `useView`, `useSurface`, and forms |
| `@doeixd/uivm/solid-router` | Solid Router integration and route contracts |
| `@doeixd/uivm/router` | Nested routes, transitions, prefetching, and history |
| `@doeixd/uivm/ssr` | HTML and head rendering, streaming, and template injection |
| `@doeixd/uivm/drizzle` | Drizzle tables, SQLite persistence, and `createD1Persistence` |
| `@doeixd/uivm/transports` | SSE, WebSocket, and MessagePort clients |
| `@doeixd/uivm/transports/server` | Connection hub and server transport handlers |
| `@doeixd/uivm/pipeline` | Transport observers, latency simulation, and offline behavior |
| `@doeixd/uivm/protocol` | Packet types, message schemas, validation, and decoding |
| `@doeixd/uivm/codecs/binary` | Binary packet encoding and stream decoding |
| `@doeixd/uivm/cloudflare` | `createDurableObjectTransportHandler` |
| `@doeixd/uivm/rpc` | `IvmRpcGroup` and `createTransportFromRpcClient` |
| `@doeixd/uivm/effect/rpc` | `UivmRpcGroupV2`, `fromEffectRpcClient`, and server bridge |
| `@doeixd/uivm/effect/socket` | Effect socket client and server adapters |
| `@doeixd/uivm/effect/worker` | Effect worker and runner adapters |
| `@doeixd/uivm/vite` | Vite plugin, hot reload, and development server integration |
| `@doeixd/uivm/compiler` | Static analysis, query optimization, diagnostics, and CLI |
| `@doeixd/uivm/solid-compiler` | Solid JSX compilation and field demand analysis |
| `@doeixd/uivm/devtools` | Element picker, live query inspection, and trace recording |
| `@doeixd/uivm/testing` | In-memory harnesses, fixtures, and multi-client testing |

</details>

### Guides

- [Architecture and protocol](skills/uivm/references/architecture-and-protocol.md)
- [Queries, fragments, and surfaces](skills/uivm/references/queries-fragments-surfaces.md)
- [DOM and DevTools](skills/uivm/references/dom-and-devtools.md)
- [Routing, back navigation, and URL state](skills/uivm/references/routing-bfcache-url.md)
- [Transports, persistence, and security](skills/uivm/references/transports-security-persistence.md)
- [API guide](skills/uivm/references/api-reference.md)

For a coding agent, install the [UIVM skill](skills/uivm/SKILL.md) with `npx skills add doeixd/uivm --skill uivm`.

## Development

After installing the workspace dependencies, run these commands from the repository root.

```sh
npm run check   # Build the workspaces and run the test suite
npm run size    # Check bundle budgets
npm run bench   # Run the benchmarks
```

The Pulse demo has its own tests. After installing its dependencies, run `npm test` in `examples/fullstack-vite-plus`.

[MIT](LICENSE) © [doeixd](https://github.com/doeixd)
