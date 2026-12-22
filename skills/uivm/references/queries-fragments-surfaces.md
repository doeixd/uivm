# Tables, Queries, Fragments, Surfaces & Transactions

## 1. Declaring Tables & Local State

Import from `@doeixd/uivm/client` (or `@doeixd/uivm/server` for server-only modules):

```ts
import {
  table,
  localTable,
  localSingleton,
  localAtom, // alias for localSingleton
  type TableOptions,
  type TableOutput,
  type TableInput,
} from "@doeixd/uivm/client";
```

### `table<Row, InputRow>(name, options?)` & `localTable<Row, InputRow>(name, options?)`
`TableOptions<Row, InputRow>`:
- `key?: (keyof Row & string) | ((row: Row) => string | number)` — primary key column name (defaults to `"id"`) or extractor function.
- `keyColumn?: keyof Row & string` — explicit key column name (useful when `key` is a custom extractor).
- `schema?: StandardSchemaV1<InputRow, Row>` — any Standard Schema v1 validator (Effect `Schema.toStandardSchemaV1(...)`, Zod, Valibot, ArkType). Forwarded to TanStack DB and executed synchronously on server writes; failures emit `IvmValidationError`.
- `validate?: (row: Row) => void | boolean` — lightweight sync predicate (`false` or thrown error → `IvmValidationError`).
- `authorize?: ({ op, key, row, session }) => boolean | Promise<boolean>` — server write gate; returning `false` rejects with `IvmAuthError` *before* validation or mutation.
- `scope?: ({ session }) => (row: Readonly<Row>) => boolean` — read-side row-level security predicate applied *before* `limit` on live cuts, joins, includes, and `dehydrateCut`.

### `localSingleton` / `localAtom`
Zero-key-boilerplate browser state that is still a genuine `localTable` (so it joins directly into `defineView` and drives parameterized server cuts):

```ts
export const route = localSingleton("route", { projectId: "p1", filter: "all" as "all" | "open" });
// Optional custom internal key (defaults to "singleton"):
export const prefs = localAtom("prefs", { compact: false }, { key: "active" });

// On client:
const routeHandle = client.singleton(route);
routeHandle.get();                       // Readonly<{ projectId: string; filter: "all" | "open" }> (strips `id`)
routeHandle.set({ projectId: "p2" });    // partial merge
routeHandle.replace({ projectId: "p2", filter: "open" });
routeHandle.update((prev) => ({ ...prev, filter: "open" }));
const unsub = routeHandle.subscribe((state) => console.log(state));
```

---

## 2. Schema-First `createDb` (`@doeixd/uivm/client`)

`createDb` groups server tables, local tables, and local singletons into a single schema handle without pulling server code into browser bundles:

```ts
import { createDb } from "@doeixd/uivm/client";

export const db = createDb({ todos, comments, route });

// Browser: auto-wires localTables, seeds localSingletons, and attaches `client.db`:
const client = db.createClient({
  transport: transport.client,
  views: [projectTodos],
});

client.db.todos.insert({ id: "t2", projectId: "p1", title: "Ship", done: false });
client.db.todos.patch("t2", { done: true });
client.db.todos.update("t2", (row) => ({ ...row, title: row.title.toUpperCase() }));
client.db.todos.upsert({ id: "t2", projectId: "p1", title: "Updated", done: true });
client.db.todos.delete("t2");
client.db.route.set({ projectId: "p2" }); // LocalSingleton binds to SingletonHandle!

// Or bind to an already-created client:
const bound = db.bind(existingClient);

// On server: `createServer` accepts `db` directly (structurally reads `db.tableList`):
const server = createServer({ transport: transport.server, views: [projectTodos], tables: db });
```

> **Note:** `createDb` is exported from `@doeixd/uivm/client` (and `@doeixd/uivm`), not `@doeixd/uivm/server`. Because `db.ts` is completely server-free, sharing `db` from a schema module is browser-bundle safe; alternatively pass `tables: [todos, comments]` to `createServer`.

---

## 3. Authoring Views (`defineView`) & Aggregates

