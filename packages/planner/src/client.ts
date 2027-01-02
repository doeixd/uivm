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
  type NativeSource,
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
  createExposedStream,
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
  compactObj,
  isScheduledPreloadOptions,
  priorityRank,
  type ClientSchedulerConfig,
  type PreloadHandle,
  type PreloadOptions,
  type Priority,
  type PriorityScopeHandle,
  type ScheduledPreloadOptions,
  warmCompletion,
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
import { DetailIndex, type AutoDetail, type ResolvedDetail, type ResolveDetailOptions } from "./detail-runtime.js";
import type { ProjectionReuse } from "./projection-wire.js";
import type { ListDetailDef } from "./list-detail.js";
import type { ViewRowOf } from "./surface.js";
import type { BindListDetailOptions, ListDetailBinding, ListDetailRouter } from "./list-detail-warming.js";
import type { ActionDef } from "./action.js";
import {
  createSubmissionTracker,
  getClientSubmissionTracker,
  type PendingSelectors,
  type SubmissionSelectors,
  type SubmissionTracker,
} from "./commands-and-tracking.js";
import type { LocalPersistenceHandle } from "./sync.js";
import { canonicalParams } from "./canonical-params.js";
import { CoverageIndex, queryCoverage, seedBatch, liveBatch, type QueryCoverage } from "./coverage.js";
import { observers as warmObservers, payloads, type WarmObserver } from "./warming-signals.js";
export type { QueryCoverage } from "./coverage.js";
import type { BatchMutationOp, ClientMessage, ServerMessage, Transport } from "./transport.js";

type AnyRow = Record<string, any>;
import { AtomicOverlays } from "./atomic-overlay.js";
import type { AtomicChanges, AtomicTable, AtomicStep, AtomicTx, AtomicWire } from "./atomic.js";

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
  readonly operationId?: string;
  readonly retry?: () => AtomicTx;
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
  atomic<T extends AtomicTable>(table: T, key: string, changes: AtomicChanges<NoInfer<T>>): void;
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
  atomic<T extends AtomicTable>(table: T, key: string, changes: AtomicChanges<NoInfer<T>>): AtomicTx;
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

export interface WindowPrefetchOptions {
  readonly priority?: Priority;
}

export interface WarmWindowOptions {
  readonly maxRows: number;
  readonly chunkSize?: number;
  readonly priority?: Priority;
  readonly signal?: AbortSignal;
}

