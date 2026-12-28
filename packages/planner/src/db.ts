/**
 * Schema-first `createDb({ todos, comments, route })` ergonomic wrapper.
 *
 * Kept completely server-free so importing `createDb` from `@doeixd/uivm/client`
 * never pulls server code into browser bundles. Pass `db` directly to
 * `createServer({ tables: db, ... })` on the server or call `db.createClient(...)`
 * / `db.bind(client)` on the client.
 */
import type { LiveStream } from "@doeixd/uivm-core";
import {
  getSingletonMeta,
  getTableMeta,
  isLocalSingleton,
  type LocalSingleton,
  type Table,
} from "./query.js";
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

export interface DbCreateClientConfig
  extends Omit<ClientConfig, "localTables"> {
  readonly localTables?: ClientConfig["localTables"];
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

export type BoundDbEntry<T> = T extends LocalSingleton<infer State>
  ? SingletonHandle<State>
  : T extends Table<infer Row, "local", infer InputRow>
    ? BoundLocalTableHandle<Row, InputRow>
    : T extends Table<infer Row, any, infer InputRow>
      ? BoundTableHandle<Row, InputRow>
      : never;

export type BoundDb<TTables extends Record<string, Table<any, any, any>>> = {
  readonly [K in keyof TTables]: BoundDbEntry<TTables[K]>;
};

export interface DbSchema<TTables extends Record<string, Table<any, any, any>>> {
  readonly tables: TTables;
  readonly tableList: ReadonlyArray<Table<any, any, any>>;
  readonly localTables: ReadonlyArray<Table<any, "local", any>>;
  readonly serverTables: ReadonlyArray<Table<any, "server", any>>;
  /** Bind table-scoped helpers (`db.todos.patch(...)`, `db.route.set(...)`) to an existing client. */
  bind(client: IvmClient): BoundDb<TTables>;
  /** Create a client with `localTables`, singleton seeds, `persist`, and `broadcast` automatically wired, with `.db` attached. */
  createClient(
    config: DbCreateClientConfig,
  ): IvmClient & { readonly db: BoundDb<TTables> };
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
  if (getTableMeta(tbl).kind === "local") {
    Object.defineProperty(handle, "stream", {
      enumerable: true,
      get: () => client.localStream(tbl as Table<Row, "local", any>),
    });
  }
  return handle;
}

export function createDb<TTables extends Record<string, Table<any, any, any>>>(
  tables: TTables,
): DbSchema<TTables> {
  const tableList = Object.values(tables);
  const localTables: Array<Table<any, "local", any>> = [];
  const serverTables: Array<Table<any, "server", any>> = [];
  const defaultLocalData: Record<string, readonly Record<string, unknown>[]> = {};

  for (const tbl of tableList) {
    const meta = getTableMeta(tbl);
    if (meta.kind === "local") {
      localTables.push(tbl as Table<any, "local", any>);
      if (isLocalSingleton(tbl)) {
        const s = getSingletonMeta(tbl);
        defaultLocalData[meta.name] = [{ ...s.initial, [meta.keyColumn]: s.key }];
      }
    } else {
      serverTables.push(tbl as Table<any, "server", any>);
    }
  }

  const bind = (client: IvmClient): BoundDb<TTables> => {
    const out: Record<string, unknown> = {};
    for (const [alias, tbl] of Object.entries(tables)) {
      out[alias] = isLocalSingleton(tbl) ? client.singleton(tbl) : bindTableHandle(client, tbl);
    }
    return out as BoundDb<TTables>;
  };

  return {
    tables,
    tableList,
    localTables,
    serverTables,
    bind,
    createClient(config) {
      const mergedLocalData = {
        ...defaultLocalData,
        ...(config.localData ?? {}),
      };
      const client = createClient({
        ...config,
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

      // Auto-wire declarative `persist` on local tables/singletons
      if (config.persist !== false) {
        const storage =
          config.persist && typeof config.persist === "object" ? config.persist : undefined;
        for (const tbl of localTables) {
          const meta = getTableMeta(tbl);
          if (!meta.persist) continue;
          const handle = persistLocalTable(client, tbl, {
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

      return client as IvmClient & { readonly db: BoundDb<TTables> };
    },
  };
}
