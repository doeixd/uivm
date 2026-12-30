/**
 * SolidJS 2.0 reactive hooks for `@solidjs/router` 2.x + `@doeixd/uivm`:
 * - Zero hard dependency on `@solidjs/router` (accepts standard `useLocation()`, `useParams()`,
 *   `useRouteMatches()` reactive objects directly!)
 * - `useIvmView`: delegates to the incremental keyed adapter in `./solid.ts`, adopting
 *   `@solidjs/router` `intentPreload()` / BFCache cuts in 0ms, exposing reactive signals
 *   (`rows`, `entries`, `one`, `value`, `count`, `waiting`, plus `successKeys`, `allKeys`,
 *   `row`, `ready`, `refreshing`, `error`, `retry`), and parking cuts on `onCleanup`!
 * - `useIvmSurface`: resolves a `Surface` in Solid 2.0 components with automatic BFCache parking
 * - `syncSolidRouterState`: split Solid 2.0 `createEffect` mirroring `@solidjs/router`'s reactive
 *   location & params into a `localSingleton` route table (and optional typed query tables)
 * - `createContractRouteConfig`: lowers a `RouteContract` + Solid JSX component into a
 *   `@solidjs/router` 2.x route config preserving literal `path` types & preload/SSR metadata
 */
import {
  createEffect,
  getOwner,
  onCleanup,
  untrack,
  type Accessor,
} from "solid-js";
import type { Entry } from "@doeixd/uivm-core";
import type { SurfaceDisposeOptionsLike, SurfaceLike } from "./index.js";
import {
  useView,
  type SolidKeyedRowHandle,
  type SolidMountedViewLike,
  type SolidViewHandle,
  type SolidViewStats,
} from "./solid.js";

// ---------------------------------------------------------------------------
// Structural client / view / router types (no circular dependency on planner)
// ---------------------------------------------------------------------------

export interface MountedViewLike<Row = any> extends SolidMountedViewLike<Row> {
  readonly rows: {
    keys(): readonly string[];
    get(key: string): Entry<Row, unknown> | undefined;
    subscribe(listener: (deltas?: any) => void): () => void;
    orderVersion?(): number;
  };
  readonly one: {
    get(): Entry<Row, unknown> | undefined;
    subscribe(listener: (entry?: any) => void): () => void;
  };
  readonly count: {
    get(): number;
    subscribe(listener: (count?: any) => void): () => void;
  };
  dispose(): void;
}

export interface SolidBridgeClientLike {
  mount<Row = any>(
    viewOrName: any,
    options?: { readonly cutId?: string; readonly params?: Readonly<Record<string, unknown>> },
  ): MountedViewLike<Row>;
  park?(
    mounted: MountedViewLike<any>,
    options?: { readonly ttlMs?: number; readonly maxParked?: number },
  ): void;
  singleton<State extends object>(tableDef: any): {
    get(): Readonly<State>;
    replace(next: State): any;
  };
  onDispose?(fn: () => void): void;
}

export interface SolidRouterReactiveSource {
  /** Reactive location object from `@solidjs/router` `useLocation()`. */
  readonly location: {
    readonly pathname: string;
    readonly search: string;
    readonly hash?: string;
  };
  /** Reactive params store from `@solidjs/router` `useParams()`. */
  readonly params?: Readonly<Record<string, string | undefined>>;
  /** Optional reactive matches accessor from `@solidjs/router` `useRouteMatches()`. */
  readonly matches?: Accessor<readonly any[]>;
}

export interface UseIvmViewOptions {
  /** Keep unmounted route cuts warm in live BFCache for this many ms. Defaults to `30_000`. Set `0` to dispose immediately. */
  readonly parkMs?: number;
  /** Max live parked cuts retained in LRU cache. Defaults to `12`. */
  readonly maxParked?: number;
  /** Optional explicit or reactive view parameters. */
  readonly params?: Readonly<Record<string, unknown>> | (() => Readonly<Record<string, unknown>>);
  /** Preserve previous usable data while a compatible refresh loads. */
  readonly keepPreviousData?: boolean;
}