export interface MountedView<RowType = unknown> {
  /** Set this mounted consumer's visibility, or omit it to release the owner. */
  setDemand?(owner: () => void, visible?: boolean): void;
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
  prefetchMore(delta: number, options?: WindowPrefetchOptions): void;
  /**
   * Cooperatively warms this mounted view's hidden buffer up to `maxRows` in `chunkSize`
   * chunks (default 50) at `priority` (default `"background"`) without shifting visible rows
   * or setting `expanding(true)` until `loadMore(delta)` is called.
   */
  warmWindow(options: WarmWindowOptions): PreloadHandle;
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
      readonly batchSource?: string;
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
      readonly payloadBytes?: number;
      readonly cutId: string;
      readonly view: string;
      readonly watermark: bigint;
      readonly deltaCount: number;
    }
  | {
      readonly type: "mutation:send";
      readonly atomicTargets?: readonly { kind: "row"; table: string; key: string; fields: string[] }[];
      readonly operationId?: string;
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
  readonly warming?: readonly ReturnType<WarmObserver["snapshot"]>[];
  readonly lastWatermark: bigint;
  readonly status: ClientStatus;
  readonly activeCuts: ReadonlyArray<{
    readonly cutId: string;
    readonly view: string;
    readonly params: Params;
    readonly watermark: bigint;
    readonly plan: CutPlan;
    readonly stats: MountStats;
    readonly confirmedRows: number;
    readonly targetRows?: number;
    readonly expanding: boolean;
    readonly hasMore: boolean;
    readonly freshness: "live" | "loading" | "stale";
    readonly role: "foreground" | "preload" | "parked";
    readonly demand?: { readonly owners: number; readonly visible: number; readonly priority: Priority };
    readonly error?: string;
    readonly sampleRows?: ReadonlyArray<unknown>;
  }>;
  readonly derivedViews: ReadonlyArray<DerivedInspectSnapshot>;
  readonly atomicOperations: readonly import("./atomic.js").AtomicOperation[];
  readonly pendingMutations: ReadonlyArray<{
    readonly clientSeq: number;
    readonly kind: "mutation" | "action";
    readonly table: string;
    readonly op: string;
    readonly key: string;
    readonly createdAt: number;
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
  /** Last observed coverage and active warm leases, without reading user accessors. */
  readonly listDetails?: ReturnType<DetailIndex["inspect"]>;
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
  /** Share scheduled work for equal view parameters. Each caller owns a separate handle. */
  demand(view: AnyViewDef<any> | string, params?: Params | ReactiveParamInput,
    options?: ScheduledPreloadOptions & { reason?: import("./scheduler.js").DemandReason }): PreloadHandle;
  readonly tx: ClientTx;
  readonly lastWatermark: bigint;
  /** Inspect exact, batched, hydrated, or projected coverage without starting a query. */
  coverage<V extends ViewDef<any, any>>(view: V, params?: ReactiveParamInput): QueryCoverage<Extract<keyof ViewRowOf<V>, string>, ViewRowOf<V>>;
  coverage(view: string, params?: ReactiveParamInput): QueryCoverage;
  /** Reuse a confirmed projection while a borrowed detail mount validates membership. */
  resolveDetail<N extends ListDetailDef<any, any, any>>(definition: N, options: ResolveDetailOptions<N>): ResolvedDetail<N>;
  resolveViewDetail<D extends ViewDef<any, any>>(view: D, options: ResolveDetailOptions<AutoDetail<D>>): ResolvedDetail<AutoDetail<D>>;
  bindListDetail<L extends ViewDef<any, any>, D extends ViewDef<any, any>, P extends object, R extends ListDetailRouter = ListDetailRouter>(
    definition: ListDetailDef<L, D, P>, options: BindListDetailOptions<ViewRowOf<L>, R>,
  ): ListDetailBinding<ViewRowOf<L>>;
  clearPreviews(): void;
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
  mount<
    BaseRow, OutRow,
    TWith extends Record<string, ViewDef<any, any> | NativeSource> = any,
    TState extends Record<string, LocalSingleton<any>> = any,
  >(
    view: DerivedViewDef<BaseRow, OutRow, TWith, TState>,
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
  /** Read a cached row without adopting the cut or extending its lifetime. */
  peekParkedRow(cutId: string, key: string): unknown;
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
  /** Opt in to validated projection reuse on compatible, uncompiled subscriptions. */
  readonly projectionReuse?: ProjectionReuse;
  /** Optional priority-aware background preload scheduler & warm cache configuration. */
  readonly scheduler?: ClientSchedulerConfig;
  /** Optional zero-overhead observability / DevTools hook. */
  readonly onEvent?: (event: ClientDevEvent) => void;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const clean = cleanRow;

const tryCall = (fn?: () => void): void => {
  if (!fn) return;
  try {
    fn();
  } catch {
    /* ignore */
  }
};

const notifySet = <T>(set: ReadonlySet<(v: T) => void>, value: T): void => {
  for (const l of [...set]) tryCall(() => l(value));
};

const hasReactiveFn = (o?: ReactiveParamInput): boolean =>
  Boolean(o && Object.values(o).some((v) => typeof v === "function"));

const unsubscribeOf = (sub: any): void => {
  if (!sub) return;
  tryCall(typeof sub === "function" ? sub : typeof sub.unsubscribe === "function" ? () => sub.unsubscribe() : undefined);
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

const setTimeoutUnref = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
  const timer = setTimeout(fn, ms);
  (timer as { unref?: () => void }).unref?.();
  return timer;
};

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

const mapEntries = <A, E>(keys: readonly string[], map: ReadonlyMap<string, Entry<A, E>>) => {
  const out = new Map<string, Entry<A, E>>();
  for (const k of keys) {
    const e = map.get(k);
    if (e) out.set(k, e);
  }
  return out;
};

const mapValues = <A, E>(keys: readonly string[], map: ReadonlyMap<string, Entry<A, E>>) => {
  const out: A[] = [];
  for (const k of keys) {
    const e = map.get(k);
    if (e && AsyncResult.isSuccess(e)) out.push(e.value);
  }
  return out;
};

const mapValue = <A, E>(map: ReadonlyMap<string, Entry<A, E>>, key: string): A | undefined => {
  const e = map.get(key);
  return e && AsyncResult.isSuccess(e) ? e.value : undefined;
};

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
    return this.disposed ? new Map() : mapEntries(this.keysFromCollection(), this.entriesMap);
  }

  values(): readonly A[] {
    trackLiveStream(this);
    return this.disposed ? [] : mapValues(this.keysFromCollection(), this.entriesMap);
  }

  value(key: string): A | undefined {
    trackLiveStream(this);
    return this.disposed ? undefined : mapValue(this.entriesMap, key);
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

const getOr = <K, V>(map: Map<K, V>, key: K, make: () => V): V => {
  let v = map.get(key);
  if (v === undefined) map.set(key, (v = make()));
  return v;
};

const actionResultOf = <Output>(settled: Promise<Output>): ActionResult<Output> => {
  settled.catch(() => {});
  return {
    settled,
    then: (f, r) => settled.then(f, r),
    catch: (r) => settled.catch(r),
  };
};

const EMPTY_STATS: MountStats = {
  active: false,
  entries: 0,
  visible: 0,
  nestedStreams: 0,
  nestedEntries: 0,
  mirrorRows: 0,
  resultRows: 0,
  fullScans: 0,
};

const STALE_COVERAGE: ViewCoverage = {
  confirmedRows: 0,
  hasMore: false,
  complete: false,
  freshness: "stale",
  partial: false,
};

function recordFrameOp(map: Map<string, FrameOp>, key: string, delta: Delta<any, any>): void {
  const op = getOr<string, FrameOp>(map, key, () => ({ weight: 0 }));
  op.weight += delta.weight;
  if (delta.weight === 1) {
    if (AsyncResult.isSuccess(delta.value)) op.insert = clean(delta.value.value as AnyRow);
  } else {
    op.retract = delta.value;
  }
}

function applyMirrorOps(
  mirror: ManualCollection | undefined,
  ops: Map<string, FrameOp>,
  presentByMirror?: Map<ManualCollection, Set<string>>,
): void {
  if (!mirror || ops.size === 0) return;
  const present = presentByMirror ? getOr(presentByMirror, mirror, () => new Set()) : undefined;
  const changes: Array<
    | { readonly type: "insert" | "update"; readonly key: string; readonly value: AnyRow }
    | { readonly type: "delete"; readonly key: string }
  > = [];
  for (const [key, op] of ops) {
    if (op.weight >= 0 && op.insert !== undefined) {
      present?.add(key);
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

  readonly #client: ClientRuntime;
  readonly #_aSide = new Map<string, ManualCollection>();
  readonly #_fInc = new Map<string, { mirror: ManualCollection; meta: TableMeta }>();
  readonly #_iRef = new Map<string, Map<string, Set<string>>>();
  readonly #_vMir: Array<{
    readonly manual: ManualCollection;
    readonly unsub: () => void;
    readonly ownedMount?: MountedView<any>;
  }> = [];
  #_pStop: (() => void) | undefined;
  private _pm?: {
    readonly manual: ManualCollection;
    readonly tableName: string;
    readonly key: string;
    readonly keyColumn: string;
    readonly initial: AnyRow;
  };
  readonly #resultSub: any;
  readonly #rootSub: any;
  readonly #exposed = new Map<string, Entry<RowType, unknown>>();
  readonly #rKey2Key = new Map<string, string>();
  readonly #key2RKey = new Map<string, string>();
  readonly #key2Root = new Map<string, string>();
  readonly #_pKeys = new Set<string>();
  readonly #_bufC: any[] = [];
  readonly #_refS = new Set<string>();
  readonly #_oCol: readonly string[] | null;
  #_wKeys: readonly string[] | undefined;
  #orderVer = 0;
  #_cKeys: readonly string[] | undefined;
  #_cVer = -1;
  readonly #listeners = new Set<(deltas: readonly Delta<RowType, unknown>[]) => void>();
  readonly #_oLs = new Set<(entry: Entry<RowType, unknown> | undefined) => void>();
  readonly #_cLs = new Set<(count: number) => void>();
  readonly #_lLs = new Set<(loading: boolean) => void>();
  readonly #_mLs = new Set<(hasMore: boolean) => void>();
  readonly #_eLs = new Set<(expanding: boolean) => void>();
  #_lOne: Entry<RowType, unknown> | undefined;
  #_lCnt = 0;
  #_lVal = false;
  #_mVal = false;
  readonly #rejections = new Map<string, Cause.Cause<unknown>>();
  readonly #nested = new Map<string, Map<string, CollectionLiveStream>>();
  #_nCnt = 0;

  #currentParams: Params;
  #paramEpoch = 0;
  #_lim?: number;
  #_pLim?: number;
  #_cLim?: number;
  #_rLim?: number;
  #_sMore = false;
  #_conf = false;
  #detailFailed = false;
  #projectionOffered = false;
  #projectionPending = false;

  detailPhysical(): MountRuntime { return this.sharedPhysical?.runtime ?? this; }

  #owners?: Map<() => void, boolean>;
  #visibleOwners = 0;
  #ownerPriority: Priority = "user-visible";
  setDemand(owner: () => void, visible?: boolean): void {
    if (this.#disposed) return;
    if (this.sharedPhysical) return this.sharedPhysical.runtime.setDemand(owner, visible);
    const previous = this.#owners?.get(owner);
    if (previous === visible) return;
    this.#visibleOwners += visible ? 1 : previous ? -1 : 0;
    if (visible === undefined) this.#owners?.delete(owner);
    else (this.#owners ??= new Map()).set(owner, visible);
    this.syncDemand();
  }

  syncDemand() {
    const pending = !!this.#owners?.size && this.#_lVal;
    const navigating = this.#client.navigating(this, pending);
    const next = !this.#owners?.size ? "user-visible" :
      pending && navigating ? "critical" :
      this.#visibleOwners ? "user-visible" : "background";
    if (next !== this.#ownerPriority) this.sendPriority(this.#ownerPriority = next);
  }

  #releaseDemand() {
    if (!this.#owners) return;
    for (const end of [...this.#owners.keys()]) tryCall(end);
    if (this.#ownerPriority === "critical") this.#client.navigating(this, false);
    this.#owners = undefined;
    this.#visibleOwners = 0;
    this.#ownerPriority = "user-visible";
  }

  foreground() { return this.#client.hasForegroundLease(this.cutId); }

  hasRejections() { return this.#rejections.size > 0; }

  hasOverlay() {
    return this.#_pKeys.size || this.#client.pendingFor(this) ||
      this.allMirrors().some(m => m.collection._optimisticOverlaySize() ||
        (m.meta.atomic && this.#client.atomic.hasTable(m.meta.name)));
  }

  detailHydrated(): boolean { return this.#_reconc && !this.#_awP; }

  detailPhase(): "disposed" | "waiting" | "failed" | "confirmed" {
    if (this.#disposed) return "disposed";
    if (this.sharedPhysical) return this.sharedPhysical.runtime.detailPhase();
    if (this.#detailFailed) return "failed" as const;
    return this.#_conf && !this.#_awP && !this.#_awS && !this.#_lVal ? "confirmed" as const : "waiting" as const;
  }

  detailEntry(key: string) { return this.#exposed.get(key); }

  #_initFl = false;
  #_reconc = false;
  #_flWin = false;
  #_flPref = false;
  #_pWin?: {
    readonly requestId: number;
    readonly paramEpoch: number;
    readonly requestedLimit: number;
    priority: Priority;
  };
  #_wSeq = 0;
  #_follow = true;
  #holds: Partial<Record<"sub" | "param" | "page", () => void>> = {};
  #paramWaiting = false;
  #_awP = false;
  #_awS = false;
  private _wm = 0n;
  #disposed = false;
  #_appF = false;
  private readonly sharedPhysical?: {
    readonly runtime: MountRuntime;
    readonly release: () => void;
  };
  readonly #_bypP: boolean;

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
    this.#client = client;
    this.view = view;
    this.plan = view.plan;
    this.cutId = cutId;
    this.sharedPhysical = sharedPhysical;
    this.#_bypP = bypassCompiledPlan;
    this._wm = client.getHydratedWatermark();
    this.#currentParams = initialParams ?? client.computeParamsFor(view);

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
    const allowHydration =
      !sharedPhysical &&
      client.canUseHydration(view, this.#currentParams, subscribeOpts?.isWarmSpeculative);

    this.remote = !sharedPhysical && (this.plan.placement !== "local" || false);
    if (sharedPhysical) {
      this.rootMirror = sharedPhysical.runtime.rootMirror;
    } else {
      this.rootMirror = this.#createServerMirror(rootMeta, `ivm:${cutId}:root:${rootMeta.name}`, allowHydration);
    }
  const createMirror = (
    tbl: string,
    tag: string,
    sharedMap: Map<string, ManualCollection> | undefined,
    localMap: Map<string, ManualCollection>,
  ): ManualCollection | undefined => {
    if (sharedMap) return sharedMap.get(tbl);
    const ex = localMap.get(tbl);
    if (ex) return ex;
    const meta = client.tableMeta(view, tbl);
    if (!meta) return undefined;
    const m = this.#createServerMirror(meta, `ivm:${cutId}:${tag}:${meta.name}`, allowHydration);
    localMap.set(tbl, m);
    return m;
  };
  if (!this.plan.serverAggregate) {
      for (const j of this.plan.server.joins) {
        if (j.kind !== "server") continue;
        const m = createMirror(j.table, `side:${j.alias}`, sharedPhysical?.runtime.sideMirrors, this.sideMirrors);
        if (m) {
          this.sideMirrors.set(j.table, m);
          this.#_aSide.set(j.alias, m);
        }
      }
      for (const inc of this.plan.server.includes) {
        if (inc.kind !== "server") continue;
        const meta = client.tableMeta(view, inc.table);
        const m = meta ? createMirror(inc.table, `include:${inc.field}`, sharedPhysical?.runtime.includeMirrors, this.includeMirrors) : undefined;
        if (m && meta) {
          this.includeMirrors.set(inc.table, m);
          this.#_fInc.set(inc.field, { mirror: m, meta });
        }
      }
      if (!sharedPhysical) {
        for (const tableDef of Object.values(view.tables) as unknown[]) {
          const meta = getTableMeta(tableDef as Table<any, any, any>);
          if (meta.kind !== "server" || meta.name === rootMeta.name || this.sideMirrors.has(meta.name) || this.includeMirrors.has(meta.name) || this.extraMirrors.has(meta.name)) continue;
          this.extraMirrors.set(meta.name, this.#createServerMirror(meta, `ivm:${cutId}:extra:${meta.name}`, allowHydration));
        }
      }
    }
    this.remote =
      !sharedPhysical &&
      (this.plan.placement !== "local" ||
        !!(this.sideMirrors.size + this.includeMirrors.size + this.extraMirrors.size));

    const bound: Record<string, Collection<any, any>> = {};
    for (const [key, tableDef] of Object.entries(view.tables) as Array<[string, AnyTableSource]>) {
      if (isComposableViewSource(tableDef)) {
        const vm = this.#_attachView(tableDef, key);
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
        const seedRow = this.#_pmRow(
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
        this._pm = {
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
      if (coll) bound[key] = client.atomic.displays.get(coll) ?? coll;
    }

    this.#_follow = !isolateParams;
    this.#_lim = subscribeOpts?.window?.limit ?? this.plan.server.limit?.count;
    this.#_rLim = subscribeOpts?.window?.limit ?? this.#_lim;

    const makeLive = (id: string, query: any) => {
      const c = createLiveQueryCollection({ id, query, autoIndex: "eager", defaultIndexType: BasicIndex } as any) as unknown as Collection<any, string>;
      (c as any).startSyncImmediate?.();
      return c;
    };
    let capturedOrderBy: any[] = [];
    if (this.plan.serverAggregate) {
      if (this.plan.client.orderBy.length === 0) {
        this.result = this.rootMirror.collection;
      } else {
        const aggRef = new IR.CollectionRef(this.rootMirror.collection as never, this.plan.rootAlias);
        const aggOrder = this.plan.client.orderBy.map((o: any) => {
          const path = o.expression?.path ?? [];
          return {
            expression: new IR.PropRef([this.plan.rootAlias, String(path[path.length - 1])], this.plan.rootAlias, aggRef.bindingId),
            compareOptions: o.compareOptions,
          };
        });
        capturedOrderBy = aggOrder;
        this.result = makeLive(`ivm:${cutId}:agg`, new BaseQueryBuilder({ from: aggRef, orderBy: aggOrder } as never));
      }
    } else {
      this.result = makeLive(`ivm:${cutId}:result`, (q: InitialQueryBuilder) => {
        const builder = (view.query as any)(q, bound);
        try {
          const ir = (builder as { _getQuery?: () => any })._getQuery?.();
          if (ir) {
            const hasOrder = Boolean(ir.orderBy?.length);
            if (hasOrder) capturedOrderBy = ir.orderBy;
            if (ir.limit != null) {
              const rootAlias = ir.from?.alias ?? this.plan.rootAlias;
              const serverEnforcesLimit =
                this.plan.server.limit !== undefined &&
                this.plan.client.where.length === 0 &&
                this.plan.server.joins.length === 0 &&
                ir.offset == null;
              if (!hasOrder || serverEnforcesLimit) {
                capturedOrderBy = hasOrder
                  ? ir.orderBy
                  : [
                      {
                        expression: new IR.PropRef([rootAlias, this.rootMeta.keyColumn], rootAlias, ir.from?.bindingId),
                        compareOptions: { direction: "asc", nulls: "first" },
                      },
                    ];
                return new BaseQueryBuilder({
                  ...ir,
                  limit: serverEnforcesLimit ? undefined : ir.limit,
                  orderBy: capturedOrderBy,
                });
              }
            }
          }
        } catch {
          /* fall through */
        }
        return builder;
      });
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
    this.#_oCol = orderCols;

    this.rows = createExposedStream<RowType>(
      () => this.#orderedKeys(),
      (key) => this.#exposed.get(key),
      () => this.#disposed,
      this.#listeners,
      () => this.dispose(),
      undefined,
      () => this.#orderVer,
    );

    const lv = <T>(read: () => T, fb: T, set: Set<(v: T) => void>) =>
      createLiveValue<T>(() => (this.#disposed ? fb : read()), (l) => (set.add(l), () => set.delete(l)));
    this.one = lv(() => this.#firstEntry(), undefined, this.#_oLs);
    this.count = lv(() => this.#exposed.size, 0, this.#_cLs);

    const hydratedRoot = this.remote && allowHydration && client.isTableHydrated(this.rootMeta.name);
    this.#_conf = !this.remote;
    this.#_reconc = hydratedRoot;
    this.#_lVal = this.remote && !hydratedRoot;
    this.#_sMore =
      this.#_lim !== undefined && this.rootMirror.collection.size > this.#_lim;
    this.#_mVal = this.#_sMore;

    this.loading = sharedPhysical
      ? sharedPhysical.runtime.loading
      : lv(() => this.#_lVal, false, this.#_lLs);
    this.hasMore = lv(() => this.#_mVal, false, this.#_mLs);
    this.expanding = sharedPhysical
      ? sharedPhysical.runtime.expanding
      : lv(() => this.#_flWin, false, this.#_eLs);

    this.tx = client.txFor(sharedPhysical ? sharedPhysical.runtime : this);

    // Track `$hasPendingWrites` transitions incrementally in O(Δ) on rootMirror
    this.#rootSub = this.rootMirror.collection.subscribeChanges((changes: any[]) => {
      if (this.#disposed) return;
      const settled: string[] = [];
      for (const change of changes) {
        const key = String(change.key);
        if (change.type !== "delete" && (change.value as AnyRow | undefined)?.$hasPendingWrites === true) {
          this.#_pKeys.add(key);
        } else if (this.#_pKeys.delete(key)) {
          settled.push(key);
        }
      }
      if (settled.length === 0) return;
      if (this.#_appF) {
        for (const key of settled) this.#_refS.add(key);
      } else if (!this.#_awP) {
        this.#refreshKeys(settled);
      }
    });

    // Consume TanStack DB live query deltas directly in O(Δ) instead of scanning `result.toArray`!
    this.#resultSub = this.result.subscribeChanges(
      (changes: any[]) => {
        if (this.#disposed) return;
        if (this.#_appF || this.#_awP) {
          for (const ch of changes) this.#_bufC.push(ch);
          return;
        }
        this.#applyChanges(changes);
      },
      { includeInitialState: true },
    );

    if (hydratedRoot && this.#_lim !== undefined && this.result.size > this.#_lim) {
      this.#syncVisibleCap();
    }

    if (this.remote) {
      const planFingerprint = this.#_bypP
        ? undefined
        : client._planFp(this.view.name);
      if (!subscribeOpts?.isWarmSpeculative) {
        this.#setHold("sub", "foreground-subscribe", subscribeOpts?.priority ?? "user-visible");
      }
      this.#_initFl = true;
      if (subscribeOpts?.window) {
        this.#_wSeq = Math.max(this.#_wSeq, subscribeOpts.window.requestId);
        this.#_flWin = true;
      }
      try {
        const projectionReuse = planFingerprint || this.#_bypP ? undefined : client.projections?.request(this);
        this.#projectionOffered = projectionReuse !== undefined;
        // Empty hints only negotiate source revisions. Only targets can receive
        // a complement, so avoid scanning the initial list frame for markers.
        this.#projectionPending = projectionReuse !== undefined && ("source" in projectionReuse || "parts" in projectionReuse);
        client.sendControl(
          compactObj({
            type: "subscribe" as const,
            cutId: this.cutId,
            view: this.view.name,
            params: this.#currentParams,
            paramEpoch: this.#paramEpoch,
            planFingerprint,
            projectionReuse,
            priority: subscribeOpts?.priority,
            window: subscribeOpts?.window,
          }),
          true,
        );
      } catch (err) {
        this.dispose();
        throw err;
      }
    }
  }

  get hasPrivateParamsMirror(): boolean {
    return Boolean(this._pm);
  }

  get watermark(): bigint {
    return this.sharedPhysical ? this.sharedPhysical.runtime.watermark : this._wm;
  }

  #createServerMirror(meta: TableMeta, id: string, useHydration = true): ManualCollection {
    const handler = (op: "insert" | "update" | "delete") => async ({
      transaction,
    }: {
      transaction: { mutations: Array<any> };
    }) => {
      if (this.#client.activeBatchPromise) {
        await this.#client.activeBatchPromise;
        return;
      }
      await Promise.all(
        (transaction.mutations ?? []).map((m: any) => {
          const effOp = (m.type ?? op) as "insert" | "update" | "delete";
          const baseVersion = effOp !== "insert" ? baseVersionOf(meta, m.original as AnyRow | undefined) : undefined;
          return this.#client.sendMutation(this, meta, compactObj({
            op: effOp,
            key: String(m.key),
            row: effOp === "delete" ? undefined : cleanRow((m.modified ?? {}) as AnyRow),
            baseVersion,
          }) as any);
        }),
      );
    };
    const source = createManualCollection(meta, {
      id,
      initialRows: useHydration ? (this.#client.getHydratedRows(meta.name) ?? []) : [],
      withSchema: false,
      onInsert: handler("insert"),
      onUpdate: handler("update"),
      onDelete: handler("delete"),
    });
    if (meta.atomic && !this.plan.serverAggregate) this.#client.atomic.bind(this.cutId, source, id,
      () => this.detailPhase() === "confirmed", keys => this.#refreshKeys(keys));
    return source;
  }

  // ---- nested registry ----------------------------------------------------

  #ensureChild(
    parentKey: string,
    field: string,
    collection: Collection<any, string>,
  ): CollectionLiveStream {
    let byField = this.#nested.get(parentKey);
    if (!byField) this.#nested.set(parentKey, (byField = new Map()));
    let stream = byField.get(field);
    if (!stream) {
      stream = new CollectionLiveStream(this, parentKey, field, collection);
      byField.set(field, stream);
      this.#_nCnt++;
    }
    return stream;
  }

  #dropNested(parentKey: string): void {
    const byField = this.#nested.get(parentKey);
    if (!byField) return;
    this.#nested.delete(parentKey);
    for (const stream of byField.values()) {
      stream.dispose();
      this.#_nCnt = Math.max(0, this.#_nCnt - 1);
    }
  }

  #disposeAllNested(): void {
    for (const byField of [...this.#nested.values()]) {
      for (const stream of byField.values()) stream.dispose();
    }
    this.#nested.clear();
    this.#_nCnt = 0;
  }

  // ---- result -> exposed rows ---------------------------------------------

  #resultRowKey(row: AnyRow): string {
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

  #exposedKey(rKey: string, raw: AnyRow): { readonly key: string; readonly rootKey: string } {
    const rootKey = this.#resultRowKey(raw);
    const existing = this.#rKey2Key.get(rKey);
    if (existing !== undefined) return { key: existing, rootKey };
    const owner = this.#key2RKey.get(rootKey);
    return { key: owner !== undefined && owner !== rKey ? rKey : rootKey, rootKey };
  }

  #materializeRow(
    parentKey: string,
    raw: AnyRow,
  ): { value: RowType; pending: boolean } {
    const pending = raw.$hasPendingWrites === true;
    const value: AnyRow = {};
    for (const key of Object.keys(raw)) {
      if (key.startsWith("$") || key === "__ivmAggKey") continue;
      const fieldValue = raw[key];
      if (isCollectionLike(fieldValue)) {
        value[key] = this.#ensureChild(parentKey, key, fieldValue);
      } else {
        value[key] = fieldValue;
      }
    }
    return { value: value as RowType, pending };
  }

  #isRootPending(key: string, resultRow?: AnyRow): boolean {
    if (this.rootMeta.atomic && this.#client.atomic.has(this.detailPhysical().cutId, this.rootMeta.name, key)) return true;
    if (resultRow?.$hasPendingWrites === true || this.#_pKeys.has(key)) return true;
    try {
      if ((this.rootMirror.collection.get(key) as AnyRow | undefined)?.$hasPendingWrites === true) {
        return true;
      }
      if ((this.#client.nativeCollection(this.rootMeta.name)?.get(key) as AnyRow | undefined)?.$hasPendingWrites === true) {
        return true;
      }
    } catch {
      /* ignore */
    }
    return false;
  }

  #buildEntry(key: string, raw: AnyRow, rootKey = key): Entry<RowType, unknown> {
    const { value, pending: resultPending } = this.#materializeRow(key, raw);
    const pending = resultPending || this.#isRootPending(rootKey, raw);
    const rejection = this.#rejections.get(rootKey);
    if (rejection && !pending) {
      return AsyncResult.failure<RowType, unknown>(rejection as Cause.Cause<unknown>, {
        previousSuccess: Option.some(
          AsyncResult.success(value, { waiting: false }) as AsyncResult.Success<RowType, unknown>,
        ),
        waiting: false,
      }) as Entry<RowType, unknown>;
    }
    return AsyncResult.success(value, { waiting: pending || this.#paramWaiting }) as Entry<RowType, unknown>;
  }

  /** Ordered keys read directly from TanStack DB's incrementally maintained B-tree (no toArray). */
  #orderedKeys(): readonly string[] {
    if (this.#_wKeys) return this.#_wKeys;
    if (this.#_cKeys !== undefined && this.#_cVer === this.#orderVer) {
      return this.#_cKeys;
    }
    const out: string[] = [];
    const seen = new Set<string>();
    for (const rawKey of this.result.keys()) {
      const rKey = String(rawKey);
      const key = this.#rKey2Key.get(rKey) ?? rKey;
      if (this.#exposed.has(key) && !seen.has(key)) {
        seen.add(key);
        out.push(key);
      }
    }
    this.#_cKeys = out;
    this.#_cVer = this.#orderVer;
    return out;
  }

  /** O(1) first visible entry from TanStack DB's ordered `result.keys()` iterator. */
  #firstEntry(): Entry<RowType, unknown> | undefined {
    if (this.#_wKeys) {
      const first = this.#_wKeys[0];
      return first !== undefined ? this.#exposed.get(first) : undefined;
    }
    for (const rawKey of this.result.keys()) {
      const rKey = String(rawKey);
      const entry = this.#exposed.get(this.#rKey2Key.get(rKey) ?? rKey);
      if (entry !== undefined) return entry;
    }
    return undefined;
  }

  #hasBufferedCap(): boolean {
    return (
      this.#_pLim !== undefined &&
      this.#_lim !== undefined &&
      this.#_pLim > this.#_lim
    );
  }

  #_effMore(): boolean {
    if (this.#_sMore) return true;
    return this.#_lim !== undefined && this.result.size > this.#_lim;
  }

  #pushDelta(deltas: Delta<RowType, unknown>[], key: string, value: Entry<RowType, unknown>, weight: 1 | -1): void {
    deltas.push({ path: [key], value, weight, clock: clock(this._wm, 0) });
  }

  #linkKey(rKey: string, raw: AnyRow): { readonly key: string; readonly rootKey: string } {
    const res = this.#exposedKey(rKey, raw);
    this.#rKey2Key.set(rKey, res.key);
    this.#key2RKey.set(res.key, rKey);
    if (res.key !== res.rootKey) this.#key2Root.set(res.key, res.rootKey);
    return res;
  }

  #upsertExposed(
    key: string,
    raw: AnyRow,
    rootKey: string,
    deltas: Delta<RowType, unknown>[],
  ): boolean {
    const entry = this.#buildEntry(key, raw, rootKey);
    const prev = this.#exposed.get(key);
    if (!prev || !entryEqual(prev, entry)) {
      this.#exposed.set(key, entry);
      this.#pushDelta(deltas, key, entry, 1);
    }
    return prev === undefined;
  }

  #removeExposed(key: string, deltas: Delta<RowType, unknown>[]): boolean {
    const old = this.#exposed.get(key);
    if (!old) return false;
    this.#exposed.delete(key);
    this.#dropNested(key);
    this.#pushDelta(deltas, key, old, -1);
    return true;
  }

  /**
   * Reconcile `this.#exposed` to the top `this.#_lim` ordered keys from `this.result`
   * when `prefetchMore()` has buffered extra rows ahead of the visible window.
   */
  #syncVisibleCap(forceOrderDirty = false): void {
    if (this.#disposed || this.#_awP) return;
    const cap = this.#_lim;
    if (cap === undefined) return;
    const visibleOrder: Array<{ readonly key: string; readonly raw: AnyRow }> = [];
    const visibleSet = new Set<string>();
    for (const rawKey of this.result.keys()) {
      if (visibleOrder.length >= cap) break;
      const raw = this.result.get(rawKey) as AnyRow | undefined;
      if (!raw) continue;
      const { key } = this.#linkKey(String(rawKey), raw);
      if (!visibleSet.has(key)) {
        visibleSet.add(key);
        visibleOrder.push({ key, raw });
      }
    }
    const deltas: Delta<RowType, unknown>[] = [];
    let orderDirty = forceOrderDirty;
    for (const key of [...this.#exposed.keys()]) {
      if (!visibleSet.has(key) && this.#removeExposed(key, deltas)) orderDirty = true;
    }
    for (const { key, raw } of visibleOrder) {
      if (this.#upsertExposed(key, raw, this.#key2Root.get(key) ?? key, deltas)) orderDirty = true;
    }
    if (orderDirty) this.#orderVer++;
    this.#setHasMore(this.#_effMore());
    this.#emitDeltas(deltas, true);
  }

  #unlinkKey(rKey: string, prev: unknown): string {
    const key = this.#rKey2Key.get(rKey) ?? (prev ? this.#resultRowKey(prev as AnyRow) : rKey);
    this.#rKey2Key.delete(rKey);
    if (this.#key2RKey.get(key) === rKey) this.#key2RKey.delete(key);
    this.#key2Root.delete(key);
    return key;
  }

  #isOrderChange(raw: AnyRow | undefined, pv: AnyRow | undefined): boolean {
    return (
      this.#_oCol === null ||
      (Boolean(raw) &&
        this.#_oCol.length > 0 &&
        (!pv || this.#_oCol.some((c) => !(c in raw!) || !Object.is(pv[c], raw![c]))))
    );
  }

  #applyChanges(changes: readonly any[]): void {
    if (this.#disposed || this.#_awP || changes.length === 0) return;
    const deltas: Delta<RowType, unknown>[] = [];
    if (this.#hasBufferedCap()) {
      if (changes.every((c) => c.type === "update" && !this.#isOrderChange(c.value, c.previousValue))) {
        for (const c of changes) {
          const raw = c.value as AnyRow | undefined;
          if (!raw) continue;
          const { key, rootKey } = this.#exposedKey(String(c.key), raw);
          if (this.#exposed.has(key)) this.#upsertExposed(key, raw, rootKey, deltas);
        }
        this.#emitDeltas(deltas, true);
        return;
      }
      let forceOrderDirty = false;
      for (const change of changes) {
        if (change.type === "delete") {
          this.#unlinkKey(String(change.key), change.previousValue);
          forceOrderDirty = true;
        } else if (!forceOrderDirty && this.#isOrderChange(change.value, change.previousValue)) {
          forceOrderDirty = true;
        }
      }
      this.#syncVisibleCap(forceOrderDirty);
      return;
    }
    let orderDirty = false;

    for (const change of changes) {
      const rKey = String(change.key);
      if (change.type === "delete") {
        if (this.#removeExposed(this.#unlinkKey(rKey, change.previousValue), deltas)) orderDirty = true;
        continue;
      }
      const raw = change.value as AnyRow | undefined;
      if (!raw) continue;
      const { key, rootKey } = this.#linkKey(rKey, raw);
      if (this.#upsertExposed(key, raw, rootKey, deltas) || (!orderDirty && this.#isOrderChange(raw, change.previousValue))) {
        orderDirty = true;
      }
    }

    if (orderDirty) this.#orderVer++;
    this.#emitDeltas(deltas, true);
  }

  #emitDeltas(deltas: readonly Delta<RowType, unknown>[], alwaysNotify = false): void {
    if (deltas.length > 0) {
      notifySet(this.#listeners, deltas);
      this.#notifyLive();
    } else if (alwaysNotify) {
      this.#notifyLive();
    }
  }

  #refreshKeys(keys: Iterable<string>): void {
    if (this.#disposed || this.#_awP) return;
    const targets = new Set<string>(keys);
    for (const [expKey, rk] of this.#key2Root) {
      if (targets.has(rk)) targets.add(expKey);
    }
    const deltas: Delta<RowType, unknown>[] = [];
    for (const key of targets) {
      if (this.#hasBufferedCap() && !this.#exposed.has(key)) continue;
      const raw = (this.result.get(this.#key2RKey.get(key) ?? key) ?? this.result.get(key)) as AnyRow | undefined;
      if (!raw) continue;
      if (this.#upsertExposed(key, raw, this.#key2Root.get(key) ?? key, deltas)) this.#orderVer++;
    }
    this.#emitDeltas(deltas);
  }

  #clearWaiting(): void {
    const deltas: Delta<RowType, unknown>[] = [];
    for (const [key, prev] of this.#exposed) {
      if (AsyncResult.isSuccess(prev) && prev.waiting && !this.#isRootPending(key)) {
        const next = AsyncResult.success(prev.value, { waiting: false }) as Entry<RowType, unknown>;
        this.#exposed.set(key, next);
        this.#pushDelta(deltas, key, next, 1);
      }
    }
    this.#emitDeltas(deltas);
  }

  #notifyLive(): void {
    const nextCount = this.#exposed.size;
    if (nextCount !== this.#_lCnt) {
      notifySet(this.#_cLs, (this.#_lCnt = nextCount));
    }
    const nextOne = this.#firstEntry();
    const sameOne =
      nextOne === this.#_lOne ||
      (nextOne !== undefined &&
        this.#_lOne !== undefined &&
        entryEqual(nextOne, this.#_lOne));
    if (!sameOne) {
      notifySet(this.#_oLs, (this.#_lOne = nextOne));
    }
  }

  // ---- params & FR-6 waiting ----------------------------------------------

  computeParams(): Params {
    return this.#client.computeParamsFor(this.view);
  }

  params(): Params {
    return this.#currentParams;
  }

  #markWaiting(): void {
    this.#_wKeys ??= this.#orderedKeys();
    this.#paramWaiting = true;
    this.#_awP = true;
    const deltas: Delta<RowType, unknown>[] = [];
    for (const [key, entry] of this.#exposed) {
      if (AsyncResult.isSuccess(entry) && !entry.waiting) {
        const next = AsyncResult.success(entry.value, { waiting: true }) as Entry<RowType, unknown>;
        this.#exposed.set(key, next);
        deltas.push({ path: [key], value: next, weight: 1, clock: clock(this._wm, 0) });
      }
    }
    this.#emitDeltas(deltas);
  }

  #sendParams(next: Params): void {
    // A late first frame may still be needed to apply the next epoch's deltas.
    // Forget its old base but let restore request a full snapshot if necessary.
    if (this.#projectionOffered) this.#client.projections?.forget(this);
    this.#client.mounts.reindex(this, next);
    this.#currentParams = next;
    this.#paramEpoch += 1;
    this.#detailFailed = false;
    this.#client.details.transition(this);
    this.#_initFl = false;
    this.#_conf = false;
    this.#dropHold("page");
    this.#_pLim = undefined;
    this.#_cLim = undefined;
    this.#_rLim = this.#_lim;
    this.#setExpanding(false);
    this.#_flPref = false;
    this.#_pWin = undefined;
    this.#_sMore = false;
    this.#client.cancelBorrowedWarm(this.cutId, "params-changed");
    if (this.#client.hasForegroundLease(this.cutId)) {
      this.#setHold("param", "params");
    }
    this.#client.emitEvent({
      type: "cut:params",
      cutId: this.cutId,
      view: this.view.name,
      params: next,
    });
    this.#client.sendControl(
      compactObj({
        type: "updateParams" as const,
        cutId: this.cutId,
        params: next,
        paramEpoch: this.#paramEpoch,
        limit: this.#_lim,
      }),
    );
  }

  #_pmRow(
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

  #_syncPm(params: Params): void {
    const pm = this._pm;
    if (pm) {
      pm.manual.apply([
        { type: "update", key: pm.key, value: this.#_pmRow(pm.tableName, pm.key, pm.keyColumn, pm.initial, params) },
      ]);
    }
  }

  applyLocalParams(): void {
    if (this.#disposed || !this.remote) return;
    if (this._pm && !this.#_follow) return;
    const next = this.computeParams();
    if (canonicalParams(next) === canonicalParams(this.#currentParams)) return;
    this.#_syncPm(next);
    this.#markWaiting();
    this.#sendParams(next);
  }

  updateParams(params: Params): void {
    if (this.#disposed || !this.remote) return;
    this.#_syncPm(params);
    this.#markWaiting();
    this.#sendParams(params);
  }

  // ---- frames --------------------------------------------------------------

  handleFrame(frame: DeltaFrame): boolean {
    if (this.#disposed) return false;
    const frameEpoch = frame.paramEpoch ?? 0;
    const isEarlierEpoch = frameEpoch < this.#paramEpoch;
    if (isEarlierEpoch && (this.#_awS || !this.#_awP)) return false;
    if (this.#projectionPending) {
      this.#projectionPending = false;
      this.#projectionOffered = false;
      const restored = this.#client.projections?.restore(this, frame);
      if (restored === null) {
        // A complement without its validated base must never reach the mirrors
        // or satisfy scheduler readiness. Retry without a new reuse offer.
        this.resubscribe();
        return false;
      }
      if (restored) frame = restored;
    }
    this._wm = frame.watermark;
    this.#client.noteWatermark(frame.watermark);
    this.#client.emitEvent({
      type: "cut:frame",
      payloadBytes: payloads.get(frame),
      cutId: this.cutId,
      view: this.view.name,
      watermark: frame.watermark,
      deltaCount: frame.deltas.length,
    });
    const notifyDetail = !this.#_conf || this.#_lVal || this.#detailFailed;
    const settledParam = this.#_awP && !isEarlierEpoch;
    if (settledParam) {
      this.#_awP = false;
      this.#paramWaiting = false;
      this.#_wKeys = this.#_cKeys = undefined;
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
        recordFrameOp(getOr(sideOps, path[1]!, () => new Map()), path[2]!, delta);
      } else if (path.length === 3) {
        const [parentKey, field, childKey] = path as [string, string, string];
        recordFrameOp(getOr(includeOps, field, () => new Map()), childKey, delta);
        const weightsByParent = getOr(
          getOr(includeParentWeights, field, () => new Map()),
          childKey,
          () => new Map(),
        );
        weightsByParent.set(parentKey, (weightsByParent.get(parentKey) ?? 0) + delta.weight);
      }
    }

    for (const [field, weightsByChild] of includeParentWeights) {
      const refsByChild = getOr(this.#_iRef, field, () => new Map());
      const byKey = includeOps.get(field)!;
      for (const [childKey, weightsByParent] of weightsByChild) {
        let parents = refsByChild.get(childKey);
        for (const [parentKey, netWeight] of weightsByParent) {
          if (netWeight > 0) (parents ?? (refsByChild.set(childKey, (parents = new Set())), parents)).add(parentKey);
          else if (netWeight < 0) parents?.delete(parentKey);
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

    // The first accepted snapshot establishes the base even if a newer
    // parameter request is already in flight. Later frames are deltas.
    const shouldReconcile = this.#_reconc;
    if (shouldReconcile) this.#_reconc = false;

    this.#_appF = true;
    try {
      const presentByMirror = shouldReconcile ? new Map<ManualCollection, Set<string>>() : undefined;
      applyMirrorOps(this.rootMirror, rootOps, presentByMirror);
      for (const [alias, ops] of sideOps) applyMirrorOps(this.#_aSide.get(alias), ops, presentByMirror);
      for (const [field, ops] of includeOps) applyMirrorOps(this.#_fInc.get(field)?.mirror, ops, presentByMirror);
      if (presentByMirror) {
        for (const mirror of this.allMirrors()) {
          const present = presentByMirror.get(mirror);
          const removals: Array<{ readonly type: "delete"; readonly key: string }> = [];
          for (const row of mirror.collection.toArray as AnyRow[]) {
            if (row.$hasPendingWrites === true) continue;
            const key = String(mirror.meta.getKey(row));
            if (!present?.has(key)) removals.push({ type: "delete", key });
          }
          if (removals.length > 0) mirror.apply(removals);
        }
      }
    } finally {
      this.#_appF = false;
    }

    if (!this.#_awP) {
      if (this.#_bufC.length > 0) {
        this.#applyChanges(this.#_bufC.splice(0));
      }
      if (this.#_lim !== undefined && this.#exposed.size < Math.min(this.#_lim, this.result.size)) {
        this.#syncVisibleCap();
      }
      if (settledParam) this.#clearWaiting();
      if (this.#_refS.size > 0) {
        const keys = [...this.#_refS];
        this.#_refS.clear();
        this.#refreshKeys(keys);
      }
    }

    if (!isEarlierEpoch) {
      this.#_awS = false;
      this.#_conf = true;
      this.#_initFl = false;
      if (settledParam) this.#dropHold("param");
      if (frame.windowReady) {
        const wr = frame.windowReady;
        this.#_cLim = wr.appliedLimit;
        this.#_sMore = wr.hasMore;
        this.#setHasMore(this.#_effMore());
        const done = wr.exhausted === true || wr.hasMore === false || wr.rejected === true;
        const reached = (lim: number | undefined) =>
          done || (lim === undefined ? !this.#_flWin : wr.appliedLimit >= lim);
        if (reached(this.#_lim)) {
          this.#setExpanding(false);
          this.#clearHolds(false);
        }
        if (reached(this.#_rLim)) {
          this.#_flPref = false;
        }
        if (
          this.#_pWin &&
          this.#_pWin.paramEpoch === frameEpoch &&
          wr.requestId >= this.#_pWin.requestId
        ) {
          // Terminal replies can clamp the requested limit even with hasMore=true.
          this.#_flPref = false;
          this.#_rLim = wr.appliedLimit;
          this.#_pLim = wr.appliedLimit > (this.#_lim ?? 0) ? wr.appliedLimit : undefined;
          this.#setExpanding(false);
          this.#clearHolds(false);
          this.#_pWin = undefined;
        }
      } else {
        if (frame.hasMore !== undefined) {
          this.#_sMore = frame.hasMore;
        } else if (this.#_lim !== undefined) {
          this.#_sMore = this.rootMirror.collection.size > (this.#_pLim ?? this.#_lim);
        }
        this.#setHasMore(this.#_effMore());
        const unsupported = this.#client.isScheduledWindowsUnsupported();
        if (!this.#_flWin || unsupported) {
          this.#setExpanding(false);
          if (unsupported) {
            this.#_flPref = false;
            this.#_pWin = undefined;
            this.#_cLim = this.#_rLim ?? this.#_lim;
          } else if (!this.#_flPref) {
            this.#_pWin = undefined;
            this.#_cLim = this.#_rLim ?? this.#_lim;
          }
          this.#clearHolds(false);
        }
      }
      const targetRows = this.#_lim ?? this.plan.server.limit?.count;
      const isPartialEmptyPrefix =
        this.#exposed.size === 0 &&
        this.#_mVal &&
        targetRows !== undefined &&
        this.#_cLim !== undefined &&
        this.#_cLim < targetRows;
      this.#detailFailed = false;
      if (!isPartialEmptyPrefix) {
        this.#setLoading(false);
      }
      if (this.#projectionOffered && !this.#disposed && !isPartialEmptyPrefix && frameEpoch === this.#paramEpoch) {
        this.#client.projections?.confirmed(this, frame);
      }
      if (notifyDetail) this.#client.details.transition(this);
    }
    return true;
  }

  #setLoading(next: boolean): void {
    if (this.#_lVal !== next) notifySet(this.#_lLs, (this.#_lVal = next));
    if (this.#owners?.size) this.syncDemand();
  }

  #setHasMore(next: boolean): void {
    if (this.#_mVal !== next) notifySet(this.#_mLs, (this.#_mVal = next));
  }

  #setExpanding(next: boolean): void {
    if (this.#_flWin !== next) notifySet(this.#_eLs, (this.#_flWin = next));
  }

  #setHold(slot: "sub" | "param" | "page", reason: string, priority: Priority = "user-visible"): void {
    this.#dropHold(slot);
    // An exact read backed by a live batch is revalidation. Keep the
    // subscription, but let other work progress while its frame is pending.
    if (slot === "sub" && !this.#_awP &&
        liveBatch(this.#client.mounts, this.view, this.params())) return;
    this.#holds[slot] = this.#client.acquireForegroundHold(reason, priority, slot === "sub" && priority === "user-visible");
  }

  #dropHold(slot: "sub" | "param" | "page"): void {
    this.#holds[slot]?.();
    this.#holds[slot] = undefined;
  }

  #clearHolds(all = true): void {
    this.#dropHold("sub");
    this.#dropHold("page");
    if (all) this.#dropHold("param");
  }

  onOffline(): void {
    this.#dropHold("page");
    this.#setExpanding(false);
    this.#_flPref = false;
    this.#_pWin = undefined;
  }

  onControlError(msgType?: string, epoch?: string, requestId?: string): boolean {
    if (this.#disposed || (epoch && Number(epoch) !== this.#paramEpoch)) return false;
    if (msgType === "setLimit" && requestId && Number(requestId) !== this.#_pWin?.requestId) return false;
    if (msgType === "subscribe" && !this.#_initFl) return false;
    if (msgType === "updateParams" && !this.#_awP) return false;
    this.#_rLim = this.#_cLim;
    this.#_pLim = (this.#_cLim ?? 0) > (this.#_lim ?? 0) ? this.#_cLim : undefined;
    this.#_pWin = undefined;
    this.#_flPref = false;
    this.#setExpanding(false);
    if ((msgType === "updateParams" || !msgType) && this.#_awP) {
      this.#_awP = this.#paramWaiting = false;
      this.#_wKeys = this.#_cKeys = undefined;
      this.#clearWaiting();
    }
    if (msgType === "setLimit") this.#dropHold("page");
    else this.#clearHolds(true);
    if (msgType === "subscribe" || msgType === "updateParams") {
      this.#detailFailed = true;
      notifySet(this.#client.terminal, this);
      this.#client.details.transition(this);
    }
    if (msgType === "subscribe") {
      this.#_initFl = this.#_awS = false;
      this.#setLoading(false);
    }
    return true;
  }

  // ---- rejections ---------------------------------------------------------

  clearRejection(key: string): void {
    if (this.#rejections.delete(key) && !this.#_appF) {
      this.#refreshKeys([key]);
    }
  }

  markRejected(key: string, cause: Cause.Cause<unknown>): void {
    this.#rejections.set(key, cause);
    if (!this.#_appF && !this.#isRootPending(key)) {
      this.#refreshKeys([key]);
    }
  }

  // ---- confirmation snapshot ---------------------------------------------

  allMirrors(): ManualCollection[] {
    return this.remote ? [this.rootMirror, ...this.sideMirrors.values(), ...this.includeMirrors.values()] : [];
  }

  snapshotConfirmedTables(): Record<string, ReadonlyArray<AnyRow>> {
    if (this.#disposed) return {};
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
    if (this.#disposed || this.#_awP) return;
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
    if (populated && !this.#_conf) {
      this.#_reconc = true;
    }
    if (this.#_lim !== undefined && this.result.size > this.#_lim) {
      this.#syncVisibleCap();
    }
    if (options?.hasMore !== undefined) {
      this.#_sMore = options.hasMore;
      this.#setHasMore(this.#_effMore());
    }
    if (tables.has(this.rootMeta.name)) {
      this.#setLoading(false);
    }
  }

  nextWindowRequestId(): number {
    return ++this.#_wSeq;
  }

  #sendLimit(limit: number, priority: Priority = "user-visible", requestId = this.nextWindowRequestId(), scheduled = false): void {
    this.#_pWin = { requestId, paramEpoch: this.#paramEpoch, requestedLimit: limit, priority };
    this.#client.sendControl({
      type: "setLimit",
      cutId: this.cutId,
      limit,
      paramEpoch: this.#paramEpoch,
      requestId,
      priority,
    }, scheduled);
  }

  prefetchMore(delta: number, options?: WindowPrefetchOptions): void {
    if (this.#disposed || !this.remote || !this.#client.isOnline || !Number.isFinite(delta) || delta <= 0) return;
    const priority: Priority = options?.priority ?? "user-visible";
    const base = this.#_lim ?? this.#exposed.size;
    const target = base + Math.floor(delta);
    if (
      !this.#_awP &&
      ((this.#_cLim !== undefined && this.#_cLim >= target) ||
        (!this.#_sMore && !this.#_pWin && this.#_conf))
    ) {
      return;
    }
    const pending = this.#_pWin;
    if (pending && pending.paramEpoch === this.#paramEpoch && pending.requestedLimit >= target) {
      this.promotePendingWindow(priority);
      this.#_pLim = Math.max(this.#_pLim ?? 0, target);
      return;
    }
    const alreadyRequested = this.#_pLim ?? this.#_lim ?? 0;
    if (
      !this.#_awP &&
      !this.#_sMore &&
      this.#_conf &&
      this.#_cLim !== undefined &&
      this.#_cLim >= alreadyRequested
    ) {
      return;
    }
    this.#_pLim = Math.max(this.#_pLim ?? 0, target);
    this.#_rLim = Math.max(this.#_rLim ?? 0, target);
    this.#_flPref = true;
    this.#sendLimit(target, priority);
  }

  warmWindow(options: WarmWindowOptions): PreloadHandle {
    if (this.sharedPhysical) return this.sharedPhysical.runtime.warmWindow(options);
    if (this.#disposed) return this.#client.createCancelledWarmHandle(this.view, "disposed");
    return this.#client.warmMountedWindow(this, options);
  }

  loadMore(delta: number): void {
    if (this.#disposed || !this.remote || !Number.isFinite(delta) || delta <= 0) return;
    const base = this.#_lim ?? this.#exposed.size;
    const nextLimit = base + Math.floor(delta);
    this.#_lim = nextLimit;

    // Reveal any buffered rows synchronously only when hidden rows exist in `result`.
    if (this.result.size > this.#exposed.size) {
      this.#syncVisibleCap();
    }
    if (this.#_pLim !== undefined && this.#_lim >= this.#_pLim) {
      this.#_pLim = undefined;
    }

    // If `prefetchMore()` / `warmWindow()` already confirmed `nextLimit` (or exhausted the server), zero wire round-trip needed!
    const alreadyConfirmed =
      !this.#_awP &&
      ((this.#_cLim !== undefined && this.#_cLim >= nextLimit) ||
        (!this.#_sMore && !this.#_flPref && !this.#_pWin && this.#_conf));
    if (alreadyConfirmed) {
      this.#setHasMore(this.#_effMore());
      return;
    }

    const beginExpand = () => {
      if (!this.#client.isOnline) return this.#setExpanding(false);
      this.#setExpanding(true);
      if (this.#client.hasForegroundLease(this.cutId)) this.#setHold("page", "pagination");
    };

    // If an in-flight window request already covers `nextLimit`, promote it on the wire
    // without issuing a duplicate setLimit (preserving requestId & elapsed lead time!).
    const pending = this.#_pWin;
    if (pending && pending.paramEpoch === this.#paramEpoch && pending.requestedLimit >= nextLimit) {
      if (this.#client.isOnline) {
        this.promotePendingWindow("user-visible");
        beginExpand();
      }
      return;
    }
    if (this.#_flPref && (this.#_rLim ?? 0) >= nextLimit) {
      if (this.#client.isOnline) beginExpand();
      return;
    }

    this.#_rLim = Math.max(this.#_rLim ?? 0, nextLimit);
    beginExpand();
    this.#sendLimit(nextLimit, "user-visible");
  }

  windowLimit(): number | undefined {
    return this.#_lim;
  }

  confirmedWindowState() {
    return compactObj({
      confirmedLimit: this.#_cLim,
      hasMore: this.#_mVal,
      hasConfirmedFrame: this.#_conf && !this.#_awP && !this.#_awS,
      exhausted: !this.#_sMore && !this.#_flPref && !this.#_pWin && this.#_conf && !this.#_awP && !this.#_awS,
    }) as {
      readonly confirmedLimit?: number;
      readonly hasMore: boolean;
      readonly hasConfirmedFrame: boolean;
      readonly exhausted: boolean;
    };
  }

  getParamEpoch(): number {
    return this.#paramEpoch;
  }

  confirmedRowCount(): number {
    if (this.#disposed) return 0;
    return this.remote && !this.plan.serverAggregate
      ? this.rootMirror.collection.size
      : this.#exposed.size;
  }

  requestWindowLimit(limit: number, requestId: number, priority: Priority): void {
    if (this.#disposed || !this.remote) return;
    this.#_wSeq = Math.max(this.#_wSeq, requestId);
    this.#_lim = limit > 0 ? limit : undefined;
    this.#_rLim = limit > 0 ? limit : undefined;
    this.#setExpanding(true);
    try {
      this.#sendLimit(limit, priority, requestId, true);
    } catch (err) {
      this.onControlError("setLimit");
      throw err;
    }
  }

  pendingWindow() {
    return this.#_pWin;
  }

  promotePendingWindow(priority: Priority): void {
    const pending = this.#_pWin;
    if (pending && priorityRank(priority) > priorityRank(pending.priority)) {
      this.sendPriority(priority);
      pending.priority = priority;
    }
  }

  requestHiddenWindowLimit(limit: number, requestId: number, priority: Priority): void {
    if (this.#disposed || !this.remote) return;
    this.#_wSeq = Math.max(this.#_wSeq, requestId);
    if (this.#_pWin && this.#_pWin.requestedLimit >= limit) {
      this.promotePendingWindow(priority);
      return;
    }
    this.#_pLim = Math.max(this.#_pLim ?? 0, limit);
    this.#_rLim = Math.max(this.#_rLim ?? 0, limit);
    this.#_flPref = true;
    try {
      this.#sendLimit(limit, priority, requestId, true);
    } catch (err) {
      this.onControlError("setLimit");
      throw err;
    }
  }

  sendPriority(priority: Priority): void {
    if (this.#disposed || !this.remote) return;
    this.#client.sendControl({
      type: "setPriority",
      cutId: this.cutId,
      paramEpoch: this.#paramEpoch,
      priority,
    });
  }

  demoteToParked(): void {
    if (this.#disposed) return;
    this.#releaseDemand();
    this.#client.cancelBorrowedWarm(this.cutId, "parked");
    this.#clearHolds(true);
    tryCall(this.#_pStop);
    this.#_pStop = undefined;
    this.#_follow = false;
  }

  promoteToForeground(options: {
    readonly declaredLimit?: number;
    readonly confirmedLimit?: number;
    readonly requestedLimit?: number;
    readonly exhausted?: boolean;
    readonly hadInFlightBackgroundWindow?: boolean;
    readonly followLocalTables: boolean;
    readonly reactiveParams?: ReactiveParamInput;
  }): void {
    if (this.#disposed) return;
    this.#_follow = options.followLocalTables;
    if (options.confirmedLimit !== undefined) this.#_cLim = options.confirmedLimit;
    if (this.remote) {
      this.sendPriority("user-visible");
      const supportsWindowed = !this.#client.isScheduledWindowsUnsupported();
      let needSubscribeHold = !this.#_conf;
      const declared = options.declaredLimit;

      if (declared !== undefined) {
        const bufferedMax = Math.max(
          this.#_pLim ?? 0,
          this.#_cLim ?? 0,
          options.requestedLimit ?? 0,
          this.#_rLim ?? 0,
        );
        const alreadySatisfied =
          options.exhausted || (this.#_cLim !== undefined && this.#_cLim >= declared);
        const sameLimitInitial =
          !alreadySatisfied &&
          !this.#_conf &&
          this.#_initFl &&
          !options.hadInFlightBackgroundWindow &&
          (this.#_rLim ?? this.#_lim) === declared;
        const prevWindow = this.#_cLim ?? this.#_lim ?? 0;
        this.#_lim = declared;
        if (alreadySatisfied) {
          if (options.exhausted && prevWindow < declared) {
            this.#_rLim = declared;
            this.#sendLimit(declared, "user-visible");
          } else if (bufferedMax > declared) {
            this.#_pLim = this.#_rLim = bufferedMax;
            if (this.#exposed.size !== Math.min(declared, this.result.size)) this.#syncVisibleCap();
            else this.#setHasMore(this.#_effMore());
          } else {
            this.#setHasMore(this.#_effMore());
          }
          this.#setExpanding(false);
        } else if (sameLimitInitial) {
          this.#_rLim = declared;
          if (this.#_flWin && !supportsWindowed) this.#setExpanding(false);
          needSubscribeHold = true;
        } else {
          this.#_rLim = Math.max(bufferedMax, declared);
          if (bufferedMax > declared) this.#_pLim = bufferedMax;
          if (supportsWindowed) this.#setExpanding(true);
          needSubscribeHold = true;
          this.#sendLimit(declared, "user-visible");
        }
      } else if (this.#_lim !== undefined) {
        this.#_lim = this.#_rLim = this.#_pLim = undefined;
        if (!options.exhausted) {
          if (supportsWindowed) this.#setExpanding(true);
          needSubscribeHold = true;
        }
        this.#sendLimit(0, "user-visible");
      }

      if (needSubscribeHold) this.#setHold("sub", "foreground-subscribe");
      else if (this.#_flWin) this.#setHold("page", "pagination");
      if (this.#_awP) this.#setHold("param", "params");
    }
    if (hasReactiveFn(options.reactiveParams)) this.attachReactiveParams(options.reactiveParams!);
  }

  inspectMeta() {
    const cov = this.coverage();
    const firstCause = this.#rejections.values().next().value;
    const err = firstCause !== undefined ? causeError(firstCause) : undefined;
    return compactObj({
      demand: this.#owners?.size ? { owners: this.#owners.size, visible: this.#visibleOwners, priority: this.#ownerPriority } : undefined,
      confirmedRows: cov.confirmedRows,
      targetRows: cov.targetRows,
      expanding: (this.sharedPhysical?.runtime ?? this).#_flWin,
      hasMore: cov.hasMore,
      freshness: (cov.freshness === "warming" ? "loading" : cov.freshness) as "live" | "loading" | "stale",
      error: err !== undefined ? (err instanceof Error ? err.message : String(err)) : undefined,
    });
  }

  coverage(): ViewCoverage {
    if (this.sharedPhysical) return this.sharedPhysical.runtime.coverage();
    const confirmedRows = this.confirmedRowCount();
    const targetRows = this.#_lim ?? this.plan.server.limit?.count;
    if (!this.remote) {
      return compactObj({
        confirmedRows,
        targetRows,
        hasMore: false,
        complete: !this.#disposed,
        freshness: "live" as const,
        partial: false,
      }) as ViewCoverage;
    }
    const isPartial =
      this.#_conf &&
      this.#_mVal &&
      targetRows !== undefined &&
      this.#_cLim !== undefined &&
      this.#_cLim < targetRows;
    const busy = !this.#_conf || isPartial || this.#_flWin || this.#_awP;
    return compactObj({
      confirmedRows,
      targetRows,
      hasMore: this.#_mVal,
      complete: !this.#disposed && !busy,
      freshness: (!this.#client.isOnline ? "stale" : busy ? "warming" : "live") as "live" | "warming" | "stale",
      partial: isPartial,
    }) as ViewCoverage;
  }

  getConfirmedMeta(): {
    readonly confirmedLimit?: number;
    readonly requestedLimit?: number;
    readonly hasMore: boolean;
    readonly exhausted: boolean;
  } {
    const requestedLimit =
      this.#_rLim !== undefined && this.#_lim !== undefined
        ? Math.max(this.#_rLim, this.#_lim)
        : (this.#_rLim ?? this.#_lim);
    return compactObj({
      confirmedLimit: this.#_cLim,
      requestedLimit,
      hasMore: this.#_mVal,
      exhausted: !this.#_mVal && this.#_conf,
    });
  }

  resetForSession(): void {
    if (this.#disposed || !this.remote) return;
    this.#releaseDemand();
    this.#client.cancelBorrowedWarm(this.cutId, "session-reset");
    this._wm = 0n;
    this.#_awP = this.#paramWaiting = false;
    this.#_wKeys = this.#_cKeys = undefined;
    this.#_lim = this.plan.server.limit?.count;
    this.#setHasMore(false);
    this.#_appF = true;
    try {
      for (const mirror of this.allMirrors()) {
        const removals = (mirror.collection.toArray as AnyRow[]).map((row) => ({
          type: "delete" as const,
          key: String(mirror.meta.getKey(row)),
        }));
        if (removals.length > 0) mirror.apply(removals);
      }
    } finally {
      this.#_appF = false;
    }
    this.#rejections.clear();
    this.#_pKeys.clear();
    this.#_refS.clear();
    if (this.#_bufC.length > 0) this.#applyChanges(this.#_bufC.splice(0));
    this.#setLoading(true);
    this.resubscribe();
  }

  resubscribe(): void {
    if (this.#disposed || !this.remote) return;
    if (this.#projectionOffered) this.#client.projections?.forget(this);
    this.#projectionOffered = this.#projectionPending = false;
    this.#client.cancelBorrowedWarm(this.cutId, "resync");
    this.#clearHolds();
    this.#_pLim = undefined;
    this.#_flPref = false;
    this.#_pWin = undefined;
    this.#setExpanding(false);
    this.#_cLim = undefined;
    this.#_rLim = this.#_lim;
    this.#_conf = false;
    this.#_initFl = true;
    this.#_sMore = false;
    this.#paramEpoch += 1;
    this.#_awP = true;
    this.#_awS = true;
    this.#detailFailed = false;
    this.#client.details.transition(this);
    this.#_reconc = true;
    this.#_iRef.clear();
    if (this.#client.hasForegroundLease(this.cutId)) {
      this.#setHold("sub", "foreground-subscribe");
    }
    const planFingerprint = this.#_bypP
      ? undefined
      : this.#client._planFp(this.view.name);
    this.#client.sendControl(
      compactObj({
        type: "subscribe" as const,
        cutId: this.cutId,
        view: this.view.name,
        params: this.#currentParams,
        paramEpoch: this.#paramEpoch,
        planFingerprint,
      }),
    );
    if (this.#_lim !== undefined && this.#_lim !== this.plan.server.limit?.count) {
      if (!this.#client.isScheduledWindowsUnsupported()) {
        this.#setExpanding(true);
      }
      this.#sendLimit(this.#_lim);
    }
  }

  sampleRows(limit = 25): ReadonlyArray<unknown> {
    if (this.#disposed) return [];
    const out: unknown[] = [];
    const keys = this.#orderedKeys();
    const max = Math.min(keys.length, limit);
    for (let i = 0; i < max; i++) {
      const key = keys[i]!;
      const entry = this.#exposed.get(key);
      if (!entry || !AsyncResult.isSuccess(entry)) continue;
      const val = entry.value;
      const byField = this.#nested.get(key);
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
    if (this.#disposed) return EMPTY_STATS;
    let nestedEntries = 0;
    for (const byField of this.#nested.values()) {
      for (const stream of byField.values()) nestedEntries += stream.arrangementSize;
    }
    return {
      active: true,
      entries: this.#exposed.size,
      visible: this.#exposed.size,
      nestedStreams: this.#_nCnt,
      nestedEntries,
      mirrorRows: (this.rootMirror.collection as any).size ?? this.rootMirror.collection.toArray.length,
      resultRows: (this.result as any).size ?? this.result.toArray.length,
      fullScans: 0,
    };
  }

  #_attachView(source: ComposableViewSource, alias: string): {
    readonly manual: ManualCollection;
    readonly unsub: () => void;
    readonly ownedMount?: MountedView<any>;
  } {
    const reuse = this.#client.activeMountsByViewName();
    let parent: MountedView<any>;
    let ownedMount: MountedView<any> | undefined;
    if (isDerivedView(source)) {
      const d = mountDerivedView(this.#client, source, { reuse, owned: false });
      parent = d;
      ownedMount = d;
    } else {
      const existing = reuse.get(source.name);
      if (existing) {
        parent = existing;
      } else {
        parent = this.#client.mount(source);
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
      if (this.#disposed) return;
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
    const record = compactObj({ manual, unsub, ownedMount }) as {
      readonly manual: ManualCollection;
      readonly unsub: () => void;
      readonly ownedMount?: MountedView<any>;
    };
    this.#_vMir.push(record);
    return record;
  }

  attachReactiveParams(paramInput: ReactiveParamInput): void {
    tryCall(this.#_pStop);
    this.#_pStop = watchReactive(
      () => this.#client.normalizeViewParams(this.view, paramInput),
      this.#currentParams,
      () => this.#disposed,
      (next) => {
        this.#_syncPm(next);
        this.updateParams(next);
      },
    );
  }

  dispose(): void {
    if (this.#disposed) return;
    if (this.#client.details.deferDispose(this)) return;
    this.#releaseDemand();
    notifySet(this.#client.terminal, this);
    this.#disposed = true;
    if (this.#projectionOffered) this.#client.projections?.forget(this);
    this.#_pWin = undefined;
    this.#client.cancelBorrowedWarm(this.cutId, "disposed");
    this.#clearHolds();
    tryCall(this.#_pStop);
    this.#_pStop = undefined;
    if (this._pm) {
      this._pm.manual.cleanup();
      this._pm = undefined;
    }
    for (const vm of this.#_vMir.splice(0)) {
      tryCall(vm.unsub);
      vm.manual.cleanup();
      vm.ownedMount?.dispose();
    }
    if (this.remote) this.#client.sendControl({ type: "unsubscribe", cutId: this.cutId });
    this.#client.unregisterMount(this);
    this.#client.emitEvent({
      type: "cut:dispose",
      cutId: this.cutId,
      view: this.view.name,
    });
    unsubscribeOf(this.#resultSub);
    unsubscribeOf(this.#rootSub);
    this.#disposeAllNested();
    for (const c of [
      this.#listeners,
      this.#_oLs,
      this.#_cLs,
      this.#_lLs,
      this.#_mLs,
      this.#_eLs,
      this.#exposed,
      this.#rKey2Key,
      this.#key2RKey,
      this.#key2Root,
      this.#_pKeys,
      this.#_refS,
      this.#rejections,
    ]) {
      c.clear();
    }
    this.#_wKeys = this.#_cKeys = undefined;
    this.#_bufC.length = 0;
    if (this.result !== this.rootMirror.collection) {
      tryCall(() => safeCleanupCollection(this.result as any));
    }
    if (!this.sharedPhysical) {
      this.rootMirror.cleanup();
      for (const mirror of [...this.allMirrors(), ...this.extraMirrors.values()]) mirror.cleanup();
    }
    for (const m of [
      this.sideMirrors,
      this.includeMirrors,
      this.extraMirrors,
      this.#_aSide,
      this.#_fInc,
      this.#_iRef,
    ]) {
      m.clear();
    }
    this.sharedPhysical?.release();
  }
}

// ---------------------------------------------------------------------------
// Client runtime
// ---------------------------------------------------------------------------

interface PendingAck {
  readonly atomicSteps?: readonly { table: string }[];
  resolve(value: unknown): void;
  reject(error: unknown): void;
  onReject?: (cause: Cause.Cause<unknown>) => void;
  onSuccess?: (value: unknown) => void;
  table: string;
  key: string;
  op: string;
  epoch: number;
  createdAt: number;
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
  park(ttlMs: number, maxParked?: number): void;
  dispose(): void;
}

export interface ClientHydrationAccess {
  readonly terminal: Set<(r: MountRuntime) => void>;
  readonly previews: CoverageIndex["previews"];
  readonly mounts: ReadonlyMap<string, MountRuntime>;
  readonly knownServerTables: ReadonlySet<string>;
  seed(watermark: bigint, tables: Record<string, readonly AnyRow[]>): void;
  snapshot(): { readonly watermark: bigint; readonly tables: Record<string, ReadonlyArray<AnyRow>> };
}

export const clientHydration = new WeakMap<IvmClient, ClientHydrationAccess>();

let clientCounter = 0;

class ClientRuntime implements IvmClient {
  readonly transport: Transport;
  readonly dbClient: DbClient;
  readonly #_oDb: boolean;
  readonly #_ov = new Map<string, AnyCollection>();
  readonly #_own = new Map<string, SourceOwnership>();
  readonly #_srcs = new Map<string, AnyTableSource>();
  readonly #_obs = new WeakSet<object>();
  readonly views = new Map<string, ViewDef<any, any>>();
  readonly localCollections = new Map<string, Collection<any, any>>();
  readonly localMetas = new Map<string, TableMeta>();
  readonly tableMetas = new Map<string, TableMeta>();
  readonly terminal: ClientHydrationAccess["terminal"] = new Set();
  readonly mounts = new CoverageIndex();
  readonly #_nCol = new Map<string, Collection<any, string>>();
  readonly #preloads = new Map<string, PreloadEntry>();
  readonly #_hyd = new Map<string, ReadonlyArray<AnyRow>>();
  readonly #_hydK = new Map<string, string>();
  #_hydWm = 0n;
  #_wm = 0n;
  readonly #_srvT = new Set<string>();

  readonly atomic = new AtomicOverlays();
  readonly #_pAck = new Map<number, PendingAck>();
  readonly #_vCh = new Map<
    string,
    { readonly expectedVersion: number; readonly lastClientSeq: number }
  >();
  readonly #_pAct = new Map<
    number,
    {
      readonly action: string;
      readonly epoch: number;
      readonly createdAt: number;
      readonly resolve: (value: any) => void;
      readonly reject: (error: unknown) => void;
    }
  >();
  readonly #_pers = new Map<string, LocalPersistenceHandle>();
  readonly #_sng = new Map<string, SingletonHandle<any>>();
  #_subT?: SubmissionTracker;
  readonly #_sInit = new Map<string, { readonly key: string; readonly keyColumn: string; readonly initial: AnyRow }>();
  readonly #_extL = new Set<string>();
  readonly #_lOrd = new Map<string, Set<string>>();
  readonly #_lTtl = new Map<string, Map<string, ReturnType<typeof setTimeout>>>();
  readonly #_pres = new Map<
    string,
    {
      readonly peers: Map<string, Record<string, unknown>>;
      readonly listeners: Set<(peers: ReadonlyMap<string, Record<string, unknown>>) => void>;
      ownData: Record<string, unknown>;
      joined: boolean;
    }
  >();
  #_cSeq = 0;
  #_cCnt = 0;
  #_sEp = 0;
  readonly #_cid: string;
  readonly #_cPfx: string;
  readonly #_evLs = new Set<(event: ClientDevEvent) => void>();
  readonly #_stLs = new Set<(status: ClientStatus) => void>();
  readonly #_lStr = new Map<string, CollectionLiveStream>();
  readonly #_dHks: Array<() => void> = [];
  readonly #_cPln?: CompiledPlanBundle;
  readonly #_mByV?: Map<string, MergedCutPlan>;
  readonly #_rejV = new Set<string>();
  readonly #_pool = new Map<string, PhysicalPoolEntry>();
  readonly #_mH = new WeakMap<MountedView<any>, ManagedMountController>();
  readonly #_mC = new Set<ManagedMountController>();
  readonly #_mA = new Set<MountRuntime>();
  readonly #scheduler: PreloadScheduler;
  readonly #_fg = new Set<string>();
  readonly #_mHld = new Map<number, () => void>();
  readonly #_aHld = new Map<number, () => void>();
  readonly #_tUns: () => void;
  #_lUns: Array<() => void> = [];
  #disposed = false;
  #_clPr: Promise<void> | undefined;
  #_tOn = true;
  #_tQ = 0;
  activeBatchPromise: Promise<unknown> | undefined;
  readonly tx: ClientTx;
  readonly status: LiveValue<ClientStatus>;

  readonly details: DetailIndex;
  readonly projections?: ReturnType<ProjectionReuse["createClient"]>;
  constructor(config: ClientConfig) {
    this.projections = config.projectionReuse?.createClient();
    this.details = new DetailIndex(this.mounts, () => this.isOnline, config.scheduler?.clock);
    this.transport = config.transport;
    this.#_oDb = !config.dbClient;
    this.dbClient = config.dbClient ?? new DbClient();
    if (config.onEvent) this.#_evLs.add(config.onEvent);
    const clientId = ++clientCounter;
    this.#_cid = `c${clientId}-${Math.random().toString(36).slice(2, 7)}`;
    this.#_cPfx = config.cutIdPrefix ?? `cut:${this.#_cid}`;

    if (config.collections) {
      for (const [key, coll] of Object.entries(config.collections)) {
        if (!isCollection(coll)) {
          throw new TypeError(`createClient: collections["${key}"] must be a live TanStack DB Collection.`);
        }
        this.#_ov.set(key, coll);
      }
    }

    const viewList = !config.views
      ? []
      : Array.isArray(config.views)
        ? config.views
        : Object.values(config.views);
    for (const v of viewList) {
      this.views.set(v.name, v);
      this.#registerViewTables(v);
    }

    if (
      config.compiledPlans &&
      config.compiledPlans.protocolVersion === 1 &&
      typeof config.compiledPlans.bundleFingerprint === "string" &&
      config.compiledPlans.bundleFingerprint.length > 0 &&
      config.compiledPlans.views &&
      typeof config.compiledPlans.views === "object"
    ) {
      this.#_cPln = config.compiledPlans;
      if (config.compiledPlans.mergedCuts && config.compiledPlans.mergedCuts.length > 0) {
        const map = new Map<string, MergedCutPlan>();
        for (const mc of config.compiledPlans.mergedCuts) {
          map.set(mc.physicalCutName, mc);
          for (const sub of mc.subsumedViews) map.set(sub, mc);
        }
        this.#_mByV = map;
      }
    }

    for (const [name, collection] of Object.entries(config.nativeCollections ?? {})) {
      this.#_nCol.set(name, collection);
    }

    const declaredSources: Array<readonly [string, AnyTableSource]> = [];
    const localSources = new Map<string, { readonly source: AnyTableSource; readonly alias?: string }>();
    const singletonSeeds = new Map<string, AnyRow>();
    const registerLocalSource = (tableDef: AnyTableSource, alias?: string) => {
      if (isComposableViewSource(tableDef)) return;
      const meta = getSourceMeta(tableDef, alias);
      if (meta.kind !== "local") return;
      declaredSources.push([alias ?? meta.name, tableDef]);
      // Normalize aliases before creating any collections. Later aliases also
      // check against the canonical override, without a second pass over views.
      if (alias && this.#_ov.has(alias)) {
        const resolved = this.#findOverride(meta.name, alias);
        if (resolved) this.#_ov.set(meta.name, resolved);
      }
      if (!localSources.has(meta.name)) {
        localSources.set(meta.name, { source: tableDef, alias });
      }
      if (isLocalSingleton(tableDef)) {
        const s = getSingletonMeta(tableDef);
        this.#_sInit.set(meta.name, {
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
    for (const [name, entry] of localSources) {
      const singletonSeed = singletonSeeds.get(name);
      this.#_resLoc(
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
    this.#_tOn = obs.status !== "reconnecting" && obs.status !== "closed";
    this.#_tQ = typeof obs.queuedCount === "function" ? obs.queuedCount() : 0;
    this.status = createLiveValue<ClientStatus>(
      () => this.#currentStatus(),
      (listener) => {
        this.#_stLs.add(listener);
        return () => this.#_stLs.delete(listener);
      },
      undefined,
      true,
    );
    const unsubTStatus = obs.onStatusChange?.((s) => {
      const nextOnline = s !== "reconnecting" && s !== "closed";
      this.#_tOn = nextOnline;
      if (!nextOnline) {
        this.#_relNetH();
      }
      this.#scheduler.onOnlineChange(nextOnline);
      this.notifyStatus();
    });
    if (unsubTStatus) this.#_dHks.push(unsubTStatus);
    const unsubTQueue = obs.onQueueChange?.((q) => {
      this.#_tQ = q;
      this.notifyStatus();
    });
    if (unsubTQueue) this.#_dHks.push(unsubTQueue);

    this.#scheduler = new PreloadScheduler(
      {
        isOnline: () => this.#_tOn,
        createWarmRuntime: (view, params, opts) => {
          const cutId = `${this.#_cPfx}:warm:${view.name}:${++this.#_cCnt}`;
          const runtime = new MountRuntime(
            this,
            view,
            cutId,
            params,
            true,
            undefined,
            false,
            compactObj({ priority: opts.priority, window: opts.window, isWarmSpeculative: true }) as any,
          );
          this.mounts.set(cutId, runtime);
          this.notifyStatus();
          return runtime as SchedulerCutRuntime;
        },
        hasForegroundLease: (cutId) => this.#_fg.has(cutId),
        hasForegroundRead: (view, params) => {
          for (const r of this.mounts.exact(view, params)) {
            if (r.view === view && this.#_fg.has(r.cutId) && r.detailPhase() !== "failed" &&
                r.windowLimit() === view.plan.server.limit?.count) return true;
          }
          return false;
        },
        canonicalKey: (viewName, params) => this.#preloadKey(viewName, params),
      },
      config.scheduler,
    );

    this.#_tUns = this.transport.onMessage((message: ServerMessage) => {
      this.#onServerMessage(message);
    });

    this.tx = this.#makeTx();

    const access: ClientHydrationAccess = {
      terminal: this.terminal,
      previews: this.mounts.previews,
      mounts: this.mounts,
      knownServerTables: this.#_srvT,
      seed: (watermark, tables) => this.#seedHydration(watermark, tables),
      snapshot: () => this.#snapshotHydration(),
    };
    clientHydration.set(this, access);
    Object.defineProperty(this, "__ivmHydrationAccess", {
      value: access,
      enumerable: false,
    });
    Object.defineProperty(this, "__ivmRegisterPersistence", {
      value: (name: string, handle: LocalPersistenceHandle) => {
        this.#_pers.set(name, handle);
      },
      enumerable: false,
    });
  }

  #registerViewTables(view: ViewDef<any, any>): void {
    for (const [alias, tableDef] of Object.entries(view.tables) as Array<[string, AnyTableSource]>) {
      const meta = getSourceMeta(tableDef, alias);
      this.tableMetas.set(meta.name, meta);
      if (meta.kind === "server") this.#_srvT.add(meta.name);
    }
    // Plans also know server table names even if a view's tables object is
    // unusually shaped; register those too.
    if (view.plan) {
      if (view.plan.placement === "server") this.#_srvT.add(view.plan.root);
      if (view.plan.serverAggregate) this.#_srvT.add(`__agg:${view.name}`);
      for (const s of [...view.plan.server.joins, ...view.plan.server.includes]) {
        if (s.kind === "server") this.#_srvT.add(s.table);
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

  // ---- hydration & control wire -------------------------------------------

  sendControl(msg: {
    readonly type: "subscribe" | "updateParams" | "setLimit" | "setPriority" | "unsubscribe";
    readonly cutId: string;
    readonly [key: string]: unknown;
  }, propagate = false): void {
    try {
      this.transport.send({ ...msg, clientId: this.#_cid } as ClientMessage);
    } catch (err) {
      if (propagate) throw err;
      if (msg.type === "subscribe" || msg.type === "updateParams" || msg.type === "setLimit") {
        this.mounts.get(msg.cutId)?.onControlError(msg.type);
        this.#scheduler.onControlError(msg.cutId, String(err));
      }
    }
  }

  canUseHydration(view: ViewDef<any, any>, params: Params, isWarmSpeculative?: boolean): boolean {
    if (isWarmSpeculative || this.#_hyd.size === 0) return false;
    if (view.plan.params.length === 0) return true;
    const canon = canonicalParams(params);
    const existing = this.#_hydK.get(view.name);
    if (existing === undefined) {
      this.#_hydK.set(view.name, canon);
      return true;
    }
    return existing === canon;
  }

  getHydratedRows(tableName: string): readonly AnyRow[] | undefined {
    return this.#_hyd.get(tableName);
  }

  isTableHydrated(tableName: string): boolean {
    return this.#_hyd.has(tableName);
  }

  expireHydration(): void {
    this.#_hyd.clear();
    this.#_hydK.clear();
  }

  getHydratedWatermark(): bigint {
    return this.#_hydWm;
  }

  noteWatermark(watermark: bigint): void {
    if (watermark > this.#_wm) {
      this.#_wm = watermark;
      this.notifyStatus();
    }
  }

  #currentStatus(): ClientStatus {
    return {
      online: this.#_tOn,
      queuedMutations: this.#_tQ,
      pendingMutations: this.#_pAck.size + this.#_pAct.size,
      activeCuts: this.mounts.size,
      watermark: this.lastWatermark,
    };
  }

  notifyStatus(): void {
    if (!this.#disposed && this.#_stLs.size > 0) notifySet(this.#_stLs, this.#currentStatus());
  }

  onDispose(fn: () => void): void {
    if (this.#disposed) {
      fn();
      return;
    }
    this.#_dHks.push(fn);
  }

  get lastWatermark(): bigint {
    let max = this.#_wm;
    for (const runtime of this.mounts.values()) {
      if (runtime.watermark > max) max = runtime.watermark;
    }
    return max;
  }

  #seedHydration(watermark: bigint, tables: Record<string, readonly AnyRow[]>): void {
    this.#_hydWm = watermark;
    this.#_wm = watermark;
    this.#_hydK.clear();
    for (const [name, rows] of Object.entries(tables)) {
      if (this.#_srvT.has(name)) this.#_hyd.set(name, rows.map(clean));
    }
    // If foreground runtimes are already mounted, seed their matching mirrors too.
    for (const runtime of this.mounts.values()) {
      if (this.#_isPre(runtime)) continue;
      if (this.canUseHydration(runtime.view, runtime.params(), false)) {
        runtime.seedFromHydration(this.#_hyd);
      }
    }
  }

  #snapshotHydration(): {
    readonly watermark: bigint;
    readonly tables: Record<string, ReadonlyArray<AnyRow>>;
  } {
    const tables: Record<string, Map<string, AnyRow>> = {};
    for (const runtime of this.mounts.values()) {
      if (this.#_isPre(runtime)) continue;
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
      for (const [name, rows] of this.#_hyd) out[name] = [...rows];
    }
    return { watermark: this.lastWatermark, tables: out };
  }

  // ---- local tables -------------------------------------------------------

  #getLocalOrder(name: string): Set<string> {
    return getOr(this.#_lOrd, name, () => new Set());
  }

  #cancelLocalTimer(name: string, key: string): void {
    const map = this.#_lTtl.get(name);
    const timer = map?.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      map!.delete(key);
    }
  }

  #clearLocalTimers(name?: string): void {
    const maps = name !== undefined ? [this.#_lTtl.get(name)] : this.#_lTtl.values();
    for (const map of maps) {
      if (!map) continue;
      for (const timer of map.values()) clearTimeout(timer);
      map.clear();
    }
    if (name === undefined) this.#_lTtl.clear();
  }

  #scheduleLocalTtl(meta: TableMeta | undefined, key: string, row: AnyRow): void {
    if (!meta || meta.kind !== "local") return;
    this.#cancelLocalTimer(meta.name, key);
    if (this.#disposed || meta.ttlMs === undefined) return;
    const rawMs = typeof meta.ttlMs === "function" ? meta.ttlMs(row) : meta.ttlMs;
    if (typeof rawMs !== "number" || !Number.isFinite(rawMs) || rawMs < 0) return;
    const timer = setTimeoutUnref(() => {
      const map = this.#_lTtl.get(meta.name);
      if (map?.get(key) === timer) map.delete(key);
      if (this.#disposed) return;
      if (this.localCollections.get(meta.name)?.has(key)) tryCall(() => this.#txDelete(meta.name, key));
    }, rawMs);
    getOr(this.#_lTtl, meta.name, () => new Map()).set(key, timer);
  }

  #_evictMax(
    meta: TableMeta,
    coll: Collection<any, string>,
    incomingKey: string,
    incomingRow: AnyRow,
  ): void {
    if (meta.maxRows === undefined || meta.maxRows < 1 || coll.has(incomingKey)) return;
    const order = this.#getLocalOrder(meta.name);
    if (order.size < meta.maxRows || (meta.schema && !validateTableRow(meta, incomingRow).ok)) return;
    while (order.size >= meta.maxRows) {
      const oldestKey = order.values().next().value;
      if (oldestKey === undefined) break;
      order.delete(oldestKey);
      this.#cancelLocalTimer(meta.name, oldestKey);
      if (coll.has(oldestKey)) tryCall(() => coll.delete(oldestKey));
    }
  }

  #findOverride(sourceId: string, alias?: string): AnyCollection | undefined {
    const byId = this.#_ov.get(sourceId);
    const byAlias = alias && alias !== sourceId ? this.#_ov.get(alias) : undefined;
    if (byId && byAlias && byId !== byAlias) {
      throw new Error(`Conflicting collection overrides for "${sourceId}" (alias "${alias}").`);
    }
    return byId ?? byAlias;
  }

  #attachLocalObserver(sourceId: string, collection: AnyCollection): void {
    if (this.#_obs.has(collection as object)) return;
    this.#_obs.add(collection as object);
    const sub = collection.subscribeChanges((changes: any[]) => {
      if (this.#disposed) return;
      for (const ch of changes) {
        const key = encodeStreamKey(ch.key as string | number);
        if (ch.type === "delete") {
          this.#_lOrd.get(sourceId)?.delete(key);
          this.#cancelLocalTimer(sourceId, key);
        }
      }
      this.#onLocalChange(sourceId);
    });
    this.#_lUns.push(() => unsubscribeOf(sub));
  }

  #ensureStarted(c: AnyCollection): void {
    if ((c as any).status === "idle") (c as any).startSyncImmediate?.();
  }

  #_resLoc(
    source: AnyTableSource,
    alias?: string,
    seed: readonly AnyRow[] = [],
    idPrefix = "ivm:local:dyn",
  ): AnyCollection {
    const meta = getSourceMeta(source, alias);
    const sourceId = meta.name;
    const prev = this.#_srcs.get(sourceId);
    if (prev && prev !== source && (isNativeSource(prev) || isNativeSource(source))) {
      throw new Error(`Duplicate source ID "${sourceId}" registered with incompatible sources.`);
    }
    if (!prev) this.#_srcs.set(sourceId, source);

    const existing = this.localCollections.get(sourceId);
    const override = this.#findOverride(sourceId, alias);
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
      if (!this.#_oDb && override && isNativeCollectionOptions(source)) {
        for (const val of Object.values(this.dbClient as unknown as Record<string, unknown>)) {
          const entry = val instanceof Map ? (val.get(source.id) as any) : undefined;
          const existingInDb = entry && isCollection(entry.collection) ? entry.collection : isCollection(entry) ? entry : undefined;
          if (existingInDb && existingInDb !== override) {
            throw new Error(`Conflicting collection override for "${source.id}": already materialized in DbClient.`);
          }
        }
      }
      collection = override ?? (source as AnyCollection);
      ownership = "borrowed";
    } else if (isNativeCollectionOptions(source)) {
      collection = this.dbClient.collection(source as any);
      ownership = this.#_oDb ? "owned-dbclient" : "injected-dbclient";
    } else {
      return this.#registerLocal(meta, seed, idPrefix);
    }
    this.#_extL.add(sourceId);
    this.#ensureStarted(collection);
    this.#_own.set(sourceId, ownership);
    this.localCollections.set(sourceId, collection);
    this.#attachLocalObserver(sourceId, collection);
    return collection;
  }

  resolveCollection<S extends AnyTableSource>(source: S, alias?: string): CollectionOfSource<S> {
    const meta = getSourceMeta(source, alias);
    if (meta.kind === "server") {
      throw new Error(`resolveCollection("${meta.name}"): cannot resolve a server table.`);
    }
    return this.#_resLoc(source, alias) as CollectionOfSource<S>;
  }

  #registerLocal(meta: TableMeta, seed: readonly AnyRow[], idPrefix: string): Collection<any, string> {
    this.localMetas.set(meta.name, meta);
    const external = meta.collection as Collection<any, string> | undefined;
    let collection: Collection<any, string>;
    if (external) {
      collection = external;
      this.#_extL.add(meta.name);
      this.#_own.set(meta.name, "borrowed");
      this.#ensureStarted(collection);
      this.localCollections.set(meta.name, collection);
    } else {
      const boundedSeed =
        meta.maxRows !== undefined && seed.length > meta.maxRows
          ? seed.slice(seed.length - meta.maxRows)
          : seed;
      collection = createLocalCollection(meta, boundedSeed, `${idPrefix}:${meta.name}`);
      this.#_own.set(meta.name, "owned");
      this.localCollections.set(meta.name, collection);
      const order = this.#getLocalOrder(meta.name);
      for (const rawRow of boundedSeed) {
        const row = clean(rawRow);
        const key = String(meta.getKey(row));
        order.add(key);
        if (meta.ttlMs !== undefined) {
          this.#scheduleLocalTtl(meta, key, row);
        }
      }
    }
    this.#attachLocalObserver(meta.name, collection);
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
    let inner = this.#_lStr.get(name);
    if (!inner) {
      let coll = this.localCollections.get(name);
      if (!coll && typeof table !== "string") {
        coll = this.#registerLocal(getTableMeta(table), [], "ivm:local:dyn");
      }
      if (!coll) throw new Error(`Unknown local table "${name}"`);
      inner = new CollectionLiveStream(undefined, undefined, undefined, coll);
      this.#_lStr.set(name, inner);
    }
    // Wrap with no-op dispose so mounting/unmounting `h.list(client.db.x)` never kills the client-owned table stream.
    return Object.create(inner, { dispose: { value() {} } }) as LiveStream<Row> & {
      values(): readonly Row[];
      value(key: string): Row | undefined;
    };
  }

  singleton<State extends object>(tableDef: LocalSingleton<State>): SingletonHandle<State> {
    const meta = getTableMeta(tableDef);
    const cached = this.#_sng.get(meta.name);
    if (cached) return cached as SingletonHandle<State>;
    const { key, initial } = getSingletonMeta(tableDef);
    const ensure = () =>
      this.localCollections.get(meta.name) ??
      this.#registerLocal(meta, [{ ...initial, [meta.keyColumn]: key }], "ivm:local:dyn");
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
      return this.#txUpsert(tableDef, { ...next, [meta.keyColumn]: key });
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
    this.#_sng.set(meta.name, handle);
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
    return this.#_tOn;
  }

  hasForegroundLease(cutId: string): boolean {
    return this.#_fg.has(cutId);
  }

  navigating(target: MountRuntime, pending: boolean) { return this.#scheduler.navigating(target, pending); }

  warmMountedWindow(runtime: MountRuntime, options: WarmWindowOptions): PreloadHandle {
    return this.#scheduler.scheduleMountedWarm(runtime as SchedulerCutRuntime, options);
  }

  cancelBorrowedWarm(cutId: string, reason: string): void {
    this.#scheduler.cancelBorrowedCut(cutId, reason);
  }

  createCancelledWarmHandle(view: ViewDef<any, any>, reason: string): PreloadHandle {
    return this.#scheduler.createSettledHandle(view, "cancelled", { state: "cancelled", reason });
  }

  isScheduledWindowsUnsupported(): boolean {
    return this.#scheduler.isScheduledWindowsUnsupported();
  }

  hasForegroundCut(
    viewOrName: AnyViewDef<any> | string,
    params?: Params | ReactiveParamInput,
  ): boolean {
    if (this.#disposed) return false;
    if (isDerivedView(viewOrName)) {
      const bases = unwrapViewDefs(viewOrName);
      return bases.length > 0 && bases.every((base) => this.hasForegroundCut(base, params));
    }
    const view =
      typeof viewOrName === "string"
        ? this.views.get(viewOrName)
        : (this.views.get(viewOrName.name) ?? viewOrName);
    if (!view || !("plan" in view)) return false;
    for (const runtime of this.mounts.exact(view, this.normalizeViewParams(view, params))) {
      if (this.#_fg.has(runtime.cutId)) return true;
    }
    return false;
  }

  acquireForegroundHold(reason: string, priority: Priority = "user-visible", subscription = false): () => void {
    return this.#scheduler.acquireHold(reason, priority, false, subscription);
  }

  enterPriorityScope(priority: Priority): PriorityScopeHandle {
    return this.#scheduler.enterPriorityScope(priority);
  }

  withPriority<T>(priority: Priority, fn: () => T): T {
    return this.#scheduler.withPriority(priority, fn);
  }

  #_relNetH(): void {
    for (const release of this.#_mHld.values()) release();
    this.#_mHld.clear();
    for (const release of this.#_aHld.values()) release();
    this.#_aHld.clear();
    for (const runtime of this.mounts.values()) runtime.onOffline();
  }

  #_isPre(runtime: MountRuntime): boolean {
    if (this.#_fg.has(runtime.cutId)) return false;
    if (this.#scheduler.isUnadoptedWarmCut(runtime.cutId)) return true;
    for (const entry of this.#preloads.values()) {
      if (!entry.adopted && entry.runtime === runtime) return true;
    }
    return false;
  }

  #onLocalChange(_name: string): void {
    if (this.#disposed) return;
    for (const runtime of [...this.mounts.values()]) {
      if (this.#_isPre(runtime)) continue;
      runtime.applyLocalParams();
    }
  }

  // ---- mounting & preloading ---------------------------------------------

  activeMountsByViewName(): Map<string, MountedView<any>> {
    const out = new Map<string, MountedView<any>>();
    for (const runtime of this.mounts.values()) {
      if (this.#_isPre(runtime)) continue;
      if (!out.has(runtime.view.name)) out.set(runtime.view.name, runtime);
    }
    return out;
  }

  coverage<V extends ViewDef<any, any>>(view: V, params?: ReactiveParamInput): QueryCoverage<Extract<keyof ViewRowOf<V>, string>, ViewRowOf<V>>;
  coverage(view: string, params?: ReactiveParamInput): QueryCoverage;
  coverage(viewOrName: ViewDef<any, any> | string, params?: ReactiveParamInput): QueryCoverage {
    const view = typeof viewOrName === "string" ? this.views.get(viewOrName) : viewOrName;
    return queryCoverage(this.mounts, view, view ? this.normalizeViewParams(view, params) : {}, this.projections?.composition);
  }

  #resolveView(viewOrName: ViewDef<any, any> | string): ViewDef<any, any> {
    const view = typeof viewOrName === "string" ? this.views.get(viewOrName) : viewOrName;
    if (!view) throw new Error(`Unknown view "${String(viewOrName)}"`);
    if (typeof viewOrName !== "string" && !this.views.has(view.name)) {
      this.views.set(view.name, view);
      this.#registerViewTables(view);
    }
    for (const [alias, tableDef] of Object.entries(view.tables) as Array<[string, AnyTableSource]>) {
      if (isComposableViewSource(tableDef)) continue;
      const meta = getSourceMeta(tableDef, alias);
      if (meta.kind === "local" && !this.localCollections.has(meta.name)) {
        const seed = isLocalSingleton(tableDef)
          ? [{ ...getSingletonMeta(tableDef).initial, [meta.keyColumn]: getSingletonMeta(tableDef).key }]
          : [];
        this.#_resLoc(tableDef, alias, seed, "ivm:local:dyn");
      }
    }
    return view;
  }

  subscribeEvents(listener: (event: ClientDevEvent) => void): () => void {
    this.#_evLs.add(listener);
    return () => this.#_evLs.delete(listener);
  }

  emitEvent(event: ClientDevEvent): void {
    if (this.#_evLs.size > 0) notifySet(this.#_evLs, event);
  }

  _planFp(viewName: string): string | undefined {
    if (!this.#_cPln || this.#_rejV.has(viewName)) return undefined;
    const cv = this.#_cPln.views?.[viewName];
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

  #normalizeExplicitParams(view: ViewDef<any, any>, rawParams: Params): Params {
    return this.normalizeViewParams(view, rawParams, {});
  }

  #_valMerged(
    view: ViewDef<any, any>,
    mergedCut: MergedCutPlan,
    physicalView: ViewDef<any, any>,
  ): { readonly ok: true; readonly physFingerprint: string } | { readonly ok: false } {
    const views = this.#_cPln?.views;
    const physPlan = views?.[physicalView.name];
    const viewPlan = views?.[view.name];
    if (
      !physPlan ||
      !viewPlan ||
      this.#_rejV.has(physicalView.name) ||
      this.#_rejV.has(view.name) ||
      physPlan.viewName !== physicalView.name ||
      viewPlan.viewName !== view.name ||
      !physPlan.planFingerprint ||
      !viewPlan.planFingerprint ||
      (physPlan.rootTable !== undefined && physPlan.rootTable !== physicalView.plan.root) ||
      (viewPlan.rootTable !== undefined && viewPlan.rootTable !== view.plan.root) ||
      view.plan.root !== physicalView.plan.root ||
      (view.name !== physicalView.name && viewPlan.mergedInto !== mergedCut.physicalCutName)
    ) {
      return { ok: false };
    }
    return { ok: true, physFingerprint: physPlan.planFingerprint };
  }

  #_mkPoolH<RowType = any>(
    view: ViewDef<any, any>,
    physicalView: ViewDef<any, any>,
    poolEntry: PhysicalPoolEntry,
    initialParams: Params,
    hadExplicitParams: boolean,
    reactiveParams?: ReactiveParamInput,
  ): MountedView<RowType> {
    const isPhysical = view.name === physicalView.name;
    let attachedPool: PhysicalPoolEntry | undefined = poolEntry;
    let owners: Map<() => void, boolean> | undefined;
    let released = false;
    let orderVerOffset = 0;
    let paramObserverStop: (() => void) | undefined;
    const stopParamObserver = () => {
      tryCall(paramObserverStop);
      paramObserverStop = undefined;
    };

    let delegate: MountRuntime<RowType>;
    if (isPhysical) {
      delegate = poolEntry.runtime as MountRuntime<RowType>;
    } else {
      const adapterCutId = `${this.#_cPfx}:merged:${view.name}:${++this.#_cCnt}`;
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
      this.#_mA.add(delegate);
    }

    const rowListeners = new Set<(deltas: readonly Delta<RowType, unknown>[]) => void>();
    const oneListeners = new Set<(entry: Entry<RowType, unknown> | undefined) => void>();
    const countListeners = new Set<(count: number) => void>();
    const loadingListeners = new Set<(loading: boolean) => void>();
    const hasMoreListeners = new Set<(hasMore: boolean) => void>();
    const expandingListeners = new Set<(expanding: boolean) => void>();

    let unbindFns: Array<() => void> = [];
    const unbindDelegate = () => {
      for (const fn of unbindFns.splice(0)) tryCall(fn);
    };
    const bindDelegate = (rt: MountRuntime<RowType>) => {
      unbindDelegate();
      const fwd = <T>(src: { subscribe(fn: (v: T) => void): () => void }, dst: Set<(v: T) => void>) =>
        unbindFns.push(src.subscribe((v) => { if (!released && rt === delegate) notifySet(dst, v); }));
      fwd(rt.rows, rowListeners);
      fwd(rt.one, oneListeners);
      fwd(rt.count, countListeners);
      fwd(rt.loading, loadingListeners);
      fwd(rt.hasMore, hasMoreListeners);
      fwd(rt.expanding, expandingListeners);
    };
    bindDelegate(delegate);

    const switchDelegate = (nextRuntime: MountRuntime<RowType>) => {
      const prev = delegate;
      const prevEntries = new Map(prev.rows.entries());
      const prevSnap = [prev.one(), prev.count(), prev.loading(), prev.hasMore(), prev.expanding()] as const;
      orderVerOffset += ((prev.rows as { orderVersion?: () => number }).orderVersion?.() ?? 0) + 1;
      unbindDelegate();
      delegate = nextRuntime;
      if (owners) for (const [end, visible] of owners) {
        prev.setDemand(end);
        delegate.setDemand(end, visible);
      }
      bindDelegate(nextRuntime);

      if (rowListeners.size > 0) {
        const nextEntries = nextRuntime.rows.entries();
        const deltas: Delta<RowType, unknown>[] = [];
        const clk = clock(nextRuntime.watermark, 0);
        for (const [k, oldEntry] of prevEntries) {
          if (!nextEntries.has(k)) deltas.push({ path: [k], value: oldEntry, weight: -1, clock: clk });
        }
        for (const [k, newEntry] of nextEntries) {
          const oldEntry = prevEntries.get(k);
          if (!oldEntry || !entryEqual(oldEntry, newEntry)) deltas.push({ path: [k], value: newEntry, weight: 1, clock: clk });
        }
        if (deltas.length > 0) notifySet(rowListeners, deltas);
      }
      const nextOne = nextRuntime.one();
      if (
        oneListeners.size > 0 &&
        nextOne !== prevSnap[0] &&
        !(nextOne !== undefined && prevSnap[0] !== undefined && entryEqual(nextOne, prevSnap[0]))
      ) {
        notifySet(oneListeners, nextOne);
      }
      const pairs: Array<[Set<any>, unknown, unknown]> = [
        [countListeners, prevSnap[1], nextRuntime.count()],
        [loadingListeners, prevSnap[2], nextRuntime.loading()],
        [hasMoreListeners, prevSnap[3], nextRuntime.hasMore()],
        [expandingListeners, prevSnap[4], nextRuntime.expanding()],
      ];
      for (const [dst, p, n] of pairs) if (dst.size > 0 && n !== p) notifySet(dst, n);
    };

    const fallbackToDynamic = () => {
      if (released || !attachedPool || isPhysical) return;
      detachToDedicated(delegate.params(), true);
    };
    if (!isPhysical) {
      poolEntry.subsumedFallbacks.add(fallbackToDynamic);
    }

    const releasePoolRef = (allowPark: boolean, ttlMs = 0, maxParked?: number) => {
      const pool = attachedPool;
      if (!pool) return;
      attachedPool = undefined;
      pool.subsumedFallbacks.delete(fallbackToDynamic);
      pool.refCount -= 1;
      if (pool.refCount <= 0) {
        if (this.#_pool.get(pool.key) === pool) {
          this.#_pool.delete(pool.key);
        }
        if (allowPark && !this.#disposed && ttlMs > 0 && this.mounts.has(pool.runtime.cutId)) {
          this.#parkRuntime(pool.runtime, ttlMs, maxParked);
        } else {
          pool.runtime.dispose();
        }
      }
    };

    const detachToDedicated = (nextParams: Params, bypassCompiledPlan: boolean) => {
      const oldAdapter = !isPhysical ? delegate : undefined;
      const dedicatedCutId = `${this.#_cPfx}:${view.name}:${++this.#_cCnt}`;
      const dedicated = new MountRuntime<RowType>(
        this,
        view,
        dedicatedCutId,
        nextParams,
        true,
        undefined,
        bypassCompiledPlan,
      );
      this.#registerRuntime(dedicated, false);
      this.#emitMountEvent(dedicated, false);
      switchDelegate(dedicated);
      if (oldAdapter) {
        this.#_mA.delete(oldAdapter);
        oldAdapter.dispose();
      }
      releasePoolRef(false);
    };

    const releaseHandle = (ttlMs = 0, maxParked?: number) => {
      if (released) return;
      const allowPark = !this.#disposed && ttlMs > 0;
      if (owners) for (const end of [...owners.keys()]) tryCall(end);
      released = true;
      stopParamObserver();
      this.#_mC.delete(controller);
      unbindDelegate();
      for (const s of [rowListeners, oneListeners, countListeners, loadingListeners, hasMoreListeners, expandingListeners]) {
        s.clear();
      }
      if (attachedPool) {
        if (!isPhysical) {
          this.#_mA.delete(delegate);
          delegate.dispose();
        }
        releasePoolRef(allowPark, ttlMs, maxParked);
      } else if (allowPark && this.mounts.has(delegate.cutId)) {
        this.#parkRuntime(delegate, ttlMs, maxParked);
      } else {
        delegate.dispose();
      }
    };
    const disposeHandle = () => releaseHandle();
    const controller: ManagedMountController = {
      park: (ttlMs, maxParked) => releaseHandle(ttlMs, maxParked),
      dispose: disposeHandle,
    };

    const rowsStream = createExposedStream<RowType>(
      () => delegate.rows.keys(),
      (key) => delegate.rows.get(key),
      () => released,
      rowListeners,
      disposeHandle,
      undefined,
      () =>
        released
          ? orderVerOffset
          : orderVerOffset + ((delegate.rows as { orderVersion?: () => number }).orderVersion?.() ?? 0),
    );

    const lv = <T>(read: () => T, fb: T, set: Set<(v: T) => void>) =>
      createLiveValue<T>(() => (released ? fb : read()), (l) => (set.add(l), () => set.delete(l)));
    const one = lv(() => delegate.one(), undefined, oneListeners);
    const count = lv(() => delegate.count(), 0, countListeners);
    const loading = lv(() => delegate.loading(), false, loadingListeners);
    const hasMore = lv(() => delegate.hasMore(), false, hasMoreListeners);
    const expanding = lv(() => delegate.expanding(), false, expandingListeners);

    const handle: MountedView<RowType> = {
      setDemand(end, visible) {
        if (released) return;
        if (visible === undefined) owners?.delete(end);
        else (owners ??= new Map()).set(end, visible);
        delegate.setDemand(end, visible);
      },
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
        const nextParams = this.#normalizeExplicitParams(view, rawNextParams);
        if (!attachedPool) {
          delegate.updateParams(nextParams);
          return;
        }
        if (isPhysical && attachedPool.refCount <= 1) {
          const nextPoolKey = `${physicalView.name}\u0000${canonicalParams(nextParams)}`;
          const existingAtNext = this.#_pool.get(nextPoolKey);
          const canUpdateInPlace =
            (!existingAtNext || existingAtNext === attachedPool) &&
            (attachedPool.runtime.hasPrivateParamsMirror ||
              view.plan.params.length === 0 ||
              canonicalParams(nextParams) === canonicalParams(this.computeParamsFor(physicalView)));
          if (canUpdateInPlace) {
            this.#_pool.delete(attachedPool.key);
            attachedPool.key = nextPoolKey;
            this.#_pool.set(nextPoolKey, attachedPool);
            attachedPool.runtime.updateParams(nextParams);
            return;
          }
        }
        detachToDedicated(nextParams, false);
      },
      loadMore: (delta: number) => {
        if (!released) delegate.loadMore(delta);
      },
      prefetchMore: (delta: number, opts?: WindowPrefetchOptions) => {
        if (!released) delegate.prefetchMore(delta, opts);
      },
      warmWindow: (opts: WarmWindowOptions) =>
        released ? this.createCancelledWarmHandle(view, "disposed") : delegate.warmWindow(opts),
      windowLimit: () => delegate.windowLimit(),
      coverage: () => (released ? STALE_COVERAGE : delegate.coverage()),
      dispose: disposeHandle,
      stats: () => (released ? EMPTY_STATS : delegate.stats()),
    };

    if (hasReactiveFn(reactiveParams)) {
      paramObserverStop = watchReactive(
        () => this.normalizeViewParams(view, reactiveParams!),
        initialParams,
        () => released,
        (next) => handle.updateParams(next),
      );
    }

    this.#_mH.set(handle, controller);
    this.details.delegate(handle, () => released ? undefined : delegate);
    this.#_mC.add(controller);
    return handle;
  }

  resolveDetail<N extends ListDetailDef<any, any, any>>(definition: N, options: ResolveDetailOptions<N>): ResolvedDetail<N> {
    return this.details.resolve(definition.detail, options, definition);
  }

  resolveViewDetail<D extends ViewDef<any, any>>(view: D, options: ResolveDetailOptions<AutoDetail<D>>): ResolvedDetail<AutoDetail<D>> {
    return this.details.resolve(view, options);
  }

  bindListDetail<L extends ViewDef<any, any>, D extends ViewDef<any, any>, P extends object, R extends ListDetailRouter = ListDetailRouter>(
    definition: ListDetailDef<L, D, P>, options: BindListDetailOptions<ViewRowOf<L>, R>,
  ): ListDetailBinding<ViewRowOf<L>> {
    const handoffMs = definition.warm ? definition.warm.retain?.handoffMs : undefined;
    if (!definition.__bind) throw new TypeError("Expected a defineListDetail declaration");
    const binding = definition.__bind(this, definition, {
      ...options,
      onDispose: () => {
        this.details.forget(binding);
        options.onDispose?.();
      },
    }, row => this.details.handoff(definition, options.list, row, handoffMs));
    this.details.own(binding);
    return binding;
  }

  clearPreviews(): void {
    this.projections?.clear();
    this.details.clear();
  }

  mount<Out>(view: DerivedValueDef<Out, any, any>): MountedDerivedValue<Out>;
  mount<
    BaseRow, OutRow,
    TWith extends Record<string, ViewDef<any, any> | NativeSource> = any,
    TState extends Record<string, LocalSingleton<any>> = any,
  >(
    view: DerivedViewDef<BaseRow, OutRow, TWith, TState>,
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
    if (this.#disposed) throw new Error("Client is disposed");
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
    const view = this.#resolveView(viewOrName);
    const initialParams = this.normalizeViewParams(view, options?.params);
    // Transparent merged-cut routing when `compiledPlans` maps logical views onto a shared physical cut
    let bypassCompiledPlan = false;
    if (this.#_mByV && !options?.cutId) {
      const mergedCut = this.#_mByV.get(view.name);
      const physicalView = mergedCut ? this.views.get(mergedCut.physicalCutName) : undefined;
      if (mergedCut && physicalView) {
        const validation = this.#_valMerged(view, mergedCut, physicalView);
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
          let poolEntry = this.#_pool.get(poolKey);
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
              const adopted = this.#_tryAdopt(
                physicalView,
                physInitialParams,
                options?.params,
                false,
              );
              if (adopted) {
                this.#_seedSettled(adopted);
                physicalRuntime = adopted;
              }
              if (!physicalRuntime) {
                const physCutId = `${this.#_cPfx}:${physicalView.name}:${++this.#_cCnt}`;
                physicalRuntime = this.#registerRuntime(
                  new MountRuntime(
                    this,
                    physicalView,
                    physCutId,
                    options?.params ? physInitialParams : undefined,
                    Boolean(options?.params),
                  ),
                );
              }
              poolEntry = {
                key: poolKey,
                runtime: physicalRuntime,
                planFingerprint: validation.physFingerprint,
                refCount: 0,
                fingerprintRejected: false,
                subsumedFallbacks: new Set(),
              };
              this.#_pool.set(poolKey, poolEntry);
            }

            poolEntry.refCount += 1;
            return this.#_mkPoolH(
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
      const adopted = this.#_tryAdopt(view, initialParams, options?.params);
      if (adopted) {
        this.#_seedSettled(adopted);
        return adopted;
      }
    }
    const cutId = options?.cutId ?? `${this.#_cPfx}:${view.name}:${++this.#_cCnt}`;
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
    if (!bypassCompiledPlan) this.#_seedSettled(runtime);
    if (hasReactiveFn(options?.params)) runtime.attachReactiveParams(options!.params!);
    return this.#registerRuntime(runtime);
  }

  #registerRuntime(runtime: MountRuntime, foreground = true): MountRuntime {
    if (foreground) this.#_fg.add(runtime.cutId);
    this.mounts.set(runtime.cutId, runtime);
    if (foreground) this.details.register(runtime);
    this.notifyStatus();
    if (foreground) this.#emitMountEvent(runtime, false);
    return runtime;
  }

  #emitMountEvent(runtime: MountRuntime, fromPreload: boolean): void {
    const source = seedBatch(this.mounts, runtime);
    if (source) this.#scheduler.useBatch(source);
    this.emitEvent({
      type: "cut:mount",
      batchSource: source,
      cutId: runtime.cutId,
      view: runtime.view.name,
      params: runtime.params(),
      plan: runtime.view.plan,
      fromPreload,
    });
  }

  #_seedSettled(runtime: MountRuntime): void {
    if (!runtime.loading.get()) return;
    const targetLimit = runtime.windowLimit();
    for (const existing of this.mounts.exact(runtime.view, runtime.params())) {
      const cov = existing.coverage();
      if (
        existing !== runtime &&
        !this.#_isPre(existing) &&
        existing.view === runtime.view &&
        !existing.loading.get() &&
        cov.complete &&
        !cov.partial &&
        existing.windowLimit() === targetLimit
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

  #_tryAdopt(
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
      meta: {
        readonly confirmedLimit?: number;
        readonly requestedLimit?: number;
        readonly exhausted?: boolean;
        readonly hadInFlightBackgroundWindow?: boolean;
      },
    ): MountRuntime => {
      this.#_fg.add(runtime.cutId);
      this.details.register(runtime);
      runtime.promoteToForeground(
        compactObj({
          declaredLimit,
          confirmedLimit: meta.confirmedLimit,
          requestedLimit: meta.requestedLimit,
          exhausted: meta.exhausted,
          hadInFlightBackgroundWindow: meta.hadInFlightBackgroundWindow ? true : undefined,
          followLocalTables: !rawParamInput,
          reactiveParams: attachReactive && rawParamInput ? rawParamInput : undefined,
        }) as any,
      );
      this.#emitMountEvent(runtime, true);
      return runtime;
    };

    const schedOutcome = this.#scheduler.adoptForMount(view, normalizedParams, {
      requirePrivateParamsMirror,
    });
    if (schedOutcome.kind === "adopted-runtime") {
      return adopt(schedOutcome.runtime as MountRuntime, schedOutcome);
    }
    if (schedOutcome.kind === "promoted-queued") {
      return undefined;
    }

    const key = this.#preloadKey(view.name, normalizedParams);
    const preloaded = this.#preloads.get(key);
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
      this.#preloads.delete(key);
      return adopt(preloaded.runtime, preloaded.runtime.getConfirmedMeta());
    }

    return undefined;
  }

  #preloadKey(viewName: string, params: Params): string {
    return `${viewName}\u0000${canonicalParams(params)}`;
  }

  #makePreloadTimer(key: string, entry: PreloadEntry, ttlMs: number): ReturnType<typeof setTimeout> {
    return setTimeoutUnref(() => this.#cancelPreload(key, entry), ttlMs);
  }

  #_combPre(handles: readonly PreloadHandle[]): PreloadHandle {
    const precedence: readonly WarmState[] = ["failed", "running", "suspended", "queued"];
    const aggregateStatus = (): WarmStatus => {
      let loadedRows = 0, targetRows: number | undefined, chunks = 0, bytes: number | undefined, inFlight = false, hasMore: boolean | undefined;
      let hit: WarmStatus | undefined, best = precedence.length;
      let promoted = true, cancelled = true;
      for (const handle of handles) {
        const s = handle.status.get();
        const rank = precedence.indexOf(s.state);
        if (rank >= 0 && rank < best) {
          best = rank;
          hit = s;
        }
        if (s.state !== "promoted") promoted = false;
        if (s.state !== "cancelled") cancelled = false;
        loadedRows += s.loadedRows;
        if (s.targetRows !== undefined) targetRows = (targetRows ?? 0) + s.targetRows;
        chunks += s.chunks;
        if (s.bytes !== undefined) bytes = (bytes ?? 0) + s.bytes;
        inFlight ||= s.inFlight;
        if (s.hasMore !== undefined) hasMore ||= s.hasMore;
      }
      const state = hit?.state ?? (promoted ? "promoted" : cancelled ? "cancelled" : "completed");
      return compactObj({ state, reason: hit?.reason, loadedRows, targetRows, chunks, bytes, inFlight, hasMore }) as WarmStatus;
    };
    const wait = (): Promise<WarmResult> => Promise.all(handles.map((h) => h.done)).then(
        (rs) =>
          rs.find((r) => r.state === "failed") ??
          rs.find((r) => r.state === "cancelled") ??
          (rs.every((r) => r.state === "promoted")
            ? { state: "promoted" as const }
            : (rs.find((r) => r.state === "completed" && r.reason === "target") ?? { state: "completed" as const, reason: "exhausted" as const })),
      );
    const done = warmCompletion(wait);
    const cancel = (reason?: string) => handles.forEach((h) => h.cancel(reason));
    return Object.assign(() => cancel("manual"), {
      id: `warm:group:${handles.map((h) => h.id).join("+")}`,
      status: createLiveValue<WarmStatus>(aggregateStatus, (l) => {
        const unsubs = handles.map((h) => h.status.subscribe(() => l(aggregateStatus())));
        return () => unsubs.forEach((u) => u());
      }),
      pause: () => handles.forEach((h) => h.pause()),
      promote: (priority?: Priority) => handles.forEach(h => h.promote(priority)),
      setPriority: (priority: Priority) => handles.forEach(h => h.setPriority(priority)),
      release: () => handles.forEach(h => h.release()),
      resume: () => handles.forEach((h) => h.resume()),
      cancel,
      done,
    });
  }

  demand(view: AnyViewDef<any> | string, params?: Params | ReactiveParamInput,
    options: ScheduledPreloadOptions & { reason?: import("./scheduler.js").DemandReason } = {}): PreloadHandle {
    return this.preload(view, params, {
      ...options, priority: options.priority ?? "background",
      demandReason: options.reason ?? options.demandReason ?? "manual",
    }) as PreloadHandle;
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
    if (this.#disposed) throw new Error("Client is disposed");

    // Scheduled priority-aware preload path
    if (isScheduledPreloadOptions(options)) {
      if (isDerivedView(viewOrName)) {
        const baseViews = unwrapViewDefs(viewOrName);
        const eligible = baseViews.filter((v) => v.plan.placement !== "local" || v.plan.server.joins.length > 0);
        const targets = eligible.length > 0 ? eligible : baseViews;
        const handles = targets.map((base) => {
          const resolved = this.#resolveView(base);
          const effectiveParams = this.normalizeViewParams(resolved, params);
          return this.#scheduler.schedulePreload(resolved, effectiveParams, options);
        });
        return handles.length === 1 ? handles[0]! : this.#_combPre(handles);
      }
      const view = this.#resolveView(viewOrName);
      const effectiveParams = this.normalizeViewParams(view, params);
      const source = liveBatch(this.mounts, view, effectiveParams)?.source;
      if (!options?.signal?.aborted && options?.strategy !== "expand" &&
          source && this.#scheduler.retainBatch(source.cutId, options?.ttlMs)) {
        return this.#scheduler.createSettledHandle(view, "completed", { state: "completed", reason: "exhausted" });
      }
      return this.#scheduler.schedulePreload(view, effectiveParams, options);
    }

    // Legacy eager preload path (preserves exact behavior + now uses unified param normalization!)
    if (isDerivedView(viewOrName)) {
      const baseViews = unwrapViewDefs(viewOrName);
      const cancels = baseViews.map((base) => this.preload(base, params, options));
      return () => {
        for (const c of cancels) c();
      };
    }
    const view = this.#resolveView(viewOrName);
    const effectiveParams = this.normalizeViewParams(view, params);
    const key = this.#preloadKey(view.name, effectiveParams);
    const ttlMs = options?.ttlMs ?? 5_000;
    const existing = this.#preloads.get(key);
    if (existing && !existing.adopted) {
      clearTimeout(existing.timer);
      existing.timer = this.#makePreloadTimer(key, existing, ttlMs);
      return () => this.#cancelPreload(key, existing);
    }
    const cutId = `${this.#_cPfx}:preload:${view.name}:${++this.#_cCnt}`;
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
    const entry: PreloadEntry = { runtime, timer: undefined as unknown as ReturnType<typeof setTimeout>, adopted: false };
    entry.timer = this.#makePreloadTimer(key, entry, ttlMs);
    this.#preloads.set(key, entry);
    return () => this.#cancelPreload(key, entry);
  }

  #parkRuntime(runtime: MountRuntime, ttlMs: number, maxParked?: number): void {
    this.#_fg.delete(runtime.cutId);
    runtime.demoteToParked();
    const meta = runtime.getConfirmedMeta();
    this.#scheduler.parkRuntime(runtime, ttlMs, maxParked, meta);
  }

  park(
    mounted: MountedView<any>,
    options?: { readonly ttlMs?: number; readonly maxParked?: number },
  ): void {
    const ttlMs = options?.ttlMs ?? 30_000;
    const maxParked = options?.maxParked !== undefined && Number.isFinite(options.maxParked) ? Math.max(1, Math.floor(options.maxParked)) : undefined;
    const managed = this.#_mH.get(mounted);
    if (managed) {
      managed.park(ttlMs, maxParked);
      return;
    }
    const runtime = mounted as MountRuntime;
    if (this.#disposed || ttlMs <= 0 || !this.mounts.has(runtime.cutId)) {
      mounted.dispose();
      return;
    }
    this.#parkRuntime(runtime, ttlMs, maxParked);
  }

  #cancelPreload(key: string, expected?: PreloadEntry): void {
    const entry = this.#preloads.get(key);
    if (!entry || (expected && entry !== expected)) return;
    clearTimeout(entry.timer);
    this.#preloads.delete(key);
    if (!entry.adopted && !this.#_fg.has(entry.runtime.cutId)) {
      entry.runtime.dispose();
    }
  }

  unregisterMount(runtime: MountRuntime): void {
    this.#_fg.delete(runtime.cutId);
    this.#scheduler.unregisterCut(runtime.cutId);
    this.mounts.delete(runtime.cutId);
    this.details.unregister(runtime);
    for (const [key, entry] of this.#preloads) {
      if (entry.runtime === runtime) {
        clearTimeout(entry.timer);
        this.#preloads.delete(key);
      }
    }
    this.notifyStatus();
  }

  nativeCollection(name: string): Collection<any, string> | undefined {
    return this.#_nCol.get(name);
  }

  // ---- mutations ----------------------------------------------------------

  #makeTx(preferredRuntime?: MountRuntime): ClientTx {
    return {
      atomic: (table, key, changes) => {
        this.#_chkWr(table);
        return this.#atomicTx([{ table: tableNameOf(table), key, changes: changes as AtomicStep["changes"] }]);
      },
      insert: ((t: any, r: AnyRow) => this.#txInsert(t, r, preferredRuntime)) as ClientTx["insert"],
      update: ((t: any, k: string, fn: (r: AnyRow) => AnyRow) => this.#txUpdate(t, k, fn, preferredRuntime)) as ClientTx["update"],
      patch: ((t: any, k: string, p: Record<string, unknown>) => this.#txUpdate(t, k, (r) => ({ ...r, ...p }), preferredRuntime)) as ClientTx["patch"],
      upsert: ((t: any, r: AnyRow) => this.#txUpsert(t, r, preferredRuntime)) as ClientTx["upsert"],
      delete: ((t: any, k: string) => this.#txDelete(t, k, preferredRuntime)) as ClientTx["delete"],
      batch: (fn) => this.#txBatch(fn, preferredRuntime),
    };
  }

  txFor(runtime: MountRuntime): ClientTx {
    return this.#makeTx(runtime);
  }

  #runtimeMirrorFor(runtime: MountRuntime, tableName: string): ManualCollection | undefined {
    if (!runtime.remote || runtime.plan.serverAggregate) return undefined;
    return runtime.allMirrors().find((m) => m.meta.name === tableName);
  }

  #_subTrk(): SubmissionTracker {
    const existing = getClientSubmissionTracker(this);
    if (existing) return existing;
    if (!this.#_subT) {
      this.#_subT = createSubmissionTracker(this);
    }
    return this.#_subT;
  }

  get pending(): PendingSelectors {
    return this.#_subTrk().pending;
  }

  get submissions(): SubmissionSelectors {
    return this.#_subTrk().submissions;
  }

  #findServerTarget(tableName: string, key?: string): {
    runtime: MountRuntime;
    manual: ManualCollection;
    meta: TableMeta;
  } | undefined {
    if (key !== undefined) {
      for (const runtime of this.mounts.values()) {
        if (this.#_isPre(runtime)) continue;
        const manual = this.#runtimeMirrorFor(runtime, tableName);
        if (manual && manual.collection.has(key)) return { runtime, manual, meta: manual.meta };
      }
      return undefined;
    }
    for (const runtime of this.mounts.values()) {
      if (this.#_isPre(runtime)) continue;
      const manual = this.#runtimeMirrorFor(runtime, tableName);
      if (manual) return { runtime, manual, meta: manual.meta };
    }
    return undefined;
  }

  #resolveServerMeta(tableOrName: Table<any, any> | string): TableMeta | undefined {
    const explicit = tableMetaOf(tableOrName);
    if (explicit) return explicit;
    const target = this.#findServerTarget(tableNameOf(tableOrName));
    return target?.meta ?? this.tableMetas.get(tableNameOf(tableOrName));
  }

  #isLocalTable(table: Table<any, any> | string): boolean {
    const name = tableNameOf(table);
    const descriptorMeta = tableMetaOf(table);
    if (descriptorMeta) return descriptorMeta.kind === "local";
    return this.localCollections.has(name) && !this.#findServerTarget(name);
  }

  #findTargetFor(
    table: Table<any, any> | string,
    preferredRuntime?: MountRuntime,
    key?: string,
  ): { runtime: MountRuntime; manual: ManualCollection; meta: TableMeta } | undefined {
    const name = tableNameOf(table);
    const descriptorMeta = tableMetaOf(table);
    if (descriptorMeta?.kind === "local") return undefined;
    if (preferredRuntime && this.mounts.has(preferredRuntime.cutId)) {
      const manual = this.#runtimeMirrorFor(preferredRuntime, name);
      if (manual && (key === undefined || manual.collection.has(key))) {
        return { runtime: preferredRuntime, manual, meta: manual.meta };
      }
    }
    return this.#findServerTarget(name, key);
  }

  #updateCollection(coll: Collection<any, string>, key: string, fn: (row: AnyRow) => AnyRow): TxResult {
    return attemptTx(() =>
      coll.update(key, (draft: any) => {
        const prev = clean({ ...draft } as AnyRow);
        replaceDraft(draft, fn(prev) ?? prev);
      }),
    );
  }

  #localOrNative(table: Table<any, any> | string): Collection<any, string> | undefined {
    const name = tableNameOf(table);
    if (this.#isLocalTable(table)) {
      let local = this.localCollections.get(name);
      if (!local && typeof table !== "string") {
        const meta = getTableMeta(table);
        if (meta.collection) local = this.#registerLocal(meta, [], "ivm:local:dyn");
      }
      if (!local) throw new Error(`Unknown local table "${name}"`);
      return local;
    }
    return this.#_nCol.get(name);
  }

  #_chkWr(table: unknown): void {
    if (isNativeSource(table)) {
      throw new Error(
        `Native collection "${getSourceId(table)}": use its native write/transaction API.`,
      );
    }
    if (
      table &&
      typeof table === "object" &&
      ("plan" in table || isDerivedView(table) || isDerivedValue(table))
    ) {
      throw new Error("Views and derived results are read-only.");
    }
  }

  #txInsert(
    table: Table<any, any> | string,
    row: AnyRow,
    preferredRuntime?: MountRuntime,
  ): TxResult {
    this.#_chkWr(table);
    const name = tableNameOf(table);
    const meta = this.#resolveServerMeta(table) ?? this.localMetas.get(name);
    const cleanValue = clean(prepareInsertRow(meta, row));
    const direct = this.#localOrNative(table);
    if (direct) {
      const isLocal = this.#isLocalTable(table);
      const localMeta = isLocal ? (meta ?? this.localMetas.get(name)) : undefined;
      const key = localMeta ? String(localMeta.getKey(cleanValue)) : String(cleanValue.id ?? "");
      if (isLocal && localMeta) {
        this.#_evictMax(localMeta, direct, key, cleanValue);
      }
      const res = attemptTx(() => direct.insert(cleanValue as any));
      if (isLocal && localMeta && direct.has(key)) {
        this.#getLocalOrder(localMeta.name).add(key);
        this.#scheduleLocalTtl(localMeta, key, cleanValue);
      }
      return res;
    }
    const target = this.#findTargetFor(table, preferredRuntime);
    if (target) {
      target.runtime.clearRejection(String(target.meta.getKey(cleanValue)));
      return attemptTx(() => target.manual.collection.insert(cleanValue as any));
    }
    const key = meta ? String(meta.getKey(cleanValue)) : String(cleanValue.id ?? "");
    return txResultFromPromise(this.sendMutation(undefined, name, { op: "insert", key, row: cleanValue }));
  }

  #txUpdate(
    table: Table<any, any> | string,
    key: string,
    fn: (row: AnyRow) => AnyRow,
    preferredRuntime?: MountRuntime,
  ): TxResult {
    this.#_chkWr(table);
    const direct = this.#localOrNative(table);
    if (direct) {
      const isLocal = this.#isLocalTable(table);
      const localMeta = isLocal
        ? (this.localMetas.get(tableNameOf(table)) ?? tableMetaOf(table))
        : undefined;
      let capturedNext: AnyRow | undefined;
      const res = this.#updateCollection(direct, key, (prev) => {
        const next = fn(prev) ?? prev;
        capturedNext = clean(next);
        return next;
      });
      if (isLocal && localMeta && capturedNext !== undefined && direct.has(key)) {
        this.#scheduleLocalTtl(localMeta, key, capturedNext);
      }
      return res;
    }
    const target = this.#findTargetFor(table, preferredRuntime, key);
    if (target) {
      target.runtime.clearRejection(key);
      return this.#updateCollection(target.manual.collection, key, fn);
    }
    const meta = this.#resolveServerMeta(table);
    const prev = (meta ? this.#findServerRow(meta, key) : undefined) ?? {};
    const baseVersion = baseVersionOf(meta, prev);
    return txResultFromPromise(
      this.sendMutation(undefined, tableNameOf(table), compactObj({ op: "update" as const, key, row: clean(fn(prev)), baseVersion }) as any),
    );
  }

  #txUpsert(
    table: Table<any, any> | string,
    row: AnyRow,
    preferredRuntime?: MountRuntime,
  ): TxResult {
    this.#_chkWr(table);
    const name = tableNameOf(table);
    const meta = this.#resolveServerMeta(table) ?? this.localMetas.get(name);
    const prepared = prepareInsertRow(meta, row);
    const cleaned = clean(prepared);
    const key = meta ? String(meta.getKey(cleaned)) : String(cleaned.id ?? "");
    const coll =
      this.#localOrNative(table) ?? this.#findTargetFor(table, preferredRuntime, key)?.manual.collection;
    return coll?.has(key)
      ? this.#txUpdate(table, key, () => cleaned, preferredRuntime)
      : this.#txInsert(table, prepared, preferredRuntime);
  }

  #atomicTx(steps: AtomicStep[], edits: BatchMutationOp[] = []): AtomicTx {
    const crud = structuredClone(edits);
    const epoch = this.#_sEp;
    const operationId = Date.now() + ":" + crypto.randomUUID();
    const authority = this.atomic.authority;
    const targets = [...steps, ...crud];
    const affectedRows = new Set(targets.map(s => JSON.stringify([s.table, s.key]))).size;
    const wire: AtomicWire = { operationId, authority: authority ?? "", steps: structuredClone(steps) };
    let current: AtomicTx;
    let sequence = 0;
    const attempt = (): AtomicTx => {
      const finish = (p: Promise<unknown>) => Object.assign(txResultFromPromise(p), { operationId, retry: attempt });
      if (!authority || (crud.length && !this.atomic.mixed) || authority !== this.atomic.authority || epoch !== this.#_sEp || !this.#_tOn || this.#disposed ||
          Date.now() - Number(operationId.slice(0, 13)) > 300_000) {
        return finish(Promise.reject(new Error("Atomic mutation unsupported, offline, expired, or session changed")));
      }
      const pending = this.#_pAck.has(sequence);
      const clientSeq = pending ? sequence : ++this.#_cSeq;
      const msg = { type: "mutateBatch" as const, clientSeq, clientId: this.#_cid,
        ops: [{ table: "@atomic", key: operationId, op: "atomic" as const, row: wire }, ...crud] };
      if (pending) {
        try {
          this.transport.send(msg);
        } catch (error) {
          this.#settlePending(false, clientSeq, this.#_wm, false, undefined, error);
        }
        return current;
      }
      const optimistic = !crud.length && sequence === 0;
      sequence = clientSeq;
      const timeout = setTimeout(() => {
        this.#settlePending(false, clientSeq, this.#_wm, false, undefined,
          new Error("Atomic outcome uncertain. Retry the same operation to resolve."));
      }, 30_000);
      const uncertain = () => {
        this.atomic.record(operationId, affectedRows, "uncertain");
        this.atomic.settle(operationId);
      };
      current = finish(this.#dispatchTracked(false, clientSeq, (resolve, reject) => {
        this.atomic.record(operationId, affectedRows, "pending");
        this.#_pAck.set(clientSeq, {
          resolve, reject,
          onReject: cause => {
            const tag = (causeError(cause) as { _tag?: string })?._tag;
            if (tag === "IvmConflictError" || tag === "IvmAuthError" || tag === "IvmValidationError" || tag === "IvmNotFoundError") {
              this.atomic.record(operationId, affectedRows, "rejected");
              this.atomic.settle(operationId);
            } else uncertain();
          },
          onSuccess: (v: any) => {
            this.atomic.record(operationId, affectedRows, v?.outcome === "duplicate" ? "duplicate" : "applied");
            this.atomic.settle(operationId, v?.affected);
          },
          table: "@atomic", op: "atomic", atomicSteps: targets, key: operationId, epoch, createdAt: Date.now(),
        });
        if (optimistic) this.atomic.begin(operationId, wire.steps);
        this.emitEvent({ type: "mutation:send", clientSeq, table: "@atomic", key: operationId, op: "update", operationId,
          atomicTargets: targets.map(t => ({ kind: "row", table: t.table, key: t.key,
            fields: Object.keys(("changes" in t ? t.changes : t.row) ?? {}) })) });
      }, msg, () => {
        uncertain();
        this.emitEvent({ type: "mutation:ack", clientSeq, table: "@atomic", op: "atomic", key: operationId,
          ok: false, watermark: this.#_wm });
      }).finally(() => clearTimeout(timeout)));
      return current;
    };
    return attempt();
  }

  #txBatch(
    fn: (tx: BatchTxBuilder) => void,
    preferredRuntime?: MountRuntime,
  ): TxResult {
    type Queued =
      | { kind: "insert"; table: Table<any, any> | string; row: AnyRow }
      | { kind: "upsert"; table: Table<any, any> | string; row: AnyRow }
      | { kind: "update"; table: Table<any, any> | string; key: string; fn: (r: AnyRow) => AnyRow }
      | { kind: "delete"; table: Table<any, any> | string; key: string };

    const queued: Queued[] = [];
    const steps: AtomicStep[] = [];
    const builder: BatchTxBuilder = {
      atomic: (table, key, changes) => {
        this.#_chkWr(table);
        steps.push({ table: tableNameOf(table), key, changes: changes as AtomicStep["changes"] });
      },
      insert: ((table: any, row: AnyRow) => { queued.push({ kind: "insert", table, row }); }) as BatchTxBuilder["insert"],
      update: ((table: any, key: string, updater: (r: AnyRow) => AnyRow) => { queued.push({ kind: "update", table, key, fn: updater }); }) as BatchTxBuilder["update"],
      patch: ((table: any, key: string, partial: Record<string, unknown>) => {
        queued.push({ kind: "update", table, key, fn: (row) => ({ ...row, ...partial }) });
      }) as BatchTxBuilder["patch"],
      upsert: ((table: any, row: AnyRow) => { queued.push({ kind: "upsert", table, row }); }) as BatchTxBuilder["upsert"],
      delete: (table, key) => { queued.push({ kind: "delete", table, key }); },
    };
    fn(builder);
    if (steps.length && !queued.length) return this.#atomicTx(steps);
    if (queued.length === 0) return txResultFromPromise(Promise.resolve());

    for (const item of queued) {
      this.#_chkWr(item.table);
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
      return meta ? this.#findServerRow(meta, key) : undefined;
    };
    const writeStage = (tableName: string, key: string, row: AnyRow | null) => {
      getOr(stagedServer, tableName, () => new Map()).set(key, row);
    };
    const pushOp = (
      op: BatchMutationOp,
      target: { runtime: MountRuntime; manual: ManualCollection; meta: TableMeta } | undefined,
      apply: () => TxResult,
    ) => {
      wireOps.push(op);
      if (target) {
        touchedRuntimes.push({ runtime: target.runtime, key: op.key });
        optimisticApplies.push(apply);
      }
    };

    for (const item of queued) {
      const name = tableNameOf(item.table);
      if (this.#isLocalTable(item.table) || this.#_nCol.has(name)) {
        localOps.push(() =>
          item.kind === "insert"
            ? this.#txInsert(item.table, item.row, preferredRuntime)
            : item.kind === "upsert"
              ? this.#txUpsert(item.table, item.row, preferredRuntime)
              : item.kind === "update"
                ? this.#txUpdate(item.table, item.key, item.fn, preferredRuntime)
                : this.#txDelete(item.table, item.key, preferredRuntime),
        );
        continue;
      }

      const lookupKey = item.kind === "update" || item.kind === "delete" ? item.key : undefined;
      const target = this.#findTargetFor(item.table, preferredRuntime, lookupKey);
      const meta = target?.meta ?? this.#resolveServerMeta(item.table);
      const emitOp = (
        op: "insert" | "update" | "delete",
        key: string,
        row: AnyRow | undefined,
        baseVersion: string | number | undefined,
        apply: () => TxResult,
      ) => {
        writeStage(name, key, row ?? null);
        pushOp(
          compactObj({ table: name, op, key, row, baseVersion }) as BatchMutationOp,
          target,
          apply,
        );
      };

      if (item.kind === "insert" || item.kind === "upsert") {
        const prepared = prepareInsertRow(meta, item.row);
        const cleaned = clean(prepared);
        const key = meta ? String(meta.getKey(cleaned)) : String(cleaned.id ?? "");
        const prevRow = readServerRow(name, key);
        const isUpdate = item.kind === "upsert" && prevRow !== undefined;
        emitOp(
          isUpdate ? "update" : "insert",
          key,
          cleaned,
          isUpdate ? baseVersionOf(meta, prevRow) : undefined,
          () => (isUpdate ? this.#txUpdate(item.table, key, () => cleaned, target!.runtime) : this.#txInsert(item.table, prepared, target!.runtime)),
        );
      } else if (item.kind === "update") {
        const prevRow = readServerRow(name, item.key) ?? {};
        const next = clean(item.fn(prevRow));
        emitOp("update", item.key, next, baseVersionOf(meta, prevRow), () =>
          this.#txUpdate(item.table, item.key, () => next, target!.runtime),
        );
      } else {
        emitOp("delete", item.key, undefined, baseVersionOf(meta, readServerRow(name, item.key)), () =>
          this.#txDelete(item.table, item.key, target!.runtime),
        );
      }
    }

    if (steps.length) {
      if (localOps.length) throw new Error("Mixed batches require server tables");
      return this.#atomicTx(steps, wireOps);
    }
    const localResults = localOps.map((run) => run());
    if (wireOps.length === 0) {
      return txResultFromPromise(Promise.all(localResults.map((r) => r.settled)));
    }

    const clientSeq = ++this.#_cSeq;
    const batchKey = wireOps.map((o) => `${o.table}:${o.key}`).join(",");
    const batchPromise = this.#dispatchTracked(
      false,
      clientSeq,
      (resolve, reject) => {
        this.#_pAck.set(clientSeq, {
          resolve,
          reject,
          onReject: (cause) => touchedRuntimes.forEach(({ runtime, key }) => runtime.markRejected(key, cause)),
          onSuccess: () => touchedRuntimes.forEach(({ runtime, key }) => runtime.clearRejection(key)),
          table: "@batch",
          key: batchKey,
          op: "batch",
          epoch: this.#_sEp,
          createdAt: Date.now(),
        });
        this.emitEvent({ type: "mutation:send", clientSeq, table: "@batch", op: "update", key: batchKey });
      },
      { type: "mutateBatch", clientSeq, clientId: this.#_cid, ops: wireOps },
    );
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

  #txDelete(
    table: Table<any, any> | string,
    key: string,
    preferredRuntime?: MountRuntime,
  ): TxResult {
    this.#_chkWr(table);
    const direct = this.#localOrNative(table);
    if (direct) {
      if (this.#isLocalTable(table)) {
        const name = tableNameOf(table);
        this.#_lOrd.get(name)?.delete(key);
        this.#cancelLocalTimer(name, key);
      }
      return attemptTx(() => direct.delete(key));
    }
    const target = this.#findTargetFor(table, preferredRuntime, key);
    if (target) {
      target.runtime.clearRejection(key);
      return attemptTx(() => target.manual.collection.delete(key));
    }
    const meta = this.#resolveServerMeta(table);
    const baseVersion = baseVersionOf(meta, meta ? this.#findServerRow(meta, key) : undefined);
    return txResultFromPromise(
      this.sendMutation(undefined, tableNameOf(table), compactObj({ op: "delete" as const, key, baseVersion }) as any),
    );
  }

  #findServerRow(meta: TableMeta, key: string): AnyRow | undefined {
    for (const runtime of this.mounts.values()) {
      if (this.#_isPre(runtime)) continue;
      const row = this.#runtimeMirrorFor(runtime, meta.name)?.collection.get(key);
      if (row) return clean(row as AnyRow);
    }
    return undefined;
  }

  // ---- wire ---------------------------------------------------------------

  #dispatchTracked<T>(
    isAction: boolean,
    clientSeq: number,
    register: (resolve: (v: T) => void, reject: (e: unknown) => void) => void,
    wireMsg: any,
    onSendError?: () => void,
  ): Promise<T> {
    const holds = isAction ? this.#_aHld : this.#_mHld;
    const map = isAction ? this.#_pAct : this.#_pAck;
    return new Promise<T>((resolve, reject) => {
      register(resolve, reject);
      this.notifyStatus();
      if (this.#_tOn) {
        holds.set(clientSeq, this.#scheduler.acquireHold("mutation", "critical", false));
      }
      try {
        this.transport.send(wireMsg);
      } catch (error) {
        onSendError?.();
        holds.get(clientSeq)?.();
        holds.delete(clientSeq);
        map.delete(clientSeq);
        this.notifyStatus();
        reject(error);
      }
    });
  }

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
    const clientSeq = ++this.#_cSeq;
    const chainKey = `${table}:${message.key}`;
    let wireBaseVersion = message.baseVersion;
    let wireBaseClientSeq: number | undefined;
    const prevChain = this.#_vCh.get(chainKey);
    if (message.op !== "insert" && wireBaseVersion !== undefined) {
      if (prevChain) {
        wireBaseVersion = prevChain.expectedVersion;
        wireBaseClientSeq = prevChain.lastClientSeq;
      }
      if (message.op === "update" && typeof wireBaseVersion === "number") {
        this.#_vCh.set(chainKey, {
          expectedVersion: wireBaseVersion + 1,
          lastClientSeq: clientSeq,
        });
      } else if (message.op === "delete") {
        this.#_vCh.delete(chainKey);
      }
    }
    const releaseChain = () => {
      if (this.#_vCh.get(chainKey)?.lastClientSeq === clientSeq) {
        this.#_vCh.delete(chainKey);
      }
    };
    return this.#dispatchTracked(
      false,
      clientSeq,
      (resolve, reject) => {
        this.#_pAck.set(clientSeq, {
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
          epoch: this.#_sEp,
          createdAt: Date.now(),
        });
        this.emitEvent({ type: "mutation:send", clientSeq, table, op: message.op, key: message.key });
      },
      compactObj({
        type: "mutate",
        clientSeq,
        clientId: this.#_cid,
        table,
        op: message.op,
        key: message.key,
        row: message.row,
        baseVersion: wireBaseVersion,
        baseClientSeq: wireBaseClientSeq,
      }),
      releaseChain,
    );
  }

  action<Input, Output>(
    actionDef: ActionDef<Input, Output>,
    input: Input,
  ): ActionResult<Output> {
    if (this.#disposed) return actionResultOf(Promise.reject(new Error("Client is disposed")));
    const clientSeq = ++this.#_cSeq;
    return actionResultOf(
      this.#dispatchTracked<Output>(
        true,
        clientSeq,
        (resolve, reject) => {
          this.#_pAct.set(clientSeq, {
            action: actionDef.name,
            epoch: this.#_sEp,
            createdAt: Date.now(),
            resolve,
            reject,
          });
          this.emitEvent({ type: "action:send", clientSeq, action: actionDef.name });
        },
        compactObj({
          type: "action",
          clientSeq,
          clientId: this.#_cid,
          action: actionDef.name,
          input,
          idempotent: actionDef.idempotent ? true : undefined,
        }),
      ),
    );
  }

  resetSession(options: ResetSessionOptions = {}): void {
    if (this.#disposed) return;
    // Invalidate session generation & cancel all scheduled jobs/timers/permits FIRST!
    this.#_sEp += 1;
    this.atomic.clear(true);
    this.projections?.clear();
    this.details.reset();
    this.#scheduler.resetSession("session-reset");
    this.#_relNetH();
    // Reject late callbacks from prior account / session before rebinding
    const rejectAll = (map: Map<number, { reject(err: unknown): void }>, label: string) => {
      for (const [seq, p] of [...map]) {
        map.delete(seq);
        p.reject(new Error(`Session reset before ${label} settled`));
      }
    };
    rejectAll(this.#_pAck, "mutation");
    rejectAll(this.#_pAct, "action");
    (this.transport as { resetSession?: () => void }).resetSession?.();
    for (const key of [...this.#preloads.keys()]) this.#cancelPreload(key);
    this.#_hyd.clear();
    this.#_hydK.clear();
    this.#_hydWm = 0n;
    this.#_wm = 0n;
    this.#_vCh.clear();
    this.#_rejV.clear();

    const keepNames = new Set<string>(
      options.clearLocal && typeof options.clearLocal === "object"
        ? (options.clearLocal.keep ?? []).map(tableNameOf)
        : [],
    );
    const isPreserved = (name: string) =>
      keepNames.has(name) ||
      (this.localMetas.get(name) as { persistScope?: string } | undefined)?.persistScope === "device";
    if (options.clearLocal) {
      for (const [name, coll] of this.localCollections) {
        if (isPreserved(name) || this.#_extL.has(name)) continue;
        const meta = this.localMetas.get(name);
        this.#clearLocalTimers(name);
        this.#_lOrd.get(name)?.clear();
        for (const row of [...(coll.toArray as AnyRow[])]) {
          tryCall(() => coll.delete(meta ? String(meta.getKey(row)) : String(row.id ?? "")));
        }
        const s = this.#_sInit.get(name);
        if (s) tryCall(() => coll.insert({ ...s.initial, [s.keyColumn]: s.key } as any));
      }
      for (const [name, handle] of this.#_pers) {
        if (!isPreserved(name)) handle.clear();
      }
    }
    if (options.storagePrefix !== undefined) {
      for (const [name, handle] of this.#_pers) {
        if (!keepNames.has(name)) handle.setPrefix(options.storagePrefix);
      }
    }

    for (const runtime of [...this.mounts.values()]) {
      if (!this.#_isPre(runtime)) runtime.resetForSession();
    }
    this.details.resume();
    tryCall((this.transport as { reconnect?: () => void }).reconnect);

    this.notifyStatus();
    this.emitEvent({ type: "session:reset" });
  }

  #sendPresence(room: string, op: "join" | "update" | "leave", data?: AnyRow): void {
    sendSafe(this.transport, compactObj({ type: "presence", room, peerId: this.#_cid, op, data }));
  }

  #notifyPresence(state: {
    readonly peers: Map<string, Record<string, unknown>>;
    readonly listeners: Set<(peers: ReadonlyMap<string, Record<string, unknown>>) => void>;
  }): void {
    notifySet(state.listeners, new Map(state.peers));
  }

  presence<TData extends Record<string, unknown> = Record<string, unknown>>(
    room: string,
    initialData: TData = {} as TData,
  ): PresenceRoomHandle<TData> {
    let state = this.#_pres.get(room);
    if (!state) {
      state = { peers: new Map(), listeners: new Set(), ownData: { ...initialData }, joined: false };
      this.#_pres.set(room, state);
    } else {
      state.ownData = { ...state.ownData, ...initialData };
    }
    const peerId = this.#_cid;
    state.peers.set(peerId, { ...state.ownData });
    if (!state.joined) {
      state.joined = true;
      this.#sendPresence(room, "join", { ...state.ownData });
    }
    const subscribePeers = (listener: (peers: ReadonlyMap<string, Readonly<TData>>) => void) => {
      state!.listeners.add(listener as any);
      return () => state!.listeners.delete(listener as any);
    };
    const readPeers = () => new Map(state!.peers) as ReadonlyMap<string, Readonly<TData>>;
    const peersLive = createLiveValue<ReadonlyMap<string, Readonly<TData>>>(readPeers, subscribePeers);
    const countLive = createLiveValue<number>(() => state!.peers.size, (l) => subscribePeers((m) => l(m.size)));
    return {
      room,
      peerId,
      peers: peersLive,
      count: countLive,
      list: () => [...peersLive().values()],
      others: () => [...peersLive()].filter(([id]) => id !== peerId).map(([, d]) => d),
      set: (partial) => {
        if (this.#disposed) return;
        state!.ownData = { ...state!.ownData, ...partial };
        state!.peers.set(peerId, { ...state!.ownData });
        this.#sendPresence(room, "update", { ...state!.ownData });
        this.#notifyPresence(state!);
      },
      subscribe: subscribePeers,
      leave: () => {
        if (!state!.joined) return;
        state!.joined = false;
        state!.peers.delete(peerId);
        this.#sendPresence(room, "leave");
        this.#notifyPresence(state!);
        if (state!.listeners.size === 0) this.#_pres.delete(room);
      },
    };
  }

  #handlePresenceFrame(room: string, frame: DeltaFrame): void {
    const state = this.#_pres.get(room);
    if (!state) return;
    for (const delta of frame.deltas) {
      const peerId = delta.path[0];
      if (!peerId) continue;
      if (delta.weight === -1) state.peers.delete(peerId);
      else if (AsyncResult.isSuccess(delta.value)) state.peers.set(peerId, clean((delta.value.value ?? {}) as AnyRow));
    }
    this.#notifyPresence(state);
  }

  #_onPlanFb(frame: DeltaFrame): void {
    for (const delta of frame.deltas) {
      const cutId = delta.path[0];
      const viewName = delta.path[1];
      if (viewName) this.#_rejV.add(viewName);
      if (cutId) {
        for (const poolEntry of [...this.#_pool.values()]) {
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

  #onServerMessage(message: ServerMessage): void {
    if (this.#disposed || !message) return;
    const msgType = (message as any).type;
    if (msgType === "mutationAck" || msgType === "actionAck") {
      const m = message as any;
      if ((m.clientId !== undefined && m.clientId !== this.#_cid) || typeof m.clientSeq !== "number") return;
      const isAction = msgType === "actionAck";
      const wm = typeof m.watermark === "bigint" ? m.watermark : m.watermark !== undefined ? BigInt(m.watermark) : this.#_wm;
      if (isAction) this.noteWatermark(wm);
      this.#settlePending(isAction, m.clientSeq, wm, m.ok !== false, m.value, m.error);
      return;
    }
    if (msgType !== "frame") return;
    const frame = message.frame;
    if (frame.capabilities !== undefined) {
      this.atomic.mixed = frame.capabilities.includes("atomicMixedV1");
      this.atomic.authority = frame.capabilities.includes("atomicAddV1")
        ? frame.capabilities.find(c => c.startsWith("atomicAuthority:"))?.slice("atomicAuthority:".length)
        : undefined;
      this.#scheduler.recordServerCapabilities(frame.capabilities);
    }
    if (frame.cutId === "@ack" || frame.cutId === "@action") {
      this.#handleFrameAck(frame, frame.cutId === "@action");
      return;
    }
    if (frame.cutId === "@planFallback") {
      this.#_onPlanFb(frame);
      return;
    }
    if (frame.cutId === "@controlError" || frame.cutId === "@control") {
      if (frame.clientId !== undefined && frame.clientId !== this.#_cid) return;
      for (const delta of frame.deltas) {
        const targetCutId = delta.path[0];
        if (!targetCutId) continue;
        const msg = AsyncResult.isFailure(delta.value)
          ? String(causeError(delta.value.cause as Cause.Cause<unknown>))
          : "Control request failed";
        if (!this.mounts.get(targetCutId)?.onControlError(delta.path[1], delta.path[2], delta.path[3])) continue;
        this.#scheduler.onControlError(targetCutId, msg);
      }
      return;
    }
    if (frame.cutId === "@resync") {
      this.atomic.clear();
      this.clearPreviews();
      this.#scheduler.resetSession("resync");
      for (const key of [...this.#preloads.keys()]) {
        this.#cancelPreload(key);
      }
      for (const runtime of [...this.mounts.values()]) {
        if (!this.#_isPre(runtime)) runtime.resubscribe();
      }
      return;
    }
    if (frame.cutId.startsWith("@presence:")) {
      this.#handlePresenceFrame(frame.cutId.slice("@presence:".length), frame);
      return;
    }
    const runtime = this.mounts.get(frame.cutId);
    if (!runtime) return;
    const operation = frame.clientId === this.#_cid ? frame.atomicOperationId : undefined;
    const refresh = operation !== undefined ? this.atomic.included(operation, frame.cutId) : undefined;
    if (operation && runtime.detailPhase() === "confirmed" && frame.watermark <= runtime.watermark) {
      refresh?.();
      return;
    }
    const applied = runtime.handleFrame(frame);
    refresh?.();
    if (!applied) return;
    this.#scheduler.onFrameApplied(frame.cutId, frame);
  }

  #ackMeta(delta: Delta<any, any>): { ok: boolean; conflict?: true; errorTag?: string } {
    const ok = delta.weight === 1 && AsyncResult.isSuccess(delta.value);
    if (ok || !AsyncResult.isFailure(delta.value)) return { ok };
    const err = causeError(delta.value.cause as Cause.Cause<unknown>);
    return compactObj({
      ok,
      conflict: isIvmConflictError(err) ? (true as const) : undefined,
      errorTag: err && typeof err === "object" && "_tag" in err ? String((err as { _tag?: unknown })._tag) : undefined,
    }) as { ok: boolean; conflict?: true; errorTag?: string };
  }

  #settlePending(
    isAction: boolean,
    seq: number,
    watermark: bigint,
    ok: boolean,
    val: unknown,
    causeOrErr: unknown,
    extraMeta?: { readonly conflict?: true; readonly errorTag?: string },
  ): void {
    const holds = isAction ? this.#_aHld : this.#_mHld;
    holds.get(seq)?.();
    holds.delete(seq);
    const isCause = Cause.isCause(causeOrErr);
    const err = isCause
      ? causeError(causeOrErr as Cause.Cause<unknown>)
      : causeOrErr instanceof Error
        ? causeOrErr
        : new Error(String(causeOrErr ?? (isAction ? "Action rejected" : "Mutation rejected")));
    if (isAction) {
      const p = this.#_pAct.get(seq);
      if (!p) return;
      this.#_pAct.delete(seq);
      if (p.epoch !== this.#_sEp) return;
      this.notifyStatus();
      this.emitEvent({ type: "action:ack", clientSeq: seq, action: p.action, watermark, ok, ...extraMeta });
      ok ? p.resolve(val) : p.reject(err);
      return;
    }
    const p = this.#_pAck.get(seq);
    if (!p) return;
    this.#_pAck.delete(seq);
    if (p.epoch !== this.#_sEp) return;
    this.notifyStatus();
    this.emitEvent({ type: "mutation:ack", clientSeq: seq, table: p.table, op: p.op, key: p.key, watermark, ok, ...extraMeta });
    if (ok) {
      p.onSuccess?.(val);
      p.resolve(val);
    } else {
      p.onReject?.(isCause ? (causeOrErr as Cause.Cause<unknown>) : Cause.fail(err));
      p.reject(err);
    }
  }

  #handleFrameAck(frame: DeltaFrame, isAction: boolean): void {
    if (frame.clientId !== undefined && frame.clientId !== this.#_cid) return;
    if (isAction) this.noteWatermark(frame.watermark);
    for (const delta of frame.deltas) {
      const seq = delta.ackClientSeq;
      if (seq === undefined) continue;
      const meta = this.#ackMeta(delta);
      const val = meta.ok ? (delta.value as AsyncResult.Success<unknown, unknown>).value : undefined;
      const err = meta.ok
        ? undefined
        : AsyncResult.isFailure(delta.value)
          ? isAction
            ? causeError(delta.value.cause as Cause.Cause<unknown>)
            : delta.value.cause
          : undefined;
      this.#settlePending(isAction, seq, frame.watermark, meta.ok, val, err, meta);
    }
  }

  activeCuts(): number {
    return this.mounts.size;
  }

  pendingFor(r: MountRuntime) {
    for (const p of this.#_pAck.values()) {
      if (p.op === "batch" || (p.atomicSteps
        ? p.atomicSteps.some(s => this.#runtimeMirrorFor(r, s.table))
        : this.#runtimeMirrorFor(r, p.table))) return true;
    }
    return false;
  }

  pendingMutations(): number {
    return this.#_pAck.size + this.#_pAct.size;
  }

  peekParkedRow(cutId: string, key: string): unknown {
    if (!this.#scheduler.isParkedCut(cutId)) return undefined;
    return this.mounts.get(cutId)?.value(key);
  }

  inspect(): ClientInspectSnapshot {
    const localTables: Record<string, number> = {};
    const localTableDetails: ClientInspectSnapshot["localTableDetails"][number][] = [];
    for (const [name, c] of this.localCollections) {
      const rows = (c as any).size ?? c.toArray.length;
      localTables[name] = rows;
      const meta = this.localMetas.get(name);
      const isSingleton = Boolean(meta?.singleton);
      localTableDetails.push({
        name,
        sourceId: (c as { id?: string }).id || name,
        ownership: this.#_own.get(name) ?? (this.#_extL.has(name) ? "borrowed" : "owned"),
        readiness: String((c as { status?: string }).status ?? "ready"),
        execution: "client",
        rows,
        persist: meta?.persist ?? false,
        broadcast: Boolean(meta?.broadcast),
        singleton: isSingleton,
        get sampleRows() {
          return (c.toArray as AnyRow[]).slice(0, 25).map((r) => {
            const cl = cleanRow(r);
            if (isSingleton && cl && typeof cl === "object" && (cl as any).id === "singleton") {
              const { id: _, ...rest } = cl as Record<string, unknown>;
              return rest;
            }
            return cl;
          });
        },
      });
    }
    return {
      lastWatermark: this.lastWatermark,
      status: this.#currentStatus(),
      activeCuts: [...this.mounts.values()].map((r) => ({
        cutId: r.cutId,
        view: r.view.name,
        params: r.params(),
        watermark: r.watermark,
        plan: r.plan,
        stats: r.stats(),
        ...r.inspectMeta(),
        role: this.#_fg.has(r.cutId) ? "foreground" : this.#scheduler.isParkedCut(r.cutId) ? "parked" : "preload",
        get sampleRows() {
          return r.sampleRows(25);
        },
      })),
      derivedViews: getClientDerivedSnapshots(this),
      atomicOperations: this.atomic.inspect(this.#_tOn),
      pendingMutations: [
        ...this.#mapWith(this.#_pAck, (clientSeq, p) => ({ clientSeq, kind: "mutation" as const, table: p.table, op: p.op, key: p.key, createdAt: p.createdAt })),
        ...this.#mapWith(this.#_pAct, (clientSeq, a) => ({ clientSeq, kind: "action" as const, table: "@action", op: "action", key: a.action, createdAt: a.createdAt })),
      ].sort((a, b) => a.clientSeq - b.clientSeq),
      localTables,
      localTableDetails,
      preloadCount: this.#preloads.size + this.#scheduler.parkedCount,
      listDetails: this.details.inspect(),
      scheduler: this.#scheduler.inspect(),
      warming: warmObservers.has(this) ? Array.from(warmObservers.get(this)!, o => o.snapshot()) : undefined,
    };
  }

  #startCleanupOnce(): Promise<void> {
    if (!this.#_clPr) {
      this.#_clPr = this.#_oDb
        ? Promise.resolve().then(() => this.dbClient.cleanup())
        : Promise.resolve();
    }
    return this.#_clPr;
  }

  #mapWith<T>(map: Map<number, any>, fn: (seq: number, entry: any) => T): T[] {
    return [...map.entries()].map(([seq, entry]) => fn(seq, entry));
  }

  #tearDownSync(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const op of this.#_pAck.values()) if (op.atomicSteps) op.reject(new Error("Disposed before atomic outcome"));
    this.atomic.clear(true);
    this.projections?.clear();
    this.details.reset(true);
    this.#scheduler.dispose();
    this.#_relNetH();
    this.#clearLocalTimers();
    for (const key of [...this.#preloads.keys()]) this.#cancelPreload(key);
    for (const ctrl of [...this.#_mC]) ctrl.dispose();
    for (const adapter of [...this.#_mA]) adapter.dispose();
    for (const runtime of [...this.mounts.values()]) runtime.dispose();
    for (const [room, state] of [...this.#_pres]) {
      if (state.joined) this.#sendPresence(room, "leave");
      state.listeners.clear();
    }
    unsubscribeOf(this.#_tUns);
    for (const unsub of this.#_lUns.splice(0)) unsub();
    for (const hook of this.#_dHks.splice(0)) tryCall(hook);
    for (const stream of this.#_lStr.values()) stream.dispose();
    this.#_subT?.dispose();
    this.#_subT = undefined;
    for (const [name, c] of this.localCollections) {
      if (!this.#_extL.has(name)) safeCleanupCollection(c as any);
    }
    for (const m of [
      this.#_fg,
      this.#_lOrd,
      this.#_mC,
      this.#_mA,
      this.#_pool,
      this.#_rejV,
      this.#_pres,
      this.mounts,
      this.#_lStr,
      this.#_stLs,
      this.#_pAck,
      this.#_vCh,
      this.#_pAct,
      this.#_pers,
      this.#_evLs,
      this.localCollections,
      this.#_extL,
      this.#_own,
      this.#_srcs,
    ]) {
      m.clear();
    }
  }

  dispose(): void {
    this.#tearDownSync();
    this.#startCleanupOnce().catch(() => {});
  }

  disposeAsync(): Promise<void> {
    this.dispose();
    return this.#startCleanupOnce();
  }
}

export function createClient(config: ClientConfig): IvmClient {
  return new ClientRuntime(config);
}
