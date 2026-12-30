/**
 * Client runtime. One remote cut subscription per mounted view; root rows,
 * side-joined table rows and nested projections all arrive multiplexed in the
 * same DeltaFrames. Each mount runs a native @tanstack/db live query over the
 * cut mirrors and local collections; optimistic transactions are genuine
 * TanStack DB optimistic writes whose mutation handlers await our @ack frames.
 */
import {
  AsyncResult,
  Cause,
  Option,
  clock,
  createLiveValue,
  isIvmConflictError,
  observeReactive,
  trackLiveStream,
  trackLiveValue,
  type Delta,
  type DeltaFrame,
  type Entry,
  type KeyPath,
  type LiveStream,
  type LiveValue,
} from "@doeixd/uivm-core";
import {
  BaseQueryBuilder,
  BasicIndex,
  DbClient,
  IR,
  createLiveQueryCollection,
  deepEquals,
  isCollection,
  type Collection,
} from "@tanstack/db";
import {
  assertNoDuplicateSourceIds,
  encodeStreamKey,
  getSourceId,
  getSourceMeta,
  isComposableViewSource,
  isNativeCollection,
  isNativeCollectionOptions,
  isNativeSource,
  type AnyCollection,
  type AnyTableSource,
  type CollectionOfSource,
  type ComposableViewSource,
  type SourceOwnership,
} from "./sources.js";
import {
  cleanRow,
  createLocalCollection,
  createManualCollection,
  safeCleanupCollection,
  type ManualCollection,
} from "./collections.js";
import {
  entriesEqual,
  getClientDerivedSnapshots,
  isDerivedValue,
  isDerivedView,
  mountDerivedValue,
  mountDerivedView,
  unwrapViewDefs,
  type AnyViewDef,
  type DerivedInspectSnapshot,
  type DerivedValueDef,
  type DerivedViewDef,
  type MountedDerivedValue,
  type MountedDerivedView,
} from "./derived.js";
import {
  PreloadScheduler,
  WarmError,
  isScheduledPreloadOptions,
  type ClientSchedulerConfig,
  type PreloadHandle,
  type PreloadOptions,
  type Priority,
  type PriorityScopeHandle,
  type ScheduledPreloadOptions,
  type SchedulerClock,
  type SchedulerCutRuntime,
  type SchedulerInspectSnapshot,
  type SchedulerJobSnapshot,
  type SchedulerTraceEntry,
  type ViewCoverage,
  type WarmReason,
  type WarmResult,
  type WarmState,
  type WarmStatus,
} from "./scheduler.js";

export {
  WarmError,
  type ClientSchedulerConfig,
  type PreloadHandle,
  type PreloadOptions,
  type Priority,
  type PriorityScopeHandle,
  type ScheduledPreloadOptions,
  type SchedulerClock,
  type SchedulerInspectSnapshot,
  type SchedulerJobSnapshot,
  type SchedulerTraceEntry,
  type ViewCoverage,
  type WarmReason,
  type WarmResult,
  type WarmState,
  type WarmStatus,
};
import type { CutPlan, IncludeSpec, Params, SideJoinSpec } from "./plan.js";
import type { CompiledPlanBundle, MergedCutPlan } from "./optimizer.js";
import {
  applyTableDefaults,
  getSingletonMeta,
  getTableMeta,
  isLocalSingleton,
  validateTableRow,
  type InitialQueryBuilder,
  type LocalSingleton,
  type Table,
  type TableMeta,
  type ViewDef,
} from "./query.js";
import type { ActionDef } from "./action.js";
import {
  createSubmissionTracker,
  getClientSubmissionTracker,
  type PendingSelectors,
  type SubmissionSelectors,
  type SubmissionTracker,
} from "./commands-and-tracking.js";
import type { LocalPersistenceHandle } from "./sync.js";
import type { BatchMutationOp, ServerMessage, Transport } from "./transport.js";

type AnyRow = Record<string, any>;

export interface ActionResult<Output = unknown> {
  readonly settled: Promise<Output>;
  then<TResult1 = Output, TResult2 = never>(
    onfulfilled?: ((value: Output) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2>;
  catch<TResult = never>(
    onrejected?: ((reason: any) => TResult | PromiseLike<TResult>) | null,
  ): Promise<Output | TResult>;
}

export interface ResetSessionOptions {
  /**
   * Clear local tables & persisted storage on logout/account switch
   * (pass `true` to clear all local tables, or `{ keep: [theme] }` to preserve selected tables).
   */
  readonly clearLocal?: boolean | { readonly keep?: readonly Table<any, "local", any>[] };
  /** Re-prefix future `persist: true` localStorage keys (e.g. `uivm:user_42:`). */
  readonly storagePrefix?: string;
}

export interface TxResult {
  readonly tx: any;
  readonly settled: Promise<void>;
  when(state: "settled" | "persisted"): Promise<any>;
  then<TResult1 = void, TResult2 = never>(
    onfulfilled?: ((value: void) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2>;
  catch<TResult = never>(
    onrejected?: ((reason: any) => TResult | PromiseLike<TResult>) | null,
  ): Promise<void | TResult>;
}

export interface BatchTxBuilder {
  insert<Row extends object, InputRow extends object = Row>(
    table: Table<Row, any, InputRow>,
    row: Partial<Row> | Partial<InputRow>,
  ): void;
  insert(table: string, row: Record<string, unknown>): void;
  update<Row extends object>(
    table: Table<Row, any, any>,
    key: string,
    fn: (row: Readonly<Row>) => Row,
  ): void;
  update(
    table: string,
    key: string,
    fn: (row: Record<string, any>) => Record<string, any>,
  ): void;
  patch<Row extends object>(table: Table<Row, any, any>, key: string, partial: Partial<Row>): void;
  patch(table: string, key: string, partial: Record<string, unknown>): void;
  upsert<Row extends object, InputRow extends object = Row>(
    table: Table<Row, any, InputRow>,
    row: Partial<Row> | Partial<InputRow>,
  ): void;
  upsert(table: string, row: Record<string, unknown>): void;
  delete(table: Table<any, any, any> | string, key: string): void;
}

export interface ClientTx {
  insert<Row extends object, InputRow extends object = Row>(
    table: Table<Row, any, InputRow>,
    row: Partial<Row> | Partial<InputRow>,
  ): TxResult;
  insert(table: string, row: Record<string, unknown>): TxResult;
  update<Row extends object>(
    table: Table<Row, any, any>,
    key: string,
    fn: (row: Readonly<Row>) => Row,
  ): TxResult;
  update(
    table: string,
    key: string,
    fn: (row: Record<string, any>) => Record<string, any>,
  ): TxResult;
  /** Partial shallow merge helper: `tx.patch(todos, id, { done: true })`. */
  patch<Row extends object>(table: Table<Row, any, any>, key: string, partial: Partial<Row>): TxResult;
  patch(table: string, key: string, partial: Record<string, unknown>): TxResult;
  /** Insert if absent, otherwise replace the existing row by key. */
  upsert<Row extends object, InputRow extends object = Row>(
    table: Table<Row, any, InputRow>,
    row: Partial<Row> | Partial<InputRow>,
  ): TxResult;
  upsert(table: string, row: Record<string, unknown>): TxResult;
  delete(table: Table<any, any, any> | string, key: string): TxResult;
  /**
   * Multi-table atomic transaction: groups writes into one `mutateBatch` wire
   * message with a single server LSN and atomic optimistic rollback if any op fails.
   */
  batch(fn: (tx: BatchTxBuilder) => void): TxResult;
}

export type { LiveValue };

export interface WritableField<T> {
  readonly get: () => T;
  readonly set: (next: T) => void;
}

export interface SingletonHandle<State extends object> {
  /** Read current state (auto-tracked reactively inside `@doeixd/uivm/dom`). */
  (): Readonly<State>;
  get(): Readonly<State>;
  set(partial: Partial<State>): TxResult;
  replace(next: State): TxResult;
  update(fn: (prev: Readonly<State>) => State): TxResult;
  subscribe(listener: (state: Readonly<State>) => void): () => void;
  /** Typed read/write field lens usable directly in `h.bindInput` / `h.bindCheckbox` / `h.bindSelect`. */
  field<K extends keyof State>(key: K): WritableField<State[K]>;
}

export interface ClientStatus {
  readonly online: boolean;
  readonly queuedMutations: number;
  readonly pendingMutations: number;
  readonly activeCuts: number;
  readonly watermark: bigint;
}

export interface MountStats {
  readonly active: boolean;
  readonly entries: number;
  readonly visible: number;
  readonly nestedStreams: number;
  readonly nestedEntries: number;
  readonly mirrorRows: number;
  readonly resultRows: number;
  /** Number of full-result fallback scans performed (0 for incremental O(Δ) views). */
  readonly fullScans: number;
}

export interface PresenceRoomHandle<TData extends Record<string, unknown> = Record<string, unknown>> {
  readonly room: string;
  readonly peerId: string;
  /** Auto-tracked map of all active peers in this room (including self). */
  readonly peers: LiveValue<ReadonlyMap<string, Readonly<TData>>>;
  /** Auto-tracked count of active peers in this room. */
  readonly count: LiveValue<number>;
  /** Auto-tracked array of all active peer payloads. */
  list(): readonly Readonly<TData>[];
  /** Auto-tracked array of other peers' payloads (excluding self). */
  others(): readonly Readonly<TData>[];
  set(data: Partial<TData>): void;
  subscribe(listener: (peers: ReadonlyMap<string, Readonly<TData>>) => void): () => void;
  leave(): void;
}

export interface MountedView<RowType = unknown> {
  readonly cutId: string;
  readonly view: ViewDef<any, any>;
  readonly rows: LiveStream<RowType> & {
    values(): readonly RowType[];
    value(key: string): RowType | undefined;
    dispose(): void;
  };
  /** Auto-tracked array of all unwrapped `Success` row values in stream order. */
  values(): readonly RowType[];
  /** Auto-tracked unwrapped `Success` row value for `key` (or `undefined`). */
  value(key: string): RowType | undefined;
  /** Auto-tracked unwrapped `Success` value of the first visible entry (or `undefined`). */
  first(): RowType | undefined;
  /** Live single-row handle tracking the first visible entry (ideal for detail/aggregate views). */
  readonly one: LiveValue<Entry<RowType, unknown> | undefined>;
  /** Live count of visible rows in this mounted view. */
  readonly count: LiveValue<number>;
  /**
   * True only before the first confirmed server frame arrives for a cold remote cut
   * (false for local-only views, SSR-hydrated cuts, and subsequent param switches).
   */
  readonly loading: LiveValue<boolean>;
  /**
   * True when the view uses `.limit(K)` and more rows exist on the server beyond `windowLimit()`.
   */
  readonly hasMore: LiveValue<boolean>;
  /** True while a foreground window expansion (`loadMore`) is awaiting server confirmation. */
  readonly expanding?: LiveValue<boolean>;
  readonly result: Collection<any, string>;
  readonly tx: ClientTx;
  readonly watermark: bigint;
  params(): Params;
  updateParams(params: Params): void;
  /** Incrementally expand a `.limit(K)` live cut window without resetting mounted rows. */
  loadMore(delta: number): void;
  /**
   * Speculatively prefetch `delta` additional rows for a `.limit(K)` cut into the
   * client buffer at `"user-visible"` priority without expanding the visible window until
   * `loadMore(delta)` is called (ideal for button hover / focus preloading).
   */
  prefetchMore(delta: number): void;
  /** Current live window limit (when the view uses `.limit(K)` or `loadMore`). */
  windowLimit(): number | undefined;
  /** Current window coverage & freshness snapshot (confirmed rows, target window, completeness). */
  coverage(): ViewCoverage;
  dispose(): void;
  stats(): MountStats;
}

export type ClientDevEvent =
  | {
      readonly type: "cut:mount";
      readonly cutId: string;
      readonly view: string;
      readonly params: Params;
      readonly plan: CutPlan;
      readonly fromPreload: boolean;
    }
  | {
      readonly type: "cut:dispose";
      readonly cutId: string;
      readonly view: string;
    }
  | {
      readonly type: "cut:params";
      readonly cutId: string;
      readonly view: string;
      readonly params: Params;
    }
  | {
      readonly type: "cut:frame";
      readonly cutId: string;
      readonly view: string;
      readonly watermark: bigint;
      readonly deltaCount: number;
    }
  | {
      readonly type: "mutation:send";
      readonly clientSeq: number;
      readonly table: string;
      readonly op: "insert" | "update" | "delete";
      readonly key: string;
    }
  | {
      readonly type: "mutation:ack";
      readonly clientSeq: number;
      readonly table: string;
      readonly op: string;
      readonly key: string;
      readonly ok: boolean;
      readonly watermark: bigint;
      readonly conflict?: boolean;
      readonly errorTag?: string;
    }
  | {
      readonly type: "action:send";
      readonly clientSeq: number;
      readonly action: string;
    }
  | {
      readonly type: "action:ack";
      readonly clientSeq: number;
      readonly action: string;
      readonly ok: boolean;
      readonly watermark: bigint;
      readonly conflict?: boolean;
      readonly errorTag?: string;
    }
  | {
      readonly type: "session:reset";
    };

export interface ClientInspectSnapshot {
  readonly lastWatermark: bigint;
  readonly status: ClientStatus;
  readonly activeCuts: ReadonlyArray<{
    readonly cutId: string;
    readonly view: string;
    readonly params: Params;
    readonly watermark: bigint;
    readonly plan: CutPlan;
    readonly stats: MountStats;
    readonly sampleRows?: ReadonlyArray<unknown>;
  }>;
  readonly derivedViews: ReadonlyArray<DerivedInspectSnapshot>;
  readonly pendingMutations: ReadonlyArray<{
    readonly clientSeq: number;
    readonly table: string;
    readonly op: string;
    readonly key: string;
  }>;
  readonly localTables: Readonly<Record<string, number>>;
  readonly localTableDetails: ReadonlyArray<{
    readonly name: string;
    readonly sourceId: string;
    readonly ownership: SourceOwnership;
    readonly readiness: string;
    readonly execution: "client";
    readonly rows: number;
    readonly persist: boolean | string;
    readonly broadcast: boolean;
    readonly singleton: boolean;
    readonly sampleRows?: ReadonlyArray<unknown>;
  }>;
  readonly preloadCount: number;
  /** Passive scheduler & warm-cache snapshot (reading `inspect()` never starts or retains queries). */
  readonly scheduler: SchedulerInspectSnapshot;
}

export type ReactiveParamInput = Readonly<Record<string, unknown | (() => unknown)>>;

export interface MountViewOptions {
  readonly cutId?: string;
  /** Explicit parameter values or reactive zero-arg accessors (e.g. `{ projectId: () => router.params().projectId }` or a Solid signal). */
  readonly params?: ReactiveParamInput;
}

export interface IvmClient {
  readonly tx: ClientTx;
  readonly lastWatermark: bigint;
  /** TanStack DB client backing per-client `collectionOptions()` materialization. */
  readonly dbClient: DbClient;
  /** Built-in reactive system status (`online`, `queuedMutations`, `pendingMutations`, `activeCuts`, `watermark`). */
  readonly status: LiveValue<ClientStatus>;
  /** Fine-grained reactive field/row/table/action/view pending tracker. */
  readonly pending: PendingSelectors;
  /** Fine-grained submission receipt & latest-outcome tracker. */
  readonly submissions: SubmissionSelectors;
  /** Resolve any UIVM local table, native `Collection`, or `CollectionOptions` to this client's bound `Collection`. */
  resolveCollection<S extends AnyTableSource>(source: S, alias?: string): CollectionOfSource<S>;
  mount<Out>(view: DerivedValueDef<Out, any, any>): MountedDerivedValue<Out>;
  mount<BaseRow, OutRow>(
    view: DerivedViewDef<BaseRow, OutRow, any, any>,
    options?: MountViewOptions,
  ): MountedDerivedView<OutRow, BaseRow>;
  mount<TTables extends Record<string, AnyTableSource>, Row>(
    view: ViewDef<TTables, Row>,
    options?: MountViewOptions,
  ): MountedView<Row>;
  mount<Row = unknown>(viewName: string, options?: MountViewOptions): MountedView<Row>;
  preload<TTables extends Record<string, AnyTableSource>, Row>(
    view: ViewDef<TTables, Row> | DerivedViewDef<any, Row, any, any> | string,
    params?: Params | ReactiveParamInput,
    options?: { readonly ttlMs?: number },
  ): () => void;
  preload<TTables extends Record<string, AnyTableSource>, Row>(
    view: ViewDef<TTables, Row> | DerivedViewDef<any, Row, any, any> | string,
    params: Params | ReactiveParamInput | undefined,
    options: ScheduledPreloadOptions,
  ): PreloadHandle;
  preload(
    view: AnyViewDef<any> | string,
    params?: Params | ReactiveParamInput,
    options?: PreloadOptions,
  ): (() => void) | PreloadHandle;
  /** Run synchronous or async work under a scoped, ref-counted priority hold (auto-released in `finally`). */
  withPriority<T>(priority: Priority, fn: () => T): T;
  /** Enter an explicit ref-counted priority scope (call `.release()` when done). */
  enterPriorityScope(priority: Priority): PriorityScopeHandle;
  /** Acquire a ref-counted foreground hold for custom/router orchestration (returns idempotent release fn). */
  acquireForegroundHold(reason: string, priority?: Priority): () => void;
  /** Returns true if a live foreground cut is already mounted for `(view, params)` (excludes unadopted preloads & parked warm cuts). */
  hasForegroundCut(
    view: AnyViewDef<any> | string,
    params?: Params | ReactiveParamInput,
  ): boolean;
  /**
   * Parks an active mounted view in the client's warm BFCache (Back/Forward cache)
   * for `ttlMs` (default 30s, bounded LRU `maxParked` default 12). While parked,
   * the server cut stays live and up-to-date without hijacking mutations; re-mounting
   * the same `(view, params)` adopts it instantaneously with zero server subscribe!
   */
  park(mounted: MountedView<any>, options?: { readonly ttlMs?: number; readonly maxParked?: number }): void;
  localTable<Row extends object = Record<string, any>>(
    table: Table<Row, "local"> | string,
  ): Collection<Row, string> | undefined;
  /** Reactive `LiveStream<Row>` directly over a `localTable` (renderable with `h.list` without a view). */
  localStream<Row extends object = Record<string, any>>(
    table: Table<Row, "local", any> | string,
  ): LiveStream<Row> & {
    values(): readonly Row[];
    value(key: string): Row | undefined;
  };
  /** Typed ergonomic handle for a `localSingleton` / `localAtom` table. */
  singleton<State extends object>(table: LocalSingleton<State>): SingletonHandle<State>;
  /** Invoke a typed non-CRUD server action (`defineAction`) over the active transport. */
  action<Input, Output>(
    actionDef: ActionDef<Input, Output>,
    input: Input,
  ): ActionResult<Output>;
  /**
   * Atomically evict warm BFCache cuts, clear hydrated/mirror caches, optionally
   * wipe or re-prefix persisted local tables, and resubscribe active cuts under
   * a new session (for login, logout, or tenant switching).
   */
  resetSession(options?: ResetSessionOptions): void;
  /** Register a cleanup callback that runs automatically on `client.dispose()`. */
  onDispose(fn: () => void): void;
  /** Ephemeral presence room multiplexed over the active transport (auto-leaves on `dispose()`). */
  presence<TData extends Record<string, unknown> = Record<string, unknown>>(
    room: string,
    initialData?: TData,
  ): PresenceRoomHandle<TData>;
  activeCuts(): number;
  pendingMutations(): number;
  /** Subscribe to live client DevEvents (used by `@doeixd/uivm/devtools` and telemetry). */
  subscribeEvents(listener: (event: ClientDevEvent) => void): () => void;
  /** Snapshot active cuts, CutPlans, watermarks, pending mutations, and local tables for DevTools. */
  inspect(): ClientInspectSnapshot;
  dispose(): void;
  /** Detach observers, cancel owned work, and await owned `DbClient.cleanup()` once. */
  disposeAsync(): Promise<void>;
}

export interface ClientConfig {
  readonly transport: Transport;
  readonly views: readonly ViewDef<any, any>[] | Record<string, ViewDef<any, any>>;
  readonly localData?: Record<string, readonly AnyRow[]>;
  readonly localTables?: readonly AnyTableSource[];
  /** Optional externally-owned TanStack `DbClient` (UIVM detaches observers on dispose without cleaning it up). */
  readonly dbClient?: DbClient;
  /** Per-client collection overrides keyed by schema alias or source ID (borrowed; never mutates `dbClient`). */
  readonly collections?: Readonly<Record<string, AnyCollection>>;
  readonly cutIdPrefix?: string;
  readonly nativeCollections?: Record<string, Collection<any, string>>;
  /** Optional build-time compiled optimization plans (`virtual:uivm/plans`). 100% opt-in. */
  readonly compiledPlans?: CompiledPlanBundle;
  /** Optional priority-aware background preload scheduler & warm cache configuration. */
  readonly scheduler?: ClientSchedulerConfig;
  /** Optional zero-overhead observability / DevTools hook. */
  readonly onEvent?: (event: ClientDevEvent) => void;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const clean = cleanRow;

const unsubscribeOf = (sub: any): void => {
  if (!sub) return;
  try {
    if (typeof sub === "function") sub();
    else if (typeof sub.unsubscribe === "function") sub.unsubscribe();
  } catch {
    /* ignore */
  }
};

function isCollectionLike(value: unknown): value is Collection<any, string> {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { subscribeChanges?: unknown }).subscribeChanges === "function" &&
    typeof (value as { toArray?: unknown }).toArray !== "undefined" &&
    typeof (value as { cleanup?: unknown }).cleanup === "function"
  );
}

const sendSafe = (transport: Transport, msg: any): void => {
  try {
    transport.send(msg);
  } catch {
    /* transport closed */
  }
};

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameValue(v, b[i]));
  }
  const pa = Object.getPrototypeOf(a);
  const pb = Object.getPrototypeOf(b);
  if ((pa === Object.prototype || pa === null) && (pb === Object.prototype || pb === null)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((k) => k in b && sameValue((a as AnyRow)[k], (b as AnyRow)[k]));
  }
  try {
    return deepEquals(a, b);
  } catch {
    return false;
  }
}

const entryEqual = (a: Entry<unknown, unknown>, b: Entry<unknown, unknown>): boolean =>
  entriesEqual(a, b, sameValue);

const causeError = (cause: Cause.Cause<unknown>): unknown => {
  const found = Cause.findErrorOption(cause);
  if (Option.isSome(found)) {
    return found.value instanceof Error ? found.value : new Error(String(found.value));
  }
  return new Error(Cause.pretty(cause as any));
};

function canonicalParams(params: Params): string {
  let firstKey: string | undefined;
  let count = 0;
  for (const k in params) {
    if (++count > 1) break;
    firstKey = k;
  }
  if (!count) return "{}";
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.some((x) => x && typeof x === "object") ? v.map(norm) : v;
    if (v && typeof v === "object") {
      const out: AnyRow = {};
      for (const k of Object.keys(v as AnyRow).sort()) out[k] = norm((v as AnyRow)[k]);
      return out;
    }
    return v;
  };
  if (count === 1) {
    const s = JSON.stringify(norm(params[firstKey!]));
    return s === undefined ? "{}" : `{${JSON.stringify(firstKey!)}:${s}}`;
  }
  return JSON.stringify(norm(params));
}

function replaceDraft(draft: Record<string, any>, next: AnyRow): void {
  const cleaned = clean(next);
  for (const key of Object.keys(draft)) {
    if (key.startsWith("$")) continue;
    if (!(key in cleaned)) delete draft[key];
  }
  for (const [key, value] of Object.entries(cleaned)) {
    if (key.startsWith("$")) continue;
    draft[key] = value;
  }
}

function txResultFromPromise(
  promise: Promise<unknown>,
  tx?: any,
  when?: (state: "settled" | "persisted") => Promise<any>,
): TxResult {
  const settled = promise.then(() => undefined);
  settled.catch(() => {});
  return {
    tx,
    settled,
    when: when ?? (() => settled),
    then: (onfulfilled, onrejected) => settled.then(onfulfilled, onrejected),
    catch: (onrejected) => settled.catch(onrejected),
  };
}

function txResultOf(tx: any): TxResult {
  return txResultFromPromise(
    Promise.resolve().then(() => tx.when("settled")),
    tx,
    (state) => tx.when(state),
  );
}

function attemptTx(fn: () => any): TxResult {
  try {
    return txResultOf(fn());
  } catch (error) {
    return txResultFromPromise(Promise.reject(error));
  }
}

const baseVersionOf = (meta: TableMeta | undefined, row: AnyRow | undefined): string | number | undefined =>
  meta?.versionColumn && row && meta.versionColumn in row
    ? (row[meta.versionColumn] as string | number)
    : undefined;

const watchReactive = (
  resolve: () => Params,
  initial: Params,
  isStopped: () => boolean,
  onChange: (next: Params) => void,
): (() => void) => {
  let lastCanon = canonicalParams(initial);
  let scheduled = false;
  return observeReactive(() => {
    if (isStopped()) return;
    const canon = canonicalParams(resolve());
    if (canon === lastCanon || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (isStopped()) return;
      const next = resolve();
      const nextCanon = canonicalParams(next);
      if (nextCanon === lastCanon) return;
      lastCanon = nextCanon;
      onChange(next);
    });
  });
};

