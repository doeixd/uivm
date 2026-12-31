/**
 * First-class, router-free SolidJS 2.0 JSX adapter (`@doeixd/uivm/solid`).
 *
 * Strictly zero runtime dependency on `@tanstack/db`, `@doeixd/uivm-planner`,
 * `@solidjs/router`, DOM `h` helpers, or Vite — depends ONLY on `solid-js` and
 * `@doeixd/uivm-core` using structural contracts.
 *
 * Exports:
 * - `createSolidHooks`, `UivmProvider`, `UivmClientContext`, `useClient`
 * - `useView`, `adaptMountedView` (incremental keyed cells + lazy `rows()`/`entries()` + ref-counted shared mount pool)
 * - `useSurface` (data-only `Surface` / `RouteContract` resolution without invoking any `h` renderer)
 * - `createSolidForm` (JSX-native spread props adapter for `HeadlessForm` / `ModelFormDef`)
 */
import {
  createContext,
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  flush,
  getObserver,
  getOwner,
  onCleanup as solidOnCleanup,
  runWithOwner,
  untrack,
  useContext,
  type Accessor,
  type Context,
  type Owner,
  type Setter,
} from "solid-js";
import {
  AsyncResult,
  Cause,
  Option,
  isIvmValidationError,
  setReactiveBridge,
  hasReactiveBridge,
  type Delta,
  type Entry,
  type LiveSubscribable,
  type StreamSubscribable,
  type ValidationIssue,
} from "@doeixd/uivm-core";
import { createViewDemand } from "./view-demand.js";

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const hasOwn = Object.prototype.hasOwnProperty;
const freeze = Object.freeze;
const runNull = <T,>(fn: () => T): T => runWithOwner(null, fn);
const pickDef = (src: Record<string, any> | undefined, keys: string): Record<string, any> => {
  const out: Record<string, any> = {};
  if (src) for (const k of keys.split(" ")) if (src[k] !== undefined) out[k] = src[k];
  return out;
};

function safeOnCleanup(fn: () => void): void {
  if (getOwner()) solidOnCleanup(fn);
}

function unwrapCauseError(cause: Cause.Cause<unknown>): unknown {
  const o = Cause.findErrorOption(cause);
  return Option.isSome(o) ? o.value : Cause.squash(cause);
}

function entryShallowEqual<Row>(a: Entry<Row, unknown> | undefined, b: Entry<Row, unknown> | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a._tag !== b._tag || a.waiting !== b.waiting) return false;
  if (AsyncResult.isSuccess(a) && AsyncResult.isSuccess(b)) return Object.is(a.value, b.value);
  return AsyncResult.isFailure(a) && AsyncResult.isFailure(b) ? Object.is(a.cause, b.cause) && Object.is(a.previousSuccess, b.previousSuccess) : true;
}

const arrayShallowEqual = <T,>(a: readonly T[], b: readonly T[]): boolean =>
  a === b || (a.length === b.length && a.every((v, i) => Object.is(v, b[i])));

const shallowEqualRecord = (a: Readonly<Record<string, unknown>>, b: Readonly<Record<string, unknown>>): boolean => {
  const ak = Object.keys(a);
  return ak.length === Object.keys(b).length && ak.every((k) => hasOwn.call(b, k) && Object.is(a[k], b[k]));
};

const hasAccessorParamValues = (raw: unknown): boolean =>
  Boolean(raw && typeof raw === "object" && Object.values(raw as Record<string, unknown>).some((v) => typeof v === "function" && v.length === 0));

function serializeCanonical(val: unknown, seen: Set<object>): string | null {
  if (val === undefined) return "u";
  if (val === null) return "n";
  const t = typeof val;
  if (t === "boolean") return val ? "t" : "f";
  if (t === "number") return Object.is(val, -0) ? "d:-0" : `d:${val}`;
  if (t === "string") return `s:${JSON.stringify(val)}`;
  if (t === "bigint") return `b:${val}`;
  if (t !== "object") return null;
  const o = val as object;
  if (o instanceof Date) return `D:${+o}`;
  if (o instanceof RegExp) return `R:${o}`;
  if (seen.has(o)) return null;
  const isArr = Array.isArray(o);
  if (!isArr) {
    const p = Object.getPrototypeOf(o);
    if ((p !== Object.prototype && p !== null) || Object.getOwnPropertySymbols(o).length) return null;
  }
  seen.add(o);
  const parts: string[] = [];
  const items = isArr ? o : Object.keys(o).sort();
  for (let i = 0; i < items.length; i++) {
    const p = serializeCanonical(isArr ? items[i] : (o as Record<string, unknown>)[items[i]!], seen);
    if (p === null) return (seen.delete(o), null);
    parts.push(isArr ? p : `${JSON.stringify(items[i])}:${p}`);
  }
  seen.delete(o);
  return isArr ? `[${parts.join(",")}]` : `{${parts.join(",")}}`;
}

function canonicalizeParams(
  raw: Readonly<Record<string, unknown>> | undefined,
): { readonly params: Readonly<Record<string, unknown>>; readonly key: string; readonly canonicalizable: boolean } {
  if (!raw) return { params: {}, key: "{}", canonicalizable: true };
  const resolved: Record<string, unknown> = {};
  for (const k of Object.keys(raw).sort()) {
    const v = raw[k];
    resolved[k] = typeof v === "function" && v.length === 0 ? (v as () => unknown)() : v;
  }
  const key = Object.getOwnPropertySymbols(raw).length ? null : serializeCanonical(resolved, new Set());
  return key === null ? { params: resolved, key: "", canonicalizable: false } : { params: resolved, key, canonicalizable: true };
}

const sameCanonical = (
  a: { readonly key: string; readonly params: Readonly<Record<string, unknown>>; readonly canonicalizable: boolean },
  bKey: string,
  bObj: Readonly<Record<string, unknown>>,
  bCanon: boolean,
): boolean => (a.canonicalizable && bCanon ? a.key === bKey : !a.canonicalizable && !bCanon && shallowEqualRecord(a.params, bObj));

let pendingMicrotaskFlush = false;
function scheduleFlush(): void {
  if (pendingMicrotaskFlush) return;
  pendingMicrotaskFlush = true;
  queueMicrotask(() => {
    pendingMicrotaskFlush = false;
    try {
      flush();
    } catch {
      /* ignore flush errors if owner was disposed mid-tick */
    }
  });
}

// ---------------------------------------------------------------------------
// Lightweight Solid 2 reactive bridge for LiveValue/LiveStream (zero DOM dep)
// Ensures `client.pending`, `client.submissions`, `state.filters()`, etc. are
// reactive even when `@doeixd/uivm/dom` (`h` renderer) is never imported.
// ---------------------------------------------------------------------------

interface BridgeEntry {
  refs: number;
  detachScheduled: boolean;
  read: (() => unknown) | undefined;
  dispose: (() => void) | undefined;
}

let sharedBridgeOwner: Owner | null = null;
const solidBridgeValues = new WeakMap<object, BridgeEntry>();
const solidBridgeStreams = new WeakMap<object, BridgeEntry>();

function retainBridgeEntry(
  entry: BridgeEntry,
  attach: () => { readonly read: () => unknown; readonly dispose: () => void },
): () => unknown {
  entry.refs++;
  if (!entry.read) {
    if (!sharedBridgeOwner) runNull(() => createRoot(() => { sharedBridgeOwner = getOwner(); }));
    Object.assign(entry, untrack(() => runWithOwner(sharedBridgeOwner, attach)));
  }
  safeOnCleanup(() => {
    if (--entry.refs <= 0 && !entry.detachScheduled) {
      entry.detachScheduled = true;
      queueMicrotask(() => {
        entry.detachScheduled = false;
        if (entry.refs <= 0 && entry.dispose) {
          const d = entry.dispose;
          entry.dispose = entry.read = undefined;
          d();
        }
      });
    }
  });
  return entry.read!;
}

/**
 * Installs a lightweight Solid 2 reactive bridge on `@doeixd/uivm-core` if no
 * bridge is active yet (preserves `@doeixd/uivm/dom`'s bridge if already loaded).
 */
export function ensureSolidReactiveBridge(): void {
  if (hasReactiveBridge()) return;

  const getEntry = (m: WeakMap<object, BridgeEntry>, k: object): BridgeEntry => {
    let e = m.get(k);
    if (!e) m.set(k, (e = { refs: 0, detachScheduled: false, read: undefined, dispose: undefined }));
    return e;
  };
  const makeDisp = (unsub: () => void, mark: () => void) => () => { mark(); try { unsub(); } catch {} };

  setReactiveBridge({
    readValue<T>(source: LiveSubscribable<T>, cacheKey?: object): T {
      if (!getObserver()) return source.get();
      return retainBridgeEntry(getEntry(solidBridgeValues, cacheKey ?? source), () => {
        const init = source.get();
        let dead = false;
        const [val, setVal] = createSignal<T>(init as Exclude<T, Function>, {
          equals: (init !== null && typeof init === "object") || AsyncResult.isAsyncResult(init) ? false : Object.is,
        });
        const unsub = source.subscribe((next) => { if (!dead) (runNull(() => setVal((() => next) as any)), scheduleFlush()); });
        return { read: val, dispose: makeDisp(unsub, () => { dead = true; }) };
      })() as T;
    },
    trackStream(source: StreamSubscribable): void {
      if (!getObserver()) return;
      retainBridgeEntry(getEntry(solidBridgeStreams, source), () => {
        let dead = false;
        const [ver, setVer] = createSignal(0);
        const unsub = source.subscribe(() => { if (!dead) (runNull(() => setVer((n) => n + 1)), scheduleFlush()); });
        return { read: ver, dispose: makeDisp(unsub, () => { dead = true; }) };
      })();
    },
    observe: (fn) => runNull(() => createRoot((d) => (createEffect(fn, () => {}), d))),
  });
}

// ---------------------------------------------------------------------------
// Structural contracts (zero dependency on planner / TanStack DB / router)
// ---------------------------------------------------------------------------

export interface SolidMountedViewLike<Row = any> {
  setDemand?(end: () => void, visible?: boolean): void;
  readonly cutId?: string;
  readonly view?: {
    readonly name: string;
    readonly plan?: {
      readonly params?: readonly { readonly key: string; readonly column: string }[];
    };
  };
  readonly rows: {
    keys(): readonly string[];
    get(key: string): Entry<Row, unknown> | undefined;
    subscribe(listener: (deltas?: readonly Delta<Row, unknown>[]) => void): () => void;
    orderVersion?(): number;
  };
  readonly one: {
    get(): Entry<Row, unknown> | undefined;
    subscribe(listener: (entry?: Entry<Row, unknown>) => void): () => void;
  };
  readonly count: {
    get(): number;
    subscribe(listener: (count?: number) => void): () => void;
  };
  readonly loading?: {
    get(): boolean;
    subscribe(listener: (loading: boolean) => void): () => void;
  };
  readonly hasMore?: {
    get(): boolean;
    subscribe(listener: (hasMore: boolean) => void): () => void;
  };
  params?(): Record<string, readonly unknown[]>;
  updateParams?(params: Record<string, readonly unknown[]>): void;
  dispose(): void;
}

export interface SolidUivmClientLike {
  mount<Row = any>(
    viewOrName: any,
    options?: {
      readonly cutId?: string;
      readonly params?: Readonly<Record<string, unknown>>;
    },
  ): SolidMountedViewLike<Row>;
  park?(
    mounted: SolidMountedViewLike<any>,
    options?: { readonly ttlMs?: number; readonly maxParked?: number },
  ): void;
  singleton?<State extends object>(tableDef: any): any;
  action?<Input = any, Output = any>(actionDef: any, input: Input): any;
  bindCommand?(def: any, tracker?: any): any;
  readonly pending?: any;
  readonly submissions?: any;
  readonly tx?: any;
  dispose?(): void;
  onDispose?(fn: () => void): void;
}

export interface SolidViewDisposeOptions {
  /** Park mounted cut in live BFCache for this many ms. Set `0` to dispose immediately. */
  readonly parkMs?: number;
  /** Max live parked cuts retained in LRU cache. */
  readonly maxParked?: number;
}

export type SolidViewSpecLike<Row = any> =
  | string
  | {
      readonly name: string;
      readonly __row?: Row;
      readonly plan?: { readonly params?: readonly { readonly key: string; readonly column: string }[] };
    }
  | {
      readonly view: {
        readonly name: string;
        readonly __row?: Row;
        readonly plan?: { readonly params?: readonly { readonly key: string; readonly column: string }[] };
      };
      readonly params?: Readonly<Record<string, unknown>>;
    }
  | {
      toViewDef(): {
        readonly name: string;
        readonly __row?: Row;
        readonly plan?: { readonly params?: readonly { readonly key: string; readonly column: string }[] };
      };
      readonly params?: Readonly<Record<string, unknown>>;
    };

export type SolidViewRowOf<T> = T extends { readonly __row?: infer R }
  ? R
  : T extends { readonly view: { readonly __row?: infer R } }
    ? R
    : T extends { toViewDef(): { readonly __row?: infer R } }
      ? R
      : any;

function unwrapViewSpec(v: SolidViewSpecLike<any>): { readonly view: any; readonly viewName: string; readonly baseParams?: Readonly<Record<string, unknown>> } {
  if (typeof v === "string") return { view: v, viewName: v };
  if (v && typeof v === "object") {
    const bp = (v as any).params ? { baseParams: (v as any).params } : {};
    if ("toViewDef" in v && typeof v.toViewDef === "function") { const d = v.toViewDef(); return { view: d, viewName: d.name, ...bp }; }
    if ("view" in v && v.view && typeof v.view === "object") return { view: v.view, viewName: v.view.name, ...bp };
    if ("name" in v && typeof v.name === "string") return { view: v, viewName: v.name, ...bp };
  }
  throw new TypeError("useView: expected ViewDef, spec, or name.");
}

// ---------------------------------------------------------------------------
// 1. UivmProvider & useClient()
// ---------------------------------------------------------------------------

export const UivmClientContext: Context<SolidUivmClientLike | null> =
  createContext<SolidUivmClientLike | null>(null, { name: "UivmClientContext" });

