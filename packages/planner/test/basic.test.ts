import { describe, expect, it } from "vitest";
import {
  AsyncResult,
  Cause,
  IvmAuthError,
  IvmHydrationError,
  IvmValidationError,
  Option,
  isIvmAuthError,
} from "@doeixd/uivm-core";
import {
  createClient,
  createInMemoryTransport,
  createLocalCollection,
  createMemoryHarness,
  createServer,
  createSseTransportHandler,
  createTransportFromSocket,
  defaultSocketCodec,
  dehydrateClient,
  dehydrateCut,
  defineView,
  drizzleLoadSubset,
  drizzleOrderBy,
  drizzleWhereAst,
  eq,
  fixture,
  hydrateClient,
  include,
  localTable,
  planView,
  serializeView,
  table,
  tableFromDrizzle,
} from "../src/index.js";
import type { ConfirmedSnapshot as PlannerSnapshot } from "../src/hydrate.js";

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
interface Project {
  id: string;
  name: string;
}
interface RouteRow {
  id: string;
  projectId: string;
}
interface DraftRow {
  id: string;
  title: string;
}

const todos = table<Todo>("todos", {
  key: "id",
  validate: (row) => typeof row.title === "string" && !row.title.includes("FORBIDDEN"),
});
const comments = table<Comment>("comments", { key: "id" });
const projects = table<Project>("projects", { key: "id" });
const route = localTable<RouteRow>("route", { key: "id" });
const draft = localTable<DraftRow>("draft", { key: "id" });

const todosView = defineView({
  name: "todosView",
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
            .where(({ comments: comment }) => eq(comment.todoId, todo.id))
            .select(({ comments: comment }) => ({ id: comment.id, body: comment.body })),
        ),
      }))
      .orderBy(({ todos: todo }) => todo.id),
});

const doneTitles = defineView({
  name: "doneTitles",
  tables: { todos },
  query: (q, t) =>
    q
      .from({ todos: t.todos })
      .where(({ todos: todo }) => eq(todo.done, true))
      .select(({ todos: todo }) => ({ id: todo.id, title: todo.title })),
});

const todoWithProject = defineView({
  name: "todoWithProject",
  tables: { todos, projects },
  query: (q, t) =>
    q
      .from({ todos: t.todos })
      .innerJoin({ projects: t.projects }, ({ todos: todo, projects: project }) =>
        eq(todo.projectId, project.id),
      )
      .select(({ todos: todo, projects: project }) => ({
        id: todo.id,
        title: todo.title,
        project: project.name,
      })),
});

const topTodos = defineView({
  name: "topTodos",
  tables: { todos },
  query: (q, t) =>
    q
      .from({ todos: t.todos })
      .select(({ todos: todo }) => ({ id: todo.id, title: todo.title }))
      .orderBy(({ todos: todo }) => todo.title, "desc")
      .limit(3),
});

const limitedTodos = defineView({
  name: "limitedTodos",
  tables: { todos },
  query: (q, t) =>
    q
      .from({ todos: t.todos })
      .select(({ todos: todo }) => ({ id: todo.id, title: todo.title }))
      .limit(2),
});

const byProject = defineView({
  name: "byProject",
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

const draftView = defineView({
  name: "draftView",
  tables: { todos, route, draft },
  query: (q, t) =>
    q
      .from({ todos: t.todos })
      .innerJoin({ route: t.route }, ({ todos: todo, route: r }) =>
        eq(todo.projectId, r.projectId),
      )
      .innerJoin({ draft: t.draft }, ({ todos: todo, draft: d }) => eq(todo.id, d.id))
      .select(({ todos: todo, draft: d }) => ({ id: todo.id, title: d.title })),
});

const makeTodos = (n: number, projectId = "p1"): Todo[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `t${String(i).padStart(2, "0")}`,
    projectId,
    title: `Title ${i}`,
    done: false,
  }));

