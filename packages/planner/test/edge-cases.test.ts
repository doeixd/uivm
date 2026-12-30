import { describe, expect, it } from "vitest";
import { Effect, Schema } from "effect";
import { RpcTest } from "effect/rpc";
import {
  AsyncResult,
  IvmAuthError,
  IvmHydrationError,
  Option,
  clock,
  isIvmAuthError,
  isNewerClock,
  liftInnerJoin,
  liftLeftJoin,
  type DeltaFrame,
  type Entry,
} from "@doeixd/uivm-core";
import {
  createClient,
  createInMemoryTransport,
  createMemoryHarness,
  createMemoryUrlAdapter,
  createOfflineTransport,
  createServer,
  defineSurface,
  defineUrlState,
  defineView,
  dehydrateClient,
  eq,
  fragment,
  gt,
  hydrateClient,
  include,
  includeFragment,
  localSingleton,
  localTable,
  persistLocalTable,
  service,
  syncUrlTable,
  table,
  urlParam,
  validateTableRow,
  type ClientMessage,
  type ServerMessage,
  type Transport,
} from "../src/index.js";
import { PreloadScheduler, type SchedulerCutRuntime } from "../src/scheduler.js";
import {
  IvmRpcGroup,
  createRpcServerBridge,
  createTransportFromRpcClient,
} from "../src/rpc.js";

interface Todo {
  id: string;
  projectId: string;
  assigneeId: string;
  title: string;
  priority: number;
  done: boolean;
}

interface User {
  id: string;
  name: string;
}

interface Comment {
  id: string;
  todoId: string;
  body: string;
}

