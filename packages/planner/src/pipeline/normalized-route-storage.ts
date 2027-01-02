import type { RouteRecord, RouteRow, RouteRowKey, RouteStorage, RouteStorageChange } from "../route-storage.js";

type Manifest = { route: string; record: RouteRecord; size: number };
type Ref = RouteRowKey & { route: string; id: string };
type Version = { id: string; value: RouteRow["value"]; count: number };
const stores = ["routes", "refs", "rows"];
const range = (...keys: string[]) => IDBKeyRange.bound(keys, [...keys, []], false, true);
function request<T>(req: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// Compare whole projections. A changed field, a missing field or a different
// child order needs a separate version. Never merge columns across queries.
function canonical(row: RouteRow["value"]) {
  function normalize(value: unknown): unknown {
    if (value === null || typeof value === "string" || typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value))) return value;
    if (Array.isArray(value)) return Array.from(value, normalize);
    if (typeof value !== "object" ||
        (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null))
      throw new TypeError("Expected JSON route data");
    return Object.fromEntries(Object.keys(value).sort().map(key =>
      [key, normalize((value as Record<string, unknown>)[key])]));
  }
  return JSON.stringify(normalize(row));
}

function openStore(name: string) {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(name, 1);
    let blocked = false;
    open.onblocked = () => {
      blocked = true;
      reject(new Error("Route storage upgrade blocked"));
    };
    open.onupgradeneeded = () => {
      if (blocked) return open.transaction!.abort();
      for (const store of stores) open.result.createObjectStore(store);
      open.transaction!.objectStore("routes").createIndex("expiry", "record.expiresAt");
    };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => blocked ? open.result.close() : resolve(open.result);
  });
}

function invalid(): never { throw new Error("Incomplete route storage baseline"); }

// Load each changed row's versions once, even if many queries in this flush
// refer to it. All awaits inside a transaction are IndexedDB requests.
async function applyChanges(tx: IDBTransaction, namespace: string, changes: readonly RouteStorageChange[]) {
  const routes = tx.objectStore("routes"), refs = tx.objectStore("refs"), rows = tx.objectStore("rows");
  const groups = new Map<string, RouteStorageChange[]>();
  for (const change of changes) {
    const group = groups.get(change.route) ?? [];
    group.push(change);
    groups.set(change.route, group);
  }
  const dirty = new Map<Version, string[]>();
  const buckets = new Map<string, Promise<Version[]>>();
  function bucket({ table, key }: RouteRowKey) {
    const name = JSON.stringify([table, key]);
    let values = buckets.get(name);
    if (!values) {
      values = request(rows.getAll(range(namespace, table, key)));
      buckets.set(name, values);
    }
    return values;
  }
  await Promise.all([...groups].map(async ([route, group]) => {
    const address = [namespace, route];
    let manifest: Manifest | undefined = await request(routes.get(address));
    for (const change of group) {
      if (change.type === "patch" && !manifest) invalid();
      const edits = new Map<string, RouteRowKey | RouteRow>();
      const identity = ({ table, key }: RouteRowKey) => JSON.stringify([table, key]);
      if (change.type !== "drop") {
        for (const row of change.deletes) edits.set(identity(row), { table: row.table, key: row.key });
        for (const row of change.puts) edits.set(identity(row), row);
      }
      const replace = change.type !== "patch";
      const old: Ref[] = replace
        ? await request(refs.getAll(range(...address)))
        : (await Promise.all([...edits.values()].map(row =>
          request(refs.get([...address, row.table, row.key]))))).filter(Boolean);
      let size = manifest?.size ?? 0;
      if (replace && old.length !== size) invalid();
      await Promise.all(old.map(async ref => {
        const versions = await bucket(ref);
        const prior = versions.find(v => v.id === ref.id);
        if (!prior || prior.count < 1) invalid();
        prior.count--;
        size--;
        refs.delete([...address, ref.table, ref.key]);
        dirty.set(prior, [namespace, ref.table, ref.key, prior.id]);
      }));
      if (change.type === "drop") {
        routes.delete(address);
        manifest = undefined;
        continue;
      }
      await Promise.all([...edits.values()].map(async row => {
        if (!("value" in row)) return;
        const { table, key, value } = row;
        const versions = await bucket(row);
        const json = canonical(value);
        let version = versions.find(v => canonical(v.value) === json);
        if (!version) {
          let i = versions.length;
          while (versions.some(v => v.id === JSON.stringify([table, key, i]))) i++;
          version = { id: JSON.stringify([table, key, i]), count: 0, value };
          versions.push(version);
        }
        version.count++;
        size++;
        dirty.set(version, [namespace, table, key, version.id]);
        refs.put({ route, table, key, id: version.id }, [...address, table, key]);
      }));
      manifest = { route, record: change.record, size };
      routes.put(manifest, address);
    }
  }));
  for (const [version, key] of dirty) {
    if (version.count) rows.put(version, key);
    else rows.delete(key);
  }
}

