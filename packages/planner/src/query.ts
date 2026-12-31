/**
 * Typed table descriptors and native @tanstack/db query-based `defineView`.
 *
 * Views are authored with TanStack DB's own `Query` builder and operators, then
 * analyzed once at definition time into a serializable CutPlan.
 */
import {
  BasicIndex,
  DbClient,
  Query,
  and,
  or,
  not,
  eq,
  gt,
  gte,
  lt,
  lte,
  inArray,
  like,
  ilike,
  isUndefined,
  isNull,
  upper,
  lower,
  length,
  concat,
  coalesce,
  caseWhen,
  add,
  subtract,
  multiply,
  divide,
  count,
  sum,
  avg,
  min,
  max,
  include,
  toArray,
  materialize,
  collectionOptions,
  isCollection,
  isCollectionOptions,
  localOnlyCollectionOptions,
  localStorageCollectionOptions,
  indexedDBCollectionOptions,
  type Collection,
  type CollectionOptions,
  type InitialQueryBuilder,
  type QueryBuilder,
  type QueryResult,
} from "@tanstack/db";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { Schema, type LiveStream, type ValidationIssue } from "@doeixd/uivm-core";
import { createLocalCollection, safeCleanupCollection } from "./collections.js";
import { analyzeCutPlan, type CutPlan, type WireProjection } from "./plan.js";
import { analyzeProjection, beginProjection } from "./projection-metadata.js";
import {
  assertNoDuplicateSourceIds,
  getSourceMeta,
  type AnyTableSource,
  type CollectionOfSource,
} from "./sources.js";

export {
  BasicIndex,
  DbClient,
  Query,
  and,
  or,
  not,
  eq,
  gt,
  gte,
  lt,
  lte,
  inArray,
  like,
  ilike,
  isUndefined,
  isNull,
  upper,
  lower,
  length,
  concat,
  coalesce,
  caseWhen,
  add,
  subtract,
  multiply,
  divide,
  count,
  sum,
  avg,
  min,
  max,
  include,
  toArray,
  materialize,
  collectionOptions,
  isCollection,
  isCollectionOptions,
  localOnlyCollectionOptions,
  localStorageCollectionOptions,
  indexedDBCollectionOptions,
};
export type {
  Collection,
  CollectionOptions,
  InitialQueryBuilder,
  QueryBuilder,
  QueryResult,
};

export type TableKind = "server" | "local";

export type TableValidateResult = void | boolean | string | readonly ValidationIssue[];

export type FieldRule<V, Row extends object = any> = (
  value: V,
  row: Readonly<Row>,
) => true | void | string;

export type TableFieldRules<Row extends object> = {
  readonly [K in keyof Row]?: FieldRule<Row[K], Row>;
};

