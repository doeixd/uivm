# @doeixd/uivm

**Write one live query across the server and browser. UIVM turns it into a subscription and keeps the result current on both sides.**

Solid updates the UI. TanStack DB maintains queries over collections. **UIVM uses the query itself to decide which server data the browser needs** and keeps that subscription in sync as local state changes.

The goal is to make adding a live screen as simple as defining the data it needs. Once you connect your data source and transport, you can register a view without building a new endpoint, a subscription protocol, and a client cache updater for that screen.

[Try Pulse](https://uivm-pulse-demo.pages.dev/projects/p-core/issues) · [Quick start](#quick-start) · [Integrate one screen](#integrate-one-screen) · [Performance](#performance) · [API reference](#api-reference) · [Changelog](CHANGELOG.md)

## One query, two places to run it

Imagine a **Pinned issues** sidebar. The browser owns the pins and their order. The server owns the issues. A user can pin three issues from three different projects, drag them into a new order, and see a teammate rename one.

You could sync every issue to the browser. Or you could watch the local pins, send the IDs to the server, keep that subscription up to date, and merge incoming changes into the list. With UIVM, the join describes which issues to subscribe to.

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

UIVM reads the join and the ownership of each table to decide where the work runs.

| What happens | What UIVM does |
| --- | --- |
| You pin an issue | Sends the pinned IDs as parameters to the server query. The server streams matching issues within the session’s read scope. |
| You reorder the pins | Runs the join and sort in the browser. The order stays local. |
| A teammate renames a pinned issue | Delivers the changed row to the browser. TanStack DB maintains the joined result and Solid updates the title. |

The server portion of a view is called a **cut**. UIVM manages its initial results, subsequent changes, and subscription lifetime. Compatible views can share a cut. You still own authorization, persistence, and getting external database changes into the server.

[See the Pulse view](examples/fullstack-vite-plus/src/shared/views.ts) · [See the collection integration test](packages/planner/test/native-collections.test.ts)

## When to use UIVM

- **You already use Solid and TanStack DB.** If your collections already sync exactly the rows you need, keep that setup. UIVM helps when you’re writing custom sync logic for each new screen.
- **You use TanStack Query or Start.** Keep request-based data in your existing loaders and queries. Try UIVM on one screen where other users’ edits or changing local selections need to update a live result. There’s no dedicated Start adapter yet.

## Quick start

This example runs an in-memory server in the browser so you can try a live subscription, a rejected write, and a server update without setting up a backend.

In an existing Solid 2 JSX app, install `@doeixd/uivm`. To run this example from scratch, start in an empty directory with Node.js 24 or later.

```sh
npm init -y
npm install @doeixd/uivm@0.6.0 solid-js@2 @solidjs/web@2
npm install -D vite@8 @solidjs/vite-plugin@3 typescript@5
```

This small app runs both ends of the connection in the browser. It has two subscribers, an open-task list and a progress counter. Reloading resets the data.

### Render the subscribers in JSX

Create `main.tsx`. Both components use the same views. The filtered view determines which IDs appear. The original row carries the write result, so a rejected task can display its error.

```tsx
import { For } from "solid-js";
import { render } from "@solidjs/web";
import { useView } from "@doeixd/uivm/solid";
import { client, openTasks, simulateInsert, tasks } from "./tasks";

function Progress() {
  const all = useView(tasks, { client });
  const open = useView(openTasks, { client });
  return <p>{all.count() - open.count()} of {all.count()} complete</p>;
}

function TaskList() {
  const all = useView(tasks, { client });
  const open = useView(openTasks, { client });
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

export function simulateInsert() {
  api.insert(db.tables.todos, {
    id: crypto.randomUUID(), title: "New server task", done: false,
  });
}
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

## Bind Solid hooks once (unreleased)

On `main`, export hooks next to the client in `tasks.ts`. The quick start above uses the published v0.6.0 API.

```ts
import { createSolidHooks } from "@doeixd/uivm/solid";

// After creating the client
export const { useView, useSurface, useClient } = createSolidHooks(client);
```

Components can now import the bound hooks without a provider. TypeScript infers the projected row and checks declared view parameters. `useClient()` preserves the client's concrete type, including its table methods.

```tsx
import { openTasks, tasks, useView } from "./tasks";

function Progress() {
  const all = useView(tasks);
  const open = useView(openTasks);
  return <p>{all.count() - open.count()} of {all.count()} complete</p>;
}
```

If the active client can change, pass a Solid accessor directly.

```ts
const [currentClient, setClient] = createSignal(client);
const hooks = createSolidHooks(currentClient);
```

- `hooks.useView(tasks)` keeps the same handle across switches. It drops the previous client's rows even with `keepPreviousData`. The standalone hook also accepts `useView(tasks, { client: currentClient })`.
- Read `hooks.useClient()` inside a reactive scope or event handler to get the current client.
- With an accessor, `const board = hooks.useSurface(surface)` returns an accessor too. Read `board().views` and `board().actions` so they follow the active client. With a fixed client, use `board.views` and `board.actions` directly.

The factory leaves client disposal to your application.

## Integrate one screen

1. **Share the schema and named views.** Put `defineDb` and `view` in a module both environments can import. [Pulse tables](examples/fullstack-vite-plus/src/shared/tables.ts) and [views](examples/fullstack-vite-plus/src/shared/views.ts) show how to combine server records with browser-owned state.
2. **Connect a server.** Register the views and supply a data source. The [SSE example](examples/sse-server) separates the event stream from control requests. [Pulse’s Node runtime](examples/fullstack-vite-plus/src/server/runtime.ts) adds SQLite, actions, and server rendering.
3. **Connect the browser.** Replace the in-memory transport with [a browser client](examples/fullstack-vite-plus/src/client/main.ts). Pass `{ client }` to `useView` or share one client through [`UivmProvider`](examples/solid-router-starter/src/app.tsx). You can use your existing JSX toolchain without adopting UIVM’s router, compiler, or Vite plugin.
4. **Choose one owner for each result.** Leave unrelated TanStack Query requests in place. If a UIVM write affects data still served by a Query cache or Start loader, refresh that data explicitly.

### Data sources and writes

**Can I reuse an existing TanStack DB collection?** Yes. On the server, pass `collections` to `createServer`, keyed by table name. On the client, you can supply a `dbClient` or override collections by source ID or alias. The v0.6.0 planner depends on `@tanstack/db@1.0.0-rc.1.10`. Check compatibility with your installed version. See [server collection tests](packages/planner/test/external-collections.test.ts) and [client collection tests](packages/planner/test/native-collections.test.ts).

**Will a background job’s SQL update appear automatically?** Only if that change reaches the running server. A persistence adapter alone does not watch arbitrary SQL writes. Route changes through UIVM or connect a synced collection that emits external changes. For example, [Pulse](examples/fullstack-vite-plus/src/db/sqlite.ts) uses SQLite for durable storage. The server maintains live query state in memory and can load subsets through a configured `loadSubset` adapter.

**Where do permissions belong?** Use a trusted session on the server. See the [server configuration](packages/planner/src/server.ts) and [authorization tests](packages/planner/test/production-primitives.test.ts).

- **Writes** — validate input and use `authorize` to decide whether the session can perform the operation.
- **Rows** — use `scope` to restrict reads. Scoped subscriptions are isolated by default. Set `scopeKey` only when sessions sharing a key have identical read permissions.
- **Columns** — keep private fields out of client-facing sources. The default wire projection is `full`. Selecting fewer fields in a query or hiding them in JSX does not guarantee they stay on the server.

**What if two people edit the same row?** Configure `versionColumn` to detect stale writes and handle `IvmConflictError`. In JSX, use `row(id).waiting()` for pending edits and `row(id).error()` for failures. A failed entry can retain its previous value. `allKeys()` includes failed entries, while `successKeys()` excludes them.

### Subscriptions, recovery, and rendering

| Question | Behavior |
| --- | --- |
| What gets shared? | The [Solid adapter](packages/dom/src/solid.ts) can reuse a mount for the same client, view, and parameters. Unmounting releases a reference. The final release disposes the view or parks it for a configured period. |
| How do I manage memory? | Limit page size, the number of parked views, and how long they stay cached. [Pulse’s router](examples/fullstack-vite-plus/src/client/router-browser.ts) sets a two-minute parking window and a maximum of 64 parked views. |
| What happens after a disconnect? | Recovery depends on the transport. When the server sends `@resync`, the client cancels stale preloads and resubscribes live views. [Pulse](examples/fullstack-vite-plus/src/client/main.ts) also enables an offline write queue. |
| Can I use SSR? | Dehydrate confirmed data on the server and hydrate it in the browser. See the [Todo example](examples/todo-app/run.mjs). The quick start above is browser-only. |
| Do I need to learn Effect? | The runtime uses Effect internally. The JSX example uses plain TypeScript callbacks. The [Effect Socket, Worker, and RPC adapters](packages/planner/test/effect-transports-and-rpc.test.ts) are optional. |

## Performance

### What work can be skipped?

- **Rendering.** Reading `row(id)` creates a reactive cell for that key. When only a value changes, the ordered success keys can retain their identity. Reading a whole `rows()` array instead gives a component a broader dependency.
- **Data transfer.** The optional [query optimizer](packages/planner/test/whole-app-optimizer.test.ts) can prune unused columns and merge compatible subscriptions. In the benchmark below, the optimized pair of views used one subscription and 90 KB for initial results, compared with two subscriptions and 658.9 KB.
- **Navigation.** Use `loadMore(25)` to expand a page or `prefetchMore(25)` to prepare rows before revealing them. [Pulse](examples/fullstack-vite-plus/src/client/issue-warming.ts) prioritizes likely destinations and cancels obsolete work. Try **API Delay → 2s**, open an issue, press **j** or **k** to step through the list, then **u** to return.

### Measurements

These results come from one local run of [`npm run bench`](scripts/bench.mjs) on Node.js 26.5.0. Mutation timings measure a server update through delivery of a client row delta in memory. They exclude browser painting and network latency.

| Scenario | Observed result |
| --- | --- |
| One row updated in a 1,000-row view, mean of 50 | 0.97 ms |
| One row updated in a 10,000-row view, mean of 50 | 0.95 ms |
| One update compared with refetching 10,000 rows | 625 B vs. 1,301 KB |
| Change parameters on a 2,000-row query returning 25 rows, mean of 20 | 15.29 ms, no query rebuilds |
| Expand a live window from 25 to 50 rows | 10.85 ms |
| Reuse a parked view on back navigation | 0.63 ms, no additional server subscriptions |

The two mutation cases reported zero full scans. Results depend on the query, indexes, number of affected rows, and hardware. The benchmark also covers grouped queries, initial DOM rendering, SSR, and the whole-app optimizer.

The Vite 8.4.6 production build of the JSX example above produced about 221 KB of gzipped JavaScript, including Solid, the client, and the in-browser server. For individual package measurements, run `npm run size` from the repository root.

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

Start with `@doeixd/uivm/client`, `@doeixd/uivm/server`, and `@doeixd/uivm/solid`. For transport options, see the [WebSocket and MessagePort examples](packages/planner/test/transports-protocol-binary.test.ts) and [Cloudflare Worker](examples/fullstack-vite-plus/cloudflare/worker.ts).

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
