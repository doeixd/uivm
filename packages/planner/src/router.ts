/**
 * Type-safe nested router deeply integrated with `@doeixd/uivm`:
 * - Compile-time path param inference (`ExtractPathParams<"/projects/:projectId/issues/:issueId">`)
 * - Nested layout + leaf route chains (layouts stay mounted across sibling transitions!)
 * - Automatic `localSingleton` sync (route table + typed query param tables)
 * - Automatic route-aware prefetching derived directly from each Surface's `requires.views` & `view.plan.params`
 * - Live Back/Forward Cut Cache (`client.park()`) + per-entry scroll restoration
 * - One-line isomorphic SSR `router.dehydrate(server, url)`
 */
import { AsyncResult, Cause, Option, createLiveValue, type LiveValue } from "@doeixd/uivm-core";
import type {
  IvmClient,
  MountedView,
  PreloadHandle,
  PreloadOptions,
  Priority,
  ReactiveParamInput,
} from "./client.js";
import {
  unwrapDerivedValueViews,
  unwrapViewDefs,
  type AnyViewDef,
  type DerivedValueDef,
} from "./derived.js";
import { dehydrateCut, type ConfirmedSnapshot } from "./hydrate.js";
export { captureRouteData, restoreRouteData, persistRouteData, type RouteDataEntry, type RouteDataCacheOptions } from "./route-data.js";
import type { Params } from "./plan.js";
import {
  getSingletonMeta,
  getTableMeta,
  localSingleton,
  type LocalSingleton,
  type ViewDef,
} from "./query.js";
import type { IvmServer } from "./server.js";
import { isSurfaceDef, type Surface } from "./surface.js";
import {
  createBrowserUrlAdapter,
  syncUrlTable,
  type QueryCodecMap,
  type UrlAdapter,
  type UrlParamCodec,
  type UrlStateDef,
  type UrlTableSyncHandle,
} from "./url.js";

// ---------------------------------------------------------------------------
// Type-level path parameter & nested route tree inference
// ---------------------------------------------------------------------------

type ParamName<Seg extends string> = Seg extends `:${infer Name}` ? Name : never;

type PathParamNames<Path extends string> = Path extends `${infer Head}/${infer Tail}`
  ? ParamName<Head> | PathParamNames<Tail>
  : ParamName<Path>;

export type ExtractPathParams<Path extends string> = [PathParamNames<Path>] extends [never]
  ? Record<never, never>
  : { readonly [K in PathParamNames<Path>]: string };

type NormalizeJoin<Parent extends string, Child extends string> = Child extends "" | "/"
  ? Parent
  : Parent extends "/" | ""
    ? Child extends `/${string}`
      ? Child
      : `/${Child}`
    : Child extends `/${string}`
      ? `${Parent}${Child}`
      : `${Parent}/${Child}`;

export type QueryOutputOf<Q> = Q extends Record<string, UrlParamCodec<any> | undefined>
  ? {
      readonly [K in keyof Q]: Q[K] extends UrlParamCodec<infer V> ? V : never;
    }
  : Record<never, never>;

type CleanMerge<A, B> = {
  readonly [K in keyof A | keyof B]: K extends keyof B
    ? B[K]
    : K extends keyof A
      ? A[K]
      : never;
};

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
  opts?: {
    readonly status?: 301 | 302 | 303 | 307 | 308;
    readonly replace?: boolean;
  },
): RouteRedirect {
  return {
    __ivmRedirect: true,
    to,
    status: opts?.status ?? 302,
    ...(opts?.replace !== undefined ? { replace: opts.replace } : {}),
  };
}

export function notFound(message?: string): RouteNotFound {
  return {
    __ivmNotFound: true,
    status: 404,
    ...(message !== undefined ? { message } : {}),
  };
}

export function isRouteRedirect(v: unknown): v is RouteRedirect {
  return (
    typeof v === "object" &&
    v !== null &&
    (v as { __ivmRedirect?: unknown }).__ivmRedirect === true
  );
}

export function isRouteNotFound(v: unknown): v is RouteNotFound {
  return (
    typeof v === "object" &&
    v !== null &&
    (v as { __ivmNotFound?: unknown }).__ivmNotFound === true
  );
}

export interface RouteGuardContext<
  TParams = Readonly<Record<string, string>>,
  TQuery = Readonly<Record<string, unknown>>,
> {
  readonly params: TParams;
  readonly query: TQuery;
  readonly url: string;
  readonly pathname: string;
  readonly session?: unknown;
  readonly client?: IvmClient;
  readonly signal: AbortSignal;
}

export interface NavigationBlockerContext {
  readonly from: RouteMatch<any>;
  readonly to: RouteMatch<any>;
  readonly action: "push" | "replace" | "pop";
}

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
  readonly titleTemplate?: string;
  readonly meta?: readonly HeadMetaTag[];
  readonly links?: readonly HeadLinkTag[];
}

export type RouteResolveResult<Id extends string = string> =
  | {
      readonly kind: "ok";
      readonly status: 200;
      readonly match: RouteMatch<Id>;
      readonly snapshot: ConfirmedSnapshot;
      readonly head: HeadDescriptor;
    }
  | {
      readonly kind: "redirect";
      readonly status: 301 | 302 | 303 | 307 | 308;
      readonly location: string;
    }
  | {
      readonly kind: "notFound";
      readonly status: 404;
      readonly match: RouteMatch<Id>;
      readonly snapshot: ConfirmedSnapshot;
      readonly head: HeadDescriptor;
      readonly message?: string;
    };

export interface RouteLoaderContext<
  TParams = Readonly<Record<string, string>>,
  TQuery = Readonly<Record<string, unknown>>,
> {
  readonly params: TParams;
  readonly query: TQuery;
  readonly url: string;
  readonly pathname: string;
  readonly signal: AbortSignal;
  readonly client?: IvmClient;
}

/**
 * Lazy surface factory for code-split route components (supports both direct
 * `Surface` promises and ESM `{ default: Surface }` dynamic imports).
 */
export type LazySurface<TProps = any> = () => Promise<
  Surface<any, any, TProps> | { readonly default: Surface<any, any, TProps> }
>;

/**
 * Binding accepted by `routerDef.withSurfaces(...)` for each route ID:
 * an eager `Surface`, a `LazySurface` factory, or a descriptor attaching
 * `surface`, `errorSurface`, and/or `loader`.
 */
export type RouteSurfaceBinding =
  | Surface<any, any, any>
  | LazySurface<any>
  | {
      readonly surface?: Surface<any, any, any> | LazySurface<any>;
      readonly errorSurface?: Surface<any, any, any>;
      readonly loader?: RouteDef["loader"];
    };

/**
 * Client-side router overrides accepted by `routerDef.withSurfaces(surfaces, overrides)`.
 */
export interface WithSurfacesOverrides<Routes extends readonly RouteDef<any, any, any, any>[]>
  extends Partial<
    Pick<
      RouterConfig<Routes, any>,
      | "queryTables"
      | "cache"
      | "notFoundSurface"
      | "basePath"
      | "defaultParams"
      | "globalViews"
      | "fallbackId"
    >
  > {}

const LAZY_SURFACE_CACHE_SYMBOL = Symbol.for("uivm.lazySurfaceCache");

interface LazySurfaceCacheEntry {
  status: "pending" | "resolved";
  surface?: Surface<any, any, any>;
  promise?: Promise<Surface<any, any, any>>;
}

function getLazySurfaceCache(): WeakMap<Function, LazySurfaceCacheEntry> {
  const g = globalThis as Record<PropertyKey, unknown>;
  let cache = g[LAZY_SURFACE_CACHE_SYMBOL] as WeakMap<Function, LazySurfaceCacheEntry> | undefined;
  if (!cache) {
    cache = new WeakMap();
    g[LAZY_SURFACE_CACHE_SYMBOL] = cache;
  }
  return cache;
}

/** Returns true when `v` is a `LazySurface` factory function (excluding class-tag `Surface` constructors). */
export function isLazySurface(v: unknown): v is LazySurface<any> {
  return typeof v === "function" && !isSurfaceDef(v);
}

function isSurfaceObject(v: unknown): v is Surface<any, any, any> {
  if (isSurfaceDef(v)) return true;
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as Surface<any, any, any>).resolve === "function" &&
    typeof (v as Surface<any, any, any>).render === "function"
  );
}

function unwrapLazySurfaceModule(mod: unknown): Surface<any, any, any> {
  const candidate =
    mod && typeof mod === "object" && "default" in mod
      ? (mod as { default: unknown }).default
      : mod;
  if (!isSurfaceObject(candidate)) {
    throw new TypeError("Lazy surface factory did not resolve to a valid Surface");
  }
  return candidate;
}

/**
 * Synchronously returns the cached `Surface` for a previously resolved
 * `LazySurface` factory, or `undefined` if not yet resolved.
 */
export function getCachedLazySurface(
  lazy: LazySurface<any>,
): Surface<any, any, any> | undefined {
  const entry = getLazySurfaceCache().get(lazy);
  return entry?.status === "resolved" ? entry.surface : undefined;
}

/**
 * Resolves and caches a `LazySurface` factory (deduplicating concurrent in-flight
 * calls and evicting failed attempts so retries re-invoke the factory).
 */
export function resolveLazySurface(
  lazy: LazySurface<any>,
): Promise<Surface<any, any, any>> {
  const cache = getLazySurfaceCache();
  const existing = cache.get(lazy);
  if (existing) {
    if (existing.status === "resolved" && existing.surface) {
      return Promise.resolve(existing.surface);
    }
    if (existing.promise) return existing.promise;
  }

  const entry: LazySurfaceCacheEntry = { status: "pending" };
  cache.set(lazy, entry);

  let raw: unknown;
  try {
    raw = lazy();
  } catch (err) {
    if (cache.get(lazy) === entry) cache.delete(lazy);
    return Promise.reject(err);
  }

  const promise = Promise.resolve(raw).then(
    (mod) => {
      const surface = unwrapLazySurfaceModule(mod);
      entry.status = "resolved";
      entry.surface = surface;
      entry.promise = undefined;
      return surface;
    },
    (err) => {
      if (cache.get(lazy) === entry) cache.delete(lazy);
      throw err;
    },
  );
  entry.promise = promise;
  return promise;
}

export interface RouteTransitionPolicy {
  /** Maximum time (ms) to hold the previous eligible screen before revealing destination shell/fallback. Explicit `0` disables hold. */
  readonly holdMs?: number;
  /** Earliest time (ms) to display a navigation progress indicator. */
  readonly indicatorDelayMs?: number;
  /** Optional decorative minimum duration (ms) for an actually shown progress indicator. */
  readonly minimumIndicatorMs?: number;
  /** Optional minimum duration (ms) for an actually displayed managed skeleton region (default `0`). */
  readonly minimumSkeletonMs?: number;
  /** Subset of declared route views/loader keys that gate presentation swap. Omitted = all eligible required views; `[]` = swap immediately. */
  readonly waitFor?: readonly (string | ViewDef<any, any> | AnyViewDef<any>)[];
  /** Eager, synchronously available fallback placeholder while destination code/shell is unavailable. */
  readonly fallback?: (() => unknown) | unknown;
}

