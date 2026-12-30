# @doeixd/uivm

**UI View Maintenance** keeps a query result in sync from the database to the screen. Define the query once in TypeScript, subscribe to it from the browser, and render it with Solid 2 JSX or plain TypeScript. When a row changes, UIVM sends the changes to the result and updates the affected UI.

[Try Pulse](https://uivm-pulse-demo.pages.dev) · [Quick start](#quick-start) · [Run the examples](#run-the-examples) · [API reference](#api-reference) · [Release notes](CHANGELOG.md)

## Why UIVM?

Consider an issue tracker with a paginated project list, a search box, and several people editing issues at once.

- **Switch projects.** Change a query parameter on the mounted view. The previous results can stay visible while the next set arrives.
- **Type in the search box.** Filter the rows already loaded in the browser without another server request. Use a server query when search needs to cover unloaded rows too.
- **Close an issue.** Apply the edit immediately and show a pending indicator. If the server rejects it, the row can display the error and its previous value.
- **Open the next issue.** Preload likely destinations and reuse live data when navigating back.

Try these flows in [Pulse](https://uivm-pulse-demo.pages.dev/projects/p-core/issues). Set **API Delay** to **500ms** or **2s**, open an issue, use **j** and **k** to step through the list, then press **u** to return.

## Installation

For an existing project using Node.js 22 or later, install the ESM package.

```sh
npm install @doeixd/uivm
```

Use [`@doeixd/uivm/solid`](examples/solid-router-starter/src/app.tsx) in a Solid 2 JSX app. The quick start uses `@doeixd/uivm/dom`, which works without a JSX compiler.

## Quick start

Build a two-item task list with TypeScript and Vite. Both ends of the connection run in the browser so you can try a live query without setting up a database. Reloading resets the data.

Start in an empty directory with Node.js 24 or later.

```sh
npm init -y
npm install @doeixd/uivm@0.6.0
npm install -D vite@7 typescript@5
```

Create **`index.html`**.

```html
<!doctype html>
<html lang="en">
  <meta charset="utf-8">
  <title>UIVM tasks</title>
  <main id="app"></main>
  <script type="module" src="/main.ts"></script>
</html>
```

Create **`main.ts`** next to it.

```ts
import { createInMemoryTransport, defineDb, server, view } from "@doeixd/uivm/client";
import { createServer } from "@doeixd/uivm/server";
import { h, mount } from "@doeixd/uivm/dom";

interface Todo {
  id: string;
  title: string;
  done: boolean;
}

const db = defineDb({ todos: server<Todo>({ key: "id" }) });
const tasks = view("tasks", {
  from: { todos: db.tables.todos },
  query: (q, t) => q.from({ todos: t.todos })
    .select(({ todos }) => ({ id: todos.id, title: todos.title, done: todos.done }))
    .orderBy(({ todos }) => todos.id),
});

const transport = createInMemoryTransport();
createServer({
  transport: transport.server,
  tables: db,
  views: [tasks],
  initialData: {
    todos: [
      { id: "1", title: "Read the docs", done: true },
      { id: "2", title: "Try a live update", done: false },
    ],
  },
});

const client = db.createClient({ transport: transport.client, views: [tasks] });
const list = client.mount(tasks);

mount("#app", () =>
  h.for(list, {
    tag: "ul",
    itemTag: "li",
    render: (todo, id, result) =>
      h.label(
        h.input({
          type: "checkbox",
          checked: () => todo().done,
          onChange: (done) => client.db.todos.patch(id, { done }),
        }),
        () => todo().title,
        () => result().waiting ? " — saving" : todo().done ? " — done" : " — open",
      ),
  }),
);
```

Start Vite and open the local URL it prints.

```sh
npx vite
```

Check **Try a live update**. Its label changes from **open** to **done**. The in-memory server may confirm the write too quickly for the saving indicator to be visible.

`h.for` creates one `li` per key. Its `render` callback receives the successful row accessor, the key, and the result accessor. Use `onInitial` and `onFailure` on `h.for` for other states. For direct access to each raw entry, use `h.list` with `h.matchEntry`.

> **Moving beyond the demo**
>
> In a deployed app, run `createServer` and persistence on the server. Share the schema and query definitions with the browser. [Pulse’s browser entry](examples/fullstack-vite-plus/src/client/main.ts) and [Worker](examples/fullstack-vite-plus/cloudflare/worker.ts) show the two sides connected over SSE and HTTP.

## How it works

The planner splits a view into server and browser work. The server portion is called a **cut**. It determines which rows and columns must cross the connection. Compatible subscriptions can share server work.

```text
Database ──► server query ──► initial rows, then changes
                                        │
                                        ▼
Browser filters, drafts, pins ──► live client view
                                        │
                                        ▼
                              keyed rows in Solid or h
```

TanStack DB maintains relational results. Effect’s `AsyncResult` tracks whether a row is loading, available, or failed. Solid tracks the values read by the UI. A single edit can affect several rows when it changes a join, group, sort order, or page boundary.

### Common tasks

| Goal | Where to start |
| --- | --- |
| Combine shared data with local state | Declare `server`, `local`, `singleton`, or `persistent` sources in `defineDb`. Derive a filtered view from an existing view and local filters. [Pulse views](examples/fullstack-vite-plus/src/shared/views.ts) |
| Render with Solid 2 JSX | Provide the client with `UivmProvider`. Use `useView`, `successKeys()`, and `row(id)` to read individual cells. [JSX example](examples/solid-router-starter/src/app.tsx) |
| Handle optimistic edits | Read `waiting` while a write is pending. Use `h.matchError` to distinguish validation and authorization failures. [Todo example](examples/todo-app/run.mjs) |
| Page through a large result | Use `loadMore(25)` to expand a window. Use `prefetchMore(25)` to prepare the next rows without showing them yet. [Issue list](examples/fullstack-vite-plus/src/client/surfaces/IssuesPage.ts) |
| Keep navigation responsive | Use `client.preload` with a priority, warm nearby issues, and tune pending indicators on `routerOutlet`. [Warming logic](examples/fullstack-vite-plus/src/client/issue-warming.ts) |
| Render on the server | Dehydrate confirmed data and hydrate the client from the initial page. [SSR example](examples/todo-app/run.mjs) |
| Inspect an update | Use the DevTools element picker, query details, scheduler, and navigation traces. [Browser demo](examples/browser-demo) |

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

Open the address printed by Vite. The [template README](examples/fullstack-vite-plus/README.md) covers the project structure.

### Other examples

Run these commands from the repository root.

| Command | What it demonstrates |
| --- | --- |
| `npm run demo` | [Interactive browser demo](examples/browser-demo) with latency controls, optimistic updates, and DevTools |
| `npm run example:todo` | [Todo walkthrough](examples/todo-app/run.mjs) with nested comments, rollback, parameter changes, and cleanup |
| `npm run example:sqlite` | [SQLite and Drizzle](examples/sqlite-drizzle) with batched writes and a database restart |
| `npm run example:solid-router` | [Node verification script](examples/solid-router-starter/run.mjs) for both router and router-free views |

The [Solid Router JSX source](examples/solid-router-starter/src/app.tsx) is designed for an existing Solid 2 project with `@solidjs/router`. The verification script runs in Node and does not start a web server.

## Transports and deployment

Choose a transport based on where the query runs. Keep the view definition the same when moving from the in-memory example to separate processes.

| Environment | Integration |
| --- | --- |
| HTTP server | [SSE server example](examples/sse-server) with an event stream and control requests |
| WebSockets or message ports | Pair a client from `/transports` with a handler from `/transports/server`. See [transport tests](packages/planner/test/transports-protocol-binary.test.ts). |
| Effect applications | [Socket, Worker, and RPC examples](packages/planner/test/effect-transports-and-rpc.test.ts) show how to manage connection lifetimes. |
| Cloudflare | [Pulse on Pages](https://uivm-pulse-demo.pages.dev) forwards [API requests](examples/fullstack-vite-plus/functions/api/%5B%5Bpath%5D%5D.ts) to a [Worker](examples/fullstack-vite-plus/cloudflare/worker.ts) backed by a Durable Object and D1. |

For a Cloudflare deployment, use your own Worker name, D1 database ID, and Durable Object bindings in the [Wrangler configuration](examples/fullstack-vite-plus/cloudflare/wrangler.jsonc). Point the Pages function at your Worker origin. The checked-in values target the public demo. Build the app in `examples/fullstack-vite-plus` with `npm run build` and publish `dist` together with the Pages functions.

### What changed in v0.6.0

The [v0.6.0 release](https://github.com/doeixd/uivm/releases/tag/v0.6.0) adds composable transport stages, packet schemas, binary codecs, Effect integrations, and a Durable Object transport handler. It also reduces retained navigation state, coalesces queued priority updates, and skips redundant preload work. See the [changelog](CHANGELOG.md) for details.

## Performance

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

## API reference

Import the entry point for the part of the application you are building. For example, `import { createBinaryCodec } from "@doeixd/uivm/codecs/binary"`.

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
