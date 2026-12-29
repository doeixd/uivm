/**
 * Pure structural Drizzle schema normalizer, publication-policy configuration,
 * derived UIVM tables / lazy TanStack DB collections / Standard Schema +
 * Effect Schema validators / typed SQLite persistence bindings, and optional
 * deterministic build-time compiler.
 *
 * Strictly zero runtime dependency on `drizzle-orm` or SQLite drivers —
 * introspects Drizzle's runtime structural metadata (`Symbol.for("drizzle:*")`)
 * with zero I/O and never evaluates dynamic default functions during discovery.
 */
import {
  collectionOptions,
  localOnlyCollectionOptions,
  type Collection,
  type CollectionOptions,
} from "@tanstack/db";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { Schema, type ValidationIssue } from "@doeixd/uivm-core";
import { createDb, type BoundDb, type DbCreateClientConfig } from "./db.js";
import type { IvmClient } from "./client.js";
import type { DerivedViewDef } from "./derived.js";
import {
  createSqlitePersistence,
  type CreateSqlitePersistenceOptions,
  type SqliteColumnSpec,
  type SqlitePersistenceAdapter,
  type SqliteSyncLike,
  type SqliteTableBinding,
} from "./drizzle.js";
import {
  table,
  type FieldRule,
  type Table,
  type TableFieldRules,
  type TableOptions,
  type ViewDef,
} from "./query.js";
import {
  defineModelFilters,
  defineModelForm,
  defineModelGrid,
  type DraftOf,
  type ErrorsOf,
  type FilterOf,
  type FilterStateFromConfig,
  type FormFieldKeysOfSpec,
  type FormFieldOption,
  type InputOf,
  type ModelFiltersConfig,
  type ModelFiltersDef,
  type ModelFormConfig,
  type ModelFormDef,
  type ModelFormFieldsSpec,
  type ModelGridConfig,
  type ModelGridDef,
} from "./drizzle-forms.js";

export type { DraftOf, ErrorsOf, FilterOf, InputOf };

// ---------------------------------------------------------------------------
// Structural Drizzle Types & Type-Level Helpers
// ---------------------------------------------------------------------------

export interface DrizzleTableLike<
  Row extends object = Record<string, any>,
  Insert extends object = Row,
> {
  readonly $inferSelect: Row;
  readonly $inferInsert?: Insert;
  readonly [key: PropertyKey]: any;
}

export type DrizzleSchemaMap = Readonly<Record<string, DrizzleTableLike<any, any>>>;

export type DrizzleSelectOf<T> = T extends { readonly $inferSelect: infer R }
  ? R extends object
    ? R
    : Record<string, any>
  : Record<string, any>;

export type DrizzleInsertOf<T> = T extends { readonly $inferInsert: infer I }
  ? I extends object
    ? I
    : DrizzleSelectOf<T>
  : DrizzleSelectOf<T>;

type Prettify<T> = { [K in keyof T]: T[K] } & {};

type OptionalKeysOf<T extends object> = {
  [K in keyof T]-?: {} extends Pick<T, K> ? K : never;
}[keyof T];

type RequiredKeysOf<T extends object> = Exclude<keyof T, OptionalKeysOf<T>>;

type InferDrizzleKeyType<TTable> = TTable extends { readonly $inferSelect: infer Row extends object }
  ? {
      [K in keyof TTable]: TTable[K] extends { readonly _: { readonly isPrimaryKey: true } }
        ? K extends keyof Row
          ? Row[K]
          : never
        : TTable[K] extends { readonly primary: true }
          ? K extends keyof Row
            ? Row[K]
            : never
          : never;
    }[keyof TTable] extends infer PK
    ? [PK] extends [never]
      ? "id" extends keyof Row
        ? Row["id"]
        : string
      : PK
    : string
  : string;

export interface ConfiguredEntityPhantom<
  Row extends object,
  Insert extends object,
  Key,
  Create extends object,
  Patch extends object,
  Relations extends Record<string, NormalizedRelation> = Record<string, NormalizedRelation>,
> {
  readonly row: Row;
  readonly insert: Insert;
  readonly key: Key;
  readonly create: Create;
  readonly patch: Patch;
  readonly relations: Relations;
}

export interface ConfiguredEntityTable<
  Row extends object = Record<string, any>,
  Insert extends object = Row,
  Key = string,
  Create extends object = Partial<Row>,
  Patch extends object = Partial<Row>,
  Relations extends Record<string, NormalizedRelation> = Record<string, NormalizedRelation>,
> extends Table<Row, "server", Insert> {
  readonly __drizzleEntity?: ConfiguredEntityPhantom<Row, Insert, Key, Create, Patch, Relations>;
}

/** Extract the row type from a configured Drizzle table, UIVM `Table`, Drizzle table, or view. */
export type RowOf<T> = T extends ConfiguredEntityTable<infer R, any, any, any, any, any>
  ? R
  : T extends Table<infer R, any, any>
    ? R
    : T extends { readonly $inferSelect: infer R extends object }
      ? R
      : T extends DerivedViewDef<any, infer Out, any, any>
        ? Out
        : T extends ViewDef<any, infer R>
          ? R
          : never;

/** Extract the SQL insert type from a configured Drizzle table, UIVM `Table`, or Drizzle table. */
export type InsertOf<T> = T extends ConfiguredEntityTable<any, infer I, any, any, any, any>
  ? I
  : T extends Table<any, any, infer I>
    ? I
    : T extends { readonly $inferInsert: infer I extends object }
      ? I
      : RowOf<T>;

/** Extract the primary key type (preserving numeric vs string identity) from a table or collection. */
export type KeyOf<T> = T extends ConfiguredEntityTable<any, any, infer K, any, any, any>
  ? K
  : T extends Collection<any, infer K, any, any, any>
    ? K
    : T extends CollectionOptions<any, infer K, any, any>
      ? K
      : T extends DrizzleTableLike<any, any>
        ? InferDrizzleKeyType<T>
        : T extends Table<infer R, any, any>
          ? "id" extends keyof R
            ? R["id"]
            : string
          : string;

/** Extract the exact field type `K` from a table or Drizzle schema object. */
export type FieldOf<T, K extends keyof RowOf<T>> = RowOf<T>[K];

/** Extract the public `publish.create` input type from a configured Drizzle entity table. */
export type CreateOf<T> = T extends ConfiguredEntityTable<any, any, any, infer C, any, any>
  ? C
  : Partial<InsertOf<T>>;

/** Extract the public `publish.patch` input type from a configured Drizzle entity table. */
export type PatchOf<T> = T extends ConfiguredEntityTable<any, any, any, any, infer P, any>
  ? P
  : Partial<RowOf<T>>;

/** Extract the normalized relations map type from a configured Drizzle entity table. */
export type RelationsOf<T> = T extends ConfiguredEntityTable<any, any, any, any, any, infer Rel>
  ? Rel
  : Readonly<Record<string, NormalizedRelation>>;

/** Extract the output row type from a `ViewDef` or `DerivedViewDef`. */
export type ViewOf<V> = V extends DerivedViewDef<any, infer Out, any, any>
  ? Out
  : V extends ViewDef<any, infer Row>
    ? Row
    : never;

// ---------------------------------------------------------------------------
// Normalized Structural Model Types
// ---------------------------------------------------------------------------

export type ColumnKind =
  | "string"
  | "number"
  | "boolean"
  | "enum"
  | "date"
  | "json"
  | "unknown";

export type DefaultProvenance = "none" | "literal" | "sql" | "fn";

export type FieldControlKind =
  | "text"
  | "textarea"
  | "number"
  | "checkbox"
  | "select"
  | "date"
  | "json"
  | "custom";

export interface ReversibleKeyCodec<Row extends object = Record<string, any>, Key = string> {
  readonly encode: (row: Readonly<Row>) => Key;
  readonly decode: (key: Key) => Partial<Row>;
}

export interface NormalizedColumnModel {
  readonly key: string;
  readonly columnName: string;
  readonly kind: ColumnKind;
  readonly sqlType: "TEXT" | "INTEGER" | "REAL" | "BLOB";
  readonly dataType: string;
  readonly columnType: string;
  readonly enumValues?: readonly string[];
  readonly nullable: boolean;
  readonly notNull: boolean;
  readonly hasDefault: boolean;
  readonly defaultProvenance: DefaultProvenance;
  /** Exact literal default (`0`, `false`, `""`, `null`, etc.), `"sql"` for SQL defaults, or `undefined` for dynamic functions/none. */
  readonly defaultValue?: string | number | boolean | null;
  readonly primary: boolean;
  readonly unique: boolean;
  readonly generated: boolean;
  readonly readOnly: boolean;
  readonly isBoolean: boolean;
  readonly isJson: boolean;
  readonly isDecimal: boolean;
}

export interface NormalizedForeignKey {
  readonly name?: string;
  readonly fromEntity: string;
  readonly fromColumns: readonly string[];
  readonly fromColumnNames: readonly string[];
  readonly toEntity?: string;
  readonly toTableName: string;
  readonly toColumns: readonly string[];
  readonly toColumnNames: readonly string[];
  readonly composite: boolean;
}

export interface NormalizedRelation {
  readonly name: string;
  readonly cardinality: "one" | "many";
  readonly direction: "outgoing" | "inverse";
  readonly fromEntity: string;
  readonly fromColumn: string;
  readonly toEntity: string;
  readonly toColumn: string;
  readonly selfReferential: boolean;
}

export interface NormalizedEntityModel {
  readonly id: string;
  readonly tableName: string;
  readonly columns: readonly NormalizedColumnModel[];
  readonly columnsByKey: ReadonlyMap<string, NormalizedColumnModel>;
  readonly columnsByName: ReadonlyMap<string, NormalizedColumnModel>;
  readonly primaryKeys: readonly string[];
  readonly keyColumn: string;
  readonly keyKind: ColumnKind;
  readonly keyCodec?: ReversibleKeyCodec<any, any>;
  readonly foreignKeys: readonly NormalizedForeignKey[];
  readonly relations: Readonly<Record<string, NormalizedRelation>>;
  readonly drizzleTable: DrizzleTableLike<any, any>;
}

export interface FromDrizzleOptions<TSchema extends DrizzleSchemaMap = DrizzleSchemaMap> {
  /**
   * Explicit reversible key codecs for tables that use composite primary keys
   * or omit a single primary key column.
   */
  readonly keys?: {
    readonly [K in keyof TSchema]?: ReversibleKeyCodec<DrizzleSelectOf<TSchema[K]>, any>;
  };
}

