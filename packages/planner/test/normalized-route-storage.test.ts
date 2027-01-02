// @vitest-environment node
import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { normalizedIndexedDBRouteStorage } from "../src/pipeline/normalized-route-storage.js";
import type { RouteRow, RouteStorage } from "../src/route-storage.js";

let name: string;
let cache: RouteStorage;
beforeEach(() => {
  name = "normalized-routes-" + crypto.randomUUID();
  cache = normalizedIndexedDBRouteStorage(name);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await result(indexedDB.deleteDatabase(name));
});

function result<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function counts() {
  const db = await result(indexedDB.open(name));
  try {
    const stores = ["routes", "rows", "refs"];
    const tx = db.transaction(stores);
    const [routes, rows, refs] = await Promise.all(stores.map(key => result(tx.objectStore(key).count())));
    return { routes, rows, refs };
  } finally { db.close(); }
}

const issue: RouteRow = {
  table: "issues", key: "42",
  value: { title: "Fix login", meta: { priority: 2, tags: ["a", "b"], owner: null } },
};
const same: RouteRow = {
  ...issue, value: { meta: { owner: null, tags: ["a", "b"], priority: 2 }, title: "Fix login" },
};
const changed: RouteRow = {
  ...issue, value: { ...issue.value, meta: { priority: 2, tags: ["b", "a"], owner: null } },
};
const comment: RouteRow = { ...issue, table: "comments" };
const other: RouteRow = { ...issue, key: "43" };

function replace(route: string, puts = [issue], ttl = 86_400_000) {
  const savedAt = Date.now();
  return {
    type: "replace" as const, route, puts, deletes: [],
    record: {
      view: "issues", paramsKey: route, tables: ["issues", "comments"],
      savedAt, expiresAt: savedAt + ttl, hasMore: false,
    },
  };
}
const patch = (id: string, puts: RouteRow[], deletes: RouteRow[] = []) =>
  ({ ...replace(id, puts), type: "patch" as const, deletes });
const drop = (route: string) => ({ type: "drop" as const, route });
const read = async (namespace = "tab") =>
  Object.fromEntries((await cache.read(namespace)).map(({ record, rows }) => [record.paramsKey, rows]));

it("shares equal JSON rows even with reordered keys, forks on divergence and reuses the surviving version", async () => {
  await cache.apply("tab", [replace("list"), replace("detail", [same])]);
  expect(await counts()).toMatchObject({ routes: 2, rows: 1 });
  expect(await read()).toEqual({ list: [issue], detail: [issue] });
  await cache.apply("tab", [patch("detail", [changed])]);
  expect(await counts()).toMatchObject({ routes: 2, rows: 2 });
  expect(await read()).toEqual({ list: [issue], detail: [changed] });
  await cache.apply("tab", [patch("list", [structuredClone(changed)])]);
  expect(await counts()).toMatchObject({ routes: 2, rows: 1 });
  expect(await read()).toEqual({ list: [changed], detail: [changed] });
  await cache.apply("tab", [drop("detail")]);
  expect(await read()).toEqual({ list: [changed] });
  await cache.apply("tab", [drop("list")]);
  expect(await counts()).toEqual({ routes: 0, rows: 0, refs: 0 });
});

it("retains distinct table, key and projection identities as manifests are patched and replaced", async () => {
  const summary = { ...issue, value: { title: "Fix login" } };
  await cache.apply("tab", [replace("list", [issue, comment, other]), replace("detail"), replace("title", [summary])]);
  expect(await counts()).toMatchObject({ routes: 3, rows: 4 });
  await cache.apply("tab", [patch("list", [], [issue, comment])]);
  expect(await read()).toEqual({ list: [other], detail: [issue], title: [summary] });
  expect(await counts()).toMatchObject({ rows: 3 });
  await cache.apply("tab", [replace("list", [same]), drop("title"), patch("detail", [], [issue])]);
  expect(await read()).toEqual({ list: [issue], detail: [] });
  expect(await counts()).toMatchObject({ routes: 2, rows: 1 });
  await cache.apply("tab", [drop("list"), replace("list"), patch("list", [changed]), patch("list", [same])]);
  expect(await read()).toEqual({ list: [issue], detail: [] });
  expect(await counts()).toMatchObject({ routes: 2, rows: 1 });
  await cache.clear("tab");
  expect(await counts()).toEqual({ routes: 0, rows: 0, refs: 0 });
});

it("isolates physical rows and clears only the exact authorization namespace", async () => {
  await cache.apply("viewer", [replace("list"), replace("detail")]);
  await cache.apply("viewer:admin", [replace("list")]);
  expect(await counts()).toMatchObject({ routes: 3, rows: 2 });
  await cache.clear("viewer");
  expect(await read("viewer")).toEqual({});
  expect(await read("viewer:admin")).toEqual({ list: [issue] });
  expect(await counts()).toMatchObject({ routes: 1, rows: 1 });
});

it("sweeps abandoned tabs without removing shared live rows and rolls back stale mixed flushes", async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  await cache.apply("tab", [replace("old", [issue, other], 1000), replace("live")]);
  await cache.apply("abandoned", [replace("old", [issue], 1000)]);
  clock.mockReturnValue(now + 1001);
  const next = normalizedIndexedDBRouteStorage(name);
  await next.read("fresh-tab");
  expect(await read("abandoned")).toEqual({});
  expect(await read()).toEqual({ live: [issue] });
  expect(await counts()).toMatchObject({ routes: 1, rows: 1 });
  const before = await counts();
  await expect(cache.apply("tab", [
    patch("live", [changed]), replace("new", [comment]), patch("old", [other]),
  ])).rejects.toThrow();
  expect(await counts()).toEqual(before);
  expect(await read()).toEqual({ live: [issue] });
  await next.clear("tab");
  expect(await counts()).toEqual({ routes: 0, rows: 0, refs: 0 });
});

it("rejects an entire namespace read if a referenced row is missing", async () => {
  await cache.apply("tab", [replace("list", [issue], -1), replace("detail", [other], -1)]);
  const db = await result(indexedDB.open(name));
  try {
    const [key] = await result(db.transaction("rows").objectStore("rows").getAllKeys());
    await result(db.transaction("rows", "readwrite").objectStore("rows").delete(key!));
  } finally { db.close(); }
  await expect(cache.read("tab")).rejects.toThrow();
  const second = normalizedIndexedDBRouteStorage(name);
  await second.apply("other", [replace("safe")]);
  expect(await read("other")).toEqual({ safe: [issue] });
  await normalizedIndexedDBRouteStorage(name).clear("tab");
  expect(await read()).toEqual({});
});

it("rejects non-JSON values without aliasing or committing a partial patch", async () => {
  await cache.apply("tab", [replace("a"), replace("b")]);
  await expect(cache.apply("tab", [drop("a"), patch("b", [
    { ...issue, value: { created: new Date(0) } },
  ])])).rejects.toThrow(/JSON/);
  expect(await read()).toEqual({ a: [issue], b: [issue] });
});