describe("Planner, protocol & Z-set edge cases", () => {
  it("preserves unmatched server rows on leftJoin with a localTable (does not turn LEFT JOIN into INNER JOIN)", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const drafts = localTable<{ id: string; todoId: string; note: string }>("drafts", { key: "id" });

    const view = defineView({
      name: "todosWithLocalDrafts",
      tables: { todos, drafts },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .leftJoin({ drafts: t.drafts }, ({ todos: td, drafts: d }) => eq(td.id, d.todoId))
          .select(({ todos: td, drafts: d }) => ({
            id: td.id,
            title: td.title,
            draftNote: d?.note,
          }))
          .orderBy(({ todos: td }) => td.id),
    });

    // CutPlan must NOT extract a server-side IN param from a LEFT JOIN!
    expect(view.plan.params).toEqual([]);

    const harness = createMemoryHarness({
      views: [view],
      tables: [todos],
      localTables: [drafts],
      localData: { drafts: [] }, // Empty local table!
      initialData: {
        todos: [
          { id: "t1", projectId: "p1", assigneeId: "u1", title: "One", priority: 1, done: false },
          { id: "t2", projectId: "p1", assigneeId: "u1", title: "Two", priority: 2, done: false },
        ],
      },
    });

    const mounted = harness.client.mount(view);
    await harness.flush();

    // Both server rows MUST survive even with 0 local drafts
    expect(mounted.rows.keys()).toEqual(["t1", "t2"]);

    // Adding a local draft attaches cleanly to t1 without dropping t2
    harness.client.tx.insert(drafts, { id: "d1", todoId: "t1", note: "WIP" });
    await harness.flush();
    expect(mounted.rows.keys()).toEqual(["t1", "t2"]);
    const t1 = mounted.rows.get("t1")!;
    const t2 = mounted.rows.get("t2")!;
    expect(AsyncResult.isSuccess(t1) && t1.value.draftNote).toBe("WIP");
    expect(AsyncResult.isSuccess(t2) && t2.value.draftNote).toBeUndefined();

    mounted.dispose();
    await harness.dispose();
  });

  it("does not starve client-filtered views when limit() is combined with an unpushed local WHERE predicate", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const filter = localSingleton("filter", { projectId: "p1", minPriority: 5 });

    const view = defineView({
      name: "highPriorityTop2",
      tables: { todos, filter },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .innerJoin({ filter: t.filter }, ({ todos: td, filter: f }) =>
            eq(td.projectId, f.projectId),
          )
          .where(({ todos: td, filter: f }) => gt(td.priority, f.minPriority))
          .select(({ todos: td }) => ({ id: td.id, priority: td.priority }))
          .orderBy(({ todos: td }) => td.id)
          .limit(2),
    });

    // Server must NOT prematurely truncate to limit 2 before client evaluates `gt(priority, minPriority)`
    expect(view.plan.server.limit).toBeUndefined();

    const harness = createMemoryHarness({
      views: [view],
      tables: [todos],
      localTables: [filter],
      initialData: {
        todos: [
          { id: "a1", projectId: "p1", assigneeId: "u1", title: "Low 1", priority: 1, done: false },
          { id: "a2", projectId: "p1", assigneeId: "u1", title: "Low 2", priority: 2, done: false },
          { id: "a3", projectId: "p1", assigneeId: "u1", title: "Low 3", priority: 3, done: false },
          { id: "z1", projectId: "p1", assigneeId: "u1", title: "High 1", priority: 8, done: false },
          { id: "z2", projectId: "p1", assigneeId: "u1", title: "High 2", priority: 9, done: false },
          { id: "z3", projectId: "p1", assigneeId: "u1", title: "High 3", priority: 10, done: false },
        ],
      },
    });

    const mounted = harness.client.mount(view);
    await harness.flush();

    expect(mounted.rows.keys()).toEqual(["z1", "z2"]);

    mounted.dispose();
    await harness.dispose();
  });

  it("handles commutative Z-set delta ordering ([+1, -1] and [-1, +1, -1]) in client handleFrame", () => {
    const todos = table<Todo>("todos", { key: "id" });
    const view = defineView({
      name: "zsetTodos",
      tables: { todos },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .select(({ todos: td }) => ({ id: td.id, title: td.title }))
          .orderBy(({ todos: td }) => td.id),
    });

    let deliver!: (msg: ServerMessage) => void;
    const transport: Transport = {
      send() {},
      onMessage(l) {
        deliver = l;
        return () => {};
      },
    };
    const client = createClient({ transport, views: [view] });
    const mounted = client.mount(view);

    const rowV1 = { id: "t1", projectId: "p1", assigneeId: "u1", title: "V1", priority: 1, done: false };
    const rowV2 = { ...rowV1, title: "V2" };

    // Initial insert
    deliver({
      type: "frame",
      frame: {
        cutId: mounted.cutId,
        watermark: 1n,
        deltas: [{ path: ["t1"], value: AsyncResult.success(rowV1), weight: 1, clock: clock(1n, 0) }],
      },
    });
    expect(mounted.rows.keys()).toEqual(["t1"]);

    // Update emitted as [+1 (new), -1 (old)] (reversed Z-set order): must update to V2, NOT delete!
    deliver({
      type: "frame",
      frame: {
        cutId: mounted.cutId,
        watermark: 2n,
        deltas: [
          { path: ["t1"], value: AsyncResult.success(rowV2), weight: 1, clock: clock(2n, 0) },
          { path: ["t1"], value: AsyncResult.success(rowV1), weight: -1, clock: clock(2n, 0) },
        ],
      },
    });
    const t1 = mounted.rows.get("t1")!;
    expect(AsyncResult.isSuccess(t1) && t1.value.title).toBe("V2");

    // Net negative [-1, +1, -1] in a single frame must delete t1!
    deliver({
      type: "frame",
      frame: {
        cutId: mounted.cutId,
        watermark: 3n,
        deltas: [
          { path: ["t1"], value: AsyncResult.success(rowV2), weight: -1, clock: clock(3n, 0) },
          { path: ["t1"], value: AsyncResult.success(rowV1), weight: 1, clock: clock(3n, 0) },
          { path: ["t1"], value: AsyncResult.success(rowV1), weight: -1, clock: clock(3n, 0) },
        ],
      },
    });
    expect(mounted.rows.keys()).toEqual([]);

    mounted.dispose();
    client.dispose();
  });

  it("rejects missing or undefined primary keys on server insert and client mutations", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const view = defineView({
      name: "pkCheck",
      tables: { todos },
      query: (q, t) => q.from({ todos: t.todos }).select(({ todos: td }) => ({ id: td.id })),
    });
    const harness = createMemoryHarness({ views: [view], tables: [todos] });

    expect(() =>
      harness.server.insert("todos", { projectId: "p1", title: "No id" } as any),
    ).toThrow(/primary key/i);
    expect(() =>
      harness.server.insert("todos", { id: "", projectId: "p1", title: "Empty id" } as any),
    ).toThrow(/primary key/i);

    const badTx = harness.client.tx.insert("todos", { title: "Missing key" } as any);
    await expect(badTx.settled).rejects.toThrow(/primary key/i);
    expect(harness.server.inspect().tables.todos).toBe(0);

    await harness.dispose();
  });

  it("maintains side-join refcounts across shared rows and dynamically enters/exits rows on server updates", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const users = table<User>("users", { key: "id" });
    const comments = table<Comment>("comments", { key: "id" });
    const route = localSingleton("route", { projectId: "p1" });

    const view = defineView({
      name: "joinedTodos",
      tables: { todos, users, comments, route },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .innerJoin({ route: t.route }, ({ todos: td, route: r }) => eq(td.projectId, r.projectId))
          .leftJoin({ users: t.users }, ({ todos: td, users: u }) => eq(td.assigneeId, u.id))
          .select(({ todos: td, users: u }) => ({
            id: td.id,
            title: td.title,
            assigneeName: u?.name,
            comments: include(
              q
                .from({ comments: t.comments })
                .where(({ comments: c }) => eq(c.todoId, td.id))
                .select(({ comments: c }) => ({ id: c.id, body: c.body })),
            ),
          }))
          .orderBy(({ todos: td }) => td.id),
    });

    const harness = createMemoryHarness({
      views: [view],
      tables: [todos, users, comments],
      localTables: [route],
      initialData: {
        users: [{ id: "u1", name: "Ada" }],
        todos: [
          { id: "t1", projectId: "p1", assigneeId: "u1", title: "One", priority: 1, done: false },
          { id: "t2", projectId: "p1", assigneeId: "u1", title: "Two", priority: 2, done: false },
          { id: "t3", projectId: "p2", assigneeId: "u1", title: "Other", priority: 3, done: false },
        ],
        comments: [{ id: "c1", todoId: "t1", body: "Note" }],
      },
    });

    const mounted = harness.client.mount(view);
    await harness.flush();
    expect(mounted.rows.keys()).toEqual(["t1", "t2"]);

    // Deleting t1 must KEEP shared side-join user u1 alive for t2!
    harness.server.delete(todos, "t1");
    await harness.flush();
    expect(mounted.rows.keys()).toEqual(["t2"]);
    const t2 = mounted.rows.get("t2")!;
    expect(AsyncResult.isSuccess(t2) && t2.value.assigneeName).toBe("Ada");

    // Moving t3 from p2 -> p1 via server.update causes it to enter the live cut dynamically!
    harness.server.update(todos, "t3", {
      id: "t3",
      projectId: "p1",
      assigneeId: "u1",
      title: "Moved into p1",
      priority: 3,
      done: false,
    });
    await harness.flush();
    expect(mounted.rows.keys()).toEqual(["t2", "t3"]);
    const t3 = mounted.rows.get("t3")!;
    expect(AsyncResult.isSuccess(t3) && t3.value.assigneeName).toBe("Ada");

    // Deleting remaining rows retracts u1 from server cut cleanly (0 sideRows)
    harness.server.delete(todos, "t2");
    harness.server.delete(todos, "t3");
    await harness.flush();
    expect(mounted.rows.keys()).toEqual([]);
    expect(harness.server.inspect().activeCuts[0]!.sideRows).toBe(0);

    // dehydrateClient never leaks in-flight optimistic writes
    harness.server.insert(todos, {
      id: "t9",
      projectId: "p1",
      assigneeId: "u1",
      title: "Confirmed",
      priority: 1,
      done: false,
    });
    await harness.flush();
    const pendingTx = harness.client.tx.patch(todos, "t9", { title: "Unconfirmed optimistic" });
    const snap = dehydrateClient(harness.client);
    expect(snap.tables.todos?.find((r) => r.id === "t9")?.title).toBe("Confirmed");
    await pendingTx.when("settled");

    mounted.dispose();
    await harness.dispose();
  });

  it("satisfies the full 9-cell truth table for liftInnerJoin and liftLeftJoin + BigInt clock ordering", () => {
    const init = AsyncResult.initial<number, string>(true) as Entry<number, string>;
    const ok1 = AsyncResult.success(1, { waiting: false }) as Entry<number, string>;
    const ok2 = AsyncResult.success("a", { waiting: true }) as Entry<string, string>;
    const failPrev = AsyncResult.fail("errL", {
      waiting: false,
      previousSuccess: Option.some(AsyncResult.success(10, { waiting: false })),
    }) as Entry<number, string>;
    const failRight = AsyncResult.fail("errR", {
      waiting: false,
      previousSuccess: Option.some(AsyncResult.success("prevR", { waiting: false })),
    }) as Entry<string, string>;

    // Inner join matrix
    expect(AsyncResult.isInitial(liftInnerJoin(init, ok2))).toBe(true);
    expect(AsyncResult.isInitial(liftInnerJoin(ok1, AsyncResult.initial(false)))).toBe(true);
    const ijOk = liftInnerJoin(ok1, ok2);
    expect(AsyncResult.isSuccess(ijOk) && ijOk.waiting && ijOk.value[0] === 1 && ijOk.value[1] === "a").toBe(true);
    const ijFailR = liftInnerJoin(ok1, failRight);
    expect(AsyncResult.isFailure(ijFailR) && Option.isSome(ijFailR.previousSuccess)).toBe(true);
    const ijFailL = liftInnerJoin(failPrev, ok2);
    expect(AsyncResult.isFailure(ijFailL) && Option.isSome(ijFailL.previousSuccess)).toBe(true);

    // Left join preserves right as Entry
    const ljInitR = liftLeftJoin(ok1, AsyncResult.initial(false));
    expect(AsyncResult.isSuccess(ljInitR) && ljInitR.waiting && AsyncResult.isInitial(ljInitR.value[1])).toBe(true);
    const ljFailR = liftLeftJoin(ok1, failRight);
    expect(AsyncResult.isSuccess(ljFailR) && AsyncResult.isFailure(ljFailR.value[1])).toBe(true);
    const ljFailL = liftLeftJoin(failPrev, ok2);
    expect(AsyncResult.isFailure(ljFailL) && Option.isSome(ljFailL.previousSuccess)).toBe(true);

    // Clock comparison with large BigInt LSNs
    expect(isNewerClock(clock(9007199254740993n, 0), clock(9007199254740992n, 99))).toBe(true);
    expect(isNewerClock(clock(5n, 2), clock(5n, 1))).toBe(true);
    expect(isNewerClock(clock(5n, 1), clock(5n, 1))).toBe(false);
  });

  it("isolates default cutIds and broadcast @ack frames across multiple clients sharing 1 server", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const view = defineView({
      name: "sharedTodos",
      tables: { todos },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .select(({ todos: td }) => ({ id: td.id, title: td.title }))
          .orderBy(({ todos: td }) => td.id),
    });

    // Shared broadcast bus (simulating SSE where every client receives all outbound server frames)
    const serverListeners = new Set<(msg: ClientMessage) => void>();
    const clientListeners = new Set<(msg: ServerMessage) => void>();
    const serverTransport: Transport = {
      send(msg) {
        queueMicrotask(() => {
          for (const l of [...clientListeners]) l(msg as ServerMessage);
        });
      },
      onMessage(l) {
        serverListeners.add(l);
        return () => serverListeners.delete(l);
      },
    };
    const makeClientTransport = (): Transport => ({
      send(msg) {
        queueMicrotask(() => {
          for (const l of [...serverListeners]) l(msg as ClientMessage);
        });
      },
      onMessage(l) {
        clientListeners.add(l);
        return () => clientListeners.delete(l);
      },
    });

    const server = createServer({
      transport: serverTransport,
      views: [view],
      tables: [todos],
      initialData: {
        todos: [{ id: "t1", projectId: "p1", assigneeId: "u1", title: "Seed", priority: 1, done: false }],
      },
      authorize: async ({ op, key }) => {
        // Delay t-fail slightly so t-ok's @ack (clientSeq 1) is broadcast FIRST!
        if (op === "insert" && key === "t-fail") {
          await new Promise((r) => setTimeout(r, 15));
          return false;
        }
        return true;
      },
    });

    // Neither client passes `cutIdPrefix` — defaults MUST NOT collide!
    const clientA = createClient({ transport: makeClientTransport(), views: [view] });
    const clientB = createClient({ transport: makeClientTransport(), views: [view] });

    const mountA = clientA.mount(view);
    const mountB = clientB.mount(view);
    expect(mountA.cutId).not.toBe(mountB.cutId);
    await new Promise((r) => setTimeout(r, 30));

    expect(server.stats().activeCuts).toBe(2);
    expect(mountA.rows.keys()).toEqual(["t1"]);
    expect(mountB.rows.keys()).toEqual(["t1"]);

    // Both clients send clientSeq: 1 concurrently! Client A succeeds; Client B is unauthorized!
    const txA = clientA.tx.insert(todos, {
      id: "t-ok",
      projectId: "p1",
      assigneeId: "u1",
      title: "Allowed",
      priority: 1,
      done: false,
    });
    const txB = clientB.tx.insert(todos, {
      id: "t-fail",
      projectId: "p1",
      assigneeId: "u1",
      title: "Forbidden",
      priority: 1,
      done: false,
    });

    await expect(txA.settled).resolves.toBeUndefined();
    await expect(txB.settled).rejects.toSatisfy((err: unknown) => isIvmAuthError(err));
    await new Promise((r) => setTimeout(r, 20));

    expect(mountA.rows.keys()).toEqual(["t-ok", "t1"]);
    expect(mountB.rows.keys()).toEqual(["t-ok", "t1"]);

    mountA.dispose();
    mountB.dispose();
    clientA.dispose();
    clientB.dispose();
    server.close();
  });

  it("reconciles per-parent include refcounts when one parent leaves while another updates the same child in one frame", () => {
    const todos = table<Todo>("todos", { key: "id" });
    const comments = table<Comment>("comments", { key: "id" });

    const view = defineView({
      name: "sharedChildView",
      tables: { todos, comments },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .select(({ todos: td }) => ({
            id: td.id,
            title: td.title,
            comments: include(
              q
                .from({ comments: t.comments })
                .where(({ comments: c }) => eq(c.todoId, td.id))
                .select(({ comments: c }) => ({ id: c.id, body: c.body })),
            ),
          }))
          .orderBy(({ todos: td }) => td.id),
    });

    let deliver!: (msg: ServerMessage) => void;
    const transport: Transport = {
      send() {},
      onMessage(l) {
        deliver = l;
        return () => {};
      },
    };
    const client = createClient({ transport, views: [view] });
    const mounted = client.mount(view);

    const p1 = { id: "p1", projectId: "x", assigneeId: "u1", title: "P1", priority: 1, done: false };
    const p2 = { id: "p2", projectId: "x", assigneeId: "u1", title: "P2", priority: 1, done: false };
    const c1v1 = { id: "c1", todoId: "p2", body: "V1" };
    const c1v2 = { id: "c1", todoId: "p2", body: "V2" };

    // Both p1 and p2 reference c1 initially
    deliver({
      type: "frame",
      frame: {
        cutId: mounted.cutId,
        watermark: 1n,
        deltas: [
          { path: ["p1"], value: AsyncResult.success(p1), weight: 1, clock: clock(1n, 0) },
          { path: ["p2"], value: AsyncResult.success(p2), weight: 1, clock: clock(1n, 0) },
          { path: ["p1", "comments", "c1"], value: AsyncResult.success(c1v1), weight: 1, clock: clock(1n, 0) },
          { path: ["p2", "comments", "c1"], value: AsyncResult.success(c1v1), weight: 1, clock: clock(1n, 0) },
        ],
      },
    });

    // In ONE frame: p1 drops c1 (-1), while p2 updates c1 (-1 then +1)!
    // Net total weight for c1 across the frame is -1, yet p2 STILL holds a live reference!
    deliver({
      type: "frame",
      frame: {
        cutId: mounted.cutId,
        watermark: 2n,
        deltas: [
          { path: ["p1"], value: AsyncResult.success(p1), weight: -1, clock: clock(2n, 0) },
          { path: ["p1", "comments", "c1"], value: AsyncResult.success(c1v1), weight: -1, clock: clock(2n, 0) },
          { path: ["p2", "comments", "c1"], value: AsyncResult.success(c1v1), weight: -1, clock: clock(2n, 0) },
          { path: ["p2", "comments", "c1"], value: AsyncResult.success(c1v2), weight: 1, clock: clock(2n, 0) },
        ],
      },
    });

    expect(mounted.rows.keys()).toEqual(["p2"]);
    const p2Entry = mounted.rows.get("p2")!;
    expect(AsyncResult.isSuccess(p2Entry)).toBe(true);
    if (AsyncResult.isSuccess(p2Entry)) {
      const c1 = p2Entry.value.comments.get("c1")!;
      expect(c1).toBeDefined();
      expect(AsyncResult.isSuccess(c1) && c1.value.body).toBe("V2");
    }

    mounted.dispose();
    client.dispose();
  });

  it("handles tx.batch intra-batch chained ops on the same key, mixed local+server ops, and atomic rollback", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const ui = localSingleton("ui", { lastAction: "none" });
    const view = defineView({
      name: "batchEdgeView",
      tables: { todos, ui },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .select(({ todos: td }) => ({ id: td.id, title: td.title, done: td.done }))
          .orderBy(({ todos: td }) => td.id),
    });

    const harness = createMemoryHarness({
      views: [view],
      tables: [todos],
      localTables: [ui],
      initialData: {
        todos: [{ id: "t0", projectId: "p1", assigneeId: "u1", title: "Base", priority: 1, done: false }],
      },
      server: {
        authorize: ({ key }) => key !== "forbidden",
      },
    });

    const mounted = harness.client.mount(view);
    await harness.flush();

    // 1. Mixed local + server batch with intra-batch insert -> patch on same key "t1"
    await harness.client.tx.batch((tx) => {
      tx.upsert(ui, { id: "singleton", lastAction: "batched" });
      tx.insert(todos, {
        id: "t1",
        projectId: "p1",
        assigneeId: "u1",
        title: "Draft",
        priority: 1,
        done: false,
      });
      tx.patch(todos, "t1", { title: "Final", done: true });
    });
    await harness.flush();

    expect(harness.client.singleton(ui).get().lastAction).toBe("batched");
    expect(mounted.rows.keys()).toEqual(["t0", "t1"]);
    const t1 = mounted.rows.get("t1")!;
    expect(AsyncResult.isSuccess(t1) && t1.value.title === "Final" && t1.value.done === true).toBe(true);

    // 2. Atomic batch rollback when second op fails authorization (t0 update MUST roll back too!)
    const badBatch = harness.client.tx.batch((tx) => {
      tx.patch(todos, "t0", { title: "Should rollback" });
      tx.insert(todos, {
        id: "forbidden",
        projectId: "p1",
        assigneeId: "u1",
        title: "Blocked",
        priority: 1,
        done: false,
      });
    });
    await expect(badBatch.settled).rejects.toSatisfy((err: unknown) => isIvmAuthError(err));
    await harness.flush();

    expect(mounted.rows.keys()).toEqual(["t0", "t1"]);
    const t0 = mounted.rows.get("t0")!;
    expect(AsyncResult.isFailure(t0)).toBe(true);
    expect(harness.server.inspect().tables.todos).toBe(2);

    mounted.dispose();
    await harness.dispose();
  });

  it("maintains consistency across multiple mounted views over the same server table and expires unmatched preloads", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const route = localSingleton("route", { projectId: "p1" });

    const allView = defineView({
      name: "allTodos",
      tables: { todos },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .select(({ todos: td }) => ({ id: td.id, title: td.title, done: td.done }))
          .orderBy(({ todos: td }) => td.id),
    });

    const projectView = defineView({
      name: "projectTodos",
      tables: { todos, route },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .innerJoin({ route: t.route }, ({ todos: td, route: r }) => eq(td.projectId, r.projectId))
          .select(({ todos: td }) => ({ id: td.id, title: td.title, done: td.done }))
          .orderBy(({ todos: td }) => td.id),
    });

    const harness = createMemoryHarness({
      views: [allView, projectView],
      tables: [todos],
      localTables: [route],
      initialData: {
        todos: [
          { id: "t1", projectId: "p1", assigneeId: "u1", title: "P1 task", priority: 1, done: false },
          { id: "t2", projectId: "p2", assigneeId: "u1", title: "P2 task", priority: 2, done: false },
        ],
      },
    });

    // Preload for p2 with short TTL, then mount while route is p1 -> MUST NOT adopt p2 preload!
    harness.client.preload(projectView, { projectId: ["p2"] }, { ttlMs: 35 });
    const mAll = harness.client.mount(allView);
    const mProj = harness.client.mount(projectView);
    await harness.flush();

    expect(mAll.rows.keys()).toEqual(["t1", "t2"]);
    expect(mProj.rows.keys()).toEqual(["t1"]);

    // Wait for unused preload to expire cleanly
    await new Promise((r) => setTimeout(r, 60));
    expect(harness.client.inspect().preloadCount).toBe(0);
    expect(harness.client.activeCuts()).toBe(2);

    // Mutating through client.tx updates BOTH mounted views consistently
    await harness.client.tx.patch(todos, "t1", { title: "Updated everywhere" });
    await harness.flush();

    const a1 = mAll.rows.get("t1")!;
    const p1 = mProj.rows.get("t1")!;
    expect(AsyncResult.isSuccess(a1) && a1.value.title).toBe("Updated everywhere");
    expect(AsyncResult.isSuccess(p1) && p1.value.title).toBe("Updated everywhere");

    // Optimistic delete then re-insert of same key "t1"
    await harness.client.tx.delete(todos, "t1");
    await harness.flush();
    expect(mProj.rows.keys()).toEqual([]);

    await harness.client.tx.insert(todos, {
      id: "t1",
      projectId: "p1",
      assigneeId: "u1",
      title: "Reborn",
      priority: 5,
      done: false,
    });
    await harness.flush();
    expect(mProj.rows.keys()).toEqual(["t1"]);
    const reborn = mProj.rows.get("t1")!;
    expect(AsyncResult.isSuccess(reborn) && reborn.value.title).toBe("Reborn");

    mAll.dispose();
    mProj.dispose();
    await harness.dispose();
  });

  it("validates malformed hydration snapshots, prevents surface cut leaks on missing services, and supports custom PKs in surface.dehydrate", async () => {
    interface Article {
      slug: string;
      title: string;
    }
    const articles = table<Article>("articles", { key: "slug" });
    const view = defineView({
      name: "articlesView",
      tables: { articles },
      query: (q, t) =>
        q
          .from({ articles: t.articles })
          .select(({ articles: a }) => ({ slug: a.slug, title: a.title }))
          .orderBy(({ articles: a }) => a.slug),
    });

    const harness = createMemoryHarness({
      views: [view],
      tables: [articles],
      initialData: {
        articles: [
          { slug: "alpha", title: "Alpha" },
          { slug: "beta", title: "Beta" },
        ],
      },
    });

    // Malformed snapshots throw IvmHydrationError
    expect(() => hydrateClient(harness.client, null as any)).toThrow(IvmHydrationError);
    expect(() => hydrateClient(harness.client, { watermark: "-1", tables: {} })).toThrow(IvmHydrationError);
    expect(() => hydrateClient(harness.client, { watermark: "1", tables: { articles: "bad" as any } })).toThrow(
      IvmHydrationError,
    );
    expect(() => hydrateClient(harness.client, { watermark: "1", tables: { articles: [42 as any] } })).toThrow(
      IvmHydrationError,
    );
    // Unknown tables are ignored safely
    expect(() =>
      hydrateClient(harness.client, {
        watermark: "1",
        tables: { articles: [{ slug: "alpha", title: "Alpha" }], unknownTbl: [{ id: "x" }] },
      }),
    ).not.toThrow();

    // Surface with a required service MUST NOT leak mounted cuts when service is missing!
    const AnalyticsSvc = service<{ track(ev: string): void }>("Analytics");
    const ThemeSvc = service<string>("Theme", "dark");

    const PageSurface = defineSurface(
      {
        views: { articles: view },
        services: { analytics: AnalyticsSvc, theme: ThemeSvc },
      },
      (req) => req.services.theme,
    );

    expect(() => PageSurface.resolve(harness.client, {} as any)).toThrow(/Missing required service "analytics"/);
    expect(harness.client.activeCuts()).toBe(0);

    // Providing required service resolves with ThemeSvc defaultValue
    const resolved = PageSurface.resolve(harness.client, {
      services: { analytics: { track() {} }, theme: undefined as any },
    });
    expect(resolved.req.services.theme).toBe("dark");
    expect(harness.client.activeCuts()).toBe(1);
    resolved.dispose();
    expect(harness.client.activeCuts()).toBe(0);

    // surface.dehydrate preserves all custom-PK rows (slug, not id)
    const snap = PageSurface.dehydrate(harness.server);
    expect(snap.tables.articles?.map((r) => r.slug).sort()).toEqual(["alpha", "beta"]);

    await harness.dispose();
  });

  it("replays in-flight mutations idempotently on offline reconnect without duplicate conflict errors", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const view = defineView({
      name: "offlineReplayView",
      tables: { todos },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .select(({ todos: td }) => ({ id: td.id, title: td.title }))
          .orderBy(({ todos: td }) => td.id),
    });

    // Drop the VERY FIRST @ack frame from server -> client to simulate disconnect right after server commit!
    let dropNextAck = true;
    const serverListeners = new Set<(msg: ClientMessage) => void>();
    const clientListeners = new Set<(msg: ServerMessage) => void>();
    const serverTransport: Transport = {
      send(msg) {
        const m = msg as ServerMessage;
        if (dropNextAck && m.type === "frame" && m.frame.cutId === "@ack") {
          dropNextAck = false;
          return; // Drop @ack in transit!
        }
        queueMicrotask(() => {
          for (const l of [...clientListeners]) l(m);
        });
      },
      onMessage(l) {
        serverListeners.add(l);
        return () => serverListeners.delete(l);
      },
    };
    const baseClientTransport: Transport = {
      send(msg) {
        queueMicrotask(() => {
          for (const l of [...serverListeners]) l(msg as ClientMessage);
        });
      },
      onMessage(l) {
        clientListeners.add(l);
        return () => clientListeners.delete(l);
      },
    };

    const server = createServer({ transport: serverTransport, views: [view], tables: [todos] });
    const offline = createOfflineTransport(baseClientTransport, { initialOnline: true });
    const client = createClient({ transport: offline, views: [view] });
    const mounted = client.mount(view);
    await new Promise((r) => setTimeout(r, 20));

    // Send insert -> server commits it, but @ack is dropped in transit!
    const tx = client.tx.insert(todos, {
      id: "t-idemp",
      projectId: "p1",
      assigneeId: "u1",
      title: "Once",
      priority: 1,
      done: false,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(server.inspect().tables.todos).toBe(1);

    // Connection drops -> offline transport re-enqueues unacked in-flight mutation -> reconnects & replays!
    offline.setOnline(false);
    expect(offline.queuedCount()).toBe(1);
    offline.setOnline(true);

    // Server replays cached @ack idempotently instead of throwing IvmConflictError!
    await expect(tx.settled).resolves.toBeUndefined();
    expect(offline.queuedCount()).toBe(0);
    expect(mounted.rows.keys()).toEqual(["t-idemp"]);

    mounted.dispose();
    client.dispose();
    offline.close();
    server.close();
  });

  it("supports concurrent multi-client Effect RPC mutations, tx.batch rollback, and fragment edge cases", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const comments = table<Comment>("comments", { key: "id" });
    const users = table<User>("users", { key: "id" });

    // Fragment edge cases: where, direction: "desc", limit, custom tableKey, merge mismatch throw
    const CommentFrag = fragment(comments, { id: true, body: true });
    const UserFrag = fragment(users, { id: true, name: true });
    expect(() => CommentFrag.merge(UserFrag as any)).toThrow(/different tables/i);

    const TodoFrag = fragment(todos, {
      id: true,
      title: true,
      topComments: includeFragment(CommentFrag, {
        on: (td, c) => eq(c.todoId, td.id),
        orderBy: (c) => c.id,
        direction: "desc",
        limit: 1,
        tableKey: "commentRows",
      }),
    });

    const view = defineView({
      name: "rpcFragView",
      tables: { todos, commentRows: comments },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .select(({ todos: td }) => TodoFrag.select(q, td, t))
          .orderBy(({ todos: td }) => td.id),
    });

    const bridge = createRpcServerBridge();
    const server = createServer({
      transport: bridge.serverTransport,
      views: [view],
      tables: [todos, comments],
      initialData: {
        todos: [{ id: "t1", projectId: "p1", assigneeId: "u1", title: "One", priority: 1, done: false }],
        comments: [
          { id: "c1", todoId: "t1", body: "First" },
          { id: "c2", todoId: "t1", body: "Latest" },
        ],
      },
      authorize: ({ key }) => key !== "deny",
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const rpcClientA = yield* RpcTest.makeClient(IvmRpcGroup);
          const rpcClientB = yield* RpcTest.makeClient(IvmRpcGroup);
          const transportA = createTransportFromRpcClient(rpcClientA);
          const transportB = createTransportFromRpcClient(rpcClientB);
          const clientA = createClient({ transport: transportA, views: [view] });
          const clientB = createClient({ transport: transportB, views: [view] });

          const mountA = clientA.mount(view);
          const mountB = clientB.mount(view);
          yield* Effect.promise(async () => {
            const deadline = Date.now() + 1500;
            while (Date.now() < deadline) {
              if (mountA.rows.get("t1") && mountB.rows.get("t1")) break;
              await new Promise((r) => setTimeout(r, 15));
            }
          });

          // Fragment include with direction: "desc" + limit: 1 returns ONLY "c2" ("Latest")
          const rowA = mountA.rows.get("t1")!;
          expect(AsyncResult.isSuccess(rowA)).toBe(true);
          if (AsyncResult.isSuccess(rowA)) {
            expect(rowA.value.topComments.keys()).toEqual(["c2"]);
          }

          // Concurrent mutations with SAME clientSeq (1) from 2 RPC clients over 1 shared bridge!
          const txA = clientA.tx.patch(todos, "t1", { title: "From A" });
          const txB = clientB.tx.batch((tx) => {
            tx.insert(todos, {
              id: "deny",
              projectId: "p1",
              assigneeId: "u1",
              title: "Blocked",
              priority: 1,
              done: false,
            });
          });

          yield* Effect.promise(async () => {
            await expect(txA.settled).resolves.toBeUndefined();
            await expect(txB.settled).rejects.toSatisfy((err: unknown) => isIvmAuthError(err));
            const deadline = Date.now() + 1500;
            while (Date.now() < deadline) {
              const e = mountB.rows.get("t1");
              if (e && AsyncResult.isSuccess(e) && e.value.title === "From A") break;
              await new Promise((r) => setTimeout(r, 15));
            }
          });

          const updatedB = mountB.rows.get("t1")!;
          expect(AsyncResult.isSuccess(updatedB) && updatedB.value.title).toBe("From A");

          mountA.dispose();
          mountB.dispose();
          clientA.dispose();
          clientB.dispose();
          yield* Effect.promise(() => Promise.all([transportA.close(), transportB.close()]));
        }),
      ).pipe(Effect.provide(bridge.handlersLayer)),
    );

    server.close();
    bridge.dispose();
  });

  it("supports structured field-level validation issues on client + server and persistLocalTable storage sync", async () => {
    const todos = table<Todo>("todos", {
      key: "id",
      validate: (row) => {
        const issues = [];
        if (row.title.trim().length < 3) {
          issues.push({ path: "title", message: "Title must be at least 3 characters" });
        }
        if (row.priority < 1) {
          issues.push({ path: "priority", message: "Priority must be >= 1" });
        }
        return issues;
      },
    });
    const theme = localSingleton("theme", { mode: "dark" as "dark" | "light" });
    const view = defineView({
      name: "valTodos",
      tables: { todos, theme },
      query: (q, t) => q.from({ todos: t.todos }).select(({ todos: td }) => ({ id: td.id, title: td.title })),
    });

    // 1. Client pre-validation returns structured fieldErrors
    const badRow: Todo = { id: "t1", projectId: "p1", assigneeId: "u1", title: "hi", priority: 0, done: false };
    const pre = validateTableRow(todos, badRow);
    expect(pre.ok).toBe(false);
    if (!pre.ok) {
      expect(pre.fieldErrors.title).toContain("at least 3");
      expect(pre.fieldErrors.priority).toContain(">= 1");
    }

    // 2. Server validation returns IvmValidationError with structured issues over the wire
    const harness = createMemoryHarness({ views: [view], tables: [todos], localTables: [theme] });
    const tx = harness.client.tx.insert(todos, badRow);
    let caught: any;
    try {
      await tx.settled;
    } catch (err) {
      caught = err;
    }
    expect(caught?._tag).toBe("IvmValidationError");
    expect(caught?.issues?.length).toBe(2);
    expect(caught?.issues?.[0]?.path).toBe("title");

    // 3. persistLocalTable persists and restores localSingleton across client restarts
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    };
    const p1 = persistLocalTable(harness.client, theme, { storage, key: "test:theme" });
    harness.client.singleton(theme).set({ mode: "light" });
    expect(store.get("test:theme")).toContain("light");
    p1.close();

    // Fresh client hydrates "light" synchronously from storage!
    const harness2 = createMemoryHarness({ views: [view], tables: [todos], localTables: [theme] });
    const p2 = persistLocalTable(harness2.client, theme, { storage, key: "test:theme" });
    expect(harness2.client.singleton(theme).get().mode).toBe("light");
    p2.close();

    await harness.dispose();
    await harness2.dispose();
  });

  it("never routes client.tx mutations or rejection states to an unadopted preload instead of an active mount", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const route = localSingleton("route", { projectId: "p1" });

    const listView = defineView({
      name: "listTodos",
      tables: { todos, route },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .innerJoin({ route: t.route }, ({ todos: td, route: r }) => eq(td.projectId, r.projectId))
          .select(({ todos: td }) => ({ id: td.id, title: td.title }))
          .orderBy(({ todos: td }) => td.id),
    });

    const detailView = defineView({
      name: "detailTodo",
      tables: { todos },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .select(({ todos: td }) => ({ id: td.id, title: td.title })),
    });

    const harness = createMemoryHarness({
      views: [listView, detailView],
      tables: [todos],
      localTables: [route],
      initialData: {
        todos: [{ id: "t1", projectId: "p1", assigneeId: "u1", title: "Keep me", priority: 1, done: false }],
      },
      server: {
        authorize: ({ op }) => op !== "delete",
      },
    });

    // Preload detailView FIRST (unadopted!), THEN mount active listView
    const cancelPreload = harness.client.preload(detailView, {}, { ttlMs: 10_000 });
    const mounted = harness.client.mount(listView);
    await harness.flush();

    // Attempt denied delete -> rejection MUST land on active `mounted` listView, NOT hidden preload!
    const delTx = harness.client.tx.delete(todos, "t1");
    await expect(delTx.settled).rejects.toSatisfy((err: unknown) => isIvmAuthError(err));
    await harness.flush();

    const entry = mounted.rows.get("t1")!;
    expect(AsyncResult.isFailure(entry)).toBe(true);

    cancelPreload();
    mounted.dispose();
    await harness.dispose();
  });

  it("validates raw Effect Schema directly (and via Schema.toStandardSchemaV1) across client validateTableRow and server wire IvmValidationError.issues", async () => {
    const EffectTodoSchema = Schema.Struct({
      id: Schema.String,
      projectId: Schema.String,
      assigneeId: Schema.String,
      title: Schema.String.pipe(
        Schema.check(
          Schema.makeFilter((s: string) =>
            s.trim().length >= 3 || "Title must be at least 3 characters",
          ),
        ),
      ),
      priority: Schema.Number.pipe(
        Schema.check(Schema.isGreaterThanOrEqualTo(1, { message: "Priority must be >= 1" })),
      ),
      done: Schema.Boolean,
    });

    // Pass raw Effect Schema directly (auto-adapted via Schema.toStandardSchemaV1!)
    const todos = table<Todo>("todos", {
      key: "id",
      schema: EffectTodoSchema,
    });

    const view = defineView({
      name: "effectSchemaTodos",
      tables: { todos },
      query: (q, t) =>
        q.from({ todos: t.todos }).select(({ todos: td }) => ({ id: td.id, title: td.title })),
    });

    const bad: Todo = {
      id: "t1",
      projectId: "p1",
      assigneeId: "u1",
      title: "  ",
      priority: 0,
      done: false,
    };

    // 1. Client pre-validation extracts ALL Effect Schema field errors
    const pre = validateTableRow(todos, bad);
    expect(pre.ok).toBe(false);
    if (!pre.ok) {
      expect(pre.fieldErrors.title).toContain("at least 3");
      expect(pre.fieldErrors.priority).toContain(">= 1");
    }

    // 2. Server wire validation round-trips Effect Schema issues in IvmValidationError.issues
    const harness = createMemoryHarness({ views: [view], tables: [todos] });
    const mounted = harness.client.mount(view);
    await harness.flush();

    let caught: any;
    try {
      await harness.client.tx.insert(todos, bad).settled;
    } catch (err) {
      caught = err;
    }
    expect(caught?._tag).toBe("IvmValidationError");
    expect(caught?.issues?.some((i: any) => i.path === "title")).toBe(true);
    expect(caught?.issues?.some((i: any) => i.path === "priority")).toBe(true);

    // 3. Valid row commits cleanly and invalid patch rejects & rolls back with Effect Schema issues
    const good: Todo = { ...bad, title: "Valid Effect row", priority: 2 };
    await harness.client.tx.insert(todos, good).settled;
    await harness.flush();
    expect(mounted.rows.keys()).toEqual(["t1"]);

    let patchErr: any;
    try {
      await harness.client.tx.patch(todos, "t1", { title: "no" }).settled;
    } catch (err) {
      patchErr = err;
    }
    expect(patchErr?._tag).toBe("IvmValidationError");
    expect(patchErr?.issues?.[0]?.path).toBe("title");

    mounted.dispose();
    await harness.dispose();
  });

  it("synchronizes path routes + typed query params (including Effect Schema codecs) bidirectionally with localSingleton tables and live server cuts", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const route = localSingleton("route", {
      page: "overview" as "overview" | "project",
      projectId: "p1",
    });
    const filters = localSingleton("filters", {
      status: "all" as "all" | "open" | "done",
      minPriority: 1,
      search: "",
      tags: [] as readonly string[],
    });

    const routeUrl = defineUrlState(route, {
      routes: [
        { pattern: "/projects/:projectId", fixed: { page: "project" as const } },
        { pattern: "/", fixed: { page: "overview" as const, projectId: "p1" } },
      ],
      history: "push",
    });

    const filtersUrl = defineUrlState(filters, {
      query: {
        status: urlParam.enum(["all", "open", "done"] as const, "all"),
        minPriority: urlParam.schema(Schema.FiniteFromString, 1, { key: "min" }),
        search: urlParam.string("", { key: "q" }),
        tags: urlParam.array(urlParam.string(), [], { key: "tag" }),
      },
      history: "replace",
      fieldHistory: { status: "push" },
    });

    const view = defineView({
      name: "urlDrivenTodos",
      tables: { todos, route },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .innerJoin({ route: t.route }, ({ todos: td, route: r }) => eq(td.projectId, r.projectId))
          .select(({ todos: td }) => ({ id: td.id, title: td.title }))
          .orderBy(({ todos: td }) => td.id),
    });

    // 1. SSR / isomorphic parse handles encoded params & falls back safely on invalid/tampered values
    expect(routeUrl.parse("/projects/p2")).toEqual({ page: "project", projectId: "p2" });
    expect(filtersUrl.parse("/projects/p2?status=bogus&min=notanumber&q=hi&tag=a&tag=b")).toEqual({
      status: "all",
      minPriority: 1,
      search: "hi",
      tags: ["a", "b"],
    });

    const harness = createMemoryHarness({
      views: [view],
      tables: [todos],
      localTables: [route, filters],
      initialData: {
        todos: [
          { id: "t1", projectId: "p1", assigneeId: "u1", title: "P1 item", priority: 1, done: false },
          { id: "t2", projectId: "p2", assigneeId: "u1", title: "P2 item", priority: 5, done: false },
        ],
      },
    });

    // 2. Startup hydration from deep-linked URL (`/projects/p2?status=open&min=3&q=hello`)
    const adapter = createMemoryUrlAdapter("/projects/p2?status=open&min=3&q=hello");
    const routeSync = syncUrlTable(harness.client, routeUrl, { adapter });
    const filterSync = syncUrlTable(harness.client, filtersUrl, { adapter });

    expect(harness.client.singleton(route).get()).toEqual({ page: "project", projectId: "p2" });
    expect(harness.client.singleton(filters).get()).toEqual({
      status: "open",
      minPriority: 3,
      search: "hello",
      tags: [],
    });

    // Mounting the view immediately subscribes to `p2` from the URL!
    const mounted = harness.client.mount(view);
    await harness.flush();
    expect(mounted.rows.keys()).toEqual(["t2"]);

    // 3. Updating search uses `replace` (preserves pathname & other params!), default elision cleans URL
    harness.client.singleton(filters).set({ search: "" });
    expect(adapter.getUrl()).toBe("/projects/p2?status=open&min=3");
    expect(adapter.history.length).toBe(1);

    // 4. Updating `status` (fieldHistory: "push") + `route` (history: "push") creates history entries
    harness.client.singleton(filters).set({ status: "done" });
    expect(adapter.getUrl()).toBe("/projects/p2?status=done&min=3");
    expect(adapter.history.length).toBe(2);

    routeSync.navigate({ page: "project", projectId: "p1" });
    await harness.flush();
    expect(adapter.getUrl()).toBe("/projects/p1?status=done&min=3");
    expect(mounted.rows.keys()).toEqual(["t1"]);
    expect(adapter.history.length).toBe(3);

    // 5. Browser Back (`adapter.back()`) automatically updates BOTH localSingleton AND live server cut!
    adapter.back();
    await harness.flush();
    expect(harness.client.singleton(route).get().projectId).toBe("p2");
    expect(mounted.rows.keys()).toEqual(["t2"]);

    adapter.back();
    expect(harness.client.singleton(filters).get().status).toBe("open");

    // Clean default elision removes all query params when back to defaults
    harness.client.singleton(filters).set({ status: "all", minPriority: 1, search: "", tags: [] });
    expect(adapter.getUrl()).toBe("/projects/p2");

    routeSync.dispose();
    filterSync.dispose();
    mounted.dispose();
    await harness.dispose();
  });

  it("ignores out-of-order setLimit messages with stale requestId and resets requestId tracking on paramEpoch advance", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const route = localSingleton("route", { projectId: "p1" });
    const view = defineView({
      name: "orderedSetLimitView",
      tables: { todos, route },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .innerJoin({ route: t.route }, ({ todos: td, route: r }) => eq(td.projectId, r.projectId))
          .select(({ todos: td }) => ({ id: td.id, title: td.title }))
          .orderBy(({ todos: td }) => td.id)
          .limit(25),
    });

    const rows: Todo[] = [];
    for (let i = 1; i <= 150; i++) {
      rows.push({
        id: `t${String(i).padStart(3, "0")}`,
        projectId: "p1",
        assigneeId: "u1",
        title: `Task ${i}`,
        priority: i,
        done: false,
      });
    }
    for (let i = 1; i <= 40; i++) {
      rows.push({
        id: `p2-${String(i).padStart(3, "0")}`,
        projectId: "p2",
        assigneeId: "u1",
        title: `P2 Task ${i}`,
        priority: i,
        done: false,
      });
    }

    const mem = createInMemoryTransport();
    const receivedFrames: DeltaFrame[] = [];
    mem.client.onMessage((msg: ServerMessage) => {
      if (msg.type === "frame") receivedFrames.push(msg.frame);
    });

    const server = createServer({
      transport: mem.server,
      views: [view],
      tables: [todos],
      initialData: { todos: rows },
    });

    mem.client.send({
      type: "subscribe",
      cutId: "c1",
      view: view.name,
      params: { "route.projectId": ["p1"] },
      paramEpoch: 0,
    });
    await mem.idle();
    expect(server.inspect().activeCuts[0]!.rootRows).toBe(25);

    // Reversed setLimit messages: requestId 2 (limit 125) arrives BEFORE requestId 1 (limit 50)
    mem.client.send({
      type: "setLimit",
      cutId: "c1",
      limit: 125,
      paramEpoch: 0,
      requestId: 2,
    });
    mem.client.send({
      type: "setLimit",
      cutId: "c1",
      limit: 50,
      paramEpoch: 0,
      requestId: 1,
    });
    await mem.idle();

    expect(server.inspect().activeCuts[0]!.rootRows).toBe(125);
    const readyLimits = receivedFrames
      .map((f) => f.windowReady)
      .filter((w): w is NonNullable<typeof w> => Boolean(w));
    expect(readyLimits.map((w) => [w.requestId, w.appliedLimit])).toEqual([[2, 125]]);

    // Advancing paramEpoch resets lastWindowReqId so requestId 1 works in epoch 1
    mem.client.send({
      type: "updateParams",
      cutId: "c1",
      params: { "route.projectId": ["p2"] },
      paramEpoch: 1,
      limit: 25,
    });
    mem.client.send({
      type: "setLimit",
      cutId: "c1",
      limit: 35,
      paramEpoch: 1,
      requestId: 1,
    });
    await mem.idle();

    expect(server.inspect().activeCuts[0]!.rootRows).toBe(35);
    server.close();
  });

  it("atomically resets limitOverride on updateParams when limit is supplied", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const route = localSingleton("route", { projectId: "p1" });
    const view = defineView({
      name: "atomicLimitUpdateParams",
      tables: { todos, route },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .innerJoin({ route: t.route }, ({ todos: td, route: r }) => eq(td.projectId, r.projectId))
          .select(({ todos: td }) => ({ id: td.id, title: td.title }))
          .orderBy(({ todos: td }) => td.id)
          .limit(25),
    });

    const rows: Todo[] = [];
    for (const projectId of ["p1", "p2"]) {
      for (let i = 1; i <= 60; i++) {
        rows.push({
          id: `${projectId}-${String(i).padStart(3, "0")}`,
          projectId,
          assigneeId: "u1",
          title: `${projectId} item ${i}`,
          priority: i,
          done: false,
        });
      }
    }

    const mem = createInMemoryTransport();
    const frames: DeltaFrame[] = [];
    mem.client.onMessage((msg: ServerMessage) => {
      if (msg.type === "frame") frames.push(msg.frame);
    });

    const server = createServer({
      transport: mem.server,
      views: [view],
      tables: [todos],
      initialData: { todos: rows },
    });

    mem.client.send({
      type: "subscribe",
      cutId: "c1",
      view: view.name,
      params: { "route.projectId": ["p1"] },
      paramEpoch: 0,
    });
    await mem.idle();
    expect(server.inspect().activeCuts[0]!.rootRows).toBe(25);

    mem.client.send({ type: "setLimit", cutId: "c1", limit: 50, paramEpoch: 0 });
    await mem.idle();
    expect(server.inspect().activeCuts[0]!.rootRows).toBe(50);

    const buildsBefore = server.stats().arrangementBuilds;
    mem.client.send({
      type: "updateParams",
      cutId: "c1",
      params: { "route.projectId": ["p2"] },
      paramEpoch: 1,
      limit: 25,
    });
    await mem.idle();

    expect(server.inspect().activeCuts[0]!.rootRows).toBe(25);
    expect(server.stats().arrangementBuilds).toBe(buildsBefore + 1);
    const lastFrame = frames[frames.length - 1]!;
    expect(lastFrame.paramEpoch).toBe(1);
    expect(lastFrame.hasMore).toBe(true);
    const addedKeys = lastFrame.deltas.filter((d) => d.weight === 1).map((d) => d.path[0]);
    expect(addedKeys.length).toBe(25);
    expect(addedKeys.every((k) => k?.startsWith("p2-"))).toBe(true);

    server.close();
  });

  it("emits zero-delta metadata frames when unseen lookahead boundary row #26 is deleted or reinserted", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const view = defineView({
      name: "boundaryHasMoreView",
      tables: { todos },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .select(({ todos: td }) => ({ id: td.id, title: td.title }))
          .orderBy(({ todos: td }) => td.id)
          .limit(25),
    });

    const rows: Todo[] = [];
    for (let i = 1; i <= 26; i++) {
      rows.push({
        id: `t${String(i).padStart(2, "0")}`,
        projectId: "p1",
        assigneeId: "u1",
        title: `Row ${i}`,
        priority: i,
        done: false,
      });
    }

    const mem = createInMemoryTransport();
    const frames: DeltaFrame[] = [];
    const spyingClientTransport: Transport = {
      send: (m) => mem.client.send(m),
      onMessage: (listener) =>
        mem.client.onMessage((m: ServerMessage) => {
          if (m.type === "frame") frames.push(m.frame);
          listener(m);
        }),
    };

    const server = createServer({
      transport: mem.server,
      views: [view],
      tables: [todos],
      initialData: { todos: rows },
    });
    const client = createClient({ transport: spyingClientTransport, views: [view] });
    const mounted = client.mount(view);
    await mem.idle();

    expect(mounted.rows.keys().length).toBe(25);
    expect(mounted.hasMore()).toBe(true);

    // Delete unseen boundary row #26 -> zero-delta metadata frame flips hasMore to false
    const frameCountBeforeDelete = frames.length;
    server.delete(todos, "t26");
    await mem.idle();

    expect(frames.length).toBe(frameCountBeforeDelete + 1);
    expect(frames[frames.length - 1]!.deltas).toEqual([]);
    expect(frames[frames.length - 1]!.hasMore).toBe(false);
    expect(mounted.hasMore()).toBe(false);

    // Re-insert unseen boundary row #26 -> zero-delta metadata frame flips hasMore back to true
    const frameCountBeforeInsert = frames.length;
    server.insert(todos, {
      id: "t26",
      projectId: "p1",
      assigneeId: "u1",
      title: "Row 26 back",
      priority: 26,
      done: false,
    });
    await mem.idle();

    expect(frames.length).toBe(frameCountBeforeInsert + 1);
    expect(frames[frames.length - 1]!.deltas).toEqual([]);
    expect(frames[frames.length - 1]!.hasMore).toBe(true);
    expect(mounted.hasMore()).toBe(true);

    mounted.dispose();
    client.dispose();
    server.close();
  });

  it("does not invent confirmedLimit when parking an unsettled cut and updates parked hasMore on live metadata frames", () => {
    const todos = table<Todo>("todos", { key: "id" });
    const view = defineView({
      name: "parkedMetaView",
      tables: { todos },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .select(({ todos: td }) => ({ id: td.id, title: td.title }))
          .orderBy(({ todos: td }) => td.id)
          .limit(25),
    });

    const scheduler = new PreloadScheduler({
      isOnline: () => true,
      createWarmRuntime: () => {
        throw new Error("unused");
      },
      hasForegroundLease: () => false,
      canonicalKey: (v, p) => `${v}:${JSON.stringify(p)}`,
    });

    const makeMockRuntime = (cutId: string, rows: number): SchedulerCutRuntime => ({
      cutId,
      view,
      remote: true,
      params: () => ({}),
      getParamEpoch: () => 0,
      confirmedRowCount: () => rows,
      windowLimit: () => 25,
      requestWindowLimit() {},
      sendPriority() {},
      dispose() {},
    });

    // P1-9: Parking an unsettled cut (explicit confirmedMeta with confirmedLimit: undefined)
    // must NOT invent confirmedLimit: 25 from runtime.windowLimit()!
    const unsettledRt = makeMockRuntime("cut-unsettled", 0);
    scheduler.parkRuntime(unsettledRt, 30_000, undefined, {
      confirmedLimit: undefined,
      requestedLimit: 25,
      hasMore: undefined,
      exhausted: false,
    });
    const adoptedUnsettled = scheduler.adoptForMount(view, {});
    expect(adoptedUnsettled.kind).toBe("adopted-runtime");
    if (adoptedUnsettled.kind === "adopted-runtime") {
      expect(adoptedUnsettled.confirmedLimit).toBeUndefined();
      expect(adoptedUnsettled.requestedLimit).toBe(25);
    }

    // Legacy caller omitting confirmedMeta still falls back to runtime.windowLimit()
    const legacyRt = makeMockRuntime("cut-legacy", 25);
    scheduler.parkRuntime(legacyRt, 30_000);
    const adoptedLegacy = scheduler.adoptForMount(view, {});
    expect(adoptedLegacy.kind).toBe("adopted-runtime");
    if (adoptedLegacy.kind === "adopted-runtime") {
      expect(adoptedLegacy.confirmedLimit).toBe(25);
    }

    // P1-10: Live metadata frame with hasMore: true (no windowReady) clears exhausted on parked cut
    const parkedRt = makeMockRuntime("cut-parked", 25);
    scheduler.parkRuntime(parkedRt, 30_000, undefined, {
      confirmedLimit: 25,
      requestedLimit: 25,
      hasMore: false,
      exhausted: true,
    });
    scheduler.onFrameApplied("cut-parked", {
      cutId: "cut-parked",
      watermark: 10n,
      deltas: [],
      hasMore: true,
    });
    const adoptedRefreshed = scheduler.adoptForMount(view, {});
    expect(adoptedRefreshed.kind).toBe("adopted-runtime");
    if (adoptedRefreshed.kind === "adopted-runtime") {
      expect(adoptedRefreshed.hasMore).toBe(true);
      expect(adoptedRefreshed.exhausted).toBe(false);
    }

    scheduler.dispose();
  });

  it("preserves per-cut FIFO outbound frame order when a background cut is promoted to foreground", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const view = defineView({
      name: "fifoPromoteView",
      tables: { todos },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .select(({ todos: td }) => ({ id: td.id, title: td.title }))
          .orderBy(({ todos: td }) => td.id)
          .limit(50),
    });

    const rows: Todo[] = [];
    for (let i = 1; i <= 40; i++) {
      rows.push({
        id: `t${String(i).padStart(2, "0")}`,
        projectId: "p1",
        assigneeId: "u1",
        title: `Row ${i}`,
        priority: i,
        done: false,
      });
    }

    // Synchronous inbound delivery so subscribe(bg) + setPriority(fg) + setLimit(fg)
    // run before the server's outbound microtask drains backgroundOutbound!
    let serverListener!: (msg: ClientMessage) => void;
    const deliveredFrames: DeltaFrame[] = [];
    const serverTransport: Transport = {
      send(msg) {
        const m = msg as ServerMessage;
        if (m.type === "frame") deliveredFrames.push(m.frame);
      },
      onMessage(l) {
        serverListener = l;
        return () => {};
      },
    };

    const server = createServer({
      transport: serverTransport,
      views: [view],
      tables: [todos],
      initialData: { todos: rows },
    });

    serverListener({
      type: "subscribe",
      cutId: "c1",
      view: view.name,
      params: {},
      priority: "background",
      window: { requestId: 1, limit: 10 },
    });
    serverListener({
      type: "setPriority",
      cutId: "c1",
      priority: "user-visible",
    });
    serverListener({
      type: "setLimit",
      cutId: "c1",
      limit: 25,
      requestId: 2,
      priority: "user-visible",
    });

    await new Promise((r) => setTimeout(r, 10));

    const seq = deliveredFrames
      .filter((f) => f.cutId === "c1")
      .map((f) => f.windowReady?.requestId);
    expect(seq).toEqual([1, 2]);

    server.close();
  });
});