// ---------------------------------------------------------------------------
// Configuration, Publication Policies, & Validation Schemas
// ---------------------------------------------------------------------------

export interface FieldConstraintConfig<V = any> {
  readonly trim?: boolean;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly min?: number;
  readonly max?: number;
  readonly pattern?: RegExp | string;
  readonly label?: string;
  readonly description?: string;
  readonly placeholder?: string;
  readonly control?: FieldControlKind;
  readonly rows?: number;
  readonly step?: number;
  readonly optionLabels?: Readonly<Record<string, string>>;
  readonly validate?: (value: V) => true | void | string;
}

export interface EntityPublishPolicy<K extends string = string> {
  readonly read?: readonly K[];
  readonly create?: readonly K[];
  readonly patch?: readonly K[];
  readonly filter?: readonly K[];
  readonly sort?: readonly K[];
}

export interface EntityConfigureOptions<
  Row extends object = Record<string, any>,
  Insert extends object = Row,
  TPublish extends EntityPublishPolicy<keyof Row & string> = EntityPublishPolicy<keyof Row & string>,
> {
  readonly tableName?: string;
  readonly defaultId?: () => string;
  readonly defaults?: Partial<Row> | ((partial: Readonly<Partial<Row>>) => Partial<Row>);
  readonly fields?: { readonly [K in keyof Row & string]?: FieldConstraintConfig<Row[K]> };
  readonly publish?: TPublish;
  readonly rules?: TableFieldRules<Row>;
  readonly validate?: TableOptions<Row, Insert>["validate"];
  readonly authorize?: TableOptions<Row, Insert>["authorize"];
  readonly scope?: TableOptions<Row, Insert>["scope"];
  readonly versionColumn?: keyof Row & string;
}

export interface ConfigureModelInput<TSchema extends DrizzleSchemaMap> {
  readonly entities: {
    readonly [K in keyof TSchema]?: EntityConfigureOptions<
      DrizzleSelectOf<TSchema[K]>,
      DrizzleInsertOf<TSchema[K]>
    >;
  };
}

export interface PublishedFieldMeta<V = unknown> {
  readonly key: string;
  readonly columnName: string;
  readonly kind: ColumnKind;
  readonly nullable: boolean;
  readonly required: boolean;
  readonly hasDefault: boolean;
  readonly defaultProvenance: DefaultProvenance;
  readonly defaultValue?: V;
  readonly enumValues?: readonly string[];
  readonly options: readonly FormFieldOption[];
  readonly constraints: Readonly<{
    readonly trim?: boolean;
    readonly minLength?: number;
    readonly maxLength?: number;
    readonly min?: number;
    readonly max?: number;
    readonly pattern?: RegExp | string;
  }>;
  readonly presentation: Readonly<{
    readonly label: string;
    readonly description?: string;
    readonly placeholder?: string;
    readonly control: FieldControlKind;
    readonly rows?: number;
    readonly step?: number;
    readonly optionLabels?: Readonly<Record<string, string>>;
  }>;
  readonly capabilities: Readonly<{
    readonly read: boolean;
    readonly create: boolean;
    readonly patch: boolean;
    readonly filter: boolean;
    readonly sort: boolean;
  }>;
}

export type FieldValidationResult<T> =
  | {
      readonly ok: true;
      readonly value: T;
      readonly issues: readonly [];
      readonly fieldErrors: Readonly<Record<string, never>>;
    }
  | {
      readonly ok: false;
      readonly issues: readonly ValidationIssue[];
      readonly fieldErrors: Readonly<Record<string, string>>;
      readonly message: string;
    };

export interface ModelSchema<Out = unknown, In = unknown> extends StandardSchemaV1<In, Out> {
  readonly fields: readonly string[];
  readonly effectSchema?: Schema.Top;
  validate(value: unknown): FieldValidationResult<Out>;
}

export interface EntitySchemas<
  TSelect extends object = Record<string, any>,
  TInsert extends object = Record<string, any>,
  TCreate extends object = Record<string, any>,
  TPatch extends object = Record<string, any>,
> {
  readonly select: ModelSchema<TSelect, Record<string, unknown>>;
  readonly insert: ModelSchema<TInsert, Record<string, unknown>>;
  readonly create: ModelSchema<TCreate, Record<string, unknown>>;
  readonly patch: ModelSchema<TPatch, Record<string, unknown>>;
  /** Alias for `patch`. */
  readonly update: ModelSchema<TPatch, Record<string, unknown>>;
}

export interface ConfiguredEntityRuntime {
  readonly normalized: NormalizedEntityModel;
  readonly publishSets: Readonly<{
    readonly read: ReadonlySet<string>;
    readonly create: ReadonlySet<string>;
    readonly patch: ReadonlySet<string>;
    readonly filter: ReadonlySet<string>;
    readonly sort: ReadonlySet<string>;
    readonly all: ReadonlySet<string>;
  }>;
  readonly publishedFields: Readonly<Record<string, PublishedFieldMeta<any>>>;
  readonly fieldConfigs: Readonly<Record<string, FieldConstraintConfig<any>>>;
  readonly getKey: (row: Record<string, unknown>) => string | number;
  readonly validateFieldValue: (fieldKey: string, value: unknown) => readonly ValidationIssue[];
}

// Type-level publication helpers
type PublishKeysOf<TConfig, E, Cap extends keyof EntityPublishPolicy> =
  TConfig extends { readonly entities: infer TEntities }
    ? E extends keyof TEntities
      ? TEntities[E] extends { readonly publish: infer TPub }
        ? Cap extends keyof TPub
          ? TPub[Cap] extends readonly (infer K extends string)[]
            ? K
            : never
          : never
        : never
      : never
    : never;

type AllPublishedKeysOf<TConfig, E> =
  | PublishKeysOf<TConfig, E, "read">
  | PublishKeysOf<TConfig, E, "create">
  | PublishKeysOf<TConfig, E, "patch">
  | PublishKeysOf<TConfig, E, "filter">
  | PublishKeysOf<TConfig, E, "sort">;

type EntitySelectType<TSchema extends DrizzleSchemaMap, TConfig, E extends keyof TSchema> = Prettify<
  Pick<DrizzleSelectOf<TSchema[E]>, Extract<PublishKeysOf<TConfig, E, "read">, keyof DrizzleSelectOf<TSchema[E]>>>
>;

type EntityCreateType<TSchema extends DrizzleSchemaMap, TConfig, E extends keyof TSchema> = Prettify<
  {
    [K in Extract<
      PublishKeysOf<TConfig, E, "create">,
      RequiredKeysOf<DrizzleInsertOf<TSchema[E]>>
    > &
      keyof DrizzleSelectOf<TSchema[E]>]: DrizzleSelectOf<TSchema[E]>[K];
  } & {
    [K in Exclude<
      Extract<PublishKeysOf<TConfig, E, "create">, keyof DrizzleSelectOf<TSchema[E]>>,
      RequiredKeysOf<DrizzleInsertOf<TSchema[E]>>
    >]?: DrizzleInsertOf<TSchema[E]>[K & keyof DrizzleInsertOf<TSchema[E]>];
  }
>;

type EntityPatchType<TSchema extends DrizzleSchemaMap, TConfig, E extends keyof TSchema> = Prettify<{
  [K in Extract<PublishKeysOf<TConfig, E, "patch">, keyof DrizzleSelectOf<TSchema[E]>>]?: DrizzleSelectOf<
    TSchema[E]
  >[K];
}>;

type EntityInsertPublicKeys<TConfig, E> =
  | PublishKeysOf<TConfig, E, "read">
  | PublishKeysOf<TConfig, E, "create">;

type EntityInsertPublicType<TSchema extends DrizzleSchemaMap, TConfig, E extends keyof TSchema> = Prettify<
  Partial<
    Pick<
      DrizzleSelectOf<TSchema[E]>,
      Extract<EntityInsertPublicKeys<TConfig, E>, keyof DrizzleSelectOf<TSchema[E]>>
    >
  >
>;

export type ConfiguredTablesMap<TSchema extends DrizzleSchemaMap, TConfig> = {
  readonly [E in keyof TSchema]: ConfiguredEntityTable<
    DrizzleSelectOf<TSchema[E]>,
    DrizzleInsertOf<TSchema[E]>,
    InferDrizzleKeyType<TSchema[E]>,
    EntityCreateType<TSchema, TConfig, E>,
    EntityPatchType<TSchema, TConfig, E>,
    Readonly<Record<string, NormalizedRelation>>
  >;
};

export type ConfiguredCollectionsMap<TSchema extends DrizzleSchemaMap> = {
  readonly [E in keyof TSchema]: CollectionOptions<
    DrizzleSelectOf<TSchema[E]>,
    InferDrizzleKeyType<TSchema[E]> extends string | number
      ? InferDrizzleKeyType<TSchema[E]>
      : string
  >;
};

export type ConfiguredFieldsMap<TSchema extends DrizzleSchemaMap, TConfig> = {
  readonly [E in keyof TSchema]: {
    readonly [K in Extract<
      AllPublishedKeysOf<TConfig, E>,
      keyof DrizzleSelectOf<TSchema[E]> & string
    >]: PublishedFieldMeta<DrizzleSelectOf<TSchema[E]>[K]>;
  };
};

export type ConfiguredSchemasMap<TSchema extends DrizzleSchemaMap, TConfig> = {
  readonly [E in keyof TSchema]: EntitySchemas<
    EntitySelectType<TSchema, TConfig, E>,
    EntityInsertPublicType<TSchema, TConfig, E>,
    EntityCreateType<TSchema, TConfig, E>,
    EntityPatchType<TSchema, TConfig, E>
  >;
};

export type ConfiguredPersistenceBindings<TSchema extends DrizzleSchemaMap> = {
  readonly [E in keyof TSchema]: SqliteTableBinding<DrizzleSelectOf<TSchema[E]>>;
};

export interface TypedSqlitePersistenceAdapter<TSchema extends DrizzleSchemaMap>
  extends Omit<SqlitePersistenceAdapter, "loadInitial"> {
  loadInitial(): {
    readonly [E in keyof TSchema]: readonly DrizzleSelectOf<TSchema[E]>[];
  };
}

export interface ConfiguredDrizzleModel<
  TSchema extends DrizzleSchemaMap,
  TConfig extends ConfigureModelInput<TSchema> = ConfigureModelInput<TSchema>,
