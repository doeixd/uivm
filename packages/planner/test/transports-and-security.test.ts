import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { RpcTest } from "effect/rpc";
import { AsyncResult } from "@doeixd/uivm-core";
import {
  createClient,
  createMemoryHarness,
  createServer,
  createSseTransport,
  createSseTransportHandler,
  dehydrateCut,
  defineView,
  eq,
  include,
  localTable,
  table,
  type EventSourceLike,
} from "../src/index.js";
import {
  IvmRpcGroup,
  createRpcServerBridge,
  createTransportFromRpcClient,
} from "../src/rpc.js";

interface ScopedTodo {
  id: string;
  tenantId: string;
  projectId: string;
  title: string;
  done: boolean;
}

interface ScopedComment {
  id: string;
  tenantId: string;
  todoId: string;
  body: string;
}

describe("SSE client transport (#1)", () => {
  it("streams frames, posts control messages, tracks watermarks, and reconnects with lastWatermark", async () => {
    const connectedWatermarks: Array<bigint | undefined> = [];
    const handler = createSseTransportHandler({
      heartbeatMs: 0,
      cors: true,
      onConnect: ({ lastWatermark }) => connectedWatermarks.push(lastWatermark),
    });

    const todos = table<{ id: string; title: string; done: boolean }>("todos", { key: "id" });
    const view = defineView({
      name: "sseTodos",
      tables: { todos },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .select(({ todos: todo }) => ({ id: todo.id, title: todo.title, done: todo.done }))
          .orderBy(({ todos: todo }) => todo.id),
    });
    const server = createServer({
      transport: handler.serverTransport,
      views: [view],
      tables: [todos],
      initialData: { todos: [{ id: "t1", title: "Over SSE", done: false }] },
    });

    // Fake EventSource backed directly by handler.GET(Request)
    const openedUrls: string[] = [];
    const activeSources: FakeEventSource[] = [];
    class FakeEventSource implements EventSourceLike {
      readonly listeners = new Map<string, Set<(e: any) => void>>();
      readonly abort = new AbortController();
      readyState = 0;

      constructor(public readonly url: string) {
        openedUrls.push(url);
        activeSources.push(this);
        void this.pump();
      }

      private async pump() {
        const res = handler.GET(new Request(this.url, { signal: this.abort.signal }));
        this.readyState = 1;
        this.emit("open", {});
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const blocks = buffer.split("\n\n");
            buffer = blocks.pop() ?? "";
            for (const block of blocks) {
              let id: string | undefined;
              const dataLines: string[] = [];
              for (const line of block.split("\n")) {
                if (line.startsWith("id: ")) id = line.slice(4);
                else if (line.startsWith("data: ")) dataLines.push(line.slice(6));
              }
              if (dataLines.length > 0) {
                this.emit("message", { data: dataLines.join("\n"), lastEventId: id });
              }
            }
          }
        } catch {
          /* aborted */
        }
      }

      emit(type: string, event: any) {
        for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
      }

      addEventListener(type: string, listener: (e: any) => void) {
        let set = this.listeners.get(type);
        if (!set) this.listeners.set(type, (set = new Set()));
        set.add(listener);
      }

      removeEventListener(type: string, listener: (e: any) => void) {
        this.listeners.get(type)?.delete(listener);
      }

      close() {
        this.readyState = 2;
        this.abort.abort();
      }
    }

    const sseClient = createSseTransport({
      url: "http://localhost/events",
      controlUrl: "http://localhost/control",
      eventSourceCtor: FakeEventSource,
      fetch: (input, init) => Promise.resolve(handler.POST(new Request(String(input), init))),
      reconnectDelayMs: 15,
      maxReconnectDelayMs: 50,
    });

    const statuses: string[] = [];
    sseClient.onStatusChange((s) => statuses.push(s));

    const client = createClient({ transport: sseClient, views: [view] });
    const mounted = client.mount(view);

    await new Promise((r) => setTimeout(r, 40));
    expect(sseClient.status).toBe("open");
    expect(mounted.rows.keys()).toEqual(["t1"]);

    // Mutation over POST + @ack over SSE
    const tx = client.tx.update(todos, "t1", (r) => ({ ...r, done: true }));
    await tx.when("settled");
    await new Promise((r) => setTimeout(r, 30));
    const t1 = mounted.rows.get("t1")!;
    expect(AsyncResult.isSuccess(t1) && t1.value.done).toBe(true);
    expect(sseClient.lastWatermark).toBe(1n);

    // Simulate drop -> automatic reconnect appends ?lastWatermark=1
    activeSources[0]!.emit("error", new Event("error"));
    expect(sseClient.status).toBe("reconnecting");
    await new Promise((r) => setTimeout(r, 40));
    expect(openedUrls.length).toBe(2);
    const reconnectUrl = new URL(openedUrls[1]!);
    expect(reconnectUrl.origin + reconnectUrl.pathname).toBe("http://localhost/events");
    expect(reconnectUrl.searchParams.get("connId")).toBe(sseClient.connId);
    expect(reconnectUrl.searchParams.get("lastWatermark")).toBe("1");
    expect(reconnectUrl.searchParams.get("lastEventId")).toMatch(/^[^:]+:\d+$/);
    expect(connectedWatermarks).toEqual([undefined, 1n]);
    expect(statuses).toContain("reconnecting");

    // CORS preflight works
    const preflight = await handler.handle(new Request("http://localhost/control", { method: "OPTIONS" }));
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");

    mounted.dispose();
    client.dispose();
    sseClient.close();
    expect(sseClient.status).toBe("closed");
    server.close();
    handler.close();
  });
});

