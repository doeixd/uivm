/**
 * Schema-derived queries (`attachRelations` / `one` / `many` / `db.q`),
 * projections + relationship count aggregates (`db.projection` / `relCount` / `mask`),
 * and schema-derived CRUD actions (`db.createActions(client)` / `client.a`) — Follow-up 6 §§1–2.
 *
 * Design invariants:
 * - Zero I/O at query definition time (`db.q.*` builds pure immutable spec ASTs).
 * - Deterministic `planKey` (schema revision + source IDs + operators + projection + ordering;
 *   never callback `.toString()` or object identity) and `subscriptionKey` (+ params + window + scope).
 * - `relCount(relationName)` ALWAYS lowers to a pure-server `groupBy` aggregate `ViewDef`
 *   (`serverAggregate: true`) joined client-side via `DerivedViewDef` so child fields (e.g.
 *   comment `author` / `body`) never cross the wire or enter list-only SSR snapshots, and
 *   body-only edits produce 0 list count deltas.
 * - `mask(rowOrAccessor, projection)` narrows both static rows and reactive accessors to only
 *   the projection's declared keys while preserving reactivity.
 */
import {
  AsyncResult,
  IvmValidationError,
  createLiveValue,
  trackLiveStream,
  type Delta,
  type Entry,
  type LiveStream,
  type LiveValue,
} from "@doeixd/uivm-core";
import { and, count, eq, include, isNull, type InitialQueryBuilder } from "@tanstack/db";
import type { IvmClient, MountedView, MountStats, TxResult } from "./client.js";
import type { DbCreateClientConfig, DbSchema, BoundDb } from "./db.js";
import {
  defineDerivedView,
  isDerivedView,
  mountDerivedView,
  type DerivedViewDef,
} from "./derived.js";
import { isFragment, type FragmentDef, type FragmentRow } from "./fragment.js";
import { dehydrateCut, type ConfirmedSnapshot } from "./hydrate.js";
import {
  createCursorWindowFromStream,
  resolveCursorOrderClauses,
  validatePaginateConfig,
  type CursorWindow,
  type PaginateConfig,
  type SortDirection,
  type WindowConfig,
} from "./pagination.js";
import type { Params } from "./plan.js";
import {
  applyTableDefaults,
  defineView,
  getTableMeta,
  isLocalSingleton,
  param,
  validateTableRow,
  type LocalSingleton,
  type ParamFieldDef,
  type Table,
  type ViewDef,
} from "./query.js";
import type { IvmServer } from "./server.js";
import {
  getSourceId,
  getSourceMeta,
  isComposableViewSource,
  isNativeSource,
  type AnyCollection,
  type AnyTableSource,
  type NativeSource,
  type RowOfSource,
} from "./sources.js";
import { view as buildParameterizedView } from "./view-builder.js";

// ---------------------------------------------------------------------------
// Brands
// ---------------------------------------------------------------------------

export const RELATION_BRAND: unique symbol = Symbol("uivm.relation") as never;
export const REL_COUNT_BRAND: unique symbol = Symbol("uivm.relCount") as never;
export const PROJECTION_BRAND: unique symbol = Symbol("uivm.projection") as never;
export const QUERY_SPEC_BRAND: unique symbol = Symbol("uivm.querySpec") as never;

// ---------------------------------------------------------------------------
// Relation graph definitions (`one`, `many`, `attachRelations`)
// ---------------------------------------------------------------------------

export interface OneRelationOptions<
  TLocal extends string = string,
  TForeign extends string = string,
  TOptional extends boolean = boolean,
> {
  readonly local: TLocal;
  readonly foreign: TForeign;
  /** Whether the target may be absent/null (inferred nullable when true). */
  readonly optional?: TOptional;
  /**
   * Explicitly certify that `foreign` is a unique key on the target table when it is
   * not the target's primary `keyColumn`. Prevents silently picking an arbitrary match.
   */
  readonly unique?: boolean;
}

export interface ManyRelationOptions<
  TLocal extends string = string,
  TForeign extends string = string,
> {
  readonly local: TLocal;
  readonly foreign: TForeign;
}

export interface OneRelationDef<
  TTarget extends string = string,
  TLocal extends string = string,
  TForeign extends string = string,
  TOptional extends boolean = false,
> {
  readonly [RELATION_BRAND]: true;
  readonly kind: "one";
  readonly target: TTarget;
  readonly local: TLocal;
  readonly foreign: TForeign;
  readonly optional: TOptional;
  readonly unique?: boolean;
}

export interface ManyRelationDef<
  TTarget extends string = string,
  TLocal extends string = string,
  TForeign extends string = string,
> {
  readonly [RELATION_BRAND]: true;
  readonly kind: "many";
  readonly target: TTarget;
  readonly local: TLocal;
  readonly foreign: TForeign;
}

export type RelationDef<
  TKind extends "one" | "many" = "one" | "many",
  TTarget extends string = string,
  TLocal extends string = string,
  TForeign extends string = string,
  TOptional extends boolean = boolean,
> = TKind extends "one"
  ? OneRelationDef<TTarget, TLocal, TForeign, TOptional>
  : ManyRelationDef<TTarget, TLocal, TForeign>;

export type AnyRelationDef = OneRelationDef<any, any, any, any> | ManyRelationDef<any, any, any>;

export type RelationsMap = Readonly<Record<string, Readonly<Record<string, AnyRelationDef>>>>;

export function one<
  const TTarget extends string,
  const TLocal extends string,
  const TForeign extends string,
  const TOptional extends boolean = false,
>(
  target: TTarget,
  options: OneRelationOptions<TLocal, TForeign, TOptional>,
): OneRelationDef<TTarget, TLocal, TForeign, TOptional> {
  return {
    [RELATION_BRAND]: true,
    kind: "one",
    target,
    local: options.local,
    foreign: options.foreign,
    optional: (options.optional ?? false) as TOptional,
    ...(options.unique !== undefined ? { unique: options.unique } : {}),
  };
}

export function many<
  const TTarget extends string,
  const TLocal extends string,
  const TForeign extends string,
>(
  target: TTarget,
  options: ManyRelationOptions<TLocal, TForeign>,
): ManyRelationDef<TTarget, TLocal, TForeign> {
  return {
    [RELATION_BRAND]: true,
    kind: "many",
    target,
    local: options.local,
    foreign: options.foreign,
  };
}

export function isRelationDef(value: unknown): value is AnyRelationDef {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { [RELATION_BRAND]?: unknown })[RELATION_BRAND] === true
  );
}

export interface RelationHelpers<TTables extends Record<string, AnyTableSource>> {
  one<
    const TTarget extends keyof TTables & string,
    const TLocal extends string,
    const TForeign extends keyof RowOfSource<TTables[TTarget]> & string,
    const TOptional extends boolean = false,
  >(
    target: TTarget,
    options: OneRelationOptions<TLocal, TForeign, TOptional>,
  ): OneRelationDef<TTarget, TLocal, TForeign, TOptional>;
  many<
    const TTarget extends keyof TTables & string,
    const TLocal extends string,
    const TForeign extends keyof RowOfSource<TTables[TTarget]> & string,
  >(
    target: TTarget,
    options: ManyRelationOptions<TLocal, TForeign>,
  ): ManyRelationDef<TTarget, TLocal, TForeign>;
}

/** Type-level validation ensuring source/target tables and local/foreign columns exist. */
export type ValidRelationsMap<
  TTables extends Record<string, AnyTableSource>,
  TRels,
> = {
  readonly [Source in keyof TRels]: Source extends keyof TTables
    ? {
        readonly [RelName in keyof TRels[Source]]: TRels[Source][RelName] extends OneRelationDef<
          infer TTarget,
          infer TLocal,
          infer TForeign,
          infer TOptional
        >
          ? TTarget extends keyof TTables & string
            ? TLocal extends keyof RowOfSource<TTables[Source]> & string
              ? TForeign extends keyof RowOfSource<TTables[TTarget]> & string
                ? OneRelationDef<TTarget, TLocal, TForeign, TOptional>
                : never
              : never
            : never
          : TRels[Source][RelName] extends ManyRelationDef<
                infer TTarget,
                infer TLocal,
                infer TForeign
              >
            ? TTarget extends keyof TTables & string
              ? TLocal extends keyof RowOfSource<TTables[Source]> & string
                ? TForeign extends keyof RowOfSource<TTables[TTarget]> & string
                  ? ManyRelationDef<TTarget, TLocal, TForeign>
                  : never
                : never
              : never
            : never;
      }
    : never;
};

type EntityRelations<TRels extends RelationsMap, TEntity extends string> =
  TEntity extends keyof TRels ? TRels[TEntity] : Readonly<Record<never, never>>;

// Reserved names that derived relation helpers (`byX`, traversal methods) must never shadow
const RESERVED_QUERY_ROOT_METHODS = new Set([
  "all",
  "byId",
  "where",
  "as",
  "orderBy",
  "limit",
  "groupBy",
  "count",
  "paginate",
  "window",
  "live",
  "static",
  "required",
  "optional",
  "defer",
  "preloadOnly",
  "lazy",
  "eager",
  "retain",
  "field",
  "compile",
  "toViewDef",
  "toViewDefs",
  "planKey",
  "subscriptionKey",
  "subscriptionKeyFor",
]);

const RESERVED_SPEC_METHODS = new Set([
  ...RESERVED_QUERY_ROOT_METHODS,
  "entity",
  "table",
  "cardinality",
  "meta",
  "ast",
]);

function capitalize(name: string): string {
  return name.length === 0 ? name : name[0]!.toUpperCase() + name.slice(1);
}

// ---------------------------------------------------------------------------
// Projections + Relationship Count Aggregates (`relCount`) + `mask()`
// ---------------------------------------------------------------------------

export interface RelCountField<TRel extends string = string> {
  readonly [REL_COUNT_BRAND]: true;
  readonly relation: TRel;
}

/**
 * Declares a relationship count aggregate inside `db.projection(entity, { commentCount: relCount("comments") })`.
 * Lowers strictly to a pure-server `groupBy` aggregate cut joined client-side via `DerivedViewDef`.
 */
export function relCount<const TRel extends string>(relation: TRel): RelCountField<TRel> {
  if (typeof relation !== "string" || relation.length === 0) {
    throw new Error("relCount(relation): relation name must be a non-empty string.");
  }
  return {
    [REL_COUNT_BRAND]: true,
    relation,
  };
}

export function isRelCountField(value: unknown): value is RelCountField {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { [REL_COUNT_BRAND]?: unknown })[REL_COUNT_BRAND] === true
  );
}

export interface NestedRelationProjection<
  TProj extends ProjectionDef<any, any, any, any> = ProjectionDef<any, any, any, any>,
> {
  readonly as: TProj;
  readonly orderBy?: ReadonlyArray<readonly [keyof ProjectionBaseRow<TProj> & string, SortDirection?]>;
  readonly limit?: number;
}

export function isNestedRelationProjection(
  value: unknown,
): value is NestedRelationProjection<any> {
  return (
    value !== null &&
    typeof value === "object" &&
    "as" in value &&
    isProjection((value as { as?: unknown }).as)
  );
}

export type ProjectionBaseRow<P> = P extends ProjectionDef<any, infer Row, any, any>
  ? Row
  : P extends FragmentDef<infer Row, any>
    ? Row
    : never;

type RelNamesOf<TRels extends RelationsMap, TEntity extends string> =
  keyof EntityRelations<TRels, TEntity> & string;

type ValidRelCountFor<TRels extends RelationsMap, TEntity extends string> =
  [RelNamesOf<TRels, TEntity>] extends [never]
    ? never
    : RelCountField<RelNamesOf<TRels, TEntity>>;

export type ValidProjectionShape<
  TTables extends Record<string, AnyTableSource>,
  TEntity extends keyof TTables & string,
  TRels extends RelationsMap,
  TShape,
