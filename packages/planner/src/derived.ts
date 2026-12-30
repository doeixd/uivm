/**
 * Client-side derived views (`defineDerivedView`): refine, filter, or enrich an
 * existing `ViewDef` purely right of the cut line using local singletons and/or
 * secondary views — with 0 extra server cuts, 0 server round-trips on local filter
 * edits, full `AsyncResult` epistemic preservation (`waiting`, `Failure`, nested
 * `LiveStream`s), and automatic BFCache / `preload` / SSR `dehydrate` support.
 */
import {
  AsyncResult,
  Option,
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
import type { IvmClient, MountedView, MountStats, MountViewOptions } from "./client.js";
import { cleanRow } from "./collections.js";
import type { LocalSingleton, ViewDef } from "./query.js";
import {
  getSourceId,
  isComposableViewSource,
  isNativeSource,
  type AnyCollection,
  type NativeSource,
  type RowOfSource,
} from "./sources.js";
import type { SingletonState, ViewRowOf } from "./surface.js";

type NonEmptyObj<T> = [T] extends [undefined] ? {} : T;

export type DerivedSourceDef = AnyViewDef<any> | NativeSource;

type DerivedSourceRow<S> = S extends NativeSource ? RowOfSource<S> : ViewRowOf<S>;

export type DerivedContext<
  TWith extends Record<string, DerivedSourceDef> | undefined,
  TState extends Record<string, LocalSingleton<any>> | undefined,
> = {
  readonly [K in keyof NonEmptyObj<TWith>]: readonly DerivedSourceRow<NonEmptyObj<TWith>[K]>[];
} & {
  readonly [K in keyof NonEmptyObj<TState>]: Readonly<SingletonState<NonEmptyObj<TState>[K]>>;
};

export interface DerivedViewConfig<
  BaseRow,
  OutRow = BaseRow,
  TWith extends Record<string, ViewDef<any, any> | NativeSource> = Record<string, never>,
  TState extends Record<string, LocalSingleton<any>> = Record<string, never>,
> {
  readonly name: string;
  readonly from: ViewDef<any, BaseRow>;
  readonly with?: TWith;
  /** For these view aliases, expose only the successful row with the parent's
   * stream key as a zero-or-one array. Other aliases retain full snapshots. */
  readonly matchByKey?: readonly {
    [K in keyof TWith]: TWith[K] extends ViewDef<any, any> ? K : never
  }[keyof TWith][];
  readonly state?: TState;
  /** Pure client-side predicate (FR-8: `Initial` and `Failure` with matching `previousSuccess` stay visible). */
  readonly filter?: (row: Readonly<BaseRow>, ctx: DerivedContext<TWith, TState>) => boolean;
  /** Pure client-side projection / enrichment preserving `waiting`, `Failure`, and nested streams. */
  readonly map?: (row: Readonly<BaseRow>, ctx: DerivedContext<TWith, TState>) => OutRow;
}

export interface DerivedViewDef<
  BaseRow = any,
  OutRow = BaseRow,
  TWith extends Record<string, ViewDef<any, any> | NativeSource> = Record<string, never>,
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

export interface DerivedInspectSnapshot {
  readonly id: string;
  readonly name: string;
  readonly kind: "view" | "value";
  readonly sources: readonly string[];
  readonly visible?: number;
  readonly sample?: unknown;
}

interface InternalDerivedEntry {
  readonly id: string;
  readonly name: string;
  readonly kind: "view" | "value";
  readonly sources: readonly string[];
  readonly getVisible?: () => number;
  readonly getSample?: () => unknown;
}

let derivedSeq = 0;

const clientDerivedRegistry = new WeakMap<object, Set<InternalDerivedEntry>>();

function buildDerivedCtx(
  viewEntries: ReadonlyArray<readonly [string, MountedView<any>]>,
  nativeEntries: ReadonlyArray<readonly [string, AnyCollection]>,
  stateEntries: ReadonlyArray<readonly [string, ReturnType<IvmClient["singleton"]>]>,
): Record<string, unknown> {
  const ctx: Record<string, unknown> = {};
  for (const [alias, m] of viewEntries) {
    const vals: unknown[] = [];
    for (const k of m.rows.keys()) {
      const e = m.rows.get(k);
      if (e && AsyncResult.isSuccess(e)) vals.push(e.value);
    }
    ctx[alias] = vals;
  }
  for (const [alias, coll] of nativeEntries) {
    ctx[alias] = (coll.toArray as Record<string, unknown>[]).map((r) => cleanRow(r));
  }
  for (const [alias, s] of stateEntries) ctx[alias] = s.get();
  return ctx;
}

function shallowRowEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  }
  const pa = Object.getPrototypeOf(a);
  const pb = Object.getPrototypeOf(b);
  if ((pa !== Object.prototype && pa !== null) || (pb !== Object.prototype && pb !== null)) return false;
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const ak = Object.keys(ao);
  if (ak.length !== Object.keys(bo).length) return false;
  for (const k of ak) if (!(k in bo) || !Object.is(ao[k], bo[k])) return false;
  return true;
}