`defineView` accepts either a config object or positional args (`defineView(name, tables, query, { overscan? })`). It re-exports TanStack DB's full native operator suite:
- Logical/comparison: `and`, `or`, `not`, `eq`, `gt`, `gte`, `lt`, `lte`, `inArray`, `like`, `ilike`, `isUndefined`, `isNull`
- String/conditional/math: `upper`, `lower`, `length`, `concat`, `coalesce`, `caseWhen`, `add`, `subtract`, `multiply`, `divide`
- Aggregates & nesting: `count`, `sum`, `avg`, `min`, `max`, `include`, `toArray`, `materialize`

### Row Type Inference (`NormalizeViewRow` / `InferViewRow`)
`client.mount(view)` automatically infers the deeply-readonly row type:
- Strips TanStack DB `$*` virtual keys (`$key`, `$hasPendingWrites`).
- Converts every nested `include(...)` `Collection<ChildRow>` into `LiveStream<NormalizeViewRow<ChildRow>>`.

### Single-Row, Count & Aggregate Views
Every `MountedView<Row>` exposes:
- `mounted.rows` — `LiveStream<Row>` (for `h.keyedList` / `h.list`).
- `mounted.one` — `LiveValue<Entry<Row, unknown> | undefined>` tracking the first visible entry (`get()` + `subscribe()`). Ideal for detail pages and scalar aggregate queries; pair with `h.matchOne(mounted, ...)`.
- `mounted.count` — `LiveValue<number>` tracking visible row count (`get()` + `subscribe()`).
- `mounted.params()` / `mounted.updateParams(params)` — inspect or explicitly override cut params.
- `mounted.stats()` — `{ active, entries, visible, nestedStreams, nestedEntries, mirrorRows, resultRows }`.
- `mounted.watermark` — latest server LSN seen by this cut (`bigint`).

Example aggregate view:
```ts
import { defineView, count, sum } from "@doeixd/uivm/client";

const projectSummary = defineView({
  name: "projectSummary",
  tables: { todos },
  query: (q, t) =>
    q
      .from({ todos: t.todos })
      .groupBy(({ todos: todo }) => todo.projectId)
      .select(({ todos: todo }) => ({
        projectId: todo.projectId,
        total: count(todo.id),
      })),
});
```

---

## 4. Co-Located Data Fragments (`fragment` & `includeFragment`)

100% optional Fate/GraphQL-style co-located data declarations that compile directly into TanStack DB `.select()` + `include()` under **one** server cut:

```ts
import {
  fragment,
  includeFragment,
  defineView,
  eq,
  type FragmentRow,
} from "@doeixd/uivm/client";

// Leaf component fragment:
export const CommentItemFragment = fragment(comments, {
  id: true,
  body: true,
});
export type CommentItemRow = FragmentRow<typeof CommentItemFragment>;

// Parent component fragment composing child via `includeFragment`:
export const TodoRowFragment = fragment(todos, {
  id: true,
  title: true,
  done: true,
  comments: includeFragment(CommentItemFragment, {
    on: (todo, comment) => eq(comment.todoId, todo.id),
    where: (comment) => eq(comment.archived, false), // optional extra child filter
    orderBy: (comment) => comment.id,                // optional
    direction: "asc",                                // optional ("asc" | "desc")
    limit: 20,                                       // optional
    tableKey: "comments",                            // optional override in view.tables
  }),
});

// Derive or combine fragments on the same table:
const DetailedTodoFragment = TodoRowFragment.extend({ projectId: true });
const MergedFragment = TodoRowFragment.merge(OtherTodoFragment);

// Compile into a view — `TodoRowFragment.tables` collects all transitive tables automatically:
export const todoView = defineView({
  name: "todoView",
  tables: { ...TodoRowFragment.tables, route },
  query: (q, t) =>
    q
      .from({ todos: t.todos })
      .innerJoin({ route: t.route }, ({ todos: todo, route: r }) => eq(todo.projectId, r.projectId))
      .select(({ todos: todo }) => TodoRowFragment.select(q, todo, t))
      .orderBy(({ todos: todo }) => todo.id),
});

// Mask wider rows down to fragment fields (zero-copy by default; `{ strict: true }` copies only declared keys):
const narrow = TodoRowFragment.mask(widerRow, { strict: true });
```

---

## 5. Composable Surfaces & Typed DI (`defineSurface` / `withRequirements`)

