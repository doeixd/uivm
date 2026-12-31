import type { Table } from "./query.js";
import type { TxResult } from "./client.js";

export interface AtomicInteger {
  readonly min: number;
  readonly max: number;
  readonly maxStep: number;
  readonly writes: "atomic-only";
}

export type AtomicColumns<Row> = {
  readonly [K in keyof Row as Row[K] extends number ? K : never]?: AtomicInteger
};
export type AtomicEnabled<K extends string = string> = { readonly __atomicFields: K };
export type AtomicTable = Table<any, "server", any> & AtomicEnabled;
export type AtomicChanges<T extends AtomicEnabled> = Partial<Record<T["__atomicFields"], AtomicAdd>>;
export interface AtomicAdd { readonly add: number }
export type AtomicTx = TxResult & {
  readonly operationId: string;
  /** Re-submit this exact intent, never a fresh increment. */
  retry(): AtomicTx;
};
export interface AtomicOperation {
  readonly operationId: string;
  readonly state: "pending" | "applied" | "duplicate" | "rejected" | "uncertain";
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly retryable: boolean;
  readonly affectedRows: number;
}

export const atomic = {
  integer(options: Partial<AtomicInteger> = {}): AtomicInteger {
    const { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER, maxStep = Number.MAX_SAFE_INTEGER } = options;
    if (![min, max, maxStep].every(Number.isSafeInteger) || min > max || maxStep < 1 ||
        (options.writes !== undefined && options.writes !== "atomic-only")) {
      throw new RangeError("Invalid atomic integer bounds");
    }
    return Object.freeze({ min, max, maxStep, writes: "atomic-only" });
  },
  add(add: number): AtomicAdd {
    if (!Number.isSafeInteger(add) || !add) throw new RangeError("Expected a nonzero safe integer");
    return { add };
  },
};

export type AtomicStep = { table: string; key: string; changes: Record<string, AtomicAdd> };
export interface AtomicWire {
  operationId: string;
  authority: string;
  steps: AtomicStep[];
}

export function addFields(row: Record<string, any>, changes: AtomicStep["changes"],
    rules: Readonly<Record<string, AtomicInteger>> | undefined) {
  if (!rules || !changes || typeof changes !== "object" || Array.isArray(changes) || !Object.keys(changes).length) return;
  const next = { ...row };
  for (const [name, op] of Object.entries(changes)) {
    if (!Object.hasOwn(rules, name) || !Object.hasOwn(row, name) || !op || typeof op !== "object" ||
        Object.keys(op).length !== 1 || !Number.isSafeInteger(op.add) || !op.add || !Number.isSafeInteger(row[name])) return;
    const { min, max, maxStep } = rules[name]!;
    const n = row[name] + op.add;
    if (!Number.isSafeInteger(n) || Math.abs(op.add) > maxStep || n < min || n > max) return;
    next[name] = n;
  }
  return next;
}
