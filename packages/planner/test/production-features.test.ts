import { describe, expect, it } from "vitest";
import { AsyncResult } from "@doeixd/uivm-core";
import {
  createClient,
  createDrizzlePersistence,
  createInMemoryTransport,
  createMemoryHarness,
  createMemoryPubSub,
  createPostgresPubSub,
  createRedisPubSub,
  createServer,
  createSseTransport,
  createSseTransportHandler,
  createUndoHistory,
  defineView,
  eq,
  localSingleton,
  table,
  type EventSourceLike,
  type ServerPersistenceAdapter,
} from "../src/index.js";

interface Task {
  id: string;
  projectId: string;
  title: string;
  done: boolean;
}

describe("Production scalability, persistence, loadMore, presence, resync, auth & undo", () => {
  it("persists atomic batches via createDrizzlePersistence, merges returned DB fields, and rolls back memory on SQL failure", async () => {
    const tasks = table<Task>("tasks", { key: "id" });
    const allTasks = defineView({
      name: "pAllTasks",
      tables: { tasks },
      query: (q, t) =>
        q.from({ tasks: t.tasks }).select(({ tasks: x }) => ({ id: x.id, projectId: x.projectId, title: x.title, done: x.done })),
    });

    // Minimal structural Drizzle DB mock with transaction + constraint error simulation
    const dbStore = new Map<string, Record<string, unknown>>();
    let failNextInsert = false;
    let txCount = 0;

    const makeRunner = (target: Map<string, Record<string, unknown>>) => ({
      select: () => ({
        from: () => ({
          where: () => [...target.values()],
          all: () => [...target.values()],
        }),
      }),
      insert: () => ({
        values: (row: Record<string, unknown>) => ({
          returning: () => {
            if (failNextInsert) throw new Error("SQLITE_CONSTRAINT_UNIQUE");
            const saved = { ...row, title: `${row.title} [db]` };
            target.set(String(row.id), saved);
            return [saved];
          },
        }),
      }),
      update: () => ({
        set: (row: Record<string, unknown>) => ({
          where: (cond: { val: string }) => {
            target.set(cond.val, { ...row });
            return { run: () => {} };
          },
        }),
      }),
      delete: () => ({
        where: (cond: { val: string }) => {
          target.delete(cond.val);
          return { run: () => {} };
        },
      }),
    });

    const mockDb = {
      ...makeRunner(dbStore),
      async transaction<T>(fn: (tx: any) => T | Promise<T>): Promise<T> {
        txCount++;
        const shadow = new Map(dbStore);
        const res = await fn(makeRunner(shadow));
        dbStore.clear();
        for (const [k, v] of shadow) dbStore.set(k, v);
        return res;
      },
    };

    const persistence = createDrizzlePersistence(
      mockDb,
      { tasks: { id: { primary: true }, projectId: {} } },
      { eq: (col, val) => ({ col, val }) },
    );

    const wire = createInMemoryTransport();
    const server = createServer({
      transport: wire.server,
      views: [allTasks],
      tables: [tasks],
      persistence,
    });
    const client = createClient({ transport: wire.client, views: [allTasks] });
    const mounted = client.mount(allTasks);
    await wire.idle();

    // 1. Atomic multi-op batch executes inside db.transaction() & merges returned `[db]` values!
    const batchTx = client.tx.batch((tx) => {
      tx.insert(tasks, { id: "t1", projectId: "p1", title: "One", done: false });
      tx.insert(tasks, { id: "t2", projectId: "p1", title: "Two", done: false });
    });
    await wire.idle();
    await batchTx.settled;
    await wire.idle();

    expect(txCount).toBe(1);
    expect(dbStore.size).toBe(2);
    const t1 = mounted.rows.get("t1")!;
    expect(AsyncResult.isSuccess(t1) && t1.value.title).toBe("One [db]");

    // 2. DB constraint failure rolls back server memory cleanly & rejects client mutation!
    failNextInsert = true;
    const failTx = client.tx.insert(tasks, { id: "t3", projectId: "p1", title: "Boom", done: false });
    failTx.settled.catch(() => {});
    await wire.idle();
    expect(server.inspect().tables.tasks).toBe(2);
    expect(dbStore.has("t3")).toBe(false);

    mounted.dispose();
    client.dispose();
    server.close();
  });

  it("loads subsets lazily on cut subscribe and evicts idle subsets after subsetIdleTtlMs", async () => {
    const tasks = table<Task>("tasks", { key: "id" });
    const route = localSingleton("route", { projectId: "p1" });
    const byProject = defineView({
      name: "lazyByProject",
      tables: { tasks, route },
      query: (q, t) =>
        q
          .from({ tasks: t.tasks })
          .innerJoin({ route: t.route }, ({ tasks: x, route: r }) => eq(x.projectId, r.projectId))
          .select(({ tasks: x }) => ({ id: x.id, projectId: x.projectId, title: x.title, done: x.done })),
    });

    const loadCalls: Array<Record<string, readonly unknown[]>> = [];
    const loadSubset: NonNullable<ServerPersistenceAdapter["loadSubset"]> = async ({ params }) => {
      loadCalls.push(params);
      const pid = String(params["route.projectId"]?.[0] ?? "");
      if (pid === "p1") return [{ id: "t1", projectId: "p1", title: "Lazy P1", done: false }];
      return [];
    };

    const wire = createInMemoryTransport();
    const server = createServer({
      transport: wire.server,
      views: [byProject],
      tables: [tasks],
      loadSubset,
      subsetIdleTtlMs: 30,
    });
    const client = createClient({
      transport: wire.client,
      views: [byProject],
      localTables: [route],
    });

    expect(server.inspect().tables.tasks).toBe(0);
    const mounted = client.mount(byProject);
    await wire.idle();
    await new Promise((r) => setTimeout(r, 20));
    await wire.idle();

    expect(loadCalls.length).toBe(1);
    expect(mounted.rows.keys()).toEqual(["t1"]);
    expect(server.inspect().tables.tasks).toBe(1);

    // Unsubscribe -> idle eviction clears lazy-loaded slice from server RAM!
    mounted.dispose();
    await wire.idle();
    await new Promise((r) => setTimeout(r, 60));
    expect(server.inspect().tables.tasks).toBe(0);

    client.dispose();
    server.close();
  });

  it("fans out mutations across multiple server nodes via pubsub without echo loops", async () => {
    const tasks = table<Task>("tasks", { key: "id" });
    const allTasks = defineView({
      name: "psAllTasks",
      tables: { tasks },
      query: (q, t) =>
        q.from({ tasks: t.tasks }).select(({ tasks: x }) => ({ id: x.id, title: x.title })),
    });

    const pubsub = createMemoryPubSub();
    const wireA = createInMemoryTransport();
    const wireB = createInMemoryTransport();

    const serverA = createServer({
      transport: wireA.server,
      views: [allTasks],
      tables: [tasks],
      pubsub,
      nodeId: "node-a",
    });
    const serverB = createServer({
      transport: wireB.server,
      views: [allTasks],
      tables: [tasks],
      pubsub,
      nodeId: "node-b",
    });

    const clientA = createClient({ transport: wireA.client, views: [allTasks] });
    const clientB = createClient({ transport: wireB.client, views: [allTasks] });
    const mA = clientA.mount(allTasks);
    const mB = clientB.mount(allTasks);
    await Promise.all([wireA.idle(), wireB.idle()]);

    // Client A inserts on Node A -> Node B's Client B receives live delta!
    const tx = clientA.tx.insert(tasks, { id: "t1", projectId: "p1", title: "Cross-node!", done: false });
    await Promise.all([wireA.idle(), wireB.idle()]);
    await tx.settled;
    await wireB.idle();

    expect(mA.rows.keys()).toEqual(["t1"]);
    expect(mB.rows.keys()).toEqual(["t1"]);
    expect(serverA.stats().lsn).toBe(1n); // No echo re-apply!
    expect(serverB.stats().lsn).toBe(1n);

    // Structural smoke test for Postgres & Redis pubsub adapters
    const pgQueries: string[] = [];
    const pgListeners = new Map<string, (msg: any) => void>();
    const pgPubSub = createPostgresPubSub({
      async query(sql) {
        pgQueries.push(sql);
      },
      on(ev, fn) {
        pgListeners.set(ev, fn);
      },
    });
    const receivedPg: unknown[] = [];
    pgPubSub.subscribe((e) => receivedPg.push(e));
    await pgPubSub.publish({ nodeId: "n1", ops: [{ table: "tasks", op: "delete", key: "t1" }] });
    pgListeners.get("notification")?.({
      channel: "uivm_events",
      payload: JSON.stringify({ nodeId: "n2", ops: [{ table: "tasks", op: "delete", key: "t1" }] }),
    });
    expect(pgQueries[0]).toBe("LISTEN uivm_events");
    expect(receivedPg.length).toBe(1);
    pgPubSub.close?.();

    const redisSent: string[] = [];
    let redisCb: ((msg: string) => void) | undefined;
    const redisPubSub = createRedisPubSub(
      { publish: (_ch, msg) => redisSent.push(msg) },
      { subscribe: (_ch, fn) => { redisCb = fn; } },
    );
    const receivedRedis: unknown[] = [];
    redisPubSub.subscribe((e) => receivedRedis.push(e));
    await redisPubSub.publish({ nodeId: "n1", ops: [] });
    redisCb?.(redisSent[0]!);
    expect(receivedRedis.length).toBe(1);
    redisPubSub.close?.();

    mA.dispose();
    mB.dispose();
    clientA.dispose();
    clientB.dispose();
    serverA.close();
    serverB.close();
    pubsub.close?.();
  });

  it("expands live .limit(K) windows incrementally via mounted.loadMore(n) without resetting mounted rows", async () => {
    const tasks = table<Task>("tasks", { key: "id" });
    const pagedTasks = defineView({
      name: "pagedTasks",
      tables: { tasks },
      query: (q, t) =>
        q
          .from({ tasks: t.tasks })
          .select(({ tasks: x }) => ({ id: x.id, title: x.title }))
          .orderBy(({ tasks: x }) => x.id)
          .limit(2),
    });

    const harness = createMemoryHarness({
      views: [pagedTasks],
      tables: [tasks],
      initialData: {
        tasks: [
          { id: "t1", projectId: "p1", title: "One", done: false },
          { id: "t2", projectId: "p1", title: "Two", done: false },
          { id: "t3", projectId: "p1", title: "Three", done: false },
          { id: "t4", projectId: "p1", title: "Four", done: false },
        ],
      },
    });

    const mounted = harness.client.mount(pagedTasks);
    await harness.flush();
    expect(mounted.rows.keys()).toEqual(["t1", "t2"]);
    expect(mounted.windowLimit()).toBe(2);

    const seenDeltas: Array<readonly string[]> = [];
    mounted.rows.subscribe((deltas) => {
      seenDeltas.push(deltas.map((d) => `${d.weight > 0 ? "+" : "-"}${d.path[0]}`));
    });

    // Expand window 2 -> 4: ONLY +t3 and +t4 arrive (t1 & t2 are NOT retracted!)
    mounted.loadMore(2);
    await harness.flush();
    expect(mounted.windowLimit()).toBe(4);
    expect(mounted.rows.keys()).toEqual(["t1", "t2", "t3", "t4"]);
    const flat = seenDeltas.flat();
    expect(flat).toContain("+t3");
    expect(flat).toContain("+t4");
    expect(flat).not.toContain("-t1");
    expect(flat).not.toContain("-t2");

    // Live updates on newly revealed row t4 work seamlessly!
    harness.server.update(tasks, "t4", { id: "t4", projectId: "p1", title: "Four Updated", done: true });
    await harness.flush();
    const t4 = mounted.rows.get("t4")!;
    expect(AsyncResult.isSuccess(t4) && t4.value.title).toBe("Four Updated");

    mounted.dispose();
    await harness.dispose();
  });

  it("multiplexes ephemeral presence rooms over existing transport without bumping LSN", async () => {
    const tasks = table<Task>("tasks", { key: "id" });
    const allTasks = defineView({
      name: "presTasks",
      tables: { tasks },
      query: (q, t) => q.from({ tasks: t.tasks }).select(({ tasks: x }) => ({ id: x.id })),
    });

    const harness = createMemoryHarness({ views: [allTasks], tables: [tasks] });
    const room = harness.client.presence("issue:i1", { user: "Ada", cursor: 10 });
    await harness.flush();

    expect(room.peers().get(room.peerId)).toEqual({ user: "Ada", cursor: 10 });
    expect(harness.server.stats().lsn).toBe(0n);

    const updates: number[] = [];
    room.subscribe((peers) => updates.push(peers.size));
    room.set({ cursor: 42 });
    await harness.flush();
    expect(room.peers().get(room.peerId)).toEqual({ user: "Ada", cursor: 42 });
    expect(updates.length).toBeGreaterThan(0);

    room.leave();
    await harness.flush();
    expect(room.peers().size).toBe(0);
    expect(harness.server.stats().lsn).toBe(0n);

    await harness.dispose();
  });

  it("refreshes expired auth on HTTP 401 and triggers @resync on SSE watermark gap", async () => {
    const sse = createSseTransportHandler({ maxHistoryFrames: 2, heartbeatMs: 0 });
    // Emit 3 frames so watermark 1 falls outside the 2-frame history window
    for (let wm = 1n; wm <= 3n; wm++) {
      sse.serverTransport.send({
        type: "frame",
        frame: { cutId: "cut-1", watermark: wm, deltas: [] },
      });
    }

    // Reconnecting with stale `?lastWatermark=0` receives `@resync`!
    const abort = new AbortController();
    const res = sse.GET(new Request("http://localhost/events?lastWatermark=0", { signal: abort.signal }));
    const reader = res.body!.getReader();
    const firstChunk = new TextDecoder().decode((await reader.read()).value);
    expect(firstChunk).toContain('"@resync"');
    abort.abort();

    // Test `onAuthExpired` 401 refresh + automatic single retry on `createSseTransport`
    let authHeader = "Bearer expired";
    let refreshCount = 0;
    const seenAuthHeaders: string[] = [];
    class DummyES implements EventSourceLike {
      readyState = 1;
      addEventListener() {}
      removeEventListener() {}
      close() {}
    }
    const transport = createSseTransport({
      url: "http://localhost/events",
      controlUrl: "http://localhost/control",
      eventSourceCtor: DummyES,
      headers: { Authorization: authHeader },
      onAuthExpired: async () => {
        refreshCount++;
        authHeader = "Bearer fresh-token";
        return { Authorization: authHeader };
      },
      fetch: async (_input, init) => {
        const h = (init?.headers as Record<string, string>)?.Authorization ?? "";
        seenAuthHeaders.push(h);
        if (h === "Bearer expired") return new Response("Unauthorized", { status: 401 });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    transport.send({ type: "unsubscribe", cutId: "c1" });
    await new Promise((r) => setTimeout(r, 40));

    expect(refreshCount).toBe(1);
    expect(seenAuthHeaders).toEqual(["Bearer expired", "Bearer fresh-token"]);
    transport.close();
    sse.close();
  });

  it("supports reversible undo/redo history and detects remote edit conflicts", async () => {
    const tasks = table<Task>("tasks", { key: "id" });
    const allTasks = defineView({
      name: "undoTasks",
      tables: { tasks },
      query: (q, t) =>
        q.from({ tasks: t.tasks }).select(({ tasks: x }) => ({ id: x.id, projectId: x.projectId, title: x.title, done: x.done })),
    });

    const harness = createMemoryHarness({
      views: [allTasks],
      tables: [tasks],
      initialData: {
        tasks: [{ id: "t1", projectId: "p1", title: "Original", done: false }],
      },
    });
    const mounted = harness.client.mount(allTasks);
    await harness.flush();

    const conflicts: Array<{ key: string; remoteTitle: unknown }> = [];
    const history = createUndoHistory(harness.client, {
      onConflict: (notice) => conflicts.push({ key: notice.key, remoteTitle: notice.remoteRow.title }),
    });

    const row1 = (mounted.rows.get("t1") as any).value as Task;
    const pTx = history.patch(tasks, "t1", row1, { title: "Edited" }, "Rename task");
    await harness.flush();
    await pTx.settled;
    expect((mounted.rows.get("t1") as any).value.title).toBe("Edited");
    expect(history.canUndo()).toBe(true);

    // Undo restores "Original"
    await history.undo()!.settled;
    await harness.flush();
    expect((mounted.rows.get("t1") as any).value.title).toBe("Original");
    expect(history.canRedo()).toBe(true);

    // Redo reapplies "Edited"
    await history.redo()!.settled;
    await harness.flush();
    expect((mounted.rows.get("t1") as any).value.title).toBe("Edited");

    // Remote conflict detection while user is editing t1
    const stopTrack = history.trackEditing(
      "tasks",
      "t1",
      (mounted.rows.get("t1") as any).value,
      () => (mounted.rows.get("t1") as any)?.value,
    );
    harness.server.update(tasks, "t1", { id: "t1", projectId: "p1", title: "Remote Colleague Edit", done: true });
    await harness.flush();
    expect(conflicts).toEqual([{ key: "t1", remoteTitle: "Remote Colleague Edit" }]);

    stopTrack();
    mounted.dispose();
    await harness.dispose();
  });

  it("reconciles 10,000-row ordered views in O(Δ) with zero toArray full scans across updates, sort moves, inserts, deletes, and optimistic writes", async () => {
    interface BigRow {
      id: string;
      rank: number;
      title: string;
      done: boolean;
    }

    const items = table<BigRow>("items", { key: "id" });
    const orderedItems = defineView({
      name: "orderedItems10k",
      tables: { items },
      query: (q, t) =>
        q
          .from({ items: t.items })
          .select(({ items: x }) => ({
            id: x.id,
            rank: x.rank,
            title: x.title,
            done: x.done,
          }))
          .orderBy(({ items: x }) => x.rank),
    });

    const N = 10_000;
    const rows: BigRow[] = Array.from({ length: N }, (_, i) => ({
      id: `r-${String(i).padStart(5, "0")}`,
      rank: i * 10,
      title: `Item ${i}`,
      done: false,
    }));

    const harness = createMemoryHarness({
      views: [orderedItems],
      tables: [items],
      initialData: { items: rows },
    });

    const mounted = harness.client.mount(orderedItems);
    await harness.flush();

    expect(mounted.stats().entries).toBe(N);
    expect(mounted.stats().fullScans).toBe(0);
    expect(mounted.count.get()).toBe(N);

    // Spy on `result.toArray` to prove zero full-result scans occur after mount!
    const protoDesc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(mounted.result), "toArray");
    let toArrayCalls = 0;
    Object.defineProperty(mounted.result, "toArray", {
      configurable: true,
      get() {
        toArrayCalls++;
        return protoDesc?.get?.call(this);
      },
    });

    const emittedCounts: number[] = [];
    const unsub = mounted.rows.subscribe((deltas) => emittedCounts.push(deltas.length));
    const orderVerBefore = (mounted.rows as { orderVersion?: () => number }).orderVersion?.();

    // 1. 20 single-row non-sort-column updates: 0 toArray scans, 1 delta each, orderVersion unchanged!
    for (let i = 0; i < 20; i++) {
      const target = rows[i * 400]!;
      harness.server.update(items, target.id, { ...target, done: true });
      await harness.flush();
    }
    expect(toArrayCalls).toBe(0);
    expect(mounted.stats().fullScans).toBe(0);
    expect(emittedCounts.length).toBe(20);
    expect(emittedCounts.every((c) => c === 1)).toBe(true);
    expect((mounted.rows as { orderVersion?: () => number }).orderVersion?.()).toBe(orderVerBefore);

    // 2. Sort-column update moves a middle row to the very front (rank: -1) with 0 toArray scans!
    harness.server.update(items, "r-05000", {
      id: "r-05000",
      rank: -1,
      title: "Promoted to #1",
      done: false,
    });
    await harness.flush();
    expect(toArrayCalls).toBe(0);
    const first = mounted.one.get()!;
    expect(AsyncResult.isSuccess(first) && first.value.id).toBe("r-05000");
    expect((mounted.rows as { orderVersion?: () => number }).orderVersion?.()).toBeGreaterThan(
      orderVerBefore ?? -1,
    );

    // 3. Out-of-order insert + single-row delete: 0 toArray scans, exact count & order!
    harness.server.insert(items, { id: "r-new-top", rank: -5, title: "Brand new #0", done: false });
    await harness.flush();
    expect(toArrayCalls).toBe(0);
    expect(mounted.count.get()).toBe(N + 1);
    const topAfterInsert = mounted.one.get()!;
    expect(AsyncResult.isSuccess(topAfterInsert) && topAfterInsert.value.id).toBe("r-new-top");

    harness.server.delete(items, "r-new-top");
    await harness.flush();
    expect(toArrayCalls).toBe(0);
    expect(mounted.count.get()).toBe(N);
    const topAfterDelete = mounted.one.get()!;
    expect(AsyncResult.isSuccess(topAfterDelete) && topAfterDelete.value.id).toBe("r-05000");

    // 4. Optimistic client patch + server confirmation: 0 toArray scans!
    const tx = harness.client.tx.patch(items, "r-00042", { title: "Optimistic Edit" });
    const pending = mounted.rows.get("r-00042")!;
    expect(AsyncResult.isSuccess(pending) && pending.waiting && pending.value.title === "Optimistic Edit").toBe(true);
    await harness.flush();
    await tx.settled;
    const confirmed = mounted.rows.get("r-00042")!;
    expect(AsyncResult.isSuccess(confirmed) && !confirmed.waiting && confirmed.value.title === "Optimistic Edit").toBe(true);
    expect(toArrayCalls).toBe(0);
    expect(mounted.stats().fullScans).toBe(0);

    unsub();
    mounted.dispose();
    await harness.dispose();
  });
});
