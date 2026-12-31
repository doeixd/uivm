# Tables, Queries, Fragments, Surfaces & Transactions

## Choosing the smallest useful abstraction

- Start with `defineDb` and `view`. Put a project ID in `params` when it determines which server records to send. Put a search string in a browser singleton when it only filters the loaded window.
- Derive a list or scalar from an existing view with `view("filtered", { from: baseView, filter })` or `defineDerivedValue`. Each distinct upstream view can require a subscription. A local transformation adds no server query of its own.
- Use a fragment for a repeated selection or nested relation. Use a surface to group views with state, commands and services. Both work without adopting the built-in router.
- Validate writes and enforce permissions on the server. Client filtering, field selection and `mask()` do not establish read permissions. For browser-safe data sources, see [the server guide](transports-security-persistence.md).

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

### Declarative `defineDb`, Anonymous Declarations & Composable Policies
Alongside `table`/`localTable`/`localSingleton`/`createDb`, you can declare an entire app schema in one place with `defineDb` (alias of `createDb`), where object keys automatically supply default logical names (overridable via `name`) and expose every materialized source directly on `db.<alias>` as well as `db.tables.<alias>`:

```ts
import {
  defineDb,
  server,
  local,
  singleton,
  persistent,
  retainLast,
  expireAfter,
  collectionOptions,
  localOnlyCollectionOptions,
} from "@doeixd/uivm/client";

export const db = defineDb({
  issues: server<Issue>({ defaultId: createId, rules: { title: (t) => t.trim().length >= 3 || "Too short" } }),
  toasts: local<Toast>({ key: "id", policies: [retainLast(3), expireAfter((r) => (r.kind === "error" ? 5000 : 3200))] }),
  filters: singleton({ status: "all", search: "" }, { broadcast: true }),
  theme: persistent({ mode: "dark" as "dark" | "light" }, { key: "app:theme", scope: "device" }),
  pins: collectionOptions("app:pins", () => localOnlyCollectionOptions<Pin>({ id: "app:pins", getKey: (p) => p.issueId })),
});
```
- `persistent(initial, { key, scope })` requires an explicit non-empty `key` and `scope: "device" | "session"` (`"device"` survives `client.resetSession({ clearLocal: true })`; `"session"` clears on logout/session reset).
- `retainLast(n)` and `expireAfter(msOrFn)` compose cleanly and reject duplicate or invalid policies at definition time.

### First-Class TanStack DB Collections (`Collection` & SSR-Safe `collectionOptions`)
Pass native TanStack DB **`Collection`** instances or module-scoped, SSR-safe **`collectionOptions()`** descriptors directly into `defineDb`/`createDb`, `defineView`/`view()`, `defineSurface({ state })` (or legacy `collections`), `defineDerivedView`, `defineDerivedValue`, and Solid 2.0 `h.for` / `h.list` / `row()` — with exact native identity, numeric/string keys, `.utils`, and native write/transaction APIs preserved:

```ts
import {
  collectionOptions,
  localOnlyCollectionOptions,
  localStorageCollectionOptions,
  DbClient,
  createDb,
  defineView,
  eq,
} from "@doeixd/uivm/client";

// Module-scoped & SSR-safe (fresh Collection materialized per client via DbClient):
export const pins = collectionOptions("pulse:pins", () =>
  localOnlyCollectionOptions<{ issueId: string; position: number }>({
    id: "pulse:pins",
    getKey: (p) => p.issueId,
  }),
);

export const db = createDb({ issues, pins, filters });

export const pinnedIssues = defineView({
  name: "pinnedIssues",
  tables: { issues, pins },
  query: (q, t) =>
    q.from({ issue: t.issues })
     .innerJoin({ pin: t.pins }, ({ issue, pin }) => eq(issue.id, pin.issueId))
     .select(({ issue, pin }) => ({ id: issue.id, title: issue.title, position: pin.position })),
});

// Optional DbClient injection or per-client collection overrides (borrowed; never mutates dbClient):
const client = db.createClient({ transport, views: [pinnedIssues], dbClient });
client.db.pins === dbClient.collection(pins); // true — exact native Collection identity!
client.db.pins.insert({ issueId: "i-42", position: 1 });
```

