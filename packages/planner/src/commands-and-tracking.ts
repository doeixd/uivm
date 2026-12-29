/**
 * Follow-up 6 §§4 & 8:
 * - Composed named commands (`defineCommands` / `command` / `.with(bound)` / `withCommands`)
 * - Fine-grained field-level `SubmissionTracker` (`createSubmissionTracker`, `createRowStatusSelectors`)
 * - Multi-client test harness (`createMultiClientTestApp`)
 *
 * Strictly immutable definitions with zero global mutable registries.
 */
import {
  IvmConflictError,
  IvmValidationError,
  Schema,
  createLiveValue,
  isIvmConflictError,
  type LiveValue,
} from "@doeixd/uivm-core";
import {
  isActionDef,
  validateActionSchema,
  type ActionDef,
  type ActionSchemaInput,
} from "./action.js";
import type {
  ActionResult,
  ClientDevEvent,
  IvmClient,
  MountedView,
  TxResult,
} from "./client.js";
import type { DbSchema } from "./db.js";
import {
  applyTableDefaults,
  getTableMeta,
  type Table,
  type TableInput,
  type TableOutput,
  type ViewDef,
} from "./query.js";
import { isNativeSource, type AnyTableSource } from "./sources.js";

// ---------------------------------------------------------------------------
// Shared helpers & target metadata
// ---------------------------------------------------------------------------

type AnyRow = Record<string, any>;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function tableNameOf(tableOrName: Table<any, any, any> | string): string {
  return typeof tableOrName === "string" ? tableOrName : getTableMeta(tableOrName).name;
}

function clonePlain<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => clonePlain(item)) as unknown as T;
  if (typeof value === "function") return value;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    out[k] = clonePlain(v);
  }
  return out as T;
}

function normalizePatchChanges(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key) || key.startsWith("$") || value === undefined) continue;
    out[key] = clonePlain(value);
  }
  return out;
}

export type AffectedTarget =
  | {
      readonly kind: "field";
      readonly table: string;
      readonly key: string;
      readonly field: string;
    }
  | {
      readonly kind: "row";
      readonly table: string;
      readonly key: string;
      readonly fields?: readonly string[];
    }
  | {
      readonly kind: "table";
      readonly table: string;
    };

export interface AffectsTargetHelper {
  field(tableOrName: Table<any, any, any> | string, key: string, field: string): AffectedTarget;
  row(
    tableOrName: Table<any, any, any> | string,
    key: string,
    fields?: readonly string[],
  ): AffectedTarget;
  table(tableOrName: Table<any, any, any> | string): AffectedTarget;
}

export const affectsTarget: AffectsTargetHelper = {
  field(tableOrName, key, field) {
    return { kind: "field", table: tableNameOf(tableOrName), key: String(key), field };
  },
  row(tableOrName, key, fields) {
    return fields && fields.length > 0
      ? { kind: "row", table: tableNameOf(tableOrName), key: String(key), fields: [...fields] }
      : { kind: "row", table: tableNameOf(tableOrName), key: String(key) };
  },
  table(tableOrName) {
    return { kind: "table", table: tableNameOf(tableOrName) };
  },
};

export interface AffectsTableQueryHelper {
  byId(key: string): {
    readonly kind: "row";
    readonly table: string;
    readonly key: string;
    field(fieldName: string): AffectedTarget;
    fields(...fieldNames: readonly string[]): AffectedTarget;
  };
  all(): AffectedTarget;
}

export type AffectsQueryHelper<
  TTables extends Record<string, AnyTableSource> = Record<string, AnyTableSource>,
> = {
  readonly [K in keyof TTables]: AffectsTableQueryHelper;
} & Record<string, AffectsTableQueryHelper>;

function createAffectsQueryHelper<TTables extends Record<string, AnyTableSource>>(
  tables?: TTables,
): AffectsQueryHelper<TTables> {
  const makeForTable = (tableName: string): AffectsTableQueryHelper => ({
    byId(key: string) {
      const normalizedKey = String(key);
      return {
        kind: "row",
        table: tableName,
        key: normalizedKey,
        field: (fieldName: string) => ({
          kind: "field",
          table: tableName,
          key: normalizedKey,
          field: fieldName,
        }),
        fields: (...fieldNames: readonly string[]) => ({
          kind: "row",
          table: tableName,
          key: normalizedKey,
          fields: fieldNames,
        }),
      };
    },
    all: () => ({ kind: "table", table: tableName }),
  });

  const base: Record<string, AffectsTableQueryHelper> = {};
  if (tables) {
    for (const [alias, tbl] of Object.entries(tables)) {
      if (isNativeSource(tbl)) continue;
      const name = getTableMeta(tbl as Table<any, any, any>).name;
      base[alias] = makeForTable(name);
      if (!(name in base)) base[name] = makeForTable(name);
    }
  }

  return new Proxy(base, {
    get(target, prop) {
      if (typeof prop === "string") {
        if (prop in target) return target[prop];
        return makeForTable(prop);
      }
      return undefined;
    },
  }) as AffectsQueryHelper<TTables>;
}

