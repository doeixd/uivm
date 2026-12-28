/**
 * Client-side derived views (`defineDerivedView`): refine, filter, or enrich an
 * existing `ViewDef` purely right of the cut line using local singletons and/or
 * secondary views — with 0 extra server cuts, 0 server round-trips on local filter
 * edits, full `AsyncResult` epistemic preservation (`waiting`, `Failure`, nested
 * `LiveStream`s), and automatic BFCache / `preload` / SSR `dehydrate` support.
 */
import {
  AsyncResult,
  clock,
  createLiveValue,
  mapEntry,
  matchesFilter,
  trackLiveStream,
  type Delta,
  type Entry,
  type LiveStream,
  type LiveValue,
} from "@doeixd/uivm-core";
import type { IvmClient, MountedView, MountStats } from "./client.js";
import type { LocalSingleton, ViewDef } from "./query.js";
import type { SingletonState, ViewRowOf } from "./surface.js";

type NonEmptyObj<T> = [T] extends [undefined] ? {} : T;

export type DerivedContext<
  TWith extends Record<string, ViewDef<any, any>> | undefined,
  TState extends Record<string, LocalSingleton<any>> | undefined,
> = {
  readonly [K in keyof NonEmptyObj<TWith>]: readonly ViewRowOf<NonEmptyObj<TWith>[K]>[];
} & {
  readonly [K in keyof NonEmptyObj<TState>]: Readonly<SingletonState<NonEmptyObj<TState>[K]>>;
};

export interface DerivedViewConfig<
  BaseRow,
  OutRow = BaseRow,
  TWith extends Record<string, ViewDef<any, any>> = Record<string, never>,
  TState extends Record<string, LocalSingleton<any>> = Record<string, never>,
> {
  readonly name: string;
  readonly from: ViewDef<any, BaseRow>;
  readonly with?: TWith;
  readonly state?: TState;
  /** Pure client-side predicate (FR-8: `Initial` and `Failure` with matching `previousSuccess` stay visible). */
  readonly filter?: (row: Readonly<BaseRow>, ctx: DerivedContext<TWith, TState>) => boolean;
  /** Pure client-side projection / enrichment preserving `waiting`, `Failure`, and nested streams. */
  readonly map?: (row: Readonly<BaseRow>, ctx: DerivedContext<TWith, TState>) => OutRow;
}

export interface DerivedViewDef<
  BaseRow = any,
  OutRow = BaseRow,
  TWith extends Record<string, ViewDef<any, any>> = Record<string, never>,
  TState extends Record<string, LocalSingleton<any>> = Record<string, never>,
> extends DerivedViewConfig<BaseRow, OutRow, TWith, TState> {
  readonly __ivmDerived: true;
  readonly __baseRow?: BaseRow;
  readonly __row?: OutRow;
}

export interface MountedDerivedView<OutRow = any, BaseRow = any> extends MountedView<OutRow> {
  /** Underlying parent `MountedView` (e.g. for reading unfiltered `parent.count()`). */
  readonly parent: MountedView<BaseRow>;
}

export type AnyViewDef<Row = any> = ViewDef<any, Row> | DerivedViewDef<any, Row, any, any>;

export function isDerivedView(value: unknown): value is DerivedViewDef<any, any, any, any> {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { __ivmDerived?: unknown }).__ivmDerived === true
  );
}

/** Collects all underlying server/local `ViewDef`s referenced by a `ViewDef` or `DerivedViewDef`. */
export function unwrapViewDefs(view: AnyViewDef<any>): readonly ViewDef<any, any>[] {
  if (!isDerivedView(view)) return [view];
  const out: ViewDef<any, any>[] = [view.from];
  if (view.with) {
    for (const v of Object.values(view.with) as ViewDef<any, any>[]) out.push(v);
  }
  return out;
}

/**
 * Declares a client-side derived view over a parent `ViewDef`, optional
 * secondary `with` views (e.g. grouped aggregates), and `state` singletons
 * (e.g. live search/status filters).
 */