> {
  readonly __uivmConfiguredDrizzleModel: true;
  readonly model: DrizzleModel<TSchema>;
  readonly tables: ConfiguredTablesMap<TSchema, TConfig>;
  readonly collections: ConfiguredCollectionsMap<TSchema>;
  readonly fields: ConfiguredFieldsMap<TSchema, TConfig>;
  readonly schemas: ConfiguredSchemasMap<TSchema, TConfig>;
  readonly relations: {
    readonly [E in keyof TSchema]: Readonly<Record<string, NormalizedRelation>>;
  };
  readonly persistence: {
    readonly bindings: ConfiguredPersistenceBindings<TSchema>;
    createSqlite(
      db: SqliteSyncLike,
      options?: CreateSqlitePersistenceOptions,
    ): TypedSqlitePersistenceAdapter<TSchema>;
  };
  form<
    E extends keyof TSchema & string,
    const TMode extends "create" | "edit",
    const TFields extends ModelFormFieldsSpec<
      Extract<
        TMode extends "create"
          ? PublishKeysOf<TConfig, E, "create">
          : PublishKeysOf<TConfig, E, "patch">,
        keyof DrizzleSelectOf<TSchema[E]> & string
      >
    >,
    const TContext extends readonly (keyof DrizzleSelectOf<TSchema[E]> & string)[] = readonly [],
  >(
    entity: E,
    config: ModelFormConfig<
      Extract<
        TMode extends "create"
          ? PublishKeysOf<TConfig, E, "create">
          : PublishKeysOf<TConfig, E, "patch">,
        keyof DrizzleSelectOf<TSchema[E]> & string
      >,
      TFields,
      TContext,
      TMode
    >,
  ): ModelFormDef<
    DrizzleSelectOf<TSchema[E]>,
    Extract<FormFieldKeysOfSpec<TFields>, keyof DrizzleSelectOf<TSchema[E]> & string>,
    TContext[number],
    TMode
  >;
  filters<
    E extends keyof TSchema & string,
    const TFilterConfig extends ModelFiltersConfig<
      Extract<PublishKeysOf<TConfig, E, "filter">, keyof DrizzleSelectOf<TSchema[E]> & string>
    >,
  >(
    entity: E,
    config: TFilterConfig,
  ): ModelFiltersDef<
    DrizzleSelectOf<TSchema[E]>,
    FilterStateFromConfig<DrizzleSelectOf<TSchema[E]>, TFilterConfig>
  >;
  grid<E extends keyof TSchema & string>(
    entity: E,
    config: ModelGridConfig<
      DrizzleSelectOf<TSchema[E]>,
      Extract<PublishKeysOf<TConfig, E, "read">, keyof DrizzleSelectOf<TSchema[E]> & string>
    >,
  ): ModelGridDef<DrizzleSelectOf<TSchema[E]>>;
  createClient<TOverrides extends Partial<Record<string, Collection<any, any, any, any, any>>> = Record<never, never>>(
    config: DbCreateClientConfig<ConfiguredTablesMap<TSchema, TConfig>, TOverrides>,
  ): IvmClient & { readonly db: BoundDb<ConfiguredTablesMap<TSchema, TConfig>, TOverrides> };
  /** Internal runtime lookup map used by `drizzle-forms.ts` and `compileDrizzleArtifacts`. */
  readonly __internal: {
    readonly entities: ReadonlyMap<string, ConfiguredEntityRuntime>;
  };
}

export interface DrizzleModel<TSchema extends DrizzleSchemaMap> {
  readonly __uivmDrizzleModel: true;
  readonly entities: { readonly [E in keyof TSchema]: NormalizedEntityModel };
  readonly relations: {
    readonly [E in keyof TSchema]: Readonly<Record<string, NormalizedRelation>>;
  };
  configure<const TConfig extends ConfigureModelInput<TSchema>>(
    config: TConfig,
  ): ConfiguredDrizzleModel<TSchema, TConfig>;
}

// ---------------------------------------------------------------------------
// Structural Drizzle Introspection Helpers (Zero drizzle-orm dependency)
// ---------------------------------------------------------------------------

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const hasOwn = Object.prototype.hasOwnProperty;

const SYM_NAME = Symbol.for("drizzle:Name");
const SYM_NAME_LOWER = Symbol.for("drizzle:name");
const SYM_COLUMNS = Symbol.for("drizzle:Columns");
const SYM_EXTRA_CFG_BUILDER = Symbol.for("drizzle:ExtraConfigBuilder");
const SYM_EXTRA_CFG_COLS = Symbol.for("drizzle:ExtraConfigColumns");
const SYM_SQLITE_FKS = Symbol.for("drizzle:SQLiteInlineForeignKeys");
const SYM_PG_FKS = Symbol.for("drizzle:PgInlineForeignKeys");
const SYM_MYSQL_FKS = Symbol.for("drizzle:MySqlInlineForeignKeys");
const SYM_GENERIC_FKS = Symbol.for("drizzle:ForeignKeys");
const SYM_COMPOSITE_PK = Symbol.for("drizzle:CompositePrimaryKeys");

function inferTableName(tableObj: Record<PropertyKey, unknown>, fallbackId: string): string {
  const candidates: unknown[] = [
    tableObj[SYM_NAME],
    tableObj[SYM_NAME_LOWER],
    (tableObj["_"] as { name?: unknown } | undefined)?.name,
    typeof tableObj["tableName"] === "string" ? tableObj["tableName"] : undefined,
    typeof tableObj["name"] === "string" ? tableObj["name"] : undefined,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.length > 0) return c;
  }
  return fallbackId;
}

function isColumnObject(val: unknown): val is Record<string, unknown> {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  const rec = val as Record<string, unknown>;
  return (
    typeof rec.name === "string" ||
    typeof rec.dataType === "string" ||
    typeof rec.columnType === "string" ||
    typeof rec.getSQLType === "function" ||
    typeof rec.primary === "boolean" ||
    typeof rec.notNull === "boolean"
  );
}

function extractRawColumnsMap(tableObj: Record<PropertyKey, unknown>): Record<string, Record<string, unknown>> {
  const symCols = tableObj[SYM_COLUMNS];
  if (symCols && typeof symCols === "object" && !Array.isArray(symCols)) {
    const out: Record<string, Record<string, unknown>> = {};
    for (const [k, v] of Object.entries(symCols as Record<string, unknown>)) {
      if (UNSAFE_KEYS.has(k) || !isColumnObject(v)) continue;
      out[k] = v;
    }
    if (Object.keys(out).length > 0) return out;
  }

  const out: Record<string, Record<string, unknown>> = {};
  for (const [k, v] of Object.entries(tableObj as Record<string, unknown>)) {
    if (k.startsWith("_") || k.startsWith("$") || UNSAFE_KEYS.has(k)) continue;
    if (!isColumnObject(v)) continue;
    out[k] = v;
  }
  return out;
}

function inferSqlType(col: Record<string, unknown>): "TEXT" | "INTEGER" | "REAL" | "BLOB" {
  if (typeof col.sqlType === "string") {
    const upper = col.sqlType.toUpperCase();
    if (upper === "TEXT" || upper === "INTEGER" || upper === "REAL" || upper === "BLOB") {
      return upper;
    }
  }
  if (typeof col.getSQLType === "function") {
    try {
      const sqlLower = String((col.getSQLType as () => unknown)()).toLowerCase();
      if (sqlLower.includes("int") || sqlLower.includes("bool")) return "INTEGER";
      if (
        sqlLower.includes("real") ||
        sqlLower.includes("floa") ||
        sqlLower.includes("doub") ||
        sqlLower.includes("num") ||
        sqlLower.includes("dec")
      ) {
        return "REAL";
      }
      if (sqlLower.includes("blob") || sqlLower.includes("bin")) return "BLOB";
      if (sqlLower.includes("text") || sqlLower.includes("char") || sqlLower.includes("clob")) {
        return "TEXT";
      }
    } catch {
      /* ignore */
    }
  }
  const colType = typeof col.columnType === "string" ? col.columnType.toLowerCase() : "";
  if (colType.includes("bool") || colType.includes("int") || colType.includes("timestamp")) {
    return "INTEGER";
  }
  if (colType.includes("real") || colType.includes("float") || colType.includes("double")) {
    return "REAL";
  }
  if (colType.includes("blob") || colType.includes("bytea")) return "BLOB";
  const dt = typeof col.dataType === "string" ? col.dataType.toLowerCase() : "";
  if (dt === "boolean" || dt === "bigint" || dt === "date") return "INTEGER";
  if (dt === "number") return "REAL";
  if (dt === "buffer") return "BLOB";
  return "TEXT";
}

function inferColumnKind(
  col: Record<string, unknown>,
  enumValues: readonly string[] | undefined,
): {
  readonly kind: ColumnKind;
  readonly isBoolean: boolean;
  readonly isJson: boolean;
  readonly isDecimal: boolean;
} {
  const dt = typeof col.dataType === "string" ? col.dataType.toLowerCase() : "";
  const ct = typeof col.columnType === "string" ? col.columnType.toLowerCase() : "";
  const isBoolean = dt === "boolean" || ct.includes("boolean");
  const isJson = dt === "json" || ct.includes("json");
  const isDecimal = ct.includes("decimal") || ct.includes("numeric");

  if (enumValues && enumValues.length > 0) {
    return { kind: "enum", isBoolean: false, isJson: false, isDecimal: false };
  }
  if (isBoolean) {
    return { kind: "boolean", isBoolean: true, isJson: false, isDecimal: false };
  }
  if (isJson) {
    return { kind: "json", isBoolean: false, isJson: true, isDecimal: false };
  }
  if (dt === "date" || ct.includes("timestamp") || ct.includes("date")) {
    return { kind: "date", isBoolean: false, isJson: false, isDecimal: false };
  }
  if (dt === "number" || dt === "bigint" || ct.includes("int") || ct.includes("real") || ct.includes("float") || ct.includes("double")) {
    return { kind: "number", isBoolean: false, isJson: false, isDecimal };
  }
  if (dt === "string" || ct.includes("text") || ct.includes("varchar") || ct.includes("char") || ct.includes("uuid") || isDecimal) {
    return { kind: "string", isBoolean: false, isJson: false, isDecimal };
  }
  return { kind: "unknown", isBoolean: false, isJson: false, isDecimal: false };
}

function isSqlExpressionLike(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  return (
    Array.isArray(rec.queryChunks) ||
    typeof rec.getSQL === "function" ||
    rec.sql === true ||
    rec._tag === "SQL"
  );
}

