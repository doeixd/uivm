import {
  BaseQueryBuilder,
  BasicIndex,
  IR,
  createLiveQueryCollection,
  deepEquals,
  type Collection,
} from "@tanstack/db";
import { Deferred, Effect, Exit, Fiber, Queue } from "effect";
import { protectAtomic, runAtomic } from "./atomic-server.js";
import type { BundleDefinition } from "./pipeline/define-bundle.js";
import {
  type BundleBranch, BundleOverflow, bundleParams, checkBundleFrame, matchBundle, pageParams, reserveBundle,
} from "./pipeline/server-bundle.js";
import { memoryAtomicStore } from "./atomic-store.js";
import type { AtomicWire } from "./atomic.js";
import {
  AsyncResult,
  IvmAuthError,
  IvmConflictError,
  IvmNotFoundError,
  IvmValidationError,
  Option,
  PROTOCOL_VERSION,
  clock,
  type Delta,
  type DeltaFrame,
  type Entry,
  type KeyPath,
  type Priority,
  type ValidationIssue,
  type WindowReadyMeta,
} from "@doeixd/uivm-core";
import {
  SCHEDULED_WINDOWS_CAPABILITY,
  estimateFrameBytes,
  isForegroundPriority,
  maxPriority,
  priorityRank,
} from "./scheduler.js";
import {
  defineAction,
  implementAction,
  validateActionSchema,
  type ActionAuthorizeContext,
  type ActionDef,
  type ActionHandlerContext,
  type ActionImpl,
  type ActionSchemaInput,
  type DefineActionConfig,
  type ImplementActionOptions,
} from "./action.js";
import type { PersistenceMutationOp, ServerPersistenceAdapter } from "./drizzle.js";
import type { IvmPubSubBridge, PubSubMutationOp } from "./pubsub.js";
import type { AnyTableSource } from "./sources.js";
import {
  cleanRow,
  createManualCollection,
  safeCleanupCollection,
  type CollectionChange,
  type ManualCollection,
} from "./collections.js";
import {
  applyCompiledPlanToCutPlan,
  buildServerAggregateQuery,
  buildServerIncludeQuery,
  buildServerRootQuery,
  buildServerSideJoinQuery,
  computeWireProjectedColumns,
  createReactiveParamRelation,
  evaluatePushdownPredicates,
  mergeCompiledProjectedColumns,
  paramValueKey,
  syncReactiveParamRelation,
  type CutPlan,
  type IncludeSpec,
  type Params,
  type ReactiveParamRelation,
  type SideJoinSpec,
} from "./plan.js";
import type { CompiledPlanBundle, CompiledViewPlan, PushdownPredicateIr } from "./optimizer.js";
import type { ProjectionReuse } from "./projection-wire.js";
import { applyTableDefaults, getTableMeta, type Table, type TableMeta, type ViewDef } from "./query.js";
import type { ClientMessage, ServerMessage, Transport } from "./transport.js";
import { getTransportRouting } from "./transport-internal.js";

export {
  defineAction,
  implementAction,
  validateActionSchema,
  type ActionAuthorizeContext,
  type ActionDef,
  type ActionHandlerContext,
  type ActionImpl,
  type ActionSchemaInput,
  type DefineActionConfig,
  type ImplementActionOptions,
};

export type ServerDevEvent =
  | {
      readonly type: "cut:subscribe";
      readonly cutId: string;
      readonly view: string;
      readonly params: Params;
    }
  | {
      readonly type: "cut:updateParams";
      readonly cutId: string;
      readonly view: string;
      readonly params: Params;
    }
  | {
      readonly type: "cut:unsubscribe";
      readonly cutId: string;
      readonly view: string;
    }
  | {
      readonly type: "frame:send";
      readonly cutId: string;
      readonly watermark: bigint;
      readonly deltaCount: number;
    }
  | {
      readonly type: "mutation";
      readonly source: "client" | "server";
      readonly table: string;
      readonly op: "insert" | "update" | "delete";
      readonly key: string;
      readonly ok: boolean;
      readonly clientSeq?: number;
    }
  | {
      readonly type: "action";
      readonly action: string;
      readonly ok: boolean;
      readonly clientSeq?: number;
    };

export interface ServerSchedulerConfig {
  readonly maxBackgroundQueries?: number;
  readonly maxBackgroundQueriesPerClient?: number;
  readonly maxBackgroundBytesPerSecond?: number;
  readonly advertisedCapabilities?: readonly string[];
}

export interface ServerInspectSnapshot {
  readonly lsn: bigint;
  readonly subscribeCount: number;
  readonly frameCount: number;
  readonly activeCuts: ReadonlyArray<{
    readonly cutId: string;
    readonly view: string;
    readonly plan: CutPlan;
    readonly rootRows: number;
    readonly sideRows: number;
    readonly includeRows: number;
    readonly priority?: Priority;
    readonly arrangementPriority?: Priority;
  }>;
  readonly tables: Readonly<Record<string, number>>;
  readonly scheduler?: {
    readonly queuedBackgroundTasks: number;
    readonly inFlightBackgroundQueries: number;
    readonly capabilities: readonly string[];
  };
}

export interface ServerConfig {
  /** Stable tenant + authenticated principal identity for durable operation receipts. */
  readonly atomicScope?: (session: unknown) => string;
  /** Additional transition policy evaluated on every validated atomic row. */
  readonly authorizeAtomic?: (ctx: {
    readonly table: string;
    readonly key: string;
    readonly before: Readonly<Record<string, unknown>>;
    readonly after: Readonly<Record<string, unknown>>;
    readonly session: unknown;
  }) => boolean | Promise<boolean>;
  /** Optional server-side transport. May be omitted at creation and attached later via `server.attachTransport(...)`. */
  readonly transport?: Transport;
  readonly views: readonly ViewDef<any, any>[];
  /** Opt-in, server-owned ordered parent to live detail subscriptions. */
  readonly bundles?: readonly BundleDefinition[];
  readonly tables:
    | readonly AnyTableSource[]
    | { readonly tableList: readonly AnyTableSource[] };
  readonly initialData?: Record<string, readonly any[]>;
  /**
   * Optional external live TanStack DB `Collection`s (e.g. `@tanstack/electric-db-collection`,
   * PowerSync, PGlite, or any custom synced collection) used as the backing store for
   * server tables by table name. External writes arriving on these collections automatically
   * flow through UIVM's cut-line planner (joins, aggregates, RLS `scope`, `DeltaFrame`s).
   * UIVM unsubscribes its listeners on `server.close()` and never destroys user-owned collections.
   */
  readonly collections?: Readonly<Record<string, Collection<any, any>>>;
  readonly session?: unknown;
  /** Optional typed non-CRUD server actions created via `implementAction(actionDef, { authorize?, handler })`. */
  readonly actions?: readonly ActionImpl<any, any>[];
  readonly authorize?: (ctx: {
    readonly op: "insert" | "update" | "delete";
    readonly table: string;
    readonly key: string;
    readonly row?: unknown;
    readonly session?: unknown;
  }) => boolean | Promise<boolean>;
  /** Optional server-wide read-side row-level security scope (FR-4). */
  readonly scope?: (ctx: {
    readonly table: string;
    readonly session: unknown;
  }) => ((row: Readonly<Record<string, unknown>>) => boolean) | undefined;
  /**
   * Optional cache-partition key for sharing live server query arrangements
   * across users with the same authorization scope (e.g. `(s) => s?.tenantId ?? "public"`).
   * When omitted: unscoped views are shared globally; scoped views stay isolated per cut.
   */
  readonly scopeKey?: (session: unknown) => string;
  /** Optional transactional persistence adapter (e.g. `createDrizzlePersistence`). */
  readonly persistence?: ServerPersistenceAdapter;
  /** Optional lazy subset loader invoked on cut subscribe (falls back to `persistence.loadSubset`). */
  readonly loadSubset?: ServerPersistenceAdapter["loadSubset"];
  /** Evict lazily loaded subsets from server memory after this many ms with 0 active cuts. */
  readonly subsetIdleTtlMs?: number;
  /** Optional multi-node pub/sub bridge (`createMemoryPubSub`, `createPostgresPubSub`, `createRedisPubSub`). */
  readonly pubsub?: IvmPubSubBridge;
  /** Unique server node identifier used for pub/sub echo suppression. */
  readonly nodeId?: string;
  readonly maxQueueSize?: number;
  /** Optional server-side background preload fairness, concurrency, and capability configuration. */
  readonly scheduler?: ServerSchedulerConfig;
  /** Optional build-time compiled optimization plans (`virtual:uivm/plans`). 100% opt-in. */
  readonly compiledPlans?: CompiledPlanBundle;
  /** Opt in to validated first-frame projection reuse on unscoped, dynamic cuts. */
  readonly projectionReuse?: ProjectionReuse;
  /** Optional first-frame compression after authorization and bundle planning. */
  readonly routeResume?: {
    compress(view: string, paramsKey: string, offer: string, frame: DeltaFrame): DeltaFrame;
  };
  /** Optional zero-overhead observability / DevTools hook. */
  readonly onEvent?: (event: ServerDevEvent) => void;
}

export interface ServerMutationOptions {
  /** Override session for per-request authorization (e.g. `createFormHandler`, HTTP routes). */
  readonly session?: unknown;
}

export interface IvmServer {
  insert<Row extends object>(table: Table<Row, "server", any>, row: Partial<Row>, options?: ServerMutationOptions): void;
  insert(table: string, row: Record<string, unknown>, options?: ServerMutationOptions): void;
  update<Row extends object>(table: Table<Row, "server", any>, key: string, row: Row, options?: ServerMutationOptions): void;
  update(table: string, key: string, row: Record<string, unknown>, options?: ServerMutationOptions): void;
  delete(table: Table<any, "server", any> | string, key: string, options?: ServerMutationOptions): void;
  stats(): {
    subscribeCount: number;
    activeCuts: number;
    lsn: bigint;
    frameCount: number;
    /** Number of currently active shared query arrangements in the server registry. */
    sharedArrangements: number;
    /** Total TanStack DB query graphs constructed (stays flat on incremental param updates & shared subscribers). */
    arrangementBuilds: number;
    /** Number of registered views actively optimized via `compiledPlans`. */
    optimizedViews: number;
  };
  /** Snapshot active cuts, CutPlans, LSN, and table sizes for DevTools / telemetry. */
  inspect(): ServerInspectSnapshot;
  /**
   * Attach a server-side `Transport` (wiring inbound `onMessage` and outbound `send`).
   * Returns an idempotent detach function. All attached transports are automatically
   * detached on `server.close()`.
   */
  attachTransport(transport: Transport): () => void;
  /** True after `server.close()` has been called. */
  readonly closed: boolean;
  close(): void;
}

type AnyRow = Record<string, any>;
type AnyCollection = Collection<AnyRow, string>;

const success = (value: unknown, waiting = false): Entry<unknown> =>
  AsyncResult.success(value, { waiting }) as Entry<unknown>;

const failure = (error: unknown): Entry<unknown> =>
  AsyncResult.fail(error, {
    waiting: false,
    previousSuccess: Option.none(),
  }) as Entry<unknown>;

interface RowDelta {
  readonly path: KeyPath;
  readonly value: Entry<unknown>;
  readonly weight: 1 | -1;
}

const makeDelta = (delta: RowDelta, lsn: bigint): Delta => ({
  path: delta.path,
  value: delta.value,
  weight: delta.weight,
  clock: clock(lsn, 0),
});

function unsubscribeOf(sub: any): void {
  if (!sub) return;
  try {
    if (typeof sub === "function") sub();
    else if (typeof sub.unsubscribe === "function") sub.unsubscribe();
  } catch {
    /* ignore */
  }
}

function cleanupLive(live: AnyCollection | undefined): void {
  if (!live) return;
  try {
    safeCleanupCollection(live as unknown as { cleanup(options?: { dependents?: boolean }): unknown });
  } catch {
    /* ignore */
  }
}

const tableNameOf = (tableDef: Table<any, any, any> | string): string =>
  typeof tableDef === "string" ? tableDef : getTableMeta(tableDef).name;

interface SideEntry {
  readonly alias: string;
  readonly key: string;
  row: AnyRow;
  readonly refs: Set<string>;
}

interface IncludeEntry {
  readonly parentKey: string;
  readonly field: string;
  readonly key: string;
  row: AnyRow;
}

const pickWireRow = (
  projectedColumns: Readonly<Record<string, readonly string[]>> | undefined,
  tableName: string,
  row: AnyRow,
  privateColumns?: ReadonlySet<string>,
): AnyRow => {
  const cols = projectedColumns?.[tableName];
  if (!cols || cols.length === 0) {
    if (!privateColumns || privateColumns.size === 0) return row;
    const out: AnyRow = {};
    for (const key of Object.keys(row)) {
      if (!privateColumns.has(key)) out[key] = row[key];
    }
    return out;
  }
  const out: AnyRow = {};
  for (const col of cols) {
    if (privateColumns?.has(col)) continue;
    if (col in row) out[col] = row[col];
  }
  return out;
};

const safeKey = (meta: TableMeta<any, any>, row: AnyRow): string => {
  try {
    return String(meta.getKey(row));
  } catch {
    return "";
  }
};

interface SharedArrangementCtx {
  readonly view: ViewDef<any, any>;
  readonly plan: CutPlan;
  readonly planTag?: string;
  readonly rootMeta: TableMeta<any, any>;
  readonly tables: ReadonlyMap<string, ManualCollection<any>>;
  readonly nextLiveId: () => string;
  readonly hasRootScope: boolean;
  readonly projectedColumns?: Readonly<Record<string, readonly string[]>>;
  readonly getPrivateColumns?: (tableName: string) => ReadonlySet<string> | undefined;
  readonly pushdownPredicates?: readonly PushdownPredicateIr[];
  readonly isRowVisible: (tableName: string, meta: TableMeta<any, any>, row: AnyRow) => boolean;
}

function canonicalParamsKey(params: Params): string {
  const keys = Object.keys(params).sort();
  const out: Record<string, readonly unknown[]> = {};
  for (const k of keys) {
    const vals = params[k];
    out[k] = Array.isArray(vals)
      ? [...vals].sort((a, b) => {
          const sa = paramValueKey(a);
          const sb = paramValueKey(b);
          return sa < sb ? -1 : sa > sb ? 1 : 0;
        })
      : [];
  }
  return JSON.stringify(out);
}

function buildAggLocalRows(
  tableName: string,
  specs: readonly { readonly key: string; readonly column: string }[],
  params: Params,
): Array<Record<string, unknown>> {
  const relevant = specs.filter((s) => s.key.startsWith(`${tableName}.`));
  if (relevant.length === 0) return [];
  let combos: Array<Record<string, unknown>> = [{}];
  for (const spec of relevant) {
    const rawVals = params[spec.key];
    const unique: unknown[] = [];
    const seen = new Set<string>();
    if (Array.isArray(rawVals)) {
      for (const v of rawVals) {
        if (v === undefined || v === null) continue;
        const k = paramValueKey(v);
        if (!seen.has(k)) {
          seen.add(k);
          unique.push(v);
        }
      }
    }
    if (unique.length === 0) return [];
    const next: Array<Record<string, unknown>> = [];
    for (const base of combos) {
      for (const v of unique) next.push({ ...base, [spec.column]: v });
    }
    combos = next;
  }
  return combos.map((row) => ({
    ...row,
    id: JSON.stringify(Object.keys(row).sort().map((k) => [k, row[k]])),
  }));
}

function syncLocalAggCollection(
  manual: ManualCollection<any>,
  prevKeys: Set<string>,
  rows: readonly Record<string, unknown>[],
): void {
  const desired = new Map<string, Record<string, unknown>>();
  for (const row of rows) desired.set(String(row.id), row);
  const changes: CollectionChange<any>[] = [];
  for (const oldKey of [...prevKeys]) {
    if (!desired.has(oldKey)) {
      prevKeys.delete(oldKey);
      changes.push({ type: "delete", key: oldKey });
    }
  }
  for (const [key, row] of desired) {
    if (!prevKeys.has(key)) {
      prevKeys.add(key);
      changes.push({ type: "insert", key, value: row });
    }
  }
  if (changes.length > 0) manual.apply(changes);
}

class SharedArrangement {
  registryKey: string;
  emit = false;
  active = true;
  rootLive?: AnyCollection;
  readonly scopedLives: AnyCollection[] = [];
  readonly sideLives: Array<{ alias: string; live: AnyCollection }> = [];
  readonly includeLives: Array<{ field: string; live: AnyCollection }> = [];
  readonly paramRelations = new Map<string, ReactiveParamRelation>();
  readonly aggLocalRelations = new Map<string, { manual: ManualCollection<any>; keys: Set<string> }>();
  readonly subs: Array<() => void> = [];
  readonly rootRows = new Map<string, AnyRow>();
  readonly rootChangeToKey = new Map<string, string>();
  readonly rootKeyRefs = new Map<string, Set<string>>();
  readonly sideEntries = new Map<string, SideEntry>();
  readonly sideChangeToEntry = new Map<string, string>();
  readonly includeEntries = new Map<string, IncludeEntry>();
  readonly includeChangeToEntry = new Map<string, string>();
  readonly subscribers = new Set<CutSession>();

  private liveCounter = 0;
  private exposeCap?: number;
  private hasMoreOverCap = false;
  private exposedRootManual?: ManualCollection<any>;
  private readonly rootRawRefs = new Map<string, unknown>();
  private readonly rootLiveKeyToKey = new Map<unknown, string>();
  private cachedPriority: Priority | undefined;

  constructor(
    registryKey: string,
    private readonly ctx: SharedArrangementCtx,
    params: Params,
    private readonly limitOverride?: number,
    private readonly zeroOverscan = false,
  ) {
    this.registryKey = registryKey;
    try {
      this.build(params);
      this.emit = true;
    } catch (error) {
      this.cleanup();
      throw error;
    }
  }

  addSubscriber(cut: CutSession): void {
    this.subscribers.add(cut);
    this.cachedPriority = undefined;
  }

  removeSubscriber(cut: CutSession): void {
    this.subscribers.delete(cut);
    this.cachedPriority = undefined;
  }

  invalidatePriority(): void {
    this.cachedPriority = undefined;
  }

  effectivePriority(): Priority {
    if (this.cachedPriority !== undefined) return this.cachedPriority;
    let best: Priority | undefined;
    for (const sub of this.subscribers) {
      best = best ? maxPriority(best, sub.priority) : sub.priority;
    }
    this.cachedPriority = best ?? "user-visible";
    return this.cachedPriority;
  }

  hasMoreBeyondLimit(effectiveLimit: number): boolean {
    if (this.exposeCap !== undefined && effectiveLimit === this.exposeCap) {
      return this.hasMoreOverCap;
    }
    return this.rootRows.size > effectiveLimit;
  }

  private makeLive(builder: unknown, tag: string): AnyCollection {
    const id = `sh:${this.ctx.view.name}:${tag}:${++this.liveCounter}:${this.ctx.nextLiveId()}`;
    const live = createLiveQueryCollection({
      id,
      query: builder as any,
      autoIndex: "eager",
      defaultIndexType: BasicIndex,
    } as any) as unknown as AnyCollection & { startSyncImmediate(): void };
    live.startSyncImmediate();
    return live;
  }

  private build(params: Params): void {
    const basePlan = this.ctx.plan;
    const effectiveLimit = this.limitOverride ?? basePlan.server.limit?.count;
    const requestedOverscan = this.zeroOverscan ? 0 : (basePlan.server.limit?.overscan ?? 0);
    const useLookaheadProbe =
      !basePlan.serverAggregate &&
      effectiveLimit !== undefined &&
      effectiveLimit > 0 &&
      requestedOverscan === 0;
    this.exposeCap = useLookaheadProbe ? effectiveLimit : undefined;
    this.hasMoreOverCap = false;

    const plan: CutPlan = useLookaheadProbe
      ? {
          ...basePlan,
          server: {
            ...basePlan.server,
            limit: { count: effectiveLimit, overscan: 1 },
          },
        }
      : this.limitOverride !== undefined
        ? {
            ...basePlan,
            server: {
              ...basePlan.server,
              limit: {
                count: this.limitOverride,
                overscan: requestedOverscan,
              },
            },
          }
        : basePlan;

    if (plan.serverAggregate) {
      this.buildAggregate(plan, params);
      return;
    }

    const rootTable = this.ctx.tables.get(plan.root);
    if (!rootTable) return;

    const paramCollections = new Map<string, AnyCollection>();
    for (const spec of plan.params) {
      if (this.paramRelations.has(spec.key)) continue;
      const rel = createReactiveParamRelation(
        `param:${this.ctx.view.name}:${spec.key}:${this.ctx.nextLiveId()}`,
        params[spec.key] ?? [],
      );
      this.paramRelations.set(spec.key, rel);
      paramCollections.set(spec.key, rel.manual.collection as unknown as AnyCollection);
    }

    const pushdownPreds = this.ctx.pushdownPredicates;
    const hasCustomRootFilter = this.ctx.hasRootScope || Boolean(pushdownPreds && pushdownPreds.length > 0);
    const rootBuilder = buildServerRootQuery(
      plan,
      rootTable.collection as AnyCollection,
      params,
      {
        ...(hasCustomRootFilter
          ? {
              rootFilter: (row) => {
                const cleaned = cleanRow(row);
                if (this.ctx.hasRootScope && !this.ctx.isRowVisible(plan.root, this.ctx.rootMeta, cleaned)) {
                  return false;
                }
                if (pushdownPreds && pushdownPreds.length > 0) {
                  if (!evaluatePushdownPredicates(cleaned, pushdownPreds, params)) return false;
                }
                return true;
              },
            }
          : {}),
        ...(paramCollections.size > 0 ? { paramCollections } : {}),
      },
    );
    const rootLive = this.makeLive(rootBuilder, "root");
    this.rootLive = rootLive;
    if (useLookaheadProbe && (plan.server.joins.length > 0 || plan.server.includes.length > 0)) {
      this.exposedRootManual = createManualCollection(this.ctx.rootMeta, {
        id: `sh:exposed:${this.ctx.view.name}:${this.ctx.nextLiveId()}`,
        withSchema: false,
      });
    }
    this.trackRoot(rootLive);

    const resolveTable = (name: string): AnyCollection | undefined =>
      this.ctx.tables.get(name)?.collection as AnyCollection | undefined;
    const joinRootLive = this.exposedRootManual
      ? (this.exposedRootManual.collection as unknown as AnyCollection)
      : rootLive;

    for (const joinSpec of plan.server.joins) {
      const rightTable = this.ctx.tables.get(joinSpec.table);
      if (!rightTable) continue;
      const builder = buildServerSideJoinQuery(
        plan,
        joinSpec,
        joinRootLive,
        resolveTable,
        params,
        paramCollections.size > 0 ? { paramCollections } : undefined,
      );
      const live = this.makeLive(builder, `side:${joinSpec.alias}`);
      this.sideLives.push({ alias: joinSpec.alias, live });
      this.trackSide(joinSpec, live);
    }

    for (const includeSpec of plan.server.includes) {
      const childTable = this.ctx.tables.get(includeSpec.table);
      if (!childTable) continue;
      const builder = buildServerIncludeQuery(
        plan,
        includeSpec,
        joinRootLive,
        resolveTable,
        params,
        paramCollections.size > 0 ? { paramCollections } : undefined,
      );
      const live = this.makeLive(builder, `include:${includeSpec.field}`);
      this.includeLives.push({ field: includeSpec.field, live });
      this.trackInclude(includeSpec, live);
    }
  }