export function entriesEqual<A, E>(
  a: Entry<A, E>,
  b: Entry<A, E>,
  valueEq: (x: unknown, y: unknown) => boolean = shallowRowEqual,
): boolean {
  if (a === b) return true;
  if (a._tag !== b._tag || a.waiting !== b.waiting) return false;
  if (AsyncResult.isSuccess(a) && AsyncResult.isSuccess(b)) return valueEq(a.value, b.value);
  if (AsyncResult.isFailure(a) && AsyncResult.isFailure(b)) {
    if (a.cause !== b.cause) return false;
    const ap = Option.isSome(a.previousSuccess) ? a.previousSuccess.value : undefined;
    const bp = Option.isSome(b.previousSuccess) ? b.previousSuccess.value : undefined;
    return ap === bp || (Boolean(ap && bp) && entriesEqual(ap!, bp!, valueEq));
  }
  return true;
}

const unsubAny = (sub: any): void => {
  if (typeof sub === "function") sub();
  else sub?.unsubscribe?.();
};

const subNative = (coll: AnyCollection, fn: () => void): (() => void) => {
  const sub = coll.subscribeChanges(fn, { includeInitialState: false });
  return () => unsubAny(sub);
};

function registerClientDerived(client: object, entry: InternalDerivedEntry): () => void {
  let set = clientDerivedRegistry.get(client);
  if (!set) {
    set = new Set();
    clientDerivedRegistry.set(client, set);
  }
  set.add(entry);
  return () => {
    set?.delete(entry);
  };
}

/** Internal inspector helper used by `ClientRuntime.inspect()` and `@doeixd/uivm/devtools`. */
export function getClientDerivedSnapshots(client: object): readonly DerivedInspectSnapshot[] {
  const set = clientDerivedRegistry.get(client);
  if (!set || set.size === 0) return [];
  return [...set].map((e) => {
    const snap: DerivedInspectSnapshot = {
      id: e.id,
      name: e.name,
      kind: e.kind,
      sources: e.sources,
      ...(e.getVisible ? { visible: e.getVisible() } : {}),
    };
    if (e.getSample) {
      const getSample = e.getSample;
      Object.defineProperty(snap, "sample", {
        enumerable: true,
        configurable: true,
        get: () => getSample(),
      });
    }
    return snap;
  });
}

export type AnyViewDef<Row = any> = ViewDef<any, Row> | DerivedViewDef<any, Row, any, any>;

export interface DerivedValueConfig<
  Out,
  TFrom extends Record<string, DerivedSourceDef> = Record<string, never>,
  TState extends Record<string, LocalSingleton<any>> = Record<string, never>,
> {
  readonly name: string;
  readonly from?: TFrom;
  readonly state?: TState;
  readonly compute: (ctx: DerivedContext<TFrom, TState>) => Out;
  readonly equals?: (a: Out, b: Out) => boolean;
}