function dedupeTargets(targets: readonly AffectedTarget[]): AffectedTarget[] {
  const seen = new Set<string>();
  const out: AffectedTarget[] = [];
  for (const t of targets) {
    if (!t || typeof t !== "object") continue;
    if (t.kind === "field") {
      const k = `f:${t.table}\0${t.key}\0${t.field}`;
      if (!seen.has(k)) {
        seen.add(k);
        out.push({ kind: "field", table: t.table, key: t.key, field: t.field });
      }
    } else if (t.kind === "row") {
      const k = `r:${t.table}\0${t.key}`;
      if (!seen.has(k)) {
        seen.add(k);
        out.push(
          t.fields && t.fields.length > 0
            ? { kind: "row", table: t.table, key: t.key, fields: [...t.fields] }
            : { kind: "row", table: t.table, key: t.key },
        );
      }
      if (t.fields) {
        for (const f of t.fields) {
          const fk = `f:${t.table}\0${t.key}\0${f}`;
          if (!seen.has(fk)) {
            seen.add(fk);
            out.push({ kind: "field", table: t.table, key: t.key, field: f });
          }
        }
      }
    } else if (t.kind === "table") {
      const k = `t:${t.table}`;
      if (!seen.has(k)) {
        seen.add(k);
        out.push({ kind: "table", table: t.table });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Fine-grained SubmissionTracker
// ---------------------------------------------------------------------------

export type SubmissionPhase =
  | "applied"
  | "queued"
  | "sent"
  | "persisted"
  | "reconciled"
  | "rejected"
  | "conflicted";

export interface SubmissionReceipt<Output = void> {
  readonly id: string;
  readonly action: string;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly targets: readonly AffectedTarget[];
  readonly clientSeqs: readonly number[];
  readonly sessionGeneration: number;
  readonly seqOrder: number;
  /** Reactive current lifecycle phase. */
  readonly phase: LiveValue<SubmissionPhase>;
  /** Reactive failure error (rejected or conflicted), or `undefined`. */
  readonly error: LiveValue<unknown | undefined>;
  /** Reactive conflict error (`IvmConflictError`) when conflicted, or `undefined`. */
  readonly conflict: LiveValue<IvmConflictError | undefined>;
  /** Resolves once locally applied (optimistic write applied or action dispatched). */
  readonly applied: Promise<void>;
  /** Resolves once durably queued offline or handed to live transport. */
  readonly queued: Promise<void>;
  /** Resolves once server acknowledges persistence (never resolves while offline-queued). */
  readonly persisted: Promise<Output>;
  /** Resolves once reconciled with authoritative server watermark (or rejects on error/conflict). */
  readonly settled: Promise<Output>;
  when(state: "applied" | "queued" | "settled" | "persisted" | "reconciled"): Promise<any>;
  then<TResult1 = Output, TResult2 = never>(
    onfulfilled?: ((value: Output) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2>;
  catch<TResult = never>(
    onrejected?: ((reason: any) => TResult | PromiseLike<TResult>) | null,
  ): Promise<Output | TResult>;
}

export interface SubmissionTrackerOptions {
  /** Maximum retained terminal receipts in bounded history. Defaults to `200`. */
  readonly maxHistory?: number;
}

export interface TrackSubmissionSpec {
  readonly action: string;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly targets?: readonly AffectedTarget[];
}

export interface PendingSelectors {
  any(): boolean;
  table(tableOrName: Table<any, any, any> | string): boolean;
  row(tableOrName: Table<any, any, any> | string, key: string): boolean;
  field(tableOrName: Table<any, any, any> | string, key: string, field: string): boolean;
  action(actionName: string, match?: Readonly<Record<string, unknown>>): boolean;
  view(mountedView: MountedView<any>): boolean;
}

export interface SubmissionSelectors {
  latest(
    actionName: string,
    match?: Readonly<Record<string, unknown>>,
  ): SubmissionReceipt<any> | undefined;
  forField(
    tableOrName: Table<any, any, any> | string,
    key: string,
    field: string,
  ): SubmissionReceipt<any> | undefined;
  forRow(
    tableOrName: Table<any, any, any> | string,
    key: string,
  ): SubmissionReceipt<any> | undefined;
  all(): readonly SubmissionReceipt<any>[];
}

export interface SubmissionTracker {
  readonly pending: PendingSelectors;
  readonly submissions: SubmissionSelectors;
  readonly sessionGeneration: number;
  track<Output = void>(
    spec: TrackSubmissionSpec,
    exec: (addTargets: (targets: readonly AffectedTarget[]) => void) =>
      | TxResult
      | ActionResult<Output>
      | Promise<Output>
      | Output,
  ): SubmissionReceipt<Output>;
  dispose(): void;
}

interface SignalCell<T> {
  value: T;
  readonly listeners: Set<(v: T) => void>;
  readonly live: LiveValue<T>;
  set(next: T): void;
  bump(): void;
}

function createSignalCell<T>(initial: T): SignalCell<T> {
  const listeners = new Set<(v: T) => void>();
  const cell: SignalCell<T> = {
    value: initial,
    listeners,
    live: null as unknown as LiveValue<T>,
    set(next: T) {
      if (Object.is(cell.value, next)) return;
      cell.value = next;
      for (const listener of [...listeners]) {
        try {
          listener(next);
        } catch {
          /* ignore observer errors */
        }
      }
    },
    bump() {
      for (const listener of [...listeners]) {
        try {
          listener(cell.value);
        } catch {
          /* ignore observer errors */
        }
      }
    },
  };
  (cell as { live: LiveValue<T> }).live = createLiveValue<T>(
    () => cell.value,
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    cell,
  );
  return cell;
}

function makeDeferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
  isSettled(): boolean;
} {
  let settled = false;
  let resolveFn!: (value: T) => void;
  let rejectFn!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolveFn = (v) => {
      if (settled) return;
      settled = true;
      res(v);
    };
    rejectFn = (err) => {
      if (settled) return;
      settled = true;
      rej(err);
    };
  });
  // Avoid unhandled rejection noise when caller observes reactive `.error()` / `.conflict()` instead of awaiting
  promise.catch(() => {});
  return {
    promise,
    resolve: resolveFn,
    reject: rejectFn,
    isSettled: () => settled,
  };
}

function paramsMatch(
  params: Readonly<Record<string, unknown>> | undefined,
  match: Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (!match) return true;
  if (!params) return false;
  for (const [k, expected] of Object.entries(match)) {
    if (!Object.is(params[k], expected)) return false;
  }
  return true;
}

function extractViewTableNames(mountedView: MountedView<any>): readonly string[] {
  const names = new Set<string>();
  const rawView = (mountedView as { view?: ViewDef<any, any> }).view;
  if (rawView?.plan) {
    if (rawView.plan.root) names.add(rawView.plan.root);
    for (const j of rawView.plan.server.joins) {
      if (j.kind === "server") names.add(j.table);
    }
    for (const inc of rawView.plan.server.includes) {
      if (inc.kind === "server") names.add(inc.table);
    }
  }
  if (rawView?.tables) {
    for (const tbl of Object.values(rawView.tables)) {
      try {
        const meta = getTableMeta(tbl as Table<any, any, any>);
        if (meta.kind === "server") names.add(meta.name);
      } catch {
        /* ignore non-table sources */
      }
    }
  }
  return [...names];
}

function isTxResultLike(value: unknown): value is TxResult {
  return (
    value !== null &&
    typeof value === "object" &&
    "settled" in value &&
    typeof (value as { when?: unknown }).when === "function"
  );
}

function isActionResultLike<O>(value: unknown): value is ActionResult<O> {
  return (
    value !== null &&
    typeof value === "object" &&
    "settled" in value &&
    typeof (value as { settled?: { then?: unknown } }).settled?.then === "function"
  );
}

const TRACKER_BY_CLIENT = new WeakMap<IvmClient, SubmissionTracker>();

export function getClientSubmissionTracker(client: IvmClient): SubmissionTracker | undefined {
  return TRACKER_BY_CLIENT.get(client);
}

interface InternalSubmissionRecord<Output = any> {
  readonly id: string;
  readonly action: string;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly targets: AffectedTarget[];
  readonly clientSeqs: number[];
  readonly sessionGeneration: number;
  readonly seqOrder: number;
  readonly phaseCell: SignalCell<SubmissionPhase>;
  readonly errorCell: SignalCell<unknown | undefined>;
  readonly conflictCell: SignalCell<IvmConflictError | undefined>;
  readonly appliedDef: ReturnType<typeof makeDeferred<void>>;
  readonly queuedDef: ReturnType<typeof makeDeferred<void>>;
  readonly persistedDef: ReturnType<typeof makeDeferred<Output>>;
  readonly settledDef: ReturnType<typeof makeDeferred<Output>>;
  readonly receipt: SubmissionReceipt<Output>;
  readonly autoCreated: boolean;
  terminal: boolean;
  readonly reverseTables: Set<string>;
  readonly reverseRows: Set<string>;
  readonly reverseFields: Set<string>;
  readonly reverseActions: Set<string>;
}

const rowCompositeKey = (table: string, key: string): string => `${table}\0${key}`;
const fieldCompositeKey = (table: string, key: string, field: string): string =>
  `${table}\0${key}\0${field}`;

export function createSubmissionTracker(
  client: IvmClient,
  options: SubmissionTrackerOptions = {},
): SubmissionTracker {
  const maxHistory = Math.max(1, Math.floor(options.maxHistory ?? 200));

  let sessionGeneration = 0;
  let idCounter = 0;
  let orderCounter = 0;
  let disposed = false;

  // Forward indexes: key -> Set<submissionId>
  const activeRecords = new Map<string, InternalSubmissionRecord>();
  const tableIndex = new Map<string, Set<string>>();
  const rowIndex = new Map<string, Set<string>>();
  const fieldIndex = new Map<string, Set<string>>();
  const actionIndex = new Map<string, Set<string>>();
  const seqToRecord = new Map<number, InternalSubmissionRecord>();

  // Latest outcome indexes (monotonic by seqOrder; never clobbered by older failures)
  const latestByField = new Map<string, InternalSubmissionRecord>();
  const latestByRow = new Map<string, InternalSubmissionRecord>();
  const latestByAction = new Map<string, InternalSubmissionRecord[]>();

  // Bounded terminal + active history
  const history: InternalSubmissionRecord[] = [];
  const historyCell = createSignalCell<number>(0);

  // Reactive cells
  const anyPendingCell = createSignalCell<boolean>(false);
  const tablePendingCells = new Map<string, SignalCell<boolean>>();
  const rowPendingCells = new Map<string, SignalCell<boolean>>();
  const fieldPendingCells = new Map<string, SignalCell<boolean>>();
  const actionPendingCells = new Map<string, SignalCell<number>>();

  const fieldLatestCells = new Map<string, SignalCell<SubmissionReceipt<any> | undefined>>();
  const rowLatestCells = new Map<string, SignalCell<SubmissionReceipt<any> | undefined>>();
  const actionLatestCells = new Map<string, SignalCell<number>>();

  let activeCapture: InternalSubmissionRecord | undefined;

  const getBoolCell = (
    map: Map<string, SignalCell<boolean>>,
    key: string,
    index: Map<string, Set<string>>,
  ): SignalCell<boolean> => {
    let cell = map.get(key);
    if (!cell) {
      cell = createSignalCell<boolean>((index.get(key)?.size ?? 0) > 0);
      map.set(key, cell);
    }
    return cell;
  };

  const getVersionCell = (
    map: Map<string, SignalCell<number>>,
    key: string,
  ): SignalCell<number> => {
    let cell = map.get(key);
    if (!cell) {
      cell = createSignalCell<number>(0);
      map.set(key, cell);
    }
    return cell;
  };

  const getReceiptCell = (
    map: Map<string, SignalCell<SubmissionReceipt<any> | undefined>>,
    key: string,
    source: Map<string, InternalSubmissionRecord>,
  ): SignalCell<SubmissionReceipt<any> | undefined> => {
    let cell = map.get(key);
    if (!cell) {
      cell = createSignalCell<SubmissionReceipt<any> | undefined>(source.get(key)?.receipt);
      map.set(key, cell);
    }
    return cell;
  };

  const addIndexMember = (
    index: Map<string, Set<string>>,
    key: string,
    subId: string,
    boolCells?: Map<string, SignalCell<boolean>>,
    versionCells?: Map<string, SignalCell<number>>,
  ) => {
    let set = index.get(key);
    if (!set) {
      set = new Set<string>();
      index.set(key, set);
    }
    const prevSize = set.size;
    set.add(subId);
    if (prevSize === 0 && boolCells) {
      boolCells.get(key)?.set(true);
    }
    if (versionCells) {
      const vc = versionCells.get(key);
      if (vc) vc.set(vc.value + 1);
    }
  };

  const removeIndexMember = (
    index: Map<string, Set<string>>,
    key: string,
    subId: string,
    boolCells?: Map<string, SignalCell<boolean>>,
    versionCells?: Map<string, SignalCell<number>>,
  ) => {
    const set = index.get(key);
    if (!set) return;
    if (!set.delete(subId)) return;
    if (set.size === 0) {
      index.delete(key);
      const bc = boolCells?.get(key);
      if (bc) {
        bc.set(false);
        if (bc.listeners.size === 0) boolCells?.delete(key);
      }
    }
    if (versionCells) {
      const vc = versionCells.get(key);
      if (vc) {
        vc.set(vc.value + 1);
        if (set.size === 0 && vc.listeners.size === 0) versionCells.delete(key);
      }
    }
  };

  const bumpActionOutcome = (actionName: string) => {
    const vc = actionLatestCells.get(actionName);
    if (vc) vc.set(vc.value + 1);
  };

  const indexTargets = (record: InternalSubmissionRecord, targets: readonly AffectedTarget[]) => {
    const currentGen = record.sessionGeneration === sessionGeneration;
    for (const target of targets) {
      if (target.kind === "table") {
        if (!record.reverseTables.has(target.table)) {
          record.reverseTables.add(target.table);
          if (currentGen && !record.terminal) {
            addIndexMember(tableIndex, target.table, record.id, tablePendingCells);
          }
        }
      } else if (target.kind === "row") {
        if (!record.reverseTables.has(target.table)) {
          record.reverseTables.add(target.table);
          if (currentGen && !record.terminal) {
            addIndexMember(tableIndex, target.table, record.id, tablePendingCells);
          }
        }
        const rk = rowCompositeKey(target.table, target.key);
        if (!record.reverseRows.has(rk)) {
          record.reverseRows.add(rk);
          if (currentGen && !record.terminal) {
            addIndexMember(rowIndex, rk, record.id, rowPendingCells);
          }
          if (currentGen) {
            const existingRow = latestByRow.get(rk);
            if (!existingRow || record.seqOrder >= existingRow.seqOrder) {
              latestByRow.set(rk, record);
              rowLatestCells.get(rk)?.set(record.receipt);
            }
          }
        }
        if (target.fields) {
          for (const f of target.fields) {
            const fk = fieldCompositeKey(target.table, target.key, f);
            if (!record.reverseFields.has(fk)) {
              record.reverseFields.add(fk);
              if (currentGen && !record.terminal) {
                addIndexMember(fieldIndex, fk, record.id, fieldPendingCells);
              }
              if (currentGen) {
                const existingField = latestByField.get(fk);
                if (!existingField || record.seqOrder >= existingField.seqOrder) {
                  latestByField.set(fk, record);
                  fieldLatestCells.get(fk)?.set(record.receipt);
                }
              }
            }
          }
        }
      } else if (target.kind === "field") {
        if (!record.reverseTables.has(target.table)) {
          record.reverseTables.add(target.table);
          if (currentGen && !record.terminal) {
            addIndexMember(tableIndex, target.table, record.id, tablePendingCells);
          }
        }
        const rk = rowCompositeKey(target.table, target.key);
        if (!record.reverseRows.has(rk)) {
          record.reverseRows.add(rk);
          if (currentGen && !record.terminal) {
            addIndexMember(rowIndex, rk, record.id, rowPendingCells);
          }
          if (currentGen) {
            const existingRow = latestByRow.get(rk);
            if (!existingRow || record.seqOrder >= existingRow.seqOrder) {
              latestByRow.set(rk, record);
              rowLatestCells.get(rk)?.set(record.receipt);
            }
          }
        }
        const fk = fieldCompositeKey(target.table, target.key, target.field);
        if (!record.reverseFields.has(fk)) {
          record.reverseFields.add(fk);
          if (currentGen && !record.terminal) {
            addIndexMember(fieldIndex, fk, record.id, fieldPendingCells);
          }
          if (currentGen) {
            const existingField = latestByField.get(fk);
            if (!existingField || record.seqOrder >= existingField.seqOrder) {
              latestByField.set(fk, record);
              fieldLatestCells.get(fk)?.set(record.receipt);
            }
          }
        }
      }
    }
  };

  const enforceHistoryCap = () => {
    while (history.length > maxHistory) {
      // Evict oldest terminal entry first so active in-flight records stay visible
      const idx = history.findIndex((r) => r.terminal);
      const evictIdx = idx >= 0 ? idx : 0;
      const [evicted] = history.splice(evictIdx, 1);
      if (evicted) {
        const list = latestByAction.get(evicted.action);
        if (list) {
          const pos = list.indexOf(evicted);
          if (pos >= 0) list.splice(pos, 1);
          if (list.length === 0) latestByAction.delete(evicted.action);
        }
      }
    }
    historyCell.set(historyCell.value + 1);
  };

  const createRecord = <Output>(
    spec: TrackSubmissionSpec,
    initialPhase: SubmissionPhase,
    autoCreated = false,
  ): InternalSubmissionRecord<Output> => {
    const id = `sub_${sessionGeneration}_${++idCounter}`;
    const seqOrder = ++orderCounter;
    const gen = sessionGeneration;
    const targets = dedupeTargets(spec.targets ?? []);
    const phaseCell = createSignalCell<SubmissionPhase>(initialPhase);
    const errorCell = createSignalCell<unknown | undefined>(undefined);
    const conflictCell = createSignalCell<IvmConflictError | undefined>(undefined);
    const appliedDef = makeDeferred<void>();
    const queuedDef = makeDeferred<void>();
    const persistedDef = makeDeferred<Output>();
    const settledDef = makeDeferred<Output>();
    const clientSeqs: number[] = [];

    const receipt: SubmissionReceipt<Output> = {
      id,
      action: spec.action,
      ...(spec.params ? { params: clonePlain(spec.params) } : {}),
      targets,
      clientSeqs,
      sessionGeneration: gen,
      seqOrder,
      phase: phaseCell.live,
      error: errorCell.live,
      conflict: conflictCell.live,
      applied: appliedDef.promise,
      queued: queuedDef.promise,
      persisted: persistedDef.promise,
      settled: settledDef.promise,
      when(state) {
        if (state === "applied") return appliedDef.promise;
        if (state === "queued") return queuedDef.promise;
        if (state === "persisted") return persistedDef.promise;
        return settledDef.promise;
      },
      then: (onfulfilled, onrejected) => settledDef.promise.then(onfulfilled, onrejected),
      catch: (onrejected) => settledDef.promise.catch(onrejected),
    };

    const record: InternalSubmissionRecord<Output> = {
      id,
      action: spec.action,
      ...(spec.params ? { params: receipt.params } : {}),
      targets,
      clientSeqs,
      sessionGeneration: gen,
      seqOrder,
      phaseCell,
      errorCell,
      conflictCell,
      appliedDef,
      queuedDef,
      persistedDef,
      settledDef,
      receipt,
      autoCreated,
      terminal: false,
      reverseTables: new Set(),
      reverseRows: new Set(),
      reverseFields: new Set(),
      reverseActions: new Set(),
    };

    activeRecords.set(id, record);
    anyPendingCell.set(true);

    record.reverseActions.add(spec.action);
    addIndexMember(actionIndex, spec.action, id, undefined, actionPendingCells);
    let actionHist = latestByAction.get(spec.action);
    if (!actionHist) {
      actionHist = [];
      latestByAction.set(spec.action, actionHist);
    }
    actionHist.push(record);
    bumpActionOutcome(spec.action);

    indexTargets(record, targets);

    history.push(record);
    enforceHistoryCap();

    return record;
  };

  const cleanupPendingMemberships = (record: InternalSubmissionRecord) => {
    activeRecords.delete(record.id);
    for (const seq of record.clientSeqs) {
      if (seqToRecord.get(seq) === record) seqToRecord.delete(seq);
    }
    if (record.sessionGeneration !== sessionGeneration) return;

    for (const tbl of record.reverseTables) {
      removeIndexMember(tableIndex, tbl, record.id, tablePendingCells);
    }
    for (const rk of record.reverseRows) {
      removeIndexMember(rowIndex, rk, record.id, rowPendingCells);
    }
    for (const fk of record.reverseFields) {
      removeIndexMember(fieldIndex, fk, record.id, fieldPendingCells);
    }
    for (const act of record.reverseActions) {
      removeIndexMember(actionIndex, act, record.id, undefined, actionPendingCells);
    }
    anyPendingCell.set(activeRecords.size > 0);
  };

  const notifyFieldOutcomeIfCurrent = (record: InternalSubmissionRecord) => {
    if (record.sessionGeneration !== sessionGeneration) return;
    for (const fk of record.reverseFields) {
      const existing = latestByField.get(fk);
      if (!existing || record.seqOrder >= existing.seqOrder) {
        latestByField.set(fk, record);
        const cell = fieldLatestCells.get(fk);
        if (cell) {
          if (cell.value === record.receipt) cell.bump();
          else cell.set(record.receipt);
        }
      }
    }
    for (const rk of record.reverseRows) {
      const existing = latestByRow.get(rk);
      if (!existing || record.seqOrder >= existing.seqOrder) {
        latestByRow.set(rk, record);
        const cell = rowLatestCells.get(rk);
        if (cell) {
          if (cell.value === record.receipt) cell.bump();
          else cell.set(record.receipt);
        }
      }
    }
    bumpActionOutcome(record.action);
  };

  const markPersisted = <Output>(record: InternalSubmissionRecord<Output>, value?: Output) => {
    if (record.terminal) return;
    record.appliedDef.resolve();
    record.queuedDef.resolve();
    if (record.phaseCell.value !== "reconciled") {
      record.phaseCell.set("persisted");
    }
    if (!record.persistedDef.isSettled() && value !== undefined) {
      record.persistedDef.resolve(value);
    }
    notifyFieldOutcomeIfCurrent(record);
  };

  const settleSuccess = <Output>(record: InternalSubmissionRecord<Output>, value: Output) => {
    if (record.terminal) return;
    record.terminal = true;
    record.appliedDef.resolve();
    record.queuedDef.resolve();
    if (!record.persistedDef.isSettled()) record.persistedDef.resolve(value);
    record.phaseCell.set("reconciled");
    record.errorCell.set(undefined);
    record.conflictCell.set(undefined);
    cleanupPendingMemberships(record);
    notifyFieldOutcomeIfCurrent(record);
    record.settledDef.resolve(value);
    enforceHistoryCap();
  };

  const settleFailure = (
    record: InternalSubmissionRecord,
    error: unknown,
    isConflictHint = false,
  ) => {
    if (record.terminal) return;
    record.terminal = true;
    record.appliedDef.resolve();
    record.queuedDef.resolve();
    const conflictErr = isIvmConflictError(error)
      ? error
      : isConflictHint
        ? new IvmConflictError({
            message: error instanceof Error ? error.message : String(error),
          })
        : undefined;
    record.errorCell.set(error);
    record.conflictCell.set(conflictErr);
    record.phaseCell.set(conflictErr ? "conflicted" : "rejected");
    cleanupPendingMemberships(record);
    // CRITICAL INVARIANT: A late failure from an older submission NEVER overwrites
    // a newer successful (or newer in-flight) outcome for the same field!
    notifyFieldOutcomeIfCurrent(record);
    if (!record.persistedDef.isSettled()) record.persistedDef.reject(error);
    record.settledDef.reject(error);
    enforceHistoryCap();
  };

  const resetForSession = () => {
    sessionGeneration += 1;
    activeRecords.clear();
    tableIndex.clear();
    rowIndex.clear();
    fieldIndex.clear();
    actionIndex.clear();
    seqToRecord.clear();
    latestByField.clear();
    latestByRow.clear();
    latestByAction.clear();
    history.length = 0;

    anyPendingCell.set(false);
    for (const [k, cell] of [...tablePendingCells]) {
      cell.set(false);
      if (cell.listeners.size === 0) tablePendingCells.delete(k);
    }
    for (const [k, cell] of [...rowPendingCells]) {
      cell.set(false);
      if (cell.listeners.size === 0) rowPendingCells.delete(k);
    }
    for (const [k, cell] of [...fieldPendingCells]) {
      cell.set(false);
      if (cell.listeners.size === 0) fieldPendingCells.delete(k);
    }
    for (const [k, cell] of [...actionPendingCells]) {
      cell.set(cell.value + 1);
      if (cell.listeners.size === 0) actionPendingCells.delete(k);
    }
    for (const [k, cell] of [...fieldLatestCells]) {
      cell.set(undefined);
      if (cell.listeners.size === 0) fieldLatestCells.delete(k);
    }
    for (const [k, cell] of [...rowLatestCells]) {
      cell.set(undefined);
      if (cell.listeners.size === 0) rowLatestCells.delete(k);
    }
    for (const [k, cell] of [...actionLatestCells]) {
      cell.set(cell.value + 1);
      if (cell.listeners.size === 0) actionLatestCells.delete(k);
    }
    historyCell.set(historyCell.value + 1);
  };

  const attachSeqToRecord = (record: InternalSubmissionRecord, clientSeq: number) => {
    if (!record.clientSeqs.includes(clientSeq)) {
      record.clientSeqs.push(clientSeq);
    }
    seqToRecord.set(clientSeq, record);
    if (!record.terminal) {
      const online = client.status().online;
      if (!online) {
        record.phaseCell.set("queued");
        record.queuedDef.resolve();
      } else if (record.phaseCell.value === "applied" || record.phaseCell.value === "queued") {
        record.phaseCell.set("sent");
        record.queuedDef.resolve();
      }
    }
  };

  const targetsFromMutationEvent = (
    table: string,
    op: string,
    key: string,
  ): AffectedTarget[] => {
    if (table === "@batch") {
      const out: AffectedTarget[] = [];
      for (const pair of key.split(",")) {
        const idx = pair.indexOf(":");
        if (idx > 0) {
          const tbl = pair.slice(0, idx);
          const rowKey = pair.slice(idx + 1);
          out.push({ kind: "row", table: tbl, key: rowKey });
        }
      }
      return out;
    }
    if (op === "insert" || op === "delete") {
      return [
        { kind: "row", table, key },
        { kind: "table", table },
      ];
    }
    return [{ kind: "row", table, key }];
  };

  const unsubEvents = client.subscribeEvents((event: ClientDevEvent) => {
    if (disposed) return;
    if (event.type === "session:reset") {
      resetForSession();
      return;
    }
    if (event.type === "mutation:send") {
      if (activeCapture && !activeCapture.terminal) {
        attachSeqToRecord(activeCapture, event.clientSeq);
        const inferred = targetsFromMutationEvent(event.table, event.op, event.key);
        if (activeCapture.targets.length === 0 && inferred.length > 0) {
          activeCapture.targets.push(...inferred);
          indexTargets(activeCapture, inferred);
        }
        return;
      }
      // Check if an active tracked submission without a seq matches this (table, key)
      for (const rec of activeRecords.values()) {
        if (rec.terminal || rec.clientSeqs.length > 0) continue;
        const rk = rowCompositeKey(event.table, event.key);
        if (rec.reverseRows.has(rk) || rec.reverseTables.has(event.table)) {
          attachSeqToRecord(rec, event.clientSeq);
          return;
        }
      }
      // Untracked raw client.tx mutation: auto-create a submission record!
      const targets = targetsFromMutationEvent(event.table, event.op, event.key);
      const online = client.status().online;
      const rec = createRecord<void>(
        {
          action: `${event.table}.${event.op}`,
          params: event.table === "@batch" ? { keys: event.key } : { id: event.key },
          targets,
        },
        online ? "sent" : "queued",
        true,
      );
      rec.appliedDef.resolve();
      rec.queuedDef.resolve();
      attachSeqToRecord(rec, event.clientSeq);
      return;
    }
    if (event.type === "action:send") {
      if (activeCapture && !activeCapture.terminal) {
        attachSeqToRecord(activeCapture, event.clientSeq);
        return;
      }
      for (const rec of activeRecords.values()) {
        if (!rec.terminal && rec.clientSeqs.length === 0 && rec.action === event.action) {
          attachSeqToRecord(rec, event.clientSeq);
          return;
        }
      }
      const online = client.status().online;
      const rec = createRecord<unknown>(
        { action: event.action },
        online ? "sent" : "queued",
        true,
      );
      rec.appliedDef.resolve();
      rec.queuedDef.resolve();
      attachSeqToRecord(rec, event.clientSeq);
      return;
    }
    if (event.type === "mutation:ack") {
      const rec = seqToRecord.get(event.clientSeq);
      if (!rec) return;
      if (event.ok) {
        markPersisted(rec);
        // For untracked raw mutations (including raw tx.batch), settle immediately upon ack
        if (rec.autoCreated) {
          settleSuccess(rec, undefined);
        }
      } else {
        const err = event.conflict
          ? new IvmConflictError({
              message: `Conflict on ${event.table}:${event.key}`,
              table: event.table,
              key: event.key,
            })
          : new Error(event.errorTag ?? `Mutation ${event.table}.${event.op} rejected`);
        if (rec.autoCreated) {
          settleFailure(rec, err, Boolean(event.conflict));
        }
      }
      return;
    }
    if (event.type === "action:ack") {
      const rec = seqToRecord.get(event.clientSeq);
      if (!rec) return;
      if (event.ok) {
        markPersisted(rec);
        if (rec.autoCreated) {
          settleSuccess(rec, undefined);
        }
      } else if (rec.autoCreated) {
        const err = event.conflict
          ? new IvmConflictError({
              message: `Conflict on action ${event.action}`,
              table: "@action",
              key: event.action,
            })
          : new Error(event.errorTag ?? `Action ${event.action} rejected`);
        settleFailure(rec, err, Boolean(event.conflict));
      }
    }
  });

  const unsubStatus = client.status.subscribe((status) => {
    if (disposed) return;
    for (const rec of activeRecords.values()) {
      if (rec.terminal) continue;
      if (!status.online && rec.phaseCell.value === "sent") {
        rec.phaseCell.set("queued");
      } else if (status.online && rec.phaseCell.value === "queued") {
        rec.phaseCell.set("sent");
      }
    }
  });

  const track = <Output = void>(
    spec: TrackSubmissionSpec,
    exec: (addTargets: (targets: readonly AffectedTarget[]) => void) =>
      | TxResult
      | ActionResult<Output>
      | Promise<Output>
      | Output,
  ): SubmissionReceipt<Output> => {
    const online = client.status().online;
    const record = createRecord<Output>(spec, "applied");
    const addTargets = (extra: readonly AffectedTarget[]) => {
      const normalizedExtra = dedupeTargets(extra);
      if (normalizedExtra.length === 0) return;
      record.targets.push(...normalizedExtra);
      indexTargets(record, normalizedExtra);
    };
    const prevCapture = activeCapture;
    activeCapture = record;
    let result: unknown;
    try {
      result = exec(addTargets);
    } catch (error) {
      activeCapture = prevCapture;
      settleFailure(record, error);
      return record.receipt;
    }
    activeCapture = prevCapture;

    // Optimistic write is locally applied synchronously!
    record.appliedDef.resolve();

    if (isTxResultLike(result) || isActionResultLike<Output>(result)) {
      // If no mutation:send ran yet (e.g., TanStack DB deferred mutation handler microtask
      // or offline queue), reflect offline vs live state accurately!
      if (record.phaseCell.value === "applied") {
        if (!online) {
          record.phaseCell.set("queued");
          record.queuedDef.resolve();
        } else {
          record.phaseCell.set("sent");
          record.queuedDef.resolve();
        }
      }

      result.settled.then(
        (value) => {
          settleSuccess(record, value as Output);
        },
        (err) => {
          settleFailure(record, err);
        },
      );
      return record.receipt;
    }

    if (
      result !== null &&
      (typeof result === "object" || typeof result === "function") &&
      typeof (result as PromiseLike<Output>).then === "function"
    ) {
      if (record.phaseCell.value === "applied") {
        record.phaseCell.set(online ? "sent" : "queued");
        record.queuedDef.resolve();
      }
      Promise.resolve(result as PromiseLike<Output>).then(
        (value) => settleSuccess(record, value),
        (err) => settleFailure(record, err),
      );
      return record.receipt;
    }

    // Synchronous non-promise value (e.g. local-only op)
    settleSuccess(record, result as Output);
    return record.receipt;
  };

  const pending: PendingSelectors = {
    any: () => anyPendingCell.live(),
    table: (tableOrName) => {
      const name = tableNameOf(tableOrName);
      return getBoolCell(tablePendingCells, name, tableIndex).live();
    },
    row: (tableOrName, key) => {
      const rk = rowCompositeKey(tableNameOf(tableOrName), String(key));
      return getBoolCell(rowPendingCells, rk, rowIndex).live();
    },
    field: (tableOrName, key, field) => {
      const fk = fieldCompositeKey(tableNameOf(tableOrName), String(key), field);
      return getBoolCell(fieldPendingCells, fk, fieldIndex).live();
    },
    action: (actionName, match) => {
      // Subscribe reactively to this action's version cell
      getVersionCell(actionPendingCells, actionName).live();
      const set = actionIndex.get(actionName);
      if (!set || set.size === 0) return false;
      if (!match) return true;
      for (const subId of set) {
        const rec = activeRecords.get(subId);
        if (rec && paramsMatch(rec.params, match)) return true;
      }
      return false;
    },
    view: (mountedView) => {
      // Pending view tracks potentially affected writes — strictly distinct from initial load!
      const tables = extractViewTableNames(mountedView);
      let isPending = false;
      for (const tbl of tables) {
        if (getBoolCell(tablePendingCells, tbl, tableIndex).live()) {
          isPending = true;
        }
      }
      return isPending;
    },
  };

  const submissions: SubmissionSelectors = {
    latest: (actionName, match) => {
      getVersionCell(actionLatestCells, actionName).live();
      const list = latestByAction.get(actionName);
      if (!list || list.length === 0) return undefined;
      for (let i = list.length - 1; i >= 0; i--) {
        const rec = list[i]!;
        if (rec.sessionGeneration !== sessionGeneration) continue;
        if (paramsMatch(rec.params, match)) return rec.receipt;
      }
      return undefined;
    },
    forField: (tableOrName, key, field) => {
      const fk = fieldCompositeKey(tableNameOf(tableOrName), String(key), field);
      return getReceiptCell(fieldLatestCells, fk, latestByField).live();
    },
    forRow: (tableOrName, key) => {
      const rk = rowCompositeKey(tableNameOf(tableOrName), String(key));
      return getReceiptCell(rowLatestCells, rk, latestByRow).live();
    },
    all: () => {
      historyCell.live();
      return history.map((r) => r.receipt);
    },
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    unsubEvents();
    unsubStatus();
    if (TRACKER_BY_CLIENT.get(client) === tracker) {
      TRACKER_BY_CLIENT.delete(client);
    }
  };

  const tracker: SubmissionTracker = {
    pending,
    submissions,
    get sessionGeneration() {
      return sessionGeneration;
    },
    track,
    dispose,
  };

  TRACKER_BY_CLIENT.set(client, tracker);
  client.onDispose(dispose);
  return tracker;
}

// ---------------------------------------------------------------------------
// Row-scoped status selectors helper (for Wave 2 `row()` integration)
// ---------------------------------------------------------------------------

export interface RowStatusSelectors<Row extends object = Record<string, any>> {
  pending<K extends keyof Row & string>(field?: K): boolean;
  error<K extends keyof Row & string>(field?: K): unknown | undefined;
  conflict<K extends keyof Row & string>(field?: K): IvmConflictError | undefined;
}

export function createRowStatusSelectors<Row extends object = Record<string, any>>(
  tracker: SubmissionTracker,
  tableOrName: Table<Row, any, any> | string,
  keyOrAccessor: string | (() => string | undefined),
): RowStatusSelectors<Row> {
  const resolveKey = (): string | undefined =>
    typeof keyOrAccessor === "function" ? keyOrAccessor() : keyOrAccessor;

  return {
    pending(field) {
      const key = resolveKey();
      if (key === undefined) return false;
      return field !== undefined
        ? tracker.pending.field(tableOrName, key, field)
        : tracker.pending.row(tableOrName, key);
    },
    error(field) {
      const key = resolveKey();
      if (key === undefined) return undefined;
      const receipt =
        field !== undefined
          ? tracker.submissions.forField(tableOrName, key, field)
          : tracker.submissions.forRow(tableOrName, key);
      return receipt ? receipt.error() : undefined;
    },
    conflict(field) {
      const key = resolveKey();
      if (key === undefined) return undefined;
      const receipt =
        field !== undefined
          ? tracker.submissions.forField(tableOrName, key, field)
          : tracker.submissions.forRow(tableOrName, key);
      return receipt ? receipt.conflict() : undefined;
    },
  };
}

// ---------------------------------------------------------------------------
// Composed Named Commands (`defineCommands` / `command` / `.with(bound)`)
// ---------------------------------------------------------------------------

export const COMMAND_DEF_BRAND: unique symbol = Symbol("uivm.commandDef");
const COMMAND_INVOCATION_BRAND: unique symbol = Symbol("uivm.commandInvocation");

type ForbiddenKeys<K extends PropertyKey> = [K] extends [never]
  ? unknown
  : { readonly [P in K]?: never };

type HasRequiredKeys<T> = {
  [K in keyof T]-?: {} extends Pick<T, K> ? never : K;
}[keyof T] extends never
  ? false
  : true;

export type CommandRemainingInput<Input, BoundKeys extends keyof Input> = Omit<Input, BoundKeys>;

export type CommandCallArgs<Input, BoundKeys extends keyof Input> =
  HasRequiredKeys<CommandRemainingInput<Input, BoundKeys>> extends true
    ? [input: CommandRemainingInput<Input, BoundKeys> & ForbiddenKeys<BoundKeys>]
    : [input?: CommandRemainingInput<Input, BoundKeys> & ForbiddenKeys<BoundKeys>];

export type CommandWithArg<Input, BoundKeys extends keyof Input> = Partial<
  CommandRemainingInput<Input, BoundKeys>
> &
  ForbiddenKeys<BoundKeys>;

export interface CommandInvocation<Output = any> {
  readonly [COMMAND_INVOCATION_BRAND]: true;
  readonly command: AnyCommandDef;
  readonly input: Readonly<Record<string, unknown>>;
  readonly __output?: Output;
}

export type CommandRunResult<Output = void> =
  | CommandInvocation<Output>
  | TxResult
  | ActionResult<Output>
  | Promise<Output>
  | Output;

export interface CommandExecutionContext {
  readonly client: IvmClient;
  readonly tx: IvmClient["tx"];
  readonly tracker: SubmissionTracker;
}

export interface CommandDef<
  Input extends Record<string, any> = Record<string, any>,
  Output = void,
  BoundKeys extends keyof Input = never,
> {
  readonly [COMMAND_DEF_BRAND]: true;
  readonly name: string;
  readonly bound: Readonly<Partial<Input>>;
  readonly boundKeys: ReadonlySet<string>;
  readonly inputSchema?: ActionSchemaInput<Input, any>;
  /**
   * Calling an unbound `CommandDef` inside a custom command's `run(...)`
   * produces a pure `CommandInvocation` descriptor (zero I/O at definition time!).
   */
  (...args: CommandCallArgs<Input, BoundKeys>): CommandInvocation<Output>;
  /**
   * Returns a new immutable `CommandDef` with `boundParams` pre-bound,
   * preserving the original untouched and forbidding bound-key overrides at
   * both compile time and runtime.
   */
  with<const TBound extends CommandWithArg<Input, BoundKeys>>(
    boundParams: TBound,
  ): CommandDef<Input, Output, BoundKeys | (keyof TBound & keyof Input)>;
  /** Internal execution hooks (used by `bindCommand` / `bindCommands`). */
  readonly __exec: (
    effectiveInput: Readonly<Record<string, unknown>>,
    ctx: CommandExecutionContext,
  ) => CommandRunResult<Output>;
  readonly __inferAffects: (
    effectiveInput: Readonly<Record<string, unknown>>,
  ) => readonly AffectedTarget[];
  readonly __input?: CommandRemainingInput<Input, BoundKeys>;
  readonly __output?: Output;
}

export interface AnyCommandDef {
  readonly [COMMAND_DEF_BRAND]: true;
  readonly name: string;
  readonly bound: Readonly<object>;
  readonly boundKeys: ReadonlySet<string>;
  readonly inputSchema?: ActionSchemaInput<any, any>;
  (...args: any[]): CommandInvocation<any>;
  with(boundParams: any): AnyCommandDef;
  readonly __exec: (
    effectiveInput: Readonly<Record<string, unknown>>,
    ctx: CommandExecutionContext,
  ) => CommandRunResult<any>;
  readonly __inferAffects: (
    effectiveInput: Readonly<Record<string, unknown>>,
  ) => readonly AffectedTarget[];
}

export interface BoundCommand<
  Input extends Record<string, any> = Record<string, any>,
  Output = void,
  BoundKeys extends keyof Input = never,
> {
  readonly [COMMAND_DEF_BRAND]: true;
  readonly def: CommandDef<Input, Output, BoundKeys>;
  readonly name: string;
  readonly bound: Readonly<Partial<Input>>;
  (...args: CommandCallArgs<Input, BoundKeys>): SubmissionReceipt<Output>;
  with<const TBound extends CommandWithArg<Input, BoundKeys>>(
    boundParams: TBound,
  ): BoundCommand<Input, Output, BoundKeys | (keyof TBound & keyof Input)>;
}

export interface AnyBoundCommand {
  readonly [COMMAND_DEF_BRAND]: true;
  readonly def: AnyCommandDef;
  readonly name: string;
  readonly bound: Readonly<object>;
  (...args: any[]): SubmissionReceipt<any>;
  with(boundParams: any): AnyBoundCommand;
}

export function isCommandDef(value: unknown): value is AnyCommandDef {
  return (
    typeof value === "function" &&
    (value as unknown as Record<PropertyKey, unknown>)[COMMAND_DEF_BRAND] === true &&
    "__exec" in value
  );
}

export function isBoundCommand(value: unknown): value is AnyBoundCommand {
  return (
    typeof value === "function" &&
    (value as unknown as Record<PropertyKey, unknown>)[COMMAND_DEF_BRAND] === true &&
    "def" in value
  );
}

function isCommandInvocation(value: unknown): value is CommandInvocation<any> {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as Record<PropertyKey, unknown>)[COMMAND_INVOCATION_BRAND] === true
  );
}

function assertNoBoundOverrides(
  commandName: string,
  boundKeys: ReadonlySet<string>,
  provided: unknown,
): void {
  if (!provided || typeof provided !== "object" || Array.isArray(provided)) return;
  for (const key of Object.keys(provided as Record<string, unknown>)) {
    if (boundKeys.has(key)) {
      throw new IvmValidationError({
        message: `Cannot override bound parameter "${key}" on command "${commandName}"`,
        issues: [
          {
            path: key,
            message: `Parameter "${key}" is bound and cannot be overridden`,
          },
        ],
      });
    }
  }
}

function mergeBoundAndInput(
  commandName: string,
  bound: Readonly<Record<string, unknown>>,
  boundKeys: ReadonlySet<string>,
  rawInput: unknown,
): Record<string, unknown> {
  assertNoBoundOverrides(commandName, boundKeys, rawInput);
  const callObj =
    rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
      ? clonePlain(rawInput as Record<string, unknown>)
      : {};
  const boundSnapshot = clonePlain(bound);
  return { ...callObj, ...boundSnapshot };
}

function makeCommandDef<
  Input extends Record<string, any>,
  Output,
  BoundKeys extends keyof Input = never,
>(config: {
  readonly name: string;
  readonly bound?: Readonly<Record<string, unknown>>;
  readonly boundKeys?: ReadonlySet<string>;
  readonly inputSchema?: ActionSchemaInput<Input, any>;
  readonly exec: (
    effectiveInput: Readonly<Record<string, unknown>>,
    ctx: CommandExecutionContext,
  ) => CommandRunResult<Output>;
  readonly inferAffects: (
    effectiveInput: Readonly<Record<string, unknown>>,
  ) => readonly AffectedTarget[];
}): CommandDef<Input, Output, BoundKeys> {
  const bound = Object.freeze(clonePlain(config.bound ?? {})) as Readonly<Partial<Input>>;
  const boundKeys = new Set<string>(config.boundKeys ?? Object.keys(bound));

  const invoke = ((...args: unknown[]): CommandInvocation<Output> => {
    const effective = mergeBoundAndInput(config.name, bound as Record<string, unknown>, boundKeys, args[0]);
    return {
      [COMMAND_INVOCATION_BRAND]: true,
      command: cmd as AnyCommandDef,
      input: Object.freeze(effective),
    };
  }) as unknown as CommandDef<Input, Output, BoundKeys>;

  const withFn = (boundParams: Record<string, unknown>) => {
    if (!boundParams || typeof boundParams !== "object" || Array.isArray(boundParams)) {
      throw new IvmValidationError({
        message: `command.with() on "${config.name}" requires an object of bound parameters`,
      });
    }
    assertNoBoundOverrides(config.name, boundKeys, boundParams);
    const nextBound: Record<string, unknown> = { ...(bound as Record<string, unknown>) };
    const nextKeys = new Set<string>(boundKeys);
    for (const [k, v] of Object.entries(boundParams)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      nextBound[k] = clonePlain(v);
      nextKeys.add(k);
    }
    return makeCommandDef<Input, Output, any>({
      name: config.name,
      bound: nextBound,
      boundKeys: nextKeys,
      ...(config.inputSchema ? { inputSchema: config.inputSchema } : {}),
      exec: config.exec,
      inferAffects: config.inferAffects,
    });
  };

  const cmd = Object.assign(invoke, {
    [COMMAND_DEF_BRAND]: true as const,
    bound,
    boundKeys,
    ...(config.inputSchema ? { inputSchema: config.inputSchema } : {}),
    with: withFn,
    __exec: config.exec,
    __inferAffects: config.inferAffects,
  });
  Object.defineProperty(cmd, "name", {
    value: config.name,
    configurable: true,
    enumerable: true,
  });

  return cmd as CommandDef<Input, Output, BoundKeys>;
}

function normalizeCommandSchema<T>(
  schema: ActionSchemaInput<T, any> | undefined,
): ActionSchemaInput<T, any> | undefined {
  if (!schema || (typeof schema !== "object" && typeof schema !== "function")) return undefined;
  if ("~standard" in schema) return schema;
  if (Schema.isSchema(schema)) {
    return Schema.toStandardSchemaV1(schema as any) as unknown as ActionSchemaInput<T, any>;
  }
  return schema;
}

function validateInputSyncOrAsync<T>(
  schema: ActionSchemaInput<T, any> | undefined,
  value: unknown,
  label: string,
): { readonly sync: true; readonly value: T } | { readonly sync: false; readonly promise: Promise<T> } {
  const normalized = normalizeCommandSchema(schema);
  if (!normalized) return { sync: true, value: value as T };
  const standard =
    (typeof normalized === "object" || typeof normalized === "function") &&
    normalized !== null &&
    "~standard" in normalized
      ? (normalized as { "~standard": { validate(v: unknown): any } })["~standard"]
      : undefined;
  if (standard && typeof standard.validate === "function") {
    const raw = standard.validate(value);
    if (raw && typeof raw.then === "function") {
      return {
        sync: false,
        promise: validateActionSchema(normalized, value, label),
      };
    }
    if (raw && "issues" in raw && raw.issues) {
      const issues: Array<{ readonly path?: string; readonly message: string }> = (
        Array.isArray(raw.issues) ? raw.issues : [raw.issues]
      ).map((issue: any) => {
        const msg = issue && typeof issue.message === "string" ? issue.message : String(issue);
        const path = Array.isArray(issue?.path)
          ? issue.path
              .map((seg: any) =>
                seg && typeof seg === "object" && "key" in seg ? String(seg.key) : String(seg),
              )
              .filter(Boolean)
              .join(".")
          : undefined;
        return path ? { path, message: msg } : { message: msg };
      });
      throw new IvmValidationError({
        message: `Validation failed for ${label}: ${issues.map((i) => i.message).join("; ")}`,
        ...(issues.length > 0 ? { issues } : {}),
      });
    }
    return {
      sync: true,
      value: (raw && "value" in raw ? raw.value : value) as T,
    };
  }
  return {
    sync: false,
    promise: validateActionSchema(normalized, value, label),
  };
}

export interface CustomCommandConfig<
  Input extends Record<string, any> = Record<string, any>,
  Output = void,
  TTables extends Record<string, AnyTableSource> = Record<string, AnyTableSource>,
> {
  readonly name?: string;
  readonly input?: ActionSchemaInput<Input, any>;
  readonly affects?: (ctx: {
    readonly input: Input;
    readonly q: AffectsQueryHelper<TTables>;
    readonly target: AffectsTargetHelper;
  }) => readonly AffectedTarget[];
  readonly run: (input: Input, ctx: CommandExecutionContext) => CommandRunResult<Output>;
}

/**
 * Defines a reusable custom command (composable with `.with(...)`, optional
 * Standard/Effect Schema input validation, and automatic or explicit `affects`).
 */
export function command<
  Input extends Record<string, any> = Record<string, any>,
  Output = void,
  TTables extends Record<string, AnyTableSource> = Record<string, AnyTableSource>,
>(
  config: CustomCommandConfig<Input, Output, TTables>,
  tables?: TTables,
): CommandDef<Input, Output, never> {
  const qHelper = createAffectsQueryHelper(tables);
  return makeCommandDef<Input, Output, never>({
    name: config.name ?? "command",
    ...(config.input ? { inputSchema: config.input } : {}),
    exec: (effectiveInput, ctx) => config.run(effectiveInput as Input, ctx),
    inferAffects: (effectiveInput) => {
      if (config.affects) {
        return config.affects({
          input: effectiveInput as Input,
          q: qHelper,
          target: affectsTarget,
        });
      }
      return [];
    },
  });
}

/** Wraps an existing UIVM server `ActionDef` as a composable `CommandDef`. */
export function commandFromAction<
  Input extends Record<string, any>,
  Output,
>(
  actionDef: ActionDef<Input, Output>,
  options?: {
    readonly affects?: (ctx: {
      readonly input: Input;
      readonly q: AffectsQueryHelper;
      readonly target: AffectsTargetHelper;
    }) => readonly AffectedTarget[];
  },
): CommandDef<Input, Output, never> {
  const qHelper = createAffectsQueryHelper();
  return makeCommandDef<Input, Output, never>({
    name: actionDef.name,
    ...(actionDef.input ? { inputSchema: actionDef.input } : {}),
    exec: (effectiveInput, ctx) => ctx.client.action(actionDef, effectiveInput as Input),
    inferAffects: (effectiveInput) =>
      options?.affects
        ? options.affects({
            input: effectiveInput as Input,
            q: qHelper,
            target: affectsTarget,
          })
        : [],
  });
}

// ---------------------------------------------------------------------------
// Generated CRUD commands for a DbSchema
// ---------------------------------------------------------------------------

export type TableCrudCommands<
  Row extends object,
  InputRow extends object = Row,
> = {
  readonly create: CommandDef<Partial<Row> | Partial<InputRow>, void, never>;
  readonly patch: CommandDef<
    { readonly id: string; readonly changes: Partial<Row> },
    void,
    never
  >;
  readonly update: CommandDef<
    { readonly id: string; readonly update: (row: Readonly<Row>) => Row },
    void,
    never
  >;
  readonly delete: CommandDef<{ readonly id: string }, void, never>;
};

export type DbCrudCommands<TTables extends Record<string, AnyTableSource>> = {
  readonly [K in keyof TTables as TTables[K] extends Table<any, any, any>
    ? K
    : never]: TTables[K] extends Table<infer Row, any, infer InputRow>
    ? TableCrudCommands<Row, InputRow>
    : never;
};

function createTableCrudCommands<Row extends object, InputRow extends object>(
  alias: string,
  tbl: Table<Row, any, InputRow>,
): TableCrudCommands<Row, InputRow> {
  const meta = getTableMeta(tbl);
  const tableName = meta.name;

  const createCmd = makeCommandDef<Partial<Row> | Partial<InputRow>, void, never>({
    name: `${alias}.create`,
    exec: (effectiveInput, ctx) => {
      const prepared = applyTableDefaults(meta, effectiveInput);
      return ctx.tx.insert(tbl, prepared as Partial<Row>);
    },
    inferAffects: (effectiveInput) => {
      const prepared = applyTableDefaults(meta, effectiveInput);
      const key = String(meta.getKey(prepared as Row));
      const fields = Object.keys(prepared).filter((k) => !k.startsWith("$"));
      const targets: AffectedTarget[] = [{ kind: "table", table: tableName }];
      if (key && key !== "undefined" && key !== "null") {
        targets.push({ kind: "row", table: tableName, key, fields });
      }
      return targets;
    },
  });

  const patchCmd = makeCommandDef<
    { readonly id: string; readonly changes: Partial<Row> },
    void,
    never
  >({
    name: `${alias}.patch`,
    exec: (effectiveInput, ctx) => {
      const id = String(effectiveInput.id ?? "");
      if (!id) {
        throw new IvmValidationError({
          message: `Command "${alias}.patch" requires a non-empty "id"`,
          table: tableName,
          issues: [{ path: "id", message: "id is required" }],
        });
      }
      const normalized = normalizePatchChanges(effectiveInput.changes);
      return ctx.tx.patch(tbl, id, normalized as Partial<Row>);
    },
    inferAffects: (effectiveInput) => {
      const id = String(effectiveInput.id ?? "");
      if (!id) return [];
      const normalized = normalizePatchChanges(effectiveInput.changes);
      const keys = Object.keys(normalized);
      if (keys.length === 0) {
        return [{ kind: "row", table: tableName, key: id }];
      }
      return keys.map((field) => ({
        kind: "field" as const,
        table: tableName,
        key: id,
        field,
      }));
    },
  });

  const updateCmd = makeCommandDef<
    { readonly id: string; readonly update: (row: Readonly<Row>) => Row },
    void,
    never
  >({
    name: `${alias}.update`,
    exec: (effectiveInput, ctx) => {
      const id = String(effectiveInput.id ?? "");
      const updater = effectiveInput.update;
      if (!id || typeof updater !== "function") {
        throw new IvmValidationError({
          message: `Command "${alias}.update" requires "id" and an "update" function`,
          table: tableName,
        });
      }
      return ctx.tx.update(tbl, id, updater as (row: Readonly<Row>) => Row);
    },
    inferAffects: (effectiveInput) => {
      const id = String(effectiveInput.id ?? "");
      return id ? [{ kind: "row", table: tableName, key: id }] : [];
    },
  });

  const deleteCmd = makeCommandDef<{ readonly id: string }, void, never>({
    name: `${alias}.delete`,
    exec: (effectiveInput, ctx) => {
      const id = String(effectiveInput.id ?? "");
      if (!id) {
        throw new IvmValidationError({
          message: `Command "${alias}.delete" requires a non-empty "id"`,
          table: tableName,
          issues: [{ path: "id", message: "id is required" }],
        });
      }
      return ctx.tx.delete(tbl, id);
    },
    inferAffects: (effectiveInput) => {
      const id = String(effectiveInput.id ?? "");
      return id
        ? [
            { kind: "row", table: tableName, key: id },
            { kind: "table", table: tableName },
          ]
        : [{ kind: "table", table: tableName }];
    },
  });

  return Object.freeze({
    create: createCmd,
    patch: patchCmd,
    update: updateCmd,
    delete: deleteCmd,
  });
}

export type CommandTree = {
  readonly [key: string]: AnyCommandDef | ActionDef<any, any> | CommandTree;
};

type MergeCommandTrees<Base, Extra> = {
  readonly [K in keyof Base | keyof Extra]: K extends keyof Extra
    ? K extends keyof Base
      ? Extra[K] extends AnyCommandDef | ActionDef<any, any>
        ? Extra[K]
        : Base[K] extends AnyCommandDef | ActionDef<any, any>
          ? Extra[K]
          : MergeCommandTrees<Base[K], Extra[K]>
      : Extra[K]
    : K extends keyof Base
      ? Base[K]
      : never;
};

function renameCommandDef<T extends AnyCommandDef>(cmd: T, fullName: string): T {
  return makeCommandDef({
    name: fullName,
    bound: cmd.bound as Record<string, unknown>,
    boundKeys: cmd.boundKeys,
    ...(cmd.inputSchema ? { inputSchema: cmd.inputSchema } : {}),
    exec: cmd.__exec,
    inferAffects: cmd.__inferAffects,
  }) as unknown as T;
}

function mergeCommandTreesRuntime(
  base: Record<string, unknown>,
  extra: Record<string, unknown>,
  prefix = "",
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(base)) {
    out[k] = v;
  }
  for (const [k, v] of Object.entries(extra)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    const fullName = prefix ? `${prefix}.${k}` : k;
    if (isCommandDef(v)) {
      out[k] = v.name === "command" ? renameCommandDef(v, fullName) : renameCommandDef(v, fullName);
    } else if (isActionDef(v)) {
      out[k] = commandFromAction(v);
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      const existing = out[k];
      const existingObj =
        existing && typeof existing === "object" && !isCommandDef(existing) && !isActionDef(existing)
          ? (existing as Record<string, unknown>)
          : {};
      out[k] = mergeCommandTreesRuntime(existingObj, v as Record<string, unknown>, fullName);
    }
  }
  return Object.freeze(out);
}

