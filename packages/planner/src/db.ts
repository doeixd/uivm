/**
 * Schema-first `createDb({ todos, pins, filters })` ergonomic wrapper.
 *
 * Accepts UIVM server `table()`, UIVM `localTable()` / `localSingleton()`,
 * AND native TanStack DB `Collection` / `collectionOptions()` descriptors.
 *
 * - Native `Collection` -> exact same object and type in `client.db`
 * - Native `CollectionOptions` -> resolved native `Collection` via `client.dbClient` (or per-client override)
 * - `localSingleton` -> callable auto-tracked `SingletonHandle`
 * - `localTable` / `fromCollection` -> `BoundLocalTableHandle`
 * - Server `table` -> `BoundTableHandle`
 */
import type { Collection } from "@tanstack/db";
import { atomic, type AtomicEnabled, type AtomicTable, type AtomicTx } from "./atomic.js";
import type { LiveStream } from "@doeixd/uivm-core";
import type {
  BoundCommandTree,
  CommandTree,
  DbCrudCommands,
  DefineCommandsBuilderContext,
} from "./commands-and-tracking.js";
import { bindCommands, defineCommands } from "./commands-and-tracking.js";
import {
  isDbDecl,
  materializeDbDecl,
  type AnyDbDecl,
  type MaterializeDbDecl,
} from "./declarative.js";
import {
  attachRelations,
  type RelationHelpers,
  type RelationalDbSchema,
  type ValidRelationsMap,
} from "./schema-queries.js";
import {
  getSingletonMeta,
  getTableMeta,
  isLocalSingleton,
  type LocalSingleton,
  type Table,
} from "./query.js";
import {
  assertNoDuplicateSourceIds,
  getSourceId,
  getSourceMeta,
  isNativeSource,
  type AnyCollection,
  type AnyTableSource,
  type CollectionOfSource,
  type KeyOfSource,
  type NativeSource,
  type RowOfSource,
} from "./sources.js";
import {
  createClient,
  type ClientConfig,
  type IvmClient,
  type SingletonHandle,
  type TxResult,
} from "./client.js";
import {
  attachBroadcastSync,
  persistLocalTable,
  type BroadcastLocalSyncOptions,
  type StorageLike,
} from "./sync.js";

/**
 * Typed per-client collection override map for `db.createClient({ collections })`.
 * Overrides must be a TanStack DB `Collection` compatible with the declared row/key types;
 * narrowing `client.db[K]` to the override's exact type prevents a mock from claiming
 * adapter `.utils` it does not provide.
 */
export type DbCollectionOverrides<TTables extends Record<string, AnyTableSource>> = {
  readonly [K in keyof TTables as TTables[K] extends NativeSource ? K : never]?: Collection<
    RowOfSource<TTables[K]>,
    KeyOfSource<TTables[K]>,
    any,
    any,
    any
  >;
} & {
  readonly [sourceId: string]: AnyCollection | undefined;
};

export interface DbCreateClientConfig<
  TTables extends Record<string, AnyTableSource> = Record<string, AnyTableSource>,
  TOverrides extends Partial<Record<string, AnyCollection>> = Record<never, never>,
> extends Omit<ClientConfig, "localTables" | "collections"> {
  readonly localTables?: ClientConfig["localTables"];
  /** Per-client collection overrides keyed by schema alias or source ID (borrowed; never mutates `dbClient`). */
  readonly collections?: TOverrides & DbCollectionOverrides<TTables>;
  /**
   * Automatically attach `BroadcastChannel` sync for local tables marked `broadcast: true`
   * (pass `true`, a channel name string, or `BroadcastLocalSyncOptions`).
   */
  readonly broadcast?: boolean | string | BroadcastLocalSyncOptions;
  /**
   * Automatically hydrate & persist local tables marked `persist: true | "<key>"`
   * (defaults to `true`; pass `false` to disable, e.g. in SSR).
   */
  readonly persist?: boolean | StorageLike;
}

