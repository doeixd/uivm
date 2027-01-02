// @vitest-environment node
import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { indexedDBRouteStorage } from "../src/route-storage.js";

let name: string;
beforeEach(() => { name = "routes-" + crypto.randomUUID(); });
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

function legacy() {
  const open = indexedDB.open(name, 1);
  open.onupgradeneeded = () => {
    open.result.createObjectStore("routes");
    open.result.createObjectStore("rows");
  };
  return result(open);
}

const row = { table: "issues", key: "1", value: { title: "saved" } };
const route = (id: string, expiresAt = Date.now() + 86_400_000) => ({
  type: "replace" as const, route: id,
  record: { view: "issues", paramsKey: id, savedAt: Date.now(), expiresAt, hasMore: false, tables: ["issues"] },
  puts: [row], deletes: [],
});

it("migrates v1 metadata, removing expired rows across namespaces without touching current prefixes", async () => {
  const db = await legacy();
  const tx = db.transaction(["routes", "rows"], "readwrite");
  const current = route("page2");
  for (const [namespace, entry] of [
    ["tab", route("page", Date.now() - 1)], ["tab", current], ["tab2", route("page")],
  ] as const) {
    tx.objectStore("routes").put({ record: entry.record, route: entry.route }, [namespace, entry.route]);
    tx.objectStore("rows").put({ row, route: entry.route }, [namespace, entry.route, row.table, row.key]);
  }
  db.close();
  const adapter = indexedDBRouteStorage(name);
  expect(await adapter.read("new-tab")).toEqual([]);
  expect(await adapter.read("tab")).toEqual([{ record: current.record, rows: [row] }]);
  expect(await adapter.read("tab2")).toHaveLength(1);
  const inspect = await result(indexedDB.open(name));
  try {
    expect(await result(inspect.transaction("rows").objectStore("rows").getAllKeys())).toEqual([
      ["tab", "page2", "issues", "1"], ["tab2", "page", "issues", "1"],
    ]);
  } finally { inspect.close(); }
});

it("bounds cleanup work per adapter and finishes the backlog on later opens", async () => {
  await indexedDBRouteStorage(name).apply("old", Array.from({ length: 257 }, (_, i) => route(String(i), i + 1)));
  const adapter = indexedDBRouteStorage(name);
  await adapter.read("other");
  expect((await adapter.read("old")).map(r => r.record.paramsKey)).toEqual(["256"]);
  expect(await indexedDBRouteStorage(name).read("old")).toEqual([]);
});

it("rejects a stale patch after a different tab reclaimed the baseline and rolls back the entire flush", async () => {
  const sleeping = indexedDBRouteStorage(name);
  const old = route("expired", 1);
  const keep = route("keep");
  await sleeping.apply("old-tab", [old, keep]);
  await indexedDBRouteStorage(name).read("new-tab");
  await expect(sleeping.apply("old-tab", [
    { type: "drop", route: keep.route },
    { ...route(old.route), type: "patch" },
  ])).rejects.toThrow(/aborted/);
  expect(await sleeping.read("old-tab")).toEqual([{ record: keep.record, rows: [row] }]);
  const next = route("expired");
  await sleeping.apply("old-tab", [next, { ...next, type: "patch", puts: [], deletes: [row] }]);
  expect((await sleeping.read("old-tab")).find(r => r.record.paramsKey === "expired")?.rows).toEqual([]);
});

it("rejects all blocked callers promptly and never replays their writes after a legacy tab closes", async () => {
  const db = await legacy();
  const adapter = indexedDBRouteStorage(name);
  try {
    await Promise.all([
      expect(adapter.read("tab")).rejects.toThrow(/blocked/),
      expect(adapter.apply("tab", [route("ignored")])).rejects.toThrow(/blocked/),
    ]);
    await expect(adapter.clear("tab")).rejects.toThrow(/blocked/);
  } finally { db.close(); }
  // A subsequent open queues behind the abandoned upgrade.
  const check = await result(indexedDB.open(name));
  check.close();
  expect(await adapter.read("tab")).toEqual([]);
});

it("does not pin a connection across concurrent operations or interfere with a newer schema", async () => {
  const adapter = indexedDBRouteStorage(name);
  await Promise.all([adapter.apply("a", [route("one")]), adapter.apply("b", [route("two")])]);
  const upgrade = await result(indexedDB.open(name, 3));
  upgrade.close();
  await expect(adapter.read("a")).rejects.toMatchObject({ name: "VersionError" });
  await expect(adapter.clear("b")).rejects.toMatchObject({ name: "VersionError" });
});

it("reports synchronous browser storage denial without attempting writes", async () => {
  const denied = new DOMException("disabled", "SecurityError");
  vi.spyOn(indexedDB, "open").mockImplementation(() => { throw denied; });
  const adapter = indexedDBRouteStorage(name);
  await expect(adapter.read("a")).rejects.toBe(denied);
  await expect(adapter.apply("a", [route("one")])).rejects.toBe(denied);
});
