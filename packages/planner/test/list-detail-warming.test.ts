import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLiveValue } from "@doeixd/uivm-core";
import { bindListDetail, defineWarmPolicy, evaluateWarmPolicy, type WarmPolicy } from "../src/list-detail-warming.js";
import type { IvmClient, MountedView } from "../src/client.js";
import { defineListDetail, type ListDetailDef } from "../src/list-detail.js";
import { eq, param, table, type ViewDef } from "../src/query.js";
import { view } from "../src/view-builder.js";
import { createMemoryHarness } from "../src/testing.js";
import { defineRoute, defineRouter, redirect } from "../src/router.js";
import { createMemoryUrlAdapter } from "../src/url.js";

type Row = { id: string; projectId: string };
const policy = defineWarmPolicy({
  detail: {
    focus: true, hover: { dwellMs: 50 }, touch: { visible: 2, settleMs: 350 },
    adjacent: { before: 1, after: 1, extraInDirection: 1, decayMs: 2500 },
  },
  budget: { concurrent: 2, maxDetailLeases: 4 },
});
const order = ["a", "b", "c", "d", "e", "f"];
const unsub = vi.fn();

function setup(warm: WarmPolicy | false = policy, confirmed = true) {
  let ids = order;
  let online = true;
  let projectId = "p1";
  const handles: Array<{ cancel: ReturnType<typeof vi.fn>; setPriority: ReturnType<typeof vi.fn>; complete: () => void }> = [];
  const status = { online };
  const connection = new Set<(s: typeof status) => void>();
  let invalidate = () => {};
  const makeHandle = () => {
    const id = String(handles.length);
    const { promise: done, resolve } = Promise.withResolvers<void>();
    let state = "running";
    const handle = {
      id, status: () => ({ state }),
      setPriority: vi.fn(),
      cancel: vi.fn(() => { state = "cancelled"; resolve(); }),
      complete() { state = "completed"; resolve(); },
      done,
    };
    handles.push(handle);
    return handle;
  };
  const preload = vi.fn(makeHandle);
  const clearPreviews = vi.fn();
  let frame: ((cutId: string) => void) | undefined;
  const stopWaiting = vi.fn(() => { frame = undefined; });
  const client = {
    subscribeEvents(listener: (event: { type: string; cutId: string }) => void) {
      frame = cutId => listener({ type: "cut:frame", cutId });
      return stopWaiting;
    },
    status: createLiveValue(() => ({ online }), cb => { connection.add(cb); return () => connection.delete(cb); }),
    hasForegroundCut: () => false, preload, clearPreviews,
  } as unknown as IvmClient;
  const prefetchMore = vi.fn();
  const warmWindow = vi.fn(makeHandle);
  const coverage = vi.fn(() => ({ complete: confirmed }));
  const list = {
    cutId: "list", coverage,
    value: (id: string) => ids.includes(id) ? { id, projectId } : undefined,
    params: () => ({ projectId: [projectId] }),
    rows: { subscribe(cb: () => void) { invalidate = cb; return unsub; } },
    windowLimit: () => 25, hasMore: () => true, prefetchMore, warmWindow,
  } as unknown as MountedView<Row>;
  const definition = {
    list: { plan: { rootKeyColumn: "id" } }, detail: { name: "detail" },
    params: (row: Row) => ({ projectId: row.projectId, issueId: row.id }), warm,
  } as unknown as ListDetailDef<ViewDef<any, Row>>;
  const router = { navigate: vi.fn(), href: vi.fn((_, p) => "/issues/" + p.issueId) };
  const release = vi.fn();
  const handoff = vi.fn((row: Row) => ({ eligible: row.id === "a", release }));
  const bind = () => bindListDetail(client, definition, {
    list, order: () => ids, router, route: "detail", query: () => ({ search: "test" }),
  }, handoff);
  return {
    stopWaiting, coverage, unrelatedFrame() { frame?.("other"); },
    confirm(cutId = "list") { frame?.(cutId); confirmed = true; },
    nav: bind(), bind, preload, handles, clearPreviews, prefetchMore, warmWindow, router, handoff, release,
    reorder(next: string[]) { ids = next; invalidate(); },
    changeProject() { projectId = "p2"; invalidate(); },
    setOnline(value: boolean) { online = value; for (const cb of connection) cb({ online }); },
  };
}

