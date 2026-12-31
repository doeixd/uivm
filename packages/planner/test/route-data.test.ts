import { describe, expect, it, vi } from "vitest";
import { createMemoryHarness, eq, param, table, view } from "../src/index.js";
import { captureRouteData, persistRouteData, restoreRouteData } from "../src/router.js";

const tasks = table<{ id: string; projectId: string; title: string }>("tasks", { key: "id" });
const list = view("list", {
  from: { tasks },
  params: { projectId: param.string("a") },
  query: (q, t, p) => q.from({ tasks: t.tasks })
    .where(({ tasks: row }) => eq(row.projectId, p.projectId))
    .select(({ tasks: row }) => ({ id: row.id, title: row.title }))
    .orderBy(({ tasks: row }) => row.id).limit(2),
});
const rows = ["1", "2", "3"].map(id => ({ id, projectId: "a", title: "task " + id }));
const setup = (initial = rows) => createMemoryHarness({
  views: [list], tables: [tasks], initialData: { tasks: initial },
});
function adapter() {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: vi.fn((k: string, v: string) => { data.set(k, v); }),
    removeItem: (k: string) => { data.delete(k); },
  };
}

describe("confirmed route data", () => {
  it("preserves an outstanding preview across partial reloads without renewing its TTL", async () => {
    const storage = adapter();
    const opts = { storage, views: ["list"], key: "reload", ttlMs: 60_000 };
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      for (const elapsed of [0, 40_000, 50_000, 65_000]) {
        clock.mockReturnValue(start + elapsed);
        const h = setup();
        const cache = persistRouteData(h.client, opts);
        const fast = h.client.mount(list, { params: { projectId: "b" } });
        expect(fast.loading()).toBe(elapsed === 0);
        await h.flush();
        const slow = h.client.mount(list, { params: { projectId: "a" } });
        expect(slow.loading()).toBe(elapsed === 0 || elapsed >= opts.ttlMs);
        if (!slow.loading()) expect(slow.rows.keys()).toEqual(["1", "2"]);
        if (elapsed === 0) await h.flush();
        cache.flush();
        cache.dispose();
        await h.dispose();
      }
    } finally { clock.mockRestore(); }
  });

  it("restores an exact parameter window before the network and reconciles changes and removals", async () => {
    const storage = adapter();
    const opts = { storage, views: ["list"], key: "v1:user1" };
    const old = setup();
    const cache = persistRouteData(old.client, opts);
    const a = old.client.mount(list, { params: { projectId: "a" } });
    await old.flush();
    a.loadMore(1);
    await old.flush();
    expect(a.count()).toBe(3);
    cache.flush();
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    cache.dispose();
    await old.dispose();

    const next = setup([{ ...rows[1]!, title: "changed" }]);
    const reload = persistRouteData(next.client, opts);
    expect(next.client.coverage(list, { projectId: "a" })).toMatchObject({
      state: "partial", source: "hydration", freshness: "stale", editable: false,
    });
    expect(next.client.coverage(list, { projectId: "b" }).state).toBe("absent");
    expect(next.client.activeCuts()).toBe(0);
    const other = next.client.mount(list, { params: { projectId: "b" } });
    expect(other.loading()).toBe(true);
    const same = next.client.mount(list, { params: { projectId: "a" } });
    expect(same.loading()).toBe(false);
    expect(same.rows.keys()).toEqual(["1", "2"]);
    expect(same.hasMore()).toBe(true);
    expect(same.coverage().freshness).toBe("warming");
    await next.flush();
    expect(same.rows.keys()).toEqual(["2"]);
    expect(same.first()?.title).toBe("changed");
    expect(same.hasMore()).toBe(false);
    expect(other.count()).toBe(0);
    next.client.resetSession();
    expect(storage.getItem(opts.key)).toBeNull();
    reload.dispose();
    await next.dispose();
  });

  it("coalesces confirmed frames and respects key, view, size and expiry boundaries", async () => {
    const storage = adapter();
    const opts = { storage, key: "v1", views: ["list"], writeDelayMs: 40 };
    const old = setup();
    const cache = persistRouteData(old.client, opts);
    old.client.mount(list, { params: { projectId: "a" } });
    old.client.mount(list, { params: { projectId: "b" } });
    await old.flush();
    await vi.waitFor(() => expect(storage.setItem).toHaveBeenCalledTimes(1));
    cache.dispose();
    await old.dispose();
    const original = storage.getItem(opts.key)!;
    for (const overrides of [{ key: "v2" }, { restore: false }, { views: [] }, { ttlMs: 0 }, { maxChars: 5 }]) {
      storage.setItem(opts.key, original);
      const next = setup();
      const reload = persistRouteData(next.client, { ...opts, ...overrides });
      expect(next.client.mount(list).loading()).toBe(true);
      reload.dispose();
      await next.dispose();
    }
  });

  it("excludes pending writes and forgets unused snapshots on reset", async () => {
    const h = setup();
    h.client.mount(list);
    await h.flush();
    const saved = captureRouteData(h.client, { views: ["list"] });
    expect(saved).toHaveLength(1);
    h.client.tx.patch(tasks, "1", { title: "unsaved" });
    expect(captureRouteData(h.client, { views: ["list"] })).toEqual([]);
    await h.flush();
    await h.dispose();
    const next = setup();
    const stop = restoreRouteData(next.client, saved);
    next.client.resetSession();
    expect(next.client.mount(list).loading()).toBe(true);
    stop();
    await next.dispose();
  });

  it("keeps storage exceptions and broken JSON out of the foreground path", async () => {
    const h = setup();
    const cache = persistRouteData(h.client, {
      key: "broken", views: ["list"],
      storage: { getItem: () => "{", setItem() { throw Error("quota"); } },
    });
    const mounted = h.client.mount(list);
    await h.flush();
    cache.flush();
    expect(mounted.count()).toBe(2);
    cache.dispose();
    await h.dispose();
  });
});
