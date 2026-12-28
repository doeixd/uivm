# Routing, Live BFCache, Parallel Loaders & Typed URL State

## 1. Typed URL <-> `localSingleton` Sync (`@doeixd/uivm/client`)

```ts
import { defineUrlState, syncUrlTable, urlParam, localSingleton } from "@doeixd/uivm/client";

const filters = localSingleton("filters", {
  status: "all" as "all" | "open" | "done",
  search: "",
});

export const filtersUrl = defineUrlState(filters, {
  query: {
    status: urlParam.enum(["all", "open", "done"] as const, "all"),
    search: urlParam.string("", { key: "q" }),
  },
  history: "replace",
});

// Bidirectional sync (supports browser History API or `createMemoryUrlAdapter("/initial")` in tests)
const sync = syncUrlTable(client, filtersUrl);
```
Built-in codecs: `urlParam.string`, `urlParam.number`, `urlParam.boolean`, `urlParam.enum`, `urlParam.array`, `urlParam.schema` (Standard Schema v1 / Effect Schema). Default values are elided from query strings automatically.

---

## 2. Built-in Nested Router (`@doeixd/uivm/router`)

Zero-dependency (`5.90 KB gz`) strictly typed nested router with persistent layouts, parallel async `loader()`s, hover/intent prefetching, live BFCache (`client.park()`), scroll restoration, auto-tracked `router.current()` / `router.params()` / `router.query()` / `router.isActive()`, declarative `routerOutlet`, and one-line SSR `dehydrate()`:

```ts
import { defineRoute, defineRouter, routerLink, routerOutlet } from "@doeixd/uivm/router";

const routerDef = defineRouter({
  routes: [
    defineRoute({ id: "overview", path: "/", surface: OverviewSurface }),
    defineRoute({
      id: "project",
      path: "/projects/:projectId",
      surface: ProjectLayout, // stays mounted across sibling child transitions!
      loader: async ({ params, signal }) => fetchProjectMeta(params.projectId, { signal }),
      children: [
        defineRoute({ id: "issues", path: "issues", surface: IssuesSurface }),
        defineRoute({
          id: "issueDetail",
          path: "issues/:issueId",
          surface: IssueDetailSurface,
          loader: async ({ params, signal }) => fetchActivity(params.issueId, { signal }),
        }),
      ],
    }),
  ] as const,
  routeTable: route,                              // optional: when omitted, defineRouter owns `routerDef.routeTable` automatically
  defaultParams: { projectId: "p-core" },         // merged into `router.params()` when absent from URL
  queryTables: [filtersUrl],
  globalViews: [allProjectsView],
  cache: { parkMs: 30_000, maxParked: 12, prefetchTtlMs: 8_000, restoreScroll: true },
});

// Deduplicated base ViewDefs unwrapped from all route surfaces (including DerivedView & DerivedValue):
const allViews = routerDef.views;

// Server SSR (1 line):
const snap = routerDef.dehydrate(server, req.url);

// Browser:
const router = routerDef.createClientRouter(client);
const outlet = routerOutlet(router, { services }); // returns `{ el, isTransitioning, match, dispose }` (auto-disposes on cleanup)

// Auto-tracked route state inside DOM closures or `effect()`:
router.params().projectId;
router.query();
router.isActive("issues");

// Compile-time checked <a href> with hover/focus intent prefetching, reactive params/query, & multi-ID active matching:
h.a(
  [
    ...routerLink(router, "issues", { projectId: "p1" }, undefined, {
      activeClass: "active",
      activeIds: ["issues", "issueDetail"],
    }),
  ],
  ["Issues"],
);

// Reactive `params` and/or `query` accessors (ideal inside persistent layouts or dynamic filters):
// Updates `href` and `activeClass` reactively in place without remounting the `<a>` element!
h.a(
  [
    ...routerLink(
      router,
      "issues",
      () => ({ projectId: router.params().projectId }),
      () => ({ status: req.state.filters().status }),
      { activeClass: "active", activeIds: ["issues", "issueDetail"] },
    ),
  ],
  ["Project Issues"],
);

// Parallel neighbor prefetching:
router.prefetchAll([
  router.href("issueDetail", { projectId: "p1", issueId: "i1" }),
  router.href("issueDetail", { projectId: "p1", issueId: "i3" }),
]);
```

