import { describe, expect, it } from "vitest";
import { AsyncResult } from "@doeixd/uivm-core";
import {
  attachBroadcastSync,
  count,
  createBroadcastTabTransport,
  createClient,
  createDb,
  createInMemoryTransport,
  createMemoryHarness,
  createOfflineTransport,
  createServer,
  dehydrateCut,
  defineView,
  eq,
  hydrateClient,
  include,
  localAtom,
  localSingleton,
  table,
  type BroadcastChannelLike,
  type StorageLike,
} from "../src/index.js";

interface Todo {
  id: string;
  projectId: string;
  title: string;
  done: boolean;
}

interface Comment {
  id: string;
  todoId: string;
  body: string;
}

describe("Scoped mutations, createDb, and localSingleton (#1 & #2)", () => {
  it("supports tx.patch, tx.upsert, createDb, and localSingleton without dummy id keys", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const route = localSingleton("route", { projectId: "p1", filter: "all" });
    const draft = localAtom("draft", { text: "" });
    const db = createDb({ todos, route, draft });

    const view = defineView({
      name: "dbTodos",
      tables: { todos, route },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .innerJoin({ route: t.route }, ({ todos: todo, route: r }) =>
            eq(todo.projectId, r.projectId),
          )
          .select(({ todos: todo }) => ({
            id: todo.id,
            title: todo.title,
            done: todo.done,
          }))
          .orderBy(({ todos: todo }) => todo.id),
    });

    const wire = createInMemoryTransport();
    // Pass `db` directly to createServer
    const server = createServer({
      transport: wire.server,
      views: [view],
      tables: db,
      initialData: {
        todos: [
          { id: "t1", projectId: "p1", title: "Ship sugar", done: false },
          { id: "t2", projectId: "p2", title: "Project 2 task", done: false },
        ],
      },
    });

    const client = db.createClient({
      transport: wire.client,
      views: [view],
    });

    // Hydrate works on db.createClient instance (WeakMap identity preserved!)
    const snap = dehydrateCut(server, view, { "route.projectId": ["p1"] });
    hydrateClient(client, snap);

    const mounted = client.mount(view);
    expect(mounted.rows.keys()).toEqual(["t1"]);
    await wire.idle();

    // Singleton ergonomic API
    const routeUpdates: string[] = [];
    const unsubRoute = client.db.route.subscribe((state) => routeUpdates.push(state.projectId));
    expect(client.db.route.get()).toEqual({ projectId: "p1", filter: "all" });
    expect(client.db.draft.get()).toEqual({ text: "" });

    // Partial patch via db.todos.patch
    await client.db.todos.patch("t1", { done: true }).when("settled");
    await wire.idle();
    const t1 = mounted.rows.get("t1")!;
    expect(AsyncResult.isSuccess(t1) && t1.value.done && t1.value.title === "Ship sugar").toBe(true);

    // Upsert inserts when absent, updates when present
    await client.db.todos
      .upsert({ id: "t3", projectId: "p1", title: "Inserted by upsert", done: false })
      .when("settled");
    await wire.idle();
    expect(mounted.rows.keys()).toEqual(["t1", "t3"]);

    await client.db.todos
      .upsert({ id: "t3", projectId: "p1", title: "Updated by upsert", done: true })
      .when("settled");
    await wire.idle();
    const t3 = mounted.rows.get("t3")!;
    expect(AsyncResult.isSuccess(t3) && t3.value.title === "Updated by upsert" && t3.value.done).toBe(
      true,
    );

    // Switch project using localSingleton `.set(partial)`
    client.db.route.set({ projectId: "p2" });
    await wire.idle();
    expect(client.db.route.get()).toEqual({ projectId: "p2", filter: "all" });
    expect(mounted.rows.keys()).toEqual(["t2"]);
    expect(routeUpdates).toContain("p2");

    unsubRoute();
    mounted.dispose();
    client.dispose();
    server.close();
  });
});

