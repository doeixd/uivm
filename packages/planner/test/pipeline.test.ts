// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { Schema } from "@doeixd/uivm-core";
import {
  createBrowserClient,
  createClient,
  createDb,
  createInMemoryTransport,
  createServer,
  createSseTransportHandler,
  createUivmHandler,
  defineAction,
  defineView,
  implementAction,
  table,
  type ClientMessage,
  type EventSourceLike,
  type ServerMessage,
  type Transport,
  type TransportStatus,
} from "../src/index.js";
import { defineRoute, defineRouter } from "../src/router.js";
import {
  LatencyOverflowError,
  createLatency,
  delayControl,
  delayTransport,
  observeTransport,
  offline,
  pipeTransport,
  wrapTransport,
  type LatencyClock,
} from "../src/pipeline-entry.js";
import { TRANSPORT_ROUTING, getTransportRouting } from "../src/transport-internal.js";

/** Deterministic manual clock with timer count inspection for fake-clock scheduling tests. */
function createFakeClock(start = 0) {
  let now = start;
  let nextId = 1;
  const timers = new Map<number, { readonly dueAt: number; readonly fn: () => void }>();
  let maxConcurrentTimers = 0;

  const clock: LatencyClock = {
    now: () => now,
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { dueAt: now + Math.max(0, ms), fn });
      if (timers.size > maxConcurrentTimers) maxConcurrentTimers = timers.size;
      return id;
    },
    clearTimeout(handle) {
      timers.delete(handle as number);
    },
  };

  const advance = async (ms: number) => {
    const target = now + Math.max(0, ms);
    while (true) {
      let earliestId: number | undefined;
      let earliestDue = Number.POSITIVE_INFINITY;
      for (const [id, entry] of timers) {
        if (entry.dueAt <= target && entry.dueAt < earliestDue) {
          earliestDue = entry.dueAt;
          earliestId = id;
        }
      }
      if (earliestId === undefined) break;
      const entry = timers.get(earliestId)!;
      timers.delete(earliestId);
      now = entry.dueAt;
      entry.fn();
      // Let promise microtasks settle between timer ticks
      await Promise.resolve();
      await Promise.resolve();
    }
    now = target;
    await Promise.resolve();
    await Promise.resolve();
  };

  return {
    clock,
    advance,
    now: () => now,
    activeTimers: () => timers.size,
    maxConcurrentTimers: () => maxConcurrentTimers,
  };
}

