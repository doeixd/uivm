/**
 * First-class, router-free SolidJS 2.0 JSX adapter (`@doeixd/uivm/solid`).
 *
 * Strictly zero runtime dependency on `@tanstack/db`, `@doeixd/uivm-planner`,
 * `@solidjs/router`, DOM `h` helpers, or Vite — depends ONLY on `solid-js` and
 * `@doeixd/uivm-core` using structural contracts.
 *
 * Exports:
 * - `UivmProvider`, `UivmClientContext`, `useClient`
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
  trackLiveValue,
  type Delta,
  type Entry,
  type LiveSubscribable,
  type StreamSubscribable,
  type ValidationIssue,
} from "@doeixd/uivm-core";

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const hasOwn = Object.prototype.hasOwnProperty;

function safeOnCleanup(fn: () => void): void {
  if (getOwner()) solidOnCleanup(fn);
}

function unwrapCauseError(cause: Cause.Cause<unknown>): unknown {
  const errOpt = Cause.findErrorOption(cause);
  if (Option.isSome(errOpt)) return errOpt.value;
  return Cause.squash(cause);
}

function entryShallowEqual<Row>(
  a: Entry<Row, unknown> | undefined,
  b: Entry<Row, unknown> | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a._tag !== b._tag || a.waiting !== b.waiting) return false;
  if (AsyncResult.isSuccess(a) && AsyncResult.isSuccess(b)) {
    return Object.is(a.value, b.value);
  }
  if (AsyncResult.isFailure(a) && AsyncResult.isFailure(b)) {
    return Object.is(a.cause, b.cause) && Object.is(a.previousSuccess, b.previousSuccess);
  }
  return true;
}

function arrayShallowEqual<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

function shallowEqualRecord(
  a: Readonly<Record<string, unknown>>,
  b: Readonly<Record<string, unknown>>,
): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!hasOwn.call(b, k) || !Object.is(a[k], b[k])) return false;
  }
  return true;
}

function canonicalizeParams(
  raw: Readonly<Record<string, unknown>> | undefined,
): { readonly params: Readonly<Record<string, unknown>>; readonly key: string } {
  if (!raw) return { params: {}, key: "{}" };
  const keys = Object.keys(raw).sort();
  const clean: Record<string, unknown> = {};
  for (const k of keys) {
    const v = raw[k];
    if (v !== undefined) clean[k] = v;
  }
  return { params: clean, key: JSON.stringify(clean) };
}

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

let solidBridgeChecked = false;
let sharedBridgeOwner: Owner | null = null;
const solidBridgeValues = new WeakMap<object, BridgeEntry>();
const solidBridgeStreams = new WeakMap<object, BridgeEntry>();

function retainBridgeEntry(
  entry: BridgeEntry,
  attach: () => { readonly read: () => unknown; readonly dispose: () => void },
): () => unknown {
  entry.refs++;
  if (!entry.read) {
    if (!sharedBridgeOwner) {
      runWithOwner(null, () => {
        createRoot(() => {
          sharedBridgeOwner = getOwner();
        });
      });
    }
    const mounted = untrack(() => runWithOwner(sharedBridgeOwner, () => attach()));
    entry.read = mounted.read;
    entry.dispose = mounted.dispose;
  }
  safeOnCleanup(() => {
    entry.refs--;
    if (entry.refs <= 0 && !entry.detachScheduled) {
      entry.detachScheduled = true;
      queueMicrotask(() => {
        entry.detachScheduled = false;
        if (entry.refs <= 0 && entry.dispose) {
          const d = entry.dispose;
          entry.dispose = undefined;
          entry.read = undefined;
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
  if (solidBridgeChecked) return;
  solidBridgeChecked = true;

  // Probe whether a reactive bridge is already registered (e.g., from `@doeixd/uivm/dom`).
  let alreadyBridged = false;
  const probe: LiveSubscribable<number> = {
    get: () => 1,
    subscribe: () => {
      alreadyBridged = true;
      return () => {};
    },
  };
  runWithOwner(null, () => {
    const dispose = createRoot((d) => {
      const m = createMemo(() => trackLiveValue(probe));
      m();
      return d;
    });
    dispose();
  });
  if (alreadyBridged) return;

  setReactiveBridge({
    readValue<T>(source: LiveSubscribable<T>, cacheKey?: object): T {
      if (!getObserver()) return source.get();
      const key = cacheKey ?? source;
      let entry = solidBridgeValues.get(key);
      if (!entry) {
        entry = { refs: 0, detachScheduled: false, read: undefined, dispose: undefined };
        solidBridgeValues.set(key, entry);
      }
      return retainBridgeEntry(entry, () => {
        const initial = source.get();
        let disposed = false;
        const [val, setVal] = createSignal<T>(initial as Exclude<T, Function>, {
          equals:
            (initial !== null && typeof initial === "object") || AsyncResult.isAsyncResult(initial)
              ? false
              : Object.is,
        });
        const unsub = source.subscribe((next) => {
          if (disposed) return;
          runWithOwner(null, () => {
            setVal((() => next) as any);
          });
          scheduleFlush();
        });
        return {
          read: val,
          dispose() {
            disposed = true;
            try {
              unsub();
            } catch {
              /* ignore */
            }
          },
        };
      })() as T;
    },
    trackStream(source: StreamSubscribable): void {
      if (!getObserver()) return;
      let entry = solidBridgeStreams.get(source);
      if (!entry) {
        entry = { refs: 0, detachScheduled: false, read: undefined, dispose: undefined };
        solidBridgeStreams.set(source, entry);
      }
      retainBridgeEntry(entry, () => {
        let disposed = false;
        const [ver, setVer] = createSignal(0);
        const unsub = source.subscribe(() => {
          if (disposed) return;
          runWithOwner(null, () => {
            setVer((n) => n + 1);
          });
          scheduleFlush();
        });
        return {
          read: ver,
          dispose() {
            disposed = true;
            try {
              unsub();
            } catch {
              /* ignore */
            }
          },
        };
      })();
    },
    observe(fn: () => void): () => void {
      return runWithOwner(null, () =>
        createRoot((dispose) => {
          createEffect(
            () => {
              fn();
            },
            () => {},
          );
          return dispose;
        }),
      );
    },
  });
}

// ---------------------------------------------------------------------------
// Structural contracts (zero dependency on planner / TanStack DB / router)
// ---------------------------------------------------------------------------