export interface TableMeta<Row extends object = any, InputRow extends object = Row> {
  readonly kind: TableKind;
  readonly name: string;
  readonly keyColumn: string;
  readonly getKey: (row: Row) => string;
  /** A function-derived key cannot be reconstructed from an equality on keyColumn. */
  readonly customKey?: boolean;
  /** Optional optimistic concurrency version column (numeric counter auto-incremented on server, or string etag/timestamp). */
  readonly versionColumn?: string;
  readonly atomic?: Readonly<Record<string, import("./atomic.js").AtomicInteger>>;
  /** Optional client-side ID generator for optimistic inserts (e.g. `createId`). */
  readonly defaultId?: () => string;
  /** Optional default field values (object or context-aware factory) applied before validation on insert/upsert/forms. */
  readonly defaults?: Partial<Row> | ((partial: Readonly<Partial<Row>>) => Partial<Row>);
  /** Optional per-field sync validation rules returning `true`/`undefined` or an error string. */
  readonly rules?: TableFieldRules<Row>;
  /** Optional Standard Schema v1 validator (Effect `Schema.toStandardSchemaV1`, Zod, Valibot, ArkType) forwarded natively to TanStack DB and run on server writes. */
  readonly schema?: StandardSchemaV1<InputRow, Row>;
  /**
   * Optional lightweight sync validator:
   * - return `true` / `undefined` / `[]` for valid
   * - return `false`, a non-empty `string`, or `ValidationIssue[]` (or throw) -> `IvmValidationError` with structured `issues`
   */
  readonly validate?: (row: Row) => TableValidateResult;
  /** Optional per-table server write gate; returning `false` short-circuits BEFORE validation/mutation with `IvmAuthError`. */
  readonly authorize?: (ctx: {
    readonly op: "insert" | "update" | "delete";
    readonly key: string;
    readonly row?: Row;
    readonly session?: unknown;
  }) => boolean | Promise<boolean>;
  /** Optional read-side row-level security scope (FR-4): returns a predicate selecting rows visible to `session`. */
  readonly scope?: (ctx: { readonly session: unknown }) => (row: Readonly<Row>) => boolean;
  /** Local tables only: persist rows to `localStorage` (`true` -> `"uivm:local:<name>"`, or custom key). */
  readonly persist?: boolean | string;
  /** Local tables only: opt in to multi-tab `BroadcastChannel` synchronization. */
  readonly broadcast?: boolean;
  /** Local tables only: FIFO cap on maximum retained rows (>= 1). */
  readonly maxRows?: number;
  /** Local tables only: auto-expiration TTL in milliseconds (fixed number or per-row function). */
  readonly ttlMs?: number | ((row: Readonly<Row>) => number | undefined);
  /** Local tables only: true when created via `localSingleton` / `localAtom`. */
  readonly singleton?: boolean;
  /** Local tables only: optional external TanStack DB `Collection` (e.g. ElectricSQL, PowerSync, TanStack Query, PGlite). */
  readonly collection?: Collection<Row, any>;
}

export type TableSchemaInput<Row extends object, InputRow extends object = Row> =
  | StandardSchemaV1<InputRow, Row>
  | Schema.Codec<Row, InputRow, never, never>;

export interface TableOptions<Row extends object, InputRow extends object = Row> {
  readonly key?: (keyof Row & string) | ((row: Row) => string | number);
  readonly keyColumn?: keyof Row & string;
  /** Optional optimistic concurrency version column (integer counter or string etag/timestamp). */
  readonly versionColumn?: keyof Row & string;
  readonly atomic?: import("./atomic.js").AtomicColumns<Row>;
  /** Optional client-side ID generator for optimistic inserts (e.g. `createId`). */
  readonly defaultId?: () => string;
  /**
   * Default field values applied on `insert` / `upsert` / `draft.insert` /
   * `createFormHandler` before validation. Pass a factory function for dynamic
   * or derived values (receives the sanitized caller partial row).
   */
  readonly defaults?: Partial<Row> | ((partial: Readonly<Partial<Row>>) => Partial<Row>);
  /**
   * Optional per-field sync validation rules. Return `true`/`undefined` when valid,
   * or a non-empty error string. Emits structured `ValidationIssue` entries with
   * `path: fieldName` for `draft.error(field)` and `createFormHandler`.
   */
  readonly rules?: TableFieldRules<Row>;
  /** Standard Schema v1 (Zod, Valibot, ArkType, `Schema.toStandardSchemaV1`) or an Effect `Schema` directly. */
  readonly schema?: TableSchemaInput<Row, InputRow>;
  readonly validate?: (row: Row) => TableValidateResult;
  readonly authorize?: TableMeta<Row, InputRow>["authorize"];
  readonly scope?: TableMeta<Row, InputRow>["scope"];
}

export interface LocalTableOptions<Row extends object, InputRow extends object = Row>
  extends TableOptions<Row, InputRow> {
  /** Persist this local table to `localStorage` (`true` uses `"uivm:local:<name>"`, or pass a custom key). */
  readonly persist?: boolean | string;
  /** Opt in to multi-tab `BroadcastChannel` sync (tab-local by default when omitted/false). */
  readonly broadcast?: boolean;
  /** Maximum number of rows retained in this local table (FIFO eviction of oldest inserted keys; must be >= 1). */
  readonly maxRows?: number;
  /** Optional auto-expiration TTL in milliseconds for each inserted/updated row (fixed or per-row function). */
  readonly ttlMs?: number | ((row: Readonly<Row>) => number | undefined);
  /**
   * Optional external TanStack DB `Collection` (e.g. `@tanstack/electric-db-collection`,
   * `@tanstack/query-db-collection`, `@tanstack/powersync-db-collection`, or a PGlite/IDB collection).
   * UIVM subscribes to live changes and never destroys user-owned external collections on `dispose()`.
   */
  readonly collection?: Collection<Row, any>;
}