function extractDefaultInfo(col: Record<string, unknown>): {
  readonly hasDefault: boolean;
  readonly defaultProvenance: DefaultProvenance;
  readonly defaultValue?: string | number | boolean | null;
} {
  // NEVER call defaultFn / onUpdateFn / function defaults during discovery!
  if (typeof col.defaultFn === "function" || typeof col.default === "function") {
    return { hasDefault: true, defaultProvenance: "fn" };
  }
  if (hasOwn.call(col, "default") && col.default !== undefined) {
    if (isSqlExpressionLike(col.default)) {
      return { hasDefault: true, defaultProvenance: "sql", defaultValue: "sql" };
    }
    if (
      typeof col.default === "string" ||
      typeof col.default === "number" ||
      typeof col.default === "boolean" ||
      col.default === null
    ) {
      return {
        hasDefault: true,
        defaultProvenance: "literal",
        defaultValue: col.default,
      };
    }
    return { hasDefault: true, defaultProvenance: "sql", defaultValue: "sql" };
  }
  if (col.hasDefault === true) {
    return { hasDefault: true, defaultProvenance: "sql", defaultValue: "sql" };
  }
  return { hasDefault: false, defaultProvenance: "none" };
}

function detectCompositePrimaryKeys(
  tableObj: Record<PropertyKey, unknown>,
  columnsByName: ReadonlyMap<string, NormalizedColumnModel>,
  columnsByKey: ReadonlyMap<string, NormalizedColumnModel>,
): readonly string[] | undefined {
  // 1. Structural composite PK array hint
  const explicitComposite = tableObj[SYM_COMPOSITE_PK] ?? tableObj["compositePrimaryKey"];
  if (Array.isArray(explicitComposite) && explicitComposite.length > 0) {
    return explicitComposite.map((c) => {
      const raw = typeof c === "string" ? c : (c as { name?: string })?.name ?? String(c);
      return columnsByKey.get(raw)?.key ?? columnsByName.get(raw)?.key ?? raw;
    });
  }

  // 2. Real Drizzle `sqliteTable(..., (t) => [primaryKey({ columns: [...] })])`
  const extraBuilder = tableObj[SYM_EXTRA_CFG_BUILDER];
  const extraCols = tableObj[SYM_EXTRA_CFG_COLS] ?? tableObj;
  if (typeof extraBuilder === "function") {
    try {
      const built = (extraBuilder as (cols: unknown) => unknown)(extraCols);
      const items = Array.isArray(built)
        ? built
        : built && typeof built === "object"
          ? Object.values(built as Record<string, unknown>)
          : [];
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const ctorName = (item as { constructor?: { name?: string } }).constructor?.name ?? "";
        const rec = item as Record<string, unknown>;
        const isPkBuilder =
          ctorName.toLowerCase().includes("primarykey") ||
          rec.isPrimaryKey === true ||
          rec.kind === "primaryKey";
        if (isPkBuilder && Array.isArray(rec.columns) && rec.columns.length > 0) {
          return (rec.columns as unknown[]).map((colRef) => {
            const colName =
              typeof colRef === "string"
                ? colRef
                : typeof (colRef as { name?: unknown })?.name === "string"
                  ? (colRef as { name: string }).name
                  : String(colRef);
            return columnsByName.get(colName)?.key ?? columnsByKey.get(colName)?.key ?? colName;
          });
        }
      }
    } catch {
      /* ignore non-standard extra config builders */
    }
  }

  return undefined;
}

function defaultControlForColumn(col: NormalizedColumnModel): FieldControlKind {
  switch (col.kind) {
    case "enum":
      return "select";
    case "boolean":
      return "checkbox";
    case "number":
      return "number";
    case "date":
      return "date";
    case "json":
      return "json";
    case "string":
    default:
      return "text";
  }
}