> = {
  readonly [K in keyof TShape]: TShape[K] extends RelCountField<infer R>
    ? R extends RelNamesOf<TRels, TEntity>
      ? RelCountField<R>
      : never
    : TShape[K] extends NestedRelationProjection<infer ChildProj>
      ? K extends keyof EntityRelations<TRels, TEntity>
        ? EntityRelations<TRels, TEntity>[K] extends RelationDef<any, infer Target, any, any, any>
          ? ChildProj extends ProjectionDef<Target, any, any, any>
            ? NestedRelationProjection<ChildProj>
            : never
          : never
        : never
      : K extends keyof RowOfSource<TTables[TEntity]>
        ? true
        : never;
};

type IsNullable<T> = null extends T ? true : undefined extends T ? true : false;

export type ProjectionFieldValue<
  Row extends object,
  TEntityRels extends Readonly<Record<string, AnyRelationDef>>,
  K extends PropertyKey,
  V,
> = V extends RelCountField<any>
  ? number
  : V extends NestedRelationProjection<infer ChildProj>
    ? K extends keyof TEntityRels
      ? TEntityRels[K] extends ManyRelationDef<any, any, any>
        ? LiveStream<ProjectionRow<ChildProj>>
        : TEntityRels[K] extends OneRelationDef<any, infer TLocal, any, infer TOpt>
          ? TOpt extends true
            ? ProjectionRow<ChildProj> | null
            : TLocal extends keyof Row
              ? IsNullable<Row[TLocal]> extends true
                ? ProjectionRow<ChildProj> | null
                : ProjectionRow<ChildProj> | null
              : ProjectionRow<ChildProj> | null
          : never
      : never
    : K extends keyof Row
      ? Row[K]
      : never;

export type ProjectionRow<P> = P extends ProjectionDef<
  infer TEntity,
  infer Row,
  infer TShape,
  infer TRels
>
  ? {
      readonly [K in keyof TShape]: ProjectionFieldValue<
        Row,
        EntityRelations<TRels, TEntity>,
        K,
        TShape[K]
      >;
    }
  : P extends FragmentDef<any, any>
    ? FragmentRow<P>
    : never;

export interface ProjectionOptions {
  /**
   * When `true` (default), `relCount(...)` projections over server tables MUST lower to a
   * remote `serverAggregate` cut and fail fast with a diagnostic otherwise.
   */
  readonly strict?: boolean;
}

export interface ProjectionDef<
  TEntity extends string = string,
  Row extends object = Record<string, any>,
  TShape = Record<string, unknown>,
  TRels extends RelationsMap = RelationsMap,
  TTables extends Record<string, AnyTableSource> = Record<string, AnyTableSource>,
> {
  readonly [PROJECTION_BRAND]: true;
  readonly entity: TEntity;
  readonly table: AnyTableSource;
  readonly shape: TShape;
  /** Declared output keys (never includes internal join/order/identity keys). */
  readonly keys: readonly string[];
  readonly strict: boolean;
  readonly __row?: Row;
  readonly __rels?: TRels;
  readonly __tables?: TTables;
  extend<const TExtra extends ValidProjectionShape<TTables, TEntity & keyof TTables & string, TRels, TExtra>>(
    extra: TExtra,
    options?: ProjectionOptions,
  ): ProjectionDef<TEntity, Row, Omit<TShape, keyof TExtra> & TExtra, TRels, TTables>;
  merge<TOtherShape>(
    other: ProjectionDef<TEntity, Row, TOtherShape, TRels, TTables>,
  ): ProjectionDef<TEntity, Row, Omit<TShape, keyof TOtherShape> & TOtherShape, TRels, TTables>;
  mask<TInput extends ProjectionRow<ProjectionDef<TEntity, Row, TShape, TRels, TTables>>>(
    source: () => TInput,
  ): () => ProjectionRow<ProjectionDef<TEntity, Row, TShape, TRels, TTables>>;
  mask<TInput extends ProjectionRow<ProjectionDef<TEntity, Row, TShape, TRels, TTables>>>(
    source: () => TInput | undefined,
  ): () => ProjectionRow<ProjectionDef<TEntity, Row, TShape, TRels, TTables>> | undefined;
  mask<TInput extends ProjectionRow<ProjectionDef<TEntity, Row, TShape, TRels, TTables>>>(
    source: TInput,
  ): ProjectionRow<ProjectionDef<TEntity, Row, TShape, TRels, TTables>>;
}

export function isProjection(value: unknown): value is ProjectionDef<any, any, any, any, any> {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { [PROJECTION_BRAND]?: unknown })[PROJECTION_BRAND] === true
  );
}

function narrowByProjection(
  value: unknown,
  keys: readonly string[],
  shape: Record<string, unknown>,
): unknown {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (!(key in src)) continue;
    const raw = src[key];
    const fieldSpec = shape[key];
    if (
      isNestedRelationProjection(fieldSpec) &&
      raw !== null &&
      raw !== undefined &&
      typeof raw === "object" &&
      typeof (raw as { keys?: unknown; subscribe?: unknown }).subscribe !== "function"
    ) {
      out[key] = narrowByProjection(
        raw,
        fieldSpec.as.keys,
        fieldSpec.as.shape as Record<string, unknown>,
      );
    } else {
      out[key] = raw;
    }
  }
  return out;
}

/**
 * Narrows a static row object OR a reactive accessor `() => Row` to only the keys
 * declared by `projection` (stripping internal join/order/hidden keys while preserving
 * fine-grained reactivity).
 */
export function mask<
  TProj extends ProjectionDef<any, any, any, any, any> | FragmentDef<any, any>,
  TInput extends ProjectionRow<TProj>,
>(source: () => TInput, projection: TProj): () => ProjectionRow<TProj>;
export function mask<
  TProj extends ProjectionDef<any, any, any, any, any> | FragmentDef<any, any>,
  TInput extends ProjectionRow<TProj>,
>(source: () => TInput | undefined, projection: TProj): () => ProjectionRow<TProj> | undefined;
export function mask<
  TProj extends ProjectionDef<any, any, any, any, any> | FragmentDef<any, any>,
  TInput extends ProjectionRow<TProj>,
>(source: TInput, projection: TProj): ProjectionRow<TProj>;
export function mask(
  source: unknown,
  projection: ProjectionDef<any, any, any, any, any> | FragmentDef<any, any>,
): unknown {
  const keys = isProjection(projection)
    ? projection.keys
    : isFragment(projection)
      ? Object.keys(projection.spec as Record<string, unknown>)
      : [];
  const shape = isProjection(projection)
    ? (projection.shape as Record<string, unknown>)
    : isFragment(projection)
      ? (projection.spec as Record<string, unknown>)
      : {};

  if (typeof source === "function") {
    let hasPrev = false;
    let prevInput: unknown;
    let prevOutput: unknown;
    const readMasked = () => {
      const next = (source as () => unknown)();
      if (hasPrev && Object.is(next, prevInput)) return prevOutput;
      hasPrev = true;
      prevInput = next;
      prevOutput = narrowByProjection(next, keys, shape);
      return prevOutput;
    };
    const maybeSub = (source as { subscribe?: (l: (v: unknown) => void) => () => void }).subscribe;
    if (typeof maybeSub === "function") {
      return createLiveValue(readMasked, (listener) =>
        maybeSub(() => listener(readMasked())),
      );
    }
    return readMasked;
  }
  return narrowByProjection(source, keys, shape);
}

// ---------------------------------------------------------------------------
// Deterministic canonical keys (never callback .toString() or object identity)
// ---------------------------------------------------------------------------

