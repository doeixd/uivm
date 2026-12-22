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
