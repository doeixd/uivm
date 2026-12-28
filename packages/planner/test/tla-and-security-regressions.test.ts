import { describe, expect, it } from "vitest";
import { AsyncResult, clock, isIvmConflictError, type DeltaFrame } from "@doeixd/uivm-core";
import {
  cleanRow,
  count,
  createBroadcastTabTransport,
  createClient,
  createInMemoryTransport,
  createMemoryUrlAdapter,
  createOfflineTransport,
  createServer,
  createSseTransportHandler,
  dehydrateCut,
  defineUrlState,
  defineView,
  eq,
  hydrateClient,
  localSingleton,
  sum,
  table,
  urlParam,
  type BroadcastChannelLike,
  type ClientMessage,
  type ServerMessage,
  type StorageLike,
  type Transport,
} from "../src/index.js";
import { defineRoute, defineRouter } from "../src/router.js";

interface Todo {
  id: string;
  tenantId: string;
  projectId: string;
  title: string;
  done: boolean;
}

describe("TLA+ model-checked protocol regressions", () => {
  it("ignores stale paramEpoch frames during route transitions (CutParamsFixed.tla)", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const route = localSingleton("route", { projectId: "p1" });
    const view = defineView({
      name: "epochTodos",
      tables: { todos, route },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .innerJoin({ route: t.route }, ({ todos: todo, route: r }) =>
            eq(todo.projectId, r.projectId),
          )
          .select(({ todos: todo }) => ({ id: todo.id, title: todo.title }))
          .orderBy(({ todos: todo }) => todo.id),
    });

    // Controlled manual transport so we can interleave a stale p1 broadcast AFTER updateParams(p2)
    const sent: ClientMessage[] = [];
    let deliverToClient!: (msg: ServerMessage) => void;
    const clientTransport: Transport = {
      send(msg) {
        sent.push(msg as ClientMessage);
      },
      onMessage(listener) {
        deliverToClient = listener;
        return () => {};
      },
    };

    const client = createClient({
      transport: clientTransport,
      views: [view],
      localTables: [route],
    });
    const mounted = client.mount(view);
    const cutId = mounted.cutId;

    // Initial p1 frame (paramEpoch = 0)
    deliverToClient({
      type: "frame",
      frame: {
        cutId,
        watermark: 1n,
        paramEpoch: 0,
        deltas: [
          {
            path: ["t1"],
            value: AsyncResult.success({ id: "t1", tenantId: "a", projectId: "p1", title: "P1", done: false }),
            weight: 1,
            clock: clock(1n, 0),
          },
        ],
      },
    });
    expect(mounted.rows.keys()).toEqual(["t1"]);

    // Client switches route p1 -> p2 (paramEpoch becomes 1, awaiting = true)
    client.singleton(route).set({ projectId: "p2" });
    const t1Waiting = mounted.rows.get("t1")!;
    expect(AsyncResult.isSuccess(t1Waiting) && t1Waiting.waiting).toBe(true);

    // Stale p1 broadcast (paramEpoch = 0) arrives BEFORE server processes updateParams(p2)!
    deliverToClient({
      type: "frame",
      frame: {
        cutId,
        watermark: 2n,
        paramEpoch: 0,
        deltas: [
          {
            path: ["t1"],
            value: AsyncResult.success({ id: "t1", tenantId: "a", projectId: "p1", title: "P1 edited", done: false }),
            weight: 1,
            clock: clock(2n, 0),
          },
        ],
      },
    });

    // Must NOT prematurely clear waiting or drop t1 to empty!
    expect(mounted.rows.keys()).toEqual(["t1"]);
    const stillWaiting = mounted.rows.get("t1")!;
    expect(AsyncResult.isSuccess(stillWaiting) && stillWaiting.waiting).toBe(true);

    // Now authoritative p2 frame (paramEpoch = 1) arrives -> settles cleanly on p2!
    deliverToClient({
      type: "frame",
      frame: {
        cutId,
        watermark: 3n,
        paramEpoch: 1,
        deltas: [
          {
            path: ["t1"],
            value: AsyncResult.success({ id: "t1", tenantId: "a", projectId: "p1", title: "P1", done: false }),
            weight: -1,
            clock: clock(3n, 0),
          },
          {
            path: ["t2"],
            value: AsyncResult.success({ id: "t2", tenantId: "a", projectId: "p2", title: "P2", done: false }),
            weight: 1,
            clock: clock(3n, 0),
          },
        ],
      },
    });
    expect(mounted.rows.keys()).toEqual(["t2"]);
    const settled = mounted.rows.get("t2")!;
    expect(AsyncResult.isSuccess(settled) && !settled.waiting && settled.value.title === "P2").toBe(true);

    mounted.dispose();
    client.dispose();
  });

  it("serializes concurrent async-authorized batches without duplicate commits (ServerBatchFixed.tla)", async () => {
    const todos = table<Todo>("todos", {
      key: "id",
      authorize: async () => {
        await new Promise((r) => setTimeout(r, 10));
        return true;
      },
    });
    const view = defineView({
      name: "batchRace",
      tables: { todos },
      query: (q, t) =>
        q.from({ todos: t.todos }).select(({ todos: todo }) => ({ id: todo.id, title: todo.title })),
    });

    const wire = createInMemoryTransport();
    const acks: DeltaFrame[] = [];
    wire.client.onMessage((msg: ServerMessage) => {
      if (msg.type === "frame" && msg.frame.cutId === "@ack") acks.push(msg.frame);
    });

    const server = createServer({
      transport: wire.server,
      views: [view],
      tables: [todos],
    });

    // Fire two concurrent mutateBatch requests inserting the SAME key "dup" simultaneously!
    const dupRow = { id: "dup", tenantId: "a", projectId: "p1", title: "First", done: false };
    wire.client.send({
      type: "mutateBatch",
      clientSeq: 1,
      ops: [{ table: "todos", op: "insert", key: "dup", row: dupRow }],
    });
    wire.client.send({
      type: "mutateBatch",
      clientSeq: 2,
      ops: [{ table: "todos", op: "insert", key: "dup", row: { ...dupRow, title: "Second" } }],
    });

    const deadline = Date.now() + 1_000;
    while (acks.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await wire.idle();

    expect(acks).toHaveLength(2);
    const okCount = acks.filter((f) => f.deltas[0]!.weight === 1).length;
    const errCount = acks.filter((f) => f.deltas[0]!.weight === -1).length;
    expect(okCount).toBe(1);
    expect(errCount).toBe(1);
    expect(server.stats().lsn).toBe(1n);

    server.close();
  });

  it("preserves FIFO order over persisted offline queue and replays clientSeq acks idempotently (OfflineQueueFixed.tla)", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const view = defineView({
      name: "idempotentTodos",
      tables: { todos },
      query: (q, t) =>
        q.from({ todos: t.todos }).select(({ todos: todo }) => ({ id: todo.id, title: todo.title })),
    });

    const wire = createInMemoryTransport();
    const server = createServer({
      transport: wire.server,
      views: [view],
      tables: [todos],
    });

    // 1. Server idempotency: replaying the same clientSeq twice does NOT fail with IvmConflictError!
    const acks: DeltaFrame[] = [];
    const unsub = wire.client.onMessage((msg: ServerMessage) => {
      if (msg.type === "frame" && msg.frame.cutId === "@ack") acks.push(msg.frame);
    });
    const mutateMsg: ClientMessage = {
      type: "mutate",
      clientSeq: 42,
      table: "todos",
      op: "insert",
      key: "t42",
      row: { id: "t42", tenantId: "a", projectId: "p1", title: "Once", done: false },
    };
    wire.client.send(mutateMsg);
    await wire.idle();
    wire.client.send(mutateMsg); // Replayed after dropped ack!
    await wire.idle();
    unsub();

    expect(acks).toHaveLength(2);
    expect(acks[0]!.deltas[0]!.weight).toBe(1);
    expect(acks[1]!.deltas[0]!.weight).toBe(1);
    expect(server.stats().lsn).toBe(1n);

    // 2. Offline transport FIFO ordering when starting online with persisted mutations in storage
    const store = new Map<string, string>();
    store.set(
      "uivm:offline-queue",
      JSON.stringify([
        {
          type: "mutate",
          clientSeq: 100,
          table: "todos",
          op: "insert",
          key: "t100",
          row: { id: "t100", tenantId: "a", projectId: "p1", title: "Step 1", done: false },
        },
      ]),
    );
    const storage: StorageLike = {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => {
        store.set(k, v);
      },
      removeItem: (k) => {
        store.delete(k);
      },
    };
    const offline = createOfflineTransport(wire.client, { storage, initialOnline: true });
    // Immediately send an update to t100 BEFORE startup microtask runs: MUST wait behind t100 insert!
    offline.send({
      type: "mutate",
      clientSeq: 101,
      table: "todos",
      op: "update",
      key: "t100",
      row: { id: "t100", tenantId: "a", projectId: "p1", title: "Step 2", done: true },
    });
    await wire.idle();
    expect(offline.queuedCount()).toBe(0);
    const snap = dehydrateCut(server, view);
    const t100 = snap.tables.todos?.find((r) => r.id === "t100");
    expect(t100?.title).toBe("Step 2");

    offline.close();
    server.close();
  });
});

