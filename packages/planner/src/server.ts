import {
  BasicIndex,
  createLiveQueryCollection,
  deepEquals,
  type Collection,
} from "@tanstack/db";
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
  type ValidationIssue,
} from "@doeixd/uivm-core";
import type { PersistenceMutationOp, ServerPersistenceAdapter } from "./drizzle.js";
import type { IvmPubSubBridge, PubSubMutationOp } from "./pubsub.js";
import {
  cleanRow,
  createManualCollection,
  safeCleanupCollection,
  type CollectionChange,
  type ManualCollection,
} from "./collections.js";
import {
  buildServerIncludeQuery,
  buildServerRootQuery,
  buildServerSideJoinQuery,
  computeWireProjectedColumns,
  type CutPlan,
  type IncludeSpec,
  type Params,
  type SideJoinSpec,
} from "./plan.js";
import { getTableMeta, type Table, type TableMeta, type ViewDef } from "./query.js";
import type { ClientMessage, ServerMessage, Transport } from "./transport.js";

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
    };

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
  }>;
  readonly tables: Readonly<Record<string, number>>;
}

export interface ServerConfig {
  readonly transport: Transport;
  readonly views: readonly ViewDef<any, any>[];
  readonly tables:
    | readonly Table<any, any, any>[]
    | { readonly tableList: readonly Table<any, any, any>[] };
  readonly initialData?: Record<string, readonly any[]>;
  readonly session?: unknown;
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
  /** Optional zero-overhead observability / DevTools hook. */
  readonly onEvent?: (event: ServerDevEvent) => void;
}

export interface IvmServer {
  insert<Row extends object>(table: Table<Row, "server", any>, row: Row): void;
  insert(table: string, row: Record<string, unknown>): void;
  update<Row extends object>(table: Table<Row, "server", any>, key: string, row: Row): void;
  update(table: string, key: string, row: Record<string, unknown>): void;
  delete(table: Table<any, "server", any> | string, key: string): void;
  stats(): {
    subscribeCount: number;
    activeCuts: number;
    lsn: bigint;
    frameCount: number;
  };
  /** Snapshot active cuts, CutPlans, LSN, and table sizes for DevTools / telemetry. */
  inspect(): ServerInspectSnapshot;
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

interface Arrangement {
  emit: boolean;
  active: boolean;
  rootLive?: AnyCollection;
  readonly sideLives: Array<{ alias: string; live: AnyCollection }>;
  readonly includeLives: Array<{ field: string; live: AnyCollection }>;
  readonly subs: Array<() => void>;
  readonly rootRows: Map<string, AnyRow>;
  readonly sideEntries: Map<string, SideEntry>;
  readonly sideChangeToEntry: Map<string, string>;
  readonly includeEntries: Map<string, IncludeEntry>;
  readonly includeChangeToEntry: Map<string, string>;
}

const createArrangement = (): Arrangement => ({
  emit: false,
  active: true,
  sideLives: [],
  includeLives: [],
  subs: [],
  rootRows: new Map(),
  sideEntries: new Map(),
  sideChangeToEntry: new Map(),
  includeEntries: new Map(),
  includeChangeToEntry: new Map(),
});

const pickWireRow = (
  projectedColumns: Readonly<Record<string, readonly string[]>> | undefined,
  tableName: string,
  row: AnyRow,
): AnyRow => {
  const cols = projectedColumns?.[tableName];
  if (!cols || cols.length === 0) return row;
  const out: AnyRow = {};
  for (const col of cols) {
    if (col in row) out[col] = row[col];
  }
  return out;
};

class CutSession {
  private current?: Arrangement;
  private pending: RowDelta[] = [];
  private disposed = false;
  private liveCounter = 0;
  private paramEpoch = 0;
  private currentParams: Params = {};
  private limitOverride?: number;

  constructor(
    private readonly ctx: {
      readonly cutId: string;
      readonly view: ViewDef<any, any>;
      readonly plan: CutPlan;
      readonly rootMeta: TableMeta<any, any>;
      readonly tables: ReadonlyMap<string, ManualCollection<any>>;
      readonly send: (message: ServerMessage) => void;
      readonly getLsn: () => bigint;
      readonly nextLiveId: () => string;
      readonly hasRootScope: boolean;
      readonly projectedColumns?: Readonly<Record<string, readonly string[]>>;
      readonly isRowVisible: (tableName: string, meta: TableMeta<any, any>, row: AnyRow) => boolean;
    },
  ) {}

  start(params: Params = {}, paramEpoch = 0): void {
    this.paramEpoch = paramEpoch;
    this.currentParams = params;
    const arrangement = createArrangement();
    arrangement.emit = true;
    this.current = arrangement;
    this.build(arrangement, params);
    this.flush(true);
  }

