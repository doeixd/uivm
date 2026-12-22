# `@doeixd/uivm` + SolidJS 2.0 + `@solidjs/router` 2.x Starter

Minimal full-stack starter showing how to pair **`@doeixd/uivm/solid-router`** with **SolidJS 2.0 JSX** and **`@solidjs/router` 2.x**:

- `createSolidRouterBridge(() => getClient(), { routeTable, queryTables, globalViews, parkMs: 30_000 })`
- `bridge.route({ path, views, component, children })` preserving literal `Router.paths` types
- Automatic `intentPreload()` cut preloading with live-cut deduplication
- Reactive `bridge.sync({ location: useLocation(), params: useParams() })` in the root layout
- `bridge.useView(view)` inside Solid 2.0 JSX (`<For each={issues.rows()}>`) with live BFCache parking on unmount
- One-line SSR dehydration: `await bridge.dehydrate(server, Router, request.url)`

## Run the runnable Node verification demo

From the repo root:

```bash
npm run example:solid-router
```

## Files

- `src/shared.ts` — shared tables (`projects`, `issues`, `route`, `filters`), URL query codecs, and views
- `src/app.tsx` — SolidJS 2.0 JSX + `@solidjs/router` 2.x app wired with `createSolidRouterBridge`
- `src/server.ts` — Web Standard SSE + one-line SSR `bridge.dehydrate(server, Router, req.url)` handler
- `run.mjs` — zero-install runnable demo verifying `intentPreload`, reactive sync, `useView` + live BFCache, `loadMore`, presence, undo/redo, and SSR dehydration