function stableCanonical(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  const t = typeof value;
  if (t === "number") {
    if (Number.isNaN(value)) return '"__NaN__"';
    if (!Number.isFinite(value)) return value === Infinity ? '"__Inf__"' : '"__-Inf__"';
    return JSON.stringify(value);
  }
  if (t === "bigint") return JSON.stringify(`__bigint:${String(value)}`);
  if (t === "string" || t === "boolean") return JSON.stringify(value);
  if (value instanceof Date) return JSON.stringify(`__date:${value.toISOString()}`);
  if (Array.isArray(value)) return `[${value.map(stableCanonical).join(",")}]`;
  if (t === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const parts: string[] = [];
    for (const k of keys) {
      if (obj[k] === undefined) continue;
      parts.push(`${JSON.stringify(k)}:${stableCanonical(obj[k])}`);
    }
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(String(value));
}

function fnv1aHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function serializeProjectionForKey(proj: ProjectionDef<any, any, any, any, any>): unknown {
  const shape = proj.shape as Record<string, unknown>;
  const entries = Object.keys(shape)
    .sort()
    .map((key) => {
      const val = shape[key];
      if (val === true) return [key, "col"];
      if (isRelCountField(val)) return [key, ["relCount", val.relation]];
      if (isNestedRelationProjection(val)) {
        return [
          key,
          [
            "rel",
            val.as.entity,
            serializeProjectionForKey(val.as),
            val.orderBy ?? [],
            val.limit ?? null,
          ],
        ];
      }
      return [key, "other"];
    });
  return { entity: proj.entity, strict: proj.strict, fields: entries };
}

function computeSchemaRevision(
  tables: Record<string, AnyTableSource>,
  relations: RelationsMap,
): string {
  const tableEntries = Object.keys(tables)
    .sort()
    .map((alias) => {
      const meta = getSourceMeta(tables[alias]!, alias);
      return [alias, meta.name, meta.kind, meta.keyColumn];
    });
  const relEntries = Object.keys(relations)
    .sort()
    .map((entity) => {
      const entityRels = relations[entity] ?? {};
      return [
        entity,
        Object.keys(entityRels)
          .sort()
          .map((rName) => {
            const r = entityRels[rName]!;
            return [rName, r.kind, r.target, r.local, r.foreign, r.kind === "one" ? r.optional : false];
          }),
      ];
    });
  return fnv1aHex(stableCanonical({ tables: tableEntries, relations: relEntries }));
}

// ---------------------------------------------------------------------------
// Lazy Immutable Query Specs (`db.q.<entity>...`)
// ---------------------------------------------------------------------------

export type QueryAvailability = "optional" | "required";
export type QueryScheduling = "eager" | "defer" | "preloadOnly" | "lazy";
export type QueryFreshness = "live" | "static";
export type QueryCardinality = "many" | "one";

export interface QuerySpecMeta {
  readonly availability: QueryAvailability;
  readonly scheduling: QueryScheduling;
  readonly freshness: QueryFreshness;
  readonly retainMs?: number;
  readonly pagination?: PaginateConfig<any>;
  readonly window?: WindowConfig;
}

export interface TraversalStep {
  readonly fromEntity: string;
  readonly fromWhere: Readonly<Record<string, unknown>>;
  readonly relation: string;
  readonly kind: "one" | "many";
  readonly local: string;
  readonly foreign: string;
}

export interface QuerySpecAst {
  readonly entity: string;
  readonly sourceId: string;
  readonly cardinality: QueryCardinality;
  readonly where: Readonly<Record<string, unknown>>;
  readonly traversal?: TraversalStep;
  readonly projection?: ProjectionDef<any, any, any, any, any>;
  readonly fragment?: FragmentDef<any, any>;
  readonly orderBy: ReadonlyArray<readonly [string, SortDirection]>;
  readonly limit?: number;
  readonly groupBy?: readonly string[];
  readonly aggregate?: "count";
  readonly meta: QuerySpecMeta;
}

export interface FieldTargetDescriptor<
  TEntity extends string = string,
  TField extends string = string,
> {
  readonly __ivmFieldTarget: true;
  readonly entity: TEntity;
  readonly filter: Readonly<Record<string, unknown>>;
  readonly field: TField;
}

export interface CompiledQuerySpec<TRow = any> {
  readonly spec: AnyQuerySpec;
  readonly planKey: string;
  readonly subscriptionKey: string;
  readonly view: ViewDef<any, TRow> | DerivedViewDef<any, TRow, any, any>;
  readonly rootView: ViewDef<any, any>;
  readonly auxViews: readonly ViewDef<any, any>[];
  /** All server-registrable `ViewDef`s (`[rootView, ...auxViews]`). */
  readonly views: readonly ViewDef<any, any>[];
  /** Canonical `Params` map (`__uivm_route.p_<col> -> [val]`) for `dehydrateCut`. */
  readonly params: Params;
  /** Short-key param values (`p_<col> -> val`) for `client.mount(view, { params })`. */
  readonly mountParams: Readonly<Record<string, unknown>>;
  /** Dehydrate BOTH root and auxiliary aggregate views into a single confirmed SSR snapshot. */
  dehydrate(server: IvmServer, options?: { readonly session?: unknown }): ConfirmedSnapshot;
}

export interface GroupedQuerySpec<
  TEntity extends string,
  TRow extends object,
  TGroupCol extends keyof TRow & string,
  TTables extends Record<string, AnyTableSource>,
  TRels extends RelationsMap,
> {
  count(): QuerySpec<
    TEntity,
    { readonly [K in TGroupCol]: TRow[K] } & { readonly count: number },
    "many",
    TTables,
    TRels
  >;
}

type TraversalMethods<
  TEntity extends string,
  TTables extends Record<string, AnyTableSource>,
  TRels extends RelationsMap,
> = {
  readonly [RelName in keyof EntityRelations<TRels, TEntity>]: EntityRelations<
    TRels,
    TEntity
  >[RelName] extends OneRelationDef<infer Target, any, any, any>
    ? Target extends keyof TTables & string
      ? () => QuerySpec<Target, RowOfSource<TTables[Target]>, "one", TTables, TRels>
      : never
    : EntityRelations<TRels, TEntity>[RelName] extends ManyRelationDef<infer Target, any, any>
      ? Target extends keyof TTables & string
        ? () => QuerySpec<Target, RowOfSource<TTables[Target]>, "many", TTables, TRels>
        : never
      : never;
};

export interface QuerySpecBase<
  TEntity extends string,
  TRow extends object,
  TCardinality extends QueryCardinality,
  TTables extends Record<string, AnyTableSource>,
  TRels extends RelationsMap,
> {
  readonly [QUERY_SPEC_BRAND]: true;
  readonly entity: TEntity;
  readonly table: AnyTableSource;
  readonly cardinality: TCardinality;
  readonly meta: QuerySpecMeta;
  readonly ast: QuerySpecAst;
  /** Deterministic plan identity covering schema revision, source IDs, operators, projection, and ordering. */
  readonly planKey: string;
  /** Deterministic live subscription identity adding normalized params, window, and default scope. */
  readonly subscriptionKey: string;
  /** Compute a subscription key bound to an explicit authorization scope string. */
  subscriptionKeyFor(options?: { readonly scope?: string }): string;
  /** Filter by typed column equality (returns a new immutable QuerySpec). */
  where(
    filter: Partial<RowOfSource<TTables[TEntity & keyof TTables]>>,
  ): QuerySpec<TEntity, TRow, TCardinality, TTables, TRels>;
  /** Apply a typed projection or fragment to this query. */
  as<TProj extends ProjectionDef<TEntity, any, any, any, any>>(
    projection: TProj,
  ): QuerySpec<TEntity, ProjectionRow<TProj>, TCardinality, TTables, TRels>;
  as<TFrag extends FragmentDef<RowOfSource<TTables[TEntity & keyof TTables]>, any>>(
    fragment: TFrag,
  ): QuerySpec<TEntity, FragmentRow<TFrag>, TCardinality, TTables, TRels>;
  /** Append a sort column (supports multi-column chaining). */
  orderBy(
    column: (keyof TRow & string) | (keyof RowOfSource<TTables[TEntity & keyof TTables]> & string),
    direction?: SortDirection,
  ): QuerySpec<TEntity, TRow, TCardinality, TTables, TRels>;
  /** Limit result rows (pushed down to server when safe). */
  limit(n: number): QuerySpec<TEntity, TRow, TCardinality, TTables, TRels>;
  /** Group rows by column for remote aggregate pushdown (e.g. `.groupBy("projectId").count()`). */
  groupBy<TCol extends keyof RowOfSource<TTables[TEntity & keyof TTables]> & string>(
    column: TCol,
  ): GroupedQuerySpec<TEntity, RowOfSource<TTables[TEntity & keyof TTables]>, TCol, TTables, TRels>;
  /** Configure bidirectional cursor pagination (Follow-up 6 §7). */
  paginate(
    config: PaginateConfig<TRow>,
  ): QuerySpec<TEntity, TRow, TCardinality, TTables, TRels>;
  /** Configure bounded window retention (`retainPages`, `mode`). */
  window(
    config: WindowConfig,
  ): QuerySpec<TEntity, TRow, TCardinality, TTables, TRels>;
  /** Keep live subscription open (default). */
  live(): QuerySpec<TEntity, TRow, TCardinality, TTables, TRels>;
  /** Release subscription after initial authoritative snapshot. */
  static(): QuerySpec<TEntity, TRow, TCardinality, TTables, TRels>;
  /** Mark a single-row query as required (distinguishing missing/404 from pending). */
  required(): QuerySpec<TEntity, TRow, TCardinality, TTables, TRels>;
  /** Mark query as optional (default). */
  optional(): QuerySpec<TEntity, TRow, TCardinality, TTables, TRels>;
  /** Defer non-blocking data loading to a local boundary. */
  defer(): QuerySpec<TEntity, TRow, TCardinality, TTables, TRels>;
  /** Warm cache without exposing a page-data property. */
  preloadOnly(): QuerySpec<TEntity, TRow, TCardinality, TTables, TRels>;
  /** Load lazily on mount. */
  lazy(): QuerySpec<TEntity, TRow, TCardinality, TTables, TRels>;
  /** Load eagerly (default). */
  eager(): QuerySpec<TEntity, TRow, TCardinality, TTables, TRels>;
  /** Retain warm parked subscription for `ms` milliseconds after unmount. */
  retain(ms: number): QuerySpec<TEntity, TRow, TCardinality, TTables, TRels>;
  /** Describe a typed field target for indirect action invalidation hints. */
  field<TCol extends keyof RowOfSource<TTables[TEntity & keyof TTables]> & string>(
    column: TCol,
  ): FieldTargetDescriptor<TEntity, TCol>;
  /** Compile this lazy spec to UIVM `ViewDef` / `DerivedViewDef` + params + SSR dehydrator. */
  compile(): CompiledQuerySpec<TRow>;
  /** Return the primary executable `ViewDef` or `DerivedViewDef`. */
  toViewDef(): ViewDef<any, TRow> | DerivedViewDef<any, TRow, any, any>;
  /** Return all server-registrable `ViewDef`s (`[rootView, ...auxViews]`). */
  toViewDefs(): readonly ViewDef<any, any>[];
}

export type QuerySpec<
  TEntity extends string = string,
  TRow extends object = Record<string, any>,
  TCardinality extends QueryCardinality = QueryCardinality,
  TTables extends Record<string, AnyTableSource> = Record<string, AnyTableSource>,
  TRels extends RelationsMap = RelationsMap,
> = QuerySpecBase<TEntity, TRow, TCardinality, TTables, TRels> &
  TraversalMethods<TEntity, TTables, TRels>;

export type AnyQuerySpec = QuerySpecBase<any, any, any, any, any>;

export function isQuerySpec(value: unknown): value is AnyQuerySpec {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { [QUERY_SPEC_BRAND]?: unknown })[QUERY_SPEC_BRAND] === true
  );
}

type ByOneRelationMethods<
  TEntity extends string,
  TTables extends Record<string, AnyTableSource>,
  TRels extends RelationsMap,
> = {
  readonly [RelName in keyof EntityRelations<TRels, TEntity> as EntityRelations<
    TRels,
    TEntity
  >[RelName] extends OneRelationDef<any, any, any, any>
    ? `by${Capitalize<RelName & string>}`
    : never]: EntityRelations<TRels, TEntity>[RelName] extends OneRelationDef<
    any,
    infer TLocal,
    any,
    any
  >
    ? TLocal extends keyof RowOfSource<TTables[TEntity & keyof TTables]>
      ? (
          value: NonNullable<RowOfSource<TTables[TEntity & keyof TTables]>[TLocal]>,
        ) => QuerySpec<
          TEntity,
          RowOfSource<TTables[TEntity & keyof TTables]>,
          "many",
          TTables,
          TRels
        >
      : (
          value: string,
        ) => QuerySpec<
          TEntity,
          RowOfSource<TTables[TEntity & keyof TTables]>,
          "many",
          TTables,
          TRels
        >
    : never;
};

export type EntityQueryRoot<
  TEntity extends keyof TTables & string,
  TTables extends Record<string, AnyTableSource>,
  TRels extends RelationsMap,
> = {
  all(): QuerySpec<TEntity, RowOfSource<TTables[TEntity]>, "many", TTables, TRels>;
  byId(
    id: string,
  ): QuerySpec<TEntity, RowOfSource<TTables[TEntity]>, "one", TTables, TRels>;
  where(
    filter: Partial<RowOfSource<TTables[TEntity]>>,
  ): QuerySpec<TEntity, RowOfSource<TTables[TEntity]>, "many", TTables, TRels>;
  as<TProj extends ProjectionDef<TEntity, any, any, any, any>>(
    projection: TProj,
  ): QuerySpec<TEntity, ProjectionRow<TProj>, "many", TTables, TRels>;
  as<TFrag extends FragmentDef<RowOfSource<TTables[TEntity]>, any>>(
    fragment: TFrag,
  ): QuerySpec<TEntity, FragmentRow<TFrag>, "many", TTables, TRels>;
  orderBy(
    column: keyof RowOfSource<TTables[TEntity]> & string,
    direction?: SortDirection,
  ): QuerySpec<TEntity, RowOfSource<TTables[TEntity]>, "many", TTables, TRels>;
  limit(n: number): QuerySpec<TEntity, RowOfSource<TTables[TEntity]>, "many", TTables, TRels>;
  groupBy<TCol extends keyof RowOfSource<TTables[TEntity]> & string>(
    column: TCol,
  ): GroupedQuerySpec<TEntity, RowOfSource<TTables[TEntity]>, TCol, TTables, TRels>;
} & ByOneRelationMethods<TEntity, TTables, TRels>;

export type SchemaQueryNamespace<
  TTables extends Record<string, AnyTableSource>,
  TRels extends RelationsMap,
> = {
  readonly [K in keyof TTables & string]: EntityQueryRoot<K, TTables, TRels>;
};

// ---------------------------------------------------------------------------
// Schema-derived CRUD actions (`createSchemaActions` / `client.a`)
// ---------------------------------------------------------------------------

export interface EntityCrudActions<Row extends object, InputRow extends object = Row> {
  readonly table: Table<Row, any, InputRow>;
  create(input: Partial<Row> | Partial<InputRow>): TxResult;
  patch(id: string, changes: Partial<Row>): TxResult;
  patch(input: { readonly id: string; readonly changes: Partial<Row> }): TxResult;
  update(id: string, rowOrFn: Row | ((prev: Readonly<Row>) => Row)): TxResult;
  update(
    input:
      | { readonly id: string; readonly row: Row }
      | { readonly id: string; readonly fn: (prev: Readonly<Row>) => Row },
  ): TxResult;
  delete(id: string): TxResult;
  delete(input: { readonly id: string }): TxResult;
}

export interface SingletonActions<State extends object> {
  readonly table: LocalSingleton<State>;
  set(partial: Partial<State>): TxResult;
  replace(next: State): TxResult;
  update(fn: (prev: Readonly<State>) => State): TxResult;
}

export type SchemaActionEntry<T> = T extends NativeSource
  ? never
  : T extends ViewDef<any, any> | DerivedViewDef<any, any, any, any>
    ? never
    : T extends LocalSingleton<infer State>
      ? SingletonActions<State>
      : T extends Table<infer Row, any, infer InputRow>
        ? EntityCrudActions<Row, InputRow>
        : never;

export type SchemaActions<TTables extends Record<string, AnyTableSource>> = {
  readonly [K in keyof TTables as SchemaActionEntry<TTables[K]> extends never
    ? never
    : K]: SchemaActionEntry<TTables[K]>;
};

