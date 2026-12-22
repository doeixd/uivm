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
  type Delta,
  type DeltaFrame,
  type Entry,
  type KeyPath,
  type LiveStream,
} from "@doeixd/uivm-core";
import {
  BaseQueryBuilder,
  BasicIndex,
  IR,
  createLiveQueryCollection,
  deepEquals,
  type Collection,
} from "@tanstack/db";
import {
  cleanRow,
  createLocalCollection,
  createManualCollection,
  safeCleanupCollection,
  type ManualCollection,
} from "./collections.js";
import type { CutPlan, IncludeSpec, Params, SideJoinSpec } from "./plan.js";
import {
  getSingletonMeta,
  getTableMeta,
  isLocalSingleton,
  type InitialQueryBuilder,
  type LocalSingleton,
  type Table,
  type TableMeta,
  type ViewDef,
} from "./query.js";
import type { BatchMutationOp, ServerMessage, Transport } from "./transport.js";

type AnyRow = Record<string, any>;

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
  insert<Row extends object>(table: Table<Row, any>, row: Row): void;
  insert(table: string, row: Record<string, unknown>): void;
  update<Row extends object>(
    table: Table<Row, any>,
    key: string,
    fn: (row: Readonly<Row>) => Row,
  ): void;
  update(
    table: string,
    key: string,
    fn: (row: Record<string, any>) => Record<string, any>,
  ): void;
  patch<Row extends object>(table: Table<Row, any>, key: string, partial: Partial<Row>): void;
  patch(table: string, key: string, partial: Record<string, unknown>): void;
  upsert<Row extends object>(table: Table<Row, any>, row: Row): void;
  upsert(table: string, row: Record<string, unknown>): void;
  delete(table: Table<any, any> | string, key: string): void;
}

export interface ClientTx {
  insert<Row extends object>(table: Table<Row, any>, row: Row): TxResult;
  insert(table: string, row: Record<string, unknown>): TxResult;
  update<Row extends object>(
    table: Table<Row, any>,
    key: string,
    fn: (row: Readonly<Row>) => Row,
  ): TxResult;
  update(
    table: string,
    key: string,
    fn: (row: Record<string, any>) => Record<string, any>,
  ): TxResult;
  /** Partial shallow merge helper: `tx.patch(todos, id, { done: true })`. */
  patch<Row extends object>(table: Table<Row, any>, key: string, partial: Partial<Row>): TxResult;
  patch(table: string, key: string, partial: Record<string, unknown>): TxResult;
  /** Insert if absent, otherwise replace the existing row by key. */
  upsert<Row extends object>(table: Table<Row, any>, row: Row): TxResult;
  upsert(table: string, row: Record<string, unknown>): TxResult;
  delete(table: Table<any, any> | string, key: string): TxResult;
  /**
   * Multi-table atomic transaction: groups writes into one `mutateBatch` wire
   * message with a single server LSN and atomic optimistic rollback if any op fails.
   */
  batch(fn: (tx: BatchTxBuilder) => void): TxResult;
}

export interface SingletonHandle<State extends object> {
  get(): Readonly<State>;
  set(partial: Partial<State>): TxResult;
  replace(next: State): TxResult;
  update(fn: (prev: Readonly<State>) => State): TxResult;
  subscribe(listener: (state: Readonly<State>) => void): () => void;
}

export interface LiveValue<T> {
  get(): T;
  subscribe(listener: (value: T) => void): () => void;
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
  peers(): ReadonlyMap<string, Readonly<TData>>;
  set(data: Partial<TData>): void;
  subscribe(listener: (peers: ReadonlyMap<string, Readonly<TData>>) => void): () => void;
  leave(): void;
}

export interface MountedView<RowType = unknown> {
  readonly cutId: string;
  readonly view: ViewDef<any, any>;
  readonly rows: LiveStream<RowType> & { dispose(): void };
  /** Live single-row handle tracking the first visible entry (ideal for detail/aggregate views). */
  readonly one: LiveValue<Entry<RowType, unknown> | undefined>;
  /** Live count of visible rows in this mounted view. */
  readonly count: LiveValue<number>;
  readonly result: Collection<any, string>;
  readonly tx: ClientTx;
  readonly watermark: bigint;
  params(): Params;
  updateParams(params: Params): void;
  /** Incrementally expand a `.limit(K)` live cut window without resetting mounted rows. */
  loadMore(delta: number): void;
  /** Current live window limit (when the view uses `.limit(K)` or `loadMore`). */
  windowLimit(): number | undefined;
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
    };

export interface ClientInspectSnapshot {
  readonly lastWatermark: bigint;
  readonly activeCuts: ReadonlyArray<{
    readonly cutId: string;
    readonly view: string;
    readonly params: Params;
    readonly watermark: bigint;
    readonly plan: CutPlan;
    readonly stats: MountStats;
  }>;
  readonly pendingMutations: ReadonlyArray<{
    readonly clientSeq: number;
    readonly table: string;
    readonly op: string;
    readonly key: string;
  }>;
  readonly localTables: Readonly<Record<string, number>>;
  readonly preloadCount: number;
}

export interface IvmClient {
  readonly tx: ClientTx;
  readonly lastWatermark: bigint;
  mount<TTables extends Record<string, Table<any, any>>, Row>(
    view: ViewDef<TTables, Row>,
    options?: { cutId?: string },
  ): MountedView<Row>;
  mount<Row = unknown>(viewName: string, options?: { cutId?: string }): MountedView<Row>;
  preload<TTables extends Record<string, Table<any, any>>, Row>(
    view: ViewDef<TTables, Row> | string,
    params?: Params,
    options?: { ttlMs?: number },
  ): () => void;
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
  /** Typed ergonomic handle for a `localSingleton` / `localAtom` table. */
  singleton<State extends object>(table: LocalSingleton<State>): SingletonHandle<State>;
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
}

export interface ClientConfig {
  readonly transport: Transport;
  readonly views: readonly ViewDef<any, any>[] | Record<string, ViewDef<any, any>>;
  readonly localData?: Record<string, readonly AnyRow[]>;
  readonly localTables?: readonly Table<any, any, any>[];
  readonly cutIdPrefix?: string;
  readonly nativeCollections?: Record<string, Collection<any, string>>;
  /** Optional zero-overhead observability / DevTools hook. */
  readonly onEvent?: (event: ClientDevEvent) => void;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const clean = <T extends object>(row: T): T => cleanRow(row);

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!sameValue(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!(key in b)) return false;
      if (!sameValue(a[key], b[key])) return false;
    }
    return true;
  }
  try {
    return deepEquals(a, b);
  } catch {
    return false;
  }
}

function entryEqual(a: Entry<unknown, unknown>, b: Entry<unknown, unknown>): boolean {
  if (a._tag !== b._tag || a.waiting !== b.waiting) return false;
  if (AsyncResult.isSuccess(a) && AsyncResult.isSuccess(b)) {
    return sameValue(a.value, b.value);
  }
  if (AsyncResult.isFailure(a) && AsyncResult.isFailure(b)) {
    if (a.cause !== b.cause) return false;
    const aPrev = Option.isSome(a.previousSuccess) ? a.previousSuccess.value : undefined;
    const bPrev = Option.isSome(b.previousSuccess) ? b.previousSuccess.value : undefined;
    if ((aPrev === undefined) !== (bPrev === undefined)) return false;
    if (aPrev && bPrev && !entryEqual(aPrev, bPrev)) return false;
    return true;
  }
  return true;
}

const causeError = (cause: Cause.Cause<unknown>): unknown => {
  const found = Cause.findErrorOption(cause);
  if (Option.isSome(found)) {
    return found.value instanceof Error ? found.value : new Error(String(found.value));
  }
  return new Error(Cause.pretty(cause as any));
};

function canonicalParams(params: Params): string {
  const normalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(normalize);
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(value as Record<string, unknown>).sort()) {
        out[key] = normalize((value as Record<string, unknown>)[key]);
      }
      return out;
    }
    return value;
  };
  return JSON.stringify(normalize(params));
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

function txResultOf(tx: any): TxResult {
  const settled = Promise.resolve()
    .then(() => tx.when("settled"))
    .then(() => undefined);
  settled.catch(() => {});
  return {
    tx,
    settled,
    when: (state) => tx.when(state),
    then: (onfulfilled, onrejected) => settled.then(onfulfilled, onrejected),
    catch: (onrejected) => settled.catch(onrejected),
  };
}