describe("Read-side row-level security scope (#4, FR-4)", () => {
  it("isolates live cuts, nested includes, and dehydrateCut snapshots by session", async () => {
    const todos = table<ScopedTodo>("todos", {
      key: "id",
      scope: ({ session }) => {
        const tenant = (session as { tenantId?: string } | undefined)?.tenantId;
        return (row) => tenant !== undefined && row.tenantId === tenant;
      },
    });
    const comments = table<ScopedComment>("comments", {
      key: "id",
      scope: ({ session }) => {
        const tenant = (session as { tenantId?: string } | undefined)?.tenantId;
        return (row) => tenant !== undefined && row.tenantId === tenant;
      },
    });
    const route = localTable<{ id: string; projectId: string }>("route", { key: "id" });

    const view = defineView({
      name: "scopedTodos",
      tables: { todos, comments, route },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .innerJoin({ route: t.route }, ({ todos: todo, route: r }) =>
            eq(todo.projectId, r.projectId),
          )
          .select(({ todos: todo }) => ({
            id: todo.id,
            title: todo.title,
            comments: include(
              q
                .from({ comments: t.comments })
                .where(({ comments: c }) => eq(c.todoId, todo.id))
                .select(({ comments: c }) => ({ id: c.id, body: c.body })),
            ),
          }))
          .orderBy(({ todos: todo }) => todo.id),
    });

    const harness = createMemoryHarness({
      views: [view],
      tables: [todos, comments, route],
      server: { session: { tenantId: "acme" } },
      initialData: {
        todos: [
          { id: "t1", tenantId: "acme", projectId: "p1", title: "Acme secret", done: false },
          { id: "t2", tenantId: "evil", projectId: "p1", title: "Other tenant", done: false },
        ],
        comments: [
          { id: "c1", tenantId: "acme", todoId: "t1", body: "Acme note" },
          { id: "c2", tenantId: "evil", todoId: "t1", body: "Cross-tenant leak attempt" },
          { id: "c3", tenantId: "evil", todoId: "t2", body: "Other tenant note" },
        ],
      },
      localData: { route: [{ id: "r", projectId: "p1" }] },
      localTables: [route],
    });

    const mounted = harness.client.mount(view);
    await harness.flush();

    // Only tenant "acme" rows and comments ever reach the client
    expect(mounted.rows.keys()).toEqual(["t1"]);
    const t1 = mounted.rows.get("t1")!;
    expect(AsyncResult.isSuccess(t1) && t1.value.comments.keys()).toEqual(["c1"]);

    // If a row's tenantId changes away from "acme", it immediately retracts from the cut
    harness.server.update(todos, "t1", {
      id: "t1",
      tenantId: "evil",
      projectId: "p1",
      title: "Moved away",
      done: false,
    });
    await harness.flush();
    expect(mounted.rows.keys()).toEqual([]);

    // dehydrateCut respects per-request `{ session }` overrides for SSR
    const evilSnap = dehydrateCut(
      harness.server,
      view,
      { "route.projectId": ["p1"] },
      { session: { tenantId: "evil" } },
    );
    expect(evilSnap.tables.todos?.map((r) => r.id).sort()).toEqual(["t1", "t2"]);
    expect(evilSnap.tables.comments?.map((r) => r.id).sort()).toEqual(["c2", "c3"]);

    const acmeSnap = dehydrateCut(
      harness.server,
      view,
      { "route.projectId": ["p1"] },
      { session: { tenantId: "acme" } },
    );
    expect(acmeSnap.tables.todos).toEqual([]);
    expect(acmeSnap.tables.comments).toEqual([]);

    mounted.dispose();
    await harness.dispose();
  });
});