function rejectedTxResult(error: unknown): TxResult {
  const settled = Promise.reject(error);
  settled.catch(() => {});
  return {
    tx: undefined,
    settled: settled as Promise<void>,
    when: () => settled,
    then: (onfulfilled, onrejected) => settled.then(onfulfilled, onrejected),
    catch: (onrejected) => settled.catch(onrejected),
  };
}

function validatePatchRules<Row extends object>(
  tbl: Table<Row, any, any>,
  key: string,
  changes: Partial<Row>,
): IvmValidationError | undefined {
  const meta = getTableMeta(tbl);
  if (!meta.rules) return undefined;
  const issues: Array<{ readonly path: string; readonly message: string }> = [];
  const rec = changes as Record<string, unknown>;
  for (const [fieldName, rule] of Object.entries(meta.rules)) {
    if (!rule || !(fieldName in rec)) continue;
    let res: true | void | string;
    try {
      res = (rule as (v: unknown, r: Readonly<Row>) => true | void | string)(
        rec[fieldName],
        rec as Readonly<Row>,
      );
    } catch (error) {
      res = error instanceof Error ? error.message : String(error);
    }
    if (typeof res === "string" && res.trim().length > 0) {
      issues.push({ path: fieldName, message: res });
    }
  }
  if (issues.length === 0) return undefined;
  return new IvmValidationError({
    message: issues.map((i) => i.message).join("; "),
    table: meta.name,
    key,
    issues,
  });
}

export function createSchemaActions<TTables extends Record<string, AnyTableSource>>(
  db: Pick<DbSchema<TTables>, "tables">,
  client: IvmClient,
): SchemaActions<TTables> {
  const out: Record<string, unknown> = {};

  for (const [alias, source] of Object.entries(db.tables)) {
    if (isNativeSource(source) || isComposableViewSource(source)) {
      // Native TanStack DB collections & read-only projections/views are excluded from client.a
      continue;
    }
    if (isLocalSingleton(source)) {
      const singleton = source;
      const actions: SingletonActions<any> = {
        table: singleton,
        set: (partial) => client.singleton(singleton).set(partial),
        replace: (next) => client.singleton(singleton).replace(next),
        update: (fn) => client.singleton(singleton).update(fn),
      };
      out[alias] = actions;
      continue;
    }

    const tbl = source as Table<any, any, any>;
    const meta = getTableMeta(tbl);
    const crud: EntityCrudActions<any, any> = {
      table: tbl,
      create(input) {
        const prepared = applyTableDefaults(tbl, (input ?? {}) as Record<string, unknown>);
        const validation = validateTableRow(tbl, prepared);
        if (!validation.ok) {
          const key = String(prepared[meta.keyColumn] ?? "");
          return rejectedTxResult(
            new IvmValidationError({
              message: validation.message,
              table: meta.name,
              key,
              issues: validation.issues,
            }),
          );
        }
        return client.tx.insert(tbl, prepared);
      },
      patch(idOrInput: any, maybeChanges?: any) {
        const id = typeof idOrInput === "string" ? idOrInput : String(idOrInput?.id ?? "");
        const changes =
          typeof idOrInput === "string" ? (maybeChanges ?? {}) : (idOrInput?.changes ?? {});
        const ruleErr = validatePatchRules(tbl, id, changes);
        if (ruleErr) return rejectedTxResult(ruleErr);
        return client.tx.patch(tbl, id, changes);
      },
      update(idOrInput: any, maybeRowOrFn?: any) {
        let id: string;
        let rowOrFn: any;
        if (typeof idOrInput === "string") {
          id = idOrInput;
          rowOrFn = maybeRowOrFn;
        } else {
          id = String(idOrInput?.id ?? "");
          rowOrFn = "fn" in (idOrInput ?? {}) ? idOrInput.fn : idOrInput?.row;
        }
        if (typeof rowOrFn === "function") {
          let validationErr: IvmValidationError | undefined;
          const res = client.tx.update(tbl, id, (prev: any) => {
            const next = rowOrFn(prev);
            const v = validateTableRow(tbl, next);
            if (!v.ok) {
              validationErr = new IvmValidationError({
                message: v.message,
                table: meta.name,
                key: id,
                issues: v.issues,
              });
              throw validationErr;
            }
            return v.value;
          });
          return validationErr ? rejectedTxResult(validationErr) : res;
        }
        const validation = validateTableRow(tbl, rowOrFn);
        if (!validation.ok) {
          return rejectedTxResult(
            new IvmValidationError({
              message: validation.message,
              table: meta.name,
              key: id,
              issues: validation.issues,
            }),
          );
        }
        return client.tx.update(tbl, id, () => validation.value);
      },
      delete(idOrInput: any) {
        const id = typeof idOrInput === "string" ? idOrInput : String(idOrInput?.id ?? "");
        return client.tx.delete(tbl, id);
      },
    };
    out[alias] = crud;
  }

  return out as SchemaActions<TTables>;
}

// ---------------------------------------------------------------------------
// Internal query spec runtime & compiler
// ---------------------------------------------------------------------------

interface SchemaContext {
  readonly tables: Record<string, AnyTableSource>;
  readonly relations: RelationsMap;
  readonly schemaRevision: string;
}

const DEFAULT_META: QuerySpecMeta = {
  availability: "optional",
  scheduling: "eager",
  freshness: "live",
};

function validateMeta(meta: QuerySpecMeta): void {
  if (meta.scheduling === "preloadOnly" && meta.availability === "required") {
    throw new Error(
      "Contradictory query modifiers: .preloadOnly() cannot be combined with .required().",
    );
  }
  if (meta.retainMs !== undefined) {
    if (!Number.isFinite(meta.retainMs) || meta.retainMs < 0) {
      throw new RangeError(
        `retain(ms) requires a finite non-negative number (received ${String(meta.retainMs)}).`,
      );
    }
  }
}

function computePlanKey(ctx: SchemaContext, ast: QuerySpecAst): string {
  const sourceIds: string[] = [ast.sourceId];
  if (ast.traversal) {
    const fromTbl = ctx.tables[ast.traversal.fromEntity];
    if (fromTbl) sourceIds.push(getSourceId(fromTbl, ast.traversal.fromEntity));
  }
  if (ast.projection) {
    const shape = ast.projection.shape as Record<string, unknown>;
    for (const [field, val] of Object.entries(shape)) {
      if (isRelCountField(val)) {
        const rel = ctx.relations[ast.entity]?.[val.relation];
        if (rel && ctx.tables[rel.target]) {
          sourceIds.push(getSourceId(ctx.tables[rel.target]!, rel.target));
        }
      } else if (isNestedRelationProjection(val)) {
        const rel = ctx.relations[ast.entity]?.[field];
        if (rel && ctx.tables[rel.target]) {
          sourceIds.push(getSourceId(ctx.tables[rel.target]!, rel.target));
        }
      }
    }
  }
  sourceIds.sort();

  const whereSlots = Object.keys(ast.where)
    .sort()
    .map((k) => {
      const v = ast.where[k];
      return [k, v === null ? "null" : typeof v];
    });
  const traversalSlots = ast.traversal
    ? {
        fromEntity: ast.traversal.fromEntity,
        relation: ast.traversal.relation,
        fromWhereSlots: Object.keys(ast.traversal.fromWhere)
          .sort()
          .map((k) => [k, ast.traversal!.fromWhere[k] === null ? "null" : typeof ast.traversal!.fromWhere[k]]),
      }
    : null;

  const descriptor = {
    rev: ctx.schemaRevision,
    entity: ast.entity,
    sources: [...new Set(sourceIds)],
    cardinality: ast.cardinality,
    whereSlots,
    traversal: traversalSlots,
    projection: ast.projection ? serializeProjectionForKey(ast.projection) : null,
    fragmentKeys: ast.fragment ? Object.keys(ast.fragment.spec as Record<string, unknown>).sort() : null,
    orderBy: ast.orderBy,
    limit: ast.limit ?? null,
    groupBy: ast.groupBy ?? null,
    aggregate: ast.aggregate ?? null,
  };
  return `q_${ast.entity}_${fnv1aHex(stableCanonical(descriptor))}`;
}

function computeSubscriptionKey(
  planKey: string,
  ast: QuerySpecAst,
  scope = "public",
): string {
  const payload = {
    planKey,
    where: ast.where,
    fromWhere: ast.traversal?.fromWhere ?? null,
    pagination: ast.meta.pagination ?? null,
    window: ast.meta.window ?? null,
    scope,
  };
  return `${planKey}:${fnv1aHex(stableCanonical(payload))}`;
}

function makeParamDefForValue(val: unknown): ParamFieldDef<any> {
  if (typeof val === "number") return param.number(val);
  if (typeof val === "boolean") return param.boolean(val);
  return param.string(String(val));
}

function buildProjectionSelect(
  ctx: SchemaContext,
  proj: ProjectionDef<any, any, any, any, any>,
  q: InitialQueryBuilder,
  rowRef: any,
  boundTables: Record<string, any>,
  joinedOneAliases: ReadonlyMap<string, string>,
  extraCols: ReadonlyMap<string, string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const shape = proj.shape as Record<string, unknown>;
  const entityRels = ctx.relations[proj.entity] ?? {};

  for (const [field, spec] of Object.entries(shape)) {
    if (spec === true) {
      out[field] = rowRef[field];
    } else if (isRelCountField(spec)) {
      // Computed in DerivedViewDef from childCountView; ensure join key is present below
      continue;
    } else if (isNestedRelationProjection(spec)) {
      const rel = entityRels[field];
      if (!rel) {
        throw new Error(
          `Projection on "${proj.entity}": nested field "${field}" does not match any declared relation.`,
        );
      }
      if (rel.kind === "many") {
        const childTable = ctx.tables[rel.target]!;
        const childMeta = getSourceMeta(childTable, rel.target);
        const childCollection = boundTables[rel.target] ?? boundTables[childMeta.name];
        if (!childCollection) {
          throw new Error(
            `Projection on "${proj.entity}": missing bound collection for target "${rel.target}".`,
          );
        }
        const childAlias = `__inc_${field}`;
        let childQuery: any = q
          .from({ [childAlias]: childCollection })
          .where((refs: Record<string, any>) =>
            eq(refs[childAlias][rel.foreign], rowRef[rel.local]),
          )
          .select((refs: Record<string, any>) =>
            buildProjectionSelect(
              ctx,
              spec.as,
              q,
              refs[childAlias],
              boundTables,
              new Map(),
              new Map(),
            ),
          );
        for (const [col, dir] of spec.orderBy ?? []) {
          childQuery = childQuery.orderBy(
            (refs: Record<string, any>) => refs[childAlias][col],
            dir ?? "asc",
          );
        }
        if (spec.limit !== undefined) {
          childQuery = childQuery.limit(spec.limit);
        }
        out[field] = include(childQuery);
      } else {
        const joinAlias = joinedOneAliases.get(field);
        if (joinAlias) {
          // Select scalar fields from the left-joined to-one alias under an internal prefix,
          // then assemble null-safe nested object in DerivedViewDef if needed
          const childShape = spec.as.shape as Record<string, unknown>;
          const nestedObj: Record<string, unknown> = {};
          for (const [childField, childVal] of Object.entries(childShape)) {
            if (childVal === true) {
              nestedObj[childField] = boundTables.__refs?.[joinAlias]?.[childField];
            }
          }
          out[field] = nestedObj;
        }
      }
    }
  }

  for (const [aliasKey, colName] of extraCols) {
    if (!(aliasKey in out)) {
      out[aliasKey] = rowRef[colName];
    }
  }

  return out;
}

function collectProjectionTables(
  ctx: SchemaContext,
  proj: ProjectionDef<any, any, any, any, any>,
  out: Record<string, AnyTableSource>,
): void {
  out[proj.entity] = proj.table;
  const shape = proj.shape as Record<string, unknown>;
  const entityRels = ctx.relations[proj.entity] ?? {};
  for (const [field, spec] of Object.entries(shape)) {
    if (isNestedRelationProjection(spec)) {
      const rel = entityRels[field];
      if (!rel) continue;
      const targetTable = ctx.tables[rel.target];
      if (targetTable) out[rel.target] = targetTable;
      collectProjectionTables(ctx, spec.as, out);
    }
  }
}