export interface Table<
  Row extends object = Record<string, any>,
  Kind extends TableKind = TableKind,
  InputRow extends object = Row,
> {
  readonly __ivmTable: TableMeta<Row, InputRow>;
  readonly __kind?: Kind;
  readonly __row?: Row;
  readonly __input?: InputRow;
}

export type TableOutput<T> = T extends Table<infer R, any, any> ? R : never;
export type TableInput<T> = T extends Table<any, any, infer I> ? I : never;
export type InsertRowOf<T> = T extends Table<infer R, any, infer I>
  ? Partial<R> | Partial<I>
  : never;

function normalizeTableSchema<Row extends object, InputRow extends object>(
  schema: TableSchemaInput<Row, InputRow> | undefined,
): StandardSchemaV1<InputRow, Row> | undefined {
  if (!schema || (typeof schema !== "object" && typeof schema !== "function")) return undefined;
  if ("~standard" in schema) return schema as StandardSchemaV1<InputRow, Row>;
  if (Schema.isSchema(schema)) {
    return Schema.toStandardSchemaV1(schema as any) as unknown as StandardSchemaV1<InputRow, Row>;
  }
  return undefined;
}

function makeTable<Row extends object, InputRow extends object, Kind extends TableKind>(
  kind: Kind,
  name: string,
  options?: LocalTableOptions<Row, InputRow>,
): Table<Row, Kind, InputRow> {
  const keyOption = options?.key;
  const keyColumn =
    options?.keyColumn ??
    (typeof keyOption === "string" ? keyOption : "id");
  const externalGetKey = (
    options?.collection as { config?: { getKey?: (row: Row) => string | number } } | undefined
  )?.config?.getKey;
  const getKey: (row: Row) => string =
    typeof keyOption === "function"
      ? (row) => String(keyOption(row))
      : keyOption !== undefined || !externalGetKey
        ? (row) => {
            const value = (row as Record<string, unknown>)[String(keyColumn)];
            return String(value);
          }
        : (row) => String(externalGetKey(row));
  const normalizedSchema = normalizeTableSchema(options?.schema);
  if (options?.atomic && (kind !== "server" || typeof keyOption === "function" ||
      Object.keys(options.atomic).some(k => k === keyColumn || k === options.versionColumn || k.startsWith("$") ||
        k === "__proto__" || k === "constructor" || k === "prototype"))) {
    throw new TypeError("Atomic fields require non-key, non-version columns on a server table");
  }
  if (options?.collection && (options.maxRows !== undefined || options.ttlMs !== undefined)) {
    throw new Error(
      `localTable "${name}": maxRows and ttlMs policies are only supported on UIVM-owned local tables, not borrowed external collections. Use a bounded view instead.`,
    );
  }
  let normalizedMaxRows: number | undefined;
  if (options?.maxRows !== undefined) {
    if (!Number.isFinite(options.maxRows) || options.maxRows < 1) {
      throw new RangeError(`localTable "${name}" maxRows must be a finite number >= 1`);
    }
    normalizedMaxRows = Math.floor(options.maxRows);
  }
  const meta: TableMeta<Row, InputRow> = {
    kind,
    name,
    keyColumn: String(keyColumn),
    getKey,
    ...(typeof keyOption === "function" ? { customKey: true } : {}),
    ...(options?.versionColumn !== undefined ? { versionColumn: String(options.versionColumn) } : {}),
    ...(options?.atomic ? { atomic: options.atomic as TableMeta["atomic"] & {} } : {}),
    ...(options?.defaultId ? { defaultId: options.defaultId } : {}),
    ...(options?.defaults !== undefined ? { defaults: options.defaults } : {}),
    ...(options?.rules ? { rules: options.rules } : {}),
    ...(normalizedSchema ? { schema: normalizedSchema } : {}),
    ...(options?.validate ? { validate: options.validate } : {}),
    ...(options?.authorize ? { authorize: options.authorize } : {}),
    ...(options?.scope ? { scope: options.scope } : {}),
    ...(options?.persist !== undefined ? { persist: options.persist } : {}),
    ...(options?.broadcast !== undefined ? { broadcast: options.broadcast } : {}),
    ...(normalizedMaxRows !== undefined ? { maxRows: normalizedMaxRows } : {}),
    ...(options?.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
    ...(options?.collection ? { collection: options.collection } : {}),
  };
  return { __ivmTable: meta } as Table<Row, Kind, InputRow>;
}

/**
 * Generates a unique client-side ID suitable for optimistic inserts.
 * Uses `globalThis.crypto.randomUUID()` when available, with a timestamp + random fallback.
 */
export function createId(): string {
  const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return cryptoObj.randomUUID();
  }
  const ts = Date.now().toString(36);
  const rand1 = Math.random().toString(36).slice(2, 10);
  const rand2 = Math.random().toString(36).slice(2, 6);
  return `${ts}-${rand1}-${rand2}`;
}