export interface RoutePrefetchSpec {
  readonly view: AnyViewDef<any> | string;
  readonly params?: Params | ReactiveParamInput;
  readonly priority?: Priority;
  readonly strategy?: "eager" | "expand";
  readonly chunkSize?: number;
  readonly maxRows?: number;
  readonly ttlMs?: number;
  readonly deadlineMs?: number;
  readonly fallback?: "eager" | "error";
}

export interface RoutePrefetchContext<
  TParams = Readonly<Record<string, string>>,
  TQuery = Readonly<Record<string, unknown>>,
> {
  readonly params: TParams;
  readonly query: TQuery;
  readonly url: string;
  readonly pathname: string;
  readonly client: IvmClient;
  readonly views: Readonly<Record<string, MountedView<any>>>;
  readonly recent: readonly string[];
  readonly signal: AbortSignal;
}

export function validateRouteTransitionPolicy(
  policy: RouteTransitionPolicy | undefined,
  routeId: string,
): void {
  if (!policy) return;
  const numericFields: ReadonlyArray<readonly [keyof RouteTransitionPolicy, unknown]> = [
    ["holdMs", policy.holdMs],
    ["indicatorDelayMs", policy.indicatorDelayMs],
    ["minimumIndicatorMs", policy.minimumIndicatorMs],
    ["minimumSkeletonMs", policy.minimumSkeletonMs],
  ];
  for (const [field, value] of numericFields) {
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new RangeError(
        `Route "${routeId}": transition.${String(field)} must be a finite non-negative number (received ${String(value)})`,
      );
    }
  }
}

export interface RouteDef<
  Id extends string = string,
  Path extends string = string,
  TQuery extends Record<string, UrlParamCodec<any>> = Record<never, never>,
  TChildren extends readonly RouteDef<any, any, any, any, any>[] = readonly [],
  TData = unknown,
> {
  readonly id: Id;
  readonly path: Path;
  readonly query?: TQuery;
  /** Optional `Surface` (or `LazySurface` factory) mounted for this route (layout if it has `children`, page if leaf). */
  readonly surface?: Surface<any, any, any> | LazySurface<any>;
  /** Optional route-level error surface mounted when this route (or a descendant without its own) throws. */
  readonly errorSurface?: Surface<any, any, any>;
  /** Extra views to prefetch / SSR-dehydrate alongside `surface.requires.views`. */
  readonly views?: readonly ViewDef<any, any>[];
  /** Optional progressive transition & hold timing policy (Comment 1 §3). */
  readonly transition?: RouteTransitionPolicy;
  /**
   * Optional speculative background prefetch declarations evaluated ONLY on the
   * client after foreground guards pass. Strictly excluded from SSR `dehydrate`,
   * required views, and loader completion; cancelled automatically on route leave.
   */
  readonly prefetch?: (
    ctx: RoutePrefetchContext<
      ExtractPathParams<Path> & Readonly<Record<string, string>>,
      QueryOutputOf<TQuery> & Readonly<Record<string, unknown>>
    >,
  ) => readonly RoutePrefetchSpec[] | void;
  /**
   * Runs top-down (parent layouts -> leaf) BEFORE committing the route or mounting surfaces.
   * Return `void | true` to allow, `false` to abort, `redirect(...)` to redirect, or `notFound()` for 404.
   */
  readonly beforeEnter?: (
    ctx: RouteGuardContext<
      ExtractPathParams<Path> & Readonly<Record<string, string>>,
      QueryOutputOf<TQuery> & Readonly<Record<string, unknown>>
    >,
  ) =>
    | void
    | boolean
    | RouteRedirect
    | RouteNotFound
    | Promise<void | boolean | RouteRedirect | RouteNotFound>;
  /** Optional static or param/query-driven document `<head>` metadata (merged outer -> inner across the matched chain). */
  readonly head?:
    | HeadDescriptor
    | ((ctx: {
        readonly params: Readonly<Record<string, string>>;
        readonly query: Readonly<Record<string, unknown>>;
      }) => HeadDescriptor);
  /**
   * Optional parallel async data loader (executes concurrently across ALL matched
   * layout & leaf layers via `Promise.all` — zero parent-before-child waterfall!).
   * Results are deduplicated, TTL-cached, prefetched on hover, and passed to
   * `surface.render(req, props)` as reactive `props.loaderData`.
   */
  readonly loader?: (
    ctx: RouteLoaderContext<
      ExtractPathParams<Path> & Readonly<Record<string, string>>,
      QueryOutputOf<TQuery> & Readonly<Record<string, unknown>>
    >,
  ) => TData | Promise<TData>;
  /** Optional explicit cut params mapper (when omitted, auto-derived from `view.plan.params`!). */
  readonly cutParams?: (
    params: Record<string, string>,
    query: Record<string, unknown>,
  ) => Params;
  /** Optional nested child routes. */
  readonly children?: TChildren;
  /** Optional arbitrary route metadata (e.g. page title, auth flags). */
  readonly meta?: Readonly<Record<string, unknown>>;
}

/**
 * Declares a strictly typed route (or nested layout route with `children`).
 */
export function defineRoute<
  const Id extends string,
  const Path extends string,
  const TQuery extends Record<string, UrlParamCodec<any>> = Record<never, never>,
  const TChildren extends readonly RouteDef<any, any, any, any, any>[] = readonly [],
  TData = unknown,
>(
  def: RouteDef<Id, Path, TQuery, TChildren, TData>,
): RouteDef<Id, Path, TQuery, TChildren, TData> {
  validateRouteTransitionPolicy(def.transition, def.id);
  return def;
}

type UnionToIntersection<U> = (U extends any ? (k: U) => void : never) extends (
  k: infer I,
) => void
  ? I
  : never;

type IsAny<T> = 0 extends 1 & T ? true : false;

type FlattenRoute<R, ParentPath extends string = "", ParentQuery = Record<never, never>> =
  IsAny<R> extends true
    ? {}
    : R extends RouteDef<infer Id, infer Path, infer Q, infer Children, any>
      ? {
          readonly [K in Id]: {
            readonly id: Id;
            readonly fullPath: NormalizeJoin<ParentPath, Path>;
            readonly params: ExtractPathParams<NormalizeJoin<ParentPath, Path>>;
            readonly query: CleanMerge<
              ParentQuery,
              IsAny<Q> extends true ? Record<never, never> : QueryOutputOf<Q>
            >;
          };
        } & (IsAny<Children> extends true
          ? {}
          : Children extends readonly [any, ...any[]]
            ? FlattenRouteList<
                Children,
                NormalizeJoin<ParentPath, Path>,
                CleanMerge<
                  ParentQuery,
                  IsAny<Q> extends true ? Record<never, never> : QueryOutputOf<Q>
                >
              >
            : {})
      : {};

type FlattenRouteList<
  List extends readonly RouteDef<any, any, any, any>[],
  ParentPath extends string = "",
  ParentQuery = Record<never, never>,
> = UnionToIntersection<FlattenRoute<List[number], ParentPath, ParentQuery>>;

export type RouteRegistry<Routes extends readonly RouteDef<any, any, any, any>[]> =
  FlattenRouteList<Routes>;

export type RouteIdOf<Routes extends readonly RouteDef<any, any, any, any>[]> =
  keyof RouteRegistry<Routes> & string;

export type RouteParamsOf<
  Routes extends readonly RouteDef<any, any, any, any>[],
  Id extends RouteIdOf<Routes>,
> = RouteRegistry<Routes>[Id] extends { readonly params: infer P } ? P : Record<never, never>;

export type RouteQueryOf<
  Routes extends readonly RouteDef<any, any, any, any>[],
  Id extends RouteIdOf<Routes>,
> = RouteRegistry<Routes>[Id] extends { readonly query: infer Q } ? Q : Record<never, never>;

// ---------------------------------------------------------------------------
// Compiled route table & matching
// ---------------------------------------------------------------------------

export interface MatchedRouteLayer {
  readonly id: string;
  readonly route: RouteDef<any, any, any, any, any>;
  readonly fullPath: string;
  /** Stable key identifying this layout/leaf instance by its own path params (keeps layouts mounted across sibling child navigations!). */
  readonly instanceKey: string;
  /** Cache key for parallel `loader()` data (scoped to this layer's params + query). */
  readonly loaderKey: string;
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, unknown>>;
}

export interface RouteMatch<
  Id extends string = string,
  TParams = Readonly<Record<string, string>>,
  TQuery = Readonly<Record<string, unknown>>,
> {
  readonly id: Id;
  readonly url: string;
  readonly pathname: string;
  readonly params: TParams;
  readonly query: TQuery;
  /** True when the route is a 404 match (from `notFoundSurface` or `notFound()`). */
  readonly notFound?: boolean;
  /** Optional per-navigation transition override (highest precedence over route/outlet policy). */
  readonly transitionOverride?: RouteTransitionPolicy;
  /** Ordered `[outerLayout, ..., leafPage]` matched chain. */
  readonly chain: readonly MatchedRouteLayer[];
}

interface CompiledNode {
  readonly id: string;
  readonly route: RouteDef<any, any, any, any>;
  readonly fullPath: string;
  readonly segments: ReadonlyArray<{ readonly param?: string; readonly literal?: string }>;
  readonly paramNames: readonly string[];
  readonly ownParamNames: readonly string[];
  readonly regex: RegExp;
  readonly chain: readonly CompiledNode[];
  readonly queryCodecs: ReadonlyArray<readonly [string, UrlParamCodec<any>]>;
  readonly isLeaf: boolean;
}

function normalizePath(raw: string): string {
  const collapsed = raw.replace(/\/+/g, "/").replace(/\/$/, "");
  return collapsed.length === 0 ? "/" : collapsed.startsWith("/") ? collapsed : `/${collapsed}`;
}

function joinPaths(parent: string, child: string): string {
  if (!child || child === "/") return normalizePath(parent || "/");
  if (!parent || parent === "/") return normalizePath(child);
  return normalizePath(`${parent}/${child}`);
}