export interface BoundTableHandle<Row extends object, InputRow extends object = Row> {
  /** Underlying table descriptor (carries schema & validator metadata for `txState.patch` / `draft.insert`). */
  readonly table: Table<Row, any, InputRow>;
  insert(row: Partial<Row> | Partial<InputRow>): TxResult;
  update(key: string, fn: (row: Readonly<Row>) => Row): TxResult;
  patch(key: string, partial: Partial<Row>): TxResult;
  upsert(row: Partial<Row> | Partial<InputRow>): TxResult;
  delete(key: string): TxResult;
}

export interface BoundLocalTableHandle<Row extends object, InputRow extends object = Row>
  extends BoundTableHandle<Row, InputRow> {
  /** Direct reactive `LiveStream<Row>` over this local table (pass straight to `h.list` without a view). */
  readonly stream: LiveStream<Row> & {
    values(): readonly Row[];
    value(key: string): Row | undefined;
  };
}

export type BoundDbEntry<T> = T extends NativeSource
  ? CollectionOfSource<T>
  : T extends LocalSingleton<infer State>
    ? SingletonHandle<State>
    : T extends Table<infer Row, "local", infer InputRow>
      ? BoundLocalTableHandle<Row, InputRow>
      : T extends Table<infer Row, any, infer InputRow>
        ? BoundTableHandle<Row, InputRow> & (T extends AtomicEnabled ? {
            increment(key: string, field: T["__atomicFields"], amount?: number): AtomicTx;
            decrement(key: string, field: T["__atomicFields"], amount?: number): AtomicTx;
          } : {})
        : never;

export type BoundDb<
  TTables extends Record<string, AnyTableSource>,
  TOverrides extends Partial<Record<string, AnyCollection>> = Record<never, never>,
> = {
  readonly [K in keyof TTables]: K extends keyof TOverrides
    ? TOverrides[K] extends AnyCollection
      ? TOverrides[K]
      : BoundDbEntry<TTables[K]>
    : BoundDbEntry<TTables[K]>;
};

export interface DbSchema<TTables extends Record<string, AnyTableSource>> {
  readonly tables: TTables;
  readonly tableList: ReadonlyArray<AnyTableSource>;
  readonly localTables: ReadonlyArray<AnyTableSource>;
  readonly serverTables: ReadonlyArray<Table<any, "server", any>>;
  /** Bind table-scoped helpers & resolved native TanStack collections to an existing client. */
  bind(client: IvmClient): BoundDb<TTables>;
  /** Attach typed entity relationships, lazy `db.q` specs, `db.projection`, and `client.a` CRUD helpers. */
  relations<const TRelations extends ValidRelationsMap<TTables, TRelations>>(
    builder: (helpers: RelationHelpers<TTables>) => TRelations,
  ): RelationalDbSchema<TTables, TRelations>;
  /** Declare named composed commands over this schema (returns immutable command tree). */
  actions<TTree extends CommandTree = Record<never, never>>(
    builder?: (ctx: DefineCommandsBuilderContext<TTables>) => TTree,
  ): Record<string, any>;
  /** Attach a named command tree onto a new schema copy without mutating any global registry. */
  withActions<TTree extends CommandTree>(
    commands: TTree,
  ): Omit<DbSchema<TTables>, "createClient"> & {
    readonly commands: TTree;
    createClient<TOverrides extends Partial<Record<string, AnyCollection>> = Record<never, never>>(
      config: DbCreateClientConfig<TTables, TOverrides>,
    ): IvmClient & {
      readonly db: BoundDb<TTables, TOverrides>;
      readonly a: BoundCommandTree<TTree>;
    };
  };
  /** Create a client with `localTables`, `dbClient`, `collections` overrides, `persist`, and `broadcast` wired, with `.db` attached. */
  createClient<TOverrides extends Partial<Record<string, AnyCollection>> = Record<never, never>>(
    config: DbCreateClientConfig<TTables, TOverrides>,
  ): IvmClient & { readonly db: BoundDb<TTables, TOverrides> };
}