describe("createLatency (deterministic fake clock)", () => {
  it("handles simultaneous arrivals with arrival-deadline FIFO without cumulative stacking", async () => {
    const fake = createFakeClock(1000);
    const latency = createLatency({ defaultDelayMs: 120, clock: fake.clock });
    const events: Array<{ id: number; at: number }> = [];

    const promises = [1, 2, 3, 4].map((id) =>
      latency.schedule(() => {
        events.push({ id, at: fake.now() });
        return id;
      }),
    );

    expect(latency.pending()).toBe(4);
    expect(fake.activeTimers()).toBe(1); // max 1 timer per lane!

    await fake.advance(119);
    expect(events).toEqual([]);

    await fake.advance(1);
    const results = await Promise.all(promises);
    expect(results).toEqual([1, 2, 3, 4]);
    expect(events).toEqual([
      { id: 1, at: 1120 },
      { id: 2, at: 1120 },
      { id: 3, at: 1120 },
      { id: 4, at: 1120 },
    ]);
    expect(fake.maxConcurrentTimers()).toBe(1);
    expect(latency.pending()).toBe(0);
  });

  it("handles staggered arrivals while maintaining at most 1 timer per lane", async () => {
    const fake = createFakeClock(0);
    const latency = createLatency({ defaultDelayMs: 100, clock: fake.clock });
    const times: Record<string, number> = {};

    const p1 = latency.schedule(() => {
      times.a = fake.now();
    });
    await fake.advance(40);
    const p2 = latency.schedule(() => {
      times.b = fake.now();
    });
    expect(fake.activeTimers()).toBe(1);

    await fake.advance(60); // t=100
    await p1;
    expect(times).toEqual({ a: 100 });
    expect(fake.activeTimers()).toBe(1);

    await fake.advance(40); // t=140
    await p2;
    expect(times).toEqual({ a: 100, b: 140 });
    expect(fake.maxConcurrentTimers()).toBe(1);
  });

  it("reclamps deadlines on delay drop and never extends shortened deadlines on subsequent rise", async () => {
    const fake = createFakeClock(0);
    const latency = createLatency({ defaultDelayMs: 1000, clock: fake.clock });
    let ranAt = -1;

    const p = latency.schedule(() => {
      ranAt = fake.now();
    });

    await fake.advance(100);
    expect(latency.set(300)).toBe(300); // deadline reclamped from 1000 -> 300
    await fake.advance(50); // t=150
    expect(latency.set(2000)).toBe(2000); // raising delay MUST NOT extend deadline back past 300!

    await fake.advance(149); // t=299
    expect(ranAt).toBe(-1);

    await fake.advance(1); // t=300
    await p;
    expect(ranAt).toBe(300);
  });

  it("runs zero-delay tasks synchronously on an idle lane and prevents overtaking across transition to 0", async () => {
    const fake = createFakeClock(0);
    const latency = createLatency({ clock: fake.clock });

    // Synchronous fast path when idle & 0ms
    let syncExecuted = false;
    const pSync = latency.schedule(() => {
      syncExecuted = true;
      return "ok";
    });
    expect(syncExecuted).toBe(true);
    expect(await pSync).toBe("ok");

    // Transition 200ms -> 0ms while an async head task is pending: second task MUST NOT overtake first!
    latency.set(200);
    const order: string[] = [];
    let releaseFirst!: () => void;

    const p1 = latency.schedule(async () => {
      order.push("first:start");
      await new Promise<void>((r) => {
        releaseFirst = r;
      });
      order.push("first:end");
    });

    // Drop delay to 0 -> p1 starts immediately and is now running
    latency.set(0);
    expect(order).toEqual(["first:start"]);

    // Second task arrives at delay=0 while p1 is running -> MUST wait behind p1!
    const p2 = latency.schedule(() => {
      order.push("second");
    });
    expect(order).toEqual(["first:start"]);

    releaseFirst();
    await Promise.all([p1, p2]);
    expect(order).toEqual(["first:start", "first:end", "second"]);
  });

  it("isolates lanes and recovers cleanly from sync throws and async rejections", async () => {
    const fake = createFakeClock(0);
    const latency = createLatency({ clock: fake.clock });
    latency.set(500, "slow");
    latency.set(0, "fast");

    const slowDone: string[] = [];
    const pSlowErr = latency.schedule(
      () => {
        throw new Error("sync boom");
      },
      { lane: "slow" },
    );
    const pSlowAsyncErr = latency.schedule(
      async () => {
        throw new Error("async boom");
      },
      { lane: "slow" },
    );
    const pSlowOk = latency.schedule(
      () => {
        slowDone.push("recovered");
        return 42;
      },
      { lane: "slow" },
    );

    // Fast lane executes immediately while slow lane is delayed
    let fastRan = false;
    await latency.schedule(
      () => {
        fastRan = true;
      },
      { lane: "fast" },
    );
    expect(fastRan).toBe(true);
    expect(slowDone).toEqual([]);

    await fake.advance(500);
    await expect(pSlowErr).rejects.toThrow("sync boom");
    await expect(pSlowAsyncErr).rejects.toThrow("async boom");
    expect(await pSlowOk).toBe(42);
    expect(slowDone).toEqual(["recovered"]);
    await latency.idle();
  });

  it("aborts head or middle queued tasks cleanly, detaches listeners, and never poisons the lane", async () => {
    const fake = createFakeClock(0);
    const latency = createLatency({ defaultDelayMs: 100, clock: fake.clock });
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const ran: string[] = [];

    const p1 = latency.schedule(() => ran.push("1"), { signal: ac1.signal });
    await fake.advance(20);
    const p2 = latency.schedule(() => ran.push("2"), { signal: ac2.signal });
    await fake.advance(20);
    const p3 = latency.schedule(() => ran.push("3"));

    // Abort middle task
    ac2.abort(new Error("abort-middle"));
    await expect(p2).rejects.toThrow("abort-middle");
    expect(latency.pending()).toBe(2);

    // Abort head task -> timer re-arms for p3 (due at t=140)
    ac1.abort(new Error("abort-head"));
    await expect(p1).rejects.toThrow("abort-head");
    expect(latency.pending()).toBe(1);
    expect(fake.activeTimers()).toBe(1);

    await fake.advance(99); // t=139
    expect(ran).toEqual([]);
    await fake.advance(1); // t=140
    await p3;
    expect(ran).toEqual(["3"]);
    expect(latency.pending()).toBe(0);
  });

  it("enforces bounded lane/global overflow and closed errors", async () => {
    const fake = createFakeClock(0);
    const latency = createLatency({
      defaultDelayMs: 100,
      maxPendingPerLane: 2,
      maxPendingTotal: 3,
      clock: fake.clock,
    });

    const p1 = latency.schedule(() => 1, { lane: "a" });
    const p2 = latency.schedule(() => 2, { lane: "a" });
    await expect(latency.schedule(() => 3, { lane: "a" })).rejects.toMatchObject({
      name: "LatencyOverflowError",
      reason: "lane",
      lane: "a",
    });

    const p3 = latency.schedule(() => 3, { lane: "b" });
    await expect(latency.schedule(() => 4, { lane: "b" })).rejects.toMatchObject({
      name: "LatencyOverflowError",
      reason: "total",
      lane: "b",
    });

    latency.close();
    await expect(p1).rejects.toBeInstanceOf(LatencyOverflowError);
    await expect(p2).rejects.toBeInstanceOf(LatencyOverflowError);
    await expect(p3).rejects.toBeInstanceOf(LatencyOverflowError);
    await expect(latency.schedule(() => 5, { lane: "c" })).rejects.toMatchObject({
      name: "LatencyOverflowError",
      reason: "closed",
    });
  });

  it("evicts idle lanes via LRU and TTL without ever evicting active lanes", async () => {
    const fake = createFakeClock(0);
    const latency = createLatency({
      maxLanes: 2,
      idleTtlMs: 500,
      clock: fake.clock,
    });

    latency.set(100, "a");
    latency.set(200, "b");
    // Queue work on "a" so "a" is active, while "b" is idle
    const pA = latency.schedule(() => "a-done", { lane: "a" });

    // Adding "c" MUST evict idle "b" and NEVER evict active "a"!
    latency.set(300, "c");
    expect(latency.get("a")).toBe(100);
    expect(latency.get("b")).toBe(0); // evicted -> default 0
    expect(latency.get("c")).toBe(300);

    await fake.advance(100);
    expect(await pA).toBe("a-done");

    // Advance past idleTtlMs -> idle "c" expires back to default 0
    await fake.advance(600);
    expect(latency.get("c")).toBe(0);
  });
});

