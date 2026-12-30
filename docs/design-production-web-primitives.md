# Design Document: Production Web App Primitives for `@doeixd/uivm`

> **Historical design document.** The examples, version numbers and constraints below describe the original design. For current behavior, use the [project README](../README.md), [agent skill](../skills/uivm/SKILL.md) and [public exports](../skills/uivm/references/api-reference.md).

> **Status:** Implemented (Phases 1–4 + Solid-Inspired Progressive Forms & Transitions Addendum)  
> **Scope:** `@doeixd/uivm-core`, `@doeixd/uivm-planner`, `@doeixd/uivm-dom`, `@doeixd/uivm/router`, `@doeixd/uivm/ssr`, `@doeixd/uivm/devtools`  
> **Baseline:** Commit `388196f` (auto-tracked reactive bridge, `client.status`, `defineDerivedView`, `defineDerivedValue`, `createDraft`, `effect()`, router-owned `params`, DevTools derived/status visibility)

---

## 1. Motivation & Design Principles

`@doeixd/uivm` now has a unified reactive model across server tables, local tables/singletons, client-derived views/values, `client.status`, and `router.params`. A complete full-stack app (`examples/fullstack-vite-plus`) runs with zero `createSignal` calls and zero manual reactivity bridges.

However, moving from an interactive demo to a **production SaaS application** surfaces a well-known set of web app requirements that are either missing or still require awkward boilerplate:

1. **Cold-start loading vs. empty states & pagination readiness** (`mounted.loading()`, `mounted.hasMore()`, `h.list({ loading })`)
2. **Fault isolation** (`h.catchError`, route-level error surfaces)
3. **Navigation lifecycle** (`beforeEnter` guards, typed redirects, explicit 404s, unsaved-changes blockers)
4. **Isomorphic document `<head>` management** (`<title>`, `<meta>`, `<link>` across SSR and SPA)
5. **Typed non-CRUD server actions** (`defineAction` for side-effectful domain commands with causal watermark ordering)
6. **Optimistic concurrency & conflict resolution** (`versionColumn`, structured `IvmConflictError` recovery)
7. **Closing the remaining reactivity & form seams** (auto-tracked `presence` & `undo`, `draft.isDirty()`, `h.bindInput` debounce, accessible `h.dialog` focus-trap, and declarative `param()` in `defineView`)
8. **Production lifecycle & testing hygiene** (`client.resetSession()` for login/logout/tenant switches, browser sleep/wake & network auto-recovery, `defaultId` / file upload pattern, and app-level `@doeixd/uivm/testing` helpers)

### Non-Negotiable Architectural Invariants

Every feature in this document MUST uphold four invariants:

| Invariant | Rule |
|---|---|
| **1. Cut-line honesty** | Never disguise a server round-trip as local state or silently multiply server cuts. New primitives must declare clearly whether they execute left (server) or right (client) of the cut line. |
| **2. Unified reactivity** | Every reactive primitive exposed to UI code MUST be a callable, auto-tracked `LiveValue<T>` or `LiveStream<A>` (compatible with `h.*` and `effect()`) with zero manual `.subscribe()` glue. |
| **3. Zero server bleed & tight bundles** | Browser subpaths (`client`, `dom`, `router`, `devtools`) MUST stay strictly server-free, maintain `"sideEffects": false`, and respect gzipped bundle budgets. |
| **4. SolidJS 2.0 safety** | No `[REACTIVE_WRITE_IN_OWNED_SCOPE]`, `[STRICT_READ_UNTRACKED]`, `[PRIMITIVE_IN_EFFECT_CALLBACK]`, or `[REACTIVITY_HALTED]`. All bridge writes flow through `scheduleBridgeWrite` + `{ ownedWrite: true }` and respect `unmountDepth` and `SSR_FLAG`. |

---

## 2. Epistemic List Lifecycle: `loading()`, `hasMore()`, & `h.list({ loading })`

### 2.1 Problem Statement
- **Cold-start empty flash:** When a client mounts a remote view that was *not* SSR-hydrated and *not* preloaded, `mounted.rows.keys()` is initially `[]` until the first server `DeltaFrame` lands. `h.list(mounted, { empty, render })` currently mounts `empty()` during that window, flashing *"No issues yet"* before rows pop in.
- **Ambiguous pagination:** `mounted.loadMore(delta)` expands a `.limit(K)` window incrementally, but `MountedView` does not expose whether more rows actually exist on the server. Apps must guess via `count() >= windowLimit()`, which gives a false positive whenever the total count is an exact multiple of `K`.

### 2.2 Proposed API

#### On `MountedView<Row>` & `MountedDerivedView<OutRow, BaseRow>`
```ts
export interface MountedView<RowType = unknown> {
  // Existing: rows, one, count, values(), value(key), first(), loadMore(delta), windowLimit()...

  /**
   * True only before the first confirmed frame has arrived for a remote cut
   * (false immediately for local-only views, SSR-hydrated cuts, or adopted preloads).
   * Note: stays `false` during subsequent param switches — those mark existing rows `waiting: true`.
   */
  readonly loading: LiveValue<boolean>;

  /**
   * True when the view uses `.limit(K)` AND the server has at least 1 additional row
   * beyond the current visible window `windowLimit()`. Always `false` for un-limited views.
   */
  readonly hasMore: LiveValue<boolean>;
}
```

#### On `h.list` / `h.keyedList` (`KeyedListOptions`)
```ts
export interface KeyedListOptions<A, E = unknown> {
  readonly tag?: keyof HtmlTagBuilders;
  readonly attrs?: AttrsInput;
  /** Rendered when the source view is in its initial cold-load (`loading() === true` and 0 keys). */
  readonly loading?: () => DomChild;
  /** Rendered when 0 keys are present AND the view is not in initial cold-load. */
  readonly empty?: () => DomChild;
  readonly render: (entry: Accessor<Entry<A, E>>, key: string) => Node;
}
```