export interface UivmProviderProps<TClient extends SolidUivmClientLike = SolidUivmClientLike> {
  readonly client: TClient;
  /**
   * When `false` (default), `UivmProvider` borrows `client` and will NOT dispose it on unmount.
   * When `true`, `client.dispose?.()` is called when the provider owner cleans up.
   */
  readonly owned?: boolean;
  readonly children?: any;
}

/**
 * Provides a UIVM `client` to descendants via Solid 2 context.
 * Borrows `client` by default (`owned: false`): unmounting `UivmProvider` does
 * NOT dispose a borrowed client. Pass `owned: true` to tie client disposal to
 * the provider's lifecycle.
 */
export function UivmProvider<TClient extends SolidUivmClientLike = SolidUivmClientLike>(
  props: UivmProviderProps<TClient>,
) {
  ensureSolidReactiveBridge();
  const client = untrack(() => props.client);
  const owned = untrack(() => props.owned === true);
  if (owned) {
    safeOnCleanup(() => {
      client?.dispose?.();
    });
  }
  return UivmClientContext({
    value: client,
    get children() {
      return props.children;
    },
  });
}

/**
 * Retrieves the UIVM client from the enclosing `<UivmProvider>` (or returns an
 * explicit override client if supplied). Throws an actionable error if neither
 * is present.
 */
export function useClient<TClient extends SolidUivmClientLike = SolidUivmClientLike>(
  explicitClient?: TClient,
): TClient {
  ensureSolidReactiveBridge();
  if (explicitClient !== undefined) return explicitClient;
  const ctx = useContext(UivmClientContext);
  if (!ctx) throw new Error("useClient() must be called inside <UivmProvider client={...}> or passed an explicit { client } option.");
  return ctx as TClient;
}

// ---------------------------------------------------------------------------
// 2. Incremental Keyed View Store & Ref-Counted Shared Mount Pool
// ---------------------------------------------------------------------------

export interface SolidKeyedRowHandle<Row> {
  /** Reactive unwrapped `Success` row value (or `undefined` if initial/failed/removed). */
  readonly value: Accessor<Row | undefined>;
  /** Reactive full `Entry<Row, unknown>` preserving waiting/failure metadata. */
  readonly entry: Accessor<Entry<Row, unknown> | undefined>;
  /** Reactive flag: `true` if this row has an optimistic write / refresh in flight. */
  readonly waiting: Accessor<boolean>;
  /** Reactive unwrapped error for this row (or `undefined`). */
  readonly error: Accessor<unknown>;
}

interface InternalRowCell<Row> {
  readonly setEntry: Setter<Entry<Row, unknown> | undefined>;
  readonly setValue: Setter<Row | undefined>;
  readonly setWaiting: Setter<boolean>;
  readonly setError: Setter<unknown>;
  readonly handle: SolidKeyedRowHandle<Row>;
  pendingRefs: number;
  owners?: WeakSet<Owner>;
}

function hasUsableEntryValue<Row>(entry: Entry<Row, unknown> | undefined): boolean {
  if (!entry) return false;
  if (AsyncResult.isSuccess(entry)) return true;
  return AsyncResult.isFailure(entry) && Option.isSome(entry.previousSuccess);
}

function unwrapUsableEntryValue<Row>(entry: Entry<Row, unknown> | undefined): Row | undefined {
  if (!entry) return undefined;
  if (AsyncResult.isSuccess(entry)) return entry.value;
  if (AsyncResult.isFailure(entry) && Option.isSome(entry.previousSuccess)) {
    return entry.previousSuccess.value.value;
  }
  return undefined;
}

function entryParts<Row>(entry: Entry<Row, unknown> | undefined) {
  return {
    value: unwrapUsableEntryValue(entry),
    waiting: Boolean(entry?.waiting),
    error: entry && AsyncResult.isFailure(entry) ? unwrapCauseError(entry.cause) : undefined,
  };
}

interface IncrementalViewStore<Row> {
  readonly mounted: SolidMountedViewLike<Row>;
  readonly successKeys: Accessor<readonly string[]>;
  readonly allKeys: Accessor<readonly string[]>;
  row(key: string): SolidKeyedRowHandle<Row>;
  readonly rows: Accessor<readonly Row[]>;
  readonly entries: Accessor<readonly (readonly [string, Entry<Row, unknown>])[]>;
  readonly one: Accessor<Entry<Row, unknown> | undefined>;
  readonly value: Accessor<Row | undefined>;
  readonly count: Accessor<number>;
  readonly ready: Accessor<boolean>;
  readonly loading: Accessor<boolean>;
  readonly waiting: Accessor<boolean>;
  readonly error: Accessor<unknown>;
  isReadySync(): boolean;
  isLoadingSync(): boolean;
  getErrorSync(): unknown;
  retainedCellCount(): number;
  fullScanCount(): number;
  dispose(): void;
}

function createIncrementalViewStore<Row>(
  mounted: SolidMountedViewLike<Row>,
  mountError?: unknown,
): IncrementalViewStore<Row> {
  return runNull(() => {
    let disposed = false;
    let fullScans = 0;

    const entriesByKey = new Map<string, Entry<Row, unknown>>();
    const cells = new Map<string, InternalRowCell<Row>>();
    const pendingCells = new Map<string, InternalRowCell<Row>>();
    const weakAbsentCells = new Map<string, WeakRef<InternalRowCell<Row>>>();
    const weakAbsentRegistry =
      typeof FinalizationRegistry === "function"
        ? new FinalizationRegistry<{ readonly key: string; readonly ref: WeakRef<InternalRowCell<Row>> }>(
            ({ key, ref }) => {
              if (weakAbsentCells.get(key) === ref) {
                weakAbsentCells.delete(key);
              }
            },
          )
        : undefined;
    const waitingKeySet = new Set<string>();
    const initialKeySet = new Set<string>();
    const failureKeyMap = new Map<string, unknown>();
    let successCount = 0;
    let recoverableFailureCount = 0;

    let orderedAllKeys: string[] = [];
    let orderedSuccessKeys: string[] = [];
    let lastOrderVersion: number | undefined =
      typeof mounted.rows.orderVersion === "function" ? mounted.rows.orderVersion() : undefined;

  const updateKeyAccounting = (key: string, prev: Entry<Row, unknown> | undefined, next: Entry<Row, unknown> | undefined) => {
    if (prev?._tag === "Success") successCount--;
    if (prev?._tag === "Initial") initialKeySet.delete(key);
    if (prev?.waiting) waitingKeySet.delete(key);
    if (prev?._tag === "Failure") {
      if (Option.isSome(prev.previousSuccess)) recoverableFailureCount--;
      failureKeyMap.delete(key);
    }
    if (next) {
      entriesByKey.set(key, next);
      if (next._tag === "Success") successCount++;
      if (next._tag === "Initial") initialKeySet.add(key);
      if (next.waiting) waitingKeySet.add(key);
      if (next._tag === "Failure") {
        if (Option.isSome(next.previousSuccess)) recoverableFailureCount++;
        failureKeyMap.set(key, unwrapCauseError(next.cause));
      }
    } else entriesByKey.delete(key);
    return {
      membershipChanged: (prev !== undefined) !== (next !== undefined),
      successMembershipChanged: hasUsableEntryValue(prev) !== hasUsableEntryValue(next),
    };
  };

    // Initial snapshot load
    const initialKeys = mounted.rows.keys();
    for (let i = 0; i < initialKeys.length; i++) {
      const k = initialKeys[i]!;
      const entry = mounted.rows.get(k);
      if (!entry) continue;
      orderedAllKeys.push(k);
      if (hasUsableEntryValue(entry)) orderedSuccessKeys.push(k);
      updateKeyAccounting(k, undefined, entry);
    }

    const computeError = (): unknown => {
      if (mountError !== undefined) return mountError;
      return failureKeyMap.size ? failureKeyMap.values().next().value : undefined;
    };

    const computeReady = (isLoading: boolean): boolean => {
      if (mountError !== undefined) return false;
      const hasUsable = successCount > 0 || recoverableFailureCount > 0;
      const hasTerminalAllFailure =
        failureKeyMap.size > 0 && !hasUsable && initialKeySet.size === 0;
      if (hasTerminalAllFailure) return false;
      if (isLoading && !hasUsable) return false;
      if (initialKeySet.size > 0 && !hasUsable) return false;
      return true;
    };

    const initialLoading = mounted.loading ? Boolean(mounted.loading.get()) : false;
    const initialOne = mounted.one.get();
    let currentLoading = initialLoading;
    let currentError = computeError();
    let currentReady = computeReady(currentLoading);

    const [successKeys, setSuccessKeys] = createSignal<readonly string[]>(orderedSuccessKeys, {
      equals: false,
    });
    const [allKeys, setAllKeys] = createSignal<readonly string[]>(orderedAllKeys, {
      equals: false,
    });
    const [contentVersion, setContentVersion] = createSignal<number>(0);
    const [oneSig, setOneSig] = createSignal<Entry<Row, unknown> | undefined>(initialOne, {
      equals: entryShallowEqual,
    });
    const [countSig, setCountSig] = createSignal<number>(orderedAllKeys.length);
    const [loadingSig, setLoadingSig] = createSignal<boolean>(currentLoading);
    const [readySig, setReadySig] = createSignal<boolean>(currentReady);
    const [waitingSig, setWaitingSig] = createSignal<boolean>(waitingKeySet.size > 0);
    const [errorSig, setErrorSig] = createSignal<unknown>(currentError);

  const registerWeakAbsent = (key: string, cell: InternalRowCell<Row>): void => {
    if (disposed) return;
    if (weakAbsentCells.size > 1024) for (const [k, r] of weakAbsentCells) if (!r.deref()) weakAbsentCells.delete(k);
    const ref = new WeakRef(cell);
    weakAbsentCells.set(key, ref);
    weakAbsentRegistry?.register(cell, { key, ref }, cell);
  };

  const retainAbsentCell = (key: string, cell: InternalRowCell<Row>): void => {
    const owner = getOwner();
    if (!owner || disposed) return;
    const owners = (cell.owners ??= new WeakSet());
    if (owners.has(owner)) return;
    owners.add(owner);
    cell.pendingRefs++;
    if (!entriesByKey.has(key)) pendingCells.set(key, cell);
    solidOnCleanup(() => {
      owners.delete(owner);
      if (--cell.pendingRefs <= 0) {
        cell.pendingRefs = 0;
        if (pendingCells.get(key) === cell) pendingCells.delete(key);
      }
    });
  };

    const getCell = (k: string) => cells.get(k) ?? pendingCells.get(k) ?? weakAbsentCells.get(k)?.deref();
    const pushCellUpdate = (key: string, next: Entry<Row, unknown> | undefined, removed: boolean): void => {
      let cell = cells.get(key);
      if (!cell && !removed && (cell = pendingCells.get(key) ?? weakAbsentCells.get(key)?.deref())) {
        pendingCells.delete(key); weakAbsentCells.delete(key); cells.set(key, cell);
      }
      if (!cell) return;
      const p = entryParts(next);
      cell.setEntry(() => next); cell.setValue(() => p.value); cell.setWaiting(p.waiting); cell.setError(() => p.error);
      if (removed) {
        cells.delete(key);
        if (!disposed) { registerWeakAbsent(key, cell); if (cell.pendingRefs > 0) pendingCells.set(key, cell); }
      }
    };

    const commitKeyArrays = (nextAll: string[], nextSuccess: string[]): boolean => {
      let ch = false;
      if (!arrayShallowEqual(orderedAllKeys, nextAll)) ((orderedAllKeys = nextAll), setAllKeys(orderedAllKeys), (ch = true));
      if (!arrayShallowEqual(orderedSuccessKeys, nextSuccess)) ((orderedSuccessKeys = nextSuccess), setSuccessKeys(orderedSuccessKeys), (ch = true));
      return ch;
    };

    const rebuildOrderedKeyArrays = (): void => {
      const nextAll: string[] = [], nextSuccess: string[] = [];
      for (const k of mounted.rows.keys()) {
        const e = entriesByKey.get(k);
        if (e) (nextAll.push(k), hasUsableEntryValue(e) && nextSuccess.push(k));
      }
      commitKeyArrays(nextAll, nextSuccess);
    };

    const syncStatusSignals = (isLoading: boolean, oneMightHaveChanged: boolean): void => {
      currentLoading = isLoading;
      currentError = computeError();
      currentReady = computeReady(currentLoading);
      setCountSig(entriesByKey.size);
      setWaitingSig(waitingKeySet.size > 0);
      setErrorSig(() => currentError);
      setReadySig(currentReady);
      if (oneMightHaveChanged) { const n = mounted.one.get(); setOneSig(() => n); }
    };

    const applySnapshotFallback = (): void => {
      fullScans++;
      const seen = new Set<string>(), nextAll: string[] = [], nextSuccess: string[] = [];
      let anyChanged = false;
      for (const k of mounted.rows.keys()) {
        const nextEntry = mounted.rows.get(k);
        if (!nextEntry) continue;
        seen.add(k); nextAll.push(k);
        if (hasUsableEntryValue(nextEntry)) nextSuccess.push(k);
        const prevEntry = entriesByKey.get(k);
        if (!entryShallowEqual(prevEntry, nextEntry)) {
          updateKeyAccounting(k, prevEntry, nextEntry);
          pushCellUpdate(k, nextEntry, false);
          anyChanged = true;
        }
      }
      for (const prevKey of [...entriesByKey.keys()]) {
        if (!seen.has(prevKey)) {
          updateKeyAccounting(prevKey, entriesByKey.get(prevKey), undefined);
          pushCellUpdate(prevKey, undefined, true);
          anyChanged = true;
        }
      }
      if (commitKeyArrays(nextAll, nextSuccess)) anyChanged = true;
      if (anyChanged) setContentVersion((v) => v + 1);
      syncStatusSignals(currentLoading, true);
    };

    const applyDeltas = (deltas?: readonly Delta<Row, unknown>[]): void => {
      if (disposed) return;
      runNull(() => {
        if (!Array.isArray(deltas) || !deltas.length || !deltas.every((d) => Array.isArray(d.path) && d.path.length === 1)) {
          return applySnapshotFallback();
        }
        const touched = new Set<string>();
        for (const d of deltas) touched.add(d.path[0]!);
        let memCh = false, anyCh = false, firstHit = false;
        const firstKey = orderedAllKeys[0];
        for (const k of touched) {
          if (k === firstKey) firstHit = true;
          const prev = entriesByKey.get(k), next = mounted.rows.get(k);
          if (entryShallowEqual(prev, next)) continue;
          anyCh = true;
          const r = updateKeyAccounting(k, prev, next);
          pushCellUpdate(k, next, next === undefined);
          if (r.membershipChanged || r.successMembershipChanged) memCh = true;
        }
        let ordCh = false;
        if (typeof mounted.rows.orderVersion === "function") {
          const nv = mounted.rows.orderVersion();
          if (nv !== lastOrderVersion) ((lastOrderVersion = nv), (ordCh = true));
        } else if (!memCh && !arrayShallowEqual(orderedAllKeys, mounted.rows.keys())) ordCh = true;
        if (memCh || ordCh) rebuildOrderedKeyArrays();
        if (anyCh || memCh || ordCh) setContentVersion((v) => v + 1);
        syncStatusSignals(currentLoading, firstHit || memCh || ordCh || orderedAllKeys.length <= 1);
      });
      scheduleFlush();
    };

    const unsubRows = mounted.rows.subscribe(applyDeltas);
    const unsubLoading = mounted.loading?.subscribe((nextLoading) => {
      if (disposed) return;
      currentLoading = Boolean(nextLoading);
      currentReady = computeReady(currentLoading);
      runNull(() => (setLoadingSig(currentLoading), setReadySig(currentReady)));
      scheduleFlush();
    });
    const unsubOne = mounted.one.subscribe(() => {
      if (disposed) return;
      runNull(() => { const n = mounted.one.get(); setOneSig(() => n); });
      scheduleFlush();
    });

    const cachedView = <T,>(keysSig: Accessor<readonly string[]>, build: (keys: readonly string[]) => readonly T[]): Accessor<readonly T[]> => {
      let cVer = -1, cKeys: readonly string[] | undefined, cOut: readonly T[] = [];
      return () => {
        const keys = keysSig(), ver = contentVersion();
        if (ver === cVer && keys === cKeys) return cOut;
        return ((cVer = ver), (cKeys = keys), (cOut = build(keys)));
      };
    };
    const rowsAccessor = cachedView(successKeys, (keys) => {
      const out: Row[] = [];
      for (const k of keys) { const v = unwrapUsableEntryValue(entriesByKey.get(k)); if (v !== undefined) out.push(v); }
      return out;
    });
    const entriesAccessor = cachedView(allKeys, (keys) => {
      const out: Array<readonly [string, Entry<Row, unknown>]> = [];
      for (const k of keys) { const e = entriesByKey.get(k); if (e) out.push([k, e] as const); }
      return out;
    });
    const valueAccessor: Accessor<Row | undefined> = () => unwrapUsableEntryValue(oneSig());

    const row = (key: string): SolidKeyedRowHandle<Row> => {
      let existing = getCell(key);
      if (!existing) {
        existing = runNull(() => {
          const initial = entriesByKey.get(key), p = entryParts(initial);
          const [entrySig, setEntry] = createSignal<Entry<Row, unknown> | undefined>(initial, { equals: entryShallowEqual });
          const [valSig, setValue] = createSignal<Row | undefined>(p.value as Exclude<Row, Function> | undefined);
          const [waitSig, setWaiting] = createSignal<boolean>(p.waiting);
          const [errSig, setError] = createSignal<unknown>(p.error);
          let cellRef!: InternalRowCell<Row>;
          const wrap = <T,>(sig: Accessor<T>): Accessor<T> => () => ((!entriesByKey.has(key) && getOwner() && retainAbsentCell(key, cellRef)), sig());
          const handle: SolidKeyedRowHandle<Row> = freeze({
            value: wrap(valSig), entry: wrap(entrySig), waiting: wrap(waitSig), error: wrap(errSig),
          });
          return (cellRef = { setEntry, setValue, setWaiting, setError, handle, pendingRefs: 0 });
        });
        entriesByKey.has(key) ? cells.set(key, existing) : registerWeakAbsent(key, existing);
      }
      if (!entriesByKey.has(key)) retainAbsentCell(key, existing);
      else if (!cells.has(key)) (pendingCells.delete(key), weakAbsentCells.delete(key), cells.set(key, existing));
      return existing.handle;
    };

    const dispose = (): void => {
      if (disposed) return;
      disposed = true;
      unsubRows();
      unsubLoading?.();
      unsubOne();
      for (const c of [cells, pendingCells, weakAbsentCells, entriesByKey, waitingKeySet, initialKeySet, failureKeyMap]) c.clear();
    };

    return {
      mounted,
      successKeys,
      allKeys,
      row,
      rows: rowsAccessor,
      entries: entriesAccessor,
      one: oneSig,
      value: valueAccessor,
      count: countSig,
      ready: readySig,
      loading: loadingSig,
      waiting: waitingSig,
      error: errorSig,
      isReadySync: () => currentReady,
      isLoadingSync: () => currentLoading,
      getErrorSync: () => currentError,
      retainedCellCount: () => cells.size,
      fullScanCount: () => fullScans,
      dispose,
    };
  });
}

