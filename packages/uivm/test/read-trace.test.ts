import { expect, it, vi } from "vitest";
import { createReadTracer, planRead } from "@doeixd/uivm/devtools";
import { defineDb, eq, param, server, view, type ClientDevEvent, type IvmClient } from "@doeixd/uivm/client";
import { createMemoryHarness } from "@doeixd/uivm/testing";

const db = defineDb({ issues: server<{ id: string; title: string }>({ key: "id" }) });
const { issues } = db.tables;
const detail = view("traceDetail", {
  from: { issues }, params: { id: param.string() },
  query: (q, t, p) => q.from({ i: t.issues }).where(({ i }) => eq(i.id, p.id))
    .select(({ i }) => ({ id: i.id, title: i.title })),
});
const target = { id: "private-42" };

it("observes an exact read through pending, confirmed, empty and disposal without making requests", async () => {
  const h = createMemoryHarness({ tables: db, views: [detail],
    initialData: { issues: [{ ...target, title: "private title" }] } });
  const send = vi.spyOn(h.transport.client, "send");
  const recorder = createReadTracer(h.client);
  try {
    const first = recorder.begin(detail, target);
    expect(send).not.toHaveBeenCalled();
    const live = h.client.mount(detail, { params: target });
    expect(planRead(h.client.coverage(detail, target)).action).toBe("join");
    await h.flush();
    first.mark("visible");
    first.finish();
    expect(recorder.snapshot()[0]).toMatchObject({
      decision: { action: "subscribe" }, observed: "mount", outcome: "finished", frames: 1,
      settled: { action: "adopt", confirmed: true },
    });
    expect(live.first()?.title).toBe("private title");
    const count = send.mock.calls.length;
    recorder.begin(detail, target).finish();
    expect(recorder.snapshot()[1]?.decision.action).toBe("adopt");
    expect(send.mock.calls).toHaveLength(count);
    expect(JSON.stringify(recorder.snapshot())).not.toContain("private");
    live.dispose();
    await h.flush();
    const empty = h.client.mount(detail, { params: { id: "missing" } });
    await h.flush();
    expect(empty.first()).toBeUndefined();
    expect(planRead(h.client.coverage(detail, { id: "missing" })).reason).toBe("confirmed empty");
    h.client.resetSession();
    expect(recorder.snapshot()).toEqual([]);
  } finally { recorder.dispose(); await h.dispose(); }
});

it("joins an exact read even while the list supplies a preview", async () => {
  const list = view("traceList", {
    from: { issues }, query: (q, t) => q.from({ i: t.issues }).select(({ i }) => ({ id: i.id, title: i.title })),
  });
  const h = createMemoryHarness({ tables: db, views: [list, detail],
    initialData: { issues: [{ ...target, title: "existing" }] } });
  try {
    h.client.mount(list);
    await h.flush();
    const before = h.client.coverage(detail, target);
    expect(before.source).toBe("projection");
    expect(planRead(before).action).toBe("subscribe");
    const live = h.client.mount(detail, { params: target });
    const evidence = h.client.coverage(detail, target);
    expect(evidence).toMatchObject({ source: "projection", pendingCutId: live.cutId });
    expect(planRead(evidence)).toMatchObject({
      action: "join", owner: "pending", request: "none", editorReady: false,
      display: { membership: "preview", fields: expect.arrayContaining(["title"]) },
      gaps: { membership: true },
    });
    await h.flush();
    expect(planRead(h.client.coverage(detail, target)).action).toBe("adopt");
  } finally { await h.dispose(); }
});

it("preserves the exact results and wire reads through repeated navigation and row recreation", async () => {
  const rows = [target.id, "sibling"].map(id => ({ id, title: "initial" }));
  async function replay(observe: boolean) {
    const h = createMemoryHarness({ tables: db, views: [detail], initialData: { issues: rows } });
    const send = vi.spyOn(h.transport.client, "send");
    const trace = observe ? createReadTracer(h.client) : undefined;
    const results = [];
    try {
      for (const id of [target.id, "sibling", target.id]) {
        const visit = trace?.begin(detail, { id });
        const page = h.client.mount(detail, { params: { id } });
        await h.flush();
        const capture = () => {
          const row = page.first();
          results.push(row?.title ?? null);
          if (trace) {
            const decision = planRead(h.client.coverage(detail, { id }));
            expect(decision.action).toBe("adopt");
            expect(decision.state).toBe(row ? "complete" : "empty");
          }
        };
        capture();
        h.server.delete(issues, id);
        await h.flush();
        capture();
        h.server.insert(issues, { id, title: "replacement" });
        await h.flush();
        capture();
        visit?.finish();
        page.dispose();
        await h.flush();
      }
      return { results, requests: send.mock.calls.map(([m]) => m.type) };
    } finally { trace?.dispose(); await h.dispose(); }
  }
  const exact = await replay(false);
  expect(exact.results.slice(0, 3)).toEqual(["initial", null, "replacement"]);
  expect(await replay(true)).toEqual(exact);
});

