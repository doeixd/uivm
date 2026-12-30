# `@doeixd/uivm` + SolidJS 2.0 + `@solidjs/router` 2.x Starter

Source example showing how to pair **`@doeixd/uivm/solid-router`** (and router-free **`@doeixd/uivm/solid`**) with **SolidJS 2.0 JSX** and **`@solidjs/router` 2.x**:

- Declarative schema with `defineDb({ projects: server(), issues: server(), filters: singleton(...) })` — no manual `route` localSingleton join boilerplate
- Unified relational views with reactive `param.string(...)` parameters (`view("srStarterIssues", { from: { issues }, params: { projectId: param.string("p-core") }, query: (q, t, p) => ... })`)
- Browser-safe unified route contracts (`route("/projects/:projectId/issues").id(...).query(...).views(...)` + `defineContractRouter`) lowered via `bridge.route({ contract, component })` with zero duplicated paths or view lists while preserving literal `Router.paths` types
- Automatic `intentPreload()` cut preloading with live-cut deduplication and reactive `bridge.sync({ location: useLocation(), params: useParams() })`
- Incremental keyed Solid 2.0 list rendering with `list.successKeys()` + `list.row(id)` (editing one row updates only that row's cell without notifying siblings), plus `<Show when={list.ready()}>`, `list.refreshing()`, `list.error()`, and `list.retry()`
- One-line SSR dehydration: `await bridge.dehydrate(server, Router, request.url)`
- Router-free SolidJS 2.0 JSX alternative (`StandaloneIssuesWidget` using `UivmProvider` + `useView` from **`@doeixd/uivm/solid`**)

## Run the Node verification

This directory is part of the UIVM workspace. The script checks the integration in Node. It does not start a Vite server. Use the JSX files in an existing Solid 2 app with `@solidjs/router` 2.x.

From the repo root:

```bash
npm ci
npm run example:solid-router
```

## Files

- `src/shared.ts` — declarative `defineDb` schema, URL query codecs, parameterized `view()` definitions, and unified route contracts (`route`, `defineContractRouter`)
- `src/app.tsx` — SolidJS 2.0 JSX + `@solidjs/router` 2.x app using `bridge.route({ contract, component })` and incremental `successKeys()` + `row(id)`, plus a standalone router-free `@doeixd/uivm/solid` widget
- `run.mjs` — Node verification exercising contract routes, SSR dehydration, `intentPreload`, incremental `successKeys()` + `row(id)` isolation, `loadMore(2)`, `createUndoHistory` undo/redo, and router-free `UivmProvider` + `useView`
