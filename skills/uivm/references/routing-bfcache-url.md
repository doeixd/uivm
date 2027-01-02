# Routing, Live BFCache, Parallel Loaders & Typed URL State

## Choose an integration

- **Existing Solid Router app:** start with the bridge in section 4. Use its hooks for route parameters and intent preloading. `createSolidHooks` in the router-free adapter in v0.7.0 binds a client but does not synchronize a URL.
- **Built-in UIVM router:** define the route tree once. Declare independent view requirements up front to avoid waiting for child components. Attach browser surfaces separately from server data loading.
- **No router integration:** pass reactive parameters to `useView` or `client.mount`. Use URL state only for values that should survive navigation or sharing a link.

A parked subscription remains live. Bound its lifetime and count. Avoid retaining prior results across changes in user or permission scope. Test back navigation, rapid parameter changes and failed loads separately.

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

Zero-dependency strictly typed nested router with persistent layouts, parallel async `loader()`s, hover/intent prefetching, live BFCache (`client.park()`), scroll restoration, auto-tracked `router.current()` / `router.params()` / `router.query()` / `router.isActive()`, declarative `routerOutlet`, and one-line SSR `dehydrate()`:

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
- **Progressive transitions (`transition` policy, `outlet.transition()`, `createTransitionCoordinator`, `createManagedSkeleton`):**
  Configure layered transition timing on `routerOutlet(router, { transition })`, on individual routes (`defineRoute({ transition })` / `route(path).transition(...)`), or per-navigation overrides (precedence: `override > route > parent > outlet > legacy > default` via `resolveTransitionPolicy`):
  ```ts
  import { routerOutlet, createManagedSkeleton, createTransitionCoordinator } from "@doeixd/uivm/router";

  const outlet = routerOutlet(router, {
    services,
    transition: {
      holdMs: 120,              // retain previous eligible screen briefly while required cuts/loaders settle (0 = immediate swap)
      indicatorDelayMs: 150,    // show persistent shell pending indicator only after this delay
      minimumIndicatorMs: 250,  // decorative minimum visible duration (NEVER delays commit or foreground lease release!)
      minimumSkeletonMs: 200,   // opt-in minimum for actually displayed managed skeletons (bypasses immediately on error/redirect/404)
      waitFor: ["issues"],      // explicit presentation blockers (`[]` commits immediately; omitted waits for all entering required views)
      fallback: () => h.div("Loading route…"),
      indicator: () => h.div({ class: "top-progress" }),
    },
  });

  // Reactive TransitionSnapshot (`navigationId`, `from`, `to`, `phase`: "idle"|"holding"|"fallback"|"committed",
  // `indicatorVisible`, `pendingRequired`, `pendingDeferred`, `holdRemainingMs`, `policySource`):
  h.show(() => outlet.transition().indicatorVisible, () => h.span("Loading…"));
  // Passive DevTools Navigation lane records:
  outlet.getTransitionHistory();

  // Opt-in managed placeholder region (starts timer only on actual `show()`, never stacks, bypasses on error/redirect):
  const skel = createManagedSkeleton(200);
  // Framework-neutral coordinator for custom adapters/tests:
  const coordinator = createTransitionCoordinator({ maxHistory: 50 });
  ```
  (Legacy flat `transitionHoldMs` and `loadingFallback` remain supported as aliases for `transition.holdMs` and `transition.fallback`.)

### Live BFCache (`client.park()`)
- When a route surface unmounts in `mountRouterOutlet`, its cuts park via `client.park(mounted, { ttlMs: parkMs, maxParked })` BEFORE `routeTable` changes (`onBeforeCommit`) so parked cuts retain their original params and keep receiving live `DeltaFrame`s!
- Navigating Back/Forward adopts the warm, up-to-date parked cut in `< 1 ms` with `0` extra server subscribes.

---

### Warming a scoped list beyond the adjacent rows

For small datasets, install one optional sweep in the browser app shell alongside the usual `bindListDetail` binding. Use a complete, unpaginated index with a string primary key and one scope parameter. Its detail view must select by the same scope and primary key. Direct child includes are supported. The sweep infers the parameter names from both plans.