const tableNameOf = (table: Table<any, any, any> | string): string =>
  typeof table === "string" ? table : getTableMeta(table).name;

const tableMetaOf = (table: Table<any, any, any> | string): TableMeta | undefined =>
  typeof table === "string" ? undefined : getTableMeta(table);

const DEFAULTS_APPLIED_SYMBOL = Symbol.for("uivm.defaultsApplied");

function prepareInsertRow(meta: TableMeta | undefined, row: AnyRow): AnyRow {
  if (!meta) return clean(row);
  if ((row as Record<PropertyKey, unknown>)[DEFAULTS_APPLIED_SYMBOL] === meta.name) {
    return clean(row);
  }
  return applyTableDefaults(meta, row);
}

// ---------------------------------------------------------------------------
// Stable child stream wrapping TanStack DB include() child collections (FR-3)
// ---------------------------------------------------------------------------

class CollectionLiveStream<A = unknown, E = unknown> implements LiveStream<A, E> {
  readonly path?: KeyPath;
  private entriesMap = new Map<string, Entry<A, E>>();
  private listeners = new Set<(deltas: readonly Delta<A, E>[]) => void>();
  private subscription: any;
  private disposed = false;

  constructor(
    private readonly runtime: MountRuntime<any> | undefined,
    private readonly parentKey: string | undefined,
    private readonly field: string | undefined,
    private readonly collection: Collection<any, string>,
  ) {
    if (parentKey !== undefined && field !== undefined) this.path = [parentKey, field];
    for (const [rawKey, row] of collection.entries()) {
      const key = encodeStreamKey(rawKey as string | number);
      this.entriesMap.set(
        key,
        AsyncResult.success(clean(row as AnyRow) as A, { waiting: (row as AnyRow).$hasPendingWrites === true }) as Entry<A, E>,
      );
    }
    this.subscription = collection.subscribeChanges(
      (changes: any[]) => this.onChanges(changes),
      { includeInitialState: false },
    );
  }

  get arrangementSize(): number {
    return this.entriesMap.size;
  }

  private keysFromCollection(): string[] {
    const out: string[] = [];
    for (const rawKey of this.collection.keys()) {
      const key = encodeStreamKey(rawKey as string | number);
      if (this.entriesMap.has(key)) out.push(key);
    }
    if (out.length < this.entriesMap.size) {
      for (const key of this.entriesMap.keys()) {
        if (!out.includes(key)) out.push(key);
      }
    }
    return out;
  }

  keys(): readonly string[] {
    trackLiveStream(this);
    return this.disposed ? [] : this.keysFromCollection();
  }

  get(key: string): Entry<A, E> | undefined {
    trackLiveStream(this);
    return this.entriesMap.get(key);
  }

  entries(): ReadonlyMap<string, Entry<A, E>> {
    trackLiveStream(this);
    const out = new Map<string, Entry<A, E>>();
    if (this.disposed) return out;
    for (const key of this.keysFromCollection()) {
      const entry = this.entriesMap.get(key);
      if (entry) out.set(key, entry);
    }
    return out;
  }

  values(): readonly A[] {
    trackLiveStream(this);
    if (this.disposed) return [];
    const out: A[] = [];
    for (const key of this.keysFromCollection()) {
      const entry = this.entriesMap.get(key);
      if (entry && AsyncResult.isSuccess(entry)) out.push(entry.value);
    }
    return out;
  }

  value(key: string): A | undefined {
    trackLiveStream(this);
    if (this.disposed) return undefined;
    const entry = this.entriesMap.get(key);
    return entry && AsyncResult.isSuccess(entry) ? entry.value : undefined;
  }