Declare upward-composable UI requirements (`views`, `writes`, `state`, `services`) for automatic multi-view preloading, SSR dehydration, and zero-prop-drilling dependency injection:

```ts
import {
  service,
  defineSurface,
  withRequirements, // alias for defineSurface
  mergeRequirements,
} from "@doeixd/uivm/client";
import { h, mountSurface } from "@doeixd/uivm/dom";

const Analytics = service<{ track(event: string): void }>("Analytics");
const Theme = service<"light" | "dark">("Theme", "light"); // optional defaultValue

const TodoListSurface = defineSurface(
  {
    views: { todos: projectTodos },
    writes: { todos },       // resolved to BoundTableHandle<Todo>
    state: { route },        // resolved to SingletonHandle<RouteState>
    services: { analytics: Analytics, theme: Theme },
  },
  (req, props: { heading: string }) =>
    h.section([
      h.h2([props.heading]),
      h.list(req.views.todos, {
        tag: "ul",
        render: (entry, key) =>
          h.li([
            h.matchEntry(entry, {
              onSuccess: (todo) =>
                h.button(
                  [
                    h.OnClick(() => {
                      req.writes.todos.patch(key, { done: !todo().done });
                      req.services.analytics.track("toggle");
                    }),
                  ],
                  [h.text(() => todo().title)],
                ),
            }),
          ]),
      }),
    ]),
);

// Compose child surfaces upward:
const PageReqs = mergeRequirements(TodoListSurface.requires, SidebarSurface.requires);
const PageSurface = withRequirements(PageReqs, (req) =>
  h.main([TodoListSurface.render(req, { heading: "Tasks" }), SidebarSurface.render(req, undefined)]),
);

// 1-call hover preload across all declared views:
const cancelPreload = PageSurface.preload(client, {
  params: { todos: { "route.projectId": ["p2"] } },
  ttlMs: 5_000,
});

// 1-call SSR dehydration merging all declared views into 1 ConfirmedSnapshot:
const ssrSnap = PageSurface.dehydrate(server, { todos: { "route.projectId": ["p1"] } }, { session });

// 1-call DOM mount + requirement resolution + unified cleanup:
const handle = mountSurface("#app", PageSurface, client, {
  services: { analytics: myAnalytics }, // `theme` uses defaultValue if omitted
});
handle.unmount(); // disposes BOTH Solid DOM owners AND all mounted views!
```

---

## 6. Transactions, Optimistic Rollback & Escape Hatches

### Single-Op & Atomic Batch Transactions (`client.tx` or `mounted.tx`)
Every mutation method returns a `TxResult` (`{ tx, settled, when("settled" | "persisted"), then, catch }` — directly `await`-able):

```ts
// Optimistic server writes (immediate UI update with `waiting: true`, auto-rollback on error):
await client.tx.insert(todos, { id: "t2", projectId: "p1", title: "Draft", done: false });
await client.tx.update(todos, "t2", (row) => ({ ...row, done: !row.done }));
await client.tx.patch(todos, "t2", { done: true });
await client.tx.upsert(todos, { id: "t2", projectId: "p1", title: "Final", done: true });
await client.tx.delete(todos, "t2");

// Local writes commit synchronously and immediately recompute cuts/joins:
client.singleton(route).set({ projectId: "p2" });
client.tx.patch(formDrafts, "draft-1", { title: "WIP" });

// Multi-table atomic batch — 1 `mutateBatch` message, 1 server LSN, all-or-nothing rollback:
await client.tx.batch((tx) => {
  tx.insert(todos, { id: "t9", projectId: "p1", title: "Parent", done: false });
  tx.insert(comments, { id: "c9", todoId: "t9", body: "First comment" });
  tx.patch(todos, "t1", { done: true });
  tx.delete(comments, "c1");
});
```

### Escape Hatches
- `mounted.result` — the raw TanStack DB live query `Collection<any, string>` for direct inspection or custom subscribers.
- `client.localTable(tableOrName)` — the raw local TanStack DB `Collection`.
- `createClient({ nativeCollections: { items: electricCollection } })` — bind externally managed TanStack DB collections (Electric, PowerSync, Query) directly into `defineView` queries alongside uivm mirrors.