  private buildAggregate(plan: CutPlan, params: Params): void {
    const localColls = new Map<string, AnyCollection>();
    for (const tableDef of Object.values(this.ctx.view.tables)) {
      const meta = getTableMeta(tableDef as any);
      if (meta.kind !== "local" || this.aggLocalRelations.has(meta.name)) continue;
      const rows = buildAggLocalRows(meta.name, plan.params, params);
      const keys = new Set<string>(rows.map((r) => String(r.id)));
      const manual = createManualCollection(
        { kind: "local", name: meta.name, keyColumn: "id", getKey: (r: AnyRow) => String(r.id) },
        { id: `aggparam:${this.ctx.view.name}:${meta.name}:${this.ctx.nextLiveId()}`, initialRows: rows, withSchema: false },
      );
      this.aggLocalRelations.set(meta.name, { manual, keys });
      localColls.set(meta.name, manual.collection as AnyCollection);
    }

    const resolveScopedServer = (tableName: string): AnyCollection | undefined => {
      const tbl = this.ctx.tables.get(tableName);
      if (!tbl) return undefined;
      if (!this.ctx.hasRootScope && !tbl.meta.scope) return tbl.collection as AnyCollection;
      const ref = new IR.CollectionRef(tbl.collection as never, tableName);
      const scoped = this.makeLive(
        new BaseQueryBuilder({
          from: ref,
          fnWhere: [
            (ns: Record<string, unknown>) => {
              const row = ns[tableName];
              return row !== null && typeof row === "object"
                ? this.ctx.isRowVisible(tableName, tbl.meta, cleanRow(row as AnyRow))
                : false;
            },
          ],
        } as never),
        `scope:${tableName}`,
      );
      this.scopedLives.push(scoped);
      return scoped;
    };

    const aggBuilder = buildServerAggregateQuery(
      this.ctx.view,
      resolveScopedServer,
      localColls,
      this.limitOverride,
    );
    const aggLive = this.makeLive(aggBuilder, "agg");
    this.rootLive = aggLive;
    this.trackAggregate(aggLive);
  }

  updateParamsInPlace(nextParams: Params): void {
    if (!this.active) return;
    if (this.ctx.plan.serverAggregate) {
      for (const [tableName, entry] of this.aggLocalRelations) {
        const rows = buildAggLocalRows(tableName, this.ctx.plan.params, nextParams);
        syncLocalAggCollection(entry.manual, entry.keys, rows);
      }
      return;
    }
    for (const [key, rel] of this.paramRelations) {
      syncReactiveParamRelation(rel, nextParams[key] ?? []);
    }
  }

  private emitDelta(delta: RowDelta): void {
    if (!this.emit || !this.active) return;
    for (const sub of this.subscribers) sub.pushDelta(delta);
  }

  snapshotDeltas(): RowDelta[] {
    const out: RowDelta[] = [];
    for (const [key, row] of this.rootRows) {
      out.push({ path: [key], value: success(row), weight: 1 });
    }
    for (const entry of this.sideEntries.values()) {
      out.push({ path: ["__tables", entry.alias, entry.key], value: success(entry.row), weight: 1 });
    }
    for (const entry of this.includeEntries.values()) {
      out.push({ path: [entry.parentKey, entry.field, entry.key], value: success(entry.row), weight: 1 });
    }
    return out;
  }

  private trackAggregate(live: AnyCollection): void {
    const sub = live.subscribeChanges(
      (changes: any[]) => {
        if (!this.active) return;
        for (const change of changes) {
          const aggKey =
            typeof change.key === "string" || typeof change.key === "number"
              ? String(change.key)
              : JSON.stringify(change.key);
          if (change.type === "delete") {
            const old = this.rootRows.get(aggKey);
            if (old !== undefined) {
              this.rootRows.delete(aggKey);
              this.emitDelta({ path: [aggKey], value: success(old), weight: -1 });
            }
            continue;
          }
          const raw = change.value ? { ...cleanRow(change.value as AnyRow), __ivmAggKey: aggKey } : undefined;
          if (!raw) continue;
          const old = this.rootRows.get(aggKey);
          if (old === undefined) {
            this.rootRows.set(aggKey, raw);
            this.emitDelta({ path: [aggKey], value: success(raw), weight: 1 });
          } else if (!deepEquals(old, raw)) {
            this.rootRows.set(aggKey, raw);
            this.emitDelta({ path: [aggKey], value: success(old), weight: -1 });
            this.emitDelta({ path: [aggKey], value: success(raw), weight: 1 });
          }
        }
      },
      { includeInitialState: true },
    );
    this.subs.push(() => unsubscribeOf(sub));
  }

  private syncCappedRoot(live: AnyCollection, changes: readonly any[]): void {
    for (let i = 0; i < changes.length; i++) {
      const ch = changes[i];
      if (ch && ch.type === "delete") {
        this.rootLiveKeyToKey.delete(ch.key);
      }
    }

    const cap = this.exposeCap!;
    const desiredKeys = new Set<string>();
    const exposedManualChanges: CollectionChange<AnyRow>[] = [];
    let hasMore = false;
    let count = 0;

    for (const [liveKey, rawValue] of live.entries()) {
      if (!rawValue) continue;
      let key: string;
      let rawFull: AnyRow | undefined;
      const cachedKey = this.rootLiveKeyToKey.get(liveKey);
      const prevRef = cachedKey !== undefined ? this.rootRawRefs.get(cachedKey) : undefined;
      if (cachedKey !== undefined && prevRef === rawValue) {
        key = cachedKey;
      } else {
        rawFull = cleanRow(rawValue as AnyRow);
        if (!this.ctx.isRowVisible(this.ctx.plan.root, this.ctx.rootMeta, rawFull)) {
          continue;
        }
        key = safeKey(this.ctx.rootMeta, rawFull) || String(liveKey);
        this.rootLiveKeyToKey.set(liveKey, key);
      }

      if (desiredKeys.has(key)) continue;
      if (count >= cap) {
        hasMore = true;
        break;
      }
      desiredKeys.add(key);
      count++;

      if (prevRef === rawValue && this.rootRows.has(key)) continue;

      if (!rawFull) rawFull = cleanRow(rawValue as AnyRow);
      this.rootRawRefs.set(key, rawValue);
      const raw = pickWireRow(
        this.ctx.projectedColumns,
        this.ctx.plan.root,
        rawFull,
        this.ctx.getPrivateColumns?.(this.ctx.plan.root),
      );
      const old = this.rootRows.get(key);
      if (old === undefined) {
        this.rootRows.set(key, raw);
        this.emitDelta({ path: [key], value: success(raw), weight: 1 });
        if (this.exposedRootManual) {
          exposedManualChanges.push({ type: "insert", key, value: rawFull });
        }
      } else if (!deepEquals(old, raw)) {
        this.rootRows.set(key, raw);
        this.emitDelta({ path: [key], value: success(old), weight: -1 });
        this.emitDelta({ path: [key], value: success(raw), weight: 1 });
        if (this.exposedRootManual) {
          exposedManualChanges.push({ type: "update", key, value: rawFull });
        }
      } else if (this.exposedRootManual) {
        exposedManualChanges.push({ type: "update", key, value: rawFull });
      }
    }

    this.hasMoreOverCap = hasMore;

    for (const [key, old] of [...this.rootRows]) {
      if (!desiredKeys.has(key)) {
        this.rootRows.delete(key);
        this.rootRawRefs.delete(key);
        this.emitDelta({ path: [key], value: success(old), weight: -1 });
        if (this.exposedRootManual) {
          exposedManualChanges.push({ type: "delete", key });
        }
      }
    }
    if (this.exposedRootManual && exposedManualChanges.length > 0) {
      this.exposedRootManual.apply(exposedManualChanges);
    }
  }

  private trackRoot(live: AnyCollection): void {
    const sub = live.subscribeChanges(
      (changes: any[]) => {
        if (!this.active) return;
        if (this.exposeCap !== undefined) {
          this.syncCappedRoot(live, changes);
          return;
        }
        for (const change of changes) {
          const changeKey = String(change.key);
          if (change.type === "delete") {
            const key =
              this.rootChangeToKey.get(changeKey) ??
              (change.previousValue
                ? safeKey(this.ctx.rootMeta, cleanRow(change.previousValue as AnyRow))
                : changeKey);
            this.rootChangeToKey.delete(changeKey);
            const refs = this.rootKeyRefs.get(key);
            if (refs) {
              refs.delete(changeKey);
              if (refs.size > 0) continue;
              this.rootKeyRefs.delete(key);
            }
            const old = this.rootRows.get(key);
            if (old !== undefined) {
              this.rootRows.delete(key);
              this.emitDelta({ path: [key], value: success(old), weight: -1 });
            }
            continue;
          }
          const rawFull = change.value ? cleanRow(change.value as AnyRow) : undefined;
          if (!rawFull || !this.ctx.isRowVisible(this.ctx.plan.root, this.ctx.rootMeta, rawFull)) {
            const key = this.rootChangeToKey.get(changeKey) ?? changeKey;
            this.rootChangeToKey.delete(changeKey);
            const refs = this.rootKeyRefs.get(key);
            if (refs) {
              refs.delete(changeKey);
              if (refs.size > 0) continue;
              this.rootKeyRefs.delete(key);
            }
            const old = this.rootRows.get(key);
            if (old !== undefined) {
              this.rootRows.delete(key);
              this.emitDelta({ path: [key], value: success(old), weight: -1 });
            }
            continue;
          }
          const key = safeKey(this.ctx.rootMeta, rawFull) || changeKey;
          this.rootChangeToKey.set(changeKey, key);
          let refs = this.rootKeyRefs.get(key);
          if (!refs) this.rootKeyRefs.set(key, (refs = new Set()));
          refs.add(changeKey);

          const raw = pickWireRow(
            this.ctx.projectedColumns,
            this.ctx.plan.root,
            rawFull,
            this.ctx.getPrivateColumns?.(this.ctx.plan.root),
          );
          const old = this.rootRows.get(key);
          if (old === undefined) {
            this.rootRows.set(key, raw);
            this.emitDelta({ path: [key], value: success(raw), weight: 1 });
          } else if (!deepEquals(old, raw)) {
            this.rootRows.set(key, raw);
            this.emitDelta({ path: [key], value: success(old), weight: -1 });
            this.emitDelta({ path: [key], value: success(raw), weight: 1 });
          }
        }
      },
      { includeInitialState: true },
    );
    this.subs.push(() => unsubscribeOf(sub));
  }

  private trackSide(joinSpec: SideJoinSpec, live: AnyCollection): void {
    const rightMeta = this.ctx.tables.get(joinSpec.table)?.meta;
    if (!rightMeta) return;
    const alias = joinSpec.alias;
    const sub = live.subscribeChanges(
      (changes: any[]) => {
        if (!this.active) return;
        for (const change of changes) {
          const changeKey = String(change.key);
          const changeMapKey = `${alias}\u0000${changeKey}`;
          const rawRow = change.value ?? change.previousValue;
          const right = rawRow?.__right;
          const rowFull = right ? cleanRow(right as AnyRow) : undefined;
          if (change.type === "delete") {
            let entryKey = this.sideChangeToEntry.get(changeMapKey);
            if (!entryKey && rowFull) {
              try {
                entryKey = `${alias}\u0000${String(rightMeta.getKey(rowFull))}`;
              } catch {
                /* ignore */
              }
            }
            if (!entryKey) continue;
            const entry = this.sideEntries.get(entryKey);
            if (!entry) continue;
            entry.refs.delete(changeKey);
            this.sideChangeToEntry.delete(changeMapKey);
            if (entry.refs.size === 0) {
              this.sideEntries.delete(entryKey);
              this.emitDelta({ path: ["__tables", alias, entry.key], value: success(entry.row), weight: -1 });
            }
            continue;
          }
          if (!rowFull || !this.ctx.isRowVisible(joinSpec.table, rightMeta, rowFull)) {
            const entryKey = this.sideChangeToEntry.get(changeMapKey);
            if (entryKey) {
              const entry = this.sideEntries.get(entryKey);
              if (entry) {
                entry.refs.delete(changeKey);
                this.sideChangeToEntry.delete(changeMapKey);
                if (entry.refs.size === 0) {
                  this.sideEntries.delete(entryKey);
                  this.emitDelta({ path: ["__tables", alias, entry.key], value: success(entry.row), weight: -1 });
                }
              }
            }
            continue;
          }
          let key: string;
          try {
            key = String(rightMeta.getKey(rowFull));
          } catch {
            continue;
          }
          if (key === "undefined") continue;
          const row = pickWireRow(
            this.ctx.projectedColumns,
            joinSpec.table,
            rowFull,
            this.ctx.getPrivateColumns?.(joinSpec.table),
          );
          const entryKey = `${alias}\u0000${key}`;
          const old = this.sideEntries.get(entryKey);
          if (!old) {
            this.sideEntries.set(entryKey, { alias, key, row, refs: new Set([changeKey]) });
            this.sideChangeToEntry.set(changeMapKey, entryKey);
            this.emitDelta({ path: ["__tables", alias, key], value: success(row), weight: 1 });
          } else {
            old.refs.add(changeKey);
            this.sideChangeToEntry.set(changeMapKey, entryKey);
            if (!deepEquals(old.row, row)) {
              const previous = old.row;
              old.row = row;
              this.emitDelta({ path: ["__tables", alias, key], value: success(previous), weight: -1 });
              this.emitDelta({ path: ["__tables", alias, key], value: success(row), weight: 1 });
            }
          }
        }
      },
      { includeInitialState: true },
    );
    this.subs.push(() => unsubscribeOf(sub));
  }

  private trackInclude(includeSpec: IncludeSpec, live: AnyCollection): void {
    const childMeta = this.ctx.tables.get(includeSpec.table)?.meta;
    if (!childMeta) return;
    const rootMeta = this.ctx.rootMeta;
    const field = includeSpec.field;
    const sub = live.subscribeChanges(
      (changes: any[]) => {
        if (!this.active) return;
        for (const change of changes) {
          const changeKey = String(change.key);
          const changeMapKey = `${field}\u0000${changeKey}`;
          const rawRow = change.value ?? change.previousValue;
          const parent = rawRow?.__parent;
          const child = rawRow?.__child;
          const cleanParent = parent ? cleanRow(parent as AnyRow) : undefined;
          const cleanChild = child ? cleanRow(child as AnyRow) : undefined;
          let parentKey: string | undefined;
          let childKey: string | undefined;
          if (cleanParent) {
            try {
              parentKey = String(rootMeta.getKey(cleanParent));
            } catch {
              /* ignore */
            }
          }
          if (cleanChild) {
            try {
              childKey = String(childMeta.getKey(cleanChild));
            } catch {
              /* ignore */
            }
          }
          if (change.type === "delete") {
            let entryKey = this.includeChangeToEntry.get(changeMapKey);
            if (!entryKey && parentKey !== undefined && childKey !== undefined) {
              entryKey = `${field}\u0000${parentKey}\u0000${childKey}`;
            }
            if (!entryKey) continue;
            const entry = this.includeEntries.get(entryKey);
            if (!entry) continue;
            this.includeEntries.delete(entryKey);
            this.includeChangeToEntry.delete(changeMapKey);
            this.emitDelta({ path: [entry.parentKey, field, entry.key], value: success(entry.row), weight: -1 });
            continue;
          }
          if (
            !cleanChild ||
            !cleanParent ||
            parentKey === undefined ||
            childKey === undefined ||
            !this.ctx.isRowVisible(this.ctx.plan.root, rootMeta, cleanParent) ||
            !this.ctx.isRowVisible(includeSpec.table, childMeta, cleanChild)
          ) {
            const entryKey = this.includeChangeToEntry.get(changeMapKey);
            if (entryKey) {
              const entry = this.includeEntries.get(entryKey);
              if (entry) {
                this.includeEntries.delete(entryKey);
                this.includeChangeToEntry.delete(changeMapKey);
                this.emitDelta({ path: [entry.parentKey, field, entry.key], value: success(entry.row), weight: -1 });
              }
            }
            continue;
          }
          const wireChild = pickWireRow(
            this.ctx.projectedColumns,
            includeSpec.table,
            cleanChild,
            this.ctx.getPrivateColumns?.(includeSpec.table),
          );
          const entryKey = `${field}\u0000${parentKey}\u0000${childKey}`;
          const old = this.includeEntries.get(entryKey);
          if (!old) {
            this.includeEntries.set(entryKey, { parentKey, field, key: childKey, row: wireChild });
            this.includeChangeToEntry.set(changeMapKey, entryKey);
            this.emitDelta({ path: [parentKey, field, childKey], value: success(wireChild), weight: 1 });
          } else {
            this.includeChangeToEntry.set(changeMapKey, entryKey);
            if (!deepEquals(old.row, wireChild)) {
              const previous = old.row;
              old.row = wireChild;
              this.emitDelta({ path: [parentKey, field, childKey], value: success(previous), weight: -1 });
              this.emitDelta({ path: [parentKey, field, childKey], value: success(wireChild), weight: 1 });
            }
          }
        }
      },
      { includeInitialState: true },
    );
    this.subs.push(() => unsubscribeOf(sub));
  }

  cleanup(): void {
    this.emit = false;
    this.active = false;
    for (const unsub of this.subs.splice(0)) unsub();
    for (const include of this.includeLives.splice(0).reverse()) cleanupLive(include.live);
    for (const side of this.sideLives.splice(0).reverse()) cleanupLive(side.live);
    if (this.exposedRootManual) {
      this.exposedRootManual.cleanup();
      this.exposedRootManual = undefined;
    }
    if (this.rootLive) cleanupLive(this.rootLive);
    this.rootLive = undefined;
    for (const scoped of this.scopedLives.splice(0).reverse()) cleanupLive(scoped);
    for (const rel of this.paramRelations.values()) rel.manual.cleanup();
    this.paramRelations.clear();
    for (const entry of this.aggLocalRelations.values()) entry.manual.cleanup();
    this.aggLocalRelations.clear();
    this.rootRows.clear();
    this.rootChangeToKey.clear();
    this.rootKeyRefs.clear();
    this.rootRawRefs.clear();
    this.rootLiveKeyToKey.clear();
    this.hasMoreOverCap = false;
    this.sideEntries.clear();
    this.sideChangeToEntry.clear();
    this.includeEntries.clear();
    this.includeChangeToEntry.clear();
    this.subscribers.clear();
    this.cachedPriority = undefined;
  }
}

function diffSharedArrangements(oldArr: SharedArrangement, newArr: SharedArrangement): RowDelta[] {
  const out: RowDelta[] = [];

  for (const [key, oldRow] of oldArr.rootRows) {
    const newRow = newArr.rootRows.get(key);
    if (newRow === undefined) {
      out.push({ path: [key], value: success(oldRow), weight: -1 });
    } else if (!deepEquals(oldRow, newRow)) {
      out.push({ path: [key], value: success(oldRow), weight: -1 });
      out.push({ path: [key], value: success(newRow), weight: 1 });
    }
  }
  for (const [key, newRow] of newArr.rootRows) {
    if (!oldArr.rootRows.has(key)) {
      out.push({ path: [key], value: success(newRow), weight: 1 });
    }
  }

  const oldSide = new Map<string, SideEntry>();
  for (const entry of oldArr.sideEntries.values()) oldSide.set(`${entry.alias}\u0000${entry.key}`, entry);
  const newSide = new Map<string, SideEntry>();
  for (const entry of newArr.sideEntries.values()) newSide.set(`${entry.alias}\u0000${entry.key}`, entry);
  for (const [id, oldEntry] of oldSide) {
    const newEntry = newSide.get(id);
    if (!newEntry) {
      out.push({ path: ["__tables", oldEntry.alias, oldEntry.key], value: success(oldEntry.row), weight: -1 });
    } else if (!deepEquals(oldEntry.row, newEntry.row)) {
      out.push({ path: ["__tables", oldEntry.alias, oldEntry.key], value: success(oldEntry.row), weight: -1 });
      out.push({ path: ["__tables", newEntry.alias, newEntry.key], value: success(newEntry.row), weight: 1 });
    }
  }
  for (const [id, newEntry] of newSide) {
    if (!oldSide.has(id)) {
      out.push({ path: ["__tables", newEntry.alias, newEntry.key], value: success(newEntry.row), weight: 1 });
    }
  }

  const oldInclude = new Map<string, IncludeEntry>();
  for (const entry of oldArr.includeEntries.values()) {
    oldInclude.set(`${entry.field}\u0000${entry.parentKey}\u0000${entry.key}`, entry);
  }
  const newInclude = new Map<string, IncludeEntry>();
  for (const entry of newArr.includeEntries.values()) {
    newInclude.set(`${entry.field}\u0000${entry.parentKey}\u0000${entry.key}`, entry);
  }
  for (const [id, oldEntry] of oldInclude) {
    const newEntry = newInclude.get(id);
    if (!newEntry) {
      out.push({ path: [oldEntry.parentKey, oldEntry.field, oldEntry.key], value: success(oldEntry.row), weight: -1 });
    } else if (!deepEquals(oldEntry.row, newEntry.row)) {
      out.push({ path: [oldEntry.parentKey, oldEntry.field, oldEntry.key], value: success(oldEntry.row), weight: -1 });
      out.push({ path: [newEntry.parentKey, newEntry.field, newEntry.key], value: success(newEntry.row), weight: 1 });
    }
  }
  for (const [id, newEntry] of newInclude) {
    if (!oldInclude.has(id)) {
      out.push({ path: [newEntry.parentKey, newEntry.field, newEntry.key], value: success(newEntry.row), weight: 1 });
    }
  }
  return out;
}

interface ArrangementRegistry {
  acquire(
    cut: CutSession,
    ctx: SharedArrangementCtx,
    scopeId: string,
    params: Params,
    limitOverride?: number,
    zeroOverscan?: boolean,
  ): SharedArrangement;
  transition(
    cut: CutSession,
    current: SharedArrangement,
    ctx: SharedArrangementCtx,
    scopeId: string,
    nextParams: Params,
    nextLimit?: number,
    allowInPlaceParams?: boolean,
    zeroOverscan?: boolean,
  ): { readonly next: SharedArrangement; readonly diffs?: RowDelta[] };
  release(cut: CutSession, shared: SharedArrangement): void;
}