function humanizeName(name: string): string {
  const spaced = name
    .replace(/_/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .trim();
  if (!spaced) return name;
  return spaced[0]!.toUpperCase() + spaced.slice(1);
}

function deriveOutgoingRelationName(fkKey: string, targetEntity: string): string {
  if (fkKey.endsWith("Id") && fkKey.length > 2) {
    return fkKey.slice(0, -2);
  }
  if (fkKey.endsWith("_id") && fkKey.length > 3) {
    return fkKey.slice(0, -3);
  }
  if (targetEntity.endsWith("s") && targetEntity.length > 1) {
    return targetEntity.slice(0, -1);
  }
  return targetEntity;
}

function extractForeignKeysForTable(
  entityId: string,
  tableObj: Record<PropertyKey, unknown>,
  columnsByName: ReadonlyMap<string, NormalizedColumnModel>,
  columnsByKey: ReadonlyMap<string, NormalizedColumnModel>,
): readonly NormalizedForeignKey[] {
  const rawList: unknown[] = [];
  for (const sym of [SYM_SQLITE_FKS, SYM_PG_FKS, SYM_MYSQL_FKS, SYM_GENERIC_FKS]) {
    const val = tableObj[sym];
    if (Array.isArray(val)) rawList.push(...val);
  }
  if (Array.isArray(tableObj["foreignKeys"])) {
    rawList.push(...(tableObj["foreignKeys"] as unknown[]));
  }

  const out: NormalizedForeignKey[] = [];
  for (const rawFk of rawList) {
    if (!rawFk || typeof rawFk !== "object") continue;
    const fkObj = rawFk as Record<string, unknown>;
    const ref =
      typeof fkObj.reference === "function"
        ? ((fkObj.reference as () => Record<string, unknown>)() ?? fkObj)
        : fkObj;
    const srcColsRaw = Array.isArray(ref.columns) ? ref.columns : [];
    const dstColsRaw = Array.isArray(ref.foreignColumns) ? ref.foreignColumns : [];
    const foreignTable = ref.foreignTable as Record<PropertyKey, unknown> | undefined;
    if (srcColsRaw.length === 0 || dstColsRaw.length === 0 || !foreignTable) continue;

    const toTableName =
      typeof foreignTable === "string"
        ? foreignTable
        : inferTableName(foreignTable, "");

    const fromColumnNames: string[] = [];
    const fromColumns: string[] = [];
    for (const c of srcColsRaw) {
      const colName = typeof c === "string" ? c : String((c as { name?: unknown })?.name ?? "");
      fromColumnNames.push(colName);
      fromColumns.push(columnsByName.get(colName)?.key ?? columnsByKey.get(colName)?.key ?? colName);
    }

    const toColumnNames: string[] = [];
    for (const c of dstColsRaw) {
      const colName = typeof c === "string" ? c : String((c as { name?: unknown })?.name ?? "");
      toColumnNames.push(colName);
    }

    out.push(
      Object.freeze({
        ...(typeof ref.name === "string" ? { name: ref.name } : {}),
        fromEntity: entityId,
        fromColumns: Object.freeze(fromColumns),
        fromColumnNames: Object.freeze(fromColumnNames),
        toTableName,
        toColumns: Object.freeze([...toColumnNames]),
        toColumnNames: Object.freeze(toColumnNames),
        composite: fromColumns.length !== 1 || toColumnNames.length !== 1,
      }),
    );
  }
  return Object.freeze(out);
}

// ---------------------------------------------------------------------------
// Primary Entry Point: `fromDrizzle(schemaMap, options?)`
// ---------------------------------------------------------------------------

/**
 * Pure structural Drizzle schema normalizer.
 * - Zero I/O, zero database connections, zero `drizzle-orm` runtime imports.
 * - Never evaluates dynamic default functions (`$defaultFn` / function defaults).
 * - Rejects missing or composite primary keys with an actionable schema-path error
 *   unless an explicit reversible `key` codec (`{ encode, decode }`) is supplied.
 */
export function fromDrizzle<TSchema extends DrizzleSchemaMap>(
  schemaMap: TSchema,
  options?: FromDrizzleOptions<TSchema>,
): DrizzleModel<TSchema> {
  if (!schemaMap || typeof schemaMap !== "object" || Array.isArray(schemaMap)) {
    throw new TypeError("fromDrizzle(schemaMap) requires an explicit object mapping entity names to Drizzle tables");
  }

  interface MutableEntityDraft {
    id: string;
    tableName: string;
    columns: NormalizedColumnModel[];
    columnsByKey: Map<string, NormalizedColumnModel>;
    columnsByName: Map<string, NormalizedColumnModel>;
    primaryKeys: string[];
    keyColumn: string;
    keyKind: ColumnKind;
    keyCodec?: ReversibleKeyCodec<any, any>;
    foreignKeys: NormalizedForeignKey[];
    relations: Record<string, NormalizedRelation>;
    drizzleTable: DrizzleTableLike<any, any>;
  }

  const drafts = new Map<string, MutableEntityDraft>();
  const entityByTableName = new Map<string, MutableEntityDraft>();
  const entityByTableRef = new Map<object, MutableEntityDraft>();

  for (const [entityId, rawTable] of Object.entries(schemaMap)) {
    if (UNSAFE_KEYS.has(entityId)) continue;
    if (!rawTable || typeof rawTable !== "object") {
      throw new TypeError(`fromDrizzle: schema.${entityId} must be a Drizzle table object`);
    }
    const tableObj = rawTable as Record<PropertyKey, unknown>;
    const tableName = inferTableName(tableObj, entityId);
    const rawCols = extractRawColumnsMap(tableObj);
    if (Object.keys(rawCols).length === 0) {
      throw new TypeError(
        `fromDrizzle: schema.${entityId} (table "${tableName}") exposes no inspectable Drizzle columns`,
      );
    }

    const columns: NormalizedColumnModel[] = [];
    const columnsByKey = new Map<string, NormalizedColumnModel>();
    const columnsByName = new Map<string, NormalizedColumnModel>();
    const inlinePks: string[] = [];

    for (const [key, col] of Object.entries(rawCols)) {
      const columnName =
        typeof col.name === "string" && col.name.length > 0 ? col.name : key;
      const rawEnum = Array.isArray(col.enumValues)
        ? (col.enumValues as unknown[]).filter((v): v is string => typeof v === "string")
        : undefined;
      const enumValues =
        rawEnum && rawEnum.length > 0 ? Object.freeze([...rawEnum]) : undefined;
      const { kind, isBoolean, isJson, isDecimal } = inferColumnKind(col, enumValues);
      const sqlType = inferSqlType(col);
      const notNull = col.notNull === true || col.primary === true;
      const primary = col.primary === true;
      const unique = col.isUnique === true || col.unique === true || primary;
      const generated =
        col.generated !== undefined && col.generated !== null
          ? true
          : col.generatedIdentity !== undefined && col.generatedIdentity !== null
            ? true
            : col.autoIncrement === true;
      const readOnly = generated || col.readOnly === true;
      const defaultInfo = extractDefaultInfo(col);

      const normCol: NormalizedColumnModel = Object.freeze({
        key,
        columnName,
        kind,
        sqlType,
        dataType: typeof col.dataType === "string" ? col.dataType : kind,
        columnType: typeof col.columnType === "string" ? col.columnType : sqlType,
        ...(enumValues ? { enumValues } : {}),
        nullable: !notNull,
        notNull,
        hasDefault: defaultInfo.hasDefault,
        defaultProvenance: defaultInfo.defaultProvenance,
        ...(hasOwn.call(defaultInfo, "defaultValue")
          ? { defaultValue: defaultInfo.defaultValue }
          : {}),
        primary,
        unique,
        generated,
        readOnly,
        isBoolean,
        isJson,
        isDecimal,
      });

      columns.push(normCol);
      columnsByKey.set(key, normCol);
      columnsByName.set(columnName, normCol);
      if (primary) inlinePks.push(key);
    }

    // Detect composite PKs from ExtraConfigBuilder or structural hint
    const compositePks = detectCompositePrimaryKeys(tableObj, columnsByName, columnsByKey);
    const primaryKeys =
      compositePks && compositePks.length > 0
        ? [...compositePks]
        : inlinePks;

    const explicitCodec = options?.keys?.[entityId as keyof TSchema];
    if (explicitCodec !== undefined) {
      if (
        typeof explicitCodec.encode !== "function" ||
        typeof explicitCodec.decode !== "function"
      ) {
        throw new TypeError(
          `fromDrizzle: schema.${entityId} (table "${tableName}") key codec must provide both encode and decode functions`,
        );
      }
    }

    if (primaryKeys.length === 0 && !explicitCodec) {
      throw new TypeError(
        `fromDrizzle: schema.${entityId} (table "${tableName}") has no primary key column. ` +
          `Mark a single column with .primaryKey() or supply a reversible key codec via fromDrizzle(schema, { keys: { ${entityId}: { encode, decode } } }).`,
      );
    }

    if (primaryKeys.length > 1 && !explicitCodec) {
      throw new TypeError(
        `fromDrizzle: schema.${entityId} (table "${tableName}") has a composite primary key [${primaryKeys.join(", ")}]. ` +
          `Composite primary keys are not supported without an explicit reversible key codec; supply fromDrizzle(schema, { keys: { ${entityId}: { encode, decode } } }).`,
      );
    }

    const keyColumn = primaryKeys.length === 1 ? primaryKeys[0]! : primaryKeys.join(":");
    const keyColModel = primaryKeys.length === 1 ? columnsByKey.get(keyColumn) : undefined;
    const keyKind: ColumnKind = keyColModel?.kind ?? "string";

    const draft: MutableEntityDraft = {
      id: entityId,
      tableName,
      columns,
      columnsByKey,
      columnsByName,
      primaryKeys,
      keyColumn,
      keyKind,
      ...(explicitCodec ? { keyCodec: explicitCodec } : {}),
      foreignKeys: [],
      relations: {},
      drizzleTable: rawTable,
    };

    drafts.set(entityId, draft);
    entityByTableName.set(tableName, draft);
    entityByTableRef.set(rawTable, draft);
  }

  // Pass 2: Resolve foreign keys and infer unambiguous one/many relationships
  const outgoingCountByPair = new Map<string, number>();
  const resolvedFks: Array<{
    readonly src: MutableEntityDraft;
    readonly dst: MutableEntityDraft;
    readonly fk: NormalizedForeignKey;
    readonly srcCol: NormalizedColumnModel;
    readonly dstCol: NormalizedColumnModel;
  }> = [];

  for (const draft of drafts.values()) {
    const rawFks = extractForeignKeysForTable(
      draft.id,
      draft.drizzleTable as Record<PropertyKey, unknown>,
      draft.columnsByName,
      draft.columnsByKey,
    );

    const normalizedFks: NormalizedForeignKey[] = [];
    for (const fk of rawFks) {
      // Match target entity by table reference or tableName
      const dst = entityByTableName.get(fk.toTableName) ?? drafts.get(fk.toTableName);
      const resolvedToCols = dst
        ? fk.toColumnNames.map((n) => dst.columnsByName.get(n)?.key ?? dst.columnsByKey.get(n)?.key ?? n)
        : fk.toColumns;

      const updatedFk: NormalizedForeignKey = Object.freeze({
        ...fk,
        ...(dst ? { toEntity: dst.id } : {}),
        toColumns: Object.freeze([...resolvedToCols]),
      });
      normalizedFks.push(updatedFk);

      if (!updatedFk.composite && dst) {
        const srcCol = draft.columnsByKey.get(updatedFk.fromColumns[0]!);
        const dstCol = dst.columnsByKey.get(updatedFk.toColumns[0]!);
        if (srcCol && dstCol && (dstCol.primary || dstCol.unique)) {
          const pairKey = `${draft.id}->${dst.id}`;
          outgoingCountByPair.set(pairKey, (outgoingCountByPair.get(pairKey) ?? 0) + 1);
          resolvedFks.push({ src: draft, dst, fk: updatedFk, srcCol, dstCol });
        }
      }
    }
    draft.foreignKeys = normalizedFks;
  }

  for (const { src, dst, srcCol, dstCol } of resolvedFks) {
    const selfReferential = src.id === dst.id;
    const pairKey = `${src.id}->${dst.id}`;
    const pairCount = outgoingCountByPair.get(pairKey) ?? 1;

    // Outgoing to-one relation on child entity
    const outgoingName = deriveOutgoingRelationName(srcCol.key, dst.id);
    if (!hasOwn.call(src.relations, outgoingName)) {
      src.relations[outgoingName] = Object.freeze({
        name: outgoingName,
        cardinality: "one",
        direction: "outgoing",
        fromEntity: src.id,
        fromColumn: srcCol.key,
        toEntity: dst.id,
        toColumn: dstCol.key,
        selfReferential,
      });
    }

    // Inverse relation on parent entity (only when unambiguous: single FK between src -> dst and non-self)
    if (pairCount === 1 && !selfReferential) {
      const isInverseOneToOne = srcCol.unique || srcCol.primary;
      const inverseName = isInverseOneToOne
        ? src.id.endsWith("s") && src.id.length > 1
          ? src.id.slice(0, -1)
          : src.id
        : src.id;
      if (!hasOwn.call(dst.relations, inverseName)) {
        dst.relations[inverseName] = Object.freeze({
          name: inverseName,
          cardinality: isInverseOneToOne ? "one" : "many",
          direction: "inverse",
          fromEntity: dst.id,
          fromColumn: dstCol.key,
          toEntity: src.id,
          toColumn: srcCol.key,
          selfReferential: false,
        });
      }
    }
  }

  // Freeze normalized entities and relations
  const frozenEntities: Record<string, NormalizedEntityModel> = {};
  const frozenRelations: Record<string, Readonly<Record<string, NormalizedRelation>>> = {};
  for (const [id, d] of drafts) {
    const rels = Object.freeze({ ...d.relations });
    frozenRelations[id] = rels;
    frozenEntities[id] = Object.freeze({
      id: d.id,
      tableName: d.tableName,
      columns: Object.freeze([...d.columns]),
      columnsByKey: new Map(d.columnsByKey),
      columnsByName: new Map(d.columnsByName),
      primaryKeys: Object.freeze([...d.primaryKeys]),
      keyColumn: d.keyColumn,
      keyKind: d.keyKind,
      ...(d.keyCodec ? { keyCodec: d.keyCodec } : {}),
      foreignKeys: Object.freeze([...d.foreignKeys]),
      relations: rels,
      drizzleTable: d.drizzleTable,
    });
  }

  const model: DrizzleModel<TSchema> = {
    __uivmDrizzleModel: true,
    entities: Object.freeze(frozenEntities) as DrizzleModel<TSchema>["entities"],
    relations: Object.freeze(frozenRelations) as DrizzleModel<TSchema>["relations"],
    configure<const TConfig extends ConfigureModelInput<TSchema>>(
      config: TConfig,
    ): ConfiguredDrizzleModel<TSchema, TConfig> {
      return configureDrizzleModel(model, config);
    },
  };

  return Object.freeze(model);
}

// ---------------------------------------------------------------------------
// Standalone Lazy SSR-Safe Collection Derivation (`collectionFromDrizzle`)
// ---------------------------------------------------------------------------

export interface CollectionFromDrizzleOptions<Row extends object, Key extends string | number = string> {
  readonly id?: string;
  readonly key?: ReversibleKeyCodec<Row, Key>;
  /**
   * Optional custom TanStack DB collection config factory (e.g. `localOnlyCollectionOptions`,
   * `localStorageCollectionOptions`, `indexedDBCollectionOptions`, Electric, PowerSync, Query).
   * Defaults to SSR-safe `localOnlyCollectionOptions`.
   */
  readonly source?: (ctx: {
    readonly id: string;
    readonly getKey: (row: Row) => Key;
  }) => any;
}

/**
 * Derives a lazy, SSR-safe TanStack DB `CollectionOptions` descriptor directly
 * from a Drizzle table object with zero module-level I/O or storage access.
 */
export function collectionFromDrizzle<
  TTable extends DrizzleTableLike<any, any>,
  Key extends string | number = InferDrizzleKeyType<TTable> extends string | number
    ? InferDrizzleKeyType<TTable>
    : string,
>(
  drizzleTable: TTable,
  options?: CollectionFromDrizzleOptions<DrizzleSelectOf<TTable>, Key>,
): CollectionOptions<DrizzleSelectOf<TTable>, Key> {
  const tableObj = drizzleTable as Record<PropertyKey, unknown>;
  const inferredName = inferTableName(tableObj, "collection");
  const model = fromDrizzle(
    { [inferredName]: drizzleTable },
    options?.key ? { keys: { [inferredName]: options.key } } : undefined,
  );
  const norm = model.entities[inferredName]!;
  const id = options?.id ?? norm.tableName;

  const getKey = (row: DrizzleSelectOf<TTable>): Key => {
    if (norm.keyCodec) {
      return norm.keyCodec.encode(row) as Key;
    }
    return (row as Record<string, unknown>)[norm.keyColumn] as Key;
  };

  return collectionOptions(id, () =>
    options?.source
      ? options.source({ id, getKey })
      : localOnlyCollectionOptions<DrizzleSelectOf<TTable>>({
          id,
          getKey,
        }),
  ) as unknown as CollectionOptions<DrizzleSelectOf<TTable>, Key>;
}

// ---------------------------------------------------------------------------
// Schema & Validator Builder (Effect Schema + Standard Schema v1)
// ---------------------------------------------------------------------------

function buildEffectFieldSchema(col: NormalizedColumnModel): Schema.Top {
  let base: Schema.Top;
  if (col.kind === "enum" && col.enumValues && col.enumValues.length > 0) {
    base = Schema.Literals(col.enumValues as readonly [string, ...string[]]);
  } else {
    switch (col.kind) {
      case "string":
        base = Schema.String;
        break;
      case "number":
        base = Schema.Finite;
        break;
      case "boolean":
        base = Schema.Boolean;
        break;
      case "date":
        base = Schema.Union([Schema.String, Schema.Number, Schema.Date]);
        break;
      case "json":
      case "unknown":
      default:
        base = Schema.Unknown;
        break;
    }
  }
  return col.nullable ? Schema.NullOr(base) : base;
}

function validateColumnValue(
  col: NormalizedColumnModel,
  cfg: FieldConstraintConfig<any> | undefined,
  rawValue: unknown,
): readonly ValidationIssue[] {
  const label = cfg?.label ?? humanizeName(col.key);
  const issues: ValidationIssue[] = [];

  if (rawValue === null) {
    if (!col.nullable) {
      issues.push({ path: col.key, message: `${label} cannot be null.` });
    }
    return issues;
  }

  let value = rawValue;

  if (col.kind === "enum" && col.enumValues) {
    if (typeof value !== "string" || !col.enumValues.includes(value)) {
      issues.push({
        path: col.key,
        message: `Invalid ${col.key}: expected one of ${col.enumValues.join(", ")}.`,
      });
      return issues;
    }
  } else if (col.kind === "string") {
    if (typeof value !== "string") {
      issues.push({ path: col.key, message: `${label} must be a string.` });
      return issues;
    }
    if (cfg?.trim) {
      value = value.trim();
    }
    const str = value as string;
    if (cfg?.minLength !== undefined && str.length < cfg.minLength) {
      issues.push({
        path: col.key,
        message: `${label} must be at least ${cfg.minLength} characters.`,
      });
    }
    if (cfg?.maxLength !== undefined && str.length > cfg.maxLength) {
      issues.push({
        path: col.key,
        message: `${label} must be ${cfg.maxLength} characters or fewer.`,
      });
    }
    if (cfg?.pattern !== undefined) {
      const re =
        cfg.pattern instanceof RegExp ? cfg.pattern : new RegExp(cfg.pattern);
      if (!re.test(str)) {
        issues.push({
          path: col.key,
          message: `${label} does not match the required pattern.`,
        });
      }
    }
  } else if (col.kind === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      issues.push({ path: col.key, message: `${label} must be a finite number.` });
      return issues;
    }
    if (cfg?.min !== undefined && value < cfg.min) {
      issues.push({ path: col.key, message: `${label} must be at least ${cfg.min}.` });
    }
    if (cfg?.max !== undefined && value > cfg.max) {
      issues.push({ path: col.key, message: `${label} must be at most ${cfg.max}.` });
    }
  } else if (col.kind === "boolean") {
    if (typeof value !== "boolean") {
      issues.push({ path: col.key, message: `${label} must be a boolean.` });
      return issues;
    }
  } else if (col.kind === "date") {
    const validDate =
      value instanceof Date
        ? !Number.isNaN(value.getTime())
        : typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
    if (!validDate) {
      issues.push({ path: col.key, message: `${label} must be a valid date.` });
      return issues;
    }
  }

  if (issues.length === 0 && typeof cfg?.validate === "function") {
    const customRes = cfg.validate(value);
    if (typeof customRes === "string" && customRes.trim().length > 0) {
      issues.push({ path: col.key, message: customRes });
    }
  }

  return issues;
}

