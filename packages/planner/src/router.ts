/**
 * Type-safe nested router deeply integrated with `@doeixd/uivm`:
 * - Compile-time path param inference (`ExtractPathParams<"/projects/:projectId/issues/:issueId">`)
 * - Nested layout + leaf route chains (layouts stay mounted across sibling transitions!)
 * - Automatic `localSingleton` sync (route table + typed query param tables)
 * - Automatic route-aware prefetching derived directly from each Surface's `requires.views` & `view.plan.params`
 * - Live Back/Forward Cut Cache (`client.park()`) + per-entry scroll restoration
 * - One-line isomorphic SSR `router.dehydrate(server, url)`
 */
import { AsyncResult, Cause, createLiveValue, type LiveValue } from "@doeixd/uivm-core";
import type { IvmClient } from "./client.js";
import {
  unwrapDerivedValueViews,
  unwrapViewDefs,
  type AnyViewDef,
  type DerivedValueDef,
} from "./derived.js";
import { dehydrateCut, type ConfirmedSnapshot } from "./hydrate.js";
import type { Params } from "./plan.js";
import {
  getSingletonMeta,
  getTableMeta,
  localSingleton,
  type LocalSingleton,
  type ViewDef,
} from "./query.js";
import type { IvmServer } from "./server.js";
import type { Surface } from "./surface.js";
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
  /** Optional `Surface` mounted for this route (layout if it has `children`, page if leaf). */
  readonly surface?: Surface<any, any, any>;
  /** Extra views to prefetch / SSR-dehydrate alongside `surface.requires.views`. */
  readonly views?: readonly ViewDef<any, any>[];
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
  return def;
}

type UnionToIntersection<U> = (U extends any ? (k: U) => void : never) extends (
  k: infer I,
) => void
  ? I
  : never;

type FlattenRoute<R, ParentPath extends string = "", ParentQuery = Record<never, never>> =
  R extends RouteDef<infer Id, infer Path, infer Q, infer Children>
    ? {
        readonly [K in Id]: {
          readonly id: Id;
          readonly fullPath: NormalizeJoin<ParentPath, Path>;
          readonly params: ExtractPathParams<NormalizeJoin<ParentPath, Path>>;
          readonly query: CleanMerge<ParentQuery, QueryOutputOf<Q>>;
        };
      } & (Children extends readonly [any, ...any[]]
        ? FlattenRouteList<
            Children,
            NormalizeJoin<ParentPath, Path>,
            CleanMerge<ParentQuery, QueryOutputOf<Q>>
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
  /** Optional base path prefix. */
  readonly basePath?: string;
  /** BFCache, prefetch TTL, and scroll restoration tuning. */
  readonly cache?: RouterCacheOptions;
}