interface RelCountLoweringEntry {
  readonly outputField: string;
  readonly relation: string;
  readonly localColumn: string;
  readonly foreignColumn: string;
  readonly localSelectKey: string;
  readonly withAlias: string;
  readonly countView: ViewDef<any, { readonly key: unknown; readonly total: number }>;
}

const SPEC_CTX_MAP = new WeakMap<AnyQuerySpec, SchemaContext>();
const SPEC_COMPILED_CACHE = new WeakMap<AnyQuerySpec, CompiledQuerySpec<any>>();

/**
 * Compiles a lazy `QuerySpec` into executable UIVM `ViewDef` + optional `DerivedViewDef`
 * (for `relCount(...)` projections), normalized `Params`, and a confirmed SSR dehydrator.
 */
export function compileQuerySpec<TSpec extends AnyQuerySpec>(
  spec: TSpec,
): CompiledQuerySpec<TSpec extends QuerySpecBase<any, infer R, any, any, any> ? R : any> {
  const cached = SPEC_COMPILED_CACHE.get(spec);
  if (cached) return cached;

  const ctx = SPEC_CTX_MAP.get(spec);
  if (!ctx) {
    throw new Error("compileQuerySpec: invalid or foreign QuerySpec.");
  }

  const ast = spec.ast;
  const planKey = spec.planKey;
  const subscriptionKey = spec.subscriptionKey;
  const rootTable = ctx.tables[ast.entity];
  if (!rootTable) {
    throw new Error(`compileQuerySpec: unknown entity "${ast.entity}".`);
  }
  const rootMeta = getSourceMeta(rootTable, ast.entity);
  const rootAlias = ast.entity;

  // 1. Collect `$params` slots (prefixed with `p_` to never collide with `__uivm_route.id`)
  const paramDefs: Record<string, ParamFieldDef<any>> = {};
  const mountParams: Record<string, unknown> = {};
  const canonicalParams: Record<string, readonly unknown[]> = {};
  const rootParamCols: Array<{ readonly col: string; readonly paramName: string }> = [];
  const rootNullCols: string[] = [];

  for (const col of Object.keys(ast.where).sort()) {
    const val = ast.where[col];
    if (val === undefined) continue;
    if (val === null) {
      rootNullCols.push(col);
      continue;
    }
    const paramName = `p_${col}`;
    paramDefs[paramName] = makeParamDefForValue(val);
    mountParams[paramName] = val;
    canonicalParams[`__uivm_route.${paramName}`] = [val];
    rootParamCols.push({ col, paramName });
  }

  const traversalParamCols: Array<{ readonly col: string; readonly paramName: string }> = [];
  const traversalNullCols: string[] = [];
  if (ast.traversal) {
    for (const col of Object.keys(ast.traversal.fromWhere).sort()) {
      const val = ast.traversal.fromWhere[col];
      if (val === undefined) continue;
      if (val === null) {
        traversalNullCols.push(col);
        continue;
      }
      const paramName = `p_from_${col}`;
      paramDefs[paramName] = makeParamDefForValue(val);
      mountParams[paramName] = val;
      canonicalParams[`__uivm_route.${paramName}`] = [val];
      traversalParamCols.push({ col, paramName });
    }
  }

  const hasParams = Object.keys(paramDefs).length > 0;

  // 2. Collect tables required by the root view
  const viewTables: Record<string, AnyTableSource> = {
    [rootAlias]: rootTable,
  };
  let fromAlias: string | undefined;
  if (ast.traversal) {
    fromAlias = `__from_${ast.traversal.fromEntity}`;
    const fromTable = ctx.tables[ast.traversal.fromEntity];
    if (!fromTable) {
      throw new Error(`compileQuerySpec: unknown traversal source "${ast.traversal.fromEntity}".`);
    }
    viewTables[fromAlias] = fromTable;
  }
  if (ast.fragment) {
    for (const [k, tbl] of Object.entries(ast.fragment.tables)) {
      if (!(k in viewTables)) viewTables[k] = tbl;
    }
  }

  // 3. Detect `relCount(...)` fields and nested `one` joins in projection
  const relCounts: RelCountLoweringEntry[] = [];
  const joinedOneFields: Array<{
    readonly field: string;
    readonly alias: string;
    readonly target: string;
    readonly local: string;
    readonly foreign: string;
    readonly projection: ProjectionDef<any, any, any, any, any>;
  }> = [];
  const extraRootCols = new Map<string, string>();

  if (ast.projection) {
    collectProjectionTables(ctx, ast.projection, viewTables);
    const shape = ast.projection.shape as Record<string, unknown>;
    const entityRels = ctx.relations[ast.entity] ?? {};
    for (const [field, fieldSpec] of Object.entries(shape)) {
      if (isRelCountField(fieldSpec)) {
        const rel = entityRels[fieldSpec.relation];
        if (!rel) {
          throw new Error(
            `Projection on "${ast.entity}": relCount("${fieldSpec.relation}") references an undeclared relation.`,
          );
        }
        const childTable = ctx.tables[rel.target];
        if (!childTable) {
          throw new Error(
            `Projection on "${ast.entity}": relCount("${fieldSpec.relation}") target "${rel.target}" is not in schema.`,
          );
        }
        const childMeta = getSourceMeta(childTable, rel.target);
        const childAlias = `__rc_${rel.target}`;
        const countViewName = `${planKey}__relcount_${fieldSpec.relation}`;
        const countView = defineView({
          name: countViewName,
          tables: { [childAlias]: childTable },
          query: (q: InitialQueryBuilder, t: any) =>
            q
              .from({ [childAlias]: t[childAlias] })
              .groupBy((refs: any) => refs[childAlias][rel.foreign])
              .select((refs: any) => ({
                key: refs[childAlias][rel.foreign],
                total: count(refs[childAlias][childMeta.keyColumn]),
              })),
        }) as ViewDef<any, { readonly key: unknown; readonly total: number }>;

        // Strict planner invariant: server-backed relCount MUST push down remotely!
        if (childMeta.kind === "server" && ast.projection.strict && !countView.plan.serverAggregate) {
          throw new Error(
            `Strict projection on "${ast.entity}.${field}" using relCount("${fieldSpec.relation}") ` +
              `could not be lowered to a remote server aggregate cut.`,
          );
        }

        const localAlreadySelected = shape[rel.local] === true;
        const localSelectKey = localAlreadySelected
          ? rel.local
          : `__ivm_relkey_${fieldSpec.relation}`;
        if (!localAlreadySelected) {
          extraRootCols.set(localSelectKey, rel.local);
        }
        relCounts.push({
          outputField: field,
          relation: fieldSpec.relation,
          localColumn: rel.local,
          foreignColumn: rel.foreign,
          localSelectKey,
          withAlias: `__rel_${field}`,
          countView,
        });
      } else if (isNestedRelationProjection(fieldSpec)) {
        const rel = entityRels[field];
        if (rel && rel.kind === "one") {
          const jAlias = `__one_${field}`;
          joinedOneFields.push({
            field,
            alias: jAlias,
            target: rel.target,
            local: rel.local,
            foreign: rel.foreign,
            projection: fieldSpec.as,
          });
          viewTables[jAlias] = ctx.tables[rel.target]!;
        }
      }
    }
  }

  // 4. Build root ViewDef
  const traversalRootsFrom = Boolean(ast.traversal && fromAlias && traversalParamCols.length > 0);
  const buildRootQuery = (q: InitialQueryBuilder, t: any, p: any) => {
    let builder: any;
    if (traversalRootsFrom && ast.traversal && fromAlias) {
      const fAlias = fromAlias;
      const trav = ast.traversal;
      builder = q
        .from({ [fAlias]: t[fAlias] })
        .innerJoin({ [rootAlias]: t[rootAlias] }, (refs: any) =>
          eq(refs[rootAlias][trav.foreign], refs[fAlias][trav.local]),
        );
    } else {
      builder = q.from({ [rootAlias]: t[rootAlias] });
      if (ast.traversal && fromAlias) {
        const fAlias = fromAlias;
        const trav = ast.traversal;
        builder = builder.innerJoin({ [fAlias]: t[fAlias] }, (refs: any) =>
          eq(refs[rootAlias][trav.foreign], refs[fAlias][trav.local]),
        );
      }
    }

    for (const j of joinedOneFields) {
      builder = builder.leftJoin({ [j.alias]: t[j.alias] }, (refs: any) =>
        eq(refs[rootAlias][j.local], refs[j.alias][j.foreign]),
      );
    }

    // Collect WHERE predicates (put `from`-table param predicates first so `$params` join stays in scope)
    const predicates: Array<(refs: any) => any> = [];
    if (traversalRootsFrom && fromAlias) {
      const fAlias = fromAlias;
      for (const { col, paramName } of traversalParamCols) {
        predicates.push((refs: any) => eq(refs[fAlias][col], p[paramName]));
      }
      for (const col of traversalNullCols) {
        predicates.push((refs: any) => isNull(refs[fAlias][col]));
      }
    }
    for (const { col, paramName } of rootParamCols) {
      predicates.push((refs: any) => eq(refs[rootAlias][col], p[paramName]));
    }
    for (const col of rootNullCols) {
      predicates.push((refs: any) => isNull(refs[rootAlias][col]));
    }
    if (!traversalRootsFrom && fromAlias) {
      const fAlias = fromAlias;
      for (const { col, paramName } of traversalParamCols) {
        predicates.push((refs: any) => eq(refs[fAlias][col], p[paramName]));
      }
      for (const col of traversalNullCols) {
        predicates.push((refs: any) => isNull(refs[fAlias][col]));
      }
    }

    if (predicates.length === 1) {
      const pred = predicates[0]!;
      builder = builder.where((refs: any) => pred(refs));
    } else if (predicates.length > 1) {
      builder = builder.where((refs: any) => {
        const exprs = predicates.map((fn) => fn(refs));
        return (and as (...args: any[]) => any)(...exprs);
      });
    }

    // Grouped aggregate query (`groupBy(col).count()`)
    if (ast.groupBy && ast.groupBy.length > 0 && ast.aggregate === "count") {
      const groupCols = ast.groupBy;
      const keyCol = rootMeta.keyColumn;
      builder =
        groupCols.length === 1
          ? builder.groupBy((refs: any) => refs[rootAlias][groupCols[0]!])
          : builder.groupBy((refs: any) => groupCols.map((c) => refs[rootAlias][c]));
      builder = builder.select((refs: any) => {
        const sel: Record<string, unknown> = {};
        for (const c of groupCols) sel[c] = refs[rootAlias][c];
        sel.count = count(refs[rootAlias][keyCol]);
        return sel;
      });
      for (const [col, dir] of ast.orderBy) {
        builder = builder.orderBy((refs: any) => refs[rootAlias][col], dir);
      }
      if (ast.limit !== undefined) {
        builder = builder.limit(ast.limit);
      }
      return builder;
    }

    // Projection / Fragment / Raw selection
    if (ast.projection) {
      const proj = ast.projection;
      const oneAliasMap = new Map<string, string>();
      for (const j of joinedOneFields) oneAliasMap.set(j.field, j.alias);
      builder = builder.select((refs: any) => {
        const augmentedTables = { ...t, __refs: refs };
        const sel = buildProjectionSelect(
          ctx,
          proj,
          q,
          refs[rootAlias],
          augmentedTables,
          oneAliasMap,
          extraRootCols,
        );
        // Flatten left-joined to-one fields into __ivm_one_<field>_<col> to avoid undefined nested proxies
        for (const j of joinedOneFields) {
          delete sel[j.field];
          const childShape = j.projection.shape as Record<string, unknown>;
          for (const [cf, cv] of Object.entries(childShape)) {
            if (cv === true) {
              sel[`__ivm_one_${j.field}__${cf}`] = refs[j.alias]?.[cf];
            }
          }
        }
        return sel;
      });
    } else if (ast.fragment) {
      const frag = ast.fragment;
      builder = builder.select((refs: any) => frag.select(q, refs[rootAlias], t));
    } else if (ast.traversal || hasParams) {
      builder = builder.select((refs: any) => refs[rootAlias]);
    }

    for (const [col, dir] of ast.orderBy) {
      builder = builder.orderBy((refs: any) => refs[rootAlias][col], dir);
    }

    if (ast.limit !== undefined) {
      builder = builder.limit(ast.limit);
    }

    return builder;
  };

  const rootView: ViewDef<any, any> = hasParams
    ? buildParameterizedView(planKey, {
        from: viewTables,
        params: paramDefs,
        query: buildRootQuery,
      })
    : defineView({
        name: planKey,
        tables: viewTables,
        query: (q, t) => buildRootQuery(q, t, {}),
      });

  if (
    ast.groupBy &&
    ast.groupBy.length > 0 &&
    ast.aggregate === "count" &&
    rootMeta.kind === "server" &&
    !rootView.plan.serverAggregate
  ) {
    throw new Error(
      `Grouped count query on "${ast.entity}" could not be lowered to a remote server aggregate.`,
    );
  }

  // 5. Build DerivedViewDef when `relCount(...)` or left-joined `one` projections are present
  const auxViews = relCounts.map((rc) => rc.countView);
  let primaryView: ViewDef<any, any> | DerivedViewDef<any, any, any, any> = rootView;

  if (relCounts.length > 0 || joinedOneFields.length > 0) {
    const withMap: Record<string, ViewDef<any, any>> = {};
    for (const rc of relCounts) {
      withMap[rc.withAlias] = rc.countView;
    }
    const declaredKeys = ast.projection!.keys;
    const countMapCache = new WeakMap<readonly any[], Map<string, number>>();
    const getCountMap = (rows: readonly any[]): Map<string, number> => {
      let map = countMapCache.get(rows);
      if (!map) {
        map = new Map<string, number>();
        for (const r of rows) {
          if (r && r.key !== undefined && r.key !== null) {
            map.set(String(r.key), Number(r.total ?? 0));
          }
        }
        countMapCache.set(rows, map);
      }
      return map;
    };

    primaryView = defineDerivedView({
      name: `${planKey}__projected`,
      from: rootView,
      ...(Object.keys(withMap).length > 0 ? { with: withMap } : {}),
      map: (row: Record<string, unknown>, derivedCtx: Record<string, readonly any[]>) => {
        const out: Record<string, unknown> = {};
        const relCountByField = new Map<string, RelCountLoweringEntry>();
        for (const rc of relCounts) relCountByField.set(rc.outputField, rc);
        const oneByField = new Map<string, (typeof joinedOneFields)[number]>();
        for (const j of joinedOneFields) oneByField.set(j.field, j);

        for (const key of declaredKeys) {
          const rc = relCountByField.get(key);
          if (rc) {
            const parentKeyVal = row[rc.localSelectKey];
            const counts = derivedCtx[rc.withAlias] ?? [];
            const map = getCountMap(counts);
            out[key] =
              parentKeyVal !== undefined && parentKeyVal !== null
                ? (map.get(String(parentKeyVal)) ?? 0)
                : 0;
            continue;
          }
          const oneJoin = oneByField.get(key);
          if (oneJoin) {
            const childObj: Record<string, unknown> = {};
            let anyDefined = false;
            for (const cf of oneJoin.projection.keys) {
              const v = row[`__ivm_one_${oneJoin.field}__${cf}`];
              if (v !== undefined) anyDefined = true;
              childObj[cf] = v;
            }
            out[key] = anyDefined ? childObj : null;
            continue;
          }
          out[key] = row[key];
        }
        return out;
      },
    });
  }

  const allViews: readonly ViewDef<any, any>[] = [rootView, ...auxViews];

  const compiled: CompiledQuerySpec<any> = {
    spec,
    planKey,
    subscriptionKey,
    view: primaryView,
    rootView,
    auxViews,
    views: allViews,
    params: canonicalParams,
    mountParams,
    dehydrate(server: IvmServer, options?: { readonly session?: unknown }): ConfirmedSnapshot {
      const mergedTables: Record<string, ReadonlyArray<Record<string, unknown>>> = {};
      let maxWm = 0n;
      const rootSnap = dehydrateCut(server, rootView, canonicalParams, options);
      maxWm = BigInt(rootSnap.watermark);
      for (const [k, rows] of Object.entries(rootSnap.tables)) {
        mergedTables[k] = rows;
      }
      for (const aux of auxViews) {
        const auxSnap = dehydrateCut(server, aux, canonicalParams, options);
        const wm = BigInt(auxSnap.watermark);
        if (wm > maxWm) maxWm = wm;
        for (const [k, rows] of Object.entries(auxSnap.tables)) {
          mergedTables[k] = rows;
        }
      }
      return {
        watermark: maxWm.toString(),
        tables: mergedTables,
      };
    },
  };

  SPEC_COMPILED_CACHE.set(spec, compiled);
  return compiled;
}