function buildModelObjectSchema<Out extends object>(
  entityId: string,
  schemaKind: "select" | "insert" | "create" | "patch",
  norm: NormalizedEntityModel,
  allowedKeys: readonly string[],
  fieldConfigs: Readonly<Record<string, FieldConstraintConfig<any>>>,
  hasAppDefaultForKey: (key: string) => boolean,
): ModelSchema<Out, Record<string, unknown>> {
  const allowedSet = new Set(allowedKeys);
  const structFields: Record<string, Schema.Top> = {};

  const isOptionalKey = (col: NormalizedColumnModel): boolean => {
    if (schemaKind === "patch") return true;
    if (schemaKind === "select") return false;
    if (schemaKind === "create" || schemaKind === "insert") {
      return col.nullable || col.hasDefault || hasAppDefaultForKey(col.key);
    }
    return false;
  };

  for (const key of allowedKeys) {
    const col = norm.columnsByKey.get(key);
    if (!col) continue;
    const baseField = buildEffectFieldSchema(col);
    structFields[key] = isOptionalKey(col) ? Schema.optionalKey(baseField) : baseField;
  }

  const effectSchema = Schema.Struct(structFields as any);

  const runValidation = (value: unknown): FieldValidationResult<Out> => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      const msg = `${entityId}.${schemaKind} expects an object.`;
      return {
        ok: false,
        issues: [{ message: msg }],
        fieldErrors: { _form: msg },
        message: msg,
      };
    }

    const input = value as Record<string, unknown>;
    const issues: ValidationIssue[] = [];
    const output: Record<string, unknown> = {};

    // Reject unknown / private / unpublished keys explicitly (private-by-default invariant!)
    for (const key of Object.keys(input)) {
      if (UNSAFE_KEYS.has(key) || !allowedSet.has(key)) {
        issues.push({
          path: key,
          message: `Unexpected or unpublished field "${key}" in ${entityId}.${schemaKind}.`,
        });
      }
    }

    for (const key of allowedKeys) {
      const col = norm.columnsByKey.get(key);
      if (!col) continue;
      const cfg = fieldConfigs[key];
      const present = hasOwn.call(input, key) && input[key] !== undefined;

      if (!present) {
        if (!isOptionalKey(col)) {
          const label = cfg?.label ?? humanizeName(key);
          issues.push({ path: key, message: `${label} is required.` });
        }
        continue;
      }

      let candidate = input[key];
      if (typeof candidate === "string" && cfg?.trim) {
        candidate = candidate.trim();
      }
      const fieldIssues = validateColumnValue(col, cfg, candidate);
      if (fieldIssues.length > 0) {
        issues.push(...fieldIssues);
      } else {
        output[key] = candidate;
      }
    }

    if (issues.length > 0) {
      const fieldErrors: Record<string, string> = {};
      for (const issue of issues) {
        const k = issue.path && issue.path.length > 0 ? issue.path : "_form";
        if (!(k in fieldErrors)) fieldErrors[k] = issue.message;
      }
      return {
        ok: false,
        issues,
        fieldErrors,
        message: issues.map((i) => i.message).join("; "),
      };
    }

    return {
      ok: true,
      value: output as Out,
      issues: [],
      fieldErrors: {},
    };
  };

  return Object.freeze({
    fields: Object.freeze([...allowedKeys]),
    effectSchema,
    validate: runValidation,
    "~standard": {
      version: 1 as const,
      vendor: "uivm-drizzle",
      validate(value: unknown) {
        const res = runValidation(value);
        if (res.ok) return { value: res.value };
        return {
          issues: res.issues.map((issue) =>
            issue.path
              ? { path: [issue.path], message: issue.message }
              : { message: issue.message },
          ),
        };
      },
    },
  });
}

// ---------------------------------------------------------------------------
// Configuration Implementation (`configureDrizzleModel`)
// ---------------------------------------------------------------------------

function configureDrizzleModel<
  TSchema extends DrizzleSchemaMap,
  TConfig extends ConfigureModelInput<TSchema>,
