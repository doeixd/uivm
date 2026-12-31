import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { and, eq, param, table } from "../src/query.js";
import { fragment, includeFragment } from "../src/fragment.js";
import { view } from "../src/view-builder.js";
import { createMemoryHarness } from "../src/testing.js";
import { captureRouteData, restoreRouteData } from "../src/route-data.js";

const issues = table<{ id: string; project: string; title: string; body: string }>("issues");
const notes = table<{ id: string; issue: string; text: string }>("notes");
const header = fragment(issues, { id: true, project: true, title: true });
const thread = header.extend({
  body: true,
  notes: includeFragment(fragment(notes, { id: true, text: true, issue: true }), {
    on: (i, n) => eq(i.id, n.issue),
  }),
});
const list = view("list", {
  from: { issues }, params: { project: param.string() },
  query: (q, t, p) => q.from({ i: t.issues }).where(({ i }) => eq(i.project, p.project))
    .select(({ i }) => header.select(q, i, t)),
});
const detail = view("thread", {
  from: { issues, notes }, params: { project: param.string(), issue: param.string() },
  query: (q, t, p) => q.from({ i: t.issues })
    .where(({ i }) => and(eq(i.project, p.project), eq(i.id, p.issue)))
    .select(({ i }) => thread.select(q, i, t)),
});
const windowed = view("windowed", {
  from: { issues }, params: { project: param.string(), issue: param.string() },
  query: (q, t, p) => q.from({ i: t.issues })
    .where(({ i }) => and(eq(i.project, p.project), eq(i.id, p.issue)))
    .select(({ i }) => header.select(q, i, t)).orderBy(({ i }) => i.id).limit(1),
});
const route = { project: "p", issue: "a" };
const batch = { project: "p", issue: ["b", "a"] };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of cleanups.splice(0)) await dispose(); });
function fixture() {
  const h = createMemoryHarness({
    views: [list, detail, windowed], tables: [issues, notes],
    initialData: {
      issues: ["a", "b"].map(id => ({ id, project: "p", title: id, body: "body" })),
      notes: ["a", "b"].map(issue => ({ id: "note-" + issue, issue, text: issue })),
    },
  });
  cleanups.push(() => h.dispose());
  return h;
}