export interface DerivedValueDef<
  Out = any,
  TFrom extends Record<string, DerivedSourceDef> = Record<string, never>,
  TState extends Record<string, LocalSingleton<any>> = Record<string, never>,
> extends DerivedValueConfig<Out, TFrom, TState> {
  readonly __ivmDerivedValue: true;
  readonly __value?: Out;
}

export interface MountedDerivedValue<Out = any> extends LiveValue<Out> {
  readonly name: string;
  dispose(): void;
}

export function createExposedStream<Row>(
  getKeys: () => readonly string[],
  getEntry: (k: string) => Entry<Row, unknown> | undefined,
  isDisposed: () => boolean,
  listeners: Set<(deltas: readonly Delta<Row, unknown>[]) => void>,
  dispose: () => void,
  onRead?: () => void,
  orderVersion?: () => number,
): LiveStream<Row> & {
  values(): readonly Row[];
  value(key: string): Row | undefined;
  dispose(): void;
  orderVersion?: () => number;
} {
  const prep = () => {
    onRead?.();
    trackLiveStream(stream);
  };
  const stream: LiveStream<Row> & {
    values(): readonly Row[];
    value(key: string): Row | undefined;
    dispose(): void;
    orderVersion?: () => number;
  } = {
    keys: () => (prep(), isDisposed() ? [] : [...getKeys()]),
    get: (k) => (prep(), isDisposed() ? undefined : getEntry(k)),
    entries: () => {
      prep();
      const out = new Map<string, Entry<Row, unknown>>();
      if (!isDisposed()) for (const k of getKeys()) { const e = getEntry(k); if (e) out.set(k, e); }
      return out;
    },
    values: () => {
      prep();
      const out: Row[] = [];
      if (!isDisposed()) for (const k of getKeys()) { const e = getEntry(k); if (e && AsyncResult.isSuccess(e)) out.push(e.value); }
      return out;
    },
    value: (k) => {
      prep();
      if (isDisposed()) return undefined;
      const e = getEntry(k);
      return e && AsyncResult.isSuccess(e) ? e.value : undefined;
    },
    subscribe: (l) => (listeners.add(l), () => listeners.delete(l)),
    dispose,
    ...(orderVersion ? { orderVersion } : {}),
  };
  return stream;
}

export function isDerivedValue(value: unknown): value is DerivedValueDef<any, any, any> {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { __ivmDerivedValue?: unknown }).__ivmDerivedValue === true
  );
}

/** Collects all underlying server/local `ViewDef`s referenced by a `DerivedValueDef`. */
export function unwrapDerivedValueViews(def: DerivedValueDef<any, any, any>): readonly ViewDef<any, any>[] {
  const seen = new Set<string>();
  const out: ViewDef<any, any>[] = [];
  if (def.from) {
    for (const v of Object.values(def.from) as DerivedSourceDef[]) {
      if (isNativeSource(v)) continue;
      for (const base of unwrapViewDefs(v)) {
        if (!seen.has(base.name)) {
          seen.add(base.name);
          out.push(base);
        }
      }
    }
  }
  return out;
}

/**
 * Declares a client-side derived scalar value (e.g. a KPI sum, summary metric,
 * or cross-view computation) backed by one or more views, native TanStack DB
 * collections, and/or local singletons. Produces an auto-tracked `LiveValue<Out>`
 * with 0 extra server cuts.
 */
export function defineDerivedValue<
  Out,
  const TFrom extends Record<string, DerivedSourceDef> = Record<string, never>,
  const TState extends Record<string, LocalSingleton<any>> = Record<string, never>,
>(
  config: DerivedValueConfig<Out, TFrom, TState>,
): DerivedValueDef<Out, TFrom, TState> {
  return {
    ...config,
    __ivmDerivedValue: true,
  };
}

