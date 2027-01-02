// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { AsyncResult, type DeltaFrame } from "@doeixd/uivm-core";
import {
  createInMemoryTransport,
  createServer,
  createSseTransport,
  createSseTransportHandler,
  defineAction,
  defineView,
  eq,
  implementAction,
  localSingleton,
  table,
  type ClientMessage,
  type EventSourceLike,
  type ServerMessage,
} from "../src/index.js";
import { serverInsertAsync } from "../src/server.js";

interface Item {
  readonly id: string;
  readonly groupId: string;
  readonly seq: number;
  readonly payload: string;
}

const items = table<Item>("items", { key: "id" });
const filter = localSingleton("filter", { groupId: "g1" });

const itemsByGroup = defineView({
  name: "itemsByGroup",
  tables: { items, filter },
  query: (q, t) =>
    q
      .from({ i: t.items })
      .innerJoin({ f: t.filter }, ({ i, f }) => eq(i.groupId, f.groupId))
      .orderBy(({ i }) => i.seq, "asc")
      .limit(10)
      .select(({ i }) => ({
        id: i.id,
        groupId: i.groupId,
        seq: i.seq,
        payload: i.payload,
      })),
});

function makeItems(groupId: string, count: number, padLen = 120): Item[] {
  const pad = "x".repeat(padLen);
  return Array.from({ length: count }, (_, idx) => ({
    id: `${groupId}-${String(idx + 1).padStart(2, "0")}`,
    groupId,
    seq: idx + 1,
    payload: `${groupId}#${idx + 1}:${pad}`,
  }));
}

class InstantEs implements EventSourceLike {
  readyState = 1;
  addEventListener() {}
  removeEventListener() {}
  close() {
    this.readyState = 2;
  }
}