describe("query coverage", () => {
  it("does not seed confirmed children over a pending deletion", async () => {
    const { client, flush } = fixture();
    client.mount(detail, { params: batch });
    await flush();
    client.tx.delete(notes, "note-a");
    expect(client.coverage(detail, route).editable).toBe(false);
    const exact = client.mount(detail, { params: route });
    expect(exact.first()?.notes.keys() ?? []).toEqual([]);
    await flush();
    expect(exact.first()?.notes.keys()).toEqual([]);
  });

  it("checks the whole exact result before reporting empty or editable", async () => {
    const { client, flush } = fixture();
    const params = { project: "p", issue: ["missing", "a"] };
    client.mount(detail, { params });
    client.mount(list, { params: { project: "p" } });
    client.mount(detail, { params: route });
    await flush();
    expect(client.coverage(detail, params).state).toBe("complete");
    client.tx.patch(issues, "b", { title: "pending" });
    expect(client.coverage(list, { project: "p" })).toMatchObject({ state: "partial", editable: false });
    await flush();
    client.tx.delete(issues, "a");
    expect(client.coverage(detail, route)).toMatchObject({ state: "partial", editable: false });
    await flush();
    expect(client.coverage(detail, route).state).toBe("empty");
  });

  it("reports partial projections, confirmed fields and authoritative emptiness without starting reads", async () => {
    const { client, flush } = fixture();
    expect(client.coverage(detail, route).state).toBe("absent");
    client.mount(list, { params: { project: "p" } });
    await flush();
    const preview = client.coverage(detail, route);
    expectTypeOf<(typeof preview.fields)[number]>().toEqualTypeOf<"id" | "project" | "title" | "body" | "notes">();
    expect(preview).toMatchObject({
      state: "partial", source: "projection", sourceView: "list", editable: false,
      fields: ["id", "project", "title"], missing: ["body", "notes"],
    });
    expect(client.inspect().activeCuts).toHaveLength(1);
    expect(client.coverage(detail, { ...route, project: "other" }).state).toBe("absent");
    const exact = client.mount(detail, { params: route });
    expect(client.coverage(detail, route).source).toBe("projection");
    await flush();
    expect(client.coverage("thread", exact.params())).toMatchObject({
      state: "complete", source: "exact", editable: true, freshness: "live", missing: [],
    });
    const absent = { ...route, issue: "missing" };
    client.mount(detail, { params: absent });
    expect(client.coverage(detail, absent).state).toBe("loading");
    await flush();
    expect(client.coverage(detail, absent)).toMatchObject({ state: "empty", editable: false });
  });

  it("narrows a live batch to one confirmed issue and its own child rows, even without a sweep binding", async () => {
    const { client, flush } = fixture();
    await client.preload(detail, batch, { priority: "background" }).done;
    expect(client.coverage(detail, route)).toMatchObject({
      state: "complete", source: "batch", freshness: "live", editable: true, missing: [],
    });
    const wrong = { ...route, project: "other" };
    expect(client.coverage(detail, wrong).state).toBe("absent");
    expect(client.mount(detail, { params: wrong }).loading()).toBe(true);
    const target = client.mount(detail, { params: route });
    expect(target.loading()).toBe(false);
    expect(target.rows.keys()).toEqual(["a"]);
    expect(target.first()?.notes.keys()).toEqual(["note-a"]);
    expect(client.coverage(detail, route).source).toBe("batch");
    await flush();
    expect(client.coverage(detail, route).source).toBe("exact");
    client.resetSession();
    expect(client.coverage(detail, route).editable).toBe(false);
  });

  it("never widens a windowed batch into individual confirmed detail reads", async () => {
    const { client, flush } = fixture();
    client.mount(windowed, { params: batch });
    await flush();
    expect(client.coverage(windowed, route).source).toBe("none");
    expect(client.mount(windowed, { params: route }).loading()).toBe(true);
  });

  it("does not inspect unrelated parameter sets, and reindexes on switch, park, reset and disposal", async () => {
    const { client, flush } = fixture();
    const other = client.mount(detail, { params: { ...route, issue: "other" } });
    const moving = client.mount(detail, { params: route });
    await flush();
    const readOther = vi.spyOn(other, "params");
    expect(client.coverage(detail, route).cutId).toBe(moving.cutId);
    expect(client.hasForegroundCut(detail, route)).toBe(true);
    expect(readOther).not.toHaveBeenCalled();

    moving.updateParams({ ...moving.params(), "__uivm_route.issue": ["b", "a"] });
    expect(client.hasForegroundCut(detail, route)).toBe(false);
    expect(client.coverage(detail, route).state).toBe("absent");
    await flush();
    expect(client.coverage(detail, route).source).toBe("batch");
    const next = { ...route, issue: "b" };
    moving.updateParams({ ...moving.params(), "__uivm_route.issue": ["b"] });
    await flush();
    expect(client.coverage(detail, route).state).toBe("absent");
    expect(client.coverage(detail, next).cutId).toBe(moving.cutId);
    client.park(moving);
    expect(client.hasForegroundCut(detail, next)).toBe(false);
    expect(client.coverage(detail, next).state).toBe("complete");
    client.resetSession();
    expect(client.coverage(detail, next).state).toBe("absent");
    other.dispose();
    expect(client.coverage(detail, { ...route, issue: "other" }).state).toBe("absent");
  });

  it("distinguishes hydrated rows from live confirmation and ignores them after a param switch", async () => {
    const first = fixture();
    first.client.mount(detail, { params: route });
    await first.flush();
    const { client, flush } = fixture();
    const stop = restoreRouteData(client, captureRouteData(first.client, { views: ["thread"] }));
    const target = client.mount(detail, { params: route });
    expect(client.coverage(detail, route)).toMatchObject({
      source: "hydration", state: "partial", editable: false, freshness: "warming",
    });
    await flush();
    target.updateParams({ ...target.params(), "__uivm_route.issue": ["b"] });
    expect(client.coverage(detail, { ...route, issue: "b" }).state).toBe("loading");
    await flush();
    expect(client.coverage(detail, { ...route, issue: "b" }).state).toBe("complete");
    stop();
  });
});
