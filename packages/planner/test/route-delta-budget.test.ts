// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { eq, param, table } from "../src/query.js";
import { view } from "../src/view-builder.js";
import { createMemoryHarness } from "../src/testing.js";
import { persistRouteDeltas, type RouteDeltaOptions } from "../src/route-deltas.js";
import { memoryRouteStorage, type StoredRoute } from "../src/route-storage.js";

const tasks = table<{ id: string; team: string; title: string }>("tasks");
const list = view("teamTasks", {
  from: { tasks }, params: { team: param.string("a") },
  query: (q, t, p) => q.from({ t: t.tasks }).where(({ t }) => eq(t.team, p.team))
    .select(({ t }) => ({ id: t.id, title: t.title })).orderBy(({ t }) => t.id),
});
const data = ["a", "b", "c"].map(team => ({ id: team + "📌", team, title: "中\n\"😀" }));
const options = { key: "test", version: 1, scope: "user", views: [list.name], writeDelayMs: 60_000 };
const namespace = JSON.stringify([options.key, options.version, options.scope]);
const bytes = (r: StoredRoute) => new TextEncoder().encode(JSON.stringify(r)).length;
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dispose of cleanup.splice(0)) await dispose();
});

async function setup(settings: Partial<RouteDeltaOptions> = {}, seed = data) {
  const h = createMemoryHarness({ views: [list], tables: [tasks], initialData: { tasks: seed } });
  const adapter = settings.adapter ?? memoryRouteStorage();
  const cache = persistRouteDeltas(h.client, { ...options, ...settings, adapter });
  cleanup.push(async () => { cache.dispose(); await h.dispose(); });
  await cache.ready;
  const read = () => adapter.read(namespace);
  const mount = (team = "a") => h.client.mount(list, { params: { team } });
  const save = async () => { await h.flush(); await cache.flush(); return read(); };
  return { ...h, adapter, cache, mount, read, save };
}

async function baseline() {
  const h = await setup();
  h.mount();
  const [entry] = await h.save();
  h.cache.dispose();
  return { adapter: h.adapter, budget: bytes(entry!) };
}

