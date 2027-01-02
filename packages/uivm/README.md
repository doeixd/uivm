# UIVM · UI View Maintenance

**Write one live relational query. Stream changes from your database to the DOM.**

[**Live demo · Pulse Issue Tracker**](https://uivm-pulse-demo.pages.dev/projects/p-core/issues) starts with 361 issues from the SolidJS 2.0 project. Set **API Delay** to **500ms** or **2s**, open an issue, and use **j** and **k** to step through the list. Watch the subscriptions in UIVM DevTools. [Try offline replay and permission-based rollback locally](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/README.md#try-writes-and-recovery).

[Quick start](#quick-start) · [Capabilities](#capabilities) · [Feature cookbook](#feature-cookbook) · [How it works](#how-it-works) · [Performance](#performance) · [API reference](#api-reference) · [Changelog](https://github.com/doeixd/uivm/blob/main/CHANGELOG.md)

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
npm install @doeixd/uivm@0.9.0
```

<details>
<summary><strong>Starting from scratch? Set up Vite and Solid 2</strong></summary>

In an empty directory with Node.js 24 or later, run these commands and add the three files below.

```sh
npm init -y
npm install @doeixd/uivm@0.9.0 solid-js@2 @solidjs/web@2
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

Finish `tasks.ts` by exporting a hook bound to this client. The factory infers the selected fields and checks declared view parameters. Components can import `useView` directly without a provider.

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

For schema design, templates, Drizzle, SSR, and production patterns, jump to the [feature cookbook](#feature-cookbook).

Try these changes independently against the [quick start](#quick-start). Each starts with the same two files, `tasks.ts` and `main.tsx`.

[Counts](#show-1-of-2-without-a-second-request) · [Loading](#keep-the-list-visible-during-a-refresh) · [Transactions](#commit-two-edits-together) · [Pagination](#load-another-page-on-demand) · [Navigation](#preload-a-project-on-intent) · [Offline](#queue-an-edit-and-replay-it) · [DevTools](#see-what-work-an-edit-triggers)

### Show 1 of 2 without a second request

In `main.tsx`, add `projectTodos` to the imports from `./tasks`. Inside `App`, read the project total alongside the filtered list.

```tsx
const all = useView(projectTodos, { params: { projectId } });
```

Add this line above `<ul>`.

```tsx
<p>Showing {list.count()} of {all.count()}</p>
```

Complete **Review the PR** and check **Open only**.

```text
Showing 2 of 2          Showing 1 of 2
  Locked task             Locked task
  Review the PR
```

Both views use the same project rows. With pagination, these counts describe the loaded window. For a total across the whole project, ask the server to count.

<details>
<summary>Count every task in each project on the server</summary>

In `tasks.ts`, add this view before `createServer`. Register it in both `views` arrays alongside `projectTodos`.

```ts
import { count } from "@doeixd/uivm/client";

export const projectCounts = view("projectCounts", {
  from: { todos: db.tables.todos },
  query: (q, t) => q.from({ todo: t.todos })
    .groupBy(({ todo }) => todo.projectId)
    .select(({ todo }) => ({
      projectId: todo.projectId,
      total: count(todo.id),
    })),
});
```

Import `projectCounts` in `main.tsx` and declare `const counts = useView(projectCounts)` inside `App`. Once loaded, `counts.rows()` returns one result per project.

```json
[
  { "projectId": "p1", "total": 2 },
  { "projectId": "p2", "total": 1 }
]
```

[Pulse uses the same pattern for comment badges](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/src/shared/views.ts).

</details>

### Keep the list visible during a refresh

Replace the `list` declaration inside `App`. Add the status line above the list.

```tsx
const list = useView(filteredTodos, {
  params: { projectId },
  keepPreviousData: true,
});
const status = () => list.refreshing() ? "Updating…" :
  list.ready() ? "" : list.error() ? "Could not load tasks" : "Loading…";
```

```tsx
<p role="status">{status()}</p>
```

When you switch projects, the previous rows stay visible until the next result arrives. The in-memory server can settle too quickly to see the indicator. Try the same interaction in [Pulse](https://uivm-pulse-demo.pages.dev/projects/p-core/issues) with **API Delay** set to **2s**. Use this option only when it’s appropriate to show the previous results. For row-level errors, keep `list.allKeys()` in the editor so a rejected task stays visible.

### Commit two edits together

Add this function to `tasks.ts`. It completes a task and creates a follow-up in the same transaction.

```ts
export function finishAndFollowUp(id: string) {
  return client.tx.batch(tx => {
    tx.patch(db.tables.todos, id, { done: true });
    tx.insert(db.tables.todos, {
      id: crypto.randomUUID(), projectId: "p1", title: "Notify the team", done: false,
    });
  });
}
```

Import `finishAndFollowUp` in `main.tsx`. Add these buttons inside the fragment and stay on Project 1.

```tsx
<>
  <button onClick={() => finishAndFollowUp("1")}>Try locked task</button>
  <button onClick={() => finishAndFollowUp("2")}>Finish review</button>
</>
```

**Try locked task** rejects the batch. No follow-up remains. **Finish review** marks the review complete and adds **Notify the team**. The [SQLite example](https://github.com/doeixd/uivm/blob/main/examples/sqlite-drizzle/run.mjs) repeats this across tables and verifies the writes after restarting the database.

### Load another page on demand

In `tasks.ts`, chain `.limit(1)` after `.orderBy(...)` in `projectTodos`. In `main.tsx`, import `projectTodos` from `./tasks` and `adaptMountedView` from `@doeixd/uivm/solid`. Replace the `list` declaration with the following.

```tsx
const page = client.mount(projectTodos, { params: { projectId } });
const list = adaptMountedView(page, { ownsMounted: true, parkMs: 0 });
```

Replace the **Open only** label and its checkbox with this button. This example renders the paged server view directly.

```tsx
<button onPointerEnter={() => page.prefetchMore(1)}
        onClick={() => page.loadMore(1)}>
  Load one more
</button>
```

Project 1 starts with **Locked task**. Hover to prepare the next row, then click to reveal **Review the PR**. `ownsMounted: true` lets the adapter release the mount when the component is disposed.

### Preload a project on intent

Import `projectTodos` from `./tasks` in `main.tsx`. Define `prepare` inside `App`, then replace the Project 2 button. Hovering or tabbing to it starts the request before the click.

```tsx
const prepare = () => client.preload(projectTodos, { projectId: ["p2"] }, { ttlMs: 10_000 });
```

```tsx
<button onPointerEnter={prepare} onFocus={prepare} onClick={() => setProject("p2")}>
  Project 2
</button>
```

Click within ten seconds and the matching view can reuse the preload. To see the difference between preparing a destination and keeping a previous screen live, compare [Pulse’s preloads](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/src/client/issue-warming.ts) with its [parking limits](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/src/client/router-browser.ts).

### See what a screen can already show (on main)

In Pulse, a list row can supply the title while the description and comments load. A confirmed batch can supply the whole thread. Check either case without starting a request.

```ts
const params = { projectId: "p-core", issueId: "solid-5798" };
const hit = client.coverage(issueDetailView, params);
console.log(hit.source, hit.fields, hit.missing, hit.freshness);

const interest = client.demand(issueDetailView, params, { reason: "viewport" });
// When the pointer enters the row
interest.promote("user-visible");
// When the row leaves the viewport
interest.release();
```

Two consumers can share the request. Releasing one leaves the other in place. The [navigation guide](https://github.com/doeixd/uivm/blob/main/docs/navigation-warming.md) shows how to batch nearby reads, discover other projects, and limit speculative work. For reuse after a live query is disposed, see [incremental route persistence](https://github.com/doeixd/uivm/blob/main/docs/route-persistence.md).

On a cold page the browser may not know any IDs yet. [Register a list and detail bundle](https://github.com/doeixd/uivm/blob/main/docs/navigation-warming.md#start-a-detail-group-without-ssr) to let the server select the first ten authorized rows and start their live details and comments in the same round trip. Pulse uses this path with or without SSR.

### Queue an edit and replay it

In `tasks.ts`, wrap the client side of the transport. Replace the existing `client` declaration and leave the server unchanged.

```ts
import { createOfflineTransport } from "@doeixd/uivm/client";

export const connection = createOfflineTransport(transport.client);
export const client = db.createClient({ transport: connection, views: [projectTodos] });
```

Import `connection` in `main.tsx` and add these buttons to `App`.

```tsx
<>
  <button onClick={() => connection.setOnline(false)}>Go offline</button>
  <button onClick={() => connection.setOnline(true)}>Reconnect</button>
</>
```

Go offline after the list loads, complete **Review the PR**, then reconnect.

```text
Before the edit     [Complete]  Review the PR
Offline edit        [Reopen]    Review the PR — saving
After reconnect     [Reopen]    Review the PR
```

This queue lives in memory. See [storage and replay limits](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/transports-security-persistence.md) before persisting edits across reloads.

### See what work an edit triggers

In a development build, add this to `main.tsx` after the app mounts.

```ts
import { mountDevtools } from "@doeixd/uivm/devtools";

const tools = mountDevtools(client);
tools.setOpen(true);
```

Watch the live queries as you toggle **Open only**, then switch to **Project 2**. The first change filters the loaded rows. The second asks for a different set of server rows. For a DOM-level view, run `npm run demo` in the repository and inspect the per-row render counters.

<details>
<summary>How the build tools connect UI reads to query plans</summary>

In the [two-view benchmark](https://github.com/doeixd/uivm/blob/main/scripts/bench.mjs), the issue list and its filtered counterpart share a server subscription once the optimizer combines their field requirements.

| Initial load | Subscriptions | Data sent |
| --- | ---: | ---: |
| Separate views | 2 | 658.9 KB |
| Merged views with unused columns removed | 1 | 90.0 KB |

The [Solid compiler](https://github.com/doeixd/uivm/blob/main/packages/solid-compiler/src/field-demand.ts) inspects which fields components read. The [whole-app optimizer](https://github.com/doeixd/uivm/blob/main/packages/planner/src/optimizer.ts) traces those reads through derived views to their sources. It keeps fields required for keys, filters, and ordering. A dynamic property read can force it to keep a wider selection.

Enable `optimizer: true` in the [Vite plugin](https://github.com/doeixd/uivm/blob/main/packages/uivm/src/vite.ts) to generate `virtual:uivm/plans`. Supply the appropriate `compiledPlans` to the server and client. The [optimizer tests](https://github.com/doeixd/uivm/blob/main/packages/planner/test/whole-app-optimizer.test.ts) show how to compare results and subscription counts with and without those plans.

The optional JSX compiler also supports [keyed list transformations, static templates, SSR, and hydration](https://github.com/doeixd/uivm/blob/main/packages/solid-compiler/test/solid-compiler.test.ts). Ordinary `useView` calls work with the standard Solid toolchain.

</details>

## Feature cookbook

Start with the [task list](#quick-start). Open a recipe for the feature you need. Reuse named definitions when a recipe builds on an earlier one. Names such as `db`, `client`, `Todo`, and `projectTodos` refer to the quick start. Server, browser, and build examples belong in separate modules. Application-specific inputs are identified before each snippet.

[Data](#data-and-queries) · [Solid JSX](#solid-jsx) · [Plain TypeScript](#plain-typescript-and-templates) · [Navigation](#routing-and-navigation) · [Forms and storage](#forms-and-storage) · [Server](#serving-the-app) · [Build tools](#build-tools-and-devtools) · [Writes and testing](#writes-and-testing)

### Data and queries

<details>
<summary>Keep three recent notices, remember a theme, and reuse a TanStack DB collection</summary>

Use this schema in place of the quick-start schema. The browser drops old notices, shares the theme across sessions on this device, and clears the draft on session reset.

```ts
import {
  DbClient, collectionOptions, defineDb, expireAfter, local, localOnlyCollectionOptions,
  persistent, retainLast, server, singleton,
} from "@doeixd/uivm/client";

const pins = collectionOptions("tasks:pins", () =>
  localOnlyCollectionOptions<{ todoId: string }>({
    id: "tasks:pins", getKey: pin => pin.todoId,
  }),
);

const db = defineDb({
  todos: server<Todo>({ key: "id" }),
  filters: singleton({ openOnly: false }),
  notices: local<{ id: string; text: string }>({
    key: "id", policies: [retainLast(3), expireAfter(5000)],
  }),
  theme: persistent({ dark: false }, { key: "theme", scope: "device" }),
  draft: persistent({ title: "" }, { key: "draft", scope: "session" }),
  pins,
});
```

Omit `dbClient` for a client-owned collection registry. To reuse an existing registry, pass it in. Here both callers see the same collection.

```ts
const registry = new DbClient();
const client = db.createClient({ transport: transport.client, views: [], dbClient: registry });
client.db.pins.insert({ todoId: "2" });
console.log(registry.collection(pins).get("2")?.todoId); // "2"
```

You can also pass an existing native collection directly as `pins: registry.collection(pins)`. Prefer descriptors in shared SSR modules so each request can create its own state. [Collection ownership tests](https://github.com/doeixd/uivm/blob/main/packages/planner/test/native-collections.test.ts)

</details>

<details>
<summary>Mirror a TanStack DB collection across refreshes (on main)</summary>

Wrap the factory passed to `collectionOptions`. A refresh in the same tab can restore these pins before the first render.

```ts
import { collectionOptions, localOnlyCollectionOptions } from "@tanstack/db";
import { withCollectionMirror } from "@doeixd/uivm/persistence";

const pins = collectionOptions("pins", withCollectionMirror(
  () => localOnlyCollectionOptions<{ todoId: string }>({
    id: "pins", getKey: pin => pin.todoId,
  }),
  { storage: "session", key: "demo:pins:v1", ttlMs: 3_600_000 },
));
```

Use `pins` in `defineDb` or call `registry.collection(pins)` as usual. The mirror saves confirmed rows in batches. Use `"device"` for localStorage or supply a synchronous storage adapter. Scope keys by account and schema version. For remote data, the original sync adapter must reconcile deleted rows. [Storage and refresh behavior](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/transports-security-persistence.md#mirroring-native-collections)

</details>

<details>
<summary>Reuse one parameterized query for a read-only list and a completion KPI</summary>

The [project query](#2-choose-what-crosses-the-network) declares `param.string("p1")` and compares `todo.projectId` with the typed expression `p.projectId`. Here the list and counter both consume that view. Write edits to the underlying table.

```ts
import { defineDerivedValue, defineDerivedView, defineView } from "@doeixd/uivm/client";

const titles = defineView({
  name: "titles",
  tables: { tasks: projectTodos },
  query: (q, t) => q.from({ task: t.tasks })
    .select(({ task }) => ({ id: task.id, title: task.title })),
});

const open = defineDerivedView({
  name: "open", from: projectTodos, filter: task => !task.done,
});
const completed = defineDerivedValue({
  name: "completed", from: { tasks: projectTodos },
  compute: ({ tasks }) => tasks.filter(task => task.done).length,
});
```

For Project 1, completing **Review the PR** leaves two titles, one open row, and a completed count of one. To render these together, see the surface example below.

</details>

<details>
<summary>Add a comment badge without loading each comment body</summary>

Define the relationship once. A query specification describes the result without opening a subscription. `relCount` requests a grouped count. `mask` narrows an existing row for a smaller component.

```ts
import { defineDb, mask, relCount, server } from "@doeixd/uivm/client";

const db = defineDb({
  todos: server<Todo>({ key: "id" }),
  comments: server<{ id: string; todoId: string; body: string }>({ key: "id" }),
}).relations(({ many }) => ({
  todos: { comments: many("comments", { local: "id", foreign: "todoId" }) },
}));

const label = db.projection("todos", { id: true, title: true });
const card = label.extend({ commentCount: relCount("comments") });
const page = db.q.todos.where({ projectId: "p1" }).as(card).orderBy("id", "asc").limit(25);
const wider = { id: "2", title: "Review the PR", commentCount: 3 };
const heading = mask(wider, label);
```

`heading` exposes `id` and `title` in TypeScript. Enforce permissions at the server. [Projection and aggregate tests](https://github.com/doeixd/uivm/blob/main/packages/planner/test/schema-queries-and-aggregates.test.ts)

</details>

<details>
<summary>Update one badge when a shared count changes</summary>

[Pulse](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/src/shared/views.ts) already has a live count per project. Each count uses the project ID as its stream key, just like the project list.

```ts
const overview = view("overview", {
  from: allProjectsView,
  with: { stats: projectStatsView },
  matchByKey: ["stats"],
  map: (project, { stats }) => ({
    ...project,
    issueCount: Number(stats[0]?.total ?? 0),
  }),
});
```

When the count for `p-core` changes, only that project runs `map`. If the last issue disappears, `stats` is empty and the badge reads zero. Use `matchByKey` only when the two streams share keys. Leave it off for a calculation that needs every row.

</details>

<details>
<summary>Move forward and backward while keeping only two pages</summary>

Use [`loadMore`](#load-another-page-on-demand) for an expanding list. For bounded history, pass a page reader to `createCursorWindow`. This example uses a local array so you can see the cursor behavior without a database.

```ts
import { createCursorWindow, resolveCursorOrderClauses, sliceRowsByCursor } from "@doeixd/uivm/client";

const rows = [{ id: "1" }, { id: "2" }, { id: "3" }];
const paginate = { size: 1, cursor: ["id"], direction: "both", retainPages: 2 } as const;
const orderBy = [["id", "asc"]] as const;
const order = resolveCursorOrderClauses(paginate, orderBy);
const pages = createCursorWindow<{ id: string }>({
  paginate, orderBy, binding: { sourceId: "todos", filter: { projectId: "p1" } },
  fetchPage: request => sliceRowsByCursor(rows, order, request),
});
await pages.ready();
await pages.loadNext();
await pages.loadNext();
if (pages.hasPrevious()) await pages.loadPrevious();
```

For a remote reader, keep the ordering stable and bind cursors to the filter and permission scope.

</details>

### Solid JSX

<details>
<summary>Show a confirmed title immediately while the detail loads</summary>

Open a dialog from an already mounted list. Add `description: string` to `Todo` and to the seed rows. Keep the list projection lean. Register `todoDetail` alongside `projectTodos` on both client and server.

```ts
import { and, defineListDetail } from "@doeixd/uivm/client";

export const todoDetail = view("todoDetail", {
  from: { todos: db.tables.todos },
  params: { projectId: param.string("p1"), todoId: param.string("1") },
  query: (q, t, p) => q.from({ todo: t.todos })
    .where(({ todo }) => and(eq(todo.projectId, p.projectId), eq(todo.id, p.todoId)))
    .select(({ todo }) => ({
      id: todo.id, projectId: todo.projectId, title: todo.title,
      done: todo.done, description: todo.description,
    })),
});
```

Use the bound hook from `tasks.ts`. The detail request starts immediately. An eligible preview can populate the heading while the description is still unavailable.

```tsx
import { useView, todoDetail } from "./tasks";

function TaskDialog(props: { projectId: string; id: string }) {
  const task = useView(todoDetail, {
    preview: "auto",
    params: () => ({ projectId: props.projectId, todoId: props.id }),
  });
  return <article>
    <h2>{task.preview()?.title ?? "Task"}</h2>
    <p>{task.error() ? "Could not load task" : !task.ready() ? "Loading…"
      : task.value()?.description ?? "Task not found"}</p>
  </article>;
}
```

For a typed header and navigation intent, add this declaration to `tasks.ts`. `useDetail(tasksNav, { params })` from `createSolidHooks(client)` exposes only shared fields on `preview()`. `field("description")` distinguishes an unavailable field from an empty string.

```ts
export const tasksNav = defineListDetail({
  list: projectTodos, detail: todoDetail, preview: "auto",
  params: todo => ({ projectId: todo.projectId, todoId: todo.id }),
  warm: { hoverMs: 50, focus: true, adjacent: 1, budget: { maxDetailLeases: 4 } },
});
```

A Solid route contract can declare `routeView(todoDetail).withParams(params).required().previewFrom(tasksNav)`. The preview never satisfies the required-record check. [Pulse](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/src/shared/issue-navigation.ts) shows how to bind hover, stepping and list warming using `client.bindListDetail` and borrow the destination mount with `client.resolveDetail`.

The server still runs the full detail query. Inspect `coverage()` or the DevTools Loading panel to see the preview source. Speculative bulk thread loads stay off because a row limit cannot bound comment bytes.

If your list and detail repeat a **large string** such as an article summary, opt into first-response wire reuse in both entry points. In the in-memory example:

```ts
import { createProjectionReuse } from "@doeixd/uivm/protocol";

const projectionReuse = createProjectionReuse([tasksNav]);
const views = [projectTodos, todoDetail];
createServer({ tables: db, views, transport: transport.server, projectionReuse });
const client = db.createClient({ views, transport: transport.client, projectionReuse });
```

Only confirmed, unchanged direct strings of at least 256 UTF-16 code units are candidates. The [wire test](https://github.com/doeixd/uivm/blob/main/packages/planner/test/projection-wire.test.ts) measures the list and detail requests together with their responses. Short titles still cost revision metadata, so Pulse uses local previews alone. [Protocol limits and recovery](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/architecture-and-protocol.md#optional-projection-reuse)

</details>

<details>
<summary>Share a client through context and retry a failed load</summary>

Use this alternative when the parent chooses the client. The standalone hooks below come from the adapter. The quick start imports its bound hook from `./tasks`.

```tsx
import { For } from "solid-js";
import { UivmProvider, useClient, useView } from "@doeixd/uivm/solid";
import { client, projectTodos } from "./tasks";

function Board() {
  const current = useClient<typeof client>();
  const list = useView(projectTodos);
  return <>
    <p>{list.refreshing() ? "Refreshing…" : list.waiting() ? "Saving…" : ""}</p>
    {list.error() ? <button onClick={() => list.retry()}>Retry</button> : null}
    {list.ready() && <For each={list.successKeys()}>{id => {
      const task = list.row(id);
      return <button onClick={() => current.db.todos.patch(id, { done: true })}>
        {task.value()?.title}
      </button>;
    }}</For>}
  </>;
}

export const App = () => <UivmProvider client={client}><Board /></UivmProvider>;
```

Two calls with the same client, view, and parameters can share one mount. Removing one subscriber leaves the other active. Read `list.rows()` when you need the whole successful array, for example `list.rows().map(task => task.title).join(", ")` for a clipboard action.

</details>

<details>
<summary>Give a component a list, a KPI, and a write handle together</summary>

Use `open` and `completed` from the derived-view recipe. A JSX component can consume a surface’s data without invoking its renderer.

```tsx
import { defineSurface } from "@doeixd/uivm/client";
import { createSolidHooks } from "@doeixd/uivm/solid";

const board = defineSurface({
  views: { open }, values: { completed }, writes: { todos: db.tables.todos },
}, () => null);

const { useSurface } = createSolidHooks(client);
function Summary() {
  const { views, values } = useSurface(board);
  return <p>{views.open.count()} open · {values.completed()} complete</p>;
}
```

For a switchable client, bind `createSolidHooks(currentClient)` to a Solid accessor. Read the resulting surface through `boardHandle().views` and `boardHandle().actions` so they follow the current client. [Client switching](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/dom-and-devtools.md#when-the-active-client-changes-v070)

</details>

### Plain TypeScript and templates

<details>
<summary>Render loading placeholders, a keyed list, and an editor with h</summary>

Inside a mounted `h` component, use `row` to watch a task outside the list. `h.for` gives you a successful value accessor. `h.repeat` produces a fixed number of placeholders.

```ts
import { h, row, onCleanup } from "@doeixd/uivm/dom";

const list = client.mount(projectTodos);
const selected = row(list, "2");
onCleanup(() => { selected.dispose(); list.dispose(); });

const pane = h.section(
  h.show(() => list.loading.get(), () => h.repeat(3, () => h.p("Loading…"))),
  h.for(list, {
    tag: "ul", itemTag: "li",
    render: task => h.span(() => task().title),
  }),
  h.show(() => selected.value(), task => h.strong(() => task().title)),
  h.button({ class: "btn", onClick: () => client.db.todos.patch("2", { done: true }) }, "Save"),
);
```

Use `h.switch` for a string union and `h.matchTag` for a tagged payload. Change `mode` with `setMode({ _tag: "Edit", title: "Ship" })`.

```ts
import { createSignal } from "solid-js";

type Mode = { _tag: "Read" } | { _tag: "Edit"; title: string };
const [mode, setMode] = createSignal<Mode>({ _tag: "Read" });
const heading = h.switch(() => mode()._tag, {
  Read: () => h.h2("Tasks"), Edit: () => h.h2("Rename"),
});
const body = h.matchTag(mode, {
  Read: () => pane,
  Edit: edit => h.input({ value: () => edit().title }),
});
```

</details>

<details>
<summary>Define reusable components and surfaces with function or class syntax</summary>

The Effect-style companions produce the same kinds of definitions as the function APIs. For example, `Component.make` and `defineComponent` both take a builder and props.

```ts
import {
  Component, createDevtoolsRecorder, defineComponent, h, withDevtools, type Html,
} from "@doeixd/uivm/dom";
import { Action, Fragment, Surface, View } from "@doeixd/uivm/client";
import { Schema } from "@doeixd/uivm/core";

const Label = Component.make("Label", (b, p: { text: string }) => b.span(p.text));
class Badge extends Component.Class<{ count: number }>("Badge") {
  render(b: Html, p: typeof this.Props) { return b.strong(String(p.count)); }
}
const Header = defineComponent("Header", (b, _props: {}) => b.h1("Tasks"));
const recorder = createDevtoolsRecorder();
const tracedHeader = Header.with(withDevtools(h, recorder), {});

const fields = Fragment.make(db.tables.todos, { id: true, title: true });
const unfinished = View.make("unfinished", {
  from: projectTodos, filter: task => !task.done,
});
const archive = Action.make({
  name: "archive", input: Schema.Struct({ id: Schema.String }), output: Schema.Boolean,
});
class Inbox extends Surface.Class("Inbox", { views: { unfinished } }) {
  render(req: typeof this.Request) {
    return h.p(() => String(req.views.unfinished.count()));
  }
}
const Empty = Surface.make({}, () => h.p("No tasks"));
```

Call `Header({})` when tracing is unnecessary. [Companion examples](https://github.com/doeixd/uivm/blob/main/packages/planner/test/effect-style-aliases.test.ts) · [Component type tests](https://github.com/doeixd/uivm/blob/main/packages/dom/test/h-type-inference.test.ts)

</details>

<details>
<summary>Compile a reusable template, render HTML on the server, and hydrate in place</summary>

Declare the template once at module scope. Static markup is hoisted. The DOM renderer clones the template, walks it to locate bindings, and delegates supported events. Slots mark where dynamic children belong.

```ts
import { h, Template } from "@doeixd/uivm/dom";

const Tag = h.template<{ name: string }>("Tag", (t, slot) =>
  t.span(slot.text(p => p.name)),
);
const Card = Template.make<{ tags: () => string[]; save: () => void }>("Card", (t, slot) =>
  t.article(
    slot.child(() => h.h2("Review the PR")),
    slot.show(p => p.tags().length > 0, () => h.p("Labels")),
    t.ul(slot.for(p => p.tags(), { render: (name: string) => h.li(Tag({ name })) })),
    t.button([slot.on("click", p => p.save())], ["Save"]),
  ),
);
```

On the **server**, put the returned HTML inside `#app`. Eligible templates use the string renderer without constructing DOM nodes.

```ts
import { renderToHtml } from "@doeixd/uivm/ssr";
const html = renderToHtml(() => Card({ tags: () => ["review"], save: () => {} }));
```

In the **browser**, use the same initial data and supply the real save handler.

```ts
import { hydrate } from "@doeixd/uivm/dom";
const app = hydrate("#app", () => Card({
  tags: () => ["review"], save: () => client.db.todos.patch("2", { done: true }),
}));
```

[Template rendering and hydration tests](https://github.com/doeixd/uivm/blob/main/packages/dom/test/template-engine-v2.test.ts)

</details>

<details>
<summary>Wire up drafts, field edits, dialogs, keyboard shortcuts, and async boundaries</summary>

Add `draft: singleton({ title: "" })` to the task schema. Run these bindings inside a Solid owner. The draft is local. The second input commits the selected row’s title.

```ts
import { createSignal } from "solid-js";
import { bindHotkeys, createDraft, createTxState, h, useHead } from "@doeixd/uivm/dom";

const draft = createDraft(client.db.draft);
const tx = createTxState();
const [editing, setEditing] = createSignal(false);
useHead({ title: "Project tasks" });
bindHotkeys({ "Mod+K": () => setEditing(true) });
const editor = h.dialog({
  open: editing, onClose: () => setEditing(false), ariaLabel: "Edit task",
  content: () => h.div(
    h.input(draft.field("title")),
    h.show(() => selected.value(), task =>
      h.input(tx.field(client.db.todos, task, "title", { trim: true }))),
  ),
});
```

Use the `selected` lens from the list recipe. For an async detail panel, read `createAsyncView` inside a Solid loading boundary. `h.catchError` gives the plain TypeScript renderer a reset button.

```ts
import { createAsyncView } from "@doeixd/uivm/dom";

const first = createAsyncView(list);
const detail = h.catchError(
  () => h.h2(() => first().title),
  ({ reset }) => h.button({ onClick: reset }, "Retry"),
);
```

In JSX, the same accessor works with Solid 2’s `Loading` and `Errored` components.

```tsx
import { Errored, Loading } from "solid-js";
const panel = <Errored fallback={() => <p>Could not open task</p>}>
  <Loading fallback={<p>Loading…</p>}>{first().title}</Loading>
</Errored>;
```

</details>

### Routing and navigation

<details>
<summary>Use one route contract in Solid Router and on the server</summary>

The fragment binds the URL parameter to the query. The route also prepares a likely next project. Put these definitions beside the shared views.

```ts
import { defineContractRouter, route, routeFragment, routeView } from "@doeixd/uivm/router";

const tasksForProject = routeFragment(({ params }) => ({
  tasks: routeView(projectTodos, { projectId: params.projectId }),
}));
const tasksRoute = route("/projects/:projectId/tasks")
  .id("tasks")
  .use(tasksForProject)
  .prefetch(({ params }) => params.projectId === "p1"
    ? [{ view: projectTodos, params: { projectId: "p2" }, priority: "background" }]
    : []);
const routes = defineContractRouter({ routes: [tasksRoute], defaultParams: { projectId: "p1" } });
```

In a Solid Router app, pass the result of `bridge.route` to your route list. [The starter](https://github.com/doeixd/uivm/blob/main/examples/solid-router-starter/src/app.tsx) wires route changes to `bridge.sync`.

```tsx
import { createSolidRouterBridge } from "@doeixd/uivm/solid-router";

const bridge = createSolidRouterBridge(() => client, { routeTable: routes.routerDef.routeTable });
function TasksPage() {
  const tasks = bridge.useView(projectTodos);
  return <h1>{tasks.count()} tasks</h1>;
}
const routeConfig = bridge.route({ contract: tasksRoute, component: TasksPage });
```

</details>

<details>
<summary>Share a route tree, run independent loads together, and lazy-load the page</summary>

For the built-in router, put data requirements on the shared route. Supply your app’s `signedIn`, `loadProject`, and `loadMembers` functions. A missing project returns a 404. A signed-out visitor goes to the login route.

```ts
import { defineRoute, defineRouter, notFound, redirect } from "@doeixd/uivm/router";

const routerDef = defineRouter({
  routes: [
    defineRoute({ id: "login", path: "/login" }),
    defineRoute({
      id: "tasks", path: "/projects/:projectId/tasks", views: [projectTodos],
      beforeEnter: () => signedIn() ? undefined : redirect("/login"),
      loader: async ({ params }) => {
        const [project, members] = await Promise.all([
          loadProject(params.projectId), loadMembers(params.projectId),
        ]);
        return project ? { project, members } : notFound();
      },
    }),
  ] as const,
  defaultParams: { projectId: "p1" },
});
```

Attach UI in the browser. Here `TasksPage` exports a default surface. A router link can start loading the destination on hover or focus.

```ts
import { createBrowserClient } from "@doeixd/uivm/client";
import { routerLink, routerOutlet } from "@doeixd/uivm/router";

const screens = routerDef.withSurfaces({ tasks: () => import("./TasksPage.js") });
const browser = createBrowserClient(db, { router: screens, basePath: "/api/uivm" });
const router = browser.router!;
const attrs = routerLink(router, "tasks", { projectId: "p2" }); // h.a({ attrs }, "Next project")
const outlet = routerOutlet(router, {
  transition: {
    holdMs: 120, indicatorDelayMs: 150, minimumIndicatorMs: 250,
    minimumSkeletonMs: 200, waitFor: ["projectTodos"],
  },
});
const showingProgress = () => outlet.transition().indicatorVisible;
```

For a custom outlet, manage the minimum visible time only after a skeleton appears. The built-in outlet already coordinates transitions.

```ts
import { createManagedSkeleton, createTransitionCoordinator } from "@doeixd/uivm/router";
const transitions = createTransitionCoordinator({ maxHistory: 50 });
const skeleton = createManagedSkeleton(200);
skeleton.show();     // the placeholder is now visible
skeleton.complete(); // content arrived, respect the remaining minimum
```

</details>

<details>
<summary>Give a click priority over background preloads</summary>

On the server, reserve capacity for interactive work by bounding background queries.

```ts
import { createServer } from "@doeixd/uivm/server";
const api = createServer({
  tables: db, views: [projectTodos],
  scheduler: {
    maxBackgroundQueries: 4, maxBackgroundQueriesPerClient: 1,
    maxBackgroundBytesPerSecond: 256_000,
    advertisedCapabilities: ["scheduledWindowsV1"],
  },
});
```

On the client, use a windowed view with a stable order and limit. Expand in chunks when supported. Choose `fallback: "eager"` if the peer lacks scheduled windows.

```ts
const warm = client.preload(projectTodos, { projectId: ["p2"] }, {
  priority: "background", strategy: "expand", chunkSize: 25,
  maxRows: 100, fallback: "eager",
});
// When the user opens Project 2, a matching foreground mount can adopt the work.
const active = client.mount(projectTodos, { params: { projectId: "p2" } });
warm.cancel(); // release speculative interest after adoption
// On leaving the page, keep this mount live for at most 15 seconds.
client.park(active, { ttlMs: 15_000, maxParked: 4 });
```

Use `critical` for urgent work, `user-visible` for the current screen, `background` for likely destinations, and `idle` for low-value guesses. Watch promotion and transition timing in the Scheduler and Navigation panels. [Scheduler examples](https://github.com/doeixd/uivm/blob/main/packages/planner/test/priority-preload-scheduler.test.ts)

</details>

### Forms and storage

<details>
<summary>Derive an editor, a URL filter, and a grid from one Drizzle table</summary>

This standalone example uses `drizzle-orm/sqlite-core`. Start with the fields the app can read, create, edit, and filter. Keep unlisted fields private. The model describes the table without opening a database connection.

```ts
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import {
  compileDrizzleArtifacts, createFilters, createForm, defineResource,
  fromDrizzle, toTanStackColumns,
} from "@doeixd/uivm/drizzle";
import { createMemoryUrlAdapter } from "@doeixd/uivm/client";

const notes = sqliteTable("notes", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
});
const model = fromDrizzle({ notes }).configure({
  entities: {
    notes: {
      defaultId: () => crypto.randomUUID(),
      fields: { title: { trim: true, minLength: 3 } },
      publish: { read: ["id", "title"], create: ["title"], patch: ["title"], filter: ["title"] },
    },
  },
});

const createNote = model.form("notes", {
  name: "note", mode: "create", fields: { title: true },
});
const search = model.filters("notes", { search: { fields: ["title"], urlKey: "q" } });
const grid = model.grid("notes", { columns: { title: true } });
const columns = toTanStackColumns(grid);
const resource = defineResource(model.tables.notes, {
  list: { grid, filters: search }, create: createNote,
});
const artifacts = compileDrizzleArtifacts(model);

// Reuse the same rules in a lazy collection and in form validation.
const notesDescriptor = model.collections.notes;
const schema = model.schemas.notes.create;
console.log(schema.validate({ title: "ab" }).ok); // false
const standardResult = await schema["~standard"].validate({ title: "Release" });
const effectSchema = schema.effectSchema;
```

Try the URL codec before connecting a router.

```ts
const urlAdapter = createMemoryUrlAdapter("/notes");
const filters = createFilters(search, { syncUrl: true, urlAdapter });
filters.search.set("release");
console.log(urlAdapter.getUrl()); // /notes?q=release
```

Supply a submit callback that writes through your app’s client. The same form definition supports both renderers.

```tsx
import { createSolidForm } from "@doeixd/uivm/solid";

function NoteEditor(props: { save: (title: string) => Promise<void> }) {
  const headless = createForm(createNote, { submit: ({ input }) => props.save(input.title) });
  const form = createSolidForm(headless, { owned: true });
  return <form {...form.props()} method="post">
    <input {...form.fields.title.props()} />
    <button type="submit">Save</button>
  </form>;
}
```

```ts
import { h } from "@doeixd/uivm/dom";

function notePanel(save: (title: string) => Promise<void>) {
  const form = createForm(createNote, { submit: ({ input }) => save(input.title) });
  return h.section(h.filterBar(filters), h.formFor(form, { submitLabel: "Save" }));
}
```

[Drizzle model, lazy collection, and form examples](https://github.com/doeixd/uivm/blob/main/packages/planner/test/drizzle-derivation.test.ts)

</details>

<details>
<summary>Save a note with JavaScript disabled and redirect after success</summary>

Use the model above on the server. In Node, choose SQLite for a synchronous database handle. For an existing Drizzle connection, the second snippet shows the alternative adapter.

```ts
import { DatabaseSync } from "node:sqlite";
import { createSqlitePersistence } from "@doeixd/uivm/drizzle";
import { createFormHandler, createServer } from "@doeixd/uivm/server";

const sqlite = new DatabaseSync("notes.db");
const persistence = createSqlitePersistence(sqlite, { notes }, { autoMigrate: true });
const server = createServer({ tables: [model.tables.notes], views: [], persistence });
const forms = createFormHandler(server, {
  basePath: "/api/uivm/form",
  forms: { note: { table: model.tables.notes, redirectTo: "/notes" } },
});
```

```ts
import { eq } from "drizzle-orm";
import { createDrizzlePersistence } from "@doeixd/uivm/drizzle";
const adapter = createDrizzlePersistence(drizzleDb, { notes }, { eq });
```

In your request handler, call `forms.handle(request)` when `forms.matches(request)`. For an HTML form post, success redirects to `/notes` with HTTP 303. Validate and authorize writes on the server. [Runnable form endpoint](https://github.com/doeixd/uivm/blob/main/examples/sse-server/server.mjs)

```html
<form action="/api/uivm/form/note" method="post">
  <input name="title" required minlength="3">
  <button>Save note</button>
</form>
```

</details>

### Serving the app

<details>
<summary>Serve the same live API on a Web Request runtime or Node, then hydrate SSR data</summary>

Share the task schema and views. Use `createUivmHandler` for a Web Request handler. In Node, choose middleware for an existing server or start a standalone server.

```ts
import { createServer, createUivmHandler, toNodeHandler } from "@doeixd/uivm/server";

const server = createServer({ tables: db, views: [projectTodos] });
const handler = createUivmHandler({ server, basePath: "/api/uivm" });
const middleware = toNodeHandler(handler);
```

For standalone Node with SSR, reuse `screens` from the shared route tree. Supply your application shell in `renderApp`. The static directory contains the [HTML template](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/index.html) and browser assets.

```ts
import { startNodeServer } from "@doeixd/uivm/node";
import { createSsrRenderer } from "@doeixd/uivm/ssr";
import { routerOutlet } from "@doeixd/uivm/router";

const ssr = createSsrRenderer({
  db, router: screens,
  renderApp: ({ router }) => routerOutlet(router).el,
});
const running = await startNodeServer({ handler, ssr, staticDir: "./dist/client", port: 3000 });
```

In the browser, `createBrowserClient` hydrates the window snapshot by default. If you already construct your own client, hydrate it once before mounting.

```ts
import { hydrateFromWindow } from "@doeixd/uivm/client";
const payload = hydrateFromWindow(client);
```

[Pulse server runtime](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/src/server/runtime.ts) · [Browser bootstrap](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/src/client/main.ts)

</details>

### Build tools and DevTools

<details>
<summary>Compile JSX and h templates with Vite, then inspect a single transformation</summary>

Choose one Solid integration for a Vite project. `"standalone"` sets browser resolution for the built-in renderer. `"integrated"` works alongside `@solidjs/vite-plugin`. `"uivm"` uses the UIVM compiler.

```ts
import { uivmVitePlugin } from "@doeixd/uivm/vite";

export default {
  plugins: [uivmVitePlugin({
    solid: "uivm", aotTemplates: true, optimizer: true,
    devServer: { entry: "/src/server/dev-entry.ts", drainTimeoutMs: 2000 },
    diagnostics: { UIVM103: "error" },
  })],
};
```

`UIVM103` flags client imports of server modules. The plugin can preserve warm subscriptions across compatible UI edits. Use `virtual:uivm/devtools` for the development integration that becomes a no-op in production.

For a build script, pass the source text of a component as `source`. Inspect the generated code and diagnostics for each target.

```ts
import { compileSolidModule } from "@doeixd/uivm/solid-compiler";

for (const generate of ["dom", "ssr", "hydrate"] as const) {
  const result = compileSolidModule(source, {
    filename: "Tasks.tsx", generate, uivmPasses: true, aotTemplates: true,
  });
  console.log(generate, result.code, result.diagnostics);
}
```

For an eligible list, the keyed transformation is equivalent to changing the reads below. Static `h` subtrees can also be hoisted into templates at build time.

```tsx
const before = <For each={list.rows()}>{task => <li>{task.title}</li>}</For>;
const after = <For each={list.successKeys()}>{id =>
  <li>{list.row(id).value()?.title}</li>
}</For>;
```

| Diagnostic | Example to inspect |
| --- | --- |
| `UIVM401` | The component reads `task.body` but the known view projects only `id` and `title`. |
| `UIVM402` | The list renders data without checking `error()` or an enclosing error boundary. |
| `UIVM403` | A top-level `const rows = list.rows()` takes a snapshot outside a tracked scope. |

[Compiler input and output tests](https://github.com/doeixd/uivm/blob/main/packages/solid-compiler/test/solid-compiler.test.ts)

</details>

<details>
<summary>Track a field from component code to a server query plan</summary>

Run this at build time. Supply `files`, a map of absolute source paths to file contents, including the shared entry and JSX components. Use the same names as your app’s declarations. No live database is needed.

```ts
import { compileSolidApp } from "@doeixd/uivm/solid-compiler";
import {
  analyzeApplication, compileApplication, diffGraphs, explainRoute, explainView,
  optimizeApplication, profileTrace, runUivmCli,
} from "@doeixd/uivm/compiler";

const entry = "/app/src/uivm.app.ts";
const rootDir = "/app";
const graph = analyzeApplication({ entry, rootDir, files });
console.log(explainView(graph, "projectTodos"), explainRoute(graph, "tasks"));

const build = compileSolidApp({ entry, rootDir, files });
console.log(build.fieldDemands, build.optimization.bundle.views.projectTodos);
const clientBuild = compileApplication(graph, { target: "client", optimize: true });
const report = runUivmCli(["explain", "projectTodos", "--json"], { entry, files, cwd: rootDir });
console.log(report.stdout);
```

To compare revisions, pass the previous checkout’s source map as `previousFiles`. Pass a redacted DevTools export as `traceBundle` to include measured usage.

```ts
const previous = analyzeApplication({ entry, rootDir, files: previousFiles });
console.log(diffGraphs(previous, graph));
const optimized = optimizeApplication({
  graph, externalDemands: build.fieldDemands, trace: profileTrace(traceBundle),
});
console.log(optimized.explainOptimizedView("projectTodos"));
```

| Optimizer pass | What to look for in a task app |
| --- | --- |
| Field demand | Omit unused bodies from the wire and supported SQL subset loads. Retain keys and fields used for ordering, filtering, and permissions where needed. |
| Nested relations | Remove an unread `include`. Look for a `relCount` rewrite when the only read is the child count. |
| Shared queries | Merge compatible list and summary subscriptions. Different permission scopes must stay isolated. |
| Predicate placement | Move eligible static predicates to the server. Keep interactive browser filters local. |
| Profile guidance | Compare observed traffic with static estimates before changing limits or splitting frequently updated fields. |

With Vite, import the generated module separately in each build. The client target strips server-only plan data. Pass `compiledPlans` to `createServer` in the server entry and to `db.createClient` in the browser entry.

```ts
import compiledPlans from "virtual:uivm/plans";
const options = { views: [projectTodos], compiledPlans };
// Server entry
const api = createServer({ ...options, tables: db });
// Browser entry
const client = db.createClient({ ...options, transport: transport.client });
```

[Diagnostic examples from UIVM101 through UIVM301](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/transports-security-persistence.md) · [Optimizer tests](https://github.com/doeixd/uivm/blob/main/packages/planner/test/whole-app-optimizer.test.ts)

</details>

<details>
<summary>Inspect a disappearing row and export a redacted trace</summary>

Start profiling, perform a filter change, then stop. Inspect the Scheduler lane for overlapping work. If you have a router outlet, use `mountDevtools(client, { outlet })` to include Navigation events. For a custom renderer, associate a real row element with its key so the Element Picker can trace it back to a view.

```ts
import {
  explainClientState, inspectDomNode, mountDevtools, redactTraceValue, registerDomAttribution,
} from "@doeixd/uivm/devtools";

const tools = mountDevtools(client);
const node = document.querySelector("li")!;
registerDomAttribution(node, { component: "TaskRow", view: "projectTodos", table: "todos", key: "1" });
console.log(inspectDomNode(node));
tools.recorder.startProfiling();
```

Run this after reproducing the problem. The recorder uses versioned TraceEvent data. Review redacted exports before sharing.

```ts
tools.recorder.stopProfiling();
const traceBundle = tools.exportTrace();
const { events } = tools.recorder.getEventsSince(0);
const why = explainClientState(client.inspect(), events, {
  kind: "row-disappeared", table: "todos", key: "2",
});
console.log(redactTraceValue(why));
tools.unmount();
```

[Trace protocol and WeakMap attribution](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/dom-and-devtools.md)

</details>

<details>
<summary>Drain in-flight requests when a development server reloads</summary>

The Vite plugin normally owns the runtime manager. For a custom integration, pass the Vite server as `vite`. Keep the lease until the response completes, including a streamed body. Here `serveRequest` is the host’s async middleware runner.

```ts
import { createDevRuntimeManager } from "@doeixd/uivm/vite";

const manager = createDevRuntimeManager({ entry: "/src/server/dev-entry.ts", drainTimeoutMs: 2000 });
const lease = await manager.acquireLease(vite);
try {
  await serveRequest(lease.middleware);
} finally {
  lease.release();
}
await manager.invalidate("server code changed"); // on HMR
await manager.close();                          // on shutdown
```

Retiring generations stop accepting leases. The manager drains requests up to the configured timeout and calls the entry’s `dispose()` or falls back to `handler.close()`. [SSE and reload lifecycle tests](https://github.com/doeixd/uivm/blob/main/packages/uivm/test/vite-hmr-lifecycle.test.ts)

</details>

### Writes and testing

<details>
<summary>Share a command between a button and a shortcut, then track the affected field</summary>

Put the reusable operation on the schema. Both triggers call `client.a.todos.complete`. The button can read a field’s pending state independently of other writes.

```ts
import { defineCommands } from "@doeixd/uivm/client";

const commands = defineCommands(db, ({ a }) => ({
  todos: { complete: a.todos.patch.with({ changes: { done: true } }) },
}));
const client = db.withActions(commands).createClient({
  transport: transport.client, views: [projectTodos],
});
const finish = () => client.a.todos.complete({ id: "2" });
const saving = () => client.pending.field(db.tables.todos, "2", "done");
const receipt = () => client.submissions.latest("todos.complete", { id: "2" });
```

For a privileged operation, share a typed contract and keep the implementation on the server. Here `mayArchive` checks the trusted session against the requested record and `archiveTask` performs the write.

```ts
import { Schema } from "@doeixd/uivm/core";
import { defineAction } from "@doeixd/uivm/client";

const archive = defineAction<{ id: string }, boolean>({
  name: "archive", input: Schema.Struct({ id: Schema.String }), output: Schema.Boolean,
});
```

```ts
import { createServer, implementAction } from "@doeixd/uivm/server";

const handler = implementAction(archive, {
  authorize: ({ session, input }) => mayArchive(session, input.id),
  handler: ({ input }) => archiveTask(input.id),
});
const api = createServer({ tables: db, views: [projectTodos], actions: [handler] });
```

In the browser call `client.action(archive, { id: "2" })`. [Command and submission tests](https://github.com/doeixd/uivm/blob/main/packages/planner/test/commands-tracking-and-routes.test.ts)

</details>

<details>
<summary>Isolate tenants, detect stale edits, and distribute changes across server processes</summary>

For a tenant-owned table, give each row a version. This example assumes a trusted session with a tenant ID and identical read permissions for every member of that tenant. `mayWrite` must check access to the existing record and any proposed owner.

```ts
import { defineDb, server } from "@doeixd/uivm/client";
import { createServer } from "@doeixd/uivm/server";

type RecordRow = Todo & { tenantId: string; version: number };
const tenantOf = (session: unknown) => {
  const id = (session as { tenantId?: unknown } | null)?.tenantId;
  if (typeof id !== "string" || !id) throw new Error("Missing tenant");
  return id;
};
const scoped = defineDb({
  todos: server<RecordRow>({
    key: "id", versionColumn: "version",
    scope: ({ session }) => row => row.tenantId === tenantOf(session),
    authorize: ({ session, key, op, row }) => mayWrite(session, key, op, row),
  }),
});
const api = createServer({
  tables: scoped, views: scopedViews, scopeKey: tenantOf,
});
```

Build `scopedViews` from `scoped.tables.todos`. Compatible cuts can share a reference-counted server query within a scope. Omit `scopeKey` to keep scoped subscriptions isolated when permissions vary. Use a client created with `scoped.createClient` below. Handle a stale edit before offering a retry.

```ts
import { isIvmConflictError } from "@doeixd/uivm/core";

try {
  await client.db.todos.patch("2", { title: "Publish the release" }).settled;
} catch (error) {
  if (!isIvmConflictError(error)) throw error;
  console.log("Reload and compare changes", error.expectedVersion);
}
```

For multiple server processes, supply your connected database or messaging clients. Choose one adapter as `pubsub` in `createServer` and set a distinct `nodeId` per process.

```ts
import { createPostgresPubSub, createRedisPubSub } from "@doeixd/uivm/server";
const postgres = createPostgresPubSub(pgClient);
const redis = createRedisPubSub(publisher, subscriber);
```

[Version conflicts and rollback](https://github.com/doeixd/uivm/blob/main/packages/planner/test/production-primitives.test.ts) · [Pub/sub and persistence](https://github.com/doeixd/uivm/blob/main/packages/planner/test/production-features.test.ts)

</details>

<details>
<summary>Share a filter across tabs, announce presence, and undo a rename</summary>

For same-origin tabs, declare `filters: singleton({ openOnly: false }, { broadcast: true })` in the schema. Use a channel unique to the active account. For presence across connected clients, join a room.

```ts
import { createUndoHistory } from "@doeixd/uivm/client";

const client = db.createClient({
  transport: transport.client, views: [projectTodos], broadcast: "tasks:user-42",
});
client.db.filters.set({ openOnly: true });
const room = client.presence("todo:2", { user: "Ada", editing: false });
room.set({ editing: true });
```

Use the current row as the undo snapshot. On leaving the editor, leave the room. On sign-out, reset the session and dispose any account-specific resources.

```ts
const history = createUndoHistory(client, { maxDepth: 20 });
const tasks = client.mount(projectTodos);
// In the rename handler, after the first result arrives
const before = tasks.values().find(task => task.id === "2");
if (before) {
  await history.patch(db.tables.todos, "2", before, { title: "Ship it" }).settled;
  await history.undo()?.settled;
}
tasks.dispose();
room.leave();
client.resetSession({ clearLocal: true });
```

</details>

<details>
<summary>Test a parameter switch, an offline queue, and two competing clients</summary>

Run these in an async test using the task schema and project view. The memory harness lets you wait for messages without adding sleeps.

```ts
import { createMemoryHarness, createMultiClientTestApp, createTestApp } from "@doeixd/uivm/testing";

const initialData = { todos: [
  { id: "2", projectId: "p1", title: "Review", done: false },
  { id: "3", projectId: "p2", title: "Ship", done: false },
] };
const options = { tables: db, views: [projectTodos], initialData };
const test = createMemoryHarness(options);
const mounted = test.client.mount(projectTodos, { params: { projectId: "p1" } });
await test.flush();
const builds = test.server.stats().arrangementBuilds;
const projectKey = projectTodos.plan.params.find(p => p.column === "projectId")!.key;
mounted.updateParams({ [projectKey]: ["p2"] });
await test.flush();
console.log(mounted.values().map(task => task.title)); // ["Ship"]
console.log(test.server.stats().arrangementBuilds - builds); // 0 for this query
mounted.dispose();
await test.dispose();
```

Use `createTestApp` to toggle connectivity. The two writes queue in order while offline.

```ts
const app = createTestApp(options);
const list = app.client.mount(projectTodos);
await app.flush();
app.setOnline(false);
const first = app.client.tx.patch(db.tables.todos, "2", { done: true });
const second = app.client.tx.patch(db.tables.todos, "2", { done: false });
console.log(app.offline.queuedCount()); // 2
app.setOnline(true);
await Promise.all([first.settled, second.settled]);
await app.flush();
list.dispose();
await app.dispose({ assertClean: true });
```

To reproduce a race, hold Alice’s edit, let Bob submit his, then release Alice’s write. Add a `versionColumn` and handle the conflict to test a stale editor.

```ts
const team = createMultiClientTestApp({ db, views: [projectTodos], initialData });
const alice = team.client("alice");
const bob = team.client("bob");
const a = alice.client.mount(projectTodos);
const b = bob.client.mount(projectTodos);
await team.settle();
alice.network.delayMutations();
const delayed = alice.db.todos.patch("2", { title: "Alice" });
await bob.db.todos.patch("2", { title: "Bob" }).settled;
alice.network.releaseMutations(1);
await delayed.settled;
await team.settle();
console.log(a.values(), b.values());
a.dispose();
b.dispose();
await team.dispose({ assertClean: true });
```

</details>

## Integrate one screen

Keep your existing Solid 2 components, router, and JSX toolchain. UIVM’s router, Vite plugin, and compiler are optional. If you use TanStack Start, begin with a browser-only component. There’s no dedicated Start adapter yet.

1. **Share the schema and named views.** Put `defineDb` and `view` in a module both environments can import. [Pulse tables](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/src/shared/tables.ts) and [views](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/src/shared/views.ts) show how to combine server records with browser-owned state.
2. **Connect a server.** Register the views and supply a data source. The [SSE example](https://github.com/doeixd/uivm/tree/main/examples/sse-server) separates the event stream from control requests. [Pulse’s Node runtime](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/src/server/runtime.ts) adds SQLite, actions, and server rendering.
3. **Connect the browser.** Replace the in-memory transport with [a browser client](https://github.com/doeixd/uivm/blob/main/examples/fullstack-vite-plus/src/client/main.ts). Export a bound hook as in the quick start, pass `{ client }` to `useView`, or use [`UivmProvider`](https://github.com/doeixd/uivm/blob/main/examples/solid-router-starter/src/app.tsx).
4. **Choose one owner for each result.** Leave unrelated TanStack Query requests in place. If a UIVM write affects data still served by a Query cache or Start loader, refresh that data explicitly.

### Data sources and writes

**Can I reuse an existing TanStack DB collection?** Yes. On the server, pass `collections` to `createServer`, keyed by table name. On the client, you can supply a `dbClient` or override collections by source ID or alias. The v0.9.0 planner depends on `@tanstack/db@1.0.0-rc.1.10`. Check compatibility with your installed version. See [server collection tests](https://github.com/doeixd/uivm/blob/main/packages/planner/test/external-collections.test.ts) and [client collection tests](https://github.com/doeixd/uivm/blob/main/packages/planner/test/native-collections.test.ts).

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

On `main` after v0.9.0, see [atomic integer writes](https://github.com/doeixd/uivm/blob/main/docs/atomic-mutations.md), [component demand](https://github.com/doeixd/uivm/blob/main/docs/component-demand.md), [combining projections](https://github.com/doeixd/uivm/blob/main/docs/projection-composition.md), and [adaptive warming](https://github.com/doeixd/uivm/blob/main/docs/navigation-warming.md#tune-speculative-detail-loading).

Start with `@doeixd/uivm/client` for data, `@doeixd/uivm/server` for server work, and `@doeixd/uivm/solid` for JSX or `@doeixd/uivm/dom` for plain TypeScript. Import additional modules as you need them.

<details>
<summary>All 28 package entry points on main</summary>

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
| `@doeixd/uivm/warming` | Route discovery, ordered detail batches, and idle scheduling |
| `@doeixd/uivm/persistence` | Collection mirrors and incremental memory or IndexedDB storage |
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
node scripts/bench-preview.mjs  # Measure local header reads at 1k and 10k rows
```

After editing this README, run `npm run docs:sync` to update the npm copy with GitHub links. See the [documentation guide](https://github.com/doeixd/uivm/blob/main/docs/README.md) for the skill, references, and historical design notes.

The Pulse demo has its own tests. After installing its dependencies, run `npm test` in `examples/fullstack-vite-plus`.

[MIT](https://github.com/doeixd/uivm/blob/main/LICENSE) © [doeixd](https://github.com/doeixd)