export interface SolidIvmViewHandle<Row> extends SolidViewHandle<Row> {
  /** Reactive array of confirmed/optimistic success row values (plug straight into `<For each={view.rows()}>`). */
  readonly rows: Accessor<readonly Row[]>;
  /** Reactive `[key, Entry<Row>]` pairs preserving `AsyncResult` waiting/failure metadata. */
  readonly entries: Accessor<readonly (readonly [string, Entry<Row, unknown>])[]>;
  /** Reactive first `Entry<Row>` (ideal for detail pages). */
  readonly one: Accessor<Entry<Row, unknown> | undefined>;
  /** Reactive unwrapped value of the first `Success` entry (or `undefined`). */
  readonly value: Accessor<Row | undefined>;
  /** Reactive row count. */
  readonly count: Accessor<number>;
  /** Reactive flag: `true` if any row in this view has `waiting: true`. */
  readonly waiting: Accessor<boolean>;
  /** Incremental ordered `Success` keys (stays reference-stable on in-place content edits!). */
  readonly successKeys: Accessor<readonly string[]>;
  /** Incremental ordered keys of all entries (`Initial`, `Success`, `Failure`). */
  readonly allKeys: Accessor<readonly string[]>;
  /** Lazily allocated per-key reactive row handle. */
  row(key: string): SolidKeyedRowHandle<Row>;
  /** `true` once initial load settles with a usable result (including confirmed empty `0` rows). */
  readonly ready: Accessor<boolean>;
  /** `true` during a param refresh / revalidation while preserving previous usable result. */
  readonly refreshing: Accessor<boolean>;
  /** Terminal initial or view-level failure error. */
  readonly error: Accessor<unknown>;
  /** Re-mounts / revalidates the view cleanly. */
  retry(): void;
  /** Underlying `@doeixd/uivm` `MountedView` handle (`tx`, `stats`, `params`, nested streams). */
  readonly mounted: MountedViewLike<Row>;
  /** Lightweight adapter diagnostics (`retainedCells`, `fullScans`). */
  stats(): SolidViewStats;
  /** Manually dispose or park this view early (normally handled automatically by Solid `onCleanup`). */
  dispose(options?: SurfaceDisposeOptionsLike): void;
}

/**
 * Mounts a `@doeixd/uivm` view inside any SolidJS 2.0 / `@solidjs/router` 2.x component:
 * - Delegates to the incremental keyed adapter in `./solid.ts` (zero full-array rescanning on 1-row edits!)
 * - Adopts any warm cut preloaded by `@solidjs/router`'s `preload` or parked in BFCache (0ms, 0 extra subscribes!)
 * - Exposes fine-grained Solid 2.0 signals (`rows`, `entries`, `one`, `value`, `count`, `waiting`, `successKeys`, `row`, `ready`, `refreshing`, `error`)
 * - Automatically parks the cut in `client.park()` on `onCleanup` when the route unmounts!
 */
export function useIvmView<Row = any>(
  client: SolidBridgeClientLike,
  view: any,
  options: UseIvmViewOptions = {},
): SolidIvmViewHandle<Row> {
  return useView<Row>(view, {
    client,
    parkMs: options.parkMs ?? 30_000,
    maxParked: options.maxParked ?? 12,
    ...(options.params !== undefined ? { params: options.params } : {}),
    ...(options.keepPreviousData !== undefined
      ? { keepPreviousData: options.keepPreviousData }
      : {}),
  }) as SolidIvmViewHandle<Row>;
}

/**
 * Resolves a `@doeixd/uivm` `Surface` inside a SolidJS 2.0 / `@solidjs/router` 2.x component
 * and automatically parks its views into live BFCache on `onCleanup`.
 */