```ts
import { bindDetailSweep } from "@doeixd/uivm/warming";

const sweep = bindDetailSweep(client, siblingNavigation, {
  maxScopes: 3, maxRows: 400, batchSize: 24, settleMs: 1500, ttlMs: 30 * 60_000,
});
// Run on route or sidebar membership changes. Pass empty IDs outside detail.
effect(() => {
  const match = router.current();
  sweep.update(match.id === "issueDetail" ? match.params.projectId ?? "" : "",
    match.params.issueId ?? "", sidebarProjects.values().map(p => p.id));
});
onCleanup(() => sweep.dispose());
```

Keep the binding above the detail outlet and mount the active index on the page. Pass the new detail key to the existing binding on each step. Keep the active scope and ordered scope list stable to preserve in-flight batches and pass limits. Leaving detail or changing those scopes resets the pass. With `pipeline: 1` the sweep waits for pending neighbors. Higher values let it request disjoint keys concurrently. The sweep reads outward from the active row, then warms the remaining scopes in supplied order. Pass only authorized scope IDs. The limits apply to extra detail keys per pass and include the active project in the scope count. Index reads and nested records can be larger. Use scheduler byte limits and server authorization as well. An exact foreground subscription reconciles the selected thread even when a confirmed batch supplies its initial rows.

### Restoring data after a reload

Install the optional mirror before mounting any surfaces. Pick a small set of public, JSON-compatible views. Mirror data can include server columns used by the client query even when the UI hides those columns.

```ts
import { persistRouteData } from "@doeixd/uivm/router";

const cache = persistRouteData(browser.client, {
  key: `tracker:v2:${workspaceId}:${viewerId}`,
  storage: "session",
  views: ["projectIssues", "issueDetail"],
  includeWarm: true,
  restore: !browser.ssr,
  ttlMs: 120_000,
});

// When tearing down the app
cache.dispose();
```

- `"session"` uses sessionStorage. `"device"` uses localStorage. A custom synchronous `StorageLike` supplies `getItem`, `setItem`, and optionally `removeItem`. For asynchronous IndexedDB storage use the incremental adapter below.
- Use a versioned key per account, authorization scope and schema. Avoid sensitive data. The browser can edit stored previews. Live subscriptions still revalidate every mount. A matching preview can make `loading()` false while `coverage().freshness` is still `"warming"`.
- Writes coalesce for 750 ms by default and flush on pagehide. The default size limit is 524,288 characters. `cache.flush()` saves immediately. `cache.clear()` removes the snapshot and pending restores. Session resets and outgoing mutations or actions invalidate the stored snapshot. Dispose the adapter when changing identities and install a new one with the correct key.
- Only confirmed query data is eligible. Expanded lists restore their declared initial window. The live cache, offline mutation queue and local draft persistence each have separate lifetimes.

For larger views, install this binding before mounting and let the storage read run alongside the connection. A late preview can fill a pending view. Live data wins.

```ts
import { indexedDBRouteStorage, persistRouteDeltas } from "@doeixd/uivm/persistence";

const reload = persistRouteDeltas(browser.client, {
  adapter: indexedDBRouteStorage(),
  key: "tracker",
  scope: JSON.stringify([workspaceId, viewerId, permissions, tabId]),
  version: 2,
  views: ["projectIssues", "issueDetail"],
  maxBytes: 10 * 1024 * 1024,
  ttlMs: 86_400_000,
  restore: !browser.ssr,
});
```

Use a distinct namespace per writer. For JSON-compatible rows, `maxBytes` bounds serialized queries including metadata, excluding storage overhead. Oversized queries are skipped whole. On sign-out, await `reload.clear()` and call `reload.dispose()` before binding the new scope. Handle storage errors through `onError` and keep live reads available.

## 3. Unified Route Contracts (`route()`, `routeFragment()`, `defineContractRouter()`)

Declare shared route data requirements, staged DAG fragments, actions, local state, SSR gating modifiers, and optional browser surfaces in one composable contract (`@doeixd/uivm/router` & `@doeixd/uivm/client`):