  updateParams(params: Params, paramEpoch?: number): void {
    if (this.disposed) return;
    this.currentParams = params;
    if (paramEpoch !== undefined && paramEpoch >= this.paramEpoch) {
      this.paramEpoch = paramEpoch;
    }
    const oldArrangement = this.current;
    const next = createArrangement();
    next.emit = false;
    this.build(next, params);

    const diffs = oldArrangement ? this.diffArrangements(oldArrangement, next) : [];
    if (oldArrangement) {
      oldArrangement.emit = false;
      oldArrangement.active = false;
      this.cleanupArrangement(oldArrangement);
    }
    this.current = next;
    next.emit = true;
    this.pending = diffs;
    this.flush(true);
  }

  /** Incrementally expand or resize a top-K window without resetting already-mounted rows. */
  setLimit(nextLimit: number): void {
    if (this.disposed || !Number.isFinite(nextLimit)) return;
    const clamped = Math.max(1, Math.floor(nextLimit));
    if (this.limitOverride === clamped) return;
    this.limitOverride = clamped;
    const oldArrangement = this.current;
    const next = createArrangement();
    next.emit = false;
    this.build(next, this.currentParams);

    const diffs = oldArrangement ? this.diffArrangements(oldArrangement, next) : [];
    if (oldArrangement) {
      oldArrangement.emit = false;
      oldArrangement.active = false;
      this.cleanupArrangement(oldArrangement);
    }
    this.current = next;
    next.emit = true;
    this.pending = diffs;
    this.flush(true);
  }

  private makeLive(builder: unknown, tag: string): AnyCollection {
    const id = `${this.ctx.cutId}:${tag}:${++this.liveCounter}:${this.ctx.nextLiveId()}`;
    const live = createLiveQueryCollection({
      id,
      query: builder as any,
      autoIndex: "eager",
      defaultIndexType: BasicIndex,
    } as any) as unknown as AnyCollection & { startSyncImmediate(): void };
    live.startSyncImmediate();
    return live;
  }

  private build(arrangement: Arrangement, params: Params): void {
    const plan: CutPlan =
      this.limitOverride !== undefined
        ? {
            ...this.ctx.plan,
            server: {
              ...this.ctx.plan.server,
              limit: {
                count: this.limitOverride,
                overscan: this.ctx.plan.server.limit?.overscan ?? 0,
              },
            },
          }
        : this.ctx.plan;
    const rootTable = this.ctx.tables.get(plan.root);
    if (!rootTable) return;
    const rootBuilder = buildServerRootQuery(
      plan,
      rootTable.collection as AnyCollection,
      params,
      this.ctx.hasRootScope
        ? {
            rootFilter: (row) =>
              this.ctx.isRowVisible(plan.root, this.ctx.rootMeta, cleanRow(row)),
          }
        : undefined,
    );
    const rootLive = this.makeLive(rootBuilder, "root");
    arrangement.rootLive = rootLive;
    this.trackRoot(arrangement, rootLive);

    const resolveTable = (name: string): AnyCollection | undefined =>
      this.ctx.tables.get(name)?.collection as AnyCollection | undefined;

    for (const joinSpec of plan.server.joins) {
      const rightTable = this.ctx.tables.get(joinSpec.table);
      if (!rightTable) continue;
      const builder = buildServerSideJoinQuery(
        plan,
        joinSpec,
        rootLive,
        resolveTable,
        params,
      );
      const live = this.makeLive(builder, `side:${joinSpec.alias}`);
      arrangement.sideLives.push({ alias: joinSpec.alias, live });
      this.trackSide(arrangement, joinSpec, live);
    }

    for (const includeSpec of plan.server.includes) {
      const childTable = this.ctx.tables.get(includeSpec.table);
      if (!childTable) continue;
      const builder = buildServerIncludeQuery(
        plan,
        includeSpec,
        rootLive,
        resolveTable,
        params,
      );
      const live = this.makeLive(builder, `include:${includeSpec.field}`);
      arrangement.includeLives.push({ field: includeSpec.field, live });
      this.trackInclude(arrangement, includeSpec, live);
    }
  }

  private canEmit(arrangement: Arrangement): boolean {
    return arrangement.emit && arrangement.active && arrangement === this.current && !this.disposed;
  }

  private pushDelta(arrangement: Arrangement, delta: RowDelta): void {
    if (!this.canEmit(arrangement)) return;
    this.pending.push(delta);
  }

