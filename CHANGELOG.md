# Changelog

All notable changes to `@doeixd/uivm` are documented in this file.

## [0.9.0] - 2026-12-31

- Inspect live, partial, and cached results with `client.coverage()`. Compatible detail requests can share a batch and reuse confirmed rows during navigation.
- Persist confirmed route changes with `persistRouteDeltas` and memory, IndexedDB, or custom storage. Use `withCollectionMirror` to mirror TanStack DB collections.
- Pulse warms visible issues and nearby details first, then expands to the rest of the project and other projects within configured limits.
- DevTools now lets you browse redacted records and follow queries through loading and activity.
- Fixed hydration during parameter changes, stale previews after optimistic writes, cache cleanup on session reset, interrupted warming, and prefetch byte accounting.

## [0.8.0] - 2026-12-30

- Background list expansion now waits for the first confirmed window before starting its settle timer. Pulse includes `npm run bench:navigation` to compare previews and warming in Chromium.
- Added `matchByKey` to derived views. Pulse now updates issue and project counts by key and skips sibling order snapshots on field edits.
- Pulse omits descriptions from list, pin and sibling projections. SQLite and D1 preserve omitted columns on partial updates.
- Added opt-in first-frame wire reuse for large shared strings with `createProjectionReuse` from `@doeixd/uivm/protocol`. The client recovers missing baselines with a full subscription.
- Added confirmed, keyed projection previews for Solid and mounted views. A full authoritative detail request still runs. Route contracts can declare preview sources and DevTools reports coverage and intent.
- Added bounded list/detail warming through the existing preload scheduler. Pulse uses it for navigation and keeps ordered sibling IDs without copying rows or preloading project-wide comment threads.

## [0.7.0] - 2026-12-30

### Solid 2

- Added `createSolidHooks(client)` and `createSolidHooks(accessor)` to `@doeixd/uivm/solid` with typed view parameters, projected rows, and client methods. Standalone `useView` also accepts a client accessor.
- Removed the temporary subscription that triggered a Solid development warning during bridge detection.
- Switching clients keeps the view handle and clears retained rows and pending refreshes. With a client accessor, bound `useSurface` returns an accessor so actions follow the current client.

### Documentation and demo

- Updated the JSX and plain TypeScript quick starts, the agent skill, and the API reference for all 26 entry points. Added checks for documented exports and imports.
- Improved Pulse’s issue navigation controls, avatar alignment, and Properties loading layout.

## [0.6.0] - 2026-12-30

### Added
- Added transport pipelines, protocol helpers, binary codecs, and client and server transport entry points.
- Added Effect socket, worker, and RPC integrations, plus Cloudflare D1 and Durable Object support.
- Added prefetchMore(delta) for incremental loading and a mobile layout for DevTools.
- Added progressive issue warming, lazy route loading, and batched control requests to the Pulse demo.

### Performance and fixes
- Released obsolete router attempts after navigation and reduced allocations when rendering reactive lists.
- Combined queued priority updates for the same subscription and skipped redundant preload work.
- Improved pagination, query optimization, reconnect handling, and compiler and hydration behavior.
- Reduced DevTools history size by omitting query plans from mount events. Active plans remain available in the Queries tab.

## [0.5.0] - 2026-12-29

Major compiler, template engine, query optimization, and navigation-scheduling release adding the new **`@doeixd/uivm-solid-compiler`** workspace (`@doeixd/uivm/solid-compiler` subpath — **17 tree-shakeable ESM subpaths**), **Template Engine v2**, **Automatic Whole-App Query Optimizer**, **RFC Issue #4 Priority Preload Scheduler & Progressive Transitions**, **Effect-style companion namespaces & class-tag aliases**, **`h.*` TypeScript inference overhaul**, and **4 new `tla-ts` formal models** (540 passing workspace tests + 19 Pulse full-stack E2E tests).

### Added
- **Custom Solid 2 JSX Compiler Frontend (`@doeixd/uivm/solid-compiler` & `@doeixd/uivm/vite`):**
  - Pure-JS TypeScript-AST `ParserAdapter` with unified JSX + `h.*` IR, static field-demand extraction, dual `dom` / `ssr` / `hydrate` codegen with VLQ source maps, automatic `<For each={list.rows()}>` → keyed `row(id)` lowering, AOT `h.*` hoisting, diagnostics `UIVM401`–`UIVM403`, and Vite `solid: "uivm"`, `aotTemplates`, and `optimizer: true` options.
