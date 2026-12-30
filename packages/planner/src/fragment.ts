/**
 * Co-located typed data fragments (`fragment` & `includeFragment`) for `@doeixd/uivm`.
 *
 * Inspired by Fate (`fate.technology`) and GraphQL fragments, compiled directly
 * into TanStack DB's native `.select()` + `include()` expressions so the entire
 * component tree still runs as a single multiplexed server cut.
 *
 * 100% optional: raw `defineView` queries continue working unchanged.
 */
import type { LiveStream } from "@doeixd/uivm-core";
import { noteSelection, recordParents } from "./projection-metadata.js";
import {
  include,
  getTableMeta,
  type Collection,
  type InitialQueryBuilder,
  type QueryBuilder,
  type Table,
} from "./query.js";

export const FRAGMENT_BRAND: unique symbol = Symbol("uivm.fragment") as never;
export const INCLUDE_FRAGMENT_BRAND: unique symbol = Symbol("uivm.includeFragment") as never;

export type IncludeFragmentOptions<
  ParentRow extends object = any,
  ChildRow extends object = any,
> = {
  /** Correlation predicate using TanStack DB query refs: `(parent, child) => eq(child.todoId, parent.id)`. */
  readonly on: (parent: any, child: any) => any;
  /** Optional extra child filter predicate: `(child) => ...`. */
  readonly where?: (child: any) => any;
  /** Optional child ordering expression: `(child) => child.id`. */
  readonly orderBy?: (child: any) => any;
  /** Optional child sort direction (`"asc"` | `"desc"`). */
  readonly direction?: "asc" | "desc";
  /** Optional child row limit. */
  readonly limit?: number;
  /** Key in the view's `tables` map (defaults to the child table's declared name). */
  readonly tableKey?: string;
  readonly __parentRow?: ParentRow;
  readonly __childRow?: ChildRow;
};

export interface IncludeFragmentDef<
  ChildFrag extends FragmentDef<any, any> = FragmentDef<any, any>,
  ParentRow extends object = any,
> {
  readonly [INCLUDE_FRAGMENT_BRAND]: true;
  readonly fragment: ChildFrag;
  readonly options: IncludeFragmentOptions<ParentRow, FragmentBaseRow<ChildFrag>>;
}

export type FragmentBaseRow<F> = F extends FragmentDef<infer Row, any> ? Row : never;
export type FragmentSpecOf<F> = F extends FragmentDef<any, infer Spec> ? Spec : never;

/** Validates that `true` selections only reference real columns on `Row`, while new keys hold `includeFragment(...)`. */
export type ValidFragmentSpec<Row extends object, Spec> = {
  readonly [K in keyof Spec]: K extends keyof Row
    ? true | IncludeFragmentDef<any, Row>
    : IncludeFragmentDef<any, Row>;
};

/** Raw projected row shape (before `NormalizeViewRow` turns child `Collection`s into `LiveStream`s). */
export type FragmentRawRow<F> = F extends FragmentDef<infer Row, infer Spec>
  ? {
      readonly [K in keyof Spec]: Spec[K] extends IncludeFragmentDef<infer ChildFrag, any>
        ? Collection<FragmentRawRow<ChildFrag>, string>
        : K extends keyof Row
          ? Row[K]
          : never;
    }
  : never;

/** Client-visible deeply-readonly row type exposed to templates consuming fragment `F`. */
export type FragmentRow<F> = F extends FragmentDef<infer Row, infer Spec>
  ? {
      readonly [K in keyof Spec]: Spec[K] extends IncludeFragmentDef<infer ChildFrag, any>
        ? LiveStream<FragmentRow<ChildFrag>>
        : K extends keyof Row
          ? Row[K]
          : never;
    }
  : never;

type FragmentIncludeWrapper<ChildFrag extends FragmentDef<any, any>> = ReturnType<
  typeof include<{
    baseSchema: Record<string, unknown>;
    schema: Record<string, unknown>;
    fromSourceName: string;
    hasResult: true;
    result: FragmentRawRow<ChildFrag>;
  }>
>;