  private trackRoot(arrangement: Arrangement, live: AnyCollection): void {
    const sub = live.subscribeChanges(
      (changes: any[]) => {
        if (!arrangement.active || this.disposed) return;
        for (const change of changes) {
          const key = String(change.key);
          if (change.type === "delete") {
            const old = arrangement.rootRows.get(key);
            if (old !== undefined) {
              arrangement.rootRows.delete(key);
              this.pushDelta(arrangement, {
                path: [key],
                value: success(old),
                weight: -1,
              });
            }
            continue;
          }
          const rawFull = change.value ? cleanRow(change.value as AnyRow) : undefined;
          if (!rawFull || !this.ctx.isRowVisible(this.ctx.plan.root, this.ctx.rootMeta, rawFull)) {
            const old = arrangement.rootRows.get(key);
            if (old !== undefined) {
              arrangement.rootRows.delete(key);
              this.pushDelta(arrangement, {
                path: [key],
                value: success(old),
                weight: -1,
              });
            }
            continue;
          }
          const raw = pickWireRow(this.ctx.projectedColumns, this.ctx.plan.root, rawFull);
          const old = arrangement.rootRows.get(key);
          if (old === undefined) {
            arrangement.rootRows.set(key, raw);
            this.pushDelta(arrangement, {
              path: [key],
              value: success(raw),
              weight: 1,
            });
          } else if (!deepEquals(old, raw)) {
            arrangement.rootRows.set(key, raw);
            this.pushDelta(arrangement, {
              path: [key],
              value: success(old),
              weight: -1,
            });
            this.pushDelta(arrangement, {
              path: [key],
              value: success(raw),
              weight: 1,
            });
          }
        }
      },
      { includeInitialState: true },
    );
    arrangement.subs.push(() => unsubscribeOf(sub));
  }