export interface ParamFieldDef<T = unknown> {
  readonly __ivmParam: true;
  readonly kind: "string" | "number" | "boolean";
  readonly defaultValue: T;
}

/**
 * Declarative parameter helpers for `defineView({ params: { ... } })`.
 * Automatically binds `t.$params` to the `__uivm_route` local singleton.
 */
export const param = {
  string(defaultValue = ""): ParamFieldDef<string> {
    return { __ivmParam: true, kind: "string", defaultValue };
  },
  number(defaultValue = 0): ParamFieldDef<number> {
    return { __ivmParam: true, kind: "number", defaultValue };
  },
  boolean(defaultValue = false): ParamFieldDef<boolean> {
    return { __ivmParam: true, kind: "boolean", defaultValue };
  },
} as const;

export type ParamValuesOf<TParams extends Record<string, ParamFieldDef<any>>> = {
  readonly [K in keyof TParams]: TParams[K] extends ParamFieldDef<infer V> ? V : unknown;
};

export type ViewTablesWithParams<
  TTables extends Record<string, AnyTableSource>,
  TParams extends Record<string, ParamFieldDef<any>> | undefined,
> = TParams extends Record<string, ParamFieldDef<any>>
  ? TTables & { readonly $params: LocalSingleton<ParamValuesOf<TParams>> }
  : TTables;

export const table = <Row extends object, InputRow extends object = Row>(
  name: string,
  options?: TableOptions<Row, InputRow>,
): Table<Row, "server", InputRow> => makeTable("server", name, options);

export const localTable = <Row extends object, InputRow extends object = Row>(
  name: string,
  options?: LocalTableOptions<Row, InputRow>,
): Table<Row, "local", InputRow> => makeTable("local", name, options);

/**
 * Wraps any external TanStack DB `Collection` (e.g. `@tanstack/electric-db-collection`,
 * `@tanstack/query-db-collection`, `@tanstack/powersync-db-collection`, or a custom
 * PGlite/IndexedDB collection) as a client-side UIVM table.
 *
 * Joins seamlessly with UIVM server cuts, `localSingleton` state, `defineDerivedView`,
 * `defineSurface`, DevTools, and SolidJS 2.0 `h.list` / `h.matchEntry`. UIVM never
 * destroys or wipes user-owned external collections on `client.dispose()` / `resetSession()`.
 */
export function fromCollection<
  Row extends object = Record<string, any>,
  TKey extends string | number = string,
>(
  name: string,
  collection: Collection<Row, TKey>,
  options?: Omit<LocalTableOptions<Row>, "collection">,
): Table<Row, "local", Row> {
  return localTable<Row>(name, {
    ...(options ?? {}),
    collection: collection as unknown as Collection<Row, any>,
  });
}

export interface SingletonMeta<State extends object = Record<string, any>> {
  readonly key: string;
  readonly initial: Readonly<State>;
}

export type SingletonRow<State extends object> = State & { readonly id: string };

export interface LocalSingleton<State extends object = Record<string, any>>
  extends Table<SingletonRow<State>, "local", SingletonRow<State>> {
  readonly __ivmSingleton: SingletonMeta<State>;
}