class CutSession {
  private current?: SharedArrangement;
  private projectionRevision?: string;
  private projectionLsn?: bigint;
  private pending: RowDelta[] = [];
  private disposed = false;
  private paramEpoch = 0;
  private lastWindowReqId = 0;
  private lastSentHasMore?: boolean;
  private currentParams: Params = {};
  private limitOverride?: number;
  private zeroOverscan = false;
  priority: Priority = "user-visible";
  readonly ownerTransport?: Transport;
  readonly ownerConnId?: string;
  readonly cutKey: string;

  constructor(
    private readonly ctx: SharedArrangementCtx & {
      readonly cutId: string;
      readonly cutKey: string;
      readonly ownerTransport?: Transport;
      readonly ownerConnId?: string;
      readonly projectionSourceClient?: string;
      readonly compositionStamp?: (lsn: bigint, nonce: string) => string;
      readonly scopeId: string;
      readonly registry: ArrangementRegistry;
      readonly send: (
        message: ServerMessage,
        priority: Priority,
        onSent?: () => void,
        target?: { readonly transport?: Transport; readonly connId?: string },
      ) => void;
      readonly getLsn: () => bigint;
      readonly supportsScheduledWindows: boolean;
      readonly advertisedCapabilities: readonly string[];
    },
  ) {
    this.cutKey = ctx.cutKey;
    this.ownerTransport = ctx.ownerTransport;
    this.ownerConnId = ctx.ownerConnId;
  }

  getParamEpoch(): number {
    return this.paramEpoch;
  }

  projectionBase(clientId: string, revision: string, key: string, lsn: bigint) {
    if (this.disposed || !this.current || this.pending.length ||
        this.ctx.projectionSourceClient !== clientId ||
        this.projectionRevision !== revision || this.projectionLsn !== lsn) return;
    const row = this.current.rootRows.get(key);
    if (row) return { view: this.ctx.view, row };
  }

  start(
    params: Params = {},
    paramEpoch = 0,
    options?: {
      readonly priority?: Priority;
      readonly window?: { readonly requestId: number; readonly limit: number };
      readonly transformInitial?: (frame: DeltaFrame) => DeltaFrame;
      readonly onSent?: () => void;
    },
  ): void {
    this.paramEpoch = paramEpoch;
    this.lastWindowReqId = 0;
    this.lastSentHasMore = undefined;
    this.currentParams = params;
    this.priority = options?.priority ?? "user-visible";
    if (options?.window && this.ctx.supportsScheduledWindows && Number.isFinite(options.window.limit)) {
      this.limitOverride = Math.max(1, Math.floor(options.window.limit));
      this.zeroOverscan = true;
      this.lastWindowReqId = options.window.requestId;
    }
    const shared = this.ctx.registry.acquire(
      this,
      this.ctx,
      this.ctx.scopeId,
      params,
      this.limitOverride,
      this.zeroOverscan,
    );
    this.current = shared;
    this.pending = shared.snapshotDeltas();
    this.flush(true, {
      ...(options?.window !== undefined ? { windowRequestId: options.window.requestId } : {}),
      transformInitial: options?.transformInitial,
      includeCapabilities: true,
      ...(options?.onSent ? { onSent: options.onSent } : {}),
    });
  }

  updateParams(params: Params, paramEpoch?: number, limit?: number): void {
    if (this.disposed) return;
    if (paramEpoch !== undefined && paramEpoch < this.paramEpoch) return;
    this.currentParams = params;
    if (paramEpoch !== undefined && paramEpoch > this.paramEpoch) {
      this.paramEpoch = paramEpoch;
      this.lastWindowReqId = 0;
    }
    let limitChanged = false;
    if (limit !== undefined && Number.isFinite(limit)) {
      const wantsUnbounded = limit <= 0 && !this.ctx.plan.server.limit;
      const baseLimit = this.ctx.plan.server.limit?.count;
      const clamped = wantsUnbounded ? undefined : Math.max(1, Math.floor(limit));
      const nextLimit = clamped === baseLimit ? undefined : clamped;
      const nextZeroOverscan = wantsUnbounded || clamped === baseLimit ? false : this.zeroOverscan;
      if (nextLimit !== this.limitOverride || nextZeroOverscan !== this.zeroOverscan) {
        this.limitOverride = nextLimit;
        this.zeroOverscan = nextZeroOverscan;
        limitChanged = true;
      }
    }
    if (!this.current) return;
    const { next, diffs } = this.ctx.registry.transition(
      this,
      this.current,
      this.ctx,
      this.ctx.scopeId,
      params,
      this.limitOverride,
      !limitChanged,
      this.zeroOverscan,
    );
    this.current = next;
    if (diffs !== undefined) this.pending = diffs;
    this.flush(true);
  }

  /** Incrementally expand or resize a top-K window without resetting already-mounted rows. */
  setLimit(
    nextLimit: number,
    options?: {
      readonly paramEpoch?: number;
      readonly requestId?: number;
      readonly priority?: Priority;
      readonly onSent?: () => void;
    },
  ): void {
    if (this.disposed || !Number.isFinite(nextLimit)) {
      options?.onSent?.();
      return;
    }
    const reqEpoch = options?.paramEpoch ?? 0;
    if (reqEpoch !== this.paramEpoch) {
      options?.onSent?.();
      return;
    }
    if (options?.requestId !== undefined) {
      if (options.requestId < this.lastWindowReqId) {
        options?.onSent?.();
        return;
      }
      this.lastWindowReqId = options.requestId;
    }
    if (
      options?.priority &&
      isForegroundPriority(options.priority) &&
      priorityRank(options.priority) > priorityRank(this.priority)
    ) {
      this.priority = options.priority;
      this.current?.invalidatePriority();
    }
    const wantsUnbounded = nextLimit <= 0 && !this.ctx.plan.server.limit;
    const clamped = wantsUnbounded ? undefined : Math.max(1, Math.floor(nextLimit));
    const hasWindowReq = options?.requestId !== undefined && this.ctx.supportsScheduledWindows;
    const nextZeroOverscan = wantsUnbounded ? false : hasWindowReq ? true : this.zeroOverscan;
    const responsePriority = options?.priority;

    if (this.limitOverride === clamped && this.zeroOverscan === nextZeroOverscan) {
      if (hasWindowReq) {
        // Deterministic completion fence even for duplicate unchanged limit!
        this.flush(true, {
          windowRequestId: options!.requestId!,
          ...(responsePriority ? { priorityOverride: responsePriority } : {}),
          ...(options?.onSent ? { onSent: options.onSent } : {}),
        });
      } else {
        options?.onSent?.();
      }
      return;
    }
    this.limitOverride = clamped;
    this.zeroOverscan = nextZeroOverscan;
    if (!this.current) {
      options?.onSent?.();
      return;
    }
    const { next, diffs } = this.ctx.registry.transition(
      this,
      this.current,
      this.ctx,
      this.ctx.scopeId,
      this.currentParams,
      clamped,
      false,
      this.zeroOverscan,
    );
    this.current = next;
    if (diffs !== undefined) this.pending = diffs;
    this.flush(true, {
      ...(options?.requestId !== undefined ? { windowRequestId: options.requestId } : {}),
      ...(responsePriority ? { priorityOverride: responsePriority } : {}),
      ...(options?.onSent ? { onSent: options.onSent } : {}),
    });
  }

  setPriority(nextPriority: Priority, paramEpoch?: number): void {
    if (this.disposed) return;
    if (paramEpoch !== undefined && paramEpoch < this.paramEpoch) return;
    if (this.priority !== nextPriority) {
      this.priority = nextPriority;
      this.current?.invalidatePriority();
    }
  }

  effectivePriority(): Priority {
    return this.current ? this.current.effectivePriority() : this.priority;
  }

  pushDelta(delta: RowDelta): void {
    if (this.disposed) return;
    this.pending.push(delta);
  }

  private computeHasMore(): boolean | undefined {
    const effectiveLimit = this.limitOverride ?? this.ctx.plan.server.limit?.count;
    if (effectiveLimit === undefined) return undefined;
    return this.current ? this.current.hasMoreBeyondLimit(effectiveLimit) : false;
  }

  flush(
    force = false,
    options?: {
      readonly windowRequestId?: number;
      readonly includeCapabilities?: boolean;
      readonly transformInitial?: (frame: DeltaFrame) => DeltaFrame;
      readonly priorityOverride?: Priority;
      readonly onSent?: () => void;
    },
  ): void {
    if (this.disposed) {
      options?.onSent?.();
      return;
    }
    const hasMore = this.computeHasMore();
    const metaChanged =
      this.lastSentHasMore !== undefined && hasMore !== this.lastSentHasMore;
    if (!force && this.pending.length === 0 && !metaChanged) {
      options?.onSent?.();
      return;
    }
    this.lastSentHasMore = hasMore;
    const lsn = this.ctx.getLsn();
    const frameClock = clock(lsn, 0);
    const deltas: Delta[] = this.pending.map((delta) => ({
      path: delta.path,
      value: delta.value,
      weight: delta.weight,
      clock: frameClock,
    }));
    this.pending = [];
    const effectiveLimit = this.limitOverride ?? this.ctx.plan.server.limit?.count;
    let windowReady: WindowReadyMeta | undefined;
    if (options?.windowRequestId !== undefined && this.ctx.supportsScheduledWindows) {
      const appliedLimit = effectiveLimit ?? (this.current?.rootRows.size ?? 0);
      const more = hasMore ?? false;
      windowReady = {
        requestId: options.windowRequestId,
        appliedLimit,
        hasMore: more,
        exhausted: !more,
      };
    }
    // Invalidate earlier tokens before enqueueing. A queued newer frame must
    // never let an older client baseline refer to the arrangement's newer rows.
    if (this.ctx.projectionSourceClient) {
      const nonce = crypto.randomUUID();
      this.projectionRevision = this.ctx.compositionStamp?.(lsn, nonce) ?? nonce;
      this.projectionLsn = lsn;
    }
    const frame: DeltaFrame = {
      cutId: this.ctx.cutId,
      watermark: lsn,
      ...(this.projectionRevision ? { projectionRevision: this.projectionRevision } : {}),
      deltas,
      ...(this.paramEpoch > 0 ? { paramEpoch: this.paramEpoch } : {}),
      ...(hasMore !== undefined ? { hasMore } : {}),
      ...(windowReady !== undefined ? { windowReady } : {}),
      ...(options?.includeCapabilities
        ? { capabilities: this.ctx.advertisedCapabilities }
        : {}),
    };
    const target =
      this.ownerTransport !== undefined || this.ownerConnId !== undefined
        ? {
            ...(this.ownerTransport !== undefined ? { transport: this.ownerTransport } : {}),
            ...(this.ownerConnId !== undefined ? { connId: this.ownerConnId } : {}),
          }
        : undefined;
    this.ctx.send(
      { type: "frame", frame: options?.transformInitial?.(frame) ?? frame },
      options?.priorityOverride ?? this.effectivePriority(),
      options?.onSent,
      target,
    );
  }

  get viewName(): string {
    return this.ctx.view.name;
  }