describe("Effect RPC transport adapter (#5, @doeixd/uivm/rpc)", () => {
  it("streams cuts, updates params, and reconciles mutations over effect/rpc", async () => {
    const todos = table<{ id: string; projectId: string; title: string; done: boolean }>("todos", {
      key: "id",
    });
    const route = localTable<{ id: string; projectId: string }>("route", { key: "id" });
    const view = defineView({
      name: "rpcTodos",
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

    const bridge = createRpcServerBridge();
    const server = createServer({
      transport: bridge.serverTransport,
      views: [view],
      tables: [todos],
      initialData: {
        todos: [
          { id: "t1", projectId: "p1", title: "Via Effect RPC", done: false },
          { id: "t2", projectId: "p2", title: "Project 2", done: false },
        ],
      },
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const rpcClient = yield* RpcTest.makeClient(IvmRpcGroup);
          const transport = createTransportFromRpcClient(rpcClient);
          const client = createClient({
            transport,
            views: [view],
            localData: { route: [{ id: "r", projectId: "p1" }] },
            localTables: [route],
          });
          const mounted = client.mount(view);

          const waitUntil = (pred: () => boolean, ms = 1_500) =>
            Effect.promise(async () => {
              const deadline = Date.now() + ms;
              while (!pred() && Date.now() < deadline) {
                await new Promise((r) => setTimeout(r, 15));
              }
            });

          yield* waitUntil(() => mounted.rows.keys().includes("t1"));
          expect(mounted.rows.keys()).toEqual(["t1"]);

          // Optimistic mutation + @ack over Effect RPC
          const tx = client.tx.update(todos, "t1", (r) => ({ ...r, done: true }));
          yield* Effect.promise(() => tx.when("settled"));
          yield* waitUntil(() => {
            const cur = mounted.rows.get("t1");
            return Boolean(cur && AsyncResult.isSuccess(cur) && cur.value.done && !cur.waiting);
          });
          const t1 = mounted.rows.get("t1")!;
          expect(AsyncResult.isSuccess(t1) && t1.value.done && !t1.waiting).toBe(true);

          // Route param transition over Effect RPC
          client.tx.update(route, "r", (r) => ({ ...r, projectId: "p2" }));
          yield* waitUntil(() => mounted.rows.keys().includes("t2"));
          expect(mounted.rows.keys()).toEqual(["t2"]);

          mounted.dispose();
          client.dispose();
          yield* Effect.promise(() => transport.close());
        }),
      ).pipe(Effect.provide(bridge.handlersLayer)),
    );

    bridge.dispose();
    server.close();
  });
});

describe("Observability / DevTools hooks (#9)", () => {
  it("emits structured client/server events and exposes inspect() snapshots", async () => {
    const todos = table<{ id: string; projectId: string; title: string; done: boolean }>("todos", {
      key: "id",
    });
    const route = localTable<{ id: string; projectId: string }>("route", { key: "id" });
    const view = defineView({
      name: "observedTodos",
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

    const clientEvents: string[] = [];
    const serverEvents: string[] = [];
    const harness = createMemoryHarness({
      views: [view],
      tables: [todos],
      initialData: {
        todos: [
          { id: "t1", projectId: "p1", title: "Observe me", done: false },
          { id: "t2", projectId: "p2", title: "Other project", done: false },
        ],
      },
      localData: { route: [{ id: "r", projectId: "p1" }] },
      localTables: [route],
      client: { onEvent: (e) => clientEvents.push(e.type) },
      server: { onEvent: (e) => serverEvents.push(e.type) },
    });

    const mounted = harness.client.mount(view);
    await harness.flush();

    const clientSnap = harness.client.inspect();
    expect(clientSnap.activeCuts).toHaveLength(1);
    expect(clientSnap.activeCuts[0]!.view).toBe("observedTodos");
    expect(clientSnap.activeCuts[0]!.plan.root).toBe("todos");
    expect(clientSnap.activeCuts[0]!.stats.visible).toBe(1);
    expect(clientSnap.localTables).toEqual({ route: 1 });
    expect(clientSnap.pendingMutations).toEqual([]);

    const serverSnap = harness.server.inspect();
    expect(serverSnap.activeCuts).toHaveLength(1);
    expect(serverSnap.activeCuts[0]!.rootRows).toBe(1);
    expect(serverSnap.tables).toEqual({ todos: 2 });

    // Mutation + param change trigger full event lifecycles
    const tx = harness.client.tx.update(todos, "t1", (r) => ({ ...r, done: true }));
    expect(harness.client.inspect().pendingMutations).toHaveLength(1);
    await tx.when("settled");
    await harness.flush();
    expect(harness.client.inspect().pendingMutations).toEqual([]);

    harness.client.tx.update(route, "r", (r) => ({ ...r, projectId: "p2" }));
    await harness.flush();

    mounted.dispose();
    await harness.flush();

    expect(clientEvents).toContain("cut:mount");
    expect(clientEvents).toContain("cut:frame");
    expect(clientEvents).toContain("mutation:send");
    expect(clientEvents).toContain("mutation:ack");
    expect(clientEvents).toContain("cut:params");
    expect(clientEvents).toContain("cut:dispose");

    expect(serverEvents).toContain("cut:subscribe");
    expect(serverEvents).toContain("frame:send");
    expect(serverEvents).toContain("mutation");
    expect(serverEvents).toContain("cut:updateParams");
    expect(serverEvents).toContain("cut:unsubscribe");

    await harness.dispose();
  });
});