/**
 * Declares a browser-owned singleton local table (e.g. route, active filter,
 * form draft) without manual dummy `{ id: "active" }` key boilerplate.
 *
 * Under the hood this is a genuine `localTable`, so it participates directly in
 * `defineView` joins and parameterized server cuts.
 */
export interface LocalSingletonOptions {
  readonly key?: string;
  /** Persist this singleton to `localStorage` (`true` uses `"uivm:local:<name>"`, or pass a custom key). */
  readonly persist?: boolean | string;
  /** Opt in to multi-tab `BroadcastChannel` sync (tab-local by default when omitted/false). */
  readonly broadcast?: boolean;
}

export function localSingleton<State extends object>(
  name: string,
  initial: State,
  options?: LocalSingletonOptions,
): LocalSingleton<State> {
  const singletonKey = options?.key ?? "singleton";
  const base = makeTable<SingletonRow<State>, SingletonRow<State>, "local">("local", name, {
    key: "id",
    ...(options?.persist !== undefined ? { persist: options.persist } : {}),
    ...(options?.broadcast !== undefined ? { broadcast: options.broadcast } : {}),
  });
  return {
    ...base,
    __ivmTable: {
      ...base.__ivmTable,
      singleton: true,
    },
    __ivmSingleton: {
      key: singletonKey,
      initial: { ...initial },
    },
  } as LocalSingleton<State>;
}

/** Ergonomic alias for `localSingleton`. */
export const localAtom = localSingleton;

export function isLocalSingleton(value: unknown): value is LocalSingleton<any> {
  return (
    value !== null &&
    typeof value === "object" &&
    "__ivmSingleton" in value &&
    "__ivmTable" in value
  );
}

export function getSingletonMeta<State extends object>(
  singleton: LocalSingleton<State>,
): SingletonMeta<State> {
  return singleton.__ivmSingleton;
}

export function getTableMeta(
  tableDef: AnyTableSource | TableMeta<any, any>,
): TableMeta<any, any> {
  return getSourceMeta(tableDef as AnyTableSource);
}

export type BoundCollections<TTables extends Record<string, AnyTableSource>> = {
  readonly [K in keyof TTables]: CollectionOfSource<TTables[K]>;
};

/**
 * Maps TanStack DB's inferred query row type into the client-exposed row type:
 * - Strips `$*` virtual properties
 * - Deeply `Readonly<...>`
 * - Replaces any nested `Collection<ChildRow, ...>` produced by `include(...)`
 *   with `LiveStream<NormalizeViewRow<ChildRow>>`
 */
export type NormalizeViewRow<T> = T extends Collection<infer Child, any, any, any, any>
  ? LiveStream<NormalizeViewRow<Child>>
  : T extends ReadonlyArray<infer U>
    ? ReadonlyArray<NormalizeViewRow<U>>
    : T extends object
      ? {
          readonly [K in keyof T as K extends `$${string}` ? never : K]: NormalizeViewRow<T[K]>;
        }
      : T;

export type InferViewRow<TBuilder extends QueryBuilder<any>> =
  QueryResult<TBuilder> extends ReadonlyArray<infer Row>
    ? NormalizeViewRow<Row>
    : NormalizeViewRow<QueryResult<TBuilder>>;

export interface ViewDef<
  TTables extends Record<string, AnyTableSource> = Record<string, AnyTableSource>,
  Row = any,
> {
  readonly name: string;
  readonly tables: TTables;
  readonly query: (q: InitialQueryBuilder, t: BoundCollections<TTables>) => QueryBuilder<any>;
  readonly plan: CutPlan;
  readonly overscan: number;
  readonly __row?: Row;
}

export interface DefineViewConfig<
  TTables extends Record<string, AnyTableSource>,
  TQuery extends QueryBuilder<any>,
  TParams extends Record<string, ParamFieldDef<any>> | undefined = undefined,
> {
  readonly name: string;
  readonly tables: TTables;
  /**
   * Declarative view parameters (e.g. `{ projectId: param.string("p-core") }`).
   * Automatically creates an internal `__uivm_route` `localSingleton` merged
   * into `view.tables` as `$params` so `t.$params` is strongly typed in `query`.
   */
  readonly params?: TParams;
  readonly query: (
    q: InitialQueryBuilder,
    t: BoundCollections<ViewTablesWithParams<TTables, TParams>>,
  ) => TQuery;
  readonly overscan?: number;
  /**
   * Controls which source-table columns are streamed over the wire:
   * - `"full"` (default): streams complete source rows so optimistic `tx.update` over full row schemas stays lossless.
   * - `"minimal"`: prunes unreferenced columns on the server (ideal for read-heavy views over wide tables).
   */
  readonly wireProjection?: WireProjection;
}