// ---------------------------------------------------------------------------
// Per-client reference-counted shared mount pool
// ---------------------------------------------------------------------------

interface SharedMountEntry<Row> {
  readonly poolKey: string;
  readonly view: unknown;
  readonly client: SolidUivmClientLike;
  readonly mounted: SolidMountedViewLike<Row>;
  readonly store: IncrementalViewStore<Row>;
  refCount: number;
  parkMs: number;
  maxParked: number;
  released: boolean;
  visibility?: Set<() => void>;
  implicit?: () => void;
}

// A consumer without a visibility ref still owns a visible interest. Keep
// ordinary shared hooks allocation-free until a peer opts into demand.
function syncImplicit(entry: SharedMountEntry<any>) {
  const count = entry.visibility?.size ?? 0;
  if (count && count < entry.refCount && !entry.implicit) {
    const end = () => {
      entry.implicit = undefined;
      entry.mounted.setDemand?.(end);
    };
    entry.mounted.setDemand?.(entry.implicit = end, true);
  } else if (!count || count >= entry.refCount) entry.implicit?.();
}

function demandTarget(entry: SharedMountEntry<any>) {
  const owners = entry.visibility ??= new Set();
  return {
    setDemand(end: () => void, visible?: boolean) {
      if (visible === undefined) owners.delete(end);
      else owners.add(end);
      syncImplicit(entry);
      entry.mounted.setDemand?.(end, visible);
    },
  };
}

const clientMountPools = new WeakMap<object, Map<string, SharedMountEntry<any>>>();
const clientActiveEntries = new WeakMap<object, Set<SharedMountEntry<any>>>();
const clientDisposeHooked = new WeakSet<object>();

function getClientPool(client: SolidUivmClientLike): Map<string, SharedMountEntry<any>> {
  let pool = clientMountPools.get(client);
  if (!pool) {
    clientMountPools.set(client, (pool = new Map()));
    if (!clientActiveEntries.has(client)) clientActiveEntries.set(client, new Set());
    if (!clientDisposeHooked.has(client)) {
      clientDisposeHooked.add(client);
      client.onDispose?.(() => {
        const drop = (list: Iterable<SharedMountEntry<any>> | undefined) => {
          if (!list) return;
          for (const e of [...list]) ((e.released = true), (e.refCount = 0), e.store.dispose());
        };
        const all = clientActiveEntries.get(client);
        const p = clientMountPools.get(client);
        drop(all); all?.clear();
        drop(p?.values()); p?.clear();
      });
    }
  }
  return pool;
}

function parkOrDispose(
  client: SolidUivmClientLike | undefined,
  mounted: SolidMountedViewLike<any>,
  parkMs: number,
  maxParked: number,
  disposeOpts?: SolidViewDisposeOptions,
): void {
  const ttl = disposeOpts?.parkMs ?? parkMs;
  if (ttl > 0 && typeof client?.park === "function") {
    client.park(mounted, { ttlMs: ttl, maxParked: disposeOpts?.maxParked ?? maxParked });
  } else mounted.dispose();
}

const makePoolKey = (n: string, exp: boolean, k: string): string => `${n}\0${exp ? `p:${k}` : "_"}`;

function acquireSharedMount<Row>(
  client: SolidUivmClientLike,
  view: any,
  viewName: string,
  hasExplicitParams: boolean,
  params: Readonly<Record<string, unknown>>,
  paramsKey: string,
  parkMs: number,
  maxParked: number,
  bypassPool = false,
): SharedMountEntry<Row> {
  const pool = getClientPool(client);
  const poolKey = makePoolKey(viewName, hasExplicitParams, paramsKey);
  if (!bypassPool) {
    const ex = pool.get(poolKey);
    if (ex && !ex.released && ex.view === view) {
      ex.refCount++;
      syncImplicit(ex);
      ex.parkMs = Math.max(ex.parkMs, parkMs);
      ex.maxParked = Math.max(ex.maxParked, maxParked);
      return ex as SharedMountEntry<Row>;
    }
  }
  let mounted: SolidMountedViewLike<Row>;
  let mountError: unknown;
  try { mounted = client.mount<Row>(view, hasExplicitParams ? { params: { ...params } } : undefined); }
  catch (err) { mountError = err; mounted = createErroredMountedStub<Row>(viewName); }

  const entry: SharedMountEntry<Row> = {
    poolKey, view, client, mounted, store: createIncrementalViewStore<Row>(mounted, mountError),
    refCount: 1, parkMs, maxParked, released: false,
  };
  if (!bypassPool && mountError === undefined) pool.set(poolKey, entry);
  clientActiveEntries.get(client)?.add(entry);
  return entry;
}

function releaseSharedMount(entry: SharedMountEntry<any>, disposeOpts?: SolidViewDisposeOptions): void {
  if (entry.released) return;
  if (--entry.refCount > 0) return syncImplicit(entry);
  entry.released = true;
  clientActiveEntries.get(entry.client)?.delete(entry);
  const pool = clientMountPools.get(entry.client);
  if (pool?.get(entry.poolKey) === entry) pool.delete(entry.poolKey);
  entry.store.dispose();
  parkOrDispose(entry.client, entry.mounted, entry.parkMs, entry.maxParked, disposeOpts);
}

const noopSub = () => () => {};
const createErroredMountedStub = <Row,>(name: string): SolidMountedViewLike<Row> => ({
  view: { name },
  rows: { keys: () => [], get: () => undefined, subscribe: noopSub },
  one: { get: () => undefined, subscribe: noopSub },
  count: { get: () => 0, subscribe: noopSub },
  loading: { get: () => false, subscribe: noopSub },
  dispose() {},
});

// ---------------------------------------------------------------------------
// 3. `useView(viewOrSpec, options?)` & `adaptMountedView(mounted)`
// ---------------------------------------------------------------------------

export type SolidClientSource<C extends SolidUivmClientLike = SolidUivmClientLike> = C | Accessor<C>;

/** Structural so standalone Solid builds do not bundle the planner. */
interface DetailBinding {
  readonly detail: SolidViewSpecLike;
  readonly projection: { readonly fields: readonly string[] };
  readonly __resolvedDetail?: unknown;
}
interface DetailReads {
  preview(): unknown;
  value(): unknown;
  ready(): boolean;
  coverage(): unknown;
  field(key: string): unknown;
  dispose(): void;
}
interface DetailClient {
  resolveDetail(definition: DetailBinding, options: object): DetailReads;
  resolveViewDetail(view: unknown, options: object): DetailReads;
}
type DetailOptions<N extends DetailBinding> = Omit<UseViewOptions, "params" | "keepPreviousData" | "preview"> & {
  readonly params: ViewParamsOf<N["detail"]> | Accessor<ViewParamsOf<N["detail"]>>;
  /** Borrow a route mount. Its owner remains responsible for releasing it. */
  readonly target?: SolidMountedViewLike<SolidViewRowOf<N["detail"]>>;
};
type DetailResult<N extends DetailBinding> = NonNullable<N["__resolvedDetail"]>;
type AutoPreview<Row> = Partial<Pick<Row, {
  [K in keyof Row]-?: Extract<Row[K], object> extends never ? K : never
}[keyof Row]>>;
export type ProgressiveViewHandle<Row> = SolidViewHandle<Row> & {
  preview(): AutoPreview<Row> | undefined;
  coverage(): {
    readonly fields: readonly string[];
    readonly state: "absent" | "preview" | "validating" | "ready" | "terminal";
    readonly reason?: string;
    readonly source?: string;
    readonly freshness?: "live" | "stale";
  };
  field<K extends keyof Row>(key: K): { available: false } | { available: true; value: Row[K] };
};

/** Read a typed partial projection while the authoritative view loads. */
export function useDetail<N extends DetailBinding>(
  definition: N, options: DetailOptions<N>,
): DetailResult<N> {
  const { target, ...rest } = options;
  if (target) {
    const source = options.client;
    const client = useClient(typeof source === "function" ? untrack(source) : source);
    const detail = (client as unknown as DetailClient).resolveDetail(definition, {
      target,
      params: () => typeof source === "function" && source() !== client ? {} :
        canonicalizeParams(typeof options.params === "function" ? options.params() : options.params).params,
    });
    // A borrowed route mount belongs to its original client only.
    if (typeof source === "function") {
      createEffect(source, next => { if (next !== client) detail.dispose(); });
    }
    safeOnCleanup(() => detail.dispose());
    return detail as DetailResult<N>;
  }
  return useView(definition.detail, { ...rest, preview: definition }) as unknown as DetailResult<N>;
}

export interface UseViewOptions {
  /** Track component ownership and destination priority without starting another read. */
  readonly demand?: "auto" | false;
  /** Opt in to client-local scalar projection reuse while loading a keyed detail. */
  readonly preview?: "auto" | DetailBinding;
  /** Explicit client override (defaults to `<UivmProvider>` context via `useClient()`). */
  readonly client?: SolidClientSource;
  /** Reactive or static view parameters (e.g., `params: () => ({ projectId: props.projectId })`). */
  readonly params?: Readonly<Record<string, unknown>> | (() => Readonly<Record<string, unknown>>);
  /** Keep unmounted cuts warm in live BFCache for this many ms. Defaults to `30_000`. Set `0` to dispose immediately. */
  readonly parkMs?: number;
  /** Max live parked cuts retained in LRU cache. Defaults to `12`. */
  readonly maxParked?: number;
  /**
   * Keep showing the previous generation's usable rows while a compatible refresh
   * loads (`refreshing() === true`). Defaults to `false` so cross-scope param
   * changes never bleed Project A's rows under Project B.
   */
  readonly keepPreviousData?: boolean;
}