it("replays a slow navigation with an unrelated cut, superseded marks and late events", () => {
  let time = 0;
  let emit!: (e: ClientDevEvent) => void;
  const off = vi.fn();
  const client = {
    subscribeEvents(fn: typeof emit) { emit = fn; return off; },
    coverage: () => ({ state: "partial", freshness: "live", source: "projection", missing: ["title"] }),
  } as unknown as IvmClient;
  const recorder = createReadTracer(client, { limit: 2, now: () => time });
  const stale = recorder.begin(detail, { id: "previous" });
  const current = recorder.begin(detail, target);
  stale.finish();
  const mount = (cutId: string, id: string) => emit({ type: "cut:mount", view: detail.name, cutId,
    params: { [detail.plan.params[0]!.key]: [id] }, plan: detail.plan, fromPreload: true });
  const frame = (cutId: string, payloadBytes?: number) => emit({ type: "cut:frame", view: detail.name,
    cutId, watermark: 1n, deltaCount: 1, ...(payloadBytes !== undefined && { payloadBytes }) });
  time = 3;
  mount("other", "previous");
  frame("other", 100);
  mount("mine", target.id);
  time = 12;
  current.mark("visible");
  time = 2000;
  frame("mine", 45);
  frame("mine");
  current.mark("visible");
  time = 2010;
  current.mark("editable");
  current.finish();
  frame("mine", 400);
  const results = recorder.snapshot();
  expect(results[0]?.outcome).toBe("cancelled");
  expect(results[1]).toMatchObject({ observed: "preload", frames: 2, measuredBytes: 45,
    unmeasuredFrames: 1, ms: { mount: 3, visible: 12, frame: 2000, editable: 2010, complete: 2010 } });
  results[1]!.ms.frame = 0;
  recorder.begin(detail, target).cancel();
  expect(recorder.snapshot()[0]?.ms.frame).toBe(2000);
  recorder.dispose();
  recorder.dispose();
  expect(off).toHaveBeenCalledOnce();
  expect(() => recorder.begin(detail, target)).toThrow(/disposed/);
});

it("uses live batch evidence for seeding only and never promotes stale data", () => {
  const coverage = { source: "batch", state: "complete", freshness: "live", missing: [] } as const;
  expect(planRead(coverage)).toMatchObject({
    action: "seed", owner: "none", request: "exact", display: { membership: "confirmed" },
  });
  expect(planRead({ ...coverage, freshness: "stale" }).action).toBe("subscribe");
  expect(planRead({ ...coverage, source: "composition" }).action).toBe("subscribe");
  expect(planRead({ ...coverage, source: "exact", state: "failed" }).action).toBe("subscribe");
});

it("distinguishes confirmed empty results from unknown membership and missing ranges", () => {
  const plan = {
    ...detail.plan,
    server: { ...detail.plan.server, limit: { count: 10, overscan: 0 }, includes: [{ field: "comments" }] },
  } as typeof detail.plan;
  const evidence = { source: "exact", state: "complete", freshness: "live",
    fields: ["id", "comments"], missing: [], editable: true } as const;
  expect(planRead({ ...evidence, state: "empty", fields: [] }, plan)).toMatchObject({
    action: "adopt", display: { membership: "empty", fields: [] }, editorReady: false,
    gaps: { membership: false, orderedWindow: false, relations: [] },
  });
  for (const source of ["composition", "projection", "hydration"] as const) {
    expect(planRead({ ...evidence, source }, plan)).toMatchObject({
      action: "subscribe", request: "exact", editorReady: false, display: { membership: "preview" },
      gaps: { membership: true, orderedWindow: true, relations: ["comments"] },
    });
  }
  expect(planRead({ ...evidence, missing: ["comments"] }, plan)).toMatchObject({
    action: "subscribe", editorReady: false, display: { fields: ["id"] },
    gaps: { relations: ["comments"] },
  });
});

it("rechecks a fixed target at completion after eviction without acquiring a replacement", async () => {
  const h = createMemoryHarness({ tables: db, views: [detail],
    initialData: { issues: [{ ...target, title: "private title" }] } });
  const trace = createReadTracer(h.client);
  try {
    const params = { ...target };
    const visit = trace.begin(detail, params);
    params.id = "other";
    const other = h.client.mount(detail, { params });
    await h.flush();
    const send = vi.spyOn(h.transport.client, "send");
    visit.finish();
    expect(trace.snapshot()[0]?.settled).toMatchObject({ state: "absent", action: "subscribe" });
    expect(send).not.toHaveBeenCalled();
    const active = trace.begin(detail, params);
    other.dispose();
    await h.flush();
    active.finish();
    expect(trace.snapshot()[1]).toMatchObject({ outcome: "cancelled" });
    expect(trace.snapshot()[1]?.settled).toBeUndefined();
  } finally { trace.dispose(); await h.dispose(); }
});
