# Pulse — Full-Stack `@doeixd/uivm` + Vite+ + Drizzle + SQLite + SolidJS 2.0 Template

A complete, nested-route Project & Issue Tracker template demonstrating a real full-stack `@doeixd/uivm` application backed by **Drizzle ORM**, **SQLite (`node:sqlite`)**, **Vite+ (`vp`)**, and **SolidJS 2.0**.

## Stack & Features Demonstrated

- **Vite+ (`vp`)** unified toolchain (`vp dev`, `vp build`, `vp check`, `vp test`, `vp lint`, `vp fmt`) with an integrated dev-server middleware plugin mounting the live SSE + SQLite backend + SSR hydration in a single command.
- **Drizzle ORM + SQLite (`node:sqlite`)**: real `sqliteTable` schema (`projects`, `issues`, `comments`) mapped into `@doeixd/uivm` via `tableFromDrizzle(...)`, with write-through persistence to `./data/pulse.db` surviving server restarts (zero native C++ build steps).
- **Nested multi-page routing** synced with `localSingleton("route")`:
  - `/` — **Workspace Overview** (live `groupBy` + `count` aggregates, Project cards with hover `preload`, Create Project modal via `h.portal`).
  - `/projects/:projectId/issues` — **Project Issues** (nested inside persistent Project Shell with `Issues | Settings` tabs, `localSingleton("filters")`, inline create, atomic multi-table **`tx.batch`** creating an issue + welcome comment under 1 LSN, and interactive RBAC `IvmAuthError` rollback via `h.matchError`).
  - `/projects/:projectId/issues/:issueId` — **Nested Issue Detail** (`h.matchOne` single-row view + co-located `IssueDetailFragment` + live editable fields + nested live Comments thread).
  - `/projects/:projectId/settings` — **Nested Project Settings** (live project editor + interactive **Offline Mode** toggle demonstrating `createOfflineTransport` FIFO replay + **Role** switcher).
- **Co-located Fragments & Surfaces:** `fragment`, `includeFragment`, `.extend()`, `defineSurface`, `service()`, and `mountSurface`.
- **Production resilience & DX:** Confirmed-only SSR hydration (`window.__UIVM_SSR__`), `createSseTransport` + `createSseTransportHandler`, `createOfflineTransport` (`localStorage` persistence), `attachBroadcastSync` (multi-tab local sync), and `@doeixd/uivm/devtools` (`mountDevtools`).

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
vp test run     # Run full-stack E2E suite (SQLite persistence across restart, nested routes, batch, offline, RBAC)
vp check        # Run Vite+ unified lint + format + type checks
vp build        # Build production browser bundle to dist/
npm start       # Serve production dist/ + SSR hydration + live SQLite/SSE API on http://localhost:4173
```

---

## Project Layout

```text
├── vite.config.ts                  # Unified Vite+ config (dev SSE/SQLite middleware, SSR injection, lint, fmt, test)
├── drizzle.config.ts               # Drizzle Kit SQLite config
├── index.html                      # HTML shell with <!--uivm-ssr--> confirmed snapshot placeholder
├── src/
│   ├── db/
│   │   ├── schema.ts               # Drizzle sqliteTable definitions (projects, issues, comments)
│   │   └── sqlite.ts               # node:sqlite repository + schema bootstrap + seed data
│   ├── shared/
│   │   ├── tables.ts               # tableFromDrizzle + localSingleton (route, filters) + createDb
│   │   ├── fragments.ts            # Co-located Fate-style fragments & includeFragment
│   │   └── views.ts                # Shared defineView queries (list, detail, grouped aggregates)
│   ├── server/
│   │   ├── runtime.ts              # createServer + createSseTransportHandler + SQLite write-through + SSR
│   │   └── prod.ts                 # Standalone Node HTTP production server
│   └── client/
│       ├── router.ts               # History API <-> localSingleton("route") + RouterService/AppControlsService
│       ├── surfaces/               # OverviewPage, IssuesPage, IssueDetailPage, SettingsPage
│       ├── App.ts                  # Persistent sidebar + nested Project Shell + route outlet
│       ├── styles.css              # Dark Linear-inspired styling
│       └── main.ts                 # SSE + offline queue + BroadcastChannel + SSR hydrate + mountDevtools
└── test/
    └── fullstack.test.ts           # Full-stack end-to-end Vitest suite
```