describe("list/detail policy", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("charges two completed adjacent leases on the same batch only once", () => {
    const { nav, preload } = setup({
      detail: { adjacent: { before: 2, after: 2 } },
      budget: { concurrent: 1, maxBufferedBytes: 150 },
    });
    const make = preload.getMockImplementation()!;
    preload.mockImplementation(() => {
      const handle = make();
      handle.complete();
      return { ...handle, cutId: () => Number(handle.id) < 2 ? "shared" : "other",
        status: () => ({ state: "completed", bytes: 100 }) };
    });
    nav.active("c");
    expect(preload).toHaveBeenCalledTimes(3);
    nav.dispose();
  });

  it("protects both sets of three neighbors under a six-lease cap", () => {
    const order = Array.from({ length: 25 }, (_, i) => String(i));
    for (const delta of [-1, 1] as const) {
      const { requests } = evaluateWarmPolicy({
        detail: { adjacent: { before: 3, after: 3, extraInDirection: 13, priority: "user-visible" } },
        budget: { maxDetailLeases: 6, concurrent: 6 },
      }, { order, active: "12", now: 100, direction: { delta, since: 0 } });
      expect(requests.map(r => Number(r.id)).sort((a, b) => a - b)).toEqual([9, 10, 11, 13, 14, 15]);
      expect(requests.every(r => r.priority === "user-visible")).toBe(true);
    }
  });

  it("merges independent reasons, favors direction, decays and handles a missing anchor", () => {
    const input = {
      order, active: "c", direction: { delta: 1 as const, since: 0 },
      intents: { focus: { id: "d", since: 0 } },
      visible: { ids: ["d", "a", "f"], since: 0 },
    };
    const result = evaluateWarmPolicy(policy, { ...input, now: 350 });
    expect(result.requests[0]).toEqual({
      id: "d", priority: "user-visible", reasons: ["focus", "predicted", "adjacent", "touch"],
    });
    expect(result.requests.map(r => r.id)).toEqual(["d", "e", "b", "a"]);
    expect(result.wakeAt).toBe(2500);
    expect(evaluateWarmPolicy(policy, { ...input, now: 2500 }).requests.map(r => r.id)).toEqual(["d", "b", "a"]);
    expect(evaluateWarmPolicy(policy, { order, now: 0, active: "x" }).requests).toEqual([]);
  });

  it("settles visible rows, keeps overlapping work, and lets focus preempt speculation", async () => {
    const { nav, handles, preload } = setup({
      detail: { viewport: { settleMs: 500 }, focus: true }, budget: { concurrent: 2 },
    });
    nav.visible(["f"]);
    await vi.advanceTimersByTimeAsync(499);
    nav.visible(["a", "b"]);
    await vi.advanceTimersByTimeAsync(499);
    expect(preload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(preload).toHaveBeenCalledTimes(2);
    expect(nav.inspect().leases.map(l => l.priority)).toEqual(["background", "background"]);
    nav.visible(["b", "c"]);
    expect(handles[0]!.cancel).toHaveBeenCalledWith("obsolete");
    expect(handles[1]!.cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(preload).toHaveBeenCalledTimes(3);
    nav.intent("d", "focus");
    expect(preload).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ issueId: "d" }),
      expect.objectContaining({ priority: "user-visible" }));
    nav.dispose();
  });

  it("changes priority in place as focus comes and goes on a visible row", async () => {
    const { nav, preload, handles } = setup();
    nav.visible(["a"]);
    await vi.advanceTimersByTimeAsync(500);
    nav.intent("a", "focus");
    nav.cancelIntent("a", "focus");
    expect(preload).toHaveBeenCalledOnce();
    expect(handles[0]!.setPriority.mock.calls).toEqual([["user-visible"], ["background"]]);
    expect(handles[0]!.cancel).not.toHaveBeenCalled();
    nav.dispose();
  });

  it("only warms a complete small list after settlement and prioritizes intent within the cap", () => {
    const warm = defineWarmPolicy({
      detail: { smallList: { maxRows: 6, settleMs: 1500 }, focus: true },
      budget: { maxDetailLeases: 2 },
    });
    const input = { order: ["a", "b", "c"], listSince: 100, now: 1600 };
    expect(evaluateWarmPolicy(warm, input).requests).toEqual([]);
    expect(evaluateWarmPolicy(warm, { ...input, completeListSize: 100 }).requests).toEqual([]);
    const eligible = { ...input, completeListSize: 6 };
    expect(evaluateWarmPolicy(warm, { ...eligible, now: 1599 })).toMatchObject({ requests: [], wakeAt: 1600 });
    expect(evaluateWarmPolicy(warm, { ...eligible, intents: { focus: { id: "c", since: 1599 } } }).requests)
      .toEqual([
        { id: "c", priority: "user-visible", reasons: ["focus"] },
        { id: "a", priority: "background", reasons: ["small-list"] },
      ]);
  });

  it("does not lose an overlapping hover on blur or restart dwell on duplicate intent", async () => {
    const { nav, preload, handles } = setup();
    nav.intent("a");
    await vi.advanceTimersByTimeAsync(49);
    nav.intent("a");
    expect(preload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    nav.intent("a", "focus");
    nav.cancelIntent("a", "focus");
    expect(preload).toHaveBeenCalledTimes(1);
    expect(handles[0]!.cancel).not.toHaveBeenCalled();
    nav.cancelIntent("a");
    expect(handles[0]!.cancel).toHaveBeenCalledTimes(1);
    nav.intent("b");
    nav.dispose();
    await vi.advanceTimersByTimeAsync(100);
    expect(preload).toHaveBeenCalledTimes(1);
    expect(unsub).toHaveBeenCalled();
  });

  it("bounds touch, releases on filter and scope changes, respects offline and cooldown", async () => {
    const { nav, preload, handles, reorder, changeProject, setOnline, clearPreviews } = setup();
    nav.visible(order);
    await vi.advanceTimersByTimeAsync(349);
    expect(preload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(preload).toHaveBeenCalledTimes(2);
    reorder(["b", "c"]);
    await Promise.resolve();
    expect(handles[0]!.cancel).toHaveBeenCalled();
    changeProject();
    await Promise.resolve();
    expect(handles[1]!.cancel).toHaveBeenCalled();
    setOnline(false);
    nav.intent("b", "focus");
    expect(preload).toHaveBeenCalledTimes(2);
    setOnline(true);
    expect(preload).toHaveBeenCalledTimes(3);
    nav.clear({ cooldownMs: 750 });
    expect(clearPreviews).toHaveBeenCalled();
    nav.intent("b", "focus");
    await vi.advanceTimersByTimeAsync(749);
    expect(preload).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(preload).toHaveBeenCalledTimes(4);
    nav.dispose();
  });

  it("keeps native link gestures and only overrides the hold for a proven preview", () => {
    const { nav, router, preload, handoff, handles } = setup();
    const link = nav.link(() => ({ id: "a", projectId: "p1" }));
    expect(link.href()).toBe("/issues/a");
    link.onClick(new MouseEvent("click", { ctrlKey: true }));
    link.onClick(new MouseEvent("click", { button: 1 }));
    expect(handoff).not.toHaveBeenCalled();
    nav.intent("a");
    const click = new MouseEvent("click", { cancelable: true });
    link.onClick(click);
    expect(click.defaultPrevented).toBe(true);
    expect(preload).toHaveBeenCalledWith(expect.anything(), { projectId: "p1", issueId: "a" }, expect.objectContaining({ priority: "critical" }));
    expect(router.navigate).toHaveBeenCalledWith("detail", { projectId: "p1", issueId: "a" }, { search: "test" }, {
      transition: { holdMs: 0, waitFor: [] }, onAbandon: expect.any(Function),
    });
    nav.open("b");
    expect(router.navigate.mock.lastCall?.[3].transition).toBeUndefined();
    nav.dispose();
    expect(handles[1]!.cancel).not.toHaveBeenCalled();
  });

  it("navigates by key in current order with warming disabled and unwinds failed handoffs", () => {
    const { nav, reorder, router, preload, release } = setup(false);
    nav.active("b");
    reorder(["d", "b", "a"]);
    expect(nav.step(1)).toBe(true);
    expect(router.navigate.mock.lastCall?.[1].issueId).toBe("a");
    reorder(["d", "b"]);
    expect(nav.step(1)).toBe(false);
    router.navigate.mockImplementationOnce(() => { throw new Error("abandoned"); });
    expect(() => nav.open("b")).toThrow("abandoned");
    expect(release).toHaveBeenCalledOnce();
    expect(preload).not.toHaveBeenCalled();
    nav.dispose();
  });

  it("starts list settlement after confirmation, even without row changes", async () => {
    const warm = { list: { window: { settleMs: 280, maxRows: 400, chunkSize: 75 } } };
    const env = setup(warm, false);
    await vi.advanceTimersByTimeAsync(500);
    expect(env.warmWindow).not.toHaveBeenCalled();
    env.coverage.mockClear();
    env.unrelatedFrame();
    env.unrelatedFrame();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(300);
    expect(env.coverage).toHaveBeenCalledOnce();
    expect(env.warmWindow).not.toHaveBeenCalled();
    env.confirm("merged-physical-cut");
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(279);
    expect(env.stopWaiting).toHaveBeenCalledOnce();
    expect(env.warmWindow).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(env.warmWindow).toHaveBeenCalledOnce();
    env.nav.dispose();

    const leaving = setup(warm, false);
    leaving.confirm();
    leaving.nav.dispose();
    await vi.advanceTimersByTimeAsync(500);
    expect(leaving.stopWaiting).toHaveBeenCalledOnce();
    expect(leaving.warmWindow).not.toHaveBeenCalled();
  });

  it("uses hidden list warming, deduplicates near-end interest and refuses uncapped bulk", async () => {
    const { nav, prefetchMore, warmWindow, handles, preload } = setup({
      list: { nearEnd: { rows: 2, prefetchMore: 25 }, window: { settleMs: 280, maxRows: 400, chunkSize: 75 } },
      detail: { bulk: { view: {} as ViewDef, params: p => p, enabled: "opt-in", maxRows: 400, chunkSize: 75, settleMs: 0 } },
    });
    nav.visible(["e"]);
    nav.visible(["f"]);
    expect(prefetchMore).toHaveBeenCalledExactlyOnceWith(25, { priority: "user-visible" });
    expect(warmWindow).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(280);
    expect(warmWindow).toHaveBeenCalledExactlyOnceWith({ priority: "background", maxRows: 400, chunkSize: 75 });
    expect(preload).not.toHaveBeenCalled();
    expect(nav.inspect().blocked).toBe("bulk-byte-ceiling-unsupported");
    nav.dispose();
    expect(handles[0]!.cancel).toHaveBeenCalled();
  });

  it("reverses prediction and fills available slots only as previous requests settle", async () => {
    const { nav, preload, handles } = setup();
    nav.direction(1);
    nav.active("c");
    expect(preload).toHaveBeenCalledTimes(2);
    handles[0]!.complete();
    await Promise.resolve();
    expect(preload).toHaveBeenCalledTimes(3);
    nav.direction(-1);
    expect(handles[1]!.cancel).toHaveBeenCalled();
    expect(nav.inspect().leases.some(l => l.reasons.includes("predicted"))).toBe(true);
    nav.dispose();
  });

  it("respects clear cooldown on remount while keeping click-to-open available", async () => {
    const { nav, bind, preload } = setup();
    nav.clear({ cooldownMs: 100 });
    nav.dispose();
    const next = bind();
    next.intent("b", "focus");
    expect(preload).not.toHaveBeenCalled();
    expect(next.open("a")).toBe(true);
    expect(preload).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(preload).toHaveBeenCalledTimes(2);
    next.dispose();
  });
});