- **Template Engine v2 (`@doeixd/uivm/dom`):**
  - Hoisted `<template>.innerHTML` cloning with linear DOM walker (`WALK_*`, `_$template`, `_$walk`, `_$setText`, `_$setAttr`, `_$setClass`, `_$setStyle`, `_$setProp`, `_$insert`, `_$spread`), delegated events (`_$delegateEvent`), structural anchor slots (`slot.show`, `slot.for`, `slot.child`), `h.for` template fast-path, zero-DOM SSR string fast-path (`_$ssr`), and hydration adoption (`_$hydrateAdopt`).
- **Automatic Whole-App Query Optimizer (`@doeixd/uivm/compiler`, `/client`, `/server`):**
  - Fixpoint `FieldDemand` analysis across views, fragments, surfaces, JSX, and `h.*`; `wireProjection: "minimal"` column pruning (keeping private `scope`/`authorize` predicates server-side); `include()` → `relCount` aggregate rewriting; shared-cut merging; safe predicate pushdown; PGO trace hints; diagnostics `UIVM205`/`UIVM206`/`UIVM302`; CLI `optimize`; and runtime `compiledPlans` adoption with fingerprint fallback.
- **RFC Issue #4 Priority Preload Scheduler & Progressive Route Transitions (`@doeixd/uivm/client`, `/server`, `/router`, `/dom`, `/devtools`):**
  - Priority-aware `client.preload(...)` scheduler (`critical` / `high` / `normal` / `background`), `scheduledWindowsV1` capability + `windowReady` fences, foreground holds & cooperative preemption, mid-flight foreground promotion without duplicate subscribes, `mounted.coverage()`, `client.withPriority()`, `ServerConfig.scheduler` fairness & rate limits.
  - Framework-neutral `createTransitionCoordinator`, `resolveTransitionPolicy`, `createManagedSkeleton`, and `routerOutlet` progressive transitions (`holdMs`, `indicatorDelayMs`, `minimumIndicatorMs`, `waitFor`, `outlet.transition()`, per-navigation `RouterNavigationOptions.transition`, and `withHotkeysGate` for offscreen staged surfaces).
  - DevTools **Scheduler** panel & **Navigation** lane with live hold/indicator/preemption timelines.
- **Effect-Style Companion Namespaces & `h.*` TypeScript Inference (`@doeixd/uivm/dom`, `/client`):**
  - Added `Component.make` / `Component.Class` / `Component.is`, `Template.make` / `Template.is` / `Template.invalidate`, `Surface.make` / `Surface.Class` / `Surface.is`, `View.make`, `Action.make` / `Action.implement`, and `Fragment.make` / `Fragment.include`.
  - Overhauled `packages/dom/src/types.ts` with strict per-element props, event targeting, `bind` mutual exclusion, and clean contextual parameter inference on `h.for` callbacks.
- **Formal Verification (`specs/`) & 100%-Coverage API Reference (`skills/uivm/`):**
  - Added 4 `tla-ts` formal models (`TemplateHydration.tla.ts`, `CompiledPlanEquivalence.tla.ts`, `SolidCompilerKeyedLowering.tla.ts`, `BackgroundPreloadScheduler.tla.ts`) verified with 0 violations and 0 deadlocks.
  - Generated 100%-coverage [skills/uivm/references/api-reference.md](skills/uivm/references/api-reference.md) across all 17 subpaths.

### Fixed
- `createBrowserClient` (`@doeixd/uivm/client`) now accepts `Record<string, AnyTableSource>` (including native TanStack DB `collectionOptions()` descriptors).
- `h.for` live & array overloads preserve contextual parameter inference on `render: (row) => ...` callbacks.
- `routerOutlet` & `routerLink` (`@doeixd/uivm/router`): guarded `typeof Node !== "undefined"` for Node SSR, seeded atomic swaps from settled sibling cuts to prevent flicker on rapid `j`/`k` stepping, suppressed unwanted focus outlines on boundary focus & pointer link clicks, and fixed `dispatchWithLease` sync pass-through in `@doeixd/uivm/vite`.
- Hardened optimizer wire projection (never leaks private `scope`/`authorize` columns), runtime `planFingerprint` fallback, shared cut `updateParams`, and `client.park` refCount handling uncovered by `tla-ts`.