export function defineDerivedView<
  BaseRow,
  OutRow = BaseRow,
  const TWith extends Record<string, ViewDef<any, any>> = Record<string, never>,
  const TState extends Record<string, LocalSingleton<any>> = Record<string, never>,
>(
  config: DerivedViewConfig<BaseRow, OutRow, TWith, TState>,
): DerivedViewDef<BaseRow, OutRow, TWith, TState> {
  return {
    ...config,
    __ivmDerived: true,
  };
}

/**
 * Mounts a `DerivedViewDef` on `client`, optionally reusing already-mounted
 * `ViewDef` instances (e.g. inside `defineSurface`) so shared server cuts stay at 1.
 */
export function mountDerivedView<BaseRow, OutRow>(
  client: IvmClient,
  def: DerivedViewDef<BaseRow, OutRow, any, any>,
  options?: {
    readonly reuse?: ReadonlyMap<string, MountedView<any>>;
    readonly owned?: boolean;
  },
): MountedDerivedView<OutRow, BaseRow> {
  const ownedMounts: MountedView<any>[] = [];
  const acquire = <R>(v: ViewDef<any, R>): MountedView<R> => {
    const existing = options?.reuse?.get(v.name);
    if (existing) return existing as MountedView<R>;
    const mounted = client.mount(v);
    ownedMounts.push(mounted);
    return mounted;
  };

  const parent = acquire(def.from);
  const withEntries: Array<[string, MountedView<any>]> = [];
  if (def.with) {
    for (const [alias, v] of Object.entries(def.with) as Array<[string, ViewDef<any, any>]>) {
      withEntries.push([alias, acquire(v)]);
    }
  }
  const stateEntries: Array<[string, ReturnType<IvmClient["singleton"]>]> = [];
  if (def.state) {
    for (const [alias, s] of Object.entries(def.state) as Array<[string, LocalSingleton<any>]>) {
      stateEntries.push([alias, client.singleton(s)]);
    }
  }

  let orderedKeys: string[] = [];
  const exposed = new Map<string, Entry<OutRow, unknown>>();
  let orderVer = 0;
  let disposed = false;

  const listeners = new Set<(deltas: readonly Delta<OutRow, unknown>[]) => void>();
  const oneListeners = new Set<(entry: Entry<OutRow, unknown> | undefined) => void>();
  const countListeners = new Set<(count: number) => void>();
  let lastOne: Entry<OutRow, unknown> | undefined;
  let lastCount = 0;

  const buildCtx = (): Record<string, unknown> => {
    const ctx: Record<string, unknown> = {};
    for (const [alias, m] of withEntries) {
      const vals: unknown[] = [];
      for (const k of m.rows.keys()) {
        const e = m.rows.get(k);
        if (e && AsyncResult.isSuccess(e)) vals.push(e.value);
      }
      ctx[alias] = vals;
    }
    for (const [alias, s] of stateEntries) {
      ctx[alias] = s.get();
    }
    return ctx;
  };

  const recompute = (emit: boolean) => {
    if (disposed) return;
    const ctx = buildCtx();
    const nextKeys: string[] = [];
    const nextEntries = new Map<string, Entry<OutRow, unknown>>();

    for (const key of parent.rows.keys()) {
      const entry = parent.rows.get(key);
      if (!entry) continue;
      if (def.filter && !matchesFilter(entry, (row) => def.filter!(row, ctx as any))) {
        continue;
      }
      const mapped: Entry<OutRow, unknown> = def.map
        ? mapEntry(entry, (row) => def.map!(row, ctx as any))
        : (entry as unknown as Entry<OutRow, unknown>);
      nextKeys.push(key);
      nextEntries.set(key, mapped);
    }

    const deltas: Delta<OutRow, unknown>[] = [];
    const clk = clock(parent.watermark, 0);
    let orderChanged = nextKeys.length !== orderedKeys.length;
    if (!orderChanged) {
      for (let i = 0; i < nextKeys.length; i++) {
        if (nextKeys[i] !== orderedKeys[i]) {
          orderChanged = true;
          break;
        }
      }
    }

    for (const [key, prev] of exposed) {
      if (!nextEntries.has(key)) {
        exposed.delete(key);
        deltas.push({ path: [key], value: prev, weight: -1, clock: clk });
      }
    }
    for (const [key, next] of nextEntries) {
      const prev = exposed.get(key);
      if (prev !== next) {
        exposed.set(key, next);
        deltas.push({ path: [key], value: next, weight: 1, clock: clk });
      }
    }

    orderedKeys = nextKeys;
    if (orderChanged) orderVer++;

    if (!emit) {
      lastCount = exposed.size;
      lastOne = orderedKeys[0] !== undefined ? exposed.get(orderedKeys[0]) : undefined;
      return;
    }
    if (deltas.length > 0) {
      for (const l of [...listeners]) l(deltas);
    }
    const nextCount = exposed.size;
    if (nextCount !== lastCount) {
      lastCount = nextCount;
      for (const l of [...countListeners]) l(nextCount);
    }
    const nextOne = orderedKeys[0] !== undefined ? exposed.get(orderedKeys[0]) : undefined;
    if (nextOne !== lastOne) {
      lastOne = nextOne;
      for (const l of [...oneListeners]) l(nextOne);
    }
  };

  recompute(false);

  const unsubs: Array<() => void> = [parent.rows.subscribe(() => recompute(true))];
  for (const [, m] of withEntries) unsubs.push(m.rows.subscribe(() => recompute(true)));
  for (const [, s] of stateEntries) unsubs.push(s.subscribe(() => recompute(true)));

  const disposeSelf = (parkOpts?: { readonly parkMs?: number; readonly maxParked?: number }) => {
    if (disposed) return;
    disposed = true;
    for (const u of unsubs.splice(0)) u();
    listeners.clear();
    oneListeners.clear();
    countListeners.clear();
    exposed.clear();
    orderedKeys = [];
    if (options?.owned !== false) {
      for (const m of ownedMounts.splice(0)) {
        if (parkOpts?.parkMs && parkOpts.parkMs > 0) {
          client.park(m, parkOpts);
        } else {
          m.dispose();
        }
      }
    }
  };

  const rows: LiveStream<OutRow> & { dispose(): void; orderVersion(): number } = Object.assign(
    {
      keys: () => {
        trackLiveStream(rows);
        return disposed ? [] : [...orderedKeys];
      },
      get: (key: string) => {
        trackLiveStream(rows);
        return disposed ? undefined : exposed.get(key);
      },
      entries: () => {
        trackLiveStream(rows);
        const out = new Map<string, Entry<OutRow, unknown>>();
        if (disposed) return out;
        for (const k of orderedKeys) {
          const e = exposed.get(k);
          if (e) out.set(k, e);
        }
        return out;
      },
      subscribe: (listener: (deltas: readonly Delta<OutRow, unknown>[]) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      dispose: () => disposeSelf(),
    },
    { orderVersion: () => orderVer },
  );

  const one: LiveValue<Entry<OutRow, unknown> | undefined> = createLiveValue(
    () => (disposed || orderedKeys[0] === undefined ? undefined : exposed.get(orderedKeys[0])),
    (l) => {
      oneListeners.add(l);
      return () => oneListeners.delete(l);
    },
  );

  const count: LiveValue<number> = createLiveValue(
    () => (disposed ? 0 : exposed.size),
    (l) => {
      countListeners.add(l);
      return () => countListeners.delete(l);
    },
  );

  return {
    cutId: `derived:${def.name}:${parent.cutId}`,
    view: def.from,
    parent,
    rows,
    one,
    count,
    result: parent.result,
    tx: parent.tx,
    get watermark() {
      return parent.watermark;
    },
    params: () => parent.params(),
    updateParams: (p) => parent.updateParams(p),
    loadMore: (d) => parent.loadMore(d),
    windowLimit: () => parent.windowLimit(),
    dispose: () => disposeSelf(),
    stats: (): MountStats => ({
      ...parent.stats(),
      active: !disposed,
      entries: disposed ? 0 : exposed.size,
      visible: disposed ? 0 : exposed.size,
    }),
  };
}
