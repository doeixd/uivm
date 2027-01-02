import { describe, it, expect, afterEach, vi } from "vitest";
import { AsyncResult, clock } from "@doeixd/uivm-core";
import type { ClientMessage } from "../src/transport.js";
import { createPostFailureFrame } from "../src/transport-internal.js";
import { and, eq, param, table } from "../src/query.js";
import { fragment, includeFragment } from "../src/fragment.js";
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

it.each([true, false])("retries a discussion without refreshing its independent body (empty: %s)", async empty => {
  const notes = table<{ id: string; issueId: string; text: string }>("notes");
  const thread = fragment(issues, {
    id: true, projectId: true,
    comments: includeFragment(fragment(notes, { id: true, issueId: true, text: true }), {
      on: (issue, note) => eq(issue.id, note.issueId), orderBy: note => note.id,
    }),
  });
  const discussion = view("discussion", {
    from: { issues, notes }, params: { projectId: param.string(), issueId: param.string() },
    wireProjection: "minimal",
    query: (q, t, p) => q.from({ i: t.issues })
      .where(({ i }) => and(eq(i.projectId, p.projectId), eq(i.id, p.issueId)))
      .select(({ i }) => thread.select(q, i, t)),
  });
  const h = createMemoryHarness({
    views: [detail, discussion], tables: [issues, notes],
    initialData: {
      issues: [{ ...row, description: "Visible" }],
      notes: [{ id: "n", issueId: empty ? "b" : "a", text: "Hello" }],
    },
  });
  cleanups.push(() => h.dispose());
  const reads: string[] = [];
  const send = h.transport.client.send;
  h.transport.client.send = msg => {
    if (msg.type === "subscribe") {
      reads.push(msg.view);
      if (msg.view === discussion.name && !msg.paramEpoch) {
        h.transport.server.send(createPostFailureFrame(msg, Error("Disconnected"), 0n)!);
        return;
      }
    }
    send(msg);
  };
  const params = () => route;
  const main = h.client.resolveViewDetail(detail, { params, target: h.client.mount(detail, { params: route }) });
  const replies = h.client.resolveViewDetail(discussion, {
    params, target: h.client.mount(discussion, { params: route }),
  });
  await h.flush();
  const original = main.value();
  expect(original?.description).toBe("Visible");
  expect(replies.coverage().reason).toBe("target-failed");
  expect(replies.field("comments").available).toBe(false);
  expect(replies.retry()).toBe(true);
  expect(replies.field("comments").available).toBe(false);
  expect(main.value()).toBe(original);
  await h.flush();
  expect(replies.ready()).toBe(true);
  expect(replies.field("comments").available).toBe(true);
  expect(replies.value()?.comments.keys()).toEqual(empty ? [] : ["n"]);
  expect(main.value()).toBe(original);
  expect(reads).toEqual([detail.name, discussion.name, discussion.name]);
});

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

describe("resolved detail retry", () => {
  // Hold read requests at the transport boundary. Fail them using the same
  // control frames as an HTTP POST failure, then let the real server recover.
  function setup() {
    const h = createMemoryHarness({
      views: [detail], tables: [issues],
      initialData: { issues: [{ ...row, description: "Exact" }] },
      server: { authorize: () => false },
    });
    cleanups.push(() => h.dispose());
    const requests: Extract<ClientMessage, { type: "subscribe" | "updateParams" }>[] = [];
    const forward = h.transport.client.send.bind(h.transport.client);
    h.transport.client.send = message => {
      if (message.type === "subscribe" || message.type === "updateParams") requests.push(message);
      else forward(message);
    };
    let active = route;
    const target = h.client.mount(detail, { params: route });
    const result = h.client.resolveDetail(relation, { target, params: () => active });
    const fail = async (n: number) => {
      h.transport.server.send(createPostFailureFrame(requests[n], Error("connection lost"), 0n)!);
      await h.flush();
    };
    const confirm = async (n: number) => {
      forward(requests[n]!);
      await h.flush();
    };
    const change = (issueId: string, updateTarget = true) => {
      active = { ...route, issueId };
      if (updateTarget) target.updateParams(Object.fromEntries(
        detail.plan.params.map(p => [p.key, [active[p.column as keyof typeof route]]]),
      ));
    };
    return { ...h, target, result, requests, fail, confirm, change };
  }

  it("starts one new epoch per failed subscription and ignores earlier control errors and data", async () => {
    const { target, result, requests, fail, confirm, transport, flush } = setup();
    expect(result.retry()).toBe(false);
    await fail(0);
    expect(result.coverage()).toMatchObject({ state: "terminal", reason: "target-failed" });
    expect(target.loading()).toBe(false);
    expect(result.retry()).toBe(true);
    expect(target.loading()).toBe(true);
    expect(result.ready()).toBe(false);
    expect(result.retry()).toBe(false);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({
      type: "subscribe", cutId: target.cutId, params: requests[0]!.params,
      paramEpoch: (requests[0]!.paramEpoch ?? 0) + 1,
    });
    await fail(0);
    transport.server.send({ type: "frame", frame: {
      cutId: target.cutId, paramEpoch: requests[0]!.paramEpoch, watermark: 0n,
      deltas: [{ path: ["a"], weight: 1, clock: clock(0n, 0),
        value: AsyncResult.success({ ...row, description: "Stale" }) }],
    } });
    await flush();
    expect(target.loading()).toBe(true);
    expect(target.value("a")).toBeUndefined();
    expect(result.retry()).toBe(false);
    await fail(1);
    expect(result.retry()).toBe(true);
    expect(requests[2]?.paramEpoch).toBe(requests[1]!.paramEpoch! + 1);
    await confirm(2);
    expect(result.value()).toEqual({ ...row, description: "Exact" });
    expect(result.ready()).toBe(true);
    expect(target.loading()).toBe(false);
    expect(result.retry()).toBe(false);
    expect(requests).toHaveLength(3);
  });

  it("recovers a failed parameter switch as a confirmed empty result", async () => {
    const { result, target, requests, confirm, change, fail } = setup();
    await confirm(0);
    expect(result.value()?.id).toBe("a");
    change("missing");
    expect(requests[1]?.type).toBe("updateParams");
    await fail(1);
    expect(result.coverage().reason).toBe("target-failed");
    expect(result.retry()).toBe(true);
    expect(result.value()).toBeUndefined();
    expect(requests[2]).toMatchObject({ type: "subscribe", params: requests[1]!.params });
    await confirm(2);
    expect(result.ready()).toBe(true);
    expect(result.coverage().reason).toBe("empty");
    expect(result.preview()).toBeUndefined();
    expect(target.value("a")).toBeUndefined();
    expect(result.retry()).toBe(false);
  });

  it.each(["route", "resolver", "target"] as const)("refuses a retry after losing its %s", async mode => {
    const { result, target, requests, fail, change } = setup();
    await fail(0);
    expect(result.coverage().reason).toBe("target-failed");
    if (mode === "route") change("b", false);
    if (mode === "resolver") result.dispose();
    if (mode === "target") target.dispose();
    expect(result.retry()).toBe(false);
    expect(requests).toHaveLength(1);
  });

  it("does not turn a rejected mutation into a subscription retry", async () => {
    const { result, target, confirm, flush, requests } = setup();
    await confirm(0);
    const write = target.tx.update(issues, "a", old => ({ ...old, title: "Forbidden" }));
    await expect(write.settled).rejects.toBeDefined();
    await flush();
    expect(result.coverage().reason).toBe("row-failed");
    expect(result.retry()).toBe(false);
    expect(requests).toHaveLength(1);
  });
});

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
