/**
 * Schema-first `createDb({ todos, comments, route })` ergonomic wrapper.
 *
 * Kept completely server-free so importing `createDb` from `@doeixd/uivm/client`
 * never pulls server code into browser bundles. Pass `db` directly to
 * `createServer({ tables: db, ... })` on the server or call `db.createClient(...)`
 * / `db.bind(client)` on the client.
 */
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

export interface BoundTableHandle<Row extends object> {
  insert(row: Row): TxResult;
  update(key: string, fn: (row: Readonly<Row>) => Row): TxResult;
  patch(key: string, partial: Partial<Row>): TxResult;
  upsert(row: Row): TxResult;
  delete(key: string): TxResult;
}

export type BoundDbEntry<T> = T extends LocalSingleton<infer State>
  ? SingletonHandle<State>
  : T extends Table<infer Row, any, any>
    ? BoundTableHandle<Row>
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
  /** Create a client with `localTables` & singleton seeds automatically wired, with `.db` attached. */
  createClient(
    config: Omit<ClientConfig, "localTables"> & { readonly localTables?: ClientConfig["localTables"] },
  ): IvmClient & { readonly db: BoundDb<TTables> };
}

export function bindTableHandle<Row extends object>(
  client: IvmClient,
  tbl: Table<Row, any, any>,
): BoundTableHandle<Row> {
  return {
    insert: (row) => client.tx.insert(tbl, row),
    update: (key, fn) => client.tx.update(tbl, key, fn),
    patch: (key, partial) => client.tx.patch(tbl, key, partial),
    upsert: (row) => client.tx.upsert(tbl, row),
    delete: (key) => client.tx.delete(tbl, key),
  };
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
      return client as IvmClient & { readonly db: BoundDb<TTables> };
    },
  };
}
