import { afterEach, describe, expect, it, vi } from "vitest";
import { AsyncResult, clock, type DeltaFrame } from "@doeixd/uivm-core";
import {
  attachRelations, createClient, createDb, createInMemoryTransport, createMemoryUrlAdapter, createOfflineTransport,
  createBroadcastTabTransport, createServer, defineDerivedView, defineSurface, defineView, mountQuerySpec, table,
  type ClientMessage, type ServerMessage, type Transport,
} from "../src/index.js";
import { defineRoute, defineRouter } from "../src/router.js";

const items = table<{ id: string; n: number }>("items", { key: "id" });
const page = defineView("page", { items }, (q, { items }) =>
  q.from({ i: items }).orderBy(({ i }) => i.n, "asc").limit(25).select(({ i }) => ({ id: i.id, n: i.n })),
);
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
  vi.unstubAllGlobals();
});
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

function fixture() {
  const sent: ClientMessage[] = [];
  let receive!: (msg: ServerMessage) => void;
  const transport: Transport = {
    send(msg) { if (msg.type !== "frame") sent.push(msg); },
    onMessage(handler) { receive = handler; return () => {}; },
  };
  const client = createClient({ transport, views: [page], scheduler: { background: { resumeDelayMs: 0 } } });
  cleanup.push(() => client.dispose());
  const list = client.mount(page);
  const frame = (extra: Partial<DeltaFrame>) => receive({ type: "frame", frame: {
    cutId: list.cutId, watermark: 1n, deltas: [], hasMore: true, capabilities: ["scheduledWindowsV1"], ...extra,
  } });
  const reply = (requestId: number, appliedLimit: number, paramEpoch = 0) =>
    frame({ paramEpoch, windowReady: { requestId, appliedLimit, hasMore: true } });
  frame({});
  return { list, sent, transport, client, frame, reply, limits: () => sent.filter(m => m.type === "setLimit") };
}