### Changed
- Upgraded the Pulse full-stack demo (`examples/fullstack-vite-plus`) with 361 real `solidjs/solid` issues + comments, incremental `.limit(25)` pagination (`Load 25 more` / `+100` / `Load all`), real artificial API latency toggle (`Off` / `350ms` / `900ms`), instant frame-locked dark/light theme switching, sharper aligned issue icons, and optically centered keyboard shortcut keycaps.

## [0.4.0] - 2026-12-29

Major feature release implementing **RFC Issue #1** (first-class TanStack DB collections, declarative `defineDb`, unified `view()`, ordinary HTML props-object `h`, schema queries & `relCount`, Drizzle structural derivation, route contracts, and Solid 2 control flow) and **RFC Issue #2** (router-free `@doeixd/uivm/solid` JSX adapter, portable `@doeixd/uivm/compiler` + CLI, generational Vite HMR lifecycle, `defineComponent` / passive `withDevtools(h)` / experimental `h.template`, and versioned `TraceEvent` v1 DevTools protocol). Expands `@doeixd/uivm` to **16 tree-shakeable ESM subpaths** and **446 passing workspace tests** (+14 Pulse full-stack E2E tests).

### Added
- **First-Class Router-Free Solid 2 JSX Adapter (`@doeixd/uivm/solid`) & Contract Router Bridge (`@doeixd/uivm/solid-router`):**
  - Added `UivmProvider`, `UivmClientContext`, `useClient`, ref-counted incremental `useView` (`successKeys()`, lazy keyed `row(id)` cells including pre-arrival & re-insert wake-up, `rows()`, `entries()`, `one()`, `value()`, `count()`, `ready()`, `refreshing()`, `waiting()`, `error()`, `retry()`), `adaptMountedView`, data-only `useSurface`, and JSX `createSolidForm(...).props()` — with zero runtime dependencies on `@tanstack/db`, `@doeixd/uivm-planner`, `@solidjs/router`, or Vite.
  - Added `bridge.route({ contract, component, ... })`, `createContractRouteConfig`, and `decodeContractQuery` on `@doeixd/uivm/solid-router`.
- **Portable Static Compiler, Diagnostics & CLI (`@doeixd/uivm/compiler`):**
  - Zero-DB static ES/TS analyzer (`analyzeApplication`), `explainView`, `explainRoute`, `diffGraphs`, `compileApplication("client" | "server")` (strictly stripping `publish.private` fields & `enumOptions`), `profileTrace`, structured diagnostics `UIVM101`–`UIVM301` (with strict per-line `// uivm-ignore` & severity overrides), and `runUivmCli` (`inspect`, `explain`, `check`, `profile`, `generate`).
- **Generational Vite HMR & Solid 2 Composition (`@doeixd/uivm/vite`):**
  - Added `createDevRuntimeManager` (monotonic generations, active request leases, SSE drain/close, async `dispose()` with `handler.close()` fallback, stale-load self-disposal, and multi-file HMR coalescing), `solid: "standalone" | "integrated"` handshake with `@solidjs/vite-plugin`, `virtual:uivm/*` modules (prod no-op `virtual:uivm/devtools`), and `UIVM103` client→server build guard.
- **Higher-Order Components, Passive DOM Tracing & Experimental Templates (`@doeixd/uivm/dom`):**
  - Added `defineComponent` + `.with(builder, props)`, passive `withDevtools(h, recorder)`, `createDevtoolsRecorder`, zero-dependency `attribution-store` WeakMap (`getNodeAttribution`, `getDirectNodeAttribution`), `trackFieldReads` (safe on `Object.freeze()`d objects/arrays), and experimental `createTemplate` / `h.template` (with `slot.style`, boolean/aria attrs, and SSR support).