function txResultFromPromise(promise: Promise<unknown>, tx?: any): TxResult {
  const settled = promise.then(() => undefined);
  settled.catch(() => {});
  return {
    tx,
    settled,
    when: () => settled,
    then: (onfulfilled, onrejected) => settled.then(onfulfilled, onrejected),
    catch: (onrejected) => settled.catch(onrejected),
  };
}

function attemptTx(fn: () => any): TxResult {
  try {
    return txResultOf(fn());
  } catch (error) {
    return txResultFromPromise(Promise.reject(error));
  }
}

const tableNameOf = (table: Table<any, any, any> | string): string =>
  typeof table === "string" ? table : getTableMeta(table).name;

const tableMetaOf = (table: Table<any, any, any> | string): TableMeta | undefined =>
  typeof table === "string" ? undefined : getTableMeta(table);

// ---------------------------------------------------------------------------
// Stable child stream wrapping TanStack DB include() child collections (FR-3)
// ---------------------------------------------------------------------------

class CollectionLiveStream<A = unknown, E = unknown> implements LiveStream<A, E> {
  readonly path: KeyPath;
  private entriesMap = new Map<string, Entry<A, E>>();
  private listeners = new Set<(deltas: readonly Delta<A, E>[]) => void>();
  private subscription: any;
  private disposed = false;

