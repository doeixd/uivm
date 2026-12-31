import { DbClient, collectionOptions, localOnlyCollectionOptions, type SyncConfig } from "@tanstack/db";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { createDb } from "../src/db.js";
import { withCollectionMirror } from "../src/persistence.js";

type Item = { id: number; text: string };
const getKey = (row: Item) => row.id;

function memory() {
  const data = new Map<string, string>();
  return {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, raw: string) => { data.set(key, raw); }),
    removeItem: (key: string) => data.delete(key),
  };
}

describe("withCollectionMirror", () => {
  it("uses local defaults only once, even after deleting every row", async () => {
    const storage = memory();
    const items = collectionOptions("items", withCollectionMirror(
      () => localOnlyCollectionOptions<Item, number>({
        id: "items", getKey, initialData: [{ id: 1, text: "default" }, { id: 2, text: "remove" }],
      }), { storage, key: "defaults" },
    ));
    const first = new DbClient();
    const original = first.collection(items);
    await original.update(1, draft => { draft.text = "saved"; }).when("settled");
    await original.delete(2).when("settled");
    await first.cleanup();
    const second = new DbClient();
    const restored = second.collection(items);
    expect([...restored.base.values()]).toEqual([{ id: 1, text: "saved" }]);
    await restored.delete(1).when("settled");
    await second.cleanup();
    const third = new DbClient();
    expect(third.collection(items).base.size).toBe(0);
    await third.cleanup();
    expect(storage.setItem).toHaveBeenCalledTimes(2);
  });

  it("keeps descriptors lazy and local writes, deletes, typed keys and utilities intact", async () => {
    const storage = memory();
    const items = collectionOptions("items", withCollectionMirror(
      () => localOnlyCollectionOptions<Item, number>({ id: "items", getKey }),
      { storage, key: "alice:v1" },
    ));
    createDb({ items });
    expect(storage.getItem).not.toHaveBeenCalled();
    const first = new DbClient();
    const source = first.collection(items);
    expectTypeOf(source.utils.acceptMutations).toBeFunction();
    expectTypeOf(source.get).parameter(0).toEqualTypeOf<number>();
    await source.insert({ id: 1, text: "one" }).when("settled");
    await source.insert({ id: 2, text: "two" }).when("settled");
    await source.update(2, draft => { draft.text = "updated"; }).when("settled");
    await source.delete(1).when("settled");
    await first.cleanup();
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    const next = new DbClient();
    const restored = next.collection(items);
    expect(restored.get(1)).toBeUndefined();
    expect(restored.get(2)?.text).toBe("updated");
    expect(next.collection(items)).toBe(restored);
    await next.cleanup();
  });

  it("restores a preview without taking over readiness and replaces it on a full snapshot", async () => {
    const storage = memory();
    const cleanup = vi.fn();
    let api!: Parameters<SyncConfig<Item, number>["sync"]>[0];
    const items = collectionOptions("items", withCollectionMirror(() => ({
      startSync: true, getKey,
      sync: { sync(ctx: typeof api) { api = ctx; return { cleanup }; } },
    }), { key: "example", storage, writeDelayMs: 5 }));
    const first = new DbClient();
    first.collection(items);
    api.begin({ snapshot: true });
    api.write({ type: "insert", value: { id: 1, text: "old" } });
    api.commit();
    api.markReady();
    await vi.waitFor(() => expect(storage.setItem).toHaveBeenCalledTimes(1));
    await first.cleanup();
    const next = new DbClient();
    const live = next.collection(items);
    expect(live.base.get(1)?.text).toBe("old");
    expect(live.status).not.toBe("ready");
    api.begin({ snapshot: true });
    api.write({ type: "insert", value: { id: 2, text: "new" } });
    api.commit();
    api.markReady();
    expect(live.get(1)).toBeUndefined();
    expect(live.get(2)?.text).toBe("new");
    await next.cleanup();
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(storage.getItem("example")).not.toContain("old");
  });

  it("does not save an optimistic edit that the provider rejects", async () => {
    const storage = memory();
    let reject!: (err: Error) => void;
    const pending = new Promise<void>((_, fail) => { reject = fail; });
    const items = collectionOptions("items", withCollectionMirror(
      () => localOnlyCollectionOptions<Item, number>({
        id: "items", getKey, initialData: [{ id: 1, text: "original" }], onUpdate: () => pending,
      }), { key: "example", storage, writeDelayMs: 10 },
    ));
    const client = new DbClient();
    const live = client.collection(items);
    const tx = live.update(1, draft => { draft.text = "optimistic"; });
    expect(live.get(1)?.text).toBe("optimistic");
    await vi.waitFor(() => expect(storage.setItem).toHaveBeenCalled());
    expect(storage.getItem("example")).toContain("original");
    expect(storage.getItem("example")).not.toContain("optimistic");
    reject(Error("denied"));
    await expect(tx.when("settled")).rejects.toThrow("denied");
    await client.cleanup();
  });

  it("preserves the provider's commit receipt, ignores aborted writes and retires old callbacks", async () => {
    const storage = memory();
    let api!: Parameters<SyncConfig<Item, number>["sync"]>[0];
    const items = collectionOptions("items", withCollectionMirror(() => ({
      startSync: true, getKey,
      sync: { sync(ctx: typeof api) { api = ctx; ctx.markReady(); } },
    }), { key: "test", storage, writeDelayMs: 1 }));
    const client = new DbClient();
    const live = client.collection(items);
    const old = api;
    old.begin();
    old.write({ type: "insert", value: { id: 1, text: "cancelled" } });
    await expect(old.commit(AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
    await live.reload();
    old.begin();
    old.write({ type: "insert", value: { id: 2, text: "stale" } });
    old.commit();
    await client.cleanup();
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it("prefers SSR rows to an older mirror and tolerates quota errors", async () => {
    const storage = memory();
    storage.setItem("test", JSON.stringify({
      collectionId: "items", saved: Date.now(), rows: [{ key: 1, value: { id: 1, text: "old" } }],
    }));
    storage.setItem.mockImplementation(() => { throw Error("full"); });
    const client = new DbClient();
    client.applyCollectionChunk({
      collectionId: "items", rows: [{ key: 2, value: { id: 2, text: "new" } }],
    });
    const items = collectionOptions("items", withCollectionMirror(
      () => localOnlyCollectionOptions<Item, number>({ id: "items", getKey }),
      { key: "test", storage },
    ));
    const live = client.collection(items);
    expect(live.get(1)).toBeUndefined();
    expect(live.get(2)?.text).toBe("new");
    await live.insert({ id: 3, text: "local" }).when("settled");
    await client.cleanup();
    expect(storage.getItem("test")).toBeNull();
  });
});