#### Side-by-Side Migration Table (All Legacy APIs Remain Supported)
| Use case | Previous UIVM helper | Native TanStack DB first-class path |
|---|---|---|
| Wrap external collection | `fromCollection("pins", myPins)` | Pass `myPins` directly to `createDb` / `defineView` |
| SSR-safe local collection | `localTable("pins", { key: "issueId" })` | `collectionOptions("pulse:pins", () => localOnlyCollectionOptions({ id: "pulse:pins", getKey }))` |
| Render collection in DOM | `h.list(client.localStream(pins), ...)` | `h.list(client.db.pins, ...)` (zero stream wrapper!) |
| Reactive single row by key | `client.singleton(...)` / custom lookup | `row(client.db.pins, () => activeId())` from `@doeixd/uivm/dom` |
| Surface native dependency | `requires.state` / `collections` | `defineSurface({ state: { pins, filters, toasts } }, (req) => ...)` (exact `req.state.pins === client.db.pins` identity!) |
| Per-client test/browser swap | Custom `localTables` wiring | `db.createClient({ collections: { pins: overrideColl } })` |
| Async `DbClient` teardown | `client.dispose()` | `await client.disposeAsync()` (awaits owned `DbClient.cleanup()` once; leaves injected `DbClient` intact) |

- UIVM subscribes via one ref-counted observer per collection, **never wipes or destroys borrowed/external collections** on `resetSession()` or `dispose()`, rejects unsupported `maxRows`/`ttlMs` on borrowed collections, and rejects mixed native + UIVM writes inside `client.tx.batch` before any write executes.
- Legacy `fromCollection(name, collection)` and `localTable(name, { collection })` remain 100% supported.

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

## 3. Authoring Views (`view()` & `defineView`), Composable Views & Reactive Mount Params

### Unified `view(...)` Builder
`view(...)` unifies relational parameterized queries, shared local refinements, and owner-scoped bound refinements under one concise API (all lowering cleanly onto `defineView` / `defineDerivedView`):

```ts
import { view, param, eq } from "@doeixd/uivm/client";

// 1. Relational view with typed parameter expression refs `p.<name>`
//    (lowers `eq(i.projectId, p.projectId)` to `$params` innerJoin before `.where()`/`.limit()`):
export const projectIssuesView = view("projectIssues", {
  from: { issues, comments },
  params: { projectId: param.string("p-core") },
  query: (q, t, p) =>
    q.from({ issues: t.issues })
     .where(({ issues: i }) => eq(i.projectId, p.projectId))
     .select(({ issues: i }) => IssueRowFragment.select(q, i, t))
     .orderBy(({ issues: i }) => i.id)
     .limit(100),
});

// 2. Shared local refinement (lowers directly to `defineDerivedView`, 0 extra server cuts):
export const filteredIssuesView = view("filteredIssues", {
  from: projectIssuesView,
  state: { filters },
  filter: (row, { filters: f }) => f.status === "all" || row.status === f.status,
});

// 3. Owner-scoped bound refinement over an already-mounted view (accepts plain Solid signal accessors + UIVM singletons!):
const visibleOnlyDone = view({
  from: req.views.issues,
  state: { onlyDone: onlyDoneSignal, filters: req.state.filters },
  filter: (r, { onlyDone, filters: f }) => (!onlyDone || r.done) && r.title.includes(f.search),
});
```

### Projection reuse and list-to-detail navigation (v0.8.0+)