export interface RouterNavigationOptions {
  readonly history?: "push" | "replace";
  readonly scroll?: boolean;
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
  /** The router's backing `localSingleton` (user-provided `routeTable` or router-owned default). */
  readonly routeTable: LocalSingleton<any>;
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
  /** Run all matched route `loader()` functions in parallel on server or client (zero waterfall). */
  load(
    urlOrPath: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<Readonly<Record<string, unknown>>>;
  /** Bind this route definition to a live `IvmClient` (and optional `UrlAdapter`). */
  createClientRouter(
    client: IvmClient,
    options?: { readonly adapter?: UrlAdapter },
  ): IvmRouter<Routes>;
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
    const surfaceViews = layer.route.surface?.requires?.views;
    if (surfaceViews) {
      for (const v of Object.values(surfaceViews) as AnyViewDef<any>[]) add(v);
    }
    const surfaceValues = layer.route.surface?.requires?.values;
    if (surfaceValues) {
      for (const dv of Object.values(surfaceValues) as DerivedValueDef<any, any, any>[]) {
        for (const base of unwrapDerivedValueViews(dv)) add(base);
      }
    }
    if (layer.route.views) {
      for (const v of layer.route.views as AnyViewDef<any>[]) add(v);
    }
  }
  return out;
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
  ): Params => {
    // Allow explicit route-level cutParams override
    for (let i = node.chain.length - 1; i >= 0; i--) {
      const fn = node.chain[i]!.route.cutParams;
      if (fn) return fn(match.params, match.query);
    }
    const routeState = deriveRouteTableState(match);
    const out: Record<string, readonly unknown[]> = {};
    for (const spec of view.plan.params) {
      let value: unknown;
      if (routeTableName && spec.table === routeTableName) {
        value = routeState[spec.column];
      } else if (spec.column in match.params) {
        value = match.params[spec.column];
      } else if (spec.column in match.query) {
        value = match.query[spec.column];
      }
      out[spec.key] = value !== undefined && value !== null && value !== "" ? [value] : [];
    }
    return out;
  };

  const dehydrate = (
    server: IvmServer,
    urlOrPath: string,
    options?: { readonly session?: unknown },
  ): ConfirmedSnapshot => {
    const { node, match } = matchNode(urlOrPath);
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

  return {
    config,
    routeTable: ownedRouteTable,
    views: allRouterViews,
    match: (urlOrPath) => matchNode(urlOrPath).match,
    href: (id, ...args: any[]) => formatHref(id, args[0], args[1]),
    dehydrate,
    load: loadServer,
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
      const querySyncs: UrlTableSyncHandle<any>[] = (config.queryTables ?? []).map((def) =>
        syncUrlTable(client, def, { adapter }),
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
        while (loaderCache.size >= maxEntries) {
          const oldestKey = loaderCache.keys().next().value;
          if (oldestKey === undefined) break;
          const oldest = loaderCache.get(oldestKey);
          if (oldest && oldest.listeners.size === 0) {
            if (oldest.timer !== undefined) clearTimeout(oldest.timer);
            oldest.controller.abort();
            loaderCache.delete(oldestKey);
          } else {
            break;
          }
        }

        const controller = new AbortController();
        const entry: LoaderCacheEntry = {
          state: AsyncResult.initial(true),
          promise: Promise.resolve(),
          controller,
          listeners: new Set(),
        };
        loaderCache.set(key, entry);
        scheduleLoaderExpiry(key, entry, ttlMs);

        entry.promise = Promise.resolve()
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
              if (controller.signal.aborted) return value;
              entry.state = AsyncResult.success(value);
              notifyLoader(entry);
              return value;
            },
            (err) => {
              if (controller.signal.aborted) return undefined;
              entry.state = AsyncResult.failure(Cause.fail(err));
              notifyLoader(entry);
              return undefined;
            },
          );

        return entry;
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

      const syncRouteTable = (match: RouteMatch) => {
        if (!routeSingleton) return;
        const nextState = deriveRouteTableState(match) as RouteTableState;
        routeSingleton.replace(nextState);
      };

      // Hydrate `routeTable` synchronously AND kick off all initial route loaders in parallel!
      syncRouteTable(currentMatch);
      startChainLoadersInParallel(currentMatch);

      const notify = () => {
        for (const listener of [...listeners]) listener(currentMatch);
      };

      const saveCurrentScroll = () => {
        if (!cache.restoreScroll || typeof window === "undefined") return;
        scrollPositions.set(currentMatch.url, window.scrollY ?? 0);
        if (scrollPositions.size > 64) {
          const oldest = scrollPositions.keys().next().value;
          if (oldest !== undefined) scrollPositions.delete(oldest);
        }
      };

      const commitUrl = (nextUrl: string, fromPopState: boolean, navOpts?: RouterNavigationOptions) => {
        if (disposed) return;
        if (!fromPopState) {
          saveCurrentScroll();
          const mode = navOpts?.history ?? "push";
          if (mode === "push") adapter.push(nextUrl);
          else adapter.replace(nextUrl);
          lastRestoredScrollY = navOpts?.scroll === false ? undefined : 0;
        } else {
          lastRestoredScrollY = cache.restoreScroll ? scrollPositions.get(nextUrl) : undefined;
        }

        const next = matchNode(nextUrl).match;
        const same = next.url === currentMatch.url && next.id === currentMatch.id;
        if (!same) {
          for (const listener of [...beforeCommitListeners]) listener(next);
          // Launch ALL entering route loaders in parallel BEFORE mounting DOM (zero waterfall!)
          startChainLoadersInParallel(next);
        }
        currentMatch = next;
        syncRouteTable(next);
        if (!same) notify();
      };

      const unsubAdapter = adapter.subscribe((url) => commitUrl(url, true));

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
        // Skip preloading any (view, params) cut that is already live on `client`
        // (avoids duplicate subscriptions when prefetching sibling routes sharing a view).
        const liveCuts = client.inspect().activeCuts;
        const isAlreadyLive = (viewName: string, params: Params): boolean => {
          const targetJson = JSON.stringify(params);
          for (const cut of liveCuts) {
            if (cut.view === viewName && JSON.stringify(cut.params) === targetJson) {
              return true;
            }
          }
          return false;
        };

        const views = collectNodeViews(node, sharedPrefix);
        const cancels: Array<() => void> = [];
        for (const view of views) {
          const params = deriveCutParamsForView(view, node, match);
          if (isAlreadyLive(view.name, params)) continue;
          cancels.push(client.preload(view, params, { ttlMs: cache.prefetchTtlMs }));
        }
        startChainLoadersInParallel(match, sharedPrefix, cache.prefetchTtlMs);
        return () => {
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

      return {
        client,
        cache,
        current: currentLive,
        params: paramsLive,
        query: queryLive,
        routeTable: ownedRouteTable,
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
            entry.listeners.delete(listener);
          };
        },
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