describe("route delta byte budget", () => {
  it("requires positive, finite safe integers", async () => {
    const { client, adapter } = await setup();
    for (const maxBytes of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => persistRouteDeltas(client, { ...options, adapter, maxBytes })).toThrow(RangeError);
    }
  });

  it("charges UTF-8 metadata, escaped values and row keys exactly at the boundary", async () => {
    const { budget } = await baseline();
    const h = await setup({ maxBytes: budget });
    h.mount();
    const [stored] = await h.save();
    expect(bytes(stored!)).toBe(budget);
    expect(JSON.stringify(stored).length).toBeLessThan(budget - 1);
    const small = await setup({ maxBytes: budget - 1 });
    const live = small.mount();
    expect(await small.save()).toEqual([]);
    expect(live.first()?.title).toBe(data[0]!.title);
  });

  it.each([true, false])("prunes oversized disk entries before a preview (restore %s)", async restore => {
    const { adapter, budget } = await baseline();
    const h = await setup({ adapter, maxBytes: budget - 1, restore });
    expect(await h.read()).toEqual([]);
    expect(h.mount().loading()).toBe(true);
    expect(await h.save()).toEqual([]);
  });

  it("retains the newest complete route within aggregate byte, entry and lifetime bounds", async () => {
    const { budget } = await baseline();
    const now = vi.spyOn(Date, "now").mockReturnValue(1_900_000_000_000);
    const h = await setup({ maxEntries: 2, maxBytes: budget * 2, ttlMs: 100 });
    for (const team of ["a", "b", "c"]) {
      const mounted = h.mount(team);
      await h.flush();
      mounted.dispose();
      now.mockReturnValue(Date.now() + 1);
    }
    const saved = await h.save();
    expect(saved.map(e => e.rows[0]!.value.team).sort()).toEqual(["b", "c"]);
    h.cache.dispose();
    const next = await setup({ adapter: h.adapter, maxBytes: budget, maxEntries: 2 });
    expect((await next.read()).map(e => e.rows[0]!.value.team)).toEqual(["c"]);
    now.mockReturnValue(Date.now() + 101);
    expect(await next.save()).toEqual([]);
  });

  it("drops a growing route without leaking a partial preview and recovers when it shrinks", async () => {
    const { budget } = await baseline();
    const h = await setup({ maxBytes: budget, maxEntries: 1 });
    const mounted = h.mount();
    expect(await h.save()).toHaveLength(1);
    h.server.insert(tasks, { id: "extra", team: "a", title: "x".repeat(1000) });
    expect(await h.save()).toEqual([]);
    expect(mounted.count()).toBe(2);
    const encode = vi.spyOn(TextEncoder.prototype, "encode");
    await h.cache.flush();
    expect(encode.mock.calls.some(([arg]) => arg?.includes("extra"))).toBe(false);
    encode.mockRestore();
    h.server.delete(tasks, "extra");
    const [restored] = await h.save();
    expect(restored?.rows.map(r => r.value)).toEqual([data[0]]);
    h.server.update(tasks, data[0]!.id, { ...data[0]!, title: "x".repeat(1500) });
    expect(await h.save()).toEqual([]);
    mounted.dispose();
    expect(h.client.coverage(list).source).toBe("none");
    expect(h.mount().loading()).toBe(true);
  });

  it("charges edits and deletes without serializing unrelated rows or persisting pending edits", async () => {
    const stable = { id: "stable", team: "a", title: "NEVER_SERIALIZE_UNCHANGED" };
    const h = await setup({ maxBytes: 2048 }, [...data, stable]);
    h.mount();
    await h.save();
    const apply = vi.spyOn(h.adapter, "apply");
    const tx = h.client.tx.patch(tasks, data[0]!.id, { title: "updated" });
    await h.cache.flush();
    expect(apply).not.toHaveBeenCalled();
    await tx.settled;
    await h.flush();
    const encode = vi.spyOn(TextEncoder.prototype, "encode");
    await h.cache.flush();
    expect(encode.mock.calls.some(([arg]) => arg?.includes("updated"))).toBe(true);
    expect(encode.mock.calls.some(([arg]) => arg?.includes(stable.title))).toBe(false);
    expect(apply.mock.calls[0]![1]).toMatchObject([{ type: "patch", puts: [{ key: data[0]!.id }] }]);
    h.server.delete(tasks, data[0]!.id);
    await h.flush();
    encode.mockClear();
    await h.cache.flush();
    expect(encode.mock.calls.some(([arg]) => arg?.includes(stable.title))).toBe(false);
    expect((await h.read())[0]?.rows.map(r => r.value)).toEqual([stable]);
  });

  it("does not charge a skipped oversized active view against the entry count", async () => {
    const { budget } = await baseline();
    const h = await setup({ maxBytes: budget, maxEntries: 1 }, [...data, { id: "extra", team: "a", title: "large" }]);
    h.mount("a");
    h.mount("b");
    const [entry] = await h.save();
    expect(entry?.rows.map(r => r.value)).toEqual([data[1]]);
  });

  it("replaces a short visit before the first flush without losing untouched rows", async () => {
    const extra = { id: "extra", team: "a", title: "untouched" };
    const h = await setup({ maxBytes: 1024 }, [...data, extra]);
    const mounted = h.mount();
    await h.flush();
    mounted.dispose();
    const second = h.mount();
    await h.flush();
    h.server.update(tasks, data[0]!.id, { ...data[0]!, title: "updated" });
    await h.flush();
    second.dispose();
    const [stored] = await h.save();
    expect(stored?.rows.map(r => r.value)).toEqual([{ ...data[0], title: "updated" }, extra]);
  });

  it("evicts a stale disk preview when an oversized visit finishes before restore", async () => {
    const { adapter, budget } = await baseline();
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const read = adapter.read;
    adapter.read = async key => {
      const stored = await read(key);
      await gate;
      return stored;
    };
    const h = createMemoryHarness({
      views: [list], tables: [tasks],
      initialData: { tasks: [{ ...data[0]!, title: "x".repeat(500) }] },
    });
    const cache = persistRouteDeltas(h.client, { ...options, adapter, maxBytes: budget });
    cleanup.push(async () => { cache.dispose(); await h.dispose(); });
    const mounted = h.client.mount(list);
    await h.flush();
    mounted.dispose();
    resume();
    await cache.ready;
    expect(h.client.coverage(list).source).toBe("none");
    await cache.flush();
    expect(await read(namespace)).toEqual([]);
  });
});