  private trackSide(arrangement: Arrangement, joinSpec: SideJoinSpec, live: AnyCollection): void {
    const rightMeta = this.ctx.tables.get(joinSpec.table)?.meta;
    if (!rightMeta) return;
    const alias = joinSpec.alias;
    const sub = live.subscribeChanges(
      (changes: any[]) => {
        if (!arrangement.active || this.disposed) return;
        for (const change of changes) {
          const changeKey = String(change.key);
          const changeMapKey = `${alias}\u0000${changeKey}`;
          const rawRow = change.value ?? change.previousValue;
          const right = rawRow?.__right;
          const rowFull = right ? cleanRow(right as AnyRow) : undefined;
          if (change.type === "delete") {
            let entryKey = arrangement.sideChangeToEntry.get(changeMapKey);
            if (!entryKey && rowFull) {
              try {
                entryKey = `${alias}\u0000${String(rightMeta.getKey(rowFull))}`;
              } catch {
                /* ignore */
              }
            }
            if (!entryKey) continue;
            const entry = arrangement.sideEntries.get(entryKey);
            if (!entry) continue;
            entry.refs.delete(changeKey);
            arrangement.sideChangeToEntry.delete(changeMapKey);
            if (entry.refs.size === 0) {
              arrangement.sideEntries.delete(entryKey);
              this.pushDelta(arrangement, {
                path: ["__tables", alias, entry.key],
                value: success(entry.row),
                weight: -1,
              });
            }
            continue;
          }
          if (!rowFull || !this.ctx.isRowVisible(joinSpec.table, rightMeta, rowFull)) {
            const entryKey = arrangement.sideChangeToEntry.get(changeMapKey);
            if (entryKey) {
              const entry = arrangement.sideEntries.get(entryKey);
              if (entry) {
                entry.refs.delete(changeKey);
                arrangement.sideChangeToEntry.delete(changeMapKey);
                if (entry.refs.size === 0) {
                  arrangement.sideEntries.delete(entryKey);
                  this.pushDelta(arrangement, {
                    path: ["__tables", alias, entry.key],
                    value: success(entry.row),
                    weight: -1,
                  });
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
          const row = pickWireRow(this.ctx.projectedColumns, joinSpec.table, rowFull);
          const entryKey = `${alias}\u0000${key}`;
          const old = arrangement.sideEntries.get(entryKey);
          if (!old) {
            const entry: SideEntry = {
              alias,
              key,
              row,
              refs: new Set([changeKey]),
            };
            arrangement.sideEntries.set(entryKey, entry);
            arrangement.sideChangeToEntry.set(changeMapKey, entryKey);
            this.pushDelta(arrangement, {
              path: ["__tables", alias, key],
              value: success(row),
              weight: 1,
            });
          } else {
            old.refs.add(changeKey);
            arrangement.sideChangeToEntry.set(changeMapKey, entryKey);
            if (!deepEquals(old.row, row)) {
              const previous = old.row;
              old.row = row;
              this.pushDelta(arrangement, {
                path: ["__tables", alias, key],
                value: success(previous),
                weight: -1,
              });
              this.pushDelta(arrangement, {
                path: ["__tables", alias, key],
                value: success(row),
                weight: 1,
              });
            }
          }
        }
      },
      { includeInitialState: true },
    );
    arrangement.subs.push(() => unsubscribeOf(sub));
  }

  private trackInclude(arrangement: Arrangement, includeSpec: IncludeSpec, live: AnyCollection): void {
    const childMeta = this.ctx.tables.get(includeSpec.table)?.meta;
    if (!childMeta) return;
    const rootMeta = this.ctx.rootMeta;
    const field = includeSpec.field;
    const sub = live.subscribeChanges(
      (changes: any[]) => {
        if (!arrangement.active || this.disposed) return;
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
            let entryKey = arrangement.includeChangeToEntry.get(changeMapKey);
            if (!entryKey && parentKey !== undefined && childKey !== undefined) {
              entryKey = `${field}\u0000${parentKey}\u0000${childKey}`;
            }
            if (!entryKey) continue;
            const entry = arrangement.includeEntries.get(entryKey);
            if (!entry) continue;
            arrangement.includeEntries.delete(entryKey);
            arrangement.includeChangeToEntry.delete(changeMapKey);
            this.pushDelta(arrangement, {
              path: [entry.parentKey, field, entry.key],
              value: success(entry.row),
              weight: -1,
            });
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
            const entryKey = arrangement.includeChangeToEntry.get(changeMapKey);
            if (entryKey) {
              const entry = arrangement.includeEntries.get(entryKey);
              if (entry) {
                arrangement.includeEntries.delete(entryKey);
                arrangement.includeChangeToEntry.delete(changeMapKey);
                this.pushDelta(arrangement, {
                  path: [entry.parentKey, field, entry.key],
                  value: success(entry.row),
                  weight: -1,
                });
              }
            }
            continue;
          }
          const wireChild = pickWireRow(this.ctx.projectedColumns, includeSpec.table, cleanChild);
          const entryKey = `${field}\u0000${parentKey}\u0000${childKey}`;
          const old = arrangement.includeEntries.get(entryKey);
          if (!old) {
            const entry: IncludeEntry = {
              parentKey,
              field,
              key: childKey,
              row: wireChild,
            };
            arrangement.includeEntries.set(entryKey, entry);
            arrangement.includeChangeToEntry.set(changeMapKey, entryKey);
            this.pushDelta(arrangement, {
              path: [parentKey, field, childKey],
              value: success(wireChild),
              weight: 1,
            });
          } else {
            arrangement.includeChangeToEntry.set(changeMapKey, entryKey);
            if (!deepEquals(old.row, wireChild)) {
              const previous = old.row;
              old.row = wireChild;
              this.pushDelta(arrangement, {
                path: [parentKey, field, childKey],
                value: success(previous),
                weight: -1,
              });
              this.pushDelta(arrangement, {
                path: [parentKey, field, childKey],
                value: success(wireChild),
                weight: 1,
              });
            }
          }
        }
      },
      { includeInitialState: true },
    );
    arrangement.subs.push(() => unsubscribeOf(sub));
  }

  private diffArrangements(oldArr: Arrangement, newArr: Arrangement): RowDelta[] {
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
    for (const entry of oldArr.sideEntries.values()) {
      oldSide.set(`${entry.alias}\u0000${entry.key}`, entry);
    }
    const newSide = new Map<string, SideEntry>();
    for (const entry of newArr.sideEntries.values()) {
      newSide.set(`${entry.alias}\u0000${entry.key}`, entry);
    }
    for (const [id, oldEntry] of oldSide) {
      const newEntry = newSide.get(id);
      if (!newEntry) {
        out.push({
          path: ["__tables", oldEntry.alias, oldEntry.key],
          value: success(oldEntry.row),
          weight: -1,
        });
      } else if (!deepEquals(oldEntry.row, newEntry.row)) {
        out.push({
          path: ["__tables", oldEntry.alias, oldEntry.key],
          value: success(oldEntry.row),
          weight: -1,
        });
        out.push({
          path: ["__tables", newEntry.alias, newEntry.key],
          value: success(newEntry.row),
          weight: 1,
        });
      }
    }
    for (const [id, newEntry] of newSide) {
      if (!oldSide.has(id)) {
        out.push({
          path: ["__tables", newEntry.alias, newEntry.key],
          value: success(newEntry.row),
          weight: 1,
        });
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
        out.push({
          path: [oldEntry.parentKey, oldEntry.field, oldEntry.key],
          value: success(oldEntry.row),
          weight: -1,
        });
      } else if (!deepEquals(oldEntry.row, newEntry.row)) {
        out.push({
          path: [oldEntry.parentKey, oldEntry.field, oldEntry.key],
          value: success(oldEntry.row),
          weight: -1,
        });
        out.push({
          path: [newEntry.parentKey, newEntry.field, newEntry.key],
          value: success(newEntry.row),
          weight: 1,
        });
      }
    }
    for (const [id, newEntry] of newInclude) {
      if (!oldInclude.has(id)) {
        out.push({
          path: [newEntry.parentKey, newEntry.field, newEntry.key],
          value: success(newEntry.row),
          weight: 1,
        });
      }
    }
    return out;
  }

  flush(force = false): void {
    if (this.disposed) return;
    if (!force && this.pending.length === 0) return;
    const lsn = this.ctx.getLsn();
    const deltas = this.pending.map((delta) => makeDelta(delta, lsn));
    this.pending = [];
    const frame: DeltaFrame = {
      cutId: this.ctx.cutId,
      watermark: lsn,
      deltas,
      ...(this.paramEpoch > 0 ? { paramEpoch: this.paramEpoch } : {}),
    };
    this.ctx.send({ type: "frame", frame });
  }

  private cleanupArrangement(arrangement: Arrangement): void {
    for (const unsub of arrangement.subs.splice(0)) unsub();
    for (const include of arrangement.includeLives.splice(0).reverse()) cleanupLive(include.live);
    for (const side of arrangement.sideLives.splice(0).reverse()) cleanupLive(side.live);
    if (arrangement.rootLive) cleanupLive(arrangement.rootLive);
    arrangement.rootLive = undefined;
    arrangement.rootRows.clear();
    arrangement.sideEntries.clear();
    arrangement.sideChangeToEntry.clear();
    arrangement.includeEntries.clear();
    arrangement.includeChangeToEntry.clear();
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
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const arrangement = this.current;
    this.current = undefined;
    if (arrangement) {
      arrangement.emit = false;
      arrangement.active = false;
      this.cleanupArrangement(arrangement);
    }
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

export function createServer(config: ServerConfig): IvmServer {
  const { transport, views } = config;
  const tableDefs = Array.isArray(config.tables)
    ? config.tables
    : (config.tables as { readonly tableList: readonly Table<any, any, any>[] }).tableList;
  const tables = new Map<string, ManualCollection<any>>();
  const viewsByName = new Map<string, ViewDef<any, any>>();
  for (const view of views) viewsByName.set(view.name, view);
  for (const tableDef of tableDefs) {
    const meta = getTableMeta(tableDef);
    if (meta.kind !== "server") continue;
    if (tables.has(meta.name)) continue;
    tables.set(
      meta.name,
      createManualCollection(meta, {
        id: `ivm:server:${meta.name}`,
        initialRows: config.initialData?.[meta.name] ?? [],
      }),
    );
  }

  let lsn = 0n;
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

  const maxQueueSize = Math.max(1, config.maxQueueSize ?? 1000);
  const outbound: ServerMessage[] = [];
  let drainingOutbound = false;
  let requestClose: () => void = () => {};

  const drainOutbound = () => {
    drainingOutbound = false;
    while (!closed && outbound.length > 0) {
      const message = outbound.shift()!;
      try {
        transport.send(message);
      } catch {
        /* transport closed */
      }
    }
  };

  const send = (message: ServerMessage) => {
    if (closed) return;
    if (outbound.length >= maxQueueSize) {
      outbound.length = 0;
      requestClose();
      return;
    }
    outbound.push(message);
    frameCount++;
    if (onEventHandler && message.type === "frame") {
      emitEvent({
        type: "frame:send",
        cutId: message.frame.cutId,
        watermark: message.frame.watermark,
        deltaCount: message.frame.deltas.length,
      });
    }
    if (!drainingOutbound) {
      drainingOutbound = true;
      queueMicrotask(drainOutbound);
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
  ) => ({
    op,
    key,
    ...(row !== undefined ? { row } : {}),
    session,
  });

  const checkAuthorize = async (
    tableName: string,
    meta: TableMeta<any, any>,
    op: "insert" | "update" | "delete",
    key: string,
    row: unknown,
  ): Promise<boolean> => {
    if (meta.authorize) {
      const allowed = await meta.authorize(authorizeCtx(meta, op, key, row) as any);
      if (!allowed) return false;
    }
    if (config.authorize) {
      const allowed = await config.authorize({
        op,
        table: tableName,
        key,
        row,
        session,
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
  ): boolean => {
    if (meta.authorize) {
      const result = meta.authorize(authorizeCtx(meta, op, key, row) as any) as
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
        session,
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
  let mutationChain: Promise<void> = Promise.resolve();

  const ackCacheKey = (clientSeq: number, clientId?: string): string =>
    `${clientId ?? ""}:${clientSeq}`;

  const enqueueMutation = (fn: () => Promise<void>): void => {
    const run = async () => {
      if (closed) return;
      await fn();
    };
    mutationChain = mutationChain.then(run, run);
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
    rememberAck(ackCacheKey(clientSeq, clientId), frame);
    send({ type: "frame", frame });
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
      if (!table.collection.has(keyInput)) {
        throw new IvmNotFoundError({
          message: `Missing row ${keyInput} in table ${tableName}`,
          table: tableName,
          key: keyInput,
        });
      }
      const clean = cleanRow(validated);
      table.apply([{ type: "update", key: keyInput, value: clean }]);
      return { key: keyInput, row: clean };
    }
    if (!table.collection.has(keyInput)) {
      throw new IvmNotFoundError({
        message: `Missing row ${keyInput} in table ${tableName}`,
        table: tableName,
        key: keyInput,
      });
    }
    table.apply([{ type: "delete", key: keyInput }]);
    return { key: keyInput };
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

  const handlePresence = (msg: Extract<ClientMessage, { type: "presence" }>) => {
    if (typeof msg.room !== "string" || typeof msg.peerId !== "string") return;
    let room = presenceRooms.get(msg.room);
    if (!room) presenceRooms.set(msg.room, (room = new Map()));
    const deltas: Delta[] = [];
    if (msg.op === "leave") {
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
  ): Promise<{ key: string; row?: AnyRow }> => {
    const meta = table.meta;
    const authRow = resolveAuthRow(table, op, keyInput, rowInput);
    const authKey =
      op === "insert" && rowInput && typeof rowInput === "object"
        ? safeKeyOf(meta, rowInput as AnyRow)
        : keyInput;
    const allowed = await checkAuthorize(tableName, meta, op, authKey, authRow);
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
      const validated = validateRow(tableName, meta, safeKeyOf(meta, incoming), incoming);
      stagedKey = String(meta.getKey(validated));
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
      if (!table.collection.has(keyInput)) {
        throw new IvmNotFoundError({
          message: `Missing row ${keyInput} in table ${tableName}`,
          table: tableName,
          key: keyInput,
        });
      }
      stagedRow = cleanRow(validated);
    } else if (!table.collection.has(keyInput)) {
      throw new IvmNotFoundError({
        message: `Missing row ${keyInput} in table ${tableName}`,
        table: tableName,
        key: keyInput,
      });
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
        stagedRow = cleanRow(canonical as AnyRow);
      }
    }

    if (op === "insert") {
      table.apply([{ type: "insert", key: stagedKey, value: stagedRow! }]);
    } else if (op === "update") {
      table.apply([{ type: "update", key: stagedKey, value: stagedRow! }]);
    } else {
      table.apply([{ type: "delete", key: stagedKey }]);
    }
    const result: { key: string; row?: AnyRow } =
      stagedRow !== undefined ? { key: stagedKey, row: stagedRow } : { key: stagedKey };
    recordAndBroadcast();
    publishPubSub([
      { table: tableName, op, key: result.key, ...(result.row !== undefined ? { row: result.row } : {}) },
    ]);
    if (clientSeq !== undefined) {
      sendAck(clientSeq, tableName, result.key, true, result.row, clientId);
    }
    return result;
  };

  const handleMutateBatch = async (msg: Extract<ClientMessage, { type: "mutateBatch" }>) => {
    const cached = recentAcks.get(ackCacheKey(msg.clientSeq, msg.clientId));
    if (cached) {
      send({ type: "frame", frame: cached });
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
      );
      return;
    }
    if (msg.ops.length === 0) {
      sendAck(msg.clientSeq, "@batch", "", true, [], msg.clientId);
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
        const allowed = await checkAuthorize(op.table, meta, op.op, authKey, authRow);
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
          if (!hasInStage(op.table, tbl, op.key)) {
            throw new IvmNotFoundError({
              message: `Missing row ${op.key} in table ${op.table}`,
              table: op.table,
              key: op.key,
            });
          }
          const clean = cleanRow(validated);
          setStage(op.table, op.key, clean);
          pushChange(op.table, { type: "update", key: op.key, value: clean });
          results.push({ table: op.table, op: "update", key: op.key, row: clean });
        } else if (op.op === "delete") {
          if (!hasInStage(op.table, tbl, op.key)) {
            throw new IvmNotFoundError({
              message: `Missing row ${op.key} in table ${op.table}`,
              table: op.table,
              key: op.key,
            });
          }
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
      sendAck(msg.clientSeq, "@batch", "", true, results, msg.clientId);
    } catch (error) {
      if (closed) return;
      const first = msg.ops[0];
      emitEvent({
        type: "mutation",
        source: "client",
        table: first?.table ?? "@batch",
        op: first?.op ?? "update",
        key: first?.key ?? "",
        ok: false,
        clientSeq: msg.clientSeq,
      });
      sendAck(msg.clientSeq, "@batch", "", false, error, msg.clientId);
    }
  };

  const handleMutate = async (msg: Extract<ClientMessage, { type: "mutate" }>) => {
    const cached = recentAcks.get(ackCacheKey(msg.clientSeq, msg.clientId));
    if (cached) {
      send({ type: "frame", frame: cached });
      return;
    }
    if (typeof msg.table !== "string" || typeof msg.key !== "string") {
      sendAck(
        msg.clientSeq,
        String(msg.table ?? ""),
        String(msg.key ?? ""),
        false,
        makeValidationError(String(msg.table ?? ""), String(msg.key ?? ""), "Malformed mutation payload"),
        msg.clientId,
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
      sendAck(msg.clientSeq, msg.table, msg.key, false, error, msg.clientId);
      return;
    }
    try {
      await performMutation(msg.table, table, msg.op, msg.key, msg.row, msg.clientSeq, msg.clientId);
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
      sendAck(msg.clientSeq, msg.table, msg.key, false, error, msg.clientId);
    }
  };

  const projectedColumnsCache = new Map<string, Readonly<Record<string, readonly string[]>> | undefined>();
  const getProjectedColumns = (
    view: ViewDef<any, any>,
  ): Readonly<Record<string, readonly string[]>> | undefined => {
    if (view.plan.wireProjection !== "minimal") return undefined;
    if (!projectedColumnsCache.has(view.name)) {
      projectedColumnsCache.set(view.name, computeWireProjectedColumns(view));
    }
    return projectedColumnsCache.get(view.name);
  };

  const onMessage = transport.onMessage((msg: ClientMessage) => {
    if (closed) return;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "subscribe") {
      if (typeof msg.cutId !== "string" || typeof msg.view !== "string") return;
      subscribeCount++;
      const view = viewsByName.get(msg.view);
      if (!view) return;
      cuts.get(msg.cutId)?.dispose();
      const plan = view.plan;
      const rootTable = tables.get(plan.root);
      if (!rootTable) return;
      const cleanParams = sanitizeParams(msg.params);
      const hasRootScope = Boolean(rootTable.meta.scope || config.scope);
      const sessionCut = new CutSession({
        cutId: msg.cutId,
        view,
        plan,
        rootMeta: rootTable.meta,
        tables,
        send,
        getLsn: () => lsn,
        nextLiveId: () => `${++liveSeq}`,
        hasRootScope,
        projectedColumns: getProjectedColumns(view),
        isRowVisible: (tableName, meta, row) => isRowVisible(tableName, meta, row, session),
      });
      cuts.set(msg.cutId, sessionCut);
      emitEvent({
        type: "cut:subscribe",
        cutId: msg.cutId,
        view: view.name,
        params: cleanParams,
      });
      ensureSubsetLoaded(plan, cleanParams);
      sessionCut.start(cleanParams, typeof msg.paramEpoch === "number" ? msg.paramEpoch : 0);
    } else if (msg.type === "updateParams") {
      if (typeof msg.cutId !== "string") return;
      const cut = cuts.get(msg.cutId);
      if (cut) {
        const cleanParams = sanitizeParams(msg.params);
        emitEvent({
          type: "cut:updateParams",
          cutId: msg.cutId,
          view: cut.viewName,
          params: cleanParams,
        });
        const view = viewsByName.get(cut.viewName);
        if (view) ensureSubsetLoaded(view.plan, cleanParams);
        cut.updateParams(cleanParams, typeof msg.paramEpoch === "number" ? msg.paramEpoch : undefined);
      }
    } else if (msg.type === "setLimit") {
      if (typeof msg.cutId !== "string" || typeof msg.limit !== "number") return;
      cuts.get(msg.cutId)?.setLimit(msg.limit);
    } else if (msg.type === "unsubscribe") {
      if (typeof msg.cutId !== "string") return;
      const cut = cuts.get(msg.cutId);
      if (cut) {
        emitEvent({
          type: "cut:unsubscribe",
          cutId: msg.cutId,
          view: cut.viewName,
        });
        cut.dispose();
        cuts.delete(msg.cutId);
        scheduleSubsetEviction();
      }
    } else if (msg.type === "presence") {
      handlePresence(msg);
    } else if (msg.type === "mutate") {
      enqueueMutation(() => handleMutate(msg));
    } else if (msg.type === "mutateBatch") {
      enqueueMutation(() => handleMutateBatch(msg));
    }
  });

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
        out[name] = table.collection.toArray
          .map((row) => cleanRow(row as AnyRow))
          .filter((row) => isRowVisible(name, table.meta, row, effectiveSession));
      }
      return out;
    }
    const plan = view.plan;
    const rootTable = tables.get(plan.root);
    if (!rootTable) return {};
    const out: Record<string, Map<string, Record<string, unknown>>> = {};
    const addRow = (tableName: string, meta: TableMeta<any, any>, row: AnyRow) => {
      const cleaned = cleanRow(row);
      if (!isRowVisible(tableName, meta, cleaned, effectiveSession)) return;
      let bucket = out[tableName];
      if (!bucket) out[tableName] = bucket = new Map();
      const key = safeKeyOf(meta, cleaned);
      bucket.set(key, cleaned);
    };
    const tempLives: AnyCollection[] = [];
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
      const rootLive =
        params !== undefined ||
        plan.server.rootWhere.length > 0 ||
        plan.server.limit !== undefined ||
        hasRootScope
          ? makeTempLive(
              buildServerRootQuery(
                plan,
                rootTable.collection as AnyCollection,
                effectiveParams,
                hasRootScope
                  ? {
                      rootFilter: (row) =>
                        isRowVisible(plan.root, rootTable.meta, cleanRow(row), effectiveSession),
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
        addRow(plan.root, rootTable.meta, pickWireRow(viewProj, plan.root, cleaned));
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
              addRow(joinSpec.table, rightTable.meta, pickWireRow(viewProj, joinSpec.table, cleanedRight));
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
              addRow(incSpec.table, childTable.meta, pickWireRow(viewProj, incSpec.table, cleanedChild));
            }
          }
        }
      }
    } finally {
      for (const live of tempLives.reverse()) cleanupLive(live);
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

  const server: IvmServer = {
    insert(tableOrName: Table<any, any, any> | string, row: Record<string, unknown>) {
      const { tableName, table } = resolveTable(tableOrName);
      if (!table) {
        throw new IvmNotFoundError({
          message: `Unknown table ${tableName}`,
          table: tableName,
          key: "",
        });
      }
      const key = safeKeyOf(table.meta, row);
      const authRow = row;
      if (!checkAuthorizeSync(tableName, table.meta, "insert", key, authRow)) {
        throw makeAuthError(tableName, key);
      }
      const result = applyAuthorizedMutation(tableName, table, "insert", key, row);
      recordAndBroadcast();
      publishPubSub([{ table: tableName, op: "insert", key: result.key, ...(result.row ? { row: result.row } : {}) }]);
      emitEvent({ type: "mutation", source: "server", table: tableName, op: "insert", key: result.key, ok: true });
      return result as never;
    },
    update(
      tableOrName: Table<any, any, any> | string,
      key: string,
      row: Record<string, unknown>,
    ) {
      const { tableName, table } = resolveTable(tableOrName);
      if (!table) {
        throw new IvmNotFoundError({
          message: `Unknown table ${tableName}`,
          table: tableName,
          key,
        });
      }
      if (!checkAuthorizeSync(tableName, table.meta, "update", key, row)) {
        throw makeAuthError(tableName, key);
      }
      const res = applyAuthorizedMutation(tableName, table, "update", key, row);
      recordAndBroadcast();
      publishPubSub([{ table: tableName, op: "update", key, ...(res.row ? { row: res.row } : {}) }]);
      emitEvent({ type: "mutation", source: "server", table: tableName, op: "update", key, ok: true });
    },
    delete(tableOrName: Table<any, any, any> | string, key: string) {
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
      if (!checkAuthorizeSync(tableName, table.meta, "delete", key, authRow)) {
        throw makeAuthError(tableName, key);
      }
      applyAuthorizedMutation(tableName, table, "delete", key, undefined);
      recordAndBroadcast();
      publishPubSub([{ table: tableName, op: "delete", key }]);
      emitEvent({ type: "mutation", source: "server", table: tableName, op: "delete", key, ok: true });
    },
    stats: () => ({
      subscribeCount,
      activeCuts: cuts.size,
      lsn,
      frameCount,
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
      };
    },
    close() {
      if (closed) return;
      closed = true;
      cancelSubsetEviction();
      try {
        unsubPubSub?.();
      } catch {
        /* ignore */
      }
      presenceRooms.clear();
      lazyLoadedKeys.clear();
      loadedSubsets.clear();
      outbound.length = 0;
      drainingOutbound = false;
      try {
        onMessage();
      } catch {
        /* ignore */
      }
      for (const cut of cuts.values()) cut.dispose();
      cuts.clear();
      recentAcks.clear();
      for (const table of tables.values()) table.cleanup();
    },
  };

  requestClose = () => server.close();
  serverInternals.set(server, { snapshotTables });
  Object.defineProperty(server, "__ivmSnapshotTables", {
    value: snapshotTables,
    enumerable: false,
  });
  return server;
}
