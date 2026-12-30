/**
 * Framework-agnostic / SSR-safe `@solidjs/router` 2.x integration primitives for `@doeixd/uivm`:
 * - Zero runtime dependency on `@solidjs/router` (pure structural types matching `@solidjs/router@2.x`)
 * - `withUivmRoute`: enriches `@solidjs/router` 2.x route configs with automatic cut preloading
 *   (`intentPreload`, `tapPreload`, `viewportPreload`, navigation) + SSR metadata while preserving
 *   100% of literal path types for `Router.paths`!
 * - `preloadSolidRoute`: parallel non-duplicating cut preloader for `@solidjs/router` `preload` hooks
 * - `dehydrateSolidRouter`: one-line SSR dehydration from `@solidjs/router`'s `Router.match(url)`
 */
import type { IvmClient } from "./client.js";
import { dehydrateCut, type ConfirmedSnapshot } from "./hydrate.js";
import type { Params } from "./plan.js";
import { getSingletonMeta, getTableMeta, type LocalSingleton, type ViewDef } from "./query.js";
import type { IvmServer } from "./server.js";
import { isSurfaceDef, type Surface } from "./surface.js";

// ---------------------------------------------------------------------------
// Structural `@solidjs/router` 2.x types (zero hard dependency!)
// ---------------------------------------------------------------------------

export type SolidRouterIntent = "initial" | "navigate" | "native" | "preload";

export interface SolidRouterLocationLike {
  readonly pathname: string;
  readonly search: string;
  readonly hash?: string;
  readonly query?: Readonly<Record<string, string | string[] | undefined>>;
}

export interface SolidRouterPreloadArgs<
  TParams extends Readonly<Record<string, string | undefined>> = Readonly<
    Record<string, string | undefined>
  >,
> {
  readonly params: TParams;
  readonly location: SolidRouterLocationLike;
  readonly intent: SolidRouterIntent;
}

export interface SolidRouteMatchLike {
  readonly params?: Readonly<Record<string, string | undefined>>;
  readonly path?: string;
  readonly route?: {
    readonly path?: string | readonly string[];
    readonly info?: Readonly<Record<string, unknown>>;
  };
}

export interface SolidRouterInstanceLike {
  match(url: string): readonly SolidRouteMatchLike[] | Promise<readonly SolidRouteMatchLike[]>;
}

export type SolidPreloadTarget =
  | ViewDef<any, any>
  | Surface<any, any, any>
  | readonly (ViewDef<any, any> | Surface<any, any, any>)[];

export interface SolidCutParamOptions<RouteTableState extends object = any> {
  /** Optional `localSingleton` table representing route state (matches `view.plan.params`). */
  readonly routeTable?: LocalSingleton<RouteTableState>;
  /** Map `@solidjs/router` `{ params, location, matches }` into `routeTable`'s state. */
  readonly toRouteState?: (ctx: {
    readonly params: Readonly<Record<string, string | undefined>>;
    readonly location: SolidRouterLocationLike;
    readonly matches?: readonly SolidRouteMatchLike[];
  }) => RouteTableState;
  /** Optional explicit cut params override. */
  readonly cutParams?: (
    params: Readonly<Record<string, string | undefined>>,
    location: SolidRouterLocationLike,
  ) => Params;
}

export interface SolidPreloadOptions<RouteTableState extends object = any>
  extends SolidCutParamOptions<RouteTableState> {
  /** TTL for intent/hover preloads in ms. Defaults to `8_000`. */
  readonly ttlMs?: number;
}

export interface SolidDehydrateOptions<RouteTableState extends object = any>
  extends SolidCutParamOptions<RouteTableState> {
  /** Global views always included in SSR dehydration (e.g. sidebar navigation). */
  readonly globalViews?: readonly ViewDef<any, any>[];
  /** Optional session passed to `dehydrateCut` for row-level security (RLS). */
  readonly session?: unknown;
}

export const UIVM_SOLID_ROUTE_INFO_KEY = "uivmViews" as const;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isViewDef(x: unknown): x is ViewDef<any, any> {
  return Boolean(x && typeof x === "object" && "name" in x && "plan" in x && "query" in x);
}

function isSurface(x: unknown): x is Surface<any, any, any> {
  if (isSurfaceDef(x)) return true;
  return Boolean(x && typeof x === "object" && "requires" in x && "resolve" in x && "render" in x);
}