  subscribe(listener: (deltas: readonly Delta<A, E>[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private deltaPath(key: string): KeyPath {
    return this.parentKey !== undefined && this.field !== undefined
      ? [this.parentKey, this.field, key]
      : [key];
  }

  private onChanges(changes: any[]): void {
    if (this.disposed) return;
    const deltas: Delta<A, E>[] = [];
    const clk = clock(this.runtime?.watermark ?? 0n, 0);
    for (const change of changes) {
      const key = encodeStreamKey(change.key as string | number);
      const old = this.entriesMap.get(key);
      const p = this.deltaPath(key);
      if (change.type === "delete") {
        if (!old) continue;
        this.entriesMap.delete(key);
        deltas.push({ path: p, value: old, weight: -1, clock: clk });
        continue;
      }
      const raw = change.value as AnyRow | undefined;
      if (!raw) continue;
      const next = AsyncResult.success(clean(raw) as A, { waiting: raw.$hasPendingWrites === true }) as Entry<A, E>;
      if (old && entryEqual(old, next)) continue;
      this.entriesMap.set(key, next);
      if (old) deltas.push({ path: p, value: old, weight: -1, clock: clk });
      deltas.push({ path: p, value: next, weight: 1, clock: clk });
    }
    if (deltas.length) {
      for (const listener of [...this.listeners]) listener(deltas);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    unsubscribeOf(this.subscription);
    this.subscription = undefined;
    this.listeners.clear();
    this.entriesMap.clear();
  }
}

interface FrameOp {
  weight: number;
  insert?: AnyRow;
  retract?: unknown;
}

function recordFrameOp(map: Map<string, FrameOp>, key: string, delta: Delta<any, any>): void {
  let op = map.get(key);
  if (!op) map.set(key, (op = { weight: 0 }));
  op.weight += delta.weight;
  if (delta.weight === 1) {
    if (AsyncResult.isSuccess(delta.value)) op.insert = clean(delta.value.value as AnyRow);
  } else {
    op.retract = delta.value;
  }
}

function applyMirrorOps(mirror: ManualCollection | undefined, ops: Map<string, FrameOp>): void {
  if (!mirror || ops.size === 0) return;
  const changes: Array<
    | { readonly type: "insert" | "update"; readonly key: string; readonly value: AnyRow }
    | { readonly type: "delete"; readonly key: string }
  > = [];
  for (const [key, op] of ops) {
    if (op.weight >= 0 && op.insert !== undefined) {
      changes.push({ type: mirror.collection.has(key) ? "update" : "insert", key, value: op.insert });
    } else if (op.weight < 0 && op.retract !== undefined) {
      changes.push({ type: "delete", key });
    }
  }
  if (changes.length) mirror.apply(changes);
}

// ---------------------------------------------------------------------------
// Mount runtime
// ---------------------------------------------------------------------------

class MountRuntime<RowType = any> implements MountedView<RowType> {
  readonly cutId: string;
  readonly view: ViewDef<any, any>;
  readonly plan: CutPlan;
  readonly remote: boolean;
  readonly rootMeta: TableMeta;
  readonly rootMirror: ManualCollection;
  readonly sideMirrors = new Map<string, ManualCollection>();
  readonly includeMirrors = new Map<string, ManualCollection>();
  readonly extraMirrors = new Map<string, ManualCollection>();
  readonly result: Collection<any, string>;
  readonly rows: LiveStream<RowType> & {
    values(): readonly RowType[];
    value(key: string): RowType | undefined;
    dispose(): void;
  };
  readonly one: LiveValue<Entry<RowType, unknown> | undefined>;
  readonly count: LiveValue<number>;
  readonly loading: LiveValue<boolean>;
  readonly hasMore: LiveValue<boolean>;
  readonly expanding: LiveValue<boolean>;
  readonly tx: ClientTx;

  values(): readonly RowType[] {
    return this.rows.values();
  }

  value(key: string): RowType | undefined {
    return this.rows.value(key);
  }

  first(): RowType | undefined {
    const entry = this.one();
    return entry && AsyncResult.isSuccess(entry) ? entry.value : undefined;
  }

  private readonly client: ClientRuntime;
  private readonly aliasSideMirror = new Map<string, ManualCollection>();
  private readonly fieldInclude = new Map<string, { mirror: ManualCollection; meta: TableMeta }>();
  private readonly includeRefs = new Map<string, Map<string, Set<string>>>();
  private readonly viewMirrors: Array<{
    readonly manual: ManualCollection;
    readonly unsub: () => void;
    readonly ownedMount?: MountedView<any>;
  }> = [];
  private paramObserverStop: (() => void) | undefined;
  private privateParamsMirror?: {
    readonly manual: ManualCollection;
    readonly tableName: string;
    readonly key: string;
    readonly keyColumn: string;
    readonly initial: AnyRow;
  };
  private readonly resultSub: any;
  private readonly rootSub: any;
  private readonly exposed = new Map<string, Entry<RowType, unknown>>();
  private readonly rKey2Key = new Map<string, string>();
  private readonly key2RKey = new Map<string, string>();
  private readonly key2Root = new Map<string, string>();
  private readonly pendingKeys = new Set<string>();
  private readonly bufChanges: any[] = [];
  private readonly refreshSet = new Set<string>();
  private readonly orderCols: readonly string[] | null;
  private waitingKeys: readonly string[] | undefined;
  private orderVer = 0;
  private cachedOrderedKeys: readonly string[] | undefined;
  private cachedOrderVer = -1;
  private readonly listeners = new Set<(deltas: readonly Delta<RowType, unknown>[]) => void>();
  private readonly oneListeners = new Set<(entry: Entry<RowType, unknown> | undefined) => void>();
  private readonly countListeners = new Set<(count: number) => void>();
  private readonly loadingListeners = new Set<(loading: boolean) => void>();
  private readonly hasMoreListeners = new Set<(hasMore: boolean) => void>();
  private readonly expandingListeners = new Set<(expanding: boolean) => void>();
  private lastOneEntry: Entry<RowType, unknown> | undefined;
  private lastCountValue = 0;
  private loadingValue = false;
  private hasMoreValue = false;
  private readonly rejections = new Map<string, Cause.Cause<unknown>>();
  private readonly nested = new Map<string, Map<string, CollectionLiveStream>>();
  private nestedCount = 0;

  private currentParams: Params;
  private paramEpoch = 0;
  private currentLimit?: number;
  private prefetchedLimit?: number;
  private confirmedLimit?: number;
  private requestedLimit?: number;
  private serverHasMore = false;
  private hasConfirmedFrame = false;
  private needsInitialReconcile = false;
  private inFlightWindowRequest = false;
  private inFlightPrefetchRequest = false;
  private windowRequestSeq = 0;
  private followLocalTables = true;
  private releaseSubscribeHold?: () => void;
  private releaseParamHold?: () => void;
  private releasePaginationHold?: () => void;
  private paramWaiting = false;
  private awaitingParamFrame = false;
  private awaitingFreshSnapshot = false;
  private lastWatermarkValue = 0n;
  private disposed = false;
  private applyingFrame = false;
  private readonly sharedPhysical?: {
    readonly runtime: MountRuntime;
    readonly release: () => void;
  };
  private readonly bypassCompiledPlan: boolean;

  constructor(
    client: ClientRuntime,
    view: ViewDef<any, any>,
    cutId: string,
    initialParams?: Params,
    isolateParams = false,
    sharedPhysical?: {
      readonly runtime: MountRuntime;
      readonly release: () => void;
    },
    bypassCompiledPlan = false,
    subscribeOpts?: {
      readonly priority?: Priority;
      readonly window?: { readonly requestId: number; readonly limit: number };
      readonly isWarmSpeculative?: boolean;
    },
  ) {
    this.client = client;
    this.view = view;
    this.plan = view.plan;
    this.cutId = cutId;
    this.sharedPhysical = sharedPhysical;
    this.bypassCompiledPlan = bypassCompiledPlan;
    this.lastWatermarkValue = client.getHydratedWatermark();

    const baseRootMeta = client.tableMeta(view, this.plan.root);
    if (!baseRootMeta) throw new Error(`Unknown table "${this.plan.root}"`);
    const rootMeta: TableMeta = this.plan.serverAggregate
      ? {
          ...baseRootMeta,
          name: `__agg:${view.name}`,
          keyColumn: "__ivmAggKey",
          getKey: (row: AnyRow) => String(row.__ivmAggKey ?? baseRootMeta.getKey(row)),
        }
      : baseRootMeta;
    this.rootMeta = rootMeta;

    if (sharedPhysical) {
      this.rootMirror = sharedPhysical.runtime.rootMirror;
      if (!this.plan.serverAggregate) {
        for (const joinSpec of this.plan.server.joins) {
          if (joinSpec.kind !== "server") continue;
          const borrowed = sharedPhysical.runtime.sideMirrors.get(joinSpec.table);
          if (borrowed) {
            this.sideMirrors.set(joinSpec.table, borrowed);
            this.aliasSideMirror.set(joinSpec.alias, borrowed);
          }
        }
        for (const incSpec of this.plan.server.includes) {
          if (incSpec.kind !== "server") continue;
          const borrowed = sharedPhysical.runtime.includeMirrors.get(incSpec.table);
          const meta = client.tableMeta(view, incSpec.table);
          if (borrowed && meta) {
            this.includeMirrors.set(incSpec.table, borrowed);
            this.fieldInclude.set(incSpec.field, { mirror: borrowed, meta });
          }
        }
      }
      this.remote = false;
    } else {
      this.rootMirror = this.createServerMirror(
        rootMeta,
        `ivm:${cutId}:root:${rootMeta.name}`,
      );

      if (!this.plan.serverAggregate) {
        for (const joinSpec of this.plan.server.joins) {
          if (joinSpec.kind !== "server") continue;
          if (this.sideMirrors.has(joinSpec.table)) {
            this.aliasSideMirror.set(joinSpec.alias, this.sideMirrors.get(joinSpec.table)!);
            continue;
          }
          const meta = client.tableMeta(view, joinSpec.table);
          if (!meta) continue;
          const mirror = this.createServerMirror(
            meta,
            `ivm:${cutId}:side:${joinSpec.alias}:${meta.name}`,
          );
          this.sideMirrors.set(meta.name, mirror);
          this.aliasSideMirror.set(joinSpec.alias, mirror);
        }

        for (const incSpec of this.plan.server.includes) {
          if (incSpec.kind !== "server") continue;
          let mirror = this.includeMirrors.get(incSpec.table);
          const meta = client.tableMeta(view, incSpec.table);
          if (!meta) continue;
          if (!mirror) {
            mirror = this.createServerMirror(
              meta,
              `ivm:${cutId}:include:${incSpec.field}:${meta.name}`,
            );
            this.includeMirrors.set(meta.name, mirror);
          }
          this.fieldInclude.set(incSpec.field, { mirror, meta });
        }

        for (const tableDef of Object.values(view.tables) as unknown[]) {
          const meta = getTableMeta(tableDef as Table<any, any, any>);
          if (meta.kind !== "server" || meta.name === rootMeta.name) continue;
          if (this.sideMirrors.has(meta.name) || this.includeMirrors.has(meta.name) || this.extraMirrors.has(meta.name)) continue;
          this.extraMirrors.set(meta.name, this.createServerMirror(meta, `ivm:${cutId}:extra:${meta.name}`));
        }
      }

      this.remote =
        this.plan.placement !== "local" ||
        !!(this.sideMirrors.size + this.includeMirrors.size + this.extraMirrors.size);
    }

    const bound: Record<string, Collection<any, any>> = {};
    for (const [key, tableDef] of Object.entries(view.tables) as Array<[string, AnyTableSource]>) {
      if (isComposableViewSource(tableDef)) {
        const vm = this.attachComposableViewSource(tableDef, key);
        bound[key] = vm.manual.collection;
        continue;
      }
      const meta = getSourceMeta(tableDef, key);
      if (
        isolateParams &&
        initialParams &&
        isLocalSingleton(tableDef) &&
        (key === "$params" || this.plan.params.some((s) => s.table === meta.name))
      ) {
        const sMeta = getSingletonMeta(tableDef);
        const seedRow = this.buildPrivateParamRow(
          meta.name,
          sMeta.key,
          meta.keyColumn,
          sMeta.initial,
          initialParams,
        );
        const manual = createManualCollection(meta, {
          id: `ivm:${cutId}:params:${meta.name}`,
          initialRows: [seedRow],
        });
        this.privateParamsMirror = {
          manual,
          tableName: meta.name,
          key: sMeta.key,
          keyColumn: meta.keyColumn,
          initial: sMeta.initial,
        };
        bound[key] = manual.collection;
        continue;
      }
      const coll =
        meta.kind === "local"
          ? client.resolveCollection(tableDef, key)
          : (client.nativeCollection(meta.name) ??
            (meta.name === rootMeta.name
              ? this.rootMirror
              : (this.sideMirrors.get(meta.name) ??
                this.includeMirrors.get(meta.name) ??
                this.extraMirrors.get(meta.name)))?.collection);
      if (coll) bound[key] = coll;
    }

    this.followLocalTables = !isolateParams;
    this.currentLimit = subscribeOpts?.window?.limit ?? this.plan.server.limit?.count;
    this.requestedLimit = subscribeOpts?.window?.limit ?? this.currentLimit;

    let capturedOrderBy: any[] = [];
    if (this.plan.serverAggregate) {
      if (this.plan.client.orderBy.length === 0) {
        this.result = this.rootMirror.collection;
      } else {
        const aggRef = new IR.CollectionRef(this.rootMirror.collection as never, this.plan.rootAlias);
        const aggOrder = this.plan.client.orderBy.map((o: any) => {
          const path = o.expression?.path ?? [];
          const col = String(path[path.length - 1]);
          return {
            expression: new IR.PropRef([this.plan.rootAlias, col], this.plan.rootAlias, aggRef.bindingId),
            compareOptions: o.compareOptions,
          };
        });
        capturedOrderBy = aggOrder;
        this.result = createLiveQueryCollection({
          id: `ivm:${cutId}:agg`,
          query: new BaseQueryBuilder({ from: aggRef, orderBy: aggOrder } as never),
          autoIndex: "eager",
          defaultIndexType: BasicIndex,
        } as any) as unknown as Collection<any, string>;
        (this.result as any).startSyncImmediate?.();
      }
    } else {
      this.result = createLiveQueryCollection({
        id: `ivm:${cutId}:result`,
        query: (q: InitialQueryBuilder) => {
          const builder = (view.query as any)(q, bound);
          try {
            const ir = (builder as { _getQuery?: () => any })._getQuery?.();
            if (ir) {
              const hasOrder = Boolean(ir.orderBy && ir.orderBy.length > 0);
              if (hasOrder) capturedOrderBy = ir.orderBy;
              if (ir.limit != null) {
                const rootAlias = ir.from?.alias ?? this.plan.rootAlias;
                const bindingId = ir.from?.bindingId;
                const serverEnforcesLimit =
                  this.plan.server.limit !== undefined &&
                  this.plan.client.where.length === 0 &&
                  this.plan.server.joins.length === 0 &&
                  ir.offset == null;
                if (!hasOrder || serverEnforcesLimit) {
                  const effectiveOrderBy = hasOrder
                    ? ir.orderBy
                    : [
                        {
                          expression: new IR.PropRef(
                            [rootAlias, this.rootMeta.keyColumn],
                            rootAlias,
                            bindingId,
                          ),
                          compareOptions: { direction: "asc", nulls: "first" },
                        },
                      ];
                  capturedOrderBy = effectiveOrderBy;
                  return new BaseQueryBuilder({
                    ...ir,
                    limit: serverEnforcesLimit ? undefined : ir.limit,
                    orderBy: effectiveOrderBy,
                  });
                }
              }
            }
          } catch {
            /* fall through to the original builder */
          }
          return builder;
        },
        autoIndex: "eager",
        defaultIndexType: BasicIndex,
      } as any) as unknown as Collection<any, string>;
      (this.result as any).startSyncImmediate?.();
    }

    let orderCols: string[] | null = [];
    for (const clause of capturedOrderBy) {
      const path = clause?.expression?.path;
      if (clause?.expression?.type === "ref" && Array.isArray(path) && path.length >= 2) {
        orderCols?.push(String(path[path.length - 1]));
      } else {
        orderCols = null;
        break;
      }
    }
    this.orderCols = orderCols;

    const rowsStream: LiveStream<RowType> & {
      values(): readonly RowType[];
      value(key: string): RowType | undefined;
      dispose(): void;
      orderVersion(): number;
    } = Object.assign(
      {
        keys: () => {
          trackLiveStream(rowsStream);
          return this.disposed ? [] : this.orderedKeys();
        },
        get: (key: string) => {
          trackLiveStream(rowsStream);
          return this.disposed ? undefined : this.exposed.get(key);
        },
        entries: () => {
          trackLiveStream(rowsStream);
          const out = new Map<string, Entry<RowType, unknown>>();
          if (this.disposed) return out;
          for (const key of this.orderedKeys()) {
            const entry = this.exposed.get(key);
            if (entry) out.set(key, entry);
          }
          return out;
        },
        values: () => {
          trackLiveStream(rowsStream);
          if (this.disposed) return [];
          const out: RowType[] = [];
          for (const key of this.orderedKeys()) {
            const entry = this.exposed.get(key);
            if (entry && AsyncResult.isSuccess(entry)) out.push(entry.value);
          }
          return out;
        },
        value: (key: string) => {
          trackLiveStream(rowsStream);
          if (this.disposed) return undefined;
          const entry = this.exposed.get(key);
          return entry && AsyncResult.isSuccess(entry) ? entry.value : undefined;
        },
        subscribe: (listener: (deltas: readonly Delta<RowType, unknown>[]) => void) => {
          this.listeners.add(listener);
          return () => this.listeners.delete(listener);
        },
        dispose: () => this.dispose(),
      },
      { orderVersion: () => this.orderVer },
    );
    this.rows = rowsStream;

    const lv = <T>(read: () => T, fb: T, set: Set<(v: T) => void>) =>
      createLiveValue<T>(() => (this.disposed ? fb : read()), (l) => (set.add(l), () => set.delete(l)));
    this.one = lv(() => this.firstEntry(), undefined, this.oneListeners);
    this.count = lv(() => this.exposed.size, 0, this.countListeners);

    const hydratedRoot = this.remote && client.isTableHydrated(this.rootMeta.name);
    this.hasConfirmedFrame = !this.remote;
    this.needsInitialReconcile = hydratedRoot;
    this.loadingValue = this.remote && !hydratedRoot;
    this.serverHasMore =
      this.currentLimit !== undefined && this.rootMirror.collection.size > this.currentLimit;
    this.hasMoreValue = this.serverHasMore;

    this.loading = sharedPhysical
      ? sharedPhysical.runtime.loading
      : lv(() => this.loadingValue, false, this.loadingListeners);
    this.hasMore = lv(() => this.hasMoreValue, false, this.hasMoreListeners);
    this.expanding = sharedPhysical
      ? sharedPhysical.runtime.expanding
      : lv(() => this.inFlightWindowRequest, false, this.expandingListeners);

    this.tx = client.txFor(sharedPhysical ? sharedPhysical.runtime : this);
    this.currentParams = initialParams ?? client.computeParamsFor(view);

    // Track `$hasPendingWrites` transitions incrementally in O(Δ) on rootMirror
    this.rootSub = this.rootMirror.collection.subscribeChanges((changes: any[]) => {
      if (this.disposed) return;
      const settled: string[] = [];
      for (const change of changes) {
        const key = String(change.key);
        if (change.type !== "delete" && (change.value as AnyRow | undefined)?.$hasPendingWrites === true) {
          this.pendingKeys.add(key);
        } else if (this.pendingKeys.delete(key)) {
          settled.push(key);
        }
      }
      if (settled.length === 0) return;
      if (this.applyingFrame) {
        for (const key of settled) this.refreshSet.add(key);
      } else if (!this.awaitingParamFrame) {
        this.refreshKeys(settled);
      }
    });

    // Consume TanStack DB live query deltas directly in O(Δ) instead of scanning `result.toArray`!
    this.resultSub = this.result.subscribeChanges(
      (changes: any[]) => {
        if (this.disposed) return;
        if (this.applyingFrame || this.awaitingParamFrame) {
          for (const ch of changes) this.bufChanges.push(ch);
          return;
        }
        this.applyChanges(changes);
      },
      { includeInitialState: true },
    );

    if (hydratedRoot && this.currentLimit !== undefined && this.result.size > this.currentLimit) {
      this.syncVisibleCap();
    }

    if (this.remote) {
      const planFingerprint = this.bypassCompiledPlan
        ? undefined
        : client.compiledPlanFingerprintFor(this.view.name);
      if (!subscribeOpts?.isWarmSpeculative) {
        this.releaseSubscribeHold = client.acquireForegroundHold(
          "foreground-subscribe",
          subscribeOpts?.priority ?? "user-visible",
        );
      }
      if (subscribeOpts?.window) {
        this.inFlightWindowRequest = true;
      }
      sendSafe(client.transport, {
        type: "subscribe",
        cutId: this.cutId,
        view: this.view.name,
        params: this.currentParams,
        paramEpoch: this.paramEpoch,
        ...(planFingerprint ? { planFingerprint } : {}),
        ...(subscribeOpts?.priority ? { priority: subscribeOpts.priority } : {}),
        ...(subscribeOpts?.window ? { window: subscribeOpts.window } : {}),
      });
    }
  }

  get hasPrivateParamsMirror(): boolean {
    return Boolean(this.privateParamsMirror);
  }

  get watermark(): bigint {
    return this.sharedPhysical ? this.sharedPhysical.runtime.watermark : this.lastWatermarkValue;
  }

  private createServerMirror(meta: TableMeta, id: string): ManualCollection {
    const handler = (op: "insert" | "update" | "delete") => async ({
      transaction,
    }: {
      transaction: { mutations: Array<any> };
    }) => {
      if (this.client.activeBatchPromise) {
        await this.client.activeBatchPromise;
        return;
      }
      await Promise.all(
        (transaction.mutations ?? []).map((m: any) => {
          const effOp = (m.type ?? op) as "insert" | "update" | "delete";
          const baseVersion = effOp !== "insert" ? baseVersionOf(meta, m.original as AnyRow | undefined) : undefined;
          return this.client.sendMutation(this, meta, {
            op: effOp,
            key: String(m.key),
            row: effOp === "delete" ? undefined : cleanRow((m.modified ?? {}) as AnyRow),
            ...(baseVersion !== undefined ? { baseVersion } : {}),
          });
        }),
      );
    };
    return createManualCollection(meta, {
      id,
      initialRows: this.client.getHydratedRows(meta.name) ?? [],
      withSchema: false,
      onInsert: handler("insert"),
      onUpdate: handler("update"),
      onDelete: handler("delete"),
    });
  }

  // ---- nested registry ----------------------------------------------------

  private ensureChild(
    parentKey: string,
    field: string,
    collection: Collection<any, string>,
  ): CollectionLiveStream {
    let byField = this.nested.get(parentKey);
    if (!byField) this.nested.set(parentKey, (byField = new Map()));
    let stream = byField.get(field);
    if (!stream) {
      stream = new CollectionLiveStream(this, parentKey, field, collection);
      byField.set(field, stream);
      this.nestedCount++;
    }
    return stream;
  }

  private dropNested(parentKey: string): void {
    const byField = this.nested.get(parentKey);
    if (!byField) return;
    this.nested.delete(parentKey);
    for (const stream of byField.values()) {
      stream.dispose();
      this.nestedCount = Math.max(0, this.nestedCount - 1);
    }
  }

  private disposeAllNested(): void {
    for (const byField of [...this.nested.values()]) {
      for (const stream of byField.values()) stream.dispose();
    }
    this.nested.clear();
    this.nestedCount = 0;
  }

  // ---- result -> exposed rows ---------------------------------------------

  private resultRowKey(row: AnyRow): string {
    try {
      const k = String(this.rootMeta.getKey(row));
      if (k && k !== "undefined") return k;
    } catch {
      /* fall through */
    }
    const vk = row["$key"];
    if (typeof vk === "string" && vk.startsWith("[")) {
      try {
        const p = JSON.parse(vk);
        if (Array.isArray(p) && p.length === 1) return String(p[0]);
      } catch {
        /* ignore */
      }
    }
    if (Array.isArray(vk)) return vk.length === 1 ? String(vk[0]) : JSON.stringify(vk);
    return typeof vk === "string" || typeof vk === "number" ? String(vk) : JSON.stringify(vk ?? "");
  }

  private exposedKey(rKey: string, raw: AnyRow): { readonly key: string; readonly rootKey: string } {
    const rootKey = this.resultRowKey(raw);
    const existing = this.rKey2Key.get(rKey);
    if (existing !== undefined) return { key: existing, rootKey };
    const owner = this.key2RKey.get(rootKey);
    return { key: owner !== undefined && owner !== rKey ? rKey : rootKey, rootKey };
  }

  private materializeRow(
    parentKey: string,
    raw: AnyRow,
  ): { value: RowType; pending: boolean } {
    const pending = raw.$hasPendingWrites === true;
    const value: AnyRow = {};
    for (const key of Object.keys(raw)) {
      if (key.startsWith("$") || key === "__ivmAggKey") continue;
      const fieldValue = raw[key];
      if (isCollectionLike(fieldValue)) {
        value[key] = this.ensureChild(parentKey, key, fieldValue);
      } else {
        value[key] = fieldValue;
      }
    }
    return { value: value as RowType, pending };
  }

  private isRootPending(key: string, resultRow?: AnyRow): boolean {
    if (resultRow?.$hasPendingWrites === true || this.pendingKeys.has(key)) return true;
    try {
      if ((this.rootMirror.collection.get(key) as AnyRow | undefined)?.$hasPendingWrites === true) {
        return true;
      }
      if ((this.client.nativeCollection(this.rootMeta.name)?.get(key) as AnyRow | undefined)?.$hasPendingWrites === true) {
        return true;
      }
    } catch {
      /* ignore */
    }
    return false;
  }

  private buildEntry(key: string, raw: AnyRow, rootKey = key): Entry<RowType, unknown> {
    const { value, pending: resultPending } = this.materializeRow(key, raw);
    const pending = resultPending || this.isRootPending(rootKey, raw);
    const rejection = this.rejections.get(rootKey);
    if (rejection && !pending) {
      return AsyncResult.failure<RowType, unknown>(rejection as Cause.Cause<unknown>, {
        previousSuccess: Option.some(
          AsyncResult.success(value, { waiting: false }) as AsyncResult.Success<RowType, unknown>,
        ),
        waiting: false,
      }) as Entry<RowType, unknown>;
    }
    return AsyncResult.success(value, { waiting: pending || this.paramWaiting }) as Entry<RowType, unknown>;
  }

  /** Ordered keys read directly from TanStack DB's incrementally maintained B-tree (no toArray). */
  private orderedKeys(): readonly string[] {
    if (this.waitingKeys) return this.waitingKeys;
    if (this.cachedOrderedKeys !== undefined && this.cachedOrderVer === this.orderVer) {
      return this.cachedOrderedKeys;
    }
    const out: string[] = [];
    const seen = new Set<string>();
    for (const rawKey of this.result.keys()) {
      const rKey = String(rawKey);
      const key = this.rKey2Key.get(rKey) ?? rKey;
      if (this.exposed.has(key) && !seen.has(key)) {
        seen.add(key);
        out.push(key);
      }
    }
    this.cachedOrderedKeys = out;
    this.cachedOrderVer = this.orderVer;
    return out;
  }

  /** O(1) first visible entry from TanStack DB's ordered `result.keys()` iterator. */
  private firstEntry(): Entry<RowType, unknown> | undefined {
    if (this.waitingKeys) {
      const first = this.waitingKeys[0];
      return first !== undefined ? this.exposed.get(first) : undefined;
    }
    for (const rawKey of this.result.keys()) {
      const rKey = String(rawKey);
      const entry = this.exposed.get(this.rKey2Key.get(rKey) ?? rKey);
      if (entry !== undefined) return entry;
    }
    return undefined;
  }

  private hasBufferedCap(): boolean {
    return (
      this.prefetchedLimit !== undefined &&
      this.currentLimit !== undefined &&
      this.prefetchedLimit > this.currentLimit
    );
  }

  private computeEffectiveHasMore(): boolean {
    if (this.serverHasMore) return true;
    return this.currentLimit !== undefined && this.result.size > this.currentLimit;
  }

  /**
   * Reconcile `this.exposed` to the top `this.currentLimit` ordered keys from `this.result`
   * when `prefetchMore()` has buffered extra rows ahead of the visible window.
   */
  private syncVisibleCap(forceOrderDirty = false): void {
    if (this.disposed || this.awaitingParamFrame) return;
    const cap = this.currentLimit;
    if (cap === undefined) return;
    const visibleOrder: Array<{ readonly key: string; readonly rKey: string; readonly raw: AnyRow }> = [];
    const visibleSet = new Set<string>();
    for (const rawKey of this.result.keys()) {
      if (visibleOrder.length >= cap) break;
      const rKey = String(rawKey);
      const raw = this.result.get(rawKey) as AnyRow | undefined;
      if (!raw) continue;
      const { key, rootKey } = this.exposedKey(rKey, raw);
      this.rKey2Key.set(rKey, key);
      this.key2RKey.set(key, rKey);
      if (key !== rootKey) this.key2Root.set(key, rootKey);
      if (!visibleSet.has(key)) {
        visibleSet.add(key);
        visibleOrder.push({ key, rKey, raw });
      }
    }
    const deltas: Delta<RowType, unknown>[] = [];
    let orderDirty = forceOrderDirty;
    for (const [key, old] of [...this.exposed]) {
      if (!visibleSet.has(key)) {
        this.exposed.delete(key);
        this.dropNested(key);
        orderDirty = true;
        deltas.push({ path: [key], value: old, weight: -1, clock: clock(this.lastWatermarkValue, 0) });
      }
    }
    for (const { key, raw } of visibleOrder) {
      const rootKey = this.key2Root.get(key) ?? key;
      const entry = this.buildEntry(key, raw, rootKey);
      const prev = this.exposed.get(key);
      if (prev === undefined) orderDirty = true;
      if (prev && entryEqual(prev, entry)) continue;
      this.exposed.set(key, entry);
      deltas.push({ path: [key], value: entry, weight: 1, clock: clock(this.lastWatermarkValue, 0) });
    }
    if (orderDirty) this.orderVer++;
    this.setHasMore(this.computeEffectiveHasMore());
    this.emitDeltas(deltas, true);
  }

  private unlinkKey(rKey: string, prev: unknown): string {
    const key = this.rKey2Key.get(rKey) ?? (prev ? this.resultRowKey(prev as AnyRow) : rKey);
    this.rKey2Key.delete(rKey);
    if (this.key2RKey.get(key) === rKey) this.key2RKey.delete(key);
    this.key2Root.delete(key);
    return key;
  }

  private isOrderChange(raw: AnyRow | undefined, pv: AnyRow | undefined): boolean {
    return (
      this.orderCols === null ||
      (Boolean(raw) &&
        this.orderCols.length > 0 &&
        (!pv || this.orderCols.some((c) => !(c in raw!) || !Object.is(pv[c], raw![c]))))
    );
  }

  private applyChanges(changes: readonly any[]): void {
    if (this.disposed || this.awaitingParamFrame || changes.length === 0) return;
    if (this.hasBufferedCap()) {
      let forceOrderDirty = false;
      for (const change of changes) {
        if (change.type === "delete") {
          this.unlinkKey(String(change.key), change.previousValue);
          forceOrderDirty = true;
        } else if (!forceOrderDirty && this.isOrderChange(change.value, change.previousValue)) {
          forceOrderDirty = true;
        }
      }
      this.syncVisibleCap(forceOrderDirty);
      return;
    }
    const deltas: Delta<RowType, unknown>[] = [];
    let orderDirty = false;

    for (const change of changes) {
      const rKey = String(change.key);
      if (change.type === "delete") {
        const key = this.unlinkKey(rKey, change.previousValue);
        const old = this.exposed.get(key);
        if (!old) continue;
        this.exposed.delete(key);
        this.dropNested(key);
        orderDirty = true;
        deltas.push({ path: [key], value: old, weight: -1, clock: clock(this.lastWatermarkValue, 0) });
        continue;
      }

      const raw = change.value as AnyRow | undefined;
      if (!raw) continue;
      const { key, rootKey } = this.exposedKey(rKey, raw);
      this.rKey2Key.set(rKey, key);
      this.key2RKey.set(key, rKey);
      if (key !== rootKey) this.key2Root.set(key, rootKey);

      const entry = this.buildEntry(key, raw, rootKey);
      const prev = this.exposed.get(key);
      if (prev === undefined || (!orderDirty && this.isOrderChange(raw, change.previousValue))) {
        orderDirty = true;
      }

      if (prev && entryEqual(prev, entry)) continue;
      this.exposed.set(key, entry);
      deltas.push({ path: [key], value: entry, weight: 1, clock: clock(this.lastWatermarkValue, 0) });
    }

    if (orderDirty) this.orderVer++;
    this.emitDeltas(deltas, true);
  }

  private emitDeltas(deltas: readonly Delta<RowType, unknown>[], alwaysNotify = false): void {
    if (deltas.length > 0) {
      for (const listener of [...this.listeners]) listener(deltas);
      this.notifyLive();
    } else if (alwaysNotify) {
      this.notifyLive();
    }
  }

  private refreshKeys(keys: Iterable<string>): void {
    if (this.disposed || this.awaitingParamFrame) return;
    const targets = new Set<string>(keys);
    if (this.key2Root.size > 0) {
      for (const [expKey, rk] of this.key2Root) {
        if (targets.has(rk)) targets.add(expKey);
      }
    }
    const deltas: Delta<RowType, unknown>[] = [];
    for (const key of targets) {
      if (this.hasBufferedCap() && !this.exposed.has(key)) continue;
      const rKey = this.key2RKey.get(key) ?? key;
      const raw = (this.result.get(rKey) ?? this.result.get(key)) as AnyRow | undefined;
      if (!raw) continue;
      const rootKey = this.key2Root.get(key) ?? key;
      const entry = this.buildEntry(key, raw, rootKey);
      const prev = this.exposed.get(key);
      if (prev && entryEqual(prev, entry)) continue;
      if (prev === undefined) this.orderVer++;
      this.exposed.set(key, entry);
      deltas.push({ path: [key], value: entry, weight: 1, clock: clock(this.lastWatermarkValue, 0) });
    }
    this.emitDeltas(deltas);
  }

  private clearWaiting(): void {
    const deltas: Delta<RowType, unknown>[] = [];
    for (const [key, prev] of this.exposed) {
      if (AsyncResult.isSuccess(prev) && prev.waiting && !this.isRootPending(key)) {
        const next = AsyncResult.success(prev.value, { waiting: false }) as Entry<RowType, unknown>;
        this.exposed.set(key, next);
        deltas.push({ path: [key], value: next, weight: 1, clock: clock(this.lastWatermarkValue, 0) });
      }
    }
    this.emitDeltas(deltas);
  }

  private notifyLive(): void {
    const nextCount = this.exposed.size;
    if (nextCount !== this.lastCountValue) {
      this.lastCountValue = nextCount;
      for (const listener of [...this.countListeners]) listener(nextCount);
    }
    const nextOne = this.firstEntry();
    const sameOne =
      nextOne === this.lastOneEntry ||
      (nextOne !== undefined &&
        this.lastOneEntry !== undefined &&
        entryEqual(nextOne, this.lastOneEntry));
    if (!sameOne) {
      this.lastOneEntry = nextOne;
      for (const listener of [...this.oneListeners]) listener(nextOne);
    }
  }

  // ---- params & FR-6 waiting ----------------------------------------------

  computeParams(): Params {
    return this.client.computeParamsFor(this.view);
  }

  params(): Params {
    return this.currentParams;
  }

  private markWaiting(): void {
    this.waitingKeys ??= this.orderedKeys();
    this.paramWaiting = true;
    this.awaitingParamFrame = true;
    const deltas: Delta<RowType, unknown>[] = [];
    for (const [key, entry] of this.exposed) {
      if (AsyncResult.isSuccess(entry) && !entry.waiting) {
        const next = AsyncResult.success(entry.value, { waiting: true }) as Entry<RowType, unknown>;
        this.exposed.set(key, next);
        deltas.push({ path: [key], value: next, weight: 1, clock: clock(this.lastWatermarkValue, 0) });
      }
    }
    this.emitDeltas(deltas);
  }

  private sendParams(next: Params): void {
    this.currentParams = next;
    this.paramEpoch += 1;
    this.releasePaginationHold?.();
    this.releasePaginationHold = undefined;
    this.prefetchedLimit = undefined;
    this.confirmedLimit = undefined;
    this.requestedLimit = this.currentLimit;
    this.setExpanding(false);
    this.inFlightPrefetchRequest = false;
    this.serverHasMore = false;
    if (this.client.hasForegroundLease(this.cutId)) {
      this.releaseParamHold?.();
      this.releaseParamHold = this.client.acquireForegroundHold("foreground-subscribe", "user-visible");
    }
    this.client.emitEvent({
      type: "cut:params",
      cutId: this.cutId,
      view: this.view.name,
      params: next,
    });
    sendSafe(this.client.transport, {
      type: "updateParams",
      cutId: this.cutId,
      params: next,
      paramEpoch: this.paramEpoch,
      ...(this.currentLimit !== undefined ? { limit: this.currentLimit } : {}),
    } as any);
  }

  private buildPrivateParamRow(
    tableName: string,
    key: string,
    keyColumn: string,
    initial: AnyRow,
    params: Params,
  ): AnyRow {
    const row: AnyRow = { ...initial, [keyColumn]: key };
    for (const spec of this.plan.params) {
      if (spec.table !== tableName) continue;
      const vals = params[spec.key];
      if (vals && vals.length > 0) row[spec.column] = vals[0];
    }
    return row;
  }

  private syncPrivateParams(params: Params): void {
    const pm = this.privateParamsMirror;
    if (pm) {
      pm.manual.apply([
        { type: "update", key: pm.key, value: this.buildPrivateParamRow(pm.tableName, pm.key, pm.keyColumn, pm.initial, params) },
      ]);
    }
  }

  applyLocalParams(): void {
    if (this.disposed || !this.remote) return;
    if (this.privateParamsMirror && !this.followLocalTables) return;
    const next = this.computeParams();
    if (canonicalParams(next) === canonicalParams(this.currentParams)) return;
    this.syncPrivateParams(next);
    this.markWaiting();
    this.sendParams(next);
  }

  updateParams(params: Params): void {
    if (this.disposed || !this.remote) return;
    this.syncPrivateParams(params);
    this.markWaiting();
    this.sendParams(params);
  }

  // ---- frames --------------------------------------------------------------

  handleFrame(frame: DeltaFrame): void {
    if (this.disposed) return;
    const frameEpoch = frame.paramEpoch ?? 0;
    const isEarlierEpoch = frameEpoch < this.paramEpoch;
    if (isEarlierEpoch && (this.awaitingFreshSnapshot || !this.awaitingParamFrame)) return;
    this.lastWatermarkValue = frame.watermark;
    this.client.noteWatermark(frame.watermark);
    this.client.emitEvent({
      type: "cut:frame",
      cutId: this.cutId,
      view: this.view.name,
      watermark: frame.watermark,
      deltaCount: frame.deltas.length,
    });
    const settledParam = this.awaitingParamFrame && !isEarlierEpoch;
    if (settledParam) {
      this.awaitingParamFrame = false;
      this.paramWaiting = false;
      this.waitingKeys = this.cachedOrderedKeys = undefined;
    }

    const rootOps = new Map<string, FrameOp>();
    const sideOps = new Map<string, Map<string, FrameOp>>();
    const includeOps = new Map<string, Map<string, FrameOp>>();
    const includeParentWeights = new Map<string, Map<string, Map<string, number>>>();

    for (const delta of frame.deltas) {
      if (delta.ackClientSeq !== undefined) continue;
      const path = delta.path;
      if (path.length === 1) {
        recordFrameOp(rootOps, path[0]!, delta);
      } else if (path.length === 3 && path[0] === "__tables") {
        let byKey = sideOps.get(path[1]!);
        if (!byKey) sideOps.set(path[1]!, (byKey = new Map()));
        recordFrameOp(byKey, path[2]!, delta);
      } else if (path.length === 3) {
        const [parentKey, field, childKey] = path as [string, string, string];
        let byKey = includeOps.get(field);
        if (!byKey) includeOps.set(field, (byKey = new Map()));
        recordFrameOp(byKey, childKey, delta);
        let weightsByChild = includeParentWeights.get(field);
        if (!weightsByChild) includeParentWeights.set(field, (weightsByChild = new Map()));
        let weightsByParent = weightsByChild.get(childKey);
        if (!weightsByParent) weightsByChild.set(childKey, (weightsByParent = new Map()));
        weightsByParent.set(parentKey, (weightsByParent.get(parentKey) ?? 0) + delta.weight);
      }
    }

    for (const [field, weightsByChild] of includeParentWeights) {
      let refsByChild = this.includeRefs.get(field);
      if (!refsByChild) this.includeRefs.set(field, (refsByChild = new Map()));
      const byKey = includeOps.get(field)!;
      for (const [childKey, weightsByParent] of weightsByChild) {
        let parents = refsByChild.get(childKey);
        for (const [parentKey, netWeight] of weightsByParent) {
          if (netWeight > 0) {
            if (!parents) refsByChild.set(childKey, (parents = new Set()));
            parents.add(parentKey);
          } else if (netWeight < 0) {
            parents?.delete(parentKey);
          }
        }
        const op = byKey.get(childKey)!;
        if (parents && parents.size > 0) {
          if (op.weight < 0) op.weight = 0;
          op.retract = undefined;
        } else {
          refsByChild.delete(childKey);
          if (op.retract !== undefined) {
            op.weight = -1;
            op.insert = undefined;
          }
        }
      }
    }

    const shouldReconcile = this.needsInitialReconcile && !isEarlierEpoch;
    if (shouldReconcile) {
      this.needsInitialReconcile = false;
    }

    this.applyingFrame = true;
    try {
      applyMirrorOps(this.rootMirror, rootOps);
      for (const [alias, ops] of sideOps) applyMirrorOps(this.aliasSideMirror.get(alias), ops);
      for (const [field, ops] of includeOps) applyMirrorOps(this.fieldInclude.get(field)?.mirror, ops);
      if (shouldReconcile) {
        const presentByMirror = new Map<ManualCollection, Set<string>>();
        const recordPresent = (mirror: ManualCollection | undefined, ops: Map<string, FrameOp>) => {
          if (!mirror) return;
          let set = presentByMirror.get(mirror);
          if (!set) presentByMirror.set(mirror, (set = new Set()));
          for (const [key, op] of ops) {
            if (op.weight >= 0 && op.insert !== undefined) set.add(key);
          }
        };
        recordPresent(this.rootMirror, rootOps);
        for (const [alias, ops] of sideOps) recordPresent(this.aliasSideMirror.get(alias), ops);
        for (const [field, ops] of includeOps) recordPresent(this.fieldInclude.get(field)?.mirror, ops);
        for (const mirror of this.allMirrors()) {
          const present = presentByMirror.get(mirror);
          const removals: Array<{ readonly type: "delete"; readonly key: string }> = [];
          for (const row of mirror.collection.toArray as AnyRow[]) {
            if (row.$hasPendingWrites === true) continue;
            const key = String(mirror.meta.getKey(row));
            if (!present || !present.has(key)) {
              removals.push({ type: "delete", key });
            }
          }
          if (removals.length > 0) mirror.apply(removals);
        }
      }
    } finally {
      this.applyingFrame = false;
    }

    if (!this.awaitingParamFrame) {
      if (this.bufChanges.length > 0) {
        this.applyChanges(this.bufChanges.splice(0));
      }
      if (this.currentLimit !== undefined && this.exposed.size < Math.min(this.currentLimit, this.result.size)) {
        this.syncVisibleCap();
      }
      if (settledParam) this.clearWaiting();
      if (this.refreshSet.size > 0) {
        const keys = [...this.refreshSet];
        this.refreshSet.clear();
        this.refreshKeys(keys);
      }
    }

    if (!isEarlierEpoch) {
      this.awaitingFreshSnapshot = false;
      this.hasConfirmedFrame = true;
      if (settledParam) {
        this.releaseParamHold?.();
        this.releaseParamHold = undefined;
      }
      if (frame.windowReady) {
        const wr = frame.windowReady;
        this.confirmedLimit = wr.appliedLimit;
        this.serverHasMore = wr.hasMore;
        this.setHasMore(this.computeEffectiveHasMore());
        const done = wr.exhausted === true || wr.hasMore === false;
        const reached = (lim: number | undefined) =>
          done || (lim === undefined ? !this.inFlightWindowRequest : wr.appliedLimit >= lim);
        if (reached(this.currentLimit)) {
          this.setExpanding(false);
          this.clearHolds(false);
        }
        if (reached(this.requestedLimit)) {
          this.inFlightPrefetchRequest = false;
        }
      } else {
        if (frame.hasMore !== undefined) {
          this.serverHasMore = frame.hasMore;
        } else if (this.currentLimit !== undefined) {
          this.serverHasMore = this.rootMirror.collection.size > (this.prefetchedLimit ?? this.currentLimit);
        }
        this.setHasMore(this.computeEffectiveHasMore());
        const unsupported = this.client.isScheduledWindowsUnsupported();
        if (!this.inFlightWindowRequest || unsupported) {
          this.setExpanding(false);
          if (unsupported) {
            this.inFlightPrefetchRequest = false;
            this.confirmedLimit = this.requestedLimit ?? this.currentLimit;
          } else if (!this.inFlightPrefetchRequest) {
            this.confirmedLimit = this.requestedLimit ?? this.currentLimit;
          }
          this.clearHolds(false);
        }
      }
      const targetRows = this.currentLimit ?? this.plan.server.limit?.count;
      const isPartialEmptyPrefix =
        this.exposed.size === 0 &&
        this.hasMoreValue &&
        targetRows !== undefined &&
        this.confirmedLimit !== undefined &&
        this.confirmedLimit < targetRows;
      if (!isPartialEmptyPrefix) {
        this.setLoading(false);
      }
    }
  }

  private notifyBool(set: ReadonlySet<(v: boolean) => void>, next: boolean): void {
    for (const l of [...set]) {
      try {
        l(next);
      } catch {
        /* ignore */
      }
    }
  }

  private setLoading(next: boolean): void {
    if (this.loadingValue === next) return;
    this.loadingValue = next;
    this.notifyBool(this.loadingListeners, next);
  }

  private setHasMore(next: boolean): void {
    if (this.hasMoreValue === next) return;
    this.hasMoreValue = next;
    this.notifyBool(this.hasMoreListeners, next);
  }

  private setExpanding(next: boolean): void {
    if (this.inFlightWindowRequest === next) return;
    this.inFlightWindowRequest = next;
    this.notifyBool(this.expandingListeners, next);
  }

  private clearHolds(all = true): void {
    this.releaseSubscribeHold?.();
    this.releaseSubscribeHold = undefined;
    this.releasePaginationHold?.();
    this.releasePaginationHold = undefined;
    if (all) {
      this.releaseParamHold?.();
      this.releaseParamHold = undefined;
    }
  }

  onOffline(): void {
    this.releasePaginationHold?.();
    this.releasePaginationHold = undefined;
    this.setExpanding(false);
    this.inFlightPrefetchRequest = false;
  }

  // ---- rejections ---------------------------------------------------------

  clearRejection(key: string): void {
    if (this.rejections.delete(key) && !this.applyingFrame) {
      this.refreshKeys([key]);
    }
  }

  markRejected(key: string, cause: Cause.Cause<unknown>): void {
    this.rejections.set(key, cause);
    if (!this.applyingFrame && !this.isRootPending(key)) {
      this.refreshKeys([key]);
    }
  }

  // ---- confirmation snapshot ---------------------------------------------

  allMirrors(): ManualCollection[] {
    return this.remote ? [this.rootMirror, ...this.sideMirrors.values(), ...this.includeMirrors.values()] : [];
  }

  snapshotConfirmedTables(): Record<string, ReadonlyArray<AnyRow>> {
    if (this.disposed) return {};
    const out: Record<string, Array<AnyRow>> = {};
    for (const mirror of this.allMirrors()) {
      const list = (out[mirror.meta.name] ??= []);
      const coll = mirror.collection as any;
      let rows: Iterable<any> | undefined;
      try {
        rows = typeof coll.base?.values === "function" ? coll.base.values() : undefined;
      } catch {
        rows = undefined;
      }
      for (const row of rows ?? (coll.toArray as AnyRow[])) list.push(cleanRow(row as AnyRow));
    }
    return out;
  }

  seedFromHydration(
    tables: ReadonlyMap<string, ReadonlyArray<AnyRow>>,
    options?: { readonly hasMore?: boolean },
  ): void {
    if (this.disposed || this.awaitingParamFrame) return;
    let populated = false;
    for (const mirror of this.allMirrors()) {
      const rows = tables.get(mirror.meta.name);
      if (!rows) continue;
      populated = true;
      const nextKeys = new Set(rows.map((row) => String(mirror.meta.getKey(row))));
      const changes: Array<
        | { readonly type: "insert" | "update"; readonly key: string; readonly value: AnyRow }
        | { readonly type: "delete"; readonly key: string }
      > = [];
      for (const row of mirror.collection.toArray as AnyRow[]) {
        const key = String(mirror.meta.getKey(row));
        if (!nextKeys.has(key)) changes.push({ type: "delete", key });
      }
      for (const row of rows) {
        const key = String(mirror.meta.getKey(row));
        changes.push({ type: mirror.collection.has(key) ? "update" : "insert", key, value: cleanRow(row) });
      }
      if (changes.length) mirror.apply(changes);
    }
    if (populated && !this.hasConfirmedFrame) {
      this.needsInitialReconcile = true;
    }
    if (this.currentLimit !== undefined && this.result.size > this.currentLimit) {
      this.syncVisibleCap();
    }
    if (options?.hasMore !== undefined) {
      this.serverHasMore = options.hasMore;
      this.setHasMore(this.computeEffectiveHasMore());
    }
    if (tables.has(this.rootMeta.name)) {
      this.setLoading(false);
    }
  }

  private sendLimit(limit: number, priority: Priority = "user-visible", requestId = ++this.windowRequestSeq): void {
    sendSafe(this.client.transport, {
      type: "setLimit",
      cutId: this.cutId,
      limit,
      paramEpoch: this.paramEpoch,
      requestId,
      priority,
    });
  }

  prefetchMore(delta: number): void {
    if (this.disposed || !this.remote || !this.client.isOnline || !Number.isFinite(delta) || delta <= 0) return;
    const base = this.currentLimit ?? this.exposed.size;
    const target = base + Math.floor(delta);
    const alreadyRequested = this.prefetchedLimit ?? this.currentLimit ?? 0;
    if (target <= alreadyRequested) return;
    if (
      !this.awaitingParamFrame &&
      !this.serverHasMore &&
      this.hasConfirmedFrame &&
      this.confirmedLimit !== undefined &&
      this.confirmedLimit >= alreadyRequested
    ) {
      return;
    }
    this.prefetchedLimit = target;
    this.requestedLimit = Math.max(this.requestedLimit ?? 0, target);
    this.inFlightPrefetchRequest = true;
    this.sendLimit(target);
  }

  loadMore(delta: number): void {
    if (this.disposed || !this.remote || !Number.isFinite(delta) || delta <= 0) return;
    const base = this.currentLimit ?? this.exposed.size;
    const nextLimit = base + Math.floor(delta);
    this.currentLimit = nextLimit;

    // Reveal any buffered rows synchronously whenever currentLimit increases.
    this.syncVisibleCap();
    if (this.prefetchedLimit !== undefined && this.currentLimit >= this.prefetchedLimit) {
      this.prefetchedLimit = undefined;
    }

    // If `prefetchMore()` already confirmed `nextLimit` (or exhausted the server), zero wire round-trip needed!
    const alreadyConfirmed =
      !this.awaitingParamFrame &&
      ((this.confirmedLimit !== undefined && this.confirmedLimit >= nextLimit) ||
        (!this.serverHasMore && !this.inFlightPrefetchRequest && this.hasConfirmedFrame));
    if (alreadyConfirmed) {
      this.setHasMore(this.computeEffectiveHasMore());
      return;
    }

    const beginExpand = () => {
      if (!this.client.isOnline) return this.setExpanding(false);
      this.setExpanding(true);
      if (this.client.hasForegroundLease(this.cutId)) {
        this.releasePaginationHold?.();
        this.releasePaginationHold = this.client.acquireForegroundHold("pagination", "user-visible");
      }
    };

    // If an in-flight `prefetchMore()` already requested >= `nextLimit`, promote it to foreground
    // without restarting a duplicate server request (preserves all hover lead time!).
    if (this.inFlightPrefetchRequest && (this.requestedLimit ?? 0) >= nextLimit) {
      if (this.client.isOnline) beginExpand();
      return;
    }

    this.requestedLimit = Math.max(this.requestedLimit ?? 0, nextLimit);
    beginExpand();
    this.sendLimit(nextLimit);
  }

  windowLimit(): number | undefined {
    return this.currentLimit;
  }

  getParamEpoch(): number {
    return this.paramEpoch;
  }

  confirmedRowCount(): number {
    if (this.disposed) return 0;
    return this.remote && !this.plan.serverAggregate
      ? this.rootMirror.collection.size
      : this.exposed.size;
  }

  requestWindowLimit(limit: number, requestId: number, priority: Priority): void {
    if (this.disposed || !this.remote) return;
    this.currentLimit = limit > 0 ? limit : undefined;
    this.requestedLimit = limit > 0 ? limit : undefined;
    this.setExpanding(true);
    this.sendLimit(limit, priority, requestId);
  }

  sendPriority(priority: Priority): void {
    if (this.disposed || !this.remote) return;
    sendSafe(this.client.transport, {
      type: "setPriority",
      cutId: this.cutId,
      paramEpoch: this.paramEpoch,
      priority,
    });
  }

  promoteToForeground(options: {
    readonly declaredLimit?: number;
    readonly confirmedLimit?: number;
    readonly requestedLimit?: number;
    readonly exhausted?: boolean;
    readonly followLocalTables: boolean;
    readonly reactiveParams?: ReactiveParamInput;
  }): void {
    if (this.disposed) return;
    this.followLocalTables = options.followLocalTables;
    if (options.confirmedLimit !== undefined) {
      this.confirmedLimit = options.confirmedLimit;
    }
    if (this.remote) {
      this.sendPriority("user-visible");
      const supportsWindowed = !this.client.isScheduledWindowsUnsupported();
      let needSubscribeHold = !this.hasConfirmedFrame;

      if (options.declaredLimit !== undefined) {
        const alreadyRequested =
          options.requestedLimit ?? this.requestedLimit ?? this.confirmedLimit ?? 0;
        const effectiveWindow = options.exhausted
          ? (this.currentLimit ?? 0)
          : alreadyRequested;
        if (effectiveWindow < options.declaredLimit) {
          this.currentLimit = options.declaredLimit;
          this.requestedLimit = options.declaredLimit;
          if (!options.exhausted) {
            if (supportsWindowed) this.setExpanding(true);
            needSubscribeHold = true;
          }
          this.sendLimit(options.declaredLimit);
        } else if (
          !options.exhausted &&
          (!this.hasConfirmedFrame ||
            (this.confirmedLimit !== undefined && this.confirmedLimit < options.declaredLimit))
        ) {
          this.currentLimit = options.declaredLimit;
          this.requestedLimit = options.declaredLimit;
          if (this.inFlightWindowRequest && !supportsWindowed) {
            this.setExpanding(false);
          }
          needSubscribeHold = true;
        }
      } else if (this.currentLimit !== undefined) {
        this.currentLimit = undefined;
        this.requestedLimit = undefined;
        if (!options.exhausted) {
          if (supportsWindowed) this.setExpanding(true);
          needSubscribeHold = true;
        }
        this.sendLimit(0);
      }

      if (needSubscribeHold) {
        this.releaseSubscribeHold?.();
        this.releaseSubscribeHold = this.client.acquireForegroundHold(
          "foreground-subscribe",
          "user-visible",
        );
      }
    }
    if (
      options.reactiveParams &&
      Object.values(options.reactiveParams).some((v) => typeof v === "function")
    ) {
      this.attachReactiveParams(options.reactiveParams);
    }
  }

  coverage(): ViewCoverage {
    if (this.sharedPhysical) return this.sharedPhysical.runtime.coverage();
    const confirmedRows = this.confirmedRowCount();
    const targetRows = this.currentLimit ?? this.plan.server.limit?.count;
    if (!this.remote) {
      return {
        confirmedRows,
        ...(targetRows !== undefined ? { targetRows } : {}),
        hasMore: false,
        complete: !this.disposed,
        freshness: "live",
        partial: false,
      };
    }
    const isPartial =
      this.hasConfirmedFrame &&
      this.hasMoreValue &&
      targetRows !== undefined &&
      this.confirmedLimit !== undefined &&
      this.confirmedLimit < targetRows;
    const complete =
      !this.disposed &&
      this.hasConfirmedFrame &&
      !this.awaitingParamFrame &&
      !isPartial &&
      !this.inFlightWindowRequest;
    const freshness: "live" | "warming" | "stale" = !this.client.isOnline
      ? "stale"
      : !this.hasConfirmedFrame ||
          isPartial ||
          this.inFlightWindowRequest ||
          this.awaitingParamFrame
        ? "warming"
        : "live";
    return {
      confirmedRows,
      ...(targetRows !== undefined ? { targetRows } : {}),
      hasMore: this.hasMoreValue,
      complete,
      freshness,
      partial: isPartial,
    };
  }

  getConfirmedMeta(): {
    readonly confirmedLimit?: number;
    readonly requestedLimit?: number;
    readonly hasMore: boolean;
    readonly exhausted: boolean;
  } {
    const effectiveRequestedLimit =
      this.requestedLimit !== undefined && this.currentLimit !== undefined
        ? Math.max(this.requestedLimit, this.currentLimit)
        : (this.requestedLimit ?? this.currentLimit);
    return {
      ...(this.confirmedLimit !== undefined ? { confirmedLimit: this.confirmedLimit } : {}),
      ...(effectiveRequestedLimit !== undefined
        ? { requestedLimit: effectiveRequestedLimit }
        : {}),
      hasMore: this.hasMoreValue,
      exhausted: !this.hasMoreValue && this.hasConfirmedFrame,
    };
  }

  resetForSession(): void {
    if (this.disposed || !this.remote) return;
    this.clearHolds();
    this.awaitingParamFrame = false;
    this.paramWaiting = false;
    this.waitingKeys = this.cachedOrderedKeys = undefined;
    this.needsInitialReconcile = false;
    this.includeRefs.clear();
    this.setExpanding(false);
    this.inFlightPrefetchRequest = false;
    this.prefetchedLimit = undefined;
    this.currentLimit = this.plan.server.limit?.count;
    this.hasConfirmedFrame = false;
    this.confirmedLimit = undefined;
    this.requestedLimit = this.currentLimit;
    this.serverHasMore = false;
    this.setHasMore(false);
    this.applyingFrame = true;
    try {
      for (const mirror of this.allMirrors()) {
        const removals: Array<{ readonly type: "delete"; readonly key: string }> = [];
        for (const row of mirror.collection.toArray as AnyRow[]) {
          removals.push({ type: "delete", key: String(mirror.meta.getKey(row)) });
        }
        if (removals.length > 0) mirror.apply(removals);
      }
    } finally {
      this.applyingFrame = false;
    }
    this.rejections.clear();
    this.pendingKeys.clear();
    this.refreshSet.clear();
    if (this.bufChanges.length > 0) {
      this.applyChanges(this.bufChanges.splice(0));
    }
    this.setLoading(true);
    this.resubscribe();
  }

  resubscribe(): void {
    if (this.disposed || !this.remote) return;
    this.clearHolds();
    this.prefetchedLimit = undefined;
    this.inFlightPrefetchRequest = false;
    this.setExpanding(false);
    this.confirmedLimit = undefined;
    this.requestedLimit = this.currentLimit;
    this.hasConfirmedFrame = false;
    this.serverHasMore = false;
    this.paramEpoch += 1;
    this.awaitingParamFrame = true;
    this.awaitingFreshSnapshot = true;
    this.needsInitialReconcile = true;
    this.includeRefs.clear();
    if (this.client.hasForegroundLease(this.cutId)) {
      this.releaseSubscribeHold = this.client.acquireForegroundHold(
        "foreground-subscribe",
        "user-visible",
      );
    }
    const planFingerprint = this.bypassCompiledPlan
      ? undefined
      : this.client.compiledPlanFingerprintFor(this.view.name);
    sendSafe(this.client.transport, {
      type: "subscribe",
      cutId: this.cutId,
      view: this.view.name,
      params: this.currentParams,
      paramEpoch: this.paramEpoch,
      ...(planFingerprint ? { planFingerprint } : {}),
    });
    if (this.currentLimit !== undefined && this.currentLimit !== this.plan.server.limit?.count) {
      if (!this.client.isScheduledWindowsUnsupported()) {
        this.setExpanding(true);
      }
      this.sendLimit(this.currentLimit);
    }
  }

  sampleRows(limit = 25): ReadonlyArray<unknown> {
    if (this.disposed) return [];
    const out: unknown[] = [];
    const keys = this.orderedKeys();
    const max = Math.min(keys.length, limit);
    for (let i = 0; i < max; i++) {
      const key = keys[i]!;
      const entry = this.exposed.get(key);
      if (!entry || !AsyncResult.isSuccess(entry)) continue;
      const val = entry.value;
      const byField = this.nested.get(key);
      if (val && typeof val === "object" && !Array.isArray(val) && byField && byField.size > 0) {
        const copy: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          const ns = byField.get(k);
          copy[k] = ns ? `[${ns.arrangementSize} nested]` : v;
        }
        out.push(copy);
      } else {
        out.push(val);
      }
    }
    return out;
  }

  stats(): MountStats {
    let nestedEntries = 0;
    if (!this.disposed) {
      for (const byField of this.nested.values()) {
        for (const stream of byField.values()) nestedEntries += stream.arrangementSize;
      }
    }
    return {
      active: !this.disposed,
      entries: this.disposed ? 0 : this.exposed.size,
      visible: this.disposed ? 0 : this.exposed.size,
      nestedStreams: this.disposed ? 0 : this.nestedCount,
      nestedEntries,
      mirrorRows: this.disposed ? 0 : ((this.rootMirror.collection as any).size ?? this.rootMirror.collection.toArray.length),
      resultRows: this.disposed ? 0 : ((this.result as any).size ?? this.result.toArray.length),
      fullScans: 0,
    };
  }

  private attachComposableViewSource(source: ComposableViewSource, alias: string): {
    readonly manual: ManualCollection;
    readonly unsub: () => void;
    readonly ownedMount?: MountedView<any>;
  } {
    const reuse = this.client.activeMountsByViewName();
    let parent: MountedView<any>;
    let ownedMount: MountedView<any> | undefined;
    if (isDerivedView(source)) {
      const d = mountDerivedView(this.client, source, { reuse, owned: false });
      parent = d;
      ownedMount = d;
    } else {
      const existing = reuse.get(source.name);
      if (existing) {
        parent = existing;
      } else {
        parent = this.client.mount(source);
        ownedMount = parent;
      }
    }
    const meta = getSourceMeta(source, alias);
    const mirrorMeta: TableMeta<any> = {
      ...meta,
      kind: "local",
      getKey: (row: AnyRow) => {
        const direct = meta.getKey(row);
        if (direct !== undefined && direct !== null && String(direct) !== "") return String(direct);
        return String(row.__uivmMirrorKey ?? "");
      },
    };
    const manual = createManualCollection(mirrorMeta, { id: `ivm:${this.cutId}:view:${alias}:${source.name}` });
    const withKey = (k: string, val: AnyRow): AnyRow => {
      const cleaned = clean(val);
      const direct = meta.getKey(cleaned);
      if (direct !== undefined && direct !== null && String(direct) !== "") return cleaned;
      return { ...cleaned, __uivmMirrorKey: k };
    };
    const seedOps: Array<{ readonly type: "insert"; readonly key: string; readonly value: AnyRow }> = [];
    for (const k of parent.rows.keys()) {
      const e = parent.rows.get(k);
      if (e && AsyncResult.isSuccess(e) && e.value && typeof e.value === "object") {
        seedOps.push({ type: "insert", key: k, value: withKey(k, e.value as AnyRow) });
      }
    }
    if (seedOps.length > 0) manual.apply(seedOps);
    const unsub = parent.rows.subscribe((deltas) => {
      if (this.disposed) return;
      const changes: Array<
        | { readonly type: "insert" | "update"; readonly key: string; readonly value: AnyRow }
        | { readonly type: "delete"; readonly key: string }
      > = [];
      for (const d of deltas) {
        const k = d.path[d.path.length - 1];
        if (!k) continue;
        if (d.weight < 0) {
          if (manual.collection.has(k)) changes.push({ type: "delete", key: k });
        } else if (AsyncResult.isSuccess(d.value) && d.value.value && typeof d.value.value === "object") {
          changes.push({
            type: manual.collection.has(k) ? "update" : "insert",
            key: k,
            value: withKey(k, d.value.value as AnyRow),
          });
        }
      }
      if (changes.length > 0) manual.apply(changes);
    });
    const record = { manual, unsub, ...(ownedMount ? { ownedMount } : {}) };
    this.viewMirrors.push(record);
    return record;
  }

  attachReactiveParams(paramInput: ReactiveParamInput): void {
    this.paramObserverStop = watchReactive(
      () => this.client.normalizeViewParams(this.view, paramInput),
      this.currentParams,
      () => this.disposed,
      (next) => {
        this.syncPrivateParams(next);
        this.updateParams(next);
      },
    );
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearHolds();
    if (this.paramObserverStop) {
      try {
        this.paramObserverStop();
      } catch {
        /* ignore */
      }
      this.paramObserverStop = undefined;
    }
    if (this.privateParamsMirror) {
      this.privateParamsMirror.manual.cleanup();
      this.privateParamsMirror = undefined;
    }
    for (const vm of this.viewMirrors.splice(0)) {
      try {
        vm.unsub();
      } catch {
        /* ignore */
      }
      vm.manual.cleanup();
      vm.ownedMount?.dispose();
    }
    if (this.remote) sendSafe(this.client.transport, { type: "unsubscribe", cutId: this.cutId });
    this.client.unregisterMount(this);
    this.client.emitEvent({
      type: "cut:dispose",
      cutId: this.cutId,
      view: this.view.name,
    });
    unsubscribeOf(this.resultSub);
    unsubscribeOf(this.rootSub);
    this.disposeAllNested();
    this.listeners.clear();
    this.oneListeners.clear();
    this.countListeners.clear();
    this.loadingListeners.clear();
    this.hasMoreListeners.clear();
    this.expandingListeners.clear();
    this.exposed.clear();
    this.waitingKeys = this.cachedOrderedKeys = undefined;
    this.rKey2Key.clear();
    this.key2RKey.clear();
    this.key2Root.clear();
    this.pendingKeys.clear();
    this.bufChanges.length = 0;
    this.refreshSet.clear();
    this.rejections.clear();
    if (this.result !== this.rootMirror.collection) {
      try {
        safeCleanupCollection(this.result as any);
      } catch {
        /* ignore */
      }
    }
    if (this.sharedPhysical) {
      const release = this.sharedPhysical.release;
      this.sideMirrors.clear();
      this.includeMirrors.clear();
      this.extraMirrors.clear();
      this.aliasSideMirror.clear();
      this.fieldInclude.clear();
      this.includeRefs.clear();
      release();
    } else {
      this.rootMirror.cleanup();
      for (const mirror of [...this.allMirrors(), ...this.extraMirrors.values()]) mirror.cleanup();
      this.sideMirrors.clear();
      this.includeMirrors.clear();
      this.extraMirrors.clear();
      this.aliasSideMirror.clear();
      this.fieldInclude.clear();
      this.includeRefs.clear();
    }
  }
}

// ---------------------------------------------------------------------------
// Client runtime
// ---------------------------------------------------------------------------

interface PendingAck {
  resolve(value: unknown): void;
  reject(error: unknown): void;
  onReject?: (cause: Cause.Cause<unknown>) => void;
  onSuccess?: (value: unknown) => void;
  table: string;
  key: string;
  op: string;
  epoch: number;
}

interface PreloadEntry {
  runtime: MountRuntime<any>;
  timer: ReturnType<typeof setTimeout>;
  adopted: boolean;
}

interface PhysicalPoolEntry {
  key: string;
  readonly runtime: MountRuntime;
  readonly planFingerprint: string;
  refCount: number;
  fingerprintRejected: boolean;
  readonly subsumedFallbacks: Set<() => void>;
}

interface ManagedMountController {
  park(ttlMs: number, maxParked: number): void;
  dispose(): void;
}

export interface ClientHydrationAccess {
  readonly knownServerTables: ReadonlySet<string>;
  seed(watermark: bigint, tables: Record<string, readonly AnyRow[]>): void;
  snapshot(): { readonly watermark: bigint; readonly tables: Record<string, ReadonlyArray<AnyRow>> };
}

export const clientHydration = new WeakMap<IvmClient, ClientHydrationAccess>();

let clientCounter = 0;

class ClientRuntime implements IvmClient {
  readonly transport: Transport;
  readonly dbClient: DbClient;
  private readonly ownsDbClient: boolean;
  private readonly collectionOverrides = new Map<string, AnyCollection>();
  private readonly sourceOwnership = new Map<string, SourceOwnership>();
  private readonly sourceObjects = new Map<string, AnyTableSource>();
  private readonly observedCollections = new WeakSet<object>();
  readonly views = new Map<string, ViewDef<any, any>>();
  readonly localCollections = new Map<string, Collection<any, any>>();
  readonly localMetas = new Map<string, TableMeta>();
  readonly tableMetas = new Map<string, TableMeta>();
  readonly mounts = new Map<string, MountRuntime>();
  private readonly nativeCollections = new Map<string, Collection<any, string>>();
  private readonly preloads = new Map<string, PreloadEntry>();
  private readonly hydratedTables = new Map<string, ReadonlyArray<AnyRow>>();
  private hydratedWatermark = 0n;
  private lastWatermarkValue = 0n;
  private readonly knownServerTables = new Set<string>();

  private readonly pendingAcks = new Map<number, PendingAck>();
  private readonly pendingVersionChain = new Map<
    string,
    { readonly expectedVersion: number; readonly lastClientSeq: number }
  >();
  private readonly pendingActions = new Map<
    number,
    {
      readonly action: string;
      readonly epoch: number;
      readonly resolve: (value: any) => void;
      readonly reject: (error: unknown) => void;
    }
  >();
  private readonly persistenceHandles = new Map<string, LocalPersistenceHandle>();
  private readonly singletonHandles = new Map<string, SingletonHandle<any>>();
  private ownSubmissionTracker?: SubmissionTracker;
  private readonly localSingletonInitials = new Map<string, { readonly key: string; readonly keyColumn: string; readonly initial: AnyRow }>();
  private readonly externalLocalNames = new Set<string>();
  private readonly localInsertionOrder = new Map<string, Set<string>>();
  private readonly localTtlTimers = new Map<string, Map<string, ReturnType<typeof setTimeout>>>();
  private readonly presenceRooms = new Map<
    string,
    {
      readonly peers: Map<string, Record<string, unknown>>;
      readonly listeners: Set<(peers: ReadonlyMap<string, Record<string, unknown>>) => void>;
      ownData: Record<string, unknown>;
      joined: boolean;
    }
  >();
  private clientSeq = 0;
  private cutCounter = 0;
  private sessionEpoch = 0;
  private readonly clientInstanceId: string;
  private readonly cutIdPrefix: string;
  private readonly eventListeners = new Set<(event: ClientDevEvent) => void>();
  private readonly statusListeners = new Set<(status: ClientStatus) => void>();
  private readonly localStreams = new Map<string, CollectionLiveStream>();
  private readonly disposeHooks: Array<() => void> = [];
  private readonly compiledPlans?: CompiledPlanBundle;
  private readonly mergedByLogicalView?: Map<string, MergedCutPlan>;
  private readonly rejectedCompiledViews = new Set<string>();
  private readonly physicalCutPool = new Map<string, PhysicalPoolEntry>();
  private readonly managedHandles = new WeakMap<MountedView<any>, ManagedMountController>();
  private readonly activeManagedControllers = new Set<ManagedMountController>();
  private readonly mergedAdapters = new Set<MountRuntime>();
  private readonly scheduler: PreloadScheduler;
  private readonly foregroundCuts = new Set<string>();
  private readonly activeMutationHolds = new Map<number, () => void>();
  private readonly activeActionHolds = new Map<number, () => void>();
  private readonly transportUnsub: () => void;
  private localUnsubs: Array<() => void> = [];
  private disposed = false;
  private cleanupPromise: Promise<void> | undefined;
  private transportOnline = true;
  private transportQueued = 0;
  activeBatchPromise: Promise<unknown> | undefined;
  readonly tx: ClientTx;
  readonly status: LiveValue<ClientStatus>;

  constructor(config: ClientConfig) {
    this.transport = config.transport;
    this.ownsDbClient = !config.dbClient;
    this.dbClient = config.dbClient ?? new DbClient();
    if (config.onEvent) this.eventListeners.add(config.onEvent);
    const clientId = ++clientCounter;
    this.clientInstanceId = `c${clientId}-${Math.random().toString(36).slice(2, 7)}`;
    this.cutIdPrefix = config.cutIdPrefix ?? `cut:${this.clientInstanceId}`;

    if (config.collections) {
      for (const [key, coll] of Object.entries(config.collections)) {
        if (!isCollection(coll)) {
          throw new TypeError(
            `createClient: collections["${key}"] must be a live TanStack DB Collection instance.`,
          );
        }
        this.collectionOverrides.set(key, coll);
      }
    }

    const viewList = !config.views
      ? []
      : Array.isArray(config.views)
        ? config.views
        : Object.values(config.views);
    for (const v of viewList) {
      this.views.set(v.name, v);
      this.registerViewTables(v);
    }

    if (
      config.compiledPlans &&
      config.compiledPlans.protocolVersion === 1 &&
      typeof config.compiledPlans.bundleFingerprint === "string" &&
      config.compiledPlans.bundleFingerprint.length > 0 &&
      config.compiledPlans.views &&
      typeof config.compiledPlans.views === "object"
    ) {
      this.compiledPlans = config.compiledPlans;
      if (config.compiledPlans.mergedCuts && config.compiledPlans.mergedCuts.length > 0) {
        const map = new Map<string, MergedCutPlan>();
        for (const mc of config.compiledPlans.mergedCuts) {
          map.set(mc.physicalCutName, mc);
          for (const sub of mc.subsumedViews) map.set(sub, mc);
        }
        this.mergedByLogicalView = map;
      }
    }

    for (const [name, collection] of Object.entries(config.nativeCollections ?? {})) {
      this.nativeCollections.set(name, collection);
    }

    const declaredSources: Array<readonly [string, AnyTableSource]> = [];
    const localSources = new Map<string, { readonly source: AnyTableSource; readonly alias?: string }>();
    const aliasesBySourceId = new Map<string, Set<string>>();
    const singletonSeeds = new Map<string, AnyRow>();
    const registerLocalSource = (tableDef: AnyTableSource, alias?: string) => {
      if (isComposableViewSource(tableDef)) return;
      const meta = getSourceMeta(tableDef, alias);
      if (meta.kind !== "local") return;
      declaredSources.push([alias ?? meta.name, tableDef]);
      if (alias) {
        let set = aliasesBySourceId.get(meta.name);
        if (!set) aliasesBySourceId.set(meta.name, (set = new Set()));
        set.add(alias);
      }
      if (!localSources.has(meta.name)) {
        localSources.set(meta.name, { source: tableDef, alias });
      }
      if (isLocalSingleton(tableDef)) {
        const s = getSingletonMeta(tableDef);
        this.localSingletonInitials.set(meta.name, {
          key: s.key,
          keyColumn: meta.keyColumn,
          initial: { ...s.initial },
        });
        singletonSeeds.set(meta.name, { ...s.initial, [meta.keyColumn]: s.key });
      }
    };
    for (const v of this.views.values()) {
      for (const [alias, tableDef] of Object.entries(v.tables) as Array<[string, AnyTableSource]>) {
        registerLocalSource(tableDef, alias);
      }
    }
    for (const tableDef of config.localTables ?? []) {
      registerLocalSource(tableDef);
    }
    assertNoDuplicateSourceIds(declaredSources, "createClient", { allowSharedUivmTables: true });
    // Normalize alias-keyed collection overrides to canonical sourceId upfront so view order never matters.
    if (this.collectionOverrides.size > 0) {
      for (const [sourceId, aliases] of aliasesBySourceId) {
        let resolved: AnyCollection | undefined = this.collectionOverrides.get(sourceId);
        for (const alias of aliases) {
          const byAlias = this.collectionOverrides.get(alias);
          if (!byAlias) continue;
          if (resolved && resolved !== byAlias) {
            throw new Error(
              `Conflicting collection overrides for "${sourceId}" (alias "${alias}").`,
            );
          }
          resolved = byAlias;
        }
        if (resolved) this.collectionOverrides.set(sourceId, resolved);
      }
    }
    for (const [name, entry] of localSources) {
      const singletonSeed = singletonSeeds.get(name);
      this.resolveAndRegisterLocal(
        entry.source,
        entry.alias,
        config.localData?.[name] ?? (singletonSeed ? [singletonSeed] : []),
        `ivm:local:${clientId}`,
      );
    }

    const obs = config.transport as Transport & {
      status?: string;
      queuedCount?: () => number;
      onStatusChange?: (l: (status: string) => void) => () => void;
      onQueueChange?: (l: (count: number) => void) => () => void;
    };
    this.transportOnline = obs.status !== "reconnecting" && obs.status !== "closed";
    this.transportQueued = typeof obs.queuedCount === "function" ? obs.queuedCount() : 0;
    this.status = createLiveValue<ClientStatus>(
      () => ({
        online: this.transportOnline,
        queuedMutations: this.transportQueued,
        pendingMutations: this.pendingAcks.size + this.pendingActions.size,
        activeCuts: this.mounts.size,
        watermark: this.lastWatermark,
      }),
      (listener) => {
        this.statusListeners.add(listener);
        return () => this.statusListeners.delete(listener);
      },
      undefined,
      true,
    );
    const unsubTStatus = obs.onStatusChange?.((s) => {
      const nextOnline = s !== "reconnecting" && s !== "closed";
      this.transportOnline = nextOnline;
      if (!nextOnline) {
        this.releaseAllPendingNetworkHolds();
      }
      this.scheduler.onOnlineChange(nextOnline);
      this.notifyStatus();
    });
    if (unsubTStatus) this.disposeHooks.push(unsubTStatus);
    const unsubTQueue = obs.onQueueChange?.((q) => {
      this.transportQueued = q;
      this.notifyStatus();
    });
    if (unsubTQueue) this.disposeHooks.push(unsubTQueue);

    this.scheduler = new PreloadScheduler(
      {
        isOnline: () => this.transportOnline,
        createWarmRuntime: (view, params, opts) => {
          const cutId = `${this.cutIdPrefix}:warm:${view.name}:${++this.cutCounter}`;
          const runtime = new MountRuntime(
            this,
            view,
            cutId,
            params,
            true,
            undefined,
            false,
            {
              priority: opts.priority,
              ...(opts.window ? { window: opts.window } : {}),
              isWarmSpeculative: true,
            },
          );
          this.mounts.set(cutId, runtime);
          this.notifyStatus();
          return runtime as SchedulerCutRuntime;
        },
        hasForegroundLease: (cutId) => this.foregroundCuts.has(cutId),
        canonicalKey: (viewName, params) => this.preloadKey(viewName, params),
      },
      config.scheduler,
    );

    this.transportUnsub = this.transport.onMessage((message: ServerMessage) => {
      this.onServerMessage(message);
    });

    this.tx = this.makeTx();

    const access: ClientHydrationAccess = {
      knownServerTables: this.knownServerTables,
      seed: (watermark, tables) => this.seedHydration(watermark, tables),
      snapshot: () => this.snapshotHydration(),
    };
    clientHydration.set(this, access);
    Object.defineProperty(this, "__ivmHydrationAccess", {
      value: access,
      enumerable: false,
    });
    Object.defineProperty(this, "__ivmRegisterPersistence", {
      value: (name: string, handle: LocalPersistenceHandle) => {
        this.persistenceHandles.set(name, handle);
      },
      enumerable: false,
    });
  }

  private registerViewTables(view: ViewDef<any, any>): void {
    for (const [alias, tableDef] of Object.entries(view.tables) as Array<[string, AnyTableSource]>) {
      const meta = getSourceMeta(tableDef, alias);
      this.tableMetas.set(meta.name, meta);
      if (meta.kind === "server") this.knownServerTables.add(meta.name);
    }
    // Plans also know server table names even if a view's tables object is
    // unusually shaped; register those too.
    if (view.plan) {
      if (view.plan.placement === "server") this.knownServerTables.add(view.plan.root);
      if (view.plan.serverAggregate) this.knownServerTables.add(`__agg:${view.name}`);
      for (const s of [...view.plan.server.joins, ...view.plan.server.includes]) {
        if (s.kind === "server") this.knownServerTables.add(s.table);
      }
    }
  }

  tableMeta(view: ViewDef<any, any>, tableName: string): TableMeta | undefined {
    for (const tableDef of Object.values(view.tables) as unknown[]) {
      const meta = getTableMeta(tableDef as Table<any, any, any>);
      if (meta.name === tableName) return meta;
    }
    return this.tableMetas.get(tableName);
  }

  // ---- hydration ----------------------------------------------------------

  getHydratedRows(tableName: string): readonly AnyRow[] | undefined {
    return this.hydratedTables.get(tableName);
  }

  isTableHydrated(tableName: string): boolean {
    return this.hydratedTables.has(tableName);
  }

  expireHydration(): void {
    this.hydratedTables.clear();
  }

  getHydratedWatermark(): bigint {
    return this.hydratedWatermark;
  }

  noteWatermark(watermark: bigint): void {
    if (watermark > this.lastWatermarkValue) {
      this.lastWatermarkValue = watermark;
      this.notifyStatus();
    }
  }

  notifyStatus(): void {
    if (this.disposed || this.statusListeners.size === 0) return;
    const snap: ClientStatus = {
      online: this.transportOnline,
      queuedMutations: this.transportQueued,
      pendingMutations: this.pendingAcks.size,
      activeCuts: this.mounts.size,
      watermark: this.lastWatermark,
    };
    for (const l of [...this.statusListeners]) {
      try {
        l(snap);
      } catch {
        /* ignore observer errors */
      }
    }
  }

  onDispose(fn: () => void): void {
    if (this.disposed) {
      fn();
      return;
    }
    this.disposeHooks.push(fn);
  }

  get lastWatermark(): bigint {
    let max = this.lastWatermarkValue;
    for (const runtime of this.mounts.values()) {
      if (runtime.watermark > max) max = runtime.watermark;
    }
    return max;
  }

  private seedHydration(watermark: bigint, tables: Record<string, readonly AnyRow[]>): void {
    this.hydratedWatermark = watermark;
    this.lastWatermarkValue = watermark;
    for (const [name, rows] of Object.entries(tables)) {
      if (this.knownServerTables.has(name)) this.hydratedTables.set(name, rows.map(clean));
    }
    // If runtimes are already mounted, seed their matching mirrors too.
    for (const runtime of this.mounts.values()) {
      runtime.seedFromHydration(this.hydratedTables);
    }
  }

  private snapshotHydration(): {
    readonly watermark: bigint;
    readonly tables: Record<string, ReadonlyArray<AnyRow>>;
  } {
    const tables: Record<string, Map<string, AnyRow>> = {};
    for (const runtime of this.mounts.values()) {
      if (this.isUnadoptedPreload(runtime)) continue;
      const snap = runtime.snapshotConfirmedTables();
      for (const [name, rows] of Object.entries(snap)) {
        let map = tables[name];
        if (!map) tables[name] = map = new Map();
        const meta = this.tableMetas.get(name);
        for (const row of rows) {
          let key: string;
          try {
            key = meta ? String(meta.getKey(row)) : String((row as AnyRow).id ?? "");
          } catch {
            key = JSON.stringify(row);
          }
          map.set(key, row);
        }
      }
    }
    const out: Record<string, ReadonlyArray<AnyRow>> = {};
    for (const [name, map] of Object.entries(tables)) out[name] = [...map.values()];
    if (Object.keys(out).length === 0) {
      for (const [name, rows] of this.hydratedTables) out[name] = [...rows];
    }
    return { watermark: this.lastWatermark, tables: out };
  }

  // ---- local tables -------------------------------------------------------

  private getLocalOrder(name: string): Set<string> {
    let set = this.localInsertionOrder.get(name);
    if (!set) {
      set = new Set<string>();
      this.localInsertionOrder.set(name, set);
    }
    return set;
  }

  private getLocalTimers(name: string): Map<string, ReturnType<typeof setTimeout>> {
    let map = this.localTtlTimers.get(name);
    if (!map) {
      map = new Map<string, ReturnType<typeof setTimeout>>();
      this.localTtlTimers.set(name, map);
    }
    return map;
  }

  private cancelLocalTimer(name: string, key: string): void {
    const map = this.localTtlTimers.get(name);
    if (!map) return;
    const timer = map.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      map.delete(key);
    }
  }

  private clearLocalTimers(name?: string): void {
    if (name !== undefined) {
      const map = this.localTtlTimers.get(name);
      if (!map) return;
      for (const timer of map.values()) clearTimeout(timer);
      map.clear();
      return;
    }
    for (const map of this.localTtlTimers.values()) {
      for (const timer of map.values()) clearTimeout(timer);
      map.clear();
    }
    this.localTtlTimers.clear();
  }

  private scheduleLocalTtl(meta: TableMeta | undefined, key: string, row: AnyRow): void {
    if (!meta || meta.kind !== "local") return;
    this.cancelLocalTimer(meta.name, key);
    if (this.disposed || meta.ttlMs === undefined) return;
    const rawMs = typeof meta.ttlMs === "function" ? meta.ttlMs(row) : meta.ttlMs;
    if (typeof rawMs !== "number" || !Number.isFinite(rawMs) || rawMs < 0) return;
    const timer = setTimeout(() => {
      const map = this.localTtlTimers.get(meta.name);
      if (map?.get(key) === timer) map.delete(key);
      if (this.disposed) return;
      const coll = this.localCollections.get(meta.name);
      if (!coll || !coll.has(key)) return;
      try {
        this.txDelete(meta.name, key);
      } catch {
        /* ignore */
      }
    }, rawMs);
    (timer as { unref?: () => void }).unref?.();
    this.getLocalTimers(meta.name).set(key, timer);
  }

  private evictLocalMaxRowsBeforeInsert(
    meta: TableMeta,
    coll: Collection<any, string>,
    incomingKey: string,
    incomingRow: AnyRow,
  ): void {
    if (meta.maxRows === undefined || meta.maxRows < 1) return;
    if (coll.has(incomingKey)) return;
    const order = this.getLocalOrder(meta.name);
    if (order.size < meta.maxRows) return;
    // Do not evict existing rows if the incoming row will fail schema validation
    if (meta.schema && !validateTableRow(meta, incomingRow).ok) return;
    while (order.size >= meta.maxRows) {
      const oldestKey = order.values().next().value;
      if (oldestKey === undefined) break;
      order.delete(oldestKey);
      this.cancelLocalTimer(meta.name, oldestKey);
      if (coll.has(oldestKey)) {
        try {
          coll.delete(oldestKey);
        } catch {
          /* ignore */
        }
      }
    }
  }

  private findOverride(sourceId: string, alias?: string): AnyCollection | undefined {
    const byId = this.collectionOverrides.get(sourceId);
    const byAlias = alias && alias !== sourceId ? this.collectionOverrides.get(alias) : undefined;
    if (byId && byAlias && byId !== byAlias) {
      throw new Error(
        `Conflicting collection overrides for "${sourceId}" (alias "${alias}"): different Collection instances were supplied under both alias and source ID.`,
      );
    }
    return byId ?? byAlias;
  }

  private attachLocalObserver(sourceId: string, collection: AnyCollection): void {
    if (this.observedCollections.has(collection as object)) return;
    this.observedCollections.add(collection as object);
    const sub = collection.subscribeChanges((changes: any[]) => {
      if (this.disposed) return;
      for (const ch of changes) {
        const key = encodeStreamKey(ch.key as string | number);
        if (ch.type === "delete") {
          this.localInsertionOrder.get(sourceId)?.delete(key);
          this.cancelLocalTimer(sourceId, key);
        }
      }
      this.onLocalChange(sourceId);
    });
    this.localUnsubs.push(() => unsubscribeOf(sub));
  }

  private ensureStarted(c: AnyCollection): void {
    if ((c as any).status === "idle") (c as any).startSyncImmediate?.();
  }

  private resolveAndRegisterLocal(
    source: AnyTableSource,
    alias?: string,
    seed: readonly AnyRow[] = [],
    idPrefix = "ivm:local:dyn",
  ): AnyCollection {
    const meta = getSourceMeta(source, alias);
    const sourceId = meta.name;
    const prev = this.sourceObjects.get(sourceId);
    if (prev && prev !== source && (isNativeSource(prev) || isNativeSource(source))) {
      throw new Error(`Duplicate source ID "${sourceId}" registered with incompatible sources.`);
    }
    if (!prev) this.sourceObjects.set(sourceId, source);

    const existing = this.localCollections.get(sourceId);
    const override = this.findOverride(sourceId, alias);
    if (existing) {
      if (override && override !== existing) {
        throw new Error(`Conflicting collection override for "${sourceId}" (alias "${alias}").`);
      }
      return existing;
    }

    this.localMetas.set(sourceId, meta);
    let collection: AnyCollection;
    let ownership: SourceOwnership;
    if (override || isNativeCollection(source)) {
      if (!this.ownsDbClient && override && isNativeCollectionOptions(source)) {
        let existingInDb: unknown;
        for (const val of Object.values(this.dbClient as unknown as Record<string, unknown>)) {
          if (val instanceof Map && val.has(source.id)) {
            const entry = val.get(source.id) as { collection?: unknown } | undefined;
            if (entry && isCollection(entry.collection)) {
              existingInDb = entry.collection;
              break;
            }
            if (isCollection(entry)) {
              existingInDb = entry;
              break;
            }
          }
        }
        if (existingInDb && existingInDb !== override) {
          throw new Error(
            `Conflicting collection override for "${source.id}": descriptor is already materialized to a different Collection in the injected DbClient.`,
          );
        }
      }
      collection = override ?? (source as AnyCollection);
      ownership = "borrowed";
    } else if (isNativeCollectionOptions(source)) {
      collection = this.dbClient.collection(source as any);
      ownership = this.ownsDbClient ? "owned-dbclient" : "injected-dbclient";
    } else {
      return this.registerLocal(meta, seed, idPrefix);
    }
    this.externalLocalNames.add(sourceId);
    this.ensureStarted(collection);
    this.sourceOwnership.set(sourceId, ownership);
    this.localCollections.set(sourceId, collection);
    this.attachLocalObserver(sourceId, collection);
    return collection;
  }

  resolveCollection<S extends AnyTableSource>(source: S, alias?: string): CollectionOfSource<S> {
    const meta = getSourceMeta(source, alias);
    if (meta.kind === "server") {
      throw new Error(
        `resolveCollection("${meta.name}"): cannot resolve a server table as a local Collection. Mount a view or use client.tx / client.db.${alias ?? meta.name}.`,
      );
    }
    return this.resolveAndRegisterLocal(source, alias) as CollectionOfSource<S>;
  }

  private registerLocal(meta: TableMeta, seed: readonly AnyRow[], idPrefix: string): Collection<any, string> {
    this.localMetas.set(meta.name, meta);
    const external = meta.collection as Collection<any, string> | undefined;
    let collection: Collection<any, string>;
    if (external) {
      collection = external;
      this.externalLocalNames.add(meta.name);
      this.sourceOwnership.set(meta.name, "borrowed");
      if (
        (collection as { status?: string }).status === "idle" &&
        typeof (collection as { startSyncImmediate?: () => void }).startSyncImmediate === "function"
      ) {
        (collection as { startSyncImmediate: () => void }).startSyncImmediate();
      }
      this.localCollections.set(meta.name, collection);
    } else {
      const boundedSeed =
        meta.maxRows !== undefined && seed.length > meta.maxRows
          ? seed.slice(seed.length - meta.maxRows)
          : seed;
      collection = createLocalCollection(meta, boundedSeed, `${idPrefix}:${meta.name}`);
      this.sourceOwnership.set(meta.name, "owned");
      this.localCollections.set(meta.name, collection);
      const order = this.getLocalOrder(meta.name);
      for (const rawRow of boundedSeed) {
        const row = clean(rawRow);
        const key = String(meta.getKey(row));
        order.add(key);
        if (meta.ttlMs !== undefined) {
          this.scheduleLocalTtl(meta, key, row);
        }
      }
    }
    this.attachLocalObserver(meta.name, collection);
    return collection;
  }

  localCollection(name: string): Collection<any, string> | undefined {
    return this.localCollections.get(name);
  }

  localRows(name: string): readonly AnyRow[] {
    return this.localCollections.get(name)?.toArray.map(clean) ?? [];
  }

  localTable<Row extends object = Record<string, any>>(
    table: Table<Row, "local"> | string,
  ): Collection<Row, string> | undefined {
    return this.localCollections.get(tableNameOf(table)) as Collection<Row, string> | undefined;
  }

  localStream<Row extends object = Record<string, any>>(
    table: Table<Row, "local", any> | string,
  ): LiveStream<Row> & {
    values(): readonly Row[];
    value(key: string): Row | undefined;
  } {
    const name = tableNameOf(table);
    let inner = this.localStreams.get(name);
    if (!inner) {
      let coll = this.localCollections.get(name);
      if (!coll && typeof table !== "string") {
        coll = this.registerLocal(getTableMeta(table), [], "ivm:local:dyn");
      }
      if (!coll) throw new Error(`Unknown local table "${name}"`);
      inner = new CollectionLiveStream(undefined, undefined, undefined, coll);
      this.localStreams.set(name, inner);
    }
    // Wrap with no-op dispose so mounting/unmounting `h.list(client.db.x)` never kills the client-owned table stream.
    return Object.create(inner, { dispose: { value() {} } }) as LiveStream<Row> & {
      values(): readonly Row[];
      value(key: string): Row | undefined;
    };
  }

  singleton<State extends object>(tableDef: LocalSingleton<State>): SingletonHandle<State> {
    const meta = getTableMeta(tableDef);
    const cached = this.singletonHandles.get(meta.name);
    if (cached) return cached as SingletonHandle<State>;
    const { key, initial } = getSingletonMeta(tableDef);
    const ensure = () =>
      this.localCollections.get(meta.name) ??
      this.registerLocal(meta, [{ ...initial, [meta.keyColumn]: key }], "ivm:local:dyn");
    const readRaw = (): Readonly<State> => {
      const row = ensure().get(key) as AnyRow | undefined;
      if (!row) return { ...initial };
      const out = clean({ ...row });
      delete out[meta.keyColumn];
      return out as Readonly<State>;
    };
    const subscribe = (listener: (state: Readonly<State>) => void) => {
      const sub = ensure().subscribeChanges(() => listener(readRaw()));
      return () => unsubscribeOf(sub);
    };
    const rawSub = { get: readRaw, subscribe };
    const read = (): Readonly<State> => trackLiveValue(rawSub, ensure(), true);
    const write = (next: AnyRow) => {
      ensure();
      return this.txUpsert(tableDef, { ...next, [meta.keyColumn]: key });
    };
    const handle = Object.assign(read, {
      get: read,
      set: (partial: Partial<State>) => write({ ...readRaw(), ...partial }),
      replace: (next: State) => write(next),
      update: (fn: (prev: Readonly<State>) => State) => write(fn(readRaw())),
      subscribe,
      field<K extends keyof State>(fieldKey: K): WritableField<State[K]> {
        return {
          get: () => read()[fieldKey],
          set: (next: State[K]) => {
            write({ ...readRaw(), [fieldKey]: next });
          },
        };
      },
    }) as SingletonHandle<State>;
    this.singletonHandles.set(meta.name, handle);
    return handle;
  }

  computeParamsFor(view: ViewDef<any, any>): Params {
    const params: Record<string, readonly unknown[]> = {};
    for (const spec of view.plan.params) {
      const rows = this.localRows(spec.table);
      const values: unknown[] = [];
      for (const row of rows) {
        const value = row[spec.column];
        if (value !== undefined && value !== null && !values.includes(value)) {
          values.push(value);
        }
      }
      params[spec.key] = values;
    }
    return params;
  }

  get isOnline(): boolean {
    return this.transportOnline;
  }

  hasForegroundLease(cutId: string): boolean {
    return this.foregroundCuts.has(cutId);
  }

  isScheduledWindowsUnsupported(): boolean {
    return this.scheduler.isScheduledWindowsUnsupported();
  }

  hasForegroundCut(
    viewOrName: AnyViewDef<any> | string,
    params?: Params | ReactiveParamInput,
  ): boolean {
    if (this.disposed) return false;
    if (isDerivedView(viewOrName)) {
      const bases = unwrapViewDefs(viewOrName);
      return bases.length > 0 && bases.every((base) => this.hasForegroundCut(base, params));
    }
    const view =
      typeof viewOrName === "string"
        ? this.views.get(viewOrName)
        : (this.views.get(viewOrName.name) ?? viewOrName);
    if (!view || !("plan" in view)) return false;
    const targetKey = this.preloadKey(view.name, this.normalizeViewParams(view, params));
    for (const cutId of this.foregroundCuts) {
      const runtime = this.mounts.get(cutId);
      if (
        runtime &&
        runtime.view.name === view.name &&
        this.preloadKey(runtime.view.name, runtime.params()) === targetKey
      ) {
        return true;
      }
    }
    return false;
  }

  acquireForegroundHold(reason: string, priority: Priority = "user-visible"): () => void {
    return this.scheduler.acquireHold(reason, priority, false);
  }

  enterPriorityScope(priority: Priority): PriorityScopeHandle {
    return this.scheduler.enterPriorityScope(priority);
  }

  withPriority<T>(priority: Priority, fn: () => T): T {
    return this.scheduler.withPriority(priority, fn);
  }

  private releaseAllPendingNetworkHolds(): void {
    for (const release of this.activeMutationHolds.values()) release();
    this.activeMutationHolds.clear();
    for (const release of this.activeActionHolds.values()) release();
    this.activeActionHolds.clear();
    for (const runtime of this.mounts.values()) runtime.onOffline();
  }

  private isUnadoptedPreload(runtime: MountRuntime): boolean {
    if (this.foregroundCuts.has(runtime.cutId)) return false;
    if (this.scheduler.isUnadoptedWarmCut(runtime.cutId)) return true;
    for (const entry of this.preloads.values()) {
      if (!entry.adopted && entry.runtime === runtime) return true;
    }
    return false;
  }

  private onLocalChange(_name: string): void {
    if (this.disposed) return;
    for (const runtime of [...this.mounts.values()]) {
      if (this.isUnadoptedPreload(runtime)) continue;
      runtime.applyLocalParams();
    }
  }

  // ---- mounting & preloading ---------------------------------------------

  activeMountsByViewName(): Map<string, MountedView<any>> {
    const out = new Map<string, MountedView<any>>();
    for (const runtime of this.mounts.values()) {
      if (this.isUnadoptedPreload(runtime)) continue;
      if (!out.has(runtime.view.name)) out.set(runtime.view.name, runtime);
    }
    return out;
  }

  private resolveView(viewOrName: ViewDef<any, any> | string): ViewDef<any, any> {
    const view = typeof viewOrName === "string" ? this.views.get(viewOrName) : viewOrName;
    if (!view) throw new Error(`Unknown view "${String(viewOrName)}"`);
    if (typeof viewOrName !== "string" && !this.views.has(view.name)) {
      this.views.set(view.name, view);
      this.registerViewTables(view);
    }
    for (const [alias, tableDef] of Object.entries(view.tables) as Array<[string, AnyTableSource]>) {
      if (isComposableViewSource(tableDef)) continue;
      const meta = getSourceMeta(tableDef, alias);
      if (meta.kind === "local" && !this.localCollections.has(meta.name)) {
        const seed = isLocalSingleton(tableDef)
          ? [{ ...getSingletonMeta(tableDef).initial, [meta.keyColumn]: getSingletonMeta(tableDef).key }]
          : [];
        this.resolveAndRegisterLocal(tableDef, alias, seed, "ivm:local:dyn");
      }
    }
    return view;
  }

  subscribeEvents(listener: (event: ClientDevEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  emitEvent(event: ClientDevEvent): void {
    if (this.eventListeners.size === 0) return;
    for (const listener of [...this.eventListeners]) {
      try {
        listener(event);
      } catch {
        /* ignore observer errors */
      }
    }
  }

  compiledPlanFingerprintFor(viewName: string): string | undefined {
    if (!this.compiledPlans || this.rejectedCompiledViews.has(viewName)) return undefined;
    const cv = this.compiledPlans.views?.[viewName];
    if (!cv || cv.viewName !== viewName) return undefined;
    if (typeof cv.planFingerprint !== "string" || cv.planFingerprint.length === 0) return undefined;
    return cv.planFingerprint;
  }

  normalizeViewParams(
    view: ViewDef<any, any>,
    rawParams?: Params | ReactiveParamInput,
    baseParams?: Params,
  ): Params {
    const out: Record<string, readonly unknown[]> = {
      ...(baseParams ?? this.computeParamsFor(view)),
    };
    if (!rawParams) return out;
    // Process column/short keys first, then canonical `table.column` keys so exact canonical keys take precedence
    const entries = Object.entries(rawParams);
    const ordered = [
      ...entries.filter(([k]) => !view.plan.params.some((s) => s.key === k)),
      ...entries.filter(([k]) => view.plan.params.some((s) => s.key === k)),
    ];
    for (const [k, raw] of ordered) {
      const val = typeof raw === "function" ? (raw as () => unknown)() : raw;
      const vals = val === undefined || val === null ? [] : Array.isArray(val) ? [...val] : [val];
      let matched = false;
      for (const spec of view.plan.params) {
        if (spec.key === k || spec.column === k) {
          out[spec.key] = vals;
          matched = true;
        }
      }
      if (!matched) out[k] = vals;
    }
    return out;
  }

  private normalizeExplicitParams(view: ViewDef<any, any>, rawParams: Params): Params {
    return this.normalizeViewParams(view, rawParams, {});
  }

  private validateMergedCutCandidate(
    view: ViewDef<any, any>,
    mergedCut: MergedCutPlan,
    physicalView: ViewDef<any, any>,
  ): { readonly ok: true; readonly physFingerprint: string } | { readonly ok: false } {
    if (!this.compiledPlans) return { ok: false };
    if (
      this.rejectedCompiledViews.has(physicalView.name) ||
      this.rejectedCompiledViews.has(view.name)
    ) {
      return { ok: false };
    }
    const physPlan = this.compiledPlans.views?.[physicalView.name];
    const viewPlan = this.compiledPlans.views?.[view.name];
    if (!physPlan || !viewPlan) return { ok: false };
    if (physPlan.viewName !== physicalView.name || viewPlan.viewName !== view.name) {
      return { ok: false };
    }
    if (
      typeof physPlan.planFingerprint !== "string" ||
      physPlan.planFingerprint.length === 0 ||
      typeof viewPlan.planFingerprint !== "string" ||
      viewPlan.planFingerprint.length === 0
    ) {
      return { ok: false };
    }
    if (physPlan.rootTable !== undefined && physPlan.rootTable !== physicalView.plan.root) {
      return { ok: false };
    }
    if (viewPlan.rootTable !== undefined && viewPlan.rootTable !== view.plan.root) {
      return { ok: false };
    }
    if (view.plan.root !== physicalView.plan.root) return { ok: false };
    if (view.name !== physicalView.name && viewPlan.mergedInto !== mergedCut.physicalCutName) {
      return { ok: false };
    }
    return { ok: true, physFingerprint: physPlan.planFingerprint };
  }

  private createManagedPoolHandle<RowType = any>(
    view: ViewDef<any, any>,
    physicalView: ViewDef<any, any>,
    poolEntry: PhysicalPoolEntry,
    initialParams: Params,
    hadExplicitParams: boolean,
    reactiveParams?: ReactiveParamInput,
  ): MountedView<RowType> {
    const isPhysical = view.name === physicalView.name;
    let attachedPool: PhysicalPoolEntry | undefined = poolEntry;
    let released = false;
    let orderVerOffset = 0;
    let paramObserverStop: (() => void) | undefined;
    const stopParamObserver = () => {
      if (paramObserverStop) {
        try {
          paramObserverStop();
        } catch {
          /* ignore */
        }
        paramObserverStop = undefined;
      }
    };

    let delegate: MountRuntime<RowType>;
    if (isPhysical) {
      delegate = poolEntry.runtime as MountRuntime<RowType>;
    } else {
      const adapterCutId = `${this.cutIdPrefix}:merged:${view.name}:${++this.cutCounter}`;
      delegate = new MountRuntime<RowType>(
        this,
        view,
        adapterCutId,
        hadExplicitParams ? initialParams : undefined,
        hadExplicitParams,
        {
          runtime: poolEntry.runtime,
          release: () => {},
        },
      );
      this.mergedAdapters.add(delegate);
    }

    const rowListeners = new Set<(deltas: readonly Delta<RowType, unknown>[]) => void>();
    const oneListeners = new Set<(entry: Entry<RowType, unknown> | undefined) => void>();
    const countListeners = new Set<(count: number) => void>();
    const loadingListeners = new Set<(loading: boolean) => void>();
    const hasMoreListeners = new Set<(hasMore: boolean) => void>();
    const expandingListeners = new Set<(expanding: boolean) => void>();

    let unbindFns: Array<() => void> = [];
    const unbindDelegate = () => {
      for (const fn of unbindFns.splice(0)) {
        try {
          fn();
        } catch {
          /* ignore */
        }
      }
    };
    const bindDelegate = (rt: MountRuntime<RowType>) => {
      unbindDelegate();
      const fwd = <T>(src: { subscribe(fn: (v: T) => void): () => void }, dst: Set<(v: T) => void>) =>
        unbindFns.push(src.subscribe((v) => { if (!released && rt === delegate) for (const l of [...dst]) l(v); }));
      fwd(rt.rows, rowListeners);
      fwd(rt.one, oneListeners);
      fwd(rt.count, countListeners);
      fwd(rt.loading, loadingListeners);
      fwd(rt.hasMore, hasMoreListeners);
      fwd(rt.expanding, expandingListeners);
    };
    bindDelegate(delegate);

    const switchDelegate = (nextRuntime: MountRuntime<RowType>) => {
      const prevRuntime = delegate;
      const prevEntries = new Map<string, Entry<RowType, unknown>>();
      for (const [k, e] of prevRuntime.rows.entries()) prevEntries.set(k, e);
      const prevOne = prevRuntime.one();
      const prevCount = prevRuntime.count();
      const prevLoading = prevRuntime.loading();
      const prevHasMore = prevRuntime.hasMore();
      const prevExpanding = prevRuntime.expanding();
      const prevOrderVer = (prevRuntime.rows as { orderVersion?: () => number }).orderVersion?.() ?? 0;

      unbindDelegate();
      orderVerOffset += prevOrderVer + 1;
      delegate = nextRuntime;
      bindDelegate(nextRuntime);

      if (rowListeners.size > 0) {
        const nextEntries = nextRuntime.rows.entries();
        const transitionDeltas: Delta<RowType, unknown>[] = [];
        const clk = clock(nextRuntime.watermark, 0);
        for (const [k, oldEntry] of prevEntries) {
          if (!nextEntries.has(k)) {
            transitionDeltas.push({ path: [k], value: oldEntry, weight: -1, clock: clk });
          }
        }
        for (const [k, newEntry] of nextEntries) {
          const oldEntry = prevEntries.get(k);
          if (!oldEntry || !entryEqual(oldEntry, newEntry)) {
            transitionDeltas.push({ path: [k], value: newEntry, weight: 1, clock: clk });
          }
        }
        if (transitionDeltas.length > 0) {
          for (const l of [...rowListeners]) l(transitionDeltas);
        }
      }
      if (oneListeners.size > 0) {
        const nextOne = nextRuntime.one();
        const sameOne =
          nextOne === prevOne ||
          (nextOne !== undefined && prevOne !== undefined && entryEqual(nextOne, prevOne));
        if (!sameOne) {
          for (const l of [...oneListeners]) l(nextOne);
        }
      }
      const emitIfChanged = <T>(dst: Set<(v: T) => void>, prev: T, next: T) => {
        if (dst.size > 0 && next !== prev) for (const l of [...dst]) l(next);
      };
      emitIfChanged(countListeners, prevCount, nextRuntime.count());
      emitIfChanged(loadingListeners, prevLoading, nextRuntime.loading());
      emitIfChanged(hasMoreListeners, prevHasMore, nextRuntime.hasMore());
      emitIfChanged(expandingListeners, prevExpanding, nextRuntime.expanding());
    };

    const fallbackToDynamic = () => {
      if (released || !attachedPool || isPhysical) return;
      detachToDedicated(delegate.params(), true);
    };
    if (!isPhysical) {
      poolEntry.subsumedFallbacks.add(fallbackToDynamic);
    }

    const releasePoolRef = (allowPark: boolean, ttlMs = 0, maxParked = 12) => {
      const pool = attachedPool;
      if (!pool) return;
      attachedPool = undefined;
      pool.subsumedFallbacks.delete(fallbackToDynamic);
      pool.refCount -= 1;
      if (pool.refCount <= 0) {
        if (this.physicalCutPool.get(pool.key) === pool) {
          this.physicalCutPool.delete(pool.key);
        }
        if (allowPark && !this.disposed && ttlMs > 0 && this.mounts.has(pool.runtime.cutId)) {
          this.parkRuntime(pool.runtime, ttlMs, maxParked);
        } else {
          pool.runtime.dispose();
        }
      }
    };

    const detachToDedicated = (nextParams: Params, bypassCompiledPlan: boolean) => {
      const oldAdapter = !isPhysical ? delegate : undefined;
      const dedicatedCutId = `${this.cutIdPrefix}:${view.name}:${++this.cutCounter}`;
      const dedicated = new MountRuntime<RowType>(
        this,
        view,
        dedicatedCutId,
        nextParams,
        true,
        undefined,
        bypassCompiledPlan,
      );
      this.mounts.set(dedicatedCutId, dedicated);
      this.notifyStatus();
      this.emitMountEvent(dedicated, false);
      switchDelegate(dedicated);
      if (oldAdapter) {
        this.mergedAdapters.delete(oldAdapter);
        oldAdapter.dispose();
      }
      releasePoolRef(false);
    };

    const releaseHandle = (ttlMs = 0, maxParked = 12) => {
      if (released) return;
      const allowPark = !this.disposed && ttlMs > 0;
      released = true;
      stopParamObserver();
      this.activeManagedControllers.delete(controller);
      unbindDelegate();
      rowListeners.clear();
      oneListeners.clear();
      countListeners.clear();
      loadingListeners.clear();
      hasMoreListeners.clear();
      expandingListeners.clear();
      if (attachedPool) {
        if (!isPhysical) {
          this.mergedAdapters.delete(delegate);
          delegate.dispose();
        }
        releasePoolRef(allowPark, ttlMs, maxParked);
      } else if (allowPark && this.mounts.has(delegate.cutId)) {
        this.parkRuntime(delegate, ttlMs, maxParked);
      } else {
        delegate.dispose();
      }
    };
    const disposeHandle = () => releaseHandle();
    const controller: ManagedMountController = {
      park: (ttlMs, maxParked) => releaseHandle(ttlMs, maxParked),
      dispose: disposeHandle,
    };

    const rowsStream: LiveStream<RowType> & {
      values(): readonly RowType[];
      value(key: string): RowType | undefined;
      dispose(): void;
      orderVersion(): number;
    } = Object.assign(
      {
        keys: () => {
          trackLiveStream(rowsStream);
          return released ? [] : delegate.rows.keys();
        },
        get: (key: string) => {
          trackLiveStream(rowsStream);
          return released ? undefined : delegate.rows.get(key);
        },
        entries: () => {
          trackLiveStream(rowsStream);
          return released ? new Map<string, Entry<RowType, unknown>>() : delegate.rows.entries();
        },
        values: () => {
          trackLiveStream(rowsStream);
          return released ? [] : delegate.rows.values();
        },
        value: (key: string) => {
          trackLiveStream(rowsStream);
          return released ? undefined : delegate.rows.value(key);
        },
        subscribe: (listener: (deltas: readonly Delta<RowType, unknown>[]) => void) => {
          rowListeners.add(listener);
          return () => rowListeners.delete(listener);
        },
        dispose: disposeHandle,
      },
      {
        orderVersion: () =>
          released
            ? orderVerOffset
            : orderVerOffset +
              ((delegate.rows as { orderVersion?: () => number }).orderVersion?.() ?? 0),
      },
    );

    const lv = <T>(read: () => T, fb: T, set: Set<(v: T) => void>) =>
      createLiveValue<T>(() => (released ? fb : read()), (l) => (set.add(l), () => set.delete(l)));
    const one = lv(() => delegate.one(), undefined, oneListeners);
    const count = lv(() => delegate.count(), 0, countListeners);
    const loading = lv(() => delegate.loading(), false, loadingListeners);
    const hasMore = lv(() => delegate.hasMore(), false, hasMoreListeners);
    const expanding = lv(() => delegate.expanding(), false, expandingListeners);

    const handle: MountedView<RowType> = {
      get cutId() {
        return delegate.cutId;
      },
      view,
      rows: rowsStream,
      values: () => (released ? [] : delegate.values()),
      value: (key: string) => (released ? undefined : delegate.value(key)),
      first: () => (released ? undefined : delegate.first()),
      one,
      count,
      loading,
      hasMore,
      expanding,
      get result() {
        return delegate.result;
      },
      get tx() {
        return delegate.tx;
      },
      get watermark() {
        return delegate.watermark;
      },
      params: () => delegate.params(),
      updateParams: (rawNextParams: Params) => {
        if (released) return;
        const nextParams = this.normalizeExplicitParams(view, rawNextParams);
        if (!attachedPool) {
          delegate.updateParams(nextParams);
          return;
        }
        if (isPhysical && attachedPool.refCount <= 1) {
          const nextPoolKey = `${physicalView.name}\u0000${canonicalParams(nextParams)}`;
          const existingAtNext = this.physicalCutPool.get(nextPoolKey);
          const canUpdateInPlace =
            (!existingAtNext || existingAtNext === attachedPool) &&
            (attachedPool.runtime.hasPrivateParamsMirror ||
              view.plan.params.length === 0 ||
              canonicalParams(nextParams) === canonicalParams(this.computeParamsFor(physicalView)));
          if (canUpdateInPlace) {
            this.physicalCutPool.delete(attachedPool.key);
            attachedPool.key = nextPoolKey;
            this.physicalCutPool.set(nextPoolKey, attachedPool);
            attachedPool.runtime.updateParams(nextParams);
            return;
          }
        }
        detachToDedicated(nextParams, false);
      },
      loadMore: (delta: number) => {
        if (!released) delegate.loadMore(delta);
      },
      prefetchMore: (delta: number) => {
        if (!released) delegate.prefetchMore(delta);
      },
      windowLimit: () => delegate.windowLimit(),
      coverage: () =>
        released
          ? {
              confirmedRows: 0,
              hasMore: false,
              complete: false,
              freshness: "stale",
              partial: false,
            }
          : delegate.coverage(),
      dispose: disposeHandle,
      stats: () =>
        released
          ? {
              active: false,
              entries: 0,
              visible: 0,
              nestedStreams: 0,
              nestedEntries: 0,
              mirrorRows: 0,
              resultRows: 0,
              fullScans: 0,
            }
          : delegate.stats(),
    };

    if (reactiveParams && Object.values(reactiveParams).some((v) => typeof v === "function")) {
      paramObserverStop = watchReactive(
        () => this.normalizeViewParams(view, reactiveParams),
        initialParams,
        () => released,
        (next) => handle.updateParams(next),
      );
    }

    this.managedHandles.set(handle, controller);
    this.activeManagedControllers.add(controller);
    return handle;
  }

  mount<Out>(view: DerivedValueDef<Out, any, any>): MountedDerivedValue<Out>;
  mount<BaseRow, OutRow>(
    view: DerivedViewDef<BaseRow, OutRow, any, any>,
    options?: MountViewOptions,
  ): MountedDerivedView<OutRow, BaseRow>;
  mount<TTables extends Record<string, AnyTableSource>, Row>(
    view: ViewDef<TTables, Row>,
    options?: MountViewOptions,
  ): MountedView<Row>;
  mount<Row = unknown>(viewName: string, options?: MountViewOptions): MountedView<Row>;
  mount(
    viewOrName: ViewDef<any, any> | DerivedViewDef<any, any, any, any> | DerivedValueDef<any, any, any> | string,
    options?: MountViewOptions,
  ): any {
    if (this.disposed) throw new Error("Client is disposed");
    if (
      viewOrName &&
      typeof viewOrName === "object" &&
      typeof (viewOrName as unknown as { __ivmMount?: unknown }).__ivmMount === "function"
    ) {
      return (viewOrName as unknown as { __ivmMount(c: IvmClient): unknown }).__ivmMount(this);
    }
    if (isDerivedValue(viewOrName)) {
      return mountDerivedValue(this, viewOrName);
    }
    if (isDerivedView(viewOrName)) {
      return mountDerivedView(
        this,
        viewOrName,
        options ? { mountOptions: options } : undefined,
      );
    }
    const view = this.resolveView(viewOrName);
    const initialParams = this.normalizeViewParams(view, options?.params);
    // Transparent merged-cut routing when `compiledPlans` maps logical views onto a shared physical cut
    let bypassCompiledPlan = false;
    if (this.mergedByLogicalView && !options?.cutId) {
      const mergedCut = this.mergedByLogicalView.get(view.name);
      const physicalView = mergedCut ? this.views.get(mergedCut.physicalCutName) : undefined;
      if (mergedCut && physicalView) {
        const validation = this.validateMergedCutCandidate(view, mergedCut, physicalView);
        if (!validation.ok) {
          bypassCompiledPlan = true;
        } else {
          const physInitialParams =
            view.name === physicalView.name
              ? initialParams
              : options?.params
                ? this.normalizeViewParams(physicalView, options.params)
                : this.computeParamsFor(physicalView);
          const poolKey = `${physicalView.name}\u0000${canonicalParams(physInitialParams)}`;
          let poolEntry = this.physicalCutPool.get(poolKey);
          if (
            poolEntry &&
            (poolEntry.fingerprintRejected ||
              poolEntry.planFingerprint !== validation.physFingerprint ||
              !this.mounts.has(poolEntry.runtime.cutId))
          ) {
            // Incompatible or rejected physical cut: fall back cleanly to dynamic subscribe
            // WITHOUT acquiring or decrementing `poolEntry.refCount`!
            bypassCompiledPlan = true;
          } else {
            if (!poolEntry) {
              let physicalRuntime: MountRuntime | undefined;
              const adopted = this.tryAdoptCompatibleCut(
                physicalView,
                physInitialParams,
                options?.params,
                false,
              );
              if (adopted) {
                this.seedLoadingRuntimeFromSettled(adopted);
                physicalRuntime = adopted;
              }
              if (!physicalRuntime) {
                const physCutId = `${this.cutIdPrefix}:${physicalView.name}:${++this.cutCounter}`;
                physicalRuntime = new MountRuntime(
                  this,
                  physicalView,
                  physCutId,
                  options?.params ? physInitialParams : undefined,
                  Boolean(options?.params),
                );
                this.foregroundCuts.add(physCutId);
                this.mounts.set(physCutId, physicalRuntime);
                this.notifyStatus();
                this.emitMountEvent(physicalRuntime, false);
              }
              poolEntry = {
                key: poolKey,
                runtime: physicalRuntime,
                planFingerprint: validation.physFingerprint,
                refCount: 0,
                fingerprintRejected: false,
                subsumedFallbacks: new Set(),
              };
              this.physicalCutPool.set(poolKey, poolEntry);
            }

            poolEntry.refCount += 1;
            return this.createManagedPoolHandle(
              view,
              physicalView,
              poolEntry,
              initialParams,
              Boolean(options?.params),
              options?.params,
            );
          }
        }
      } else if (mergedCut) {
        // Physical cut view is not registered on this client -> clean dynamic fallback without pool interaction
        bypassCompiledPlan = true;
      }
    }

    if (!options?.cutId && !bypassCompiledPlan) {
      const adopted = this.tryAdoptCompatibleCut(view, initialParams, options?.params);
      if (adopted) {
        this.seedLoadingRuntimeFromSettled(adopted);
        return adopted;
      }
    }
    const cutId = options?.cutId ?? `${this.cutIdPrefix}:${view.name}:${++this.cutCounter}`;
    const runtime = new MountRuntime(
      this,
      view,
      cutId,
      options?.params ? initialParams : undefined,
      Boolean(options?.params),
      undefined,
      bypassCompiledPlan,
    );
    // If an identical settled live cut is already mounted on this client (e.g., during an atomic
    // `routerOutlet` surface swap where incoming `B` stages before outgoing `A` unmounts), seed
    // `runtime`'s mirrors synchronously so `B` starts immediately populated with 0 blank frames!
    if (!bypassCompiledPlan) {
      this.seedLoadingRuntimeFromSettled(runtime);
    }
    this.foregroundCuts.add(cutId);
    if (options?.params && Object.values(options.params).some((v) => typeof v === "function")) {
      runtime.attachReactiveParams(options.params);
    }
    this.mounts.set(cutId, runtime);
    this.notifyStatus();
    this.emitMountEvent(runtime, false);
    return runtime;
  }

  private emitMountEvent(runtime: MountRuntime, fromPreload: boolean): void {
    this.emitEvent({
      type: "cut:mount",
      cutId: runtime.cutId,
      view: runtime.view.name,
      params: runtime.params(),
      plan: runtime.view.plan,
      fromPreload,
    });
  }

  private seedLoadingRuntimeFromSettled(runtime: MountRuntime): void {
    if (!runtime.loading.get()) return;
    const targetKey = this.preloadKey(runtime.view.name, runtime.params());
    const targetLimit = runtime.windowLimit();
    for (const existing of this.mounts.values()) {
      const cov = existing.coverage();
      if (
        existing !== runtime &&
        !this.isUnadoptedPreload(existing) &&
        existing.view.name === runtime.view.name &&
        !existing.loading.get() &&
        cov.complete &&
        !cov.partial &&
        existing.windowLimit() === targetLimit &&
        this.preloadKey(existing.view.name, existing.params()) === targetKey
      ) {
        const snap = existing.snapshotConfirmedTables();
        if (targetLimit !== undefined && existing.confirmedRowCount() > targetLimit) {
          const rName = existing.rootMeta.name;
          const rows = snap[rName];
          if (rows) {
            const vis = new Set(existing.rows.keys().slice(0, targetLimit));
            snap[rName] = rows.filter((r) => vis.has(String(existing.rootMeta.getKey(r))));
          }
        }
        if (Object.keys(snap).length > 0) {
          runtime.seedFromHydration(new Map(Object.entries(snap)), {
            hasMore: existing.hasMore.get(),
          });
        }
        break;
      }
    }
  }

  private tryAdoptCompatibleCut(
    view: ViewDef<any, any>,
    normalizedParams: Params,
    rawParamInput?: ReactiveParamInput,
    attachReactive = true,
  ): MountRuntime | undefined {
    const requirePrivateParamsMirror =
      rawParamInput !== undefined && view.plan.params.length > 0;
    const declaredLimit = view.plan.server.limit?.count;
    const adopt = (
      runtime: MountRuntime,
      meta: { readonly confirmedLimit?: number; readonly requestedLimit?: number; readonly exhausted?: boolean },
    ): MountRuntime => {
      this.foregroundCuts.add(runtime.cutId);
      runtime.promoteToForeground({
        ...(declaredLimit !== undefined ? { declaredLimit } : {}),
        ...(meta.confirmedLimit !== undefined ? { confirmedLimit: meta.confirmedLimit } : {}),
        ...(meta.requestedLimit !== undefined ? { requestedLimit: meta.requestedLimit } : {}),
        exhausted: meta.exhausted,
        followLocalTables: !rawParamInput,
        ...(attachReactive && rawParamInput ? { reactiveParams: rawParamInput } : {}),
      });
      this.emitMountEvent(runtime, true);
      return runtime;
    };

    const schedOutcome = this.scheduler.adoptForMount(view, normalizedParams, {
      requirePrivateParamsMirror,
    });
    if (schedOutcome.kind === "adopted-runtime") {
      return adopt(schedOutcome.runtime as MountRuntime, schedOutcome);
    }
    if (schedOutcome.kind === "promoted-queued") {
      return undefined;
    }

    const key = this.preloadKey(view.name, normalizedParams);
    const preloaded = this.preloads.get(key);
    if (preloaded && !preloaded.adopted) {
      if (requirePrivateParamsMirror && !preloaded.runtime.hasPrivateParamsMirror) {
        return undefined;
      }
      const preloadLimit = preloaded.runtime.windowLimit();
      if (declaredLimit !== undefined && preloadLimit !== undefined && preloadLimit > declaredLimit) {
        return undefined;
      }
      clearTimeout(preloaded.timer);
      preloaded.adopted = true;
      this.preloads.delete(key);
      return adopt(preloaded.runtime, preloaded.runtime.getConfirmedMeta());
    }

    return undefined;
  }

  private preloadKey(viewName: string, params: Params): string {
    return `${viewName}\u0000${canonicalParams(params)}`;
  }

  private makePreloadTimer(key: string, ttlMs: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => this.cancelPreload(key), ttlMs);
    (timer as { unref?: () => void }).unref?.();
    return timer;
  }

  private combinePreloadHandles(handles: readonly PreloadHandle[]): PreloadHandle {
    const id = `warm:group:${handles.map((h) => h.id).join("+")}`;
    const aggregateStatus = (): WarmStatus => {
      let loadedRows = 0;
      let targetRows: number | undefined;
      let chunks = 0;
      let bytes = 0;
      let hasBytes = false;
      let inFlight = false;
      let hasMore: boolean | undefined;
      let state: WarmStatus["state"] = "completed";
      let reason: WarmStatus["reason"] | undefined;
      const states = handles.map((h) => h.status.get());
      for (const s of states) {
        loadedRows += s.loadedRows;
        if (s.targetRows !== undefined) targetRows = (targetRows ?? 0) + s.targetRows;
        chunks += s.chunks;
        if (s.bytes !== undefined) {
          bytes += s.bytes;
          hasBytes = true;
        }
        if (s.inFlight) inFlight = true;
        if (s.hasMore) hasMore = true;
        else if (hasMore === undefined && s.hasMore === false) hasMore = false;
      }
      if (states.some((s) => s.state === "failed")) {
        state = "failed";
        reason = states.find((s) => s.state === "failed")?.reason;
      } else if (states.some((s) => s.state === "running")) {
        state = "running";
      } else if (states.some((s) => s.state === "suspended")) {
        state = "suspended";
        reason = states.find((s) => s.state === "suspended")?.reason;
      } else if (states.some((s) => s.state === "queued")) {
        state = "queued";
      } else if (states.every((s) => s.state === "promoted")) {
        state = "promoted";
      } else if (states.every((s) => s.state === "cancelled")) {
        state = "cancelled";
      } else {
        state = "completed";
      }
      return {
        state,
        ...(reason !== undefined ? { reason } : {}),
        loadedRows,
        ...(targetRows !== undefined ? { targetRows } : {}),
        chunks,
        ...(hasBytes ? { bytes } : {}),
        inFlight,
        ...(hasMore !== undefined ? { hasMore } : {}),
      };
    };
    const status = createLiveValue<WarmStatus>(aggregateStatus, (l) => {
      const unsubs = handles.map((h) => h.status.subscribe(() => l(aggregateStatus())));
      return () => {
        for (const u of unsubs) u();
      };
    });
    const done: Promise<WarmResult> = Promise.all(handles.map((h) => h.done)).then((results) => {
      const failed = results.find((r) => r.state === "failed");
      if (failed) return failed;
      const cancelled = results.find((r) => r.state === "cancelled");
      if (cancelled) return cancelled;
      if (results.every((r) => r.state === "promoted")) return { state: "promoted" };
      const target = results.find((r) => r.state === "completed" && r.reason === "target");
      return target ?? { state: "completed", reason: "exhausted" };
    });
    const cancel = (reason?: string) => {
      for (const h of handles) h.cancel(reason);
    };
    return Object.assign(() => cancel("manual"), {
      id,
      status,
      pause: () => {
        for (const h of handles) h.pause();
      },
      resume: () => {
        for (const h of handles) h.resume();
      },
      cancel,
      done,
    });
  }

  preload<TTables extends Record<string, AnyTableSource>, Row>(
    view: ViewDef<TTables, Row> | DerivedViewDef<any, Row, any, any> | string,
    params?: Params | ReactiveParamInput,
    options?: { readonly ttlMs?: number },
  ): () => void;
  preload<TTables extends Record<string, AnyTableSource>, Row>(
    view: ViewDef<TTables, Row> | DerivedViewDef<any, Row, any, any> | string,
    params: Params | ReactiveParamInput | undefined,
    options: ScheduledPreloadOptions,
  ): PreloadHandle;
  preload(
    viewOrName: AnyViewDef<any> | string,
    params?: Params | ReactiveParamInput,
    options?: PreloadOptions,
  ): (() => void) | PreloadHandle {
    if (this.disposed) throw new Error("Client is disposed");

    // Scheduled priority-aware preload path
    if (isScheduledPreloadOptions(options)) {
      if (isDerivedView(viewOrName)) {
        const baseViews = unwrapViewDefs(viewOrName);
        const eligible = baseViews.filter((v) => v.plan.placement !== "local" || v.plan.server.joins.length > 0);
        const targets = eligible.length > 0 ? eligible : baseViews;
        const handles = targets.map((base) => {
          const resolved = this.resolveView(base);
          const effectiveParams = this.normalizeViewParams(resolved, params);
          return this.scheduler.schedulePreload(resolved, effectiveParams, options);
        });
        return handles.length === 1 ? handles[0]! : this.combinePreloadHandles(handles);
      }
      const view = this.resolveView(viewOrName);
      const effectiveParams = this.normalizeViewParams(view, params);
      return this.scheduler.schedulePreload(view, effectiveParams, options);
    }

    // Legacy eager preload path (preserves exact behavior + now uses unified param normalization!)
    if (isDerivedView(viewOrName)) {
      const baseViews = unwrapViewDefs(viewOrName);
      const cancels = baseViews.map((base) => this.preload(base, params, options));
      return () => {
        for (const c of cancels) c();
      };
    }
    const view = this.resolveView(viewOrName);
    const effectiveParams = this.normalizeViewParams(view, params);
    const key = this.preloadKey(view.name, effectiveParams);
    const ttlMs = options?.ttlMs ?? 5_000;
    const existing = this.preloads.get(key);
    if (existing && !existing.adopted) {
      clearTimeout(existing.timer);
      existing.timer = this.makePreloadTimer(key, ttlMs);
      return () => this.cancelPreload(key);
    }
    const cutId = `${this.cutIdPrefix}:preload:${view.name}:${++this.cutCounter}`;
    const runtime = new MountRuntime(
      this,
      view,
      cutId,
      effectiveParams,
      view.plan.params.length > 0 || Boolean(params),
      undefined,
      false,
      { isWarmSpeculative: true },
    );
    this.mounts.set(cutId, runtime);
    this.preloads.set(key, { runtime, timer: this.makePreloadTimer(key, ttlMs), adopted: false });
    return () => this.cancelPreload(key);
  }

  private parkRuntime(runtime: MountRuntime, ttlMs: number, maxParked: number): void {
    this.foregroundCuts.delete(runtime.cutId);
    const meta = runtime.getConfirmedMeta();
    this.scheduler.parkRuntime(runtime, ttlMs, maxParked, meta);
  }

  park(
    mounted: MountedView<any>,
    options?: { readonly ttlMs?: number; readonly maxParked?: number },
  ): void {
    const ttlMs = options?.ttlMs ?? 30_000;
    const maxParked = Math.max(1, options?.maxParked ?? 12);
    const managed = this.managedHandles.get(mounted);
    if (managed) {
      managed.park(ttlMs, maxParked);
      return;
    }
    const runtime = mounted as MountRuntime;
    if (this.disposed || ttlMs <= 0 || !this.mounts.has(runtime.cutId)) {
      mounted.dispose();
      return;
    }
    this.parkRuntime(runtime, ttlMs, maxParked);
  }

  private cancelPreload(key: string): void {
    const entry = this.preloads.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.preloads.delete(key);
    if (!entry.adopted && !this.foregroundCuts.has(entry.runtime.cutId)) {
      entry.runtime.dispose();
    }
  }

  unregisterMount(runtime: MountRuntime): void {
    this.foregroundCuts.delete(runtime.cutId);
    this.scheduler.unregisterCut(runtime.cutId);
    this.mounts.delete(runtime.cutId);
    for (const [key, entry] of this.preloads) {
      if (entry.runtime === runtime) {
        clearTimeout(entry.timer);
        this.preloads.delete(key);
      }
    }
    this.notifyStatus();
  }

  nativeCollection(name: string): Collection<any, string> | undefined {
    return this.nativeCollections.get(name);
  }

  // ---- mutations ----------------------------------------------------------

  private makeTx(preferredRuntime?: MountRuntime): ClientTx {
    return {
      insert: ((t: any, r: AnyRow) => this.txInsert(t, r, preferredRuntime)) as ClientTx["insert"],
      update: ((t: any, k: string, fn: (r: AnyRow) => AnyRow) => this.txUpdate(t, k, fn, preferredRuntime)) as ClientTx["update"],
      patch: ((t: any, k: string, p: Record<string, unknown>) => this.txUpdate(t, k, (r) => ({ ...r, ...p }), preferredRuntime)) as ClientTx["patch"],
      upsert: ((t: any, r: AnyRow) => this.txUpsert(t, r, preferredRuntime)) as ClientTx["upsert"],
      delete: ((t: any, k: string) => this.txDelete(t, k, preferredRuntime)) as ClientTx["delete"],
      batch: (fn) => this.txBatch(fn, preferredRuntime),
    };
  }

  txFor(runtime: MountRuntime): ClientTx {
    return this.makeTx(runtime);
  }

  private runtimeMirrorFor(runtime: MountRuntime, tableName: string): ManualCollection | undefined {
    if (!runtime.remote || runtime.plan.serverAggregate) return undefined;
    return runtime.allMirrors().find((m) => m.meta.name === tableName);
  }

  private ensureSubmissionTracker(): SubmissionTracker {
    const existing = getClientSubmissionTracker(this);
    if (existing) return existing;
    if (!this.ownSubmissionTracker) {
      this.ownSubmissionTracker = createSubmissionTracker(this);
    }
    return this.ownSubmissionTracker;
  }

  get pending(): PendingSelectors {
    return this.ensureSubmissionTracker().pending;
  }

  get submissions(): SubmissionSelectors {
    return this.ensureSubmissionTracker().submissions;
  }

  private findServerTarget(tableName: string, key?: string): {
    runtime: MountRuntime;
    manual: ManualCollection;
    meta: TableMeta;
  } | undefined {
    if (key !== undefined) {
      for (const runtime of this.mounts.values()) {
        if (this.isUnadoptedPreload(runtime)) continue;
        const manual = this.runtimeMirrorFor(runtime, tableName);
        if (manual && manual.collection.has(key)) return { runtime, manual, meta: manual.meta };
      }
      return undefined;
    }
    for (const runtime of this.mounts.values()) {
      if (this.isUnadoptedPreload(runtime)) continue;
      const manual = this.runtimeMirrorFor(runtime, tableName);
      if (manual) return { runtime, manual, meta: manual.meta };
    }
    return undefined;
  }

  private resolveServerMeta(tableOrName: Table<any, any> | string): TableMeta | undefined {
    const explicit = tableMetaOf(tableOrName);
    if (explicit) return explicit;
    const target = this.findServerTarget(tableNameOf(tableOrName));
    return target?.meta ?? this.tableMetas.get(tableNameOf(tableOrName));
  }

  private isLocalTable(table: Table<any, any> | string): boolean {
    const name = tableNameOf(table);
    const descriptorMeta = tableMetaOf(table);
    if (descriptorMeta) return descriptorMeta.kind === "local";
    return this.localCollections.has(name) && !this.findServerTarget(name);
  }

  private findTargetFor(
    table: Table<any, any> | string,
    preferredRuntime?: MountRuntime,
    key?: string,
  ): { runtime: MountRuntime; manual: ManualCollection; meta: TableMeta } | undefined {
    const name = tableNameOf(table);
    const descriptorMeta = tableMetaOf(table);
    if (descriptorMeta?.kind === "local") return undefined;
    if (preferredRuntime && this.mounts.has(preferredRuntime.cutId)) {
      const manual = this.runtimeMirrorFor(preferredRuntime, name);
      if (manual && (key === undefined || manual.collection.has(key))) {
        return { runtime: preferredRuntime, manual, meta: manual.meta };
      }
    }
    return this.findServerTarget(name, key);
  }

  private updateCollection(coll: Collection<any, string>, key: string, fn: (row: AnyRow) => AnyRow): TxResult {
    return attemptTx(() =>
      coll.update(key, (draft: any) => {
        const prev = clean({ ...draft } as AnyRow);
        replaceDraft(draft, fn(prev) ?? prev);
      }),
    );
  }

  private localOrNative(table: Table<any, any> | string): Collection<any, string> | undefined {
    const name = tableNameOf(table);
    if (this.isLocalTable(table)) {
      let local = this.localCollections.get(name);
      if (!local && typeof table !== "string") {
        const meta = getTableMeta(table);
        if (meta.collection) local = this.registerLocal(meta, [], "ivm:local:dyn");
      }
      if (!local) throw new Error(`Unknown local table "${name}"`);
      return local;
    }
    return this.nativeCollections.get(name);
  }

  private assertWritableTxTarget(table: unknown): void {
    if (isNativeSource(table)) {
      throw new Error(
        `Native TanStack DB collections ("${getSourceId(table)}") use their own native write/transaction API (collection.insert/update/delete or createTransaction) and cannot be mutated through client.tx.`,
      );
    }
    if (
      table &&
      typeof table === "object" &&
      ("plan" in table || isDerivedView(table) || isDerivedValue(table))
    ) {
      throw new Error("Views and derived results are read-only and cannot be mutated directly.");
    }
  }

  private txInsert(
    table: Table<any, any> | string,
    row: AnyRow,
    preferredRuntime?: MountRuntime,
  ): TxResult {
    this.assertWritableTxTarget(table);
    const name = tableNameOf(table);
    const meta = this.resolveServerMeta(table) ?? this.localMetas.get(name);
    const cleanValue = clean(prepareInsertRow(meta, row));
    const direct = this.localOrNative(table);
    if (direct) {
      const isLocal = this.isLocalTable(table);
      const localMeta = isLocal ? (meta ?? this.localMetas.get(name)) : undefined;
      const key = localMeta ? String(localMeta.getKey(cleanValue)) : String(cleanValue.id ?? "");
      if (isLocal && localMeta) {
        this.evictLocalMaxRowsBeforeInsert(localMeta, direct, key, cleanValue);
      }
      const res = attemptTx(() => direct.insert(cleanValue as any));
      if (isLocal && localMeta && direct.has(key)) {
        this.getLocalOrder(localMeta.name).add(key);
        this.scheduleLocalTtl(localMeta, key, cleanValue);
      }
      return res;
    }
    const target = this.findTargetFor(table, preferredRuntime);
    if (target) {
      target.runtime.clearRejection(String(target.meta.getKey(cleanValue)));
      return attemptTx(() => target.manual.collection.insert(cleanValue as any));
    }
    const key = meta ? String(meta.getKey(cleanValue)) : String(cleanValue.id ?? "");
    return txResultFromPromise(this.sendMutation(undefined, name, { op: "insert", key, row: cleanValue }));
  }

  private txUpdate(
    table: Table<any, any> | string,
    key: string,
    fn: (row: AnyRow) => AnyRow,
    preferredRuntime?: MountRuntime,
  ): TxResult {
    this.assertWritableTxTarget(table);
    const direct = this.localOrNative(table);
    if (direct) {
      const isLocal = this.isLocalTable(table);
      const localMeta = isLocal
        ? (this.localMetas.get(tableNameOf(table)) ?? tableMetaOf(table))
        : undefined;
      let capturedNext: AnyRow | undefined;
      const res = this.updateCollection(direct, key, (prev) => {
        const next = fn(prev) ?? prev;
        capturedNext = clean(next);
        return next;
      });
      if (isLocal && localMeta && capturedNext !== undefined && direct.has(key)) {
        this.scheduleLocalTtl(localMeta, key, capturedNext);
      }
      return res;
    }
    const target = this.findTargetFor(table, preferredRuntime, key);
    if (target) {
      target.runtime.clearRejection(key);
      return this.updateCollection(target.manual.collection, key, fn);
    }
    const meta = this.resolveServerMeta(table);
    const prev = (meta ? this.findServerRow(meta, key) : undefined) ?? {};
    const baseVersion = baseVersionOf(meta, prev);
    return txResultFromPromise(
      this.sendMutation(undefined, tableNameOf(table), {
        op: "update",
        key,
        row: clean(fn(prev)),
        ...(baseVersion !== undefined ? { baseVersion } : {}),
      }),
    );
  }

  private txUpsert(
    table: Table<any, any> | string,
    row: AnyRow,
    preferredRuntime?: MountRuntime,
  ): TxResult {
    this.assertWritableTxTarget(table);
    const name = tableNameOf(table);
    const meta = this.resolveServerMeta(table) ?? this.localMetas.get(name);
    const prepared = prepareInsertRow(meta, row);
    const cleaned = clean(prepared);
    const key = meta ? String(meta.getKey(cleaned)) : String(cleaned.id ?? "");
    const coll =
      this.localOrNative(table) ?? this.findTargetFor(table, preferredRuntime, key)?.manual.collection;
    return coll?.has(key)
      ? this.txUpdate(table, key, () => cleaned, preferredRuntime)
      : this.txInsert(table, prepared, preferredRuntime);
  }

  private txBatch(
    fn: (tx: BatchTxBuilder) => void,
    preferredRuntime?: MountRuntime,
  ): TxResult {
    type Queued =
      | { kind: "insert"; table: Table<any, any> | string; row: AnyRow }
      | { kind: "upsert"; table: Table<any, any> | string; row: AnyRow }
      | { kind: "update"; table: Table<any, any> | string; key: string; fn: (r: AnyRow) => AnyRow }
      | { kind: "delete"; table: Table<any, any> | string; key: string };

    const queued: Queued[] = [];
    const builder: BatchTxBuilder = {
      insert: ((table: any, row: AnyRow) => { queued.push({ kind: "insert", table, row }); }) as BatchTxBuilder["insert"],
      update: ((table: any, key: string, updater: (r: AnyRow) => AnyRow) => { queued.push({ kind: "update", table, key, fn: updater }); }) as BatchTxBuilder["update"],
      patch: ((table: any, key: string, partial: Record<string, unknown>) => {
        queued.push({ kind: "update", table, key, fn: (row) => ({ ...row, ...partial }) });
      }) as BatchTxBuilder["patch"],
      upsert: ((table: any, row: AnyRow) => { queued.push({ kind: "upsert", table, row }); }) as BatchTxBuilder["upsert"],
      delete: (table, key) => { queued.push({ kind: "delete", table, key }); },
    };
    fn(builder);
    if (queued.length === 0) return txResultFromPromise(Promise.resolve());

    for (const item of queued) {
      this.assertWritableTxTarget(item.table);
    }

    const wireOps: BatchMutationOp[] = [];
    const optimisticApplies: Array<() => TxResult> = [];
    const touchedRuntimes: Array<{ runtime: MountRuntime; key: string }> = [];
    const localOps: Array<() => TxResult> = [];

    const stagedServer = new Map<string, Map<string, AnyRow | null>>();
    const readServerRow = (tableName: string, key: string): AnyRow | undefined => {
      const stage = stagedServer.get(tableName);
      if (stage?.has(key)) return stage.get(key) ?? undefined;
      const meta = this.tableMetas.get(tableName);
      return meta ? this.findServerRow(meta, key) : undefined;
    };
    const writeStage = (tableName: string, key: string, row: AnyRow | null) => {
      let stage = stagedServer.get(tableName);
      if (!stage) stagedServer.set(tableName, (stage = new Map()));
      stage.set(key, row);
    };

    for (const item of queued) {
      const name = tableNameOf(item.table);
      if (this.isLocalTable(item.table) || this.nativeCollections.has(name)) {
        localOps.push(() =>
          item.kind === "insert"
            ? this.txInsert(item.table, item.row, preferredRuntime)
            : item.kind === "upsert"
              ? this.txUpsert(item.table, item.row, preferredRuntime)
              : item.kind === "update"
                ? this.txUpdate(item.table, item.key, item.fn, preferredRuntime)
                : this.txDelete(item.table, item.key, preferredRuntime),
        );
        continue;
      }

      const lookupKey = item.kind === "update" || item.kind === "delete" ? item.key : undefined;
      const target = this.findTargetFor(item.table, preferredRuntime, lookupKey);
      const meta = target?.meta ?? this.resolveServerMeta(item.table);

      if (item.kind === "insert" || item.kind === "upsert") {
        const prepared = prepareInsertRow(meta, item.row);
        const cleaned = clean(prepared);
        const key = meta ? String(meta.getKey(cleaned)) : String(cleaned.id ?? "");
        const prevRow = readServerRow(name, key);
        const isUpdate = item.kind === "upsert" && prevRow !== undefined;
        const baseVersion = isUpdate ? baseVersionOf(meta, prevRow) : undefined;
        writeStage(name, key, cleaned);
        wireOps.push({
          table: name,
          op: isUpdate ? "update" : "insert",
          key,
          row: cleaned,
          ...(baseVersion !== undefined ? { baseVersion } : {}),
        });
        if (target) {
          touchedRuntimes.push({ runtime: target.runtime, key });
          optimisticApplies.push(() =>
            isUpdate
              ? this.txUpdate(item.table, key, () => cleaned, target.runtime)
              : this.txInsert(item.table, prepared, target.runtime),
          );
        }
      } else if (item.kind === "update") {
        const prevRow = readServerRow(name, item.key) ?? {};
        const baseVersion = baseVersionOf(meta, prevRow);
        const next = clean(item.fn(prevRow));
        writeStage(name, item.key, next);
        wireOps.push({
          table: name,
          op: "update",
          key: item.key,
          row: next,
          ...(baseVersion !== undefined ? { baseVersion } : {}),
        });
        if (target) {
          touchedRuntimes.push({ runtime: target.runtime, key: item.key });
          optimisticApplies.push(() => this.txUpdate(item.table, item.key, () => next, target.runtime));
        }
      } else {
        const baseVersion = baseVersionOf(meta, readServerRow(name, item.key));
        writeStage(name, item.key, null);
        wireOps.push({
          table: name,
          op: "delete",
          key: item.key,
          ...(baseVersion !== undefined ? { baseVersion } : {}),
        });
        if (target) {
          touchedRuntimes.push({ runtime: target.runtime, key: item.key });
          optimisticApplies.push(() => this.txDelete(item.table, item.key, target.runtime));
        }
      }
    }

    const localResults = localOps.map((run) => run());
    if (wireOps.length === 0) {
      return txResultFromPromise(Promise.all(localResults.map((r) => r.settled)));
    }

    const clientSeq = ++this.clientSeq;
    const epoch = this.sessionEpoch;
    const batchPromise = new Promise<unknown>((resolve, reject) => {
      this.pendingAcks.set(clientSeq, {
        resolve,
        reject,
        onReject: (cause) => {
          for (const { runtime, key } of touchedRuntimes) runtime.markRejected(key, cause);
        },
        onSuccess: () => {
          for (const { runtime, key } of touchedRuntimes) runtime.clearRejection(key);
        },
        table: "@batch",
        key: wireOps.map((o) => `${o.table}:${o.key}`).join(","),
        op: "batch",
        epoch,
      });
      this.notifyStatus();
      this.emitEvent({
        type: "mutation:send",
        clientSeq,
        table: "@batch",
        op: "update",
        key: wireOps.map((o) => `${o.table}:${o.key}`).join(","),
      });
      if (this.transportOnline) {
        this.activeMutationHolds.set(
          clientSeq,
          this.scheduler.acquireHold("mutation", "critical", false),
        );
      }
      try {
        this.transport.send({
          type: "mutateBatch",
          clientSeq,
          clientId: this.clientInstanceId,
          ops: wireOps,
        });
      } catch (error) {
        this.activeMutationHolds.get(clientSeq)?.();
        this.activeMutationHolds.delete(clientSeq);
        this.pendingAcks.delete(clientSeq);
        this.notifyStatus();
        reject(error);
      }
    });
    batchPromise.catch(() => {});

    const mirrorResults: TxResult[] = [];
    const prevBatch = this.activeBatchPromise;
    this.activeBatchPromise = batchPromise;
    try {
      for (const apply of optimisticApplies) {
        mirrorResults.push(apply());
      }
    } finally {
      this.activeBatchPromise = prevBatch;
    }

    return txResultFromPromise(
      Promise.all([
        batchPromise,
        ...localResults.map((r) => r.settled),
        ...mirrorResults.map((r) => r.settled),
      ]),
      mirrorResults,
    );
  }

  private txDelete(
    table: Table<any, any> | string,
    key: string,
    preferredRuntime?: MountRuntime,
  ): TxResult {
    this.assertWritableTxTarget(table);
    const direct = this.localOrNative(table);
    if (direct) {
      if (this.isLocalTable(table)) {
        const name = tableNameOf(table);
        this.localInsertionOrder.get(name)?.delete(key);
        this.cancelLocalTimer(name, key);
      }
      return attemptTx(() => direct.delete(key));
    }
    const target = this.findTargetFor(table, preferredRuntime, key);
    if (target) {
      target.runtime.clearRejection(key);
      return attemptTx(() => target.manual.collection.delete(key));
    }
    const meta = this.resolveServerMeta(table);
    const baseVersion = baseVersionOf(meta, meta ? this.findServerRow(meta, key) : undefined);
    return txResultFromPromise(
      this.sendMutation(undefined, tableNameOf(table), {
        op: "delete",
        key,
        ...(baseVersion !== undefined ? { baseVersion } : {}),
      }),
    );
  }

  private findServerRow(meta: TableMeta, key: string): AnyRow | undefined {
    for (const runtime of this.mounts.values()) {
      if (this.isUnadoptedPreload(runtime)) continue;
      const row = this.runtimeMirrorFor(runtime, meta.name)?.collection.get(key);
      if (row) return clean(row as AnyRow);
    }
    return undefined;
  }

  // ---- wire ---------------------------------------------------------------

  sendMutation(
    runtime: MountRuntime | undefined,
    meta: TableMeta | string,
    message: {
      readonly op: "insert" | "update" | "delete";
      readonly key: string;
      readonly row?: AnyRow;
      readonly baseVersion?: string | number;
    },
  ): Promise<unknown> {
    const table = typeof meta === "string" ? meta : meta.name;
    const clientSeq = ++this.clientSeq;
    const chainKey = `${table}:${message.key}`;
    let wireBaseVersion = message.baseVersion;
    let wireBaseClientSeq: number | undefined;
    const prevChain = this.pendingVersionChain.get(chainKey);
    if (message.op !== "insert" && wireBaseVersion !== undefined) {
      if (prevChain) {
        wireBaseVersion = prevChain.expectedVersion;
        wireBaseClientSeq = prevChain.lastClientSeq;
      }
      if (message.op === "update" && typeof wireBaseVersion === "number") {
        this.pendingVersionChain.set(chainKey, {
          expectedVersion: wireBaseVersion + 1,
          lastClientSeq: clientSeq,
        });
      } else if (message.op === "delete") {
        this.pendingVersionChain.delete(chainKey);
      }
    }
    const releaseChain = () => {
      if (this.pendingVersionChain.get(chainKey)?.lastClientSeq === clientSeq) {
        this.pendingVersionChain.delete(chainKey);
      }
    };
    const epoch = this.sessionEpoch;
    return new Promise((resolve, reject) => {
      this.pendingAcks.set(clientSeq, {
        resolve: (val) => {
          releaseChain();
          resolve(val);
        },
        reject: (err) => {
          releaseChain();
          reject(err);
        },
        ...(runtime
          ? {
              onReject: (cause) => runtime.markRejected(message.key, cause),
              onSuccess: () => runtime.clearRejection(message.key),
            }
          : {}),
        table,
        key: message.key,
        op: message.op,
        epoch,
      });
      this.notifyStatus();
      this.emitEvent({
        type: "mutation:send",
        clientSeq,
        table,
        op: message.op,
        key: message.key,
      });
      if (this.transportOnline) {
        this.activeMutationHolds.set(
          clientSeq,
          this.scheduler.acquireHold("mutation", "critical", false),
        );
      }
      try {
        this.transport.send({
          type: "mutate",
          clientSeq,
          clientId: this.clientInstanceId,
          table,
          op: message.op,
          key: message.key,
          ...(message.row !== undefined ? { row: message.row } : {}),
          ...(wireBaseVersion !== undefined ? { baseVersion: wireBaseVersion } : {}),
          ...(wireBaseClientSeq !== undefined ? { baseClientSeq: wireBaseClientSeq } : {}),
        });
      } catch (error) {
        releaseChain();
        this.activeMutationHolds.get(clientSeq)?.();
        this.activeMutationHolds.delete(clientSeq);
        this.pendingAcks.delete(clientSeq);
        this.notifyStatus();
        reject(error);
      }
    });
  }

  action<Input, Output>(
    actionDef: ActionDef<Input, Output>,
    input: Input,
  ): ActionResult<Output> {
    if (this.disposed) {
      const rejected = Promise.reject(new Error("Client is disposed"));
      rejected.catch(() => {});
      return {
        settled: rejected,
        then: (f, r) => rejected.then(f, r),
        catch: (r) => rejected.catch(r),
      };
    }
    const clientSeq = ++this.clientSeq;
    const epoch = this.sessionEpoch;
    const settled = new Promise<Output>((resolve, reject) => {
      // Register BEFORE transport.send so synchronous offline rejections resolve cleanly.
      this.pendingActions.set(clientSeq, {
        action: actionDef.name,
        epoch,
        resolve,
        reject,
      });
      this.notifyStatus();
      this.emitEvent({
        type: "action:send",
        clientSeq,
        action: actionDef.name,
      });
      if (this.transportOnline) {
        this.activeActionHolds.set(
          clientSeq,
          this.scheduler.acquireHold("mutation", "critical", false),
        );
      }
      try {
        this.transport.send({
          type: "action",
          clientSeq,
          clientId: this.clientInstanceId,
          action: actionDef.name,
          input,
          ...(actionDef.idempotent ? { idempotent: true } : {}),
        });
      } catch (error) {
        this.activeActionHolds.get(clientSeq)?.();
        this.activeActionHolds.delete(clientSeq);
        this.pendingActions.delete(clientSeq);
        this.notifyStatus();
        reject(error);
      }
    });
    settled.catch(() => {});
    return {
      settled,
      then: (onfulfilled, onrejected) => settled.then(onfulfilled, onrejected),
      catch: (onrejected) => settled.catch(onrejected),
    };
  }

  resetSession(options: ResetSessionOptions = {}): void {
    if (this.disposed) return;
    // Invalidate session generation & cancel all scheduled jobs/timers/permits FIRST!
    this.sessionEpoch += 1;
    this.scheduler.resetSession("session-reset");
    this.releaseAllPendingNetworkHolds();
    // Reject late callbacks from prior account / session before rebinding
    for (const [seq, pending] of [...this.pendingAcks]) {
      this.pendingAcks.delete(seq);
      pending.reject(new Error("Session reset before mutation settled"));
    }
    for (const [seq, pending] of [...this.pendingActions]) {
      this.pendingActions.delete(seq);
      pending.reject(new Error("Session reset before action settled"));
    }
    // 1. Evict ALL parked BFCache / preloaded cuts immediately (zero cross-user leakage!)
    for (const key of [...this.preloads.keys()]) {
      this.cancelPreload(key);
    }
    // 2. Clear hydration cache
    this.hydratedTables.clear();
    this.hydratedWatermark = 0n;
    this.pendingVersionChain.clear();
    this.rejectedCompiledViews.clear();

    // 3. Optionally wipe local tables and/or re-prefix persisted local storage
    const keepNames = new Set<string>();
    if (options.clearLocal && typeof options.clearLocal === "object") {
      for (const tbl of options.clearLocal.keep ?? []) {
        keepNames.add(tableNameOf(tbl));
      }
    }
    if (options.clearLocal) {
      for (const [name, coll] of this.localCollections) {
        const meta = this.localMetas.get(name);
        if (
          keepNames.has(name) ||
          this.externalLocalNames.has(name) ||
          (meta as { persistScope?: string } | undefined)?.persistScope === "device"
        ) {
          continue;
        }
        this.clearLocalTimers(name);
        this.localInsertionOrder.get(name)?.clear();
        for (const row of [...(coll.toArray as AnyRow[])]) {
          try {
            const k = meta ? String(meta.getKey(row)) : String(row.id ?? "");
            coll.delete(k);
          } catch {
            /* ignore */
          }
        }
        const singletonInfo = this.localSingletonInitials.get(name);
        if (singletonInfo) {
          try {
            coll.insert({
              ...singletonInfo.initial,
              [singletonInfo.keyColumn]: singletonInfo.key,
            } as any);
          } catch {
            /* ignore */
          }
        }
      }
      // Clear persisted storage AFTER resetting local collections so subscribeChanges
      // doesn't re-write default/empty rows back into the old storage key!
      for (const [name, handle] of this.persistenceHandles) {
        const meta = this.localMetas.get(name);
        if (keepNames.has(name) || (meta as { persistScope?: string } | undefined)?.persistScope === "device") continue;
        handle.clear();
      }
    }
    if (options.storagePrefix !== undefined) {
      for (const [name, handle] of this.persistenceHandles) {
        if (!keepNames.has(name)) handle.setPrefix(options.storagePrefix);
      }
    }

    // 4. Clear server mirror caches & resubscribe all active cuts under the new session
    for (const runtime of [...this.mounts.values()]) {
      if (!this.isUnadoptedPreload(runtime)) runtime.resetForSession();
    }

    // 5. Trigger transport reconnect if supported (e.g. SSE with updated auth cookie/header)
    const reconnect = (this.transport as { reconnect?: () => void }).reconnect;
    if (typeof reconnect === "function") {
      try {
        reconnect();
      } catch {
        /* ignore */
      }
    }

    this.notifyStatus();
    this.emitEvent({ type: "session:reset" });
  }

  private sendPresence(room: string, op: "join" | "update" | "leave", data?: AnyRow): void {
    sendSafe(this.transport, {
      type: "presence",
      room,
      peerId: this.clientInstanceId,
      op,
      ...(data ? { data } : {}),
    });
  }

  presence<TData extends Record<string, unknown> = Record<string, unknown>>(
    room: string,
    initialData: TData = {} as TData,
  ): PresenceRoomHandle<TData> {
    let state = this.presenceRooms.get(room);
    if (!state) {
      state = { peers: new Map(), listeners: new Set(), ownData: { ...initialData }, joined: false };
      this.presenceRooms.set(room, state);
    } else {
      state.ownData = { ...state.ownData, ...initialData };
    }
    const peerId = this.clientInstanceId;
    state.peers.set(peerId, { ...state.ownData });
    if (!state.joined) {
      state.joined = true;
      this.sendPresence(room, "join", { ...state.ownData });
    }
    const subscribePeers = (listener: (peers: ReadonlyMap<string, Readonly<TData>>) => void) => {
      state!.listeners.add(listener as any);
      return () => state!.listeners.delete(listener as any);
    };
    const readPeers = () => new Map(state!.peers) as ReadonlyMap<string, Readonly<TData>>;
    const peersLive = createLiveValue<ReadonlyMap<string, Readonly<TData>>>(
      readPeers,
      subscribePeers,
    );
    const countLive = createLiveValue<number>(
      () => state!.peers.size,
      (l) => subscribePeers((m) => l(m.size)),
    );
    return {
      room,
      peerId,
      peers: peersLive,
      count: countLive,
      list: () => [...peersLive().values()],
      others: () => {
        const out: Readonly<TData>[] = [];
        for (const [id, data] of peersLive()) {
          if (id !== peerId) out.push(data);
        }
        return out;
      },
      set: (partial) => {
        if (this.disposed) return;
        state!.ownData = { ...state!.ownData, ...partial };
        state!.peers.set(peerId, { ...state!.ownData });
        this.sendPresence(room, "update", { ...state!.ownData });
        const snap = new Map(state!.peers);
        for (const l of [...state!.listeners]) l(snap);
      },
      subscribe: subscribePeers,
      leave: () => {
        if (!state!.joined) return;
        state!.joined = false;
        state!.peers.delete(peerId);
        this.sendPresence(room, "leave");
        const snap = new Map(state!.peers);
        for (const l of [...state!.listeners]) l(snap);
        if (state!.listeners.size === 0) this.presenceRooms.delete(room);
      },
    };
  }

  private handlePresenceFrame(room: string, frame: DeltaFrame): void {
    const state = this.presenceRooms.get(room);
    if (!state) return;
    for (const delta of frame.deltas) {
      const peerId = delta.path[0];
      if (!peerId) continue;
      if (delta.weight === -1) {
        state.peers.delete(peerId);
      } else if (AsyncResult.isSuccess(delta.value)) {
        state.peers.set(peerId, clean((delta.value.value ?? {}) as AnyRow));
      }
    }
    const snap = new Map(state.peers);
    for (const l of [...state.listeners]) l(snap);
  }

  private handlePlanFallbackFrame(frame: DeltaFrame): void {
    for (const delta of frame.deltas) {
      const cutId = delta.path[0];
      const viewName = delta.path[1];
      if (viewName) this.rejectedCompiledViews.add(viewName);
      if (cutId) {
        for (const poolEntry of [...this.physicalCutPool.values()]) {
          if (poolEntry.runtime.cutId === cutId) {
            poolEntry.fingerprintRejected = true;
            for (const fallback of [...poolEntry.subsumedFallbacks]) {
              fallback();
            }
          }
        }
      }
    }
  }

  private onServerMessage(message: ServerMessage): void {
    if (this.disposed) return;
    if (!message || (message as any).type !== "frame") return;
    const frame = message.frame;
    if (frame.capabilities !== undefined) {
      this.scheduler.recordServerCapabilities(frame.capabilities);
    }
    if (frame.cutId === "@ack") {
      this.handleAck(frame);
      return;
    }
    if (frame.cutId === "@action") {
      this.handleActionFrame(frame);
      return;
    }
    if (frame.cutId === "@planFallback") {
      this.handlePlanFallbackFrame(frame);
      return;
    }
    if (frame.cutId === "@resync") {
      this.scheduler.resetSession("resync");
      for (const key of [...this.preloads.keys()]) {
        this.cancelPreload(key);
      }
      for (const runtime of [...this.mounts.values()]) {
        if (!this.isUnadoptedPreload(runtime)) runtime.resubscribe();
      }
      return;
    }
    if (frame.cutId.startsWith("@presence:")) {
      this.handlePresenceFrame(frame.cutId.slice("@presence:".length), frame);
      return;
    }
    const runtime = this.mounts.get(frame.cutId);
    if (!runtime) return;
    runtime.handleFrame(frame);
    this.scheduler.onFrameApplied(frame.cutId, frame);
  }

  private ackMeta(delta: Delta<any, any>): { ok: boolean; conflict?: true; errorTag?: string } {
    const ok = delta.weight === 1 && AsyncResult.isSuccess(delta.value);
    if (ok || !AsyncResult.isFailure(delta.value)) return { ok };
    const err = causeError(delta.value.cause as Cause.Cause<unknown>);
    return {
      ok,
      ...(isIvmConflictError(err) ? { conflict: true as const } : {}),
      ...(err && typeof err === "object" && "_tag" in err ? { errorTag: String((err as { _tag?: unknown })._tag) } : {}),
    };
  }

  private handleAck(frame: DeltaFrame): void {
    if (frame.clientId !== undefined && frame.clientId !== this.clientInstanceId) return;
    for (const delta of frame.deltas) {
      const seq = delta.ackClientSeq;
      if (seq === undefined) continue;
      this.activeMutationHolds.get(seq)?.();
      this.activeMutationHolds.delete(seq);
      const pending = this.pendingAcks.get(seq);
      if (!pending) continue;
      this.pendingAcks.delete(seq);
      if (pending.epoch !== this.sessionEpoch) continue;
      this.notifyStatus();
      const meta = this.ackMeta(delta);
      this.emitEvent({
        type: "mutation:ack",
        clientSeq: seq,
        table: pending.table,
        op: pending.op,
        key: pending.key,
        watermark: frame.watermark,
        ...meta,
      });
      if (meta.ok) {
        const val = (delta.value as AsyncResult.Success<unknown, unknown>).value;
        pending.onSuccess?.(val);
        pending.resolve(val);
      } else if (AsyncResult.isFailure(delta.value)) {
        const cause = delta.value.cause as Cause.Cause<unknown>;
        pending.onReject?.(cause);
        pending.reject(causeError(cause));
      } else {
        pending.resolve(undefined);
      }
    }
  }

  private handleActionFrame(frame: DeltaFrame): void {
    if (frame.clientId !== undefined && frame.clientId !== this.clientInstanceId) return;
    this.noteWatermark(frame.watermark);
    for (const delta of frame.deltas) {
      const seq = delta.ackClientSeq;
      if (seq === undefined) continue;
      this.activeActionHolds.get(seq)?.();
      this.activeActionHolds.delete(seq);
      const pending = this.pendingActions.get(seq);
      if (!pending) continue;
      this.pendingActions.delete(seq);
      if (pending.epoch !== this.sessionEpoch) continue;
      this.notifyStatus();
      const meta = this.ackMeta(delta);
      this.emitEvent({
        type: "action:ack",
        clientSeq: seq,
        action: pending.action,
        watermark: frame.watermark,
        ...meta,
      });
      if (meta.ok) {
        pending.resolve((delta.value as AsyncResult.Success<unknown, unknown>).value);
      } else if (AsyncResult.isFailure(delta.value)) {
        pending.reject(causeError(delta.value.cause as Cause.Cause<unknown>));
      } else {
        pending.resolve(undefined);
      }
    }
  }

  activeCuts(): number {
    return this.mounts.size;
  }

  pendingMutations(): number {
    return this.pendingAcks.size + this.pendingActions.size;
  }

  inspect(): ClientInspectSnapshot {
    const localTables: Record<string, number> = {};
    const localTableDetails: Array<{
      readonly name: string;
      readonly sourceId: string;
      readonly ownership: SourceOwnership;
      readonly readiness: string;
      readonly execution: "client";
      readonly rows: number;
      readonly persist: boolean | string;
      readonly broadcast: boolean;
      readonly singleton: boolean;
      readonly sampleRows?: ReadonlyArray<unknown>;
    }> = [];
    for (const [name, c] of this.localCollections) {
      const rows = (c as any).size ?? c.toArray.length;
      localTables[name] = rows;
      const meta = this.localMetas.get(name);
      const isSingleton = Boolean(meta?.singleton);
      const ownership = this.sourceOwnership.get(name) ?? (this.externalLocalNames.has(name) ? "borrowed" : "owned");
      const readiness = String((c as { status?: string }).status ?? "ready");
      localTableDetails.push({
        name,
        sourceId: (c as { id?: string }).id || name,
        ownership,
        readiness,
        execution: "client",
        rows,
        persist: meta?.persist ?? false,
        broadcast: Boolean(meta?.broadcast),
        singleton: isSingleton,
        get sampleRows() {
          const allRows = c.toArray as AnyRow[];
          return allRows.slice(0, 25).map((r) => {
            const cleaned = cleanRow(r);
            if (isSingleton && cleaned && typeof cleaned === "object" && (cleaned as any).id === "singleton") {
              const { id: _ignored, ...rest } = cleaned as Record<string, unknown>;
              return rest;
            }
            return cleaned;
          });
        },
      });
    }
    return {
      lastWatermark: this.lastWatermark,
      status: {
        online: this.transportOnline,
        queuedMutations: this.transportQueued,
        pendingMutations: this.pendingAcks.size,
        activeCuts: this.mounts.size,
        watermark: this.lastWatermark,
      },
      activeCuts: [...this.mounts.values()].map((r) => ({
        cutId: r.cutId,
        view: r.view.name,
        params: r.params(),
        watermark: r.watermark,
        plan: r.plan,
        stats: r.stats(),
        get sampleRows() {
          return r.sampleRows(25);
        },
      })),
      derivedViews: getClientDerivedSnapshots(this),
      pendingMutations: [...this.pendingAcks.entries()].map(([clientSeq, p]) => ({
        clientSeq,
        table: p.table,
        op: p.op,
        key: p.key,
      })),
      localTables,
      localTableDetails,
      preloadCount: this.preloads.size + this.scheduler.parkedCount,
      scheduler: this.scheduler.inspect(),
    };
  }

  private startCleanupOnce(): Promise<void> {
    if (!this.cleanupPromise) {
      this.cleanupPromise = this.ownsDbClient
        ? Promise.resolve().then(() => this.dbClient.cleanup())
        : Promise.resolve();
    }
    return this.cleanupPromise;
  }

  private tearDownSync(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.scheduler.dispose();
    this.releaseAllPendingNetworkHolds();
    this.foregroundCuts.clear();
    this.clearLocalTimers();
    this.localInsertionOrder.clear();
    for (const key of [...this.preloads.keys()]) this.cancelPreload(key);
    for (const ctrl of [...this.activeManagedControllers]) ctrl.dispose();
    this.activeManagedControllers.clear();
    for (const adapter of [...this.mergedAdapters]) adapter.dispose();
    this.mergedAdapters.clear();
    this.physicalCutPool.clear();
    this.rejectedCompiledViews.clear();
    for (const runtime of [...this.mounts.values()]) runtime.dispose();
    for (const [room, state] of [...this.presenceRooms]) {
      if (state.joined) this.sendPresence(room, "leave");
      state.listeners.clear();
    }
    this.presenceRooms.clear();
    this.mounts.clear();
    unsubscribeOf(this.transportUnsub);
    for (const unsub of this.localUnsubs.splice(0)) unsub();
    for (const hook of this.disposeHooks.splice(0)) {
      try {
        hook();
      } catch {
        /* ignore */
      }
    }
    for (const stream of this.localStreams.values()) stream.dispose();
    if (this.ownSubmissionTracker) {
      this.ownSubmissionTracker.dispose();
      this.ownSubmissionTracker = undefined;
    }
    this.localStreams.clear();
    this.statusListeners.clear();
    this.pendingAcks.clear();
    this.pendingVersionChain.clear();
    this.pendingActions.clear();
    this.persistenceHandles.clear();
    this.eventListeners.clear();
    for (const [name, c] of this.localCollections) {
      if (!this.externalLocalNames.has(name)) safeCleanupCollection(c as any);
    }
    this.localCollections.clear();
    this.externalLocalNames.clear();
    this.sourceOwnership.clear();
    this.sourceObjects.clear();
  }

  dispose(): void {
    this.tearDownSync();
    this.startCleanupOnce().catch(() => {});
  }

  disposeAsync(): Promise<void> {
    this.dispose();
    return this.startCleanupOnce();
  }
}

export function createClient(config: ClientConfig): IvmClient {
  return new ClientRuntime(config);
}