it("keeps overlapping in-flight neighbors across a sibling remount and releases the far edge", async () => {
  const tickets = table<Row>("tickets");
  const list = view("ticketIndex", {
    from: { tickets },
    query: (q, t) => q.from({ t: t.tickets }).select(({ t }) => ({ id: t.id, projectId: t.projectId })),
  });
  const detail = view("ticketDetail", {
    from: { tickets }, params: { ticketId: param.string() },
    query: (q, t, p) => q.from({ t: t.tickets }).where(({ t }) => eq(t.id, p.ticketId))
      .select(({ t }) => ({ id: t.id, projectId: t.projectId })),
  });
  const relation = defineListDetail({
    list, detail, params: row => ({ ticketId: row.id }),
    warm: { detail: { adjacent: { before: 3, after: 3, priority: "user-visible" } }, budget: { concurrent: 6 } },
  });
  const ids = [...order, "g", "h"];
  const h = createMemoryHarness({
    views: [list, detail], tables: [tickets], initialData: { tickets: ids.map(id => ({ id, projectId: "p" })) },
  });
  try {
    const source = h.client.mount(list);
    await h.flush();
    const send = h.transport.server.send.bind(h.transport.server);
    const held: Parameters<typeof send>[0][] = [];
    vi.spyOn(h.transport.server, "send").mockImplementation(message => held.push(message));
    const reads: string[] = [];
    h.transport.server.onMessage(m => {
      if (m.type === "subscribe" && m.view === detail.name) reads.push(String(Object.values(m.params)[0]?.[0]));
    });
    const bind = () => h.client.bindListDetail(relation, { list: source, order: () => ids });
    const first = bind();
    first.active("d");
    await h.flush();
    expect(reads.sort()).toEqual(["a", "b", "c", "e", "f", "g"]);
    first.prepare("e");
    first.dispose();
    await Promise.resolve();
    const next = bind();
    next.active("e");
    await h.flush();
    expect(reads.sort()).toEqual(ids);
    expect(h.client.inspect().activeCuts.filter(c => c.view === detail.name)).toHaveLength(7);
    for (const frame of held) send(frame);
    await h.flush();
    expect(h.client.coverage(detail, { ticketId: "f" }).state).toBe("complete");
    next.dispose();
    source.dispose();
  } finally { await h.dispose(); }
});