/** Extracts a deduplicated list of `ViewDef`s from a ViewDef, Surface, or array of either. */
export function extractSolidRouteViews(target: SolidPreloadTarget | undefined): ViewDef<any, any>[] {
  if (!target) return [];
  const list = Array.isArray(target) ? target : [target];
  const seen = new Set<string>();
  const out: ViewDef<any, any>[] = [];
  const add = (v: ViewDef<any, any>) => {
    if (!seen.has(v.name)) {
      seen.add(v.name);
      out.push(v);
    }
  };
  for (const item of list) {
    if (isViewDef(item)) {
      add(item);
    } else if (isSurface(item)) {
      const views = item.requires?.views;
      if (views) {
        for (const v of Object.values(views) as ViewDef<any, any>[]) add(v);
      }
    }
  }
  return out;
}

/**
 * Derives `@doeixd/uivm` cut params for a `ViewDef` directly from `@solidjs/router` 2.x's
 * `{ params, location }` and optional `routeTable` / `toRouteState` mapper.
 */
export function deriveSolidCutParams<RouteTableState extends object = any>(
  view: ViewDef<any, any>,
  ctx: {
    readonly params: Readonly<Record<string, string | undefined>>;
    readonly location: SolidRouterLocationLike;
    readonly matches?: readonly SolidRouteMatchLike[];
  },
  options?: SolidCutParamOptions<RouteTableState>,
): Params {
  if (options?.cutParams) {
    return options.cutParams(ctx.params, ctx.location);
  }

  const routeTableName = options?.routeTable ? getTableMeta(options.routeTable).name : undefined;
  const routeTableInitial = options?.routeTable
    ? (getSingletonMeta(options.routeTable).initial as Record<string, unknown>)
    : {};

  const routeState: Record<string, unknown> = options?.toRouteState
    ? (options.toRouteState(ctx) as Record<string, unknown>)
    : { ...routeTableInitial, ...ctx.params };

  const searchParams = new URLSearchParams(ctx.location.search || "");
  const out: Record<string, readonly unknown[]> = {};
  for (const spec of view.plan.params) {
    let value: unknown;
    if (routeTableName && spec.table === routeTableName) {
      value = routeState[spec.column];
    } else if (spec.column in ctx.params && ctx.params[spec.column] !== undefined) {
      value = ctx.params[spec.column];
    } else if (searchParams.has(spec.column)) {
      value = searchParams.get(spec.column);
    }
    out[spec.key] = value !== undefined && value !== null && value !== "" ? [value] : [];
  }
  return out;
}

/**
 * Preloads every view in `target` **in parallel** on `client`, automatically skipping
 * any `(view, params)` cut that is already live on `client` (zero duplicate subscribes!).
 *
 * Returns a `@solidjs/router` 2.x-compatible `preload` function.
 */
export function createSolidRoutePreload<RouteTableState extends object = any>(
  clientOrGetter: IvmClient | (() => IvmClient | undefined) | undefined,
  target: SolidPreloadTarget,
  options?: SolidPreloadOptions<RouteTableState>,
): (args: SolidRouterPreloadArgs) => void {
  const views = extractSolidRouteViews(target);
  const ttlMs = options?.ttlMs ?? 8_000;

  return (args: SolidRouterPreloadArgs) => {
    const client = typeof clientOrGetter === "function" ? clientOrGetter() : clientOrGetter;
    if (!client || views.length === 0) return;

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

    for (const view of views) {
      const cutParams = deriveSolidCutParams(view, args, options);
      if (isAlreadyLive(view.name, cutParams)) continue;
      client.preload(view, cutParams, { ttlMs });
    }
  };
}

/**
 * Enriches a `@solidjs/router` 2.x route config object with:
 * - Automatic parallel cut preloading (`preload`) triggered by `intentPreload()`,
 *   `tapPreload()`, `viewportPreload()`, and navigation (composed in parallel with any user `preload`)
 * - SSR metadata (`info.uivmViews`) discovered automatically by `dehydrateSolidRouter(...)`
 *
 * Preserves **100% of literal `path` and `children` types** so `@solidjs/router`'s
 * `Router.paths` retains full compile-time type safety!
 */
export function withUivmRoute<
  const RouteObj extends {
    readonly path: string | readonly string[];
    readonly preload?: (args: any) => any;
    readonly info?: Readonly<Record<string, unknown>>;
    readonly [key: string]: any;
  },
  RouteTableState extends object = any,
