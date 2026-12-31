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

/** Lazy browser adapter. One transaction per flush writes only changed keys. */
export function indexedDBRouteStorage(name = "uivm-route-data"): RouteStorage {
  function transaction<T>(
    mode: IDBTransactionMode,
    enqueue: (routes: IDBObjectStore, rows: IDBObjectStore) => () => T,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const open = indexedDB.open(name, 1);
      open.onupgradeneeded = () => {
        open.result.createObjectStore("routes");
        open.result.createObjectStore("rows");
      };
      open.onerror = () => reject(open.error);
      let blocked = false;
      open.onblocked = () => {
        blocked = true;
        reject(new Error("Route storage upgrade blocked"));
      };
      open.onsuccess = () => {
        const db = open.result;
        let tx: IDBTransaction | undefined;
        try {
          if (blocked) return;
          tx = db.transaction(["routes", "rows"], mode);
          tx.onabort = () => reject(tx?.error ?? new Error("Route storage transaction aborted"));
          const result = enqueue(tx.objectStore("routes"), tx.objectStore("rows"));
          tx.oncomplete = () => {
            try { resolve(result()); }
            catch (error) { reject(error); }
          };
        } catch (error) {
          tx?.abort();
          reject(error);
        } finally {
          db.close();
        }
      };
    });
  }

  return {
    read(namespace) {
      return transaction("readonly", (routes, rows) => {
        const metadata = routes.getAll(prefix(namespace));
        const values = rows.getAll(prefix(namespace));
        return () => {
          const entries = new Map<string, { record: RouteRecord; rows: RouteRow[] }>();
          for (const { route, record } of metadata.result) entries.set(route, { record, rows: [] });
          for (const { route, row } of values.result) entries.get(route)?.rows.push(row);
          return [...entries.values()];
        };
      });
    },
    apply(namespace, changes) {
      return transaction("readwrite", (routes, rows) => {
        for (const change of changes) {
          const { route } = change;
          if (change.type !== "patch") rows.delete(prefix(namespace, route));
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
      return transaction("readwrite", (routes, rows) => {
        routes.delete(prefix(namespace));
        rows.delete(prefix(namespace));
        return () => {};
      });
    },
  };
}