- **Versioned `TraceEvent` v1 Protocol, Element Picker & Profiler (`@doeixd/uivm/devtools`):**
  - Added `createTraceRecorder` (count + byte ring buffer, cursor gap detection, `session:reset` auto-clear), crash-proof private-by-default `redactTraceValue` / `isSensitiveTraceKey`, `registerDomAttribution` / `inspectDomNode` (bridged directly to `withDevtools(h)` + Shadow DOM / Text-node traversal), `explainClientState`, `createViteDevtoolsAdapter`, and upgraded `mountDevtools` with an interactive Element Picker, Record/Stop Profiler, and Export Redacted Trace.
- **Declarative `defineDb`, Unified `view()` & Native TanStack DB Collections (`@doeixd/uivm/client`):**
  - Added `defineDb` (`server`, `local` with `retainLast`/`expireAfter`, `singleton`, `persistent` with `"device"`/`"session"` scopes, and native `Collection`/`collectionOptions()` descriptors via owned or injected `DbClient` + `await client.disposeAsync()`).
  - Added unified `view()` supporting parameterized relational queries (`p.<name>`), composable read-only view inputs (reusing parent cuts with 0 extra subscribes), shared local refinements, owner-scoped bound refinements, and isolated per-mount reactive `params`.
- **Schema Queries, Composed Commands, Field Tracking, Route Contracts & Drizzle Structural Derivation (`@doeixd/uivm/client`, `/drizzle`, `/router`, `/testing`):**
  - Added `db.relations`, lazy `db.q`, pure-server `relCount()` aggregates, `db.projection`, `mask()`, `createCursorWindow`, composed commands (`defineCommands`, `client.a`, `.withActions`/`.with`), fine-grained `client.pending` / `client.submissions` `SubmissionTracker`, staged route contracts (`route`, `routeFragment`, `routeView`, `defineContractRouter`), and `createMultiClientTestApp`.
  - Added `fromDrizzle(schema).configure(...)`, `collectionFromDrizzle`, `defineResource`, `createForm`, `createFilters`, `defineModelGrid`/`toTanStackColumns`, and `compileDrizzleArtifacts`.
- **Ordinary HTML Props-Object `h`, Control Flow & AsyncView (`@doeixd/uivm/dom`):**
  - Added typed per-element props objects & variadic children across `h.*` (100% backwards-compatible with descriptor arrays), `WritableField` `.field()`, `h.for`, `h.repeat`, keyed `h.show`, `h.switch`/`h.match`, `h.matchTag`, `row()` lens, `h.formFor`/`h.field`/`h.submit`/`h.filterBar`/`defineControls`, and `createAsyncView` (`<Loading>`/`<Errored>` bridge).

### Changed
- Modernized all workspace examples (`examples/fullstack-vite-plus`, `examples/solid-router-starter`, `examples/browser-demo`, `examples/todo-app`, `examples/sqlite-drizzle`, `examples/sse-server`), root & package READMEs, docs, and `skills/uivm/*` guides to showcase v0.4.0 idioms.

## [0.3.3] - 2026-12-29

Redesigned `@doeixd/uivm/devtools` overlay with live data inspection, Tailwind `zinc` dark/light themes, movable launcher/drawer, and lower runtime overhead.

### Added
- **Live Data Inspection in `client.inspect()` (`packages/planner/src/client.ts`, `derived.ts`):**
  - Exposed lazy enumerable `sampleRows` getters on `activeCuts` and `localTableDetails` (capped at 25 rows, summarizing nested streams as `[N nested]` and stripping internal `"singleton"` keys) plus lazy `sample` getters and state-singleton dependency tracking on `derivedViews`.
- **Redesigned DevTools Overlay (`@doeixd/uivm/devtools`):**
  - Clean zero-dependency Tailwind `zinc` UI with **Dark & Light theme toggle** (`theme?: "dark" | "light" | "system"`, header toggle, `dt.setTheme()` / `dt.getTheme()`, persisted in `localStorage`) and restrained `emerald` / `amber` / `red` status indicators.
  - **Movable launcher & drawer:** Pointer-draggable launcher (with centered SVG grab handle) and drawer header with viewport clamping, drag-vs-click disambiguation, and `localStorage` position persistence.
  - **Expandable live inspectors & ergonomics:** Searchable **Views** tab with active params and expandable query-split stats + live JSON (`Copy`), **State** tab with inline singleton key-value previews and expandable JSON, filterable/clearable **Activity** tab (`All` / `Writes` / `Views` / `Errors`) with expandable event payloads, width toggle (`⤢`), and `Escape` to close.

