import {
  BasicIndex,
  createCollection,
  localOnlyCollectionOptions,
  type Collection,
  type CollectionConfig,
  type ChangeMessageOrDeleteKeyMessage,
  type UtilsRecord,
} from "@tanstack/db";
import type { TableMeta } from "./query.js";

export type CollectionChange<Row extends object = Record<string, unknown>> =
  | { readonly type: "insert" | "update"; readonly key: string; readonly value: Row }
  | { readonly type: "delete"; readonly key: string };

export interface ManualCollection<Row extends object = Record<string, unknown>> {
  readonly meta: TableMeta<Row>;
  readonly collection: Collection<Row, string>;
  /** Apply one or more synchronous confirmed changes to the collection. */
  apply(changes: readonly CollectionChange<Row>[]): void;
  /** Release all resources held by the collection. Idempotent. */
  cleanup(): void;
}

interface SyncParamsLike {
  begin(options?: { snapshot?: boolean }): void;
  write(message: ChangeMessageOrDeleteKeyMessage<Record<string, unknown>, string>): void;
  commit(): unknown;
  markReady(): void;
}

export type ManualMutationHandler = (params: { transaction: { mutations: Array<any> } }) =>
  | Promise<void>
  | void;

export interface ManualCollectionOptions<Row extends object> {
  readonly id: string;
  readonly initialRows?: readonly Row[];
  readonly initialData?: readonly Row[];
  /** Forward the table's Standard Schema into TanStack DB's collection config. */
  readonly withSchema?: boolean;
  readonly onInsert?: ManualMutationHandler;
  readonly onUpdate?: ManualMutationHandler;
  readonly onDelete?: ManualMutationHandler;
}

export function safeCleanupCollection(collection: { cleanup(options?: { dependents?: boolean }): unknown }): void {
  try {
    const result = collection.cleanup({ dependents: true });
    if (result && typeof (result as Promise<unknown>).catch === "function") {
      (result as Promise<unknown>).catch(() => {});
    }
  } catch {
    try {
      const result = collection.cleanup();
      if (result && typeof (result as Promise<unknown>).catch === "function") {
        (result as Promise<unknown>).catch(() => {});
      }
    } catch {
      /* ignore */
    }
  }
}

/**
 * A server/mirror collection whose rows are driven by an external sync source
 * (the server table store or an incoming cut DeltaFrame). It is always
 * eagerly indexed with BasicIndex to avoid O(N) fallback scans and warnings.
 */
type TableMetaInput<Row extends object> =
  | TableMeta<Row>
  | { readonly __ivmTable: TableMeta<Row> };

const resolveTableMeta = <Row extends object>(input: TableMetaInput<Row>): TableMeta<Row> =>
  "__ivmTable" in input ? input.__ivmTable : input;

export function createManualCollection<Row extends object>(
  metaInput: TableMetaInput<Row>,
  options: ManualCollectionOptions<Row>,
): ManualCollection<Row> {
  const meta = resolveTableMeta(metaInput);
  const initialRows = [...(options.initialRows ?? options.initialData ?? [])];
  let sync: SyncParamsLike | undefined;
  let ready = false;

  const pushInitial = (params: SyncParamsLike) => {
    if (initialRows.length > 0) {
      params.begin();
      for (const row of initialRows) {
        const clean = cleanRow(row);
        params.write({
          type: "insert",
          value: clean as Record<string, unknown>,
        });
      }
      params.commit();
    }
    if (!ready) {
      ready = true;
      params.markReady();
    }
  };

  const config = {
    id: options.id,
    getKey: (row: Row) => String(meta.getKey(row)),
    startSync: true,
    autoIndex: "eager" as const,
    defaultIndexType: BasicIndex,
    ...(meta.schema && options.withSchema !== false ? { schema: meta.schema } : {}),
    sync: {
      sync(params: SyncParamsLike) {
        sync = params;
        pushInitial(params);
      },
    },
    ...(options.onInsert ? { onInsert: options.onInsert } : {}),
    ...(options.onUpdate ? { onUpdate: options.onUpdate } : {}),
    ...(options.onDelete ? { onDelete: options.onDelete } : {}),
  };

  const collection = createCollection(
    config as unknown as CollectionConfig<Row, string, never, UtilsRecord>,
  ) as unknown as Collection<Row, string>;

  let disposed = false;

  const apply = (changes: readonly CollectionChange<Row>[]) => {
    if (disposed || changes.length === 0) return;
    if (!sync) return;
    sync.begin();
    for (const change of changes) {
      if (change.type === "delete") {
        sync.write({ type: "delete", key: change.key });
      } else {
        sync.write({
          type: change.type,
          value: cleanRow(change.value) as Record<string, unknown>,
        });
      }
    }
    sync.commit();
  };

  return {
    meta,
    collection,
    apply,
    cleanup() {
      if (disposed) return;
      disposed = true;
      safeCleanupCollection(collection);
    },
  };
}

/**
 * A client-owned local-only collection with eager BasicIndex indexing.
 */
export function createLocalCollection<Row extends object>(
  metaInput: TableMetaInput<Row>,
  initialData: readonly Row[] = [],
  id?: string,
): Collection<Row, string> {
  const meta = resolveTableMeta(metaInput);
  const collection = createCollection(
    localOnlyCollectionOptions({
      id: id ?? `ivm:local:${meta.name}`,
      getKey: (row: Row) => String(meta.getKey(row)),
      autoIndex: "eager",
      defaultIndexType: BasicIndex,
      ...(meta.schema ? { schema: meta.schema } : {}),
      initialData: initialData.map((row) => cleanRow(row)),
    } as any) as unknown as CollectionConfig<Row, string, never, UtilsRecord>,
  ) as unknown as Collection<Row, string>;
  if (collection.status === "idle") {
    collection.startSyncImmediate();
  }
  return collection;
}

const FORBIDDEN_ROW_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Fast shallow copy that omits TanStack DB's `$`-prefixed virtual props and
 * dangerous prototype-pollution keys.
 */
export function cleanRow<T extends object>(row: T): T {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(row)) {
    if (key.startsWith("$") || FORBIDDEN_ROW_KEYS.has(key)) continue;
    out[key] = (row as Record<string, unknown>)[key];
  }
  return out as T;
}