>(
  model: DrizzleModel<TSchema>,
  config: TConfig,
): ConfiguredDrizzleModel<TSchema, TConfig> {
  const entitiesConfig = (config?.entities ?? {}) as Record<string, EntityConfigureOptions<any, any> | undefined>;

  // Guard against typos in configured entity names
  for (const entityKey of Object.keys(entitiesConfig)) {
    if (!hasOwn.call(model.entities, entityKey)) {
      throw new TypeError(
        `model.configure: unknown entity "${entityKey}" (available: ${Object.keys(model.entities).join(", ")})`,
      );
    }
  }

  const tablesMap: Record<string, ConfiguredEntityTable<any, any, any, any, any, any>> = {};
  const collectionsMap: Record<string, CollectionOptions<any, any>> = {};
  const fieldsMap: Record<string, Record<string, PublishedFieldMeta<any>>> = {};
  const schemasMap: Record<string, EntitySchemas<any, any, any, any>> = {};
  const sqliteBindingsMap: Record<string, SqliteTableBinding<any>> = {};
  const runtimeMap = new Map<string, ConfiguredEntityRuntime>();

  for (const [entityId, norm] of Object.entries(model.entities) as Array<[string, NormalizedEntityModel]>) {
    const cfg = entitiesConfig[entityId] ?? {};
    const fieldConfigs = (cfg.fields ?? {}) as Record<string, FieldConstraintConfig<any>>;
    const publish = cfg.publish ?? {};

    // Validate configured field names against actual normalized columns
    for (const fieldKey of Object.keys(fieldConfigs)) {
      if (!norm.columnsByKey.has(fieldKey)) {
        throw new TypeError(
          `model.configure: entities.${entityId}.fields references unknown column "${fieldKey}"`,
        );
      }
    }

    const validatePolicyList = (
      cap: keyof EntityPublishPolicy,
      list: readonly string[] | undefined,
    ): readonly string[] => {
      if (!list) return [];
      const seen = new Set<string>();
      const out: string[] = [];
      for (const colKey of list) {
        const col = norm.columnsByKey.get(colKey);
        if (!col) {
          throw new TypeError(
            `model.configure: entities.${entityId}.publish.${cap} references unknown column "${colKey}"`,
          );
        }
        if ((cap === "create" || cap === "patch") && (col.generated || col.readOnly)) {
          throw new Error(
            `model.configure: entities.${entityId}.publish.${cap} cannot include generated/read-only column "${colKey}"`,
          );
        }
        if (!seen.has(colKey)) {
          seen.add(colKey);
          out.push(colKey);
        }
      }
      return Object.freeze(out);
    };

    const readCols = validatePolicyList("read", publish.read);
    const createCols = validatePolicyList("create", publish.create);
    const patchCols = validatePolicyList("patch", publish.patch);
    const filterCols = validatePolicyList("filter", publish.filter);
    const sortCols = validatePolicyList("sort", publish.sort);

    const readSet = new Set(readCols);
    const createSet = new Set(createCols);
    const patchSet = new Set(patchCols);
    const filterSet = new Set(filterCols);
    const sortSet = new Set(sortCols);
    const allPublishedSet = new Set<string>([
      ...readCols,
      ...createCols,
      ...patchCols,
      ...filterCols,
      ...sortCols,
    ]);

    // Build published field metadata (strictly excluding unpublished/private DB columns!)
    const publishedFields: Record<string, PublishedFieldMeta<any>> = {};
    for (const col of norm.columns) {
      if (!allPublishedSet.has(col.key)) continue;
      const fCfg = fieldConfigs[col.key];
      const options = col.enumValues
        ? Object.freeze(
            col.enumValues.map((value) =>
              Object.freeze({
                value,
                label: fCfg?.optionLabels?.[value] ?? humanizeName(value),
              }),
            ),
          )
        : Object.freeze([]);
      const constraints: Record<string, unknown> = {};
      if (fCfg?.trim !== undefined) constraints.trim = fCfg.trim;
      if (fCfg?.minLength !== undefined) constraints.minLength = fCfg.minLength;
      if (fCfg?.maxLength !== undefined) constraints.maxLength = fCfg.maxLength;
      if (fCfg?.min !== undefined) constraints.min = fCfg.min;
      if (fCfg?.max !== undefined) constraints.max = fCfg.max;
      if (fCfg?.pattern !== undefined) constraints.pattern = fCfg.pattern;

      const presentation: Record<string, unknown> = {
        label: fCfg?.label ?? humanizeName(col.key),
        control: fCfg?.control ?? defaultControlForColumn(col),
      };
      if (fCfg?.description !== undefined) presentation.description = fCfg.description;
      if (fCfg?.placeholder !== undefined) presentation.placeholder = fCfg.placeholder;
      if (fCfg?.rows !== undefined) presentation.rows = fCfg.rows;
      if (fCfg?.step !== undefined) presentation.step = fCfg.step;
      if (fCfg?.optionLabels !== undefined) {
        presentation.optionLabels = Object.freeze({ ...fCfg.optionLabels });
      }

      const literalDefault =
        col.defaultProvenance === "literal" ? col.defaultValue : undefined;

      publishedFields[col.key] = Object.freeze({
        key: col.key,
        columnName: col.columnName,
        kind: col.kind,
        nullable: col.nullable,
        required: !col.nullable && !col.hasDefault,
        hasDefault: col.hasDefault,
        defaultProvenance: col.defaultProvenance,
        ...(col.defaultProvenance === "literal" ? { defaultValue: literalDefault } : {}),
        ...(col.enumValues ? { enumValues: col.enumValues } : {}),
        options,
        constraints: Object.freeze(constraints) as PublishedFieldMeta["constraints"],
        presentation: Object.freeze(presentation) as PublishedFieldMeta["presentation"],
        capabilities: Object.freeze({
          read: readSet.has(col.key),
          create: createSet.has(col.key),
          patch: patchSet.has(col.key),
          filter: filterSet.has(col.key),
          sort: sortSet.has(col.key),
        }),
      });
    }

    fieldsMap[entityId] = Object.freeze(publishedFields);

    // Compile declarative Table rules from enumValues + fields constraints + explicit rules
    const compiledRules: Record<string, FieldRule<any, any>> = {};
    for (const col of norm.columns) {
      const fCfg = fieldConfigs[col.key];
      const explicitRule = (cfg.rules as Record<string, FieldRule<any, any>> | undefined)?.[col.key];
      const needsDeclarativeRule =
        Boolean(col.enumValues && col.enumValues.length > 0) ||
        Boolean(
          fCfg &&
            (fCfg.minLength !== undefined ||
              fCfg.maxLength !== undefined ||
              fCfg.min !== undefined ||
              fCfg.max !== undefined ||
              fCfg.pattern !== undefined ||
              typeof fCfg.validate === "function"),
        );

      if (needsDeclarativeRule || explicitRule) {
        compiledRules[col.key] = (value: unknown, row: Readonly<Record<string, unknown>>) => {
          if (needsDeclarativeRule) {
            const issues = validateColumnValue(col, fCfg, value);
            if (issues.length > 0) return issues[0]!.message;
          }
          if (explicitRule) {
            return explicitRule(value, row);
          }
          return true;
        };
      }
    }

    // Collect literal column defaults (NEVER evaluating SQL or dynamic default functions!)
    const literalColumnDefaults: Record<string, unknown> = {};
    let hasLiteralDefaults = false;
    for (const col of norm.columns) {
      if (col.defaultProvenance === "literal" && hasOwn.call(col, "defaultValue")) {
        literalColumnDefaults[col.key] = col.defaultValue;
        hasLiteralDefaults = true;
      }
    }

    const staticAppDefaults =
      cfg.defaults && typeof cfg.defaults === "object" && !Array.isArray(cfg.defaults)
        ? (cfg.defaults as Record<string, unknown>)
        : undefined;

    const mergedDefaults: TableOptions<any, any>["defaults"] =
      hasLiteralDefaults || cfg.defaults !== undefined
        ? (partial: Readonly<Record<string, unknown>>) => {
            const appBase =
              typeof cfg.defaults === "function"
                ? cfg.defaults(partial)
                : cfg.defaults ?? {};
            return {
              ...literalColumnDefaults,
              ...(appBase as Record<string, unknown>),
            };
          }
        : undefined;

    const getKey = (row: Record<string, unknown>): string | number => {
      if (norm.keyCodec) {
        return norm.keyCodec.encode(row);
      }
      return row[norm.keyColumn] as string | number;
    };

    const resolvedTableName = cfg.tableName ?? norm.tableName;

    // Compatible UIVM Table descriptor
    tablesMap[entityId] = table<any, any>(resolvedTableName, {
      ...(norm.keyCodec
        ? { key: (row: Record<string, unknown>) => norm.keyCodec!.encode(row) }
        : { keyColumn: norm.keyColumn }),
      ...(cfg.defaultId ? { defaultId: cfg.defaultId } : {}),
      ...(mergedDefaults ? { defaults: mergedDefaults } : {}),
      ...(Object.keys(compiledRules).length > 0 ? { rules: compiledRules } : {}),
      ...(cfg.validate ? { validate: cfg.validate } : {}),
      ...(cfg.authorize ? { authorize: cfg.authorize } : {}),
      ...(cfg.scope ? { scope: cfg.scope } : {}),
      ...(cfg.versionColumn ? { versionColumn: cfg.versionColumn } : {}),
    });

    // Lazy SSR-safe TanStack DB CollectionOptions
    collectionsMap[entityId] = collectionFromDrizzle(norm.drizzleTable, {
      id: resolvedTableName,
      ...(norm.keyCodec ? { key: norm.keyCodec } : {}),
    });

    // Structural Validators (Standard Schema v1 + Effect Schema) enforcing private-by-default!
    const hasAppDefaultForKey = (key: string): boolean => {
      if (key === norm.keyColumn && Boolean(cfg.defaultId)) return true;
      if (staticAppDefaults && hasOwn.call(staticAppDefaults, key) && staticAppDefaults[key] !== undefined) {
        return true;
      }
      return false;
    };

    const insertAllowed = [...new Set([...readCols, ...createCols])].filter((k) => {
      const col = norm.columnsByKey.get(k);
      return col ? !col.generated : false;
    });

    const selectSchema = buildModelObjectSchema(
      entityId,
      "select",
      norm,
      readCols,
      fieldConfigs,
      hasAppDefaultForKey,
    );
    const insertSchema = buildModelObjectSchema(
      entityId,
      "insert",
      norm,
      insertAllowed,
      fieldConfigs,
      hasAppDefaultForKey,
    );
    const createSchema = buildModelObjectSchema(
      entityId,
      "create",
      norm,
      createCols,
      fieldConfigs,
      hasAppDefaultForKey,
    );
    const patchSchema = buildModelObjectSchema(
      entityId,
      "patch",
      norm,
      patchCols,
      fieldConfigs,
      hasAppDefaultForKey,
    );

    schemasMap[entityId] = Object.freeze({
      select: selectSchema,
      insert: insertSchema,
      create: createSchema,
      patch: patchSchema,
      update: patchSchema,
    });

    // Typed SQLite persistence binding consumable directly by `createSqlitePersistence`
    const sqliteCols: SqliteColumnSpec[] = norm.columns.map((col) =>
      Object.freeze({
        prop: col.key,
        name: col.columnName,
        sqlType: col.sqlType,
        primary: col.primary,
        notNull: col.notNull,
        isBoolean: col.isBoolean,
        isJson: col.isJson,
      }),
    );

    sqliteBindingsMap[entityId] = Object.freeze({
      table: norm.drizzleTable,
      tableName: resolvedTableName,
      ...(norm.primaryKeys.length === 1 ? { keyColumn: norm.keyColumn } : {}),
      columns: Object.freeze(sqliteCols),
    });

    runtimeMap.set(entityId, {
      normalized: norm,
      publishSets: Object.freeze({
        read: readSet,
        create: createSet,
        patch: patchSet,
        filter: filterSet,
        sort: sortSet,
        all: allPublishedSet,
      }),
      publishedFields: fieldsMap[entityId]!,
      fieldConfigs,
      getKey,
      validateFieldValue(fieldKey: string, value: unknown): readonly ValidationIssue[] {
        const col = norm.columnsByKey.get(fieldKey);
        if (!col) return [{ path: fieldKey, message: `Unknown field "${fieldKey}".` }];
        return validateColumnValue(col, fieldConfigs[fieldKey], value);
      },
    });
  }

  const frozenTables = Object.freeze(tablesMap) as ConfiguredTablesMap<TSchema, TConfig>;
  const frozenBindings = Object.freeze(sqliteBindingsMap) as ConfiguredPersistenceBindings<TSchema>;

  const configured: ConfiguredDrizzleModel<TSchema, TConfig> = {
    __uivmConfiguredDrizzleModel: true,
    model,
    tables: frozenTables,
    collections: Object.freeze(collectionsMap) as ConfiguredCollectionsMap<TSchema>,
    fields: Object.freeze(fieldsMap) as ConfiguredFieldsMap<TSchema, TConfig>,
    schemas: Object.freeze(schemasMap) as ConfiguredSchemasMap<TSchema, TConfig>,
    relations: model.relations,
    persistence: Object.freeze({
      bindings: frozenBindings,
      createSqlite(
        db: SqliteSyncLike,
        opts?: CreateSqlitePersistenceOptions,
      ): TypedSqlitePersistenceAdapter<TSchema> {
        return createSqlitePersistence(
          db,
          frozenBindings,
          opts,
        ) as unknown as TypedSqlitePersistenceAdapter<TSchema>;
      },
    }),
    form(entity, formConfig) {
      return defineModelForm(configured, entity, formConfig as any) as any;
    },
    filters(entity, filterConfig) {
      return defineModelFilters(configured, entity, filterConfig as any) as any;
    },
    grid(entity, gridConfig) {
      return defineModelGrid(configured, entity, gridConfig as any) as any;
    },
    createClient(clientConfig) {
      return createDb(frozenTables).createClient(clientConfig as any) as any;
    },
    __internal: Object.freeze({
      entities: runtimeMap,
    }),
  };

  return Object.freeze(configured);
}