export interface DefineCommandsBuilderContext<TTables extends Record<string, AnyTableSource>> {
  readonly a: DbCrudCommands<TTables>;
  readonly command: <Input extends Record<string, any> = Record<string, any>, Output = void>(
    config: CustomCommandConfig<Input, Output, TTables>,
  ) => CommandDef<Input, Output, never>;
  /** Alias for `command` matching Follow-up 6 §4 examples. */
  readonly action: <Input extends Record<string, any> = Record<string, any>, Output = void>(
    config: CustomCommandConfig<Input, Output, TTables>,
  ) => CommandDef<Input, Output, never>;
  readonly q: AffectsQueryHelper<TTables>;
}

/**
 * Generates immutable CRUD commands for every writable table in `db`,
 * optionally extended with composed/custom named commands — without mutating
 * `db` or any global registry.
 */
export function defineCommands<
  TTables extends Record<string, AnyTableSource>,
  TCustom extends CommandTree = Record<never, never>,
>(
  db: Pick<DbSchema<TTables>, "tables">,
  builder?: (ctx: DefineCommandsBuilderContext<TTables>) => TCustom,
): MergeCommandTrees<DbCrudCommands<TTables>, TCustom> {
  const crud: Record<string, TableCrudCommands<any, any>> = {};
  for (const [alias, tbl] of Object.entries(db.tables)) {
    if (isNativeSource(tbl)) continue;
    crud[alias] = createTableCrudCommands(alias, tbl as Table<any, any, any>);
  }
  const frozenCrud = Object.freeze(crud) as DbCrudCommands<TTables>;
  if (!builder) {
    return frozenCrud as unknown as MergeCommandTrees<DbCrudCommands<TTables>, TCustom>;
  }
  const cmdHelper = <Input extends Record<string, any> = Record<string, any>, Output = void>(
    config: CustomCommandConfig<Input, Output, TTables>,
  ) => command<Input, Output, TTables>(config, db.tables);
  const custom = builder({
    a: frozenCrud,
    command: cmdHelper,
    action: cmdHelper,
    q: createAffectsQueryHelper(db.tables),
  });
  return mergeCommandTreesRuntime(
    frozenCrud as unknown as Record<string, unknown>,
    custom as unknown as Record<string, unknown>,
  ) as MergeCommandTrees<DbCrudCommands<TTables>, TCustom>;
}

