import { createRoot, createSignal, flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bindViewDemand, h as html, mount } from "@doeixd/uivm/dom";
import { createSolidHooks } from "@doeixd/uivm/solid";
import { createInMemoryTransport, defineDb, eq, param, server, view } from "@doeixd/uivm/client";
import { createMemoryHarness } from "@doeixd/uivm/testing";

const db = defineDb({ tasks: server<{ id: string; project: string }>({ key: "id" }) });
const list = view("tasks", {
  from: { tasks: db.tables.tasks },
  params: { project: param.string("one") },
  query: (q, t, p) => q.from({ tasks: t.tasks })
    .where(({ tasks }) => eq(tasks.project, p.project))
    .select(({ tasks }) => ({ id: tasks.id })),
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function fixture() {
  const transport = createInMemoryTransport().client;
  const send = vi.spyOn(transport, "send");
  const client = db.createClient({ transport, views: [list] });
  cleanups.push(() => client.dispose());
  const snapshot = () => client.inspect().activeCuts[0]?.demand;
  return { client, send, snapshot };
}

function viewport() {
  vi.useFakeTimers();
  const stop = vi.fn(), watch = vi.fn();
  let deliver: (entries: { target: Element; isIntersecting: boolean }[]) => void;
  class Observer {
    constructor(cb: typeof deliver) { deliver = cb; }
    observe = watch;
    unobserve = vi.fn();
    disconnect = stop;
  }
  vi.stubGlobal("IntersectionObserver", Observer);
  return {
    stop, watch,
    emit(target: Element, isIntersecting: boolean) { deliver([{ target, isIntersecting }]); },
  };
}

describe("mounted view demand", () => {
  it("shares the latest viewport observation with a later owner of the same element", () => {
    const io = viewport();
    const { client, snapshot } = fixture();
    const mounted = client.mount(list);
    const el = document.createElement("div");
    const first = bindViewDemand(mounted);
    first.observeVisibility(el);
    io.emit(el, false);
    vi.advanceTimersByTime(101);
    const second = bindViewDemand(mounted);
    second.observeVisibility(el);
    vi.advanceTimersByTime(101);
    expect(snapshot()).toEqual({ owners: 2, visible: 0, priority: "background" });
    expect(io.watch).toHaveBeenCalledOnce();
    first.dispose();
    expect(io.stop).not.toHaveBeenCalled();
    io.emit(el, true);
    expect(snapshot()?.priority).toBe("user-visible");
    second.dispose();
    expect(io.stop).toHaveBeenCalledOnce();
    mounted.dispose();
  });

  it("returns to viewport priority when nested navigation scopes cancel before the first frame", () => {
    const io = viewport();
    const { client, snapshot, send } = fixture();
    const release = client.acquireForegroundHold("navigation", "critical");
    const scope = client.enterPriorityScope("critical");
    const hook = createSolidHooks(client, { demand: "auto" }).useView(list, { parkMs: 0 });
    const el = document.createElement("div");
    hook.observeVisibility(el);
    io.emit(el, false);
    vi.advanceTimersByTime(101);
    expect(snapshot()?.priority).toBe("critical");
    release();
    release();
    expect(snapshot()?.priority).toBe("critical");
    scope.release();
    expect(hook.ready()).toBe(false);
    expect(snapshot()?.priority).toBe("background");
    io.emit(el, true);
    expect(snapshot()?.priority).toBe("user-visible");
    expect(send.mock.calls.filter(([m]) => m.type === "subscribe")).toHaveLength(1);
    expect(send.mock.calls.map(([m]) => m.type === "setPriority" && m.priority).filter(Boolean))
      .toEqual(["critical", "background", "user-visible"]);
    hook.dispose();
    expect(client.inspect().scheduler.holdCount).toBe(0);
  });

  it("does not leak a pending destination or its scope across a session change", () => {
    const { client, snapshot } = fixture();
    const scope = client.enterPriorityScope("critical");
    const release = client.acquireForegroundHold("navigation", "critical");
    client.resetSession();
    expect(scope.active).toBe(false);
    expect(client.inspect().scheduler.holdCount).toBe(0);
    const hook = createSolidHooks(client, { demand: "auto" }).useView(list, { parkMs: 0 });
    expect(snapshot()?.priority).toBe("user-visible");
    release();
    scope.release();
    expect(client.inspect().scheduler.holdCount).toBe(1);
    hook.dispose();
    expect(client.inspect().scheduler.holdCount).toBe(0);
  });

  it("uses one observer and one physical read, delaying only downward viewport changes", () => {
    const io = viewport();
    const { client, snapshot, send } = fixture();
    const hooks = createSolidHooks(client, { demand: "auto" });
    const el = document.createElement("article");
    const stop = createRoot(dispose => {
      const a = hooks.useView(list, { parkMs: 0 });
      const b = hooks.useView(list, { parkMs: 0 });
      a.observeVisibility(el);
      b.observeVisibility(document.createElement("section"));
      expect(io.watch).toHaveBeenCalledTimes(2);
      expect(snapshot()).toEqual({ owners: 2, visible: 2, priority: "user-visible" });
      io.emit(el, false);
      vi.advanceTimersByTime(90);
      expect(snapshot()?.visible).toBe(2);
      io.emit(el, true);
      vi.advanceTimersByTime(100);
      expect(snapshot()?.visible).toBe(2);
      io.emit(el, false);
      vi.advanceTimersByTime(101);
      expect(snapshot()).toEqual({ owners: 2, visible: 1, priority: "user-visible" });
      b.dispose();
      expect(snapshot()).toEqual({ owners: 1, visible: 0, priority: "background" });
      io.emit(el, true);
      expect(snapshot()?.priority).toBe("user-visible");
      expect(send.mock.calls.filter(([m]) => m.type === "subscribe")).toHaveLength(1);
      expect(send.mock.calls.map(([m]) => m.type === "setPriority" && m.priority).filter(Boolean))
        .toEqual(["background", "user-visible"]);
      return dispose;
    });
    stop();
    io.emit(el, false);
    vi.advanceTimersByTime(200);
    expect(client.activeCuts()).toBe(0);
    expect(io.stop).toHaveBeenCalledOnce();
  });

  it("retargets viewport state across parameters and client replacement, then clears on reset", () => {
    const io = viewport();
    const a = fixture(), b = fixture();
    const [current, switchClient] = createSignal(a.client);
    const [project, setProject] = createSignal("one");
    const el = document.createElement("article");
    const stop = createRoot(dispose => {
      const handle = createSolidHooks(current, { demand: "auto" })
        .useView(list, { parkMs: 0, params: () => ({ project: project() }) });
      handle.observeVisibility(el);
      return dispose;
    });
    flush();
    io.emit(el, false);
    vi.advanceTimersByTime(110);
    setProject("two");
    flush();
    expect(a.client.activeCuts()).toBe(1);
    expect(a.snapshot()?.priority).toBe("background");
    switchClient(b.client);
    flush();
    expect(a.client.activeCuts()).toBe(0);
    expect(b.snapshot()?.priority).toBe("background");
    b.client.resetSession();
    expect(io.stop).toHaveBeenCalledOnce();
    io.emit(el, true);
    expect(b.snapshot()).toBeUndefined();
    setProject("three");
    flush();
    expect(b.snapshot()?.priority).toBe("user-visible");
    io.emit(el, false);
    vi.advanceTimersByTime(110);
    expect(b.snapshot()?.priority).toBe("background");
    stop();
    expect(io.stop).toHaveBeenCalledTimes(2);
  });

  it("respects consumers with no visibility signals sharing the same mounted result", () => {
    const io = viewport();
    const { client, snapshot } = fixture();
    const hooks = createSolidHooks(client);
    const el = document.createElement("div");
    const stop = createRoot(dispose => {
      const observed = hooks.useView(list, { demand: "auto", parkMs: 0 });
      observed.observeVisibility(el);
      io.emit(el, false);
      vi.advanceTimersByTime(110);
      expect(snapshot()?.priority).toBe("background");
      const sibling = hooks.useView(list, { parkMs: 0 });
      expect(snapshot()?.priority).toBe("user-visible");
      expect(client.activeCuts()).toBe(1);
      sibling.dispose();
      expect(snapshot()?.priority).toBe("background");
      return dispose;
    });
    stop();
  });

  it("borrows a mounted h read and releases its owner without disposing the subscription", () => {
    const io = viewport();
    const { client, snapshot } = fixture();
    const mounted = client.mount(list);
    const host = document.createElement("main");
    const screen = mount(host, () => {
      const demand = bindViewDemand(mounted);
      return html.article({ ref: demand.observeVisibility }, "tasks");
    });
    io.emit(host.querySelector("article")!, false);
    vi.advanceTimersByTime(101);
    expect(snapshot()?.priority).toBe("background");
    screen.unmount();
    expect(snapshot()).toBeUndefined();
    expect(client.activeCuts()).toBe(1);
    expect(io.stop).toHaveBeenCalledOnce();
    mounted.dispose();
  });

  it("reuses a mounted read for later hover demand before and after readiness", async () => {
    const h = createMemoryHarness({ views: [list], tables: db, initialData: { tasks: [{ id: "a", project: "one" }] } });
    try {
      const sent = vi.spyOn(h.transport.client, "send");
      const hook = createSolidHooks(h.client, { demand: "auto" }).useView(list, { parkMs: 0 });
      const hover = () => h.client.demand(list, undefined, { priority: "user-visible", reason: "hover" });
      expect(hook.ready()).toBe(false);
      const early = hover();
      expect(early.status.get().state).toBe("promoted");
      early.release();
      await h.flush();
      expect(hook.ready()).toBe(true);
      expect(await hover().done).toEqual({ state: "promoted" });
      expect(sent.mock.calls.filter(([m]) => m.type === "subscribe")).toHaveLength(1);
      hook.dispose();
      expect(h.client.activeCuts()).toBe(0);
    } finally { await h.dispose(); }
  });

  it("adopts an in-flight destination without a second subscribe and relinquishes critical priority at readiness", async () => {
    const h = createMemoryHarness({ views: [list], tables: db, initialData: { tasks: [{ id: "a", project: "one" }] } });
    try {
      const send = h.transport.client.send.bind(h.transport.client);
      let deliver: (() => void) | undefined;
      const sent = vi.spyOn(h.transport.client, "send").mockImplementation(m => {
        if (m.type !== "subscribe") return send(m);
        deliver = () => { send(m); };
      });
      const next = h.client.demand(list, undefined, { priority: "user-visible", reason: "hover" });
      await vi.waitFor(() => expect(deliver).toBeDefined());
      const release = h.client.acquireForegroundHold("navigation", "critical");
      const hooks = createSolidHooks(h.client, { demand: "auto" });
      const handle = hooks.useView(list, { parkMs: 0 });
      const second = hooks.useView(list, { parkMs: 0 });
      expect(h.client.inspect().activeCuts[0]?.demand?.owners).toBe(2);
      const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      next.release();
      second.dispose();
      expect(h.client.inspect().activeCuts[0]?.demand?.owners).toBe(1);
      expect(h.client.inspect().activeCuts[0]?.demand?.priority).toBe("critical");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      setTimeout(deliver!, 2000);
      vi.advanceTimersByTime(1999);
      expect(handle.ready()).toBe(false);
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      vi.advanceTimersByTime(1);
      vi.useRealTimers();
      release();
      await next.done;
      await h.flush();
      expect(handle.count()).toBe(1);
      expect(h.client.inspect().activeCuts[0]?.demand?.priority).toBe("user-visible");
      expect(sent.mock.calls.filter(([m]) => m.type === "subscribe")).toHaveLength(1);
      handle.dispose();
      expect(h.client.inspect().scheduler.jobs).toHaveLength(0);
      expect(h.client.activeCuts()).toBe(0);
    } finally { await h.dispose(); }
  });

  it("drops cancelled destinations and adopts a confirmed parked read without waiting for the network", async () => {
    const h = createMemoryHarness({ views: [list], tables: db, initialData: { tasks: [{ id: "a", project: "one" }] } });
    try {
      const sent = vi.spyOn(h.transport.client, "send");
      const hooks = createSolidHooks(h.client, { demand: "auto" });
      const a = hooks.useView(list);
      await h.flush();
      a.dispose();
      const hold = h.client.acquireForegroundHold("navigation", "critical");
      const b = hooks.useView(list, { params: { project: "two" }, parkMs: 0 });
      expect(h.client.inspect().activeCuts.some(c => c.demand?.priority === "critical")).toBe(true);
      b.dispose();
      const back = hooks.useView(list);
      expect(back.count()).toBe(1);
      expect(back.ready()).toBe(true);
      expect(h.client.inspect().activeCuts.map(c => c.demand?.priority)).toEqual(["user-visible"]);
      hold();
      await h.flush();
      expect(sent.mock.calls.filter(([m]) => m.type === "subscribe")).toHaveLength(2);
      back.dispose({ parkMs: 0 });
      expect(h.client.activeCuts()).toBe(0);
    } finally { await h.dispose(); }
  });

  it("suspends hover speculation when hidden but lets a critical owner run and later demote", async () => {
    const { client, send } = fixture();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    const hover = client.demand(list, undefined, { reason: "hover", priority: "user-visible" });
    const sibling = client.demand(list, undefined, { reason: "viewport" });
    await Promise.resolve();
    expect(hover.status.get()).toMatchObject({ state: "suspended", reason: "hidden" });
    expect(client.activeCuts()).toBe(0);
    sibling.setPriority("critical");
    await vi.waitFor(() => expect(client.activeCuts()).toBe(1));
    sibling.setPriority("background");
    hover.release();
    expect(send.mock.calls.map(([m]) => m.type === "setPriority" && m.priority).filter(Boolean))
      .toEqual(["user-visible", "background"]);
    sibling.release();
    expect(client.activeCuts()).toBe(0);
  });
});