// ---------------------------------------------------------------------------
// Static-freshness wrapper (snapshots & releases remote cut once loaded)
// ---------------------------------------------------------------------------

function wrapStaticMountedView<Row>(inner: MountedView<Row>): MountedView<Row> {
  let snapshotted = false;
  let disposed = false;
  let snapKeys: string[] = [];
  const snapEntries = new Map<string, Entry<Row, unknown>>();
  let snapWatermark = inner.watermark;

  const listeners = new Set<(deltas: readonly Delta<Row, unknown>[]) => void>();
  const oneListeners = new Set<(entry: Entry<Row, unknown> | undefined) => void>();
  const countListeners = new Set<(count: number) => void>();
  const loadingListeners = new Set<(loading: boolean) => void>();

  const captureAndRelease = () => {
    if (snapshotted || disposed) return;
    snapshotted = true;
    snapWatermark = inner.watermark;
    snapKeys = [...inner.rows.keys()];
    snapEntries.clear();
    for (const k of snapKeys) {
      const e = inner.rows.get(k);
      if (e) snapEntries.set(k, e);
    }
    unsubRows();
    unsubLoading();
    inner.dispose();
    for (const l of [...loadingListeners]) l(false);
    for (const l of [...countListeners]) l(snapEntries.size);
    const first = snapKeys.length > 0 ? snapEntries.get(snapKeys[0]!) : undefined;
    for (const l of [...oneListeners]) l(first);
  };

  const unsubRows = inner.rows.subscribe((deltas) => {
    if (snapshotted || disposed) return;
    for (const l of [...listeners]) l(deltas);
    for (const l of [...countListeners]) l(inner.count.get());
    for (const l of [...oneListeners]) l(inner.one.get());
  });

  const unsubLoading = inner.loading.subscribe((isLoading) => {
    if (snapshotted || disposed) return;
    if (!isLoading) {
      captureAndRelease();
    } else {
      for (const l of [...loadingListeners]) l(isLoading);
    }
  });

  if (!inner.loading.get()) {
    captureAndRelease();
  }

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (!snapshotted) {
      unsubRows();
      unsubLoading();
      inner.dispose();
    }
    listeners.clear();
    oneListeners.clear();
    countListeners.clear();
    loadingListeners.clear();
    snapEntries.clear();
    snapKeys = [];
  };

  const rows: LiveStream<Row> & {
    values(): readonly Row[];
    value(key: string): Row | undefined;
    dispose(): void;
  } = {
    keys: () => {
      trackLiveStream(rows);
      if (disposed) return [];
      return snapshotted ? [...snapKeys] : inner.rows.keys();
    },
    get: (key: string) => {
      trackLiveStream(rows);
      if (disposed) return undefined;
      return snapshotted ? snapEntries.get(key) : inner.rows.get(key);
    },
    entries: () => {
      trackLiveStream(rows);
      if (disposed) return new Map();
      if (!snapshotted) return inner.rows.entries();
      const out = new Map<string, Entry<Row, unknown>>();
      for (const k of snapKeys) {
        const e = snapEntries.get(k);
        if (e) out.set(k, e);
      }
      return out;
    },
    values: () => {
      trackLiveStream(rows);
      if (disposed) return [];
      if (!snapshotted) return inner.rows.values();
      const out: Row[] = [];
      for (const k of snapKeys) {
        const e = snapEntries.get(k);
        if (e && AsyncResult.isSuccess(e)) out.push(e.value);
      }
      return out;
    },
    value: (key: string) => {
      trackLiveStream(rows);
      if (disposed) return undefined;
      if (!snapshotted) return inner.rows.value(key);
      const e = snapEntries.get(key);
      return e && AsyncResult.isSuccess(e) ? e.value : undefined;
    },
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    dispose,
  };

  const one = createLiveValue<Entry<Row, unknown> | undefined>(
    () => {
      if (disposed) return undefined;
      if (!snapshotted) return inner.one.get();
      return snapKeys.length > 0 ? snapEntries.get(snapKeys[0]!) : undefined;
    },
    (l) => {
      oneListeners.add(l);
      return () => oneListeners.delete(l);
    },
  );

  const count = createLiveValue<number>(
    () => (disposed ? 0 : snapshotted ? snapEntries.size : inner.count.get()),
    (l) => {
      countListeners.add(l);
      return () => countListeners.delete(l);
    },
  );

  const loading = createLiveValue<boolean>(
    () => (disposed || snapshotted ? false : inner.loading.get()),
    (l) => {
      loadingListeners.add(l);
      return () => loadingListeners.delete(l);
    },
  );

  return {
    cutId: `static:${inner.cutId}`,
    view: inner.view,
    rows,
    values: () => rows.values(),
    value: (k) => rows.value(k),
    first: () => {
      const e = one();
      return e && AsyncResult.isSuccess(e) ? e.value : undefined;
    },
    one,
    count,
    loading,
    hasMore: inner.hasMore,
    result: inner.result,
    tx: inner.tx,
    get watermark() {
      return snapshotted ? snapWatermark : inner.watermark;
    },
    params: () => inner.params(),
    updateParams: (p) => {
      if (!snapshotted) inner.updateParams(p);
    },
    loadMore: (d) => {
      if (!snapshotted) inner.loadMore(d);
    },
    prefetchMore: (d) => {
      if (!snapshotted) inner.prefetchMore(d);
    },
    windowLimit: () => inner.windowLimit(),
    coverage: () => {
      if (!snapshotted) return inner.coverage();
      const targetRows = inner.windowLimit();
      return {
        confirmedRows: snapEntries.size,
        ...(targetRows !== undefined ? { targetRows } : {}),
        hasMore: false,
        complete: !disposed,
        freshness: "stale" as const,
        partial: false,
      };
    },
    dispose,
    stats: (): MountStats => ({
      ...inner.stats(),
      active: !disposed && !snapshotted,
      entries: disposed ? 0 : snapshotted ? snapEntries.size : inner.count.get(),
      visible: disposed ? 0 : snapshotted ? snapEntries.size : inner.count.get(),
    }),
  };
}

/**
 * Mounts a lazy `QuerySpec` directly against `client` (compiling on demand,
 * binding isolated `$params` slots, composing any `relCount` auxiliary aggregate
 * views via `DerivedViewDef`, and honoring `.retain(ms)` and `.static()`).
 */