describe("Multi-table atomic transactions (#4)", () => {
  it("commits multi-table writes under one LSN and atomically rolls back on failure", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const comments = table<Comment>("comments", {
      key: "id",
      validate: (c) => c.body.trim().length > 0,
    });

    const view = defineView({
      name: "todosWithComments",
      tables: { todos, comments },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .select(({ todos: todo }) => ({
            id: todo.id,
            title: todo.title,
            done: todo.done,
            comments: include(
              q
                .from({ comments: t.comments })
                .where(({ comments: c }) => eq(c.todoId, todo.id))
                .select(({ comments: c }) => ({ id: c.id, body: c.body }))
                .orderBy(({ comments: c }) => c.id),
            ),
          }))
          .orderBy(({ todos: todo }) => todo.id),
    });

    const harness = createMemoryHarness({
      views: [view],
      tables: [todos, comments],
      initialData: {
        todos: [{ id: "t1", projectId: "p1", title: "Existing", done: false }],
        comments: [],
      },
    });

    const mounted = harness.client.mount(view);
    await harness.flush();
    expect(harness.server.stats().lsn).toBe(0n);

    // 1. Atomic multi-table commit: insert todo + initial comment + patch existing todo in ONE LSN
    const okBatch = harness.client.tx.batch((tx) => {
      tx.insert(todos, { id: "t2", projectId: "p1", title: "Batched", done: false });
      tx.insert(comments, { id: "c1", todoId: "t2", body: "First!" });
      tx.patch(todos, "t1", { done: true });
    });
    await okBatch.when("settled");
    await harness.flush();

    expect(harness.server.stats().lsn).toBe(1n);
    expect(mounted.rows.keys()).toEqual(["t1", "t2"]);
    const t2 = mounted.rows.get("t2")!;
    expect(AsyncResult.isSuccess(t2) && t2.value.comments.keys()).toEqual(["c1"]);
    const t1 = mounted.rows.get("t1")!;
    expect(AsyncResult.isSuccess(t1) && t1.value.done).toBe(true);

    // 2. Atomic rollback: valid todo insert + invalid empty comment -> NEITHER commits on server!
    const failBatch = harness.client.tx.batch((tx) => {
      tx.insert(todos, { id: "t3", projectId: "p1", title: "Should rollback", done: false });
      tx.insert(comments, { id: "c2", todoId: "t3", body: "   " }); // fails validation!
    });
    await expect(failBatch.settled).rejects.toThrow(/Validation failed/);
    await harness.flush();

    // Server LSN did NOT increment, and neither t3 nor c2 exists on server or client
    expect(harness.server.stats().lsn).toBe(1n);
    expect(harness.server.inspect().tables).toEqual({ todos: 2, comments: 1 });
    expect(mounted.rows.keys()).toEqual(["t1", "t2"]);

    mounted.dispose();
    await harness.dispose();
  });
});