it("shares one physical detail request across owners and foreground adoption", async () => {
  const tickets = table<{ id: string; title: string }>("tickets");
  const list = view("list", {
    from: { tickets },
    query: (q, t) => q.from({ t: t.tickets }).select(({ t }) => ({ id: t.id, title: t.title })),
  });
  const detail = view("detail", {
    from: { tickets }, params: { ticketId: param.string() },
    query: (q, t, p) => q.from({ t: t.tickets }).where(({ t }) => eq(t.id, p.ticketId))
      .select(({ t }) => ({ id: t.id, title: t.title })),
  });
  const relation = defineListDetail({
    list, detail, params: row => ({ ticketId: row.id }), warm: { focus: true },
  });
  const h = createMemoryHarness({
    views: [list, detail], tables: [tickets], initialData: {
      tickets: [{ id: "one", title: "Work" }, { id: "two", title: "Other" }],
    },
  });
  try {
    const source = h.client.mount(list);
    await h.flush();
    const order = vi.fn(() => source.rows.keys());
    let subscriptions = 0;
    h.transport.server.onMessage(m => { if (m.type === "subscribe" && m.view === detail.name) subscriptions++; });
    const a = h.client.bindListDetail(relation, { list: source });
    const b = h.client.bindListDetail(relation, { list: source, order, orderSource: source.rows });
    a.intent("one", "focus");
    b.intent("one", "focus");
    a.dispose();
    await vi.waitFor(() => expect(subscriptions).toBe(1));
    await h.client.tx.update(tickets, "two", row => ({ ...row, title: "Changed" })).settled;
    await h.flush();
    expect(source.value("two")?.title).toBe("Changed");
    expect(order).toHaveBeenCalledTimes(1);
    b.prepare("one");
    b.dispose();
    source.dispose();
    const mounted = h.client.mount(detail, { params: { ticketId: "one" } });
    await h.flush();
    expect(mounted.first()?.title).toBe("Work");
    expect(subscriptions).toBe(1);
    mounted.dispose();
  } finally {
    await h.dispose();
  }
});