export function mountQuerySpec<TSpec extends AnyQuerySpec>(
  client: IvmClient,
  spec: TSpec,
): MountedView<TSpec extends QuerySpecBase<any, infer R, any, any, any> ? R : any> {
  const compiled = compileQuerySpec(spec);
  const hasParams = Object.keys(compiled.mountParams).length > 0;
  const retainMs = spec.meta.retainMs;

  const releaseMount = (m: MountedView<any>) => {
    if (retainMs !== undefined && retainMs > 0) {
      client.park(m, { ttlMs: retainMs });
    } else {
      m.dispose();
    }
  };

  const lockIsolatedParams = (m: MountedView<any>) => {
    if (!hasParams) return;
    // QuerySpec mounts have fixed isolated params; prevent unrelated local-table
    // edits from overwriting them via the shared `__uivm_route` singleton.
    Object.defineProperty(m, "applyLocalParams", {
      value() {},
      configurable: true,
    });
  };

  let mounted: MountedView<any>;

  if (isDerivedView(compiled.view)) {
    const ownedMounts: MountedView<any>[] = [];
    const reuse = new Map<string, MountedView<any>>();

    const rootMounted = client.mount(
      compiled.rootView,
      hasParams ? { params: compiled.mountParams } : undefined,
    );
    lockIsolatedParams(rootMounted);
    ownedMounts.push(rootMounted);
    reuse.set(compiled.rootView.name, rootMounted);

    for (const aux of compiled.auxViews) {
      const auxMounted = client.mount(aux);
      ownedMounts.push(auxMounted);
      reuse.set(aux.name, auxMounted);
    }

    const derived = mountDerivedView(client, compiled.view, {
      reuse,
      owned: false,
    });

    const origDispose = derived.dispose.bind(derived);
    let released = false;
    mounted = Object.create(derived, {
      dispose: {
        value() {
          if (released) return;
          released = true;
          origDispose();
          for (const m of ownedMounts.splice(0)) {
            releaseMount(m);
          }
        },
        enumerable: true,
        configurable: true,
      },
    });
  } else {
    const baseMounted = client.mount(
      compiled.rootView,
      hasParams ? { params: compiled.mountParams } : undefined,
    );
    lockIsolatedParams(baseMounted);
    if (retainMs !== undefined && retainMs > 0) {
      let released = false;
      mounted = Object.create(baseMounted, {
        dispose: {
          value() {
            if (released) return;
            released = true;
            releaseMount(baseMounted);
          },
          enumerable: true,
          configurable: true,
        },
      });
    } else {
      mounted = baseMounted;
    }
  }

  if (spec.meta.freshness === "static") {
    return wrapStaticMountedView(mounted);
  }
  return mounted;
}

/**
 * Mounts a paginated `QuerySpec` (`.paginate(...).window(...)`) as a bidirectional
 * bounded `CursorWindow<Row>` backed by `client`.
 */
export function mountCursorWindow<TSpec extends AnyQuerySpec>(
  client: IvmClient,
  spec: TSpec,
  options?: { readonly scope?: string },
): CursorWindow<
  TSpec extends QuerySpecBase<any, infer R, any, any, any>
    ? R extends object
      ? R
      : Record<string, any>
    : Record<string, any>
> {
  const paginateRaw = spec.meta.pagination;
  if (!paginateRaw) {
    throw new Error("mountCursorWindow requires a QuerySpec configured with .paginate(...).");
  }
  const mergedPaginate: PaginateConfig<any> = {
    ...paginateRaw,
    ...(spec.meta.window?.retainPages !== undefined
      ? { retainPages: spec.meta.window.retainPages }
      : {}),
    ...(spec.meta.window?.mode !== undefined ? { mode: spec.meta.window.mode } : {}),
  };
  const clauses = resolveCursorOrderClauses(mergedPaginate, spec.ast.orderBy);
  const mounted = mountQuerySpec(client, spec);
  const meta = getSourceMeta(spec.table, spec.entity);

  const win = createCursorWindowFromStream<any>(mounted.rows, {
    paginate: mergedPaginate,
    orderBy: clauses,
    getKey: (row) => String(meta.getKey(row)),
    binding: {
      sourceId: spec.ast.sourceId,
      filter: spec.ast.where,
      scope: options?.scope ?? "public",
    },
  });

  const origDispose = win.dispose.bind(win);
  return Object.assign({}, win, {
    dispose() {
      origDispose();
      mounted.dispose();
    },
  });
}

// ---------------------------------------------------------------------------
// QuerySpec factory (immutable, zero I/O)
// ---------------------------------------------------------------------------

function createQuerySpec(ctx: SchemaContext, ast: QuerySpecAst): AnyQuerySpec {
  validateMeta(ast.meta);
  const tableSource = ctx.tables[ast.entity];
  if (!tableSource) {
    throw new Error(`Unknown entity "${ast.entity}".`);
  }

  const planKey = computePlanKey(ctx, ast);
  const subscriptionKey = computeSubscriptionKey(planKey, ast, "public");

  const next = (patch: Partial<QuerySpecAst>): AnyQuerySpec =>
    createQuerySpec(ctx, { ...ast, ...patch });

  const nextMeta = (patch: Partial<QuerySpecMeta>): AnyQuerySpec =>
    createQuerySpec(ctx, { ...ast, meta: { ...ast.meta, ...patch } });

  const spec: Record<string, unknown> = {
    [QUERY_SPEC_BRAND]: true,
    entity: ast.entity,
    table: tableSource,
    cardinality: ast.cardinality,
    meta: ast.meta,
    ast,
    planKey,
    subscriptionKey,
    subscriptionKeyFor(opts?: { readonly scope?: string }) {
      return computeSubscriptionKey(planKey, ast, opts?.scope ?? "public");
    },
    where(filter: Record<string, unknown>) {
      const merged: Record<string, unknown> = { ...ast.where };
      for (const [k, v] of Object.entries(filter ?? {})) {
        if (v !== undefined) merged[k] = v;
      }
      return next({ where: merged });
    },
    as(projOrFrag: ProjectionDef<any, any, any, any, any> | FragmentDef<any, any>) {
      if (isProjection(projOrFrag)) {
        if (projOrFrag.entity !== ast.entity) {
          throw new Error(
            `Cannot apply projection for "${projOrFrag.entity}" to query on "${ast.entity}".`,
          );
        }
        return next({ projection: projOrFrag, fragment: undefined });
      }
      if (isFragment(projOrFrag)) {
        const fragTableName = getSourceId(projOrFrag.table);
        if (fragTableName !== ast.sourceId) {
          throw new Error(
            `Cannot apply fragment for "${fragTableName}" to query on "${ast.entity}" ("${ast.sourceId}").`,
          );
        }
        return next({ fragment: projOrFrag, projection: undefined });
      }
      throw new TypeError("QuerySpec.as(...) requires a projection or fragment.");
    },
    orderBy(column: string, direction: SortDirection = "asc") {
      if (typeof column !== "string" || column.length === 0) {
        throw new Error("orderBy(column, direction): column must be a non-empty string.");
      }
      if (direction !== "asc" && direction !== "desc") {
        throw new Error(`orderBy: invalid direction "${String(direction)}".`);
      }
      return next({ orderBy: [...ast.orderBy, [column, direction] as const] });
    },
    limit(n: number) {
      if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
        throw new RangeError(`limit(n) requires a finite integer >= 1 (received ${String(n)}).`);
      }
      return next({ limit: n });
    },
    groupBy(column: string) {
      if (typeof column !== "string" || column.length === 0) {
        throw new Error("groupBy(column): column must be a non-empty string.");
      }
      return {
        count: () =>
          next({
            cardinality: "many",
            groupBy: [column],
            aggregate: "count",
            projection: undefined,
            fragment: undefined,
          }),
      };
    },
    paginate(config: PaginateConfig<any>) {
      const validated = validatePaginateConfig(config);
      if (ast.orderBy.length > 0) {
        resolveCursorOrderClauses(validated, ast.orderBy);
      }
      return nextMeta({ pagination: validated });
    },
    window(config: WindowConfig) {
      if (
        config.retainPages !== undefined &&
        (!Number.isFinite(config.retainPages) ||
          !Number.isInteger(config.retainPages) ||
          config.retainPages < 1)
      ) {
        throw new RangeError(
          `window.retainPages must be a finite integer >= 1 (received ${String(config.retainPages)}).`,
        );
      }
      return nextMeta({
        window: { ...(ast.meta.window ?? {}), ...config },
        ...(ast.meta.pagination
          ? {
              pagination: {
                ...ast.meta.pagination,
                ...(config.retainPages !== undefined ? { retainPages: config.retainPages } : {}),
                ...(config.mode !== undefined ? { mode: config.mode } : {}),
              },
            }
          : {}),
      });
    },
    live: () => nextMeta({ freshness: "live" }),
    static: () => nextMeta({ freshness: "static" }),
    required: () => nextMeta({ availability: "required" }),
    optional: () => nextMeta({ availability: "optional" }),
    defer: () => nextMeta({ scheduling: "defer" }),
    preloadOnly: () => nextMeta({ scheduling: "preloadOnly" }),
    lazy: () => nextMeta({ scheduling: "lazy" }),
    eager: () => nextMeta({ scheduling: "eager" }),
    retain: (ms: number) => nextMeta({ retainMs: ms }),
    field: (column: string): FieldTargetDescriptor => ({
      __ivmFieldTarget: true,
      entity: ast.entity,
      filter: { ...ast.where },
      field: column,
    }),
    compile: () => compileQuerySpec(spec as unknown as AnyQuerySpec),
    toViewDef: () => compileQuerySpec(spec as unknown as AnyQuerySpec).view,
    toViewDefs: () => compileQuerySpec(spec as unknown as AnyQuerySpec).views,
  };

  // Attach relation traversal methods (`q.issues.byId("i-42").comments()`, `q.comments.byId("c-1").issue()`)
  const entityRels = ctx.relations[ast.entity] ?? {};
  for (const [relName, rel] of Object.entries(entityRels)) {
    spec[relName] = () => {
      const targetTable = ctx.tables[rel.target]!;
      const targetSourceId = getSourceId(targetTable, rel.target);
      const localPinned = ast.where[rel.local];
      // Direct single-table cut when the parent local join key is already pinned (e.g. byId("i-42").comments())
      if (
        !ast.traversal &&
        localPinned !== undefined &&
        localPinned !== null &&
        Object.keys(ast.where).length === 1
      ) {
        return createQuerySpec(ctx, {
          entity: rel.target,
          sourceId: targetSourceId,
          cardinality: rel.kind === "one" ? "one" : "many",
          where: { [rel.foreign]: localPinned },
          orderBy: [],
          meta: DEFAULT_META,
        });
      }
      // General relational traversal (e.g. comments.byId("c-1").issue() or filtered parent -> children)
      return createQuerySpec(ctx, {
        entity: rel.target,
        sourceId: targetSourceId,
        cardinality: rel.kind === "one" ? "one" : "many",
        where: {},
        traversal: {
          fromEntity: ast.entity,
          fromWhere: { ...ast.where },
          relation: relName,
          kind: rel.kind,
          local: rel.local,
          foreign: rel.foreign,
        },
        orderBy: [],
        meta: DEFAULT_META,
      });
    };
  }

  (spec as Record<string, unknown>).__ivmMount = (client: IvmClient) =>
    mountQuerySpec(client, spec as unknown as AnyQuerySpec);
  Object.freeze(ast);
  Object.freeze(spec);
  SPEC_CTX_MAP.set(spec as unknown as AnyQuerySpec, ctx);
  return spec as unknown as AnyQuerySpec;
}

// ---------------------------------------------------------------------------
// Projection builder factory
// ---------------------------------------------------------------------------

function createProjectionDef<
  TEntity extends string,
  Row extends object,
  TShape extends Record<string, unknown>,
  TRels extends RelationsMap,
  TTables extends Record<string, AnyTableSource>,