- For a dialog or hover card, call `useView(detailView, { params, preview: "auto" })`. Only rely on a partial scalar shape while loading. Read `value()` for the full result. Check `error()` and handle `ready() && !value()` as an empty target.
- For a typed projection, use `defineListDetail({ list, detail, params: row => ({ projectId: row.projectId, issueId: row.id }), preview: "auto", warm: { hoverMs: 50, focus: true, adjacent: 1 } })`. Export `PreviewOf<typeof navigation>` for a header component. Narrow with `preview: { from: IssueRowFragment, fields: ["id", "title"] }` when needed. Keep all identity and route constraint fields in both source and target projections.
- Use `createSolidHooks(client).useDetail(navigation, { params })` or add `.previewFrom(navigation)` at the end of a Solid route view requirement. When a route already owns the mount, pass it as `target`. Outside Solid use `client.resolveDetail(navigation, { target, params: () => params })`. Dispose the resolver on cleanup. It borrows the target. Read `coverage()` for provenance, `field("description").available` for field presence.
- Bind one owner with `client.bindListDetail(navigation, { list: mountedList, order: () => filtered.rows.keys(), orderSource: filtered.rows, router, route: "issueDetail" })`. Call `nav.active(id)` before stepping. Use `nav.link(row)` for anchors or `nav.intent(id, "focus")`, `nav.cancelIntent(id, "focus")` and `nav.open(id)` for delegated controls. Dispose on owner teardown. Set `warm: false` for preview only. Set `preview: false` for intent only.
- On main, `warm.detail.adjacent: { before: 3, after: 3, priority: "user-visible" }` prepares neighbors above background work. Omit `priority` to keep the background default. Call `nav.active(id)` with the selected key and supply the filtered order.
- On main, opt into `warm.detail.viewport: { settleMs: 500 }` and call `nav.visible(ids)` with the current intersecting keys whenever visibility changes. Pass `[]` when none remain. A single `IntersectionObserver` can cover the list. This replaces the touch-only visible fallback. Explicit focus and hover outrank background work.
- On main, `warm.detail.smallList: { maxRows: 12, settleMs: 1500 }` requests individual matching details after the full unfiltered parent list is confirmed within the cap. Set `budget.maxDetailLeases` high enough to cover the intended rows. Concurrency, data-saving preferences and cache budgets still apply.
- With `warm.list.window`, the `settleMs` interval begins once the initial list window is confirmed. Hydrated rows may already be visible. Explicit detail intent can still run during this interval.
- Reuse requires confirmed fields and provable identity. Scoped tables, opaque transforms and extra target predicates fall back to the authoritative request. Never infer child completeness from counts. The full query always runs. Speculative bulk detail loads are disabled until the transport supports a byte ceiling. Inspect `client.inspect().listDetails` for passive diagnostics.

### Composable Read-Only View Inputs & Reactive Per-Mount Params
- **Composable view inputs:** Pass any `ViewDef` or `DerivedViewDef` directly inside `defineView({ tables: { visible: filteredIssuesView, pins } })` (or `view(..., { from: { visible: filteredIssuesView, pins } })`). UIVM reuses the active mounted parent cut (0 extra server subscriptions) and mirrors its rows incrementally into a read-only local collection.
- **Per-mount reactive params:** Pass static values or reactive accessors (e.g. a Solid signal) directly to `client.mount(projectIssuesView, { params: { projectId: activeProjectId } })`. Each mount gets its own isolated private `$params` collection so concurrent mounts on different projects never clobber one another or the global router singleton.

### Schema-Derived Queries (`db.relations` / `db.q` / `client.a`), `relCount` Projections, `mask()`, Composed Actions & Field-Level Tracking
Attach typed entity relationships, lazy zero-I/O query specs, `relCount` grouped child aggregates, bidirectional cursor windows, composed `.with(...)` actions, and fine-grained field-level pending/error/conflict tracking directly onto `defineDb(...)`:

```ts
import { defineDb, relCount, mask, createCursorWindow, resolveCursorOrderClauses, sliceRowsByCursor } from "@doeixd/uivm/client";

const appDb = defineDb({ projects, issues, comments, filters }).relations(({ one, many }) => ({
  projects: { issues: many("issues", { local: "id", foreign: "projectId" }) },
  issues: {
    project: one("projects", { local: "projectId", foreign: "id" }),
    comments: many("comments", { local: "id", foreign: "issueId" }),
  },
}));

// Projections with pure-server grouped child count (0 comment bodies/authors on list wire/SSR!):
const IssueSummary = appDb.projection("issues", { id: true, projectId: true, key: true, title: true, status: true, done: true });
const IssueCard = IssueSummary.extend({ commentCount: relCount("comments") });
const issueListSpec = (projectId: string) =>
  appDb.q.issues.byProject(projectId).as(IssueCard).orderBy("id", "asc").limit(100);

// Mask wider rows down to a component projection (zero-copy by default; `{ strict: true }` copies declared fields):
const cardRow = mask(widerIssueRow, IssueSummary);

// Keep two pages in memory. Replace the in-memory fetcher with your page source.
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


// Composed commands with .with(bound) + fine-grained field tracking:
const commands = appDb.actions(({ a, command }) => ({
  issues: {
    complete: a.issues.patch.with({ changes: { done: true, status: "done" as const } }),
    rename: command({ run: ({ id, title }: { id: string; title: string }) => a.issues.patch({ id, changes: { title } }) }),
  },
}));
const client = appDb.withActions(commands).createClient({ transport, views });
client.a.issues.complete({ id: "i-1" });
client.pending.field(appDb.tables.issues, "i-1", "title"); // boolean, read inside a reactive scope
client.submissions.latest("issues.rename", { id: "i-1" }); // reactive phase/error/conflict receipt
```

