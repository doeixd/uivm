# UIVM · UI View Maintenance

**Write one live relational query. Stream changes from your database to the DOM.**

[**Live demo · Pulse Issue Tracker**](https://uivm-pulse-demo.pages.dev/projects/p-core/issues) starts with 361 issues from the SolidJS 2.0 project. Set **API Delay** to **500ms** or **2s**, open an issue, and use **j** and **k** to step through the list. Watch the subscriptions in UIVM DevTools. [Try offline replay and permission-based rollback locally](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/README.md#try-writes-and-recovery).

[Quick start](#quick-start) · [Capabilities](#capabilities) · [How it works](#how-it-works) · [Performance](#performance) · [API reference](#api-reference) · [Changelog](https://github.com/doeixd/uivm/blob/main/CHANGELOG.md)

With `@doeixd/uivm`, you describe the result a screen needs in TypeScript. The planner decides which work belongs on the server and which belongs in the browser. TanStack DB maintains the relational result, Solid 2 updates the DOM, and Effect represents what’s known about each row while work is pending or fails.

## What does UIVM add to Solid and TanStack DB?

Suppose you’re building a **Pinned issues** sidebar. A user pins three issues from different projects. Their browser owns the pins and the display order. The server owns the issues, and teammates can edit them at any time.

Solid can update the displayed titles. TanStack DB can join the two collections. **How do you keep just the right issues in the browser as the pins change?**

With UIVM, the join itself tells the server which issues to follow. You don’t need a sidebar endpoint, an effect to reconcile subscriptions, or a handler to merge incoming edits.

```tsx
// In a Solid 2 component with useView bound to your app’s client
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

Here’s the shared view behind that component, simplified from [Pulse](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/src/shared/views.ts). Both sides register it.

```ts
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

The [planner](https://github.com/doeixd/uivm/blob/main/packages/planner/src/plan.ts) sees that `issue.id` belongs to a server table and `pin.issueId` belongs to a local collection. That single equality gives it a plan.

| When… | Work on the server | Work in the browser |
| --- | --- | --- |
| You pin an issue | Update the live query using the pinned IDs, subject to the session’s read scope. | Send the IDs as parameters and join the returned issues with the pins. |
| You drag a pin to the top | The requested IDs stay the same. | Reorder the list using the local positions. |
| A teammate edits a title | Send the changed row to subscribed clients. | Update the title. The ordered keys can stay unchanged. |

A title edit leaves the pin order intact. A change to a sort key or a join can affect many rows.

**Try UIVM** when each new screen means writing more code to coordinate server queries, local state, and live updates. If your existing collections already sync everything you need, or a request and an occasional refetch are enough, you may already have a simpler solution.

## Quick start

**Try it in a minute.** Open [Pulse](https://uivm-pulse-demo.pages.dev/projects/p-core/issues), set **API Delay** to **2s**, and type in the issue filter. Filtering loaded rows is immediate. Switch to an uncached project to see the delay. The distinction between a local filter and a server parameter is the heart of this example.

Build the same interaction with two files in a Solid 2 app. The demo runs both sides in memory, so you can test a rejected edit without setting up a database. Reloading resets the data.

```sh
npm install @doeixd/uivm@0.6.0
```

<details>
<summary><strong>Starting from scratch? Set up Vite and Solid 2</strong></summary>

In an empty directory with Node.js 24 or later, run these commands and add the three files below.

```sh
npm init -y
npm install @doeixd/uivm@0.6.0 solid-js@2 @solidjs/web@2
npm install -D vite@8 @solidjs/vite-plugin@3 typescript@5
```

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

### 1. Decide where the data lives

Start `tasks.ts` with the schema. The server owns the tasks. Each browser owns its **Open only** setting. The server rejects edits to the locked task so you can try rollback.

```ts
import { createInMemoryTransport, defineDb, eq, param, server, singleton, view } from "@doeixd/uivm/client";
import { createServer } from "@doeixd/uivm/server";

interface Todo {
  id: string;
  projectId: string;
  title: string;
  done: boolean;
}

const db = defineDb({
  todos: server<Todo>({
    key: "id",
    validate: row => row.title.trim().length > 0,
    authorize: ({ key }) => key !== "1",
  }),
  filters: singleton({ openOnly: false }),
});
```

### 2. Choose what crosses the network

Append both views to `tasks.ts`. The first asks the server for one project. The second reuses its rows and applies the browser’s filter. Changing `openOnly` requires no server request.

```ts
export const projectTodos = view("projectTodos", {
  from: { todos: db.tables.todos },
  params: { projectId: param.string("p1") },
  query: (q, t, p) => q.from({ todo: t.todos })
    .where(({ todo }) => eq(todo.projectId, p.projectId))
    .select(({ todo }) => ({
      id: todo.id, projectId: todo.projectId, title: todo.title, done: todo.done,
    }))
    .orderBy(({ todo }) => todo.id),
});

export const filteredTodos = view("filteredTodos", {
  from: projectTodos,
  state: { filters: db.tables.filters },
  filter: (todo, { filters }) => !filters.openOnly || !todo.done,
});
```

### 3. Connect the server and client

Append this to `tasks.ts`. Only `projectTodos` needs to be registered on both sides. The derived view runs in the browser.

```ts
const transport = createInMemoryTransport();
createServer({
  transport: transport.server,
  tables: db,
  views: [projectTodos],
  initialData: {
    todos: [
      { id: "1", projectId: "p1", title: "Locked task", done: false },
      { id: "2", projectId: "p1", title: "Review the PR", done: false },
      { id: "3", projectId: "p2", title: "Ship the release", done: false },
    ],
  },
});

export const client = db.createClient({
  transport: transport.client,
  views: [projectTodos],
});
```

Finish `tasks.ts` by exporting a hook bound to this client. **Choose one** based on your version.

**npm v0.6.0** uses a small wrapper around the standalone hook.

```ts
import { useView as useClientView, type UseViewOptions } from "@doeixd/uivm/solid";

export const useView = (
  source: typeof projectTodos | typeof filteredTodos,
  options?: Omit<UseViewOptions, "client">,
) => useClientView<Todo>(source, { ...options, client });
```

**On `main`** the factory infers the row type and binds the client for you.

```ts
import { createSolidHooks } from "@doeixd/uivm/solid";

export const { useView } = createSolidHooks(client);
```

### 4. Render the list in Solid 2 JSX

Create `main.tsx`. The project signal drives the server query. Read each task by key so the title and write status update independently of the list order.

```tsx
import { createSignal, For } from "solid-js";
import { render } from "@solidjs/web";
import { client, filteredTodos, useView } from "./tasks";

function App() {
  const [projectId, setProject] = createSignal("p1");
  const list = useView(filteredTodos, { params: { projectId } });
  const { filters, todos } = client.db;

  return (
    <>
      <button onClick={() => setProject("p1")}>Project 1</button>
      <button onClick={() => setProject("p2")}>Project 2</button>
      <label>
        <input type="checkbox" checked={filters().openOnly}
          onChange={e => filters.set({ openOnly: e.currentTarget.checked })} />
        Open only
      </label>
      <ul>
        <For each={list.allKeys()}>
          {id => {
            const task = list.row(id);
            return (
              <li>
                <button onClick={() => todos.patch(id, { done: !task.value()?.done })}>
                  {task.value()?.done ? "Reopen" : "Complete"}
                </button>{" "}
                {task.value()?.title}
                {task.waiting() ? " — saving" : ""}
                {task.error() ? " — Change rejected" : ""}
              </li>
            );
          }}
        </For>
      </ul>
    </>
  );
}

render(App, document.getElementById("app")!);
```

<details>
<summary>Prefer plain TypeScript? Render the same view with <code>h</code></summary>

Skip the hook export in step 3. Change the HTML entry to `/main.ts` and use this in place of `main.tsx`. The built-in renderer needs no JSX compiler.

```ts
import { h, mount } from "@doeixd/uivm/dom";
import { client, filteredTodos } from "./tasks";

const list = client.mount(filteredTodos, { params: { projectId: "p1" } });

mount("#app", () =>
  h.div(
    h.button({ onClick: () => client.db.filters.set({ openOnly: !client.db.filters().openOnly }) },
      "Toggle open only"),
    h.for(list, {
      tag: "ul",
      itemTag: "li",
      onFailure: () => h.span("Change rejected"),
      render: (task, id) => h.button({
        onClick: () => client.db.todos.patch(id, { done: !task().done }),
      }, () => task().title, () => task().done ? " — done" : " — open"),
    }),
  ),
);
```

This shorter version stays on Project 1. `h.for` passes a successful row accessor to `render`. Use `h.list` with `h.matchEntry` for raw entries.

</details>

### Try it

Run `npx vite` and open the URL it prints.

| Try this | What to watch for |
| --- | --- |
| Complete **Review the PR** | Its button changes to **Reopen**. |
| Check **Open only** | The completed task disappears. Clear the filter to bring it back. |
| Complete **Locked task** | The server rejects the write. The task stays open and shows **Change rejected**. |
| Open **Project 2** | The same component now shows **Ship the release**. |

Keep the in-memory server in the browser only for this demo. [Connect a real server](#integrate-one-screen) before deploying.

<details>
<summary>Solid development warning in v0.6.0</summary>

With Solid 2.0.6, the adapter’s initial check for an existing reactive bridge can log `STRICT_READ_UNTRACKED`. The interactions above work with that warning. The adapter on `main` checks for a bridge without making an untracked read. Check the source of any additional warnings in your own components.

</details>

## How it works

Two questions shape the types you work with.

1. **Where does the data live?** Declare server-owned tables with `server()`. Use `local()`, `singleton()`, `persistent()`, or native TanStack DB collections for browser-owned data such as filters, drafts, and pins. The planner uses that ownership to place joins, filters, aggregates, and limits.
2. **What do we know about a row right now?** Each row entry is an Effect `AsyncResult<Row, Error>`. It can be `Initial`, a `Success` that may still be waiting for confirmation, or a `Failure` that can retain a previous success. The Solid adapter exposes these through `row(id).value()`, `.waiting()`, and `.error()`.

A **cut** is the server portion of a live query. In the quick start, changing the project ID updates the server subscription. Toggling **Open only** filters the loaded rows locally.

```text
 Server tables                              Browser state
 todos, comments                            project ID, filters, drafts
       │                                          │
       ▼                                          │
 ┌──────────────────────────┐                     │
 │ Shared server cut        │ ◄── project ID ─────┤
 │ joins, counts, top 25    │                     │
 └────────────┬─────────────┘                     │
              │ initial rows, then changes        │ filters, drafts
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

The typed [`DeltaFrame` protocol](https://github.com/doeixd/uivm/blob/main/packages/core/src/index.ts) identifies which cut each batch of changes belongs to. Multiple cuts can share a connection. When two components mount the same view with the same client and parameters, the Solid adapter can share the mount. When the last subscriber leaves, it releases the view or keeps it live briefly for a return visit.

## Capabilities

Start with the task list above. Each section below solves a problem you might run into as the app grows. You can use the query runtime with your existing Solid components and router.

[Loading and errors](#show-the-right-loading-and-error-states) · [Related data](#add-comments-counts-and-pagination) · [Writes and forms](#turn-an-edit-into-a-workflow) · [Navigation](#load-a-screen-before-its-components-mount) · [Offline](#keep-working-through-a-disconnect) · [Optimization](#find-and-reduce-wasted-work)

### Show the right loading and error states

In the quick start, try replacing `list.allKeys()` with `list.successKeys()` and rejecting the locked edit again. The failed entry drops out of the list. That’s useful for a success-only summary, but it hides the error in an editor.

| What the user should see | What to read |
| --- | --- |
| A skeleton on the first load | Check `list.error()` first, then `list.ready()`. An empty result can be ready. |
| The old list while a new filter loads | Pass `keepPreviousData: true` to `useView` and show an indicator with `list.refreshing()`. Use this only where showing old results makes sense. |
| A saving indicator beside one task | Read `list.row(id).waiting()`. Use `list.waiting()` for a screen-wide indicator. |
| A rejected edit beside its previous value | Iterate over `allKeys()` and read the row’s `value()` and `error()`. |

The [Solid adapter tests](https://github.com/doeixd/uivm/blob/main/packages/dom/test/solid-adapter.test.ts) exercise refreshes, retries, and cleanup. The [browser demo](https://github.com/doeixd/uivm/tree/main/examples/browser-demo) shows which items render during a write.

### Add comments, counts, and pagination

Suppose every task now needs a comment badge. Start by asking whether the screen needs the comments themselves.

| What you need | Where to start |
| --- | --- |
| Just a number beside each task | Use [`relCount("comments")`](https://github.com/doeixd/uivm/blob/main/packages/planner/test/schema-queries-and-aggregates.test.ts) on a declared relation, or group comments by task ID on the server. |
| Full threads on the detail page | Use [`include`](https://github.com/doeixd/uivm/blob/main/examples/todo-app/run.mjs) to load a nested relation with its parent. Share repeated field selections with a [fragment](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/src/shared/fragments.ts). |
| A long list | Order the query and add `.limit(25)`. Call `loadMore(25)` on the mounted view to expand it. A local search sees only loaded rows. |
| One total shared by several screens | Derive it from an existing view with `defineDerivedValue`. See [`totalIssuesValue` in Pulse](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/src/shared/views.ts). |

### Turn an edit into a workflow

A checkbox needs one `patch`. A **Create issue with first comment** button needs both writes to succeed together. Use a [transaction](https://github.com/doeixd/uivm/blob/main/examples/sqlite-drizzle/run.mjs) for that boundary. If a button, keyboard shortcut, and form all trigger the operation, put the behavior in a [command](https://github.com/doeixd/uivm/blob/main/packages/planner/test/commands-tracking-and-routes.test.ts) and share its pending state.

<details>
<summary>Forms, validation, and server actions</summary>

- **Reuse a schema.** [`fromDrizzle`](https://github.com/doeixd/uivm/blob/main/packages/planner/test/drizzle-derivation.test.ts) derives table metadata from Drizzle. Define field rules once and use `createForm` to manage input and validation. The same model can supply filters and grid columns.
- **Keep privileged work on the server.** Share a typed `defineAction` contract and register its `implementAction` handler on the server. Validate and authorize there, even if the browser already checked the form.
- **Support ordinary HTML submissions.** The [SSE server example](https://github.com/doeixd/uivm/blob/main/examples/sse-server/server.mjs) accepts form posts and JSON. In JSX, use `createSolidForm` for reactive input props.

</details>

### Load a screen before its components mount

If a project page mounts, fetches a project, then mounts a list that requests issues, you’ve created a waterfall. When the URL already contains the project ID, both queries can start together. Declare them in the [route definition](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/src/shared/routes.ts). Group the views, actions, and state a component needs in a [surface](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/queries-fragments-surfaces.md).

For navigation, choose the kind of work you want to reuse.

- **First visit.** Render on the server, serialize confirmed results, and [hydrate them in the browser](https://github.com/doeixd/uivm/blob/main/examples/todo-app/run.mjs).
- **Likely next visit.** Start a low-priority `client.preload`. The [scheduler](https://github.com/doeixd/uivm/blob/main/packages/planner/test/priority-preload-scheduler.test.ts) can promote an in-flight preload when the user opens the destination. [Pulse](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/src/client/issue-warming.ts) uses this for keyboard navigation.
- **Back navigation.** `client.park` keeps a subscription live briefly after leaving a screen. [Bound the lifetime and count](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/src/client/router-browser.ts) because parked views still consume memory and server resources.

Already using Solid Router? The [JSX starter](https://github.com/doeixd/uivm/blob/main/examples/solid-router-starter/src/app.tsx) shows route preloading and router-free hooks side by side.

### Keep working through a disconnect

Start with the [Pulse offline experiment](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/README.md#try-writes-and-recovery). Go offline, edit a task, reconnect, and watch the queued write replay. The [browser client](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/src/client/main.ts) combines an offline queue with cross-tab updates.

An offline queue handles **unsent writes**. Subscription recovery handles **missed reads**. When the server sends `@resync`, the client cancels stale preloads and resubscribes live views. For competing edits, configure `versionColumn` and handle `IvmConflictError` so users can resolve a stale write.

### Find and reduce wasted work

Open [DevTools](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/dom-and-devtools.md) first. Inspect a row, its live query, and the work scheduled during navigation. The next step depends on what you find.

| Symptom | What to try |
| --- | --- |
| Editing one row updates a whole list | Iterate over keys and read `row(id).value()` inside the item. Reading `rows()` gives the consumer a dependency on the entire array. |
| The server sends large nested records nobody displays | Check the selected fields and relations. The optional optimizer can prune unused columns and nested results. |
| Two screens request overlapping data | Compare the query plans. Compatible views can share server work. Different permissions, limits, or grouping can require separate subscriptions. |

<details>
<summary>How the build tools connect UI reads to query plans</summary>

The [Solid compiler](https://github.com/doeixd/uivm/blob/main/packages/solid-compiler/src/field-demand.ts) inspects which fields components read. The [whole-app optimizer](https://github.com/doeixd/uivm/blob/main/packages/planner/src/optimizer.ts) traces those reads through derived views to their sources. It keeps fields required for keys, filters, and ordering. A dynamic property read can force it to keep a wider selection.

Enable `optimizer: true` in the [Vite plugin](https://github.com/doeixd/uivm/blob/main/packages/uivm/src/vite.ts) to generate `virtual:uivm/plans`. Supply the appropriate `compiledPlans` to the server and client. The [optimizer tests](https://github.com/doeixd/uivm/blob/main/packages/planner/test/whole-app-optimizer.test.ts) show how to compare results and subscription counts with and without those plans.

The optional JSX compiler also supports [keyed list transformations, static templates, SSR, and hydration](https://github.com/doeixd/uivm/blob/main/packages/solid-compiler/test/solid-compiler.test.ts). Ordinary `useView` calls work with the standard Solid toolchain.

</details>

## Integrate one screen

Keep your existing Solid 2 components, router, and JSX toolchain. UIVM’s router, Vite plugin, and compiler are optional. If you use TanStack Start, begin with a browser-only component. There’s no dedicated Start adapter yet.

1. **Share the schema and named views.** Put `defineDb` and `view` in a module both environments can import. [Pulse tables](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/src/shared/tables.ts) and [views](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/src/shared/views.ts) show how to combine server records with browser-owned state.
2. **Connect a server.** Register the views and supply a data source. The [SSE example](https://github.com/doeixd/uivm/tree/main/examples/sse-server) separates the event stream from control requests. [Pulse’s Node runtime](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/src/server/runtime.ts) adds SQLite, actions, and server rendering.
3. **Connect the browser.** Replace the in-memory transport with [a browser client](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/src/client/main.ts). Export a bound hook as in the quick start, pass `{ client }` to `useView`, or use [`UivmProvider`](https://github.com/doeixd/uivm/blob/main/examples/solid-router-starter/src/app.tsx).
4. **Choose one owner for each result.** Leave unrelated TanStack Query requests in place. If a UIVM write affects data still served by a Query cache or Start loader, refresh that data explicitly.

### Data sources and writes

**Can I reuse an existing TanStack DB collection?** Yes. On the server, pass `collections` to `createServer`, keyed by table name. On the client, you can supply a `dbClient` or override collections by source ID or alias. The v0.6.0 planner depends on `@tanstack/db@1.0.0-rc.1.10`. Check compatibility with your installed version. See [server collection tests](https://github.com/doeixd/uivm/blob/main/packages/planner/test/external-collections.test.ts) and [client collection tests](https://github.com/doeixd/uivm/blob/main/packages/planner/test/native-collections.test.ts).

**Will a background job’s SQL update appear automatically?** Only if that change reaches the running server. A persistence adapter alone does not watch arbitrary SQL writes. Route changes through UIVM or connect a synced collection that emits external changes. For example, [Pulse](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/src/db/sqlite.ts) uses SQLite for durable storage. The server maintains live query state in memory and can load subsets through a configured `loadSubset` adapter.

**Where do permissions belong?** Use a trusted session on the server. See the [server configuration](https://github.com/doeixd/uivm/blob/main/packages/planner/src/server.ts) and [authorization tests](https://github.com/doeixd/uivm/blob/main/packages/planner/test/production-primitives.test.ts).

- **Writes** — validate input and use `authorize` to decide whether the session can perform the operation.
- **Rows** — use `scope` to restrict reads. Scoped subscriptions are isolated by default. Set `scopeKey` only when sessions sharing a key have identical read permissions.
- **Columns** — keep private fields out of client-facing sources. The default wire projection is `full`. Selecting fewer fields in a query or hiding them in JSX does not guarantee they stay on the server.

### Choose a deployment

Use [Node with SSE](https://github.com/doeixd/uivm/blob/main/examples/sse-server/server.mjs) for a small server or [Cloudflare Workers, Durable Objects, and D1](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/cloudflare/worker.ts) for an edge deployment. For multiple server processes, use [Postgres or Redis pub/sub](https://github.com/doeixd/uivm/blob/main/packages/planner/src/pubsub.ts) to distribute mutations between them. [Multi-client tests](https://github.com/doeixd/uivm/blob/main/packages/planner/src/multi-client-testing.ts) help exercise concurrent edits before deployment.

See the [transport and persistence guide](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/transports-security-persistence.md) for WebSockets, SQLite, and the optional Effect adapters.

## Performance

The useful questions are how many rows changed, how much data crossed the network, and whether the client could reuse earlier work.

| Scenario | Observed result |
| --- | --- |
| Deliver one row update in a 1,000-row / 10,000-row view | 0.50 ms / 0.31 ms on average over 50 updates each, with no full scans reported |
| Update one row in a 10,000-row view | 625 B for the change, compared with 1,301 KB for a full refetch |
| Get five group counts from 10,000 rows | 1,158 B for the server aggregate, compared with 891 KB for the rows |
| Open two compatible views with the optional optimizer | 1 subscription and 90.0 KB, down from 2 subscriptions and 658.9 KB |
| Serialize those views for SSR | 31.3 KB with optimization, down from 380.7 KB |
| Change query parameters 20 times on a 2,000-row source with a 25-row window | 5.36 ms on average, no query rebuilds |
| Expand a live window from 25 to 50 rows | 7.05 ms |
| Return to a parked view | 0.34 ms, no additional subscription |

These are results from one local run of [`npm run bench`](https://github.com/doeixd/uivm/blob/main/scripts/bench.mjs) on Node.js 26.5.0 using an in-memory transport. Timings exclude network latency and browser painting. Query shape, indexes, row size, and the number of affected records all matter.

### How correctness is checked

The [semantic equivalence tests](https://github.com/doeixd/uivm/blob/main/packages/planner/test/semantic-equivalence.test.ts) compare a split query against TanStack DB running over the full data set, including a 60-step randomized sequence. [Protocol models](https://github.com/doeixd/uivm/tree/main/specs) cover parameter changes, offline replay, and atomic batches. The [regression tests](https://github.com/doeixd/uivm/blob/main/packages/planner/test/tla-and-security-regressions.test.ts) exercise failure cases in the implementation.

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

Open the address printed by Vite. The [Pulse README](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/README.md) covers the demo, deployment, and configuration.

### Other examples

Run these commands from the repository root.

| Command | What it demonstrates |
| --- | --- |
| `npm run demo` | [Interactive browser demo](https://github.com/doeixd/uivm/tree/main/examples/browser-demo) with latency controls, optimistic updates, and DevTools |
| `npm run example:todo` | [Todo walkthrough](https://github.com/doeixd/uivm/blob/main/examples/todo-app/run.mjs) with nested comments, rollback, parameter changes, and cleanup |
| `npm run example:sqlite` | [SQLite and Drizzle](https://github.com/doeixd/uivm/tree/main/examples/sqlite-drizzle) with batched writes and a database restart |
| `node examples/sse-server/server.mjs` | [HTTP server](https://github.com/doeixd/uivm/blob/main/examples/sse-server/server.mjs) with an SSE stream, control requests, and HTML forms |
| `npm run example:solid-router` | [Node verification script](https://github.com/doeixd/uivm/blob/main/examples/solid-router-starter/run.mjs) for both router and router-free views |

The [Solid Router JSX source](https://github.com/doeixd/uivm/blob/main/examples/solid-router-starter/src/app.tsx) is designed for an existing Solid 2 project with `@solidjs/router`. The verification script runs in Node and does not start a web server.

## API reference

Start with `@doeixd/uivm/client` for data, `@doeixd/uivm/server` for server work, and `@doeixd/uivm/solid` for JSX or `@doeixd/uivm/dom` for plain TypeScript. Import additional modules as you need them.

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

- [Architecture and protocol](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/architecture-and-protocol.md)
- [Queries, fragments, and surfaces](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/queries-fragments-surfaces.md)
- [DOM and DevTools](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/dom-and-devtools.md)
- [Routing, back navigation, and URL state](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/routing-bfcache-url.md)
- [Transports, persistence, and security](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/transports-security-persistence.md)
- [API guide](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/api-reference.md)

For a coding agent, install the [UIVM skill](https://github.com/doeixd/uivm/blob/main/skills/uivm/SKILL.md) with `npx skills add doeixd/uivm --skill uivm`.

## Development

After installing the workspace dependencies, run these commands from the repository root.

```sh
npm run check   # Build the workspaces and run the test suite
npm run docs:check  # Check public exports, documented imports and the npm README
npm run size    # Check bundle budgets
npm run bench   # Run the benchmarks
```

After editing this README, run `npm run docs:sync` to update the npm copy with GitHub links. See the [documentation guide](https://github.com/doeixd/uivm/blob/main/docs/README.md) for the skill, references, and historical design notes.

The Pulse demo has its own tests. After installing its dependencies, run `npm test` in `examples/fullstack-vite-plus`.

[MIT](https://github.com/doeixd/uivm/blob/main/LICENSE) © [doeixd](https://github.com/doeixd)
