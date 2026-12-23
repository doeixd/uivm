# Changelog

All notable changes to `@doeixd/uivm` are documented in this file.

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
