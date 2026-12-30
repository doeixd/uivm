import { describe, it, expect, afterEach, vi } from "vitest";
import { and, eq, param, table } from "../src/query.js";
import { fragment } from "../src/fragment.js";
import { view } from "../src/view-builder.js";
import { defineListDetail } from "../src/list-detail.js";
import { createMemoryHarness } from "../src/testing.js";

const issues = table<{ id: string; projectId: string; title: string; description: string | null }>("issues");
const header = fragment(issues, { id: true, title: true, projectId: true });
const body = header.extend({ description: true });

function createList(name: string) {
  return view(name, {
    from: { issues }, params: { projectId: param.string() },
    query: (q, t, p) => q.from({ i: t.issues }).where(({ i }) => eq(i.projectId, p.projectId))
      .select(({ i }) => header.select(q, i, t)).limit(25),
  });
}
const list = createList("issueList");
const index = createList("issueIndex");
const detail = view("issueDetail", {
  from: { issues }, params: { projectId: param.string(), issueId: param.string() },
  query: (q, t, p) => q.from({ i: t.issues })
    .where(({ i }) => and(eq(i.projectId, p.projectId), eq(i.id, p.issueId)))
    .select(({ i }) => body.select(q, i, t)),
});
const relation = defineListDetail({
  list, detail, preview: "auto", warm: false,
  params: row => ({ issueId: row.id, projectId: row.projectId }),
});
const route = { projectId: "p", issueId: "a" };
const row = { id: "a", projectId: "p", title: "A" };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of cleanups.splice(0)) await dispose(); });

async function fixture(source = list) {
  const h = createMemoryHarness({
    views: [list, index, detail], tables: [issues],
    initialData: { issues: [{ ...row, description: null }, { ...row, id: "b", title: "B", description: "" }] },
  });
  cleanups.push(() => h.dispose());
  const mounted = h.client.mount(source, { params: { projectId: "p" } });
  await h.flush();
  expect(mounted.value("a")).toMatchObject(row);
  return { ...h, mounted };
}

describe("client-local preview coverage", () => {
  it("reads confirmed scalar fields only and keeps the borrowed live target", async () => {
    const { client, mounted, flush } = await fixture();
    const target = client.mount(detail, { params: route });
    const options = { target, params: () => route };
    const result = client.resolveDetail(relation, options);
    const auto = client.resolveViewDetail(detail, options);
    expect(result.preview()).toEqual(row);
    expect(auto.preview()).toEqual(row);
    expect(result.value()).toBeUndefined();
    expect(result.ready()).toBe(false);
    expect(result.field("description")).toEqual({ available: false });
    expect(result.coverage()).toMatchObject({ state: "preview", source: list.name });
    await flush();
    expect(result.field("description")).toEqual({ available: true, value: null });
    expect(result.ready()).toBe(true);
    mounted.dispose();
    expect(result.value()).toMatchObject(row);
    await client.tx.update(issues, "a", old => ({ ...old, title: "Updated" })).settled;
    await flush();
    expect(result.preview()?.title).toBe("Updated");
    result.dispose();
    expect(result.preview()).toBeUndefined();
    expect(target.first()?.title).toBe("Updated");
  });

  it("prevents stale params, wrong project, cross-client reads and resurrection after empty confirmation", async () => {
    const { client, flush } = await fixture();
    const other = await fixture();
    let active = route;
    const target = client.mount(detail, { params: route });
    const options = { target, params: () => active };
    expect(other.client.resolveDetail(relation, options).preview()).toBeUndefined();
    const result = client.resolveDetail(relation, options);
    active = { projectId: "p", issueId: "b" };
    expect(result.preview()).toBeUndefined();
    const change = (params: typeof route) => {
      active = params;
      target.updateParams(Object.fromEntries(detail.plan.params.map(p => [p.key, [params[p.column as keyof typeof route]]])));
    };
    change(active);
    expect(result.preview()?.title).toBe("B");
    change(route);
    expect(result.preview()?.title).toBe("A");
    await flush();
    expect(result.value()?.title).toBe("A");
    change({ projectId: "other", issueId: "a" });
    expect(result.preview()).toBeUndefined();
    await flush();
    expect(result.ready()).toBe(true);
    expect(result.value()).toBeUndefined();
    expect(result.preview()).toBeUndefined();
  });

  it("transfers a sibling index lease and releases it when the target takes ownership", async () => {
    const { client, mounted, flush } = await fixture(index);
    const another = defineListDetail({ list: index, detail, params: relation.params, warm: false });
    const nav = client.bindListDetail(another, { list: mounted });
    expect(nav.prepare("a")).toBe(true);
    nav.dispose();
    mounted.dispose();
    const target = client.mount(detail, { params: route });
    const result = client.resolveDetail(relation, { target, params: () => route });
    expect(result.preview()).toEqual(row);
    expect(client.inspect().activeCuts).toHaveLength(2);
    await flush();
    expect(result.ready()).toBe(true);
    expect(client.inspect().activeCuts).toHaveLength(1);
    expect(result.preview()).toEqual(row);
  });

  it("excludes optimistic mutations and resolves to the same result as the normal target", async () => {
    const { client, mounted, flush } = await fixture();
    const tx = mounted.tx.update(issues, "a", current => ({ ...current, title: "Speculative" }));
    const target = client.mount(detail, { params: route });
    const result = client.resolveDetail(relation, { target, params: () => route });
    expect(result.preview()?.title).not.toBe("Speculative");
    await tx.settled;
    await flush();
    expect(result.value()).toEqual(target.first());
    expect(result.preview()?.title).toBe("Speculative");
  });

  it("keeps developer inspection passive and excludes rows, keys, and parameters", async () => {
    const { client } = await fixture();
    const target = client.mount(detail, { params: route });
    const params = vi.fn(() => route);
    const result = client.resolveDetail(relation, { target, params });
    result.preview();
    const calls = params.mock.calls.length;
    const report = client.inspect().listDetails!;
    expect(params.mock.calls.length).toBe(calls);
    expect(report.resolvers).toEqual([{
      view: detail.name,
      coverage: { state: "preview", fields: relation.projection.fields, source: list.name, freshness: "live" },
    }]);
    result.dispose();
    expect(client.inspect().listDetails?.resolvers).toHaveLength(0);
  });

  it("expires an abandoned navigation without retaining its mount", async () => {
    const { client, mounted } = await fixture();
    vi.useFakeTimers();
    try {
      const nav = client.bindListDetail(relation, { list: mounted });
      expect(nav.prepare("a")).toBe(true);
      nav.dispose();
      mounted.dispose();
      expect(client.inspect().activeCuts).toHaveLength(1);
      vi.advanceTimersByTime(15_000);
      expect(client.inspect().activeCuts).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retires detached previews on clear or session reset before any new frames arrive", async () => {
    for (const clear of ["clearPreviews", "resetSession"] as const) {
      const { client, mounted } = await fixture();
      const nav = client.bindListDetail(relation, { list: mounted });
      expect(nav.prepare("a")).toBe(true);
      mounted.dispose();
      const target = client.mount(detail, { params: route });
      const result = client.resolveDetail(relation, { target, params: () => route });
      expect(result.preview()).toEqual(row);
      client[clear]();
      expect(result.preview()).toBeUndefined();
      expect(client.inspect().activeCuts).toHaveLength(1);
    }
  });
});