export function useIvmSurface<Req>(
  client: SolidBridgeClientLike,
  surface: SurfaceLike<Req, any>,
  options?: {
    readonly services?: Record<string, unknown>;
    readonly parkMs?: number;
    readonly maxParked?: number;
  },
): { readonly req: Req; dispose(opts?: SurfaceDisposeOptionsLike): void } {
  const parkMs = options?.parkMs ?? 30_000;
  const maxParked = options?.maxParked ?? 12;
  const resolved = surface.resolve(
    client,
    options?.services !== undefined ? { services: options.services } : undefined,
  );
  let disposed = false;
  const dispose = (disposeOpts?: SurfaceDisposeOptionsLike) => {
    if (disposed) return;
    disposed = true;
    const ttl = disposeOpts?.parkMs ?? parkMs;
    const max = disposeOpts?.maxParked ?? maxParked;
    resolved.dispose(ttl > 0 ? { parkMs: ttl, maxParked: max } : undefined);
  };
  if (getOwner()) onCleanup(() => dispose());
  return { req: resolved.req, dispose };
}

// ---------------------------------------------------------------------------
// RouteContract -> `@solidjs/router` 2.x config helper (`createContractRouteConfig`)
// ---------------------------------------------------------------------------

export interface ContractQueryCodecLike<T = unknown> {
  readonly key?: string;
  readonly defaultValue: T;
  decode(raw: string | null, all: readonly string[]): T;
  encode?(value: T): string | readonly string[] | null;
}

export interface SolidRouterContractLike<Path extends string = string> {
  readonly path: Path;
  readonly routeId?: string;
  toRouteDef?(): {
    readonly id?: string;
    readonly path: Path;
    readonly query?: Readonly<Record<string, ContractQueryCodecLike<any>>>;
    readonly views?: readonly any[];
    readonly surface?: any;
    readonly head?: any;
    readonly children?: readonly any[];
  };
  toSurface?(): any;
}

/**
 * Decodes a URL search string (or full URL) using a `RouteContract`'s `.query(...)`
 * codec map, safely falling back to each codec's `defaultValue` when a param is
 * missing, invalid, or throws during decoding.
 */
export function decodeContractQuery(
  queryCodecs: Readonly<Record<string, ContractQueryCodecLike<any>>> | undefined,
  searchOrUrl: string | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!queryCodecs) return out;
  let search = searchOrUrl ?? "";
  const hashIdx = search.indexOf("#");
  if (hashIdx >= 0) search = search.slice(0, hashIdx);
  if (search && !search.startsWith("?")) {
    const qIdx = search.indexOf("?");
    if (qIdx >= 0) search = search.slice(qIdx);
    else if (search.startsWith("/") || /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(search)) search = "";
    else search = `?${search}`;
  }
  const sp = new URLSearchParams(search);
  for (const [field, codec] of Object.entries(queryCodecs)) {
    const paramKey = codec.key ?? field;
    const raw = sp.get(paramKey);
    const all = sp.getAll(paramKey);
    try {
      out[field] = codec.decode(raw, all);
    } catch {
      out[field] = codec.defaultValue;
    }
  }
  return out;
}

export interface ContractRouteConfigOptions {
  readonly preload?: (args: any) => any;
  readonly info?: Readonly<Record<string, unknown>>;
  readonly views?: readonly any[];
  readonly surface?: any;
  readonly cutParams?: (params: Readonly<Record<string, string | undefined>>, location: any) => any;
  readonly children?: readonly any[];
  readonly [key: string]: any;
}

export type ContractRouteConfigResult<
  Path extends string,
  TComponent,
  TExtra extends ContractRouteConfigOptions = {},
> = Omit<TExtra, "views" | "surface" | "cutParams" | "info"> & {
  readonly path: Path;
  readonly component: TComponent;
  readonly views?: readonly any[];
  readonly surface?: any;
  readonly cutParams?: ContractRouteConfigOptions["cutParams"];
  readonly preload?: (args: any) => any;
  readonly children?: readonly any[];
  readonly info: Readonly<Record<string, unknown>>;
};