function buildView<
  TTables extends Record<string, AnyTableSource>,
  TQuery extends QueryBuilder<any>,
>(
  name: string,
  tables: TTables,
  query: (q: InitialQueryBuilder, t: BoundCollections<TTables>) => TQuery,
  overscan: number,
  wireProjection: WireProjection = "full",
): ViewDef<TTables, InferViewRow<TQuery>> {
  assertNoDuplicateSourceIds(Object.entries(tables), `defineView("${name}")`);
  const stubs = {} as Record<string, Collection<any, string>>;
  const idToMeta = new Map<string, TableMeta<any, any>>();
  const collections: Array<Collection<any, string>> = [];
  const stubBySourceId = new Map<string, Collection<any, string>>();
  for (const [key, tableDef] of Object.entries(tables)) {
    const meta = getSourceMeta(tableDef, key);
    const id = `__ivm_stub__:${meta.name}`;
    let stub = stubBySourceId.get(id);
    if (!stub) {
      stub = createLocalCollection(meta, [], id);
      stubBySourceId.set(id, stub);
      collections.push(stub);
      idToMeta.set(id, meta);
    }
    stubs[key] = stub;
  }

  try {
    const q = new Query();
    beginProjection(q);
    const builder = query(q, stubs as unknown as BoundCollections<TTables>);
    const ir = (builder as unknown as { _getQuery(): any })._getQuery();
    const plan = analyzeCutPlan(ir, idToMeta, overscan, wireProjection);
    analyzeProjection(q, plan, ir, idToMeta.get(ir.from?.collection?.id));
    return {
      name,
      tables,
      query: query as ViewDef<TTables, InferViewRow<TQuery>>["query"],
      plan,
      overscan,
    };
  } finally {
    for (const collection of collections.reverse()) {
      safeCleanupCollection(collection);
    }
  }
}

export function defineView<
  TTables extends Record<string, AnyTableSource>,
  TParams extends Record<string, ParamFieldDef<any>>,
  TQuery extends QueryBuilder<any>,
>(
  config: DefineViewConfig<TTables, TQuery, TParams> & { readonly params: TParams },
): ViewDef<
  TTables & { readonly $params: LocalSingleton<ParamValuesOf<TParams>> },
  InferViewRow<TQuery>
>;
export function defineView<
  TTables extends Record<string, AnyTableSource>,
  TQuery extends QueryBuilder<any>,
>(
  config: DefineViewConfig<TTables, TQuery, undefined>,
): ViewDef<TTables, InferViewRow<TQuery>>;
export function defineView<
  TTables extends Record<string, AnyTableSource>,
  TQuery extends QueryBuilder<any>,
>(
  name: string,
  tables: TTables,
  query: (q: InitialQueryBuilder, t: BoundCollections<TTables>) => TQuery,
  options?: { readonly overscan?: number; readonly wireProjection?: WireProjection },
): ViewDef<TTables, InferViewRow<TQuery>>;
export function defineView(
  configOrName: DefineViewConfig<any, any, any> | string,
  maybeTables?: Record<string, AnyTableSource>,
  maybeQuery?: (q: InitialQueryBuilder, t: any) => QueryBuilder<any>,
  options?: { readonly overscan?: number; readonly wireProjection?: WireProjection },
): ViewDef<any, any> {
  if (typeof configOrName === "string") {
    if (!maybeTables || !maybeQuery) {
      throw new TypeError("defineView(name, tables, query) requires tables and query");
    }
    return buildView(
      configOrName,
      maybeTables,
      maybeQuery,
      options?.overscan ?? 0,
      options?.wireProjection ?? "full",
    );
  }
  let mergedTables = configOrName.tables;
  if (configOrName.params && Object.keys(configOrName.params).length > 0) {
    const initial: Record<string, unknown> = {};
    for (const [k, fieldDef] of Object.entries(configOrName.params as Record<string, ParamFieldDef<any>>)) {
      initial[k] = fieldDef.defaultValue;
    }
    const paramsSingleton = localSingleton("__uivm_route", initial);
    mergedTables = { ...configOrName.tables, $params: paramsSingleton };
  }
  return buildView(
    configOrName.name,
    mergedTables,
    configOrName.query,
    configOrName.overscan ?? 0,
    configOrName.wireProjection ?? "full",
  );
}

