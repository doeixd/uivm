# Tables, Queries, Fragments, Surfaces & Transactions

## 1. Declaring Tables & Local State

Import from `@doeixd/uivm/client` (or `@doeixd/uivm/server` for server-only modules):

```ts
import {
  table,
  localTable,
  localSingleton,
  localAtom, // alias for localSingleton
  applyTableDefaults,
  createId,
  type ApplyTableDefaultsOptions,
  type TableOptions,
  type LocalTableOptions,
  type TableFieldRules,
  type FieldRule,
  type TableOutput,
  type TableInput,
} from "@doeixd/uivm/client";
```

### `table<Row, InputRow>(name, options?)` & `localTable<Row, InputRow>(name, options?)`
`TableOptions<Row, InputRow>`:
- `key?: (keyof Row & string) | ((row: Row) => string | number)` — primary key column name (defaults to `"id"`) or extractor function.
- `keyColumn?: keyof Row & string` — explicit key column name (useful when `key` is a custom extractor).
- `defaults?: Partial<Row> | ((partial: Readonly<Partial<Row>>) => Partial<Row>)` — default field values (static object or context-aware factory receiving the sanitized caller partial row so defaults can derive fields like `key` or `slug` from user input, or compute dynamic values like `Date.now()`) applied before validation. Shared automatically across `client.tx.insert` / `upsert` / `batch`, `client.db.*.insert`, `draft.insert`, `server.insert`, and `createFormHandler` (also callable directly via `applyTableDefaults(table, partial, { emptyAsUndefined? })`). Strips prototype-pollution & `$*` keys, overlays explicit defined caller properties (with optional `{ emptyAsUndefined: true }` falling back `""` to `defaults` only for keys that have a non-undefined default while preserving `""` for required fields without a default), fills `defaultId()` when the key column is missing/`null`/`""`, and initializes `versionColumn = 1` when `undefined` (or `""` under `emptyAsUndefined`).
- `rules?: TableFieldRules<Row>` — per-field sync validation rules `(value, row) => true | void | string`. Non-empty strings emit structured `ValidationIssue` entries with `path: fieldName` consumed directly by `draft.error(field)`, `validateTableRow`, `createFormHandler`, and `IvmValidationError`.
- `schema?: StandardSchemaV1<InputRow, Row> | Schema.Codec<Row, InputRow, never, never>` — any Standard Schema v1 validator (Effect `Schema.toStandardSchemaV1(...)`, raw Effect v4 `Schema`, Zod, Valibot, ArkType). Forwarded to TanStack DB and executed synchronously on server writes; failures emit `IvmValidationError`.
- `validate?: (row: Row) => void | boolean | string | readonly ValidationIssue[]` — lightweight sync validator (`false`, non-empty string, `ValidationIssue[]`, or thrown error → `IvmValidationError` with structured field `issues`).
- `authorize?: ({ op, key, row, session }) => boolean | Promise<boolean>` — server write gate; returning `false` rejects with `IvmAuthError` *before* validation or mutation.
- `scope?: ({ session }) => (row: Readonly<Row>) => boolean` — read-side row-level security predicate applied *before* `limit` on live cuts, joins, includes, and `dehydrateCut`.
- `versionColumn?: keyof Row & string` — opt in to optimistic concurrency: inserts initialize numeric version to `1`, updates auto-increment `+1`, clients automatically send `baseVersion`, and stale writes reject with RLS-safe `IvmConflictError({ expectedVersion, actualVersion, currentRow })`.
- `defaultId?: () => string` — optional automatic client-side key generator (pair with `createId()`) invoked by `applyTableDefaults` / `client.tx.insert` / `upsert` / `batch` / `server.insert` when the key column is omitted, `null`, or `""`.
- **Local-only traits (`LocalTableOptions` on `localTable` / `localSingleton`):**
  - `persist?: boolean | string` — opt in to `localStorage` persistence (`true` uses `"uivm:local:<name>"`, or pass a custom storage key); auto-wired by `db.createClient({ persist })` (pass `persist: false` in SSR).
  - `broadcast?: boolean` — opt in to multi-tab `BroadcastChannel` sync (tab-local by default when omitted/false); auto-wired by `db.createClient({ broadcast })` and `attachBroadcastSync(client)`.
  - `maxRows?: number` (`localTable` only) — bounded FIFO cap (`>= 1`); inserting past `maxRows` automatically evicts the oldest inserted keys.
  - `ttlMs?: number | ((row: Readonly<Row>) => number | undefined)` (`localTable` only) — auto-expiration TTL in milliseconds (fixed number or per-row function); rows delete themselves automatically after `ttlMs` (timers cleaned up on `client.dispose()`).