/**
 * Lowers a UIVM `RouteContract` + Solid JSX `component` into a `@solidjs/router` 2.x
 * route config object consumable directly by `withUivmRoute` / `bridge.route`:
 * - Preserves exact literal `path` type for `@solidjs/router`'s `Router.paths`
 * - Extracts data-only preloadable `views` (and `surface` if present) WITHOUT invoking any `h` renderer
 * - Attaches `info.uivmContract` & `info.uivmRouteId` for route metadata and DevTools correlation
 */
export function createContractRouteConfig<
  const Path extends string,
  TComponent,
  const TExtra extends ContractRouteConfigOptions = {},
>(
  contract: SolidRouterContractLike<Path>,
  component: TComponent,
  options?: TExtra,
): ContractRouteConfigResult<Path, TComponent, TExtra> {
  const {
    views: extraViews,
    surface: extraSurface,
    cutParams,
    info,
    preload,
    children,
    ...rest
  } = (options ?? {}) as ContractRouteConfigOptions;

  const routeDef = typeof contract.toRouteDef === "function" ? contract.toRouteDef() : undefined;
  const contractViews: any[] = [];
  const seenViewNames = new Set<string>();

  const pushView = (v: any) => {
    if (!v || typeof v !== "object") return;
    const name = typeof v.name === "string" ? v.name : undefined;
    if (name) {
      if (seenViewNames.has(name)) return;
      seenViewNames.add(name);
    }
    contractViews.push(v);
  };

  if (Array.isArray(routeDef?.views)) {
    for (const v of routeDef.views) pushView(v);
  }
  if (Array.isArray(extraViews)) {
    for (const v of extraViews) pushView(v);
  }

  // Fallback to data-only `contract.toSurface().requires.views` if `toRouteDef()` didn't provide views
  let extractedSurface = extraSurface;
  if (contractViews.length === 0 && !extractedSurface && typeof contract.toSurface === "function") {
    const dataSurface = contract.toSurface();
    const reqViews = dataSurface?.requires?.views;
    if (reqViews && typeof reqViews === "object") {
      for (const v of Object.values(reqViews)) pushView(v);
    }
    if (contractViews.length === 0) {
      extractedSurface = dataSurface;
    }
  }

  return {
    ...rest,
    path: contract.path,
    component,
    ...(contractViews.length > 0 ? { views: contractViews } : {}),
    ...(extractedSurface ? { surface: extractedSurface } : {}),
    ...(cutParams ? { cutParams } : {}),
    ...(preload ? { preload } : {}),
    ...(children ? { children } : {}),
    info: {
      ...(info ?? {}),
      uivmContract: contract,
      ...(contract.routeId ? { uivmRouteId: contract.routeId } : {}),
      ...(routeDef?.query ? { uivmQuery: routeDef.query } : {}),
      ...(routeDef?.head ? { uivmHead: routeDef.head } : {}),
    },
  } as unknown as ContractRouteConfigResult<Path, TComponent, TExtra>;
}

// ---------------------------------------------------------------------------
// Reactive `@solidjs/router` -> `localSingleton` sync
// ---------------------------------------------------------------------------

export interface SyncSolidRouterOptions<RouteTableState extends object = any> {
  /** Local singleton table kept in sync with `@solidjs/router`'s reactive location & params. */
  readonly routeTable?: any;
  /** Map `{ params, location, matches }` into `routeTable`'s state. */
  readonly toRouteState?: (ctx: {
    readonly params: Readonly<Record<string, string | undefined>>;
    readonly location: { readonly pathname: string; readonly search: string; readonly hash?: string };
    readonly matches?: readonly any[];
  }) => RouteTableState;
  /** Optional `UrlStateDef` tables (from `defineUrlState`) to parse & sync from `location.search`. */
  readonly queryTables?: readonly {
    readonly table: any;
    parse(url: string): any;
  }[];
}