#### Optional Infinite Scroll Sentinel Helper (`@doeixd/uivm/dom`)
```ts
/**
 * Attaches an `IntersectionObserver` to an element (auto-disconnected on `onCleanup`,
 * no-op during SSR or environments without `IntersectionObserver`).
 */
h.intersect(onVisible: () => void, options?: IntersectionObserverInit): AttrDescriptor
```
Usage:
```ts
h.list(req.views.issues, {
  tag: "ul",
  loading: () => IssueListSkeleton(6),
  empty: () => EmptyState({ title: "No issues yet" }),
  render: (entry, id) => IssueRow(entry, id),
}),
h.when(
  () => req.views.issues.hasMore(),
  () =>
    h.div([h.intersect(() => req.views.issues.loadMore(25), { rootMargin: "200px" })], [
      "Loading more…",
    ]),
)
```

### 2.3 Protocol & Runtime Mechanics

1. **Tracking `loading`:**
   - Local-only views (`!this.remote`): `initialLoading = false`.
   - Hydrated cuts (when `seedFromHydration` seeded rows for this cut's root table at a watermark `>= 0n` matching the snapshot): `initialLoading = false`.
   - Cold remote cuts: `initialLoading = true` until `handleFrame(frame)` processes the first frame for the current `paramEpoch` (even if `frame.deltas.length === 0` — an empty confirmed frame proves the result set is genuinely empty!).
   - On `DerivedView`: `loading` delegates to `parent.loading` (or `true` if `parent.loading()` or any `with` view's `loading()` is `true`).
   - On `h.list(source, opts)`: `resolveStream` checks if `source` (a `MountedView`) exposes a `loading` `LiveValue`. If `opts.loading` is provided, `KeyedListMount` branches: `keys.length === 0 && isLoading ? loading() : keys.length === 0 ? empty() : rows`.

2. **Tracking `hasMore` (Zero-Overhead vs. Exact):**
   - **How overscan already helps:** Today, when `.limit(K)` is planned on the server, the server subscribes to `K + overscan` rows (`overscan >= 1` when `limit` is set). If the server currently holds `> K` rows for the cut, we *know* more rows exist.
   - **Edge case:** If a user sets `overscan: 0` or a client-side `where` filters rows locally, relying purely on `rootMirror.size > currentLimit` can under-report or over-report.
   - **Recommended design:** Add an optional `hasMore?: boolean` field to `DeltaFrameSchema` (backwards-compatible `Schema.optionalKey(Schema.Boolean)`). When the server cut has a `limit`, the server evaluates `totalMatched > limit` (using a `limit + 1` probe in its live query when `overscan === 0`) and includes `hasMore` on the frame. On the client, `MountRuntime` uses `frame.hasMore` when present and falls back to `rootMirror.size > currentLimit` when omitted (preserving compatibility with older servers).

### 2.4 Design Considerations & Pitfalls
- **Param switches must NOT flip `loading` back to `true`:** Per UIVM's epistemic model, switching `projectId: "p1" -> "p2"` keeps `"p1"` rows visible with `waiting: true` until `"p2"` settles. Only an initial cold cut with 0 rows renders `loading()`.
- **Hydrated empty table scoping (avoid cross-navigation false negatives):** If SSR dehydrated a view whose real result was `[]` (0 rows) for `projectId: "p1"`, `hydrateClient` seeds `tables: { issues: [] }` at watermark `W`. `ClientRuntime.seedHydration` must record hydrated empty tables so initial mount on `"p1"` starts with `loading() === false` — **but** hydration seeds MUST be scoped to initial hydration (either keyed by hydrated `(viewName, canonicalParams)` or marked consumed/expired on the router's first client-side navigation) so navigating later to an unhydrated `"p2"` still reports `loading() === true` until `"p2"`'s first frame lands!
- **`hasMore()` on `DerivedView`:** When a `DerivedView` filters rows locally (e.g., `filteredIssuesView` over `projectIssuesView`), `derived.hasMore()` delegates to `parent.hasMore()` — signaling that the *parent server cut* still has unloaded rows available via `loadMore()`.

---

## 3. Fault Isolation: `h.catchError` & Route-Level Error Surfaces

### 3.1 Problem Statement
In SolidJS 2.0, an uncaught synchronous or reactive exception inside an effect or component halts the entire reactive graph (`[REACTIVITY_HALTED]`). Production apps need localized error boundaries around risky widgets, third-party embeds, and individual routes.

### 3.2 Proposed API

#### `h.catchError` (`@doeixd/uivm/dom`)
```ts
export interface ErrorBoundaryContext {
  readonly error: unknown;
  /** Re-mounts the protected subtree cleanly from scratch. */
  readonly reset: () => void;
}

h.catchError(
  children: () => DomChild,
  fallback: (ctx: ErrorBoundaryContext) => DomChild,
): Node
```
Usage:
```ts
h.catchError(
  () => ExpensiveChartWidget(req.views.metrics),
  ({ error, reset }) =>
    h.div([h.Class("error-card"), h.Role("alert")], [
      h.p([], [`Chart failed: ${error instanceof Error ? error.message : String(error)}`]),
      h.button([h.Type("button"), h.OnClick(reset)], ["Retry"]),
    ]),
)
```

#### Route-Level `errorSurface` (`@doeixd/uivm/router`)
```ts
defineRoute({
  id: "issueDetail",
  path: "issues/:issueId",
  surface: IssueDetailPage,
  errorSurface: RouteErrorSurface, // receives props: { error, reset, params, routeId }
})
```
If a route doesn't specify `errorSurface`, errors bubble up to the nearest ancestor layout's `errorSurface`, or to `routerOutlet(router, { errorFallback })`.

### 3.3 Implementation Mechanics & Trade-Offs
- **Verified SolidJS 2.0 integration:** In `solid-js@2.0.x`, error boundaries are exposed via `Errored` (backed by internal `createErrorBoundary(() => props.children, (err, reset) => ...)` where `err` is an `Accessor<unknown>` and `reset` is a retry action) and `createEffect(compute, { effect, error })`. `h.catchError(children, fallback)` can delegate directly to `Errored` with a lazy `get children()` descriptor:
  ```ts
  Errored({
    get children() {
      return children();
    },
    fallback: (err, reset) => fallback({ error: err(), reset }),
  })
  ```
  Mounted into a DOM anchor/fragment slot, this ensures:
  1. Synchronous throws inside `children()` are caught immediately.
  2. Reactive throws inside nested `createEffect` / `createMemo` / `h.matchEntry` trigger the boundary instead of emitting `[REACTIVITY_HALTED]`, dispose the broken child owner tree cleanly (freeing any `h.list` / `effect()` inside it), and swap in `fallback({ error, reset })`.
  3. Invoking `reset()` disposes the fallback and re-mounts `children()` cleanly.
- **SSR behavior:** During `SSR_FLAG`, `h.catchError` catches synchronous throws from `children()` and renders `fallback({ error, reset: () => {} })` into the HTML string rather than aborting the whole page render.
- **BFCache safety:** If a mounted route layer trips its error boundary, `mountRouterOutlet` marks that layer `failed = true` and MUST pass `parkMs: 0` when unmounting it so a crashed surface is never cached in BFCache.

---

## 4. Router Lifecycle: Guards, Redirects, Explicit 404s, & Unsaved-Changes Blockers

### 4.1 Problem Statement
Real apps need to:
- Redirect unauthenticated users (`/settings` -> `/login?next=/settings`) on **both** SSR (HTTP 302) and client navigation without flashing protected UI.
- Return a real HTTP **404** (and render a dedicated 404 page) for unknown routes instead of silently falling back to `/`.
- Prevent accidental data loss when a user clicks a sidebar link or hits Back while a `createDraft` form has unsaved edits.

### 4.2 Proposed API

#### Sentinel Helpers (`@doeixd/uivm/router`)
```ts
export interface RouteRedirect {
  readonly __ivmRedirect: true;
  readonly to: string;
  readonly status: 301 | 302 | 303 | 307 | 308;
  readonly replace?: boolean;
}

export interface RouteNotFound {
  readonly __ivmNotFound: true;
  readonly status: 404;
  readonly message?: string;
}

export function redirect(
  to: string,
  options?: { readonly status?: 301 | 302 | 303 | 307 | 308; readonly replace?: boolean },
): RouteRedirect;

export function notFound(message?: string): RouteNotFound;
```

#### Route Guards & Not-Found Surface
```ts
export interface RouteGuardContext<TParams, TQuery> {
  readonly params: TParams;
  readonly query: TQuery;
  readonly url: string;
  readonly pathname: string;
  readonly session?: unknown;
  readonly client?: IvmClient;
  readonly signal: AbortSignal;
}

export interface RouteDef<...> {
  // Existing fields...
  /**
   * Runs top-down (parent layouts -> leaf) BEFORE committing the route or mounting surfaces.
   * Return `void | true` to allow, `false` to abort, `redirect(...)` to redirect, or `notFound()` for 404.
   */
  readonly beforeEnter?: (
    ctx: RouteGuardContext<...>,
  ) => void | boolean | RouteRedirect | RouteNotFound | Promise<void | boolean | RouteRedirect | RouteNotFound>;
}

export interface RouterConfig<...> {
  // Existing fields...
  /** Explicit 404 surface (when set, unmatched URLs produce a 404 match instead of silently falling back). */
  readonly notFoundSurface?: Surface<any, any, any>;
}
```

#### Unsaved-Changes Navigation Blocker (`IvmRouter`)
```ts
export interface NavigationBlockerContext {
  readonly from: RouteMatch<any>;
  readonly to: RouteMatch<any>;
  readonly action: "push" | "replace" | "pop";
}

export interface IvmRouter<Routes> {
  // Existing methods...
  /**
   * Blocks navigation while `shouldBlock(ctx)` returns `true` (or resolves to `true`).
   * Automatically hooks `window.beforeunload` while active. Returns an unregister function
   * (auto-registered with `onCleanup` when used via `useNavigationBlocker` in `@doeixd/uivm/router`).
   */
  block(
    guard: (ctx: NavigationBlockerContext) => boolean | Promise<boolean>,
  ): () => void;
}
```
And a DOM convenience hook in `@doeixd/uivm/router`:
```ts
// Auto-disposes on surface unmount!
blockNavigation(router, () => draft.isDirty(), {
  confirm: ({ to }) => window.confirm(`Discard unsaved changes and leave for ${to.pathname}?`),
});
```

#### Isomorphic SSR Resolution (`routerDef.resolve`)
```ts
const resolved = await routerDef.resolve(server, req.url, { session });
if (resolved.kind === "redirect") {
  return Response.redirect(resolved.location, resolved.status);
}
// resolved.status is 200 or 404; resolved.snapshot is ready for hydrateClient()!
```

### 4.3 Edge Cases & Guardrails
- **Redirect loops:** Enforce a hard hop limit (`MAX_REDIRECTS = 8`) in both `commitUrl` and `routerDef.resolve`, throwing a descriptive error if exceeded.
- **Async guard cancellation (stale navigation race):** If navigation A starts an async `beforeEnter` and navigation B starts before A resolves, A's `AbortController` is aborted and its result is discarded cleanly (monotonic `navSeq` counter).
- **No flash of protected cuts:** `beforeEnter` runs *before* `syncRouteTable` and *before* `startChainLoadersInParallel`, so unauthenticated navigations never subscribe to protected server cuts.
- **Popstate + Blocker:** Browser `popstate` fires *after* the browser URL already changed. When a blocker cancels a `pop` navigation, the router restores the previous URL via `adapter.push(currentMatch.url)` (ignoring the re-entrant synthetic event) while keeping the current mounted DOM untouched.
- **Backwards compatibility:** Existing routers using `fallbackId` without `notFoundSurface` keep identical behavior.

---

## 5. Isomorphic Document Head (`<title>`, `<meta>`, `<link>`)

### 5.1 Problem Statement
Every public-facing or multi-page app needs `<title>` and `<meta>` tags synchronized on both SSR (for SEO, OpenGraph previews, browser tab titles before JS loads) and SPA transitions (including dynamic titles derived from live UIVM views like `ENG-104 · Fix race — Pulse`).

### 5.2 Proposed API

#### Declarative Static/Reactive `head` on `RouteDef` + `useHead` in `@doeixd/uivm/dom`
```ts
export interface HeadMetaTag {
  readonly name?: string;
  readonly property?: string;
  readonly httpEquiv?: string;
  readonly content: string;
}

export interface HeadLinkTag {
  readonly rel: string;
  readonly href: string;
  readonly type?: string;
}

export interface HeadDescriptor {
  readonly title?: string;
  readonly titleTemplate?: string; // e.g. "%s — Pulse" (inherited from parent layout!)
  readonly meta?: readonly HeadMetaTag[];
  readonly links?: readonly HeadLinkTag[];
}

// 1. Static/param-driven on a route (works in SSR without rendering DOM):
defineRoute({
  id: "project",
  path: "/projects/:projectId",
  head: ({ params }) => ({ titleTemplate: `%s · ${params.projectId} — Pulse` }),
  children: [...],
});

// 2. Dynamic / view-driven inside any Surface render (auto-tracked via effect() on client, collected during SSR!):
useHead(() => ({
  title: req.views.detail.first()?.title ?? "Issue",
  meta: [{ name: "description", content: req.views.detail.first()?.description ?? "" }],
}));
```

#### SSR Integration (`@doeixd/uivm/ssr`)
```ts
const { html, headHtml } = renderToHtmlWithHead(() => createPulseApp(...));
// `headHtml` contains strictly XSS-escaped `<title>...</title><meta ...><link ...>`
// ready to splice into `<!--uivm-ssr-head-->`!
```
(`renderToHtml` remains unchanged for zero breaking changes; `renderToHtmlWithHead` and an optional `onHead` callback on `renderToHtmlStream` expose collected head tags.)

### 5.3 Implementation & Security Details
- **Deduplication & layering:** `head` descriptors merge in mount order (outer layout → inner page → nested `useHead`), deduplicating `<meta>` by `name ?? property ?? httpEquiv` and `<link>` by `${rel}:${href}`, and applying the nearest ancestor `titleTemplate` (`%s`).
- **Client reconciliation:** Managed `<meta>`/`<link>` nodes are tagged with `data-uivm-head="<key>"`. On owner disposal (route exit), owned tags are removed and the previous active descriptor (e.g., parent layout's title) is restored automatically.
- **Strict XSS escaping:** All values in `headHtml` pass through `escapeHtml` (for `<title>` text, also stripping `</title>` sequences) and `escapeAttr` (for every attribute), and `href` rejects `javascript:` / `data:` URLs for `<link rel="canonical">`.

---

## 6. Typed Non-CRUD Server Actions (`defineAction`)

### 6.1 Problem Statement
Relational IVM is ideal for CRUD and live projections, but real apps also need imperative domain operations:
- Authentication / role switching (e.g. `examples/fullstack-vite-plus` currently hand-rolls `fetch("/api/demo/role")`)
- Side-effectful workflows ("Send invite email", "Generate signed S3 upload URL", "Trigger Stripe checkout", "Run AI triage")
- Multi-step server operations that compute a return value (not a table row)

Today, apps fall back to untyped `fetch()`, losing UIVM's session context, Standard Schema validation, typed `IvmError`s, DevTools waterfall tracing, and `createTxState` tracking.

### 6.2 Proposed API

#### Shared Definition (`@doeixd/uivm/client` — zero server code!)
```ts
export interface ActionDef<Input, Output> {
  readonly __ivmAction: true;
  readonly name: string;
  readonly input?: TableSchemaInput<Input, any>;
  readonly output?: TableSchemaInput<Output, any>;
  /**
   * Offline policy: defaults to `false` (rejects immediately with `IvmOfflineError`
   * when offline to avoid duplicate side effects like double-charging or double-emailing).
   * Set `true` only for explicitly idempotent commands safe to queue and replay.
   */
  readonly idempotent?: boolean;
}

export const switchRoleAction = defineAction({
  name: "demo.switchRole",
  input: Schema.Struct({ role: Schema.Literals(["admin", "member"]) }),
  output: Schema.Struct({ role: Schema.Literals(["admin", "member"]) }),
});
```

#### Server Handler Registration (`@doeixd/uivm/server`)
```ts
const server = createServer({
  transport,
  tables: db,
  views: allViews,
  actions: [
    implementAction(switchRoleAction, {
      authorize: ({ session }) => Boolean(session),
      handler: async ({ input, server, session }) => {
        // Full access to server.insert/update/delete + session + external APIs
        return { role: input.role };
      },
    }),
  ],
});
```

#### Client Invocation (`@doeixd/uivm/client`)
```ts
// Returns `ActionResult<Output>` (Promise-like + `{ settled, value }` compatible with `createTxState().track(...)`!)
const result = await actionTx.track(client.action(switchRoleAction, { role: "member" }));
```
And in `defineSurface`:
```ts
defineSurface({
  actions: { switchRole: switchRoleAction },
  ...
}, (req) => {
  req.actions.switchRole({ role: "member" });
})
```

### 6.3 Wire Protocol & Architectural Choice

Two transport options exist:

| Option | Pros | Cons |
|---|---|---|
| **A. Multiplexed on `Transport`** (`{ type: "action", clientSeq, action, input }` → `@action` frame) | Zero new endpoints; reuses SSE/WS/RPC session & auth; automatic `client.status().pendingMutations` + DevTools event waterfall; works seamlessly in `createMemoryHarness` tests! | Not directly curl-able as a standalone REST URL unless exposed on SSE control POST. |
| **B. Separate HTTP POST `/api/uivm/action/:name`** | Standard HTTP status codes, multipart file uploads, CDN/proxy logs. | Duplicates auth/session middleware, doesn't work over pure WebSocket or `createInMemoryTransport`. |

**Decision:** Use **Option A (multiplexed `Transport`) as the primary execution path**, adding one `ClientMessage` variant:
```ts
| {
    readonly type: "action";
    readonly clientSeq: number;
    readonly clientId?: string;
    readonly action: string;
    readonly input: unknown;
  }
```
The server validates `input` via Standard Schema, runs `authorize`, executes `handler`, validates `output` (if provided), and replies with a single `@action` `DeltaFrame` carrying `ackClientSeq: clientSeq` and `AsyncResult.success(output)` or `AsyncResult.failure(Cause.fail(ivmError))`.

**Safety & Consistency Invariants:**
- **Causal watermark ordering (hard protocol invariant):** When an action `handler` mutates tables (e.g., `server.insert(members, ...)`), the server MUST flush and emit all resulting cut `DeltaFrame`s on the `Transport` **before** emitting the `@action` response frame (with `watermark: server.stats().lsn`). Because `Transport` delivery is FIFO, by the time `await client.action(...)` resolves on the client, every mounted view is guaranteed to already be at `watermark >= actionWatermark` — eliminating stale-read races after imperative commands!
- **Never auto-queue non-idempotent actions offline:** `createOfflineTransport` checks whether the `action` message is marked `idempotent: true`; if not and currently offline, it immediately rejects locally with `IvmOfflineError` instead of silently queuing a payment or email for hours later.
- **No action code in browser bundles:** `defineAction` lives in `@doeixd/uivm/client` (schema/metadata only); `implementAction` lives exclusively in `@doeixd/uivm/server`.

---

## 7. Optimistic Concurrency & Conflict Resolution (`versionColumn`)

### 7.1 Problem Statement
In collaborative apps and offline-first apps (`createOfflineTransport`), two users can edit the same row concurrently. Today, the second write silently overwrites the first (last-write-wins) unless every table manually encodes version checks inside `authorize`.

### 7.2 Proposed API

#### Table Opt-In (`@doeixd/uivm/client`)
```ts
export const issues = table<Issue>("issues", {
  key: "id",
  versionColumn: "version", // integer counter (auto-incremented on server) OR ISO timestamp/etag string
});
```

#### Wire & Client Mechanics
1. **Optional `baseVersion` on `mutate` / `BatchMutationOp`:**
   ```ts
   readonly baseVersion?: string | number;
   ```
   100% backwards-compatible (omitted for tables without `versionColumn`).
2. **Automatic client capture:** When `client.tx.update` / `client.tx.patch` / `client.tx.delete` targets a table with `versionColumn`, `ClientRuntime` automatically captures `baseVersion = currentConfirmedRow[versionColumn]` before applying the optimistic overlay (and `createOfflineTransport` persists that exact `baseVersion` in the offline queue!).
3. **Server atomic check:** Inside `server.ts`'s synchronous commit step (after `authorize` and `validate`, under the same single-LSN lock):
   - Compare `existingRow[versionColumn]` against `message.baseVersion`.
   - On mismatch: reject with `IvmConflictError`:
     ```ts
     new IvmConflictError({
       message: `Conflict on ${table}:${key} (expected version ${baseVersion}, found ${actualVersion})`,
       table,
       key,
       expectedVersion: baseVersion,
       actualVersion,
       // Included ONLY if `session` passes the table's RLS `scope` check for `existingRow`!
       currentRow: scopeAllows ? existingRow : undefined,
     })
     ```
   - On match (for numeric `versionColumn`): auto-increment `row[versionColumn] = Number(existingVersion) + 1` (or accept caller-provided string etag/timestamp when non-numeric) so clients don't have to manage counters manually.
4. **Client recovery helper on `TxState` (`@doeixd/uivm/dom`):**
   - Expose `txState.conflict: Accessor<ConflictDetails | undefined>` whenever a tracked mutation rejects with `IvmConflictError`.
   - Provide `resolveConflict("takeTheirs" | { merge: Partial<Row> })` which either clears the conflict (keeping the fresh server row already synced into the cut) or re-submits a patch against the new `actualVersion`!

### 7.3 Security Invariant (RLS)
`IvmConflictError.currentRow` MUST NEVER bypass row-level security. Before attaching `existingRow` to the conflict error, the server evaluates the table's `scope({ session })(existingRow)` predicate; if denied, `currentRow` is omitted.

---

## 8. Closing the Remaining Reactivity, Form, & Query Seams

These are small, high-leverage improvements that bring the remaining 10% of the API up to the exact same ergonomic bar as the rest of UIVM.

### 8.1 Auto-Tracked `client.presence(room)`
- Upgrade `PresenceRoomHandle<TData>` in `packages/planner/src/client.ts`:
  - Make `peers: LiveValue<ReadonlyMap<string, Readonly<TData>>>` callable and auto-tracked (`room.peers()`).
  - Add `count: LiveValue<number>` (`room.count()`).
  - Add `list(): readonly Readonly<TData>[]` (convenience array of peer values, auto-tracked).
  - Add `others(): readonly Readonly<TData>[]` (excludes self `peerId`, ideal for *"2 others viewing"* badges!).

### 8.2 Auto-Tracked `createUndoHistory(client)`
- Upgrade `UndoHistoryHandle` in `packages/planner/src/undo.ts`:
  - Turn `canUndo`, `canRedo`, `undoStack`, and `redoStack` into callable auto-tracked `LiveValue`s (`createLiveValue`).
  - Existing calls (`undo.canUndo()`) stay 100% source-compatible, while `h.Disabled(() => !undo.canUndo())` now updates reactively with zero manual `undo.subscribe(...)`!

### 8.3 `draft.isDirty()` & `draft.dirtyFields()`
- Add to `DraftHandle<State>` in `packages/dom/src/ux.ts`:
  - `isDirty(): boolean` — auto-tracked comparison of `singleton()` against `initialSnapshot` using shallow field equality (and `reset()` / successful `submit({ reset })` returns it to `false`).
  - `dirtyFields(): readonly (keyof State & string)[]` — returns keys whose current value differs from `initialSnapshot`.
  - `setInitial(next: State): void` — lets edit-existing-record forms rebase the clean baseline after a successful save!

### 8.4 Debounced `h.bindInput`
- Extend `h.bindInput(value, onChange, options?)` in `packages/dom/src/index.ts`:
  ```ts
  export interface BindInputOptions {
    readonly debounceMs?: number;
    /** Flush any pending debounced write immediately on blur (defaults to `true`). */
    readonly flushOnBlur?: boolean;
  }
  ```
- **UX detail:** Typing updates the DOM `<input>` instantaneously (zero cursor lag), while `onChange(val)` is debounced by `debounceMs` (avoiding per-keystroke server `updateParams` churn). Pending timers flush on `blur` (and cancel cleanly on `onCleanup`).

### 8.5 Accessible `h.dialog` / Focus Trap (`@doeixd/uivm/dom`)
- A tiny (~40-line) composable dialog primitive built on `h.portal`:
  ```ts
  h.dialog({
    open: () => modal().open,
    onClose: () => modal.set({ open: false }),
    target: document.body,
    initialFocus: () => nameInputEl,
    backdropClass: "modal-backdrop",
    content: () => h.form([h.Class("modal-card"), ...], [...]),
  })
  ```
- Automatically handles:
  - `role="dialog"` + `aria-modal="true"`
  - Escape key dismissal (scoped to topmost open dialog stack so nested dialogs close LIFO!)
  - Backdrop click dismissal
  - Tab / Shift+Tab focus trapping within focusable descendants
  - Restoring focus to `document.activeElement` when the dialog closes
  - SSR no-op when `open()` is false (and safe static markup if `open()` is true)

### 8.6 Declarative `param("projectId")` in `defineView` (Longer-Term Cleanup)
- **Current friction:** Shared views in `shared/views.ts` still declare a boilerplate `route` `localSingleton` solely so `defineView` can join `eq(i.projectId, r.projectId)` to split the cut line.
- **TanStack DB IR constraint:** A detached `PropRef` inside `.where(({ issues: i }) => eq(i.projectId, p.projectId))` will NOT make TanStack DB's live query subscribe to parameter changes unless the parameter singleton is actually joined as a collection in the query IR!
- **Clean compilation strategy (zero engine rewrite!):**
  Provide `params` on `defineView` and expose the auto-registered param singleton as `t.$params` (or auto-inject `innerJoin({ $params: ... })` inside a thin wrapper before invoking the user's query callback):
  ```ts
  export const projectIssuesView = defineView({
    name: "projectIssues",
    tables: { issues, comments },
    params: { projectId: param.string("p-core") },
    query: (q, t) =>
      q
        .from({ issues: t.issues })
        .innerJoin({ $params: t.$params }, ({ issues: i, $params: p }) =>
          eq(i.projectId, p.projectId),
        )
        .orderBy(({ issues: i }) => i.id)
        .limit(100),
  });
  ```
  Internally, `t.$params` binds to the router's owned `__uivm_route` local singleton (or a per-mount param override when passed to `client.mount(view, { params: { projectId: "p1" } })`) — reusing the **exact same `CutPlan.params` and reactive param-relation machinery** already proven by our TLA+ tests, with zero hacks to TanStack DB's IR!
- **Migration path:** 100% additive; existing `innerJoin({ route: t.route }, ...)` views continue to work identically.

---

## 9. Production Lifecycle, Resilience, & Testing Hygiene

### 9.1 Session Switch & Logout Hygiene (`client.resetSession`)
In multi-user or multi-workspace SaaS apps, logging out or switching tenants inside a live browser tab can leak sensitive data if caches aren't flushed atomically:
- Warm **BFCache cuts** (`client.park`) from User A could otherwise be adopted by User B.
- Hydrated snapshots and server mirror collections could retain stale rows.
- Persisted `localTable` / `localSingleton` entries (`persist: true`) could bleed across user accounts.

**Proposed API (`@doeixd/uivm/client`):**
```ts
client.resetSession(options?: {
  /** Also clear persisted/non-persisted local tables (or pass specific table names to preserve, e.g. `theme`). */
  readonly clearLocal?: boolean | { readonly keep?: readonly Table<any, "local">[] };
  /** Re-prefix future `persist: true` localStorage keys (e.g. `uivm:user_42:`). */
  readonly storagePrefix?: string;
}): void
```
Execution order:
1. Cancel & dispose **all** parked/preloaded BFCache cuts immediately (`preloads.clear()`).
2. Clear `hydratedTables` and reset `hydratedWatermark`.
3. Clear all server mirror collections and pending non-confirmed optimistic overlays on active mounts (flipping active cuts back to `loading: true` / `waiting: true`).
4. Optionally clear local tables (preserving allowlisted preferences like `theme`) and update `storagePrefix`.
5. Send `resync` / re-subscribe active cuts (or trigger `transport.reconnect()` when supported by SSE/WS) so the server re-evaluates RLS `scope({ session })` from scratch.

### 9.2 Browser Network & Sleep/Wake Auto-Recovery
Laptops waking from sleep and mobile browsers unfreezing background tabs frequently leave half-open SSE/WebSocket connections without firing an immediate socket `error` event.

- **`createOfflineTransport(base, { autoDetectOnline?: boolean })`:** In browser environments (`typeof window !== "undefined"`), default `autoDetectOnline: true` attaches `window.addEventListener("online" | "offline", ...)` (auto-cleaned on `close()`) so `client.status().online` and FIFO replay work automatically without manual wiring.
- **`createSseTransport({ reconnectOnVisible?: boolean, staleAfterMs?: number })`:** Listen to `document.addEventListener("visibilitychange", ...)` (auto-cleaned on `close()`). When a tab returns to `"visible"` after being hidden longer than `staleAfterMs` (default `15_000` ms) — or when `navigator.onLine` flips back to `true` — proactively send a lightweight `resync` / reconnect probe so stale cuts recover within one RTT instead of waiting for TCP keepalive timeouts.

### 9.3 Standardized Client-Generated IDs & File Upload Pattern
- **Client-generated IDs (`defaultId`):** Optimistic inserts require deterministic client-side primary keys. Add an optional `defaultId?: () => string` option on `table(...)` (or export a tiny zero-dependency `createId()` helper using `crypto.randomUUID()` with fallback) and document why client-generated UUIDs/ULIDs are strongly preferred over DB `SERIAL` autoincrement keys in local-first IVM.
- **File / binary uploads (blessed 2-step pattern):** Binary blobs should never travel through IVM `DeltaFrame`s. Document the canonical UIVM pattern:
  1. Call `defineAction` (`requestUploadUrlAction`) → server checks `authorize`, returns `{ uploadUrl, fileUrl }`.
  2. Upload bytes directly via `fetch(uploadUrl, { method: "PUT", body: file })`.
  3. Commit metadata atomically via `client.tx.patch(attachments, id, { url: fileUrl, status: "ready" })` so every subscribed client updates live.

### 9.4 App-Level Testing Helpers (`@doeixd/uivm/testing`)
Extend `@doeixd/uivm/testing` beyond low-level `createMemoryHarness` with high-level app test helpers:
```ts
const t = await mountTestSurface(IssuesPage, {
  db: pulseDb,
  views: allPulseViews,
  initialData: { projects: [...], issues: [...] },
  services: { router, feedback },
});
// Built-in deterministic helpers:
t.setOnline(false);
await t.flush();
t.unmount(); // automatically asserts activeCuts === 0 and activeKeyedListCount() === 0!
```

---

## 10. Explicit Non-Goals

To keep `@doeixd/uivm` focused, fast, and small, the following are **intentionally out of scope**:
- **A full UI component library:** Beyond accessible `h.dialog` (because modal portals + focus traps are universal and error-prone), avoid shipping comboboxes, datepickers, tooltips, or styling systems.
- **Out-of-order streaming SSR Suspense:** Because `routerDef.resolve()` / `dehydrate()` materializes a single confirmed snapshot on the server before rendering HTML, eager streaming (`renderToHtmlStream`) avoids hydration-mismatch races and client script injection complexity while keeping TTFB fast.
- **Custom server-generated temp-ID remapping:** Client-generated UUID/ULID primary keys eliminate an entire category of optimistic foreign-key rewrite bugs (e.g., inserting a parent issue + child comment in one `tx.batch`).

---

## 11. Bundle Size & Tree-Shaking Analysis

| Subpath | Current Gzip | Budget | Projected Impact (All Phases) | Notes |
|---|---|---|---|---|
| `@doeixd/uivm/core` | 1.66 KB | 10 KB | +0.15 KB (~1.81 KB) | Optional `hasMore`, `baseVersion`, `IvmConflictError` fields |
| `@doeixd/uivm/dom` | 8.83 KB | 15 KB | +1.10 KB (~9.93 KB) | `h.catchError` (via `Errored`), `h.list({ loading })`, `h.intersect`, `h.dialog`, `useHead`, `bindInput` debounce, `draft.isDirty` |
| `@doeixd/uivm/client` | 27.94 KB | 30 KB | +1.70 KB (~29.64 KB) | `loading`/`hasMore`, `defineAction`, `versionColumn`, `resetSession`, `autoDetectOnline`, auto-tracked `presence`/`undo`, `param()` |
| `@doeixd/uivm/router` | 5.90 KB | 10 KB | +1.20 KB (~7.10 KB) | `beforeEnter`, `redirect`, `notFound`, `block`, `head`, `errorSurface` |
| `@doeixd/uivm/ssr` | 8.34 KB | 10 KB | +0.45 KB (~8.79 KB) | `renderToHtmlWithHead`, `head` collector & escaping |
| `@doeixd/uivm/devtools` | 8.88 KB | 10 KB | +0.25 KB (~9.13 KB) | Action events & conflict traces |

> **Bundle watchpoint:** `@doeixd/uivm/client` is approaching its 30 KB gz barrel budget (~29.6 KB projected). To keep production apps lean, verify `"sideEffects": false` tree-shaking so apps that don't import `createUndoHistory`, `defineAction`, `createOfflineTransport`, or `defineSurface` pay 0 bytes for them — and add a tree-shaken "minimal client" budget (`table + defineView + createClient + h.list`) alongside the full-barrel check in `scripts/bundle-size.mjs`.

---

## 12. Phased Implementation Plan

> **Documentation & Skill Rule (every phase):** No phase is complete until `skills/uivm/SKILL.md`, the relevant `skills/uivm/references/*.md` files, and `README.md` (plus `CHANGELOG.md` on release) are updated in lockstep with the implemented APIs, signatures, and examples.

### Phase 1 — High-Impact Core UX & Reactivity Polish *(Lowest risk, biggest immediate payoff)*
1. `mounted.loading()`, `mounted.hasMore()`, `h.list({ loading })`, `h.intersect`, and scoped empty-table hydration in `seedHydration`.
2. `h.catchError` (via verified SolidJS 2.0 `Errored` + SSR try/catch) & `errorSurface` on `defineRoute` (with `parkMs: 0` on error).
3. Auto-tracked `client.presence(room)` (`peers`, `count`, `list`, `others`) and `createUndoHistory` (`canUndo`, `canRedo`, `undoStack`, `redoStack`).
4. `draft.isDirty()` / `draft.dirtyFields()` / `draft.setInitial()` and `h.bindInput(..., { debounceMs, flushOnBlur })`.
5. Update `skills/uivm/SKILL.md`, `skills/uivm/references/dom-and-devtools.md`, `skills/uivm/references/queries-fragments-surfaces.md`, `skills/uivm/references/transports-security-persistence.md`, and `README.md`.

### Phase 2 — Production Routing, Head, & Session Hygiene *(Essential for public/auth SaaS apps)*
6. `beforeEnter` guards, `redirect()`, `notFound()`, `notFoundSurface`, `routerDef.resolve(server, url, { session })`, and `router.block` / `blockNavigation`.
7. Declarative route `head`, `useHead`, and `renderToHtmlWithHead` in `@doeixd/uivm/ssr`.
8. `client.resetSession()` + browser `online`/`offline` & `visibilitychange` auto-recovery.
9. Accessible `h.dialog` primitive (focus trap, Escape stack, focus restoration).
10. Update `skills/uivm/SKILL.md`, `skills/uivm/references/routing-bfcache-url.md`, `skills/uivm/references/dom-and-devtools.md`, `skills/uivm/references/transports-security-persistence.md`, and `README.md`.

### Phase 3 — Domain Actions & Collaborative Conflict Safety
11. `defineAction` + `implementAction` + `client.action` (multiplexed `@action` wire protocol with causal watermark ordering, offline `IvmOfflineError` safety, `createTxState` integration, DevTools action events).
12. `versionColumn` optimistic concurrency + RLS-safe `IvmConflictError.currentRow` + `txState.conflict` / `resolveConflict`.
13. Update `skills/uivm/SKILL.md`, `skills/uivm/references/architecture-and-protocol.md`, `skills/uivm/references/transports-security-persistence.md`, `skills/uivm/references/dom-and-devtools.md`, and `README.md`.

### Phase 4 — Query Ergonomics & App Testing Polish
14. Declarative `param()` / `t.$params` in `defineView` + `defaultId` / `createId()` helper + file-upload cookbook.
15. App-level `@doeixd/uivm/testing` helpers (`mountTestSurface`, `createTestRouter`) + migrating `examples/fullstack-vite-plus` onto `defineAction`, `h.dialog`, `h.catchError`, `useHead`, and `h.list({ loading })`.
16. Final sync pass across `skills/uivm/SKILL.md`, all `skills/uivm/references/*.md`, `README.md`, package READMEs, and `CHANGELOG.md`.

---

## 13. Verification Criteria

Each phase MUST ship with:
- Unit + integration tests covering client reactivity, SSR parity, zero leaked cuts/owners (`activeCuts === 0`, `activeKeyedListCount() === 0`), and zero SolidJS 2.0 dev diagnostics (`[REACTIVE_WRITE_IN_OWNED_SCOPE]`, `[STRICT_READ_UNTRACKED]`, `[REACTIVITY_HALTED]`).
- Security & consistency tests for:
  - RLS isolation on `IvmConflictError.currentRow`
  - `client.resetSession()` BFCache eviction & local-table isolation across user switches
  - `authorize` gating, causal watermark ordering, and offline rejection of non-idempotent `defineAction`s
  - Strict XSS escaping in `renderToHtmlWithHead`
- Bundle size check (`npm run size`) passing all budgets (including a tree-shaken minimal client check) + `examples/fullstack-vite-plus` full check (`tsc --noEmit`, `npm test`, `npm run build`, `npm run lint`).
- **Skill & Docs parity check:** `skills/uivm/SKILL.md`, all affected `skills/uivm/references/*.md` files, and `README.md` reflect the new APIs, signatures, and pitfalls with zero stale examples.

---

## 14. Addendum: Solid-Inspired Progressive Forms, Loader Revalidation, & Held Transitions

1. **Progressively Enhanced Forms (`createFormHandler` + `draft.formAttrs`):**
   - `createFormHandler(server, { basePath?, getSession?, forms })` in `@doeixd/uivm/server` handles standard `POST` requests (`application/x-www-form-urlencoded`, `multipart/form-data`, `application/json`) against `Table` or `ActionImpl` targets using the exact same `authorize`, Standard Schema validation, and `server.insert` / action handler pipeline.
   - Responds with safe HTTP `303 See Other` PRG redirects (sanitized by `safeRedirectUrl` against open redirects and `javascript:`/`data:` URLs) for browser HTML submits, or typed JSON for `Accept: application/json`.
   - `draft.formAttrs(actionUrl, onSubmit)` in `@doeixd/uivm/dom` emits `[h.Method("post"), h.Action(actionUrl), h.Novalidate(true), h.OnSubmit(...)]` so forms work identically without JS and with instant optimistic UI when JS is loaded.
2. **Stale-While-Revalidate Loader Refresh (`router.invalidateLoader(routeId?)`):**
   - Transitions active matched `loader()` entries to `AsyncResult.waiting(prev)` (keeping previous data visible while re-fetching in parallel), evicts inactive cached entries, and returns a `Promise<void>` resolving when active reloads settle.
3. **Anti-Flash Held Transitions (`routerOutlet(router, { transitionHoldMs })`):**
   - Keeps the previous route's DOM mounted up to `transitionHoldMs` while cold cuts or loaders settle (setting `outlet.isTransitioning() === true`), commits synchronously in `0ms` for warm/BFCache hits, and cleanly disposes superseded navigations with `{ parkMs: 0 }`.