>(
  ctx: SchemaContext,
  entity: TEntity,
  shape: TShape,
  options?: ProjectionOptions,
): ProjectionDef<TEntity, Row, TShape, TRels, TTables> {
  const tableSource = ctx.tables[entity];
  if (!tableSource) {
    throw new Error(`projection("${entity}", ...): unknown entity "${entity}".`);
  }
  const entityRels = ctx.relations[entity] ?? {};
  const strict = options?.strict ?? true;

  for (const [field, spec] of Object.entries(shape)) {
    if (spec === true) continue;
    if (isRelCountField(spec)) {
      const rel = entityRels[spec.relation];
      if (!rel) {
        throw new Error(
          `projection("${entity}"): field "${field}" references undeclared relation "${spec.relation}" in relCount("${spec.relation}").`,
        );
      }
      continue;
    }
    if (isNestedRelationProjection(spec)) {
      const rel = entityRels[field];
      if (!rel) {
        throw new Error(
          `projection("${entity}"): nested field "${field}" does not match any declared relation on "${entity}".`,
        );
      }
      if (spec.as.entity !== rel.target) {
        throw new Error(
          `projection("${entity}"): nested field "${field}" expects a projection on "${rel.target}", received "${spec.as.entity}".`,
        );
      }
      if (
        spec.limit !== undefined &&
        (!Number.isFinite(spec.limit) || !Number.isInteger(spec.limit) || spec.limit < 1)
      ) {
        throw new RangeError(
          `projection("${entity}").${field}.limit must be a finite integer >= 1.`,
        );
      }
      continue;
    }
    throw new Error(
      `projection("${entity}"): unsupported field specification for "${field}". Expected true, relCount(relation), or { as: Projection }.`,
    );
  }

  const frozenShape = Object.freeze({ ...shape }) as TShape;
  const keys = Object.freeze(Object.keys(frozenShape));

  const def: ProjectionDef<TEntity, Row, TShape, TRels, TTables> = {
    [PROJECTION_BRAND]: true,
    entity,
    table: tableSource,
    shape: frozenShape,
    keys,
    strict,
    extend(extra: any, extraOpts?: ProjectionOptions) {
      return createProjectionDef(
        ctx,
        entity,
        { ...(frozenShape as Record<string, unknown>), ...(extra as Record<string, unknown>) },
        { strict: extraOpts?.strict ?? strict },
      ) as any;
    },
    merge(other: any) {
      if (!isProjection(other) || other.entity !== entity) {
        throw new Error(
          `Cannot merge projections from different entities ("${entity}" vs "${String(other?.entity)}").`,
        );
      }
      return createProjectionDef(
        ctx,
        entity,
        {
          ...(frozenShape as Record<string, unknown>),
          ...(other.shape as Record<string, unknown>),
        },
        { strict: strict && other.strict },
      ) as any;
    },
    mask(source: any) {
      return mask(source, def as any) as any;
    },
  };

  return Object.freeze(def);
}

// ---------------------------------------------------------------------------
// Relation validation & `attachRelations(db, builder)`
// ---------------------------------------------------------------------------

function validateRelationsGraph(
  tables: Record<string, AnyTableSource>,
  rawRelations: RelationsMap,
): RelationsMap {
  const normalized: Record<string, Record<string, AnyRelationDef>> = {};

  for (const [sourceEntity, relMap] of Object.entries(rawRelations)) {
    if (!(sourceEntity in tables)) {
      throw new Error(
        `relations(): unknown source entity "${sourceEntity}". Known entities: ${Object.keys(tables).join(", ")}.`,
      );
    }
    if (!relMap || typeof relMap !== "object") continue;

    const seenByHelpers = new Map<string, string>();
    const entityOut: Record<string, AnyRelationDef> = {};

    for (const [relName, rel] of Object.entries(relMap)) {
      if (!isRelationDef(rel)) {
        throw new Error(
          `relations().${sourceEntity}.${relName}: expected one(...) or many(...) relation descriptor.`,
        );
      }
      if (!(rel.target in tables)) {
        throw new Error(
          `relations().${sourceEntity}.${relName}: unknown target entity "${rel.target}".`,
        );
      }
      if (typeof rel.local !== "string" || rel.local.length === 0) {
        throw new Error(
          `relations().${sourceEntity}.${relName}: "local" key column must be a non-empty string.`,
        );
      }
      if (typeof rel.foreign !== "string" || rel.foreign.length === 0) {
        throw new Error(
          `relations().${sourceEntity}.${relName}: "foreign" key column must be a non-empty string.`,
        );
      }

      // Collision check: traversal method vs reserved QuerySpec method names
      if (RESERVED_SPEC_METHODS.has(relName)) {
        throw new Error(
          `relations().${sourceEntity}.${relName}: relation name "${relName}" collides with reserved QuerySpec method "${relName}".`,
        );
      }

      // To-one uniqueness validation: must reference target primary key (or explicit `unique: true`)
      if (rel.kind === "one") {
        const targetMeta = getSourceMeta(tables[rel.target]!, rel.target);
        if (rel.foreign !== targetMeta.keyColumn && rel.unique !== true) {
          throw new Error(
            `relations().${sourceEntity}.${relName}: to-one relation targets "${rel.target}.${rel.foreign}", ` +
              `which is not "${rel.target}"'s primary key ("${targetMeta.keyColumn}"). ` +
              `Pass { unique: true } only if "${rel.foreign}" is guaranteed unique.`,
          );
        }

        // Collision check: derived `by<CapitalizedRelName>` helper
        const helperName = `by${capitalize(relName)}`;
        if (RESERVED_QUERY_ROOT_METHODS.has(helperName)) {
          throw new Error(
            `relations().${sourceEntity}.${relName}: derived helper "${helperName}" collides with reserved query method "${helperName}".`,
          );
        }
        const prevRel = seenByHelpers.get(helperName);
        if (prevRel !== undefined) {
          throw new Error(
            `relations().${sourceEntity}: helper collision "${helperName}" generated by both "${prevRel}" and "${relName}".`,
          );
        }
        seenByHelpers.set(helperName, relName);
      }

      entityOut[relName] = Object.freeze({ ...rel });
    }

    normalized[sourceEntity] = Object.freeze(entityOut);
  }

  return Object.freeze(normalized);
}

function buildQueryNamespace<
  TTables extends Record<string, AnyTableSource>,
  TRels extends RelationsMap,
>(ctx: SchemaContext): SchemaQueryNamespace<TTables, TRels> {
  const ns: Record<string, unknown> = {};

  for (const [entity, tableSource] of Object.entries(ctx.tables)) {
    const meta = getSourceMeta(tableSource, entity);
    const sourceId = getSourceId(tableSource, entity);

    const makeBase = (
      cardinality: QueryCardinality,
      where: Readonly<Record<string, unknown>> = {},
    ) =>
      createQuerySpec(ctx, {
        entity,
        sourceId,
        cardinality,
        where,
        orderBy: [],
        meta: DEFAULT_META,
      });

    const entityRoot: Record<string, unknown> = {
      all: () => makeBase("many"),
      byId: (id: string) => makeBase("one", { [meta.keyColumn]: id }),
      where: (filter: Record<string, unknown>) => makeBase("many").where(filter),
      as: (projOrFrag: any) => makeBase("many").as(projOrFrag),
      orderBy: (col: string, dir?: SortDirection) => (makeBase("many") as any).orderBy(col, dir),
      limit: (n: number) => makeBase("many").limit(n),
      groupBy: (col: string) => (makeBase("many") as any).groupBy(col),
    };

    const entityRels = ctx.relations[entity] ?? {};
    for (const [relName, rel] of Object.entries(entityRels)) {
      if (rel.kind === "one") {
        const helperName = `by${capitalize(relName)}`;
        entityRoot[helperName] = (val: unknown) => makeBase("many", { [rel.local]: val });
      }
    }

    ns[entity] = Object.freeze(entityRoot);
  }

  return Object.freeze(ns) as SchemaQueryNamespace<TTables, TRels>;
}

export interface RelationalDbExtension<
  TTables extends Record<string, AnyTableSource>,
  TRels extends RelationsMap,
> {
  readonly relationsMeta: TRels;
  readonly schemaRevision: string;
  /** Lazy immutable query builder namespace (`db.q.<entity>...`). Zero I/O at definition time. */
  readonly q: SchemaQueryNamespace<TTables, TRels>;
  /** Define a typed reusable projection over an entity (supports `relCount(...)` and nested relations). */
  projection<
    const TEntity extends keyof TTables & string,
    const TShape extends ValidProjectionShape<TTables, TEntity, TRels, TShape>,
  >(
    entity: TEntity,
    shape: TShape,
    options?: ProjectionOptions,
  ): ProjectionDef<TEntity, RowOfSource<TTables[TEntity]>, TShape, TRels, TTables>;
  /** Alias for `projection(entity, shape)`. */
  fragment<
    const TEntity extends keyof TTables & string,
    const TShape extends ValidProjectionShape<TTables, TEntity, TRels, TShape>,
  >(
    entity: TEntity,
    shape: TShape,
    options?: ProjectionOptions,
  ): ProjectionDef<TEntity, RowOfSource<TTables[TEntity]>, TShape, TRels, TTables>;
  /** Bind schema-derived CRUD actions (`a.<entity>.create/patch/update/delete`) to `client`. */
  createActions(client: IvmClient): SchemaActions<TTables>;
  /** Create a bound client with both `.db` handles and `.a` schema-derived CRUD actions. */
  createClient<TOverrides extends Partial<Record<string, AnyCollection>> = Record<never, never>>(
    config: DbCreateClientConfig<TTables, TOverrides>,
  ): IvmClient & {
    readonly db: BoundDb<TTables, TOverrides>;
    readonly a: SchemaActions<TTables>;
  };
}

export type RelationalDbSchema<
  TTables extends Record<string, AnyTableSource>,
  TRels extends RelationsMap = Readonly<Record<never, never>>,
> = Omit<DbSchema<TTables>, "createClient"> &
  RelationalDbExtension<TTables, TRels> &
  Omit<TTables, keyof DbSchema<any> | keyof RelationalDbExtension<any, any>>;

/**
 * Attaches a validated typed relation graph, lazy immutable `q` query namespace,
 * `projection` / `fragment` builders (with `relCount`), and `createActions` to a `DbSchema`.
 */
export function attachRelations<
  TTables extends Record<string, AnyTableSource>,
  const TRels extends ValidRelationsMap<TTables, TRels> = Record<never, never>,
>(
  db: DbSchema<TTables>,
  builder?: (helpers: RelationHelpers<TTables>) => TRels,
): RelationalDbSchema<TTables, TRels> {
  const helpers: RelationHelpers<TTables> = {
    one: one as RelationHelpers<TTables>["one"],
    many: many as RelationHelpers<TTables>["many"],
  };
  const rawRelations = builder ? (builder(helpers) as unknown as RelationsMap) : {};
  const relationsMeta = validateRelationsGraph(db.tables, rawRelations) as unknown as TRels;
  const schemaRevision = computeSchemaRevision(db.tables, relationsMeta as RelationsMap);

  const ctx: SchemaContext = {
    tables: db.tables,
    relations: relationsMeta as RelationsMap,
    schemaRevision,
  };

  const q = buildQueryNamespace<TTables, TRels>(ctx);

  const projection = (entity: string, shape: Record<string, unknown>, options?: ProjectionOptions) =>
    createProjectionDef(ctx, entity, shape, options);

  const createActionsFn = (client: IvmClient): SchemaActions<TTables> =>
    createSchemaActions(db, client);

  const createClientWithActions = <
    TOverrides extends Partial<Record<string, AnyCollection>> = Record<never, never>,
  >(
    config: DbCreateClientConfig<TTables, TOverrides>,
  ) => {
    const client = db.createClient(config);
    const actions = createActionsFn(client);
    Object.defineProperty(client, "a", {
      value: actions,
      enumerable: true,
      configurable: true,
    });
    return client as IvmClient & {
      readonly db: BoundDb<TTables, TOverrides>;
      readonly a: SchemaActions<TTables>;
    };
  };

  const extended = Object.create(Object.getPrototypeOf(db));
  const reserved = new Set([
    "relationsMeta",
    "schemaRevision",
    "q",
    "projection",
    "fragment",
    "createActions",
    "createClient",
  ]);
  for (const [k, desc] of Object.entries(Object.getOwnPropertyDescriptors(db))) {
    if (!reserved.has(k)) {
      Object.defineProperty(extended, k, desc);
    }
  }

  Object.defineProperties(extended, {
    relationsMeta: { value: relationsMeta, enumerable: true, configurable: false },
    schemaRevision: { value: schemaRevision, enumerable: true, configurable: false },
    q: { value: q, enumerable: true, configurable: false },
    projection: { value: projection, enumerable: true, configurable: false },
    fragment: { value: projection, enumerable: true, configurable: false },
    createActions: { value: createActionsFn, enumerable: true, configurable: false },
    createClient: { value: createClientWithActions, enumerable: true, configurable: false },
  });

  return extended as RelationalDbSchema<TTables, TRels>;
}