```ts
import {
  route,
  routeFragment,
  routeView, // alias: viewReq
  defineContractRouter,
} from "@doeixd/uivm/router";

// Reusable staged fragment (supports DAG dependencies & abortable resolution):
const ProjectHeaderFragment = routeFragment(({ params }) => ({
  project: routeView(activeProjectView).withParams({ projectId: params.projectId }).required(),
}));

// Browser-free shared contract (safe on server, compiler, and Solid JSX via `useSurface` / `bridge.route`):
export const IssuesRoute = route("/projects/:projectId/issues")
  .use(ProjectHeaderFragment)
  .views(({ params }) => ({
    issues: routeView(projectIssuesView).withParams({ projectId: params.projectId }).eager().retain(30_000),
    activity: routeView(activityFeedView).defer(),       // streams after initial render
    settingsWarmup: routeView(settingsView).preloadOnly(), // warms on hover only; excluded from surface data
  }))
  .state({ filters })
  .actions({ complete: commands.issues.complete })
  .transition({ holdMs: 120, indicatorDelayMs: 150, waitFor: ["project", "issues"] })
  // Speculative background prefetches evaluated ONLY on the client after foreground guards pass
  // (excluded from SSR `dehydrate`, required views, and blocking loaders):
  .prefetch(({ params }) => [
    { view: nextPageView, params: { projectId: params.projectId }, priority: "background", strategy: "expand", chunkSize: 25 },
  ])
  .head(({ params }) => ({ title: `Issues · ${params.projectId}` }));

// Attach a DOM `h` surface immutably on the client (original contract stays browser-free):
export const IssuesPageContract = IssuesRoute.withSurface(({ views, state, actions }) =>
  renderIssues(views.issues, state.filters, actions.complete),
);

// Compile contracts directly into a standard UIVM RouterDefinition:
export const contractRouterDef = defineContractRouter({
  routes: [IssuesPageContract],
  queryTables: [filtersUrl],
}).routerDef;
```

- **View requirement modifiers (`routeView(v)`):**
  - Availability: `.required()` (gates SSR headers: empty → 404, denied → 403, error → 500) vs default optional.
  - Scheduling: `.eager()` (default), `.defer()`, `.preloadOnly()`, `.lazy()`.
  - Freshness & BFCache: `.live()` (default), `.static({ staleWhileRevalidate? })`, `.retain(ms)`.
  - Contradictory combinations (e.g. `.required().defer()`, `.required().preloadOnly()`, `.required().lazy()`, `.static().retain(ms)`) fail fast with `RouteContractError("CONTRADICTORY_MODIFIERS")`.
- **Direct execution & lowering:** `await IssuesRoute.resolve(server, url, { session })` (authoritative SSR), `await IssuesRoute.mount(client, urlOrParams)` (client mount), `IssuesRoute.toSurface()`, `IssuesRoute.toRouteDef()`, or pass directly to `useSurface(IssuesRoute)` (`@doeixd/uivm/solid`) and `bridge.route({ contract: IssuesRoute, component: IssuesPage })` (`@doeixd/uivm/solid-router`).

---

## 4. `@solidjs/router` 2.x Adapter (`@doeixd/uivm/solid-router`)

Zero hard dependency on `@solidjs/router`, designed for SolidJS 2.0 JSX + `@solidjs/router` 2.x (for router-free Solid 2 JSX apps, use `@doeixd/uivm/solid` — see [dom-and-devtools.md](dom-and-devtools.md)):

```tsx
import { createRouter, defineRoutes, intentPreload, useLocation, useParams } from "@solidjs/router";
import { createSolidRouterBridge, createContractRouteConfig } from "@doeixd/uivm/solid-router";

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
        // Lower a shared RouteContract + Solid JSX component directly (preserves literal path types & preload metadata!):
        bridge.route({ contract: IssuesRoute, component: Issues }),
        // Or attach views / surfaces directly:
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

// Inside JSX route components (delegates to `@doeixd/uivm/solid` incremental keyed store;
// reuse of compatible preloads and parked views with cleanup):
const issues = bridge.useView(projectIssuesView, {
  // parkMs?: 30_000, maxParked?: 12, params?: ..., keepPreviousData?: false
});
// Handle: { successKeys, allKeys, row(id), rows, entries, one, value, count,
//           ready, refreshing, waiting, error, retry(), mounted, stats(), dispose() }

// One-line SSR dehydration from `@solidjs/router`'s `Router.match(url)`:
const snap = await bridge.dehydrate(server, Router, request.url);
```