type TablesOfDb<TDb> = TDb extends { readonly tables: infer T extends Record<string, AnyTableSource> }
  ? T
  : never;

/**
 * Returns a new extended schema with typed `.commands` / `.actions` attached,
 * preserving the original `db` completely untouched (no global mutation).
 */
export function withCommands<
  TDb extends DbSchema<any>,
  TCustom extends CommandTree = Record<never, never>,
>(
  db: TDb,
  builder?: (ctx: DefineCommandsBuilderContext<TablesOfDb<TDb>>) => TCustom,
): TDb & {
  readonly commands: MergeCommandTrees<DbCrudCommands<TablesOfDb<TDb>>, TCustom>;
  readonly actions: MergeCommandTrees<DbCrudCommands<TablesOfDb<TDb>>, TCustom>;
} {
  const commands = defineCommands(
    db as Pick<DbSchema<TablesOfDb<TDb>>, "tables">,
    builder,
  );
  const extended = Object.create(Object.getPrototypeOf(db));
  Object.defineProperties(extended, Object.getOwnPropertyDescriptors(db));
  Object.defineProperty(extended, "commands", {
    value: commands,
    enumerable: true,
    configurable: false,
  });
  Object.defineProperty(extended, "actions", {
    value: commands,
    enumerable: true,
    configurable: false,
  });
  return extended;
}