  constructor(
    private readonly runtime: MountRuntime<any>,
    private readonly parentKey: string,
    private readonly field: string,
    private readonly collection: Collection<any, string>,
  ) {
    this.path = [parentKey, field];
    for (const row of collection.toArray) {
      const key = childKeyOf(row as AnyRow);
      if (key === undefined) continue;
      const waiting = (row as AnyRow).$hasPendingWrites === true;
      this.entriesMap.set(key, AsyncResult.success(clean(row as AnyRow) as A, { waiting }) as Entry<A, E>);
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
    const seen = new Set<string>();
    for (const row of this.collection.toArray) {
      const key = childKeyOf(row as AnyRow);
      if (key === undefined || seen.has(key)) continue;
      if (!this.entriesMap.has(key)) continue;
      seen.add(key);
      out.push(key);
    }
    for (const key of this.entriesMap.keys()) {
      if (!seen.has(key)) out.push(key);
    }
    return out;
  }

  keys(): readonly string[] {
    if (this.disposed) return [];
    return this.keysFromCollection();
  }

  get(key: string): Entry<A, E> | undefined {
    return this.entriesMap.get(key);
  }

  entries(): ReadonlyMap<string, Entry<A, E>> {
    if (this.disposed) return new Map();
    const out = new Map<string, Entry<A, E>>();
    for (const key of this.keysFromCollection()) {
      const entry = this.entriesMap.get(key);
      if (entry) out.set(key, entry);
    }
    return out;
  }

  subscribe(listener: (deltas: readonly Delta<A, E>[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private onChanges(changes: any[]): void {
    if (this.disposed) return;
    const deltas: Delta<A, E>[] = [];
    for (const change of changes) {
      const key = String(change.key);
      if (change.type === "delete") {
        const old = this.entriesMap.get(key);
        if (!old) continue;
        this.entriesMap.delete(key);
        deltas.push({
          path: [this.parentKey, this.field, key],
          value: old,
          weight: -1,
          clock: clock(this.runtime.watermark, 0),
        });
        continue;
      }
      const raw = change.value as AnyRow | undefined;
      if (!raw) continue;
      const waiting = raw.$hasPendingWrites === true;
      const next = AsyncResult.success(clean(raw) as A, { waiting }) as Entry<A, E>;
      const old = this.entriesMap.get(key);
      if (old && entryEqual(old, next)) continue;
      this.entriesMap.set(key, next);
      if (old) {
        deltas.push({
          path: [this.parentKey, this.field, key],
          value: old,
          weight: -1,
          clock: clock(this.runtime.watermark, 0),
        });
      }
      deltas.push({
        path: [this.parentKey, this.field, key],
        value: next,
        weight: 1,
        clock: clock(this.runtime.watermark, 0),
      });
    }
    if (deltas.length) {
      for (const listener of [...this.listeners]) listener(deltas);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      unsubscribeOf(this.subscription);
    } catch {
      /* ignore */
    }
    this.subscription = undefined;
    this.listeners.clear();
    this.entriesMap.clear();
  }
}

function childKeyOf(row: AnyRow): string | undefined {
  const key = row?.["$key"];
  if (typeof key === "string" || typeof key === "number") return String(key);
  if (Array.isArray(key)) {
    return key.length === 1 ? String(key[0]) : JSON.stringify(key);
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Mount runtime
// ---------------------------------------------------------------------------

class MountRuntime<RowType = any> implements MountedView<RowType> {
  readonly cutId: string;
  readonly view: ViewDef<any, any>;
  readonly plan: CutPlan;
  readonly rootMeta: TableMeta;
  readonly rootMirror: ManualCollection;
  readonly sideMirrors = new Map<string, ManualCollection>();
  readonly includeMirrors = new Map<string, ManualCollection>();
  readonly extraMirrors = new Map<string, ManualCollection>();
  readonly result: Collection<any, string>;
  readonly rows: LiveStream<RowType> & { dispose(): void };
  readonly one: LiveValue<Entry<RowType, unknown> | undefined>;
  readonly count: LiveValue<number>;
  readonly tx: ClientTx;

  private readonly client: ClientRuntime;
  private readonly aliasSideMirror = new Map<string, ManualCollection>();
  private readonly fieldInclude = new Map<string, { mirror: ManualCollection; meta: TableMeta }>();
  private readonly includeRefs = new Map<string, Map<string, Set<string>>>();
  private readonly resultSub: any;
  private readonly rootSub: any;
  private readonly exposed = new Map<string, Entry<RowType, unknown>>();
  private readonly rKey2Key = new Map<string, string>();
  private readonly key2RKey = new Map<string, string>();
  private readonly pendingKeys = new Set<string>();
  private readonly bufChanges: any[] = [];
  private readonly refreshSet = new Set<string>();
  private readonly orderCols: readonly string[] | null;
  private waitingKeys: string[] | undefined;
  private orderVer = 0;
  private readonly fullScans = 0;
  private readonly listeners = new Set<(deltas: readonly Delta<RowType, unknown>[]) => void>();
  private readonly oneListeners = new Set<(entry: Entry<RowType, unknown> | undefined) => void>();
  private readonly countListeners = new Set<(count: number) => void>();
  private lastOneEntry: Entry<RowType, unknown> | undefined;
  private lastCountValue = 0;
  private readonly rejections = new Map<string, Cause.Cause<unknown>>();
  private readonly nested = new Map<string, Map<string, CollectionLiveStream>>();
  private nestedCount = 0;

  private currentParams: Params;
  private paramEpoch = 0;
  private currentLimit?: number;
  private paramWaiting = false;
  private awaitingParamFrame = false;
  private lastWatermarkValue = 0n;
  private disposed = false;
  private applyingFrame = false;

  constructor(
    client: ClientRuntime,
    view: ViewDef<any, any>,
    cutId: string,
    initialParams?: Params,
  ) {
    this.client = client;
    this.view = view;
    this.plan = view.plan;
    this.cutId = cutId;
    this.lastWatermarkValue = client.getHydratedWatermark();

    const rootMeta = client.tableMeta(view, this.plan.root);
    if (!rootMeta) {
      throw new Error(`View "${view.name}" is missing metadata for root table "${this.plan.root}"`);
    }
    this.rootMeta = rootMeta;

    this.rootMirror = this.createServerMirror(
      rootMeta,
      `ivm:${cutId}:root:${rootMeta.name}`,
    );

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

    // Any remaining server tables referenced by the view need a collection to
    // bind into the native query even if no cut stream feeds them directly.
    for (const tableDef of Object.values(view.tables) as unknown[]) {
      const meta = getTableMeta(tableDef as Table<any, any, any>);
      if (meta.kind !== "server") continue;
      if (meta.name === rootMeta.name) continue;
      if (this.sideMirrors.has(meta.name) || this.includeMirrors.has(meta.name)) continue;
      if (this.extraMirrors.has(meta.name)) continue;
      const mirror = this.createServerMirror(meta, `ivm:${cutId}:extra:${meta.name}`);
      this.extraMirrors.set(meta.name, mirror);
    }

    const bound: Record<string, Collection<any, string>> = {};
    for (const [key, tableDef] of Object.entries(view.tables) as Array<[string, unknown]>) {
      const meta = getTableMeta(tableDef as Table<any, any, any>);
      if (meta.kind === "local") {
        const local = client.localCollection(meta.name);
        if (local) bound[key] = local;
        continue;
      }
      const native = client.nativeCollection(meta.name);
      if (native) {
        bound[key] = native;
        continue;
      }
      if (meta.name === rootMeta.name) {
        bound[key] = this.rootMirror.collection;
      } else if (this.sideMirrors.has(meta.name)) {
        bound[key] = this.sideMirrors.get(meta.name)!.collection;
      } else if (this.includeMirrors.has(meta.name)) {
        bound[key] = this.includeMirrors.get(meta.name)!.collection;
      } else if (this.extraMirrors.has(meta.name)) {
        bound[key] = this.extraMirrors.get(meta.name)!.collection;
      }
    }

    this.currentLimit = this.plan.server.limit?.count;

    let capturedOrderBy: any[] = [];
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
                this.plan.server.limit !== undefined && this.plan.client.where.length === 0;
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

    this.rows = Object.assign(
      {
        keys: () => (this.disposed ? [] : this.orderedKeys()),
        get: (key: string) => (this.disposed ? undefined : this.exposed.get(key)),
        entries: () => {
          const out = new Map<string, Entry<RowType, unknown>>();
          if (this.disposed) return out;
          for (const key of this.orderedKeys()) {
            const entry = this.exposed.get(key);
            if (entry) out.set(key, entry);
          }
          return out;
        },
        subscribe: (listener: (deltas: readonly Delta<RowType, unknown>[]) => void) => {
          this.listeners.add(listener);
          return () => this.listeners.delete(listener);
        },
        dispose: () => this.dispose(),
      },
      { orderVersion: () => this.orderVer },
    );

    this.one = {
      get: () => (this.disposed ? undefined : this.firstEntry()),
      subscribe: (listener) => {
        this.oneListeners.add(listener);
        return () => this.oneListeners.delete(listener);
      },
    };

    this.count = {
      get: () => (this.disposed ? 0 : this.exposed.size),
      subscribe: (listener) => {
        this.countListeners.add(listener);
        return () => this.countListeners.delete(listener);
      },
    };

    this.tx = client.txFor(this);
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

    try {
      client.transport.send({
        type: "subscribe",
        cutId: this.cutId,
        view: this.view.name,
        params: this.currentParams,
        paramEpoch: this.paramEpoch,
      });
    } catch {
      /* transport closed */
    }
  }

  get watermark(): bigint {
    return this.lastWatermarkValue;
  }

  private createServerMirror(meta: TableMeta, id: string): ManualCollection {
    const hydrated = this.client.getHydratedRows(meta.name);
    const handler = (op: "insert" | "update" | "delete") => async ({
      transaction,
    }: {
      transaction: { mutations: Array<any> };
    }) => {
      if (this.client.activeBatchPromise) {
        await this.client.activeBatchPromise;
        return;
      }
      const mutations = transaction.mutations ?? [];
      await Promise.all(
        mutations.map((mutation: any) => {
          const key = String(mutation.key);
          const row =
            mutation.type === "delete"
              ? undefined
              : cleanRow((mutation.modified ?? {}) as AnyRow);
          return this.client.sendMutation(this, meta, {
            op: (mutation.type ?? op) as "insert" | "update" | "delete",
            key,
            row,
          });
        }),
      );
    };
    return createManualCollection(meta, {
      id,
      initialRows: hydrated ?? [],
      withSchema: false,
      onInsert: handler("insert"),
      onUpdate: handler("update"),
      onDelete: handler("delete"),
    });
  }

  // ---- nested registry ----------------------------------------------------

  private ensureChildStream(
    parentKey: string,
    field: string,
    collection: Collection<any, string>,
  ): CollectionLiveStream {
    let byField = this.nested.get(parentKey);
    if (!byField) {
      byField = new Map();
      this.nested.set(parentKey, byField);
    }
    const existing = byField.get(field);
    if (existing) return existing as CollectionLiveStream;
    const stream = new CollectionLiveStream(this, parentKey, field, collection);
    byField.set(field, stream);
    this.nestedCount++;
    return stream;
  }

  private dropParentNested(parentKey: string): void {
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
    const cleaned = cleanRow(row);
    try {
      const metaKey = String(this.rootMeta.getKey(cleaned));
      if (metaKey !== "undefined" && metaKey !== "") return metaKey;
    } catch {
      /* fall through to virtual key */
    }
    const virtualKey = row["$key"];
    if (typeof virtualKey === "string" || typeof virtualKey === "number") {
      if (typeof virtualKey === "string" && virtualKey.startsWith("[")) {
        try {
          const parsed = JSON.parse(virtualKey);
          if (Array.isArray(parsed) && parsed.length > 0) return String(parsed[0]);
        } catch {
          /* ignore */
        }
      }
      return String(virtualKey);
    }
    if (Array.isArray(virtualKey) && virtualKey.length > 0) return String(virtualKey[0]);
    return JSON.stringify(virtualKey ?? "");
  }

  private materializeRow(
    parentKey: string,
    raw: AnyRow,
  ): { value: RowType; pending: boolean } {
    const pending = raw.$hasPendingWrites === true;
    const value: AnyRow = {};
    for (const key of Object.keys(raw)) {
      if (key.startsWith("$")) continue;
      const fieldValue = raw[key];
      if (isCollectionLike(fieldValue)) {
        value[key] = this.ensureChildStream(parentKey, key, fieldValue);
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

  private buildEntry(key: string, raw: AnyRow): Entry<RowType, unknown> {
    const { value, pending: resultPending } = this.materializeRow(key, raw);
    const pending = resultPending || this.isRootPending(key, raw);
    const rejection = this.rejections.get(key);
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
  private orderedKeys(): string[] {
    if (this.waitingKeys) return [...this.waitingKeys];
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

  /**
   * Strict O(Δ) incremental reconciliation directly from TanStack DB's `subscribeChanges`
   * deltas — zero `toArray` scans, zero sibling comparisons, zero order-array splices.
   */
  private applyChanges(changes: readonly any[]): void {
    if (this.disposed || this.awaitingParamFrame || changes.length === 0) return;
    const deltas: Delta<RowType, unknown>[] = [];
    let orderDirty = false;

    for (const change of changes) {
      const rKey = String(change.key);
      if (change.type === "delete") {
        const key =
          this.rKey2Key.get(rKey) ??
          (change.previousValue ? this.resultRowKey(change.previousValue as AnyRow) : rKey);
        this.rKey2Key.delete(rKey);
        if (this.key2RKey.get(key) === rKey) this.key2RKey.delete(key);
        const old = this.exposed.get(key);
        if (!old) continue;
        this.exposed.delete(key);
        this.dropParentNested(key);
        orderDirty = true;
        deltas.push({ path: [key], value: old, weight: -1, clock: clock(this.lastWatermarkValue, 0) });
        continue;
      }

      const raw = change.value as AnyRow | undefined;
      if (!raw) continue;
      const key = this.resultRowKey(raw);
      this.rKey2Key.set(rKey, key);
      this.key2RKey.set(key, rKey);

      const entry = this.buildEntry(key, raw);
      const prev = this.exposed.get(key);
      if (prev === undefined) {
        orderDirty = true;
      } else if (!orderDirty && this.orderCols !== null && this.orderCols.length > 0) {
        const pv = change.previousValue as AnyRow | undefined;
        if (!pv || this.orderCols.some((c) => !(c in raw) || !Object.is(pv[c], raw[c]))) {
          orderDirty = true;
        }
      } else if (this.orderCols === null) {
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
      this.notifyDerivedLiveValues();
    } else if (alwaysNotify) {
      this.notifyDerivedLiveValues();
    }
  }

  private refreshKeys(keys: Iterable<string>): void {
    if (this.disposed || this.awaitingParamFrame) return;
    const deltas: Delta<RowType, unknown>[] = [];
    for (const key of keys) {
      const rKey = this.key2RKey.get(key) ?? key;
      const raw = (this.result.get(rKey) ?? this.result.get(key)) as AnyRow | undefined;
      if (!raw) continue;
      const entry = this.buildEntry(key, raw);
      const prev = this.exposed.get(key);
      if (prev && entryEqual(prev, entry)) continue;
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

  private notifyDerivedLiveValues(): void {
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

  private markWaitingForParam(): void {
    this.waitingKeys ??= this.orderedKeys();
    this.paramWaiting = true;
    this.awaitingParamFrame = true;
    const deltas: Delta<RowType, unknown>[] = [];
    for (const [key, entry] of this.exposed) {
      if (AsyncResult.isSuccess(entry) && !entry.waiting) {
        const next = AsyncResult.success(entry.value, { waiting: true }) as Entry<RowType, unknown>;
        this.exposed.set(key, next);
        deltas.push({
          path: [key],
          value: next,
          weight: 1,
          clock: clock(this.lastWatermarkValue, 0),
        });
      }
    }
    this.emitDeltas(deltas);
  }

  private sendParamsUpdate(next: Params): void {
    this.currentParams = next;
    this.paramEpoch += 1;
    this.client.emitEvent({
      type: "cut:params",
      cutId: this.cutId,
      view: this.view.name,
      params: next,
    });
    try {
      this.client.transport.send({
        type: "updateParams",
        cutId: this.cutId,
        params: next,
        paramEpoch: this.paramEpoch,
      });
    } catch {
      /* transport closed */
    }
  }

  applyLocalParams(): void {
    if (this.disposed) return;
    const next = this.computeParams();
    if (canonicalParams(next) === canonicalParams(this.currentParams)) {
      // Local tables bound into `this.result` already drive incremental `subscribeChanges` deltas!
      return;
    }
    this.markWaitingForParam();
    this.sendParamsUpdate(next);
  }

  updateParams(params: Params): void {
    if (this.disposed) return;
    this.markWaitingForParam();
    this.sendParamsUpdate(params);
  }

  // ---- frames --------------------------------------------------------------

  handleFrame(frame: DeltaFrame): void {
    if (this.disposed) return;
    // Drop stale frames from earlier param epochs (proven via CutParamsFixed.tla) so
    // an in-flight broadcast from an old param never prematurely clears `waiting` or
    // overwrites mirrors with stale rows.
    const frameEpoch = frame.paramEpoch ?? 0;
    if (frameEpoch < this.paramEpoch) return;
    this.lastWatermarkValue = frame.watermark;
    this.client.noteWatermark(frame.watermark);
    this.client.emitEvent({
      type: "cut:frame",
      cutId: this.cutId,
      view: this.view.name,
      watermark: frame.watermark,
      deltaCount: frame.deltas.length,
    });
    const wasAwaiting = this.awaitingParamFrame;
    if (wasAwaiting) {
      this.awaitingParamFrame = false;
      this.paramWaiting = false;
      this.waitingKeys = undefined;
    }

    interface Op {
      weight: number;
      insert?: AnyRow;
      retract?: unknown;
    }

    const rootOps = new Map<string, Op>();
    const sideOps = new Map<string, Map<string, Op>>();
    const includeOps = new Map<string, Map<string, Op>>();
    const includeParentWeights = new Map<string, Map<string, Map<string, number>>>();

    const recordOp = (map: Map<string, Op>, key: string, delta: Delta<any, any>) => {
      let op = map.get(key);
      if (!op) map.set(key, (op = { weight: 0 }));
      op.weight += delta.weight;
      if (delta.weight === 1) {
        if (AsyncResult.isSuccess(delta.value)) op.insert = clean(delta.value.value as AnyRow);
      } else {
        op.retract = delta.value;
      }
    };

    for (const delta of frame.deltas) {
      if (delta.ackClientSeq !== undefined) continue;
      const path = delta.path;
      if (path.length === 1) {
        recordOp(rootOps, path[0]!, delta);
      } else if (path.length === 3 && path[0] === "__tables") {
        let byKey = sideOps.get(path[1]!);
        if (!byKey) sideOps.set(path[1]!, (byKey = new Map()));
        recordOp(byKey, path[2]!, delta);
      } else if (path.length === 3) {
        const [parentKey, field, childKey] = path as [string, string, string];
        let byKey = includeOps.get(field);
        if (!byKey) includeOps.set(field, (byKey = new Map()));
        recordOp(byKey, childKey, delta);
        let weightsByChild = includeParentWeights.get(field);
        if (!weightsByChild) includeParentWeights.set(field, (weightsByChild = new Map()));
        let weightsByParent = weightsByChild.get(childKey);
        if (!weightsByParent) weightsByChild.set(childKey, (weightsByParent = new Map()));
        weightsByParent.set(parentKey, (weightsByParent.get(parentKey) ?? 0) + delta.weight);
      }
    }

    // Reconcile per-parent include refcounts using exact per-(field, childKey, parentKey) net weights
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
          // At least one parent still references this child: never delete from mirror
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

    this.applyingFrame = true;
    try {
      if (rootOps.size > 0) {
        const changes = this.buildChanges(this.rootMirror, rootOps);
        if (changes.length) this.rootMirror.apply(changes);
      }
      for (const [alias, ops] of sideOps) {
        const mirror = this.aliasSideMirror.get(alias);
        if (!mirror) continue;
        const changes = this.buildChanges(mirror, ops);
        if (changes.length) mirror.apply(changes);
      }
      for (const [field, ops] of includeOps) {
        const target = this.fieldInclude.get(field);
        if (!target) continue;
        const changes = this.buildChanges(target.mirror, ops);
        if (changes.length) target.mirror.apply(changes);
      }
    } finally {
      this.applyingFrame = false;
    }

    if (this.bufChanges.length > 0) {
      this.applyChanges(this.bufChanges.splice(0));
    }
    if (wasAwaiting) this.clearWaiting();
    if (this.refreshSet.size > 0) {
      const keys = [...this.refreshSet];
      this.refreshSet.clear();
      this.refreshKeys(keys);
    }
  }

  private buildChanges(
    mirror: ManualCollection,
    ops: Map<string, { weight: number; insert?: AnyRow; retract?: unknown }>,
  ): Array<
    | { readonly type: "insert" | "update"; readonly key: string; readonly value: AnyRow }
    | { readonly type: "delete"; readonly key: string }
  > {
    const changes: Array<
      | { readonly type: "insert" | "update"; readonly key: string; readonly value: AnyRow }
      | { readonly type: "delete"; readonly key: string }
    > = [];
    for (const [key, op] of ops) {
      const exists = mirror.collection.has(key);
      if (op.weight >= 0 && op.insert !== undefined) {
        changes.push({ type: exists ? "update" : "insert", key, value: op.insert });
      } else if (op.weight < 0 && op.retract !== undefined) {
        // Always write deletes even when hidden by an optimistic delete.
        changes.push({ type: "delete", key });
      }
    }
    return changes;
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

  snapshotConfirmedTables(): Record<string, ReadonlyArray<AnyRow>> {
    if (this.disposed) return {};
    const out: Record<string, Array<AnyRow>> = {};
    const collect = (mirror: ManualCollection) => {
      const name = mirror.meta.name;
      let list = out[name];
      if (!list) out[name] = list = [];
      const collection = mirror.collection as any;
      const base = collection.base;
      let rows: Iterable<any> | undefined;
      try {
        rows = base && typeof base.values === "function" ? base.values() : undefined;
      } catch {
        rows = undefined;
      }
      if (rows) {
        for (const row of rows) list.push(cleanRow(row as AnyRow));
      } else {
        for (const row of collection.toArray as AnyRow[]) list.push(cleanRow(row));
      }
    };
    collect(this.rootMirror);
    for (const mirror of this.sideMirrors.values()) collect(mirror);
    for (const mirror of this.includeMirrors.values()) collect(mirror);
    return out;
  }

  // ---- stats / dispose ----------------------------------------------------

  seedFromHydration(tables: ReadonlyMap<string, ReadonlyArray<AnyRow>>): void {
    if (this.disposed || this.awaitingParamFrame) return;
    const applyMirror = (mirror: ManualCollection, rows: readonly AnyRow[] | undefined) => {
      if (!rows) return;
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
        changes.push({
          type: mirror.collection.has(key) ? "update" : "insert",
          key,
          value: cleanRow(row),
        });
      }
      if (changes.length) mirror.apply(changes);
    };
    applyMirror(this.rootMirror, tables.get(this.rootMeta.name));
    for (const mirror of this.sideMirrors.values()) {
      applyMirror(mirror, tables.get(mirror.meta.name));
    }
    for (const mirror of this.includeMirrors.values()) {
      applyMirror(mirror, tables.get(mirror.meta.name));
    }
  }

  loadMore(delta: number): void {
    if (this.disposed || !Number.isFinite(delta) || delta <= 0) return;
    const base = this.currentLimit ?? this.exposed.size;
    this.currentLimit = base + Math.floor(delta);
    try {
      this.client.transport.send({
        type: "setLimit",
        cutId: this.cutId,
        limit: this.currentLimit,
      });
    } catch {
      /* transport closed */
    }
  }

  windowLimit(): number | undefined {
    return this.currentLimit;
  }

  resubscribe(): void {
    if (this.disposed) return;
    this.paramEpoch += 1;
    this.awaitingParamFrame = true;
    try {
      this.client.transport.send({
        type: "subscribe",
        cutId: this.cutId,
        view: this.view.name,
        params: this.currentParams,
        paramEpoch: this.paramEpoch,
      });
      if (this.currentLimit !== undefined && this.currentLimit !== this.plan.server.limit?.count) {
        this.client.transport.send({
          type: "setLimit",
          cutId: this.cutId,
          limit: this.currentLimit,
        });
      }
    } catch {
      /* transport closed */
    }
  }

  stats(): MountStats {
    if (this.disposed) {
      return {
        active: false,
        entries: 0,
        visible: 0,
        nestedStreams: 0,
        nestedEntries: 0,
        mirrorRows: 0,
        resultRows: 0,
        fullScans: this.fullScans,
      };
    }
    let nestedEntries = 0;
    for (const byField of this.nested.values()) {
      for (const stream of byField.values()) nestedEntries += stream.arrangementSize;
    }
    return {
      active: true,
      entries: this.exposed.size,
      visible: this.exposed.size,
      nestedStreams: this.nestedCount,
      nestedEntries,
      mirrorRows: (this.rootMirror.collection as any).size ?? this.rootMirror.collection.toArray.length,
      resultRows: (this.result as any).size ?? this.result.toArray.length,
      fullScans: this.fullScans,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.client.unregisterMount(this);
    this.client.emitEvent({
      type: "cut:dispose",
      cutId: this.cutId,
      view: this.view.name,
    });
    try {
      this.client.transport.send({ type: "unsubscribe", cutId: this.cutId });
    } catch {
      /* ignore */
    }
    unsubscribeOf(this.resultSub);
    unsubscribeOf(this.rootSub);
    this.disposeAllNested();
    this.listeners.clear();
    this.oneListeners.clear();
    this.countListeners.clear();
    this.exposed.clear();
    this.waitingKeys = undefined;
    this.rKey2Key.clear();
    this.key2RKey.clear();
    this.pendingKeys.clear();
    this.bufChanges.length = 0;
    this.refreshSet.clear();
    this.rejections.clear();
    try {
      safeCleanupCollection(this.result as any);
    } catch {
      /* ignore */
    }
    for (const mirror of this.includeMirrors.values()) mirror.cleanup();
    for (const mirror of this.sideMirrors.values()) mirror.cleanup();
    for (const mirror of this.extraMirrors.values()) mirror.cleanup();
    this.rootMirror.cleanup();
    this.sideMirrors.clear();
    this.includeMirrors.clear();
    this.extraMirrors.clear();
    this.aliasSideMirror.clear();
    this.fieldInclude.clear();
    this.includeRefs.clear();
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
}

interface PreloadEntry {
  runtime: MountRuntime<any>;
  timer: ReturnType<typeof setTimeout>;
  adopted: boolean;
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
  readonly views = new Map<string, ViewDef<any, any>>();
  readonly localCollections = new Map<string, Collection<any, string>>();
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
  private readonly clientInstanceId: string;
  private readonly cutIdPrefix: string;
  private readonly eventListeners = new Set<(event: ClientDevEvent) => void>();
  private readonly transportUnsub: () => void;
  private localUnsubs: Array<() => void> = [];
  private disposed = false;
  activeBatchPromise: Promise<unknown> | undefined;
  readonly tx: ClientTx;

  constructor(config: ClientConfig) {
    this.transport = config.transport;
    if (config.onEvent) this.eventListeners.add(config.onEvent);
    const clientId = ++clientCounter;
    this.clientInstanceId = `c${clientId}-${Math.random().toString(36).slice(2, 7)}`;
    this.cutIdPrefix = config.cutIdPrefix ?? `cut:${this.clientInstanceId}`;

    const viewList = Array.isArray(config.views)
      ? config.views
      : Object.values(config.views);
    for (const v of viewList) {
      this.views.set(v.name, v);
      this.registerViewTables(v);
    }

    for (const [name, collection] of Object.entries(config.nativeCollections ?? {})) {
      this.nativeCollections.set(name, collection);
    }

    const localMetas = new Map<string, TableMeta>();
    const singletonSeeds = new Map<string, AnyRow>();
    const registerLocal = (tableDef: unknown) => {
      const meta = getTableMeta(tableDef as Table<any, any, any>);
      if (meta.kind !== "local") return;
      localMetas.set(meta.name, meta);
      if (isLocalSingleton(tableDef)) {
        const s = getSingletonMeta(tableDef);
        singletonSeeds.set(meta.name, { ...s.initial, [meta.keyColumn]: s.key });
      }
    };
    for (const v of this.views.values()) {
      for (const tableDef of Object.values(v.tables) as unknown[]) {
        registerLocal(tableDef);
      }
    }
    for (const tableDef of config.localTables ?? []) {
      registerLocal(tableDef);
    }
    for (const [name, meta] of localMetas) {
      this.localMetas.set(name, meta);
      const explicitSeed = config.localData?.[name];
      const singletonSeed = singletonSeeds.get(name);
      const seed = explicitSeed ?? (singletonSeed ? [singletonSeed] : []);
      const collection = createLocalCollection(
        meta,
        seed,
        `ivm:local:${clientId}:${name}`,
      );
      this.localCollections.set(name, collection);
      const sub = collection.subscribeChanges(() => this.onLocalChange(name));
      this.localUnsubs.push(() => unsubscribeOf(sub));
    }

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
  }

  private registerViewTables(view: ViewDef<any, any>): void {
    for (const tableDef of Object.values(view.tables) as unknown[]) {
      const meta = getTableMeta(tableDef as Table<any, any, any>);
      this.tableMetas.set(meta.name, meta);
      if (meta.kind === "server") this.knownServerTables.add(meta.name);
    }
    // Plans also know server table names even if a view's tables object is
    // unusually shaped; register those too.
    if (view.plan) {
      this.knownServerTables.add(view.plan.root);
      for (const join of view.plan.server.joins) {
        if (join.kind === "server") this.knownServerTables.add(join.table);
      }
      for (const inc of view.plan.server.includes) {
        if (inc.kind === "server") this.knownServerTables.add(inc.table);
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

  getHydratedWatermark(): bigint {
    return this.hydratedWatermark;
  }

  noteWatermark(watermark: bigint): void {
    if (watermark > this.lastWatermarkValue) this.lastWatermarkValue = watermark;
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
      if (!this.knownServerTables.has(name)) continue;
      const cleaned = rows.map((row) => cleanRow(row));
      this.hydratedTables.set(name, cleaned);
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
    let watermark = this.lastWatermarkValue;
    for (const runtime of this.mounts.values()) {
      if (runtime.watermark > watermark) watermark = runtime.watermark;
    }
    return { watermark, tables: out };
  }

  // ---- local tables -------------------------------------------------------

  localCollection(name: string): Collection<any, string> | undefined {
    return this.localCollections.get(name);
  }

  localRows(name: string): readonly AnyRow[] {
    const coll = this.localCollections.get(name);
    if (!coll) return [];
    return coll.toArray.map((row) => clean(row as AnyRow));
  }

  localTable<Row extends object = Record<string, any>>(
    table: Table<Row, "local"> | string,
  ): Collection<Row, string> | undefined {
    const name = tableNameOf(table);
    return this.localCollections.get(name) as Collection<Row, string> | undefined;
  }

  singleton<State extends object>(tableDef: LocalSingleton<State>): SingletonHandle<State> {
    const meta = getTableMeta(tableDef);
    const { key, initial } = getSingletonMeta(tableDef);
    const ensureCollection = (): Collection<any, string> => {
      let coll = this.localCollections.get(meta.name);
      if (!coll) {
        this.localMetas.set(meta.name, meta);
        coll = createLocalCollection(
          meta,
          [{ ...initial, [meta.keyColumn]: key }],
          `ivm:local:dyn:${meta.name}`,
        );
        this.localCollections.set(meta.name, coll);
        const sub = coll.subscribeChanges(() => this.onLocalChange(meta.name));
        this.localUnsubs.push(() => unsubscribeOf(sub));
      }
      return coll;
    };
    const stripKey = (row: AnyRow | undefined): Readonly<State> => {
      if (!row) return { ...initial };
      const cleaned = clean(row);
      const out: AnyRow = {};
      for (const [k, v] of Object.entries(cleaned)) {
        if (k !== meta.keyColumn) out[k] = v;
      }
      return out as Readonly<State>;
    };
    const readCurrent = (): Readonly<State> => {
      const coll = ensureCollection();
      return stripKey(coll.get(key) as AnyRow | undefined);
    };
    return {
      get: readCurrent,
      set: (partial) => {
        ensureCollection();
        return this.txUpsert(tableDef, {
          ...readCurrent(),
          ...partial,
          [meta.keyColumn]: key,
        } as AnyRow);
      },
      replace: (next) => {
        ensureCollection();
        return this.txUpsert(tableDef, { ...next, [meta.keyColumn]: key } as AnyRow);
      },
      update: (fn) => {
        ensureCollection();
        const next = fn(readCurrent());
        return this.txUpsert(tableDef, { ...next, [meta.keyColumn]: key } as AnyRow);
      },
      subscribe: (listener) => {
        const coll = ensureCollection();
        const sub = coll.subscribeChanges(() => listener(readCurrent()));
        return () => unsubscribeOf(sub);
      },
    };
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

  private isUnadoptedPreload(runtime: MountRuntime): boolean {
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

  private resolveView(viewOrName: ViewDef<any, any> | string): ViewDef<any, any> {
    const view = typeof viewOrName === "string" ? this.views.get(viewOrName) : viewOrName;
    if (!view) throw new Error(`Unknown view "${String(viewOrName)}"`);
    if (typeof viewOrName !== "string" && !this.views.has(view.name)) {
      this.views.set(view.name, view);
      this.registerViewTables(view);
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

  mount(
    viewOrName: ViewDef<any, any> | string,
    options?: { cutId?: string },
  ): MountedView<any> {
    if (this.disposed) throw new Error("Client is disposed");
    const view = this.resolveView(viewOrName);
    const computedParams = this.computeParamsFor(view);
    if (!options?.cutId) {
      const key = this.preloadKey(view.name, computedParams);
      const preloaded = this.preloads.get(key);
      if (preloaded && !preloaded.adopted) {
        clearTimeout(preloaded.timer);
        preloaded.adopted = true;
        this.preloads.delete(key);
        this.emitEvent({
          type: "cut:mount",
          cutId: preloaded.runtime.cutId,
          view: view.name,
          params: preloaded.runtime.params(),
          plan: view.plan,
          fromPreload: true,
        });
        return preloaded.runtime;
      }
    }
    const cutId = options?.cutId ?? `${this.cutIdPrefix}:${view.name}:${++this.cutCounter}`;
    const runtime = new MountRuntime(this, view, cutId);
    this.mounts.set(cutId, runtime);
    this.emitEvent({
      type: "cut:mount",
      cutId,
      view: view.name,
      params: runtime.params(),
      plan: view.plan,
      fromPreload: false,
    });
    return runtime;
  }

  private preloadKey(viewName: string, params: Params): string {
    return `${viewName}\u0000${canonicalParams(params)}`;
  }

  preload(
    viewOrName: ViewDef<any, any> | string,
    params?: Params,
    options?: { ttlMs?: number },
  ): () => void {
    if (this.disposed) throw new Error("Client is disposed");
    const view = this.resolveView(viewOrName);
    const effectiveParams = params ?? this.computeParamsFor(view);
    const key = this.preloadKey(view.name, effectiveParams);
    const existing = this.preloads.get(key);
    if (existing && !existing.adopted) {
      clearTimeout(existing.timer);
      const timer = setTimeout(() => this.expirePreload(key), options?.ttlMs ?? 5_000);
      (timer as { unref?: () => void }).unref?.();
      existing.timer = timer;
      return () => this.cancelPreload(key);
    }
    const cutId = `${this.cutIdPrefix}:preload:${view.name}:${++this.cutCounter}`;
    const runtime = new MountRuntime(this, view, cutId, effectiveParams);
    this.mounts.set(cutId, runtime);
    const timer = setTimeout(() => this.expirePreload(key), options?.ttlMs ?? 5_000);
    (timer as { unref?: () => void }).unref?.();
    const entry: PreloadEntry = {
      runtime,
      timer,
      adopted: false,
    };
    this.preloads.set(key, entry);
    return () => this.cancelPreload(key);
  }

  park(
    mounted: MountedView<any>,
    options?: { readonly ttlMs?: number; readonly maxParked?: number },
  ): void {
    const ttlMs = options?.ttlMs ?? 30_000;
    const maxParked = Math.max(1, options?.maxParked ?? 12);
    const runtime = mounted as MountRuntime;
    if (this.disposed || ttlMs <= 0 || !this.mounts.has(runtime.cutId)) {
      mounted.dispose();
      return;
    }
    const key = this.preloadKey(runtime.view.name, runtime.params());
    const existing = this.preloads.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      this.preloads.delete(key);
      if (existing.runtime !== runtime && !existing.adopted) {
        existing.runtime.dispose();
      }
    }
    // Enforce bounded LRU cache size (evict oldest unadopted parked/preloaded cut)
    while (this.preloads.size >= maxParked) {
      const oldestKey = this.preloads.keys().next().value;
      if (oldestKey === undefined) break;
      this.expirePreload(oldestKey);
    }
    const timer = setTimeout(() => this.expirePreload(key), ttlMs);
    (timer as { unref?: () => void }).unref?.();
    this.preloads.set(key, {
      runtime,
      timer,
      adopted: false,
    });
  }

  private expirePreload(key: string): void {
    const entry = this.preloads.get(key);
    if (!entry) return;
    this.preloads.delete(key);
    if (!entry.adopted) entry.runtime.dispose();
  }

  private cancelPreload(key: string): void {
    const entry = this.preloads.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.preloads.delete(key);
    if (!entry.adopted) entry.runtime.dispose();
  }

  unregisterMount(runtime: MountRuntime): void {
    this.mounts.delete(runtime.cutId);
    for (const [key, entry] of this.preloads) {
      if (entry.runtime === runtime) {
        clearTimeout(entry.timer);
        this.preloads.delete(key);
      }
    }
  }

  nativeCollection(name: string): Collection<any, string> | undefined {
    return this.nativeCollections.get(name);
  }

  // ---- mutations ----------------------------------------------------------

  private makeTx(preferredRuntime?: MountRuntime): ClientTx {
    return {
      insert: ((table: Table<any, any> | string, row: AnyRow) =>
        this.txInsert(table, row, preferredRuntime)) as ClientTx["insert"],
      update: ((
        table: Table<any, any> | string,
        key: string,
        fn: (row: AnyRow) => AnyRow,
      ) => this.txUpdate(table, key, fn, preferredRuntime)) as ClientTx["update"],
      patch: ((
        table: Table<any, any> | string,
        key: string,
        partial: Record<string, unknown>,
      ) => this.txPatch(table, key, partial, preferredRuntime)) as ClientTx["patch"],
      upsert: ((table: Table<any, any> | string, row: AnyRow) =>
        this.txUpsert(table, row, preferredRuntime)) as ClientTx["upsert"],
      delete: ((table: Table<any, any> | string, key: string) =>
        this.txDelete(table, key, preferredRuntime)) as ClientTx["delete"],
      batch: (fn: (tx: BatchTxBuilder) => void) => this.txBatch(fn, preferredRuntime),
    };
  }

  txFor(runtime: MountRuntime): ClientTx {
    return this.makeTx(runtime);
  }

  private runtimeMirrorFor(runtime: MountRuntime, tableName: string): ManualCollection | undefined {
    if (runtime.rootMeta.name === tableName) return runtime.rootMirror;
    for (const mirror of runtime.sideMirrors.values()) {
      if (mirror.meta.name === tableName) return mirror;
    }
    for (const mirror of runtime.includeMirrors.values()) {
      if (mirror.meta.name === tableName) return mirror;
    }
    return undefined;
  }

  private findServerTarget(tableName: string): {
    runtime: MountRuntime;
    manual: ManualCollection;
    meta: TableMeta;
  } | undefined {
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
  ): { runtime: MountRuntime; manual: ManualCollection; meta: TableMeta } | undefined {
    const name = tableNameOf(table);
    const descriptorMeta = tableMetaOf(table);
    if (descriptorMeta?.kind === "local") return undefined;
    if (preferredRuntime && this.mounts.has(preferredRuntime.cutId)) {
      const manual = this.runtimeMirrorFor(preferredRuntime, name);
      if (manual) return { runtime: preferredRuntime, manual, meta: manual.meta };
    }
    return this.findServerTarget(name);
  }

  private updateCollection(coll: Collection<any, string>, key: string, fn: (row: AnyRow) => AnyRow): TxResult {
    return attemptTx(() =>
      coll.update(key, (draft: any) => {
        const prev = clean({ ...draft } as AnyRow);
        replaceDraft(draft, fn(prev) ?? prev);
      }),
    );
  }

  private txInsert(
    table: Table<any, any> | string,
    row: AnyRow,
    preferredRuntime?: MountRuntime,
  ): TxResult {
    const name = tableNameOf(table);
    if (this.isLocalTable(table)) {
      const local = this.localCollections.get(name);
      if (!local) throw new Error(`Unknown local table "${name}"`);
      return attemptTx(() => local.insert(clean(row) as any));
    }
    const native = this.nativeCollections.get(name);
    if (native) return attemptTx(() => native.insert(clean(row) as any));
    const cleanValue = clean(row);
    const target = this.findTargetFor(table, preferredRuntime);
    if (target) {
      target.runtime.clearRejection(String(target.meta.getKey(cleanValue)));
      return attemptTx(() => target.manual.collection.insert(cleanValue as any));
    }
    const meta = this.resolveServerMeta(table);
    const key = meta ? String(meta.getKey(cleanValue)) : String(cleanValue.id ?? "");
    return txResultFromPromise(this.sendRaw({ op: "insert", key, row: cleanValue }, name));
  }

  private txUpdate(
    table: Table<any, any> | string,
    key: string,
    fn: (row: AnyRow) => AnyRow,
    preferredRuntime?: MountRuntime,
  ): TxResult {
    const name = tableNameOf(table);
    if (this.isLocalTable(table)) {
      const local = this.localCollections.get(name);
      if (!local) throw new Error(`Unknown local table "${name}"`);
      return this.updateCollection(local, key, fn);
    }
    const native = this.nativeCollections.get(name);
    if (native) return this.updateCollection(native, key, fn);
    const target = this.findTargetFor(table, preferredRuntime);
    if (target) {
      target.runtime.clearRejection(key);
      return this.updateCollection(target.manual.collection, key, fn);
    }
    const meta = this.resolveServerMeta(table);
    const prev = (meta ? this.findServerRow(meta, key) : undefined) ?? {};
    return txResultFromPromise(this.sendRaw({ op: "update", key, row: clean(fn(prev)) }, name));
  }

  private txPatch(
    table: Table<any, any> | string,
    key: string,
    partial: Record<string, unknown>,
    preferredRuntime?: MountRuntime,
  ): TxResult {
    return this.txUpdate(table, key, (row) => ({ ...row, ...partial }), preferredRuntime);
  }

  private txUpsert(
    table: Table<any, any> | string,
    row: AnyRow,
    preferredRuntime?: MountRuntime,
  ): TxResult {
    const name = tableNameOf(table);
    const cleaned = clean(row);
    const meta = this.resolveServerMeta(table) ?? this.localMetas.get(name);
    const key = meta ? String(meta.getKey(cleaned)) : String(cleaned.id ?? "");
    let coll: Collection<any, string> | undefined;
    if (this.isLocalTable(table)) {
      coll = this.localCollections.get(name);
      if (!coll) throw new Error(`Unknown local table "${name}"`);
    } else {
      coll = this.nativeCollections.get(name) ?? this.findTargetFor(table, preferredRuntime)?.manual.collection;
    }
    return coll?.has(key)
      ? this.txUpdate(table, key, () => cleaned, preferredRuntime)
      : this.txInsert(table, cleaned, preferredRuntime);
  }

  private txBatch(
    fn: (tx: BatchTxBuilder) => void,
    preferredRuntime?: MountRuntime,
  ): TxResult {
    type Queued =
      | { kind: "insert"; table: Table<any, any> | string; row: AnyRow }
      | { kind: "update"; table: Table<any, any> | string; key: string; fn: (r: AnyRow) => AnyRow }
      | { kind: "patch"; table: Table<any, any> | string; key: string; partial: Record<string, unknown> }
      | { kind: "upsert"; table: Table<any, any> | string; row: AnyRow }
      | { kind: "delete"; table: Table<any, any> | string; key: string };

    const queued: Queued[] = [];
    const builder: BatchTxBuilder = {
      insert: ((table: Table<any, any> | string, row: AnyRow) => {
        queued.push({ kind: "insert", table, row });
      }) as BatchTxBuilder["insert"],
      update: ((table: Table<any, any> | string, key: string, updater: (r: AnyRow) => AnyRow) => {
        queued.push({ kind: "update", table, key, fn: updater });
      }) as BatchTxBuilder["update"],
      patch: ((table: Table<any, any> | string, key: string, partial: Record<string, unknown>) => {
        queued.push({ kind: "patch", table, key, partial });
      }) as BatchTxBuilder["patch"],
      upsert: ((table: Table<any, any> | string, row: AnyRow) => {
        queued.push({ kind: "upsert", table, row });
      }) as BatchTxBuilder["upsert"],
      delete: (table: Table<any, any> | string, key: string) => {
        queued.push({ kind: "delete", table, key });
      },
    };
    fn(builder);
    if (queued.length === 0) return txResultFromPromise(Promise.resolve());

    const wireOps: BatchMutationOp[] = [];
    const optimisticApplies: Array<() => TxResult> = [];
    const touchedRuntimes: Array<{ runtime: MountRuntime; key: string }> = [];
    const localOps: Array<() => TxResult> = [];

    const stagedServer = new Map<string, Map<string, AnyRow | null>>();
    const readServerRow = (tableName: string, key: string): AnyRow | undefined => {
      const stage = stagedServer.get(tableName);
      if (stage && stage.has(key)) return stage.get(key) ?? undefined;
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
        localOps.push(() => {
          if (item.kind === "insert") return this.txInsert(item.table, item.row, preferredRuntime);
          if (item.kind === "update") return this.txUpdate(item.table, item.key, item.fn, preferredRuntime);
          if (item.kind === "patch") return this.txPatch(item.table, item.key, item.partial, preferredRuntime);
          if (item.kind === "upsert") return this.txUpsert(item.table, item.row, preferredRuntime);
          return this.txDelete(item.table, item.key, preferredRuntime);
        });
        continue;
      }

      const target = this.findTargetFor(item.table, preferredRuntime);
      const meta = target?.meta ?? this.resolveServerMeta(item.table);

      if (item.kind === "insert") {
        const cleaned = clean(item.row);
        const key = meta ? String(meta.getKey(cleaned)) : String(cleaned.id ?? "");
        writeStage(name, key, cleaned);
        wireOps.push({ table: name, op: "insert", key, row: cleaned });
        if (target) {
          touchedRuntimes.push({ runtime: target.runtime, key });
          optimisticApplies.push(() => this.txInsert(item.table, cleaned, target.runtime));
        }
      } else if (item.kind === "update" || item.kind === "patch") {
        const prev = readServerRow(name, item.key) ?? {};
        const next = clean(
          item.kind === "patch" ? { ...prev, ...item.partial } : item.fn(prev),
        );
        writeStage(name, item.key, next);
        wireOps.push({ table: name, op: "update", key: item.key, row: next });
        if (target) {
          touchedRuntimes.push({ runtime: target.runtime, key: item.key });
          optimisticApplies.push(() => this.txUpdate(item.table, item.key, () => next, target.runtime));
        }
      } else if (item.kind === "upsert") {
        const cleaned = clean(item.row);
        const key = meta ? String(meta.getKey(cleaned)) : String(cleaned.id ?? "");
        const exists = readServerRow(name, key) !== undefined;
        writeStage(name, key, cleaned);
        wireOps.push({ table: name, op: exists ? "update" : "insert", key, row: cleaned });
        if (target) {
          touchedRuntimes.push({ runtime: target.runtime, key });
          optimisticApplies.push(() =>
            exists
              ? this.txUpdate(item.table, key, () => cleaned, target.runtime)
              : this.txInsert(item.table, cleaned, target.runtime),
          );
        }
      } else {
        writeStage(name, item.key, null);
        wireOps.push({ table: name, op: "delete", key: item.key });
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
      });
      this.emitEvent({
        type: "mutation:send",
        clientSeq,
        table: "@batch",
        op: "update",
        key: wireOps.map((o) => `${o.table}:${o.key}`).join(","),
      });
      try {
        this.transport.send({
          type: "mutateBatch",
          clientSeq,
          clientId: this.clientInstanceId,
          ops: wireOps,
        });
      } catch (error) {
        this.pendingAcks.delete(clientSeq);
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
    const name = tableNameOf(table);
    if (this.isLocalTable(table)) {
      const local = this.localCollections.get(name);
      if (!local) throw new Error(`Unknown local table "${name}"`);
      return attemptTx(() => local.delete(key));
    }
    const native = this.nativeCollections.get(name);
    if (native) {
      return attemptTx(() => native.delete(key));
    }
    const target = this.findTargetFor(table, preferredRuntime);
    if (target) {
      target.runtime.clearRejection(key);
      return attemptTx(() => target.manual.collection.delete(key));
    }
    return txResultFromPromise(this.sendRaw({ op: "delete", key }, name));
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
    },
  ): Promise<unknown> {
    const table = typeof meta === "string" ? meta : meta.name;
    const clientSeq = ++this.clientSeq;
    return new Promise((resolve, reject) => {
      this.pendingAcks.set(clientSeq, {
        resolve,
        reject,
        ...(runtime
          ? {
              onReject: (cause) => runtime.markRejected(message.key, cause),
              onSuccess: () => runtime.clearRejection(message.key),
            }
          : {}),
        table,
        key: message.key,
        op: message.op,
      });
      this.emitEvent({
        type: "mutation:send",
        clientSeq,
        table,
        op: message.op,
        key: message.key,
      });
      try {
        this.transport.send({
          type: "mutate",
          clientSeq,
          clientId: this.clientInstanceId,
          table,
          op: message.op,
          key: message.key,
          ...(message.row !== undefined ? { row: message.row } : {}),
        });
      } catch (error) {
        this.pendingAcks.delete(clientSeq);
        reject(error);
      }
    });
  }

  private sendRaw(
    message: { op: "insert" | "update" | "delete"; key: string; row?: AnyRow },
    table: string,
  ): Promise<unknown> {
    return this.sendMutation(undefined, table, message);
  }

  private sendPresence(room: string, op: "join" | "update" | "leave", data?: AnyRow): void {
    try {
      this.transport.send({
        type: "presence",
        room,
        peerId: this.clientInstanceId,
        op,
        ...(data ? { data } : {}),
      });
    } catch {
      /* ignore */
    }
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
    return {
      room,
      peerId,
      peers: () => new Map(state!.peers) as ReadonlyMap<string, Readonly<TData>>,
      set: (partial) => {
        if (this.disposed) return;
        state!.ownData = { ...state!.ownData, ...partial };
        state!.peers.set(peerId, { ...state!.ownData });
        this.sendPresence(room, "update", { ...state!.ownData });
        const snap = new Map(state!.peers);
        for (const l of [...state!.listeners]) l(snap);
      },
      subscribe: (listener) => {
        state!.listeners.add(listener as any);
        return () => state!.listeners.delete(listener as any);
      },
      leave: () => {
        if (!state!.joined) return;
        state!.joined = false;
        state!.peers.delete(peerId);
        this.sendPresence(room, "leave");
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

  private onServerMessage(message: ServerMessage): void {
    if (this.disposed) return;
    if (!message || (message as any).type !== "frame") return;
    const frame = message.frame;
    if (frame.cutId === "@ack") {
      this.handleAck(frame);
      return;
    }
    if (frame.cutId === "@resync") {
      for (const runtime of [...this.mounts.values()]) {
        if (!this.isUnadoptedPreload(runtime)) runtime.resubscribe();
      }
      return;
    }
    if (frame.cutId.startsWith("@presence:")) {
      this.handlePresenceFrame(frame.cutId.slice("@presence:".length), frame);
      return;
    }
    this.mounts.get(frame.cutId)?.handleFrame(frame);
  }

  private handleAck(frame: DeltaFrame): void {
    if (frame.clientId !== undefined && frame.clientId !== this.clientInstanceId) {
      return;
    }
    for (const delta of frame.deltas) {
      const seq = delta.ackClientSeq;
      if (seq === undefined) continue;
      const pending = this.pendingAcks.get(seq);
      if (!pending) continue;
      this.pendingAcks.delete(seq);
      const ok = delta.weight === 1 && AsyncResult.isSuccess(delta.value);
      this.emitEvent({
        type: "mutation:ack",
        clientSeq: seq,
        table: pending.table,
        op: pending.op,
        key: pending.key,
        ok,
        watermark: frame.watermark,
      });
      if (ok) {
        pending.onSuccess?.((delta.value as AsyncResult.Success<unknown, unknown>).value);
        pending.resolve((delta.value as AsyncResult.Success<unknown, unknown>).value);
      } else if (AsyncResult.isFailure(delta.value)) {
        const cause = delta.value.cause as Cause.Cause<unknown>;
        pending.onReject?.(cause);
        pending.reject(causeError(cause));
      } else {
        pending.resolve(undefined);
      }
    }
  }

  activeCuts(): number {
    return this.mounts.size;
  }

  pendingMutations(): number {
    return this.pendingAcks.size;
  }

  inspect(): ClientInspectSnapshot {
    const activeCuts = [...this.mounts.values()].map((runtime) => ({
      cutId: runtime.cutId,
      view: runtime.view.name,
      params: runtime.params(),
      watermark: runtime.watermark,
      plan: runtime.plan,
      stats: runtime.stats(),
    }));
    const pendingMutations = [...this.pendingAcks.entries()].map(([clientSeq, pending]) => ({
      clientSeq,
      table: pending.table,
      op: pending.op,
      key: pending.key,
    }));
    const localTables: Record<string, number> = {};
    for (const [name, collection] of this.localCollections) {
      localTables[name] = collection.toArray.length;
    }
    return {
      lastWatermark: this.lastWatermark,
      activeCuts,
      pendingMutations,
      localTables,
      preloadCount: this.preloads.size,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const [key, entry] of [...this.preloads]) {
      clearTimeout(entry.timer);
      this.preloads.delete(key);
      if (!entry.adopted) entry.runtime.dispose();
    }
    for (const runtime of [...this.mounts.values()]) {
      runtime.dispose();
    }
    for (const [room, state] of [...this.presenceRooms]) {
      if (state.joined) this.sendPresence(room, "leave");
      state.listeners.clear();
    }
    this.presenceRooms.clear();
    this.mounts.clear();
    try {
      unsubscribeOf(this.transportUnsub);
    } catch {
      /* ignore */
    }
    for (const unsub of this.localUnsubs) unsub();
    this.localUnsubs = [];
    this.pendingAcks.clear();
    this.eventListeners.clear();
    for (const collection of this.localCollections.values()) {
      safeCleanupCollection(collection as any);
    }
    this.localCollections.clear();
  }
}

export function createClient(config: ClientConfig): IvmClient {
  return new ClientRuntime(config);
}
