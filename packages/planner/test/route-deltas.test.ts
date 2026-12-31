import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";
import { createMemoryHarness, eq, param, table, view } from "../src/index.js";
import { indexedDBRouteStorage, memoryRouteStorage, persistRouteDeltas, type RouteStorage } from "../src/persistence.js";

const tasks = table<{ id: string; team: string; title: string }>("tasks", { key: "id" });
const list = view("teamTasks", {
  from: { tasks }, params: { team: param.string("a") },
  query: (q, t, p) => q.from({ tasks: t.tasks }).where(({ tasks: r }) => eq(r.team, p.team))
    .select(({ tasks: r }) => ({ id: r.id, title: r.title })).orderBy(({ tasks: r }) => r.id),
});
const page = view("teamPage", {
  from: { tasks }, params: { team: param.string("a") },
  query: (q, t, p) => q.from({ tasks: t.tasks }).where(({ tasks: r }) => eq(r.team, p.team))
    .select(({ tasks: r }) => ({ id: r.id, title: r.title })).orderBy(({ tasks: r }) => r.id).limit(2),
});
const data = ["1", "2", "3"].map(id => ({ id, title: "task " + id, team: "a" }));
const setup = (rows = data) => createMemoryHarness({ views: [list, page], tables: [tasks], initialData: { tasks: rows } });
const options = (adapter: RouteStorage) => ({
  adapter, key: "test", scope: "alice:member", version: 1, views: [list.name, page.name],
});

async function write(adapter: RouteStorage) {
  const h = setup();
  const cache = persistRouteDeltas(h.client, options(adapter));
  h.client.mount(list);
  await h.flush();
  await cache.flush();
  cache.dispose();
  await h.dispose();
}