// ---------------------------------------------------------------------------
// Optional Deterministic Build-Time Compiler (`compileDrizzleArtifacts`)
// ---------------------------------------------------------------------------

export interface CompileDrizzleArtifactsOptions {
  readonly banner?: string;
}

export interface CompiledArtifactManifest {
  readonly entities: readonly string[];
  readonly publishedColumns: Readonly<Record<string, readonly string[]>>;
  readonly privateColumnsOmitted: Readonly<Record<string, readonly string[]>>;
}

export interface CompiledDrizzleArtifacts {
  /** Server-only artifact: physical SQL bindings, all columns, default provenance, foreign keys. */
  readonly server: string;
  /** Shared artifact: published type contracts, enum vocabularies, portable declarative constraints. Zero private columns. */
  readonly shared: string;
  /** Browser artifact: published field/control metadata, enum options, lazy collection descriptors. Zero private columns or SQL bindings. */
  readonly browser: string;
  readonly manifest: CompiledArtifactManifest;
}

function stableJson(value: unknown, indent = 2): string {
  const canonicalize = (v: unknown): unknown => {
    if (v === null || v === undefined) return v;
    if (Array.isArray(v)) return v.map(canonicalize);
    if (v instanceof RegExp) return v.source;
    if (typeof v === "object") {
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        const child = (v as Record<string, unknown>)[k];
        if (child !== undefined && typeof child !== "function") {
          sorted[k] = canonicalize(child);
        }
      }
      return sorted;
    }
    return v;
  };
  return JSON.stringify(canonicalize(value), null, indent);
}

function tsTypeForColumn(col: NormalizedColumnModel): string {
  let base: string;
  if (col.kind === "enum" && col.enumValues && col.enumValues.length > 0) {
    base = col.enumValues.map((v) => JSON.stringify(v)).join(" | ");
  } else {
    switch (col.kind) {
      case "string":
        base = "string";
        break;
      case "number":
        base = "number";
        break;
      case "boolean":
        base = "boolean";
        break;
      case "date":
        base = "string | Date";
        break;
      case "json":
      case "unknown":
      default:
        base = "unknown";
        break;
    }
  }
  return col.nullable ? `${base} | null` : base;
}

function pascalCase(name: string): string {
  return name
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join("");
}

/**
 * Deterministically emits `{ server, shared, browser }` TypeScript source artifacts
 * from a configured Drizzle model.
 *
 * Guarantees:
 * - Lexicographically sorted entity/field/relation keys for byte-for-byte determinism.
 * - ZERO private (unpublished) columns leak into `shared` or `browser`.
 * - ZERO physical SQLite bindings, server defaults, or closures leak into `shared` or `browser`.
 */
export function compileDrizzleArtifacts(
  configured: ConfiguredDrizzleModel<any, any>,
  options?: CompileDrizzleArtifactsOptions,
): CompiledDrizzleArtifacts {
  const banner = options?.banner ?? "// Generated deterministically by @doeixd/uivm-planner compileDrizzleArtifacts";
  const entityIds = [...configured.__internal.entities.keys()].sort();

  const publishedColumnsManifest: Record<string, readonly string[]> = {};
  const privateColumnsManifest: Record<string, readonly string[]> = {};

  const serverBindings: Record<string, unknown> = {};
  const sharedMeta: Record<string, unknown> = {};
  const browserMeta: Record<string, unknown> = {};
  const sharedTypeLines: string[] = [];

  for (const entityId of entityIds) {
    const rt = configured.__internal.entities.get(entityId)!;
    const norm = rt.normalized;
    const allColsSorted = [...norm.columns].sort((a, b) => a.key.localeCompare(b.key));
    const pubKeys = allColsSorted
      .filter((c) => rt.publishSets.all.has(c.key))
      .map((c) => c.key);
    const privKeys = allColsSorted
      .filter((c) => !rt.publishSets.all.has(c.key))
      .map((c) => c.key);

    publishedColumnsManifest[entityId] = Object.freeze(pubKeys);
    privateColumnsManifest[entityId] = Object.freeze(privKeys);

    // 1. Server-only physical schema + full columns + FKs
    serverBindings[entityId] = {
      tableName: norm.tableName,
      keyColumn: norm.keyColumn,
      primaryKeys: [...norm.primaryKeys],
      columns: allColsSorted.map((c) => ({
        key: c.key,
        columnName: c.columnName,
        sqlType: c.sqlType,
        kind: c.kind,
        notNull: c.notNull,
        primary: c.primary,
        unique: c.unique,
        generated: c.generated,
        defaultProvenance: c.defaultProvenance,
        ...(c.defaultProvenance === "literal" || c.defaultProvenance === "sql"
          ? { defaultValue: c.defaultValue }
          : {}),
        ...(c.enumValues ? { enumValues: [...c.enumValues] } : {}),
        isBoolean: c.isBoolean,
        isJson: c.isJson,
      })),
      foreignKeys: [...norm.foreignKeys]
        .map((fk) => ({
          fromColumns: [...fk.fromColumns],
          toTableName: fk.toTableName,
          toEntity: fk.toEntity,
          toColumns: [...fk.toColumns],
        }))
        .sort((a, b) => a.fromColumns.join(",").localeCompare(b.fromColumns.join(","))),
    };

    // 2. Shared published contracts (ZERO private columns, ZERO SQL bindings)
    const publishedReadCols = allColsSorted.filter((c) => rt.publishSets.read.has(c.key));
    const publishedCreateCols = allColsSorted.filter((c) => rt.publishSets.create.has(c.key));
    const publishedPatchCols = allColsSorted.filter((c) => rt.publishSets.patch.has(c.key));

    const typePrefix = pascalCase(entityId);
    sharedTypeLines.push(
      `export interface ${typePrefix}PublicRow {\n` +
        publishedReadCols
          .map((c) => `  readonly ${c.key}: ${tsTypeForColumn(c)};`)
          .join("\n") +
        `\n}`,
    );
    sharedTypeLines.push(
      `export interface ${typePrefix}CreateInput {\n` +
        publishedCreateCols
          .map((c) => {
            const opt = c.nullable || c.hasDefault ? "?" : "";
            return `  readonly ${c.key}${opt}: ${tsTypeForColumn(c)};`;
          })
          .join("\n") +
        `\n}`,
    );
    sharedTypeLines.push(
      `export interface ${typePrefix}PatchInput {\n` +
        publishedPatchCols
          .map((c) => `  readonly ${c.key}?: ${tsTypeForColumn(c)};`)
          .join("\n") +
        `\n}`,
    );

    const sharedFieldsObj: Record<string, unknown> = {};
    const browserFieldsObj: Record<string, unknown> = {};

    for (const key of pubKeys) {
      const pub = rt.publishedFields[key]!;
      sharedFieldsObj[key] = {
        kind: pub.kind,
        nullable: pub.nullable,
        required: pub.required,
        ...(pub.enumValues ? { enumValues: [...pub.enumValues] } : {}),
        ...(pub.defaultProvenance === "literal" ? { defaultValue: pub.defaultValue } : {}),
        constraints: pub.constraints,
        capabilities: pub.capabilities,
      };
      browserFieldsObj[key] = {
        kind: pub.kind,
        nullable: pub.nullable,
        required: pub.required,
        ...(pub.enumValues ? { enumValues: [...pub.enumValues] } : {}),
        ...(pub.defaultProvenance === "literal" ? { defaultValue: pub.defaultValue } : {}),
        options: pub.options,
        constraints: pub.constraints,
        presentation: pub.presentation,
        capabilities: pub.capabilities,
      };
    }

    const sortedRelNames = Object.keys(norm.relations).sort();
    const publishedRelations: Record<string, unknown> = {};
    for (const relName of sortedRelNames) {
      const rel = norm.relations[relName]!;
      publishedRelations[relName] = {
        cardinality: rel.cardinality,
        toEntity: rel.toEntity,
        fromColumn: rel.fromColumn,
        toColumn: rel.toColumn,
      };
    }

    sharedMeta[entityId] = {
      id: entityId,
      publish: {
        read: [...rt.publishSets.read].sort(),
        create: [...rt.publishSets.create].sort(),
        patch: [...rt.publishSets.patch].sort(),
        filter: [...rt.publishSets.filter].sort(),
        sort: [...rt.publishSets.sort].sort(),
      },
      fields: sharedFieldsObj,
      relations: publishedRelations,
    };

    browserMeta[entityId] = {
      id: entityId,
      collectionId: norm.tableName,
      keyColumn: norm.keyColumn,
      fields: browserFieldsObj,
    };
  }

  const server = [
    banner,
    "// Target: server-only (contains physical SQLite/Drizzle bindings and private columns)",
    `export const serverPersistenceBindings = ${stableJson(serverBindings)} as const;`,
    "",
  ].join("\n");

  const shared = [
    banner,
    "// Target: shared (published contracts only; zero private columns or SQL bindings)",
    ...sharedTypeLines,
    `export const sharedModelContract = ${stableJson(sharedMeta)} as const;`,
    "",
  ].join("\n");

  const browser = [
    banner,
    "// Target: browser (published UI field metadata & lazy collection descriptors only)",
    `export const browserModelMeta = ${stableJson(browserMeta)} as const;`,
    "",
  ].join("\n");

  return Object.freeze({
    server,
    shared,
    browser,
    manifest: Object.freeze({
      entities: Object.freeze(entityIds),
      publishedColumns: Object.freeze(publishedColumnsManifest),
      privateColumnsOmitted: Object.freeze(privateColumnsManifest),
    }),
  });
}