describe("wrapTransport, pipeTransport, observeTransport, delayTransport, and offline", () => {
  it("preserves live getters, extra capabilities, idempotent close, at-most-once forward, and async routing context", async () => {
    let status: TransportStatus = "connecting";
    let watermark: bigint | undefined = 1n;
    let innerClosedCount = 0;
    let reconnectCount = 0;
    const inboundListeners = new Set<(m: any) => void>();
    let currentConnId: string | undefined;
    let currentSession: unknown;
    const sentTo: Array<{ connId: string | undefined; msg: ServerMessage }> = [];

    const inner: Transport & {
      readonly connId: string;
      reconnect(): void;
      close(): void;
    } = {
      connId: "conn-42",
      send() {},
      onMessage(l) {
        inboundListeners.add(l);
        return () => inboundListeners.delete(l);
      },
      reconnect() {
        reconnectCount += 1;
      },
      close() {
        innerClosedCount += 1;
        status = "closed";
      },
      get status() {
        return status;
      },
      get lastWatermark() {
        return watermark;
      },
    };
    Object.defineProperty(inner, TRANSPORT_ROUTING, {
      enumerable: false,
      value: {
        getCurrentConnId: () => currentConnId,
        getCurrentSession: () => currentSession,
        sendTo(connId: string | undefined, message: ServerMessage) {
          sentTo.push({ connId, msg: message });
        },
        onConnectionClose: () => () => {},
        closeConnection: () => {},
      },
    });

    const observed: unknown[] = [];
    let wrapCloseCount = 0;
    const wrapped = pipeTransport(
      inner,
      (t) =>
        wrapTransport(t, {
          receive(msg, forward) {
            // Defer delivery asynchronously AND attempt double forward()!
            queueMicrotask(() => {
              forward(msg);
              forward(msg); // must be ignored (at-most-once!)
            });
          },
          close() {
            wrapCloseCount += 1;
          },
        }),
      observeTransport((event) => {
        observed.push(event);
        throw new Error("observer boom must be isolated!");
      }),
    );

    // Live getters & forwarded capabilities
    expect(wrapped.connId).toBe("conn-42");
    expect(wrapped.status).toBe("connecting");
    expect(wrapped.lastWatermark).toBe(1n);
    status = "open";
    watermark = 9n;
    expect(wrapped.status).toBe("open");
    expect(wrapped.lastWatermark).toBe(9n);
    wrapped.reconnect();
    expect(reconnectCount).toBe(1);

    // Async routing context preservation!
    const routing = getTransportRouting(wrapped)!;
    expect(routing).toBeDefined();

    const receivedContexts: Array<{ msg: any; connId: string | undefined; session: unknown }> = [];
    wrapped.onMessage((msg) => {
      receivedContexts.push({
        msg,
        connId: routing.getCurrentConnId(),
        session: routing.getCurrentSession?.(),
      });
    });

    // Deliver with routing context synchronously on inner, then clear inner context immediately
    currentConnId = "conn-user-A";
    currentSession = { userId: "alice", role: "member" };
    for (const l of inboundListeners) l({ type: "test", id: 1 });
    currentConnId = undefined;
    currentSession = undefined;

    await Promise.resolve();
    await Promise.resolve();

    // Even after async hop, wrapped restored connId and session synchronously around listener!
    expect(receivedContexts).toEqual([
      {
        msg: { type: "test", id: 1 },
        connId: "conn-user-A",
        session: { userId: "alice", role: "member" },
      },
    ]);
    // And context is cleanly cleared after delivery
    expect(routing.getCurrentConnId()).toBeUndefined();
    expect(routing.getCurrentSession?.()).toBeUndefined();

    // Outbound sendTo goes through observer (whose throw is isolated)
    routing.sendTo("conn-user-A", {
      type: "frame",
      frame: { cutId: "c1", watermark: 9n, deltas: [] },
    });
    expect(sentTo).toHaveLength(1);
    expect(sentTo[0]?.connId).toBe("conn-user-A");
    expect(observed.length).toBeGreaterThanOrEqual(2);

    // Idempotent close
    wrapped.close();
    wrapped.close();
    expect(wrapCloseCount).toBe(1);
    expect(innerClosedCount).toBe(1);
    expect(wrapped.status).toBe("closed");
  });

  it("composes delayTransport + offline via pipeTransport and hooks into client.resetSession()", async () => {
    const fake = createFakeClock(0);
    const latency = createLatency({ defaultDelayMs: 200, clock: fake.clock });

    const items = table<{ id: string; title: string }>("items");
    const allItems = defineView({
      name: "allItems",
      tables: { items },
      query: (q, t) => q.from({ items: t.items }).select(({ items: r }) => ({ ...r })),
    });
    const pingAction = defineAction({
      name: "demo.ping",
      input: Schema.Struct({ n: Schema.Number }),
      output: Schema.Struct({ n: Schema.Number }),
    });
    const setDelayAct = defineAction({
      name: "demo.setDelay",
      input: Schema.Struct({ ms: Schema.Number }),
      output: Schema.Struct({ ms: Schema.Number }),
    });

    const mem = createInMemoryTransport();
    const server = createServer({
      transport: mem.server,
      tables: [items],
      views: [allItems],
      initialData: { items: [{ id: "1", title: "Initial" }] },
      actions: [
        implementAction(pingAction, { handler: ({ input }) => ({ n: input.n }) }),
        implementAction(setDelayAct, {
          handler: ({ input }) => ({ ms: latency.set(input.ms) }),
        }),
      ],
    });

    const transport = pipeTransport(
      mem.client,
      delayTransport(latency, {
        bypass: (m) => m.type === "action" && m.action === "demo.setDelay",
      }),
      offline({ autoDetectOnline: false }),
    );

    const client = createClient({
      transport,
      views: [allItems],
    });

    // Bypass action runs immediately even with 200ms delay!
    const bypassPromise = client.action(setDelayAct, { ms: 200 }).settled;
    await mem.idle();
    expect(await bypassPromise).toEqual({ ms: 200 });

    // Non-bypass action waits 200ms, then cancel via client.resetSession()!
    const pendingAct = client.action(pingAction, { n: 7 }).settled;
    expect(latency.pending()).toBe(1);

    client.resetSession();
    await expect(pendingAct).rejects.toThrow();
    expect(latency.pending()).toBe(0);

    // Offline queueing + reconnect replay through piped delayTransport + offline
    latency.set(0);
    transport.setConnected(false);
    transport.setOnline(false);
    const offlineTx = client.tx.insert(items, { id: "2", title: "OfflineRow" });
    expect(transport.queuedCount()).toBe(1);

    transport.setConnected(true);
    transport.setOnline(true);
    await transport.idle();
    await mem.idle();
    await offlineTx.settled;
    expect(transport.queuedCount()).toBe(0);

    // Standalone resetSession() on delayTransport settles pending action via synthetic failure frame
    latency.set(300);
    const directFrames: ServerMessage[] = [];
    const directDelayed = pipeTransport(
      mem.client,
      delayTransport(latency),
    );
    directDelayed.onMessage((m) => directFrames.push(m));
    directDelayed.send({
      type: "action",
      clientSeq: 99,
      action: "demo.ping",
      input: { n: 1 },
    });
    expect(latency.pending()).toBe(1);
    directDelayed.resetSession();
    await Promise.resolve();
    await Promise.resolve();
    expect(latency.pending()).toBe(0);
    expect(
      directFrames.some(
        (f) => f.type === "frame" && f.frame.cutId === "@action" && f.frame.deltas[0]?.ackClientSeq === 99,
      ),
    ).toBe(true);

    directDelayed.close();
    client.dispose();
    transport.close();
    server.close();
  });
});