describe("mounted window ownership", () => {
  it("joins a larger foreground request without shrinking it", async () => {
    const { list, limits, reply } = fixture();
    list.loadMore(75);
    const warm = list.warmWindow({ maxRows: 50, priority: "user-visible" });
    await flush();
    expect(limits().map(m => m.limit)).toEqual([100]);
    reply(1, 100);
    expect(await warm.done).toMatchObject({ state: "completed" });
    expect(list.windowLimit()).toBe(100);
    expect(list.expanding?.()).toBe(false);
  });

  it("reuses cancelled work, promotes once and preserves critical priority", async () => {
    const { list, limits, sent, reply } = fixture();
    const first = list.warmWindow({ maxRows: 50 });
    await flush();
    first.cancel();
    const second = list.warmWindow({ maxRows: 50 });
    await flush();
    const third = list.warmWindow({ maxRows: 50, priority: "critical" });
    list.loadMore(25);
    expect(limits()).toHaveLength(1);
    reply(1, 50);
    expect((await second.done).state).toBe("completed");
    expect((await third.done).state).toBe("completed");
    expect(sent.filter(m => m.type === "setPriority").map(m => m.priority)).toEqual(["critical"]);
  });

  it("recovers pagination after a clamped warm confirmation", async () => {
    const { list, limits, reply } = fixture();
    const handle = list.warmWindow({ maxRows: 50 });
    await flush();
    reply(1, 25);
    await handle.done;
    list.loadMore(25);
    expect(limits().map(m => m.requestId)).toEqual([1, 2]);
    reply(2, 50);
    expect(list.expanding?.()).toBe(false);
  });

  it("rolls back throwing sends on both borrowed and speculative cuts", async () => {
    const { list, transport, client } = fixture();
    transport.send = () => { throw Error("closed"); };
    const warm = list.warmWindow({ maxRows: 50 });
    expect((await warm.done).state).toBe("failed");
    list.loadMore(25);
    expect(list.expanding?.()).toBe(false);
    const pre = client.preload(page, {}, { priority: "background", strategy: "expand", maxRows: 50 });
    expect((await pre.done).state).toBe("failed");
    expect(client.inspect().scheduler.inFlightCount).toBe(0);
  });

  it("ignores stale control errors and releases a matching pagination hold", () => {
    const { list, frame, client } = fixture();
    list.loadMore(25);
    list.loadMore(25);
    const fail = (id: string) => frame({ cutId: "@controlError", deltas: [{
      path: [list.cutId, "setLimit", "0", id], value: AsyncResult.fail(Error("rejected")), clock: clock(0n, 0), weight: -1,
    }] });
    fail("1");
    expect(list.expanding?.()).toBe(true);
    fail("2");
    expect(list.expanding?.()).toBe(false);
    expect(client.inspect().scheduler.holdCount).toBe(0);
  });

  it("does not complete a new epoch from stale confirmation", async () => {
    const { list, frame, limits, reply } = fixture();
    list.updateParams({ x: ["changed"] });
    const handle = list.warmWindow({ maxRows: 50 });
    await flush();
    expect(handle.status().state).not.toBe("completed");
    frame({ paramEpoch: 1 });
    await flush();
    expect(limits()[0]).toMatchObject({ paramEpoch: 1, limit: 50 });
    reply(1, 50, 1);
    expect((await handle.done).state).toBe("completed");
  });

  it("refreshes parking in place and refuses background borrowing from a parked handle", async () => {
    const { list, sent, client } = fixture();
    client.park(list);
    client.park(list, { maxParked: NaN });
    expect((await list.warmWindow({ maxRows: 50 }).done).state).toBe("cancelled");
    expect(client.mount(page).cutId).toBe(list.cutId);
    expect(sent.filter(m => m.type === "unsubscribe")).toHaveLength(0);
  });

  it("wakes suspended work on connection changes", async () => {
    const connection = Object.assign(new EventTarget(), { saveData: true });
    vi.stubGlobal("navigator", { connection });
    const { list, limits } = fixture();
    list.warmWindow({ maxRows: 50 });
    await flush();
    expect(limits()).toHaveLength(0);
    connection.saveData = false;
    connection.dispatchEvent(new Event("change"));
    await flush();
    expect(limits()).toHaveLength(1);
  });

  it("retained query warming keeps extra rows hidden and released handles inactive", async () => {
    const db = attachRelations(createDb({ items }), () => ({}));
    const spec = db.q.items.all().orderBy("n", "asc").limit(25).retain(10000);
    const views = spec.toViewDefs();
    const wire = createInMemoryTransport();
    const server = createServer({ tables: [items], views, transport: wire.server, initialData: {
      items: Array.from({ length: 60 }, (_, n) => ({ id: String(n), n })),
    } });
    cleanup.push(() => server.close());
    const client = createClient({ transport: wire.client, views, scheduler: { background: { resumeDelayMs: 0 } } });
    cleanup.push(() => client.dispose());
    const list = mountQuerySpec(client, spec);
    await wire.idle();
    expect((await list.warmWindow({ maxRows: 50 }).done).state).toBe("completed");
    expect(list.count()).toBe(25);
    list.loadMore(25);
    expect(list.count()).toBe(50);
    list.dispose();
    expect((await list.warmWindow({ maxRows: 60 }).done).state).toBe("cancelled");
  });
});

it("replays unsent subscriptions and offline deltas without duplicating resumed cuts", () => {
  const sent: ClientMessage[] = [];
  const transport = createOfflineTransport({
    status: "connecting",
    send(m) { if (m.type !== "frame") sent.push(m); },
    onMessage: () => () => {},
  }, { resubscribeOnReconnect: false, retryUnackedOnDrop: false });
  cleanup.push(() => transport.close());
  const sub = { type: "subscribe", view: "page", params: {}, cutId: "x" } as const;
  const write = { type: "mutate", table: "items", key: "1", op: "delete", clientSeq: 1 } as const;
  transport.send(sub);
  transport.setOnline(true);
  transport.send(write);
  transport.setOnline(false);
  const limit = { type: "setLimit", cutId: "x", limit: 50, requestId: 1 } as const;
  transport.send(limit);
  transport.send({ ...write, clientSeq: 2 });
  transport.setOnline(true);
  expect(sent).toEqual([sub, write, limit, { ...write, clientSeq: 2 }]);
});