>(
  routeConfig: RouteObj & {
    readonly views?: readonly ViewDef<any, any>[];
    readonly surface?: Surface<any, any, any>;
    readonly cutParams?: SolidCutParamOptions<RouteTableState>["cutParams"];
  },
  bridgeContext?: {
    readonly client?: IvmClient | (() => IvmClient | undefined);
    readonly routeTable?: LocalSingleton<RouteTableState>;
    readonly toRouteState?: SolidCutParamOptions<RouteTableState>["toRouteState"];
    readonly prefetchTtlMs?: number;
  },
): Omit<RouteObj, "views" | "surface" | "cutParams"> {
  const { views, surface, cutParams, preload: userPreload, info, ...rest } = routeConfig;
  const targets: Array<ViewDef<any, any> | Surface<any, any, any>> = [];
  if (surface) targets.push(surface);
  if (views) targets.push(...views);
  const resolvedViews = extractSolidRouteViews(targets);

  const uivmPreload = createSolidRoutePreload(bridgeContext?.client, resolvedViews, {
    ...(bridgeContext?.routeTable ? { routeTable: bridgeContext.routeTable } : {}),
    ...(bridgeContext?.toRouteState ? { toRouteState: bridgeContext.toRouteState } : {}),
    ...(cutParams ? { cutParams } : {}),
    ...(bridgeContext?.prefetchTtlMs !== undefined ? { ttlMs: bridgeContext.prefetchTtlMs } : {}),
  });

  const combinedPreload =
    userPreload || resolvedViews.length > 0
      ? (args: SolidRouterPreloadArgs) => {
          uivmPreload(args);
          return userPreload?.(args);
        }
      : undefined;

  return {
    ...rest,
    ...(combinedPreload ? { preload: combinedPreload } : {}),
    info: {
      ...(info ?? {}),
      ...(resolvedViews.length > 0 ? { [UIVM_SOLID_ROUTE_INFO_KEY]: resolvedViews } : {}),
      ...(surface ? { uivmSurface: surface } : {}),
      ...(cutParams ? { uivmCutParams: cutParams } : {}),
    },
  } as unknown as Omit<RouteObj, "views" | "surface" | "cutParams">;
}

/**
 * One-line isomorphic SSR dehydration for `@solidjs/router` 2.x!
 *
 * Accepts either a `@solidjs/router` 2.x `Router` instance (calls `Router.match(url)`)
 * or an already-matched `SolidRouteMatchLike[]` array, extracts all `uivmViews` /
 * `uivmSurface` declarations across the nested route chain + `globalViews`, and
 * returns a single merged `ConfirmedSnapshot` for `hydrateClient()`.
 */
export async function dehydrateSolidRouter<RouteTableState extends object = any>(
  server: IvmServer,
  routerOrMatches: SolidRouterInstanceLike | readonly SolidRouteMatchLike[],
  urlOrPath: string,
  options?: SolidDehydrateOptions<RouteTableState>,
): Promise<ConfirmedSnapshot> {
  const parsed = new URL(urlOrPath, "http://uivm.local");
  const location: SolidRouterLocationLike = {
    pathname: parsed.pathname,
    search: parsed.search,
    hash: parsed.hash,
  };

  const matches: readonly SolidRouteMatchLike[] = Array.isArray(routerOrMatches)
    ? routerOrMatches
    : await (routerOrMatches as SolidRouterInstanceLike).match(urlOrPath);

  // Merge params across the matched nested route chain (outermost -> leaf)
  const mergedParams: Record<string, string | undefined> = {};
  const collectedViews: Array<{
    view: ViewDef<any, any>;
    cutParams?: SolidCutParamOptions<RouteTableState>["cutParams"];
  }> = [];
  const seenViews = new Set<string>();

  const pushView = (
    view: ViewDef<any, any>,
    cutParams?: SolidCutParamOptions<RouteTableState>["cutParams"],
  ) => {
    if (seenViews.has(view.name)) return;
    seenViews.add(view.name);
    collectedViews.push({ view, ...(cutParams ? { cutParams } : {}) });
  };

  for (const gv of options?.globalViews ?? []) {
    pushView(gv);
  }

  for (const match of matches) {
    if (match.params) {
      for (const [k, v] of Object.entries(match.params)) {
        if (v !== undefined) mergedParams[k] = v;
      }
    }
    const info = match.route?.info;
    if (!info) continue;
    const layerCutParams = info.uivmCutParams as
      | SolidCutParamOptions<RouteTableState>["cutParams"]
      | undefined;
    const infoViews = info[UIVM_SOLID_ROUTE_INFO_KEY] as readonly ViewDef<any, any>[] | undefined;
    if (Array.isArray(infoViews)) {
      for (const v of infoViews) pushView(v, layerCutParams);
    }
    const infoSurface = info.uivmSurface as Surface<any, any, any> | undefined;
    if (infoSurface) {
      for (const v of extractSolidRouteViews(infoSurface)) pushView(v, layerCutParams);
    }
  }

  const mergedTables: Record<string, Map<string, Record<string, unknown>>> = {};
  let maxWm = server.stats().lsn;

  for (const { view, cutParams } of collectedViews) {
    const params = deriveSolidCutParams(
      view,
      { params: mergedParams, location, matches },
      {
        ...options,
        ...(cutParams ? { cutParams } : {}),
      },
    );
    const snap = dehydrateCut(
      server,
      view,
      params,
      options?.session !== undefined ? { session: options.session } : undefined,
    );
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
}