### Single-Definition Router (`routerDef.withSurfaces(...)`) & Code-Split `LazySurface`

Define your route tree **once** in a shared module (paths, params, `views`, `beforeEnter` guards, `head`, `globalViews`) without importing browser-only DOM surfaces on the server, then attach UI surfaces on the client (or SSR entry) with `routerDef.withSurfaces(surfaces, overrides?)`:

```ts
// shared/routes.ts (imported by BOTH server and client)
import { defineRoute, defineRouter } from "@doeixd/uivm/router";

export const sharedRouterDef = defineRouter({
  routes: [
    defineRoute({ id: "overview", path: "/", views: [allProjectsView] }),
    defineRoute({
      id: "project",
      path: "/projects/:projectId",
      views: [activeProjectView],
      children: [
        defineRoute({ id: "issues", path: "issues", views: [projectIssuesView] }),
        defineRoute({ id: "settings", path: "settings" }),
      ],
    }),
  ] as const,
  defaultParams: { projectId: "p-core" },
  globalViews: [allProjectsView],
});

// client/router.ts (compile-time checked keys: `Partial<Record<RouteIdOf<Routes>, RouteSurfaceBinding>>`)
export const clientRouterDef = sharedRouterDef.withSurfaces(
  {
    overview: OverviewSurface,
    project: { surface: ProjectLayout, errorSurface: ProjectErrorSurface, loader: fetchProjectMeta },
    issues: IssuesSurface,
    // Code-split lazy surface (supports `Surface` or `{ default: Surface }` ESM modules):
    settings: () => import("./pages/SettingsPage.js"),
  },
  {
    // Optional `WithSurfacesOverrides`: queryTables, cache, notFoundSurface, basePath, defaultParams, globalViews, fallbackId
    queryTables: [filtersUrl],
    notFoundSurface: NotFoundSurface,
  },
);
```

- **Compile-time safety & zero mutation:** `surfaces` keys are strictly checked against `RouteIdOf<Routes>`. `withSurfaces` clones the route tree without mutating `sharedRouterDef`, preserves the owned `routeTable`, and **automatically recomputes `routerDef.views`** to include every attached eager surface's `requires.views` & `requires.values`.
- **RouteSurfaceBinding shapes:** Pass an eager `Surface`, a `LazySurface` factory (`() => Promise<Surface | { default: Surface }>`), or an object `{ surface?, errorSurface?, loader? }`.
- **Hover pre-warming & caching:** Hovering/focusing a `routerLink` (or calling `router.prefetch` / `router.prefetchUrl`) pre-warms entering `LazySurface` chunks in parallel with route views and loaders, and once a lazy chunk resolves, preloads its `requires.views` too. Resolved surfaces are cached globally via `WeakMap` (deduplicating concurrent calls and evicting rejections so retries re-run the import); subsequent visits hit the 0ms synchronous fast path.
- **`loadingFallback`, `transitionHoldMs` & `errorSurface`:**
  ```ts
  const outlet = routerOutlet(router, {
    services,
    transitionHoldMs: 120,                          // holds previous route briefly while cold views/loaders/lazy chunks settle
    loadingFallback: () => h.div(["Loading page…"]), // shown while a lazy surface loads (if not held or after hold expires)
    errorFallback: ({ error, reset }) => h.div([String(error), h.button([h.OnClick(reset)], ["Retry"])]),
  });
  ```
  If a `LazySurface` chunk fails to load (or throws during render), `mountRouterOutlet` routes the error through the nearest route `errorSurface` or `options.errorFallback`, disables BFCache parking (`parkMs: 0`) for the errored layer, and lets `reset()` retry the dynamic import cleanly.