describe("Single-row & derived aggregate views (#5)", () => {
  it("exposes live mounted.one and mounted.count handles and supports grouped aggregates", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const selected = localSingleton("selected", { todoId: "t1" });

    const detailView = defineView({
      name: "todoDetail",
      tables: { todos, selected },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .innerJoin({ selected: t.selected }, ({ todos: todo, selected: s }) =>
            eq(todo.id, s.todoId),
          )
          .select(({ todos: todo }) => ({
            id: todo.id,
            title: todo.title,
            done: todo.done,
          })),
    });

    const summaryView = defineView({
      name: "projectCounts",
      tables: { todos },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .groupBy(({ todos: todo }) => todo.projectId)
          .select(({ todos: todo }) => ({
            projectId: todo.projectId,
            total: count(todo.id),
          }))
          .orderBy(({ todos: todo }) => todo.projectId),
    });

    const harness = createMemoryHarness({
      views: [detailView, summaryView],
      tables: [todos],
      localTables: [selected],
      initialData: {
        todos: [
          { id: "t1", projectId: "p1", title: "Alpha", done: false },
          { id: "t2", projectId: "p1", title: "Beta", done: true },
          { id: "t3", projectId: "p2", title: "Gamma", done: false },
        ],
      },
    });

    const detail = harness.client.mount(detailView);
    const summary = harness.client.mount(summaryView);
    await harness.flush();

    const oneTitles: Array<string | undefined> = [];
    const counts: number[] = [];
    detail.one.subscribe((entry) =>
      oneTitles.push(entry && AsyncResult.isSuccess(entry) ? entry.value.title : undefined),
    );
    detail.count.subscribe((c) => counts.push(c));

    const initialOne = detail.one.get()!;
    expect(AsyncResult.isSuccess(initialOne) && initialOne.value.title).toBe("Alpha");
    expect(detail.count.get()).toBe(1);

    // Switch detail view to t3, then to non-existent t999
    const sel = harness.client.singleton(selected);
    sel.set({ todoId: "t3" });
    await harness.flush();
    expect(AsyncResult.isSuccess(detail.one.get()!) && detail.one.get()!.value.title).toBe("Gamma");

    sel.set({ todoId: "t999" });
    await harness.flush();
    expect(detail.one.get()).toBeUndefined();
    expect(detail.count.get()).toBe(0);
    expect(counts).toContain(0);
    expect(oneTitles).toContain("Gamma");
    expect(oneTitles).toContain(undefined);

    // Aggregate view tracks live counts per project
    expect(summary.count.get()).toBe(2);
    const readSummary = () =>
      summary.rows
        .keys()
        .map((k) => {
          const e = summary.rows.get(k)!;
          return AsyncResult.isSuccess(e) ? e.value : undefined;
        })
        .filter(Boolean);
    expect(readSummary()).toEqual([
      { projectId: "p1", total: 2 },
      { projectId: "p2", total: 1 },
    ]);

    harness.server.insert(todos, { id: "t4", projectId: "p2", title: "Delta", done: false });
    await harness.flush();
    expect(readSummary()).toEqual([
      { projectId: "p1", total: 2 },
      { projectId: "p2", total: 2 },
    ]);

    detail.dispose();
    summary.dispose();
    await harness.dispose();
  });
});

describe("Offline mutation queue + reconnect replay (#6)", () => {
  it("buffers mutations while offline, persists to storage, and replays FIFO on reconnect", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const view = defineView({
      name: "offlineTodos",
      tables: { todos },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .select(({ todos: todo }) => ({ id: todo.id, title: todo.title, done: todo.done }))
          .orderBy(({ todos: todo }) => todo.id),
    });

    const wire = createInMemoryTransport();
    const server = createServer({
      transport: wire.server,
      views: [view],
      tables: [todos],
      initialData: {
        todos: [{ id: "t1", projectId: "p1", title: "Original", done: false }],
      },
    });

    const store = new Map<string, string>();
    const storage: StorageLike = {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => {
        store.set(k, v);
      },
      removeItem: (k) => {
        store.delete(k);
      },
    };

    const offline = createOfflineTransport(wire.client, { storage });
    const queueSizes: number[] = [];
    offline.onQueueChange((n) => queueSizes.push(n));

    const client = createClient({ transport: offline, views: [view] });
    const mounted = client.mount(view);
    await wire.idle();
    expect(mounted.rows.keys()).toEqual(["t1"]);

    // Go offline and perform two optimistic mutations
    offline.setOnline(false);
    const tx1 = client.tx.patch(todos, "t1", { done: true });
    const tx2 = client.tx.insert(todos, {
      id: "t2",
      projectId: "p1",
      title: "Created offline",
      done: false,
    });

    // Both are buffered & persisted to storage while optimistic UI shows them immediately
    expect(offline.queuedCount()).toBe(2);
    expect(store.has("uivm:offline-queue")).toBe(true);
    expect(mounted.rows.keys()).toEqual(["t1", "t2"]);
    expect(server.inspect().tables.todos).toBe(1);

    // Come back online -> replays FIFO and settles both optimistic transactions
    offline.setOnline(true);
    await Promise.all([tx1.when("settled"), tx2.when("settled")]);
    await wire.idle();

    expect(offline.queuedCount()).toBe(0);
    expect(store.has("uivm:offline-queue")).toBe(false);
    expect(server.inspect().tables.todos).toBe(2);
    const t1 = mounted.rows.get("t1")!;
    expect(AsyncResult.isSuccess(t1) && t1.value.done && !t1.waiting).toBe(true);
    expect(queueSizes).toContain(2);
    expect(queueSizes.at(-1)).toBe(0);

    mounted.dispose();
    client.dispose();
    offline.close();
    server.close();
  });
});

