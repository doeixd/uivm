/**
 * SolidJS 2.0 reactive hooks for `@solidjs/router` 2.x + `@doeixd/uivm`:
 * - Zero hard dependency on `@solidjs/router` (accepts standard `useLocation()`, `useParams()`,
 *   `useRouteMatches()` reactive objects directly!)
 * - `useIvmView`: mounts a `@doeixd/uivm` view inside any Solid 2.0 JSX route component,
 *   adopts `@solidjs/router` `intentPreload()` / BFCache cuts in 0ms, exposes reactive signals
 *   (`rows`, `entries`, `one`, `value`, `count`, `waiting`), and parks cuts on `onCleanup`!
 * - `useIvmSurface`: resolves a `Surface` in Solid 2.0 components with automatic BFCache parking
 * - `syncSolidRouterState`: split Solid 2.0 `createEffect` mirroring `@solidjs/router`'s reactive
 *   location & params into a `localSingleton` route table (and optional typed query tables)
 */
import {
  createEffect,
  createSignal,
  flush,
  onCleanup,
  runWithOwner,
  untrack,
  type Accessor,
} from "solid-js";
import { AsyncResult, type Entry } from "@doeixd/uivm-core";
import type { SurfaceDisposeOptionsLike, SurfaceLike } from "./index.js";

// ---------------------------------------------------------------------------
// Structural client / view / router types (no circular dependency on planner)
// ---------------------------------------------------------------------------

export interface MountedViewLike<Row = any> {
  readonly rows: {
    keys(): readonly string[];
    get(key: string): Entry<Row, unknown> | undefined;
    subscribe(listener: () => void): () => void;
  };
  readonly one: {
    get(): Entry<Row, unknown> | undefined;
    subscribe(listener: () => void): () => void;
  };
  readonly count: {
    get(): number;
    subscribe(listener: () => void): () => void;
  };
  dispose(): void;
}

export interface SolidBridgeClientLike {
  mount<Row = any>(viewOrName: any, options?: { cutId?: string }): MountedViewLike<Row>;
  park?(mounted: MountedViewLike<any>, options?: { readonly ttlMs?: number; readonly maxParked?: number }): void;
  singleton<State extends object>(tableDef: any): {
    get(): Readonly<State>;
    replace(next: State): any;
  };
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
}

export interface SolidIvmViewHandle<Row> {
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
  /** Underlying `@doeixd/uivm` `MountedView` handle (`tx`, `stats`, `params`, nested streams). */
  readonly mounted: MountedViewLike<Row>;
  /** Manually dispose or park this view early (normally handled automatically by Solid `onCleanup`). */
  dispose(options?: SurfaceDisposeOptionsLike): void;
}

/**
 * Mounts a `@doeixd/uivm` view inside any SolidJS 2.0 / `@solidjs/router` 2.x component:
 * - Adopts any warm cut preloaded by `@solidjs/router`'s `preload` or parked in BFCache (0ms, 0 extra subscribes!)
 * - Exposes fine-grained Solid 2.0 signals (`rows`, `entries`, `one`, `value`, `count`, `waiting`)
 * - Automatically parks the cut in `client.park()` on `onCleanup` when the route unmounts!
 */
export function useIvmView<Row = any>(
  client: SolidBridgeClientLike,
  view: any,
  options: UseIvmViewOptions = {},
): SolidIvmViewHandle<Row> {
  const parkMs = options.parkMs ?? 30_000;
  const maxParked = options.maxParked ?? 12;
  const mounted = client.mount<Row>(view);

  const readSnapshot = () => {
    const keys = mounted.rows.keys();
    const entries: Array<readonly [string, Entry<Row, unknown>]> = [];
    const rows: Row[] = [];
    let waiting = false;
    for (const k of keys) {
      const entry = mounted.rows.get(k);
      if (!entry) continue;
      entries.push([k, entry] as const);
      if (entry.waiting) waiting = true;
      if (AsyncResult.isSuccess(entry)) rows.push(entry.value);
    }
    const one = mounted.one.get();
    const value = one && AsyncResult.isSuccess(one) ? one.value : undefined;
    return { rows, entries, one, value, count: keys.length, waiting };
  };

  const initial = readSnapshot();
  const [rows, setRows] = createSignal<readonly Row[]>(initial.rows, { equals: false });
  const [entries, setEntries] = createSignal<readonly (readonly [string, Entry<Row, unknown>])[]>(
    initial.entries,
    { equals: false },
  );
  const [one, setOne] = createSignal<Entry<Row, unknown> | undefined>(initial.one, {
    equals: false,
  });
  const value: Accessor<Row | undefined> = () => {
    const cur = one();
    return cur && AsyncResult.isSuccess(cur) ? cur.value : undefined;
  };
  const [count, setCount] = createSignal<number>(initial.count);
  const [waiting, setWaiting] = createSignal<boolean>(initial.waiting);

  let disposed = false;
  let flushQueued = false;

  const sync = () => {
    if (disposed) return;
    const snap = readSnapshot();
    runWithOwner(null, () => {
      setRows(snap.rows);
      setEntries(snap.entries);
      setOne(snap.one);
      setCount(snap.count);
      setWaiting(snap.waiting);
    });
    if (!flushQueued) {
      flushQueued = true;
      queueMicrotask(() => {
        flushQueued = false;
        if (!disposed) flush();
      });
    }
  };

  const unsub = mounted.rows.subscribe(sync);

  const dispose = (disposeOpts?: SurfaceDisposeOptionsLike) => {
    if (disposed) return;
    disposed = true;
    unsub();
    const ttl = disposeOpts?.parkMs ?? parkMs;
    const max = disposeOpts?.maxParked ?? maxParked;
    if (ttl > 0 && typeof client.park === "function") {
      client.park(mounted, { ttlMs: ttl, maxParked: max });
    } else {
      mounted.dispose();
    }
  };

  onCleanup(() => dispose());

  return { rows, entries, one, value, count, waiting, mounted, dispose };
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
  onCleanup(() => dispose());
  return { req: resolved.req, dispose };
}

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

  let lastSignature = "";
  const applySnapshot = (snap: ReturnType<typeof readSource>) => {
    const sig = `${snap.location.pathname}|${snap.location.search}|${JSON.stringify(snap.params)}`;
    if (sig === lastSignature) return;
    lastSignature = sig;

    if (routeSingleton) {
      const nextState = options.toRouteState
        ? options.toRouteState(snap)
        : ({ ...routeSingleton.get(), ...snap.params } as RouteTableState);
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