describe("planner runtime (native @tanstack/db)", () => {
  it("streams root + nested include rows in one subscription and keeps child streams stable", async () => {
    const harness = createMemoryHarness({
      views: [todosView],
      tables: [todos, comments],
      initialData: {
        todos: [
          { id: "t1", projectId: "p1", title: "One", done: false },
          { id: "t2", projectId: "p2", title: "Two", done: true },
        ],
        comments: [
          { id: "c1", todoId: "t1", body: "first" },
          { id: "c2", todoId: "t1", body: "second" },
        ],
      },
    });
    const mounted = harness.client.mount(todosView);
    await harness.flush();

    expect(mounted.rows.keys()).toEqual(["t1", "t2"]);
    const t1 = mounted.rows.get("t1")!;
    expect(AsyncResult.isSuccess(t1)).toBe(true);
    if (!AsyncResult.isSuccess(t1)) return;
    expect(t1.value.title).toBe("One");
    expect(t1.value.comments.keys()).toEqual(["c1", "c2"]);
    const c1 = t1.value.comments.get("c1")!;
    expect(AsyncResult.isSuccess(c1) && c1.value.body).toBe("first");
    expect(harness.server.stats().subscribeCount).toBe(1);

    const streamBefore = t1.value.comments;
    harness.server.insert(comments, { id: "c3", todoId: "t1", body: "third" });
    await harness.flush();
    const t1After = mounted.rows.get("t1")!;
    expect(AsyncResult.isSuccess(t1After)).toBe(true);
    if (!AsyncResult.isSuccess(t1After)) return;
    expect(t1After.value.comments).toBe(streamBefore);
    expect(t1After.value.comments.keys()).toEqual(["c1", "c2", "c3"]);

    // Updating a comment updates the nested stream in place.
    harness.server.update(comments, "c3", { id: "c3", todoId: "t1", body: "THIRD" });
    await harness.flush();
    const c3 = streamBefore.get("c3")!;
    expect(AsyncResult.isSuccess(c3) && c3.value.body).toBe("THIRD");

    mounted.dispose();
    await harness.flush();
    expect(harness.server.stats().activeCuts).toBe(0);
    expect(mounted.stats()).toMatchObject({
      active: false,
      entries: 0,
      nestedStreams: 0,
      nestedEntries: 0,
      mirrorRows: 0,
      resultRows: 0,
    });
    await harness.dispose();
  });

  it("optimistic toggle waits, confirms and only updates the touched row", async () => {
    const harness = createMemoryHarness({
      views: [todosView],
      tables: [todos, comments],
      initialData: { todos: makeTodos(50), comments: [] },
    });
    const mounted = harness.client.mount(todosView);
    await harness.flush();
    expect(mounted.rows.keys().length).toBe(50);

    const deltas: string[] = [];
    mounted.rows.subscribe((batch) => {
      for (const delta of batch) {
        if (delta.weight === 1) deltas.push(String(delta.path[delta.path.length - 1]));
      }
    });

    const tx = harness.client.tx.update(todos, "t07", (row) => ({ ...row, done: true }));
    const optimistic = mounted.rows.get("t07")!;
    expect(AsyncResult.isSuccess(optimistic)).toBe(true);
    if (AsyncResult.isSuccess(optimistic)) {
      expect(optimistic.waiting).toBe(true);
      expect(optimistic.value.done).toBe(true);
    }
    expect(deltas).toEqual(["t07"]);

    await tx.when("settled");
    await harness.flush();
    const confirmed = mounted.rows.get("t07")!;
    expect(AsyncResult.isSuccess(confirmed) && confirmed.waiting).toBe(false);
    expect(AsyncResult.isSuccess(confirmed) && confirmed.value.done).toBe(true);
    expect(deltas).toEqual(["t07", "t07"]);
    expect(harness.server.stats().activeCuts).toBe(1);

    mounted.dispose();
    await harness.dispose();
  });

  it("rejects invalid rows with Failure carrying previousSuccess", async () => {
    const harness = createMemoryHarness({
      views: [todosView],
      tables: [todos, comments],
      initialData: {
        todos: [{ id: "t1", projectId: "p1", title: "Okay", done: false }],
        comments: [],
      },
    });
    const mounted = harness.client.mount(todosView);
    await harness.flush();

    const tx = harness.client.tx.update(todos, "t1", (row) => ({
      ...row,
      title: "FORBIDDEN",
    }));
    const optimistic = mounted.rows.get("t1")!;
    expect(AsyncResult.isSuccess(optimistic) && optimistic.value.title).toBe("FORBIDDEN");
    await expect(tx.when("settled")).rejects.toThrow(/Validation/);
    await harness.flush();

    const entry = mounted.rows.get("t1")!;
    expect(AsyncResult.isFailure(entry)).toBe(true);
    if (AsyncResult.isFailure(entry)) {
      expect(Option.isSome(entry.previousSuccess)).toBe(true);
      if (Option.isSome(entry.previousSuccess)) {
        const previous = entry.previousSuccess.value;
        expect(AsyncResult.isSuccess(previous) && previous.value.title).toBe("Okay");
      }
      expect(entry.waiting).toBe(false);
    }
    mounted.dispose();
    await harness.dispose();
  });

  it("insert/delete round-trips and missing deletes reject without throwing", async () => {
    const harness = createMemoryHarness({
      views: [todosView],
      tables: [todos, comments],
      initialData: {
        todos: [{ id: "t1", projectId: "p1", title: "One", done: false }],
        comments: [],
      },
    });
    const mounted = harness.client.mount(todosView);
    await harness.flush();
    expect(mounted.rows.keys()).toEqual(["t1"]);

    const ins = harness.client.tx.insert(todos, {
      id: "t2",
      projectId: "p1",
      title: "Two",
      done: false,
    });
    const optimistic = mounted.rows.get("t2")!;
    expect(AsyncResult.isSuccess(optimistic) && optimistic.waiting).toBe(true);
    await ins.when("settled");
    await harness.flush();
    const confirmed = mounted.rows.get("t2")!;
    expect(AsyncResult.isSuccess(confirmed) && confirmed.waiting).toBe(false);
    expect(mounted.rows.keys()).toEqual(["t1", "t2"]);

    const del = harness.client.tx.delete(todos, "t2");
    await del.when("settled");
    await harness.flush();
    expect(mounted.rows.keys()).toEqual(["t1"]);

    const missing = harness.client.tx.delete(todos, "t2");
    await expect(missing.when("settled")).rejects.toThrow();
    await harness.flush();
    expect(mounted.rows.keys()).toEqual(["t1"]);

    await expect(
      Promise.resolve().then(() => harness.server.delete(todos, "missing")),
    ).rejects.toThrow();
    mounted.dispose();
    await harness.dispose();
  });

  it("pushes top-K order/limit to the server root cut", async () => {
    const harness = createMemoryHarness({
      views: [topTodos],
      tables: [todos],
      initialData: { todos: makeTodos(10) },
    });
    const mounted = harness.client.mount(topTodos);
    await harness.flush();
    expect(mounted.rows.keys()).toEqual(["t09", "t08", "t07"]);
    expect(mounted.stats().mirrorRows).toBeLessThanOrEqual(3);
    mounted.dispose();
    await harness.dispose();
  });

  it("adds a default ascending key order for limit without orderBy", async () => {
    const plan = planView(limitedTodos);
    expect(plan.server.limit?.count).toBe(2);
    expect(plan.server.orderBy.length).toBe(1);
    const harness = createMemoryHarness({
      views: [limitedTodos],
      tables: [todos],
      initialData: { todos: makeTodos(5) },
    });
    const mounted = harness.client.mount(limitedTodos);
    await harness.flush();
    expect(mounted.rows.keys()).toEqual(["t00", "t01"]);
    mounted.dispose();
    await harness.dispose();
  });

  it("parameterized local-table cuts wait for the new cut frame then retract stale keys", async () => {
    const harness = createMemoryHarness({
      views: [byProject],
      tables: [todos, route],
      initialData: {
        todos: [
          { id: "a1", projectId: "p1", title: "A1", done: false },
          { id: "a2", projectId: "p1", title: "A2", done: false },
          { id: "b1", projectId: "p2", title: "B1", done: false },
        ],
      },
      localData: { route: [{ id: "r", projectId: "p1" }] },
      localTables: [route],
    });
    const mounted = harness.client.mount(byProject);
    await harness.flush();
    expect(mounted.rows.keys()).toEqual(["a1", "a2"]);

    const local = harness.client.localTable("route")!;
    local.update("r", (row) => {
      row.projectId = "p2";
    });
    expect(mounted.rows.keys()).toEqual(["a1", "a2"]);
    const waiting = mounted.rows.get("a1")!;
    expect(waiting.waiting).toBe(true);

    await harness.flush();
    expect(mounted.rows.keys()).toEqual(["b1"]);
    const b1 = mounted.rows.get("b1")!;
    expect(b1.waiting).toBe(false);

    local.delete("r");
    await harness.flush();
    expect(mounted.rows.keys()).toEqual([]);
    expect(mounted.stats().entries).toBe(0);
    expect(mounted.stats().nestedEntries).toBe(0);

    mounted.dispose();
    await harness.dispose();
  });

  it("server side joins stream projected columns through a side mirror", async () => {
    const harness = createMemoryHarness({
      views: [todoWithProject],
      tables: [todos, projects],
      initialData: {
        todos: [{ id: "t1", projectId: "p1", title: "One", done: false }],
        projects: [{ id: "p1", name: "Alpha" }],
      },
    });
    const mounted = harness.client.mount(todoWithProject);
    await harness.flush();
    const row = mounted.rows.get("t1")!;
    expect(AsyncResult.isSuccess(row) && row.value).toEqual({
      id: "t1",
      title: "One",
      project: "Alpha",
    });
    harness.server.update(projects, "p1", { id: "p1", name: "Alpha 2" });
    await harness.flush();
    const updated = mounted.rows.get("t1")!;
    expect(AsyncResult.isSuccess(updated) && updated.value.project).toBe("Alpha 2");
    mounted.dispose();
    await harness.dispose();
  });

  it("local tx commits synchronously and local joins drive the cut", async () => {
    const harness = createMemoryHarness({
      views: [draftView],
      tables: [todos, route, draft],
      initialData: {
        todos: [
          { id: "a1", projectId: "p1", title: "A1", done: false },
          { id: "b1", projectId: "p2", title: "B1", done: false },
        ],
      },
      localData: { route: [{ id: "r", projectId: "p2" }], draft: [] },
      localTables: [route, draft],
    });
    const mounted = harness.client.mount(draftView);
    await harness.flush();
    expect(mounted.rows.keys()).toEqual([]);

    harness.client.tx.insert(draft, { id: "b1", title: "Draft title" });
    await harness.flush();
    const row = mounted.rows.get("b1")!;
    expect(AsyncResult.isSuccess(row) && row.value.title).toBe("Draft title");
    const confirmed = mounted.rows.get("b1")!;
    expect(AsyncResult.isSuccess(confirmed) && confirmed.value.title).toBe("Draft title");

    mounted.dispose();
    await harness.dispose();
  });

  it("authorize gates server and client writes with IvmAuthError", async () => {
    const guarded = table<{ id: string; value: string }>("guarded", {
      key: "id",
      authorize: ({ op }) => op !== "delete",
    });
    const guardedView = defineView({
      name: "guardedView",
      tables: { guarded },
      query: (q, t) =>
        q.from({ guarded: t.guarded }).select(({ guarded: g }) => ({ id: g.id, value: g.value })),
    });
    const harness = createMemoryHarness({
      views: [guardedView],
      tables: [guarded],
      initialData: { guarded: [{ id: "g1", value: "keep" }] },
    });
    const mounted = harness.client.mount(guardedView);
    await harness.flush();

    expect(() => harness.server.delete(guarded, "g1")).toThrow(IvmAuthError);

    const tx = harness.client.tx.delete(guarded, "g1");
    await expect(tx.when("settled")).rejects.toThrow(IvmAuthError);
    await harness.flush();
    const entry = mounted.rows.get("g1")!;
    expect(AsyncResult.isFailure(entry)).toBe(true);
    if (AsyncResult.isFailure(entry)) {
      const found = Cause.findErrorOption(entry.cause);
      expect(Option.isSome(found)).toBe(true);
      if (Option.isSome(found)) {
        expect(isIvmAuthError(found.value)).toBe(true);
      }
      expect(Option.isSome(entry.previousSuccess)).toBe(true);
    }
    mounted.dispose();
    await harness.dispose();
  });

  it("dehydrates confirmed state and hydrates a fresh client synchronously", async () => {
    const transport = createInMemoryTransport();
    const server = createServer({
      transport: transport.server,
      views: [todosView],
      tables: [todos, comments],
      initialData: {
        todos: [
          { id: "t1", projectId: "p1", title: "One", done: false },
          { id: "t2", projectId: "p1", title: "Two", done: true },
        ],
        comments: [{ id: "c1", todoId: "t1", body: "first" }],
      },
    });
    const client = createClient({ transport: transport.client, views: [todosView] });
    const mounted = client.mount(todosView);
    await transport.idle();

    const cutSnapshot: PlannerSnapshot = dehydrateCut(server, todosView);
    expect(cutSnapshot.watermark).toBe(server.stats().lsn.toString());
    expect(cutSnapshot.tables.todos?.length).toBe(2);
    expect(cutSnapshot.tables.comments?.length).toBe(1);
    expect("todos" in cutSnapshot.tables).toBe(true);

    const clientSnapshot: PlannerSnapshot = dehydrateClient(client);
    expect(clientSnapshot.tables.todos?.length).toBe(2);

    // Optimistic overlays are never serialized as confirmed state.
    const tx = client.tx.update(todos, "t1", (row) => ({ ...row, title: "Optimistic" }));
    const optimisticSnapshot = dehydrateClient(client);
    const confirmedRows = optimisticSnapshot.tables.todos ?? [];
    expect(confirmedRows.find((r) => r.id === "t1")?.title).toBe("One");
    await tx.when("settled");
    await transport.idle();

    const transport2 = createInMemoryTransport();
    const hydratedClient = createClient({
      transport: transport2.client,
      views: [todosView],
    });
    hydrateClient(hydratedClient, cutSnapshot);
    expect(hydratedClient.lastWatermark).toBe(BigInt(cutSnapshot.watermark));
    const hydrated = hydratedClient.mount(todosView);
    expect(hydrated.rows.keys()).toEqual(["t1", "t2"]);
    const h1 = hydrated.rows.get("t1")!;
    expect(AsyncResult.isSuccess(h1) && h1.value.comments.keys()).toEqual(["c1"]);

    expect(() =>
      hydrateClient(hydratedClient, {
        watermark: "not-a-number",
        tables: {},
      } as unknown as PlannerSnapshot),
    ).toThrow(IvmHydrationError);
    expect(() =>
      hydrateClient(hydratedClient, {
        watermark: "1",
        tables: { todos: "nope" },
      } as unknown as PlannerSnapshot),
    ).toThrow(IvmHydrationError);

    hydrated.dispose();
    hydratedClient.dispose();
    mounted.dispose();
    client.dispose();
    server.close();
  });

  it("preload adopts a warm cut without opening a duplicate subscription and expires after TTL", async () => {
    const harness = createMemoryHarness({
      views: [todosView],
      tables: [todos, comments],
      initialData: { todos: makeTodos(2), comments: [] },
    });
    const cancel = harness.client.preload(todosView, undefined, { ttlMs: 500 });
    expect(harness.client.activeCuts()).toBe(1);
    await harness.flush();
    expect(harness.server.stats().subscribeCount).toBe(1);

    const mounted = harness.client.mount(todosView);
    await harness.flush();
    expect(harness.server.stats().subscribeCount).toBe(1);
    expect(harness.client.activeCuts()).toBe(1);
    expect(mounted.rows.keys().length).toBe(2);
    cancel();

    mounted.dispose();
    await harness.flush();
    expect(harness.server.stats().activeCuts).toBe(0);

    harness.client.preload(todosView, undefined, { ttlMs: 10 });
    expect(harness.client.activeCuts()).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await harness.flush();
    expect(harness.client.activeCuts()).toBe(0);
    expect(harness.server.stats().activeCuts).toBe(0);
    await harness.dispose();
  });

  it("plans and serializes server/local placement with parameter specs", () => {
    const plan = planView(byProject, { "route.projectId": ["p1"] });
    expect(plan.placement).toBe("server");
    expect(plan.root).toBe("todos");
    expect(plan.params.some((spec) => spec.key === "route.projectId")).toBe(true);
    expect(plan.params.some((spec) => spec.serverAlias === "todos" && spec.serverColumn === "projectId")).toBe(true);
    expect(plan.server.limit).toBeUndefined();
    const topPlan = planView(topTodos);
    expect(topPlan.server.orderBy.length).toBe(1);
    expect(topPlan.server.limit?.count).toBe(3);
    const json = JSON.stringify(serializeView(byProject));
    expect(json).toContain("byProject");
    expect(json).toContain("route.projectId");
  });

  it("fixture preserves the normalized view row shape", () => {
    const row = fixture(todoWithProject, { id: "t1", title: "One", project: "Alpha" });
    expect(row.id).toBe("t1");
  });

  it("forwards Standard Schema and supports native collections", async () => {
    const schema = {
      "~standard": {
        version: 1 as const,
        vendor: "test",
        validate(value: unknown) {
          const row = value as { id?: unknown; title?: unknown };
          if (typeof row.id !== "string" || typeof row.title !== "string") {
            return { issues: [{ message: "id and title must be strings" }] };
          }
          return { value: { id: row.id, title: row.title } };
        },
      },
    };
    const validated = table<{ id: string; title: string }>("validated", {
      key: "id",
      schema,
    });
    const harness = createMemoryHarness({
      views: [],
      tables: [validated],
    });
    expect(() =>
      harness.server.insert(validated, { id: "bad", title: 42 as unknown as string }),
    ).toThrow(IvmValidationError);
    harness.server.insert(validated, { id: "ok", title: "Good" });
    expect(harness.server.stats().lsn).toBe(1n);
    await harness.dispose();

    const nativeCollection = createLocalCollection(todos, [
      { id: "n1", projectId: "p1", title: "Native", done: false },
    ]);
    const nativeHarness = createMemoryHarness({
      views: [],
      tables: [],
      client: { nativeCollections: { todos: nativeCollection } },
    });
    const mounted = nativeHarness.client.mount(todosView);
    expect(mounted.rows.keys()).toEqual(["n1"]);
    const entry = mounted.rows.get("n1")!;
    expect(AsyncResult.isSuccess(entry) && entry.value.title).toBe("Native");
    nativeHarness.client.tx.update(todos, "n1", (row) => ({ ...row, title: "Native 2" }));
    const updated = mounted.rows.get("n1")!;
    expect(AsyncResult.isSuccess(updated) && updated.value.title).toBe("Native 2");
    mounted.dispose();
    await nativeHarness.dispose();
  });

  it("socket transport exposes status/lastWatermark and SSE handler round-trips", async () => {
    const listeners = new Map<string, Set<(event: any) => void>>();
    const sent: string[] = [];
    const socket = {
      readyState: 0,
      send(data: string) {
        sent.push(data);
      },
      addEventListener(type: string, listener: (event: any) => void) {
        let set = listeners.get(type);
        if (!set) listeners.set(type, (set = new Set()));
        set.add(listener);
      },
      removeEventListener(type: string, listener: (event: any) => void) {
        listeners.get(type)?.delete(listener);
      },
    };
    const emit = (type: string, event: any) => {
      for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
    };
    const transport = createTransportFromSocket(socket);
    expect(transport.status).toBe("connecting");
    expect(transport.lastWatermark).toBeUndefined();
    emit("open", {});
    expect(transport.status).toBe("open");
    const received: unknown[] = [];
    transport.onMessage((message) => received.push(message));
    const frame = {
      cutId: "c1",
      watermark: 42n,
      deltas: [],
    };
    emit("message", { data: defaultSocketCodec.encode({ type: "frame", frame }) });
    expect(received.length).toBe(1);
    expect(transport.lastWatermark).toBe(42n);
    socket.send = (data: string) => sent.push(data);
    transport.send({ type: "subscribe", cutId: "c1", view: "v", params: {} });
    expect(sent.length).toBe(1);
    emit("close", {});
    expect(transport.status).toBe("closed");

    const handler = createSseTransportHandler({ heartbeatMs: 0 });
    const inbound: unknown[] = [];
    handler.serverTransport.onMessage((message) => inbound.push(message));
    const postResponse = await handler.POST(
      new Request("http://localhost/control", {
        method: "POST",
        body: JSON.stringify({ type: "unsubscribe", cutId: "c1" }),
      }),
    );
    expect(postResponse.status).toBe(200);
    expect(inbound.length).toBe(1);

    const getResponse = handler.GET(new Request("http://localhost/events"));
    expect(getResponse.status).toBe(200);
    expect(getResponse.headers.get("content-type")).toContain("text/event-stream");
    const reader = getResponse.body!.getReader();
    const preamble = await reader.read();
    expect(preamble.done).toBe(false);
    expect(new TextDecoder().decode(preamble.value)).toBe(": connected\n\n");
    handler.serverTransport.send({ type: "frame", frame });
    const chunk = await reader.read();
    expect(chunk.done).toBe(false);
    const text = new TextDecoder().decode(chunk.value);
    expect(text).toMatch(/^id: [^:\n]+:1\n/);
    expect(text).toContain('"watermark":"42"');
    expect(text).toContain("data:");
    expect(text).toContain("c1");
    await reader.cancel();
    handler.close();
    expect(handler.serverTransport.status).toBe("closed");
  });

  it("maxQueueSize closes a stalled server subscriber cleanly", async () => {
    const transport = createInMemoryTransport();
    const server = createServer({
      transport: transport.server,
      views: [todosView],
      tables: [todos, comments],
      initialData: { todos: makeTodos(1), comments: [] },
      maxQueueSize: 1,
    });
    const mounted = createClient({ transport: transport.client, views: [todosView] }).mount(
      todosView,
    );
    await transport.idle();
    expect(mounted.rows.keys()).toEqual(["t00"]);
    // A synchronous burst of frames exceeds the configured bound.
    server.insert(comments, { id: "c1", todoId: "t00", body: "one" });
    server.insert(comments, { id: "c2", todoId: "t00", body: "two" });
    await transport.idle();
    expect(server.stats().activeCuts).toBe(0);
    mounted.dispose();
    server.close();
  });

  it("dehydrateCut filters rows by cut params so out-of-cut data never leaks (FR-4)", async () => {
    const harness = createMemoryHarness({
      views: [byProject],
      tables: [todos, route],
      initialData: {
        todos: [
          { id: "a1", projectId: "p1", title: "P1 Todo", done: false },
          { id: "b1", projectId: "p2", title: "P2 Secret", done: false },
        ],
      },
      localData: { route: [{ id: "r", projectId: "p1" }] },
      localTables: [route],
    });
    const p1Snapshot = dehydrateCut(harness.server, byProject, { "route.projectId": ["p1"] });
    expect(p1Snapshot.tables.todos?.map((r) => r.id)).toEqual(["a1"]);
    await harness.dispose();
  });

  it("unadopted preload stays pinned to its preloaded params until adopted", async () => {
    const harness = createMemoryHarness({
      views: [byProject],
      tables: [todos, route],
      initialData: {
        todos: [
          { id: "a1", projectId: "p1", title: "A1", done: false },
          { id: "b1", projectId: "p2", title: "B1", done: false },
          { id: "c1", projectId: "p3", title: "C1", done: false },
        ],
      },
      localData: { route: [{ id: "r", projectId: "p1" }] },
      localTables: [route],
    });
    harness.client.preload(byProject, { "route.projectId": ["p2"] }, { ttlMs: 500 });
    await harness.flush();
    expect(harness.server.stats().subscribeCount).toBe(1);

    // Changing local route to p3 should not mutate the unadopted p2 preload.
    harness.client.tx.update(route, "r", (row) => ({ ...row, projectId: "p3" }));
    await harness.flush();

    // Now navigate to p2 and mount -> adopts the warm p2 cut without opening a second cut.
    harness.client.tx.update(route, "r", (row) => ({ ...row, projectId: "p2" }));
    const mounted = harness.client.mount(byProject);
    expect(harness.server.stats().subscribeCount).toBe(1);
    expect(mounted.rows.keys()).toEqual(["b1"]);

    mounted.dispose();
    await harness.dispose();
  });

  it("tableFromDrizzle infers table name, PK, and maps loadSubset helpers", () => {
    const fakePgTable = {
      [Symbol.for("drizzle:Name")]: "drizzle_todos",
      todoId: { primary: true },
      title: { primary: false },
      $inferSelect: {} as { todoId: string; title: string },
      $inferInsert: {} as { todoId: string; title?: string },
    };
    const tbl = tableFromDrizzle(fakePgTable);
    expect(tbl.__ivmTable.name).toBe("drizzle_todos");
    expect(tbl.__ivmTable.keyColumn).toBe("todoId");
    expect(tbl.__ivmTable.getKey({ todoId: "x1", title: "hi" })).toBe("x1");
    expect(drizzleWhereAst(undefined)).toBeNull();
    expect(drizzleOrderBy(undefined)).toEqual([]);
    expect(drizzleLoadSubset(undefined)).toEqual({ filters: [], sorts: [] });
  });
});