// ---------------------------------------------------------------------------
// Binding commands to a live IvmClient + SubmissionTracker
// ---------------------------------------------------------------------------

export type BoundCommandTree<T> = {
  readonly [K in keyof T]: T[K] extends CommandDef<infer In, infer Out, infer BK>
    ? BoundCommand<In, Out, BK>
    : T[K] extends ActionDef<infer In, infer Out>
      ? BoundCommand<In extends Record<string, any> ? In : Record<string, any>, Out, never>
      : T[K] extends Record<string, any>
        ? BoundCommandTree<T[K]>
        : T[K];
};

function unwrapInvocationChain(
  cmd: AnyCommandDef,
  effectiveInput: Readonly<Record<string, unknown>>,
  ctx: CommandExecutionContext,
): {
  readonly inferredTargets: AffectedTarget[];
  readonly execute: () => TxResult | ActionResult<any> | Promise<any> | any;
} {
  const targets: AffectedTarget[] = [...cmd.__inferAffects(effectiveInput)];

  // Execute the top-level command; if it returns a CommandInvocation descriptor,
  // inspect its targets too (auto-inferring patch fields from composed commands!)
  // and execute it under the SAME unified submission receipt!
  const runStep = (
    currentCmd: AnyCommandDef,
    currentInput: Readonly<Record<string, unknown>>,
    depth: number,
  ): {
    readonly targets: AffectedTarget[];
    readonly leaf: () => TxResult | ActionResult<any> | Promise<any> | any;
  } => {
    if (depth > 16) {
      throw new Error(`Command composition depth exceeded for "${cmd.name}"`);
    }
    const result = currentCmd.__exec(currentInput, ctx);
    if (isCommandInvocation(result)) {
      const innerCmd = result.command;
      const innerInput = result.input;
      const innerValidation = validateInputSyncOrAsync(
        innerCmd.inputSchema,
        innerInput,
        `command "${innerCmd.name}"`,
      );
      if (!innerValidation.sync) {
        return {
          targets: [...innerCmd.__inferAffects(innerInput)],
          leaf: () =>
            innerValidation.promise.then((validatedInner) => {
              const next = innerCmd.__exec(validatedInner as Record<string, unknown>, ctx);
              if (isCommandInvocation(next)) {
                const sub = runStep(next.command, next.input, depth + 1);
                return sub.leaf();
              }
              return isTxResultLike(next) || isActionResultLike(next) ? next.settled : next;
            }),
        };
      }
      const validatedInner = innerValidation.value as Record<string, unknown>;
      const innerTargets = innerCmd.__inferAffects(validatedInner);
      const next = runStep(innerCmd, validatedInner, depth + 1);
      return {
        targets: [...innerTargets, ...next.targets],
        leaf: next.leaf,
      };
    }
    return {
      targets: [],
      leaf: () => result,
    };
  };

  // Pre-evaluate pure invocation chains so `targets` are registered synchronously
  // BEFORE `tracker.track(...)` dispatches to `client.tx`!
  // Note: for leaf CRUD commands, `cmd.__exec` actually calls `ctx.tx.*`, so we
  // ONLY pre-evaluate non-leaf composed commands when we execute inside `track` OR
  // we detect whether `cmd` is a leaf CRUD command vs custom command.
  return {
    inferredTargets: targets,
    execute: () => {
      const step = runStep(cmd, effectiveInput, 0);
      return step.leaf();
    },
  };
}