describe("Server Effect v4 Structured Concurrency, Priority Promotion & SSE Control Scheduling", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      try {
        cleanups.pop()!();
      } catch {
        /* ignore */
      }
    }
  });

  it("1. saturated maxBackgroundQueries: 1 + maxBackgroundBytesPerSecond: 100: promoting queued background cut B delivers B immediately at foreground priority without a second promotion", async () => {
    const mem = createInMemoryTransport();
    const frames: DeltaFrame[] = [];
    mem.client.onMessage((m: ServerMessage) => {
      if (m.type === "frame") frames.push(m.frame);
    });

    const server = createServer({
      transport: mem.server,
      tables: [items],
      views: [itemsByGroup],
      initialData: {
        items: [
          ...makeItems("g0", 5, 200),
          ...makeItems("gA", 5, 200),
          ...makeItems("gB", 5, 200),
        ],
      },
      scheduler: {
        maxBackgroundQueries: 1,
        maxBackgroundBytesPerSecond: 100,
      },
    });
    cleanups.push(() => server.close());

    // Warmup background cut g0 drains initial 100-byte burst and drives bgByteTokens deep negative (~ -1000 bytes -> ~10s refill wait).
    mem.client.send({
      type: "subscribe",
      cutId: "cut-warmup",
      view: itemsByGroup.name,
      params: { "filter.groupId": ["g0"] },
      priority: "background",
    });
    await mem.idle();
    expect(frames.some((f) => f.cutId === "cut-warmup")).toBe(true);

    // Cut A takes the single background query permit; its outbound frame is now stalled in backgroundOutbound waiting on byte tokens!
    mem.client.send({
      type: "subscribe",
      cutId: "cut-A",
      view: itemsByGroup.name,
      params: { "filter.groupId": ["gA"] },
      priority: "background",
    });
    // Cut B arrives while maxBackgroundQueries: 1 is saturated -> queued in bgTaskQueue!
    mem.client.send({
      type: "subscribe",
      cutId: "cut-B",
      view: itemsByGroup.name,
      params: { "filter.groupId": ["gB"] },
      priority: "background",
    });
    await mem.idle();

    expect(frames.some((f) => f.cutId === "cut-A")).toBe(false);
    expect(frames.some((f) => f.cutId === "cut-B")).toBe(false);
    expect(server.inspect().scheduler?.inFlightBackgroundQueries).toBe(1);
    expect(server.inspect().scheduler?.queuedBackgroundTasks).toBe(1);

    // Single setPriority("user-visible") promotes queued Cut B -> MUST create Cut B at user-visible
    // and deliver its initial frame IMMEDIATELY via foregroundOutbound (bypassing background byte throttle)!
    mem.client.send({
      type: "setPriority",
      cutId: "cut-B",
      priority: "user-visible",
    });
    await mem.idle();

    const frameB = frames.find((f) => f.cutId === "cut-B");
    expect(frameB).toBeDefined();
    expect(frameB!.deltas.length).toBe(5);
    expect(frames.some((f) => f.cutId === "cut-A")).toBe(false);

    const cutBInspect = server.inspect().activeCuts.find((c) => c.cutId === "cut-B");
    expect(cutBInspect?.priority).toBe("user-visible");
    expect(server.inspect().scheduler?.queuedBackgroundTasks).toBe(0);
  });

  it("2. preserves monotonic lastWindowReqId across foreground promotion so a delayed older background setLimit cannot shrink a newer window", async () => {
    const mem = createInMemoryTransport();
    const server = createServer({
      transport: mem.server,
      tables: [items],
      views: [itemsByGroup],
      initialData: { items: makeItems("g1", 25, 20) },
    });
    cleanups.push(() => server.close());

    // Subscribe as background with window requestId 1, limit 5
    mem.client.send({
      type: "subscribe",
      cutId: "cut-mono",
      view: itemsByGroup.name,
      params: { "filter.groupId": ["g1"] },
      paramEpoch: 2,
      priority: "background",
      window: { requestId: 1, limit: 5 },
    });
    await mem.idle();
    expect(server.inspect().activeCuts[0]!.rootRows).toBe(5);

    // Promote to user-visible and expand to limit 20 with requestId 4
    mem.client.send({
      type: "setPriority",
      cutId: "cut-mono",
      paramEpoch: 2,
      priority: "user-visible",
    });
    mem.client.send({
      type: "setLimit",
      cutId: "cut-mono",
      paramEpoch: 2,
      requestId: 4,
      limit: 20,
      priority: "user-visible",
    });
    await mem.idle();
    expect(server.inspect().activeCuts[0]!.rootRows).toBe(20);

    // Even if another priority bounce happens, a delayed older requestId (2 or 3) MUST NOT shrink the 20-row window!
    mem.client.send({
      type: "setLimit",
      cutId: "cut-mono",
      paramEpoch: 2,
      requestId: 2,
      limit: 8,
      priority: "background",
    });
    mem.client.send({
      type: "setPriority",
      cutId: "cut-mono",
      paramEpoch: 2,
      priority: "background",
    });
    mem.client.send({
      type: "setPriority",
      cutId: "cut-mono",
      paramEpoch: 2,
      priority: "user-visible",
    });
    mem.client.send({
      type: "setLimit",
      cutId: "cut-mono",
      paramEpoch: 2,
      requestId: 3,
      limit: 6,
      priority: "background",
    });
    await mem.idle();
    expect(server.inspect().activeCuts[0]!.rootRows).toBe(20);

    // Newer requestId 5 succeeds cleanly
    mem.client.send({
      type: "setLimit",
      cutId: "cut-mono",
      paramEpoch: 2,
      requestId: 5,
      limit: 25,
      priority: "user-visible",
    });
    await mem.idle();
    expect(server.inspect().activeCuts[0]!.rootRows).toBe(25);
  });

  it("3. background setLimit on an already-mounted foreground cut throttles ONLY that expansion without downgrading subsequent live updates", async () => {
    const mem = createInMemoryTransport();
    const frames: DeltaFrame[] = [];
    mem.client.onMessage((m: ServerMessage) => {
      if (m.type === "frame") frames.push(m.frame);
    });

    const server = createServer({
      transport: mem.server,
      tables: [items],
      views: [itemsByGroup],
      initialData: {
        items: [
          ...makeItems("g0", 5, 200),
          ...makeItems("g1", 20, 120),
          ...makeItems("g2", 5, 120),
        ],
      },
      scheduler: {
        maxBackgroundQueries: 1,
        maxBackgroundBytesPerSecond: 100,
      },
    });
    cleanups.push(() => server.close());

    // Mount two foreground cuts: cut-fg (g1, limit 5) and cut-other (g2, limit 5)
    mem.client.send({
      type: "subscribe",
      cutId: "cut-fg",
      view: itemsByGroup.name,
      params: { "filter.groupId": ["g1"] },
      paramEpoch: 1,
      priority: "user-visible",
      window: { requestId: 1, limit: 5 },
    });
    mem.client.send({
      type: "subscribe",
      cutId: "cut-other",
      view: itemsByGroup.name,
      params: { "filter.groupId": ["g2"] },
      paramEpoch: 1,
      priority: "user-visible",
      window: { requestId: 1, limit: 5 },
    });
    await mem.idle();

    // Drain background byte budget via g0
    mem.client.send({
      type: "subscribe",
      cutId: "cut-bg-drain",
      view: itemsByGroup.name,
      params: { "filter.groupId": ["g0"] },
      priority: "background",
    });
    await mem.idle();

    const fgFramesBefore = frames.filter((f) => f.cutId === "cut-fg").length;

    // Speculative background prefetchMore on mounted foreground cut-fg (requestId 2, limit 15, priority: "background")
    mem.client.send({
      type: "setLimit",
      cutId: "cut-fg",
      paramEpoch: 1,
      requestId: 2,
      limit: 15,
      priority: "background",
    });
    await mem.idle();

    // 1. Expansion response is throttled in backgroundOutbound (not delivered yet!)
    expect(frames.filter((f) => f.cutId === "cut-fg").length).toBe(fgFramesBefore);
    // 2. Resident cut priority MUST remain "user-visible" (NOT downgraded to "background"!)
    const fgCut = server.inspect().activeCuts.find((c) => c.cutId === "cut-fg");
    expect(fgCut?.priority).toBe("user-visible");
    expect(fgCut?.arrangementPriority).toBe("user-visible");

    // 3. An ordinary live update on cut-fg MUST deliver IMMEDIATELY at foreground priority (not stuck behind background throttle!)
    server.insert(items, { id: "g1-00", groupId: "g1", seq: 0, payload: "urgent-live-update" });
    await mem.idle();

    const fgFramesAfter = frames.filter((f) => f.cutId === "cut-fg");
    expect(fgFramesAfter.length).toBeGreaterThan(fgFramesBefore);
    const hasUrgent = fgFramesAfter.some((f) =>
      f.deltas.some((d) => d.path[0] === "g1-00"),
    );
    expect(hasUrgent).toBe(true);
  });

  it("4. unsubscribing a cut with a throttled queued outbound frame immediately frees its background query permit for queued cut B", async () => {
    const mem = createInMemoryTransport();
    const frames: DeltaFrame[] = [];
    mem.client.onMessage((m: ServerMessage) => {
      if (m.type === "frame") frames.push(m.frame);
    });

    const server = createServer({
      transport: mem.server,
      tables: [items],
      views: [itemsByGroup],
      initialData: {
        items: [
          ...makeItems("g0", 5, 200),
          ...makeItems("gA", 5, 200),
          ...makeItems("gB", 5, 200),
        ],
      },
      scheduler: {
        maxBackgroundQueries: 1,
        maxBackgroundBytesPerSecond: 100,
      },
    });
    cleanups.push(() => server.close());

    // Exhaust background byte tokens
    mem.client.send({
      type: "subscribe",
      cutId: "cut-warmup",
      view: itemsByGroup.name,
      params: { "filter.groupId": ["g0"] },
      priority: "background",
    });
    await mem.idle();

    // Cut A consumes the single background query permit and stalls in backgroundOutbound; Cut B queues behind it
    mem.client.send({
      type: "subscribe",
      cutId: "cut-A",
      view: itemsByGroup.name,
      params: { "filter.groupId": ["gA"] },
      priority: "background",
    });
    mem.client.send({
      type: "subscribe",
      cutId: "cut-B",
      view: itemsByGroup.name,
      params: { "filter.groupId": ["gB"] },
      priority: "background",
    });
    await mem.idle();

    expect(server.inspect().activeCuts.some((c) => c.cutId === "cut-A")).toBe(true);
    expect(server.inspect().activeCuts.some((c) => c.cutId === "cut-B")).toBe(false);
    expect(server.inspect().scheduler?.inFlightBackgroundQueries).toBe(1);
    expect(server.inspect().scheduler?.queuedBackgroundTasks).toBe(1);

    // Unsubscribe cut-A -> MUST drop cut-A's queued outbound frame, invoke onSent permit release,
    // clear queuedSubscribeEpoch, and IMMEDIATELY launch queued cut-B!
    mem.client.send({ type: "unsubscribe", cutId: "cut-A" });
    await mem.idle();

    expect(server.inspect().activeCuts.some((c) => c.cutId === "cut-A")).toBe(false);
    expect(server.inspect().activeCuts.some((c) => c.cutId === "cut-B")).toBe(true);
    expect(server.inspect().scheduler?.queuedBackgroundTasks).toBe(0);
    expect(server.inspect().scheduler?.inFlightBackgroundQueries).toBe(1);
    // Cancelled cut-A's dead frame was dropped and never delivered
    expect(frames.some((f) => f.cutId === "cut-A")).toBe(false);

    // Re-subscribing cut-A with epoch 0 still works cleanly because queuedSubscribeEpoch was cleaned up
    mem.client.send({
      type: "subscribe",
      cutId: "cut-A",
      view: itemsByGroup.name,
      params: { "filter.groupId": ["gA"] },
      paramEpoch: 0,
      priority: "user-visible",
    });
    await mem.idle();
    expect(frames.some((f) => f.cutId === "cut-A")).toBe(true);
  });

  it("5. Effect v4 FIFO mutation worker executes mutations/actions strictly in order, isolates errors without poisoning, and shuts down cleanly on server.close()", async () => {
    const executionLog: string[] = [];
    let releasePersist1!: () => void;
    let releasePersistClose!: () => void;

    const pingAction = implementAction(
      defineAction<{ label: string; fail?: boolean }, string>({ name: "step" }),
      {
        handler: async ({ input }) => {
          executionLog.push(`action:start:${input.label}`);
          await new Promise((r) => setTimeout(r, 10));
          if (input.fail) {
            executionLog.push(`action:fail:${input.label}`);
            throw new Error(`boom:${input.label}`);
          }
          executionLog.push(`action:end:${input.label}`);
          return `ok:${input.label}`;
        },
      },
    );

    const mem = createInMemoryTransport();
    const acks: DeltaFrame[] = [];
    mem.client.onMessage((m: ServerMessage) => {
      if (m.type === "frame" && (m.frame.cutId === "@ack" || m.frame.cutId === "@action")) {
        acks.push(m.frame);
      }
    });

    const server = createServer({
      transport: mem.server,
      tables: [items],
      views: [itemsByGroup],
      actions: [pingAction],
      persistence: {
        async persist(ops) {
          const key = ops[0]?.key ?? "";
          executionLog.push(`persist:start:${key}`);
          if (key === "m1") {
            await new Promise<void>((r) => {
              releasePersist1 = r;
            });
          } else if (key === "m2-fail") {
            executionLog.push(`persist:fail:${key}`);
            throw new Error("DB constraint failure");
          }
          executionLog.push(`persist:end:${key}`);
          return undefined;
        },
      },
    });
    cleanups.push(() => server.close());

    // Queue 4 operations back-to-back: slow m1 -> failing m2 -> failing action -> succeeding m3 & action
    mem.client.send({
      type: "mutate",
      clientSeq: 1,
      table: "items",
      op: "insert",
      key: "m1",
      row: { id: "m1", groupId: "g1", seq: 1, payload: "one" },
    });
    mem.client.send({
      type: "mutate",
      clientSeq: 2,
      table: "items",
      op: "insert",
      key: "m2-fail",
      row: { id: "m2-fail", groupId: "g1", seq: 2, payload: "two" },
    });
    mem.client.send({
      type: "action",
      clientSeq: 3,
      action: "step",
      input: { label: "bad", fail: true },
    });
    mem.client.send({
      type: "mutate",
      clientSeq: 4,
      table: "items",
      op: "insert",
      key: "m3-ok",
      row: { id: "m3-ok", groupId: "g1", seq: 3, payload: "three" },
    });
    mem.client.send({
      type: "action",
      clientSeq: 5,
      action: "step",
      input: { label: "good" },
    });

    await new Promise((r) => setTimeout(r, 20));
    // Strict FIFO: m2 MUST NOT have started while m1 is awaiting persistence!
    expect(executionLog).toEqual(["persist:start:m1"]);
    releasePersist1();

    await new Promise((r) => setTimeout(r, 80));
    expect(executionLog).toEqual([
      "persist:start:m1",
      "persist:end:m1",
      "persist:start:m2-fail",
      "persist:fail:m2-fail",
      "action:start:bad",
      "action:fail:bad",
      "persist:start:m3-ok",
      "persist:end:m3-ok",
      "action:start:good",
      "action:end:good",
    ]);

    // Errors on seq 2 & 3 MUST NOT poison seq 4 & 5!
    const ackBySeq = (seq: number) => acks.find((f) => f.deltas[0]?.ackClientSeq === seq);
    expect(AsyncResult.isSuccess(ackBySeq(1)!.deltas[0]!.value)).toBe(true);
    expect(AsyncResult.isFailure(ackBySeq(2)!.deltas[0]!.value)).toBe(true);
    expect(AsyncResult.isFailure(ackBySeq(3)!.deltas[0]!.value)).toBe(true);
    expect(AsyncResult.isSuccess(ackBySeq(4)!.deltas[0]!.value)).toBe(true);
    expect(AsyncResult.isSuccess(ackBySeq(5)!.deltas[0]!.value)).toBe(true);
    expect(server.inspect().tables.items).toBe(2);

    // Shutdown test: in-flight and queued insertAsync promises MUST reject deterministically on server.close()!
    const closingServer = createServer({
      tables: [items],
      views: [itemsByGroup],
      persistence: {
        async persist() {
          await new Promise<void>((r) => {
            releasePersistClose = r;
          });
          return undefined;
        },
      },
    });

    const inFlight = serverInsertAsync(closingServer, items, {
      id: "c1",
      groupId: "g1",
      seq: 1,
      payload: "slow",
    });
    const queued = serverInsertAsync(closingServer, items, {
      id: "c2",
      groupId: "g1",
      seq: 2,
      payload: "queued",
    });

    await new Promise((r) => setTimeout(r, 15));
    closingServer.close();
    releasePersistClose?.();

    await expect(inFlight).rejects.toThrow(/Server is closed/);
    await expect(queued).rejects.toThrow(/Server is closed/);
    await expect(
      serverInsertAsync(closingServer, items, {
        id: "c3",
        groupId: "g1",
        seq: 3,
        payload: "after-close",
      }),
    ).rejects.toThrow(/Server is closed/);
  });

  it("6. connection-scoped resource registry tears down cuts, queued tasks, outbound frames, presence, and epoch markers atomically and idempotently on disconnect", async () => {
    const sse = createSseTransportHandler({ heartbeatMs: 0 });
    const server = createServer({
      transport: sse.serverTransport,
      tables: [items],
      views: [itemsByGroup],
      initialData: {
        items: [
          ...makeItems("g0", 5, 200),
          ...makeItems("gA", 5, 200),
          ...makeItems("gB", 5, 200),
        ],
      },
      scheduler: {
        maxBackgroundQueries: 1,
        maxBackgroundBytesPerSecond: 100,
      },
    });
    cleanups.push(() => {
      server.close();
      sse.close();
    });

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const res1 = sse.GET(new Request("http://localhost/events?connId=conn1", { signal: ac1.signal }));
    const res2 = sse.GET(new Request("http://localhost/events?connId=conn2", { signal: ac2.signal }));
    cleanups.push(() => {
      ac1.abort();
      ac2.abort();
      void res1.body?.cancel().catch(() => {});
      void res2.body?.cancel().catch(() => {});
    });

    // conn1 drains bg byte budget, starts throttled cut-A (holding the single bg permit!), queues cut-B, and joins presence
    await sse.POST(
      new Request("http://localhost/control", {
        method: "POST",
        headers: { "content-type": "application/json", "x-uivm-conn-id": "conn1" },
        body: JSON.stringify([
          { type: "subscribe", cutId: "warmup", view: itemsByGroup.name, params: { "filter.groupId": ["g0"] }, priority: "background" },
          { type: "subscribe", cutId: "cut-A", view: itemsByGroup.name, params: { "filter.groupId": ["gA"] }, priority: "background" },
          { type: "subscribe", cutId: "cut-B", view: itemsByGroup.name, params: { "filter.groupId": ["gB"] }, priority: "background" },
          { type: "presence", room: "r1", peerId: "p1", op: "join", data: { active: true } },
        ]),
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(server.inspect().scheduler?.inFlightBackgroundQueries).toBe(1);
    expect(server.inspect().scheduler?.queuedBackgroundTasks).toBe(1);

    // conn2 queues cut-C behind conn1's permit
    await sse.POST(
      new Request("http://localhost/control", {
        method: "POST",
        headers: { "content-type": "application/json", "x-uivm-conn-id": "conn2" },
        body: JSON.stringify({
          type: "subscribe",
          cutId: "cut-C",
          view: itemsByGroup.name,
          params: { "filter.groupId": ["gB"] },
          priority: "background",
        }),
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(server.inspect().scheduler?.queuedBackgroundTasks).toBe(2);

    // Disconnect conn1 -> MUST tear down conn1's cuts, queued cut-B, outbound permit, and presence, freeing the permit for conn2's cut-C!
    ac1.abort();
    await res1.body?.cancel().catch(() => {});
    await new Promise((r) => setTimeout(r, 30));

    expect(server.inspect().activeCuts.map((c) => c.cutId)).toEqual(["cut-C"]);
    expect(server.inspect().scheduler?.queuedBackgroundTasks).toBe(0);
    expect(server.inspect().scheduler?.inFlightBackgroundQueries).toBe(1);
  });

  it("7. browser SSE transport per-lane scheduling: independent cuts overlap under delay, actions bypass delayed cuts, same-cut & mutations stay strictly ordered, and resetSession cancels speculative queued POSTs while preserving unsubscribes", async () => {
    vi.useFakeTimers();
    cleanups.push(() => { vi.useRealTimers(); });
    const startTimes = new Map<string, number>();
    const finishOrder: string[] = [];
    const receivedActions: string[] = [];
    const delayMs = 80;

    const transport = createSseTransport({
      url: "http://localhost/events",
      controlUrl: "http://localhost/control",
      connId: "lane-test",
      eventSourceCtor: InstantEs,
      reconnect: false,
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as ClientMessage;
        const tag =
          body.type === "subscribe" || body.type === "setLimit" || body.type === "unsubscribe"
            ? `${body.type}:${body.cutId}`
            : body.type === "mutate"
              ? `mutate:${body.clientSeq}`
              : body.type === "action"
                ? `action:${body.action}`
                : body.type;
        startTimes.set(tag, Date.now());
        if (body.type === "action") {
          receivedActions.push(body.action);
          finishOrder.push(tag);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        await new Promise((r) => setTimeout(r, delayMs));
        finishOrder.push(tag);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    cleanups.push(() => transport.close());

    const t0 = Date.now();
    // 3 independent cuts + 1 same-cut follow-up + 2 mutations + 1 urgent action (demo.setApiDelay(0))
    transport.send({ type: "subscribe", cutId: "cut-1", view: "v", params: {} });
    transport.send({ type: "setLimit", cutId: "cut-1", limit: 50 });
    transport.send({ type: "subscribe", cutId: "cut-2", view: "v", params: {} });
    transport.send({ type: "subscribe", cutId: "cut-3", view: "v", params: {} });
    transport.send({
      type: "mutate",
      clientSeq: 1,
      table: "items",
      op: "insert",
      key: "k1",
      row: { id: "k1", groupId: "g1", seq: 1, payload: "a" },
    });
    transport.send({
      type: "mutate",
      clientSeq: 2,
      table: "items",
      op: "update",
      key: "k1",
      row: { id: "k1", groupId: "g1", seq: 1, payload: "b" },
    });
    transport.send({
      type: "action",
      clientSeq: 3,
      action: "demo.setApiDelay",
      input: { delayMs: 0 },
    });

    // Urgent action completes immediately without waiting behind delayed cuts or mutations!
    await vi.advanceTimersByTimeAsync(0);
    expect(receivedActions).toEqual(["demo.setApiDelay"]);
    expect(finishOrder).toEqual(["action:demo.setApiDelay"]);

    // Independent lanes start together. Only same-lane successors wait.
    for (const tag of ["subscribe:cut-1", "subscribe:cut-2", "subscribe:cut-3", "mutate:1"]) {
      expect(startTimes.get(tag)).toBe(t0);
    }
    expect(startTimes.has("setLimit:cut-1")).toBe(false);
    expect(startTimes.has("mutate:2")).toBe(false);
    await vi.advanceTimersByTimeAsync(delayMs);
    expect(startTimes.get("setLimit:cut-1")).toBe(t0 + delayMs);
    expect(startTimes.get("mutate:2")).toBe(t0 + delayMs);
    await vi.advanceTimersByTimeAsync(delayMs);
    expect(finishOrder).toHaveLength(7);

    // Same-cut ordering: subscribe:cut-1 strictly before setLimit:cut-1
    expect(finishOrder.indexOf("subscribe:cut-1")).toBeLessThan(
      finishOrder.indexOf("setLimit:cut-1"),
    );
    // Mutation lane ordering: mutate:1 strictly before mutate:2
    expect(finishOrder.indexOf("mutate:1")).toBeLessThan(finishOrder.indexOf("mutate:2"));

    // resetSession(): cancels queued unsent speculative POSTs (setLimit/subscribe) while preserving unsubscribe!
    const sentAfterResetTest: string[] = [];
    let releaseBlocked!: () => void;
    const resetTransport = createSseTransport({
      url: "http://localhost/events",
      controlUrl: "http://localhost/control",
      connId: "reset-test",
      eventSourceCtor: InstantEs,
      reconnect: false,
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as ClientMessage;
        const label = "cutId" in body ? `${body.type}:${body.cutId}` : body.type;
        if (label === "subscribe:old-cut") {
          await new Promise<void>((r) => {
            releaseBlocked = r;
          });
        }
        sentAfterResetTest.push(label);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    cleanups.push(() => resetTransport.close());

    resetTransport.send({ type: "subscribe", cutId: "old-cut", view: "v", params: {} });
    await vi.advanceTimersByTimeAsync(0);
    // Queue a speculative setLimit AND an unsubscribe behind in-flight subscribe:old-cut
    resetTransport.send({ type: "setLimit", cutId: "old-cut", limit: 100 });
    resetTransport.send({ type: "unsubscribe", cutId: "old-cut" });
    // Also queue a brand-new speculative subscribe on another cut in the same tick right before resetSession()
    resetTransport.send({ type: "subscribe", cutId: "spec-unsent", view: "v", params: {} });
    resetTransport.resetSession();
    // New session subscribe MUST execute cleanly!
    resetTransport.send({ type: "subscribe", cutId: "new-cut", view: "v", params: {} });

    releaseBlocked();
    await vi.advanceTimersByTimeAsync(0);

    expect(sentAfterResetTest).toContain("subscribe:old-cut");
    expect(sentAfterResetTest).toContain("unsubscribe:old-cut");
    expect(sentAfterResetTest).toContain("subscribe:new-cut");
    expect(sentAfterResetTest).not.toContain("setLimit:old-cut");
    expect(sentAfterResetTest).not.toContain("subscribe:spec-unsent");
  });
});