### Changed
- **DevTools Runtime Performance & Bundle Size (`packages/dom/src/devtools.ts`):**
  - Removed dependency on `@doeixd/uivm-dom`'s main bundle, cutting `@doeixd/uivm/devtools` from `11.22 KB gz` to **`8.89 KB gz`**.
  - Added tab-scoped fingerprinting (skipping lazy `sampleRows` getters on collapsed cards and hidden tabs), `O(batch)` incremental Activity row prepending, `DocumentFragment` batching, visibility-aware background sync, and zero layout reads during pointer drags.

## [0.3.2] - 2026-12-28

Bug-fix & formal-verification hardening release (adds 5 new `tla-ts` formal models under `specs/` and expands the test suite to 232 passing tests).

### Fixed
- **Bidirectional Router & `queryTables` URL Sync (`packages/planner/src/router.ts`, `url.ts`):**
  - Programmatic `routerLink` / `router.navigate` transitions now call `qs.syncFromUrl(next.url)` so `queryTables` singletons (such as filter bars) update immediately without waiting for `popstate`.
  - Writing to a `queryTables` singleton notifies the router via `onUrlChange` so `router.current().url` and `router.query()` never drift stale (preventing false `sameTarget` skips on subsequent navigations).
  - Rejected `beforeEnter` guards and `block()` handlers restore both the browser URL and `queryTables` singletons whenever `adapter.getUrl() !== currentMatch.url` (including when a programmatic `navigate()` supersedes a pending `popstate`), and `syncQueryTableUrl()` ignores pathname mismatches so a query write during a pending `popstate` guard cannot bypass `beforeEnter` (`specs/RouterQuerySync.tla.ts`).
- **Optimistic Concurrency Causal Chaining (`packages/planner/src/client.ts`, `server.ts`, `transport.ts`):**
  - Rapid sequential optimistic patches by the same client on a `versionColumn` row now chain via `pendingVersionChain` (`baseVersion` + `baseClientSeq`) verified against server `lastRowWriter`, eliminating self-conflicts while guaranteeing concurrent external writes are never silently overwritten (`specs/OptimisticConcurrency.tla.ts`).
- **SSE Reconnect Gap Protection (`packages/planner/src/transport.ts`):**
  - `createSseTransportHandler` now emits `@resync` whenever `maxHistoryFrames === 0` or `frameHistory` has a gap past `resumeWatermark` instead of silently dropping missed frames (`specs/SseResync.tla.ts`).
- **`<select>` Initial Value Selection in Real Browsers (`packages/dom/src/index.ts`):**
  - `buildElement` now appends children before applying attributes so initial `h.Value(...)`, `h.bindSelect(...)`, and `draft.select(...)` select the intended `<option>` (and `h.Ref` callbacks see populated children).
- **Synchronous Draft Reset & `routerLink` Scroll Option (`packages/dom/src/ux.ts`, `router.ts`):**
  - `draft.submit` / `draft.insert` flush synchronously after applying `meta.reset` so bound DOM inputs clear immediately.
  - Added `scroll?: boolean` to `RouterLinkOptions` (used with `history: "replace"` on filter tabs in `examples/fullstack-vite-plus`).

## [0.3.1] - 2026-12-28

### Added
- **External TanStack DB Collection Seams (`@doeixd/uivm/client`, `@doeixd/uivm/server`):**
  - **Client-side `fromCollection(name, collection, options?)` & `localTable(name, { collection })`:** Wrap any external TanStack DB `Collection` (`@tanstack/electric-db-collection`, `@tanstack/powersync-db-collection`, `@tanstack/query-db-collection`, TrailBase, PGlite, IndexedDB, or custom synced collections) as a client-side UIVM table that joins seamlessly with UIVM server cuts, `localSingleton` state, `defineDerivedView`, `client.localStream`, `defineSurface`, and SolidJS 2.0 `h.list` / `h.matchEntry`. UIVM never wipes or destroys user-owned external collections on `client.resetSession()` or `client.dispose()`.
  - **Server-side `createServer({ collections })`:** Use any live external TanStack DB `Collection` as a server table's backing store so external database changes (e.g. Postgres WAL via ElectricSQL) coalesce via microtask and flow automatically through multi-table joins, nested `include()`, Top-K, server-side `groupBy` aggregate pushdown, RLS `scope`, and SSR `dehydrateCut`, with echo suppression for bidirectional mutations and non-destructive `server.close()`.

