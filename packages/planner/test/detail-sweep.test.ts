import { describe, expect, it, vi } from "vitest";
import { and, createMemoryHarness, defineListDetail, eq, param, table, view } from "../src/index.js";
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