it("preserves resident priority on reconnect", () => {
  const sent: ClientMessage[] = [];
  const transport = createOfflineTransport({
    send(m) { if (m.type !== "frame") sent.push(m); },
    onMessage: () => () => {},
  }, { initialOnline: true });
  cleanup.push(() => transport.close());
  transport.send({ type: "subscribe", view: "page", params: {}, cutId: "x", priority: "critical" });
  transport.send({ type: "setLimit", cutId: "x", limit: 50, requestId: 1, priority: "background" });
  transport.setOnline(false);
  transport.setOnline(true);
  expect(sent.at(-1)).toMatchObject({ type: "subscribe", priority: "critical", window: { limit: 50 } });
});

it("preloads distinct parameterizations of one surface view", () => {
  const { client } = fixture();
  const spy = vi.spyOn(client, "preload").mockImplementation(() => () => {});
  const surface = defineSurface({ views: { a: page, b: page, c: page } }, () => null);
  surface.preload(client, { params: { a: { x: [1] }, b: { x: [2] }, c: { x: [1] } } });
  expect(spy).toHaveBeenCalledTimes(2);
});

it("keeps the newest navigation during synchronous guard and abort reentry", () => {
  const { client } = fixture();
  let enter!: () => void;
  const def = defineRouter({ routes: [
    defineRoute({ id: "home", path: "/" }),
    defineRoute({ id: "a", path: "/a", beforeEnter: () => { enter(); } }),
    defineRoute({ id: "b", path: "/b" }),
    defineRoute({ id: "pending", path: "/pending", beforeEnter: ({ signal }) => {
      signal.addEventListener("abort", () => enter());
      return new Promise<void>(() => {});
    } }),
  ] });
  const router = def.createClientRouter(client, { adapter: createMemoryUrlAdapter("/") });
  cleanup.push(() => router.dispose());
  enter = () => router.navigate("b");
  router.navigate("a");
  expect(router.current().id).toBe("b");
  router.navigate("pending");
  router.navigate("home");
  expect(router.current().id).toBe("b");
  expect(client.inspect().scheduler.holdCount).toBe(0);
});

it("does not promote a derived preload until its completion is consumed", async () => {
  const other = { ...page, name: "other" };
  const derived = defineDerivedView({ name: "combined", from: page, with: { other } });
  const client = createClient({ transport: { send() {}, onMessage: () => () => {} }, views: [page, other] });
  cleanup.push(() => client.dispose());
  await client.withPriority("critical", async () => {
    const group = client.preload(derived, {}, { priority: "background" });
    await flush();
    const priorities = () => client.inspect().scheduler.jobs.map(job => job.effectivePriority);
    expect(priorities()).toEqual(["background", "background"]);
    const waiting = group.done.then(result => result.state);
    await flush();
    expect(priorities()).toEqual(["critical", "critical"]);
    group.cancel();
    expect(await waiting).toBe("cancelled");
  });
});

it("relays both window controls under the follower cut namespace", () => {
  const listeners = new Set<(event: { data: unknown }) => void>();
  class Channel {
    addEventListener(_: string, listener: (event: { data: unknown }) => void) { listeners.add(listener); }
    removeEventListener(_: string, listener: (event: { data: unknown }) => void) { listeners.delete(listener); }
    postMessage(data: unknown) { for (const fn of listeners) fn({ data }); }
    close() {}
  }
  const sent: ClientMessage[] = [];
  const leader = createBroadcastTabTransport({ role: "leader", channelCtor: Channel, upstream: {
    send(m) { if (m.type !== "frame") sent.push(m); }, onMessage: () => () => {},
  } });
  const follower = createBroadcastTabTransport({ role: "follower", tabId: "peer", channelCtor: Channel });
  cleanup.push(() => leader.close(), () => follower.close());
  follower.send({ type: "subscribe", view: "page", cutId: "one", params: {} });
  follower.send({ type: "setLimit", cutId: "one", limit: 50, requestId: 3 });
  follower.send({ type: "setPriority", cutId: "one", priority: "critical" });
  expect(sent).toMatchObject([
    { type: "subscribe", cutId: "__tab:peer::one" },
    { type: "setLimit", cutId: "__tab:peer::one", requestId: 3 },
    { type: "setPriority", cutId: "__tab:peer::one", priority: "critical" },
  ]);
});
