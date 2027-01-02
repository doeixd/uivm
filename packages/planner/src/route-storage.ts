/** A namespace identifies a schema version and authorization scope. Each
 * route holds only the rows projected for that exact view and parameter set. */
export interface RouteRecord {
  readonly view: string;
  readonly paramsKey: string;
  readonly tables: readonly string[];
  readonly hasMore: boolean;
  readonly savedAt: number;
  readonly expiresAt: number;
}

export interface RouteRowKey {
  readonly table: string;
  readonly key: string;
}

export interface RouteRow extends RouteRowKey {
  readonly value: Record<string, unknown>;
}

export interface StoredRoute {
  readonly record: RouteRecord;
  readonly rows: readonly RouteRow[];
}

export type RouteStorageChange =
  | { readonly type: "drop"; readonly route: string }
  | {
      readonly type: "patch" | "replace";
      readonly route: string;
      readonly record: RouteRecord;
      readonly puts: readonly RouteRow[];
      readonly deletes: readonly RouteRowKey[];
    };

/** Apply metadata and its row edits atomically. A replace discards all prior
 * rows for the route. A drop removes both the rows and the metadata. */
export interface RouteStorage {
  read(namespace: string): Promise<readonly StoredRoute[]>;
  apply(namespace: string, changes: readonly RouteStorageChange[]): Promise<void>;
  clear(namespace: string): Promise<void>;
}

export function memoryRouteStorage(): RouteStorage {
  type Data = { record: RouteRecord; rows: Map<string, RouteRow> };
  const caches = new Map<string, Map<string, Data>>();
  const id = (row: RouteRowKey) => JSON.stringify([row.table, row.key]);
  return {
    async read(namespace) {
      return Array.from(caches.get(namespace)?.values() ?? [], entry =>
        structuredClone({ record: entry.record, rows: [...entry.rows.values()] }));
    },
    async apply(namespace, changes) {
      // Clone the delta before changing the cache so a clone error is atomic.
      const batch = structuredClone(changes);
      const cache = caches.get(namespace) ?? new Map<string, Data>();
      caches.set(namespace, cache);
      for (const change of batch) {
        if (change.type === "drop") {
          cache.delete(change.route);
          continue;
        }
        const rows = (change.type === "patch" && cache.get(change.route)?.rows) || new Map<string, RouteRow>();
        for (const row of change.deletes) rows.delete(id(row));
        for (const row of change.puts) rows.set(id(row), row);
        cache.set(change.route, { record: change.record, rows });
      }
    },
    async clear(namespace) { caches.delete(namespace); },
  };
}

// Every component following the prefix is a string. IndexedDB orders arrays
// after strings, so this upper bound includes precisely the matching keys.
const prefix = (...keys: string[]) => IDBKeyRange.bound(keys, [...keys, []], false, true);

/** Lazy browser adapter. One transaction per flush writes only changed keys.
 * A separate, bounded sweep on first open retires abandoned tab namespaces. */
export function indexedDBRouteStorage(name = "uivm-route-data"): RouteStorage {
  let opening: Promise<IDBDatabase> | undefined;
  let swept = false;
  const stores = ["routes", "rows"];

  function connect() {
    return new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open(name, 2);
      let blocked = false;
      open.onblocked = () => {
        blocked = true;
        reject(new Error("Route storage upgrade blocked"));
      };
      open.onupgradeneeded = ({ oldVersion }) => {
        if (blocked) return open.transaction!.abort();
        if (!oldVersion) for (const store of stores) open.result.createObjectStore(store);
        open.transaction!.objectStore("routes").createIndex("expiry", "record.expiresAt");
      };
      open.onerror = () => { opening = undefined; reject(open.error); };
      open.onsuccess = () => {
        opening = undefined;
        const db = open.result;
        if (blocked) return db.close();
        // All callers waiting on this open enqueue synchronously before close.
        resolve(db);
        queueMicrotask(() => db.close());
      };
    });
  }

  async function run<T>(
    mode: IDBTransactionMode,
    enqueue: (routes: IDBObjectStore, rows: IDBObjectStore) => () => T,
  ): Promise<T> {
    const db = await (opening ??= connect());
    if (!swept) {
      const gc = db.transaction(stores, "readwrite");
      const routes = gc.objectStore("routes");
      const expired = routes.index("expiry").getAllKeys(IDBKeyRange.upperBound(Date.now()), 256);
      expired.onsuccess = () => {
        for (const key of expired.result) {
          routes.delete(key);
          gc.objectStore("rows").delete(prefix(...key as string[]));
        }
      };
      swept = true;
      gc.onabort = () => { swept = false; };
    }
    const finish = await new Promise<() => T>((resolve, reject) => {
      const tx = db.transaction(stores, mode);
      tx.onabort = () => reject(tx.error ?? new Error("Route storage aborted"));
      try {
        const result = enqueue(tx.objectStore("routes"), tx.objectStore("rows"));
        tx.oncomplete = () => resolve(result);
      } catch (error) {
        tx.abort();
        reject(error);
      }
    });
    return finish();
  }

  return {
    read(namespace) {
      return run("readonly", (routes, rows) => {
        const range = prefix(namespace);
        const metadata = routes.getAll(range);
        const values = rows.getAll(range);
        return () => {
          const entries = new Map<string, { record: RouteRecord; rows: RouteRow[] }>();
          for (const { route, record } of metadata.result) entries.set(route, { record, rows: [] });
          for (const { route, row } of values.result) entries.get(route)?.rows.push(row);
          return [...entries.values()];
        };
      });
    },
    apply(namespace, changes) {
      return run("readwrite", (routes, rows) => {
        for (const change of changes) {
          const { route } = change;
          if (change.type !== "patch") rows.delete(prefix(namespace, route));
          else {
            // A sleeping tab can lose its baseline to expiration. A patch alone
            // would publish an incomplete route, so invalidate the whole flush.
            const base = routes.getKey([namespace, route]);
            base.onsuccess = () => { if (!base.result) routes.transaction.abort(); };
          }
          if (change.type === "drop") {
            routes.delete([namespace, route]);
            continue;
          }
          routes.put({ route, record: change.record }, [namespace, route]);
          for (const { table, key } of change.deletes) rows.delete([namespace, route, table, key]);
          for (const row of change.puts) rows.put({ route, row }, [namespace, route, row.table, row.key]);
        }
        return () => {};
      });
    },
    clear(namespace) {
      return run("readwrite", (routes, rows) => {
        const range = prefix(namespace);
        routes.delete(range);
        rows.delete(range);
        return () => {};
      });
    },
  };
}
