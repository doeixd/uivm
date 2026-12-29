# Pulse — Full-Stack `@doeixd/uivm` + Vite+ + Drizzle + SQLite + SolidJS 2.0 Template

A complete, nested-route Project & Issue Tracker template demonstrating a real full-stack `@doeixd/uivm` application backed by **Drizzle ORM**, **SQLite (`node:sqlite`)**, **Vite+ (`vp`)**, and **SolidJS 2.0**.

## Stack & Features Demonstrated

- **First-party Vite Plugin (`@doeixd/uivm/vite`)**: `uivmVitePlugin({ devServer: { entry: "/src/server/dev-entry.ts" } })` configures SolidJS 2.0 browser conditions, reactive graph dedupe, live SSE/SQLite API middleware, and live SSR `transformIndexHtml` in ~15 lines.
- **Zero-boilerplate Drizzle + SQLite (`@doeixd/uivm/drizzle`)**: real `sqliteTable` schema (`projects`, `issues`, `comments`) wired into `createSqlitePersistence(db, ..., { autoMigrate: true, wal: true })` with `seedIfEmpty(...)`, plus `tableFromDrizzle(..., { defaultId, defaults, rules })` for shared client + server defaults and validation.
- **Single-definition nested routing (`@doeixd/uivm/router`)**: declared once in `src/shared/routes.ts` and enriched with client surfaces via `pulseRouterDef.withSurfaces(...)`, driving unified `view(..., { params })` (`p.<name>`) cuts automatically:
  - `/` — **Workspace Overview** (live `groupBy` + `count` aggregates, Project cards with hover prefetch, Create Project modal via `h.dialog`).
  - `/projects/:projectId/issues` — **Project Issues** (nested inside persistent `ProjectLayout` with `Issues | Settings` tabs, URL-synced `filters`, inline create, atomic multi-table **`tx.batch`** creating an issue + welcome comment under 1 LSN, progressive HTML forms, and interactive RBAC `IvmAuthError` rollback via `h.matchError`).
  - `/projects/:projectId/issues/:issueId` — **Nested Issue Detail** (`h.matchOne` single-row view + co-located `IssueDetailFragment` + live editable fields + nested live Comments thread).
  - `/projects/:projectId/settings` — **Nested Project Settings** (live project editor + interactive **Offline Mode** toggle demonstrating `createOfflineTransport` FIFO replay + **Role** switcher).
- **Unified HTTP, Node Server & SSR (`@doeixd/uivm/server`, `@doeixd/uivm/node`, `@doeixd/uivm/ssr`)**: `createUivmHandler`, `startNodeServer`, `createSsrRenderer`, and one-call `createBrowserClient` (auto-wiring SSE, persistent offline queue, BroadcastChannel, SSR hydration, and router).
- **Local table lifecycle, native collections & DOM ergonomics**: bounded auto-expiring `toasts` (`maxRows: 3, ttlMs`), native TanStack DB `collectionOptions` (`pins`) joined with server `issues`, narrowed conditional `h.show`, co-located fragments (`fragment`, `includeFragment`, `.extend()`), dedicated compiler entry (`src/uivm.app.ts`), and `@doeixd/uivm/devtools` (`mountDevtools`).

---

## Quick Start

```bash
cd examples/fullstack-vite-plus
npm install
vp dev
```

Open **http://localhost:5179** — both the SolidJS 2.0 frontend and the live SQLite + SSE backend run together under `vp dev`.

### Scripts

```bash
vp dev          # Start full-stack dev server (frontend + live SQLite/SSE API + SSR hydration)
vp test run     # Run full-stack E2E & HTTP/SSE integration suites
vp check        # Run Vite+ unified lint + format + type checks
vp build        # Build production browser bundle to dist/
npm start       # Serve production dist/ + streaming SSR + live SQLite/SSE API on http://localhost:4173
```

---

## Project Layout

```text
├── vite.config.ts                  # uivmVitePlugin + Vite+ lint, fmt, and Vitest config
├── drizzle.config.ts               # Drizzle Kit SQLite config
├── index.html                      # HTML shell with <!--uivm-ssr-head-->, <!--uivm-ssr-->, <!--uivm-ssr-html-->
├── src/
│   ├── uivm.app.ts                 # Side-effect-free declaration entry for @doeixd/uivm/compiler & CLI
│   ├── db/
│   │   ├── schema.ts               # Drizzle sqliteTable definitions (projects, issues, comments)
│   │   └── sqlite.ts               # node:sqlite + createSqlitePersistence + seedIfEmpty
│   ├── shared/
│   │   ├── tables.ts               # tableFromDrizzle (defaults, rules) + localTable (maxRows, ttlMs) + native collectionOptions (`pins`) + createDb
│   │   ├── fragments.ts            # Co-located Fate-style fragments & includeFragment
│   │   ├── views.ts                # Shared unified `view()` ({ params }, derived views), `defineDerivedValue`, & `pinnedIssuesView`
│   │   ├── routes.ts               # Single-definition nested route tree + filtersUrl
│   │   └── actions.ts              # Typed RPC actions (demo.switchRole)
│   ├── server/
│   │   ├── runtime.ts              # createServer + createSsrRenderer + createUivmHandler
│   │   ├── dev-entry.ts            # Vite dev-server entry for uivmVitePlugin
│   │   └── prod.ts                 # Standalone Node HTTP server via startNodeServer (@doeixd/uivm/node)
│   └── client/
│       ├── router.ts               # pulseRouterDef.withSurfaces(...)
│       ├── services.ts             # IvmRouter<typeof pulseRoutes> + DI services
│       ├── EmptyState.ts           # Shared empty-state component
│       ├── icons.ts                # Inline SVG icon helpers
│       ├── surfaces/               # OverviewPage, ProjectLayout, IssuesPage, IssueDetailPage, SettingsPage
│       ├── App.ts                  # Persistent sidebar + routerOutlet + palette + toasts
│       ├── styles.css              # Dark/light Linear-inspired styling
│       └── main.ts                 # createBrowserClient + hydrate + dev-only mountDevtools
└── test/
    ├── fullstack.test.ts           # Full-stack end-to-end Vitest suite
    ├── integration.test.ts         # Live TCP HTTP + SSE + multi-tab BroadcastChannel suite
    ├── edge-cases-integration.test.ts # Edge-case full-stack regression suite
    └── issue2-integration.test.ts  # Compiler, Solid adapter, DevTools trace & HMR integration suite
```