export type TableValidationOutcome<Row extends object> =
  | {
      readonly ok: true;
      readonly value: Row;
      readonly issues: readonly [];
      readonly fieldErrors: Readonly<Record<string, never>>;
    }
  | {
      readonly ok: false;
      readonly issues: readonly ValidationIssue[];
      readonly fieldErrors: Readonly<Record<string, string>>;
      readonly message: string;
    };

function toFieldErrorMap(issues: readonly ValidationIssue[]): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const issue of issues) {
    const key = issue.path && issue.path.length > 0 ? issue.path : "_form";
    if (!(key in out)) out[key] = issue.message;
  }
  return out;
}

const FORBIDDEN_DEFAULT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const DEFAULTS_APPLIED_SYMBOL = Symbol.for("uivm.defaultsApplied");

export interface ApplyTableDefaultsOptions {
  /**
   * When `true`, empty string `""` values in `partial` fall back to `defaults`
   * ONLY for keys where `defaults` provides a non-undefined value, while
   * preserving `""` for fields without a default so `rules` never receive
   * unexpected `undefined`.
   */
  readonly emptyAsUndefined?: boolean;
}

/**
 * Applies a table's declarative `defaults`, `defaultId`, and `versionColumn`
 * onto a partial row object before validation:
 * 1. Sanitizes caller `partial` (stripping prototype-pollution and `$*` keys).
 * 2. Evaluates `defaults` (object or context-aware factory receiving the
 *    sanitized caller partial), stripping prototype-pollution and `$*` keys.
 * 3. Merges `{ ...sanitizedDefaults, ...callerPartial }` so explicit defined
 *    caller properties override defaults (with optional `emptyAsUndefined`
 *    falling back to `sanitizedDefaults` when a caller field is `""`).
 * 4. Fills `defaultId()` when `keyColumn` is missing, `null`, or `""`.
 * 5. Fills `versionColumn = 1` when `versionColumn` is configured and `undefined`.
 */
export function applyTableDefaults<Row extends object>(
  tbl: Table<Row, any, any> | TableMeta<Row, any>,
  partial: Record<string, unknown>,
  options?: ApplyTableDefaultsOptions,
): Record<string, unknown> {
  const meta = getTableMeta(tbl);
  const callerPartial: Record<string, unknown> = {};

  if (partial && typeof partial === "object" && !Array.isArray(partial)) {
    for (const [key, value] of Object.entries(partial)) {
      if (FORBIDDEN_DEFAULT_KEYS.has(key) || key.startsWith("$")) continue;
      if (value !== undefined) callerPartial[key] = value;
    }
  }

  const sanitizedDefaults: Record<string, unknown> = {};
  if (meta.defaults !== undefined) {
    const base =
      typeof meta.defaults === "function"
        ? meta.defaults(callerPartial as Readonly<Partial<Row>>)
        : meta.defaults;
    if (base && typeof base === "object" && !Array.isArray(base)) {
      for (const [key, value] of Object.entries(base as Record<string, unknown>)) {
        if (FORBIDDEN_DEFAULT_KEYS.has(key) || key.startsWith("$")) continue;
        if (value !== undefined) sanitizedDefaults[key] = value;
      }
    }
  }

  const out: Record<string, unknown> = { ...sanitizedDefaults };
  const emptyAsUndefined = options?.emptyAsUndefined === true;

  for (const [key, value] of Object.entries(callerPartial)) {
    if (
      emptyAsUndefined &&
      value === "" &&
      Object.prototype.hasOwnProperty.call(sanitizedDefaults, key)
    ) {
      continue;
    }
    out[key] = value;
  }

  const existingKey = out[meta.keyColumn];
  if (
    (existingKey === undefined || existingKey === null || existingKey === "") &&
    meta.defaultId
  ) {
    out[meta.keyColumn] = meta.defaultId();
  }

  if (
    meta.versionColumn &&
    (out[meta.versionColumn] === undefined ||
      (emptyAsUndefined && out[meta.versionColumn] === ""))
  ) {
    out[meta.versionColumn] = 1;
  }

  Object.defineProperty(out, DEFAULTS_APPLIED_SYMBOL, {
    value: meta.name,
    enumerable: false,
    configurable: true,
  });

  return out;
}