describe("incremental route storage", () => {
  it("reconciles the initial snapshot before applying an overlapping parameter delta", async () => {
    const h = setup();
    const cache = persistRouteDeltas(h.client, options(memoryRouteStorage()));
    const first = h.client.mount(list);
    await h.flush();
    await cache.flush();
    first.dispose();
    const next = h.client.mount(list);
    expect(next.rows.keys()).toEqual(["1", "2", "3"]);
    next.updateParams(next.params());
    await h.flush();
    expect(next.rows.keys()).toEqual(["1", "2", "3"]);
    cache.dispose();
    await h.dispose();
  });

  it("captures short visits and confirmed deletes before the debounce fires", async () => {
    const h = setup();
    const cache = persistRouteDeltas(h.client, options(memoryRouteStorage()));
    const first = h.client.mount(list);
    await h.flush();
    first.dispose();
    await cache.flush();
    const next = h.client.mount(list);
    expect(next.rows.keys()).toEqual(["1", "2", "3"]);
    await h.flush();
    h.client.tx.delete(tasks, "1");
    await h.flush();
    next.dispose();
    await cache.flush();
    expect(h.client.mount(list).rows.keys()).toEqual(["2", "3"]);
    cache.dispose();
    await h.dispose();
  });

  it("waits for a reset before rebinding the same namespace", async () => {
    const h = setup();
    const opts = options(memoryRouteStorage());
    await write(opts.adapter);
    const first = persistRouteDeltas(h.client, opts);
    await first.ready;
    expect(h.client.coverage(list).source).toBe("hydration");
    h.client.resetSession();
    const next = persistRouteDeltas(h.client, opts);
    await next.ready;
    expect(h.client.mount(list).rows.keys()).toEqual([]);
    next.dispose();
    await h.dispose();
  });

  it("bounds storage across write-only sessions", async () => {
    const adapter = memoryRouteStorage();
    for (const team of ["a", "b", "c"]) {
      const h = setup();
      const cache = persistRouteDeltas(h.client, { ...options(adapter), restore: false, maxEntries: 1 });
      await cache.ready;
      expect(h.client.coverage(list).source).toBe("none");
      h.client.mount(list, { params: { team } });
      await h.flush();
      await cache.flush();
      expect(await adapter.read(JSON.stringify(["test", 1, "alice:member"]))).toHaveLength(1);
      cache.dispose();
      await h.dispose();
    }
  });

  it("reports cached coverage after live disposal without remounting or reading disk", async () => {
    const adapter = memoryRouteStorage();
    const h = setup();
    const cache = persistRouteDeltas(h.client, options(adapter));
    const mounted = h.client.mount(list);
    await h.flush();
    await cache.flush();
    mounted.dispose();
    const read = vi.spyOn(adapter, "read");
    expect(h.client.coverage(list)).toMatchObject({ source: "hydration", freshness: "stale", editable: false });
    expect(h.client.activeCuts()).toBe(0);
    expect(read).not.toHaveBeenCalled();
    cache.dispose();
    expect(h.client.coverage(list).state).toBe("absent");
    await h.dispose();
  });

  it("can seed an already-mounted loading cut and forgets its records after clear", async () => {
    const adapter = memoryRouteStorage();
    await write(adapter);
    const h = setup();
    const transport = vi.spyOn(h.transport.client, "send").mockImplementation(() => {});
    const cache = persistRouteDeltas(h.client, options(adapter));
    const mounted = h.client.mount(list);
    expect(mounted.loading()).toBe(true);
    await cache.ready;
    expect(mounted.rows.keys()).toEqual(["1", "2", "3"]);
    expect(mounted.coverage().freshness).toBe("warming");
    await cache.clear();
    mounted.dispose();
    expect(h.client.mount(list).loading()).toBe(true);
    transport.mockRestore();
    cache.dispose();
    await h.dispose();
  });

  it("keeps the declared window after expansion, including rows moving into the window", async () => {
    const adapter = memoryRouteStorage();
    const apply = vi.spyOn(adapter, "apply");
    const h = setup();
    const cache = persistRouteDeltas(h.client, options(adapter));
    const mounted = h.client.mount(page);
    await h.flush();
    mounted.loadMore(1);
    await h.flush();
    expect(mounted.count()).toBe(3);
    await cache.flush();
    expect(apply.mock.calls[0]![1][0]).toMatchObject({
      record: { hasMore: true }, puts: [{ key: "1" }, { key: "2" }],
    });
    h.client.tx.delete(tasks, "1");
    await h.flush();
    await cache.flush();
    expect(apply.mock.calls[1]![1][0]).toMatchObject({
      record: { hasMore: false }, puts: [{ key: "3" }], deletes: [{ key: "1" }],
    });
    cache.dispose();
    await h.dispose();
  });

  it("only writes changed confirmed keys and restores a cached route after its live cut is gone", async () => {
    const adapter = memoryRouteStorage();
    const apply = vi.spyOn(adapter, "apply");
    const h = setup();
    const cache = persistRouteDeltas(h.client, options(adapter));
    const mounted = h.client.mount(list);
    await h.flush();
    await cache.flush();
    expect(apply.mock.calls[0]![1][0]).toMatchObject({ type: "replace", puts: data.map(value => ({ value })) });
    await cache.flush();
    expect(apply).toHaveBeenCalledTimes(1);
    h.client.tx.patch(tasks, "2", { title: "edited" });
    await h.flush();
    await cache.flush();
    expect(apply.mock.calls[1]![1]).toMatchObject([{
      type: "patch", puts: [{ table: "tasks", key: "2", value: { title: "edited" } }], deletes: [],
    }]);
    h.client.tx.delete(tasks, "1");
    await h.flush();
    await cache.flush();
    expect(apply.mock.calls[2]![1]).toMatchObject([{
      type: "patch", puts: [], deletes: [{ table: "tasks", key: "1" }],
    }]);
    mounted.dispose();
    const reopened = h.client.mount(list);
    expect(reopened.loading()).toBe(false);
    expect(reopened.rows.keys()).toEqual(["2", "3"]);
    expect(reopened.first()?.title).toBe("edited");
    expect(reopened.coverage().freshness).toBe("warming");
    cache.dispose();
    await h.dispose();
  });

  it("restores exact parameters before the response and lets the first frame remove stale rows", async () => {
    const adapter = memoryRouteStorage();
    await write(adapter);
    const h = setup(data.slice(2));
    const cache = persistRouteDeltas(h.client, options(adapter));
    await cache.ready;
    expect(h.client.mount(list, { params: { team: "b" } }).loading()).toBe(true);
    const mounted = h.client.mount(list);
    expect(mounted.rows.keys()).toEqual(["1", "2", "3"]);
    await h.flush();
    expect(mounted.rows.keys()).toEqual(["3"]);
    await cache.flush();
    cache.dispose();
    await h.dispose();
  });

  it("does not resurrect a preview when an asynchronous read races a live frame or a session reset", async () => {
    for (const reset of [true, false]) {
      const adapter = memoryRouteStorage();
      await write(adapter);
      const read = adapter.read;
      const gate = Promise.withResolvers<void>();
      adapter.read = async key => {
        const snapshot = await read(key);
        await gate.promise;
        return snapshot;
      };
      const h = setup([]);
      const cache = persistRouteDeltas(h.client, options(adapter));
      const mounted = h.client.mount(list);
      await h.flush();
      if (reset) h.client.resetSession();
      gate.resolve();
      await cache.ready;
      expect(mounted.count()).toBe(0);
      if (reset) {
        await cache.flush();
        const again = setup();
        const reload = persistRouteDeltas(again.client, options(adapter));
        await reload.ready;
        expect(again.client.mount(list).loading()).toBe(true);
        reload.dispose();
        await again.dispose();
      }
      cache.dispose();
      await h.dispose();
    }
  });

  it("respects scope, schema version, view allowlist and expiry", async () => {
    const adapter = memoryRouteStorage();
    await write(adapter);
    for (const override of [{ scope: "bob:member" }, { version: 2 }, { restore: false }, { views: [] }]) {
      const h = setup();
      const cache = persistRouteDeltas(h.client, { ...options(adapter), ...override });
      await cache.ready;
      expect(h.client.mount(list).loading()).toBe(true);
      cache.dispose();
      await h.dispose();
    }
    await write(adapter);
    const h = setup();
    const cache = persistRouteDeltas(h.client, { ...options(adapter), ttlMs: 10 });
    await cache.ready;
    await new Promise(resolve => setTimeout(resolve, 15));
    expect(h.client.mount(list).loading()).toBe(true);
    cache.dispose();
    await h.dispose();
  });

  it("treats persistence failures as cache misses", async () => {
    const adapter = memoryRouteStorage();
    adapter.apply = async () => { throw Error("quota"); };
    const onError = vi.fn();
    const h = setup();
    const cache = persistRouteDeltas(h.client, { ...options(adapter), onError });
    const mounted = h.client.mount(list);
    await h.flush();
    await cache.flush();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "quota" }));
    expect(mounted.count()).toBe(3);
    cache.dispose();
    await h.dispose();
  });

  it("persists isolated records and deletes through IndexedDB transactions", async () => {
    const name = "route-adapter-test-" + crypto.randomUUID();
    const adapter = indexedDBRouteStorage(name);
    const record = { view: "tasks", paramsKey: "{}", tables: ["tasks"], savedAt: 1, expiresAt: 2, hasMore: false };
    const row = { key: "1", table: "tasks", value: data[0]! };
    const seed = { type: "replace", route: "list", record, puts: [row], deletes: [] } as const;
    try {
      await adapter.apply("a", [seed]);
      await adapter.apply("b", [seed]);
      await adapter.apply("a", [{ ...seed, type: "patch", puts: [], deletes: [row] }]);
      expect(await adapter.read("a")).toEqual([{ record, rows: [] }]);
      await adapter.clear("a");
      expect(await adapter.read("a")).toEqual([]);
      expect(await adapter.read("b")).toEqual([{ record, rows: [row] }]);
      await adapter.apply("b", [{ type: "drop", route: "list" }]);
      expect(await adapter.read("b")).toEqual([]);
    } finally { indexedDB.deleteDatabase(name); }
  });
});