/** Return type of `frag.select(q, rowRef, tables)` compatible with TanStack DB `ResultTypeFromSelect`. */
export type FragmentSelectOutput<Row extends object, Spec, TRef> = {
  readonly [K in keyof Spec]: Spec[K] extends IncludeFragmentDef<infer ChildFrag, any>
    ? FragmentIncludeWrapper<ChildFrag>
    : K extends keyof TRef
      ? TRef[K]
      : K extends keyof Row
        ? Row[K]
        : never;
};

export interface FragmentDef<Row extends object, Spec> {
  readonly [FRAGMENT_BRAND]: true;
  readonly table: Table<Row, any, any>;
  readonly spec: Spec;
  /** All tables transitively referenced by this fragment and its nested `includeFragment`s. */
  readonly tables: Readonly<Record<string, Table<any, any, any>>>;
  /**
   * Build the TanStack DB `.select(...)` projection object (including correlated `include()` subqueries).
   * Pass directly into `.select(({ todos }) => TodoFragment.select(q, todos, t))` or spread `{ ...TodoFragment.select(...) }`.
   */
  select<TRef extends Record<string, any>>(
    q: InitialQueryBuilder,
    rowRef: TRef,
    boundTables?: Record<string, Collection<any, string>>,
  ): FragmentSelectOutput<Row, Spec, TRef>;
  /** Create a derived fragment adding extra fields or nested `includeFragment`s (Fate-style spread). */
  extend<Extra extends ValidFragmentSpec<Row, Extra>>(
    extra: Extra,
  ): FragmentDef<Row, Omit<Spec, keyof Extra> & Extra>;
  /** Merge another fragment declared on the same table (deduplicating shared fields). */
  merge<OtherSpec>(
    other: FragmentDef<Row, OtherSpec>,
  ): FragmentDef<Row, Omit<Spec, keyof OtherSpec> & OtherSpec>;
  /**
   * Mask a wider row down to the exact fields declared by this fragment.
   * By default zero-copy (type-level mask); pass `{ strict: true }` to shallow-copy only declared keys.
   */
  mask<TInput extends FragmentRow<FragmentDef<Row, Spec>>>(
    row: TInput,
    options?: { readonly strict?: boolean },
  ): FragmentRow<FragmentDef<Row, Spec>>;
}

export function isIncludeFragment(value: unknown): value is IncludeFragmentDef<any, any> {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { [INCLUDE_FRAGMENT_BRAND]?: unknown })[INCLUDE_FRAGMENT_BRAND] === true
  );
}

export function isFragment(value: unknown): value is FragmentDef<any, any> {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { [FRAGMENT_BRAND]?: unknown })[FRAGMENT_BRAND] === true
  );
}

/**
 * Declares a correlated nested child fragment inside a parent `fragment(...)`.
 * Compiles down to TanStack DB's native `include(q.from(...).where(...).select(...))`.
 */
export function includeFragment<
  ChildFrag extends FragmentDef<any, any>,
  ParentRow extends object = any,
>(
  childFragment: ChildFrag,
  options: IncludeFragmentOptions<ParentRow, FragmentBaseRow<ChildFrag>>,
): IncludeFragmentDef<ChildFrag, ParentRow> {
  return {
    [INCLUDE_FRAGMENT_BRAND]: true,
    fragment: childFragment,
    options,
  };
}

function collectFragmentTables(
  rootTable: Table<any, any, any>,
  spec: Record<string, unknown>,
): Readonly<Record<string, Table<any, any, any>>> {
  const out: Record<string, Table<any, any, any>> = {};
  const rootMeta = getTableMeta(rootTable);
  out[rootMeta.name] = rootTable;
  for (const value of Object.values(spec)) {
    if (isIncludeFragment(value)) {
      const childMeta = getTableMeta(value.fragment.table);
      const key = value.options.tableKey ?? childMeta.name;
      out[key] = value.fragment.table;
      for (const [nestedKey, nestedTable] of Object.entries(value.fragment.tables) as Array<
        [string, Table<any, any, any>]
      >) {
        if (!(nestedKey in out)) out[nestedKey] = nestedTable;
      }
    }
  }
  return out;
}