### Route Guards, Redirects, 404s, Error Surfaces, Head & Unsaved-Changes Blockers
- **`beforeEnter(ctx)` on `defineRoute`:** Runs top-down (layouts → leaf) before mounting cuts/surfaces. Return `redirect("/login", { status: 302 })`, `notFound()`, `false` (abort), or `void`/`true` (allow); supports sync fast-path and async cancellation (`AbortSignal` + monotonic `navSeq`), with `MAX_REDIRECTS = 8` loop protection.
- **`notFoundSurface` on `defineRouter`:** Renders a dedicated 404 surface (and returns `{ kind: "notFound", status: 404 }` from `routerDef.resolve`) instead of falling back to `fallbackId`.
- **Isomorphic SSR resolution:** `await routerDef.resolve(server, req.url, { session })` runs `beforeEnter` guards, returns `{ kind: "redirect", status, location }`, `{ kind: "notFound", status: 404, match, snapshot, head }`, or `{ kind: "ok", status: 200, match, snapshot, head }`.
- **Unsaved-changes blocker:** `router.block(guard)` (or owner-auto-cleaned `blockNavigation(router, () => draft.isDirty(), { confirm })`) hooks `window.beforeunload` and restores URL on blocked `popstate` transitions.
- **Route fault isolation:** Declare `errorSurface` on any route (or `errorFallback` on `routerOutlet`) to wrap surfaces in `h.catchError` and disable BFCache parking (`parkMs: 0`) for errored layers.
- **Route `head`:** Declare static or param-driven `head: ({ params }) => ({ titleTemplate: "%s — Pulse" })` on `defineRoute`; merged across matched layers on `router.head()` and `routerDef.resolve()`.
- **Stale-while-revalidate loader refresh:** `await router.invalidateLoader(routeId?)` keeps active `loader()` data visible with `waiting: true` while re-fetching in parallel, and evicts inactive cached loaders.
- **Held navigation transitions:** Pass `transitionHoldMs: 120` to `routerOutlet(router, { transitionHoldMs: 120 })` to keep the previous route mounted briefly while cold cuts/loaders settle (0ms synchronous swap on warm/BFCache hits; auto-disposes superseded navigations cleanly).

### Live BFCache (`client.park()`)
- When a route surface unmounts in `mountRouterOutlet`, its cuts park via `client.park(mounted, { ttlMs: parkMs, maxParked })` BEFORE `routeTable` changes (`onBeforeCommit`) so parked cuts retain their original params and keep receiving live `DeltaFrame`s!
- Navigating Back/Forward adopts the warm, up-to-date parked cut in `< 1 ms` with `0` extra server subscribes.

---

## 3. `@solidjs/router` 2.x Adapter (`@doeixd/uivm/solid-router`)

Zero hard dependency on `@solidjs/router` (`1.25 KB gz`), designed for SolidJS 2.0 JSX + `@solidjs/router` 2.x:

```tsx
import { createRouter, defineRoutes, intentPreload, useLocation, useParams } from "@solidjs/router";
import { createSolidRouterBridge } from "@doeixd/uivm/solid-router";

export const bridge = createSolidRouterBridge(() => getClient(), {
  routeTable: route,
  queryTables: [filtersUrl],
  globalViews: [allProjectsView],
  parkMs: 30_000,
});

export const Router = createRouter({
  preloadLinks: intentPreload(),
  routes: defineRoutes([
    bridge.route({
      path: "/projects/:projectId",
      views: [activeProjectView],
      component: ProjectLayout,
      children: [
        bridge.route({ path: "/issues", views: [projectIssuesView], component: Issues }),
        bridge.route({ path: "/issues/:issueId", surface: DetailSurface, component: IssueDetail }),
      ],
    }),
  ]),
});

// Root layout:
<Router>
  {(props) => {
    bridge.sync({ location: useLocation(), params: useParams() });
    return <Shell>{props.children}</Shell>;
  }}
</Router>

// Inside JSX route components (0ms preload/BFCache adoption + auto-park on onCleanup):
const issues = bridge.useView(projectIssuesView); // { rows, entries, one, value, count, waiting, mounted }

// One-line SSR dehydration from `@solidjs/router`'s `Router.match(url)`:
const snap = await bridge.dehydrate(server, Router, request.url);
```