export interface SolidViewStats {
  readonly retainedCells: number;
  readonly fullScans: number;
}

export interface SolidViewHandle<Row> {
  /** Optional element ref for viewport priority. Without a ref, assume visible. */
  readonly observeVisibility: (el: Element) => void | (() => void);
  /** Ordered keys of `Success` entries ONLY. Stays reference-stable when row contents edit without changing membership/order! */
  readonly successKeys: Accessor<readonly string[]>;
  /** Ordered keys of all entries (`Initial`, `Success`, `Failure`). */
  readonly allKeys: Accessor<readonly string[]>;
  /** Lazily allocates a per-key reactive cell; single-row edits notify ONLY this key's cell! */
  row(key: string): SolidKeyedRowHandle<Row>;
  /** Lazily computed array of `Success` row values (plug straight into `<For each={view.rows()} keyed={r => r.id}>`). */
  readonly rows: Accessor<readonly Row[]>;
  /** Lazily computed `[key, Entry<Row>]` pairs preserving `AsyncResult` waiting/failure metadata. */
  readonly entries: Accessor<readonly (readonly [string, Entry<Row, unknown>])[]>;
  /** Reactive first `Entry<Row>` (ideal for detail pages). */
  readonly one: Accessor<Entry<Row, unknown> | undefined>;
  /** Reactive unwrapped value of the first `Success` entry (or `undefined`). */
  readonly value: Accessor<Row | undefined>;
  /** Reactive count of all entries in this view. */
  readonly count: Accessor<number>;
  /** `true` once initial load settles with a usable result (including confirmed empty `0` rows); `false` during initial cold load or terminal all-failure. */
  readonly ready: Accessor<boolean>;
  /** `true` during a param refresh or `retry()` revalidation while preserving previous usable result (or revalidating after settle). */
  readonly refreshing: Accessor<boolean>;
  /** `true` if any entry currently has optimistic `waiting: true`. */
  readonly waiting: Accessor<boolean>;
  /** Terminal initial failure or view/entry failure error (ends skeleton cleanly!). */
  readonly error: Accessor<unknown>;
  /** Re-mounts / revalidates the active view cleanly under a new generation. */
  retry(): void;
  /** Underlying active `MountedView` handle. */
  readonly mounted: SolidMountedViewLike<Row>;
  /** Lightweight adapter diagnostics (`retainedCells`, `fullScans`). */
  stats(): SolidViewStats;
  /** Manually release/park this handle early (normally handled automatically by Solid `onCleanup`). */
  dispose(options?: SolidViewDisposeOptions): void;
}

/**
 * Wraps an already-mounted `MountedView` into a reactive `SolidViewHandle<Row>`
 * backed by the incremental keyed cell store (without re-mounting).
 */
export function adaptMountedView<Row = any>(
  mounted: SolidMountedViewLike<Row>,
  options?: {
    readonly ownsMounted?: boolean;
    readonly demand?: "auto" | false;
    readonly client?: SolidUivmClientLike;
    readonly parkMs?: number;
    readonly maxParked?: number;
  },
): SolidViewHandle<Row> {
  ensureSolidReactiveBridge();
  const store = createIncrementalViewStore<Row>(mounted);
  const ownsMounted = options?.ownsMounted ?? false;
  let demand = options?.demand === "auto" ? createViewDemand(mounted) : undefined;
  const parkMs = options?.parkMs ?? 30_000;
  const maxParked = options?.maxParked ?? 12;
  const [refreshing, setRefreshing] = createSignal(false);
  let disposed = false;
  let retryGen = 0;
  let retryCleanup: (() => void) | undefined;

  const clearRetrySub = () => {
    const clean = retryCleanup;
    retryCleanup = undefined;
    clean?.();
  };

  const dispose = (disposeOpts?: SolidViewDisposeOptions) => {
    if (disposed) return;
    disposed = true;
    retryGen++;
    demand?.dispose();
    clearRetrySub();
    store.dispose();
    if (ownsMounted) parkOrDispose(options?.client, mounted, parkMs, maxParked, disposeOpts);
  };

  safeOnCleanup(() => dispose());

  return {
    observeVisibility: el => {
      if (!disposed && options?.demand !== false) return (demand ??= createViewDemand(mounted)).observeVisibility(el);
    },
    successKeys: store.successKeys,
    allKeys: store.allKeys,
    row: store.row,
    rows: store.rows,
    entries: store.entries,
    one: store.one,
    value: store.value,
    count: store.count,
    ready: store.ready,
    refreshing,
    waiting: store.waiting,
    error: store.error,
    retry() {
      if (disposed || typeof mounted.updateParams !== "function" || typeof mounted.params !== "function") return;
      clearRetrySub();
      const gen = ++retryGen;
      let settled = false, sawRows = false, sawLoading = false;
      let uR: (() => void) | undefined, uL: (() => void) | undefined;
      const detach = () => { const a = uR, b = uL; uR = uL = undefined; a?.(); b?.(); };
      const cancelSelf = () => ((settled = true), detach());
      const finish = () => {
        if (settled) return;
        settled = true;
        if (retryCleanup === cancelSelf) retryCleanup = undefined;
        detach();
        if (!disposed && gen === retryGen) (runNull(() => setRefreshing(false)), scheduleFlush());
      };
      retryCleanup = cancelSelf;
      runNull(() => setRefreshing(true));
      uR = mounted.rows.subscribe(() => {
        if (!disposed && gen === retryGen && !settled && ((sawRows = true), !mounted.loading?.get())) finish();
      });
      uL = mounted.loading?.subscribe((l) => {
        if (!disposed && gen === retryGen && !settled) l ? (sawLoading = true) : finish();
      });
      try { mounted.updateParams(mounted.params()); } catch (e) { finish(); throw e; }
      if (settled) detach();
      else if ((sawRows || sawLoading) && !mounted.loading?.get()) finish();
      scheduleFlush();
    },
    get mounted() {
      return mounted;
    },
    stats: () => ({
      retainedCells: store.retainedCellCount(),
      fullScans: store.fullScanCount(),
    }),
    dispose,
  };
}

/**
 * Router-free Solid 2 reactive view hook:
 * - Resolves client from `<UivmProvider>` or explicit `{ client }`
 * - Shares ONE live mount & incremental observer across consumers with compatible `(client, view, params)` via ref-counting
 * - Rebinds reactive `params()` under a monotonic generation counter (old generations ignored cleanly)
 * - Exposes BOTH incremental keyed reads (`successKeys()`, `allKeys()`, `row(key)`) AND lazy ergonomic arrays (`rows()`, `entries()`, `one()`, `value()`, `count()`)
 * - Distinguishes `ready()`, `refreshing()`, `waiting()`, and terminal `error()`
 */
export function useView<V extends SolidViewSpecLike<any>>(
  viewOrSpec: V,
  options: UseViewOptions & { readonly preview: "auto" },
): ProgressiveViewHandle<SolidViewRowOf<V>>;
export function useView<V extends SolidViewSpecLike<any>>(
  viewOrSpec: V,
  options?: UseViewOptions,
): SolidViewHandle<SolidViewRowOf<V>>;
export function useView<Row = any>(
  viewOrSpec: SolidViewSpecLike<Row>,
  options?: UseViewOptions,
): SolidViewHandle<Row>;
export function useView<Row = any>(
  viewOrSpec: SolidViewSpecLike<Row>,
  options: UseViewOptions = {},
): SolidViewHandle<Row> {
  const source = options.client;
  let client = useClient(typeof source === "function" ? untrack(source) : source);
  const { view, viewName, baseParams } = unwrapViewSpec(viewOrSpec);
  const parkMs = options.parkMs ?? 30_000;
  const maxParked = options.maxParked ?? 12;
  const keepPreviousData = !options.preview && (options.keepPreviousData ?? false);

  const hasReactiveParams =
    typeof options.params === "function" ||
    hasAccessorParamValues(options.params) ||
    hasAccessorParamValues(baseParams);
  // The internal route singleton uses "id" as its storage key. Bind a declared
  // id default explicitly so a detail query never looks up the row "singleton".
  const defaults = options.preview && view?.tables?.$params?.__ivmSingleton?.initial;
  const defaultId = defaults && hasOwn.call(defaults, "id") ? { id: defaults.id } : undefined;
  const hasExplicitParams = !!defaultId || baseParams !== undefined || options.params !== undefined;

  const readParamsObject = (): Readonly<Record<string, unknown>> | undefined => {
    const dyn =
      typeof options.params === "function" ? options.params() : options.params;
    if (!baseParams && !dyn) return defaultId;
    return { ...defaultId, ...baseParams, ...dyn };
  };

  const initialCanonical = untrack(() => canonicalizeParams(readParamsObject()));
  let currentParamsObj = initialCanonical.params;
  let currentParamsKey = initialCanonical.key;
  let currentParamsCanonicalizable = initialCanonical.canonicalizable;

  let activeEntry = acquireSharedMount<Row>(
    client,
    view,
    viewName,
    hasExplicitParams,
    currentParamsObj,
    currentParamsKey,
    parkMs,
    maxParked,
    !currentParamsCanonicalizable,
  );
  let pendingEntry: SharedMountEntry<Row> | undefined;
  let pendingSettleUnsub: (() => void) | undefined;
  let activeSettleUnsub: (() => void) | undefined;
  let generation = 1;
  let hasEverSettled = !activeEntry.store.isLoadingSync() && activeEntry.store.isReadySync();
  let disposed = false;

  const [activeStore, setActiveStore] = createSignal<IncrementalViewStore<Row>>(activeEntry.store, {
    equals: false,
  });
  const [refreshingSig, setRefreshingSig] = createSignal<boolean>(false);

  const subscribeLoading = (
    loading: { subscribe(fn: (v: boolean) => void): () => void },
    setSlot: (u: (() => void) | undefined) => void,
    getSlot: () => (() => void) | undefined,
    onChange: (isLoading: boolean, unsubSelf: () => void) => void,
  ) => {
    let rawUnsub: (() => void) | undefined;
    let done = false;
    const unsubSelf = () => {
      if (done) return;
      done = true;
      const u = rawUnsub;
      rawUnsub = undefined;
      if (getSlot() === unsubSelf) setSlot(undefined);
      u?.();
    };
    setSlot(unsubSelf);
    rawUnsub = loading.subscribe((flag) => { if (!done) onChange(flag, unsubSelf); });
    if (done && rawUnsub) { const u = rawUnsub; rawUnsub = undefined; u(); }
  };

  const watchActiveSettlement = (entry: SharedMountEntry<Row>, gen: number) => {
    activeSettleUnsub?.();
    activeSettleUnsub = undefined;
    if (!entry.mounted.loading || !entry.mounted.loading.get()) {
      if (entry.store.isReadySync()) hasEverSettled = true;
      runNull(() => setRefreshingSig(false));
      return;
    }
    subscribeLoading(
      entry.mounted.loading,
      (u) => { activeSettleUnsub = u; },
      () => activeSettleUnsub,
      (isLoading, unsubSelf) => {
        if (disposed || gen !== generation) return unsubSelf();
        if (!isLoading) {
          unsubSelf();
          if (entry.store.isReadySync()) hasEverSettled = true;
          runNull(() => setRefreshingSig(false));
          scheduleFlush();
        }
      },
    );
  };

  // Bind only on opt-in and use the same ref-counted mount as a regular useView.
  let detail: DetailReads | undefined;
  const bindDetail = options.preview && (() => {
    const mode = options.preview!;
    const resolver = client as unknown as DetailClient;
    const target = activeEntry.mounted;
    // Keep defaults on the same generation as the acquired mount.
    const params = { ...target.params?.(), ...currentParamsObj };
    const input = { target, params: () => params };
    detail = mode === "auto"
      ? resolver.resolveViewDetail(activeEntry.mounted.view, input)
      : resolver.resolveDetail(mode, input);
  });
  if (bindDetail) {
    try { bindDetail(); }
    catch (error) { releaseSharedMount(activeEntry, { parkMs: 0 }); throw error; }
  }
  watchActiveSettlement(activeEntry, generation);
  let demand = options.demand === "auto" ? createViewDemand(demandTarget(activeEntry)) : undefined;

  const cancelPendingEntry = (parkOpts?: SolidViewDisposeOptions) => {
    pendingSettleUnsub?.();
    pendingSettleUnsub = undefined;
    if (pendingEntry) {
      const toRelease = pendingEntry;
      pendingEntry = undefined;
      releaseSharedMount(toRelease, parkOpts);
    }
  };

  const rebindToParams = (
    nextParams: Readonly<Record<string, unknown>>,
    nextKey: string,
    nextCanonicalizable: boolean,
    opts?: { readonly preservePrevious?: boolean; readonly bypassPool?: boolean; readonly forceDisposeOld?: boolean },
  ) => {
    if (disposed) return;
    const gen = ++generation;
    demand?.retarget();
    cancelPendingEntry({ parkMs: 0 });
    activeSettleUnsub?.();
    activeSettleUnsub = undefined;

    detail?.dispose();
    detail = undefined;
    const oldEntry = activeEntry;
    const preservePrev =
      !options.preview && Boolean(opts?.preservePrevious) &&
      oldEntry.store.isReadySync() &&
      oldEntry.store.getErrorSync() === undefined;

    let oldEntryReleased = false;
    if (opts?.forceDisposeOld && !preservePrev) {
      releaseSharedMount(oldEntry, { parkMs: 0 });
      oldEntryReleased = true;
    }

    const nextEntry = acquireSharedMount<Row>(
      client,
      view,
      viewName,
      hasExplicitParams,
      nextParams,
      nextKey,
      parkMs,
      maxParked,
      Boolean(opts?.bypassPool) || !nextCanonicalizable,
    );

    currentParamsObj = nextParams;
    currentParamsKey = nextKey;
    currentParamsCanonicalizable = nextCanonicalizable;
    if (demand) demand.retarget(demandTarget(nextEntry));

    const nextIsLoading = Boolean(nextEntry.mounted.loading?.get());

    if (preservePrev && nextIsLoading) {
      pendingEntry = nextEntry;
      runNull(() => setRefreshingSig(true));
      scheduleFlush();
      subscribeLoading(
        nextEntry.mounted.loading!,
        (u) => { pendingSettleUnsub = u; },
        () => pendingSettleUnsub,
        (stillLoading, unsubSelf) => {
          if (disposed || gen !== generation) {
            unsubSelf();
            return;
          }
          if (!stillLoading) {
            unsubSelf();
            pendingEntry = undefined;
            const prevToRelease = activeEntry;
            activeEntry = nextEntry;
            if (nextEntry.store.isReadySync()) hasEverSettled = true;
            runNull(() => {
              setActiveStore(() => nextEntry.store);
              setRefreshingSig(false);
            });
            releaseSharedMount(prevToRelease, opts?.forceDisposeOld ? { parkMs: 0 } : undefined);
            scheduleFlush();
          }
        },
      );
      return;
    }

    // Immediate switch to new generation (ZERO stale bleed across projects!)
    activeEntry = nextEntry;
    bindDetail?.();
    if (!oldEntryReleased) {
      releaseSharedMount(oldEntry, opts?.forceDisposeOld ? { parkMs: 0 } : undefined);
    }

    runNull(() => {
      setActiveStore(() => nextEntry.store);
      setRefreshingSig(hasEverSettled && nextIsLoading);
    });
    watchActiveSettlement(nextEntry, gen);
    scheduleFlush();
  };

  if (typeof source === "function" || hasReactiveParams) {
    createEffect(
      () => ({ client: typeof source === "function" ? source() : client, ...canonicalizeParams(readParamsObject()) }),
      (next) => {
        if (disposed) return;
        const changed = next.client !== client;
        if (!changed && sameCanonical(next, currentParamsKey, currentParamsObj, currentParamsCanonicalizable)) return;
        // Client changes cross an ownership boundary, even when the parameters match.
        if (changed) {
          client = next.client;
          hasEverSettled = false;
        }
        rebindToParams(next.params, next.key, next.canonicalizable, {
          preservePrevious: !changed && keepPreviousData,
          forceDisposeOld: changed,
        });
      },
    );
  }

  const dispose = (disposeOpts?: SolidViewDisposeOptions) => {
    if (disposed) return;
    disposed = true;
    generation++;
    demand?.dispose();
    activeSettleUnsub?.();
    activeSettleUnsub = undefined;
    cancelPendingEntry({ parkMs: 0 });
    detail?.dispose();
    releaseSharedMount(activeEntry, disposeOpts);
  };

  safeOnCleanup(() => dispose());

  const retry = () => !disposed && rebindToParams(currentParamsObj, currentParamsKey, currentParamsCanonicalizable, {
    preservePrevious: activeEntry.store.isReadySync() && activeEntry.store.getErrorSync() === undefined,
    bypassPool: true, forceDisposeOld: true,
  });

  const fwd = <K extends "successKeys" | "allKeys" | "rows" | "entries" | "one" | "value" | "count" | "ready" | "waiting" | "error">(k: K) => () => activeStore()[k]() as any;
  const row = (key: string): SolidKeyedRowHandle<Row> => ({
    value: () => activeStore().row(key).value(),
    entry: () => activeStore().row(key).entry(),
    waiting: () => activeStore().row(key).waiting(),
    error: () => activeStore().row(key).error(),
  });

  const handle: SolidViewHandle<Row> = {
    observeVisibility: el => {
      if (!disposed && options.demand !== false) return (demand ??= createViewDemand(demandTarget(pendingEntry ?? activeEntry))).observeVisibility(el);
    },
    successKeys: fwd("successKeys"),
    allKeys: fwd("allKeys"),
    row,
    rows: fwd("rows"),
    entries: fwd("entries"),
    one: fwd("one"),
    value: fwd("value"),
    count: fwd("count"),
    ready: fwd("ready"),
    refreshing: refreshingSig,
    waiting: fwd("waiting"),
    error: fwd("error"),
    retry,
    get mounted() { return activeEntry.mounted; },
    stats: () => ({ retainedCells: activeEntry.store.retainedCellCount(), fullScans: activeEntry.store.fullScanCount() }),
    dispose,
  };
  if (!options.preview) return handle;
  // Suppress stale data even during the render before the parameter effect runs.
  const current = () => {
    activeStore();
    if (disposed || (typeof source === "function" && source() !== client)) return;
    if (hasReactiveParams && !sameCanonical(canonicalizeParams(readParamsObject()), currentParamsKey,
      currentParamsObj, currentParamsCanonicalizable)) return;
    return detail;
  };
  return Object.assign(handle, {
    preview: () => current()?.preview(),
    value: () => current()?.value(),
    ready: () => current()?.ready() ?? false,
    coverage: () => current()?.coverage() ?? { state: "absent", fields: [] },
    field: (key: string) => current()?.field(key) ?? { available: false },
  });
}