describe("Multi-tab BroadcastChannel sync (#7)", () => {
  it("syncs local tables across tabs and shares one upstream transport between leader and follower", async () => {
    // Minimal in-memory BroadcastChannel hub shared by both tabs in this test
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
      addEventListener(_type: "message", listener: (event: { data: unknown }) => void) {
        this.listeners.add(listener);
      }
      removeEventListener(_type: "message", listener: (event: { data: unknown }) => void) {
        this.listeners.delete(listener);
      }
      close() {
        hubs.get(this.name)?.delete(this);
        this.listeners.clear();
      }
    }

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
          .select(({ todos: todo }) => ({ id: todo.id, title: todo.title, done: todo.done }))
          .orderBy(({ todos: todo }) => todo.id),
    });

    const upstream = createInMemoryTransport();
    const server = createServer({
      transport: upstream.server,
      views: [view],
      tables: [todos],
      initialData: {
        todos: [
          { id: "t1", projectId: "p1", title: "Tab synced", done: false },
          { id: "t2", projectId: "p2", title: "P2 item", done: false },
        ],
      },
    });

    const leaderTransport = createBroadcastTabTransport({
      role: "leader",
      upstream: upstream.client,
      channelName: "test:transport",
      channelCtor: MockChannel,
      tabId: "leader",
    });
    const followerTransport = createBroadcastTabTransport({
      role: "follower",
      channelName: "test:transport",
      channelCtor: MockChannel,
      tabId: "follower",
    });

    const tabA = createClient({ transport: leaderTransport, views: [view], localTables: [route] });
    const tabB = createClient({ transport: followerTransport, views: [view], localTables: [route] });

    const syncA = attachBroadcastSync(tabA, {
      channelName: "test:local",
      channelCtor: MockChannel,
      tabId: "tabA",
    });
    const syncB = attachBroadcastSync(tabB, {
      channelName: "test:local",
      channelCtor: MockChannel,
      tabId: "tabB",
    });

    const viewA = tabA.mount(view);
    const viewB = tabB.mount(view);
    await upstream.idle();
    await new Promise((r) => setTimeout(r, 20));

    // Both tabs see t1 over the single shared upstream transport
    expect(viewA.rows.keys()).toEqual(["t1"]);
    expect(viewB.rows.keys()).toEqual(["t1"]);

    // Follower tab mutates t1 -> server confirms -> both tabs see done=true
    await tabB.tx.patch(todos, "t1", { done: true }).when("settled");
    await upstream.idle();
    await new Promise((r) => setTimeout(r, 20));
    const a1 = viewA.rows.get("t1")!;
    const b1 = viewB.rows.get("t1")!;
    expect(AsyncResult.isSuccess(a1) && a1.value.done).toBe(true);
    expect(AsyncResult.isSuccess(b1) && b1.value.done).toBe(true);

    // Local singleton change in Tab A mirrors to Tab B -> both tabs switch to p2!
    tabA.singleton(route).set({ projectId: "p2" });
    await upstream.idle();
    await new Promise((r) => setTimeout(r, 30));
    expect(tabB.singleton(route).get().projectId).toBe("p2");
    expect(viewA.rows.keys()).toEqual(["t2"]);
    expect(viewB.rows.keys()).toEqual(["t2"]);

    syncA.close();
    syncB.close();
    viewA.dispose();
    viewB.dispose();
    tabA.dispose();
    tabB.dispose();
    followerTransport.close();
    leaderTransport.close();
    server.close();
  });
});