```ts
// Shared context-aware defaults + per-field rules + auto-ID + optimistic concurrency:
export const projects = table<Project>("projects", {
  key: "id",
  defaultId: createId,
  defaults: (partial) => ({
    key: (partial.name ?? "")
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, "")
      .slice(0, 4) || "PRJ",
    slug: (partial.name ?? "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, ""),
  }),
  rules: {
    name: (v) => v.trim().length >= 2 || "Project name is required",
  },
});

export const issues = table<Issue>("issues", {
  key: "id",
  defaultId: createId,
  versionColumn: "version",
  defaults: (partial) => ({
    status: "todo",
    priority: "medium",
    slug: (partial.title ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    createdAt: Date.now(),
  }),
  rules: {
    title: (v) => v.trim().length >= 3 || "Title must be at least 3 characters",
  },
});

// 1-line bounded, auto-expiring local toast table:
export const toasts = localTable<{ id: string; text: string; tone?: "info" | "error" }>("toasts", {
  defaultId: createId,
  maxRows: 5,
  ttlMs: (row) => (row.tone === "error" ? 6_000 : 3_000),
});
// Push a toast anywhere with zero setTimeout boilerplate:
client.db.toasts.insert({ text: "Saved!" });
```

### External TanStack DB Collections (`fromCollection` & `localTable({ collection })`)
Wrap **any** existing TanStack DB `Collection` (`@tanstack/electric-db-collection`, `@tanstack/powersync-db-collection`, `@tanstack/query-db-collection`, PGlite, IndexedDB, etc.) as a client-side UIVM table with zero vendor-specific glue:

```ts
import { fromCollection, defineView, eq } from "@doeixd/uivm/client";

// Infers Row type & primary key directly from the TanStack DB Collection:
export const electricCatalog = fromCollection("catalog", electricCatalogCollection);
// Equivalent to: localTable("catalog", { collection: electricCatalogCollection })

// Join freely with UIVM server cuts, localSingletons, defineDerivedView, and SolidJS 2.0 `h.list`:
export const activeCatalogView = defineView({
  name: "activeCatalog",
  tables: { catalog: electricCatalog, filters },
  query: (q, t) =>
    q.from({ c: t.catalog }).innerJoin({ f: t.filters }, ({ c, f }) => eq(c.category, f.category)),
});
```
- UIVM subscribes to live `subscribeChanges`, starts idle sync automatically, and **never wipes or destroys user-owned external collections** during `client.resetSession({ clearLocal: true })` or `client.dispose()`.

### `localSingleton` / `localAtom`
Zero-key-boilerplate browser state that is still a genuine `localTable` (so it joins directly into `defineView` and drives parameterized server cuts). Its handle is **callable and auto-tracked** inside `@doeixd/uivm/dom` (`h.*` and `effect()`):

```ts
export const route = localSingleton("route", { projectId: "p1", filter: "all" as "all" | "open" });
export const theme = localAtom("theme", { mode: "dark" as "dark" | "light" }, {
  persist: "app:theme",
  broadcast: true,
});

// On client:
const themeState = client.singleton(theme);
themeState().mode;                       // auto-tracked column-granular read in DOM / sync read outside!
themeState.get();                        // equivalent to themeState()
themeState.set({ mode: "light" });       // partial merge
themeState.replace({ mode: "dark" });
themeState.update((prev) => ({ ...prev, mode: prev.mode === "dark" ? "light" : "dark" }));
const unsub = themeState.subscribe((state) => console.log(state));
```

### Direct `LiveStream` on Local Tables & Built-In `client.status`
- `client.localStream(toasts)` / `client.db.toasts.stream` returns an auto-tracked `LiveStream<Row>` directly over a `localTable` — pass `client.db.toasts` straight into `h.list(client.db.toasts, ...)` with **0 views**.
- `client.status` is a callable, column-granular auto-tracked `LiveValue<ClientStatus>` (`online`, `queuedMutations`, `pendingMutations`, `activeCuts`, `watermark`), automatically wired to `OfflineTransport.onStatusChange` / `onQueueChange`.

---

## 2. Schema-First `createDb` (`@doeixd/uivm/client`)

`createDb` groups server tables, local tables, and local singletons into a single schema handle without pulling server code into browser bundles:

```ts
import { createDb } from "@doeixd/uivm/client";

export const db = createDb({ todos, comments, route });

// Browser: auto-wires localTables, seeds localSingletons, wires `persist` & `broadcast` traits, and attaches `client.db`:
const client = db.createClient({
  transport: transport.client,
  views: [projectTodos],
  broadcast: "my-app:sync", // optional: syncs local tables marked `broadcast: true`
  persist: true,            // default true (pass `false` in SSR)
});

client.db.todos.insert({ id: "t2", projectId: "p1", title: "Ship", done: false });
client.db.todos.patch("t2", { done: true });
client.db.todos.update("t2", (row) => ({ ...row, title: row.title.toUpperCase() }));
client.db.todos.upsert({ id: "t2", projectId: "p1", title: "Updated", done: true });
client.db.todos.delete("t2");
client.db.todos.table;                   // underlying Table<Todo> descriptor (used by txState.patch / draft.insert)
client.db.route().projectId;             // callable auto-tracked SingletonHandle!
client.db.route.set({ projectId: "p2" });
client.db.toasts.stream;                 // direct LiveStream<Toast> for localTable!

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

### Single-Row, Unwrapped Value Readers, Count & Aggregate Views
Every `MountedView<Row>` exposes:
- `mounted.rows` — auto-tracked `LiveStream<Row>` (`keys()`, `get(key)`, `entries()`, `values()`, `value(key)`).
- `mounted.values()` / `mounted.value(key)` / `mounted.first()` — auto-tracked unwrapped `Success` row readers (eliminates boilerplate `AsyncResult.isSuccess` unwrap loops).
- `mounted.one` — callable auto-tracked `LiveValue<Entry<Row, unknown> | undefined>` (`mounted.one()`). Ideal for detail pages and scalar aggregate queries; pair with `h.matchOne(mounted, ...)`.
- `mounted.count` — callable auto-tracked `LiveValue<number>` (`mounted.count()`).
- `mounted.loading` — callable auto-tracked `LiveValue<boolean>`: `true` only before the first confirmed frame lands on a cold remote cut (`false` for local views, hydrated cuts, and param switches).
- `mounted.hasMore` — callable auto-tracked `LiveValue<boolean>`: `true` when `.limit(K)` has additional rows on the server beyond `windowLimit()`.
- **Declarative `params` in `defineView`:** Pass `params: { projectId: param.string("p-core") }` to auto-bind an internal `__uivm_route` singleton as `t.$params` inside `query: (q, t) => q.from(...).innerJoin({ $params: t.$params }, ...)` without creating a manual `route` table.

### Typed Non-CRUD Server Actions (`defineAction` / `implementAction`)
Multiplex imperative domain commands over the same transport with Standard Schema validation, `authorize`, causal watermark ordering (all cut frames emitted before `@action` resolves), and non-idempotent offline safety (`IvmOfflineError` when offline unless `idempotent: true`):

```ts
// Shared (@doeixd/uivm/client):
export const inviteMember = defineAction({
  name: "org.inviteMember",
  input: Schema.Struct({ email: Schema.String }),
  output: Schema.Struct({ inviteId: Schema.String }),
});

// Server (@doeixd/uivm/server):
createServer({
  transport, tables, views,
  actions: [
    implementAction(inviteMember, {
      authorize: ({ session }) => (session as any)?.role === "admin",
      handler: async ({ input, server }) => ({ inviteId: createId() }),
    }),
  ],
});

// Client (@doeixd/uivm/client) or inside defineSurface({ actions: { inviteMember } }):
const res = await txState.track(client.action(inviteMember, { email: "ada@example.com" }));
```
- `mounted.params()` / `mounted.updateParams(params)` — inspect or explicitly override cut params.
- `mounted.stats()` — `{ active, entries, visible, nestedStreams, nestedEntries, mirrorRows, resultRows }`.
- `mounted.watermark` — latest server LSN seen by this cut (`bigint`).

### Client-Side Derived Views & Derived Scalar Values (`defineDerivedView` / `defineDerivedValue`)
Refine, filter, enrich, or aggregate existing views purely right of the cut line with **0 extra server cuts** and **0 round-trips** on local filter edits (preserving `AsyncResult` `waiting`, `Failure`, and nested streams):

```ts
import { defineDerivedView, defineDerivedValue } from "@doeixd/uivm/client";

// Filtered collection reusing `projectIssuesView` (exposes `.parent` for unfiltered `parent.count()`):
export const filteredIssuesView = defineDerivedView({
  name: "filteredIssues",
  from: projectIssuesView,
  state: { filters },
  filter: (row, { filters: f }) =>
    (f.status === "all" || row.status === f.status) &&
    row.title.toLowerCase().includes(f.search.trim().toLowerCase()),
});

// Enriched collection joining a secondary aggregate view:
export const overviewProjectsView = defineDerivedView({
  name: "overviewProjects",
  from: allProjectsView,
  with: { stats: projectStatsView },
  map: (project, { stats }) => ({
    ...project,
    issueCount: Number(stats.find((s) => s.projectId === project.id)?.total ?? 0),
  }),
});

// Derived scalar KPI (`LiveValue<number>` mountable via `client.mount(totalIssuesValue)` or `defineSurface({ values })`):
export const totalIssuesValue = defineDerivedValue({
  name: "totalIssues",
  from: { stats: projectStatsView },
  compute: ({ stats }) => stats.reduce((sum, s) => sum + Number(s.total), 0),
});
```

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

Declare upward-composable UI requirements (`views`, `values`, `writes`, `state`, `services`) for automatic shared-cut deduplication, multi-view preloading, SSR dehydration, and zero-prop-drilling dependency injection:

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
    views: { todos: filteredTodosView }, // accepts ViewDef or DerivedViewDef (auto-reuses shared base cuts!)
    values: { total: totalTodosValue },  // accepts DerivedValueDef -> auto-tracked LiveValue<Out>
    writes: { todos },                   // resolved to BoundTableHandle<Todo> (with `.table` metadata)
    state: { filters },                  // resolved to callable SingletonHandle<FilterState>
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