describe("sse.control middleware, delayControl, routeMiddleware, and server session propagation", () => {
  it("enforces delayControl status codes (429/503/499/400 mixed batch), CORS, and double-next guard", async () => {
    const fake = createFakeClock(0);
    const latency = createLatency({
      defaultDelayMs: 100,
      maxPendingPerLane: 1,
      maxPendingTotal: 2,
      clock: fake.clock,
    });

    const sse = createSseTransportHandler({
      cors: "https://app.example",
      getSession: (req) => ({ clientId: req.headers.get("x-client") ?? "anon" }),
      control: [
        delayControl(latency, {
          lane: (ctx) => (ctx.session as { clientId?: string })?.clientId ?? "anon",
          bypass: (msg) => msg.type === "action" && msg.action === "demo.setApiDelay",
        }),
      ],
    });

    const post = (body: unknown, opts?: { client?: string; signal?: AbortSignal }) =>
      sse.POST(
        new Request("https://api.example/control", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(opts?.client ? { "x-client": opts.client } : {}),
          },
          body: JSON.stringify(body),
          ...(opts?.signal ? { signal: opts.signal } : {}),
        }),
      );

    // 1. Mixed bypass + mutation batch MUST be rejected with 400 + CORS headers!
    const mixedRes = await post([
      { type: "action", clientSeq: 1, action: "demo.setApiDelay", input: { delayMs: 0 } },
      { type: "mutate", clientSeq: 2, table: "todos", op: "delete", key: "t1" },
    ]);
    expect(mixedRes.status).toBe(400);
    expect(mixedRes.headers.get("access-control-allow-origin")).toBe("https://app.example");

    // 2. Singleton bypass executes immediately
    const bypassRes = await post({
      type: "action",
      clientSeq: 1,
      action: "demo.setApiDelay",
      input: { delayMs: 100 },
    });
    expect(bypassRes.status).toBe(200);

    // 3. Lane overflow -> 429 with Retry-After + CORS
    const pA1 = post({ type: "unsubscribe", cutId: "c1" }, { client: "a" });
    await Promise.resolve();
    const res429 = await post({ type: "unsubscribe", cutId: "c2" }, { client: "a" });
    expect(res429.status).toBe(429);
    expect(res429.headers.get("retry-after")).toBe("1");
    expect(res429.headers.get("access-control-allow-origin")).toBe("https://app.example");

    // 4. Global overflow -> 503 + CORS
    const pB1 = post({ type: "unsubscribe", cutId: "c3" }, { client: "b" });
    await Promise.resolve();
    const res503 = await post({ type: "unsubscribe", cutId: "c4" }, { client: "c" });
    expect(res503.status).toBe(503);
    expect(res503.headers.get("access-control-allow-origin")).toBe("https://app.example");

    await fake.advance(100);
    expect((await pA1).status).toBe(200);
    expect((await pB1).status).toBe(200);

    // 5. Aborted request -> 499
    const ac = new AbortController();
    const pAbort = post({ type: "unsubscribe", cutId: "c5" }, { client: "a", signal: ac.signal });
    await Promise.resolve();
    ac.abort();
    expect((await pAbort).status).toBe(499);

    // 6. Closed scheduler -> 503
    latency.close();
    const closedRes = await post({ type: "unsubscribe", cutId: "c6" }, { client: "a" });
    expect(closedRes.status).toBe(503);

    sse.close();

    // 7. Double next() guard throws
    const badSse = createSseTransportHandler({
      control: [
        async (_ctx, next) => {
          await next();
          return await next();
        },
      ],
    });
    await expect(
      badSse.POST(
        new Request("https://api.example/control", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ type: "unsubscribe", cutId: "c1" }),
        }),
      ),
    ).rejects.toThrow(/multiple times/);
    badSse.close();
  });

  it("propagates per-request session into IvmServer across concurrent multi-client mutations, batches, actions, and scoped cuts", async () => {
    interface DocRow {
      readonly id: string;
      readonly owner: string;
      readonly title: string;
    }
    interface Session {
      readonly userId: string;
      readonly role: "admin" | "member";
    }

    const docs = table<DocRow>("docs", {
      scope: ({ session }) => {
        const s = session as Session | undefined;
        if (!s || s.role === "admin") return undefined;
        return (row) => row.owner === s.userId;
      },
    });

    const allDocs = defineView({
      name: "allDocs",
      tables: { docs },
      query: (q, t) => q.from({ docs: t.docs }).select(({ docs: r }) => ({ ...r })),
    });

    const whoamiAction = defineAction({
      name: "whoami",
      input: Schema.Struct({ tag: Schema.String }),
      output: Schema.Struct({ tag: Schema.String, userId: Schema.String, role: Schema.String }),
    });

    const seenActions: Array<{ tag: string; userId: string }> = [];
    const authLog: Array<{ op: string; key: string; userId: string; allowed: boolean }> = [];

    const server = createServer({
      tables: [docs],
      views: [allDocs],
      initialData: {
        docs: [
          { id: "d1", owner: "alice", title: "Alice Doc" },
          { id: "d2", owner: "bob", title: "Bob Doc" },
        ],
      },
      scopeKey: (s) => {
        const sess = s as Session | undefined;
        return sess ? `${sess.role}:${sess.userId}` : "anon";
      },
      authorize: async ({ op, key, session }) => {
        // Yield a microtask to stress concurrency through mutationChain!
        await Promise.resolve();
        const s = session as Session | undefined;
        const allowed = s?.role === "admin" || op !== "delete";
        authLog.push({ op, key, userId: s?.userId ?? "none", allowed });
        return allowed;
      },
      actions: [
        implementAction(whoamiAction, {
          authorize: ({ session }) => Boolean((session as Session | undefined)?.userId),
          handler: async ({ input, session }) => {
            await Promise.resolve();
            const s = session as Session;
            seenActions.push({ tag: input.tag, userId: s.userId });
            return { tag: input.tag, userId: s.userId, role: s.role };
          },
        }),
      ],
    });

    const routeLog: string[] = [];
    const todoRouter = defineRouter({
      routes: [defineRoute({ id: "home", path: "/", views: [allDocs] })],
    });

    const handler = createUivmHandler({
      server,
      router: todoRouter,
      getSession: (req) => ({
        userId: req.headers.get("x-user") ?? "anon",
        role: (req.headers.get("x-role") ?? "member") as "admin" | "member",
      }),
      routeMiddleware: [
        async (ctx, next) => {
          routeLog.push(`${ctx.kind}:${ctx.pathname}`);
          return next();
        },
      ],
    });

    // Open SSE for alice (member) and verify GET /events NEVER enters routeMiddleware
    const ac = new AbortController();
    const eventsRes = await handler.handle(
      new Request("http://localhost/api/uivm/events?connId=alice", {
        headers: { "x-user": "alice", "x-role": "member" },
        signal: ac.signal,
      }),
    );
    expect(eventsRes.status).toBe(200);
    expect(routeLog).toEqual([]);

    const reader = eventsRes.body!.getReader();
    const decoder = new TextDecoder();
    await reader.read(); // : connected

    // Subscribe as alice (member) -> RLS scope should ONLY deliver d1 (Alice Doc), NOT d2 (Bob Doc)!
    await handler.handle(
      new Request("http://localhost/api/uivm/control", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-uivm-conn-id": "alice",
          "x-user": "alice",
          "x-role": "member",
        },
        body: JSON.stringify({ type: "subscribe", cutId: "c-alice", view: "allDocs", params: {} }),
      }),
    );

    const frameChunk = await reader.read();
    const frameText = decoder.decode(frameChunk.value);
    expect(frameText).toContain("Alice Doc");
    expect(frameText).not.toContain("Bob Doc");

    // Fire concurrent mutations + batch + actions from member alice and admin bob simultaneously!
    await Promise.all([
      handler.handle(
        new Request("http://localhost/api/uivm/control", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-user": "alice",
            "x-role": "member",
          },
          body: JSON.stringify({
            type: "mutate",
            clientSeq: 1,
            clientId: "alice",
            table: "docs",
            op: "delete",
            key: "d1",
          }),
        }),
      ),
      handler.handle(
        new Request("http://localhost/api/uivm/control", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-user": "bob",
            "x-role": "admin",
          },
          body: JSON.stringify({
            type: "mutate",
            clientSeq: 1,
            clientId: "bob",
            table: "docs",
            op: "delete",
            key: "d2",
          }),
        }),
      ),
      handler.handle(
        new Request("http://localhost/api/uivm/control", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-user": "alice",
            "x-role": "member",
          },
          body: JSON.stringify({
            type: "mutateBatch",
            clientSeq: 2,
            clientId: "alice",
            ops: [{ table: "docs", op: "delete", key: "d1" }],
          }),
        }),
      ),
      handler.handle(
        new Request("http://localhost/api/uivm/control", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-user": "alice",
            "x-role": "member",
          },
          body: JSON.stringify({
            type: "action",
            clientSeq: 3,
            clientId: "alice",
            action: "whoami",
            input: { tag: "a" },
          }),
        }),
      ),
      handler.handle(
        new Request("http://localhost/api/uivm/control", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-user": "bob",
            "x-role": "admin",
          },
          body: JSON.stringify({
            type: "action",
            clientSeq: 2,
            clientId: "bob",
            action: "whoami",
            input: { tag: "b" },
          }),
        }),
      ),
    ]);

    await vi.waitFor(() => {
      expect(seenActions).toHaveLength(2);
    });

    // Alice's deletes were denied; Bob's delete succeeded; actions got exact per-request session!
    expect(authLog.find((e) => e.userId === "alice" && e.key === "d1")?.allowed).toBe(false);
    expect(authLog.find((e) => e.userId === "bob" && e.key === "d2")?.allowed).toBe(true);
    expect(seenActions).toEqual([
      { tag: "a", userId: "alice" },
      { tag: "b", userId: "bob" },
    ]);
    // d1 still exists (alice denied), d2 was deleted (bob allowed)
    expect(server.inspect().tables.docs).toBe(1);

    // Verify routeMiddleware runs for /ssr
    const ssrRes = await handler.handle(
      new Request("http://localhost/api/uivm/ssr?path=/", {
        headers: { "x-user": "alice", "x-role": "member" },
      }),
    );
    expect(ssrRes.status).toBe(200);
    expect(routeLog).toEqual(["ssr:/api/uivm/ssr"]);

    ac.abort();
    await reader.cancel().catch(() => {});
    handler.close();
    server.close();
  });

  it("supports createBrowserClient({ wrapTransport }) before offline transport", () => {
    const todos = table<{ id: string; title: string }>("todos");
    const db = createDb({ todos });
    let wrapCalled = false;
    let wrappedClosed = false;

    class MockEventSource implements EventSourceLike {
      readyState = 1;
      addEventListener() {}
      removeEventListener() {}
      close() {}
    }

    const handle = createBrowserClient(db, {
      hydrate: false,
      offline: { autoDetectOnline: false },
      sse: {
        eventSourceCtor: MockEventSource,
        fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      },
      wrapTransport: (sse) => {
        wrapCalled = true;
        return wrapTransport(sse, {
          close() {
            wrappedClosed = true;
          },
        });
      },
    });

    expect(wrapCalled).toBe(true);
    expect(handle.offline).toBeDefined();
    handle.dispose();
    expect(wrappedClosed).toBe(true);
  });
});