## [0.3.0] - 2026-12-28

Major DX, production web primitives, and full-stack boilerplate-reduction release (adds 2 new subpaths — `@doeixd/uivm/vite` and `@doeixd/uivm/node` — bringing `@doeixd/uivm` to 14 tree-shakeable ESM subpaths and expanding the test suite from 109 to 224 passing tests).

### Added
- **Auto-Tracked Reactive Bridge & Local/Derived Ergonomics (`@doeixd/uivm/core`, `/client`, `/dom`):**
  - Auto-tracked reactive `LiveValue` / `LiveStream` reads across `h.*`, `effect()`, `mounted.loading()`, `mounted.hasMore()`, `client.status()`, `client.presence`, and `createUndoHistory` — eliminating manual `useValue` / `useStream` / `createSignal` / `untrack` ceremony.
  - Direct `localTable` streams (`client.localStream` / `client.db.x.stream`), unwrapped stream/view readers (`values()`, `value(key)`, `first()`), client-only `defineDerivedView` and scalar `defineDerivedValue`, and declarative `localTable` / `localSingleton` `persist` and `broadcast` traits.
  - Bounded FIFO & auto-expiring local tables (`localTable({ maxRows, ttlMs })`) with `.unref?.()` timers automatically cleaned up on delete, `resetSession()`, and `client.dispose()`.
- **Schema Defaults, Per-Field Rules & Progressive Forms (`@doeixd/uivm/client`, `/server`, `/dom`):**
  - Context-aware `table({ defaults, rules, defaultId, versionColumn })` applied consistently via `applyTableDefaults` across `client.tx.insert`/`upsert`/`batch`, `client.db.*.insert`, `draft.insert`/`submit`, `server.insert`, and `createFormHandler`.
  - First-class progressively enhanced `createFormHandler` (native `<form method="post">` `303 See Other` redirects + `Accept: application/json` negotiation, `safeRedirectUrl`, automatic `trim` / `emptyAsUndefined` fallback to `defaults(partial)`, per-request `{ session }`, and atomic `persistence.persist(...)` before broadcast).
  - `createDraft` (`draft.field`, `draft.select`, `draft.formAttrs` with autofill `form.elements` sync, `draft.isDirty()`, `draft.dirtyFields()`, `draft.setInitial()`, `draft.insert`/`submit`) and `createTxState` (`txState.field(...)` inline live-row editing, `txState.patch`/`insert`, and `conflict`/`resolveConflict` for `versionColumn` optimistic concurrency).
  - Typed non-CRUD RPC actions (`defineAction`, `implementAction`, `client.action`) with causal watermark ordering and `IvmOfflineError` protection for non-idempotent actions.
  - `client.resetSession()`, `autoDetectOnline`, and SSE `reconnectOnVisible`.
- **Single-Definition Nested Router, Guards, Head & Lazy Surfaces (`@doeixd/uivm/router`, `/dom`):**
  - `routerDef.withSurfaces(surfaces, overrides?)` strictly typed against `RouteIdOf<Routes>` with automatic `routerDef.views` recomputation and code-split `LazySurface` (`() => import(...)`) support pre-warmed on hover/prefetch.
  - Reactive `routerLink` `params` and `query` accessors (`() => Params` / `() => Query`), `routerOutlet`, `beforeEnter` guards (`redirect()`, `notFound()`, `notFoundSurface`), `routerDef.resolve()`, `router.block` / `blockNavigation`, `errorSurface` / `errorFallback`, `router.invalidateLoader()`, `transitionHoldMs`, and route `head`.
  - Parameterized views via `defineView({ params })` (`t.$params`) bound directly to router-owned `params` / `query` / `routeTable` / `defaultParams`.