/**
 * Binds a single `CommandDef` (or `ActionDef`) to a live `IvmClient` and
 * `SubmissionTracker`. Returns a callable `BoundCommand` that also supports
 * immutable `.with(boundParams)` chaining.
 */
export function bindCommand<
  Input extends Record<string, any>,
  Output,
  BoundKeys extends keyof Input = never,
>(
  client: IvmClient,
  def: CommandDef<Input, Output, BoundKeys>,
  tracker?: SubmissionTracker,
): BoundCommand<Input, Output, BoundKeys>;
export function bindCommand(
  client: IvmClient,
  def: AnyCommandDef,
  tracker?: SubmissionTracker,
): AnyBoundCommand;
export function bindCommand(
  client: IvmClient,
  def: AnyCommandDef,
  tracker: SubmissionTracker = getClientSubmissionTracker(client) ?? createSubmissionTracker(client),
): AnyBoundCommand {
    const execBound = ((...args: unknown[]): SubmissionReceipt<any> => {
    // 1. Reject bound-key override synchronously & capture effective input snapshot
    //    AT INVOCATION TIME (so a later route change can never retarget an in-flight command!)
    const effectiveInput = mergeBoundAndInput(
      def.name,
      def.bound as Record<string, unknown>,
      def.boundKeys,
      args[0],
    );
    const frozenInput = Object.freeze(effectiveInput);

    // 2. Validate effective input against schema (sync when possible!)
    let validatedSync: Record<string, unknown> | undefined;
    let validationPromise: Promise<Record<string, unknown>> | undefined;
    try {
      const check = validateInputSyncOrAsync(def.inputSchema, frozenInput, `command "${def.name}"`);
      if (check.sync) {
        validatedSync = check.value as Record<string, unknown>;
      } else {
        validationPromise = check.promise as Promise<Record<string, unknown>>;
      }
    } catch (validationError) {
      return tracker.track<any>(
        {
          action: def.name,
          params: frozenInput,
          targets: def.__inferAffects(frozenInput),
        },
        () => {
          throw validationError;
        },
      );
    }

    const ctx: CommandExecutionContext = {
      client,
      tx: client.tx,
      tracker,
    };

    if (validationPromise) {
      return tracker.track<any>(
        {
          action: def.name,
          params: frozenInput,
          targets: def.__inferAffects(frozenInput),
        },
        (addTargets) =>
          validationPromise!.then((validated) => {
            const chain = unwrapInvocationChain(def, validated, ctx);
            if (chain.inferredTargets.length > 0) addTargets(chain.inferredTargets);
            const res = chain.execute();
            return isTxResultLike(res) || isActionResultLike(res) ? res.settled : res;
          }),
      );
    }

    // 3. Collect explicit + composed patch targets synchronously BEFORE dispatching
    const topTargets = [...def.__inferAffects(validatedSync!)];

    // Check if `def` is a custom composed command that returns a pure CommandInvocation
    // (we can safely invoke its `run` to unwrap pure descriptors; leaf CRUD commands
    // directly invoke `ctx.tx`, so we track directly).
    const execWrapper = (): TxResult | ActionResult<any> | Promise<any> | any => {
      const res = def.__exec(validatedSync!, ctx);
      if (isCommandInvocation(res)) {
        // Resolve nested invocation chain cleanly
        let current: CommandInvocation<any> = res;
        let depth = 0;
        while (depth < 16) {
          depth++;
          const innerCmd = current.command;
          const innerCheck = validateInputSyncOrAsync(
            innerCmd.inputSchema,
            current.input,
            `command "${innerCmd.name}"`,
          );
          if (!innerCheck.sync) {
            return innerCheck.promise.then((validatedInner) => {
              const innerRes = innerCmd.__exec(validatedInner as Record<string, unknown>, ctx);
              return isTxResultLike(innerRes) || isActionResultLike(innerRes)
                ? innerRes.settled
                : innerRes;
            });
          }
          const innerValidated = innerCheck.value as Record<string, unknown>;
          const innerRes = innerCmd.__exec(innerValidated, ctx);
          if (isCommandInvocation(innerRes)) {
            current = innerRes;
            continue;
          }
          return innerRes as TxResult | ActionResult<any> | Promise<any> | any;
        }
        throw new Error(`Command composition depth exceeded for "${def.name}"`);
      }
      return res;
    };

    // Peek at composed target inference using a dry proxy `ctx` ONLY if topTargets is empty
    // and the command doesn't touch `ctx.tx` directly (pure descriptor composition like
    // `run: ({ id, done }) => a.issues.patch({ id, changes: { done, status } })`).
    let combinedTargets = topTargets;
    let preEvaluatedInvocation: CommandInvocation<any> | undefined;
    if (topTargets.length === 0) {
      let touchedLiveCtx = false;
      const dryCtx: CommandExecutionContext = {
        get client(): IvmClient {
          touchedLiveCtx = true;
          throw new Error("__dry_abort__");
        },
        get tx(): IvmClient["tx"] {
          touchedLiveCtx = true;
          throw new Error("__dry_abort__");
        },
        get tracker(): SubmissionTracker {
          touchedLiveCtx = true;
          throw new Error("__dry_abort__");
        },
      };
      try {
        const dryRes = def.__exec(validatedSync!, dryCtx);
        if (!touchedLiveCtx && isCommandInvocation(dryRes)) {
          preEvaluatedInvocation = dryRes;
          combinedTargets = [...dryRes.command.__inferAffects(dryRes.input)];
        }
      } catch (err) {
        if (!(err instanceof Error && err.message === "__dry_abort__")) {
          // Real synchronous error from user's `run` -> let `tracker.track` record it cleanly
        }
      }
    }

    if (preEvaluatedInvocation) {
      const capturedInvocation = preEvaluatedInvocation;
      return tracker.track<any>(
        {
          action: def.name,
          params: validatedSync!,
          targets: combinedTargets,
        },
        () => {
          let current: CommandInvocation<any> = capturedInvocation;
          let depth = 0;
          while (depth < 16) {
            depth++;
            const innerCmd = current.command;
            const innerCheck = validateInputSyncOrAsync(
              innerCmd.inputSchema,
              current.input,
              `command "${innerCmd.name}"`,
            );
            if (!innerCheck.sync) {
              return innerCheck.promise.then((validatedInner) => {
                const innerRes = innerCmd.__exec(validatedInner as Record<string, unknown>, ctx);
                return isTxResultLike(innerRes) || isActionResultLike(innerRes)
                  ? innerRes.settled
                  : innerRes;
              });
            }
            const innerRes = innerCmd.__exec(innerCheck.value as Record<string, unknown>, ctx);
            if (isCommandInvocation(innerRes)) {
              current = innerRes;
              continue;
            }
            return innerRes as TxResult | ActionResult<any> | Promise<any> | any;
          }
          throw new Error(`Command composition depth exceeded for "${def.name}"`);
        },
      );
    }

    return tracker.track<any>(
      {
        action: def.name,
        params: validatedSync!,
        targets: combinedTargets,
      },
      execWrapper,
    );
  }) as unknown as AnyBoundCommand;

  const boundWith = (boundParams: Record<string, unknown>) => {
    const narrowed = def.with(boundParams as any);
    return bindCommand(client, narrowed, tracker);
  };

  const bound = Object.assign(execBound, {
    [COMMAND_DEF_BRAND]: true as const,
    def,
    bound: def.bound,
    with: boundWith,
  });
  Object.defineProperty(bound, "name", {
    value: def.name,
    configurable: true,
    enumerable: true,
  });
  return bound as AnyBoundCommand;
}

/**
 * Recursively binds a `CommandTree` (created via `defineCommands`) to a live
 * `IvmClient` and `SubmissionTracker`.
 */
export function bindCommands<T extends CommandTree>(
  client: IvmClient,
  commands: T,
  tracker: SubmissionTracker = getClientSubmissionTracker(client) ?? createSubmissionTracker(client),
): BoundCommandTree<T> {
  const visit = (node: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      if (isCommandDef(v)) {
        out[k] = bindCommand(client, v, tracker);
      } else if (isActionDef(v)) {
        out[k] = bindCommand(client, commandFromAction(v), tracker);
      } else if (v && typeof v === "object" && !Array.isArray(v)) {
        out[k] = visit(v as Record<string, unknown>);
      } else {
        out[k] = v;
      }
    }
    return Object.freeze(out);
  };
  return visit(commands as unknown as Record<string, unknown>) as BoundCommandTree<T>;
}
