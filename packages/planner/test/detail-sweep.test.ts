import { describe, expect, it, vi } from "vitest";
import { and, createMemoryHarness, defineListDetail, eq, param, table, view } from "../src/index.js";
import { bindNavigationWarming } from "../src/navigation-warming.js";
import { bindDetailSweep } from "../src/detail-sweep.js";

const tasks = table<{ id: string; team: string }>("tasks", { key: "id" });
const list = view("teamIndex", {
  from: { tasks }, params: { team: param.string("a") },
  query: (q, t, p) => q.from({ tasks: t.tasks }).where(({ tasks: r }) => eq(r.team, p.team))
    .select(({ tasks: r }) => ({ id: r.id, team: r.team })).orderBy(({ tasks: r }) => r.id),
});
const detail = view("task", {
  from: { tasks }, params: { team: param.string("a"), taskId: param.string("") },
  query: (q, t, p) => q.from({ tasks: t.tasks })
    .where(({ tasks: r }) => and(eq(r.team, p.team), eq(r.id, p.taskId)))
    .select(({ tasks: r }) => ({ id: r.id, team: r.team })),
});
const nav = defineListDetail({ list, detail, params: row => ({ team: row.team, taskId: row.id }) });

describe("detail sweep", () => {
  it("drops previous scopes on reset without bypassing an active cooldown", async () => {
    const h = grouped();
    const route = { id: "tasks", path: "/:team", views: [list] };
    const binding = bindNavigationWarming(h.client, {
      routes: [route], destinations: ["tasks"], navigation: nav, warm: "auto",
      sweep: { maxScopes: 2, maxRows: 2, batchSize: 1, settleMs: 1, ttlMs: 30_000 },
    });
    const match = { id: "tasks", chain: [{ route }], params: { team: "a" } } as Parameters<typeof binding.update>[0];
    try {
      const calls = vi.spyOn(h.client, "demand");
      binding.clear({ cooldownMs: 40 });
      binding.update(match, ["b"]);
      h.client.resetSession();
      binding.update(match, ["c"]);
      expect(calls).not.toHaveBeenCalled();
      await new Promise(resolve => setTimeout(resolve, 80));
      expect(calls).toHaveBeenCalledTimes(1);
      expect(calls.mock.calls[0]?.[1]).toEqual({ team: "c" });
    } finally { binding.dispose(); await h.dispose(); }
  });

  it("reserves an estimated pass budget across pipelined requests and releases it on reset", async () => {
    const h = grouped();
    const sweep = bindDetailSweep(h.client, nav, {
      maxScopes: 1, maxRows: 5, batchSize: 2, pipeline: 3, targetBatchBytes: 2000,
      maxBytes: 1000, settleMs: 1, ttlMs: 30_000,
    }, "auto");
    try {
      h.client.mount(list);
      await h.flush();
      const calls = vi.spyOn(h.client, "demand");
      sweep.update("a", "a2", []);
      await vi.waitFor(() => expect(sweep.inspect()?.transfers).toBe(1));
      expect(calls).toHaveBeenCalledTimes(1);
      expect(calls.mock.calls[0]?.[1]?.["__uivm_route.taskId"]).toEqual(["a1"]);
      expect(sweep.inspect()?.reserved).toBe(0);
      expect(h.client.inspect().warming).toEqual([sweep.inspect()]);
      h.client.resetSession();
      expect(sweep.inspect()).toMatchObject({ transfers: 0, reserved: 0, remainingBytes: 1000 });
    } finally {
      sweep.dispose();
      expect(h.client.inspect().warming).toBeUndefined();
      await h.dispose();
    }
  });

  it("keeps a scheduler budget stop across mode changes until the next pass", async () => {
    const h = grouped();
    const sweep = bindDetailSweep(h.client, nav, {
      maxScopes: 1, maxRows: 2, batchSize: 1, settleMs: 1, ttlMs: 30_000,
    }, "auto");
    try {
      h.client.mount(list);
      await h.flush();
      vi.useFakeTimers();
      const calls = vi.spyOn(h.client, "demand").mockReturnValue({
        status: { get: () => ({ state: "completed" }), subscribe: () => () => {} },
        done: Promise.resolve({ state: "completed", reason: "budget" }),
      } as unknown as ReturnType<typeof h.client.demand>);
      sweep.update("a", "a2", []);
      await vi.advanceTimersByTimeAsync(10);
      sweep.setMode("observe");
      await vi.advanceTimersByTimeAsync(10);
      expect(calls).toHaveBeenCalledTimes(1);
      sweep.update("a", "a3", []);
      await vi.advanceTimersByTimeAsync(10);
      expect(calls).toHaveBeenCalledTimes(2);
    } finally { sweep.dispose(); vi.useRealTimers(); await h.dispose(); }
  });

  it("resumes a rate-limited pass without another frame or route update", async () => {
    const h = grouped();
    const sweep = bindDetailSweep(h.client, nav, {
      maxScopes: 1, maxRows: 2, batchSize: 2, pipeline: 2, targetBatchBytes: 4000,
      maxBytesPerSecond: 2000, settleMs: 1, ttlMs: 30_000,
    }, "observe");
    try {
      h.client.mount(list);
      await h.flush();
      const calls = vi.spyOn(h.client, "demand");
      sweep.update("a", "a2", []);
      await vi.waitFor(() => expect(sweep.inspect()?.transfers).toBe(2), { timeout: 2500 });
      expect(calls.mock.calls.map(([, p]) => p?.["__uivm_route.taskId"])).toEqual([["a1"], ["a3"]]);
      expect(sweep.inspect()?.estimatedBytes).toBeGreaterThan(0);
    } finally { sweep.dispose(); await h.dispose(); }
  });

  it("credits the actual batch member once even when navigating back and accounts for unused members", async () => {
    const h = grouped();
    const sweep = bindDetailSweep(h.client, nav, {
      maxScopes: 1, maxRows: 2, batchSize: 2, settleMs: 1, ttlMs: 400,
    }, "observe");
    try {
      h.client.mount(list);
      await h.flush();
      sweep.update("a", "a2", []);
      await vi.waitFor(() => expect(sweep.inspect()?.transfers).toBe(1));
      sweep.update("", "", []);
      for (let i = 0; i < 2; i++) {
        const page = h.client.mount(detail, { params: { team: "a", taskId: "a1" } });
        expect(page.loading()).toBe(false);
        page.dispose();
      }
      expect(sweep.inspect()?.buckets.adjacent).toMatchObject({ used: 1, samples: 1 });
      await vi.waitFor(() => expect(sweep.inspect()?.buckets.adjacent).toMatchObject({ used: 1, samples: 2 }));
      expect(JSON.stringify(sweep.inspect())).not.toContain("a1");
    } finally { sweep.dispose(); await h.dispose(); }
  });

  function grouped() {
    return createMemoryHarness({
      tables: [tasks], views: [list, detail],
      initialData: { tasks: ["a1", "a2", "a3"].map(id => ({ id, team: "a" })) },
      client: { scheduler: { background: { batch: { views: [detail], maxKeys: 2 } } } },
    });
  }
  const one = { team: "a", taskId: "a1" }, two = { team: "a", taskId: "a2" };

  it("resumes when an adjacent demand is released without a frame", async () => {
    const h = grouped();
    const send = h.transport.client.send.bind(h.transport.client);
    vi.spyOn(h.transport.client, "send").mockImplementation(msg => {
      if (msg.type === "subscribe" && msg.view === detail.name && msg.priority === "user-visible") return;
      return send(msg);
    });
    const sweep = bindDetailSweep(h.client, nav, {
      maxScopes: 1, maxRows: 3, batchSize: 2, settleMs: 1, ttlMs: 30_000,
    });
    try {
      h.client.mount(list);
      await h.flush();
      const pending = h.client.demand(detail, two, { priority: "user-visible" });
      await h.flush();
      sweep.update("a", "a1", []);
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(h.client.activeCuts()).toBe(2);
      pending.release();
      await vi.waitFor(() => expect(h.client.coverage(detail, two).state).toBe("complete"));
    } finally { sweep.dispose(); await h.dispose(); }
  });

  it("preserves cancellation during a sibling dispatch callback", async () => {
    const h = grouped();
    try {
      const a = h.client.demand(detail, one), b = h.client.demand(detail, two);
      a.status.subscribe(s => { if (s.state === "running") b.release(); });
      await h.flush();
      expect((await b.done).state).toBe("cancelled");
      expect(b.status.get().state).toBe("cancelled");
    } finally { await h.dispose(); }
  });

  it("renews the physical batch when a member requests longer retention", async () => {
    const h = grouped();
    try {
      await h.client.demand(detail, { team: "a", taskId: ["a1", "a2"] }, { ttlMs: 100 }).done;
      await h.client.demand(detail, one, { ttlMs: 30_000 }).done;
      await new Promise(resolve => setTimeout(resolve, 180));
      expect(h.client.coverage(detail, one)).toMatchObject({ state: "complete", source: "batch" });
      expect(h.client.activeCuts()).toBe(1);
    } finally { await h.dispose(); }
  });

  it("credits narrowed batch transfers once and excludes them from eviction waste", async () => {
    const h = grouped();
    try {
      await Promise.all([one, two].map(params => h.client.demand(detail, params, { ttlMs: 150 }).done));
      const bytes = h.client.inspect().scheduler.metrics.totalBytesMeasured;
      expect(bytes).toBeGreaterThan(0);
      for (const params of [one, two]) expect(h.client.mount(detail, { params }).loading()).toBe(false);
      await vi.waitFor(() => expect(h.client.activeCuts()).toBe(2));
      expect(h.client.inspect().scheduler.metrics).toMatchObject({ prefetchedBytesUsed: bytes, prefetchedBytesWasted: 0 });
    } finally { await h.dispose(); }
  });

  it("shrinks subsequent batches after measuring an oversized response", async () => {
    const h = createMemoryHarness({ tables: [tasks], views: [list, detail], initialData: {
      tasks: ["a1", "a2", "a3", "a4", "a5", "a6"].map(id => ({ id, team: "a" })),
    } });
    const sweep = bindDetailSweep(h.client, nav, {
      maxScopes: 1, maxRows: 5, batchSize: 3, targetBatchBytes: 1, settleMs: 1, ttlMs: 30_000,
    });
    try {
      h.client.mount(list);
      await h.flush();
      const requests = vi.spyOn(h.client, "demand");
      sweep.update("a", "a3", []);
      await vi.waitFor(() => expect(requests.mock.calls.map(([, p]) => p?.["__uivm_route.taskId"]))
        .toEqual([["a2", "a4", "a1"], ["a5"], ["a6"]]));
    } finally {
      sweep.dispose();
      await h.dispose();
    }
  });

  it("does not count the same retained bytes on every back navigation", async () => {
    const h = createMemoryHarness({ tables: [tasks], views: [list, detail],
      initialData: { tasks: [{ id: "1", team: "a" }] } });
    try {
      await h.client.demand(list, { team: "a" }).done;
      for (let i = 0; i < 5; i++) {
        const page = h.client.mount(list);
        expect(page.count()).toBe(1);
        h.client.park(page, { ttlMs: 30000 });
      }
      const metrics = h.client.inspect().scheduler.metrics;
      expect(metrics.prefetchedBytesUsed).toBeGreaterThan(0);
      expect(metrics.prefetchedBytesUsed + metrics.prefetchedBytesWasted).toBeLessThanOrEqual(metrics.totalBytesMeasured);
    } finally { await h.dispose(); }
  });

  it("coalesces compatible demands by team, preserves ownership and reuses every batch member", async () => {
    const h = createMemoryHarness({
      tables: [tasks], views: [list, detail],
      initialData: { tasks: ["a1", "a2", "a3", "b1"].map(id => ({ id, team: id[0]! })) },
      client: { scheduler: { background: { batch: { views: [detail], maxKeys: 2 } } } },
    });
    try {
      const hold = h.client.acquireForegroundHold("editing");
      const demand = (taskId: string) => h.client.demand(detail, { taskId, team: taskId[0] });
      const [a, b, c, other] = ["a1", "a2", "a3", "b1"].map(demand);
      await Promise.resolve();
      expect(h.client.inspect().scheduler.jobs).toHaveLength(4);
      const duplicate = demand("a2");
      a!.release();
      expect((await a!.done).state).toBe("cancelled");
      b!.promote();
      expect(h.client.inspect().scheduler.jobs.find(j => j.id === b!.id)).toMatchObject({
        effectivePriority: "user-visible", demandReason: "manual",
      });
      await h.flush();
      expect(h.client.inspect().activeCuts).toHaveLength(1);
      expect(h.client.coverage(detail, { team: "a", taskId: "a2" })).toMatchObject({
        source: "batch", state: "complete", editable: true,
      });
      hold();
      await Promise.all([b!, c!, other!, duplicate].map(handle => handle.done));
      expect(h.client.inspect().activeCuts).toHaveLength(3);
      await demand("a2").done;
      expect(h.client.inspect().activeCuts).toHaveLength(3);
      h.client.resetSession();
      expect(h.client.coverage(detail, { team: "a", taskId: "a2" }).state).toBe("absent");
    } finally { await h.dispose(); }
  });

  it("revisits expired batches while reading and stops after leaving the route", async () => {
    const h = createMemoryHarness({ tables: [tasks], views: [list, detail], initialData: {
      tasks: ["a1", "a2", "a3"].map(id => ({ id, team: "a" })),
    } });
    const sweep = bindDetailSweep(h.client, nav, {
      maxScopes: 1, maxRows: 2, batchSize: 2, settleMs: 10, ttlMs: 150,
    });
    try {
      h.client.mount(list);
      await h.flush();
      const preload = vi.spyOn(h.client, "preload");
      sweep.update("a", "a1", ["a", "b"]);
      await vi.waitFor(() => expect(preload.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 2000 });
      sweep.update("", "", []);
      const total = preload.mock.calls.length;
      await new Promise(resolve => setTimeout(resolve, 250));
      expect(preload).toHaveBeenCalledTimes(total);
    } finally {
      sweep.dispose();
      await h.dispose();
    }
  });

  it("infers non-Pulse keys, stays inside the allowed scopes and caps the final batch", async () => {
    const h = createMemoryHarness({ tables: [tasks], views: [list, detail], initialData: {
      tasks: ["a", "b", "c"].flatMap(team => [1, 2, 3, 4, 5].map(i => ({ id: team + i, team }))),
    } });
    const sweep = bindDetailSweep(h.client, nav, {
      maxScopes: 2, maxRows: 7, batchSize: 3, settleMs: 5, ttlMs: 30000,
    });
    try {
      h.client.mount(list);
      await h.flush();
      const preload = vi.spyOn(h.client, "preload");
      sweep.update("a", "a3", ["a", "b", "c"]);
      const batches = () => preload.mock.calls.map(([, params]) => params);
      await vi.waitFor(() => expect(batches()).toHaveLength(4));
      expect(batches()).toEqual([
        { "__uivm_route.team": "a", "__uivm_route.taskId": ["a2", "a4", "a1"] },
        { "__uivm_route.team": "a", "__uivm_route.taskId": ["a5"] },
        { "__uivm_route.team": "b" },
        { "__uivm_route.team": "b", "__uivm_route.taskId": ["b1", "b2", "b3"] },
      ]);
      await vi.waitFor(() => expect(h.client.inspect().scheduler.jobs).toHaveLength(0));
      const wrongScope = h.client.mount(detail, { params: { team: "c", taskId: "b2" } });
      expect(wrongScope.loading()).toBe(true);
      const target = h.client.mount(detail, { params: { team: "b", taskId: "b2" } });
      expect(target.rows.keys()).toEqual(["b2"]);
      expect(target.loading()).toBe(false);
      expect(target.coverage().freshness).toBe("warming");
      await h.flush();
      expect(wrongScope.count()).toBe(0);
      expect(target.coverage().freshness).toBe("live");
      expect(batches()).toHaveLength(4);
    } finally {
      sweep.dispose();
      await h.dispose();
    }
  });
});
