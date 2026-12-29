/**
 * Official `@solidjs/router` 2.x integration for `@doeixd/uivm`:
 * - `createSolidRouterBridge`: unified bridge wiring `@solidjs/router` 2.x routes,
 *   `intentPreload()` / `tapPreload()` / `viewportPreload()`, reactive `useLocation()` /
 *   `useParams()` sync, JSX `useView()` / `useSurface()` hooks with automatic `client.park()`
 *   live BFCache, and one-line SSR `dehydrate(server, Router, url)`.
 */
import type {
  ConfirmedSnapshot,
  IvmClient,
  IvmServer,
  LocalSingleton,
  Surface,
  UrlStateDef,
  ViewDef,
} from "@doeixd/uivm-planner";
import {
  createSolidRoutePreload,
  dehydrateSolidRouter,
  deriveSolidCutParams,
  extractSolidRouteViews,
  withUivmRoute,
  UIVM_SOLID_ROUTE_INFO_KEY,
  type SolidCutParamOptions,
  type SolidDehydrateOptions,
  type SolidPreloadOptions,
  type SolidPreloadTarget,
  type SolidRouteMatchLike,
  type SolidRouterInstanceLike,
  type SolidRouterIntent,
  type SolidRouterLocationLike,
  type SolidRouterPreloadArgs,
} from "@doeixd/uivm-planner/solid-router";
import {
  createContractRouteConfig,
  decodeContractQuery,
  syncSolidRouterState,
  useIvmSurface,
  useIvmView,
  type ContractQueryCodecLike,
  type ContractRouteConfigOptions,
  type ContractRouteConfigResult,
  type SolidIvmViewHandle,
  type SolidRouterContractLike,
  type SolidRouterReactiveSource,
  type SyncSolidRouterOptions,
  type UseIvmViewOptions,
} from "@doeixd/uivm-dom/solid-router";

export {
  createContractRouteConfig,
  createSolidRoutePreload,
  decodeContractQuery,
  dehydrateSolidRouter,
  deriveSolidCutParams,
  extractSolidRouteViews,
  syncSolidRouterState,
  UIVM_SOLID_ROUTE_INFO_KEY,
  useIvmSurface,
  useIvmView,
  withUivmRoute,
  type ContractQueryCodecLike,
  type ContractRouteConfigOptions,
  type ContractRouteConfigResult,
  type SolidCutParamOptions,
  type SolidDehydrateOptions,
  type SolidIvmViewHandle,
  type SolidPreloadOptions,
  type SolidPreloadTarget,
  type SolidRouteMatchLike,
  type SolidRouterContractLike,
  type SolidRouterInstanceLike,
  type SolidRouterIntent,
  type SolidRouterLocationLike,
  type SolidRouterPreloadArgs,
  type SolidRouterReactiveSource,
  type SyncSolidRouterOptions,
  type UseIvmViewOptions,
};

export interface SolidRouterBridgeConfig<RouteTableState extends object = any> {
  /** Local singleton table kept in sync with `@solidjs/router`'s reactive location & params. */
  readonly routeTable?: LocalSingleton<RouteTableState>;
  /** Map `@solidjs/router` `{ params, location, matches }` into `routeTable`'s state. */
  readonly toRouteState?: SolidCutParamOptions<RouteTableState>["toRouteState"];
  /** Optional typed query-param `UrlStateDef` tables synced from `location.search`. */
  readonly queryTables?: readonly UrlStateDef<any>[];
  /** Global views always included in SSR `bridge.dehydrate(server, Router, url)`. */
  readonly globalViews?: readonly ViewDef<any, any>[];
  /** Keep unmounted route cuts live in BFCache for this many ms. Defaults to `30_000`. */
  readonly parkMs?: number;
  /** Maximum warm parked cuts held in LRU BFCache. Defaults to `12`. */
  readonly maxParked?: number;
  /** TTL for `@solidjs/router` hover/intent preloads in ms. Defaults to `8_000`. */
  readonly prefetchTtlMs?: number;
}

export interface SolidRouterBridge<RouteTableState extends object = any> {
  /** Lower an RFC #1 `RouteContract` + Solid component into a `@solidjs/router` 2.x route object (preserving literal path types). */
  route<TPath extends string, TComponent>(routeConfig: {
    readonly contract: SolidRouterContractLike<TPath>;
    readonly component: TComponent;
    readonly preload?: (args: any) => any;
    readonly views?: readonly ViewDef<any, any>[];
    readonly surface?: Surface<any, any, any>;
    readonly children?: readonly any[];
    readonly cutParams?: SolidCutParamOptions<RouteTableState>["cutParams"];
    readonly info?: Readonly<Record<string, unknown>>;
    readonly [key: string]: any;
  }): ContractRouteConfigResult<TPath, TComponent>;
  /** Enrich a `@solidjs/router` 2.x route config object with auto-preload + SSR metadata (preserves exact literal `path` types for `Router.paths`). */
  route<
    const RouteObj extends {
      readonly path: string | readonly string[];
      readonly preload?: (args: any) => any;
      readonly info?: Readonly<Record<string, unknown>>;
      readonly [key: string]: any;
    },
  >(
    routeConfig: RouteObj & {
      readonly views?: readonly ViewDef<any, any>[];
      readonly surface?: Surface<any, any, any>;
      readonly cutParams?: SolidCutParamOptions<RouteTableState>["cutParams"];
    },
  ): Omit<RouteObj, "views" | "surface" | "cutParams">;

  /** Create a `@solidjs/router` 2.x `preload` function for any ViewDef, Surface, or array of views. */
  preload(
    target: SolidPreloadTarget,
    options?: Partial<SolidPreloadOptions<RouteTableState>>,
  ): (args: SolidRouterPreloadArgs) => void;