// ---------------------------------------------------------------------------
// 4. `useSurface(contractOrSurface, options?)`
// ---------------------------------------------------------------------------

export interface DataSurfaceLike<Spec extends Record<string, any> = any> {
  readonly requires?: {
    readonly views?: Readonly<Record<string, any>>;
    readonly values?: Readonly<Record<string, any>>;
    readonly writes?: Readonly<Record<string, any>>;
    readonly state?: Readonly<Record<string, any>>;
    readonly collections?: Readonly<Record<string, any>>;
    readonly services?: Readonly<Record<string, any>>;
    readonly actions?: Readonly<Record<string, any>>;
  };
  resolve(
    client: any,
    options?: any,
  ): {
    readonly req: {
      readonly views?: Readonly<Record<string, SolidMountedViewLike<any>>>;
      readonly values?: Readonly<Record<string, any>>;
      readonly writes?: Readonly<Record<string, any>>;
      readonly state?: Readonly<Record<string, any>>;
      readonly collections?: Readonly<Record<string, any>>;
      readonly services?: Readonly<Record<string, any>>;
      readonly actions?: Readonly<Record<string, any>>;
      readonly tx?: any;
    };
    dispose(options?: SolidViewDisposeOptions): void;
  };
}

export interface DataRouteContractLike {
  readonly path: string;
  readonly routeId?: string;
  toSurface(): DataSurfaceLike;
  resolveContract?(input: {
    readonly params: Readonly<Record<string, string>>;
    readonly query?: Readonly<Record<string, unknown>>;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly views?: Readonly<Record<string, any>>;
    readonly state?: Readonly<Record<string, any>>;
    readonly actions?: Readonly<Record<string, any>>;
    readonly resolved?: Readonly<Record<string, unknown>>;
  }>;
}

export interface UseSurfaceOptions<TParams = Record<string, unknown>> {
  readonly demand?: "auto" | false;
  /** Explicit client override (defaults to `<UivmProvider>` context via `useClient()`). */
  readonly client?: SolidUivmClientLike;
  /** Reactive or static route/view params. */
  readonly params?: TParams | (() => TParams);
  /** Services required by the surface. */
  readonly services?: Readonly<Record<string, unknown>>;
  /** Optional explicit actions override or command binder. */
  readonly actions?: Readonly<Record<string, any>>;
  /** Optional custom submission tracker override (defaults to `client.pending` / `client.submissions`). */
  readonly tracker?: { readonly pending?: any; readonly submissions?: any };
  /** Keep unmounted views warm in BFCache for this many ms. Defaults to `30_000`. */
  readonly parkMs?: number;
  /** Max live parked cuts retained in LRU cache. Defaults to `12`. */
  readonly maxParked?: number;
}

export interface SolidSurfaceHandle<
  TViews extends Record<string, SolidViewHandle<any>> = Record<string, SolidViewHandle<any>>,
  TValues extends Record<string, any> = Record<string, any>,
  TWrites extends Record<string, any> = Record<string, any>,
  TState extends Record<string, any> = Record<string, any>,
  TCollections extends Record<string, any> = Record<string, any>,
  TActions extends Record<string, any> = Record<string, any>,
  TParams = Readonly<Record<string, unknown>>,
> {
  readonly views: TViews;
  readonly values: TValues;
  readonly writes: TWrites;
  readonly state: TState;
  readonly collections: TCollections;
  readonly services: Readonly<Record<string, any>>;
  readonly actions: TActions;
  readonly pending: any;
  readonly submissions: any;
  readonly params: Accessor<TParams>;
  readonly tx: any;
  dispose(options?: SolidViewDisposeOptions): void;
}

function isRouteContractLike(x: unknown): x is DataRouteContractLike {
  return (
    x !== null &&
    typeof x === "object" &&
    typeof (x as DataRouteContractLike).toSurface === "function"
  );
}

function runCmdWithValidation(cmd: any, input: Readonly<Record<string, unknown>>, ctx: any, depth = 0): any {
  if (depth > 16) throw new Error(`Composition depth exceeded: "${cmd.name}"`);
  const std = cmd.inputSchema?.["~standard"];
  const run = (v: any): any => {
    const r = cmd.__exec(v, ctx);
    return r && typeof r === "object" && typeof r.command?.__exec === "function" && "input" in r ? runCmdWithValidation(r.command, r.input, ctx, depth + 1) : r;
  };
  const check = (r: any) => {
    if (!r?.issues) return r && "value" in r ? r.value : input;
    const list = (Array.isArray(r.issues) ? r.issues : [r.issues]).map((i: any) => ({
      message: typeof i?.message === "string" ? i.message : String(i),
      ...(Array.isArray(i?.path) ? { path: i.path.map((s: any) => String(s && typeof s === "object" && "key" in s ? s.key : s)).filter(Boolean).join(".") } : {}),
    }));
    throw Object.assign(new Error(`Validation failed: ${list.map((i: any) => i.message).join("; ")}`), { issues: list });
  };
  if (typeof std?.validate === "function") {
    const raw = std.validate(input);
    return raw && typeof raw.then === "function" ? Promise.resolve(raw).then((r) => run(check(r))) : run(check(raw));
  }
  return run(input);
}

function bindContractAction(client: SolidUivmClientLike, raw: any, tracker?: any): any {
  if (typeof raw === "function") {
    if (!("__exec" in raw)) return raw;
    if (typeof client.bindCommand === "function") return client.bindCommand(raw, tracker);
    return (input?: Readonly<Record<string, unknown>>) => {
      const merged = { ...(input ?? {}), ...(raw.bound ?? {}) }, exec = () => runCmdWithValidation(raw, merged, { client, tx: client.tx, tracker });
      return tracker?.track ? tracker.track({ action: raw.name, params: merged, targets: raw.__inferAffects ? raw.__inferAffects(merged) : [] }, exec) : exec();
    };
  }
  return raw && typeof raw === "object" && "name" in raw && typeof client.action === "function" ? (input: any) => client.action!(raw, input) : raw;
}

type InferSurfaceViews<S> = S extends { readonly __routeViews?: infer V }
  ? { readonly [K in keyof V]: SolidViewHandle<SolidViewRowOf<V[K]>> &
      (V[K] extends { readonly previewSource: infer N extends DetailBinding } ? DetailResult<N> : {}) }
  : S extends { readonly requires?: { readonly views?: infer V } }
  ? V extends Readonly<Record<string, any>>
    ? { readonly [K in keyof V]: SolidViewHandle<SolidViewRowOf<V[K]>> }
    : Record<string, SolidViewHandle<any>>
  : Record<string, SolidViewHandle<any>>;

type InferSurfaceReqField<S, K extends string> = S extends { resolve(...a: any[]): { readonly req: infer R } }
  ? K extends keyof R
    ? NonNullable<R[K]>
    : Record<string, any>
  : Record<string, any>;

// Read the planner's parameter schema structurally so the Solid entry stays router-free.
type ViewParamsOf<V> =
  V extends { readonly view: infer D } ? ViewParamsOf<D> :
  V extends { toViewDef(): infer D } ? ViewParamsOf<D> :
  V extends { readonly tables: { readonly $params: { readonly __ivmSingleton: { readonly initial: infer P } } } }
    ? { readonly [K in keyof P]?: P[K] | Accessor<P[K]> }
    : Readonly<Record<string, unknown>>;

type BoundViewOptions<V> = Omit<UseViewOptions, "client" | "params"> & {
  readonly client?: never;
  readonly params?: ViewParamsOf<V> | Accessor<ViewParamsOf<V>>;
};

type SurfaceFor<S, P> = SolidSurfaceHandle<
  InferSurfaceViews<S>,
  InferSurfaceReqField<S, "values">,
  InferSurfaceReqField<S, "writes">,
  InferSurfaceReqField<S, "state">,
  InferSurfaceReqField<S, "collections">,
  InferSurfaceReqField<S, "actions">,
  P
>;

export interface SolidHooks<C extends SolidUivmClientLike, Reactive extends boolean = false> {
  /** Read inside a tracked scope or event handler to get the current client. */
  useClient(): C;
  useDetail<N extends DetailBinding>(definition: N, options: Omit<DetailOptions<N>, "client">): DetailResult<N>;
  useView<V extends SolidViewSpecLike>(
    view: V,
    options: BoundViewOptions<NoInfer<V>> & { readonly preview: "auto" },
  ): ProgressiveViewHandle<SolidViewRowOf<V>>;
  useView<V extends SolidViewSpecLike>(
    view: V,
    options?: BoundViewOptions<NoInfer<V>>,
  ): SolidViewHandle<V extends string ? unknown : SolidViewRowOf<V>>;
  /** A changing client returns an accessor so writes and actions follow client ownership. */
  useSurface<S extends DataSurfaceLike | DataRouteContractLike, P = Readonly<Record<string, unknown>>>(
    surface: S,
    options?: Omit<UseSurfaceOptions<P>, "client"> & { readonly client?: never },
  ): Reactive extends true ? Accessor<SurfaceFor<S, P>> : SurfaceFor<S, P>;
}

type HookDefaults = Pick<UseViewOptions, "demand">;
/** Bind hooks without mounting anything or taking ownership of the client. */
export function createSolidHooks<C extends SolidUivmClientLike>(source: Accessor<C>, defaults?: HookDefaults): SolidHooks<C, true>;
export function createSolidHooks<C extends SolidUivmClientLike>(source: C, defaults?: HookDefaults): SolidHooks<C>;
export function createSolidHooks<C extends SolidUivmClientLike>(source: SolidClientSource<C>, defaults?: HookDefaults): SolidHooks<C, boolean>;
export function createSolidHooks<C extends SolidUivmClientLike>(source: SolidClientSource<C>, defaults?: HookDefaults): SolidHooks<C, boolean> {
  return {
    useClient: () => useClient(typeof source === "function" ? source() : source),
    useDetail: (definition, options) => useDetail(definition, { ...defaults, ...options, client: source }),
    useView: ((view: SolidViewSpecLike, options?: UseViewOptions) =>
      useView(view, { ...defaults, ...options, client: source })) as SolidHooks<C>["useView"],
    useSurface: (surface, options) => {
      const mount = (client: C) => useSurface(surface, { ...defaults, ...options, client });
      if (typeof source !== "function") return mount(source);
      return createMemo(() => {
        const client = source();
        return untrack(() => mount(client));
      });
    },
  };
}

/**
 * Resolves a **data-only** `Surface` or `RouteContract` via `client` without
 * EVER invoking any `h` renderer (`surface.render` / `contract.surface` is never called!).
 *
 * Every view in `views` is wrapped as a reactive `SolidViewHandle` backed by the
 * ref-counted shared mount pool, so child components calling `useView(...)` on
 * the same compatible cut share ONE live mount & subscription!
 */
export function useSurface<
  TSurface extends DataSurfaceLike,
  TParams = Readonly<Record<string, unknown>>,
>(
  surface: TSurface,
  options?: UseSurfaceOptions<TParams>,
): SurfaceFor<TSurface, TParams>;
export function useSurface<
  TParams = Readonly<Record<string, unknown>>,
>(
  contractOrSurface: DataSurfaceLike | DataRouteContractLike,
  options?: UseSurfaceOptions<TParams>,
): SolidSurfaceHandle<any, any, any, any, any, any, TParams>;
export function useSurface<
  TParams = Readonly<Record<string, unknown>>,
>(
  contractOrSurface: DataSurfaceLike | DataRouteContractLike,
  options: UseSurfaceOptions<TParams> = {},
): SolidSurfaceHandle<any, any, any, any, any, any, TParams> {
  const client = useClient(options.client);
  const parkMs = options.parkMs ?? 30_000;
  const maxParked = options.maxParked ?? 12;

  const isContract = isRouteContractLike(contractOrSurface);
  const surface: DataSurfaceLike = isContract
    ? contractOrSurface.toSurface()
    : contractOrSurface;

  const paramsAccessor: Accessor<TParams> =
    typeof options.params === "function"
      ? (options.params as Accessor<TParams>)
      : () => ((options.params ?? {}) as TParams);

  const viewHandles: Record<string, SolidViewHandle<any>> = {};
  const requires = surface.requires;
  const declaredViews = requires?.views ?? {};
  const hasKeys = (o: unknown) => Boolean(o && Object.keys(o as object).length);
  const hasDerivedValues = hasKeys(requires?.values);
  const hasReactiveParams = typeof options.params === "function" || hasAccessorParamValues(options.params);
  const hasNonViewRequirements =
    hasDerivedValues || !requires || "writes state collections services actions".split(" ").some((k) => hasKeys((requires as any)[k]));

  const viewEntries = Object.entries(declaredViews);
  const hasResolveContract = isContract && typeof contractOrSurface.resolveContract === "function";
  for (const [alias, viewDef] of viewEntries) {
    viewHandles[alias] = useView(viewDef, {
      client,
      ...(options.demand !== undefined && { demand: options.demand }),
      ...(options.params !== undefined ? { params: options.params as any } : {}),
      parkMs,
      maxParked,
    });
  }

  // Resolve non-view requirements via `surface.resolve(...)` (NEVER calls `surface.render`!),
  // intercepting `client.mount` through our shared mount pool so views are NEVER double-mounted!
  let resolvedSurface: ReturnType<DataSurfaceLike["resolve"]> | undefined;
  let pooledHandlesFromResolve: SharedMountEntry<any>[] = [];
  let exposedValues: Record<string, any> = {};
  let disposed = false;

  if (hasNonViewRequirements) {
    const initialParams = untrack(() =>
      canonicalizeParams(paramsAccessor() as Readonly<Record<string, unknown>>),
    );
    const hasExplicitParams = options.params !== undefined;
    const stubUnusedViews = viewEntries.length > 0 && !hasDerivedValues;

    const svcOpt = options.services !== undefined ? { services: options.services } : undefined;
    const makePooledClient = (activeParams: Readonly<Record<string, unknown>>, bucket: SharedMountEntry<any>[]) =>
      new Proxy(client as Record<PropertyKey, any>, {
        get(target, prop) {
          if (prop === "mount") {
            return (v: any, mo?: { readonly params?: Readonly<Record<string, unknown>> }) => {
              const u = unwrapViewSpec(v);
              if (stubUnusedViews) return createErroredMountedStub(u.viewName);
              const mp = mo?.params ? { ...(u.baseParams ?? {}), ...mo.params } : hasExplicitParams ? { ...(u.baseParams ?? {}), ...activeParams } : u.baseParams;
              const c = canonicalizeParams(mp);
              const e = acquireSharedMount(client, u.view, u.viewName, hasExplicitParams || mo?.params !== undefined || u.baseParams !== undefined, c.params, c.key, parkMs, maxParked, !c.canonicalizable);
              bucket.push(e);
              return new Proxy(e.mounted, {
                get(m, key) {
                  if (key === "dispose") return () => {};
                  const v = Reflect.get(m, key);
                  return typeof v === "function" && !v.subscribe ? v.bind(m) : v;
                },
              });
            };
          }
          if (prop === "park") return () => {};
          const val = Reflect.get(target, prop, target);
          return typeof val === "function" ? val.bind(target) : val;
        },
      });

    try {
      resolvedSurface = surface.resolve(makePooledClient(initialParams.params, pooledHandlesFromResolve), svcOpt);
    } catch (err) {
      for (const h of Object.values(viewHandles)) h.dispose({ parkMs: 0 });
      for (const e of pooledHandlesFromResolve.splice(0)) releaseSharedMount(e, { parkMs: 0 });
      throw err;
    }

    // If `surface` did not expose `requires.views` statically, wrap views from `resolved.req.views`
    if (viewEntries.length === 0 && resolvedSurface.req.views) {
      for (const [alias, mountedView] of Object.entries(resolvedSurface.req.views)) {
        viewHandles[alias] = adaptMountedView(mountedView, { ownsMounted: false, ...(options.demand !== undefined && { demand: options.demand }) });
      }
    }

    if (hasDerivedValues && hasReactiveParams && resolvedSurface.req.values) {
      let currentSurfaceParamsKey = initialParams.key;
      let currentSurfaceParamsObj = initialParams.params;
      let currentSurfaceParamsCanon = initialParams.canonicalizable;
      const [activeValuesSig, setActiveValuesSig] = createSignal<Readonly<Record<string, any>>>(
        resolvedSurface.req.values,
        { equals: false },
      );

      for (const [alias, initialVal] of Object.entries(resolvedSurface.req.values)) {
        const readCur = () => { const c = activeValuesSig()[alias]; return typeof c === "function" ? c() : c?.get?.(); };
        const delegatedVal = Object.assign(readCur, {
          get: readCur,
          subscribe(listener: (v: any) => void) {
            let innerUnsub: (() => void) | undefined;
            let first = true;
            const stop = runNull(() =>
              createRoot((d) => {
                createEffect(() => activeValuesSig()[alias], (cur) => {
                  innerUnsub?.();
                  innerUnsub = typeof cur?.subscribe === "function" ? cur.subscribe(listener) : undefined;
                  if (innerUnsub && !first) listener(typeof cur.get === "function" ? cur.get() : cur());
                  first = false;
                });
                return d;
              }),
            );
            return () => (innerUnsub?.(), stop());
          },
          dispose() {},
        });
        Object.defineProperty(delegatedVal, "name", { value: initialVal?.name ?? alias, configurable: true, enumerable: true });
        exposedValues[alias] = delegatedVal;
      }

      createEffect(
        () => canonicalizeParams(paramsAccessor() as Readonly<Record<string, unknown>>),
        (next) => {
          if (disposed || sameCanonical(next, currentSurfaceParamsKey, currentSurfaceParamsObj, currentSurfaceParamsCanon)) return;
          const nextBucket: SharedMountEntry<any>[] = [];
          let nextResolved: ReturnType<DataSurfaceLike["resolve"]>;
          try {
            nextResolved = surface.resolve(
              makePooledClient(next.params, nextBucket),
              options.services !== undefined ? { services: options.services } : undefined,
            );
          } catch (err) {
            for (const entry of nextBucket) releaseSharedMount(entry, { parkMs: 0 });
            throw err;
          }
          currentSurfaceParamsKey = next.key;
          currentSurfaceParamsObj = next.params;
          currentSurfaceParamsCanon = next.canonicalizable;
          const prevResolved = resolvedSurface;
          const prevBucket = pooledHandlesFromResolve;
          resolvedSurface = nextResolved;
          pooledHandlesFromResolve = nextBucket;
          runNull(() => { setActiveValuesSig(() => nextResolved.req.values ?? {}); });
          prevResolved?.dispose({ parkMs: 0 });
          for (const entry of prevBucket) releaseSharedMount(entry);
          scheduleFlush();
        },
      );
    } else {
      exposedValues = (resolvedSurface.req.values ?? {}) as Record<string, any>;
    }
  }

  let currentActionsMap: Record<string, any> = {
    ...(resolvedSurface?.req.actions ?? {}),
    ...(options.actions ?? {}),
  };
  const explicitOverrideActions = options.actions ?? {};
  const [viewRevision, bumpViews] = createSignal(0);

  // For RouteContracts with `resolveContract`, re-resolve contract views & actions reactively on param change,
  // aborting/ignoring stale resolutions and publishing atomically!
  let contractAbort: AbortController | undefined;
  let contractActionsPromise: Promise<void> | undefined;

  const startContractResolution = (resolvedParams: Readonly<Record<string, unknown>>) => {
    if (!hasResolveContract || disposed) return;
    contractAbort?.abort();
    const abort = (contractAbort = new AbortController());

    currentActionsMap = { ...explicitOverrideActions };
    const sp: Record<string, string> = {};
    for (const [k, v] of Object.entries(resolvedParams)) if (v != null) sp[k] = String(v);
    const resolve = async () => {
      const res = await contractOrSurface.resolveContract!({ params: sp, signal: abort.signal });
      if (abort.signal.aborted) return;
      const nextActions: Record<string, any> = { ...(resolvedSurface?.req.actions ?? {}) };
      for (const [a, act] of Object.entries(res.actions ?? {})) {
        if (!(a in explicitOverrideActions)) nextActions[a] = bindContractAction(client, act, options.tracker);
      }
      Object.assign(nextActions, explicitOverrideActions);
      const rViews = res.views ?? {};
      runNull(() => {
        const next: typeof viewHandles = {};
        try {
          for (const [alias, spec] of Object.entries(rViews)) {
            const mode = spec?.modifiers?.scheduling;
            if (mode === "lazy" || mode === "preloadOnly") continue;
            const u = unwrapViewSpec(spec);
            next[alias] = useView(u.view, {
              client, params: u.baseParams ?? resolvedParams, parkMs, maxParked,
              ...(options.demand !== undefined && { demand: options.demand }),
              preview: spec.previewSource,
            });
          }
        } catch (error) {
          for (const handle of Object.values(next)) handle.dispose();
          throw error;
        }
        for (const [alias, old] of Object.entries(viewHandles)) {
          delete viewHandles[alias];
          old.dispose();
        }
        Object.assign(viewHandles, next);
        bumpViews(v => v + 1);
        currentActionsMap = nextActions;
        contractActionsPromise = undefined;
      });
      scheduleFlush();
    };
    contractActionsPromise = resolve();
    // Preserve the rejection for callers without requiring an action to be invoked.
    void contractActionsPromise.catch(() => {});
  };

  if (hasResolveContract) {
    const read = () => canonicalizeParams(paramsAccessor() as Readonly<Record<string, unknown>>);
    let last = untrack(read);
    startContractResolution(last.params);
    if (hasReactiveParams) {
      createEffect(read, next => {
        if (sameCanonical(next, last.key, last.params, last.canonicalizable)) return;
        last = next;
        startContractResolution(next.params);
      });
    }
  }

  const actionsProxy = isContract
    ? new Proxy({} as Record<string, any>, {
        get(_t, p) {
          if (typeof p !== "string") return Reflect.get(currentActionsMap, p);
          if (p in explicitOverrideActions) return explicitOverrideActions[p];
          if (!hasResolveContract) return currentActionsMap[p];
          return (...args: any[]) => {
            const signal = contractAbort!.signal;
            const invoke = () => {
              if (signal.aborted) throw new Error("Stale contract");
              const fn = currentActionsMap[p];
              if (typeof fn !== "function") throw new Error(`Unknown action "${p}"`);
              return fn(...args);
            };
            return contractActionsPromise ? contractActionsPromise.then(invoke) : invoke();
          };
        },
        has: (_t, p) => p in currentActionsMap,
        ownKeys: () => Reflect.ownKeys(currentActionsMap),
        getOwnPropertyDescriptor: (_t, p) => Reflect.getOwnPropertyDescriptor(currentActionsMap, p),
      })
    : currentActionsMap;

  const dispose = (disposeOpts?: SolidViewDisposeOptions) => {
    if (disposed) return;
    disposed = true;
    contractAbort?.abort();
    for (const handle of Object.values(viewHandles)) {
      handle.dispose(disposeOpts);
    }

    if (resolvedSurface) {
      resolvedSurface.dispose({ parkMs: 0 });
    }
    for (const entry of pooledHandlesFromResolve) {
      releaseSharedMount(entry, disposeOpts);
    }
    pooledHandlesFromResolve.length = 0;
  };

  safeOnCleanup(() => dispose());

  return {
    views: hasResolveContract ? new Proxy(viewHandles, {
      get(target, key) { viewRevision(); return Reflect.get(target, key); },
      ownKeys(target) { viewRevision(); return Reflect.ownKeys(target); },
    }) : viewHandles,
    values: exposedValues,
    writes: resolvedSurface?.req.writes ?? {},
    state: resolvedSurface?.req.state ?? {},
    collections: resolvedSurface?.req.collections ?? {},
    services: resolvedSurface?.req.services ?? {},
    actions: actionsProxy,
    pending: options.tracker?.pending ?? client.pending,
    submissions: options.tracker?.submissions ?? client.submissions,
    params: paramsAccessor,
    tx: resolvedSurface?.req.tx ?? client.tx,
    dispose,
  };
}

// ---------------------------------------------------------------------------
// 5. `createSolidForm(formHandleOrDef, options?)` — JSX-native spread props
// ---------------------------------------------------------------------------

export interface SolidFormOptionLike<V extends string = string> {
  readonly value: V;
  readonly label: string;
}

export type SolidReadableLike<T> =
  | (() => T)
  | {
      get(): T;
      subscribe(listener: (value: T) => void): () => void;
    };

export interface SolidFormFieldHandleInput<V = any> {
  readonly id: string;
  readonly errorId: string;
  readonly name: string;
  readonly label: string;
  readonly description?: string;
  readonly placeholder?: string;
  readonly control: string;
  readonly rows?: number;
  readonly step?: number;
  readonly required: boolean;
  readonly nullable?: boolean;
  readonly options: readonly SolidFormOptionLike[];
  readonly value: SolidReadableLike<V>;
  readonly error: SolidReadableLike<string | undefined>;
  readonly touched?: SolidReadableLike<boolean>;
  readonly dirty?: SolidReadableLike<boolean>;
  set(nextValue: V): void;
  blur?(): void;
  attrs?(): Record<string, unknown>;
}

export interface SolidHiddenContextInput {
  readonly type: "hidden";
  readonly name: string;
  readonly value: string;
}

export interface SolidHeadlessFormLike {
  readonly id: string;
  readonly def?: {
    readonly name?: string;
    readonly context?: readonly string[];
    readonly actionUrl?: string;
  };
  readonly fields: Readonly<Record<string, SolidFormFieldHandleInput<any>>>;
  readonly pending: SolidReadableLike<boolean>;
  readonly error: SolidReadableLike<string | undefined>;
  readonly errors?: SolidReadableLike<Readonly<Record<string, string | undefined>>>;
  readonly dirty?: SolidReadableLike<boolean>;
  values?(): Record<string, unknown>;
  contextValues?(): Record<string, unknown>;
  contextInputs?(): readonly { readonly type?: string; readonly name: string; readonly value: string }[];
  attrs(): {
    readonly id?: string;
    readonly method?: string;
    readonly action?: string;
    readonly noValidate?: boolean;
    readonly onSubmit?: (event?: any) => unknown;
  };
  validate?(): any;
  submit?(overrideSubmit?: any): Promise<any>;
  reset?(overrides?: any): void;
  dispose?(): void;
}

export interface SolidModelFormFieldMetaLike {
  readonly name: string;
  readonly kind: string;
  readonly label: string;
  readonly description?: string;
  readonly placeholder?: string;
  readonly control: string;
  readonly rows?: number;
  readonly step?: number;
  readonly required: boolean;
  readonly nullable: boolean;
  readonly options: readonly SolidFormOptionLike[];
  readonly constraints?: {
    readonly minLength?: number;
    readonly maxLength?: number;
    readonly min?: number;
    readonly max?: number;
    readonly pattern?: string | RegExp;
  };
}

export interface SolidModelFormDefLike<
  TRow extends Record<string, any> = Record<string, any>,
  TFieldKey extends keyof TRow & string = keyof TRow & string,
  TContextKey extends string = string,
> {
  readonly __uivmModelForm: true;
  readonly entity: string;
  readonly name: string;
  readonly mode: "create" | "edit";
  readonly actionUrl: string;
  readonly fieldNames: readonly TFieldKey[];
  readonly context: readonly TContextKey[];
  readonly fields: { readonly [K in TFieldKey]: SolidModelFormFieldMetaLike };
  readonly initialValues: { readonly [K in TFieldKey]: TRow[K] };
  readonly resetValues?: Partial<{ readonly [K in TFieldKey]: TRow[K] }>;
  validate(
    raw: Readonly<Record<string, unknown>>,
    options?: { readonly nativeForm?: boolean },
  ): {
    readonly ok: boolean;
    readonly value?: any;
    readonly issues: readonly ValidationIssue[];
    readonly fieldErrors: Readonly<Record<string, string>>;
    readonly message?: string;
  };
}

export interface CreateSolidFormOptions<TResult = unknown> {
  /** Optional `createForm` factory (from `@doeixd/uivm/drizzle`) when passing a `ModelFormDef`. */
  readonly createForm?: (def: any, options?: any) => SolidHeadlessFormLike;
  /** Optional explicit DOM ID prefix. */
  readonly id?: string;
  /** Static or reactive context values (e.g., `{ projectId: () => props.projectId }`). */
  readonly context?: Readonly<Record<string, unknown | (() => unknown)>>;
  /** Initial draft overrides. */
  readonly initial?: Readonly<Record<string, unknown>>;
  /** Optional persistent/shared draft store (`get`, `set`, `subscribe?`). */
  readonly draft?: {
    get(): Readonly<Record<string, any>>;
    set(partial: Partial<Record<string, any>>): void;
    subscribe?(listener: (value: Readonly<Record<string, any>>) => void): () => void;
  };
  /** Submit handler when instantiating directly from a `ModelFormDef`. */
  readonly submit?: (ctx: {
    readonly input: any;
    readonly context: Record<string, unknown>;
    readonly revision: number;
  }) => TResult | Promise<TResult>;
  readonly onSuccess?: (result: TResult) => void;
  readonly onError?: (error: unknown) => void;
  /** Whether to dispose an externally passed `HeadlessForm` on cleanup. Defaults to `false` for passed handles, `true` when constructed from a `ModelFormDef`. */
  readonly owned?: boolean;
  /** Optional reactive disabled override for all field inputs. */
  readonly disabled?: boolean | Accessor<boolean>;
}

export interface SolidFormRootProps {
  readonly id?: string;
  readonly action: string;
  readonly method: string;
  readonly noValidate: boolean;
  readonly onSubmit: (event: Event) => void;
}

export interface SolidFormContextHandle {
  readonly name: string;
  readonly value: Accessor<string>;
  readonly props: Accessor<SolidHiddenContextInput>;
}

export interface SolidFormFieldProps {
  readonly id: string;
  readonly name: string;
  readonly type?: string;
  readonly value?: string;
  readonly checked?: boolean;
  readonly required: boolean;
  readonly disabled: boolean;
  readonly placeholder?: string;
  readonly rows?: number;
  readonly step?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly min?: number;
  readonly max?: number;
  readonly pattern?: string;
  readonly "aria-invalid": "true" | "false";
  readonly "aria-describedby"?: string;
  readonly onInput?: (event: Event) => void;
  readonly onChange?: (event: Event) => void;
  readonly onBlur: (event?: Event) => void;
}

export interface SolidFormFieldHandle<V = any> {
  readonly id: string;
  readonly errorId: string;
  readonly name: string;
  readonly label: string;
  readonly description?: string;
  readonly placeholder?: string;
  readonly control: string;
  readonly rows?: number;
  readonly step?: number;
  readonly required: boolean;
  readonly nullable?: boolean;
  readonly options: readonly SolidFormOptionLike[];
  readonly value: Accessor<V>;
  readonly error: Accessor<string | undefined>;
  readonly touched: Accessor<boolean>;
  readonly dirty: Accessor<boolean>;
  set(nextValue: V): void;
  blur(): void;
  /** Returns reactive native JSX props ready for `<input {...field.props()} />` or `<select {...field.props()} />`. */
  readonly props: Accessor<SolidFormFieldProps>;
}

export interface SolidFormHandle<
  TFields extends Record<string, SolidFormFieldHandle<any>> = Record<string, SolidFormFieldHandle<any>>,
  TContext extends Record<string, SolidFormContextHandle> = Record<string, SolidFormContextHandle>,
> {
  readonly id: string;
  /** Returns native JSX `<form>` spread props ready for `<form {...form.props()}>`. */
  readonly props: Accessor<SolidFormRootProps>;
  /** Map of hidden context input handles (`<input {...form.context.projectId.props()} />`). */
  readonly context: TContext;
  /** Map of reactive field handles with `.props()`, `.value()`, `.error()`, `.set()`, `.blur()`. */
  readonly fields: TFields;
  /** Reactive flag: `true` while submission is in flight. */
  readonly submitting: Accessor<boolean>;
  /** Alias for `submitting`. */
  readonly pending: Accessor<boolean>;
  /** Reactive form-level error message (or `undefined`). */
  readonly error: Accessor<string | undefined>;
  /** Reactive map of field/form errors. */
  readonly errors: Accessor<Readonly<Record<string, string | undefined>>>;
  /** Reactive flag: `true` when any field differs from baseline. */
  readonly dirty: Accessor<boolean>;
  values(): Record<string, unknown>;
  validate(): any;
  submit(overrideSubmit?: any): Promise<any>;
  reset(overrides?: Record<string, unknown>): void;
  dispose(): void;
  readonly headless: SolidHeadlessFormLike;
}

function isModelFormDefLike(x: unknown): x is SolidModelFormDefLike {
  return (
    x !== null &&
    typeof x === "object" &&
    (x as SolidModelFormDefLike).__uivmModelForm === true
  );
}

function readSyncReadable<T>(readable: SolidReadableLike<T> | undefined, fallback: T): T {
  if (!readable) return fallback;
  if (typeof readable === "function") return readable();
  return readable.get();
}

function bridgeReadableToSignal<T>(
  readable: SolidReadableLike<T> | undefined,
  fallback: T,
  cleanups: Array<() => void>,
): Accessor<T> {
  if (!readable) return () => fallback;
  const sub = typeof (readable as any).subscribe === "function" ? (readable as any).subscribe.bind(readable) : undefined;
  if (!sub) return typeof readable === "function" ? readable : () => readable.get();
  const initial = untrack(() => readSyncReadable(readable, fallback));
  const [sig, setSig] = createSignal<T>(initial as Exclude<T, Function>, {
    equals: initial !== null && typeof initial === "object" ? false : Object.is,
  });
  let dead = false;
  const unsub = sub((next: T) => { if (!dead) (runNull(() => setSig((() => next) as any)), scheduleFlush()); });
  cleanups.push(() => ((dead = true), unsub()));
  return sig;
}

let standaloneSolidFormCounter = 0;
const formCounterByRoot = new WeakMap<Owner, number>();
export const resetSolidFormIdScope = (): void => { standaloneSolidFormCounter = 0; };
function nextStandaloneFormSeq(): number {
  let r = getOwner() as (Owner & { _parent?: Owner | null }) | null;
  if (!r) return ++standaloneSolidFormCounter;
  while (r._parent) r = r._parent as Owner & { _parent?: Owner | null };
  const n = (formCounterByRoot.get(r) ?? 0) + 1;
  formCounterByRoot.set(r, n);
  return n;
}

function extractFormErrorDetails(error: unknown) {
  const rawIssues = (isIvmValidationError(error) || (error && typeof error === "object" && "issues" in error)) && Array.isArray((error as any).issues)
    ? (error as { issues: readonly ValidationIssue[] }).issues
    : [];
  const fieldErrors: Record<string, string> = {};
  for (const i of rawIssues) {
    const k = i.path || "_form";
    if (!(k in fieldErrors)) fieldErrors[k] = i.message;
  }
  const message = error instanceof Error ? error.message : error && typeof error === "object" && "message" in error ? String((error as any).message) : String(error);
  return { message, issues: rawIssues, fieldErrors };
}

/**
 * Zero-planner-dependency structural fallback controller when a `ModelFormDef`
 * is passed directly to `createSolidForm(def, options)` without `options.createForm`.
 */
function createStandaloneHeadlessForm(
  def: SolidModelFormDefLike,
  options: CreateSolidFormOptions<any>,
): SolidHeadlessFormLike {
  const instanceId = options.id ?? `uivm-solid-form-${def.name}-${nextStandaloneFormSeq()}`;
  let disposed = false;
  let submitGen = 0;

  const makeBox = <T,>(val: T) => {
    const ls = new Set<(v: T) => void>();
    const live = Object.assign(() => val, {
      get: () => val,
      subscribe: (l: (v: T) => void) => (ls.add(l), () => { ls.delete(l); }),
    });
    return {
      live,
      get: () => val,
      set(next: T) {
        if (Object.is(val, next)) return;
        val = next;
        for (const l of [...ls]) l(val);
      },
    };
  };

  let baseline: Record<string, unknown> = { ...def.initialValues };
  for (const src of [options.draft?.get(), options.initial]) {
    if (src) for (const n of def.fieldNames) if (hasOwn.call(src, n) && src[n] !== undefined) baseline[n] = src[n];
  }

  let draftRevision = 0;
  type FieldBoxes = { readonly v: ReturnType<typeof makeBox<unknown>>; readonly e: ReturnType<typeof makeBox<string | undefined>>; readonly t: ReturnType<typeof makeBox<boolean>>; readonly d: ReturnType<typeof makeBox<boolean>> };
  const boxes = new Map<string, FieldBoxes>();
  for (const n of def.fieldNames) {
    boxes.set(n, { v: makeBox(baseline[n]), e: makeBox<string | undefined>(undefined), t: makeBox(false), d: makeBox(false) });
  }

  const pendingBox = makeBox(false);
  const errorBox = makeBox<string | undefined>(undefined);
  const errorsBox = makeBox<Record<string, string>>({});
  const dirtyBox = makeBox(false);
  let syncingFromDraft = false;
  const writeDraft = (patch: Record<string, unknown>) => {
    if (!options.draft) return;
    syncingFromDraft = true;
    try { options.draft.set(patch); } finally { syncingFromDraft = false; }
  };

  const recomputeDirty = () => {
    let any = false;
    for (const [n, b] of boxes) {
      const d = !Object.is(b.v.get(), baseline[n]);
      b.d.set(d);
      if (d) any = true;
    }
    dirtyBox.set(any);
  };

  const applyErrors = (map: Readonly<Record<string, string>>, formMsg: string | undefined) => {
    const clean: Record<string, string> = {};
    for (const [n, b] of boxes) {
      const msg = map[n];
      b.e.set(msg);
      if (msg !== undefined) clean[n] = msg;
    }
    if (map._form) clean._form = map._form;
    errorsBox.set(freeze(clean));
    errorBox.set(formMsg);
  };

  const unsubDraft = options.draft?.subscribe?.((nextDraft) => {
    if (disposed || syncingFromDraft) return;
    let changed = false;
    for (const [n, b] of boxes) {
      if (hasOwn.call(nextDraft, n) && !Object.is(b.v.get(), nextDraft[n])) (b.v.set(nextDraft[n]), (changed = true));
    }
    if (changed) (draftRevision++, recomputeDirty());
  });

  const setFieldValue = (name: string, nextVal: unknown, markTouched = true) => {
    if (disposed) return;
    const b = boxes.get(name)!;
    const changed = !Object.is(b.v.get(), nextVal);
    b.v.set(nextVal);
    if (markTouched) b.t.set(true);
    if (!changed) return;
    draftRevision++;
    writeDraft({ [name]: nextVal });
    if (b.e.get() !== undefined) {
      b.e.set(undefined);
      const nextErrs = { ...errorsBox.get() };
      delete nextErrs[name];
      errorsBox.set(freeze(nextErrs));
      if (!Object.keys(nextErrs).length) errorBox.set(undefined);
    }
    recomputeDirty();
  };

  const values = (): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [n, b] of boxes) out[n] = b.v.get();
    return out;
  };

  const contextValues = (): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const k of def.context) {
      const p = options.context?.[k];
      out[k] = typeof p === "function" ? (p as () => unknown)() : p;
    }
    return out;
  };

  const contextInputs = (): readonly SolidHiddenContextInput[] => {
    const ctx = contextValues();
    const out: SolidHiddenContextInput[] = [];
    for (const k of def.context) if (ctx[k] != null) out.push(freeze({ type: "hidden" as const, name: k, value: String(ctx[k]) }));
    return freeze(out);
  };

  const reset = (overrides?: Record<string, unknown>) => {
    if (disposed) return;
    const ov = overrides ?? {};
    const resetTpl = def.resetValues as Record<string, unknown> | undefined;
    const patch: Record<string, unknown> = {};
    for (const [n, b] of boxes) {
      const nextVal = hasOwn.call(ov, n) ? ov[n] : resetTpl && hasOwn.call(resetTpl, n) ? resetTpl[n] : resetTpl ? b.v.get() : baseline[n];
      b.v.set(nextVal);
      b.t.set(false);
      patch[n] = nextVal;
    }
    if (def.mode === "edit" && overrides) baseline = { ...baseline, ...patch };
    draftRevision++;
    writeDraft(patch);
    applyErrors({}, undefined);
    recomputeDirty();
  };

  const validateCurrent = () => {
    const res = def.validate(values());
    applyErrors(res.ok ? {} : res.fieldErrors, res.ok ? undefined : res.message);
    return res;
  };

  const submit = async (overrideSubmit?: any) => {
    if (disposed) return { ok: false, skipped: true, reason: "disposed" };
    if (pendingBox.get()) return { ok: false, skipped: true, reason: "pending" };
    const validation = validateCurrent();
    if (!validation.ok) {
      options.onError?.(new Error(validation.message ?? "Validation failed"));
      return { ok: false, reason: "validation", issues: validation.issues, fieldErrors: validation.fieldErrors };
    }
    const submitFn = overrideSubmit ?? options.submit;
    const myGen = ++submitGen, capRev = draftRevision, capCtx = contextValues();
    pendingBox.set(true);
    applyErrors({}, undefined);
    const sameCtx = () => draftRevision === capRev && shallowEqualRecord(contextValues(), capCtx);
    const stale = () => (disposed || myGen !== submitGen ? { ok: false, skipped: true, reason: disposed ? "disposed" : "superseded" } : null);
    try {
      const value = submitFn ? await submitFn({ input: validation.value, context: capCtx, revision: capRev }) : validation.value;
      const s = stale(); if (s) return s;
      pendingBox.set(false);
      if (sameCtx()) {
        if (def.mode === "create") reset();
        else ((baseline = { ...baseline, ...(validation.value as Record<string, unknown>) }), recomputeDirty());
      }
      options.onSuccess?.(value);
      return { ok: true, value, input: validation.value, context: capCtx };
    } catch (error) {
      const s = stale(); if (s) return s;
      pendingBox.set(false);
      const { message, issues, fieldErrors } = extractFormErrorDetails(error);
      if (sameCtx()) applyErrors(fieldErrors, message);
      options.onError?.(error);
      return { ok: false, reason: "error", error, issues, fieldErrors };
    }
  };

  const fields: Record<string, SolidFormFieldHandleInput<any>> = {};
  for (const [name, b] of boxes) {
    const meta = def.fields[name]!;
    fields[name] = freeze({
      id: `${instanceId}-${name}`,
      errorId: `${instanceId}-${name}-error`,
      name,
      label: meta.label,
      control: meta.control,
      required: meta.required,
      nullable: meta.nullable,
      options: meta.options,
      ...pickDef(meta, "description placeholder rows step"),
      value: b.v.live,
      error: b.e.live,
      touched: b.t.live,
      dirty: b.d.live,
      set: (nextVal: unknown) => setFieldValue(name, nextVal, true),
      blur: () => b.t.set(true),
      attrs() {
        const c = meta.constraints;
        const out = pickDef(c, "minLength maxLength min max");
        if (c?.pattern !== undefined) out.pattern = c.pattern instanceof RegExp ? c.pattern.source : c.pattern;
        return out;
      },
    });
  }

  return {
    id: instanceId,
    def,
    fields: freeze(fields),
    pending: pendingBox.live,
    error: errorBox.live,
    errors: errorsBox.live,
    dirty: dirtyBox.live,
    values,
    contextValues,
    contextInputs,
    attrs: () => ({
      id: instanceId,
      method: "post",
      action: def.actionUrl,
      noValidate: true,
      onSubmit: async (event?: any) => {
        event?.preventDefault?.();
        const elements = (event?.currentTarget ?? event?.target)?.elements as ArrayLike<any> | undefined;
        if (elements) {
          for (let i = 0; i < elements.length; i++) {
            const el = elements[i], elName = el?.name, b = elName ? boxes.get(elName) : undefined;
            if (!b) continue;
            const meta = def.fields[elName]!;
            const nextVal =
              el.type === "checkbox"
                ? Boolean(el.checked)
                : el.type !== "radio" && typeof el.value === "string"
                  ? meta.kind === "number" ? (el.value === "" ? (meta.nullable ? null : "") : Number(el.value)) : el.value
                  : undefined;
            if (nextVal !== undefined && !Object.is(b.v.get(), nextVal)) setFieldValue(elName, nextVal, false);
          }
        }
        return submit();
      },
    }),
    validate: validateCurrent,
    submit,
    reset,
    dispose() {
      if (disposed) return;
      disposed = true;
      submitGen++;
      unsubDraft?.();
    },
  };
}