- **Unified Full-Stack Server, Node Server, One-Call SSR, Browser Bootstrap & Vite Plugin:**
  - Optional `ServerConfig.transport` + `server.attachTransport(transport)`.
  - `createUivmHandler({ server, sse?, router?, forms?, ssr?, routes?, cors?, basePath? })` and zero-dependency structural `toNodeHandler` on `@doeixd/uivm/server` (100% Edge-safe).
  - One-call `createSsrRenderer({ db, router, renderApp, onClient?, markers?, globalKey? })` on `@doeixd/uivm/ssr` (`render`, `injectTemplate`, buffered & streamed `toResponse`, automatic 301/302/404 from `router.resolve()`, merged route + `useHead` `<head>` tags, XSS/`$&`-safe splicing) paired with `hydrateFromWindow` and `createBrowserClient` (with typed `ssrExtra`) on `@doeixd/uivm/client`.
  - New `@doeixd/uivm/vite` subpath (`uivmVitePlugin`) auto-configuring SolidJS 2.0 `"browser"` conditions, `resolve.dedupe`, dev middleware, and live SSR `transformIndexHtml`.
  - New `@doeixd/uivm/node` subpath (`startNodeServer`, `createStaticHandler`) for standalone Node production servers with path-traversal-safe static serving, shared `{ handler, ssr, getExtra }` SSR wiring, and graceful `SIGINT`/`SIGTERM` shutdown.
- **Zero-Boilerplate SQLite Persistence & Testing Utilities (`@doeixd/uivm/drizzle`, `/testing`):**
  - `createSqlitePersistence(db, bindings, { autoMigrate?, wal? })` for `node:sqlite`, `better-sqlite3`, and `bun:sqlite` with structural Drizzle `sqliteTable` introspection, `ensureTables()`, `seedIfEmpty()`, synchronous `loadInitial()`, `loadSubset()`, atomic `BEGIN IMMEDIATE` `persist(ops)`, boolean/JSON round-tripping, and strict SQL identifier whitelisting.
  - `@doeixd/uivm/testing` (`createTestApp`, `resolveTestSurface`) for deterministic end-to-end surface/route testing.
- **DOM Primitives & DevTools (`@doeixd/uivm/dom`, `/ssr`, `/devtools`):**
  - `h.show(when, render, fallback?)`, `h.list({ loading })`, `h.intersect`, `h.catchError`, accessible `h.dialog` (LIFO `Escape`, focus trap, focus restoration), `useHead` / `renderToHtmlWithHead` / `renderToHtmlStream({ onHead })`, debounced `h.bindInput`, and SSR-safe `bindHotkeys` (single combos + 2-key chords + auto `onCleanup`).
  - DevTools visibility for derived views, local tables, and `client.status()`.

### Changed
- Refactored `examples/fullstack-vite-plus` (eliminating >1,000 lines of server, router, SQLite, Vite, SSR, and client glue) and updated all workspace examples, `README.md`, and `skills/uivm/*` with zero `createSignal`/`useValue`/`useStream`/`untrack` usage.

## [0.2.0] - 2026-12-23

### Added
- **Incremental Reactive Parameter Relations (`packages/planner/src/plan.ts`, `server.ts`):** `updateParams()` now mutates reactive TanStack DB parameter relations in place (`0` query-graph rebuilds) instead of rebuilding and diffing replacement query graphs.
- **Shared Query Arrangement Registry (`packages/planner/src/server.ts`):** Identical live cuts (`view`, `params`, `limit`, `scopeKey`) share a single ref-counted server query graph and fan out deltas to all attached subscribers, with conservative RLS isolation by default and optional `ServerConfig.scopeKey` tenant-level sharing. Exposed `sharedArrangements` and `arrangementBuilds` on `server.stats()`.
- **Server-Side Aggregate Pushdown (`plan.serverAggregate`):** Pure-server `groupBy` / aggregate queries (`count`, `sum`, `avg`, `min`, `max`) execute incrementally on the server and transmit only aggregated group rows over the wire and in `dehydrateCut` SSR snapshots (99.88% wire reduction on 10,000-row dashboards).
- **TLA+ Protocol Verification & HTTP/SSE/DOM Integration Coverage:** Added `tla-ts` model-checked regression suites (`ParamInFlightFixed.tla`, `SharedArrangement.tla`, `ServerAggregate.tla`) and multi-client HTTP/SSE/DOM integration tests.