  /** Call once inside `<Router>{(props) => { bridge.sync({ location: useLocation(), params: useParams() }); ... }}</Router>`. */
  sync(source: SolidRouterReactiveSource): void;

  /** Reactive Solid 2.0 hook mounting a view with 0ms preload/BFCache adoption and automatic `client.park()` on unmount. */
  useView<Row>(
    view: ViewDef<any, Row>,
    options?: UseIvmViewOptions,
  ): SolidIvmViewHandle<Row>;

  /** Resolve a `Surface` inside any `@solidjs/router` 2.x component with automatic `client.park()` on unmount. */
  useSurface<Spec extends Record<string, any>, Props = void, Out = unknown>(
    surface: Surface<Spec, Props, Out>,
    options?: { readonly services?: Record<string, unknown>; readonly parkMs?: number; readonly maxParked?: number },
  ): { readonly req: any; dispose(opts?: { readonly parkMs?: number; readonly maxParked?: number }): void };

  /** One-line SSR dehydration from `@solidjs/router` 2.x's `Router.match(url)`. */
  dehydrate(
    server: IvmServer,
    routerOrMatches: SolidRouterInstanceLike | readonly SolidRouteMatchLike[],
    urlOrPath: string,
    options?: { readonly session?: unknown },
  ): Promise<ConfirmedSnapshot>;
}

/**
 * Creates a unified `@solidjs/router` 2.x <-> `@doeixd/uivm` bridge.
 *
 * Accepts either a live `IvmClient` OR a lazy getter `() => IvmClient | undefined`
 * so the exact same route module can be imported safely on BOTH SSR server and browser!
 */
export function createSolidRouterBridge<RouteTableState extends object = any>(
  clientOrGetter: IvmClient | (() => IvmClient | undefined) | undefined,
  config: SolidRouterBridgeConfig<RouteTableState> = {},
): SolidRouterBridge<RouteTableState> {
  const resolveClient = (): IvmClient => {
    const c = typeof clientOrGetter === "function" ? clientOrGetter() : clientOrGetter;
    if (!c) {
      throw new Error(
        "createSolidRouterBridge: no IvmClient available. Pass an IvmClient (or client getter) before calling client hooks.",
      );
    }
    return c;
  };

  const parkMs = config.parkMs ?? 30_000;
  const maxParked = config.maxParked ?? 12;
  const prefetchTtlMs = config.prefetchTtlMs ?? 8_000;

  return {
    route(routeConfig: any) {
      if (routeConfig && typeof routeConfig === "object" && "contract" in routeConfig && routeConfig.contract) {
        const { contract, component, cutParams, ...restConfig } = routeConfig;
        const base = createContractRouteConfig(contract, component, restConfig);
        const queryCodecs = base.info?.uivmQuery as
          | Readonly<Record<string, ContractQueryCodecLike<any>>>
          | undefined;
        const effectiveToRouteState =
          config.toRouteState ??
          (queryCodecs
            ? (ctx: {
                readonly params: Readonly<Record<string, string | undefined>>;
                readonly location: SolidRouterLocationLike;
              }) => {
                const decoded = decodeContractQuery(queryCodecs, ctx.location.search);
                const definedParams: Record<string, string> = {};
                for (const [k, v] of Object.entries(ctx.params)) {
                  if (v !== undefined) definedParams[k] = v;
                }
                return { ...decoded, ...definedParams } as RouteTableState;
              }
            : undefined);
        return withUivmRoute(
          {
            ...base,
            ...(cutParams ? { cutParams } : {}),
          } as any,
          {
            ...(clientOrGetter !== undefined ? { client: clientOrGetter } : {}),
            ...(config.routeTable ? { routeTable: config.routeTable } : {}),
            ...(effectiveToRouteState ? { toRouteState: effectiveToRouteState } : {}),
            prefetchTtlMs,
          },
        ) as any;
      }
      return withUivmRoute(routeConfig, {
        ...(clientOrGetter !== undefined ? { client: clientOrGetter } : {}),
        ...(config.routeTable ? { routeTable: config.routeTable } : {}),
        ...(config.toRouteState ? { toRouteState: config.toRouteState } : {}),
        prefetchTtlMs,
      }) as any;
    },

    preload(target, options) {
      return createSolidRoutePreload(clientOrGetter, target, {
        ...(config.routeTable ? { routeTable: config.routeTable } : {}),
        ...(config.toRouteState ? { toRouteState: config.toRouteState } : {}),
        ttlMs: prefetchTtlMs,
        ...options,
      });
    },

    sync(source) {
      syncSolidRouterState(resolveClient(), source, {
        ...(config.routeTable ? { routeTable: config.routeTable } : {}),
        ...(config.toRouteState ? { toRouteState: config.toRouteState } : {}),
        ...(config.queryTables ? { queryTables: config.queryTables } : {}),
      });
    },

    useView<Row>(view: ViewDef<any, Row>, options?: UseIvmViewOptions): SolidIvmViewHandle<Row> {
      return useIvmView<Row>(resolveClient(), view, {
        parkMs,
        maxParked,
        ...options,
      });
    },

    useSurface(surface, options) {
      return useIvmSurface(resolveClient(), surface as any, {
        parkMs,
        maxParked,
        ...options,
      });
    },

    dehydrate(server, routerOrMatches, urlOrPath, options) {
      return dehydrateSolidRouter(server, routerOrMatches, urlOrPath, {
        ...(config.routeTable ? { routeTable: config.routeTable } : {}),
        ...(config.toRouteState ? { toRouteState: config.toRouteState } : {}),
        ...(config.globalViews ? { globalViews: config.globalViews } : {}),
        ...(options?.session !== undefined ? { session: options.session } : {}),
      });
    },
  };
}