/** Opt-in normalized storage for JSON projections. Use a dedicated database
 * name and independent namespaces for concurrent writers. */
export function normalizedIndexedDBRouteStorage(name = "uivm-normalized-routes"): RouteStorage {
  let swept = false;
  async function run<T>(mode: IDBTransactionMode, work: (tx: IDBTransaction) => Promise<T>): Promise<T> {
    const db = await openStore(name);
    async function transaction<R>(mode: IDBTransactionMode, fn: (tx: IDBTransaction) => Promise<R>) {
      const tx = db.transaction(stores, mode);
      const done = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error("Route storage transaction aborted"));
      });
      try {
        const [result] = await Promise.all([fn(tx), done]);
        return result;
      } catch (error) {
        try { tx.abort(); } catch { /* Already aborted. */ }
        throw error;
      }
    }
    try {
      if (!swept) {
        await transaction("readwrite", async tx => {
          const expiry = tx.objectStore("routes").index("expiry");
          const expired = await request(expiry.getAllKeys(IDBKeyRange.upperBound(Date.now()), 256));
          const groups = new Map<string, RouteStorageChange[]>();
          for (const key of expired) {
            const [scope, route] = key as [string, string];
            const changes = groups.get(scope) ?? [];
            changes.push({ type: "drop", route });
            groups.set(scope, changes);
          }
          await Promise.all([...groups].map(([scope, changes]) => applyChanges(tx, scope, changes)));
        }).catch(() => {
          // A damaged expired record must not block another namespace or clear().
          // The aborted transaction preserves all counts for the next attempt.
        });
        swept = true;
      }
      return await transaction(mode, work);
    } finally { db.close(); }
  }
  return {
    read(namespace) {
      return run("readonly", async tx => {
        const [manifests, links, versions] = await Promise.all(stores.map(store =>
          request(tx.objectStore(store).getAll(range(namespace))))) as [Manifest[], Ref[], Version[]];
        const entries = new Map(manifests.map(m => [m.route, { record: m.record, rows: [] as RouteRow[] }]));
        const values = new Map(versions.map(v => [v.id, v]));
        for (const { route, table, key, id } of links) {
          const version = values.get(id), entry = entries.get(route);
          const [sourceTable, sourceKey] = JSON.parse(id);
          if (!entry || !version || --version.count < 0 || table !== sourceTable || key !== sourceKey) invalid();
          entry.rows.push({ table, key, value: version.value });
        }
        if (versions.some(v => v.count !== 0) ||
            manifests.some(m => entries.get(m.route)?.rows.length !== m.size)) invalid();
        return [...entries.values()];
      });
    },
    apply: (namespace, changes) => run("readwrite", tx => applyChanges(tx, namespace, changes)),
    clear: namespace => run("readwrite", async tx => {
      for (const store of stores) tx.objectStore(store).delete(range(namespace));
    }),
  };
}