/**
 * Adapts a `HeadlessForm` (from `createForm(...)`) OR directly instantiates a
 * `ModelFormDef` into a Solid 2 JSX-native form handle with spreadable
 * `form.props()`, `form.context[key].props()`, and `form.fields[name].props()`.
 */
export function createSolidForm<
  TForm extends SolidHeadlessFormLike,
>(
  headlessForm: TForm,
  options?: CreateSolidFormOptions<any>,
): SolidFormHandle<
  {
    readonly [K in keyof TForm["fields"] & string]: SolidFormFieldHandle<
      TForm["fields"][K] extends SolidFormFieldHandleInput<infer V> ? V : any
    >;
  },
  Record<string, SolidFormContextHandle>
>;
export function createSolidForm<
  TDef extends SolidModelFormDefLike<any, any, any>,
  TResult = unknown,
>(
  formDef: TDef,
  options?: CreateSolidFormOptions<TResult>,
): SolidFormHandle<
  {
    readonly [K in TDef["fieldNames"][number]]: SolidFormFieldHandle<TDef["initialValues"][K]>;
  },
  { readonly [C in TDef["context"][number]]: SolidFormContextHandle }
>;
export function createSolidForm(
  formHandleOrDef: SolidHeadlessFormLike | SolidModelFormDefLike,
  options: CreateSolidFormOptions<any> = {},
): SolidFormHandle<any, any> {
  ensureSolidReactiveBridge();

  const createdInternally = isModelFormDefLike(formHandleOrDef);
  const headless: SolidHeadlessFormLike = createdInternally
    ? options.createForm
      ? options.createForm(formHandleOrDef, pickDef(options, "id context initial draft submit onSuccess onError"))
      : createStandaloneHeadlessForm(formHandleOrDef, options)
    : formHandleOrDef;

  const owned = options.owned ?? createdInternally;
  const cleanups: Array<() => void> = [];

  const submitting = bridgeReadableToSignal<boolean>(headless.pending, false, cleanups);
  const error = bridgeReadableToSignal<string | undefined>(headless.error, undefined, cleanups);
  const errors = bridgeReadableToSignal<Readonly<Record<string, string | undefined>>>(headless.errors, {}, cleanups);
  const dirty = bridgeReadableToSignal<boolean>(headless.dirty, false, cleanups);
  const isDisabled = (): boolean => (typeof options.disabled === "function" ? options.disabled() : Boolean(options.disabled)) || submitting();

  const formProps: Accessor<SolidFormRootProps> = () => {
    const attrs = headless.attrs();
    return {
      ...pickDef(attrs, "id"),
      action: attrs.action ?? headless.def?.actionUrl ?? "",
      method: attrs.method ?? "post",
      noValidate: attrs.noValidate ?? true,
      onSubmit: (event: Event) => { void attrs.onSubmit?.(event); },
    };
  };

  const contextKeySet = new Set<string>([
    ...(headless.def?.context ?? []),
    ...Object.keys(options.context ?? {}),
  ]);
  for (const inp of untrack(() => headless.contextInputs?.() ?? [])) if (inp.name) contextKeySet.add(inp.name);

  const readContextValue = (k: string): string => {
    const raw =
      options.context && k in options.context
        ? typeof options.context[k] === "function" ? (options.context[k] as () => unknown)() : options.context[k]
        : (() => {
            const vals = headless.contextValues?.();
            return vals && hasOwn.call(vals, k) ? vals[k] : headless.contextInputs?.().find((i) => i.name === k)?.value;
          })();
    return raw == null ? "" : String(raw);
  };

  const contextRecord: Record<string, SolidFormContextHandle> = {};
  for (const ctxKey of contextKeySet) {
    const valueAcc: Accessor<string> = () => readContextValue(ctxKey);
    contextRecord[ctxKey] = freeze({
      name: ctxKey,
      value: valueAcc,
      props: (): SolidHiddenContextInput => ({ type: "hidden", name: ctxKey, value: valueAcc() }),
    });
  }

  const fieldsRecord: Record<string, SolidFormFieldHandle<any>> = {};
  for (const [name, rf] of Object.entries(headless.fields)) {
    const valSig = bridgeReadableToSignal<any>(rf.value, undefined, cleanups);
    const errSig = bridgeReadableToSignal<string | undefined>(rf.error, undefined, cleanups);
    const touchedSig = bridgeReadableToSignal<boolean>(rf.touched, false, cleanups);
    const dirtySig = bridgeReadableToSignal<boolean>(rf.dirty, false, cleanups);
    const ctrl = rf.control, isCheck = ctrl === "checkbox" || ctrl === "boolean", isSel = ctrl === "select" || ctrl === "enum", isNum = ctrl === "number";

    const onText = (e: Event) => {
      const raw = ((e?.currentTarget ?? e?.target) as { value?: string } | null)?.value ?? "";
      if (!isNum) return rf.set(raw);
      if (raw === "") return rf.set(rf.nullable ? null : "");
      const n = Number(raw);
      rf.set(Number.isFinite(n) ? n : raw);
    };
    const onCheck = (e: Event) => rf.set(Boolean(((e?.currentTarget ?? e?.target) as { checked?: boolean } | null)?.checked));
    const onBlur = () => rf.blur?.();

    const fieldProps: Accessor<SolidFormFieldProps> = () => {
      const curVal = valSig(), curErr = errSig();
      const base: Record<string, unknown> = {
        id: rf.id, name: rf.name, required: rf.required, disabled: isDisabled(),
        "aria-invalid": curErr ? "true" : "false",
        ...(curErr ? { "aria-describedby": rf.errorId } : {}),
        ...pickDef(rf, "placeholder rows step"),
        ...pickDef(untrack(() => rf.attrs?.()), "minLength maxLength min max pattern"),
        onBlur,
      };
      if (isCheck) ((base.type = "checkbox"), (base.checked = Boolean(curVal)), (base.onChange = onCheck));
      else {
        base.value = curVal == null ? "" : String(curVal);
        base.onChange = onText;
        if (!isSel) {
          if (ctrl === "number" || ctrl === "date") base.type = ctrl;
          else if (ctrl === "text" || ctrl === "string") base.type = "text";
          base.onInput = onText;
        }
      }
      return base as unknown as SolidFormFieldProps;
    };

    fieldsRecord[name] = freeze({
      id: rf.id, errorId: rf.errorId, name: rf.name, label: rf.label, control: ctrl, required: rf.required, options: rf.options,
      ...pickDef(rf, "description placeholder rows step nullable"),
      value: valSig, error: errSig, touched: touchedSig, dirty: dirtySig,
      set: (v: any) => rf.set(v), blur: onBlur, props: fieldProps,
    });
  }

  let disposed = false;
  const dispose = () => { if (!disposed) { disposed = true; for (const fn of cleanups.splice(0)) fn(); if (owned) headless.dispose?.(); } };
  safeOnCleanup(dispose);

  return {
    id: headless.id, props: formProps, context: freeze(contextRecord), fields: freeze(fieldsRecord),
    submitting, pending: submitting, error, errors, dirty,
    values: () => (typeof headless.values === "function" ? headless.values() : Object.fromEntries(Object.entries(fieldsRecord).map(([k, f]) => [k, untrack(f.value)]))),
    validate: () => headless.validate?.(),
    submit: (o?: any) => (typeof headless.submit === "function" ? headless.submit(o) : Promise.resolve(headless.attrs().onSubmit?.())),
    reset: (o?: Record<string, unknown>) => headless.reset?.(o),
    dispose, headless,
  };
}