### Drizzle Structural Derivation (`@doeixd/uivm/drizzle`)
Normalize Drizzle schemas once (zero I/O, zero `drizzle-orm` runtime dep) with private-by-default `publish` policies to derive UIVM `tables`, lazy `collections` (`collectionFromDrizzle`), Effect/Standard `schemas`, typed `persistence.bindings`, headless `form` + `createForm` + `formDef.handler(...)` (native POST 303 + enhanced submit), `filters` + `createFilters` + URL codecs, `grid` + `toTanStackColumns`, `defineResource`, and deterministic `compileDrizzleArtifacts(configuredModel)`:

```ts
import { fromDrizzle, createForm, createFilters, defineResource, toTanStackColumns } from "@doeixd/uivm/drizzle";
const pulse = fromDrizzle({ projects: projectsTable, issues: issuesTable, comments: commentsTable }).configure({
  entities: {
    issues: {
      defaultId: createIssueId,
      fields: { title: { trim: true, minLength: 3, maxLength: 140 }, priority: { control: "select" } },
      publish: { read: ["id", "projectId", "key", "title", "priority", "status", "done"], create: ["title", "priority"], patch: ["title", "priority"], filter: ["status", "priority", "title"] },
    },
  },
});
const quickCreate = pulse.form("issues", { name: "issue", mode: "create", fields: { title: true, priority: true }, context: ["projectId"], reset: { title: "" } });
const issueFilters = pulse.filters("issues", { search: { fields: ["title"], urlKey: "q" }, status: { all: true }, priority: { all: true } });
const issueGrid = pulse.grid("issues", { columns: { key: true, title: true, status: true, priority: true } });
const tanstackCols = toTanStackColumns(issueGrid);

// Headless resource composer (deletes stay disabled unless `policies: { allowDelete: true }`):
const issuesResource = defineResource(pulse.tables.issues, {
  list: { grid: issueGrid, filters: issueFilters },
  create: quickCreate,
  policies: { allowDelete: false, requireContext: ["projectId"] },
});
```

### `defineView` & Operators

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
Refine, filter, enrich, or aggregate already subscribed views in the browser with **0 extra server cuts** and **0 round-trips** on local filter edits (preserving `AsyncResult` `waiting`, `Failure`, and nested streams):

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

// Use matchByKey only when both streams use the same key (here project.id).
// The alias contains the matching Success row or an empty array. A single
// count change reruns the mapper for that project. Omit matchByKey for
// global snapshots or when matching by an arbitrary field instead.
export const overviewProjectsView = defineDerivedView({
  name: "overviewProjects",
  from: allProjectsView,
  with: { stats: projectStatsView },
  matchByKey: ["stats"],
  map: (project, { stats }) => ({
    ...project,
    issueCount: Number(stats[0]?.total ?? 0),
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
    state: { filters, pins },            // accepts localSingleton, localTable, and native Collection / collectionOptions
    actions: { inviteMember },           // optional typed RPC actions (`ActionDef`)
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
- `db.createClient({ collections: { pins: overrideCollection } })` (or `createClient({ collections: ..., nativeCollections: ... })`) — bind or override externally managed TanStack DB collections (Electric, PowerSync, Query) directly into `defineView`/`view()` queries alongside uivm mirrors.