/**
 * Call once inside your `@solidjs/router` 2.x root layout:
 * ```tsx
 * <Router>
 *   {(props) => {
 *     syncSolidRouterState(client, { location: useLocation(), params: useParams() }, { routeTable: route });
 *     return <Shell>{props.children}</Shell>;
 *   }}
 * </Router>
 * ```
 * Synchronously hydrates `routeTable` (and optional `queryTables`) before child routes mount,
 * then keeps them in sync on every navigation using a SolidJS 2.0 split `createEffect`.
 */
export function syncSolidRouterState<RouteTableState extends object = any>(
  client: SolidBridgeClientLike,
  source: SolidRouterReactiveSource,
  options: SyncSolidRouterOptions<RouteTableState>,
): void {
  const routeSingleton = options.routeTable ? client.singleton<RouteTableState>(options.routeTable) : undefined;
  const queryBindings = (options.queryTables ?? []).map((def) => ({
    def,
    singleton: client.singleton<any>(def.table),
  }));

  const readSource = () => {
    const pathname = source.location.pathname;
    const search = source.location.search ?? "";
    const hash = source.location.hash ?? "";
    const params: Record<string, string | undefined> = {};
    if (source.params) {
      for (const k of Object.keys(source.params)) {
        params[k] = source.params[k];
      }
    }
    const matches = source.matches ? source.matches() : undefined;
    return { location: { pathname, search, hash }, params, matches };
  };

  const managedParamKeys = new Set<string>();

  const serializeMatches = (matches: readonly any[] | undefined): { readonly sig: string; readonly exact: boolean } => {
    if (!matches) return { sig: "", exact: true };
    try {
      return { sig: JSON.stringify(matches), exact: true };
    } catch {
      return {
        sig: matches.map((m) => `${String(m?.id ?? m?.path ?? m?.pattern ?? "")}:${JSON.stringify(m?.params ?? null)}`).join(","),
        exact: false,
      };
    }
  };

  const serializeParamsSig = (params: Readonly<Record<string, string | undefined>>): string => {
    const keys = Object.keys(params).sort();
    return keys.map((k) => `${JSON.stringify(k)}:${params[k] === undefined ? "u" : JSON.stringify(params[k])}`).join(",");
  };

  let lastSignature = "";
  let lastMatchesRef: readonly any[] | undefined;
  let lastMatchesExact = true;

  const applySnapshot = (snap: ReturnType<typeof readSource>) => {
    const mInfo = serializeMatches(snap.matches);
    const sig = `${snap.location.pathname}|${snap.location.search}|${snap.location.hash}|${serializeParamsSig(snap.params)}|${mInfo.sig}`;
    const matchesRefChanged = (!mInfo.exact || !lastMatchesExact) && snap.matches !== lastMatchesRef;
    if (sig === lastSignature && !matchesRefChanged) return;
    lastSignature = sig;
    lastMatchesRef = snap.matches;
    lastMatchesExact = mInfo.exact;

    if (routeSingleton) {
      let nextState: RouteTableState;
      if (options.toRouteState) {
        nextState = options.toRouteState(snap);
      } else {
        const merged: Record<string, unknown> = { ...routeSingleton.get() };
        for (const k of managedParamKeys) {
          if (!(k in snap.params) || snap.params[k] === undefined) {
            delete merged[k];
          }
        }
        for (const [k, v] of Object.entries(snap.params)) {
          managedParamKeys.add(k);
          if (v !== undefined) merged[k] = v;
          else delete merged[k];
        }
        nextState = merged as RouteTableState;
      }
      routeSingleton.replace(nextState);
    }

    if (queryBindings.length > 0) {
      const url = `${snap.location.pathname}${snap.location.search}`;
      for (const { def, singleton } of queryBindings) {
        singleton.replace(def.parse(url));
      }
    }
  };

  // Hydrate synchronously on initial setup (untracked to respect Solid 2.0 strict read rules!)
  // so child route components calling `useIvmView` immediately see the active route params!
  applySnapshot(untrack(() => readSource()));

  // Split SolidJS 2.0 effect: compute tracks router signals, apply writes localSingleton tables
  createEffect(
    () => readSource(),
    (snap) => {
      applySnapshot(snap);
    },
  );
}