export interface SolidMountedViewLike<Row = any> {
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

function unwrapViewSpec(viewOrSpec: SolidViewSpecLike<any>): {
  readonly view: any;
  readonly viewName: string;
  readonly baseParams?: Readonly<Record<string, unknown>>;
} {
  if (typeof viewOrSpec === "string") {
    return { view: viewOrSpec, viewName: viewOrSpec };
  }
  if (viewOrSpec && typeof viewOrSpec === "object") {
    if ("toViewDef" in viewOrSpec && typeof viewOrSpec.toViewDef === "function") {
      const def = viewOrSpec.toViewDef();
      return {
        view: def,
        viewName: def.name,
        ...(viewOrSpec.params ? { baseParams: viewOrSpec.params } : {}),
      };
    }
    if ("view" in viewOrSpec && viewOrSpec.view && typeof viewOrSpec.view === "object") {
      return {
        view: viewOrSpec.view,
        viewName: viewOrSpec.view.name,
        ...(viewOrSpec.params ? { baseParams: viewOrSpec.params } : {}),
      };
    }
    if ("name" in viewOrSpec && typeof viewOrSpec.name === "string") {
      return { view: viewOrSpec, viewName: viewOrSpec.name };
    }
  }
  throw new TypeError("useView: expected a ViewDef, view spec, or view name string.");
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
  if (!ctx) {
    throw new Error(
      "useClient() must be called inside <UivmProvider client={...}> or passed an explicit { client } option.",
    );
  }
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

interface FailureRecord {
  readonly error: unknown;
  readonly hasPreviousSuccess: boolean;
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

function entryParts<Row>(entry: Entry<Row, unknown> | undefined): {
  readonly value: Row | undefined;
  readonly waiting: boolean;
  readonly error: unknown;
  readonly isSuccess: boolean;
  readonly hasUsableValue: boolean;
  readonly isInitial: boolean;
  readonly failure: FailureRecord | undefined;
} {
  if (!entry) {
    return {
      value: undefined,
      waiting: false,
      error: undefined,
      isSuccess: false,
      hasUsableValue: false,
      isInitial: false,
      failure: undefined,
    };
  }
  if (AsyncResult.isSuccess(entry)) {
    return {
      value: entry.value,
      waiting: Boolean(entry.waiting),
      error: undefined,
      isSuccess: true,
      hasUsableValue: true,
      isInitial: false,
      failure: undefined,
    };
  }
  if (AsyncResult.isFailure(entry)) {
    const err = unwrapCauseError(entry.cause as Cause.Cause<unknown>);
    const hasPrev = Option.isSome(entry.previousSuccess);
    const prevVal = hasPrev ? entry.previousSuccess.value.value : undefined;
    return {
      value: prevVal,
      waiting: Boolean(entry.waiting),
      error: err,
      isSuccess: false,
      hasUsableValue: hasPrev,
      isInitial: false,
      failure: { error: err, hasPreviousSuccess: hasPrev },
    };
  }
  return {
    value: undefined,
    waiting: Boolean(entry.waiting),
    error: undefined,
    isSuccess: false,
    hasUsableValue: false,
    isInitial: true,
    failure: undefined,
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
  retainedCellCount(): number;
  fullScanCount(): number;
  dispose(): void;
}

function createIncrementalViewStore<Row>(
  mounted: SolidMountedViewLike<Row>,
  mountError?: unknown,
): IncrementalViewStore<Row> {
  return runWithOwner(null, () => {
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
    const failureKeyMap = new Map<string, FailureRecord>();
    let successCount = 0;
    let recoverableFailureCount = 0;

    let orderedAllKeys: string[] = [];
    let orderedSuccessKeys: string[] = [];
    let lastOrderVersion: number | undefined =
      typeof mounted.rows.orderVersion === "function" ? mounted.rows.orderVersion() : undefined;

    const updateKeyAccounting = (
      key: string,
      prev: Entry<Row, unknown> | undefined,
      next: Entry<Row, unknown> | undefined,
    ): {
      readonly membershipChanged: boolean;
      readonly successMembershipChanged: boolean;
    } => {
      const existed = prev !== undefined;
      const exists = next !== undefined;
      const prevParts = entryParts(prev);
      const nextParts = entryParts(next);

      if (prevParts.isSuccess) successCount--;
      if (prevParts.isInitial) initialKeySet.delete(key);
      if (prevParts.waiting) waitingKeySet.delete(key);
      if (prevParts.failure) {
        if (prevParts.failure.hasPreviousSuccess) recoverableFailureCount--;
        failureKeyMap.delete(key);
      }

      if (exists && next) {
        entriesByKey.set(key, next);
        if (nextParts.isSuccess) successCount++;
        if (nextParts.isInitial) initialKeySet.add(key);
        if (nextParts.waiting) waitingKeySet.add(key);
        if (nextParts.failure) {
          if (nextParts.failure.hasPreviousSuccess) recoverableFailureCount++;
          failureKeyMap.set(key, nextParts.failure);
        }
      } else {
        entriesByKey.delete(key);
      }

      return {
        membershipChanged: existed !== exists,
        successMembershipChanged: prevParts.hasUsableValue !== nextParts.hasUsableValue,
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
      if (failureKeyMap.size === 0) return undefined;
      const first = failureKeyMap.values().next().value;
      return first?.error;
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
    const [loadingSig, setLoadingSig] = createSignal<boolean>(initialLoading);
    const [readySig, setReadySig] = createSignal<boolean>(computeReady(initialLoading));
    const [waitingSig, setWaitingSig] = createSignal<boolean>(waitingKeySet.size > 0);
    const [errorSig, setErrorSig] = createSignal<unknown>(computeError());

    const registerWeakAbsent = (key: string, cell: InternalRowCell<Row>): void => {
      if (disposed) return;
      if (weakAbsentCells.size > 1024) {
        for (const [k, r] of weakAbsentCells) {
          if (r.deref() === undefined) weakAbsentCells.delete(k);
        }
      }
      const ref = new WeakRef(cell);
      weakAbsentCells.set(key, ref);
      weakAbsentRegistry?.register(cell, { key, ref }, cell);
    };

    const retainAbsentCell = (key: string, cell: InternalRowCell<Row>): void => {
      const owner = getOwner();
      if (!owner || disposed) return;
      if (!cell.owners) cell.owners = new WeakSet();
      if (cell.owners.has(owner)) return;
      cell.owners.add(owner);
      cell.pendingRefs++;
      if (!entriesByKey.has(key)) {
        pendingCells.set(key, cell);
      }
      solidOnCleanup(() => {
        cell.owners?.delete(owner);
        cell.pendingRefs = Math.max(0, cell.pendingRefs - 1);
        if (cell.pendingRefs === 0 && pendingCells.get(key) === cell) {
          pendingCells.delete(key);
        }
      });
    };

    const pushCellUpdate = (
      key: string,
      next: Entry<Row, unknown> | undefined,
      removed: boolean,
    ): void => {
      let cell = cells.get(key);
      if (!cell && !removed) {
        cell = pendingCells.get(key) ?? weakAbsentCells.get(key)?.deref();
        if (cell) {
          pendingCells.delete(key);
          weakAbsentCells.delete(key);
          cells.set(key, cell);
        }
      }
      if (!cell) return;
      const parts = entryParts(next);
      cell.setEntry(() => next);
      cell.setValue(() => parts.value);
      cell.setWaiting(parts.waiting);
      cell.setError(() => parts.error);
      if (removed) {
        cells.delete(key);
        if (!disposed) {
          registerWeakAbsent(key, cell);
          if (cell.pendingRefs > 0) {
            pendingCells.set(key, cell);
          }
        }
      }
    };

    const rebuildOrderedKeyArrays = (): void => {
      const nextAll: string[] = [];
      const nextSuccess: string[] = [];
      const streamKeys = mounted.rows.keys();
      for (let i = 0; i < streamKeys.length; i++) {
        const k = streamKeys[i]!;
        const entry = entriesByKey.get(k);
        if (!entry) continue;
        nextAll.push(k);
        if (hasUsableEntryValue(entry)) nextSuccess.push(k);
      }
      if (!arrayShallowEqual(orderedAllKeys, nextAll)) {
        orderedAllKeys = nextAll;
        setAllKeys(orderedAllKeys);
      }
      if (!arrayShallowEqual(orderedSuccessKeys, nextSuccess)) {
        orderedSuccessKeys = nextSuccess;
        setSuccessKeys(orderedSuccessKeys);
      }
    };

    const syncStatusSignals = (isLoading: boolean, oneMightHaveChanged: boolean): void => {
      setCountSig(entriesByKey.size);
      setWaitingSig(waitingKeySet.size > 0);
      setErrorSig(() => computeError());
      setReadySig(computeReady(isLoading));
      if (oneMightHaveChanged) {
        const nextOne = mounted.one.get();
        setOneSig(() => nextOne);
      }
    };

    const applySnapshotFallback = (): void => {
      fullScans++;
      const streamKeys = mounted.rows.keys();
      const seen = new Set<string>();
      const nextAll: string[] = [];
      const nextSuccess: string[] = [];
      let anyChanged = false;

      for (let i = 0; i < streamKeys.length; i++) {
        const k = streamKeys[i]!;
        const nextEntry = mounted.rows.get(k);
        if (!nextEntry) continue;
        seen.add(k);
        nextAll.push(k);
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
          const prevEntry = entriesByKey.get(prevKey);
          updateKeyAccounting(prevKey, prevEntry, undefined);
          pushCellUpdate(prevKey, undefined, true);
          anyChanged = true;
        }
      }

      if (!arrayShallowEqual(orderedAllKeys, nextAll)) {
        orderedAllKeys = nextAll;
        setAllKeys(orderedAllKeys);
        anyChanged = true;
      }
      if (!arrayShallowEqual(orderedSuccessKeys, nextSuccess)) {
        orderedSuccessKeys = nextSuccess;
        setSuccessKeys(orderedSuccessKeys);
        anyChanged = true;
      }

      if (anyChanged) {
        setContentVersion((v) => v + 1);
      }
      syncStatusSignals(loadingSig(), true);
    };

    const applyDeltas = (deltas?: readonly Delta<Row, unknown>[]): void => {
      if (disposed) return;

      runWithOwner(null, () => {
        const canUseDeltaFastPath =
          Array.isArray(deltas) &&
          deltas.length > 0 &&
          deltas.every((d) => Array.isArray(d.path) && d.path.length === 1);

        if (!canUseDeltaFastPath) {
          applySnapshotFallback();
          return;
        }

        const touchedKeys = new Set<string>();
        for (let i = 0; i < deltas.length; i++) {
          touchedKeys.add(deltas[i]!.path[0]!);
        }

        let membershipOrSuccessChanged = false;
        let anyEntryChanged = false;
        const firstKey = orderedAllKeys[0];
        let firstKeyTouched = false;

        for (const k of touchedKeys) {
          if (k === firstKey) firstKeyTouched = true;
          const prevEntry = entriesByKey.get(k);
          const nextEntry = mounted.rows.get(k);
          if (entryShallowEqual(prevEntry, nextEntry)) continue;
          anyEntryChanged = true;
          const { membershipChanged, successMembershipChanged } = updateKeyAccounting(
            k,
            prevEntry,
            nextEntry,
          );
          pushCellUpdate(k, nextEntry, nextEntry === undefined);
          if (membershipChanged || successMembershipChanged) {
            membershipOrSuccessChanged = true;
          }
        }

        let orderChanged = false;
        if (typeof mounted.rows.orderVersion === "function") {
          const nextVer = mounted.rows.orderVersion();
          if (nextVer !== lastOrderVersion) {
            lastOrderVersion = nextVer;
            orderChanged = true;
          }
        } else if (!membershipOrSuccessChanged) {
          // Stream without `orderVersion()`: check if keys order actually changed
          const currentStreamKeys = mounted.rows.keys();
          if (!arrayShallowEqual(orderedAllKeys, currentStreamKeys)) {
            orderChanged = true;
          }
        }

        if (membershipOrSuccessChanged || orderChanged) {
          rebuildOrderedKeyArrays();
        }

        if (anyEntryChanged || membershipOrSuccessChanged || orderChanged) {
          setContentVersion((v) => v + 1);
        }

        syncStatusSignals(
          loadingSig(),
          firstKeyTouched || membershipOrSuccessChanged || orderChanged || orderedAllKeys.length <= 1,
        );
      });

      scheduleFlush();
    };

    const unsubRows = mounted.rows.subscribe(applyDeltas);

    const unsubLoading = mounted.loading?.subscribe((nextLoading) => {
      if (disposed) return;
      runWithOwner(null, () => {
        const flag = Boolean(nextLoading);
        setLoadingSig(flag);
        setReadySig(computeReady(flag));
      });
      scheduleFlush();
    });

    const unsubOne = mounted.one.subscribe(() => {
      if (disposed) return;
      runWithOwner(null, () => {
        const nextOne = mounted.one.get();
        setOneSig(() => nextOne);
      });
      scheduleFlush();
    });

    // Lazy cached convenience accessors: ZERO allocation unless read, ZERO createMemo in effect callbacks!
    let cachedRowsVer = -1;
    let cachedRowsKeysRef: readonly string[] | undefined;
    let cachedRows: readonly Row[] = [];
    const rowsAccessor: Accessor<readonly Row[]> = () => {
      const keys = successKeys();
      const ver = contentVersion();
      if (ver === cachedRowsVer && keys === cachedRowsKeysRef) {
        return cachedRows;
      }
      const out: Row[] = new Array(keys.length);
      let len = 0;
      for (let i = 0; i < keys.length; i++) {
        const val = unwrapUsableEntryValue(entriesByKey.get(keys[i]!));
        if (val !== undefined) {
          out[len++] = val;
        }
      }
      if (len !== out.length) out.length = len;
      cachedRowsVer = ver;
      cachedRowsKeysRef = keys;
      cachedRows = out;
      return out;
    };

    let cachedEntriesVer = -1;
    let cachedEntriesKeysRef: readonly string[] | undefined;
    let cachedEntries: readonly (readonly [string, Entry<Row, unknown>])[] = [];
    const entriesAccessor: Accessor<readonly (readonly [string, Entry<Row, unknown>])[]> = () => {
      const keys = allKeys();
      const ver = contentVersion();
      if (ver === cachedEntriesVer && keys === cachedEntriesKeysRef) {
        return cachedEntries;
      }
      const out: Array<readonly [string, Entry<Row, unknown>]> = [];
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]!;
        const entry = entriesByKey.get(k);
        if (entry) out.push([k, entry] as const);
      }
      cachedEntriesVer = ver;
      cachedEntriesKeysRef = keys;
      cachedEntries = out;
      return out;
    };

    const valueAccessor: Accessor<Row | undefined> = () => {
      return unwrapUsableEntryValue(oneSig());
    };

    const row = (key: string): SolidKeyedRowHandle<Row> => {
      let existing =
        cells.get(key) ?? pendingCells.get(key) ?? weakAbsentCells.get(key)?.deref();

      if (!existing) {
        // Allocate per-key reactive cell lazily inside null owner so it lives with the store
        existing = runWithOwner(null, () => {
          const initial = entriesByKey.get(key);
          const parts = entryParts(initial);
          const [entrySig, setEntry] = createSignal<Entry<Row, unknown> | undefined>(initial, {
            equals: entryShallowEqual,
          });
          const [valSig, setValue] = createSignal<Row | undefined>(
            parts.value as Exclude<Row, Function> | undefined,
          );
          const [waitSig, setWaiting] = createSignal<boolean>(parts.waiting);
          const [errSig, setError] = createSignal<unknown>(parts.error);

          let cellRef!: InternalRowCell<Row>;
          const touchCell = () => {
            if (!entriesByKey.has(key) && getOwner()) {
              retainAbsentCell(key, cellRef);
            }
          };

          const handle: SolidKeyedRowHandle<Row> = Object.freeze({
            value: () => {
              touchCell();
              return valSig();
            },
            entry: () => {
              touchCell();
              return entrySig();
            },
            waiting: () => {
              touchCell();
              return waitSig();
            },
            error: () => {
              touchCell();
              return errSig();
            },
          });
          cellRef = { setEntry, setValue, setWaiting, setError, handle, pendingRefs: 0 };
          return cellRef;
        });

        if (entriesByKey.has(key)) {
          cells.set(key, existing);
        } else {
          registerWeakAbsent(key, existing);
        }
      }

      if (!entriesByKey.has(key)) {
        retainAbsentCell(key, existing);
      } else if (!cells.has(key)) {
        pendingCells.delete(key);
        weakAbsentCells.delete(key);
        cells.set(key, existing);
      }

      return existing.handle;
    };

    const dispose = (): void => {
      if (disposed) return;
      disposed = true;
      unsubRows();
      unsubLoading?.();
      unsubOne();
      cells.clear();
      pendingCells.clear();
      weakAbsentCells.clear();
      entriesByKey.clear();
      waitingKeySet.clear();
      initialKeySet.clear();
      failureKeyMap.clear();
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
  readonly client: SolidUivmClientLike;
  readonly mounted: SolidMountedViewLike<Row>;
  readonly store: IncrementalViewStore<Row>;
  refCount: number;
  parkMs: number;
  maxParked: number;
  released: boolean;
}

const clientMountPools = new WeakMap<object, Map<string, SharedMountEntry<any>>>();
const clientActiveEntries = new WeakMap<object, Set<SharedMountEntry<any>>>();
const clientDisposeHooked = new WeakSet<object>();

function getClientPool(client: SolidUivmClientLike): Map<string, SharedMountEntry<any>> {
  let pool = clientMountPools.get(client);
  if (!pool) {
    pool = new Map();
    clientMountPools.set(client, pool);
    let activeSet = clientActiveEntries.get(client);
    if (!activeSet) {
      activeSet = new Set();
      clientActiveEntries.set(client, activeSet);
    }
    if (!clientDisposeHooked.has(client)) {
      clientDisposeHooked.add(client);
      client.onDispose?.(() => {
        const p = clientMountPools.get(client);
        const all = clientActiveEntries.get(client);
        if (all) {
          for (const entry of [...all]) {
            entry.released = true;
            entry.refCount = 0;
            entry.store.dispose();
          }
          all.clear();
        }
        if (p) {
          for (const entry of [...p.values()]) {
            entry.released = true;
            entry.refCount = 0;
            entry.store.dispose();
          }
          p.clear();
        }
      });
    }
  }
  return pool;
}

function makePoolKey(
  viewName: string,
  hasExplicitParams: boolean,
  canonicalParamsKey: string,
): string {
  return hasExplicitParams ? `${viewName}\u0000p:${canonicalParamsKey}` : `${viewName}\u0000__implicit__`;
}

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
    const existing = pool.get(poolKey);
    if (existing && !existing.released) {
      existing.refCount++;
      existing.parkMs = Math.max(existing.parkMs, parkMs);
      existing.maxParked = Math.max(existing.maxParked, maxParked);
      return existing as SharedMountEntry<Row>;
    }
  }

  let mounted: SolidMountedViewLike<Row>;
  let mountError: unknown = undefined;
  try {
    mounted = client.mount<Row>(
      view,
      hasExplicitParams ? { params: { ...params } } : undefined,
    );
  } catch (err) {
    mountError = err;
    mounted = createErroredMountedStub<Row>(viewName);
  }

  const store = createIncrementalViewStore<Row>(mounted, mountError);
  const entry: SharedMountEntry<Row> = {
    poolKey,
    client,
    mounted,
    store,
    refCount: 1,
    parkMs,
    maxParked,
    released: false,
  };
  if (!bypassPool && mountError === undefined) {
    pool.set(poolKey, entry);
  }
  clientActiveEntries.get(client)?.add(entry);
  return entry;
}

function releaseSharedMount(
  entry: SharedMountEntry<any>,
  disposeOpts?: SolidViewDisposeOptions,
): void {
  if (entry.released) return;
  entry.refCount--;
  if (entry.refCount > 0) return;

  entry.released = true;
  clientActiveEntries.get(entry.client)?.delete(entry);
  const pool = clientMountPools.get(entry.client);
  if (pool && pool.get(entry.poolKey) === entry) {
    pool.delete(entry.poolKey);
  }
  entry.store.dispose();

  const ttl = disposeOpts?.parkMs ?? entry.parkMs;
  const max = disposeOpts?.maxParked ?? entry.maxParked;
  if (ttl > 0 && typeof entry.client.park === "function") {
    entry.client.park(entry.mounted, { ttlMs: ttl, maxParked: max });
  } else {
    entry.mounted.dispose();
  }
}

function createErroredMountedStub<Row>(viewName: string): SolidMountedViewLike<Row> {
  return {
    view: { name: viewName },
    rows: {
      keys: () => [],
      get: () => undefined,
      subscribe: () => () => {},
    },
    one: {
      get: () => undefined,
      subscribe: () => () => {},
    },
    count: {
      get: () => 0,
      subscribe: () => () => {},
    },
    loading: {
      get: () => false,
      subscribe: () => () => {},
    },
    dispose() {},
  };
}

// ---------------------------------------------------------------------------
// 3. `useView(viewOrSpec, options?)` & `adaptMountedView(mounted)`
// ---------------------------------------------------------------------------

export interface UseViewOptions {
  /** Explicit client override (defaults to `<UivmProvider>` context via `useClient()`). */
  readonly client?: SolidUivmClientLike;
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
    readonly client?: SolidUivmClientLike;
    readonly parkMs?: number;
    readonly maxParked?: number;
  },
): SolidViewHandle<Row> {
  ensureSolidReactiveBridge();
  const store = createIncrementalViewStore<Row>(mounted);
  const ownsMounted = options?.ownsMounted ?? false;
  const parkMs = options?.parkMs ?? 30_000;
  const maxParked = options?.maxParked ?? 12;
  const [refreshing, setRefreshing] = createSignal(false);
  let disposed = false;

  const dispose = (disposeOpts?: SolidViewDisposeOptions) => {
    if (disposed) return;
    disposed = true;
    store.dispose();
    if (ownsMounted) {
      const ttl = disposeOpts?.parkMs ?? parkMs;
      const max = disposeOpts?.maxParked ?? maxParked;
      if (ttl > 0 && typeof options?.client?.park === "function") {
        options.client.park(mounted, { ttlMs: ttl, maxParked: max });
      } else {
        mounted.dispose();
      }
    }
  };

  safeOnCleanup(() => dispose());

  return {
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
      if (disposed) return;
      if (typeof mounted.updateParams === "function" && typeof mounted.params === "function") {
        runWithOwner(null, () => setRefreshing(true));
        scheduleFlush();
        mounted.updateParams(mounted.params());
        const clear = () => {
          runWithOwner(null, () => setRefreshing(false));
          scheduleFlush();
        };
        const unsub = mounted.rows.subscribe(() => {
          unsub();
          clear();
        });
      }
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
  const client = useClient(options.client);
  const { view, viewName, baseParams } = unwrapViewSpec(viewOrSpec);
  const parkMs = options.parkMs ?? 30_000;
  const maxParked = options.maxParked ?? 12;
  const keepPreviousData = options.keepPreviousData ?? false;

  const hasReactiveParams = typeof options.params === "function";
  const hasExplicitParams = baseParams !== undefined || options.params !== undefined;

  const readParamsObject = (): Readonly<Record<string, unknown>> | undefined => {
    const dyn =
      typeof options.params === "function" ? options.params() : options.params;
    if (!baseParams && !dyn) return undefined;
    return { ...(baseParams ?? {}), ...(dyn ?? {}) };
  };

  const initialCanonical = untrack(() => canonicalizeParams(readParamsObject()));
  let currentParamsObj = initialCanonical.params;
  let currentParamsKey = initialCanonical.key;

  let activeEntry = acquireSharedMount<Row>(
    client,
    view,
    viewName,
    hasExplicitParams,
    currentParamsObj,
    currentParamsKey,
    parkMs,
    maxParked,
  );
  let pendingEntry: SharedMountEntry<Row> | undefined;
  let pendingSettleUnsub: (() => void) | undefined;
  let activeSettleUnsub: (() => void) | undefined;
  let generation = 1;
  let hasEverSettled = !activeEntry.store.loading() && activeEntry.store.ready();
  let disposed = false;

  const [activeStore, setActiveStore] = createSignal<IncrementalViewStore<Row>>(activeEntry.store, {
    equals: false,
  });
  const [refreshingSig, setRefreshingSig] = createSignal<boolean>(false);

  const watchActiveSettlement = (entry: SharedMountEntry<Row>, gen: number) => {
    activeSettleUnsub?.();
    activeSettleUnsub = undefined;
    if (!entry.mounted.loading || !entry.mounted.loading.get()) {
      if (untrack(() => entry.store.ready())) hasEverSettled = true;
      runWithOwner(null, () => setRefreshingSig(false));
      return;
    }
    activeSettleUnsub = entry.mounted.loading.subscribe((isLoading) => {
      if (disposed || gen !== generation) {
        activeSettleUnsub?.();
        activeSettleUnsub = undefined;
        return;
      }
      if (!isLoading) {
        activeSettleUnsub?.();
        activeSettleUnsub = undefined;
        if (entry.store.ready()) hasEverSettled = true;
        runWithOwner(null, () => setRefreshingSig(false));
        scheduleFlush();
      }
    });
  };

  watchActiveSettlement(activeEntry, generation);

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
    opts?: { readonly preservePrevious?: boolean; readonly bypassPool?: boolean; readonly forceDisposeOld?: boolean },
  ) => {
    if (disposed) return;
    const gen = ++generation;
    cancelPendingEntry({ parkMs: 0 });
    activeSettleUnsub?.();
    activeSettleUnsub = undefined;

    const oldEntry = activeEntry;
    const preservePrev =
      Boolean(opts?.preservePrevious) &&
      untrack(() => oldEntry.store.ready() && oldEntry.store.error() === undefined);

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
      Boolean(opts?.bypassPool),
    );

    currentParamsObj = nextParams;
    currentParamsKey = nextKey;

    const nextIsLoading = Boolean(nextEntry.mounted.loading?.get());

    if (preservePrev && nextIsLoading) {
      // Preserve previous usable data while revalidation is in flight!
      pendingEntry = nextEntry;
      runWithOwner(null, () => setRefreshingSig(true));
      scheduleFlush();

      pendingSettleUnsub = nextEntry.mounted.loading!.subscribe((stillLoading) => {
        if (disposed || gen !== generation) {
          pendingSettleUnsub?.();
          pendingSettleUnsub = undefined;
          if (pendingEntry === nextEntry) {
            pendingEntry = undefined;
            releaseSharedMount(nextEntry, { parkMs: 0 });
          }
          return;
        }
        if (!stillLoading) {
          pendingSettleUnsub?.();
          pendingSettleUnsub = undefined;
          pendingEntry = undefined;
          const prevToRelease = activeEntry;
          activeEntry = nextEntry;
          if (nextEntry.store.ready()) hasEverSettled = true;
          runWithOwner(null, () => {
            setActiveStore(() => nextEntry.store);
            setRefreshingSig(false);
          });
          releaseSharedMount(prevToRelease, opts?.forceDisposeOld ? { parkMs: 0 } : undefined);
          scheduleFlush();
        }
      });
      return;
    }

    // Immediate switch to new generation (ZERO stale bleed across projects!)
    activeEntry = nextEntry;
    if (!oldEntryReleased) {
      releaseSharedMount(oldEntry, opts?.forceDisposeOld ? { parkMs: 0 } : undefined);
    }

    runWithOwner(null, () => {
      setActiveStore(() => nextEntry.store);
      setRefreshingSig(hasEverSettled && nextIsLoading);
    });
    watchActiveSettlement(nextEntry, gen);
    scheduleFlush();
  };

  if (hasReactiveParams) {
    createEffect(
      () => canonicalizeParams(readParamsObject()),
      (next) => {
        if (disposed) return;
        if (next.key === currentParamsKey) return;
        rebindToParams(next.params, next.key, { preservePrevious: keepPreviousData });
      },
    );
  }

  const dispose = (disposeOpts?: SolidViewDisposeOptions) => {
    if (disposed) return;
    disposed = true;
    generation++;
    activeSettleUnsub?.();
    activeSettleUnsub = undefined;
    cancelPendingEntry({ parkMs: 0 });
    releaseSharedMount(activeEntry, disposeOpts);
  };

  safeOnCleanup(() => dispose());

  const retry = () => {
    if (disposed) return;
    const prevWasUsable = activeEntry.store.ready() && activeEntry.store.error() === undefined;
    rebindToParams(currentParamsObj, currentParamsKey, {
      preservePrevious: prevWasUsable,
      bypassPool: true,
      forceDisposeOld: true,
    });
  };

  // Delegate accessors cleanly to activeStore() (zero extra signals!)
  const successKeys: Accessor<readonly string[]> = () => activeStore().successKeys();
  const allKeys: Accessor<readonly string[]> = () => activeStore().allKeys();
  const rows: Accessor<readonly Row[]> = () => activeStore().rows();
  const entries: Accessor<readonly (readonly [string, Entry<Row, unknown>])[]> = () =>
    activeStore().entries();
  const one: Accessor<Entry<Row, unknown> | undefined> = () => activeStore().one();
  const value: Accessor<Row | undefined> = () => activeStore().value();
  const count: Accessor<number> = () => activeStore().count();
  const ready: Accessor<boolean> = () => activeStore().ready();
  const waiting: Accessor<boolean> = () => activeStore().waiting();
  const error: Accessor<unknown> = () => activeStore().error();

  const row = (key: string): SolidKeyedRowHandle<Row> => ({
    value: () => activeStore().row(key).value(),
    entry: () => activeStore().row(key).entry(),
    waiting: () => activeStore().row(key).waiting(),
    error: () => activeStore().row(key).error(),
  });

  return {
    successKeys,
    allKeys,
    row,
    rows,
    entries,
    one,
    value,
    count,
    ready,
    refreshing: refreshingSig,
    waiting,
    error,
    retry,
    get mounted() {
      return activeEntry.mounted;
    },
    stats: () => {
      const s = activeEntry.store;
      return {
        retainedCells: s.retainedCellCount(),
        fullScans: s.fullScanCount(),
      };
    },
    dispose,
  };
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

function bindContractAction(
  client: SolidUivmClientLike,
  rawAction: any,
  tracker?: { readonly pending?: any; readonly submissions?: any; track?: any },
): any {
  if (typeof rawAction === "function") {
    // Already a bound command (not an unbound CommandDef with `__exec`)
    if (!("__exec" in rawAction)) return rawAction;
    // Unbound CommandDef: bind structurally using client.tx / client.action
    const def = rawAction as {
      readonly name: string;
      readonly bound?: Readonly<Record<string, unknown>>;
      readonly __exec: (input: Readonly<Record<string, unknown>>, ctx: any) => any;
      readonly __inferAffects?: (input: Readonly<Record<string, unknown>>) => readonly any[];
    };
    return (input?: Readonly<Record<string, unknown>>) => {
      const merged = { ...(def.bound ?? {}), ...(input ?? {}) };
      const ctx = { client, tx: client.tx, tracker };
      if (tracker && typeof tracker.track === "function") {
        return tracker.track(
          {
            action: def.name,
            params: merged,
            targets: def.__inferAffects ? def.__inferAffects(merged) : [],
          },
          () => def.__exec(merged, ctx),
        );
      }
      return def.__exec(merged, ctx);
    };
  }
  if (rawAction && typeof rawAction === "object" && "name" in rawAction && typeof client.action === "function") {
    return (input: any) => client.action!(rawAction, input);
  }
  return rawAction;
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
  const hasDerivedValues = Boolean(requires?.values && Object.keys(requires.values).length > 0);
  const hasReactiveParams = typeof options.params === "function";
  const hasNonViewRequirements = Boolean(
    hasDerivedValues ||
      (requires?.writes && Object.keys(requires.writes).length > 0) ||
      (requires?.state && Object.keys(requires.state).length > 0) ||
      (requires?.collections && Object.keys(requires.collections).length > 0) ||
      (requires?.services && Object.keys(requires.services).length > 0) ||
      (requires?.actions && Object.keys(requires.actions).length > 0) ||
      !requires,
  );

  // Mount declared views through `useView` (shares compatible cuts via ref-counting
  // and supports reactive `params()` rebinding!)
  const viewEntries = Object.entries(declaredViews);
  for (const [alias, viewDef] of viewEntries) {
    viewHandles[alias] = useView(viewDef, {
      client,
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

    const makePooledClient = (
      activeParams: Readonly<Record<string, unknown>>,
      targetPoolBucket: SharedMountEntry<any>[],
    ) =>
      new Proxy(client as Record<PropertyKey, any>, {
        get(target, prop) {
          if (prop === "mount") {
            return (
              viewOrName: any,
              mountOpts?: { readonly params?: Readonly<Record<string, unknown>> },
            ) => {
              const unwrapped = unwrapViewSpec(viewOrName);
              // When all declared views are already owned by `viewHandles` and no derived
              // `values` depend on `surface.resolve`'s mounts, avoid pinning an extra pool
              // refCount to `initialParams` so reactive `params()` transitions release old cuts!
              if (stubUnusedViews) {
                return createErroredMountedStub(unwrapped.viewName);
              }
              const mergedRaw = mountOpts?.params
                ? { ...(unwrapped.baseParams ?? {}), ...mountOpts.params }
                : hasExplicitParams
                  ? { ...(unwrapped.baseParams ?? {}), ...activeParams }
                  : unwrapped.baseParams;
              const useExplicit =
                hasExplicitParams ||
                mountOpts?.params !== undefined ||
                unwrapped.baseParams !== undefined;
              const canon = canonicalizeParams(mergedRaw);
              const entry = acquireSharedMount(
                client,
                unwrapped.view,
                unwrapped.viewName,
                useExplicit,
                canon.params,
                canon.key,
                parkMs,
                maxParked,
              );
              targetPoolBucket.push(entry);
              // Return thin wrapper whose `dispose()` is a no-op because we release explicitly
              return Object.create(entry.mounted, {
                dispose: { value: () => {} },
              });
            };
          }
          if (prop === "park") {
            return () => {
              // Parking is owned by `releaseSharedMount` on `useSurface.dispose`
            };
          }
          const val = Reflect.get(target, prop, target);
          return typeof val === "function" ? val.bind(target) : val;
        },
      });

    try {
      resolvedSurface = surface.resolve(
        makePooledClient(initialParams.params, pooledHandlesFromResolve),
        options.services !== undefined ? { services: options.services } : undefined,
      );
    } catch (err) {
      for (const handle of Object.values(viewHandles)) {
        handle.dispose({ parkMs: 0 });
      }
      for (const entry of pooledHandlesFromResolve) {
        releaseSharedMount(entry, { parkMs: 0 });
      }
      pooledHandlesFromResolve.length = 0;
      throw err;
    }

    // If `surface` did not expose `requires.views` statically, wrap views from `resolved.req.views`
    if (viewEntries.length === 0 && resolvedSurface.req.views) {
      for (const [alias, mountedView] of Object.entries(resolvedSurface.req.views)) {
        viewHandles[alias] = adaptMountedView(mountedView, { ownsMounted: false });
      }
    }

    if (hasDerivedValues && hasReactiveParams && resolvedSurface.req.values) {
      let currentSurfaceParamsKey = initialParams.key;
      const [activeValuesSig, setActiveValuesSig] = createSignal<Readonly<Record<string, any>>>(
        resolvedSurface.req.values,
        { equals: false },
      );

      for (const [alias, initialVal] of Object.entries(resolvedSurface.req.values)) {
        const delegatedVal = Object.assign(
          () => {
            const cur = activeValuesSig()[alias];
            return typeof cur === "function" ? cur() : cur?.get?.();
          },
          {
            get() {
              const cur = activeValuesSig()[alias];
              return typeof cur?.get === "function"
                ? cur.get()
                : typeof cur === "function"
                  ? cur()
                  : undefined;
            },
            subscribe(listener: (v: any) => void) {
              let innerUnsub: (() => void) | undefined;
              let first = true;
              const stop = runWithOwner(null, () =>
                createRoot((disposeSub) => {
                  createEffect(
                    () => activeValuesSig()[alias],
                    (cur) => {
                      innerUnsub?.();
                      innerUnsub = undefined;
                      if (cur && typeof cur.subscribe === "function") {
                        innerUnsub = cur.subscribe(listener);
                        if (!first) {
                          listener(typeof cur.get === "function" ? cur.get() : cur());
                        }
                      }
                      first = false;
                    },
                  );
                  return disposeSub;
                }),
              );
              return () => {
                innerUnsub?.();
                stop();
              };
            },
            dispose() {},
          },
        );
        Object.defineProperty(delegatedVal, "name", {
          value: initialVal?.name ?? alias,
          configurable: true,
          enumerable: true,
        });
        exposedValues[alias] = delegatedVal;
      }

      createEffect(
        () => canonicalizeParams(paramsAccessor() as Readonly<Record<string, unknown>>),
        (next) => {
          if (disposed || next.key === currentSurfaceParamsKey) return;
          currentSurfaceParamsKey = next.key;
          const nextBucket: SharedMountEntry<any>[] = [];
          const nextResolved = surface.resolve(
            makePooledClient(next.params, nextBucket),
            options.services !== undefined ? { services: options.services } : undefined,
          );
          const prevResolved = resolvedSurface;
          const prevBucket = pooledHandlesFromResolve;
          resolvedSurface = nextResolved;
          pooledHandlesFromResolve = nextBucket;
          runWithOwner(null, () => {
            setActiveValuesSig(() => nextResolved.req.values ?? {});
          });
          prevResolved?.dispose({ parkMs: 0 });
          for (const entry of prevBucket) {
            releaseSharedMount(entry);
          }
          scheduleFlush();
        },
      );
    } else {
      exposedValues = (resolvedSurface.req.values ?? {}) as Record<string, any>;
    }
  }

  const actionsMap: Record<string, any> = {
    ...(resolvedSurface?.req.actions ?? {}),
    ...(options.actions ?? {}),
  };

  // For RouteContracts with declared `.actions(...)`, also resolve contract actions data-only
  let contractAbort: AbortController | undefined;
  let contractActionsPromise: Promise<void> | undefined;
  if (isContract && typeof contractOrSurface.resolveContract === "function") {
    contractAbort = new AbortController();
    const initialParams = untrack(() => (paramsAccessor() ?? {}) as Record<string, string>);
    contractActionsPromise = contractOrSurface
      .resolveContract({
        params: initialParams,
        signal: contractAbort.signal,
      })
      .then((res) => {
        if (contractAbort?.signal.aborted) return;
        if (res.actions) {
          for (const [alias, act] of Object.entries(res.actions)) {
            if (!(alias in actionsMap)) {
              actionsMap[alias] = bindContractAction(client, act, options.tracker);
            }
          }
        }
      })
      .catch(() => {
        /* ignore aborted or deferred contract resolution errors */
      });
  }

  // Expose a Proxy over `actionsMap` so contract actions work seamlessly even if invoked before microtask settles
  const actionsProxy = isContract
    ? new Proxy(actionsMap, {
        get(target, prop) {
          if (typeof prop !== "string") return Reflect.get(target, prop);
          if (prop in target) return target[prop];
          if (contractActionsPromise) {
            return (...args: any[]) =>
              contractActionsPromise!.then(() => {
                const fn = target[prop];
                if (typeof fn !== "function") {
                  throw new Error(`useSurface: unknown action "${prop}"`);
                }
                return fn(...args);
              });
          }
          return undefined;
        },
      })
    : actionsMap;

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
    views: viewHandles,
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
  const sub =
    typeof readable === "object" && typeof readable.subscribe === "function"
      ? readable.subscribe.bind(readable)
      : typeof readable === "function" &&
          typeof (readable as unknown as { subscribe?: unknown }).subscribe === "function"
        ? (readable as unknown as { subscribe: (l: (v: T) => void) => () => void }).subscribe.bind(
            readable,
          )
        : undefined;

  if (!sub) {
    return typeof readable === "function" ? readable : () => readable.get();
  }

  const initial = untrack(() => readSyncReadable(readable, fallback));
  const [sig, setSig] = createSignal<T>(initial as Exclude<T, Function>, {
    equals: initial !== null && typeof initial === "object" ? false : Object.is,
  });
  let disposed = false;
  const unsub = sub((next: T) => {
    if (disposed) return;
    runWithOwner(null, () => {
      setSig((() => next) as any);
    });
    scheduleFlush();
  });
  cleanups.push(() => {
    disposed = true;
    unsub();
  });
  return sig;
}

let standaloneSolidFormCounter = 0;

function extractFormErrorDetails(error: unknown): {
  readonly message: string;
  readonly issues: readonly ValidationIssue[];
  readonly fieldErrors: Record<string, string>;
} {
  const issues: ValidationIssue[] = [];
  if (
    (isIvmValidationError(error) || (error && typeof error === "object" && "issues" in error)) &&
    Array.isArray((error as { issues?: unknown }).issues)
  ) {
    for (const issue of (error as { issues: readonly ValidationIssue[] }).issues) {
      issues.push(issue);
    }
  }
  const fieldErrors: Record<string, string> = {};
  for (const issue of issues) {
    const key = issue.path && issue.path.length > 0 ? issue.path : "_form";
    if (!(key in fieldErrors)) fieldErrors[key] = issue.message;
  }
  const message =
    error instanceof Error
      ? error.message
      : error && typeof error === "object" && "message" in error
        ? String((error as { message: unknown }).message)
        : String(error);
  return { message, issues, fieldErrors };
}

/**
 * Zero-planner-dependency structural fallback controller when a `ModelFormDef`
 * is passed directly to `createSolidForm(def, options)` without `options.createForm`.
 */
function createStandaloneHeadlessForm(
  def: SolidModelFormDefLike,
  options: CreateSolidFormOptions<any>,
): SolidHeadlessFormLike {
  const instanceId = options.id ?? `uivm-solid-form-${def.name}-${++standaloneSolidFormCounter}`;

  const makeBox = <T,>(initial: T) => {
    let val = initial;
    const listeners = new Set<(v: T) => void>();
    const live = Object.assign(() => val, {
      get: () => val,
      subscribe(listener: (v: T) => void) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    });
    return {
      live,
      get: () => val,
      set(next: T) {
        if (Object.is(val, next)) return;
        val = next;
        for (const l of [...listeners]) l(val);
      },
    };
  };

  let baseline: Record<string, unknown> = { ...def.initialValues };
  if (options.draft) {
    const d = options.draft.get();
    for (const name of def.fieldNames) {
      if (hasOwn.call(d, name) && d[name] !== undefined) baseline[name] = d[name];
    }
  }
  if (options.initial) {
    for (const name of def.fieldNames) {
      if (hasOwn.call(options.initial, name) && options.initial[name] !== undefined) {
        baseline[name] = options.initial[name];
      }
    }
  }

  let draftRevision = 0;
  const valBoxes = new Map<string, ReturnType<typeof makeBox<unknown>>>();
  const errBoxes = new Map<string, ReturnType<typeof makeBox<string | undefined>>>();
  const touchedBoxes = new Map<string, ReturnType<typeof makeBox<boolean>>>();
  const dirtyBoxes = new Map<string, ReturnType<typeof makeBox<boolean>>>();

  for (const name of def.fieldNames) {
    valBoxes.set(name, makeBox(baseline[name]));
    errBoxes.set(name, makeBox<string | undefined>(undefined));
    touchedBoxes.set(name, makeBox(false));
    dirtyBoxes.set(name, makeBox(false));
  }

  const pendingBox = makeBox(false);
  const errorBox = makeBox<string | undefined>(undefined);
  const errorsBox = makeBox<Record<string, string>>({});
  const dirtyBox = makeBox(false);

  const recomputeDirty = () => {
    let any = false;
    for (const name of def.fieldNames) {
      const d = !Object.is(valBoxes.get(name)!.get(), baseline[name]);
      dirtyBoxes.get(name)!.set(d);
      if (d) any = true;
    }
    dirtyBox.set(any);
  };

  const applyErrors = (map: Readonly<Record<string, string>>, formMsg: string | undefined) => {
    const clean: Record<string, string> = {};
    for (const name of def.fieldNames) {
      const msg = map[name];
      errBoxes.get(name)!.set(msg);
      if (msg !== undefined) clean[name] = msg;
    }
    if (map._form) clean._form = map._form;
    errorsBox.set(Object.freeze(clean));
    errorBox.set(formMsg);
  };

  let syncingFromDraft = false;
  const unsubDraft = options.draft?.subscribe?.((nextDraft) => {
    if (syncingFromDraft) return;
    let changed = false;
    for (const name of def.fieldNames) {
      if (hasOwn.call(nextDraft, name) && !Object.is(valBoxes.get(name)!.get(), nextDraft[name])) {
        valBoxes.get(name)!.set(nextDraft[name]);
        changed = true;
      }
    }
    if (changed) {
      draftRevision++;
      recomputeDirty();
    }
  });

  const setFieldValue = (name: string, nextVal: unknown, markTouched = true) => {
    const box = valBoxes.get(name)!;
    const changed = !Object.is(box.get(), nextVal);
    box.set(nextVal);
    if (markTouched) touchedBoxes.get(name)!.set(true);
    if (changed) {
      draftRevision++;
      if (options.draft) {
        syncingFromDraft = true;
        try {
          options.draft.set({ [name]: nextVal });
        } finally {
          syncingFromDraft = false;
        }
      }
      if (errBoxes.get(name)!.get() !== undefined) {
        errBoxes.get(name)!.set(undefined);
        const nextErrs = { ...errorsBox.get() };
        delete nextErrs[name];
        errorsBox.set(Object.freeze(nextErrs));
        if (Object.keys(nextErrs).length === 0) errorBox.set(undefined);
      }
      recomputeDirty();
    }
  };

  const values = (): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const name of def.fieldNames) out[name] = valBoxes.get(name)!.get();
    return out;
  };

  const contextValues = (): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const ctxKey of def.context) {
      const provider = options.context?.[ctxKey];
      out[ctxKey] = typeof provider === "function" ? (provider as () => unknown)() : provider;
    }
    return out;
  };

  const contextInputs = (): readonly SolidHiddenContextInput[] => {
    const ctx = contextValues();
    const out: SolidHiddenContextInput[] = [];
    for (const ctxKey of def.context) {
      const v = ctx[ctxKey];
      if (v !== undefined && v !== null) {
        out.push(Object.freeze({ type: "hidden" as const, name: ctxKey, value: String(v) }));
      }
    }
    return Object.freeze(out);
  };

  const reset = (overrides?: Record<string, unknown>) => {
    const ov = overrides ?? {};
    const resetTpl = def.resetValues as Record<string, unknown> | undefined;
    const patch: Record<string, unknown> = {};
    for (const name of def.fieldNames) {
      let nextVal: unknown;
      if (hasOwn.call(ov, name)) nextVal = ov[name];
      else if (resetTpl && hasOwn.call(resetTpl, name)) nextVal = resetTpl[name];
      else if (resetTpl) nextVal = valBoxes.get(name)!.get();
      else nextVal = baseline[name];
      valBoxes.get(name)!.set(nextVal);
      touchedBoxes.get(name)!.set(false);
      patch[name] = nextVal;
    }
    if (def.mode === "edit" && overrides) baseline = { ...baseline, ...patch };
    draftRevision++;
    if (options.draft) {
      syncingFromDraft = true;
      try {
        options.draft.set(patch);
      } finally {
        syncingFromDraft = false;
      }
    }
    applyErrors({}, undefined);
    recomputeDirty();
  };

  const validateCurrent = () => {
    const res = def.validate(values());
    if (!res.ok) applyErrors(res.fieldErrors, res.message);
    else applyErrors({}, undefined);
    return res;
  };

  const submit = async (overrideSubmit?: any) => {
    if (pendingBox.get()) return { ok: false, skipped: true, reason: "pending" };
    const validation = validateCurrent();
    if (!validation.ok) {
      options.onError?.(new Error(validation.message ?? "Validation failed"));
      return {
        ok: false,
        reason: "validation",
        issues: validation.issues,
        fieldErrors: validation.fieldErrors,
      };
    }
    const submitFn = overrideSubmit ?? options.submit;
    const capturedRevision = draftRevision;
    const capturedContext = contextValues();
    pendingBox.set(true);
    applyErrors({}, undefined);
    try {
      const value = submitFn
        ? await submitFn({
            input: validation.value,
            context: capturedContext,
            revision: capturedRevision,
          })
        : validation.value;
      pendingBox.set(false);
      if (
        draftRevision === capturedRevision &&
        shallowEqualRecord(contextValues(), capturedContext)
      ) {
        if (def.mode === "create") reset();
        else {
          baseline = { ...baseline, ...(validation.value as Record<string, unknown>) };
          recomputeDirty();
        }
      }
      options.onSuccess?.(value);
      return { ok: true, value, input: validation.value, context: capturedContext };
    } catch (error) {
      pendingBox.set(false);
      const { message, issues, fieldErrors } = extractFormErrorDetails(error);
      if (
        draftRevision === capturedRevision &&
        shallowEqualRecord(contextValues(), capturedContext)
      ) {
        applyErrors(fieldErrors, message);
      }
      options.onError?.(error);
      return { ok: false, reason: "error", error, issues, fieldErrors };
    }
  };

  const fields: Record<string, SolidFormFieldHandleInput<any>> = {};
  for (const name of def.fieldNames) {
    const meta = def.fields[name]!;
    const fieldId = `${instanceId}-${name}`;
    const errorId = `${instanceId}-${name}-error`;
    fields[name] = Object.freeze({
      id: fieldId,
      errorId,
      name,
      label: meta.label,
      ...(meta.description !== undefined ? { description: meta.description } : {}),
      ...(meta.placeholder !== undefined ? { placeholder: meta.placeholder } : {}),
      control: meta.control,
      ...(meta.rows !== undefined ? { rows: meta.rows } : {}),
      ...(meta.step !== undefined ? { step: meta.step } : {}),
      required: meta.required,
      nullable: meta.nullable,
      options: meta.options,
      value: valBoxes.get(name)!.live,
      error: errBoxes.get(name)!.live,
      touched: touchedBoxes.get(name)!.live,
      dirty: dirtyBoxes.get(name)!.live,
      set(nextVal: unknown) {
        setFieldValue(name, nextVal, true);
      },
      blur() {
        touchedBoxes.get(name)!.set(true);
      },
      attrs() {
        const c = meta.constraints ?? {};
        return {
          ...(c.minLength !== undefined ? { minLength: c.minLength } : {}),
          ...(c.maxLength !== undefined ? { maxLength: c.maxLength } : {}),
          ...(c.min !== undefined ? { min: c.min } : {}),
          ...(c.max !== undefined ? { max: c.max } : {}),
          ...(c.pattern !== undefined
            ? { pattern: c.pattern instanceof RegExp ? c.pattern.source : c.pattern }
            : {}),
        };
      },
    });
  }

  return {
    id: instanceId,
    def,
    fields: Object.freeze(fields),
    pending: pendingBox.live,
    error: errorBox.live,
    errors: errorsBox.live,
    dirty: dirtyBox.live,
    values,
    contextValues,
    contextInputs,
    attrs() {
      return {
        id: instanceId,
        method: "post",
        action: def.actionUrl,
        noValidate: true,
        onSubmit: async (event?: any) => {
          event?.preventDefault?.();
          // Capture autofill values from DOM form elements if present
          const formEl = event?.currentTarget ?? event?.target;
          const elements = formEl?.elements as ArrayLike<any> | undefined;
          if (elements) {
            for (let i = 0; i < elements.length; i++) {
              const el = elements[i];
              const elName = el?.name;
              if (!elName || !valBoxes.has(elName)) continue;
              const meta = def.fields[elName]!;
              if (el.type === "checkbox") {
                const checked = Boolean(el.checked);
                if (!Object.is(valBoxes.get(elName)!.get(), checked)) {
                  setFieldValue(elName, checked, false);
                }
              } else if (el.type !== "radio" && typeof el.value === "string") {
                const nextVal =
                  meta.kind === "number"
                    ? el.value === ""
                      ? meta.nullable
                        ? null
                        : ""
                      : Number(el.value)
                    : el.value;
                if (!Object.is(valBoxes.get(elName)!.get(), nextVal)) {
                  setFieldValue(elName, nextVal, false);
                }
              }
            }
          }
          return submit();
        },
      };
    },
    validate: validateCurrent,
    submit,
    reset,
    dispose() {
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
  { readonly [K in keyof TForm["fields"] & string]: SolidFormFieldHandle<any> },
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
      ? options.createForm(formHandleOrDef, {
          ...(options.id !== undefined ? { id: options.id } : {}),
          ...(options.context !== undefined ? { context: options.context } : {}),
          ...(options.initial !== undefined ? { initial: options.initial } : {}),
          ...(options.draft !== undefined ? { draft: options.draft } : {}),
          ...(options.submit !== undefined ? { submit: options.submit } : {}),
          ...(options.onSuccess !== undefined ? { onSuccess: options.onSuccess } : {}),
          ...(options.onError !== undefined ? { onError: options.onError } : {}),
        })
      : createStandaloneHeadlessForm(formHandleOrDef, options)
    : formHandleOrDef;

  const owned = options.owned ?? createdInternally;
  const cleanups: Array<() => void> = [];

  const submitting = bridgeReadableToSignal<boolean>(headless.pending, false, cleanups);
  const error = bridgeReadableToSignal<string | undefined>(headless.error, undefined, cleanups);
  const errors = bridgeReadableToSignal<Readonly<Record<string, string | undefined>>>(
    headless.errors,
    {},
    cleanups,
  );
  const dirty = bridgeReadableToSignal<boolean>(headless.dirty, false, cleanups);

  const isDisabled = (): boolean => {
    const ext =
      typeof options.disabled === "function" ? options.disabled() : Boolean(options.disabled);
    return ext || submitting();
  };

  // Root `<form {...form.props()}>` spread props
  const formProps: Accessor<SolidFormRootProps> = () => {
    const attrs = headless.attrs();
    return {
      ...(attrs.id !== undefined ? { id: attrs.id } : {}),
      action: attrs.action ?? headless.def?.actionUrl ?? "",
      method: attrs.method ?? "post",
      noValidate: attrs.noValidate ?? true,
      onSubmit: (event: Event) => {
        void attrs.onSubmit?.(event);
      },
    };
  };

  // Hidden context inputs (`<input {...form.context.projectId.props()} />`)
  const contextKeySet = new Set<string>();
  for (const k of headless.def?.context ?? []) contextKeySet.add(k);
  for (const k of Object.keys(options.context ?? {})) contextKeySet.add(k);
  for (const inp of untrack(() => headless.contextInputs?.() ?? [])) {
    if (inp.name) contextKeySet.add(inp.name);
  }

  const readContextValue = (ctxKey: string): string => {
    if (options.context && ctxKey in options.context) {
      const p = options.context[ctxKey];
      const v = typeof p === "function" ? (p as () => unknown)() : p;
      return v === undefined || v === null ? "" : String(v);
    }
    const vals = headless.contextValues?.();
    if (vals && hasOwn.call(vals, ctxKey)) {
      const v = vals[ctxKey];
      return v === undefined || v === null ? "" : String(v);
    }
    const inputs = headless.contextInputs?.() ?? [];
    for (const inp of inputs) {
      if (inp.name === ctxKey) return inp.value;
    }
    return "";
  };

  const contextRecord: Record<string, SolidFormContextHandle> = {};
  for (const ctxKey of contextKeySet) {
    const valueAcc: Accessor<string> = () => readContextValue(ctxKey);
    contextRecord[ctxKey] = Object.freeze({
      name: ctxKey,
      value: valueAcc,
      props: (): SolidHiddenContextInput => ({
        type: "hidden",
        name: ctxKey,
        value: valueAcc(),
      }),
    });
  }

  // Reactive field handles (`<input {...title.props()} />`, `<select {...priority.props()} />`)
  const fieldsRecord: Record<string, SolidFormFieldHandle<any>> = {};
  for (const [name, rawField] of Object.entries(headless.fields)) {
    const valSig = bridgeReadableToSignal<any>(rawField.value, undefined, cleanups);
    const errSig = bridgeReadableToSignal<string | undefined>(rawField.error, undefined, cleanups);
    const touchedSig = bridgeReadableToSignal<boolean>(rawField.touched, false, cleanups);
    const dirtySig = bridgeReadableToSignal<boolean>(rawField.dirty, false, cleanups);

    const isCheckbox = rawField.control === "checkbox" || rawField.control === "boolean";
    const isSelect = rawField.control === "select" || rawField.control === "enum";
    const isNumber = rawField.control === "number";

    const handleTextOrSelectEvent = (event: Event) => {
      const target = (event?.currentTarget ?? event?.target) as
        | { value?: string }
        | null
        | undefined;
      const rawStr = target?.value ?? "";
      if (isNumber) {
        if (rawStr === "") {
          rawField.set(rawField.nullable ? null : "");
        } else {
          const parsed = Number(rawStr);
          rawField.set(Number.isFinite(parsed) ? parsed : rawStr);
        }
      } else {
        rawField.set(rawStr);
      }
    };

    const handleCheckboxEvent = (event: Event) => {
      const target = (event?.currentTarget ?? event?.target) as
        | { checked?: boolean }
        | null
        | undefined;
      rawField.set(Boolean(target?.checked));
    };

    const handleBlur = () => {
      rawField.blur?.();
    };

    const fieldProps: Accessor<SolidFormFieldProps> = () => {
      const curVal = valSig();
      const curErr = errSig();
      const disabled = isDisabled();
      const rawAttrs = untrack(() => rawField.attrs?.() ?? {});

      const base: Record<string, unknown> = {
        id: rawField.id,
        name: rawField.name,
        required: rawField.required,
        disabled,
        "aria-invalid": curErr ? "true" : "false",
        ...(curErr ? { "aria-describedby": rawField.errorId } : {}),
        ...(rawField.placeholder !== undefined ? { placeholder: rawField.placeholder } : {}),
        ...(rawField.rows !== undefined ? { rows: rawField.rows } : {}),
        ...(rawField.step !== undefined ? { step: rawField.step } : {}),
        ...(rawAttrs.minLength !== undefined ? { minLength: rawAttrs.minLength } : {}),
        ...(rawAttrs.maxLength !== undefined ? { maxLength: rawAttrs.maxLength } : {}),
        ...(rawAttrs.min !== undefined ? { min: rawAttrs.min } : {}),
        ...(rawAttrs.max !== undefined ? { max: rawAttrs.max } : {}),
        ...(rawAttrs.pattern !== undefined ? { pattern: rawAttrs.pattern } : {}),
        onBlur: handleBlur,
      };

      if (isCheckbox) {
        base.type = "checkbox";
        base.checked = Boolean(curVal);
        base.onChange = handleCheckboxEvent;
      } else if (isSelect) {
        base.value = curVal === null || curVal === undefined ? "" : String(curVal);
        base.onChange = handleTextOrSelectEvent;
      } else {
        if (rawField.control === "number") base.type = "number";
        else if (rawField.control === "date") base.type = "date";
        else if (rawField.control === "text" || rawField.control === "string") base.type = "text";
        base.value = curVal === null || curVal === undefined ? "" : String(curVal);
        base.onInput = handleTextOrSelectEvent;
        base.onChange = handleTextOrSelectEvent;
      }

      return base as unknown as SolidFormFieldProps;
    };

    fieldsRecord[name] = Object.freeze({
      id: rawField.id,
      errorId: rawField.errorId,
      name: rawField.name,
      label: rawField.label,
      ...(rawField.description !== undefined ? { description: rawField.description } : {}),
      ...(rawField.placeholder !== undefined ? { placeholder: rawField.placeholder } : {}),
      control: rawField.control,
      ...(rawField.rows !== undefined ? { rows: rawField.rows } : {}),
      ...(rawField.step !== undefined ? { step: rawField.step } : {}),
      required: rawField.required,
      ...(rawField.nullable !== undefined ? { nullable: rawField.nullable } : {}),
      options: rawField.options,
      value: valSig,
      error: errSig,
      touched: touchedSig,
      dirty: dirtySig,
      set(nextValue: any) {
        rawField.set(nextValue);
      },
      blur() {
        rawField.blur?.();
      },
      props: fieldProps,
    });
  }

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const fn of cleanups) fn();
    cleanups.length = 0;
    if (owned) {
      headless.dispose?.();
    }
  };

  safeOnCleanup(() => dispose());

  return {
    id: headless.id,
    props: formProps,
    context: Object.freeze(contextRecord),
    fields: Object.freeze(fieldsRecord),
    submitting,
    pending: submitting,
    error,
    errors,
    dirty,
    values() {
      if (typeof headless.values === "function") return headless.values();
      const out: Record<string, unknown> = {};
      for (const [k, f] of Object.entries(fieldsRecord)) out[k] = untrack(() => f.value());
      return out;
    },
    validate() {
      return headless.validate?.();
    },
    submit(overrideSubmit?: any) {
      if (typeof headless.submit === "function") {
        return headless.submit(overrideSubmit);
      }
      const attrs = headless.attrs();
      return Promise.resolve(attrs.onSubmit?.());
    },
    reset(overrides?: Record<string, unknown>) {
      headless.reset?.(overrides);
    },
    dispose,
    headless,
  };
}