/**
 * Defines a co-located, composable, strictly typed data requirement over a `Table`.
 *
 * ```ts
 * export const TodoRowFragment = fragment(todos, {
 *   id: true,
 *   title: true,
 *   done: true,
 *   comments: includeFragment(CommentItemFragment, {
 *     on: (todo, comment) => eq(comment.todoId, todo.id),
 *     orderBy: (comment) => comment.id,
 *   }),
 * });
 * ```
 */
export function fragment<
  Row extends object,
  const Spec extends ValidFragmentSpec<Row, Spec>,
>(
  tableDef: Table<Row, any, any>,
  spec: Spec,
): FragmentDef<Row, Spec> {
  const tables = collectFragmentTables(tableDef, spec as Record<string, unknown>);
  const specKeys = Object.keys(spec as Record<string, unknown>);

  const def: FragmentDef<Row, Spec> = {
    [FRAGMENT_BRAND]: true,
    table: tableDef,
    spec,
    tables,
    select(q, rowRef, boundTables) {
      noteSelection(q, def);
      const projection: Record<string, unknown> = {};
      for (const [field, value] of Object.entries(spec as Record<string, unknown>)) {
        if (value === true) {
          projection[field] = rowRef[field];
        } else if (isIncludeFragment(value)) {
          const childFrag = value.fragment;
          const childMeta = getTableMeta(childFrag.table);
          const tableKey = value.options.tableKey ?? childMeta.name;
          const childCollection = boundTables?.[tableKey] ?? boundTables?.[childMeta.name];
          if (!childCollection) {
            throw new Error(
              `Fragment include "${field}" requires table "${tableKey}" in view.tables`,
            );
          }
          const alias = childMeta.name;
          let childQuery: any = q
            .from({ [alias]: childCollection })
            .where((refs: Record<string, any>) => value.options.on(rowRef, refs[alias]));
          if (value.options.where) {
            const extraWhere = value.options.where;
            childQuery = childQuery.where((refs: Record<string, any>) => extraWhere(refs[alias]));
          }
          childQuery = childQuery.select((refs: Record<string, any>) =>
            childFrag.select(q, refs[alias], boundTables),
          );
          if (value.options.orderBy) {
            const orderByFn = value.options.orderBy;
            childQuery =
              value.options.direction !== undefined
                ? childQuery.orderBy(
                    (refs: Record<string, any>) => orderByFn(refs[alias]),
                    value.options.direction,
                  )
                : childQuery.orderBy((refs: Record<string, any>) => orderByFn(refs[alias]));
          }
          if (value.options.limit !== undefined) {
            childQuery = childQuery.limit(value.options.limit);
          }
          projection[field] = include(childQuery);
        }
      }
      return projection as FragmentSelectOutput<Row, Spec, typeof rowRef>;
    },
    extend(extra) {
      const child = fragment(tableDef, {
        ...(spec as Record<string, unknown>),
        ...(extra as Record<string, unknown>),
      } as any);
      recordParents(child, [def]);
      return child as any;
    },
    merge(other) {
      const myMeta = getTableMeta(tableDef);
      const otherMeta = getTableMeta(other.table);
      if (myMeta.name !== otherMeta.name) {
        throw new Error(
          `Cannot merge fragments from different tables ("${myMeta.name}" vs "${otherMeta.name}")`,
        );
      }
      const merged = fragment(tableDef, {
        ...(spec as Record<string, unknown>),
        ...(other.spec as Record<string, unknown>),
      } as any);
      recordParents(merged, [def, other]);
      return merged as any;
    },
    mask(row, options) {
      if (!options?.strict || row === null || typeof row !== "object") {
        return row as FragmentRow<FragmentDef<Row, Spec>>;
      }
      const masked: Record<string, unknown> = {};
      for (const key of specKeys) {
        if (key in (row as Record<string, unknown>)) {
          masked[key] = (row as Record<string, unknown>)[key];
        }
      }
      return masked as FragmentRow<FragmentDef<Row, Spec>>;
    },
  };

  return def;
}

/**
 * Effect-style companion namespace for co-located typed data fragments:
 * - `Fragment.make`: alias for `fragment`
 * - `Fragment.include`: alias for `includeFragment`
 * - `Fragment.is`: type guard alias for `isFragment`
 */
export const Fragment = {
  make: fragment,
  include: includeFragment,
  is: isFragment,
} as const;