function parseSegments(fullPath: string): {
  segments: Array<{ readonly param?: string; readonly literal?: string }>;
  paramNames: string[];
  regex: RegExp;
} {
  const clean = normalizePath(fullPath);
  if (clean === "/") return { segments: [], paramNames: [], regex: /^\/$/ };
  const parts = clean.slice(1).split("/");
  const segments: Array<{ readonly param?: string; readonly literal?: string }> = [];
  const paramNames: string[] = [];
  const regexParts: string[] = [];
  for (const part of parts) {
    if (part.startsWith(":") && part.length > 1) {
      const name = part.slice(1);
      segments.push({ param: name });
      paramNames.push(name);
      regexParts.push("([^/]+)");
    } else {
      segments.push({ literal: part });
      regexParts.push(part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    }
  }
  return { segments, paramNames, regex: new RegExp(`^/${regexParts.join("/")}$`) };
}

function compileTree(
  routes: readonly RouteDef<any, any, any, any>[],
  parentPath = "",
  parentChain: readonly CompiledNode[] = [],
  parentQuery: ReadonlyArray<readonly [string, UrlParamCodec<any>]> = [],
): { readonly all: CompiledNode[]; readonly byId: Map<string, CompiledNode> } {
  const all: CompiledNode[] = [];
  const byId = new Map<string, CompiledNode>();

  const visit = (
    list: readonly RouteDef<any, any, any, any>[],
    pPath: string,
    pChain: readonly CompiledNode[],
    pQuery: ReadonlyArray<readonly [string, UrlParamCodec<any>]>,
  ) => {
    for (const r of list) {
      const fullPath = joinPaths(pPath, r.path);
      const { segments, paramNames, regex } = parseSegments(fullPath);
      const ownParams = parseSegments(r.path).paramNames;
      const mergedQuery: Array<readonly [string, UrlParamCodec<any>]> = [
        ...pQuery,
        ...(Object.entries(r.query ?? {}) as Array<[string, UrlParamCodec<any>]>),
      ];
      const hasChildren = Boolean(r.children && r.children.length > 0);
      const node: CompiledNode = {
        id: r.id,
        route: r,
        fullPath,
        segments,
        paramNames,
        ownParamNames: ownParams,
        regex,
        chain: [],
        queryCodecs: mergedQuery,
        isLeaf: !hasChildren,
      };
      const chain = [...pChain, node];
      (node as { chain: readonly CompiledNode[] }).chain = chain;
      byId.set(r.id, node);

      if (hasChildren) {
        visit(r.children!, fullPath, chain, mergedQuery);
        // Also allow matching parent path directly if it has a surface or no index child
        all.push(node);
      } else {
        all.push(node);
      }
    }
  };

  visit(routes, parentPath, parentChain, parentQuery);

  // Sort most-specific first: static segments outrank `:param` segments, deeper paths first, leaves before layouts
  all.sort((a, b) => {
    const score = (n: CompiledNode) => {
      let s = n.segments.length * 100;
      for (const seg of n.segments) s += seg.literal !== undefined ? 10 : 1;
      if (n.isLeaf) s += 5;
      return s;
    };
    return score(b) - score(a);
  });

  return { all, byId };
}

// ---------------------------------------------------------------------------
// Router Configuration & Runtime
// ---------------------------------------------------------------------------

export interface RouterCacheOptions {
  /** Keep unmounted route cuts alive in BFCache for this many ms. Defaults to `30_000`. Set `0` to disable. */
  readonly parkMs?: number;
  /** Maximum warm parked cuts held in LRU cache. Defaults to `12`. */
  readonly maxParked?: number;
  /** TTL for hover/intent prefetches in ms. Defaults to `8_000`. */
  readonly prefetchTtlMs?: number;
  /** Save and restore `window.scrollY` on Back/Forward navigations. Defaults to `true`. */
  readonly restoreScroll?: boolean;
}

export interface RouterConfig<
  Routes extends readonly RouteDef<any, any, any, any>[],
  RouteTableState extends object = any,
> {
  readonly routes: Routes;
  /** Optional `localSingleton` automatically kept in sync with the matched route (powers parameterized server cuts!). When omitted, `defineRouter` creates and owns one automatically (`routerDef.routeTable`). */
  readonly routeTable?: LocalSingleton<RouteTableState>;
  /** Default param values merged into `router.params()` and the auto-created `routeTable` when absent from the URL. */
  readonly defaultParams?: Readonly<Record<string, string>>;
  /** Map a `RouteMatch` into `routeTable`'s state (defaults to `{ page: match.id, ...match.params }`). */
  readonly toRouteTable?: (match: RouteMatch) => RouteTableState;
  /** Optional additional `UrlStateDef` tables (e.g. `filtersUrl`) synced automatically on the same URL adapter. */
  readonly queryTables?: readonly UrlStateDef<any>[];
  /** Global views always included in SSR `router.dehydrate(server, url)` (e.g. sidebar projects). */
  readonly globalViews?: readonly ViewDef<any, any>[];
  /** Fallback route ID if a URL matches no pattern. Defaults to the first route. */
  readonly fallbackId?: RouteIdOf<Routes>;
  /** Explicit 404 surface (when set, unmatched URLs produce a synthetic `notFound` match instead of falling back). */
  readonly notFoundSurface?: Surface<any, any, any>;
  /** Optional base path prefix. */
  readonly basePath?: string;
  /** BFCache, prefetch TTL, and scroll restoration tuning. */
  readonly cache?: RouterCacheOptions;
}

export interface RouterNavigationOptions {
  /** Release resources reserved for this destination if blocked, redirected, superseded or disposed. */
  readonly onAbandon?: () => void;
  readonly history?: "push" | "replace";
  readonly scroll?: boolean;
  /** Optional per-navigation transition override (takes highest precedence over route/outlet policy). */
  readonly transition?: RouteTransitionPolicy;
}

export type NavigateArgs<
  Routes extends readonly RouteDef<any, any, any, any>[],
  Id extends RouteIdOf<Routes>,
> = keyof RouteParamsOf<Routes, Id> extends never
  ? [params?: RouteParamsOf<Routes, Id>, query?: Partial<RouteQueryOf<Routes, Id>>, options?: RouterNavigationOptions]
  : [params: RouteParamsOf<Routes, Id>, query?: Partial<RouteQueryOf<Routes, Id>>, options?: RouterNavigationOptions];

export type HrefArgs<
  Routes extends readonly RouteDef<any, any, any, any>[],
  Id extends RouteIdOf<Routes>,
> = keyof RouteParamsOf<Routes, Id> extends never
  ? [params?: RouteParamsOf<Routes, Id>, query?: Partial<RouteQueryOf<Routes, Id>>]
  : [params: RouteParamsOf<Routes, Id>, query?: Partial<RouteQueryOf<Routes, Id>>];

export interface IvmRouter<Routes extends readonly RouteDef<any, any, any, any>[]> {
  /** Phantom route registry carrying compile-time route IDs, params, and query types for `routerLink`. */
  readonly __routes?: RouteRegistry<Routes>;
  readonly client: IvmClient;
  readonly cache: Required<RouterCacheOptions>;
  /** Current matched route (with nested `chain`, `params`, and `query` — auto-tracked reactively in DOM!). */
  readonly current: LiveValue<RouteMatch<RouteIdOf<Routes>>>;
  /** Auto-tracked reactive route params (`router.params().projectId`), merged with `defaultParams`. */
  readonly params: LiveValue<Readonly<Record<string, string>>>;
  /** Auto-tracked reactive route query params (`router.query()`). */
  readonly query: LiveValue<Readonly<Record<string, unknown>>>;
  /** Auto-tracked merged document `<head>` descriptor computed from the active matched route chain. */
  readonly head: LiveValue<HeadDescriptor>;
  /** The router's backing `localSingleton` (user-provided `routeTable` or router-owned default). */
  readonly routeTable: LocalSingleton<any>;
  /**
   * Blocks navigation while `guard(ctx)` returns `true` (or resolves to `true`).
   * Hooks `window.beforeunload` while at least one blocker is registered (auto-cleaned on `dispose()`).
   */
  block(
    guard: (ctx: NavigationBlockerContext) => boolean | Promise<boolean>,
  ): () => void;
  /** Subscribe to route transitions (fires after `routeTable` has updated). */
  subscribe(listener: (match: RouteMatch<RouteIdOf<Routes>>) => void): () => void;
  /** Subscribe right BEFORE `routeTable` updates on a transition (lets outlets park exiting cuts under original params). */
  onBeforeCommit(listener: (next: RouteMatch<RouteIdOf<Routes>>) => void): () => void;
  /** Match any URL or pathname without navigating. */
  match(urlOrPath: string): RouteMatch<RouteIdOf<Routes>>;
  /** Build a type-safe href for any route ID + params + optional query overrides. */
  href<Id extends RouteIdOf<Routes>>(id: Id, ...args: HrefArgs<Routes, Id>): string;
  /** Type-safe navigation by route ID + params + query. */
  navigate<Id extends RouteIdOf<Routes>>(id: Id, ...args: NavigateArgs<Routes, Id>): void;
  /** Navigate directly to a raw URL string (e.g. from `<a href>` click interception). */
  navigateUrl(url: string, options?: RouterNavigationOptions): void;
  /** Check whether a route ID (and optional params subset) is currently active in the matched chain. */
  isActive<Id extends RouteIdOf<Routes>>(id: Id, params?: Partial<RouteParamsOf<Routes, Id>>): boolean;
  /**
   * Prefetch every view AND async `loader()` required by the target route AND its
   * non-shared parent layouts **in parallel** (`client.preload` + `Promise.all`).
   */
  prefetch<Id extends RouteIdOf<Routes>>(id: Id, ...args: HrefArgs<Routes, Id>): () => void;
  /** Prefetch any raw URL string (views + parallel route loaders). */
  prefetchUrl(url: string): () => void;
  /** Prefetch multiple URLs in parallel (e.g. previous & next neighbor items). */
  prefetchAll(urls: readonly string[]): () => void;
  /**
   * Run and await ALL matched route `loader()` functions **in parallel** (`Promise.all`)
   * for `urlOrPath` (defaults to the current URL).
   */
  load(urlOrPath?: string): Promise<Readonly<Record<string, unknown>>>;
  /** Read the current `AsyncResult` state of a layer's parallel `loader()`. */
  getLoaderState(loaderKey: string): AsyncResult.AsyncResult<unknown, unknown>;
  /** Subscribe to updates for a layer's parallel `loader()`. */
  subscribeLoader(loaderKey: string, listener: () => void): () => void;
  /**
   * Invalidate cached route `loader()` results for `routeId` (or all routes when omitted):
   * - Currently active matched layers re-run their `loader()` in-place with stale-while-revalidate
   *   semantics (preserving previous `Success` data with `waiting: true` while refreshing).
   * - Inactive cached entries matching `routeId` (or all inactive entries) are aborted and evicted.
   * Resolves once all re-triggered active loaders settle.
   */
  invalidateLoader(routeId?: RouteIdOf<Routes>): Promise<void>;
  /** Trigger browser/adapter Back navigation. */
  back(): void;
  /** Trigger browser/adapter Forward navigation. */
  forward(): void;
  /**
   * One-line SSR dehydration: matches `urlOrPath`, computes cut params for every
   * view in the matched nested route chain + `globalViews`, and returns one merged `ConfirmedSnapshot`.
   */
  dehydrate(
    server: IvmServer,
    urlOrPath: string,
    options?: { readonly session?: unknown },
  ): ConfirmedSnapshot;
  /** Retrieve saved scroll Y for the current URL (used by `mountRouterOutlet` on Back/Forward). */
  savedScrollY(): number | undefined;
  /** Detach URL listeners and dispose query-table syncs. */
  dispose(): void;
}

/**
 * Pure isomorphic route definition + SSR dehydration helper (usable on the server
 * WITHOUT instantiating an `IvmClient`!).
 */
export interface RouterDefinition<Routes extends readonly RouteDef<any, any, any, any>[]> {
  readonly config: RouterConfig<Routes, any>;
  /** Router-owned (or caller-provided) `localSingleton` kept in sync with every navigation — usable directly in `defineView` joins! */
  readonly routeTable: LocalSingleton<any>;
  /** Deduplicated list of all underlying `ViewDef`s required across every route surface, route `views`, and `globalViews`. */
  readonly views: readonly ViewDef<any, any>[];
  match(urlOrPath: string): RouteMatch<RouteIdOf<Routes>>;
  href<Id extends RouteIdOf<Routes>>(id: Id, ...args: HrefArgs<Routes, Id>): string;
  dehydrate(
    server: IvmServer,
    urlOrPath: string,
    options?: { readonly session?: unknown },
  ): ConfirmedSnapshot;
  /**
   * Isomorphic SSR resolution: matches `urlOrPath`, runs `beforeEnter` guards top-down
   * (following up to 8 redirect hops), dehydrates matched views + `globalViews`, and
   * computes merged route `<head>` metadata.
   */
  resolve(
    server: IvmServer,
    urlOrPath: string,
    options?: { readonly session?: unknown; readonly signal?: AbortSignal },
  ): Promise<RouteResolveResult<RouteIdOf<Routes>>>;
  /** Run all matched route `loader()` functions in parallel on server or client (zero waterfall). */
  load(
    urlOrPath: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<Readonly<Record<string, unknown>>>;
  /**
   * Returns a new `RouterDefinition<Routes>` with `surface` / `errorSurface` /
   * `loader` attached to matching route IDs (compile-time checked against
   * `RouteIdOf<Routes>`), without mutating the original route definitions, and
   * automatically recomputing `routerDef.views` to include every attached eager
   * surface's `requires.views` & `requires.values`.
   */
  withSurfaces(
    surfaces: Partial<Record<RouteIdOf<Routes>, RouteSurfaceBinding>>,
    overrides?: WithSurfacesOverrides<Routes>,
  ): RouterDefinition<Routes>;
  /** Bind this route definition to a live `IvmClient` (and optional `UrlAdapter`). */
  createClientRouter(
    client: IvmClient,
    options?: { readonly adapter?: UrlAdapter },
  ): IvmRouter<Routes>;
}

const MAX_REDIRECTS = 8;

function isPromiseLike<T = unknown>(v: unknown): v is PromiseLike<T> {
  return (
    (typeof v === "object" || typeof v === "function") &&
    v !== null &&
    typeof (v as { then?: unknown }).then === "function"
  );
}

function isExternalUrl(url: string): boolean {
  return /^https?:\/\//i.test(url) || url.startsWith("//");
}

function computeRouteHead(match: RouteMatch): HeadDescriptor {
  let rawTitle: string | undefined;
  let titleTemplate: string | undefined;
  const metaMap = new Map<string, HeadMetaTag>();
  const metaUnkeyed: HeadMetaTag[] = [];
  const linkMap = new Map<string, HeadLinkTag>();

  for (const layer of match.chain) {
    const rawHead = layer.route.head;
    if (!rawHead) continue;
    const desc =
      typeof rawHead === "function"
        ? rawHead({ params: match.params, query: match.query })
        : rawHead;
    if (!desc) continue;

    if (desc.titleTemplate !== undefined) titleTemplate = desc.titleTemplate;
    if (desc.title !== undefined) rawTitle = desc.title;
    if (desc.meta) {
      for (const tag of desc.meta) {
        const key =
          tag.name !== undefined
            ? `name:${tag.name}`
            : tag.property !== undefined
              ? `property:${tag.property}`
              : tag.httpEquiv !== undefined
                ? `httpEquiv:${tag.httpEquiv}`
                : undefined;
        if (key !== undefined) {
          metaMap.delete(key);
          metaMap.set(key, tag);
        } else {
          metaUnkeyed.push(tag);
        }
      }
    }
    if (desc.links) {
      for (const link of desc.links) {
        const key = `${link.rel}:${link.href}`;
        linkMap.delete(key);
        linkMap.set(key, link);
      }
    }
  }

  const title =
    rawTitle !== undefined
      ? titleTemplate && titleTemplate.includes("%s")
        ? titleTemplate.replace(/%s/g, rawTitle)
        : rawTitle
      : undefined;
  const meta = [...metaMap.values(), ...metaUnkeyed];
  const links = [...linkMap.values()];

  return {
    ...(title !== undefined ? { title } : {}),
    ...(titleTemplate !== undefined ? { titleTemplate } : {}),
    ...(meta.length > 0 ? { meta } : {}),
    ...(links.length > 0 ? { links } : {}),
  };
}

function collectSurfaceViews(
  surface: Surface<any, any, any> | undefined,
  add: (v: AnyViewDef<any>) => void,
): void {
  if (!surface) return;
  const surfaceViews = surface.requires?.views;
  if (surfaceViews) {
    for (const v of Object.values(surfaceViews) as AnyViewDef<any>[]) add(v);
  }
  const surfaceValues = surface.requires?.values;
  if (surfaceValues) {
    for (const dv of Object.values(surfaceValues) as DerivedValueDef<any, any, any>[]) {
      for (const base of unwrapDerivedValueViews(dv)) add(base);
    }
  }
}

function collectNodeViews(node: CompiledNode, fromLayerIndex = 0): ViewDef<any, any>[] {
  const seen = new Set<string>();
  const out: ViewDef<any, any>[] = [];
  const add = (v: AnyViewDef<any>) => {
    for (const base of unwrapViewDefs(v)) {
      if (!seen.has(base.name)) {
        seen.add(base.name);
        out.push(base);
      }
    }
  };
  for (let i = fromLayerIndex; i < node.chain.length; i++) {
    const layer = node.chain[i]!;
    const rawSurface = layer.route.surface;
    const resolvedSurface = isLazySurface(rawSurface)
      ? getCachedLazySurface(rawSurface)
      : rawSurface;
    collectSurfaceViews(resolvedSurface, add);
    if (layer.route.views) {
      for (const v of layer.route.views as AnyViewDef<any>[]) add(v);
    }
  }
  return out;
}

function cloneRoutesWithSurfaces<T extends readonly RouteDef<any, any, any, any>[]>(
  routes: T,
  surfaces: Readonly<Record<string, RouteSurfaceBinding | undefined>>,
): T {
  return routes.map((route) => {
    const binding = Object.prototype.hasOwnProperty.call(surfaces, route.id)
      ? surfaces[route.id]
      : undefined;
    const clonedChildren = route.children
      ? cloneRoutesWithSurfaces(route.children, surfaces)
      : undefined;

    let surface = route.surface;
    let errorSurface = route.errorSurface;
    let loader = route.loader;

    if (binding !== undefined) {
      if (isLazySurface(binding) || isSurfaceObject(binding)) {
        surface = binding;
      } else if (typeof binding === "object" && binding !== null) {
        if ("surface" in binding && binding.surface !== undefined) {
          surface = binding.surface;
        }
        if ("errorSurface" in binding && binding.errorSurface !== undefined) {
          errorSurface = binding.errorSurface;
        }
        if ("loader" in binding && binding.loader !== undefined) {
          loader = binding.loader;
        }
      }
    }

    const cloned: Record<string, unknown> = {
      ...route,
      ...(surface !== undefined ? { surface } : {}),
      ...(errorSurface !== undefined ? { errorSurface } : {}),
      ...(loader !== undefined ? { loader } : {}),
      ...(clonedChildren !== undefined ? { children: clonedChildren } : {}),
    };
    return cloned as unknown as RouteDef<any, any, any, any>;
  }) as unknown as T;
}

/**
 * Declares an isomorphic, strictly typed nested router definition shared by
 * BOTH the SSR server (`routerDef.dehydrate(server, req.url)`) and the browser
 * (`routerDef.createClientRouter(client)`).
 */
export function defineRouter<
  const Routes extends readonly RouteDef<any, any, any, any>[],
  RouteTableState extends object = any,
>(config: RouterConfig<Routes, RouteTableState>): RouterDefinition<Routes> {
  const { all, byId } = compileTree(config.routes);
  const basePath = config.basePath ? normalizePath(config.basePath) : "";
  const defaultParams: Readonly<Record<string, string>> = config.defaultParams ?? {};
  const ownedRouteTable: LocalSingleton<any> =
    config.routeTable ??
    localSingleton<Record<string, string>>("__uivm_route", {
      page: "",
      ...defaultParams,
    });
  const routeTableName = getTableMeta(ownedRouteTable).name;
  const routeTableInitial = getSingletonMeta(ownedRouteTable).initial as Record<string, unknown>;
  const queryTablesByName = new Map<string, UrlStateDef<any>>();
  for (const qt of config.queryTables ?? []) {
    queryTablesByName.set(getTableMeta(qt.table).name, qt);
  }

  const stripBase = (p: string): string => {
    if (!basePath || basePath === "/") return p;
    if (p === basePath) return "/";
    if (p.startsWith(`${basePath}/`)) return p.slice(basePath.length);
    return p;
  };
  const withBase = (p: string): string => {
    if (!basePath || basePath === "/") return p;
    return p === "/" ? basePath : `${basePath}${p}`;
  };

  const createNotFoundNodeAndMatch = (
    urlOrPath: string,
    message?: string,
  ): { node: CompiledNode; match: RouteMatch<RouteIdOf<Routes>> } => {
    const parsed = new URL(urlOrPath, "http://uivm.local");
    const pathname = stripBase(normalizePath(parsed.pathname));
    const qs = parsed.searchParams.toString();
    const nfRoute: RouteDef<any, any, any, any, any> = {
      id: "__not_found__",
      path: "*",
      ...(config.notFoundSurface ? { surface: config.notFoundSurface } : {}),
      ...(message !== undefined ? { meta: { notFoundMessage: message } } : {}),
    };
    const nfNode: CompiledNode = {
      id: "__not_found__",
      route: nfRoute,
      fullPath: "*",
      segments: [],
      paramNames: [],
      ownParamNames: [],
      regex: /^.*$/,
      chain: [],
      queryCodecs: [],
      isLeaf: true,
    };
    (nfNode as { chain: readonly CompiledNode[] }).chain = [nfNode];
    const layer: MatchedRouteLayer = {
      id: "__not_found__",
      route: nfRoute,
      fullPath: "*",
      instanceKey: "__not_found__:",
      loaderKey: qs ? `__not_found__:?${qs}` : "__not_found__:",
      params: {},
      query: {},
    };
    const match: RouteMatch<RouteIdOf<Routes>> = {
      id: "__not_found__" as RouteIdOf<Routes>,
      notFound: true,
      url: `${withBase(pathname)}${qs ? `?${qs}` : ""}`,
      pathname: withBase(pathname),
      params: {},
      query: {},
      chain: [layer],
    };
    return { node: nfNode, match };
  };

  const matchNode = (urlOrPath: string): { node: CompiledNode; match: RouteMatch<RouteIdOf<Routes>> } => {
    const parsed = new URL(urlOrPath, "http://uivm.local");
    const pathname = stripBase(normalizePath(parsed.pathname));

    let chosen: CompiledNode | undefined;
    let rawParams: Record<string, string> = {};

    for (const node of all) {
      const m = node.regex.exec(pathname);
      if (!m) continue;
      chosen = node;
      for (let i = 0; i < node.paramNames.length; i++) {
        const val = m[i + 1];
        if (val !== undefined) {
          try {
            rawParams[node.paramNames[i]!] = decodeURIComponent(val);
          } catch {
            rawParams[node.paramNames[i]!] = val;
          }
        }
      }
      break;
    }

    if (!chosen) {
      if (config.notFoundSurface) {
        return createNotFoundNodeAndMatch(urlOrPath);
      }
      const fallback = config.fallbackId ? byId.get(config.fallbackId) : all[all.length - 1];
      if (!fallback) throw new Error("defineRouter requires at least one route");
      chosen = fallback;
      rawParams = {};
    }

    const query: Record<string, unknown> = {};
    for (const [field, codec] of chosen.queryCodecs) {
      const paramKey = codec.key ?? field;
      const allVals = parsed.searchParams.getAll(paramKey);
      query[field] = codec.decode(allVals.length > 0 ? allVals[0]! : null, allVals);
    }

    const qs = parsed.searchParams.toString();
    const chain: MatchedRouteLayer[] = chosen.chain.map((layer) => {
      const layerParams: Record<string, string> = {};
      for (const name of layer.paramNames) {
        if (name in rawParams) layerParams[name] = rawParams[name]!;
      }
      const instanceKey = `${layer.id}:${layer.paramNames.map((n) => `${n}=${layerParams[n] ?? ""}`).join("&")}`;
      const loaderKey = qs ? `${instanceKey}?${qs}` : instanceKey;
      return {
        id: layer.id,
        route: layer.route,
        fullPath: layer.fullPath,
        instanceKey,
        loaderKey,
        params: layerParams,
        query,
      };
    });

    const match: RouteMatch<RouteIdOf<Routes>> = {
      id: chosen.id as RouteIdOf<Routes>,
      url: `${withBase(pathname)}${qs ? `?${qs}` : ""}`,
      pathname: withBase(pathname),
      params: rawParams,
      query,
      chain,
    };
    return { node: chosen, match };
  };

  const formatHref = (
    id: string,
    params?: Record<string, string>,
    query?: Record<string, unknown>,
    preserveSearchFrom?: string,
  ): string => {
    const node = byId.get(id);
    if (!node) throw new Error(`Unknown route id "${id}"`);
    const parts: string[] = [];
    for (const seg of node.segments) {
      if (seg.literal !== undefined) {
        parts.push(seg.literal);
      } else if (seg.param !== undefined) {
        const val = params?.[seg.param];
        if (val === undefined || val === "") {
          throw new Error(`Missing required route param ":${seg.param}" for route "${id}"`);
        }
        parts.push(encodeURIComponent(String(val)));
      }
    }
    const pathname = withBase(parts.length === 0 ? "/" : `/${parts.join("/")}`);
    const searchParams = preserveSearchFrom
      ? new URL(preserveSearchFrom, "http://uivm.local").searchParams
      : new URLSearchParams();
    if (query) {
      for (const [field, codec] of node.queryCodecs) {
        if (!(field in query)) continue;
        const paramKey = codec.key ?? field;
        searchParams.delete(paramKey);
        const val = query[field];
        if (Object.is(val, codec.defaultValue)) continue;
        const encoded = codec.encode(val);
        if (encoded === null) continue;
        if (Array.isArray(encoded)) {
          for (const item of encoded) searchParams.append(paramKey, item);
        } else {
          searchParams.set(paramKey, String(encoded));
        }
      }
    }
    const qs = searchParams.toString();
    return `${pathname}${qs ? `?${qs}` : ""}`;
  };

  const deriveRouteTableState = (match: RouteMatch): Record<string, unknown> => {
    if (config.toRouteTable) {
      return config.toRouteTable(match) as Record<string, unknown>;
    }
    return {
      ...routeTableInitial,
      ...defaultParams,
      page: match.id,
      ...match.params,
    };
  };

  const deriveCutParamsForView = (
    view: ViewDef<any, any>,
    node: CompiledNode,
    match: RouteMatch,
    omitUnmatchedForeign = false,
  ): Params => {
    // Allow explicit route-level cutParams override
    for (let i = node.chain.length - 1; i >= 0; i--) {
      const fn = node.chain[i]!.route.cutParams;
      if (fn) return fn(match.params, match.query);
    }
    const routeState = deriveRouteTableState(match);
    let parsedQueryStates: Record<string, Record<string, unknown>> | undefined;
    const out: Record<string, readonly unknown[]> = {};
    for (const spec of view.plan.params) {
      let value: unknown;
      const qt = queryTablesByName.get(spec.table);
      if (routeTableName && spec.table === routeTableName) {
        value = routeState[spec.column];
      } else if (qt) {
        value = ((parsedQueryStates ??= {})[spec.table] ??= qt.parse(match.url) as Record<string, unknown>)[spec.column];
      } else if (spec.column in match.params) {
        value = match.params[spec.column];
      } else if (spec.column in match.query) {
        value = match.query[spec.column];
      } else if (omitUnmatchedForeign) {
        continue;
      }
      out[spec.key] = value !== undefined && value !== null && value !== "" ? [value] : [];
    }
    return out;
  };

  const dehydrateMatched = (
    server: IvmServer,
    node: CompiledNode,
    match: RouteMatch<RouteIdOf<Routes>>,
    options?: { readonly session?: unknown },
  ): ConfirmedSnapshot => {
    const views = [...(config.globalViews ?? []), ...collectNodeViews(node)];
    const seenViews = new Set<string>();
    const mergedTables: Record<string, Map<string, Record<string, unknown>>> = {};
    let maxWm = server.stats().lsn;

    for (const view of views) {
      if (seenViews.has(view.name)) continue;
      seenViews.add(view.name);
      const cutParams = deriveCutParamsForView(view, node, match);
      const snap = dehydrateCut(server, view, cutParams, options);
      const wm = BigInt(snap.watermark);
      if (wm > maxWm) maxWm = wm;
      for (const [tblName, rows] of Object.entries(snap.tables)) {
        let bucket = mergedTables[tblName];
        if (!bucket) mergedTables[tblName] = bucket = new Map();
        for (const row of rows) {
          bucket.set(String(row.id ?? JSON.stringify(row)), row);
        }
      }
    }

    const tables: Record<string, ReadonlyArray<Record<string, unknown>>> = {};
    for (const [name, map] of Object.entries(mergedTables)) {
      tables[name] = [...map.values()];
    }
    return { watermark: maxWm.toString(), tables };
  };

  const dehydrate = (
    server: IvmServer,
    urlOrPath: string,
    options?: { readonly session?: unknown },
  ): ConfirmedSnapshot => {
    const { node, match } = matchNode(urlOrPath);
    return dehydrateMatched(server, node, match, options);
  };

  const resolveServer = async (
    server: IvmServer,
    urlOrPath: string,
    options?: { readonly session?: unknown; readonly signal?: AbortSignal },
  ): Promise<RouteResolveResult<RouteIdOf<Routes>>> => {
    const signal = options?.signal ?? new AbortController().signal;
    let currentUrl = urlOrPath;
    let hops = 0;
    let lastRedirect: RouteRedirect | undefined;

    while (true) {
      const { node, match } = matchNode(currentUrl);
      if (match.notFound) {
        if (lastRedirect) {
          return {
            kind: "redirect",
            status: lastRedirect.status,
            location: lastRedirect.to,
          };
        }
        const snapshot = dehydrateMatched(server, node, match, options);
        return {
          kind: "notFound",
          status: 404,
          match,
          snapshot,
          head: computeRouteHead(match),
        };
      }

      const guardCtx: RouteGuardContext = {
        params: match.params,
        query: match.query,
        url: match.url,
        pathname: match.pathname,
        ...(options?.session !== undefined ? { session: options.session } : {}),
        signal,
      };

      let redirected: RouteRedirect | undefined;
      for (const layer of match.chain) {
        if (typeof layer.route.beforeEnter !== "function") continue;
        const result = await layer.route.beforeEnter(guardCtx);
        if (isRouteRedirect(result)) {
          redirected = result;
          break;
        }
        if (isRouteNotFound(result) || result === false) {
          if (lastRedirect) {
            return {
              kind: "redirect",
              status: lastRedirect.status,
              location: lastRedirect.to,
            };
          }
          const msg = isRouteNotFound(result) ? result.message : undefined;
          const nf = createNotFoundNodeAndMatch(match.url, msg);
          const snapshot = dehydrateMatched(server, nf.node, nf.match, options);
          return {
            kind: "notFound",
            status: 404,
            match: nf.match,
            snapshot,
            head: computeRouteHead(nf.match),
            ...(msg !== undefined ? { message: msg } : {}),
          };
        }
      }

      if (redirected) {
        hops++;
        if (hops > MAX_REDIRECTS) {
          throw new Error(
            `Maximum router redirects (${MAX_REDIRECTS}) exceeded while resolving "${urlOrPath}"`,
          );
        }
        lastRedirect = redirected;
        if (isExternalUrl(redirected.to)) {
          return {
            kind: "redirect",
            status: redirected.status,
            location: redirected.to,
          };
        }
        currentUrl = redirected.to;
        continue;
      }

      if (lastRedirect) {
        return {
          kind: "redirect",
          status: lastRedirect.status,
          location: lastRedirect.to,
        };
      }

      const snapshot = dehydrateMatched(server, node, match, options);
      return {
        kind: "ok",
        status: 200,
        match,
        snapshot,
        head: computeRouteHead(match),
      };
    }
  };

  const loadServer = async (
    urlOrPath: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<Readonly<Record<string, unknown>>> => {
    const { match } = matchNode(urlOrPath);
    const signal = options?.signal ?? new AbortController().signal;
    const entries = await Promise.all(
      match.chain
        .filter((layer) => typeof layer.route.loader === "function")
        .map(async (layer) => {
          const data = await layer.route.loader!({
            params: match.params,
            query: match.query,
            url: match.url,
            pathname: match.pathname,
            signal,
          });
          return [layer.id, data] as const;
        }),
    );
    return Object.fromEntries(entries);
  };

  const allViewsSeen = new Set<string>();
  const allRouterViews: ViewDef<any, any>[] = [];
  const addRouterView = (v: AnyViewDef<any>) => {
    for (const base of unwrapViewDefs(v)) {
      if (!allViewsSeen.has(base.name)) {
        allViewsSeen.add(base.name);
        allRouterViews.push(base);
      }
    }
  };
  for (const v of config.globalViews ?? []) addRouterView(v);
  for (const node of all) {
    for (const v of collectNodeViews(node)) addRouterView(v);
  }
  if (config.notFoundSurface) {
    const nfViews = config.notFoundSurface.requires?.views;
    if (nfViews) {
      for (const v of Object.values(nfViews) as AnyViewDef<any>[]) addRouterView(v);
    }
    const nfValues = config.notFoundSurface.requires?.values;
    if (nfValues) {
      for (const dv of Object.values(nfValues) as DerivedValueDef<any, any, any>[]) {
        for (const base of unwrapDerivedValueViews(dv)) addRouterView(base);
      }
    }
  }

  return {
    config,
    routeTable: ownedRouteTable,
    views: allRouterViews,
    match: (urlOrPath) => matchNode(urlOrPath).match,
    href: (id, ...args: any[]) => formatHref(id, args[0], args[1]),
    dehydrate,
    resolve: resolveServer,
    load: loadServer,
    withSurfaces(surfaces, overrides) {
      const clonedRoutes = cloneRoutesWithSurfaces(
        config.routes,
        surfaces as Readonly<Record<string, RouteSurfaceBinding | undefined>>,
      );
      return defineRouter({
        ...config,
        routeTable: ownedRouteTable,
        ...overrides,
        routes: clonedRoutes,
      }) as RouterDefinition<Routes>;
    },
    createClientRouter(client, runtimeOptions) {
      const adapter = runtimeOptions?.adapter ?? createBrowserUrlAdapter();
      const cache: Required<RouterCacheOptions> = {
        parkMs: config.cache?.parkMs ?? 30_000,
        maxParked: config.cache?.maxParked ?? 12,
        prefetchTtlMs: config.cache?.prefetchTtlMs ?? 8_000,
        restoreScroll: config.cache?.restoreScroll ?? true,
      };

      const routeSingleton =
        config.routeTable || client.localTable(ownedRouteTable)
          ? client.singleton(ownedRouteTable)
          : undefined;
      let syncQueryTableUrl: ((url: string) => void) | undefined;
      const querySyncs: UrlTableSyncHandle<any>[] = (config.queryTables ?? []).map((def) =>
        syncUrlTable(client, def, {
          adapter,
          subscribeToAdapter: false,
          onUrlChange: (url) => syncQueryTableUrl?.(url),
        }),
      );

      const listeners = new Set<(match: RouteMatch<RouteIdOf<Routes>>) => void>();
      const beforeCommitListeners = new Set<(next: RouteMatch<RouteIdOf<Routes>>) => void>();
      const scrollPositions = new Map<string, number>();

      interface LoaderCacheEntry {
        state: AsyncResult.AsyncResult<unknown, unknown>;
        promise: Promise<unknown>;
        controller: AbortController;
        timer?: ReturnType<typeof setTimeout>;
        readonly listeners: Set<() => void>;
      }
      const loaderCache = new Map<string, LoaderCacheEntry>();

      const notifyLoader = (entry: LoaderCacheEntry) => {
        for (const l of [...entry.listeners]) l();
      };

      const scheduleLoaderExpiry = (key: string, entry: LoaderCacheEntry, ttlMs: number) => {
        if (entry.timer !== undefined) clearTimeout(entry.timer);
        if (ttlMs <= 0) return;
        const timer = setTimeout(() => {
          const cur = loaderCache.get(key);
          if (cur === entry && entry.listeners.size === 0) {
            entry.controller.abort();
            loaderCache.delete(key);
          }
        }, ttlMs);
        (timer as { unref?: () => void }).unref?.();
        entry.timer = timer;
      };

      const runLayerLoader = (
        entry: LoaderCacheEntry,
        layer: MatchedRouteLayer,
        match: RouteMatch,
        ttlMs: number,
      ): Promise<unknown> => {
        const loader = layer.route.loader!;
        const controller = new AbortController();
        entry.controller = controller;
        scheduleLoaderExpiry(layer.loaderKey, entry, ttlMs);
        const prevState = entry.state;

        const promise = Promise.resolve()
          .then(() =>
            loader({
              params: match.params,
              query: match.query,
              url: match.url,
              pathname: match.pathname,
              signal: controller.signal,
              client,
            }),
          )
          .then(
            (value) => {
              if (disposed || controller.signal.aborted || entry.controller !== controller) {
                return value;
              }
              entry.state = AsyncResult.success(value);
              notifyLoader(entry);
              return value;
            },
            (err) => {
              if (disposed || controller.signal.aborted || entry.controller !== controller) {
                return undefined;
              }
              entry.state = AsyncResult.failureWithPrevious(Cause.fail(err), {
                previous: Option.some(prevState),
              });
              notifyLoader(entry);
              return undefined;
            },
          );

        entry.promise = promise;
        return promise;
      };

      const ensureLayerLoad = (
        layer: MatchedRouteLayer,
        match: RouteMatch,
        ttlMs: number,
      ): LoaderCacheEntry | undefined => {
        const loader = layer.route.loader;
        if (typeof loader !== "function") return undefined;
        const key = layer.loaderKey;
        const existing = loaderCache.get(key);
        if (existing) {
          // Refresh LRU order & TTL
          loaderCache.delete(key);
          loaderCache.set(key, existing);
          scheduleLoaderExpiry(key, existing, ttlMs);
          return existing;
        }
        // Bounded LRU eviction for unused loader entries
        const maxEntries = Math.max(8, cache.maxParked * 2);
        if (loaderCache.size >= maxEntries) {
          for (const [evictKey, evictEntry] of loaderCache) {
            if (loaderCache.size < maxEntries) break;
            if (evictEntry.listeners.size === 0) {
              if (evictEntry.timer !== undefined) clearTimeout(evictEntry.timer);
              evictEntry.controller.abort();
              loaderCache.delete(evictKey);
            }
          }
        }

        const entry: LoaderCacheEntry = {
          state: AsyncResult.initial(true),
          promise: Promise.resolve(),
          controller: new AbortController(),
          listeners: new Set(),
        };
        loaderCache.set(key, entry);
        runLayerLoader(entry, layer, match, ttlMs);

        return entry;
      };

      const invalidateLoader = async (routeId?: RouteIdOf<Routes>): Promise<void> => {
        if (disposed) return;
        const targetMatch = currentMatch;
        const activeLayers = targetMatch.chain.filter(
          (layer) =>
            typeof layer.route.loader === "function" &&
            (routeId === undefined || layer.id === routeId),
        );
        const activeKeys = new Set(activeLayers.map((l) => l.loaderKey));

        // Evict inactive cached entries matching `routeId` (or all inactive entries when omitted)
        for (const [key, entry] of [...loaderCache.entries()]) {
          if (activeKeys.has(key)) continue;
          if (routeId !== undefined && !key.startsWith(`${routeId}:`)) continue;
          if (entry.timer !== undefined) clearTimeout(entry.timer);
          entry.controller.abort();
          loaderCache.delete(key);
        }

        // Re-trigger targeted active layers in parallel with stale-while-revalidate UX
        const ttlMs = Math.max(cache.parkMs, cache.prefetchTtlMs);
        const promises: Promise<unknown>[] = [];
        for (const layer of activeLayers) {
          const key = layer.loaderKey;
          const existing = loaderCache.get(key);
          if (existing) {
            existing.controller.abort();
            existing.state = AsyncResult.waiting(existing.state);
            loaderCache.delete(key);
            loaderCache.set(key, existing);
            notifyLoader(existing);
            promises.push(runLayerLoader(existing, layer, targetMatch, ttlMs));
          } else {
            const created = ensureLayerLoad(layer, targetMatch, ttlMs);
            if (created) promises.push(created.promise);
          }
        }

        if (promises.length > 0) {
          await Promise.all(promises);
        }
      };

      const startChainLoadersInParallel = (
        match: RouteMatch,
        fromIndex = 0,
        ttlMs = Math.max(cache.parkMs, cache.prefetchTtlMs),
      ): LoaderCacheEntry[] => {
        const started: LoaderCacheEntry[] = [];
        for (let i = fromIndex; i < match.chain.length; i++) {
          const entry = ensureLayerLoad(match.chain[i]!, match, ttlMs);
          if (entry) started.push(entry);
        }
        return started;
      };

      let lastRestoredScrollY: number | undefined;
      let currentMatch = matchNode(adapter.getUrl()).match;
      let disposed = false;
      let navSeq = 0;
      let activeNavController: AbortController | undefined;
      let activeNavHoldRelease: (() => void) | undefined;
      let abandonDestination: (() => void) | undefined;
      let activeNavHoldSeq = 0;
      let activeSpeculativeCancels: Array<() => void> = [];
      let activeSpeculativeController: AbortController | undefined;
      let pendingDeferredSpecCancel: (() => void) | undefined;
      const recentUrls: string[] = [currentMatch.url];
      let ignoringAdapter = false;
      let initialized = false;

      const abandon = () => {
        const release = abandonDestination;
        abandonDestination = undefined;
        release?.();
      };
      const releaseNavHold = (seq?: number) => {
        if (seq !== undefined && seq !== activeNavHoldSeq) return;
        activeNavHoldRelease?.();
        activeNavHoldRelease = undefined;
        activeNavHoldSeq = 0;
        abandon();
      };

      const flushDeferredSpecCancel = () => pendingDeferredSpecCancel?.();

      const cancelSpeculativePrefetches = (cancels: Array<() => void>, controller?: AbortController) => {
        if (controller) {
          try {
            controller.abort();
          } catch {
            /* ignore */
          }
        }
        for (const cancel of cancels) {
          try {
            cancel();
          } catch {
            /* ignore */
          }
        }
      };

      const startRouteSpeculativePrefetches = (match: RouteMatch) => {
        if (disposed || match.notFound) return;
        const hasPrefetch = match.chain.some((l) => typeof l.route.prefetch === "function");
        if (!hasPrefetch) return;
        const controller = new AbortController();
        const cancels: Array<() => void> = [];
        activeSpeculativeController = controller;
        activeSpeculativeCancels = cancels;

        const maxSpecs = 16;
        let started = 0;
        const ctx: RoutePrefetchContext = {
          params: match.params,
          query: match.query,
          url: match.url,
          pathname: match.pathname,
          client,
          views: Object.freeze({}),
          recent: Object.freeze([...recentUrls]),
          signal: controller.signal,
        };

        for (const layer of match.chain) {
          if (typeof layer.route.prefetch !== "function") continue;
          let specs: readonly RoutePrefetchSpec[] | void;
          try {
            specs = layer.route.prefetch(ctx);
          } catch {
            // Speculation failure must NEVER fail navigation!
            continue;
          }
          if (!Array.isArray(specs)) continue;
          for (const spec of specs) {
            if (started >= maxSpecs || disposed || controller.signal.aborted) break;
            if (!spec || !spec.view) continue;
            started++;
            try {
              const opts: PreloadOptions = {
                demandReason: "route",
                priority: spec.priority ?? "background",
                ...(spec.strategy !== undefined ? { strategy: spec.strategy } : {}),
                ...(spec.chunkSize !== undefined ? { chunkSize: spec.chunkSize } : {}),
                ...(spec.maxRows !== undefined ? { maxRows: spec.maxRows } : {}),
                ttlMs: spec.ttlMs ?? cache.prefetchTtlMs,
                ...(spec.deadlineMs !== undefined ? { deadlineMs: spec.deadlineMs } : {}),
                ...(spec.fallback !== undefined ? { fallback: spec.fallback } : {}),
                signal: controller.signal,
              };
              const res = client.preload(spec.view, spec.params, opts);
              if (typeof res === "function") cancels.push(() => res());
            } catch {
              // Speculation failure must NEVER fail navigation!
            }
          }
        }
      };

      const blockers = new Set<
        (ctx: NavigationBlockerContext) => boolean | Promise<boolean>
      >();
      let beforeUnloadAttached = false;

      const onBeforeUnload = (event: BeforeUnloadEvent) => {
        if (blockers.size === 0) return;
        const ctx = {
          from: currentMatch,
          to: currentMatch,
          action: "pop" as const,
          beforeUnload: true,
        } as NavigationBlockerContext;
        for (const blocker of [...blockers]) {
          try {
            const res = blocker(ctx);
            if (res === true || isPromiseLike(res)) {
              event.preventDefault();
              event.returnValue = "";
              return;
            }
          } catch {
            /* ignore */
          }
        }
      };

      const syncBeforeUnload = () => {
        if (typeof window === "undefined") return;
        if (blockers.size > 0 && !beforeUnloadAttached) {
          window.addEventListener("beforeunload", onBeforeUnload);
          beforeUnloadAttached = true;
        } else if (blockers.size === 0 && beforeUnloadAttached) {
          window.removeEventListener("beforeunload", onBeforeUnload);
          beforeUnloadAttached = false;
        }
      };

      const block = (
        guard: (ctx: NavigationBlockerContext) => boolean | Promise<boolean>,
      ): (() => void) => {
        if (disposed) return () => {};
        blockers.add(guard);
        syncBeforeUnload();
        let removed = false;
        return () => {
          if (removed) return;
          removed = true;
          blockers.delete(guard);
          syncBeforeUnload();
        };
      };

      const syncRouteTable = (match: RouteMatch) => {
        if (!routeSingleton) return;
        const nextState = deriveRouteTableState(match) as RouteTableState;
        routeSingleton.replace(nextState);
      };

      const notify = () => {
        for (const listener of [...listeners]) listener(currentMatch);
      };

      syncQueryTableUrl = (url: string) => {
        if (disposed || ignoringAdapter) return;
        const { match: next } = matchNode(url);
        // Query-table updates only own query params — never bypass path guards when an
        // in-flight `popstate` has temporarily moved the browser pathname!
        if (next.pathname !== currentMatch.pathname) return;
        if (next.url === currentMatch.url && next.id === currentMatch.id) return;
        startChainLoadersInParallel(next);
        currentMatch = next;
        notify();
      };

      const saveCurrentScroll = () => {
        if (!cache.restoreScroll || typeof window === "undefined") return;
        scrollPositions.set(currentMatch.url, window.scrollY ?? 0);
        if (scrollPositions.size > 64) {
          const oldest = scrollPositions.keys().next().value;
          if (oldest !== undefined) scrollPositions.delete(oldest);
        }
      };

      const restorePopUrl = () => {
        if (disposed) return;
        ignoringAdapter = true;
        try {
          adapter.push(currentMatch.url);
          for (const qs of querySyncs) qs.syncFromUrl(currentMatch.url);
        } finally {
          ignoringAdapter = false;
        }
      };

      const finalizeCommit = (
        next: RouteMatch<RouteIdOf<Routes>>,
        fromPopState: boolean,
        navOpts: RouterNavigationOptions | undefined,
        forcedReplace: boolean,
        isInitial: boolean,
        seq: number,
      ) => {
        if (disposed || seq !== navSeq) return;
        activeNavController = undefined;

        if (!isInitial) saveCurrentScroll();
        if (!fromPopState) {
          const mode = forcedReplace ? "replace" : (navOpts?.history ?? "push");
          ignoringAdapter = true;
          try {
            if (mode === "push") adapter.push(next.url);
            else adapter.replace(next.url);
          } finally {
            ignoringAdapter = false;
          }
          lastRestoredScrollY = navOpts?.scroll === false ? undefined : 0;
        } else {
          lastRestoredScrollY = cache.restoreScroll ? scrollPositions.get(next.url) : undefined;
        }

        const same =
          !isInitial &&
          next.url === currentMatch.url &&
          next.id === currentMatch.id &&
          Boolean(next.notFound) === Boolean(currentMatch.notFound);

        const committed: RouteMatch<RouteIdOf<Routes>> = navOpts?.transition
          ? { ...next, transitionOverride: navOpts.transition }
          : next;

        if (!same) {
          if (!isInitial) {
            (client as { expireHydration?: () => void }).expireHydration?.();
          }
          for (const listener of [...beforeCommitListeners]) {
            listener(committed);
            if (disposed || seq !== navSeq) return;
          }
          // Launch ALL entering route loaders in parallel BEFORE mounting DOM (zero waterfall!)
          startChainLoadersInParallel(committed);
          if (disposed || seq !== navSeq) return;
        }
        const prevSpecCancels = activeSpeculativeCancels;
        const prevSpecController = activeSpeculativeController;
        if (!same) {
          activeSpeculativeCancels = [];
          activeSpeculativeController = undefined;
          recentUrls.unshift(committed.url);
          if (recentUrls.length > 32) recentUrls.length = 32;
        }
        // From here ownership belongs to the new route, including during
        // synchronous navigation triggered inside a route-table listener.
        if (!same && !committed.notFound) abandonDestination = undefined;
        currentMatch = committed;
        syncRouteTable(committed);
        for (const qs of querySyncs) qs.syncFromUrl(committed.url);
        if (!same && (initialized || !isInitial)) notify();
        releaseNavHold(seq);
        if (!same) {
          flushDeferredSpecCancel();
          // Defer cancelling previous speculative leases if destination has uncached lazy surfaces
          const pendingLazy: Array<Promise<unknown>> = [];
          if (prevSpecCancels.length > 0 || prevSpecController) {
            for (const layer of committed.chain) {
              const raw = layer.route.surface;
              if (isLazySurface(raw) && !getCachedLazySurface(raw)) {
                pendingLazy.push(resolveLazySurface(raw).catch(() => {}));
              }
            }
          }
          if (pendingLazy.length > 0) {
            const runCancel = () => {
              if (pendingDeferredSpecCancel !== runCancel) return;
              pendingDeferredSpecCancel = undefined;
              cancelSpeculativePrefetches(prevSpecCancels, prevSpecController);
            };
            pendingDeferredSpecCancel = runCancel;
            void Promise.all(pendingLazy).then(() => queueMicrotask(runCancel));
          } else {
            cancelSpeculativePrefetches(prevSpecCancels, prevSpecController);
          }
          startRouteSpeculativePrefetches(committed);
        }
      };

      const runGuardsAndCommit = (
        targetUrl: string,
        fromPopState: boolean,
        navOpts: RouterNavigationOptions | undefined,
        seq: number,
        hops: number,
        forcedReplace: boolean,
        isInitial: boolean,
      ): void => {
        if (disposed || seq !== navSeq) return;
        const { match: candidate } = matchNode(targetUrl);

        if (candidate.notFound) {
          finalizeCommit(candidate, fromPopState, navOpts, forcedReplace, isInitial, seq);
          return;
        }

        const hasGuard = candidate.chain.some((l) => typeof l.route.beforeEnter === "function");
        if (!hasGuard) {
          finalizeCommit(candidate, fromPopState, navOpts, forcedReplace, isInitial, seq);
          return;
        }

        const controller = activeNavController ?? (activeNavController = new AbortController());
        const signal = controller.signal;
        const guardCtx: RouteGuardContext = {
          params: candidate.params,
          query: candidate.query,
          url: candidate.url,
          pathname: candidate.pathname,
          client,
          signal,
        };

        const abortGuard = () => {
          if (activeNavController === controller) activeNavController = undefined;
          releaseNavHold(seq);
          if (!isInitial && !disposed && seq === navSeq && (fromPopState || adapter.getUrl() !== currentMatch.url)) {
            restorePopUrl();
          }
        };

        const handleGuardResult = (
          result: unknown,
        ):
          | "continue"
          | "stop"
          | { readonly redirect: RouteRedirect }
          | { readonly notFound: RouteNotFound } => {
          if (result === false) {
            abortGuard();
            return "stop";
          }
          if (isRouteRedirect(result)) return { redirect: result };
          if (isRouteNotFound(result)) return { notFound: result };
          return "continue";
        };

        const applyRedirect = (redir: RouteRedirect) => {
          abandon();
          const nextHops = hops + 1;
          if (nextHops > MAX_REDIRECTS) {
            abortGuard();
            throw new Error(
              `Maximum router redirects (${MAX_REDIRECTS}) exceeded while navigating to "${targetUrl}"`,
            );
          }
          const nextReplace = Boolean(redir.replace || fromPopState || isInitial || forcedReplace);
          runGuardsAndCommit(
            redir.to,
            false,
            {
              ...navOpts,
              ...(navOpts?.onAbandon ? { transition: undefined, onAbandon: undefined } : {}),
              history: nextReplace ? "replace" : navOpts?.history,
            },
            seq,
            nextHops,
            nextReplace,
            isInitial,
          );
        };

        const applyNotFound = (nf: RouteNotFound) => {
          const { match: nfMatch } = createNotFoundNodeAndMatch(candidate.url, nf.message);
          finalizeCommit(nfMatch, fromPopState, navOpts?.onAbandon ? { ...navOpts, transition: undefined } : navOpts, forcedReplace, isInitial, seq);
        };

        for (let i = 0; i < candidate.chain.length; i++) {
          const guard = candidate.chain[i]!.route.beforeEnter;
          if (typeof guard !== "function") continue;
          let res: unknown;
          try {
            res = guard(guardCtx);
          } catch {
            abortGuard();
            return;
          }
          if (isPromiseLike(res)) {
            void (async () => {
              try {
                let curRes = await res;
                if (disposed || seq !== navSeq || signal.aborted) return;
                let step = handleGuardResult(curRes);
                if (step === "stop") return;
                if (typeof step === "object") {
                  if ("redirect" in step) applyRedirect(step.redirect);
                  else applyNotFound(step.notFound);
                  return;
                }
                for (let j = i + 1; j < candidate.chain.length; j++) {
                  const nextGuard = candidate.chain[j]!.route.beforeEnter;
                  if (typeof nextGuard !== "function") continue;
                  curRes = await nextGuard(guardCtx);
                  if (disposed || seq !== navSeq || signal.aborted) return;
                  step = handleGuardResult(curRes);
                  if (step === "stop") return;
                  if (typeof step === "object") {
                    if ("redirect" in step) applyRedirect(step.redirect);
                    else applyNotFound(step.notFound);
                    return;
                  }
                }
                finalizeCommit(candidate, fromPopState, navOpts, forcedReplace, isInitial, seq);
              } catch {
                if (!disposed && seq === navSeq) abortGuard();
              }
            })();
            return;
          }
          if (disposed || seq !== navSeq || signal.aborted) return;
          const step = handleGuardResult(res);
          if (step === "stop") return;
          if (typeof step === "object") {
            if ("redirect" in step) applyRedirect(step.redirect);
            else applyNotFound(step.notFound);
            return;
          }
        }

        finalizeCommit(candidate, fromPopState, navOpts, forcedReplace, isInitial, seq);
      };

      // Hydrate `routeTable` synchronously AND kick off all initial route loaders in parallel!
      const initialHasGuard =
        !currentMatch.notFound &&
        currentMatch.chain.some((l) => typeof l.route.beforeEnter === "function");
      if (initialHasGuard) {
        runGuardsAndCommit(currentMatch.url, true, undefined, ++navSeq, 0, true, true);
      } else {
        syncRouteTable(currentMatch);
        startChainLoadersInParallel(currentMatch);
        startRouteSpeculativePrefetches(currentMatch);
      }
      initialized = true;

      const commitUrl = (
        nextUrl: string,
        fromPopState: boolean,
        navOpts?: RouterNavigationOptions,
      ) => {
        if (disposed) return navOpts?.onAbandon?.();
        const seq = ++navSeq;
        if (activeNavController) {
          const previous = activeNavController;
          activeNavController = undefined;
          previous.abort();
          if (disposed || seq !== navSeq) return navOpts?.onAbandon?.();
        }
        releaseNavHold();
        if (disposed || seq !== navSeq) return navOpts?.onAbandon?.();
        if (navOpts?.onAbandon) {
          activeNavHoldSeq = seq;
          abandonDestination = navOpts.onAbandon;
        }

        const initialTarget = matchNode(nextUrl).match;
        const sameTarget =
          initialTarget.url === currentMatch.url &&
          initialTarget.id === currentMatch.id &&
          Boolean(initialTarget.notFound) === Boolean(currentMatch.notFound);

        if (!sameTarget && typeof client.acquireForegroundHold === "function") {
          activeNavHoldSeq = seq;
          activeNavHoldRelease = client.acquireForegroundHold("navigation", "critical");
        }

        if (blockers.size > 0 && !sameTarget) {
          const action: NavigationBlockerContext["action"] = fromPopState
            ? "pop"
            : (navOpts?.history ?? "push");
          const blockerCtx: NavigationBlockerContext = {
            from: currentMatch,
            to: initialTarget,
            action,
          };
          const blockerList = [...blockers];
          for (let i = 0; i < blockerList.length; i++) {
            let res: boolean | Promise<boolean>;
            try {
              res = blockerList[i]!(blockerCtx);
            } catch {
              if (disposed || seq !== navSeq) return;
              releaseNavHold(seq);
              if (fromPopState || adapter.getUrl() !== currentMatch.url) restorePopUrl();
              return;
            }
            if (isPromiseLike(res)) {
              void (async () => {
                try {
                  let blocked = Boolean(await res);
                  if (disposed || seq !== navSeq) return;
                  if (!blocked) {
                    for (let j = i + 1; j < blockerList.length; j++) {
                      const nextRes = await blockerList[j]!(blockerCtx);
                      if (disposed || seq !== navSeq) return;
                      if (nextRes) {
                        blocked = true;
                        break;
                      }
                    }
                  }
                  if (blocked) {
                    releaseNavHold(seq);
                    if (fromPopState || adapter.getUrl() !== currentMatch.url) restorePopUrl();
                    return;
                  }
                  runGuardsAndCommit(nextUrl, fromPopState, navOpts, seq, 0, false, false);
                } catch {
                  releaseNavHold(seq);
                  if (!disposed && seq === navSeq && (fromPopState || adapter.getUrl() !== currentMatch.url)) {
                    restorePopUrl();
                  }
                }
              })();
              return;
            }
            if (disposed || seq !== navSeq) return;
            if (res === true) {
              releaseNavHold(seq);
              if (fromPopState || adapter.getUrl() !== currentMatch.url) restorePopUrl();
              return;
            }
          }
        }

        if (sameTarget) {
          finalizeCommit(initialTarget, fromPopState, navOpts, false, false, seq);
          return;
        }

        runGuardsAndCommit(nextUrl, fromPopState, navOpts, seq, 0, false, false);
      };

      const unsubAdapter = adapter.subscribe((url) => {
        if (ignoringAdapter) return;
        commitUrl(url, true);
      });

      const prefetchUrl = (url: string): (() => void) => {
        if (disposed) return () => {};
        const { node, match } = matchNode(url);
        let sharedPrefix = 0;
        while (
          sharedPrefix < currentMatch.chain.length &&
          sharedPrefix < match.chain.length &&
          currentMatch.chain[sharedPrefix]!.instanceKey === match.chain[sharedPrefix]!.instanceKey
        ) {
          sharedPrefix++;
        }
        // Start ALL views AND ALL async loaders across every entering layer in parallel!
        // Check foreground cuts live inside `preloadView` (including after async lazy chunks resolve).
        const isAlreadyLive = (view: ViewDef<any, any>, params: Params): boolean => {
          const c = client as {
            hasForegroundCut?: (v: any, p?: Params) => boolean;
            computeParamsFor?: (v: any) => Params;
          };
          if (typeof c.hasForegroundCut === "function") return c.hasForegroundCut(view, params);
          const targetJson = JSON.stringify(
            typeof c.computeParamsFor === "function"
              ? { ...c.computeParamsFor(view), ...params }
              : params,
          );
          return client.inspect().activeCuts.some(
            (cut) => cut.view === view.name && JSON.stringify(cut.params) === targetJson,
          );
        };

        const views = collectNodeViews(node, sharedPrefix);
        const preloadedViewNames = new Set<string>();
        const cancels: Array<() => void> = [];
        let cancelled = false;
        const preloadView = (view: ViewDef<any, any>) => {
          if (preloadedViewNames.has(view.name)) return;
          preloadedViewNames.add(view.name);
          const params = deriveCutParamsForView(view, node, match, true);
          if (isAlreadyLive(view, params)) return;
          cancels.push(
            client.preload(view, params, {
              demandReason: "route",
              priority: "user-visible",
              ttlMs: cache.prefetchTtlMs,
            }),
          );
        };
        for (const view of views) preloadView(view);
        startChainLoadersInParallel(match, sharedPrefix, cache.prefetchTtlMs);
        // Pre-warm any lazy surface chunks on entering layers in parallel with views & loaders!
        for (let i = sharedPrefix; i < match.chain.length; i++) {
          const rawSurface = match.chain[i]!.route.surface;
          if (!isLazySurface(rawSurface)) continue;
          if (getCachedLazySurface(rawSurface)) continue;
          void resolveLazySurface(rawSurface).then(
            (resolvedSurface) => {
              if (disposed || cancelled) return;
              collectSurfaceViews(resolvedSurface, (v) => {
                for (const base of unwrapViewDefs(v)) preloadView(base);
              });
            },
            () => {
              /* swallow prefetch chunk errors; real navigation handles them via errorSurface/errorFallback */
            },
          );
        }
        return () => {
          cancelled = true;
          for (const cancel of cancels) cancel();
        };
      };

      const prefetchAll = (urls: readonly string[]): (() => void) => {
        const cancels = urls.map((u) => prefetchUrl(u));
        return () => {
          for (const cancel of cancels) cancel();
        };
      };

      const loadClient = async (urlOrPath?: string): Promise<Readonly<Record<string, unknown>>> => {
        const target = urlOrPath ? matchNode(urlOrPath).match : currentMatch;
        const pairs = await Promise.all(
          target.chain
            .filter((layer) => typeof layer.route.loader === "function")
            .map(async (layer) => {
              const entry = ensureLayerLoad(
                layer,
                target,
                Math.max(cache.parkMs, cache.prefetchTtlMs),
              );
              const val = entry ? await entry.promise : undefined;
              return [layer.id, val] as const;
            }),
        );
        return Object.fromEntries(pairs);
      };

      const subscribeRouter = (listener: (match: RouteMatch<RouteIdOf<Routes>>) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      };
      const currentLive = createLiveValue<RouteMatch<RouteIdOf<Routes>>>(
        () => currentMatch,
        subscribeRouter,
      );
      const readMergedParams = (): Readonly<Record<string, string>> => ({
        ...defaultParams,
        ...currentMatch.params,
      });
      const paramsLive = createLiveValue<Readonly<Record<string, string>>>(
        readMergedParams,
        (l) => subscribeRouter(() => l(readMergedParams())),
        undefined,
        true,
      );
      const queryLive = createLiveValue<Readonly<Record<string, unknown>>>(
        () => currentMatch.query,
        (l) => subscribeRouter((m) => l(m.query)),
        undefined,
        true,
      );
      const readHead = (): HeadDescriptor => computeRouteHead(currentMatch);
      const headLive = createLiveValue<HeadDescriptor>(
        readHead,
        (l) => subscribeRouter(() => l(readHead())),
      );

      return {
        client,
        cache,
        current: currentLive,
        params: paramsLive,
        query: queryLive,
        head: headLive,
        routeTable: ownedRouteTable,
        block,
        subscribe: subscribeRouter,
        onBeforeCommit(listener) {
          beforeCommitListeners.add(listener);
          return () => beforeCommitListeners.delete(listener);
        },
        match: (urlOrPath) => matchNode(urlOrPath).match,
        href: (id, ...args: any[]) => formatHref(id, args[0], args[1]),
        navigate(id, ...args: any[]) {
          const params = args[0] as Record<string, string> | undefined;
          const query = args[1] as Record<string, unknown> | undefined;
          const opts = args[2] as RouterNavigationOptions | undefined;
          const url = formatHref(id, params, query);
          commitUrl(url, false, opts);
        },
        navigateUrl(url, opts) {
          commitUrl(url, false, opts);
        },
        isActive(id, params) {
          const active = currentLive();
          const layer = active.chain.find((l) => l.id === id);
          if (!layer) return false;
          if (!params) return true;
          for (const [k, v] of Object.entries(params)) {
            if (v !== undefined && layer.params[k] !== v) return false;
          }
          return true;
        },
        prefetch: (id, ...args: any[]) => prefetchUrl(formatHref(id, args[0], args[1])),
        prefetchUrl,
        prefetchAll,
        load: loadClient,
        getLoaderState(loaderKey) {
          return loaderCache.get(loaderKey)?.state ?? AsyncResult.initial(false);
        },
        subscribeLoader(loaderKey, listener) {
          const entry = loaderCache.get(loaderKey);
          if (!entry) return () => {};
          entry.listeners.add(listener);
          return () => {
            if (
              entry.listeners.delete(listener) &&
              !disposed &&
              entry.listeners.size === 0 &&
              loaderCache.get(loaderKey) === entry
            ) {
              scheduleLoaderExpiry(loaderKey, entry, Math.max(cache.parkMs, cache.prefetchTtlMs));
            }
          };
        },
        invalidateLoader,
        back() {
          if ("back" in adapter && typeof (adapter as { back?: () => void }).back === "function") {
            (adapter as { back: () => void }).back();
          } else if (typeof window !== "undefined") {
            window.history.back();
          }
        },
        forward() {
          if (
            "forward" in adapter &&
            typeof (adapter as { forward?: () => void }).forward === "function"
          ) {
            (adapter as { forward: () => void }).forward();
          } else if (typeof window !== "undefined") {
            window.history.forward();
          }
        },
        dehydrate,
        savedScrollY: () => lastRestoredScrollY,
        dispose() {
          if (disposed) return;
          disposed = true;
          releaseNavHold();
          flushDeferredSpecCancel();
          cancelSpeculativePrefetches(activeSpeculativeCancels, activeSpeculativeController);
          activeSpeculativeCancels = [];
          activeSpeculativeController = undefined;
          if (activeNavController) {
            activeNavController.abort();
            activeNavController = undefined;
          }
          blockers.clear();
          syncBeforeUnload();
          unsubAdapter();
          for (const sync of querySyncs.splice(0)) sync.dispose();
          for (const entry of loaderCache.values()) {
            if (entry.timer !== undefined) clearTimeout(entry.timer);
            entry.controller.abort();
            entry.listeners.clear();
          }
          loaderCache.clear();
          listeners.clear();
          beforeCommitListeners.clear();
          scrollPositions.clear();
        },
      };
    },
  };
}

/** Convenience helper to define + immediately bind a client router in one call. */
export function createRouter<
  const Routes extends readonly RouteDef<any, any, any, any>[],
  RouteTableState extends object = any,
>(
  client: IvmClient,
  config: RouterConfig<Routes, RouteTableState>,
  options?: { readonly adapter?: UrlAdapter },
): IvmRouter<Routes> {
  return defineRouter(config).createClientRouter(client, options);
}

export * from "./route-contract.js";
export * from "./transition-coordinator.js";
