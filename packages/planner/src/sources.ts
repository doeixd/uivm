/**
 * Unified source normalization, identity conflict detection, and reversible
 * key encoding for UIVM tables + native TanStack DB `Collection` /
 * `CollectionOptions` sources.
 */
import {
  createCollection,
  isCollection,
  isCollectionOptions,
  type Collection,
  type CollectionOptions,
  type InferSchemaInput,
  type UtilsRecord,
} from "@tanstack/db";
export { createCollection };
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { DerivedViewDef } from "./derived.js";
import type { Table, TableMeta, ViewDef } from "./query.js";

export type AnyCollection = Collection<any, any, any, any, any>;
export type AnyCollectionOptions = CollectionOptions<any, any, any, any>;
export type NativeSource = AnyCollection | AnyCollectionOptions;
export type ComposableViewSource = ViewDef<any, any> | DerivedViewDef<any, any, any, any>;
export type AnyTableSource = Table<any, any, any> | NativeSource | ComposableViewSource;

export type SourceOwnership =
  | "owned"
  | "owned-dbclient"
  | "injected-dbclient"
  | "borrowed";

/**
 * Maps any UIVM `Table` or native TanStack DB `Collection` / `CollectionOptions`
 * to its bound TanStack DB `Collection` type (preserving exact keys, schema
 * input/output, readonly properties, and `.utils`).
 */
export type CollectionOfSource<S> =
  S extends Collection<any, any, any, any, any>
    ? S
    : S extends CollectionOptions<
          infer T,
          infer TKey,
          infer TSchema,
          infer TUtils
        >
      ? Collection<
          T,
          TKey,
          TUtils extends UtilsRecord ? TUtils : UtilsRecord,
          TSchema extends StandardSchemaV1 ? TSchema : never,
          [TSchema] extends [never]
            ? T
            : TSchema extends StandardSchemaV1
              ? InferSchemaInput<TSchema>
              : T
        >
      : S extends DerivedViewDef<any, infer Out, any, any>
        ? Collection<Out & object, string>
        : S extends ViewDef<any, infer Row>
          ? Collection<Row & object, string>
          : S extends Table<infer Row, any, any>
            ? Collection<Row, string>
            : Collection<Record<string, any>, string>;

export type RowOfSource<S> =
  S extends Collection<infer Row, any, any, any, any>
    ? Row
    : S extends CollectionOptions<infer Row, any, any, any>
      ? Row
      : S extends DerivedViewDef<any, infer Out, any, any>
        ? Out
        : S extends ViewDef<any, infer Row>
          ? Row
          : S extends Table<infer Row, any, any>
            ? Row
            : Record<string, any>;

export type KeyOfSource<S> =
  S extends Collection<any, infer TKey, any, any, any>
    ? TKey
    : S extends CollectionOptions<any, infer TKey, any, any>
      ? TKey
      : string;

export function isComposableViewSource(value: unknown): value is ComposableViewSource {
  return (
    value !== null &&
    typeof value === "object" &&
    (("__ivmDerived" in value && (value as { __ivmDerived?: unknown }).__ivmDerived === true) ||
      ("plan" in value && "query" in value && "tables" in value))
  );
}

export function isNativeCollection(value: unknown): value is AnyCollection {
  return isCollection(value);
}

export function isNativeCollectionOptions(value: unknown): value is AnyCollectionOptions {
  return isCollectionOptions(value);
}

export function isNativeSource(value: unknown): value is NativeSource {
  return isCollection(value) || isCollectionOptions(value);
}

/**
 * Reversible type-tagged key encoding for string-only boundaries (stream KeyPath,
 * DOM slot maps). Normal string keys pass through unchanged; numeric keys are
 * tagged so `1` and `"1"` never collide and can be decoded back to exact types.
 */
export function encodeStreamKey(key: string | number): string {
  if (typeof key === "number") return `\x00n:${String(key)}`;
  if (key.startsWith("\x00")) return `\x00s:${key}`;
  return key;
}

export function decodeStreamKey(encoded: string): string | number {
  if (encoded.startsWith("\x00n:")) return Number(encoded.slice(3));
  if (encoded.startsWith("\x00s:")) return encoded.slice(3);
  return encoded;
}

export function getSourceId(source: AnyTableSource, alias?: string): string {
  if (isCollection(source)) {
    return source.id || alias || "collection";
  }
  if (isCollectionOptions(source)) {
    return source.id || alias || "collection";
  }
  if (isComposableViewSource(source)) {
    return `__view:${source.name}`;
  }
  if (source && typeof source === "object" && "__ivmTable" in source) {
    return (source as Table<any, any, any>).__ivmTable.name;
  }
  return (source as unknown as TableMeta).name ?? alias ?? "unknown";
}

/**
 * Produces static `TableMeta` for planning without ever starting sync, opening
 * browser storage, or invoking a `CollectionOptions` factory.
 */
export function getSourceMeta(source: AnyTableSource, alias?: string): TableMeta<any, any> {
  if (source && typeof source === "object" && "__ivmTable" in source) {
    return (source as Table<any, any, any>).__ivmTable;
  }
  if (isComposableViewSource(source)) {
    return {
      kind: "local",
      name: `__view:${source.name}`,
      keyColumn: "id",
      getKey: (row: any) => encodeStreamKey(row?.id ?? ""),
    };
  }
  if (isCollection(source)) {
    const id = source.id || alias || "collection";
    const cfgGetKey = (source as { config?: { getKey?: (row: any) => string | number } }).config?.getKey;
    const fnGetKey =
      typeof cfgGetKey === "function"
        ? (row: any) => encodeStreamKey(cfgGetKey(row))
        : typeof (source as { getKeyFromItem?: (row: any) => string | number }).getKeyFromItem === "function"
          ? (row: any) => encodeStreamKey((source as { getKeyFromItem: (row: any) => string | number }).getKeyFromItem(row))
          : (row: any) => encodeStreamKey(row?.id ?? "");
    return {
      kind: "local",
      name: id,
      keyColumn: "id",
      getKey: fnGetKey,
      collection: source as unknown as Collection<any, any>,
    };
  }
  if (isCollectionOptions(source)) {
    const id = source.id || alias || "collection";
    return {
      kind: "local",
      name: id,
      keyColumn: "id",
      getKey: (row: any) => encodeStreamKey(row?.id ?? ""),
    };
  }
  return source as unknown as TableMeta<any, any>;
}

/**
 * Validates that no two distinct sources share the same stable source ID.
 * Multiple aliases pointing to the exact same source object (`===`) are allowed.
 */
export function assertNoDuplicateSourceIds(
  entries: Iterable<readonly [string, AnyTableSource]>,
  context = "UIVM",
  options?: { readonly allowSharedUivmTables?: boolean },
): void {
  const seen = new Map<string, { readonly alias: string; readonly source: AnyTableSource }>();
  for (const [alias, source] of entries) {
    const id = getSourceId(source, alias);
    const prev = seen.get(id);
    if (prev && prev.source !== source) {
      if (options?.allowSharedUivmTables && !isNativeSource(prev.source) && !isNativeSource(source)) {
        continue;
      }
      throw new Error(
        `${context}: duplicate source ID "${id}" declared by distinct sources (aliases "${prev.alias}" and "${alias}"). ` +
          `Each distinct table or collection must have a unique ID; reuse the same descriptor object to alias one source.`,
      );
    }
    if (!prev) seen.set(id, { alias, source });
  }
}