### Fixed
- **In-Flight Parameter & SSE Race Conditions (`packages/planner/src/client.ts`, `transport.ts`):** Converge shared rows mutated while `updateParams()` is in flight without prematurely clearing `waiting`, and harden SSE stream/control race handling.
- **CI & Full-Stack Template Compatibility (`examples/fullstack-vite-plus/vite.config.ts`, `.github/workflows/`):** Externalize `node:sqlite` in Vitest environments across Node 22/24, upgrade GitHub Actions workflows to Node 24 and `@v7` actions, and gracefully skip npm publish on tag release when `NPM_TOKEN` is unset.

## [0.1.0] - 2026-12-22

Initial public release of **@doeixd/uivm** (UI View Maintenance) and its modular packages (`@doeixd/uivm-core`, `@doeixd/uivm-planner`, `@doeixd/uivm-dom`).

### Highlights
- **Single-Graph Cut-Line Planner (`@doeixd/uivm/client`, `@doeixd/uivm/server`):**
  - Splits native `@tanstack/db` live queries across server-owned `table()` and browser-owned `localTable()` / `localSingleton()` tables.
  - Multiplexes root rows, multi-hop/chained side joins (`A → B → C`), and correlated nested `include()` projections over a single `DeltaFrame` stream with causal watermarks.
  - Semantics-preserving Top-K (`limit` / `offset`) pushdown, 1-to-many & multi-column `groupBy` collision-free result identity, and optional `wireProjection: "minimal"` column pruning.
  - True end-to-end `O(Δ)` client reconciliation via TanStack DB `subscribeChanges` and `result.keys()` (0 full-result scans; ~1.3 ms E2E on 10,000-row live views).
- **Epistemic State & Wire Protocol (`@doeixd/uivm/core`):**
  - Effect `AsyncResult<A, E>` rows (`Initial`, `Success` with `waiting`, `Failure` with `previousSuccess`), algebraic join/filter lifts, and BigInt/Error-safe `effect/Schema` wire codecs.
  - Typed `Schema.TaggedError` domain errors (`IvmAuthError`, `IvmValidationError`, `IvmNotFoundError`, `IvmConflictError`, `IvmOfflineError`, `IvmHydrationError`).
- **Fine-Grained SolidJS 2.0 DOM & HTML SSR (`@doeixd/uivm/dom`, `@doeixd/uivm/ssr`):**
  - Strictly typed, zero-JSX Foldkit-style `h` proxy API with column-granular `createProjection` row updates, `O(1)` in-place `h.keyedList` updates (`orderVersion`), and cascading owner disposal.
  - Zero-dependency server HTML SSR & Web `ReadableStream` rendering (`renderToHtml`, `renderToHtmlStream`) paired with atomic zero-flash `hydrate()`.
- **Routing, Composition & Production Ecosystem:**
  - `@doeixd/uivm/router` (nested persistent layouts, parallel `loader()`s, hover prefetch, `client.park()` live BFCache, scroll restore, SSR `dehydrate()`), `@doeixd/uivm/solid-router` (`@solidjs/router` 2.x bridge), and `defineUrlState` / `urlParam` typed URL sync.
  - Co-located `fragment` / `includeFragment` and upward-composed `defineSurface` / `mountSurface`.
  - Transports: in-memory, WebSocket, Web Standard SSE (`onAuthExpired`, `@resync`), `@doeixd/uivm/rpc` (`effect/rpc`), offline mutation queue + reconnect replay, and multi-tab `BroadcastChannel` sync.
  - `@doeixd/uivm/drizzle` (`tableFromDrizzle`, transactional `createDrizzlePersistence`, lazy `loadSubset` + idle eviction), Postgres/Redis multi-node `pubsub`, read-side RLS `scope`, incremental `mounted.loadMore(delta)`, ephemeral `client.presence(room)`, `createUndoHistory`, and `@doeixd/uivm/devtools`.
- **Verification & Templates:**
  - 109 unit, integration, TLA+ (`tla-ts`) protocol regression, and differential semantic-equivalence tests across all workspaces.
  - Full-stack **Pulse** template (`examples/fullstack-vite-plus`) with Vite+, Drizzle ORM, SQLite, SolidJS 2.0, HTML SSR, and bundled `agentskills.io` skill (`skills/uivm`).
