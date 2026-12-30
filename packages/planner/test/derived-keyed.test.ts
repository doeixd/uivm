import { expect, it, vi } from "vitest";
import { table } from "../src/query.js";
import { createMemoryHarness } from "../src/testing.js";
import { view } from "../src/view-builder.js";

const tasks = table<{ id: string }>("tasks");
const badges = table<{ id: string; total: number }>("badges");
const labels = table<{ id: string }>("labels");
const list = view("list", {
  from: { tasks },
  query: (q, t) => q.from(t).select(({ tasks }) => ({ id: tasks.id })).orderBy(({ tasks }) => tasks.id),
});
const totals = view("totals", {
  from: { badges },
  query: (q, t) => q.from(t).select(({ badges }) => ({ id: badges.id, total: badges.total })),
});
const allLabels = view("labelsView", {
  from: { labels },
  query: (q, t) => q.from(t).select(({ labels }) => ({ id: labels.id })),
});

it("matches secondary rows by stream key while keeping ordinary aliases global", async () => {
  const h = createMemoryHarness({
    tables: [tasks, badges, labels], views: [list, totals, allLabels],
    initialData: {
      tasks: [{ id: "a" }, { id: "b" }],
      badges: [{ id: "b", total: 2 }],
      labels: [{ id: "x" }],
    },
  });
  try {
    const visit = vi.fn();
    const visible = view("visible", {
      from: list, with: { totals, allLabels }, matchByKey: ["totals"],
      filter: (task, ctx) => {
        visit(task.id);
        return ctx.totals.length > 0;
      },
      map: (task, ctx) => ({ ...task, total: ctx.totals[0]!.total, labels: ctx.allLabels.length }),
    });
    const mounted = h.client.mount(visible);
    await h.flush();
    expect(mounted.values()).toEqual([{ id: "b", total: 2, labels: 1 }]);
    visit.mockClear();
    h.server.insert(badges, { id: "c", total: 3 });
    await h.flush();
    expect(visit).not.toHaveBeenCalled();
    h.server.insert(badges, { id: "a", total: 1 });
    await h.flush();
    expect(visit.mock.calls).toEqual([["a"]]);
    expect(mounted.rows.keys()).toEqual(["a", "b"]);
    const keys = vi.spyOn(mounted.parent.rows, "keys");
    h.server.update(badges, "b", { id: "b", total: 4 });
    await h.flush();
    expect(mounted.value("b")?.total).toBe(4);
    expect(keys).not.toHaveBeenCalled();
    keys.mockRestore();
    h.server.insert(labels, { id: "y" });
    await h.flush();
    expect(mounted.values().map(row => row.labels)).toEqual([2, 2]);
    h.server.delete(badges, "a");
    await h.flush();
    expect(mounted.rows.keys()).toEqual(["b"]);
    mounted.dispose();
    visit.mockClear();
    h.server.delete(badges, "b");
    await h.flush();
    expect(visit).not.toHaveBeenCalled();
  } finally { await h.dispose(); }
});