export function isDerivedView(value: unknown): value is DerivedViewDef<any, any, any, any> {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { __ivmDerived?: unknown }).__ivmDerived === true
  );
}

/** Collects all underlying server/local `ViewDef`s referenced by a `ViewDef` or `DerivedViewDef`. */
export function unwrapViewDefs(view: AnyViewDef<any>): readonly ViewDef<any, any>[] {
  const seen = new Set<string>();
  const out: ViewDef<any, any>[] = [];
  const visit = (v: AnyViewDef<any>) => {
    if (isDerivedView(v)) {
      visit(v.from);
      if (v.with) {
        for (const w of Object.values(v.with) as Array<ViewDef<any, any> | NativeSource>) {
          if (!isNativeSource(w)) visit(w);
        }
      }
      return;
    }
    let hasComposableParent = false;
    if (v.tables) {
      for (const tbl of Object.values(v.tables)) {
        if (isComposableViewSource(tbl)) {
          hasComposableParent = true;
          visit(tbl);
        }
      }
    }
    if (!hasComposableParent && !seen.has(v.name)) {
      seen.add(v.name);
      out.push(v);
    }
  };
  visit(view);
  return out;
}

/**
 * Declares a client-side derived view over a parent `ViewDef`, optional
 * secondary `with` views or native TanStack DB collections, and `state`
 * singletons (e.g. live search/status filters).
 */
