import { describe, expect, it } from "vitest";
import { AsyncResult, clock, type DeltaFrame } from "@doeixd/uivm-core";
import {
  cleanRow,
  createBroadcastTabTransport,
  createClient,
  createInMemoryTransport,
  createOfflineTransport,
  createServer,
  createSseTransportHandler,
  dehydrateCut,
  defineView,
  eq,
  localSingleton,
  table,
  type BroadcastChannelLike,
  type ClientMessage,
  type ServerMessage,
  type StorageLike,
  type Transport,
} from "../src/index.js";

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
});
