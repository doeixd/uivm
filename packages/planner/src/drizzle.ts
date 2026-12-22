/**
 * Optional Drizzle ORM integration helpers (structural, zero drizzle-orm
 * dependency so core @doeixd/uivm-planner stays lean).
 */
import {
  parseLoadSubsetOptions,
  parseOrderByExpression,
  parseWhereExpression,
  type LoadSubsetOptions,
  type ParsedOrderBy,
  type SimpleComparison,
} from "@tanstack/db";
import { table, type Table, type TableOptions } from "./query.js";

export interface DrizzleTableOptions<Row extends object, InputRow extends object = Row>
  extends TableOptions<Row, InputRow> {
  /** Override the table name when the Drizzle table object does not expose one structurally. */
  readonly name?: string;
}

function inferDrizzleTableName(pgTable: unknown): string | undefined {
  if (!pgTable || typeof pgTable !== "object") return undefined;
  const tableRecord = pgTable as Record<PropertyKey, unknown>;
  const candidates: unknown[] = [
    tableRecord[Symbol.for("drizzle:Name")],
    tableRecord[Symbol.for("drizzle:name")],
    (tableRecord["_"] as { name?: unknown } | undefined)?.name,
    tableRecord["name"],
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return undefined;
}

function inferDrizzlePrimaryKey(pgTable: unknown): string | undefined {
  if (!pgTable || typeof pgTable !== "object") return undefined;
  for (const [name, value] of Object.entries(pgTable as Record<string, unknown>)) {
    if (name.startsWith("_") || name.startsWith("$")) continue;
    if (
      value &&
      typeof value === "object" &&
      (value as { primary?: unknown }).primary === true
    ) {
      return name;
    }
  }
  return undefined;
}

/**
 * Derive a typed `@doeixd/uivm-planner` server table descriptor from a Drizzle table
 * object (e.g. `pgTable(...)`). `pgTable` itself is not imported at runtime.
 */
export function tableFromDrizzle<
  TTable extends { readonly $inferSelect: object; readonly $inferInsert?: object },
>(
  pgTable: TTable,
  options?: DrizzleTableOptions<
    TTable["$inferSelect"],
    TTable["$inferInsert"] extends object ? TTable["$inferInsert"] : TTable["$inferSelect"]
  >,
): Table<
  TTable["$inferSelect"],
  "server",
  TTable["$inferInsert"] extends object ? TTable["$inferInsert"] : TTable["$inferSelect"]
> {
  const name = options?.name ?? inferDrizzleTableName(pgTable);
  if (!name) {
    throw new TypeError(
      "tableFromDrizzle could not infer a table name; pass options.name explicitly",
    );
  }
  const inferredKey = options?.keyColumn ?? inferDrizzlePrimaryKey(pgTable) ?? "id";
  return table<
    TTable["$inferSelect"],
    TTable["$inferInsert"] extends object ? TTable["$inferInsert"] : TTable["$inferSelect"]
  >(name, {
    ...(options ?? {}),
    keyColumn: options?.keyColumn ?? (inferredKey as keyof TTable["$inferSelect"] & string),
  });
}

export interface DrizzleWhereAst {
  readonly op: string;
  readonly args: ReadonlyArray<unknown>;
}

const WHERE_HANDLERS = new Proxy(
  {},
  {
    get(_target, name) {
      if (typeof name !== "string") return undefined;
      return (...args: unknown[]): DrizzleWhereAst => ({ op: name, args });
    },
  },
) as Record<string, (...args: Array<any>) => DrizzleWhereAst>;

/** Convert a TanStack DB WHERE expression into a Drizzle-friendly operator AST. */
export function drizzleWhereAst(
  expression: Parameters<typeof parseWhereExpression>[0],
): DrizzleWhereAst | unknown | null {
  return parseWhereExpression(expression, { handlers: WHERE_HANDLERS });
}

/** Convert a TanStack DB ORDER BY expression into simple sort specs. */
export function drizzleOrderBy(orderBy: Parameters<typeof parseOrderByExpression>[0]): Array<ParsedOrderBy> {
  return parseOrderByExpression(orderBy);
}

export interface DrizzleLoadSubsetPlan {
  readonly filters: Array<SimpleComparison>;
  readonly sorts: Array<ParsedOrderBy>;
  readonly limit?: number;
}

/** Map TanStack DB loadSubset options into Drizzle-friendly filters/sorts/limit. */
export function drizzleLoadSubset(options: LoadSubsetOptions | undefined): DrizzleLoadSubsetPlan {
  const parsed = parseLoadSubsetOptions(options);
  return {
    filters: parsed.filters,
    sorts: parsed.sorts,
    ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
  };
}

export { parseWhereExpression, parseOrderByExpression, parseLoadSubsetOptions };
export type { LoadSubsetOptions, ParsedOrderBy, SimpleComparison };

// ---------------------------------------------------------------------------
// Zero-boilerplate Drizzle write-through & transactional persistence adapter
// ---------------------------------------------------------------------------

export interface PersistenceMutationOp {
  readonly table: string;
  readonly op: "insert" | "update" | "delete";
  readonly key: string;
  readonly row?: Record<string, unknown>;
}

export interface SubsetLoadRequest {
  readonly table: string;
  readonly params: Record<string, readonly unknown[]>;
  readonly limit?: number;
}

/**
 * Pluggable persistence contract consumed by `createServer({ persistence })`.
 * Runs inside the server's serialized mutation pipeline before broadcasting deltas
 * so DB errors roll back cleanly without leaking uncommitted rows to clients.
 */
export interface ServerPersistenceAdapter {
  /**
   * Persist one or more mutations atomically (in a SQL transaction for `tx.batch`).
   * Optionally return a map of `${table}:${key}` -> canonical persisted row (e.g. DB defaults).
   */
  persist(
    ops: readonly PersistenceMutationOp[],
  ):
    | void
    | Readonly<Record<string, Record<string, unknown>>>
    | Promise<void | Readonly<Record<string, Record<string, unknown>>>>;
  /** Optional full initial hydration helper for `createServer({ initialData })`. */
  loadInitial?():
    | Record<string, readonly Record<string, unknown>[]>
    | Promise<Record<string, readonly Record<string, unknown>[]>>;
  /** Optional lazy subset loader invoked when a cut subscribes on a table. */
  loadSubset?(
    req: SubsetLoadRequest,
  ): readonly Record<string, unknown>[] | Promise<readonly Record<string, unknown>[]>;
}

export interface DrizzleTableBinding<Row extends Record<string, unknown> = Record<string, unknown>> {
  /** Drizzle table object (`sqliteTable(...)` / `pgTable(...)`). */
  readonly table: Record<string, any>;
  /** Primary key column name on the Drizzle table (auto-inferred if omitted). */
  readonly keyColumn?: string;
  /** Optional row transform before writing to Drizzle (e.g. boolean -> int). */
  readonly toDbRow?: (row: Row) => Record<string, unknown>;
  /** Optional row transform after reading from Drizzle. */
  readonly fromDbRow?: (dbRow: Record<string, unknown>) => Row;
}

export interface DrizzleDbLike {
  select(): any;
  insert(table: any): any;
  update(table: any): any;
  delete(table: any): any;
  transaction?<T>(fn: (tx: DrizzleDbLike) => T | Promise<T>): T | Promise<T>;
}

export interface DrizzlePersistenceOptions {
  /** Drizzle `eq(column, value)` helper from `drizzle-orm` (required for update/delete/subset WHERE). */
  readonly eq: (column: any, value: unknown) => unknown;
  /** Optional Drizzle `inArray(column, values)` helper for multi-value subset loading. */
  readonly inArray?: (column: any, values: readonly unknown[]) => unknown;
  /** Optional Drizzle `and(...conditions)` helper for compound subset predicates. */
  readonly and?: (...conditions: readonly unknown[]) => unknown;
}

async function execQuery<T = unknown>(q: any): Promise<T> {
  if (!q) return undefined as T;
  if (typeof q.all === "function") return q.all() as T;
  if (typeof q.run === "function") return q.run() as T;
  return (await q) as T;
}

/**
 * Creates a drop-in, zero-boilerplate transactional Drizzle ORM persistence adapter
 * for `createServer({ persistence })`:
 * - Supports both synchronous (`better-sqlite3`) and async (`pg`, `libsql`, `neon`) Drizzle clients
 * - Executes `tx.batch` inside a real SQL `db.transaction(...)` when supported
 * - Provides `loadInitial()` and lazy `loadSubset({ table, params, limit })` out of the box!
 */
export function createDrizzlePersistence(
  db: DrizzleDbLike,
  bindings: Readonly<Record<string, DrizzleTableBinding<any> | Record<string, any>>>,
  options: DrizzlePersistenceOptions,
): ServerPersistenceAdapter {
  const resolved = new Map<
    string,
    {
      readonly table: Record<string, any>;
      readonly keyColumn: string;
      readonly toDbRow: (row: Record<string, unknown>) => Record<string, unknown>;
      readonly fromDbRow: (row: Record<string, unknown>) => Record<string, unknown>;
    }
  >();

  for (const [name, raw] of Object.entries(bindings)) {
    const isBinding = raw && typeof raw === "object" && "table" in raw && typeof raw.table === "object";
    const tbl = isBinding ? (raw as DrizzleTableBinding).table : (raw as Record<string, any>);
    const keyColumn =
      (isBinding ? (raw as DrizzleTableBinding).keyColumn : undefined) ??
      inferDrizzlePrimaryKey(tbl) ??
      "id";
    resolved.set(name, {
      table: tbl,
      keyColumn,
      toDbRow: (isBinding && (raw as DrizzleTableBinding).toDbRow) || ((r) => r),
      fromDbRow: (isBinding && (raw as DrizzleTableBinding).fromDbRow) || ((r) => r),
    });
  }

  const applyOps = async (runner: DrizzleDbLike, ops: readonly PersistenceMutationOp[]) => {
    const returned: Record<string, Record<string, unknown>> = {};
    for (const item of ops) {
      const entry = resolved.get(item.table);
      if (!entry) continue;
      const pkCol = entry.table[entry.keyColumn];
      if (item.op === "delete") {
        const q = runner.delete(entry.table).where(options.eq(pkCol, item.key));
        await execQuery(q);
      } else if (item.op === "insert" && item.row) {
        const values = entry.toDbRow(item.row);
        const ins = runner.insert(entry.table).values(values);
        if (typeof ins.returning === "function") {
          const rows = await execQuery<Record<string, unknown>[]>(ins.returning());
          if (Array.isArray(rows) && rows[0]) {
            returned[`${item.table}:${item.key}`] = entry.fromDbRow(rows[0]);
          }
        } else {
          await execQuery(ins);
        }
      } else if (item.op === "update" && item.row) {
        const values = entry.toDbRow(item.row);
        const upd = runner.update(entry.table).set(values).where(options.eq(pkCol, item.key));
        if (typeof upd.returning === "function") {
          const rows = await execQuery<Record<string, unknown>[]>(upd.returning());
          if (Array.isArray(rows) && rows[0]) {
            returned[`${item.table}:${item.key}`] = entry.fromDbRow(rows[0]);
          }
        } else {
          await execQuery(upd);
        }
      }
    }
    return Object.keys(returned).length > 0 ? returned : undefined;
  };

  return {
    async persist(ops) {
      if (ops.length === 0) return;
      if (ops.length > 1 && typeof db.transaction === "function") {
        return db.transaction((tx) => applyOps(tx, ops));
      }
      return applyOps(db, ops);
    },

    async loadInitial() {
      const out: Record<string, readonly Record<string, unknown>[]> = {};
      for (const [name, entry] of resolved) {
        const rows = await execQuery<Record<string, unknown>[]>(db.select().from(entry.table));
        out[name] = Array.isArray(rows) ? rows.map(entry.fromDbRow) : [];
      }
      return out;
    },

    async loadSubset({ table: tableName, params, limit }) {
      const entry = resolved.get(tableName);
      if (!entry) return [];
      const conditions: unknown[] = [];
      for (const [paramKey, values] of Object.entries(params)) {
        if (!Array.isArray(values) || values.length === 0) continue;
        const colName = paramKey.includes(".") ? paramKey.slice(paramKey.lastIndexOf(".") + 1) : paramKey;
        const col = entry.table[colName];
        if (!col) continue;
        if (values.length === 1) {
          conditions.push(options.eq(col, values[0]));
        } else if (options.inArray) {
          conditions.push(options.inArray(col, values));
        }
      }
      let query = db.select().from(entry.table);
      if (conditions.length === 1) {
        query = query.where(conditions[0]);
      } else if (conditions.length > 1 && options.and) {
        query = query.where(options.and(...conditions));
      }
      if (limit !== undefined && typeof query.limit === "function") {
        query = query.limit(limit);
      }
      const rows = await execQuery<Record<string, unknown>[]>(query);
      return Array.isArray(rows) ? rows.map(entry.fromDbRow) : [];
    },
  };
}