describe("Security, RLS limit, and resource cleanup hardening", () => {
  it("blocks update key spoofing that would bypass authorize(key)", async () => {
    const todos = table<Todo>("todos", {
      key: "id",
      authorize: ({ key }) => key === "t1", // Only t1 is writable!
    });
    const view = defineView({
      name: "authKeyTodos",
      tables: { todos },
      query: (q, t) =>
        q.from({ todos: t.todos }).select(({ todos: todo }) => ({ id: todo.id, title: todo.title })),
    });

    const wire = createInMemoryTransport();
    const acks: DeltaFrame[] = [];
    wire.client.onMessage((msg: ServerMessage) => {
      if (msg.type === "frame" && msg.frame.cutId === "@ack") acks.push(msg.frame);
    });
    const server = createServer({
      transport: wire.server,
      views: [view],
      tables: [todos],
      initialData: {
        todos: [
          { id: "t1", tenantId: "a", projectId: "p1", title: "Mine", done: false },
          { id: "t2", tenantId: "b", projectId: "p1", title: "Protected", done: false },
        ],
      },
    });

    // Attacker claims key "t1" (passes authorize) but passes row.id = "t2"!
    wire.client.send({
      type: "mutate",
      clientSeq: 1,
      table: "todos",
      op: "update",
      key: "t1",
      row: { id: "t2", tenantId: "b", projectId: "p1", title: "HIJACKED", done: true },
    });
    await wire.idle();

    expect(acks).toHaveLength(1);
    expect(acks[0]!.deltas[0]!.weight).toBe(-1);
    const snap = dehydrateCut(server, view);
    expect(snap.tables.todos?.find((r) => r.id === "t2")?.title).toBe("Protected");

    server.close();
  });

  it("applies tenant RLS scope BEFORE limit() so other tenants cannot starve authorized rows", async () => {
    const todos = table<Todo>("todos", {
      key: "id",
      scope: ({ session }) => {
        const tenant = (session as { tenantId?: string } | undefined)?.tenantId;
        return (row) => row.tenantId === tenant;
      },
    });
    const view = defineView({
      name: "scopedTop2",
      tables: { todos },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .select(({ todos: todo }) => ({ id: todo.id, title: todo.title }))
          .orderBy(({ todos: todo }) => todo.id)
          .limit(2),
    });

    const wire = createInMemoryTransport();
    const server = createServer({
      transport: wire.server,
      views: [view],
      tables: [todos],
      session: { tenantId: "acme" },
      initialData: {
        todos: [
          // 4 rows belonging to "evil" with lexicographically SMALLER ids than "acme"
          { id: "a1", tenantId: "evil", projectId: "p1", title: "Evil 1", done: false },
          { id: "a2", tenantId: "evil", projectId: "p1", title: "Evil 2", done: false },
          { id: "a3", tenantId: "evil", projectId: "p1", title: "Evil 3", done: false },
          { id: "a4", tenantId: "evil", projectId: "p1", title: "Evil 4", done: false },
          // 2 rows belonging to "acme"
          { id: "z1", tenantId: "acme", projectId: "p1", title: "Acme 1", done: false },
          { id: "z2", tenantId: "acme", projectId: "p1", title: "Acme 2", done: false },
          { id: "z3", tenantId: "acme", projectId: "p1", title: "Acme 3", done: false },
        ],
      },
    });

    const client = createClient({ transport: wire.client, views: [view] });
    const mounted = client.mount(view);
    await wire.idle();

    // Live cut must return Acme's top 2 rows (z1, z2), NOT 0 rows starved by evil's a1..a4!
    expect(mounted.rows.keys()).toEqual(["z1", "z2"]);

    // SSR dehydrateCut must also return Acme's top 2 rows!
    const snap = dehydrateCut(server, view, undefined, { session: { tenantId: "acme" } });
    expect(snap.tables.todos?.map((r) => r.id)).toEqual(["z1", "z2"]);

    mounted.dispose();
    client.dispose();
    server.close();
  });

  it("enforces SSE POST body limits, rejects invalid control payloads, strips __proto__, and cleans up closed follower tabs", async () => {
    // 1. cleanRow strips prototype pollution keys
    const polluted = JSON.parse('{"id":"1","__proto__":{"polluted":true},"constructor":"bad","ok":1}');
    const cleaned = cleanRow(polluted);
    expect(Object.keys(cleaned).sort()).toEqual(["id", "ok"]);
    expect(({} as any).polluted).toBeUndefined();

    // 2. SSE POST body limit + payload validation
    const handler = createSseTransportHandler({ maxBodyBytes: 256, heartbeatMs: 0 });
    const tooLarge = await handler.POST(
      new Request("http://localhost/control", {
        method: "POST",
        body: JSON.stringify({ type: "unsubscribe", cutId: "x".repeat(400) }),
      }),
    );
    expect(tooLarge.status).toBe(413);

    const invalidType = await handler.POST(
      new Request("http://localhost/control", {
        method: "POST",
        body: JSON.stringify({ type: "not-a-valid-op" }),
      }),
    );
    expect(invalidType.status).toBe(400);
    handler.close();

    // 3. Follower tab close() automatically unsubscribes its server cuts on the leader
    const hubs = new Map<string, Set<MockChannel>>();
    class MockChannel implements BroadcastChannelLike {
      readonly listeners = new Set<(event: { data: unknown }) => void>();
      constructor(public readonly name: string) {
        let set = hubs.get(name);
        if (!set) hubs.set(name, (set = new Set()));
        set.add(this);
      }
      postMessage(data: unknown) {
        const cloned = structuredClone(data);
        for (const peer of [...(hubs.get(this.name) ?? [])]) {
          if (peer === this) continue;
          queueMicrotask(() => {
            for (const l of [...peer.listeners]) l({ data: cloned });
          });
        }
      }
      addEventListener(_type: "message", l: (e: { data: unknown }) => void) {
        this.listeners.add(l);
      }
      removeEventListener(_type: "message", l: (e: { data: unknown }) => void) {
        this.listeners.delete(l);
      }
      close() {
        hubs.get(this.name)?.delete(this);
        this.listeners.clear();
      }
    }

    const todos = table<Todo>("todos", { key: "id" });
    const view = defineView({
      name: "tabLeakCheck",
      tables: { todos },
      query: (q, t) => q.from({ todos: t.todos }).select(({ todos: todo }) => ({ id: todo.id })),
    });
    const upstream = createInMemoryTransport();
    const server = createServer({ transport: upstream.server, views: [view], tables: [todos] });
    const leader = createBroadcastTabTransport({
      role: "leader",
      upstream: upstream.client,
      channelName: "bye-test",
      channelCtor: MockChannel,
      tabId: "L",
    });
    const follower = createBroadcastTabTransport({
      role: "follower",
      channelName: "bye-test",
      channelCtor: MockChannel,
      tabId: "F",
    });
    const followerClient = createClient({ transport: follower, views: [view] });
    followerClient.mount(view); // Intentionally NOT calling mounted.dispose()!
    await upstream.idle();
    await new Promise((r) => setTimeout(r, 20));
    expect(server.stats().activeCuts).toBe(1);

    // Follower tab closes abruptly -> leader cleans up upstream cut -> 0 server cuts!
    follower.close();
    await upstream.idle();
    await new Promise((r) => setTimeout(r, 20));
    expect(server.stats().activeCuts).toBe(0);

    leader.close();
    server.close();
  });

  it("never triggers false @resync before eviction and triggers exact @resync after eviction (SseResyncFixed.tla)", async () => {
    const sse = createSseTransportHandler({ maxHistoryFrames: 2, heartbeatMs: 0 });
    sse.serverTransport.send({ type: "frame", frame: { cutId: "c1", watermark: 1n, deltas: [] } });
    sse.serverTransport.send({ type: "frame", frame: { cutId: "c1", watermark: 2n, deltas: [] } });

    const readChunk = async (url: string) => {
      const abort = new AbortController();
      const res = sse.GET(new Request(url, { signal: abort.signal }));
      const reader = res.body!.getReader();
      const text = new TextDecoder().decode((await reader.read()).value);
      abort.abort();
      return text;
    };

    // Nothing evicted -> `?lastWatermark=0` MUST replay frame 1 (NO false @resync!)
    const noGap = await readChunk("http://localhost/events?lastWatermark=0");
    expect(noGap).not.toContain('"@resync"');
    expect(noGap).toContain('"watermark":"1"');

    // Emit 3rd frame -> frame 1 is evicted (`evictedWatermark = 1n`)!
    sse.serverTransport.send({ type: "frame", frame: { cutId: "c1", watermark: 3n, deltas: [] } });

    // `?lastWatermark=0` (< evictedWatermark 1) -> MUST emit `@resync`!
    const withGap = await readChunk("http://localhost/events?lastWatermark=0");
    expect(withGap).toContain('"@resync"');

    // `?lastWatermark=1` (== evictedWatermark 1) -> NO gap, replays frame 2!
    const exactBoundary = await readChunk("http://localhost/events?lastWatermark=1");
    expect(exactBoundary).not.toContain('"@resync"');
    expect(exactBoundary).toContain('"watermark":"2"');

    sse.close();
  });

  it("never exposes uncommitted rows to dehydrateCut while async persistence is in flight (PersistVisibilityFixed.tla)", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const view = defineView({
      name: "persistVis",
      tables: { todos },
      query: (q, t) =>
        q.from({ todos: t.todos }).select(({ todos: todo }) => ({ id: todo.id, title: todo.title })),
    });

    let releasePersist!: (fail: boolean) => void;
    const wire = createInMemoryTransport();
    const server = createServer({
      transport: wire.server,
      views: [view],
      tables: [todos],
      persistence: {
        persist: () =>
          new Promise<void>((resolve, reject) => {
            releasePersist = (fail) => (fail ? reject(new Error("SQL_ERR")) : resolve());
          }),
      },
    });
    const client = createClient({ transport: wire.client, views: [view] });
    const mounted = client.mount(view);
    await wire.idle();

    const tx = client.tx.insert(todos, {
      id: "t-uncommitted",
      tenantId: "a",
      projectId: "p1",
      title: "Uncommitted",
      done: false,
    });
    tx.settled.catch(() => {});
    await new Promise((r) => setTimeout(r, 15));

    // Mid-persist SSR snapshot MUST NOT contain uncommitted row!
    expect(dehydrateCut(server).tables.todos ?? []).toEqual([]);

    releasePersist(true);
    await wire.idle();
    expect(dehydrateCut(server).tables.todos ?? []).toEqual([]);
    expect(mounted.rows.keys()).toEqual([]);

    mounted.dispose();
    client.dispose();
    server.close();
  });

  it("converges shared rows mutated in-flight during updateParams without prematurely clearing waiting (ParamInFlightFixed.tla)", async () => {
    // Reproduces the exact 6-state TLC counterexample from ParamInFlightBug.tla against
    // the real server+client: an in-flight epoch-0 delta updates a row/group that stays
    // visible in epoch-1 (so the epoch-1 transition frame emits NO delta for it).
    const todos = table<Todo>("todos", { key: "id" });
    const route = localSingleton("route", { projectId: "p1" });
    const aggView = defineView({
      name: "aggInFlight",
      tables: { todos, route },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .innerJoin({ route: t.route }, ({ todos: todo, route: r }) =>
            eq(todo.projectId, r.projectId),
          )
          .groupBy(({ todos: todo }) => todo.done)
          .select(({ todos: todo }) => ({
            done: todo.done,
            total: count(todo.id),
          })),
    });

    // Queueable bridge between real client and real server so we can deliver
    // server->client and client->server messages in exact TLC trace order!
    const c2sQueue: ClientMessage[] = [];
    const s2cQueue: ServerMessage[] = [];
    let onServerMsg!: (msg: ClientMessage) => void;
    let onClientMsg!: (msg: ServerMessage) => void;

    const serverTransport: Transport = {
      send(msg) {
        s2cQueue.push(msg as ServerMessage);
      },
      onMessage(listener) {
        onServerMsg = listener as (msg: ClientMessage) => void;
        return () => {};
      },
    };
    const clientTransport: Transport = {
      send(msg) {
        c2sQueue.push(msg as ClientMessage);
      },
      onMessage(listener) {
        onClientMsg = listener as (msg: ServerMessage) => void;
        return () => {};
      },
    };

    const server = createServer({
      transport: serverTransport,
      views: [aggView],
      tables: [todos],
      initialData: {
        todos: [
          // Under p1 initially: done=false has count 1
          { id: "a1", tenantId: "a", projectId: "p1", title: "A1", done: false },
          // Under p2: done=false ALREADY has count 2!
          { id: "b1", tenantId: "a", projectId: "p2", title: "B1", done: false },
          { id: "b2", tenantId: "a", projectId: "p2", title: "B2", done: false },
          { id: "b3", tenantId: "a", projectId: "p2", title: "B3", done: true },
        ],
      },
    });
    const client = createClient({
      transport: clientTransport,
      views: [aggView],
      localTables: [route],
    });
    const mounted = client.mount(aggView);

    // State 1: deliver initial subscribe -> server sends epoch 0 snapshot (done=false: 1)
    while (c2sQueue.length) onServerMsg(c2sQueue.shift()!);
    await Promise.resolve();
    while (s2cQueue.length) onClientMsg(s2cQueue.shift()!);
    expect(mounted.rows.keys()).toHaveLength(1);
    const falseKey = mounted.rows.keys()[0]!;
    const initFalse = mounted.rows.get(falseKey)!;
    expect(AsyncResult.isSuccess(initFalse) && initFalse.value.done).toBe(false);
    expect(AsyncResult.isSuccess(initFalse) && initFalse.value.total).toBe(1);

    // State 2: client switches route p1 -> p2 (clientEpoch = 1, waiting = true), hold updateParams in c2sQueue!
    client.singleton(route).set({ projectId: "p2" });
    expect(c2sQueue.some((m) => m.type === "updateParams")).toBe(true);
    const waitingBefore = mounted.rows.get(falseKey)!;
    expect(AsyncResult.isSuccess(waitingBefore) && waitingBefore.waiting).toBe(true);

    // State 3: BEFORE server receives updateParams(p2), server inserts a2 into p1 (done=false: 1 -> 2).
    // Server emits an epoch-0 DeltaFrame updating group `falseKey` to total=2!
    server.insert(todos, { id: "a2", tenantId: "a", projectId: "p1", title: "A2", done: false });
    await Promise.resolve();
    expect(s2cQueue).toHaveLength(1);
    expect((s2cQueue[0] as any).frame.paramEpoch ?? 0).toBe(0);

    // State 4: server now processes updateParams(p2, epoch=1).
    // Because p1's group `falseKey` was ALREADY total=2 and p2's group `falseKey` is ALSO total=2,
    // the epoch-1 transition frame ONLY emits delta for group done=true (+1) and NO delta for `falseKey`!
    while (c2sQueue.length) onServerMsg(c2sQueue.shift()!);
    await Promise.resolve();
    expect(s2cQueue).toHaveLength(2);
    const epoch1Frame = (s2cQueue[1] as any).frame as DeltaFrame;
    expect(epoch1Frame.paramEpoch).toBe(1);
    expect(epoch1Frame.deltas.some((d) => d.path[0] === falseKey)).toBe(false);

    // State 5: client receives the earlier epoch-0 frame while awaitingParamFrame === true.
    // MUST preserve FR-6 (`waiting: true`, exposed still showing old total=1) while updating mirror!
    onClientMsg(s2cQueue.shift()!);
    const duringWait = mounted.rows.get(falseKey)!;
    expect(AsyncResult.isSuccess(duringWait) && duringWait.waiting).toBe(true);
    expect(AsyncResult.isSuccess(duringWait) && duringWait.value.total).toBe(1);

    // State 6: client receives the epoch-1 frame -> settles waiting=false AND exposes total=2 (not stale 1)!
    onClientMsg(s2cQueue.shift()!);
    expect(mounted.rows.keys()).toHaveLength(2);
    const trueKey = mounted.rows.keys().find((k) => k !== falseKey)!;
    const settledFalse = mounted.rows.get(falseKey)!;
    const settledTrue = mounted.rows.get(trueKey)!;
    expect(AsyncResult.isSuccess(settledFalse) && !settledFalse.waiting && settledFalse.value.total).toBe(2);
    expect(AsyncResult.isSuccess(settledTrue) && !settledTrue.waiting && settledTrue.value.total).toBe(1);

    mounted.dispose();
    client.dispose();
    server.close();
  });

  it("shares arrangements across concurrent clients, warm-adopts on param switch, and GCs to 0 (SharedArrangement.tla)", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const route = localSingleton("route", { projectId: "p1" });
    const view = defineView({
      name: "sharedTodos",
      tables: { todos, route },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .innerJoin({ route: t.route }, ({ todos: todo, route: r }) =>
            eq(todo.projectId, r.projectId),
          )
          .select(({ todos: todo }) => ({ id: todo.id, title: todo.title }))
          .orderBy(({ todos: todo }) => todo.id),
    });

    // Multiplexed 2-client in-memory bus sharing 1 server transport
    const serverListeners = new Set<(msg: ClientMessage) => void>();
    const clientAListeners = new Set<(msg: ServerMessage) => void>();
    const clientBListeners = new Set<(msg: ServerMessage) => void>();
    const cutOwner = new Map<string, "A" | "B">();

    const makeClientBus = (id: "A" | "B", listeners: Set<(msg: ServerMessage) => void>): Transport => ({
      send(msg) {
        const cm = msg as ClientMessage;
        if ("cutId" in cm && typeof cm.cutId === "string") cutOwner.set(cm.cutId, id);
        queueMicrotask(() => {
          for (const l of [...serverListeners]) l(cm);
        });
      },
      onMessage(l) {
        listeners.add(l as (msg: ServerMessage) => void);
        return () => listeners.delete(l as (msg: ServerMessage) => void);
      },
    });

    const serverBus: Transport = {
      send(msg) {
        const sm = msg as ServerMessage;
        queueMicrotask(() => {
          const owner = sm.type === "frame" ? cutOwner.get(sm.frame.cutId) : undefined;
          if (!owner || owner === "A") {
            for (const l of [...clientAListeners]) l(sm);
          }
          if (!owner || owner === "B") {
            for (const l of [...clientBListeners]) l(sm);
          }
        });
      },
      onMessage(l) {
        serverListeners.add(l as (msg: ClientMessage) => void);
        return () => serverListeners.delete(l as (msg: ClientMessage) => void);
      },
    };

    const flushBus = async () => {
      for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 5));
    };

    const server = createServer({
      transport: serverBus,
      views: [view],
      tables: [todos],
      initialData: {
        todos: [
          { id: "a1", tenantId: "a", projectId: "p1", title: "P1-1", done: false },
          { id: "b1", tenantId: "a", projectId: "p2", title: "P2-1", done: false },
        ],
      },
    });

    const clientA = createClient({
      transport: makeClientBus("A", clientAListeners),
      views: [view],
      localTables: [route],
    });
    const clientB = createClient({
      transport: makeClientBus("B", clientBListeners),
      views: [view],
      localTables: [route],
    });

    // Both mount on p1 -> 1 shared arrangement, 1 build!
    const mountA = clientA.mount(view);
    const mountB = clientB.mount(view);
    await flushBus();
    expect(server.stats().activeCuts).toBe(2);
    expect(server.stats().sharedArrangements).toBe(1);
    expect(server.stats().arrangementBuilds).toBe(1);
    expect(mountA.rows.keys()).toEqual(["a1"]);
    expect(mountB.rows.keys()).toEqual(["a1"]);

    // Client A switches p1 -> p2: splits cleanly from shared p1 without disturbing B
    clientA.singleton(route).set({ projectId: "p2" });
    await flushBus();
    expect(server.stats().sharedArrangements).toBe(2);
    expect(server.stats().arrangementBuilds).toBe(2);
    expect(mountA.rows.keys()).toEqual(["b1"]);
    expect(mountB.rows.keys()).toEqual(["a1"]);

    // Concurrent server mutations on both params propagate to exact subscribers
    server.update(todos, "a1", { id: "a1", tenantId: "a", projectId: "p1", title: "P1-updated", done: false });
    server.update(todos, "b1", { id: "b1", tenantId: "a", projectId: "p2", title: "P2-updated", done: false });
    await flushBus();
    const bRow = mountB.rows.get("a1")!;
    const aRow = mountA.rows.get("b1")!;
    expect(AsyncResult.isSuccess(bRow) && bRow.value.title).toBe("P1-updated");
    expect(AsyncResult.isSuccess(aRow) && aRow.value.title).toBe("P2-updated");

    // Client B switches p1 -> p2: warm-adopts A's p2 arrangement & GCs p1 -> 0 new builds!
    clientB.singleton(route).set({ projectId: "p2" });
    await flushBus();
    expect(server.stats().sharedArrangements).toBe(1);
    expect(server.stats().arrangementBuilds).toBe(2);
    expect(mountB.rows.keys()).toEqual(["b1"]);

    // Client B disposes; Client A is sole owner and switches p2 -> p1 IN PLACE (0 new builds!)
    mountB.dispose();
    await flushBus();
    clientA.singleton(route).set({ projectId: "p1" });
    await flushBus();
    expect(server.stats().sharedArrangements).toBe(1);
    expect(server.stats().arrangementBuilds).toBe(2);
    expect(mountA.rows.keys()).toEqual(["a1"]);

    mountA.dispose();
    await flushBus();
    expect(server.stats().activeCuts).toBe(0);
    expect(server.stats().sharedArrangements).toBe(0);

    clientA.dispose();
    clientB.dispose();
    server.close();
  });

  it("maintains exact server aggregates across raw mutations, param switches, and SSR dehydrate/hydrate (ServerAggregate.tla)", async () => {
    interface MetricRow {
      id: string;
      env: string;
      group: string;
      points: number;
    }
    const metrics = table<MetricRow>("metrics", { key: "id" });
    const envParam = localSingleton("envParam", { env: "prod" });
    const summaryView = defineView({
      name: "metricSummary",
      tables: { metrics, envParam },
      query: (q, t) =>
        q
          .from({ m: t.metrics })
          .innerJoin({ e: t.envParam }, ({ m, e }) => eq(m.env, e.env))
          .groupBy(({ m }) => m.group)
          .select(({ m }) => ({
            group: m.group,
            cnt: count(m.id),
            pts: sum(m.points),
          }))
          .orderBy(({ m }) => m.group),
    });
    expect(summaryView.plan.serverAggregate).toBe(true);

    const wire = createInMemoryTransport();
    const server = createServer({
      transport: wire.server,
      views: [summaryView],
      tables: [metrics],
      initialData: {
        metrics: [
          { id: "m1", env: "prod", group: "api", points: 10 },
          { id: "m2", env: "prod", group: "api", points: 25 },
          { id: "m3", env: "prod", group: "web", points: 5 },
          { id: "m4", env: "staging", group: "api", points: 100 },
        ],
      },
    });

    // 1. SSR dehydrateCut snapshot contains ONLY aggregated group rows for env="prod"
    const ssrSnap = dehydrateCut(server, summaryView, { "envParam.env": ["prod"] });
    expect(Object.keys(ssrSnap.tables)).toEqual(["__agg:metricSummary"]);
    expect(ssrSnap.tables["__agg:metricSummary"]).toHaveLength(2);

    // 2. Hydrate fresh client BEFORE live frames settle -> instant exact aggregates!
    const client = createClient({
      transport: wire.client,
      views: [summaryView],
      localTables: [envParam],
    });
    hydrateClient(client, ssrSnap);
    const mounted = client.mount(summaryView);
    const preApi = mounted.rows.get("api")!;
    expect(AsyncResult.isSuccess(preApi) && preApi.value).toEqual({
      group: "api",
      cnt: 2,
      pts: 35,
    });
    await wire.idle();

    // 3. Raw server mutations: insert, group reassignment, env reassignment, delete
    server.insert(metrics, { id: "m5", env: "prod", group: "web", points: 15 });
    server.update(metrics, "m1", { id: "m1", env: "prod", group: "web", points: 10 });
    await wire.idle();
    const api1 = mounted.rows.get("api")!;
    const web1 = mounted.rows.get("web")!;
    expect(AsyncResult.isSuccess(api1) && api1.value).toEqual({ group: "api", cnt: 1, pts: 25 });
    expect(AsyncResult.isSuccess(web1) && web1.value).toEqual({ group: "web", cnt: 3, pts: 30 });

    // 4. Reactive param switch prod -> staging (in-place, 0 graph rebuilds!)
    const buildsBefore = server.stats().arrangementBuilds;
    client.singleton(envParam).set({ env: "staging" });
    await wire.idle();
    expect(server.stats().arrangementBuilds).toBe(buildsBefore);
    expect(mounted.rows.keys()).toEqual(["api"]);
    const stagingApi = mounted.rows.get("api")!;
    expect(AsyncResult.isSuccess(stagingApi) && stagingApi.value).toEqual({
      group: "api",
      cnt: 1,
      pts: 100,
    });

    // 5. Dehydrate staging matches live view identically
    const stagingSnap = dehydrateCut(server, summaryView, { "envParam.env": ["staging"] });
    expect(stagingSnap.tables["__agg:metricSummary"]).toEqual([
      { group: "api", cnt: 1, pts: 100, __ivmAggKey: "api" },
    ]);

    mounted.dispose();
    client.dispose();
    server.close();
  });

  it("chains sequential optimistic patches without self-conflict while rejecting stale chains after external writes (OptimisticConcurrency.tla.ts)", async () => {
    interface VersionedItem {
      readonly id: string;
      readonly title: string;
      readonly version: number;
    }
    const items = table<VersionedItem>("items", { key: "id", versionColumn: "version" });
    const allItems = defineView({
      name: "allItems",
      tables: { items },
      query: (q, t) =>
        q.from({ i: t.items }).select(({ i }) => ({ id: i.id, title: i.title, version: i.version })),
    });

    // Part A: Rapid sequential optimistic patches by a single client must NEVER self-conflict!
    {
      const wire = createInMemoryTransport();
      const server = createServer({
        transport: wire.server,
        tables: [items],
        views: [allItems],
        initialData: { items: [{ id: "i1", title: "v1", version: 1 }] },
      });
      const client = createClient({ transport: wire.client, views: [allItems] });
      const mounted = client.mount(allItems);
      await wire.idle();

      const tx1 = client.tx.patch(items, "i1", { title: "v2" });
      const tx2 = client.tx.patch(items, "i1", { title: "v3" });
      await Promise.all([tx1.settled, tx2.settled]);
      await wire.idle();

      expect(mounted.value("i1")).toEqual({ id: "i1", title: "v3", version: 3 });
      mounted.dispose();
      client.dispose();
      server.close();
    }

    // Part B: If an external writer bumps version 1 -> 2 BEFORE Client A's queued chain arrives,
    // BOTH patch #1 (baseVersion=1) AND patch #2 (baseVersion=2, baseClientSeq=1) MUST conflict!
    {
      const queuedToServer: ClientMessage[] = [];
      let deliverToServer!: (m: ClientMessage) => void;
      let deliverToClient!: (m: ServerMessage) => void;
      let holdMutations = false;

      const serverTransport: Transport = {
        send(m) {
          deliverToClient(m as ServerMessage);
        },
        onMessage(l) {
          deliverToServer = l as (m: ClientMessage) => void;
          return () => {};
        },
      };
      const clientTransport: Transport = {
        send(m) {
          const cm = m as ClientMessage;
          if (holdMutations && cm.type === "mutate") {
            queuedToServer.push(cm);
            return;
          }
          deliverToServer(cm);
        },
        onMessage(l) {
          deliverToClient = l as (m: ServerMessage) => void;
          return () => {};
        },
      };

      const server = createServer({
        transport: serverTransport,
        tables: [items],
        views: [allItems],
        initialData: { items: [{ id: "i1", title: "v1", version: 1 }] },
      });
      const client = createClient({ transport: clientTransport, views: [allItems] });
      const mounted = client.mount(allItems);
      await Promise.resolve();
      await Promise.resolve();

      // Hold Client A's mutations on the wire while Client A fires 2 chained patches
      holdMutations = true;
      const tx1 = client.tx.patch(items, "i1", { title: "A-v2" });
      const tx2 = client.tx.patch(items, "i1", { title: "A-v3" });
      expect(queuedToServer).toHaveLength(2);

      // External writer commits on server BEFORE Client A's mutations arrive (version 1 -> 2)!
      server.update(items, "i1", { id: "i1", title: "B-external", version: 2 });

      // Release Client A's queued mutations -> BOTH must fail with IvmConflictError (no lost update!)
      for (const m of queuedToServer.splice(0)) deliverToServer(m);

      const err1 = await tx1.settled.then(() => null, (e) => e);
      const err2 = await tx2.settled.then(() => null, (e) => e);
      expect(isIvmConflictError(err1)).toBe(true);
      expect(isIvmConflictError(err2)).toBe(true);

      // Server & client still hold External Writer B's row intact!
      const snap = dehydrateCut(server, allItems);
      expect(snap.tables.items).toEqual([{ id: "i1", title: "B-external", version: 2 }]);

      mounted.dispose();
      client.dispose();
      server.close();
    }
  });

  it("restores URL & queryTables on rejected popstate (even if superseded by navigate) and blocks guard bypass (RouterQuerySync.tla.ts)", async () => {
    const filterQuery = { status: urlParam.enum(["all", "done"] as const, "all") } as const;
    const filters = localSingleton("filters", { status: "all" as "all" | "done" });
    const filtersUrl = defineUrlState(filters, { query: filterQuery, history: "replace" });

    let resolveGuard!: (allow: boolean) => void;
    const routerDef = defineRouter({
      routes: [
        defineRoute({ id: "issues", path: "/issues", query: filterQuery }),
        defineRoute({
          id: "admin",
          path: "/admin",
          query: filterQuery,
          beforeEnter: () => new Promise<boolean>((r) => { resolveGuard = r; }),
        }),
      ] as const,
      queryTables: [filtersUrl],
    });

    const wire = createInMemoryTransport();
    const client = createClient({
      transport: wire.client,
      views: [],
      localTables: [filters],
    });

    const adapter = createMemoryUrlAdapter("/issues");
    // Prime history so Back/Forward can pop to `/admin?status=done`
    adapter.push("/admin?status=done");
    adapter.push("/issues");
    const router = routerDef.createClientRouter(client, { adapter });

    // 1. Browser Back pops to `/admin?status=done` -> `filters` temporarily sees `done`, guard is pending
    adapter.back();
    expect(adapter.getUrl()).toBe("/admin?status=done");

    // 2. While `/admin` guard is pending, calling `filters.set` must NOT bypass `/admin` guard!
    client.singleton(filters).set({ status: "all" });
    expect(router.current().id).toBe("issues");

    // 3. Re-trigger popstate -> supersede with `navigate("admin")` -> guard rejects!
    adapter.push("/issues");
    adapter.back();
    router.navigate("admin", undefined, { status: "done" });
    resolveGuard(false);
    await Promise.resolve();
    await Promise.resolve();

    // URL, router, AND queryTables singleton must ALL be restored cleanly to `/issues` (`status: "all"`)!
    expect(adapter.getUrl()).toBe("/issues");
    expect(router.current().id).toBe("issues");
    expect(client.singleton(filters).get().status).toBe("all");

    router.dispose();
    client.dispose();
  });

  it("emits @resync on SSE reconnect when maxHistoryFrames is 0 and serverWatermark advanced (SseResync.tla.ts)", async () => {
    const sse = createSseTransportHandler({ maxHistoryFrames: 0, heartbeatMs: 0 });
    sse.serverTransport.send({
      type: "frame",
      frame: { cutId: "c1", watermark: 1n, deltas: [] },
    });
    sse.serverTransport.send({
      type: "frame",
      frame: { cutId: "c1", watermark: 5n, deltas: [] },
    });

    const res = sse.GET(
      new Request("http://uivm.local/api/uivm/events", {
        headers: { "last-event-id": "1" },
      }),
    );
    const reader = res.body!.getReader();
    const { value } = await reader.read();
    const chunk = new TextDecoder().decode(value);
    expect(chunk).toContain('"@resync"');
    await reader.cancel();
    sse.close();
  });
});
