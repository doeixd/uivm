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
import type { CompiledPlanBundle } from "./optimizer.js";
import type { AtomicColumns, AtomicEnabled, AtomicInteger } from "./atomic.js";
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

type DrizzleSource = { readonly $inferSelect: object; readonly $inferInsert?: object };
type DrizzleInput<T extends DrizzleSource> =
  T["$inferInsert"] extends object ? T["$inferInsert"] : T["$inferSelect"];

/**
 * Derive a typed `@doeixd/uivm-planner` server table descriptor from a Drizzle table
 * object (e.g. `pgTable(...)`). `pgTable` itself is not imported at runtime.
 */
export function tableFromDrizzle<T extends DrizzleSource, const Fields extends string>(
  pgTable: T,
  options: DrizzleTableOptions<T["$inferSelect"], DrizzleInput<T>> & {
    readonly atomic: Record<Fields, AtomicInteger> &
      Record<Exclude<Fields, keyof AtomicColumns<T["$inferSelect"]>>, never>;
  },
): Table<T["$inferSelect"], "server", DrizzleInput<T>> & AtomicEnabled<Fields>;
export function tableFromDrizzle<T extends DrizzleSource>(
  pgTable: T,
  options?: DrizzleTableOptions<T["$inferSelect"], DrizzleInput<T>>,
): Table<T["$inferSelect"], "server", DrizzleInput<T>>;
export function tableFromDrizzle<TTable extends DrizzleSource>(
  pgTable: TTable,
  options?: DrizzleTableOptions<TTable["$inferSelect"], DrizzleInput<TTable>>,
): Table<TTable["$inferSelect"], "server", DrizzleInput<TTable>> {
  const name = options?.name ?? inferDrizzleTableName(pgTable);
  if (!name) {
    throw new TypeError(
      "tableFromDrizzle could not infer a table name; pass options.name explicitly",
    );
  }
  const inferredKey = options?.keyColumn ?? inferDrizzlePrimaryKey(pgTable) ?? "id";
  return table<TTable["$inferSelect"], DrizzleInput<TTable>>(name, {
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
  /** Optional column allowlist (e.g. from `selectColumnsForView(compiledPlans, viewName, tableName)`). */
  readonly columns?: readonly string[];
}

/**
 * Resolves the minimal SQL `SELECT` column list for `(viewName, tableName)` from
 * a build-time `CompiledPlanBundle`. Returns `undefined` when no closed projection
 * is available (callers fall back to selecting all table columns).
 */
export function selectColumnsForView(
  compiledPlans: CompiledPlanBundle | undefined,
  viewName: string,
  tableName: string,
): readonly string[] | undefined {
  if (!compiledPlans || compiledPlans.protocolVersion !== 1) return undefined;
  const fromSql = compiledPlans.sqlProjections?.[viewName]?.[tableName];
  if (Array.isArray(fromSql) && fromSql.length > 0) return fromSql;
  const viewPlan = compiledPlans.views?.[viewName];
  if (viewPlan && viewPlan.wireProjection === "minimal") {
    const cols = viewPlan.projectedColumns?.[tableName];
    if (Array.isArray(cols) && cols.length > 0) return cols;
  }
  return undefined;
}

/**
 * Pluggable persistence contract consumed by `createServer({ persistence })`.
 * Runs inside the server's serialized mutation pipeline before broadcasting deltas
 * so DB errors roll back cleanly without leaking uncommitted rows to clients.
 */
export interface ServerPersistenceAdapter {
  /** Optional receipt + compare-and-commit capability. Ordinary persist is insufficient. */
  readonly atomic?: import("./atomic-store.js").AtomicStore | import("./atomic-store.js").AtomicSnapshotStore;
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
  select(fields?: Record<string, any>): any;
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

function assertValidPersistOps(ops: readonly PersistenceMutationOp[]): void {
  for (const item of ops) {
    if (!item || typeof item !== "object") {
      throw new TypeError("Invalid persistence mutation op");
    }
    if (item.op !== "insert" && item.op !== "update" && item.op !== "delete") {
      throw new TypeError(`Unsupported persistence op: ${String((item as { op?: unknown }).op)}`);
    }
    if (
      (item.op === "insert" || item.op === "update") &&
      (!item.row || typeof item.row !== "object" || Array.isArray(item.row))
    ) {
      throw new TypeError(`Persistence op "${item.op}" requires a row object`);
    }
  }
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
      assertValidPersistOps(ops);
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

    async loadSubset({ table: tableName, params, limit, columns }) {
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
      let selectMap: Record<string, any> | undefined;
      if (Array.isArray(columns) && columns.length > 0) {
        selectMap = {};
        if (entry.table[entry.keyColumn]) {
          selectMap[entry.keyColumn] = entry.table[entry.keyColumn];
        }
        for (const colName of columns) {
          if (entry.table[colName]) selectMap[colName] = entry.table[colName];
        }
        if (Object.keys(selectMap).length === 0) selectMap = undefined;
      }
      let query = (selectMap ? db.select(selectMap) : db.select()).from(entry.table);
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

// ---------------------------------------------------------------------------
// Zero-boilerplate synchronous SQLite persistence adapter (node:sqlite /
// better-sqlite3 / bun:sqlite) with structural Drizzle table introspection
// ---------------------------------------------------------------------------

export interface SqliteStatementLike {
  run(...params: any[]): unknown;
  all(...params: any[]): Record<string, unknown>[];
  get?(...params: any[]): Record<string, unknown> | undefined;
}

/**
 * Structural synchronous SQLite database interface satisfied by Node 22+
 * `node:sqlite` (`DatabaseSync`), `better-sqlite3`, and `bun:sqlite`.
 */
export interface SqliteSyncLike {
  exec(sql: string): unknown;
  prepare(sql: string): SqliteStatementLike;
}

export type SqliteForeignKeyAction =
  | "cascade"
  | "restrict"
  | "no action"
  | "set null"
  | "set default";

export interface SqliteColumnReferenceSpec {
  readonly table: string;
  readonly column: string;
  readonly onDelete?: SqliteForeignKeyAction;
  readonly onUpdate?: SqliteForeignKeyAction;
}

export interface SqliteColumnSpec {
  /** JS property name on the UIVM row. */
  readonly prop: string;
  /** SQLite column name (defaults to `prop`). */
  readonly name?: string;
  /** SQLite affinity type (`TEXT`, `INTEGER`, `REAL`, `BLOB`). */
  readonly sqlType?: "TEXT" | "INTEGER" | "REAL" | "BLOB";
  readonly primary?: boolean;
  readonly notNull?: boolean;
  readonly isBoolean?: boolean;
  readonly isJson?: boolean;
  /** Optional inline foreign key reference (`REFERENCES <table>(<column>) [ON DELETE ...] [ON UPDATE ...]`). */
  readonly references?: SqliteColumnReferenceSpec;
}

export interface SqliteTableBinding<Row extends Record<string, unknown> = Record<string, unknown>> {
  /** Drizzle `sqliteTable(...)` object OR explicit `{ tableName, columns }` spec. */
  readonly table?: Record<string, any>;
  /** Explicit SQL table name (overrides inferred Drizzle table name or binding key). */
  readonly tableName?: string;
  /** Primary key property or SQL column name (auto-inferred if omitted). */
  readonly keyColumn?: string;
  /** Explicit column specs (overrides or replaces structural Drizzle introspection). */
  readonly columns?: readonly SqliteColumnSpec[];
  /** Optional row transform before writing to SQLite. */
  readonly toDbRow?: (row: Row) => Record<string, unknown>;
  /** Optional row transform after reading from SQLite. */
  readonly fromDbRow?: (dbRow: Record<string, unknown>) => Row;
}

export interface CreateSqlitePersistenceOptions {
  /**
   * When `true`, executes `CREATE TABLE IF NOT EXISTS ...` for all bound tables
   * immediately using column metadata inferred from Drizzle `sqliteTable` objects
   * or explicit column specs. Defaults to `false`.
   */
  readonly autoMigrate?: boolean;
  /** Enable `PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;` on init. Defaults to `false`. */
  readonly wal?: boolean;
}

export interface SqlitePersistenceAdapter extends ServerPersistenceAdapter {
  readonly atomic?: import("./atomic-store.js").AtomicStore;
  /** Synchronous initial hydration for `createServer({ initialData })`. */
  loadInitial(): Record<string, readonly Record<string, unknown>[]>;
  /** Executes `CREATE TABLE IF NOT EXISTS` for every bound table. */
  ensureTables(): void;
  /**
   * Inserts seed rows using `INSERT OR IGNORE` only for tables that currently have 0 rows.
   * Returns `true` if at least one table was seeded.
   */
  seedIfEmpty(data: Readonly<Record<string, readonly Record<string, unknown>[]>>): boolean;
}

const SQL_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const UNSAFE_ROW_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const hasOwn = Object.prototype.hasOwnProperty;

function assertSqlIdentifier(ident: unknown, kind: string): string {
  if (typeof ident !== "string" || !SQL_IDENT_RE.test(ident)) {
    throw new TypeError(`Invalid SQLite ${kind} identifier: ${String(ident)}`);
  }
  return ident;
}

function quoteSqlIdent(ident: string): string {
  return `"${ident}"`;
}

function sanitizeRowObject(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(input)) {
    if (UNSAFE_ROW_KEYS.has(key)) continue;
    out[key] = input[key];
  }
  return out;
}

function isDrizzleTableLike(obj: Record<PropertyKey, unknown>): boolean {
  return (
    obj[Symbol.for("drizzle:IsDrizzleTable")] === true ||
    Symbol.for("drizzle:Name") in obj ||
    Symbol.for("drizzle:name") in obj ||
    Symbol.for("drizzle:Columns") in obj
  );
}

function isDrizzleColumnLike(obj: unknown): boolean {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  const rec = obj as Record<string, unknown>;
  return (
    typeof rec.columnType === "string" ||
    typeof rec.dataType === "string" ||
    typeof rec.getSQLType === "function" ||
    typeof rec.primary === "boolean" ||
    typeof rec.notNull === "boolean"
  );
}

function inferSqliteColumnAffinity(col: Record<string, unknown>): "TEXT" | "INTEGER" | "REAL" | "BLOB" {
  if (typeof col.sqlType === "string") {
    const upper = col.sqlType.toUpperCase();
    if (upper === "INTEGER" || upper === "REAL" || upper === "BLOB" || upper === "TEXT") {
      return upper;
    }
  }
  if (typeof col.getSQLType === "function") {
    const sqlLower = String((col.getSQLType as () => unknown)()).toLowerCase();
    if (sqlLower.includes("int") || sqlLower.includes("bool")) return "INTEGER";
    if (
      sqlLower.includes("real") ||
      sqlLower.includes("floa") ||
      sqlLower.includes("doub") ||
      sqlLower.includes("num")
    ) {
      return "REAL";
    }
    if (sqlLower.includes("blob") || sqlLower.includes("bin")) return "BLOB";
    if (sqlLower.includes("text") || sqlLower.includes("char") || sqlLower.includes("clob")) {
      return "TEXT";
    }
  }
  if (typeof col.columnType === "string") {
    const colLower = col.columnType.toLowerCase();
    if (colLower.includes("bool") || colLower.includes("int") || colLower.includes("timestamp")) {
      return "INTEGER";
    }
    if (colLower.includes("real") || colLower.includes("float") || colLower.includes("double")) {
      return "REAL";
    }
    if (colLower.includes("blob")) return "BLOB";
    if (colLower.includes("text") || colLower.includes("json")) return "TEXT";
  }
  if (typeof col.dataType === "string") {
    const dt = col.dataType.toLowerCase();
    if (dt === "boolean" || dt === "bigint" || dt === "date") return "INTEGER";
    if (dt === "number") return "REAL";
    if (dt === "buffer") return "BLOB";
  }
  if (col.isBoolean === true) return "INTEGER";
  return "TEXT";
}

interface ResolvedSqliteForeignKey {
  readonly columns: readonly string[];
  readonly foreignTable: string;
  readonly foreignColumns: readonly string[];
  readonly onDelete?: string;
  readonly onUpdate?: string;
}

const VALID_FK_ACTIONS = new Set(["CASCADE", "RESTRICT", "NO ACTION", "SET NULL", "SET DEFAULT"]);

function normalizeFkAction(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const upper = raw.trim().toUpperCase().replace(/\s+/g, " ");
  if (VALID_FK_ACTIONS.has(upper)) return upper;
  throw new TypeError(`Invalid SQLite foreign key action: ${String(raw)}`);
}

interface ResolvedSqliteColumn {
  readonly prop: string;
  readonly name: string;
  readonly sqlType: "TEXT" | "INTEGER" | "REAL" | "BLOB";
  readonly primary: boolean;
  readonly notNull: boolean;
  readonly isBoolean: boolean;
  readonly isJson: boolean;
  readonly reference?: {
    readonly table: string;
    readonly column: string;
    readonly onDelete?: string;
    readonly onUpdate?: string;
  };
}

interface ResolvedSqliteTable {
  readonly bindingName: string;
  readonly sqlTableName: string;
  readonly columns: readonly ResolvedSqliteColumn[];
  readonly pkColumn: ResolvedSqliteColumn;
  readonly byPropOrName: ReadonlyMap<string, ResolvedSqliteColumn>;
  readonly createSql: string;
  readonly selectSql: string;
  readonly upsertSql: string;
  readonly insertIgnoreSql: string;
  readonly deleteSql: string;
  readonly countSql: string;
  readonly existsSql: string;
  readonly toDbRow?: (row: Record<string, unknown>) => Record<string, unknown>;
  readonly fromDbRow?: (dbRow: Record<string, unknown>) => Record<string, unknown>;
  selectStmt?: SqliteStatementLike;
  upsertStmt?: SqliteStatementLike;
  insertIgnoreStmt?: SqliteStatementLike;
  deleteStmt?: SqliteStatementLike;
  countStmt?: SqliteStatementLike;
}

function resolveRawTableName(
  bindingName: string,
  binding: SqliteTableBinding<any> | undefined,
  tableObj: Record<PropertyKey, unknown> | undefined,
): string {
  if (binding && hasOwn.call(binding, "tableName") && binding.tableName !== undefined) {
    return assertSqlIdentifier(binding.tableName, "table name");
  }
  if (tableObj) {
    if (hasOwn.call(tableObj, "tableName") && tableObj["tableName"] !== undefined) {
      return assertSqlIdentifier(tableObj["tableName"], "table name");
    }
    const drizzleSymName = tableObj[Symbol.for("drizzle:Name")] ?? tableObj[Symbol.for("drizzle:name")];
    if (drizzleSymName !== undefined) {
      return assertSqlIdentifier(drizzleSymName, "table name");
    }
    const metaName = (tableObj["_"] as { name?: unknown } | undefined)?.name;
    if (metaName !== undefined) {
      return assertSqlIdentifier(metaName, "table name");
    }
    const inferred = inferDrizzleTableName(tableObj);
    if (inferred !== undefined) {
      return assertSqlIdentifier(inferred, "table name");
    }
  }
  return assertSqlIdentifier(bindingName, "table name");
}

function resolveColumnsFromSpecs(
  specs: readonly SqliteColumnSpec[],
  keyColumn: string | undefined,
  adapterName = "createSqlitePersistence",
): { columns: ResolvedSqliteColumn[]; pkColumn: ResolvedSqliteColumn } {
  if (specs.length === 0) {
    throw new TypeError(`${adapterName} requires at least one column per table`);
  }
  const seenSqlNames = new Set<string>();
  const cols: ResolvedSqliteColumn[] = specs.map((spec) => {
    if (typeof spec.prop !== "string" || spec.prop.length === 0 || UNSAFE_ROW_KEYS.has(spec.prop)) {
      throw new TypeError(`Invalid SQLite column property name: ${String(spec.prop)}`);
    }
    const sqlName = assertSqlIdentifier(spec.name !== undefined ? spec.name : spec.prop, "column name");
    if (seenSqlNames.has(sqlName)) {
      throw new TypeError(`Duplicate SQLite column name: ${sqlName}`);
    }
    seenSqlNames.add(sqlName);
    const isBoolean = spec.isBoolean === true;
    const isJson = spec.isJson === true;
    const sqlType = spec.sqlType ?? (isBoolean ? "INTEGER" : "TEXT");
    const isPrimary =
      keyColumn !== undefined
        ? spec.prop === keyColumn || sqlName === keyColumn
        : spec.primary === true;
    let reference: ResolvedSqliteColumn["reference"];
    if (spec.references) {
      const refTable = assertSqlIdentifier(spec.references.table, "foreign key table");
      const refCol = assertSqlIdentifier(spec.references.column, "foreign key column");
      const onDelete = normalizeFkAction(spec.references.onDelete);
      const onUpdate = normalizeFkAction(spec.references.onUpdate);
      reference = {
        table: refTable,
        column: refCol,
        ...(onDelete ? { onDelete } : {}),
        ...(onUpdate ? { onUpdate } : {}),
      };
    }
    return {
      prop: spec.prop,
      name: sqlName,
      sqlType,
      primary: isPrimary,
      notNull: spec.notNull === true,
      isBoolean,
      isJson,
      ...(reference ? { reference } : {}),
    };
  });

  return finalizePrimaryKey(cols, keyColumn, adapterName);
}

function extractColumnReference(colRec: Record<string, unknown>): ResolvedSqliteColumn["reference"] {
  const rawRef = colRec.references ?? colRec.foreignKey;
  if (!rawRef || typeof rawRef !== "object") return undefined;
  const rec = rawRef as Record<string, unknown>;
  const rawTable =
    typeof rec.table === "string"
      ? rec.table
      : rec.table && typeof rec.table === "object"
        ? inferDrizzleTableName(rec.table)
        : undefined;
  const rawCol =
    typeof rec.column === "string"
      ? rec.column
      : rec.column && typeof rec.column === "object" && typeof (rec.column as { name?: unknown }).name === "string"
        ? (rec.column as { name: string }).name
        : undefined;
  if (!rawTable || !rawCol) return undefined;
  const onDelete = normalizeFkAction(rec.onDelete);
  const onUpdate = normalizeFkAction(rec.onUpdate);
  return {
    table: assertSqlIdentifier(rawTable, "foreign key table"),
    column: assertSqlIdentifier(rawCol, "foreign key column"),
    ...(onDelete ? { onDelete } : {}),
    ...(onUpdate ? { onUpdate } : {}),
  };
}

function extractTableForeignKeys(
  tableObj: Record<PropertyKey, unknown> | undefined,
): ResolvedSqliteForeignKey[] {
  if (!tableObj) return [];
  const rawList: unknown[] = [];
  for (const sym of [
    Symbol.for("drizzle:SQLiteInlineForeignKeys"),
    Symbol.for("drizzle:PgInlineForeignKeys"),
    Symbol.for("drizzle:MySqlInlineForeignKeys"),
    Symbol.for("drizzle:ForeignKeys"),
  ]) {
    const val = tableObj[sym];
    if (Array.isArray(val)) rawList.push(...val);
  }
  if (Array.isArray(tableObj["foreignKeys"])) {
    rawList.push(...(tableObj["foreignKeys"] as unknown[]));
  }

  const out: ResolvedSqliteForeignKey[] = [];
  for (const rawFk of rawList) {
    if (!rawFk || typeof rawFk !== "object") continue;
    const fkObj = rawFk as Record<string, unknown>;
    const ref =
      typeof fkObj.reference === "function"
        ? ((fkObj.reference as () => Record<string, unknown>)() ?? fkObj)
        : fkObj;
    const srcColsRaw = Array.isArray(ref.columns) ? ref.columns : [];
    const dstColsRaw = Array.isArray(ref.foreignColumns) ? ref.foreignColumns : [];
    const foreignTableRaw = ref.foreignTable;
    if (srcColsRaw.length === 0 || dstColsRaw.length === 0 || !foreignTableRaw) continue;

    const foreignTableName =
      typeof foreignTableRaw === "string"
        ? foreignTableRaw
        : inferDrizzleTableName(foreignTableRaw);
    if (!foreignTableName) continue;

    const columns = srcColsRaw.map((c) =>
      assertSqlIdentifier(
        typeof c === "string" ? c : (c as { name?: unknown })?.name,
        "foreign key column",
      ),
    );
    const foreignColumns = dstColsRaw.map((c) =>
      assertSqlIdentifier(
        typeof c === "string" ? c : (c as { name?: unknown })?.name,
        "foreign key target column",
      ),
    );
    const onDelete = normalizeFkAction(fkObj.onDelete ?? ref.onDelete);
    const onUpdate = normalizeFkAction(fkObj.onUpdate ?? ref.onUpdate);
    out.push({
      columns,
      foreignTable: assertSqlIdentifier(foreignTableName, "foreign key table"),
      foreignColumns,
      ...(onDelete ? { onDelete } : {}),
      ...(onUpdate ? { onUpdate } : {}),
    });
  }
  return out;
}

function resolveColumnsFromDrizzleTable(
  tableObj: Record<string, unknown>,
  keyColumn: string | undefined,
  adapterName = "createSqlitePersistence",
): { columns: ResolvedSqliteColumn[]; pkColumn: ResolvedSqliteColumn } {
  const seenSqlNames = new Set<string>();
  const cols: ResolvedSqliteColumn[] = [];

  for (const [prop, val] of Object.entries(tableObj)) {
    if (prop.startsWith("_") || prop.startsWith("$") || UNSAFE_ROW_KEYS.has(prop)) continue;
    if (!val || typeof val !== "object" || Array.isArray(val)) continue;
    const colRec = val as Record<string, unknown>;
    const rawSqlName = hasOwn.call(colRec, "name") && colRec.name !== undefined ? colRec.name : prop;
    const sqlName = assertSqlIdentifier(rawSqlName, "column name");
    if (seenSqlNames.has(sqlName)) {
      throw new TypeError(`Duplicate SQLite column name: ${sqlName}`);
    }
    seenSqlNames.add(sqlName);

    const colTypeStr = typeof colRec.columnType === "string" ? colRec.columnType.toLowerCase() : "";
    const isBoolean = colRec.dataType === "boolean" || colTypeStr.includes("boolean");
    const isJson = colRec.dataType === "json" || colTypeStr.includes("json");
    const sqlType = inferSqliteColumnAffinity(colRec);
    const isPrimary =
      keyColumn !== undefined
        ? prop === keyColumn || sqlName === keyColumn
        : colRec.primary === true;

    const reference = extractColumnReference(colRec);

    cols.push({
      prop,
      name: sqlName,
      sqlType,
      primary: isPrimary,
      notNull: colRec.notNull === true,
      isBoolean,
      isJson,
      ...(reference ? { reference } : {}),
    });
  }

  if (cols.length === 0) {
    throw new TypeError(`${adapterName} could not infer any columns from table definition`);
  }

  return finalizePrimaryKey(cols, keyColumn, adapterName);
}

function finalizePrimaryKey(
  cols: ResolvedSqliteColumn[],
  keyColumn: string | undefined,
  adapterName = "createSqlitePersistence",
): { columns: ResolvedSqliteColumn[]; pkColumn: ResolvedSqliteColumn } {
  let pkIdx = cols.findIndex((c) => c.primary);
  if (pkIdx === -1 && keyColumn === undefined) {
    pkIdx = cols.findIndex((c) => c.prop === "id" || c.name === "id");
  }
  if (pkIdx === -1) {
    throw new TypeError(
      keyColumn !== undefined
        ? `${adapterName} could not find keyColumn "${keyColumn}" among table columns`
        : `${adapterName} could not infer a primary key column; specify keyColumn or mark a column primary`,
    );
  }
  const pk = cols[pkIdx]!;
  if (!pk.primary) {
    cols[pkIdx] = { ...pk, primary: true };
  }
  return { columns: cols, pkColumn: cols[pkIdx]! };
}

function toSqliteBindValue(val: unknown, col: ResolvedSqliteColumn): unknown {
  if (val === undefined || val === null) return null;
  if (col.isBoolean) {
    if (typeof val === "boolean") return val ? 1 : 0;
    if (typeof val === "number") return val ? 1 : 0;
    return val;
  }
  if (col.isJson) {
    return JSON.stringify(val);
  }
  if (typeof val === "boolean") return val ? 1 : 0;
  if (val instanceof Date) {
    return col.sqlType === "INTEGER" ? val.getTime() : val.toISOString();
  }
  if (
    typeof val === "string" ||
    typeof val === "number" ||
    typeof val === "bigint" ||
    ArrayBuffer.isView(val)
  ) {
    return val;
  }
  return JSON.stringify(val);
}

function serializeRowParams(
  entry: ResolvedSqliteTable,
  row: Record<string, unknown>,
  fallbackKey?: string,
): unknown[] {
  return serializeWrite(entry, row, fallbackKey, false).params;
}

// A minimal wire projection may omit even NOT NULL columns. Preserve them in
// storage without fetching the full row or treating an explicit null as absent.
function serializeWrite(
  entry: ResolvedSqliteTable,
  row: Record<string, unknown>,
  fallbackKey: string | undefined,
  update: boolean,
): { sql?: string; params: unknown[] } {
  const clean = sanitizeRowObject(row);
  const prepared = entry.toDbRow ? sanitizeRowObject(entry.toDbRow(clean)) : clean;
  const supplied = (col: ResolvedSqliteColumn) =>
    hasOwn.call(prepared, col.prop) || hasOwn.call(prepared, col.name);
  const partial = update && entry.columns.some(col => col !== entry.pkColumn && !supplied(col));
  const columns = partial ? entry.columns.filter(col => col !== entry.pkColumn && supplied(col)) : entry.columns;
  const params = columns.map((col) => {
    let rawVal: unknown;
    const toDbSetAlias =
      entry.toDbRow !== undefined &&
      col.name !== col.prop &&
      hasOwn.call(prepared, col.name) &&
      (!hasOwn.call(clean, col.name) || prepared[col.name] !== clean[col.name]);
    if (toDbSetAlias) {
      rawVal = prepared[col.name];
    } else if (hasOwn.call(prepared, col.prop)) {
      rawVal = prepared[col.prop];
    } else if (hasOwn.call(prepared, col.name)) {
      rawVal = prepared[col.name];
    } else if (col === entry.pkColumn && fallbackKey !== undefined) {
      rawVal = fallbackKey;
    } else {
      rawVal = undefined;
    }
    return toSqliteBindValue(rawVal, col);
  });
  if (!partial) return { params };
  const pk = quoteSqlIdent(entry.pkColumn.name);
  const assignments = columns.map(col => quoteSqlIdent(col.name) + " = ?").join(", ");
  params.push(toSqliteBindValue(fallbackKey, entry.pkColumn));
  return {
    sql: `UPDATE ${quoteSqlIdent(entry.sqlTableName)} SET ${assignments || pk + " = " + pk} WHERE ${pk} = ?`,
    params,
  };
}

function deserializeDbRow(
  entry: ResolvedSqliteTable,
  rawDbRow: Record<string, unknown>,
): Record<string, unknown> {
  const mapped: Record<string, unknown> = {};
  for (const col of entry.columns) {
    if (UNSAFE_ROW_KEYS.has(col.prop)) continue;
    const rawVal = hasOwn.call(rawDbRow, col.name) ? rawDbRow[col.name] : undefined;
    if (rawVal === null || rawVal === undefined) {
      mapped[col.prop] = rawVal;
    } else if (col.isBoolean) {
      mapped[col.prop] = Boolean(rawVal);
    } else if (col.isJson) {
      if (typeof rawVal === "string") {
        try {
          mapped[col.prop] = JSON.parse(rawVal);
        } catch {
          mapped[col.prop] = rawVal;
        }
      } else {
        mapped[col.prop] = rawVal;
      }
    } else {
      mapped[col.prop] = rawVal;
    }
  }
  return entry.fromDbRow ? sanitizeRowObject(entry.fromDbRow(mapped)) : mapped;
}

function resolveSqliteBindings(
  bindings: Readonly<Record<string, SqliteTableBinding<any> | Record<string, any>>>,
  adapterName = "createSqlitePersistence",
): Map<string, ResolvedSqliteTable> {
  const resolved = new Map<string, ResolvedSqliteTable>();

  for (const [bindingName, raw] of Object.entries(bindings)) {
    if (!raw || typeof raw !== "object") {
      throw new TypeError(`Invalid SQLite table binding for "${bindingName}"`);
    }
    const rawRec = raw as Record<PropertyKey, unknown>;
    let binding: SqliteTableBinding<any> | undefined;
    let tableObj: Record<PropertyKey, unknown> | undefined;

    if (isDrizzleTableLike(rawRec)) {
      tableObj = rawRec;
    } else if (
      hasOwn.call(rawRec, "table") &&
      rawRec["table"] &&
      typeof rawRec["table"] === "object" &&
      !isDrizzleColumnLike(rawRec["table"])
    ) {
      binding = rawRec as SqliteTableBinding<any>;
      tableObj = binding.table as Record<PropertyKey, unknown>;
    } else if (
      Array.isArray(rawRec["columns"]) ||
      typeof rawRec["tableName"] === "string" ||
      typeof rawRec["toDbRow"] === "function" ||
      typeof rawRec["fromDbRow"] === "function"
    ) {
      binding = rawRec as SqliteTableBinding<any>;
      tableObj = binding.table as Record<PropertyKey, unknown> | undefined;
    } else {
      tableObj = rawRec;
    }

    const sqlTableName = resolveRawTableName(bindingName, binding, tableObj);
    const keyColumn =
      binding?.keyColumn ??
      (tableObj && typeof tableObj["keyColumn"] === "string"
        ? (tableObj["keyColumn"] as string)
        : undefined);

    const explicitColumns: readonly SqliteColumnSpec[] | undefined =
      binding?.columns ??
      (tableObj && Array.isArray(tableObj["columns"])
        ? (tableObj["columns"] as readonly SqliteColumnSpec[])
        : undefined);

    const { columns, pkColumn } = explicitColumns
      ? resolveColumnsFromSpecs(explicitColumns, keyColumn, adapterName)
      : resolveColumnsFromDrizzleTable(
          (tableObj ?? {}) as Record<string, unknown>,
          keyColumn,
          adapterName,
        );

    const byPropOrName = new Map<string, ResolvedSqliteColumn>();
    for (const col of columns) {
      byPropOrName.set(col.prop, col);
      if (!byPropOrName.has(col.name)) {
        byPropOrName.set(col.name, col);
      }
    }

    const quotedTable = quoteSqlIdent(sqlTableName);
    const quotedCols = columns.map((c) => quoteSqlIdent(c.name)).join(", ");
    const placeholders = columns.map(() => "?").join(", ");
    const quotedPk = quoteSqlIdent(pkColumn.name);

    const tableForeignKeys = extractTableForeignKeys(tableObj);
    const inlineFkByCol = new Map<string, ResolvedSqliteForeignKey>();
    const compositeFks: ResolvedSqliteForeignKey[] = [];
    for (const fk of tableForeignKeys) {
      if (fk.columns.length === 1 && fk.foreignColumns.length === 1) {
        if (!inlineFkByCol.has(fk.columns[0]!)) {
          inlineFkByCol.set(fk.columns[0]!, fk);
        }
      } else {
        compositeFks.push(fk);
      }
    }

    const formatRefClause = (
      foreignTable: string,
      foreignCols: readonly string[],
      onDelete?: string,
      onUpdate?: string,
    ): string => {
      const parts = [
        `REFERENCES ${quoteSqlIdent(foreignTable)}(${foreignCols.map(quoteSqlIdent).join(", ")})`,
      ];
      if (onDelete) parts.push(`ON DELETE ${onDelete}`);
      if (onUpdate) parts.push(`ON UPDATE ${onUpdate}`);
      return parts.join(" ");
    };

    const colDefsList = columns.map((c) => {
      const parts = [quoteSqlIdent(c.name), c.sqlType];
      if (c.primary) parts.push("PRIMARY KEY");
      if (c.notNull) parts.push("NOT NULL");
      const fk = inlineFkByCol.get(c.name);
      if (fk) {
        parts.push(formatRefClause(fk.foreignTable, fk.foreignColumns, fk.onDelete, fk.onUpdate));
      } else if (c.reference) {
        parts.push(
          formatRefClause(
            c.reference.table,
            [c.reference.column],
            c.reference.onDelete,
            c.reference.onUpdate,
          ),
        );
      }
      return parts.join(" ");
    });
    for (const fk of compositeFks) {
      colDefsList.push(
        `FOREIGN KEY (${fk.columns.map(quoteSqlIdent).join(", ")}) ${formatRefClause(
          fk.foreignTable,
          fk.foreignColumns,
          fk.onDelete,
          fk.onUpdate,
        )}`,
      );
    }
    const colDefs = colDefsList.join(", ");

    const nonPkCols = columns.filter((c) => c.name !== pkColumn.name);
    const conflictClause =
      nonPkCols.length > 0
        ? `ON CONFLICT(${quotedPk}) DO UPDATE SET ${nonPkCols
            .map((c) => `${quoteSqlIdent(c.name)} = excluded.${quoteSqlIdent(c.name)}`)
            .join(", ")}`
        : `ON CONFLICT(${quotedPk}) DO NOTHING`;

    resolved.set(bindingName, {
      bindingName,
      sqlTableName,
      columns,
      pkColumn,
      byPropOrName,
      createSql: `CREATE TABLE IF NOT EXISTS ${quotedTable} (${colDefs})`,
      selectSql: `SELECT ${quotedCols} FROM ${quotedTable}`,
      upsertSql: `INSERT INTO ${quotedTable} (${quotedCols}) VALUES (${placeholders}) ${conflictClause}`,
      insertIgnoreSql: `INSERT OR IGNORE INTO ${quotedTable} (${quotedCols}) VALUES (${placeholders})`,
      deleteSql: `DELETE FROM ${quotedTable} WHERE ${quotedPk} = ?`,
      countSql: `SELECT COUNT(*) AS count FROM ${quotedTable}`,
      existsSql: `SELECT 1 FROM ${quotedTable} LIMIT 1`,
      toDbRow: binding?.toDbRow,
      fromDbRow: binding?.fromDbRow,
    });
  }

  return resolved;
}

function buildSqliteSubsetQuery(
  entry: ResolvedSqliteTable,
  req: SubsetLoadRequest,
): {
  readonly sql: string;
  readonly boundValues: unknown[];
  readonly selectedCols?: ResolvedSqliteColumn[];
} {
  const { params, limit, columns } = req;
  const clauses: string[] = [];
  const boundValues: unknown[] = [];

  for (const [paramKey, values] of Object.entries(params)) {
    if (!Array.isArray(values) || values.length === 0) continue;
    const rawKey = paramKey.includes(".")
      ? paramKey.slice(paramKey.lastIndexOf(".") + 1)
      : paramKey;
    const col = entry.byPropOrName.get(rawKey);
    if (!col) continue;

    const hasNull = values.some((v) => v === null || v === undefined);
    const nonNull = values.filter((v) => v !== null && v !== undefined);
    const quotedCol = quoteSqlIdent(col.name);

    if (nonNull.length === 0 && hasNull) {
      clauses.push(`${quotedCol} IS NULL`);
    } else if (nonNull.length === 1 && !hasNull) {
      clauses.push(`${quotedCol} = ?`);
      boundValues.push(toSqliteBindValue(nonNull[0], col));
    } else if (nonNull.length >= 1 && hasNull) {
      const placeholders = nonNull.map(() => "?").join(", ");
      clauses.push(`(${quotedCol} IN (${placeholders}) OR ${quotedCol} IS NULL)`);
      for (const val of nonNull) {
        boundValues.push(toSqliteBindValue(val, col));
      }
    } else {
      const placeholders = nonNull.map(() => "?").join(", ");
      clauses.push(`${quotedCol} IN (${placeholders})`);
      for (const val of nonNull) {
        boundValues.push(toSqliteBindValue(val, col));
      }
    }
  }

  let selectedCols: ResolvedSqliteColumn[] | undefined;
  if (Array.isArray(columns) && columns.length > 0) {
    const picked = new Map<string, ResolvedSqliteColumn>();
    picked.set(entry.pkColumn.name, entry.pkColumn);
    for (const reqCol of columns) {
      const col = entry.byPropOrName.get(reqCol);
      if (col) picked.set(col.name, col);
    }
    selectedCols = [...picked.values()];
  }

  let sql = selectedCols
    ? `SELECT ${selectedCols.map((c) => quoteSqlIdent(c.name)).join(", ")} FROM ${quoteSqlIdent(entry.sqlTableName)}`
    : entry.selectSql;
  if (clauses.length > 0) {
    sql += ` WHERE ${clauses.join(" AND ")}`;
  }
  if (limit !== undefined) {
    if (
      typeof limit !== "number" ||
      !Number.isFinite(limit) ||
      !Number.isInteger(limit) ||
      limit < 0
    ) {
      throw new TypeError(`Invalid SQLite LIMIT value: ${String(limit)}`);
    }
    sql += " LIMIT ?";
    boundValues.push(limit);
  }

  return { sql, boundValues, selectedCols };
}

/**
 * Creates a zero-boilerplate, zero-dependency synchronous SQLite persistence adapter
 * for `createServer({ persistence, initialData })`:
 * - Works directly with Node 22+ `node:sqlite` (`DatabaseSync`), `better-sqlite3`, and `bun:sqlite`
 * - Structurally introspects Drizzle `sqliteTable(...)` columns (or explicit `{ tableName, columns }` specs)
 * - Generates strict quoted-identifier, 100% `?`-parameterized SQL with automatic boolean/JSON round-tripping
 * - Wraps multi-op `persist(ops)` batches and `seedIfEmpty(data)` in atomic `BEGIN IMMEDIATE` / `COMMIT` transactions
 */
export function createSqlitePersistence(
  db: SqliteSyncLike,
  bindings: Readonly<Record<string, SqliteTableBinding<any> | Record<string, any>>>,
  options?: CreateSqlitePersistenceOptions,
): SqlitePersistenceAdapter {
  const resolved = resolveSqliteBindings(bindings, "createSqlitePersistence");

  const getSelectStmt = (entry: ResolvedSqliteTable): SqliteStatementLike => {
    if (!entry.selectStmt) entry.selectStmt = db.prepare(entry.selectSql);
    return entry.selectStmt;
  };
  const getUpsertStmt = (entry: ResolvedSqliteTable): SqliteStatementLike => {
    if (!entry.upsertStmt) entry.upsertStmt = db.prepare(entry.upsertSql);
    return entry.upsertStmt;
  };
  const getInsertIgnoreStmt = (entry: ResolvedSqliteTable): SqliteStatementLike => {
    if (!entry.insertIgnoreStmt) entry.insertIgnoreStmt = db.prepare(entry.insertIgnoreSql);
    return entry.insertIgnoreStmt;
  };
  const getDeleteStmt = (entry: ResolvedSqliteTable): SqliteStatementLike => {
    if (!entry.deleteStmt) entry.deleteStmt = db.prepare(entry.deleteSql);
    return entry.deleteStmt;
  };
  const getCountStmt = (entry: ResolvedSqliteTable): SqliteStatementLike => {
    if (!entry.countStmt) entry.countStmt = db.prepare(entry.countSql);
    return entry.countStmt;
  };

  const runInTransaction = (fn: () => void): void => {
    db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* ignore rollback failure if SQLite already rolled back */
      }
      throw err;
    }
  };

  const ensureTables = (): void => {
    for (const entry of resolved.values()) {
      db.exec(entry.createSql);
    }
  };

  if (options?.wal) {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  }
  if (options?.autoMigrate) {
    ensureTables();
  }

  const applyOneOp = (item: PersistenceMutationOp): void => {
    const entry = resolved.get(item.table);
    if (!entry) return;
    if (item.op === "delete") {
      getDeleteStmt(entry).run(toSqliteBindValue(item.key, entry.pkColumn));
    } else if ((item.op === "insert" || item.op === "update") && item.row) {
      const { sql, params } = serializeWrite(entry, item.row, item.key, item.op === "update");
      const stmt = sql ? db.prepare(sql) : getUpsertStmt(entry);
      stmt.run(...params);
    }
  };

  let prepared = false;
  const prepareReceipts = () => {
    if (prepared) return;
    db.exec("CREATE TABLE IF NOT EXISTS __uivm_atomic_v1 (id TEXT PRIMARY KEY, receipt TEXT NOT NULL, expires INTEGER NOT NULL)");
    db.exec("CREATE INDEX IF NOT EXISTS __uivm_atomic_expiry ON __uivm_atomic_v1(expires)");
    prepared = true;
  };
  const atomic: import("./atomic-store.js").AtomicStore = {
    supportsMixed: true,
    get authority() {
      prepareReceipts();
      db.exec("CREATE TABLE IF NOT EXISTS __uivm_authority_v1 (id INTEGER PRIMARY KEY, nonce TEXT NOT NULL)");
      db.prepare("INSERT OR IGNORE INTO __uivm_authority_v1 (id, nonce) VALUES (1, ?)").run(crypto.randomUUID());
      return "sqlite:" + String(db.prepare("SELECT nonce FROM __uivm_authority_v1 WHERE id = 1").all()[0]!.nonce);
    },
    read(table, key) {
      const entry = resolved.get(table);
      if (!entry) throw new Error("Missing SQLite atomic binding for " + table);
      const row = db.prepare(entry.selectSql + " WHERE " + quoteSqlIdent(entry.pkColumn.name) + " = ?")
        .all(toSqliteBindValue(key, entry.pkColumn))[0];
      return row && deserializeDbRow(entry, row);
    },
    lookup(id) {
      prepareReceipts();
      const row = db.prepare("SELECT receipt FROM __uivm_atomic_v1 WHERE id = ?").all(id)[0];
      return row && JSON.parse(String(row.receipt));
    },
    commit(receipt, changes) {
      prepareReceipts();
      let applied = false;
      runInTransaction(() => {
        if (atomic.lookup(receipt.id) || changes.some(c =>
          JSON.stringify(atomic.read(c.table, c.key)) !== JSON.stringify(c.before))) return;
        if (!receipt.rejection) {
          for (const { table, key, row, op = "update" } of changes) {
            if (!row && op !== "delete") throw new Error("Missing atomic target");
            applyOneOp({ table, key, ...(row && { row }), op });
          }
          // A trigger on a later write can still alter an earlier target.
          for (const { table, key, row, op } of changes) {
            const actual = atomic.read(table, key);
            if (op === "delete" && !actual) continue;
            if (!actual || !row || Object.keys(row).some(k => JSON.stringify(actual[k]) !== JSON.stringify(row[k]))) {
              throw new Error("SQLite changed a validated atomic row");
            }
          }
        }
        db.prepare("DELETE FROM __uivm_atomic_v1 WHERE expires < ?").run(Date.now());
        db.prepare("INSERT INTO __uivm_atomic_v1 (id, receipt, expires) VALUES (?, ?, ?)")
          .run(receipt.id, JSON.stringify(receipt), receipt.expires);
        applied = true;
      });
      return applied ? "applied" : "changed";
    },
  };

  return {
    ensureTables,
    atomic,

    seedIfEmpty(data) {
      const candidates: Array<{
        readonly entry: ResolvedSqliteTable;
        readonly rows: readonly Record<string, unknown>[];
      }> = [];

      for (const [tableName, rows] of Object.entries(data)) {
        const entry = resolved.get(tableName);
        if (!entry || !Array.isArray(rows) || rows.length === 0) continue;
        candidates.push({ entry, rows });
      }

      if (candidates.length === 0) return false;

      let seeded = false;
      runInTransaction(() => {
        for (const { entry, rows } of candidates) {
          const countStmt = getCountStmt(entry);
          const countRow =
            typeof countStmt.get === "function" ? countStmt.get() : countStmt.all()[0];
          const count = Number(countRow?.count ?? 0);
          if (count === 0) {
            const stmt = getInsertIgnoreStmt(entry);
            for (const row of rows) {
              stmt.run(...serializeRowParams(entry, row));
            }
            seeded = true;
          }
        }
      });

      return seeded;
    },

    persist(ops) {
      if (ops.length === 0) return;
      assertValidPersistOps(ops);
      if (ops.length === 1) {
        applyOneOp(ops[0]!);
        return;
      }
      runInTransaction(() => {
        for (const item of ops) {
          applyOneOp(item);
        }
      });
    },

    loadInitial() {
      const out: Record<string, readonly Record<string, unknown>[]> = {};
      for (const [bindingName, entry] of resolved) {
        const rows = getSelectStmt(entry).all();
        out[bindingName] = Array.isArray(rows)
          ? rows.map((r) => deserializeDbRow(entry, r))
          : [];
      }
      return out;
    },

    loadSubset(req) {
      const entry = resolved.get(req.table);
      if (!entry) return [];

      const { sql, boundValues, selectedCols } = buildSqliteSubsetQuery(entry, req);
      const rows = db.prepare(sql).all(...boundValues);
      if (!Array.isArray(rows)) return [];
      if (!selectedCols) return rows.map((r) => deserializeDbRow(entry, r));
      const partialEntry: ResolvedSqliteTable = { ...entry, columns: selectedCols };
      return rows.map((r) => deserializeDbRow(partialEntry, r));
    },
  };
}

// ---------------------------------------------------------------------------
// Zero-boilerplate Cloudflare D1 persistence adapter (async edge SQLite)
// ---------------------------------------------------------------------------

export interface D1ResultLike<T = Record<string, unknown>> {
  readonly results?: readonly T[];
  readonly success?: boolean;
  readonly error?: string;
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  all<T = Record<string, unknown>>(): Promise<{ readonly results?: readonly T[] }>;
  run(): Promise<unknown>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = unknown>(
    statements: readonly D1PreparedStatementLike[],
  ): Promise<readonly (D1ResultLike<T> | T)[]>;
  exec?(query: string): Promise<unknown>;
}

export type ServerPersistOp = PersistenceMutationOp;
export type D1ColumnSpec = SqliteColumnSpec;
export type D1TableBinding<Row extends Record<string, unknown> = Record<string, unknown>> =
  SqliteTableBinding<Row>;

export interface CreateD1PersistenceOptions {
  /** Opt into durable atomic integer receipts. Await migrate() before createServer(). */
  readonly atomic?: boolean;
  /**
   * Maximum number of `INSERT OR IGNORE` statements per `db.batch(...)` call in
   * `seedIfEmpty()`. Defaults to `50` so Cloudflare D1 stays well under per-batch
   * statement and payload limits.
   */
  readonly seedBatchSize?: number;
  /** Durable seed version recorded in `_uivm_seed_meta` (defaults to `1`). */
  readonly seedVersion?: number;
  /** Durable seed marker key recorded in `_uivm_seed_meta` (defaults to `"default"`). */
  readonly seedKey?: string;
}

export interface D1PersistenceAdapter extends ServerPersistenceAdapter {
  /** Executes `CREATE TABLE IF NOT EXISTS ...` for every bound table via `db.batch(...)`. */
  migrate(): Promise<void>;
  /**
   * Checks whether all bound tables are empty (`SELECT 1 FROM <table> LIMIT 1`).
   * If empty, inserts seed rows via `INSERT OR IGNORE` in chunked `db.batch(...)`
   * calls and returns `true`; returns `false` if already populated or no rows to seed.
   */
  seedIfEmpty(
    data: Readonly<Record<string, readonly Record<string, unknown>[]>>,
  ): Promise<boolean>;
  /** Loads all rows for every bound table in a single `db.batch(...)` round-trip. */
  loadInitial(): Promise<Record<string, Record<string, unknown>[]>>;
  /** Atomically persists insert/update/delete operations via `db.batch(...)`. */
  persist(ops: readonly ServerPersistOp[]): Promise<void>;
  /** Loads a filtered/projected subset of a bound table using parameterized SQL. */
  loadSubset(req: SubsetLoadRequest): Promise<Record<string, unknown>[]>;
}

function assertD1ResultOk(result: unknown): void {
  if (result && typeof result === "object") {
    const rec = result as { readonly success?: unknown; readonly error?: unknown };
    if (rec.success === false) {
      throw new Error(
        typeof rec.error === "string" ? rec.error : "D1 statement execution failed",
      );
    }
  }
}

function extractD1Results(result: unknown): readonly Record<string, unknown>[] {
  assertD1ResultOk(result);
  if (Array.isArray(result)) {
    return result as readonly Record<string, unknown>[];
  }
  if (result && typeof result === "object") {
    const rec = result as { readonly results?: unknown };
    if (Array.isArray(rec.results)) {
      return rec.results as readonly Record<string, unknown>[];
    }
  }
  return [];
}

async function migrateD1Atomic(db: D1DatabaseLike, tables: ReadonlyMap<string, ResolvedSqliteTable>):
    Promise<import("./atomic-store.js").AtomicSnapshotStore> {
  async function batch(statements: D1PreparedStatementLike[]) {
    const results = await db.batch(statements);
    if (results.length !== statements.length) throw new Error("Incomplete D1 atomic batch");
    for (const result of results) assertD1ResultOk(result);
    return results;
  }
  const init = await batch([
    db.prepare("CREATE TABLE IF NOT EXISTS __uivm_authority_v1 (id INTEGER PRIMARY KEY, nonce TEXT NOT NULL)"),
    db.prepare("INSERT OR IGNORE INTO __uivm_authority_v1 (id, nonce) VALUES (1, ?)").bind(crypto.randomUUID()),
    db.prepare("CREATE TABLE IF NOT EXISTS __uivm_atomic_v1 (id TEXT PRIMARY KEY, receipt TEXT NOT NULL, expires INTEGER NOT NULL)"),
    db.prepare("CREATE INDEX IF NOT EXISTS __uivm_atomic_expiry ON __uivm_atomic_v1(expires)"),
    db.prepare("CREATE TABLE IF NOT EXISTS __uivm_guard_v1 (ok INTEGER CONSTRAINT uivm_snapshot_changed CHECK (ok = 1), verified INTEGER CONSTRAINT uivm_write_changed CHECK (verified = 1))"),
    db.prepare("SELECT nonce FROM __uivm_authority_v1 WHERE id = 1"),
  ]);
  const nonce = extractD1Results(init.at(-1))[0]?.nonce;
  if (typeof nonce !== "string" || !nonce) throw new Error("Missing D1 atomic authority");
  const authority = "d1:" + nonce;
  const token = (table: string, key: string) => JSON.stringify([table, key]);
  // The guard never inserts data. A false predicate aborts the entire D1
  // batch via a named CHECK, including writes that preceded a failed postcondition.
  const guard = (condition: string, params: unknown[], post = false) =>
    db.prepare("INSERT INTO __uivm_guard_v1 (" + (post ? "verified" : "ok") +
      ") SELECT 0 WHERE NOT (" + condition + ")").bind(...params);
  return {
    authority,
    supportsMixed: true,
    async snapshot(id, targets) {
      const unique = new Map(targets.map(t => [token(t.table, t.key), t]));
      const rows = Array.from(unique, ([key, target]) => {
        const table = tables.get(target.table);
        if (!table) throw new Error("Missing D1 atomic binding for " + target.table);
        const pk = toSqliteBindValue(target.key, table.pkColumn);
        const where = " WHERE " + quoteSqlIdent(table.pkColumn.name) + " = ?";
        return { key, table, pk, where };
      });
      const results = await batch([
        db.prepare("SELECT receipt FROM __uivm_atomic_v1 WHERE id = ?").bind(id),
        ...rows.map(r => db.prepare(r.table.selectSql + r.where).bind(r.pk)),
      ]);
      const receipt = extractD1Results(results[0])[0]?.receipt;
      const records = new Map(rows.map((r, i) => [r.key, { ...r, raw: extractD1Results(results[i + 1])[0] }]));
      return {
        authority,
        lookup: () => receipt == null ? undefined : JSON.parse(String(receipt)),
        read(table, key) {
          const record = records.get(token(table, key))!;
          return record.raw && deserializeDbRow(record.table, record.raw);
        },
        async commit(next, changes) {
          const checks = [guard("NOT EXISTS (SELECT 1 FROM __uivm_atomic_v1 WHERE id = ?)", [id])];
          const writes: D1PreparedStatementLike[] = [], verify: D1PreparedStatementLike[] = [];
          for (const change of changes) {
            const { table, raw, pk, where } = records.get(token(change.table, change.key))!;
            const name = quoteSqlIdent(table.sqlTableName);
            const columns = table.columns.map(c => quoteSqlIdent(c.name));
            const matches = "EXISTS (SELECT 1 FROM " + name + " WHERE " +
              columns.map(c => c + " COLLATE BINARY IS ?").join(" AND ") + ")";
            checks.push(raw ? guard(matches, table.columns.map(c => raw[c.name]))
              : guard("NOT EXISTS (SELECT 1 FROM " + name + where + ")", [pk]));
            if (next.rejection) continue;
            if (change.op === "delete") {
              writes.push(db.prepare("DELETE FROM " + name + where).bind(pk));
              verify.push(guard("NOT EXISTS (SELECT 1 FROM " + name + where + ")", [pk], true));
              continue;
            }
            if (!change.row) throw new Error("Missing D1 atomic row");
            const params = serializeRowParams(table, change.row, change.key);
            const canonical = deserializeDbRow(table, Object.fromEntries(table.columns.map((c, i) => [c.name, params[i]])));
            if (Object.entries(change.row).some(([k, v]) => JSON.stringify(canonical[k]) !== JSON.stringify(v))) {
              throw new Error("D1 binding changed a validated atomic row");
            }
            if (!raw) {
              if (change.op !== "insert") throw new Error("Missing D1 atomic target");
              writes.push(db.prepare("INSERT INTO " + name + " (" + columns.join(",") +
                ") VALUES (" + columns.map(() => "?").join(",") + ")").bind(...params));
              verify.push(guard(matches, params, true));
              continue;
            }
            const set: string[] = [], values: unknown[] = [];
            table.columns.forEach((c, i) => {
              if (c !== table.pkColumn && params[i] !== raw[c.name]) {
                set.push(columns[i] + " = ?");
                values.push(params[i]);
              }
            });
            if (set.length) writes.push(db.prepare("UPDATE " + name + " SET " + set.join(", ") + where).bind(...values, pk));
            verify.push(guard(matches, params, true));
          }
          // If the batch response is lost after commit, distinguish our write
          // from another request with the same operation ID before broadcasting.
          const encoded = JSON.stringify({ ...next, attempt: crypto.randomUUID() });
          try {
            await batch([...checks, ...writes, ...verify,
              db.prepare("DELETE FROM __uivm_atomic_v1 WHERE expires < ?").bind(Date.now()),
              db.prepare("INSERT INTO __uivm_atomic_v1 (id, receipt, expires) VALUES (?, ?, ?)")
                .bind(id, encoded, next.expires),
            ]);
          } catch (error) {
            const message = String(error) + " " + String((error as Error)?.cause);
            if (/CHECK constraint failed: uivm_snapshot_changed\b/i.test(message)) return "changed";
            const [probe] = await batch([db.prepare("SELECT receipt FROM __uivm_atomic_v1 WHERE id = ?").bind(id)]);
            if (extractD1Results(probe)[0]?.receipt === encoded) return "applied";
            throw error;
          }
          return "applied";
        },
      };
    },
  };
}

/**
 * Creates a zero-boilerplate, zero-dependency Cloudflare D1 persistence adapter
 * for `createServer({ persistence, initialData })`:
 * - Structurally accepts Cloudflare Workers `D1Database` without requiring `@cloudflare/workers-types`
 * - Reuses exact Drizzle `sqliteTable(...)` introspection, quoted-identifier `?`-parameterized SQL,
 *   and boolean/JSON row serialization/deserialization shared with `createSqlitePersistence`
 * - Uses single-round-trip `db.batch(...)` for `migrate()`, `loadInitial()`, and atomic `persist(ops)`
 * - Chunks `seedIfEmpty()` inserts across `db.batch(...)` calls to respect D1 batch limits
 */
export function createD1Persistence(
  db: D1DatabaseLike,
  bindings: Readonly<Record<string, SqliteTableBinding<any> | Record<string, any>>>,
  options?: CreateD1PersistenceOptions,
): D1PersistenceAdapter {
  const seedBatchSize = options?.seedBatchSize ?? 50;
  if (
    typeof seedBatchSize !== "number" ||
    !Number.isFinite(seedBatchSize) ||
    !Number.isInteger(seedBatchSize) ||
    seedBatchSize < 1
  ) {
    throw new TypeError(`Invalid D1 seedBatchSize: ${String(seedBatchSize)}`);
  }
  const seedVersion = options?.seedVersion ?? 1;
  if (
    typeof seedVersion !== "number" ||
    !Number.isFinite(seedVersion) ||
    !Number.isInteger(seedVersion) ||
    seedVersion < 1
  ) {
    throw new TypeError(`Invalid D1 seedVersion: ${String(seedVersion)}`);
  }
  const seedKey = options?.seedKey ?? "default";

  const resolved = resolveSqliteBindings(bindings, "createD1Persistence");
  let atomic: import("./atomic-store.js").AtomicSnapshotStore | undefined;
  const entries = [...resolved.values()];
  const createSeedMetaSql =
    'CREATE TABLE IF NOT EXISTS "_uivm_seed_meta" ("key" TEXT PRIMARY KEY, "version" INTEGER NOT NULL, "status" TEXT NOT NULL)';
  const selectSeedMetaSql =
    'SELECT "version", "status" FROM "_uivm_seed_meta" WHERE "key" = ?';
  const upsertSeedMetaSql =
    'INSERT INTO "_uivm_seed_meta" ("key", "version", "status") VALUES (?, ?, ?) ON CONFLICT("key") DO UPDATE SET "version" = excluded."version", "status" = excluded."status"';

  return {
    get atomic() {
      if (options?.atomic && !atomic) throw new Error("Await D1 migrate() before enabling atomic writes");
      return atomic;
    },
    async migrate() {
      if (entries.length === 0) return;
      const stmts = entries.map((entry) => db.prepare(entry.createSql));
      const results = await db.batch(stmts);
      for (const res of results) {
        assertD1ResultOk(res);
      }
      if (options?.atomic) atomic = await migrateD1Atomic(db, resolved);
    },

    async seedIfEmpty(data) {
      if (entries.length === 0) return false;

      const checkStmts: D1PreparedStatementLike[] = [
        db.prepare(createSeedMetaSql),
        db.prepare(selectSeedMetaSql).bind(seedKey),
        ...entries.map((entry) => db.prepare(entry.existsSql)),
      ];
      const checkResults = await db.batch(checkStmts);
      assertD1ResultOk(checkResults[0]);
      const metaRows = extractD1Results(checkResults[1]);
      const metaRow = metaRows[0];
      const markerStatus = typeof metaRow?.status === "string" ? metaRow.status : undefined;
      const markerVersion = metaRow?.version !== undefined ? Number(metaRow.version) : undefined;

      if (
        markerStatus === "complete" &&
        markerVersion !== undefined &&
        markerVersion >= seedVersion
      ) {
        return false;
      }

      const isResuming = markerStatus === "in_progress" && markerVersion === seedVersion;
      if (!isResuming) {
        for (let i = 2; i < checkResults.length; i++) {
          if (extractD1Results(checkResults[i]).length > 0) {
            return false;
          }
        }
      }

      // Collect lightweight row descriptors (construct bound statements lazily per chunk!)
      const pendingRows: Array<{
        readonly entry: ResolvedSqliteTable;
        readonly row: Record<string, unknown>;
      }> = [];
      for (const [tableName, rows] of Object.entries(data)) {
        const entry = resolved.get(tableName);
        if (!entry || !Array.isArray(rows) || rows.length === 0) continue;
        for (const row of rows) {
          pendingRows.push({ entry, row });
        }
      }

      if (pendingRows.length === 0) return false;

      if (!isResuming) {
        const startResults = await db.batch([
          db.prepare(upsertSeedMetaSql).bind(seedKey, seedVersion, "in_progress"),
        ]);
        for (const res of startResults) assertD1ResultOk(res);
      }

      for (let i = 0; i < pendingRows.length; i += seedBatchSize) {
        const end = Math.min(i + seedBatchSize, pendingRows.length);
        const chunk: D1PreparedStatementLike[] = [];
        for (let j = i; j < end; j++) {
          const item = pendingRows[j]!;
          const params = serializeRowParams(item.entry, item.row);
          chunk.push(db.prepare(item.entry.insertIgnoreSql).bind(...params));
        }
        const batchResults = await db.batch(chunk);
        for (const res of batchResults) {
          assertD1ResultOk(res);
        }
      }

      const finishResults = await db.batch([
        db.prepare(upsertSeedMetaSql).bind(seedKey, seedVersion, "complete"),
      ]);
      for (const res of finishResults) assertD1ResultOk(res);

      return true;
    },

    async loadInitial() {
      const out: Record<string, Record<string, unknown>[]> = {};
      if (entries.length === 0) return out;
      const selectStmts = entries.map((entry) => db.prepare(entry.selectSql));
      const batchResults = await db.batch(selectStmts);
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
        const rawRows = extractD1Results(batchResults[i]);
        out[entry.bindingName] = rawRows.map((r) => deserializeDbRow(entry, r));
      }
      return out;
    },

    async persist(ops) {
      if (ops.length === 0) return;
      assertValidPersistOps(ops);
      const stmts: D1PreparedStatementLike[] = [];
      for (const item of ops) {
        const entry = resolved.get(item.table);
        if (!entry) continue;
        if (item.op === "delete") {
          stmts.push(
            db.prepare(entry.deleteSql).bind(toSqliteBindValue(item.key, entry.pkColumn)),
          );
        } else if ((item.op === "insert" || item.op === "update") && item.row) {
          const { sql, params } = serializeWrite(entry, item.row, item.key, item.op === "update");
          stmts.push(db.prepare(sql ?? entry.upsertSql).bind(...params));
        }
      }
      if (stmts.length === 0) return;
      const results = await db.batch(stmts);
      for (const res of results) {
        assertD1ResultOk(res);
      }
    },

    async loadSubset(req) {
      const entry = resolved.get(req.table);
      if (!entry) return [];

      const { sql, boundValues, selectedCols } = buildSqliteSubsetQuery(entry, req);
      const stmt =
        boundValues.length > 0
          ? db.prepare(sql).bind(...boundValues)
          : db.prepare(sql);
      const res = await stmt.all<Record<string, unknown>>();
      const rows = extractD1Results(res);
      if (!selectedCols) return rows.map((r) => deserializeDbRow(entry, r));
      const partialEntry: ResolvedSqliteTable = { ...entry, columns: selectedCols };
      return rows.map((r) => deserializeDbRow(partialEntry, r));
    },
  };
}

export * from "./drizzle-model.js";
export * from "./drizzle-forms.js";