  inspectCut() {
    const arr = this.current;
    return {
      cutId: this.ctx.cutId,
      view: this.ctx.view.name,
      plan: this.ctx.plan,
      rootRows: arr?.rootRows.size ?? 0,
      sideRows: arr?.sideEntries.size ?? 0,
      includeRows: arr?.includeEntries.size ?? 0,
      priority: this.priority,
      arrangementPriority: this.effectivePriority(),
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const shared = this.current;
    this.current = undefined;
    if (shared) this.ctx.registry.release(this, shared);
    this.pending = [];
  }
}

// ---------------------------------------------------------------------------
// Server factory
// ---------------------------------------------------------------------------

interface ServerInternals {
  snapshotTables(
    view?: ViewDef<any, any>,
    params?: Params,
    options?: { readonly session?: unknown },
  ): Record<string, ReadonlyArray<Record<string, unknown>>>;
  insertAsync(
    table: Table<any, "server", any> | string,
    row: Record<string, unknown>,
    options?: ServerMutationOptions,
  ): Promise<Record<string, unknown>>;
}

const serverInternals = new WeakMap<IvmServer, ServerInternals>();

export function serverTablesSnapshot(
  server: IvmServer,
  view?: ViewDef<any, any>,
  params?: Params,
  options?: { readonly session?: unknown },
): Record<string, ReadonlyArray<Record<string, unknown>>> {
  return serverInternals.get(server)?.snapshotTables(view, params, options) ?? {};
}

/**
 * Routes progressive form / HTTP inserts through the server's single serialized
 * async mutation pipeline (validation -> auth -> conflict check -> persist -> publish).
 */
export function serverInsertAsync(
  server: IvmServer,
  tableDef: Table<any, "server", any> | string,
  row: Record<string, unknown>,
  options?: ServerMutationOptions,
): Promise<Record<string, unknown>> {
  const internals = serverInternals.get(server);
  if (!internals) {
    return Promise.reject(new Error("Invalid IvmServer instance"));
  }
  return internals.insertAsync(tableDef, row, options);
}

export function createServer(config: ServerConfig): IvmServer {
  const { transport, views } = config;
  const tableDefs = Array.isArray(config.tables)
    ? config.tables
    : (config.tables as { readonly tableList: readonly Table<any, any, any>[] }).tableList;
  const tables = new Map<string, ManualCollection<any>>();
  const viewsByName = new Map<string, ViewDef<any, any>>();
  const actionsByName = new Map<string, ActionImpl<any, any>>();
  for (const view of views) viewsByName.set(view.name, view);
  for (const impl of config.actions ?? []) {
    if (impl && impl.def && typeof impl.def.name === "string") {
      actionsByName.set(impl.def.name, impl);
    }
  }
  const externalSubscriptions: Array<{
    readonly name: string;
    readonly collection: Collection<any, string>;
    readonly isApplyingInternal: () => boolean;
    readonly setUnsub: (unsub: () => void) => void;
  }> = [];

  for (const tableDef of tableDefs) {
    const meta = getTableMeta(tableDef);
    if (meta.kind !== "server") continue;
    if (tables.has(meta.name)) continue;
    const external = config.collections?.[meta.name] as Collection<any, string> | undefined;
    if (external) {
      if (
        (external as { status?: string }).status === "idle" &&
        typeof (external as { startSyncImmediate?: () => void }).startSyncImmediate === "function"
      ) {
        (external as { startSyncImmediate: () => void }).startSyncImmediate();
      }
      let applyingInternalDepth = 0;
      let externalUnsub: (() => void) | undefined;
      const adapter: ManualCollection<any> = {
        meta,
        collection: external,
        apply(changes) {
          if (changes.length === 0) return;
          applyingInternalDepth++;
          try {
            for (const change of changes) {
              if (change.type === "delete") {
                if (external.has(change.key)) external.delete(change.key);
              } else if (change.type === "insert") {
                external.insert(cleanRow(change.value) as any);
              } else if (change.type === "update") {
                if (external.has(change.key)) {
                  external.update(change.key, (draft: any) => {
                    const next = cleanRow(change.value) as Record<string, unknown>;
                    for (const k of Object.keys(draft)) {
                      if (!(k in next)) delete draft[k];
                    }
                    Object.assign(draft, next);
                  });
                } else {
                  external.insert(cleanRow(change.value) as any);
                }
              }
            }
          } finally {
            applyingInternalDepth--;
          }
        },
        cleanup() {
          const fn = externalUnsub;
          externalUnsub = undefined;
          fn?.();
        },
      };
      tables.set(meta.name, adapter);
      externalSubscriptions.push({
        name: meta.name,
        collection: external,
        isApplyingInternal: () => applyingInternalDepth > 0,
        setUnsub: (fn) => {
          externalUnsub = fn;
        },
      });
    } else {
      tables.set(
        meta.name,
        createManualCollection(meta, {
          id: `ivm:server:${meta.name}`,
          initialRows: config.initialData?.[meta.name] ?? [],
        }),
      );
    }
  }

  let lsn = 0n;
  // Watermarks are comparable only inside one server lifetime.
  const compositionAuthority = config.projectionReuse?.composition ? crypto.randomUUID() : undefined;
  let subscribeCount = 0;
  let frameCount = 0;
  let liveSeq = 0;
  let closed = false;
  const cuts = new Map<string, CutSession>();
  const session = config.session;
  const onEventHandler = config.onEvent;
  const emitEvent = (event: ServerDevEvent) => {
    if (!onEventHandler) return;
    try {
      onEventHandler(event);
    } catch {
      /* ignore observer errors */
    }
  };

  const atomicStore = ![...tables.values()].some(t => t.meta.atomic) ? undefined :
    config.persistence ? config.persistence.atomic : memoryAtomicStore((table, key) => {
    const row = tables.get(table)?.collection.get(key);
    return row && cleanRow(row);
  });
  const atomicAuthority = atomicStore &&
    !externalSubscriptions.some(t => tables.get(t.name)?.meta.atomic) &&
    (!config.scheduler?.advertisedCapabilities || config.scheduler.advertisedCapabilities.includes("atomicAddV1"))
    ? atomicStore.authority : undefined;
  const mixed = atomicAuthority && atomicStore?.supportsMixed &&
    (!config.scheduler?.advertisedCapabilities || config.scheduler.advertisedCapabilities.includes("atomicMixedV1"));
  const advertisedCapabilities: readonly string[] = [
    ...(config.scheduler?.advertisedCapabilities ?? [SCHEDULED_WINDOWS_CAPABILITY]).filter(c => c !== "atomicAddV1" && c !== "atomicMixedV1"),
    ...(mixed ? ["atomicMixedV1"] : []),
    ...(atomicAuthority ? ["atomicAddV1", "atomicReplayMs:300000", "atomicAuthority:" + atomicAuthority] : []),
  ];
  const supportsScheduledWindows = advertisedCapabilities.includes(SCHEDULED_WINDOWS_CAPABILITY);
  const maxBgGlobal =
    config.scheduler?.maxBackgroundQueries !== undefined &&
    config.scheduler.maxBackgroundQueries > 0
      ? Math.floor(config.scheduler.maxBackgroundQueries)
      : Number.POSITIVE_INFINITY;
  const maxBgPerClient =
    config.scheduler?.maxBackgroundQueriesPerClient !== undefined &&
    config.scheduler.maxBackgroundQueriesPerClient > 0
      ? Math.floor(config.scheduler.maxBackgroundQueriesPerClient)
      : Number.POSITIVE_INFINITY;
  const maxBgBytesPerSec =
    config.scheduler?.maxBackgroundBytesPerSecond !== undefined &&
    config.scheduler.maxBackgroundBytesPerSecond > 0
      ? config.scheduler.maxBackgroundBytesPerSecond
      : Number.POSITIVE_INFINITY;

  interface OutboundTarget {
    readonly scope?: ConnectionScope;
    readonly transport?: Transport;
    readonly connId?: string;
  }

  interface QueuedOutbound {
    readonly message: ServerMessage;
    readonly target?: OutboundTarget;
    readonly targetKey: string;
    readonly cutKey?: string;
    readonly bytes?: number;
    /** Drops still release permits, but cannot start dependent subscriptions. */
    readonly onSent?: (delivered?: boolean) => void;
  }

  const maxQueueSize = Math.max(1, config.maxQueueSize ?? 1000);
  const foregroundOutbound: QueuedOutbound[] = [];
  const backgroundOutbound: QueuedOutbound[] = [];
  const queuedCountByTarget = new Map<string, number>();
  let bgByteTokens = Number.isFinite(maxBgBytesPerSec)
    ? maxBgBytesPerSec
    : Number.POSITIVE_INFINITY;
  let lastBgTokenRefill = Date.now();
  let bgRefillTimer: ReturnType<typeof setTimeout> | undefined;
  let drainingOutbound = false;
  const attachedTransports = new Map<Transport, () => void>();
  const transportIds = new WeakMap<Transport, string>();
  let transportSeq = 0;

  interface QueuedBgTask {
    readonly cutKey: string;
    readonly ownerTransport?: Transport;
    readonly ownerConnId?: string;
    readonly clientKey: string;
    priority: Priority;
    cancelled: boolean;
    readonly run: (releasePermit: () => void, effectivePriority: Priority) => void;
  }
  const bgTaskQueue: QueuedBgTask[] = [];
  let inFlightBgGlobal = 0;
  const inFlightBgByClient = new Map<string, number>();
  interface PendingSubscribe {
    epoch: number;
    params: Params;
    priority: Priority;
    window: { requestId: number; limit: number } | undefined;
  }
  const pendingSubscribes = new Map<string, PendingSubscribe>();
  // Both endpoints can cancel until the parent frame is delivered. After
  // handoff the client owns the child just like any independent subscription.
  const bundleReservations = new Map<string, () => void>();
  let scopeSeq = 0;

  interface ConnectionScope {
    readonly generation: number;
    readonly key: string;
    readonly transport: Transport;
    readonly connId?: string;
    readonly finalizers: Map<string, () => void>;
    atomicKeys?: Set<string>;
    closed: boolean;
  }
  const connectionScopes = new Map<string, ConnectionScope>();

  const makeCutKey = (
    sourceTransport: Transport | undefined,
    ownerConnId: string | undefined,
    cutId: string,
  ): string => {
    const tid = sourceTransport ? (transportIds.get(sourceTransport) ?? "t") : "default";
    return ownerConnId !== undefined ? `${tid}\u0000${ownerConnId}\u0000${cutId}` : `${tid}\u0000${cutId}`;
  };

  const connectionScopeKey = (transport: Transport, connId?: string): string => {
    const tid = transportIds.get(transport) ?? "t";
    return connId !== undefined ? `${tid}\u0000${connId}` : `${tid}\u0000*`;
  };

  const clearBgRefillTimerIfIdle = () => {
    if (backgroundOutbound.length === 0 && bgRefillTimer !== undefined) {
      clearTimeout(bgRefillTimer);
      bgRefillTimer = undefined;
    }
  };

  const targetKeyOf = (target?: OutboundTarget): string => {
    if (!target?.transport) return "__broadcast__";
    const tid = transportIds.get(target.transport) ?? "t";
    return target.connId !== undefined ? `${tid}\u0000${target.connId}` : `${tid}\u0000*`;
  };

  const bumpTargetCount = (targetKey: string, delta: number) => {
    const next = (queuedCountByTarget.get(targetKey) ?? 0) + delta;
    if (next <= 0) queuedCountByTarget.delete(targetKey);
    else queuedCountByTarget.set(targetKey, next);
  };

  const refillBgTokens = () => {
    if (!Number.isFinite(maxBgBytesPerSec)) return;
    const now = Date.now();
    const elapsed = Math.max(0, now - lastBgTokenRefill);
    lastBgTokenRefill = now;
    const burst = maxBgBytesPerSec;
    bgByteTokens = Math.min(burst, bgByteTokens + (elapsed / 1000) * maxBgBytesPerSec);
  };

  const deliverMessage = (message: ServerMessage, target?: OutboundTarget) => {
    if (target?.transport) {
      if (!attachedTransports.has(target.transport)) return false;
      try {
        const routing = getTransportRouting(target.transport);
        if (routing) {
          routing.sendTo(target.connId, message);
        } else {
          target.transport.send(message);
        }
      } catch {
        return false;
      }
      return true;
    }
    for (const attached of [...attachedTransports.keys()]) {
      try {
        const routing = getTransportRouting(attached);
        if (routing) {
          routing.sendTo(undefined, message);
        } else {
          attached.send(message);
        }
      } catch {
        /* transport closed */
      }
    }
  };

  const scheduleOutboundDrain = () => {
    if (drainingOutbound || closed) return;
    drainingOutbound = true;
    queueMicrotask(drainOutbound);
  };

  const dropOutboundForOwner = (transport: Transport, connId?: string) => {
    const matches = (item: QueuedOutbound): boolean =>
      item.target?.transport === transport &&
      (connId === undefined || item.target?.connId === connId);
    for (let i = foregroundOutbound.length - 1; i >= 0; i--) {
      const item = foregroundOutbound[i]!;
      if (matches(item)) {
        foregroundOutbound.splice(i, 1);
        bumpTargetCount(item.targetKey, -1);
        item.onSent?.();
      }
    }
    for (let i = backgroundOutbound.length - 1; i >= 0; i--) {
      const item = backgroundOutbound[i]!;
      if (matches(item)) {
        backgroundOutbound.splice(i, 1);
        bumpTargetCount(item.targetKey, -1);
        item.onSent?.();
      }
    }
    clearBgRefillTimerIfIdle();
  };

  const dropOutboundForCut = (cutKey: string) => {
    for (let i = foregroundOutbound.length - 1; i >= 0; i--) {
      const item = foregroundOutbound[i]!;
      if (item.cutKey === cutKey) {
        foregroundOutbound.splice(i, 1);
        bumpTargetCount(item.targetKey, -1);
        item.onSent?.();
      }
    }
    for (let i = backgroundOutbound.length - 1; i >= 0; i--) {
      const item = backgroundOutbound[i]!;
      if (item.cutKey === cutKey) {
        backgroundOutbound.splice(i, 1);
        bumpTargetCount(item.targetKey, -1);
        item.onSent?.();
      }
    }
    clearBgRefillTimerIfIdle();
  };

  const dropOutboundForTargetKey = (tKey: string) => {
    for (let i = foregroundOutbound.length - 1; i >= 0; i--) {
      const item = foregroundOutbound[i]!;
      if (item.targetKey === tKey) {
        foregroundOutbound.splice(i, 1);
        bumpTargetCount(item.targetKey, -1);
        item.onSent?.();
      }
    }
    for (let i = backgroundOutbound.length - 1; i >= 0; i--) {
      const item = backgroundOutbound[i]!;
      if (item.targetKey === tKey) {
        backgroundOutbound.splice(i, 1);
        bumpTargetCount(item.targetKey, -1);
        item.onSent?.();
      }
    }
    clearBgRefillTimerIfIdle();
  };

  const drainOutbound = () => {
    drainingOutbound = false;
    while (!closed && (foregroundOutbound.length > 0 || backgroundOutbound.length > 0)) {
      // ALWAYS drain critical/foreground frames (@ack, @action, visible views) ahead of background work!
      if (foregroundOutbound.length > 0) {
        const item = foregroundOutbound.shift()!;
        bumpTargetCount(item.targetKey, -1);
        const delivered = deliverMessage(item.message, item.target);
        item.onSent?.(delivered);
        continue;
      }
      // Background outbound: honor server background byte budget
      if (Number.isFinite(maxBgBytesPerSec)) {
        refillBgTokens();
        if (bgByteTokens <= 0) {
          if (!bgRefillTimer) {
            const waitMs = Math.max(1, Math.ceil((-bgByteTokens / maxBgBytesPerSec) * 1000));
            bgRefillTimer = setTimeout(() => {
              bgRefillTimer = undefined;
              if (!closed) drainOutbound();
            }, waitMs);
            (bgRefillTimer as { unref?: () => void }).unref?.();
          }
          break;
        }
      }
      const bgItem = backgroundOutbound.shift()!;
      bumpTargetCount(bgItem.targetKey, -1);
      if (Number.isFinite(maxBgBytesPerSec)) {
        bgByteTokens -= bgItem.bytes ?? 0;
      }
      const delivered = deliverMessage(bgItem.message, bgItem.target);
      bgItem.onSent?.(delivered);
    }
  };

  const promoteOutboundFramesForCut = (cutId: string, target?: OutboundTarget) => {
    if (backgroundOutbound.length === 0) return;
    let moved = false;
    for (let i = 0; i < backgroundOutbound.length; i++) {
      const item = backgroundOutbound[i]!;
      if (
        item.message.type === "frame" &&
        item.message.frame.cutId === cutId &&
        (!target?.transport ||
          (item.target?.transport === target.transport &&
            item.target?.connId === target.connId))
      ) {
        backgroundOutbound.splice(i, 1);
        i--;
        foregroundOutbound.push({
          message: item.message,
          ...(item.target ? { target: item.target } : {}),
          targetKey: item.targetKey,
          ...(item.cutKey !== undefined ? { cutKey: item.cutKey } : {}),
          ...(item.onSent ? { onSent: item.onSent } : {}),
        });
        moved = true;
      }
    }
    if (moved) {
      clearBgRefillTimerIfIdle();
      scheduleOutboundDrain();
    }
  };

  const handleQueueOverflow = (target?: OutboundTarget) => {
    // Isolate overflow to ONLY the offending connection/transport — NEVER kill the shared server!
    let victimTarget: OutboundTarget | undefined;
    let victimKey = targetKeyOf(target);
    let maxCount = queuedCountByTarget.get(victimKey) ?? 0;
    for (const [k, count] of queuedCountByTarget) {
      if (count > maxCount) {
        maxCount = count;
        victimKey = k;
      }
    }
    for (const item of foregroundOutbound) {
      if (item.targetKey === victimKey && item.target?.transport) {
        victimTarget = item.target;
        break;
      }
    }
    if (!victimTarget?.transport) {
      for (const item of backgroundOutbound) {
        if (item.targetKey === victimKey && item.target?.transport) {
          victimTarget = item.target;
          break;
        }
      }
    }

    dropOutboundForTargetKey(victimKey);
    if (victimTarget?.transport) {
      const routing = getTransportRouting(victimTarget.transport);
      if (routing && victimTarget.connId !== undefined) {
        routing.closeConnection(victimTarget.connId);
      } else {
        attachedTransports.get(victimTarget.transport)?.();
      }
    }
    return victimKey;
  };

  let committing: { target: string; clientId: string; operationId: string; cuts: string[] } | undefined;
  const send = (
    message: ServerMessage,
    priority: Priority = "critical",
    onSent?: () => void,
    target?: OutboundTarget,
  ) => {
    if (closed || attachedTransports.size === 0) {
      onSent?.();
      return;
    }
    if (target?.scope?.closed || (target?.transport && !attachedTransports.has(target.transport))) {
      onSent?.();
      return;
    }
    if (committing && message.type === "frame" && message.frame.deltas.length &&
        !message.frame.cutId.startsWith("@") && targetKeyOf(target) === committing.target) {
      const { frame } = message;
      committing.cuts.push(frame.cutId);
      // Mark inclusion only on the originating connection. Acknowledgments and
      // data frames can travel at different priorities and arrive out of order.
      message = { type: "frame", frame: { ...frame, clientId: committing.clientId,
        atomicOperationId: committing.operationId } };
    }
    const isControl =
      message.type === "frame" &&
      (message.frame.cutId === "@ack" ||
        message.frame.cutId === "@action" ||
        message.frame.cutId === "@planFallback" ||
        message.frame.cutId === "@resync" ||
        message.frame.cutId.startsWith("@presence:"));
    const isFg = isControl || isForegroundPriority(priority);
    const tKey = targetKeyOf(target);
    const targetQueued = queuedCountByTarget.get(tKey) ?? 0;
    const totalQueued = foregroundOutbound.length + backgroundOutbound.length;
    if (targetQueued >= maxQueueSize || totalQueued >= maxQueueSize) {
      const victim = handleQueueOverflow(target);
      if (victim === tKey || closed || target?.scope?.closed ||
          foregroundOutbound.length + backgroundOutbound.length >= maxQueueSize) {
        onSent?.();
        return;
      }
    }
    frameCount++;
    if (onEventHandler && message.type === "frame") {
      emitEvent({
        type: "frame:send",
        cutId: message.frame.cutId,
        watermark: message.frame.watermark,
        deltaCount: message.frame.deltas.length,
      });
    }
    const cutKey =
      message.type === "frame" && !isControl
        ? makeCutKey(target?.transport, target?.connId, message.frame.cutId)
        : undefined;
    if (isFg) {
      if (message.type === "frame" && backgroundOutbound.length > 0) {
        promoteOutboundFramesForCut(message.frame.cutId, target);
      }
      foregroundOutbound.push({
        message,
        ...(target ? { target } : {}),
        targetKey: tKey,
        ...(cutKey !== undefined ? { cutKey } : {}),
        ...(onSent ? { onSent } : {}),
      });
      bumpTargetCount(tKey, 1);
    } else {
      const bytes = Number.isFinite(maxBgBytesPerSec)
        ? message.type === "frame"
          ? estimateFrameBytes(message.frame)
          : 128
        : 0;
      backgroundOutbound.push({
        message,
        ...(target ? { target } : {}),
        targetKey: tKey,
        ...(cutKey !== undefined ? { cutKey } : {}),
        bytes,
        ...(onSent ? { onSent } : {}),
      });
      bumpTargetCount(tKey, 1);
    }
    scheduleOutboundDrain();
  };

  const pumpBgTasks = () => {
    if (closed) return;
    while (bgTaskQueue.length > 0 && inFlightBgGlobal < maxBgGlobal) {
      let chosenIdx = -1;
      for (let i = 0; i < bgTaskQueue.length; i++) {
        const task = bgTaskQueue[i]!;
        if (task.cancelled) {
          bgTaskQueue.splice(i, 1);
          i--;
          continue;
        }
        const clientActive = inFlightBgByClient.get(task.clientKey) ?? 0;
        if (clientActive < maxBgPerClient) {
          if (
            chosenIdx < 0 ||
            priorityRank(task.priority) > priorityRank(bgTaskQueue[chosenIdx]!.priority)
          ) {
            chosenIdx = i;
          }
        }
      }
      if (chosenIdx < 0) break;
      const [task] = bgTaskQueue.splice(chosenIdx, 1);
      if (!task || task.cancelled) continue;
      inFlightBgGlobal += 1;
      inFlightBgByClient.set(task.clientKey, (inFlightBgByClient.get(task.clientKey) ?? 0) + 1);
      let released = false;
      const releasePermit = () => {
        if (released) return;
        released = true;
        inFlightBgGlobal = Math.max(0, inFlightBgGlobal - 1);
        const cur = (inFlightBgByClient.get(task.clientKey) ?? 1) - 1;
        if (cur <= 0) inFlightBgByClient.delete(task.clientKey);
        else inFlightBgByClient.set(task.clientKey, cur);
        if (!closed) queueMicrotask(pumpBgTasks);
      };
      try {
        task.run(releasePermit, task.priority);
      } catch (error) {
        releasePermit();
        throw error;
      }
    }
  };

  const scheduleOrRunCutTask = (
    cutKey: string,
    ownerTransport: Transport | undefined,
    ownerConnId: string | undefined,
    clientKey: string,
    priority: Priority,
    run: (releasePermit: () => void, effectivePriority: Priority) => void,
  ) => {
    if (isForegroundPriority(priority) || (!Number.isFinite(maxBgGlobal) && !Number.isFinite(maxBgPerClient))) {
      run(() => {}, priority);
      return;
    }
    bgTaskQueue.push({
      cutKey,
      ...(ownerTransport !== undefined ? { ownerTransport } : {}),
      ...(ownerConnId !== undefined ? { ownerConnId } : {}),
      clientKey,
      priority,
      cancelled: false,
      run,
    });
    pumpBgTasks();
  };

  const promoteQueuedTasksForCut = (cutKey: string, promotedPriority: Priority) => {
    const promoted: QueuedBgTask[] = [];
    for (let i = bgTaskQueue.length - 1; i >= 0; i--) {
      if (bgTaskQueue[i]!.cutKey === cutKey) {
        const [task] = bgTaskQueue.splice(i, 1);
        if (task && !task.cancelled) promoted.unshift(task);
      }
    }
    for (const task of promoted) {
      task.priority = promotedPriority;
      task.run(() => {}, promotedPriority);
    }
  };

  const reprioritizeQueuedTasksForCut = (cutKey: string, nextPriority: Priority) => {
    for (const task of bgTaskQueue) {
      if (task.cutKey === cutKey && !task.cancelled) {
        task.priority = nextPriority;
      }
    }
  };

  const cancelQueuedTasksForCut = (cutKey: string) => {
    for (let i = bgTaskQueue.length - 1; i >= 0; i--) {
      if (bgTaskQueue[i]!.cutKey === cutKey) {
        bgTaskQueue[i]!.cancelled = true;
        bgTaskQueue.splice(i, 1);
      }
    }
  };

  const cancelQueuedTasksForOwner = (transport: Transport, connId?: string) => {
    for (let i = bgTaskQueue.length - 1; i >= 0; i--) {
      const task = bgTaskQueue[i]!;
      if (
        task.ownerTransport === transport &&
        (connId === undefined || task.ownerConnId === connId)
      ) {
        task.cancelled = true;
        bgTaskQueue.splice(i, 1);
        if (!cuts.has(task.cutKey)) pendingSubscribes.delete(task.cutKey);
      }
    }
  };

  const flushAll = () => {
    for (const cut of cuts.values()) cut.flush();
  };

  const isRowVisible = (
    tableName: string,
    meta: TableMeta<any, any>,
    row: AnyRow,
    effectiveSession: unknown = session,
  ): boolean => {
    if (meta.scope) {
      const pred = meta.scope({ session: effectiveSession });
      if (pred && !pred(row)) return false;
    }
    if (config.scope) {
      const pred = config.scope({ table: tableName, session: effectiveSession });
      if (pred && !pred(row)) return false;
    }
    return true;
  };

  const makeAuthError = (table: string, key: string) =>
    new IvmAuthError({
      message: `Unauthorized ${table} mutation for key ${key}`,
      table,
      key,
    });

  const makeValidationError = (
    table: string,
    key: string,
    message: string,
    issues?: readonly ValidationIssue[],
  ) =>
    new IvmValidationError({
      message: `Validation failed for table ${table}: ${message}`,
      table,
      key,
      ...(issues && issues.length > 0 ? { issues } : {}),
    });

  const authorizeCtx = (
    meta: TableMeta<any, any>,
    op: "insert" | "update" | "delete",
    key: string,
    row: unknown,
    effectiveSession: unknown = session,
  ) => ({
    op,
    key,
    ...(row !== undefined ? { row } : {}),
    session: effectiveSession,
  });

  const checkAuthorize = async (
    tableName: string,
    meta: TableMeta<any, any>,
    op: "insert" | "update" | "delete",
    key: string,
    row: unknown,
    effectiveSession: unknown = session,
  ): Promise<boolean> => {
    if (meta.authorize) {
      const allowed = await meta.authorize(authorizeCtx(meta, op, key, row, effectiveSession) as any);
      if (!allowed) return false;
    }
    if (config.authorize) {
      const allowed = await config.authorize({
        op,
        table: tableName,
        key,
        row,
        session: effectiveSession,
      });
      if (!allowed) return false;
    }
    return true;
  };

  const checkAuthorizeSync = (
    tableName: string,
    meta: TableMeta<any, any>,
    op: "insert" | "update" | "delete",
    key: string,
    row: unknown,
    effectiveSession: unknown = session,
  ): boolean => {
    if (meta.authorize) {
      const result = meta.authorize(authorizeCtx(meta, op, key, row, effectiveSession) as any) as
        | boolean
        | Promise<boolean>;
      if (result && typeof (result as Promise<boolean>).then === "function") {
        throw new Error("Asynchronous authorize handlers are only supported for client mutations");
      }
      if (!result) return false;
    }
    if (config.authorize) {
      const result = config.authorize({
        op,
        table: tableName,
        key,
        row,
        session: effectiveSession,
      });
      if (result && typeof (result as Promise<boolean>).then === "function") {
        throw new Error("Asynchronous authorize handlers are only supported for client mutations");
      }
      if (!result) return false;
    }
    return true;
  };

  const validateRow = (
    tableName: string,
    meta: TableMeta<any, any>,
    key: string,
    row: AnyRow,
  ): AnyRow => {
    let working: AnyRow = row;
    if (meta.schema) {
      const standard = (meta.schema as any)["~standard"];
      if (!standard) throw makeValidationError(tableName, key, "Invalid Standard Schema");
      let result: any;
      try {
        result = standard.validate(working);
      } catch (error) {
        throw makeValidationError(
          tableName,
          key,
          error instanceof Error ? error.message : String(error),
        );
      }
      if (result && typeof result.then === "function") {
        throw makeValidationError(
          tableName,
          key,
          "Asynchronous Standard Schema validation is not supported by synchronous writes",
        );
      }
      if (result && "issues" in result && result.issues) {
        const rawIssues = Array.isArray(result.issues) ? result.issues : [result.issues];
        const structured: ValidationIssue[] = rawIssues.map((issue: any) => {
          const msg =
            issue && typeof issue.message === "string" ? issue.message : String(issue);
          const pathArr = Array.isArray(issue?.path) ? issue.path : undefined;
          const path = pathArr
            ?.map((seg: any) => (seg && typeof seg === "object" && "key" in seg ? String(seg.key) : String(seg)))
            .filter(Boolean)
            .join(".");
          return path ? { path, message: msg } : { message: msg };
        });
        const message = structured.map((i) => i.message).join("; ");
        throw makeValidationError(
          tableName,
          key,
          message || `Invalid row for table ${tableName}`,
          structured,
        );
      }
      if (result && result.value && typeof result.value === "object") {
        working = result.value as AnyRow;
      }
    }
    if (meta.validate) {
      let ok: ReturnType<NonNullable<TableMeta["validate"]>>;
      try {
        ok = meta.validate(working);
      } catch (error) {
        throw makeValidationError(
          tableName,
          key,
          error instanceof Error ? error.message : String(error),
        );
      }
      if (ok === false) {
        throw makeValidationError(tableName, key, `Rejected row for table ${tableName}`);
      }
      if (typeof ok === "string" && ok.trim().length > 0) {
        throw makeValidationError(tableName, key, ok, [{ message: ok }]);
      }
      if (Array.isArray(ok) && ok.length > 0) {
        const structured: ValidationIssue[] = ok.map((i) =>
          typeof i === "string"
            ? { message: i }
            : i.path
              ? { path: String(i.path), message: String(i.message) }
              : { message: String(i.message) },
        );
        throw makeValidationError(
          tableName,
          key,
          structured.map((i) => i.message).join("; "),
          structured,
        );
      }
    }
    return working;
  };

  const safeKeyOf = (meta: TableMeta<any, any>, row: AnyRow): string => {
    try {
      return String(meta.getKey(row));
    } catch {
      return String(row?.id ?? "");
    }
  };

  const MAX_ACK_CACHE = 512;
  const recentAcks = new Map<string, DeltaFrame>();
  // Keep causal metadata separate from the receipt. Cut IDs belong only to
  // this connection. A retry must still pass receipt and authorization checks.
  const atomicInclusions = new Map<string, { until: number; cuts: readonly string[]; owner?: Set<string> }>();
  function forgetInclusion(id: string) {
    atomicInclusions.get(id)?.owner?.delete(id);
    atomicInclusions.delete(id);
  }
  let inclusionOverflowUntil = 0;

  interface MutationWork {
    readonly run: () => Promise<unknown>;
    readonly done: Deferred.Deferred<unknown, unknown>;
  }

  let mutationQueue: Queue.Queue<MutationWork> | undefined;
  let mutationWorker: Fiber.Fiber<never, unknown> | undefined;

  const ensureMutationWorker = (): Queue.Queue<MutationWork> => {
    if (!mutationQueue) {
      const q = Effect.runSync(Queue.unbounded<MutationWork>());
      mutationQueue = q;
      mutationWorker = Effect.runFork(
        Effect.forever(
          Effect.gen(function* () {
            const work = yield* Queue.take(q);
            yield* Effect.onInterrupt(
              Effect.gen(function* () {
                const exit = yield* Effect.exit(
                  Effect.tryPromise({
                    try: work.run,
                    catch: (error) => error,
                  }),
                );
                if (Exit.isSuccess(exit)) {
                  yield* Deferred.succeed(work.done, exit.value);
                } else {
                  yield* Deferred.failCause(work.done, exit.cause);
                }
              }),
              () => Deferred.fail(work.done, new Error("Server is closed")),
            );
          }),
        ),
      );
    }
    return mutationQueue;
  };

  const shutdownMutationWorker = () => {
    const q = mutationQueue;
    mutationQueue = undefined;
    const fiber = mutationWorker;
    mutationWorker = undefined;
    if (q) {
      const remaining = Effect.runSync(Queue.clear(q));
      Effect.runSync(Queue.shutdown(q));
      const closedErr = new Error("Server is closed");
      for (const item of remaining) {
        Effect.runSync(Deferred.fail(item.done, closedErr));
      }
    }
    if (fiber) {
      fiber.interruptUnsafe();
    }
  };

  const ackCacheKey = (clientSeq: number, clientId?: string, target?: OutboundTarget): string =>
    `${target?.scope?.generation ?? 0}:${targetKeyOf(target)}:${clientId ?? ""}:${clientSeq}`;

  const enqueueMutation = (fn: () => Promise<void>): void => {
    if (closed) return;
    const q = ensureMutationWorker();
    const done = Deferred.makeUnsafe<unknown, unknown>();
    Queue.offerUnsafe(q, {
      run: async () => {
        if (closed) return;
        await fn();
      },
      done,
    });
  };

  const enqueueMutationWithResult = <T>(fn: () => Promise<T>): Promise<T> => {
    if (closed) return Promise.reject(new Error("Server is closed"));
    const q = ensureMutationWorker();
    const done = Deferred.makeUnsafe<unknown, unknown>();
    if (!Queue.offerUnsafe(q, { run: fn, done })) {
      return Promise.reject(new Error("Server is closed"));
    }
    return Effect.runPromise(Deferred.await(done)) as Promise<T>;
  };

  const rememberAck = (cacheKey: string, frame: DeltaFrame) => {
    if (recentAcks.size >= MAX_ACK_CACHE) {
      const oldest = recentAcks.keys().next().value;
      if (oldest !== undefined) recentAcks.delete(oldest);
    }
    recentAcks.set(cacheKey, frame);
  };

  const sanitizeParams = (raw: unknown): Params => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Record<string, readonly unknown[]> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
      if (Array.isArray(value)) out[key] = value;
    }
    return out;
  };

  const sendAck = (
    clientSeq: number,
    tableName: string,
    key: string,
    ok: boolean,
    value: unknown,
    clientId?: string,
    target?: OutboundTarget,
  ) => {
    const frame: DeltaFrame = {
      cutId: "@ack",
      watermark: lsn,
      ...(clientId !== undefined ? { clientId } : {}),
      deltas: [
        {
          path: [tableName, key],
          value: ok ? success(value, false) : failure(value),
          weight: ok ? 1 : -1,
          clock: clock(lsn, 0),
          ackClientSeq: clientSeq,
        },
      ],
    };
    if (target?.scope?.closed) return;
    rememberAck(ackCacheKey(clientSeq, clientId, target), frame);
    send({ type: "frame", frame }, "critical", undefined, target);
  };

  const sendActionResult = (
    clientSeq: number,
    actionName: string,
    ok: boolean,
    value: unknown,
    clientId?: string,
    target?: OutboundTarget,
  ) => {
    const frame: DeltaFrame = {
      cutId: "@action",
      watermark: lsn,
      ...(clientId !== undefined ? { clientId } : {}),
      deltas: [
        {
          path: [actionName],
          value: ok ? success(value, false) : failure(value),
          weight: 1,
          clock: clock(lsn, 0),
          ackClientSeq: clientSeq,
        },
      ],
    };
    if (target?.scope?.closed) return;
    rememberAck(ackCacheKey(clientSeq, clientId, target), frame);
    send({ type: "frame", frame }, "critical", undefined, target);
  };

  const lastRowWriter = new Map<string, { readonly clientId: string; readonly clientSeq: number }>();

  const checkVersionConflict = (
    tableName: string,
    meta: TableMeta<any, any>,
    key: string,
    existing: AnyRow,
    baseVersion: string | number | undefined,
    clientId?: string,
    baseClientSeq?: number,
    effectiveSession: unknown = session,
  ): void => {
    const versionCol = meta.versionColumn;
    if (!versionCol || baseVersion === undefined) return;
    const actualVersion = existing[versionCol];
    const writerMatches =
      baseClientSeq === undefined ||
      (clientId !== undefined &&
        lastRowWriter.get(`${tableName}:${key}`)?.clientId === clientId &&
        lastRowWriter.get(`${tableName}:${key}`)?.clientSeq === baseClientSeq);
    if (actualVersion === baseVersion && writerMatches) return;
    const visible = isRowVisible(tableName, meta, existing, effectiveSession);
    throw new IvmConflictError({
      message: `Conflict on ${tableName}:${key} (expected version ${String(baseVersion)}, found ${String(actualVersion)})`,
      table: tableName,
      key,
      ...(typeof baseVersion === "string" || typeof baseVersion === "number"
        ? { expectedVersion: baseVersion }
        : {}),
      ...(typeof actualVersion === "string" || typeof actualVersion === "number"
        ? { actualVersion }
        : {}),
      ...(visible
        ? { currentRow: pickWireRow(undefined, tableName, cleanRow(existing), getPrivateColumns(tableName)) }
        : {}),
    });
  };

  const applyAuthorizedMutation = (
    tableName: string,
    table: ManualCollection<any>,
    op: "insert" | "update" | "delete",
    keyInput: string,
    rowInput: unknown,
    authorizedKey?: string,
  ): { key: string; row?: AnyRow } => {
    const meta = table.meta;
    if (op === "insert") {
      if (!rowInput || typeof rowInput !== "object" || Array.isArray(rowInput)) {
        throw makeValidationError(tableName, keyInput, "insert requires a row object");
      }
      const incoming = cleanRow(rowInput as AnyRow);
      if (meta.versionColumn && incoming[meta.versionColumn] === undefined) {
        incoming[meta.versionColumn] = 1;
      }
      const validated = validateRow(
        tableName,
        meta,
        safeKeyOf(meta, incoming),
        incoming,
      );
      const key = String(meta.getKey(validated));
      if (key === "" || key === "undefined" || key === "null") {
        throw makeValidationError(tableName, key, `Missing or invalid primary key for table ${tableName}`);
      }
      if (authorizedKey !== undefined && key !== authorizedKey) {
        throw makeValidationError(
          tableName,
          key,
          `Validated key "${key}" does not match authorized key "${authorizedKey}"`,
        );
      }
      if (table.collection.has(key)) {
        throw new IvmConflictError({
          message: `Duplicate key ${key} in table ${tableName}`,
          table: tableName,
          key,
        });
      }
      const clean = cleanRow(validated);
      protectAtomic(meta, key, clean);
      if (meta.versionColumn && clean[meta.versionColumn] === undefined) {
        clean[meta.versionColumn] = 1;
      }
      table.apply([{ type: "insert", key, value: clean }]);
      return { key, row: clean };
    }
    if (op === "update") {
      if (!rowInput || typeof rowInput !== "object" || Array.isArray(rowInput)) {
        throw makeValidationError(tableName, keyInput, "update requires a row object");
      }
      const incoming = cleanRow(rowInput as AnyRow);
      const validated = validateRow(tableName, meta, keyInput, incoming);
      const validatedKey = String(meta.getKey(validated));
      if (validatedKey !== keyInput) {
        throw makeValidationError(
          tableName,
          keyInput,
          `Update row key "${validatedKey}" does not match target key "${keyInput}"`,
        );
      }
      const existingRaw = table.collection.get(keyInput);
      if (!existingRaw) {
        throw new IvmNotFoundError({
          message: `Missing row ${keyInput} in table ${tableName}`,
          table: tableName,
          key: keyInput,
        });
      }
      const existing = cleanRow(existingRaw as AnyRow);
      const clean = cleanRow(validated);
      protectAtomic(meta, keyInput, clean, existing);
      if (meta.versionColumn && typeof existing[meta.versionColumn] === "number") {
        clean[meta.versionColumn] = Number(existing[meta.versionColumn]) + 1;
      }
      table.apply([{ type: "update", key: keyInput, value: clean }]);
      return { key: keyInput, row: clean };
    }
    if (op === "delete") {
      if (!table.collection.has(keyInput)) {
        throw new IvmNotFoundError({
          message: `Missing row ${keyInput} in table ${tableName}`,
          table: tableName,
          key: keyInput,
        });
      }
      table.apply([{ type: "delete", key: keyInput }]);
      return { key: keyInput };
    }
    throw makeValidationError(tableName, keyInput, `Unsupported op "${String(op)}"`);
  };

  const nodeId = config.nodeId ?? `node-${Math.random().toString(36).slice(2, 8)}`;
  const subsetLoader = config.loadSubset ?? config.persistence?.loadSubset;
  const subsetIdleTtlMs = config.subsetIdleTtlMs ?? 0;
  const lazyLoadedKeys = new Map<string, Set<string>>();
  const loadedSubsets = new Set<string>();
  let subsetEvictTimer: ReturnType<typeof setTimeout> | undefined;

  const cancelSubsetEviction = () => {
    if (subsetEvictTimer !== undefined) {
      clearTimeout(subsetEvictTimer);
      subsetEvictTimer = undefined;
    }
  };

  const scheduleSubsetEviction = () => {
    if (subsetIdleTtlMs <= 0 || cuts.size > 0 || lazyLoadedKeys.size === 0) return;
    cancelSubsetEviction();
    subsetEvictTimer = setTimeout(() => {
      subsetEvictTimer = undefined;
      if (closed || cuts.size > 0) return;
      for (const [tblName, keys] of lazyLoadedKeys) {
        const tbl = tables.get(tblName);
        if (!tbl) continue;
        const deletes: CollectionChange<AnyRow>[] = [];
        for (const k of keys) {
          if (tbl.collection.has(k)) deletes.push({ type: "delete", key: k });
        }
        if (deletes.length > 0) tbl.apply(deletes);
      }
      lazyLoadedKeys.clear();
      loadedSubsets.clear();
    }, subsetIdleTtlMs);
    (subsetEvictTimer as { unref?: () => void }).unref?.();
  };

  const ensureSubsetLoaded = (plan: CutPlan, params: Params) => {
    if (!subsetLoader) return;
    cancelSubsetEviction();
    const targetTables = [
      { table: plan.root, limit: plan.server.limit?.count },
      ...plan.server.joins.filter((j) => j.kind === "server").map((j) => ({ table: j.table, limit: undefined })),
      ...plan.server.includes.filter((i) => i.kind === "server").map((i) => ({ table: i.table, limit: undefined })),
    ];
    for (const target of targetTables) {
      const subsetKey = `${target.table}:${JSON.stringify(params)}:${target.limit ?? ""}`;
      if (loadedSubsets.has(subsetKey)) continue;
      loadedSubsets.add(subsetKey);
      const tbl = tables.get(target.table);
      if (!tbl) continue;
      void Promise.resolve(subsetLoader({ table: target.table, params, ...(target.limit !== undefined ? { limit: target.limit } : {}) }))
        .then((rows) => {
          if (closed || !Array.isArray(rows) || rows.length === 0) return;
          const changes: CollectionChange<AnyRow>[] = [];
          let tracked = lazyLoadedKeys.get(target.table);
          if (!tracked) lazyLoadedKeys.set(target.table, (tracked = new Set()));
          for (const raw of rows) {
            const clean = cleanRow(raw as AnyRow);
            const k = safeKeyOf(tbl.meta, clean);
            if (!k) continue;
            if (!tbl.collection.has(k)) {
              tracked.add(k);
              changes.push({ type: "insert", key: k, value: clean });
            }
          }
          if (changes.length > 0) {
            tbl.apply(changes);
            recordAndBroadcast();
          }
        })
        .catch(() => {
          loadedSubsets.delete(subsetKey);
        });
    }
  };

  // Multi-node pub/sub fan-out
  const publishPubSub = (ops: readonly PubSubMutationOp[]) => {
    if (!config.pubsub || ops.length === 0) return;
    void Promise.resolve(config.pubsub.publish({ nodeId, ops })).catch(() => {});
  };

  const unsubPubSub = config.pubsub?.subscribe((event) => {
    if (closed || !event || event.nodeId === nodeId || !Array.isArray(event.ops)) return;
    enqueueMutation(async () => {
      if (closed) return;
      let changed = false;
      for (const item of event.ops) {
        const tbl = tables.get(item.table);
        if (!tbl) continue;
        if (item.op === "delete") {
          if (tbl.collection.has(item.key)) {
            tbl.apply([{ type: "delete", key: item.key }]);
            changed = true;
          }
        } else if (item.row) {
          const clean = cleanRow(item.row as AnyRow);
          if (tbl.collection.has(item.key)) {
            tbl.apply([{ type: "update", key: item.key, value: clean }]);
          } else {
            tbl.apply([{ type: "insert", key: item.key, value: clean }]);
          }
          changed = true;
        }
      }
      if (changed) recordAndBroadcast();
    });
  });

  // Ephemeral presence rooms (never touches SQL or bumps LSN!)
  const presenceRooms = new Map<string, Map<string, Record<string, unknown>>>();
  const presenceOwners = new Map<string, Set<string>>();
  const peerOwners = new Map<string, string>();

  const removePresencePeer = (roomName: string, peerId: string) => {
    const room = presenceRooms.get(roomName);
    if (!room) return;
    const prev = room.get(peerId);
    if (prev === undefined) return;
    room.delete(peerId);
    if (room.size === 0) presenceRooms.delete(roomName);
    send({
      type: "frame",
      frame: {
        cutId: `@presence:${roomName}`,
        watermark: lsn,
        protocolVersion: PROTOCOL_VERSION,
        deltas: [
          {
            path: [peerId],
            value: success(prev),
            weight: -1,
            clock: clock(lsn, 0),
          },
        ],
      },
    });
  };

  const handlePresence = (
    msg: Extract<ClientMessage, { type: "presence" }>,
    ownerKey?: string,
  ) => {
    if (typeof msg.room !== "string" || typeof msg.peerId !== "string") return;
    const entryId = `${msg.room}\u0000${msg.peerId}`;
    if (ownerKey) {
      const prevOwner = peerOwners.get(entryId);
      if (msg.op === "leave") {
        if (prevOwner !== ownerKey) return;
        peerOwners.delete(entryId);
      } else {
        if (prevOwner && prevOwner !== ownerKey) presenceOwners.get(prevOwner)?.delete(entryId);
        peerOwners.set(entryId, ownerKey);
      }
    }
    let room = presenceRooms.get(msg.room);
    if (!room) presenceRooms.set(msg.room, (room = new Map()));
    const deltas: Delta[] = [];
    if (msg.op === "leave") {
      if (ownerKey) {
        const owned = presenceOwners.get(ownerKey);
        owned?.delete(entryId);
        if (owned && owned.size === 0) presenceOwners.delete(ownerKey);
      }
      const prev = room.get(msg.peerId);
      if (prev !== undefined) {
        room.delete(msg.peerId);
        deltas.push({
          path: [msg.peerId],
          value: success(prev),
          weight: -1,
          clock: clock(lsn, 0),
        });
      }
      if (room.size === 0) presenceRooms.delete(msg.room);
    } else {
      if (ownerKey) {
        let owned = presenceOwners.get(ownerKey);
        if (!owned) presenceOwners.set(ownerKey, (owned = new Set()));
        owned.add(entryId);
      }
      const nextData = cleanRow((msg.data ?? {}) as AnyRow);
      room.set(msg.peerId, nextData);
      // On join, send full room snapshot so the joining peer sees all existing peers too
      if (msg.op === "join") {
        for (const [pid, pdata] of room) {
          deltas.push({
            path: [pid],
            value: success(pdata),
            weight: 1,
            clock: clock(lsn, 0),
          });
        }
      } else {
        deltas.push({
          path: [msg.peerId],
          value: success(nextData),
          weight: 1,
          clock: clock(lsn, 0),
        });
      }
    }
    if (deltas.length > 0) {
      send({
        type: "frame",
        frame: {
          cutId: `@presence:${msg.room}`,
          watermark: lsn,
          protocolVersion: PROTOCOL_VERSION,
          deltas,
        },
      });
    }
  };

  const recordAndBroadcast = () => {
    lsn += 1n;
    flushAll();
  };

  let externalFlushScheduled = false;
  const scheduleExternalBroadcast = () => {
    if (closed || externalFlushScheduled) return;
    externalFlushScheduled = true;
    queueMicrotask(() => {
      externalFlushScheduled = false;
      if (!closed) recordAndBroadcast();
    });
  };

  for (const ext of externalSubscriptions) {
    const sub = ext.collection.subscribeChanges((changes: readonly unknown[]) => {
      if (closed || ext.isApplyingInternal() || changes.length === 0) return;
      for (const ch of changes as Array<{ key?: unknown }>) {
        if (ch?.key !== undefined) lastRowWriter.delete(`${ext.name}:${String(ch.key)}`);
      }
      scheduleExternalBroadcast();
    });
    ext.setUnsub(() => unsubscribeOf(sub));
  }

  const resolveTable = (tableOrName: Table<any, any, any> | string) => {
    const tableName = tableNameOf(tableOrName);
    return { tableName, table: tables.get(tableName) };
  };

  const resolveAuthRow = (
    table: ManualCollection<any>,
    op: "insert" | "update" | "delete",
    keyInput: string,
    rowInput: unknown,
  ): unknown => {
    if (rowInput !== undefined) return rowInput;
    if (op === "delete" && keyInput) {
      const existing = table.collection.get(keyInput);
      return existing ? cleanRow(existing as AnyRow) : undefined;
    }
    return undefined;
  };

  const performMutation = async (
    tableName: string,
    table: ManualCollection<any>,
    op: "insert" | "update" | "delete",
    keyInput: string,
    rowInput: unknown,
    clientSeq?: number,
    clientId?: string,
    baseVersion?: string | number,
    baseClientSeq?: number,
    target?: OutboundTarget,
    effectiveSession: unknown = session,
  ): Promise<{ key: string; row?: AnyRow }> => {
    if (op !== "insert" && op !== "update" && op !== "delete") {
      throw makeValidationError(tableName, keyInput, `Unsupported op "${String(op)}"`);
    }
    const meta = table.meta;
    const authRow = resolveAuthRow(table, op, keyInput, rowInput);
    const authKey =
      op === "insert" && rowInput && typeof rowInput === "object"
        ? safeKeyOf(meta, rowInput as AnyRow)
        : keyInput;
    const allowed = await checkAuthorize(tableName, meta, op, authKey, authRow, effectiveSession);
    if (closed) return { key: keyInput };
    if (!allowed) {
      throw makeAuthError(tableName, authKey);
    }

    // Validate & check key/existence constraints BEFORE calling async persistence so
    // uncommitted rows are NEVER visible to `dehydrateCut` or new cuts mid-IO (PersistVisibilityFixed.tla).
    let stagedKey = keyInput;
    let stagedRow: AnyRow | undefined;
    if (op === "insert") {
      if (!rowInput || typeof rowInput !== "object" || Array.isArray(rowInput)) {
        throw makeValidationError(tableName, keyInput, "insert requires a row object");
      }
      const incoming = cleanRow(rowInput as AnyRow);
      if (meta.versionColumn && incoming[meta.versionColumn] === undefined) {
        incoming[meta.versionColumn] = 1;
      }
      const validated = validateRow(tableName, meta, safeKeyOf(meta, incoming), incoming);
      stagedKey = String(meta.getKey(validated));
      protectAtomic(meta, stagedKey, validated);
      if (stagedKey === "" || stagedKey === "undefined" || stagedKey === "null") {
        throw makeValidationError(tableName, stagedKey, `Missing or invalid primary key for table ${tableName}`);
      }
      if (stagedKey !== authKey) {
        throw makeValidationError(
          tableName,
          stagedKey,
          `Validated key "${stagedKey}" does not match authorized key "${authKey}"`,
        );
      }
      if (table.collection.has(stagedKey)) {
        throw new IvmConflictError({
          message: `Duplicate key ${stagedKey} in table ${tableName}`,
          table: tableName,
          key: stagedKey,
        });
      }
      stagedRow = cleanRow(validated);
      if (meta.versionColumn && stagedRow[meta.versionColumn] === undefined) {
        stagedRow[meta.versionColumn] = 1;
      }
    } else if (op === "update") {
      if (!rowInput || typeof rowInput !== "object" || Array.isArray(rowInput)) {
        throw makeValidationError(tableName, keyInput, "update requires a row object");
      }
      const incoming = cleanRow(rowInput as AnyRow);
      const validated = validateRow(tableName, meta, keyInput, incoming);
      const validatedKey = String(meta.getKey(validated));
      if (validatedKey !== keyInput) {
        throw makeValidationError(
          tableName,
          keyInput,
          `Update row key "${validatedKey}" does not match target key "${keyInput}"`,
        );
      }
      const existingRaw = table.collection.get(keyInput);
      if (!existingRaw) {
        throw new IvmNotFoundError({
          message: `Missing row ${keyInput} in table ${tableName}`,
          table: tableName,
          key: keyInput,
        });
      }
      const existing = cleanRow(existingRaw as AnyRow);
      protectAtomic(meta, keyInput, validated, existing);
      checkVersionConflict(
        tableName,
        meta,
        keyInput,
        existing,
        baseVersion,
        clientId,
        baseClientSeq,
        effectiveSession,
      );
      stagedRow = cleanRow(validated);
      if (meta.versionColumn && typeof existing[meta.versionColumn] === "number") {
        stagedRow[meta.versionColumn] = Number(existing[meta.versionColumn]) + 1;
      }
    } else if (op === "delete") {
      const existingRaw = table.collection.get(keyInput);
      if (!existingRaw) {
        throw new IvmNotFoundError({
          message: `Missing row ${keyInput} in table ${tableName}`,
          table: tableName,
          key: keyInput,
        });
      }
      const existing = cleanRow(existingRaw as AnyRow);
      checkVersionConflict(
        tableName,
        meta,
        keyInput,
        existing,
        baseVersion,
        clientId,
        baseClientSeq,
        effectiveSession,
      );
    } else {
      throw makeValidationError(tableName, keyInput, `Unsupported op "${String(op)}"`);
    }

    if (config.persistence) {
      const persisted = await config.persistence.persist([
        {
          table: tableName,
          op,
          key: stagedKey,
          ...(stagedRow !== undefined ? { row: stagedRow } : {}),
        },
      ]);
      if (closed) return { key: stagedKey };
      const canonical = persisted?.[`${tableName}:${stagedKey}`];
      if (canonical && op !== "delete") {
        stagedRow = cleanRow({ ...stagedRow, ...canonical } as AnyRow);
      }
    }

    if (op === "insert") {
      table.apply([{ type: "insert", key: stagedKey, value: stagedRow! }]);
    } else if (op === "update") {
      table.apply([{ type: "update", key: stagedKey, value: stagedRow! }]);
    } else if (op === "delete") {
      table.apply([{ type: "delete", key: stagedKey }]);
    } else {
      throw makeValidationError(tableName, keyInput, `Unsupported op "${String(op)}"`);
    }
    if (op !== "delete" && clientId !== undefined && clientSeq !== undefined) {
      lastRowWriter.set(`${tableName}:${stagedKey}`, { clientId, clientSeq });
    } else {
      lastRowWriter.delete(`${tableName}:${stagedKey}`);
    }
    const result: { key: string; row?: AnyRow } =
      stagedRow !== undefined ? { key: stagedKey, row: stagedRow } : { key: stagedKey };
    recordAndBroadcast();
    publishPubSub([
      { table: tableName, op, key: result.key, ...(result.row !== undefined ? { row: result.row } : {}) },
    ]);
    if (clientSeq !== undefined) {
      const ackValue =
        result.row !== undefined
          ? pickWireRow(undefined, tableName, result.row, getPrivateColumns(tableName))
          : undefined;
      sendAck(clientSeq, tableName, result.key, true, ackValue, clientId, target);
    }
    return result;
  };

  const handleMutateBatch = async (
    msg: Extract<ClientMessage, { type: "mutateBatch" }>,
    target?: OutboundTarget,
    effectiveSession: unknown = session,
  ) => {
    if (Array.isArray(msg.ops) && msg.ops.some(op => op?.op === "atomic")) {
      const wire = msg.ops[0]?.row as AtomicWire;
      const affected: string[] = [];
      try {
        if (!msg.clientId || msg.ops[0]?.op !== "atomic" || (msg.ops.length > 1 && !mixed))
          throw makeValidationError("@atomic", "", "Unsupported atomic batch");
        const scope = config.atomicScope?.(effectiveSession) ??
          (effectiveSession == null ? "anonymous" : undefined);
        const outcome = await runAtomic(wire, atomicAuthority, scope, atomicStore,
          table => externalSubscriptions.some(t => t.name === table) ? undefined : tables.get(table)?.meta,
          (table, meta, key, row) => cleanRow(validateRow(table, meta, key, cleanRow(row))),
          async (meta, key, before, after) =>
            isRowVisible(meta.name, meta, before, effectiveSession) &&
            isRowVisible(meta.name, meta, after, effectiveSession) &&
            await checkAuthorize(meta.name, meta, "update", key, after, effectiveSession) &&
            (before === after || !config.authorizeAtomic ||
              await config.authorizeAtomic({ table: meta.name, key, before, after, session: effectiveSession })),
          () => closed || !!target?.scope?.closed, changes => {
            const grouped = new Map<string, CollectionChange<AnyRow>[]>();
            for (const { table, key, row } of changes) {
              const list = grouped.get(table) ?? [];
              list.push(row ? { type: tables.get(table)!.collection.has(key) ? "update" : "insert", key, value: row }
                : { type: "delete", key });
              grouped.set(table, list);
              lastRowWriter.delete(`${table}:${key}`);
            }
            for (const [table, rows] of grouped) tables.get(table)!.apply(rows);
            committing = { target: targetKeyOf(target), clientId: msg.clientId!, operationId: wire.operationId, cuts: affected };
            try { recordAndBroadcast(); } finally { committing = undefined; }
            publishPubSub(changes.map(({ table, key, row, op = "update" }) => ({ table, key, ...(row && { row }), op })));
            for (const { table, key, op = "update" } of changes) emitEvent({ type: "mutation", source: "client", table, key, op, ok: true, clientSeq: msg.clientSeq });
          }, msg.ops.slice(1), async (meta, { table, key, op, before, row }) =>
            (!before || isRowVisible(table, meta, before, effectiveSession)) &&
            (!row || isRowVisible(table, meta, row, effectiveSession)) &&
            await checkAuthorize(table, meta, op!, key, row ?? before, effectiveSession));
        const token = (target?.scope?.generation ?? 0) + ":" +
          JSON.stringify([targetKeyOf(target), msg.clientId, scope, wire.operationId]);
        if (outcome === "applied" && affected.length) {
          // Cut references have the same lifetime as eligible retries. Throughput
          // on unrelated clients must not evict them from the small ack cache.
          const now = Date.now();
          for (const [id, entry] of atomicInclusions) {
            if (entry.until >= now) break;
            forgetInclusion(id);
          }
          if (atomicInclusions.size >= 65536) {
            forgetInclusion(atomicInclusions.keys().next().value!);
            inclusionOverflowUntil = now + 330_000;
          }
          const owner = target?.scope && (target.scope.atomicKeys ??= new Set());
          owner?.add(token);
          atomicInclusions.set(token, { until: now + 330_000, cuts: affected, ...(owner && { owner }) });
        } else if (outcome === "duplicate" && !atomicInclusions.has(token) && Date.now() < inclusionOverflowUntil) {
          send({ type: "frame", frame: { cutId: "@resync", watermark: lsn, deltas: [] } },
            "critical", undefined, target);
        }
        sendAck(msg.clientSeq, "@atomic", wire.operationId, true,
          { outcome, affected: atomicInclusions.get(token)?.cuts ?? affected }, msg.clientId, target);
      } catch (error) {
        sendAck(msg.clientSeq, "@atomic", "", false, error, msg.clientId, target);
      }
      return;
    }
    const cached = recentAcks.get(ackCacheKey(msg.clientSeq, msg.clientId, target));
    if (cached) {
      send({ type: "frame", frame: cached }, "critical", undefined, target);
      return;
    }
    if (!Array.isArray(msg.ops)) {
      sendAck(
        msg.clientSeq,
        "@batch",
        "",
        false,
        makeValidationError("@batch", "", "ops must be an array"),
        msg.clientId,
        target,
      );
      return;
    }
    if (msg.ops.length === 0) {
      sendAck(msg.clientSeq, "@batch", "", true, [], msg.clientId, target);
      return;
    }

    try {
      // Phase 1 (async): verify tables exist and run ALL async `authorize` gates BEFORE
      // running synchronous staged state checks & commit (eliminates TOCTOU across awaits).
      const authKeys: string[] = [];
      for (const op of msg.ops) {
        if (!op || typeof op !== "object" || typeof op.table !== "string" || typeof op.key !== "string") {
          throw makeValidationError("@batch", "", "Malformed batch operation");
        }
        const tbl = tables.get(op.table);
        if (!tbl) {
          throw new IvmNotFoundError({
            message: `Unknown table ${op.table}`,
            table: op.table,
            key: op.key,
          });
        }
        const meta = tbl.meta;
        if (op.op === "atomic") throw makeValidationError("@batch", "", "Unexpected atomic operation");
        const authRow =
          op.row !== undefined
            ? op.row
            : op.op === "delete"
              ? resolveAuthRow(tbl, "delete", op.key, undefined)
              : undefined;
        const authKey =
          op.op === "insert" && op.row && typeof op.row === "object"
            ? safeKeyOf(meta, op.row as AnyRow)
            : op.key;
        const allowed = await checkAuthorize(
          op.table,
          meta,
          op.op,
          authKey,
          authRow,
          effectiveSession,
        );
        if (closed) return;
        if (!allowed) throw makeAuthError(op.table, authKey);
        authKeys.push(authKey);
      }

      if (closed) return;

      // Phase 2 (100% synchronous, uninterrupted): validate, check conflicts/keys against live
      // state + intra-batch overlay, and commit atomically under a single LSN!
      const stagedRows = new Map<string, Map<string, AnyRow | null>>();
      const stagedChanges = new Map<string, CollectionChange<AnyRow>[]>();
      const results: Array<{ table: string; op: "insert" | "update" | "delete"; key: string; row?: AnyRow }> = [];

      const hasInStage = (tableName: string, tbl: ManualCollection<any>, key: string): boolean => {
        const stage = stagedRows.get(tableName);
        if (stage && stage.has(key)) return stage.get(key) !== null;
        return tbl.collection.has(key);
      };
      const getInStage = (tableName: string, tbl: ManualCollection<any>, key: string): AnyRow | undefined => {
        const stage = stagedRows.get(tableName);
        if (stage && stage.has(key)) {
          const val = stage.get(key);
          return val === null ? undefined : val;
        }
        const raw = tbl.collection.get(key);
        return raw ? cleanRow(raw as AnyRow) : undefined;
      };
      const setStage = (tableName: string, key: string, value: AnyRow | null) => {
        let stage = stagedRows.get(tableName);
        if (!stage) stagedRows.set(tableName, (stage = new Map()));
        stage.set(key, value);
      };
      const pushChange = (tableName: string, change: CollectionChange<AnyRow>) => {
        let list = stagedChanges.get(tableName);
        if (!list) stagedChanges.set(tableName, (list = []));
        list.push(change);
      };

      for (let i = 0; i < msg.ops.length; i++) {
        const op = msg.ops[i]!;
        const authKey = authKeys[i]!;
        const tbl = tables.get(op.table)!;
        const meta = tbl.meta;

        if (op.op === "insert") {
          if (!op.row || typeof op.row !== "object" || Array.isArray(op.row)) {
            throw makeValidationError(op.table, op.key, "insert requires a row object");
          }
          const incoming = cleanRow(op.row as AnyRow);
          if (meta.versionColumn && incoming[meta.versionColumn] === undefined) {
            incoming[meta.versionColumn] = 1;
          }
          const validated = validateRow(op.table, meta, safeKeyOf(meta, incoming), incoming);
          const key = String(meta.getKey(validated));
          if (key === "" || key === "undefined" || key === "null") {
            throw makeValidationError(op.table, key, `Missing or invalid primary key for table ${op.table}`);
          }
          if (key !== authKey) {
            throw makeValidationError(
              op.table,
              key,
              `Validated key "${key}" does not match authorized key "${authKey}"`,
            );
          }
          if (hasInStage(op.table, tbl, key)) {
            throw new IvmConflictError({
              message: `Duplicate key ${key} in table ${op.table}`,
              table: op.table,
              key,
            });
          }
          const clean = cleanRow(validated);
          protectAtomic(meta, key, clean);
          if (meta.versionColumn && clean[meta.versionColumn] === undefined) {
            clean[meta.versionColumn] = 1;
          }
          setStage(op.table, key, clean);
          pushChange(op.table, { type: "insert", key, value: clean });
          results.push({ table: op.table, op: "insert", key, row: clean });
        } else if (op.op === "update") {
          if (!op.row || typeof op.row !== "object" || Array.isArray(op.row)) {
            throw makeValidationError(op.table, op.key, "update requires a row object");
          }
          const incoming = cleanRow(op.row as AnyRow);
          const validated = validateRow(op.table, meta, op.key, incoming);
          const validatedKey = String(meta.getKey(validated));
          if (validatedKey !== op.key) {
            throw makeValidationError(
              op.table,
              op.key,
              `Update row key "${validatedKey}" does not match target key "${op.key}"`,
            );
          }
          const existing = getInStage(op.table, tbl, op.key);
          if (!existing) {
            throw new IvmNotFoundError({
              message: `Missing row ${op.key} in table ${op.table}`,
              table: op.table,
              key: op.key,
            });
          }
          checkVersionConflict(
            op.table,
            meta,
            op.key,
            existing,
            op.baseVersion,
            msg.clientId,
            op.baseClientSeq,
            effectiveSession,
          );
          const clean = cleanRow(validated);
          protectAtomic(meta, op.key, clean, existing);
          if (meta.versionColumn && typeof existing[meta.versionColumn] === "number") {
            clean[meta.versionColumn] = Number(existing[meta.versionColumn]) + 1;
          }
          setStage(op.table, op.key, clean);
          pushChange(op.table, { type: "update", key: op.key, value: clean });
          results.push({ table: op.table, op: "update", key: op.key, row: clean });
        } else if (op.op === "delete") {
          const existing = getInStage(op.table, tbl, op.key);
          if (!existing) {
            throw new IvmNotFoundError({
              message: `Missing row ${op.key} in table ${op.table}`,
              table: op.table,
              key: op.key,
            });
          }
          checkVersionConflict(
            op.table,
            meta,
            op.key,
            existing,
            op.baseVersion,
            msg.clientId,
            op.baseClientSeq,
            effectiveSession,
          );
          setStage(op.table, op.key, null);
          pushChange(op.table, { type: "delete", key: op.key });
          results.push({ table: op.table, op: "delete", key: op.key });
        } else {
          throw makeValidationError(op.table, op.key, `Unsupported op "${String(op.op)}"`);
        }
      }

      if (config.persistence) {
        const persistOps: PersistenceMutationOp[] = results.map((r) => ({
          table: r.table,
          op: r.op,
          key: r.key,
          ...(r.row !== undefined ? { row: r.row } : {}),
        }));
        const persisted = await config.persistence.persist(persistOps);
        if (closed) return;
        if (persisted) {
          for (const r of results) {
            const canonical = persisted[`${r.table}:${r.key}`];
            if (canonical && r.op !== "delete") {
              const cleaned = cleanRow(canonical as AnyRow);
              r.row = cleaned;
              const changes = stagedChanges.get(r.table);
              const matching = changes?.find((c) => c.key === r.key && c.type !== "delete");
              if (matching && "value" in matching) (matching as { value: AnyRow }).value = cleaned;
            }
          }
        }
      }

      for (const [tableName, changes] of stagedChanges) {
        tables.get(tableName)!.apply(changes);
        for (const ch of changes) {
          if (ch.type !== "delete" && msg.clientId !== undefined) {
            lastRowWriter.set(`${tableName}:${ch.key}`, {
              clientId: msg.clientId,
              clientSeq: msg.clientSeq,
            });
          } else {
            lastRowWriter.delete(`${tableName}:${ch.key}`);
          }
        }
      }
      recordAndBroadcast();
      publishPubSub(
        results.map((r) => ({
          table: r.table,
          op: r.op,
          key: r.key,
          ...(r.row !== undefined ? { row: r.row } : {}),
        })),
      );
      for (const r of results) {
        emitEvent({
          type: "mutation",
          source: "client",
          table: r.table,
          op: r.op,
          key: r.key,
          ok: true,
          clientSeq: msg.clientSeq,
        });
      }
      const ackResults = results.map((r) => ({
        ...r,
        ...(r.row !== undefined
          ? { row: pickWireRow(undefined, r.table, r.row, getPrivateColumns(r.table)) }
          : {}),
      }));
      sendAck(msg.clientSeq, "@batch", "", true, ackResults, msg.clientId, target);
    } catch (error) {
      if (closed) return;
      const first = msg.ops[0];
      emitEvent({
        type: "mutation",
        source: "client",
        table: first?.table ?? "@batch",
        op: first?.op === "atomic" ? "update" : first?.op ?? "update",
        key: first?.key ?? "",
        ok: false,
        clientSeq: msg.clientSeq,
      });
      sendAck(msg.clientSeq, "@batch", "", false, error, msg.clientId, target);
    }
  };

  const handleMutate = async (
    msg: Extract<ClientMessage, { type: "mutate" }>,
    target?: OutboundTarget,
    effectiveSession: unknown = session,
  ) => {
    const cached = recentAcks.get(ackCacheKey(msg.clientSeq, msg.clientId, target));
    if (cached) {
      send({ type: "frame", frame: cached }, "critical", undefined, target);
      return;
    }
    if (
      typeof msg.table !== "string" ||
      typeof msg.key !== "string" ||
      (msg.op !== "insert" && msg.op !== "update" && msg.op !== "delete")
    ) {
      sendAck(
        msg.clientSeq,
        String(msg.table ?? ""),
        String(msg.key ?? ""),
        false,
        makeValidationError(String(msg.table ?? ""), String(msg.key ?? ""), "Malformed mutation payload"),
        msg.clientId,
        target,
      );
      return;
    }
    const table = tables.get(msg.table);
    if (!table) {
      const error = new IvmNotFoundError({
        message: `Unknown table ${msg.table}`,
        table: msg.table,
        key: msg.key,
      });
      sendAck(msg.clientSeq, msg.table, msg.key, false, error, msg.clientId, target);
      return;
    }
    try {
      await performMutation(
        msg.table,
        table,
        msg.op,
        msg.key,
        msg.row,
        msg.clientSeq,
        msg.clientId,
        msg.baseVersion,
        msg.baseClientSeq,
        target,
        effectiveSession,
      );
      if (closed) return;
      emitEvent({
        type: "mutation",
        source: "client",
        table: msg.table,
        op: msg.op,
        key: msg.key,
        ok: true,
        clientSeq: msg.clientSeq,
      });
    } catch (error) {
      if (closed) return;
      emitEvent({
        type: "mutation",
        source: "client",
        table: msg.table,
        op: msg.op,
        key: msg.key,
        ok: false,
        clientSeq: msg.clientSeq,
      });
      sendAck(msg.clientSeq, msg.table, msg.key, false, error, msg.clientId, target);
    }
  };

  const handleAction = async (
    msg: Extract<ClientMessage, { type: "action" }>,
    target?: OutboundTarget,
    effectiveSession: unknown = session,
  ) => {
    const cached = recentAcks.get(ackCacheKey(msg.clientSeq, msg.clientId, target));
    if (cached) {
      send({ type: "frame", frame: cached }, "critical", undefined, target);
      return;
    }
    const actionName = typeof msg.action === "string" ? msg.action : "";
    const pathName = actionName || "@unknown";
    const impl = actionsByName.get(actionName);
    if (!impl) {
      const error = new IvmNotFoundError({
        message: `Unknown action "${actionName}"`,
        table: "@action",
        key: actionName,
      });
      emitEvent({ type: "action", action: actionName, ok: false, clientSeq: msg.clientSeq });
      sendActionResult(msg.clientSeq, pathName, false, error, msg.clientId, target);
      return;
    }
    try {
      const validatedInput = await validateActionSchema(
        impl.def.input,
        msg.input,
        `action "${actionName}" input`,
      );
      if (closed) return;
      if (impl.authorize) {
        const allowed = await impl.authorize({
          input: validatedInput,
          session: effectiveSession,
        });
        if (closed) return;
        if (!allowed) {
          throw new IvmAuthError({
            message: `Unauthorized action "${actionName}"`,
            table: "@action",
            key: actionName,
          });
        }
      }
      // The action already owns the mutation worker. An insert via the handler's
      // server must run inline, never enqueue behind the action awaiting it.
      const actionServer: IvmServer = Object.create(server);
      serverInternals.set(actionServer, {
        snapshotTables,
        insertAsync: (table, row, opts) =>
          performInsert(table, row, opts ?? { session: effectiveSession }),
      });
      let rawOutput: unknown;
      try {
        rawOutput = await impl.handler({
          input: validatedInput,
          server: actionServer,
          session: effectiveSession,
        });
      } finally {
        serverInternals.delete(actionServer);
      }
      if (closed) return;
      const validatedOutput = await validateActionSchema(
        impl.def.output,
        rawOutput,
        `action "${actionName}" output`,
      );
      if (closed) return;
      // CRITICAL CAUSAL ORDERING INVARIANT: flush all cut DeltaFrames produced
      // during `handler` BEFORE emitting the `@action` response frame!
      flushAll();
      emitEvent({ type: "action", action: actionName, ok: true, clientSeq: msg.clientSeq });
      sendActionResult(msg.clientSeq, pathName, true, validatedOutput, msg.clientId, target);
    } catch (error) {
      if (closed) return;
      flushAll();
      emitEvent({ type: "action", action: actionName, ok: false, clientSeq: msg.clientSeq });
      sendActionResult(msg.clientSeq, pathName, false, error, msg.clientId, target);
    }
  };

  const compiledBundle =
    config.compiledPlans &&
    config.compiledPlans.protocolVersion === 1 &&
    typeof config.compiledPlans.bundleFingerprint === "string" &&
    config.compiledPlans.views &&
    typeof config.compiledPlans.views === "object"
      ? config.compiledPlans
      : undefined;

  const privateColumnsByTable = new Map<string, Set<string>>();
  const addPrivateCols = (tableName: string, cols: Iterable<string> | undefined) => {
    if (!cols) return;
    let set = privateColumnsByTable.get(tableName);
    for (const c of cols) {
      if (typeof c !== "string" || c.length === 0) continue;
      if (!set) privateColumnsByTable.set(tableName, (set = new Set()));
      set.add(c);
    }
  };
  for (const [tableName, tbl] of tables) {
    const metaAny = tbl.meta as unknown as Record<string, unknown>;
    if (Array.isArray(metaAny.privateColumns)) addPrivateCols(tableName, metaAny.privateColumns);
    const pub = metaAny.publish as { private?: readonly string[] } | undefined;
    if (Array.isArray(pub?.private)) addPrivateCols(tableName, pub.private);
    const fields = metaAny.fields as Record<string, { private?: boolean; publish?: string }> | undefined;
    if (fields && typeof fields === "object") {
      for (const [fn, fm] of Object.entries(fields)) {
        if (fm?.private === true || fm?.publish === "private") addPrivateCols(tableName, [fn]);
      }
    }
  }
  if (compiledBundle?.privateColumns) {
    for (const [tableName, cols] of Object.entries(compiledBundle.privateColumns)) {
      addPrivateCols(tableName, cols);
    }
  }
  if (compiledBundle?.views) {
    for (const cv of Object.values(compiledBundle.views)) {
      if (cv?.privateColumns) {
        for (const [tableName, cols] of Object.entries(cv.privateColumns)) {
          addPrivateCols(tableName, cols);
        }
      }
    }
  }
  const privateColumnsRecord: Readonly<Record<string, ReadonlySet<string>>> = Object.fromEntries(
    privateColumnsByTable.entries(),
  );
  const getPrivateColumns = (tableName: string): ReadonlySet<string> | undefined =>
    privateColumnsByTable.get(tableName);

  const validatedCompiledViews = new Map<string, CompiledViewPlan>();
  const compiledViewsByName = new Map<string, CompiledViewPlan>();
  if (compiledBundle) {
    const mergedPhysicalNames = new Set(
      (compiledBundle.mergedCuts ?? []).map((mc) => mc.physicalCutName),
    );
    for (const view of views) {
      const cv = compiledBundle.views?.[view.name];
      if (!cv) continue;
      if (cv.viewName !== view.name) continue;
      if (typeof cv.planFingerprint !== "string" || cv.planFingerprint.length === 0) continue;
      if (cv.rootTable !== undefined && cv.rootTable !== view.plan.root) continue;
      if (view.plan.placement === "server" && !tables.has(view.plan.root)) continue;
      validatedCompiledViews.set(view.name, cv);
      const hasOpt =
        cv.wireProjection === "minimal" ||
        Boolean(cv.prunedIncludes && cv.prunedIncludes.length > 0) ||
        Boolean(cv.pushdownPredicates && cv.pushdownPredicates.length > 0) ||
        Boolean(cv.mergedInto) ||
        mergedPhysicalNames.has(view.name);
      if (hasOpt) compiledViewsByName.set(view.name, cv);
    }
  }
  const optimizedViewsCount = compiledViewsByName.size;

  const effectivePlanCache = new Map<string, CutPlan>();
  const getEffectivePlan = (view: ViewDef<any, any>): CutPlan => {
    const cv = compiledViewsByName.get(view.name);
    if (!cv) return view.plan;
    let cached = effectivePlanCache.get(view.name);
    if (!cached) {
      cached = applyCompiledPlanToCutPlan(view.plan, cv);
      effectivePlanCache.set(view.name, cached);
    }
    return cached;
  };

  const projectedColumnsCache = new Map<string, Readonly<Record<string, readonly string[]>> | undefined>();
  const dynamicProjectedColumnsCache = new Map<string, Readonly<Record<string, readonly string[]>> | undefined>();
  const getDynamicProjectedColumns = (
    view: ViewDef<any, any>,
  ): Readonly<Record<string, readonly string[]>> | undefined => {
    if (!dynamicProjectedColumnsCache.has(view.name)) {
      dynamicProjectedColumnsCache.set(
        view.name,
        view.plan.wireProjection === "minimal"
          ? computeWireProjectedColumns(view, privateColumnsRecord)
          : undefined,
      );
    }
    return dynamicProjectedColumnsCache.get(view.name);
  };
  const getProjectedColumns = (
    view: ViewDef<any, any>,
  ): Readonly<Record<string, readonly string[]>> | undefined => {
    if (!projectedColumnsCache.has(view.name)) {
      const cv = compiledViewsByName.get(view.name);
      if (cv && cv.wireProjection === "minimal" && cv.projectedColumns) {
        projectedColumnsCache.set(
          view.name,
          mergeCompiledProjectedColumns(view, cv.projectedColumns, privateColumnsRecord),
        );
      } else if (view.plan.wireProjection === "minimal") {
        projectedColumnsCache.set(view.name, computeWireProjectedColumns(view, privateColumnsRecord));
      } else {
        projectedColumnsCache.set(view.name, undefined);
      }
    }
    return projectedColumnsCache.get(view.name);
  };

  const sharedArrangements = new Map<string, SharedArrangement>();
  let arrangementBuilds = 0;

  const makeArrangementKey = (
    viewName: string,
    scopeId: string,
    params: Params,
    limitOverride?: number,
    planTag = "default",
    zeroOverscan = false,
  ): string =>
    `${viewName}\u0000${planTag}\u0000${scopeId}\u0000${limitOverride ?? ""}\u0000${zeroOverscan ? "w" : "d"}\u0000${canonicalParamsKey(params)}`;

  const viewHasAnyScope = (view: ViewDef<any, any>): boolean => {
    if (config.scope) return true;
    for (const tableDef of Object.values(view.tables)) {
      const meta = getTableMeta(tableDef as any);
      if (meta.kind === "server" && (meta.scope || tables.get(meta.name)?.meta.scope)) return true;
    }
    return false;
  };

  const registry: ArrangementRegistry = {
    acquire(cut, ctx, scopeId, params, limitOverride, zeroOverscan = false) {
      const key = makeArrangementKey(
        ctx.view.name,
        scopeId,
        params,
        limitOverride,
        ctx.planTag,
        zeroOverscan,
      );
      let shared = sharedArrangements.get(key);
      if (!shared) {
        arrangementBuilds++;
        shared = new SharedArrangement(key, ctx, params, limitOverride, zeroOverscan);
        sharedArrangements.set(key, shared);
      }
      shared.addSubscriber(cut);
      return shared;
    },
    transition(cut, current, ctx, scopeId, nextParams, nextLimit, allowInPlaceParams, zeroOverscan = false) {
      const nextKey = makeArrangementKey(
        ctx.view.name,
        scopeId,
        nextParams,
        nextLimit,
        ctx.planTag,
        zeroOverscan,
      );
      if (nextKey === current.registryKey) {
        return { next: current, diffs: [] };
      }
      const existing = sharedArrangements.get(nextKey);
      if (existing) {
        const diffs = diffSharedArrangements(current, existing);
        this.release(cut, current);
        existing.addSubscriber(cut);
        return { next: existing, diffs };
      }
      if (allowInPlaceParams && current.subscribers.size === 1) {
        sharedArrangements.delete(current.registryKey);
        current.registryKey = nextKey;
        sharedArrangements.set(nextKey, current);
        current.updateParamsInPlace(nextParams);
        return { next: current };
      }
      arrangementBuilds++;
      const next = new SharedArrangement(nextKey, ctx, nextParams, nextLimit, zeroOverscan);
      sharedArrangements.set(nextKey, next);
      const diffs = diffSharedArrangements(current, next);
      this.release(cut, current);
      next.addSubscriber(cut);
      return { next, diffs };
    },
    release(cut, shared) {
      shared.removeSubscriber(cut);
      if (shared.subscribers.size === 0) {
        if (sharedArrangements.get(shared.registryKey) === shared) {
          sharedArrangements.delete(shared.registryKey);
        }
        shared.cleanup();
      }
    },
  };

  const validPriority = (raw: unknown): Priority | undefined =>
    raw === "critical" || raw === "user-visible" || raw === "background" || raw === "idle"
      ? raw
      : undefined;

  const getOrCreateConnectionScope = (
    transport: Transport,
    connId?: string,
  ): ConnectionScope => {
    const key = connectionScopeKey(transport, connId);
    let scope = connectionScopes.get(key);
    if (!scope || scope.closed) {
      scope = {
        generation: ++scopeSeq,
        key,
        transport,
        ...(connId !== undefined ? { connId } : {}),
        finalizers: new Map(),
        closed: false,
      };
      // Registered first so it runs LAST in reverse teardown order as a safety sweep.
      scope.finalizers.set("__sweep__", () => {
        cancelQueuedTasksForOwner(transport, connId);
        dropOutboundForOwner(transport, connId);
      });
      connectionScopes.set(key, scope);
    }
    return scope;
  };

  const registerConnectionFinalizer = (
    transport: Transport | undefined,
    connId: string | undefined,
    resourceId: string,
    finalizer: () => void,
  ) => {
    if (!transport) return;
    const scope = getOrCreateConnectionScope(transport, connId);
    scope.finalizers.delete(resourceId);
    scope.finalizers.set(resourceId, finalizer);
  };

  const unregisterConnectionFinalizer = (
    transport: Transport | undefined,
    connId: string | undefined,
    resourceId: string,
  ) => {
    if (!transport) return;
    const scope = connectionScopes.get(connectionScopeKey(transport, connId));
    scope?.finalizers.delete(resourceId);
  };

  const runScopeTeardown = (scope: ConnectionScope) => {
    if (scope.closed) return;
    scope.closed = true;
    connectionScopes.delete(scope.key);
    const ackPrefix = `${scope.generation}:`;
    for (const key of recentAcks.keys()) {
      if (key.startsWith(ackPrefix)) recentAcks.delete(key);
    }
    for (const key of scope.atomicKeys ?? []) atomicInclusions.delete(key);
    scope.atomicKeys?.clear();
    const fns = [...scope.finalizers.values()].reverse();
    scope.finalizers.clear();
    for (const fn of fns) {
      try {
        fn();
      } catch {
        /* ignore finalizer error */
      }
    }
  };

  const cleanupOwner = (transport: Transport, connId?: string) => {
    if (connId !== undefined) {
      const scope = connectionScopes.get(connectionScopeKey(transport, connId));
      if (scope) {
        runScopeTeardown(scope);
      } else {
        cancelQueuedTasksForOwner(transport, connId);
        dropOutboundForOwner(transport, connId);
      }
    } else {
      const matchingScopes: ConnectionScope[] = [];
      for (const scope of connectionScopes.values()) {
        if (scope.transport === transport) matchingScopes.push(scope);
      }
      for (const scope of matchingScopes.reverse()) {
        runScopeTeardown(scope);
      }
      cancelQueuedTasksForOwner(transport);
      dropOutboundForOwner(transport);
    }

    // Safety fallback for any cuts or presence entries not yet torn down
    let disposedAny = false;
    for (const [key, cut] of [...cuts]) {
      if (cut.ownerTransport === transport && (connId === undefined || cut.ownerConnId === connId)) {
        emitEvent({
          type: "cut:unsubscribe",
          cutId: cut.inspectCut().cutId,
          view: cut.viewName,
        });
        cut.dispose();
        cuts.delete(key);
        pendingSubscribes.delete(key);
        disposedAny = true;
      }
    }
    if (disposedAny) scheduleSubsetEviction();

    const tid = transportIds.get(transport) ?? "t";
    const ownerPrefix = connId !== undefined ? `${tid}\u0000${connId}` : `${tid}\u0000`;
    for (const [pOwnerKey, entries] of [...presenceOwners]) {
      if (connId !== undefined ? pOwnerKey === ownerPrefix : pOwnerKey.startsWith(ownerPrefix)) {
        presenceOwners.delete(pOwnerKey);
        for (const entryId of entries) {
          const sep = entryId.indexOf("\u0000");
          if (sep > 0 && peerOwners.get(entryId) === pOwnerKey) {
            peerOwners.delete(entryId);
            removePresencePeer(entryId.slice(0, sep), entryId.slice(sep + 1));
          }
        }
      }
    }
  };

  const handleClientMessage = (msg: ClientMessage, sourceTransport?: Transport) => {
    if (closed) return;
    if (!msg || typeof msg !== "object") return;
    const routing = getTransportRouting(sourceTransport);
    const routingSession = routing?.getCurrentSession?.();
    const effectiveSession = routingSession !== undefined ? routingSession : session;
    const ownerConnId =
      routing?.getCurrentConnId() ??
      ("clientId" in msg && typeof msg.clientId === "string" && msg.clientId.length > 0 && routing
        ? msg.clientId
        : undefined);
    const tid = sourceTransport ? (transportIds.get(sourceTransport) ?? "default") : "default";
    const clientKey = ownerConnId !== undefined ? `${tid}:${ownerConnId}` : tid;
    const target: OutboundTarget | undefined = sourceTransport
      ? {
          scope: getOrCreateConnectionScope(sourceTransport, ownerConnId),
          transport: sourceTransport,
          ...(ownerConnId !== undefined ? { connId: ownerConnId } : {}),
        }
      : undefined;
    const ownerKey = ownerConnId !== undefined ? `${tid}\u0000${ownerConnId}` : `${tid}\u0000*`;

    // Deferred children inherit this connection, never the current SSE request.
    const subscribe = (
      msg: Extract<ClientMessage, { type: "subscribe" }>,
      branch?: BundleBranch,
    ) => {
      if (typeof msg.cutId !== "string" || typeof msg.view !== "string") return;
      const view = viewsByName.get(msg.view);
      if (!view) return;
      const cutKey = makeCutKey(sourceTransport, ownerConnId, msg.cutId);
      const incomingEpoch = typeof msg.paramEpoch === "number" ? msg.paramEpoch : 0;
      const existingCut = cuts.get(cutKey);
      const latestQueuedEpoch = pendingSubscribes.get(cutKey)?.epoch;
      if (branch && (closed || target?.scope?.closed || existingCut || pendingSubscribes.has(cutKey) ||
          bundleReservations.has(cutKey))) return;
      // Reject stale subscribe BEFORE cancelling queued work or disposing the live cut!
      if (
        (existingCut && incomingEpoch < existingCut.getParamEpoch()) ||
        (latestQueuedEpoch !== undefined && incomingEpoch < latestQueuedEpoch)
      ) {
        return;
      }
      bundleReservations.get(cutKey)?.();
      const handoff = branch?.part.kind === "page" ? branch.part : undefined;
      const childId = handoff?.childId ?? msg.bundle?.cutId;
      const pageId = msg.bundle?.page?.cutId;
      const selected = handoff?.selected ?? msg.bundle?.selected;
      const bundle = handoff?.bundle ?? (!msg.window && !msg.paramEpoch && !msg.projectionReuse && !msg.planFingerprint &&
        config.bundles && msg.bundle && matchBundle(config.bundles, viewsByName, view, msg.cutId, msg.bundle));
      const indexId = bundle && bundle.index ? handoff?.indexId ?? msg.bundle?.index?.cutId : undefined;
      const overflow = branch?.part.kind === "detail" ? branch.part.preview : undefined;
      const previewId = bundle && bundle.overflowPreview
        ? handoff?.previewId ?? msg.bundle?.overflowPreview?.cutId : overflow?.cutId;
      const reservation = bundle || overflow ? reserveBundle(
        bundleReservations, cutKey, childId ? makeCutKey(sourceTransport, ownerConnId, childId) : undefined,
        pageId ? makeCutKey(sourceTransport, ownerConnId, pageId) : undefined,
        indexId ? makeCutKey(sourceTransport, ownerConnId, indexId) : undefined,
        previewId ? makeCutKey(sourceTransport, ownerConnId, previewId) : undefined,
        key => cuts.has(key) || pendingSubscribes.has(key),
      ) : undefined;
      const releaseBundle = reservation?.release;
      registerConnectionFinalizer(sourceTransport, ownerConnId, `epoch:${cutKey}`, () => {
        releaseBundle?.();
        cancelQueuedTasksForCut(cutKey);
        dropOutboundForCut(cutKey);
        pendingSubscribes.delete(cutKey);
      });

      const priority: Priority = validPriority(msg.priority) ?? "user-visible";
      const windowSpec =
        msg.window &&
        typeof msg.window === "object" &&
        typeof msg.window.requestId === "number" &&
        typeof msg.window.limit === "number"
          ? { requestId: msg.window.requestId, limit: msg.window.limit }
          : undefined;
      cancelQueuedTasksForCut(cutKey);
      dropOutboundForCut(cutKey);
      const pending: PendingSubscribe = {
        epoch: incomingEpoch, params: msg.params, priority, window: windowSpec,
      };
      pendingSubscribes.set(cutKey, pending);
      const executeSubscribe = (releasePermit: () => void, effectivePriority: Priority) => {
        if (closed || target?.scope?.closed || pendingSubscribes.get(cutKey) !== pending) {
          releasePermit();
          return;
        }
        pendingSubscribes.delete(cutKey);
        const { epoch: incomingEpoch, window: windowSpec } = pending;
        const liveExisting = cuts.get(cutKey);
        if (liveExisting && incomingEpoch < liveExisting.getParamEpoch()) {
          releasePermit();
          return;
        }
        subscribeCount++;
        liveExisting?.dispose();
        cuts.delete(cutKey);
        const validatedView = validatedCompiledViews.get(view.name);
        const clientFp =
          typeof msg.planFingerprint === "string" && msg.planFingerprint.length > 0
            ? msg.planFingerprint
            : undefined;
        const fingerprintMismatch =
          clientFp !== undefined && (!validatedView || validatedView.planFingerprint !== clientFp);
        const useCompiled = !fingerprintMismatch && compiledViewsByName.has(view.name);
        const plan = useCompiled ? getEffectivePlan(view) : view.plan;
        const compiledView = useCompiled ? compiledViewsByName.get(view.name) : undefined;
        const rootTable = tables.get(plan.root);
        if (!rootTable) {
          releaseBundle?.();
          releasePermit();
          return;
        }
        if (fingerprintMismatch) {
          send(
            {
              type: "frame",
              frame: {
                cutId: "@planFallback",
                watermark: lsn,
                deltas: [
                  {
                    path: [msg.cutId, view.name],
                    value: success(validatedView?.planFingerprint ?? ""),
                    weight: 1,
                    clock: clock(lsn, 0),
                  },
                ],
              },
            },
            "critical",
            undefined,
            target,
          );
        }
        if (closed || target?.scope?.closed) {
          releasePermit();
          return;
        }
        const cleanParams = sanitizeParams(pending.params);
        const hasRootScope = Boolean(rootTable.meta.scope || config.scope);
        const hasScope = viewHasAnyScope(view);
        const hint = msg.projectionReuse;
        const clientId = msg.clientId;
        const reuse = !hasScope && !useCompiled && !clientFp &&
          typeof clientId === "string" && clientId && hint && typeof hint === "object" && !Array.isArray(hint)
          ? config.projectionReuse : undefined;
        const isSource = reuse?.isSource(view);
        let transformInitial: ((frame: DeltaFrame) => DeltaFrame) | undefined;
        let onSent: (delivered?: boolean) => void = releasePermit;
        if (branch || reservation) {
          let parentFrame: DeltaFrame | undefined;
          let remaining = bundle ? bundle.maxBytes : 0;
          transformInitial = frame => {
            if (branch) remaining = checkBundleFrame(frame, branch, cleanParams, reservation?.hasPreview());
            if (reservation && bundle) parentFrame = frame;
            return frame;
          };
          onSent = delivered => {
            releasePermit();
            const next = reservation?.take();
            if (closed || target?.scope?.closed || cuts.get(cutKey) !== sessionCut) return;
            if (delivered && next && bundle && parentFrame && remaining > 0) {
              const proof = bundle.sameWatermark ? { watermark: parentFrame.watermark } : {};
              if (pageId) {
                const params = pageParams(bundle, cleanParams, parentFrame);
                if (params) subscribe({
                  type: "subscribe", cutId: pageId, view: bundle.list.name, params, priority: "background",
                }, { ...proof, maxBytes: remaining, part: {
                  kind: "page", bundle,
                  ...(next.detail && childId && { childId }),
                  ...(next.detail && next.preview && previewId && { previewId }),
                  ...(next.index && indexId && { indexId }),
                  ...(selected !== undefined && { selected }),
                } });
              } else {
                const params = bundleParams(bundle, cleanParams, parentFrame, selected);
                const index = bundle.index;
                const allowance = next.index && index ? Math.min(remaining, index.maxBytes) : 0;
                remaining -= allowance;
                const indexRequested = next.beforeIndex(() => {
                  if (params && next.detail && childId && remaining > 0) subscribe({
                    type: "subscribe", cutId: childId, view: bundle.detail.name,
                    params, priority: "background",
                  }, { ...proof, maxBytes: remaining, part: {
                    kind: "detail", memberKey: bundle.id.key,
                    ...(next.preview && previewId && bundle.overflowPreview && {
                      preview: { ...bundle.overflowPreview, cutId: previewId, scopeValue: params[bundle.detailScope.key]![0] },
                    }),
                  } });
                });
                if (params && allowance && indexRequested && index && indexId) subscribe({
                  type: "subscribe", cutId: indexId, view: index.view.name, priority: "background",
                  params: { [index.scope.key]: params[bundle.detailScope.key]! },
                }, { ...proof, maxBytes: allowance, part: { kind: "index", maxRows: index.maxRows } });
              }
            }
            // Explicit drops (no delivery attempt) belong to the caller's
            // unsubscribe, replacement or connection teardown path.
            if (delivered !== false || !branch) return;
            // A failed handoff cannot leave a live stream without a baseline.
            // Do not interfere with newer subscriptions reusing the same ID.
            cuts.delete(cutKey);
            dropOutboundForCut(cutKey);
            sessionCut.dispose();
            unregisterConnectionFinalizer(sourceTransport, ownerConnId, `cut:${cutKey}`);
            if (!pendingSubscribes.has(cutKey)) {
              unregisterConnectionFinalizer(sourceTransport, ownerConnId, `epoch:${cutKey}`);
            }
            scheduleSubsetEviction();
          };
        }
        if (reuse && !isSource && hint && clientId) {
          const { source, revision, key } = hint;
          if (hint.parts && typeof key === "string" && reuse.composition) {
            const composition = reuse.composition;
            transformInitial = frame => composition.compress(view, key, hint.parts!, frame, (id, token) => {
              const sourceKey = makeCutKey(sourceTransport, ownerConnId, id);
              const cut = cuts.get(sourceKey);
              if (!cut || cut.ownerTransport !== sourceTransport || cut.ownerConnId !== ownerConnId ||
                  pendingSubscribes.has(sourceKey)) return;
              return cut.projectionBase(clientId, token, key, frame.watermark);
            });
          } else if (typeof source === "string" && typeof revision === "string" && typeof key === "string") {
            // Resolve the hint at snapshot time. Never keep the source alive on
            // behalf of the target, even if the outgoing frame is backpressured.
            transformInitial = frame => {
              const sourceKey = makeCutKey(sourceTransport, ownerConnId, source);
              const cut = cuts.get(sourceKey);
              if (!cut || cut.ownerTransport !== sourceTransport || cut.ownerConnId !== ownerConnId ||
                  pendingSubscribes.has(sourceKey)) return frame;
              const base = cut.projectionBase(clientId, revision, key, frame.watermark);
              return base ? reuse.compress(base.view, view, key, revision, base.row, frame) : frame;
            };
          }
        }
        const scopeId = !hasScope
          ? "public"
          : config.scopeKey
            ? `scope:${config.scopeKey(effectiveSession)}`
            : `cut:${cutKey}`;
        const sessionCut = new CutSession({
          cutId: msg.cutId,
          cutKey,
          ...(isSource && hint && Object.keys(hint).length === 0 ? { projectionSourceClient: clientId } : {}),
          compositionStamp: isSource && compositionAuthority && !config.collections?.[plan.root]
            ? reuse?.composition?.stamp(view, compositionAuthority, candidate =>
                viewsByName.get(candidate.name) === candidate && !viewHasAnyScope(candidate))
            : undefined,
          ...(sourceTransport !== undefined ? { ownerTransport: sourceTransport } : {}),
          ...(ownerConnId !== undefined ? { ownerConnId } : {}),
          scopeId,
          registry,
          view,
          plan,
          planTag: useCompiled ? `compiled:${compiledView!.planFingerprint}` : "dynamic",
          rootMeta: rootTable.meta,
          tables,
          send: (message, rank, done) => send(message, rank, done, target),
          getLsn: () => lsn,
          nextLiveId: () => `${++liveSeq}`,
          hasRootScope,
          supportsScheduledWindows,
          advertisedCapabilities,
          projectedColumns: useCompiled ? getProjectedColumns(view) : getDynamicProjectedColumns(view),
          getPrivateColumns,
          ...(compiledView?.pushdownPredicates && compiledView.pushdownPredicates.length > 0
            ? { pushdownPredicates: compiledView.pushdownPredicates }
            : {}),
          isRowVisible: (tableName, meta, row) => isRowVisible(tableName, meta, row, effectiveSession),
        });
        if (closed || target?.scope?.closed) {
          releasePermit();
          return;
        }
        cuts.set(cutKey, sessionCut);
        registerConnectionFinalizer(sourceTransport, ownerConnId, `cut:${cutKey}`, () => {
          cancelQueuedTasksForCut(cutKey);
          dropOutboundForCut(cutKey);
          pendingSubscribes.delete(cutKey);
          const active = cuts.get(cutKey);
          if (active === sessionCut) {
            if (!closed) {
              emitEvent({
                type: "cut:unsubscribe",
                cutId: msg.cutId,
                view: sessionCut.viewName,
              });
            }
            sessionCut.dispose();
            cuts.delete(cutKey);
            if (!closed) scheduleSubsetEviction();
          }
        });
        emitEvent({
          type: "cut:subscribe",
          cutId: msg.cutId,
          view: view.name,
          params: cleanParams,
        });
        if (cuts.get(cutKey) !== sessionCut) {
          releaseBundle?.();
          releasePermit();
          return;
        }
        // Bundle branches must be planned against the complete authorized
        // frame. Only the final transport payload can omit unchanged rows.
        const resume = config.routeResume;
        const offer = msg.routeResume;
        if (resume && typeof offer === "string" && !hasScope && !branch && !incomingEpoch &&
            !windowSpec && !useCompiled && !clientFp && !hint) {
          const prepare = transformInitial;
          transformInitial = frame => {
            const full = prepare?.(frame) ?? frame;
            try { return resume.compress(view.name, canonicalParamsKey(cleanParams), offer, full); }
            catch { return full; }
          };
        }
        ensureSubsetLoaded(plan, cleanParams);
        sessionCut.start(cleanParams, incomingEpoch, {
          priority: effectivePriority,
          transformInitial,
          ...(windowSpec ? { window: windowSpec } : {}),
          onSent,
        });
      };
      scheduleOrRunCutTask(cutKey, sourceTransport, ownerConnId, clientKey, priority, (release, rank) => {
        try {
          executeSubscribe(release, rank);
        } catch (error) {
          const next = reservation?.take();
          release();
          cuts.get(cutKey)?.dispose();
          cuts.delete(cutKey);
          unregisterConnectionFinalizer(sourceTransport, ownerConnId, `cut:${cutKey}`);
          unregisterConnectionFinalizer(sourceTransport, ownerConnId, `epoch:${cutKey}`);
          if (!branch) throw error;
          // Re-enter ordinary admission and scope checks. Omitting memberKey
          // makes this the last attempt even if the rows grew while queued.
          const memberKey = branch.part.kind === "detail" && branch.part.memberKey;
          if (memberKey && error instanceof BundleOverflow && !closed && !target?.scope?.closed) {
            const retry = () => {
              if (error.members.length) subscribe({ ...msg, params: { ...msg.params, [memberKey]: error.members } },
                { ...branch, maxBytes: branch.maxBytes - error.allowance, part: { kind: "detail" } });
            };
            if (overflow && next?.preview && error.skipped.length) {
              if (next.beforePreview(retry)) subscribe({
                type: "subscribe", priority: "background", cutId: overflow.cutId, view: overflow.view.name,
                params: { [overflow.scope.key]: [overflow.scopeValue], [overflow.id.key]: error.skipped },
              }, { ...branch, maxBytes: error.allowance, part: { kind: "preview", preview: overflow } });
            } else retry();
          }
          scheduleSubsetEviction();
        }
      });
    };
    if (msg.type === "subscribe") {
      subscribe(msg);
    } else if (msg.type === "updateParams") {
      if (typeof msg.cutId !== "string") return;
      const cutKey = makeCutKey(sourceTransport, ownerConnId, msg.cutId);
      const cut = cuts.get(cutKey);
      const pending = pendingSubscribes.get(cutKey);
      if (pending) {
        const epoch = msg.paramEpoch ?? pending.epoch;
        if (epoch < pending.epoch) return;
        bundleReservations.get(cutKey)?.();
        const limit = msg.limit ?? pending.window?.limit;
        const requestId = epoch > pending.epoch ? 0 : pending.window?.requestId ?? 0;
        pending.epoch = epoch;
        pending.params = msg.params;
        pending.window = limit !== undefined && limit > 0 ? { requestId, limit } : undefined;
        return;
      }
      if (cut) {
        if (msg.paramEpoch !== undefined && msg.paramEpoch < cut.getParamEpoch()) return;
        bundleReservations.get(cutKey)?.();
        const cleanParams = sanitizeParams(msg.params);
        emitEvent({
          type: "cut:updateParams",
          cutId: msg.cutId,
          view: cut.viewName,
          params: cleanParams,
        });
        const view = viewsByName.get(cut.viewName);
        if (view) ensureSubsetLoaded(view.plan, cleanParams);
        cut.updateParams(
          cleanParams,
          typeof msg.paramEpoch === "number" ? msg.paramEpoch : undefined,
          typeof msg.limit === "number" ? msg.limit : undefined,
        );
      }
    } else if (msg.type === "setLimit") {
      if (typeof msg.cutId !== "string" || typeof msg.limit !== "number") return;
      const cutKey = makeCutKey(sourceTransport, ownerConnId, msg.cutId);
      const cut = cuts.get(cutKey);
      const pending = pendingSubscribes.get(cutKey);
      if ((msg.paramEpoch ?? 0) !== (pending?.epoch ?? cut?.getParamEpoch())) return;
      const priority = validPriority(msg.priority) ?? pending?.priority ?? cut?.effectivePriority() ?? "user-visible";
      if (pending) {
        if (msg.requestId !== undefined && msg.requestId < (pending.window?.requestId ?? 0)) return;
        pending.window = { requestId: msg.requestId ?? 0, limit: msg.limit };
        if (priorityRank(priority) > priorityRank(pending.priority)) {
          pending.priority = priority;
          if (isForegroundPriority(priority)) promoteQueuedTasksForCut(cutKey, priority);
          else reprioritizeQueuedTasksForCut(cutKey, priority);
        }
        return;
      }
      if (isForegroundPriority(priority)) {
        promoteOutboundFramesForCut(msg.cutId, target);
      }
      const executeSetLimit = (releasePermit: () => void, effectivePriority: Priority) => {
        const targetCut = cuts.get(cutKey);
        if (!targetCut || targetCut !== cut || target?.scope?.closed) {
          releasePermit();
          return;
        }
        targetCut.setLimit(msg.limit, {
          ...(typeof msg.paramEpoch === "number" ? { paramEpoch: msg.paramEpoch } : {}),
          ...(typeof msg.requestId === "number" ? { requestId: msg.requestId } : {}),
          priority: effectivePriority,
          onSent: releasePermit,
        });
      };
      scheduleOrRunCutTask(cutKey, sourceTransport, ownerConnId, clientKey, priority, executeSetLimit);
    } else if (msg.type === "setPriority") {
      if (typeof msg.cutId !== "string") return;
      const nextPrio = validPriority(msg.priority);
      if (!nextPrio) return;
      const cutKey = makeCutKey(sourceTransport, ownerConnId, msg.cutId);
      const cut = cuts.get(cutKey);
      const pending = pendingSubscribes.get(cutKey);
      if (msg.paramEpoch !== undefined && msg.paramEpoch !== (pending?.epoch ?? cut?.getParamEpoch())) return;
      if (pending) pending.priority = nextPrio;
      else if (cut) {
        cut.setPriority(nextPrio, typeof msg.paramEpoch === "number" ? msg.paramEpoch : undefined);
      }
      if (isForegroundPriority(nextPrio)) {
        promoteOutboundFramesForCut(msg.cutId, target);
        promoteQueuedTasksForCut(cutKey, nextPrio);
      } else {
        reprioritizeQueuedTasksForCut(cutKey, nextPrio);
      }
    } else if (msg.type === "unsubscribe") {
      if (typeof msg.cutId !== "string") return;
      const cutKey = makeCutKey(sourceTransport, ownerConnId, msg.cutId);
      bundleReservations.get(cutKey)?.();
      cancelQueuedTasksForCut(cutKey);
      dropOutboundForCut(cutKey);
      pendingSubscribes.delete(cutKey);
      unregisterConnectionFinalizer(sourceTransport, ownerConnId, `epoch:${cutKey}`);
      unregisterConnectionFinalizer(sourceTransport, ownerConnId, `cut:${cutKey}`);
      const cut = cuts.get(cutKey);
      if (cut) {
        emitEvent({
          type: "cut:unsubscribe",
          cutId: msg.cutId,
          view: cut.viewName,
        });
        cut.dispose();
        cuts.delete(cutKey);
        scheduleSubsetEviction();
      }
    } else if (msg.type === "presence") {
      handlePresence(msg, ownerKey);
      if (typeof msg.room === "string" && typeof msg.peerId === "string") {
        const entryId = `${msg.room}\u0000${msg.peerId}`;
        if (msg.op === "leave") {
          unregisterConnectionFinalizer(sourceTransport, ownerConnId, `presence:${entryId}`);
        } else {
          const roomName = msg.room;
          const peerId = msg.peerId;
          registerConnectionFinalizer(sourceTransport, ownerConnId, `presence:${entryId}`, () => {
            const owned = presenceOwners.get(ownerKey);
            owned?.delete(entryId);
            if (owned && owned.size === 0) presenceOwners.delete(ownerKey);
            if (peerOwners.get(entryId) === ownerKey) {
              peerOwners.delete(entryId);
              removePresencePeer(roomName, peerId);
            }
          });
        }
      }
    } else if (msg.type === "mutate") {
      enqueueMutation(() => handleMutate(msg, target, effectiveSession));
    } else if (msg.type === "mutateBatch") {
      enqueueMutation(() => handleMutateBatch(msg, target, effectiveSession));
    } else if (msg.type === "action") {
      enqueueMutation(() => handleAction(msg, target, effectiveSession));
    }
  };

  const attachTransport = (nextTransport: Transport): (() => void) => {
    if (closed) return () => {};
    const existing = attachedTransports.get(nextTransport);
    if (existing) return existing;
    if (!transportIds.has(nextTransport)) {
      transportIds.set(nextTransport, `t:${++transportSeq}`);
    }
    const unsub = nextTransport.onMessage((msg: ClientMessage) => handleClientMessage(msg, nextTransport));
    const routing = getTransportRouting(nextTransport);
    const unsubClose = routing?.onConnectionClose((connId) => {
      if (!closed) cleanupOwner(nextTransport, connId);
    });
    let detached = false;
    const detach = () => {
      if (detached) return;
      detached = true;
      attachedTransports.delete(nextTransport);
      try {
        unsubClose?.();
      } catch {
        /* ignore */
      }
      try {
        unsub();
      } catch {
        /* ignore */
      }
      if (!closed) {
        cleanupOwner(nextTransport);
      }
    };
    attachedTransports.set(nextTransport, detach);
    return detach;
  };

  if (transport) {
    attachTransport(transport);
  }

  const snapshotTables = (
    view?: ViewDef<any, any>,
    params?: Params,
    options?: { readonly session?: unknown },
  ): Record<string, ReadonlyArray<Record<string, unknown>>> => {
    const effectiveSession =
      options && "session" in options ? options.session : session;
    if (!view) {
      const out: Record<string, ReadonlyArray<Record<string, unknown>>> = {};
      for (const [name, table] of tables) {
        const priv = getPrivateColumns(name);
        out[name] = table.collection.toArray
          .map((row) => cleanRow(row as AnyRow))
          .filter((row) => isRowVisible(name, table.meta, row, effectiveSession))
          .map((row) => pickWireRow(undefined, name, row, priv));
      }
      return out;
    }
    const plan = getEffectivePlan(view);
    const compiledView = compiledViewsByName.get(view.name);
    const pushdownPreds = compiledView?.pushdownPredicates;
    const rootTable = tables.get(plan.root);
    if (!rootTable) return {};
    const out: Record<string, Map<string, Record<string, unknown>>> = {};
    const addRow = (tableName: string, meta: TableMeta<any, any>, fullRow: AnyRow, wireRow: AnyRow) => {
      if (!isRowVisible(tableName, meta, fullRow, effectiveSession)) return;
      let bucket = out[tableName];
      if (!bucket) out[tableName] = bucket = new Map();
      const key = safeKeyOf(meta, fullRow);
      bucket.set(key, wireRow);
    };
    const tempLives: AnyCollection[] = [];
    const tempManuals: ManualCollection<any>[] = [];
    const makeTempLive = (builder: unknown, tag: string): AnyCollection => {
      const live = createLiveQueryCollection({
        id: `ivm:dehydrate:${view.name}:${tag}:${++liveSeq}`,
        query: builder as any,
        autoIndex: "eager",
        defaultIndexType: BasicIndex,
      } as any) as unknown as AnyCollection & { startSyncImmediate(): void };
      live.startSyncImmediate();
      tempLives.push(live);
      return live;
    };
    try {
      const effectiveParams = params ?? {};
      const hasRootScope = Boolean(rootTable.meta.scope || config.scope);
      if (plan.serverAggregate) {
        const localColls = new Map<string, AnyCollection>();
        for (const tableDef of Object.values(view.tables)) {
          const meta = getTableMeta(tableDef as any);
          if (meta.kind !== "local" || localColls.has(meta.name)) continue;
          const rows = buildAggLocalRows(meta.name, plan.params, effectiveParams);
          const manual = createManualCollection(
            { kind: "local", name: meta.name, keyColumn: "id", getKey: (r: AnyRow) => String(r.id) },
            { id: `snap:aggparam:${view.name}:${meta.name}:${++liveSeq}`, initialRows: rows, withSchema: false },
          );
          tempManuals.push(manual);
          localColls.set(meta.name, manual.collection as AnyCollection);
        }
        const resolveScopedServer = (tableName: string): AnyCollection | undefined => {
          const tbl = tables.get(tableName);
          if (!tbl) return undefined;
          if (!hasRootScope && !tbl.meta.scope) return tbl.collection as AnyCollection;
          const ref = new IR.CollectionRef(tbl.collection as never, tableName);
          return makeTempLive(
            new BaseQueryBuilder({
              from: ref,
              fnWhere: [
                (ns: Record<string, unknown>) => {
                  const row = ns[tableName];
                  return row !== null && typeof row === "object"
                    ? isRowVisible(tableName, tbl.meta, cleanRow(row as AnyRow), effectiveSession)
                    : false;
                },
              ],
            } as never),
            `scope:${tableName}`,
          );
        };
        const aggLive = makeTempLive(
          buildServerAggregateQuery(view, resolveScopedServer, localColls),
          "agg",
        );
        const aggRows: Record<string, unknown>[] = [];
        for (const [k, row] of aggLive.entries()) {
          const aggKey = typeof k === "string" || typeof k === "number" ? String(k) : JSON.stringify(k);
          aggRows.push({ ...cleanRow(row as AnyRow), __ivmAggKey: aggKey });
        }
        return { [`__agg:${view.name}`]: aggRows };
      }
      const hasPushdown = Boolean(pushdownPreds && pushdownPreds.length > 0);
      const rootLive =
        params !== undefined ||
        plan.server.rootWhere.length > 0 ||
        plan.server.limit !== undefined ||
        hasRootScope ||
        hasPushdown
          ? makeTempLive(
              buildServerRootQuery(
                plan,
                rootTable.collection as AnyCollection,
                effectiveParams,
                hasRootScope || hasPushdown
                  ? {
                      rootFilter: (row) => {
                        const cleaned = cleanRow(row);
                        if (hasRootScope && !isRowVisible(plan.root, rootTable.meta, cleaned, effectiveSession)) {
                          return false;
                        }
                        if (hasPushdown && !evaluatePushdownPredicates(cleaned, pushdownPreds!, effectiveParams)) {
                          return false;
                        }
                        return true;
                      },
                    }
                  : undefined,
              ),
              "root",
            )
          : (rootTable.collection as AnyCollection);
      const viewProj = getProjectedColumns(view);
      const visibleRootKeys = new Set<string>();
      for (const row of rootLive.toArray) {
        const cleaned = cleanRow(row as AnyRow);
        if (!isRowVisible(plan.root, rootTable.meta, cleaned, effectiveSession)) continue;
        visibleRootKeys.add(safeKeyOf(rootTable.meta, cleaned));
        addRow(
          plan.root,
          rootTable.meta,
          cleaned,
          pickWireRow(viewProj, plan.root, cleaned, getPrivateColumns(plan.root)),
        );
      }
      const resolveTable = (name: string): AnyCollection | undefined =>
        tables.get(name)?.collection as AnyCollection | undefined;
      for (const joinSpec of plan.server.joins) {
        const rightTable = tables.get(joinSpec.table);
        if (!rightTable) continue;
        const live = makeTempLive(
          buildServerSideJoinQuery(
            plan,
            joinSpec,
            rootLive,
            resolveTable,
            effectiveParams,
          ),
          `side:${joinSpec.alias}`,
        );
        for (const row of live.toArray as AnyRow[]) {
          if (row?.__root && !visibleRootKeys.has(safeKeyOf(rootTable.meta, cleanRow(row.__root as AnyRow)))) {
            continue;
          }
          if (row?.__right) {
            const cleanedRight = cleanRow(row.__right as AnyRow);
            if (isRowVisible(joinSpec.table, rightTable.meta, cleanedRight, effectiveSession)) {
              addRow(
                joinSpec.table,
                rightTable.meta,
                cleanedRight,
                pickWireRow(viewProj, joinSpec.table, cleanedRight, getPrivateColumns(joinSpec.table)),
              );
            }
          }
        }
      }
      for (const incSpec of plan.server.includes) {
        const childTable = tables.get(incSpec.table);
        if (!childTable) continue;
        const live = makeTempLive(
          buildServerIncludeQuery(plan, incSpec, rootLive, resolveTable, effectiveParams),
          `include:${incSpec.field}`,
        );
        for (const row of live.toArray as AnyRow[]) {
          if (row?.__parent && !visibleRootKeys.has(safeKeyOf(rootTable.meta, cleanRow(row.__parent as AnyRow)))) {
            continue;
          }
          if (row?.__child) {
            const cleanedChild = cleanRow(row.__child as AnyRow);
            if (isRowVisible(incSpec.table, childTable.meta, cleanedChild, effectiveSession)) {
              addRow(
                incSpec.table,
                childTable.meta,
                cleanedChild,
                pickWireRow(viewProj, incSpec.table, cleanedChild, getPrivateColumns(incSpec.table)),
              );
            }
          }
        }
      }
    } finally {
      for (const live of tempLives.reverse()) cleanupLive(live);
      for (const manual of tempManuals.reverse()) manual.cleanup();
    }
    const result: Record<string, ReadonlyArray<Record<string, unknown>>> = {};
    for (const [name, map] of Object.entries(out)) {
      result[name] = [...map.values()];
    }
    if (!(plan.root in result)) result[plan.root] = [];
    for (const joinSpec of plan.server.joins) {
      if (!(joinSpec.table in result)) result[joinSpec.table] = [];
    }
    for (const incSpec of plan.server.includes) {
      if (!(incSpec.table in result)) result[incSpec.table] = [];
    }
    return result;
  };

  const performInsert = async (
    tableOrName: Table<any, "server", any> | string,
    row: Record<string, unknown>,
    options?: ServerMutationOptions,
  ): Promise<Record<string, unknown>> => {
    if (closed) {
      throw new Error("Server is closed");
    }
    const { tableName, table } = resolveTable(tableOrName);
    if (!table) {
      throw new IvmNotFoundError({
        message: `Unknown table ${tableName}`,
        table: tableName,
        key: "",
      });
    }
    const normalizedRow = applyTableDefaults({ __ivmTable: table.meta } as Table<any, any, any>, row);
    const key = safeKeyOf(table.meta, normalizedRow);
    const effectiveSession = options && "session" in options ? options.session : session;
    const result = await performMutation(
      tableName,
      table,
      "insert",
      key,
      normalizedRow,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      effectiveSession,
    );
    if (closed) {
      throw new Error("Server is closed");
    }
    emitEvent({
      type: "mutation",
      source: "server",
      table: tableName,
      op: "insert",
      key: result.key,
      ok: true,
    });
    return (result.row ?? normalizedRow) as Record<string, unknown>;
  };

  const insertAsync: ServerInternals["insertAsync"] = (table, row, options) =>
    enqueueMutationWithResult(() => performInsert(table, row, options));

  const server: IvmServer = {
    get closed() {
      return closed;
    },
    insert(
      tableOrName: Table<any, any, any> | string,
      row: Record<string, unknown>,
      options?: ServerMutationOptions,
    ) {
      if (closed) throw new Error("Server is closed");
      const { tableName, table } = resolveTable(tableOrName);
      if (!table) {
        throw new IvmNotFoundError({
          message: `Unknown table ${tableName}`,
          table: tableName,
          key: "",
        });
      }
      const normalizedRow = applyTableDefaults({ __ivmTable: table.meta } as Table<any, any, any>, row);
      const key = safeKeyOf(table.meta, normalizedRow);
      const authRow = normalizedRow;
      const effectiveSession = options && "session" in options ? options.session : session;
      if (!checkAuthorizeSync(tableName, table.meta, "insert", key, authRow, effectiveSession)) {
        throw makeAuthError(tableName, key);
      }
      const result = applyAuthorizedMutation(tableName, table, "insert", key, normalizedRow);
      lastRowWriter.delete(`${tableName}:${result.key}`);
      recordAndBroadcast();
      publishPubSub([{ table: tableName, op: "insert", key: result.key, ...(result.row ? { row: result.row } : {}) }]);
      emitEvent({ type: "mutation", source: "server", table: tableName, op: "insert", key: result.key, ok: true });
      return result as never;
    },
    update(
      tableOrName: Table<any, any, any> | string,
      key: string,
      row: Record<string, unknown>,
      options?: ServerMutationOptions,
    ) {
      if (closed) throw new Error("Server is closed");
      const { tableName, table } = resolveTable(tableOrName);
      if (!table) {
        throw new IvmNotFoundError({
          message: `Unknown table ${tableName}`,
          table: tableName,
          key,
        });
      }
      const effectiveSession = options && "session" in options ? options.session : session;
      if (!checkAuthorizeSync(tableName, table.meta, "update", key, row, effectiveSession)) {
        throw makeAuthError(tableName, key);
      }
      const res = applyAuthorizedMutation(tableName, table, "update", key, row);
      lastRowWriter.delete(`${tableName}:${key}`);
      recordAndBroadcast();
      publishPubSub([{ table: tableName, op: "update", key, ...(res.row ? { row: res.row } : {}) }]);
      emitEvent({ type: "mutation", source: "server", table: tableName, op: "update", key, ok: true });
    },
    delete(
      tableOrName: Table<any, any, any> | string,
      key: string,
      options?: ServerMutationOptions,
    ) {
      if (closed) throw new Error("Server is closed");
      const { tableName, table } = resolveTable(tableOrName);
      if (!table) {
        throw new IvmNotFoundError({
          message: `Unknown table ${tableName}`,
          table: tableName,
          key,
        });
      }
      const existing = table.collection.get(key);
      const authRow = existing ? cleanRow(existing as AnyRow) : undefined;
      const effectiveSession = options && "session" in options ? options.session : session;
      if (!checkAuthorizeSync(tableName, table.meta, "delete", key, authRow, effectiveSession)) {
        throw makeAuthError(tableName, key);
      }
      applyAuthorizedMutation(tableName, table, "delete", key, undefined);
      lastRowWriter.delete(`${tableName}:${key}`);
      recordAndBroadcast();
      publishPubSub([{ table: tableName, op: "delete", key }]);
      emitEvent({ type: "mutation", source: "server", table: tableName, op: "delete", key, ok: true });
    },
    stats: () => ({
      subscribeCount,
      activeCuts: cuts.size,
      lsn,
      frameCount,
      sharedArrangements: sharedArrangements.size,
      arrangementBuilds,
      optimizedViews: optimizedViewsCount,
    }),
    inspect: (): ServerInspectSnapshot => {
      const tableCounts: Record<string, number> = {};
      for (const [name, tbl] of tables) tableCounts[name] = tbl.collection.toArray.length;
      return {
        lsn,
        subscribeCount,
        frameCount,
        activeCuts: [...cuts.values()].map((cut) => cut.inspectCut()),
        tables: tableCounts,
        scheduler: {
          queuedBackgroundTasks: bgTaskQueue.length,
          inFlightBackgroundQueries: inFlightBgGlobal,
          capabilities: advertisedCapabilities,
        },
      };
    },
    attachTransport,
    close() {
      if (closed) return;
      closed = true;
      shutdownMutationWorker();
      cancelSubsetEviction();
      if (bgRefillTimer !== undefined) {
        clearTimeout(bgRefillTimer);
        bgRefillTimer = undefined;
      }
      for (const scope of [...connectionScopes.values()].reverse()) {
        runScopeTeardown(scope);
      }
      connectionScopes.clear();
      bgTaskQueue.length = 0;
      inFlightBgGlobal = 0;
      inFlightBgByClient.clear();
      try {
        unsubPubSub?.();
      } catch {
        /* ignore */
      }
      presenceRooms.clear();
      presenceOwners.clear();
      peerOwners.clear();
      pendingSubscribes.clear();
      queuedCountByTarget.clear();
      lazyLoadedKeys.clear();
      loadedSubsets.clear();
      foregroundOutbound.length = 0;
      backgroundOutbound.length = 0;
      drainingOutbound = false;
      for (const detach of [...attachedTransports.values()]) {
        try {
          detach();
        } catch {
          /* ignore */
        }
      }
      attachedTransports.clear();
      for (const cut of cuts.values()) cut.dispose();
      cuts.clear();
      for (const shared of sharedArrangements.values()) shared.cleanup();
      sharedArrangements.clear();
      recentAcks.clear();
      atomicInclusions.clear();
      lastRowWriter.clear();
      for (const table of tables.values()) table.cleanup();
    },
  };

  serverInternals.set(server, { snapshotTables, insertAsync });
  Object.defineProperty(server, "__ivmSnapshotTables", {
    value: snapshotTables,
    enumerable: false,
  });
  if (config.persistence) {
    Object.defineProperty(server, "__ivmPersistence", {
      value: config.persistence,
      enumerable: false,
    });
  }
  return server;
}