export function bindTableHandle<Row extends object, InputRow extends object = Row>(
  client: IvmClient,
  tbl: Table<Row, any, InputRow>,
): BoundTableHandle<Row, InputRow> {
  const handle: BoundTableHandle<Row, InputRow> = {
    table: tbl,
    insert: (row) => client.tx.insert(tbl, row),
    update: (key, fn) => client.tx.update(tbl, key, fn),
    patch: (key, partial) => client.tx.patch(tbl, key, partial),
    upsert: (row) => client.tx.upsert(tbl, row),
    delete: (key) => client.tx.delete(tbl, key),
  };
  if (getTableMeta(tbl).atomic) {
    const shift = (sign: number) => (key: string, field: string, amount = 1) => {
      if (!Number.isSafeInteger(amount) || amount <= 0) throw new RangeError("Expected a positive integer step");
      return client.tx.atomic(tbl as AtomicTable, key, { [field]: atomic.add(sign * amount) });
    };
    Object.assign(handle, { increment: shift(1), decrement: shift(-1) });
  }
  if (getTableMeta(tbl).kind === "local") {
    Object.defineProperty(handle, "stream", {
      enumerable: true,
      get: () => client.localStream(tbl as Table<Row, "local", any>),
    });
  }
  return handle;
}

export type DbInputEntry = AnyTableSource | AnyDbDecl;

export type MaterializedDbTables<TInput extends Record<string, DbInputEntry>> = {
  readonly [K in keyof TInput]: MaterializeDbDecl<TInput[K]>;
};