export function defineDerivedView<
  BaseRow,
  OutRow = BaseRow,
  const TWith extends Record<string, ViewDef<any, any> | NativeSource> = Record<string, never>,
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
    readonly mountOptions?: MountViewOptions;
  },
): MountedDerivedView<OutRow, BaseRow> {
  const ownedMounts: MountedView<any>[] = [];
  const acquire = <R>(v: ViewDef<any, R>, mountOpts?: MountViewOptions): MountedView<R> => {
    const existing = options?.reuse?.get(v.name);
    if (existing) return existing as MountedView<R>;
    const mounted = client.mount(v, mountOpts);
    ownedMounts.push(mounted);
    return mounted;
  };

  const parent = acquire(def.from, options?.mountOptions);
  const withEntries: Array<[string, MountedView<any>]> = [];
  const keyedEntries: Array<[string, MountedView<any>]> = [];
  const withNativeEntries: Array<[string, AnyCollection]> = [];
  const withSourceNames: string[] = [];
  if (def.with) {
    for (const [alias, v] of Object.entries(def.with) as Array<[string, ViewDef<any, any> | NativeSource]>) {
      if (isNativeSource(v)) {
        const coll = client.resolveCollection(v, alias);
        withNativeEntries.push([alias, coll]);
        withSourceNames.push(getSourceId(v, alias));
      } else {
        const withMountOpts =
          options?.mountOptions?.params && v.plan.params.length > 0
            ? { params: options.mountOptions.params }
            : undefined;
        const group = def.matchByKey?.includes(alias) ? keyedEntries : withEntries;
        group.push([alias, acquire(v, withMountOpts)]);
        withSourceNames.push(v.name);
      }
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
  let cachedCtx: Record<string, unknown> | undefined;
  const getParentOrderVer = (parent.rows as { orderVersion?: () => number }).orderVersion;
  let lastParentOrderVer: number | undefined;

  const listeners = new Set<(deltas: readonly Delta<OutRow, unknown>[]) => void>();
  const oneListeners = new Set<(entry: Entry<OutRow, unknown> | undefined) => void>();
  const countListeners = new Set<(count: number) => void>();
  let lastOne: Entry<OutRow, unknown> | undefined;
  let lastCount = 0;

  const emitNotifications = (deltas: readonly Delta<OutRow, unknown>[]) => {
    if (deltas.length > 0) for (const l of [...listeners]) l(deltas);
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

  const syncOrder = (nextKeys: string[]) => {
    let changed = nextKeys.length !== orderedKeys.length;
    if (!changed) for (let i = 0; i < nextKeys.length; i++) if (nextKeys[i] !== orderedKeys[i]) { changed = true; break; }
    orderedKeys = nextKeys;
    if (changed) orderVer++;
  };

  const projectEntry = (key: string, entry: Entry<BaseRow, unknown>, ctx: Record<string, unknown>): Entry<OutRow, unknown> | undefined => {
    if (keyedEntries.length) {
      ctx = { ...ctx };
      for (const [alias, view] of keyedEntries) {
        const match = view.rows.get(key);
        ctx[alias] = match && AsyncResult.isSuccess(match) ? [match.value] : [];
      }
    }
    return def.filter && !matchesFilter(entry, (row) => def.filter!(row, ctx as any))
      ? undefined
      : def.map
        ? mapEntry(entry, (row) => def.map!(row, ctx as any))
        : (entry as unknown as Entry<OutRow, unknown>);
  };

  const recompute = (emit: boolean) => {
    if (disposed) return;
    const ctx = (cachedCtx = buildDerivedCtx(withEntries, withNativeEntries, stateEntries));
    const nextKeys: string[] = [];
    const nextEntries = new Map<string, Entry<OutRow, unknown>>();
    for (const key of parent.rows.keys()) {
      const entry = parent.rows.get(key);
      const mapped = entry ? projectEntry(key, entry, ctx) : undefined;
      if (!mapped) continue;
      nextKeys.push(key);
      nextEntries.set(key, mapped);
    }
    const deltas: Delta<OutRow, unknown>[] = [];
    const clk = clock(parent.watermark, 0);
    for (const [key, prev] of exposed) {
      if (!nextEntries.has(key)) {
        exposed.delete(key);
        deltas.push({ path: [key], value: prev, weight: -1, clock: clk });
      }
    }
    for (const [key, next] of nextEntries) {
      const prev = exposed.get(key);
      if (!prev || !entriesEqual(prev, next)) {
        exposed.set(key, next);
        deltas.push({ path: [key], value: next, weight: 1, clock: clk });
      }
    }
    syncOrder(nextKeys);
    lastParentOrderVer = getParentOrderVer?.();
    if (!emit) {
      lastCount = exposed.size;
      lastOne = orderedKeys[0] !== undefined ? exposed.get(orderedKeys[0]) : undefined;
      return;
    }
    emitNotifications(deltas);
  };

  const applyKeyDeltas = (changes: readonly Delta<unknown, unknown>[]) => {
    if (disposed || changes.length === 0) return;
    if (!cachedCtx || (def as { sort?: unknown }).sort) return recompute(true);
    const changedKeys = new Set<string>();
    for (const d of changes) {
      if (d.path.length !== 1) return recompute(true);
      changedKeys.add(d.path[0]!);
    }
    const deltas: Delta<OutRow, unknown>[] = [];
    const clk = clock(parent.watermark, 0);
    let membershipChanged = false;
    for (const key of changedKeys) {
      const entry = parent.rows.get(key);
      const prev = exposed.get(key);
      const mapped = entry ? projectEntry(key, entry, cachedCtx) : undefined;
      if (!mapped) {
        if (prev !== undefined) {
          exposed.delete(key);
          deltas.push({ path: [key], value: prev, weight: -1, clock: clk });
          membershipChanged = true;
        }
      } else if (!prev || !entriesEqual(prev, mapped)) {
        if (!prev) membershipChanged = true;
        exposed.set(key, mapped);
        deltas.push({ path: [key], value: mapped, weight: 1, clock: clk });
      }
    }
    const nextPVer = getParentOrderVer?.();
    if (membershipChanged || nextPVer === undefined || nextPVer !== lastParentOrderVer) {
      lastParentOrderVer = nextPVer;
      const nextKeys: string[] = [];
      for (const k of parent.rows.keys()) if (exposed.has(k)) nextKeys.push(k);
      syncOrder(nextKeys);
    }
    emitNotifications(deltas);
  };

  recompute(false);

  const unsubs: Array<() => void> = [parent.rows.subscribe(applyKeyDeltas)];
  for (const [, m] of keyedEntries) unsubs.push(m.rows.subscribe(applyKeyDeltas));
  for (const [, m] of withEntries) unsubs.push(m.rows.subscribe(() => recompute(true)));
  for (const [, coll] of withNativeEntries) unsubs.push(subNative(coll, () => recompute(true)));
  for (const [, s] of stateEntries) unsubs.push(s.subscribe(() => recompute(true)));

  const unregisterDerived = registerClientDerived(client, {
    id: `derived:view:${def.name}:${++derivedSeq}`,
    name: def.name,
    kind: "view",
    sources: [
      def.from.name,
      ...withSourceNames,
      ...(def.state
        ? (Object.values(def.state) as LocalSingleton<any>[])
            .map((s) => s.__ivmTable?.name)
            .filter((n): n is string => Boolean(n))
        : []),
    ],
    getVisible: () => (disposed ? 0 : exposed.size),
    getSample: () => {
      if (disposed) return [];
      const out: unknown[] = [];
      const max = Math.min(orderedKeys.length, 25);
      for (let i = 0; i < max; i++) {
        const entry = exposed.get(orderedKeys[i]!);
        if (entry && AsyncResult.isSuccess(entry)) out.push(entry.value);
      }
      return out;
    },
  });

  const disposeSelf = (parkOpts?: { readonly parkMs?: number; readonly maxParked?: number }) => {
    if (disposed) return;
    disposed = true;
    unregisterDerived();
    for (const u of unsubs.splice(0)) u();
    listeners.clear();
    oneListeners.clear();
    countListeners.clear();
    exposed.clear();
    orderedKeys = [];
    cachedCtx = undefined;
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

  const rows = createExposedStream<OutRow>(
    () => orderedKeys,
    (k) => exposed.get(k),
    () => disposed,
    listeners,
    () => disposeSelf(),
    undefined,
    () => orderVer,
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

  const dependencies = [...withEntries, ...keyedEntries];
  const readLoading = (): boolean => {
    if (disposed) return false;
    if (parent.loading.get()) return true;
    for (const [, m] of dependencies) {
      if (m.loading.get()) return true;
    }
    return false;
  };
  const loading: LiveValue<boolean> = createLiveValue(readLoading, (l) => {
    const subs = [
      parent.loading.subscribe(() => l(readLoading())),
      ...dependencies.map(([, m]) => m.loading.subscribe(() => l(readLoading()))),
    ];
    return () => {
      for (const s of subs) s();
    };
  });

  const hasMore: LiveValue<boolean> = createLiveValue(
    () => (disposed ? false : parent.hasMore.get()),
    (l) => parent.hasMore.subscribe((v) => l(disposed ? false : v)),
  );

  const expanding: LiveValue<boolean> = createLiveValue(
    () => (disposed ? false : Boolean(parent.expanding?.get())),
    (l) =>
      parent.expanding ? parent.expanding.subscribe((v) => l(disposed ? false : v)) : () => {},
  );

  return {
    cutId: `derived:${def.name}:${parent.cutId}`,
    view: def.from,
    parent,
    rows,
    values: () => rows.values(),
    value: (key: string) => rows.value(key),
    first: () => {
      const entry = one();
      return entry && AsyncResult.isSuccess(entry) ? entry.value : undefined;
    },
    one,
    count,
    loading,
    hasMore,
    expanding,
    result: parent.result,
    tx: parent.tx,
    get watermark() {
      return parent.watermark;
    },
    params: () => parent.params(),
    updateParams: (p) => parent.updateParams(p),
    loadMore: (d) => parent.loadMore(d),
    prefetchMore: (d, opts) => parent.prefetchMore(d, opts),
    warmWindow: (opts) => parent.warmWindow(opts),
    windowLimit: () => parent.windowLimit(),
    coverage: () => parent.coverage(),
    dispose: () => disposeSelf(),
    stats: (): MountStats => ({
      ...parent.stats(),
      active: !disposed,
      entries: disposed ? 0 : exposed.size,
      visible: disposed ? 0 : exposed.size,
    }),
  };
}

/**
 * Mounts a `DerivedValueDef` on `client`, reusing already-mounted views when
 * provided (e.g. inside `defineSurface`) so shared cuts stay at 1.
 */
export function mountDerivedValue<Out>(
  client: IvmClient,
  def: DerivedValueDef<Out, any, any>,
  options?: {
    readonly reuse?: ReadonlyMap<string, MountedView<any>>;
    readonly owned?: boolean;
  },
): MountedDerivedValue<Out> {
  const ownedMounts: MountedView<any>[] = [];
  const ownedDerived: MountedDerivedView<any, any>[] = [];
  const fromEntries: Array<[string, MountedView<any>]> = [];
  const fromNativeEntries: Array<[string, AnyCollection]> = [];
  const sourceNames: string[] = [];

  if (def.from) {
    for (const [alias, v] of Object.entries(def.from) as Array<[string, DerivedSourceDef]>) {
      if (isNativeSource(v)) {
        const coll = client.resolveCollection(v, alias);
        fromNativeEntries.push([alias, coll]);
        sourceNames.push(getSourceId(v, alias));
      } else {
        sourceNames.push(v.name);
        if (isDerivedView(v)) {
          const d = mountDerivedView(client, v, {
            reuse: options?.reuse,
            owned: options?.owned,
          });
          ownedDerived.push(d);
          fromEntries.push([alias, d]);
        } else {
          const existing = options?.reuse?.get(v.name);
          if (existing) {
            fromEntries.push([alias, existing]);
          } else {
            const mounted = client.mount(v);
            ownedMounts.push(mounted);
            fromEntries.push([alias, mounted]);
          }
        }
      }
    }
  }

  const stateEntries: Array<[string, ReturnType<IvmClient["singleton"]>]> = [];
  if (def.state) {
    for (const [alias, s] of Object.entries(def.state) as Array<[string, LocalSingleton<any>]>) {
      if (s.__ivmTable?.name) sourceNames.push(s.__ivmTable.name);
      stateEntries.push([alias, client.singleton(s)]);
    }
  }

  const eq = def.equals ?? Object.is;
  const listeners = new Set<(value: Out) => void>();
  let disposed = false;

  const computeNow = (): Out => def.compute(buildDerivedCtx(fromEntries, fromNativeEntries, stateEntries) as any);

  let currentValue: Out = computeNow();

  const recompute = () => {
    if (disposed) return;
    const next = computeNow();
    if (eq(currentValue, next)) return;
    currentValue = next;
    for (const l of [...listeners]) l(next);
  };

  const unsubs: Array<() => void> = [];
  for (const [, m] of fromEntries) unsubs.push(m.rows.subscribe(recompute));
  for (const [, coll] of fromNativeEntries) unsubs.push(subNative(coll, recompute));
  for (const [, s] of stateEntries) unsubs.push(s.subscribe(recompute));

  const unregisterDerived = registerClientDerived(client, {
    id: `derived:value:${def.name}:${++derivedSeq}`,
    name: def.name,
    kind: "value",
    sources: sourceNames,
    getSample: () => currentValue,
  });

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    unregisterDerived();
    for (const u of unsubs.splice(0)) u();
    listeners.clear();
    for (const d of ownedDerived.splice(0)) d.dispose();
    if (options?.owned !== false) {
      for (const m of ownedMounts.splice(0)) m.dispose();
    }
  };

  const live = createLiveValue<Out>(
    () => currentValue,
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  );

  Object.defineProperty(live, "name", {
    value: def.name,
    configurable: true,
    enumerable: true,
  });
  return Object.assign(live, {
    dispose,
  }) as MountedDerivedValue<Out>;
}