/**
 * Runs a table's declared Standard Schema, per-field `rules`, and/or `validate`
 * hook synchronously, merging all collected issues into a single outcome so
 * client forms, drafts, and server forms share identical validation behavior.
 */
export function validateTableRow<Row extends object, InputRow extends object = Row>(
  tableDef: Table<Row, any, InputRow> | TableMeta<Row, InputRow>,
  row: InputRow | Partial<Row>,
): TableValidationOutcome<Row> {
  const meta = getTableMeta(tableDef);
  let working: unknown = row;
  const issues: ValidationIssue[] = [];
  const schemaFailedFields = new Set<string>();
  let schemaFailed = false;

  if (meta.schema) {
    const standard = (meta.schema as unknown as { "~standard"?: { validate(v: unknown): any } })[
      "~standard"
    ];
    if (standard) {
      let result: any;
      try {
        result = standard.validate(working);
      } catch (error) {
        schemaFailed = true;
        const msg = error instanceof Error ? error.message : String(error);
        issues.push({ message: msg });
      }
      if (result && "issues" in result && result.issues) {
        schemaFailed = true;
        const raw = Array.isArray(result.issues) ? result.issues : [result.issues];
        for (const issue of raw) {
          const msg = issue && typeof issue.message === "string" ? issue.message : String(issue);
          const path = Array.isArray(issue?.path)
            ? issue.path
                .map((seg: any) =>
                  seg && typeof seg === "object" && "key" in seg ? String(seg.key) : String(seg),
                )
                .filter(Boolean)
                .join(".")
            : undefined;
          if (path) {
            schemaFailedFields.add(path);
            issues.push({ path, message: msg });
          } else {
            issues.push({ message: msg });
          }
        }
      } else if (result && result.value && typeof result.value === "object") {
        working = result.value;
      }
    }
  }

  if (meta.rules) {
    const record =
      working && typeof working === "object" && !Array.isArray(working)
        ? (working as Record<string, unknown>)
        : {};
    for (const [fieldName, rule] of Object.entries(meta.rules)) {
      if (typeof rule !== "function") continue;
      try {
        const res = (rule as FieldRule<unknown, Row>)(record[fieldName], working as Readonly<Row>);
        if (typeof res === "string" && res.trim().length > 0) {
          issues.push({ path: fieldName, message: res });
        }
      } catch (error) {
        if (!schemaFailedFields.has(fieldName) && !schemaFailed) {
          const msg = error instanceof Error ? error.message : String(error);
          issues.push({ path: fieldName, message: msg });
        }
      }
    }
  }

  if (meta.validate) {
    let outcome: TableValidateResult;
    try {
      outcome = meta.validate(working as Row);
    } catch (error) {
      if (!schemaFailed) {
        const msg = error instanceof Error ? error.message : String(error);
        issues.push({ message: msg });
      }
      outcome = undefined;
    }
    if (outcome === false) {
      issues.push({ message: `Invalid row for table ${meta.name}` });
    } else if (typeof outcome === "string" && outcome.trim().length > 0) {
      issues.push({ message: outcome });
    } else if (Array.isArray(outcome) && outcome.length > 0) {
      for (const i of outcome) {
        if (typeof i === "string") {
          issues.push({ message: i });
        } else if (i.path) {
          issues.push({ path: String(i.path), message: String(i.message) });
        } else {
          issues.push({ message: String(i.message) });
        }
      }
    }
  }

  if (issues.length > 0) {
    return {
      ok: false,
      issues,
      fieldErrors: toFieldErrorMap(issues),
      message: issues.map((i) => i.message).join("; "),
    };
  }

  return { ok: true, value: working as Row, issues: [], fieldErrors: {} };
}