it("releases abandoned handoffs on blockers, redirects, supersession and router disposal", async () => {
  const h = createMemoryHarness({ views: [], tables: [] });
  const router = defineRouter({ routes: [
    defineRoute({ id: "home", path: "/" }),
    defineRoute({ id: "detail", path: "/detail" }),
    defineRoute({ id: "redirect", path: "/redirect", beforeEnter: () => redirect("/") }),
  ] as const }).createClientRouter(h.client, { adapter: createMemoryUrlAdapter("/") });
  const release = vi.fn();
  const opts = { onAbandon: release, transition: { holdMs: 0 } };
  try {
    const unblock = router.block(() => true);
    router.navigate("detail", {}, {}, opts);
    expect(release).toHaveBeenCalledTimes(1);
    unblock();
    router.navigate("detail", {}, {}, opts);
    expect(release).toHaveBeenCalledTimes(1);
    router.navigate("redirect", {}, {}, opts);
    expect(release).toHaveBeenCalledTimes(2);
    expect(router.current().transitionOverride).toBeUndefined();
    const gate = Promise.withResolvers<boolean>();
    router.block(() => gate.promise);
    router.navigate("detail", {}, {}, opts);
    router.navigate("detail", {}, {}, opts);
    expect(release).toHaveBeenCalledTimes(3);
    router.dispose();
    gate.resolve(false);
    await Promise.resolve();
    expect(release).toHaveBeenCalledTimes(4);
  } finally {
    router.dispose();
    await h.dispose();
  }
});