export function createDb<TInput extends Record<string, DbInputEntry>>(
  rawEntries: TInput,
): DbSchema<MaterializedDbTables<TInput>> &
  Omit<MaterializedDbTables<TInput>, keyof DbSchema<any>> {
  const resolved: Record<string, AnyTableSource> = {};
  for (const [alias, entry] of Object.entries(rawEntries)) {
    resolved[alias] = isDbDecl(entry) ? materializeDbDecl(alias, entry) : entry;
  }
  const tables = resolved as MaterializedDbTables<TInput>;
  assertNoDuplicateSourceIds(Object.entries(tables), "createDb");
  const tableList = Object.values(tables);
  const localTables: Array<AnyTableSource> = [];
  const serverTables: Array<Table<any, "server", any>> = [];
  const defaultLocalData: Record<string, readonly Record<string, unknown>[]> = {};

  for (const [alias, tbl] of Object.entries(tables)) {
    const meta = getSourceMeta(tbl, alias);
    if (meta.kind === "local") {
      localTables.push(tbl);
      if (isLocalSingleton(tbl)) {
        const s = getSingletonMeta(tbl);
        defaultLocalData[meta.name] = [{ ...s.initial, [meta.keyColumn]: s.key }];
      }
    } else {
      serverTables.push(tbl as Table<any, "server", any>);
    }
  }

  const bind = (client: IvmClient): BoundDb<MaterializedDbTables<TInput>> => {
    const out: Record<string, unknown> = {};
    for (const [alias, tbl] of Object.entries(tables)) {
      if (isNativeSource(tbl)) {
        out[alias] = client.resolveCollection(tbl, alias);
      } else if (isLocalSingleton(tbl)) {
        out[alias] = client.singleton(tbl);
      } else {
        out[alias] = bindTableHandle(client, tbl as Table<any, any, any>);
      }
    }
    return out as BoundDb<MaterializedDbTables<TInput>>;
  };

  const schema: DbSchema<MaterializedDbTables<TInput>> = {
    tables,
    tableList,
    localTables,
    serverTables,
    bind,
    relations(builder) {
      return attachRelations(schema, builder as any) as any;
    },
    actions(builder) {
      return defineCommands(schema, builder) as any;
    },
    withActions<TTree extends CommandTree>(commands: TTree) {
      const extended = Object.create(Object.getPrototypeOf(schema));
      Object.defineProperties(extended, Object.getOwnPropertyDescriptors(schema));
      Object.defineProperty(extended, "commands", {
        value: commands,
        enumerable: true,
        configurable: false,
      });
      Object.defineProperty(extended, "createClient", {
        value: (cfg: any) => {
          const client = schema.createClient(cfg);
          const boundActions = bindCommands(client, commands);
          Object.defineProperty(client, "a", {
            value: boundActions,
            enumerable: true,
            configurable: true,
          });
          return client;
        },
        enumerable: true,
        configurable: false,
      });
      return extended;
    },
    createClient<TOverrides extends Partial<Record<string, AnyCollection>> = Record<never, never>>(
      config: DbCreateClientConfig<MaterializedDbTables<TInput>, TOverrides>,
    ) {
      // Translate alias-keyed collection overrides to canonical sourceId keys too
      // so views referencing the same descriptor under a different alias receive the override!
      let normalizedOverrides: Record<string, AnyCollection> | undefined;
      if (config.collections) {
        normalizedOverrides = {};
        for (const [k, v] of Object.entries(config.collections)) {
          if (v === undefined) continue;
          normalizedOverrides[k] = v;
        }
        for (const [alias, tbl] of Object.entries(tables)) {
          if (!isNativeSource(tbl)) continue;
          const sid = getSourceId(tbl, alias);
          const byAlias = normalizedOverrides[alias];
          const byId = normalizedOverrides[sid];
          if (byAlias && byId && byAlias !== byId) {
            throw new Error(
              `createDb.createClient: conflicting overrides for "${sid}" (alias "${alias}").`,
            );
          }
          if (byAlias && !byId) normalizedOverrides[sid] = byAlias;
        }
      }

      const mergedLocalData = {
        ...defaultLocalData,
        ...(config.localData ?? {}),
      };
      const { collections: _ignoredOverrides, ...restConfig } = config;
      const client = createClient({
        ...restConfig,
        ...(normalizedOverrides ? { collections: normalizedOverrides } : {}),
        localTables: config.localTables ?? localTables,
        localData: mergedLocalData,
      });
      const db = bind(client);
      // Preserve exact ClientRuntime identity so WeakMap hydration access works intact.
      Object.defineProperty(client, "db", {
        value: db,
        enumerable: true,
        configurable: true,
      });

      // Auto-wire declarative `persist` on UIVM-owned local tables/singletons
      if (config.persist !== false) {
        const storage =
          config.persist && typeof config.persist === "object" ? config.persist : undefined;
        for (const tbl of localTables) {
          if (isNativeSource(tbl)) continue;
          const meta = getTableMeta(tbl);
          if (!meta.persist) continue;
          const handle = persistLocalTable(client, tbl as Table<any, "local", any>, {
            ...(typeof meta.persist === "string" ? { key: meta.persist } : {}),
            ...(storage ? { storage } : {}),
          });
          (client as unknown as { __ivmRegisterPersistence?: (name: string, h: typeof handle) => void })
            .__ivmRegisterPersistence?.(meta.name, handle);
          client.onDispose(() => handle.close());
        }
      }

      // Auto-wire declarative `broadcast` on local tables/singletons marked `broadcast: true`
      if (config.broadcast) {
        const opts: BroadcastLocalSyncOptions =
          typeof config.broadcast === "string"
            ? { channelName: config.broadcast }
            : typeof config.broadcast === "object"
              ? config.broadcast
              : {};
        const sync = attachBroadcastSync(client, opts);
        client.onDispose(() => sync.close());
      }

      return client as IvmClient & { readonly db: BoundDb<MaterializedDbTables<TInput>, TOverrides> };
    },
  };
  const reserved = new Set([
    "tables",
    "tableList",
    "localTables",
    "serverTables",
    "bind",
    "relations",
    "actions",
    "withActions",
    "createClient",
  ]);
  for (const [alias, tbl] of Object.entries(tables)) {
    if (!reserved.has(alias)) {
      Object.defineProperty(schema, alias, {
        value: tbl,
        enumerable: true,
        configurable: false,
      });
    }
  }
  return schema as DbSchema<MaterializedDbTables<TInput>> &
    Omit<MaterializedDbTables<TInput>, keyof DbSchema<any>>;
}

/** Declarative spelling of `createDb` — returns the exact same `DbSchema` object shape. */
export const defineDb = createDb;
