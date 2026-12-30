// @vitest-environment node
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createServer as createHttpServer, type AddressInfo } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AsyncResult, type DeltaFrame } from "@doeixd/uivm-core";
import {
  createClient,
  createD1Persistence,
  createInMemoryTransport,
  createServer,
  createSqlitePersistence,
  createSseTransport,
  createSseTransportHandler,
  createUivmHandler,
  defineAction,
  defineView,
  eq,
  implementAction,
  localSingleton,
  table,
  type ClientMessage,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type EventSourceLike,
  type ServerMessage,
  type Transport,
} from "../src/index.js";
import { defineRoute, defineRouter } from "../src/router.js";
import { createStaticHandler } from "../../uivm/src/node.js";

interface Todo {
  readonly id: string;
  readonly projectId: string | null;
  readonly title: string;
  readonly done: boolean;
}

function makeDrizzleColumn(opts: {
  name: string;
  sqlType: "text" | "integer" | "real" | "blob";
  dataType: "string" | "number" | "boolean" | "json" | "buffer";
  columnType: string;
  primary?: boolean;
  notNull?: boolean;
}) {
  return {
    name: opts.name,
    primary: opts.primary ?? false,
    notNull: opts.notNull ?? false,
    dataType: opts.dataType,
    columnType: opts.columnType,
    getSQLType: () => opts.sqlType,
  };
}

function makeDrizzleTable(
  tableName: string,
  columns: Record<string, ReturnType<typeof makeDrizzleColumn>>,
  foreignKeys?: readonly unknown[],
) {
  return {
    [Symbol.for("drizzle:Name")]: tableName,
    [Symbol.for("drizzle:IsDrizzleTable")]: true,
    [Symbol.for("drizzle:Columns")]: columns,
    ...(foreignKeys ? { [Symbol.for("drizzle:SQLiteInlineForeignKeys")]: foreignKeys } : {}),
    _: { name: tableName },
    $inferSelect: {},
    ...columns,
  };
}

function createSseReader(res: Response) {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const readEvents = async (count: number, timeoutMs = 1500): Promise<Array<{ id?: string; data: string }>> => {
    const out: Array<{ id?: string; data: string }> = [];
    const deadline = Date.now() + timeoutMs;
    while (out.length < count && Date.now() < deadline) {
      const remaining = Math.max(10, deadline - Date.now());
      const chunk = await Promise.race([
        reader.read(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), remaining)),
      ]);
      if (chunk === null) break;
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() ?? "";
      for (const block of blocks) {
        if (!block.trim() || block.startsWith(":")) continue;
        let id: string | undefined;
        const dataLines: string[] = [];
        for (const line of block.split("\n")) {
          if (line.startsWith("id: ")) id = line.slice(4);
          else if (line.startsWith("data: ")) dataLines.push(line.slice(6));
        }
        if (dataLines.length > 0) {
          out.push({ ...(id !== undefined ? { id } : {}), data: dataLines.join("\n") });
        }
      }
    }
    return out;
  };

  return {
    readEvents,
    cancel: () => reader.cancel().catch(() => {}),
  };
}

function createMockD1(sqlite: DatabaseSync, options?: { failOnBatchCall?: number }) {
  let batchCallCount = 0;
  let prepareBindCount = 0;
  const executedQueries: string[] = [];

  const makeStatement = (query: string, params: readonly unknown[] = []): D1PreparedStatementLike => ({
    bind(...values: unknown[]) {
      prepareBindCount++;
      return makeStatement(query, values);
    },
    async all<T = Record<string, unknown>>() {
      executedQueries.push(query);
      const rows = sqlite.prepare(query).all(...(params as any[])) as unknown as T[];
      return { results: rows, success: true };
    },
    async run() {
      executedQueries.push(query);
      sqlite.prepare(query).run(...(params as any[]));
      return { results: [], success: true };
    },
    // Internal metadata for batch execution
    ...({ __query: query, __params: params } as object),
  });

  const isSelect = (sql: string) => /^\s*(SELECT|PRAGMA|WITH)\b/i.test(sql);

  const d1: D1DatabaseLike = {
    prepare(query: string) {
      return makeStatement(query);
    },
    async batch<T = unknown>(statements: readonly D1PreparedStatementLike[]) {
      batchCallCount++;
      if (options?.failOnBatchCall === batchCallCount) {
        throw new Error(`Simulated D1 batch failure on call #${batchCallCount}`);
      }
      if (statements.length === 0) return [] as readonly T[];
      const results: unknown[] = [];
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        for (const raw of statements) {
          const stmt = raw as unknown as { __query: string; __params: readonly unknown[] };
          executedQueries.push(stmt.__query);
          const compiled = sqlite.prepare(stmt.__query);
          if (isSelect(stmt.__query)) {
            const rows = compiled.all(...(stmt.__params as any[]));
            results.push({ results: rows, success: true });
          } else {
            compiled.run(...(stmt.__params as any[]));
            results.push({ results: [], success: true });
          }
        }
        sqlite.exec("COMMIT");
      } catch (err) {
        try {
          sqlite.exec("ROLLBACK");
        } catch {
          /* ignore */
        }
        throw err;
      }
      return results as readonly T[];
    },
  };

  return {
    d1,
    getBatchCallCount: () => batchCallCount,
    getPrepareBindCount: () => prepareBindCount,
    executedQueries,
  };
}

describe("P0/P1/P2 Server, SSE, Form & Drizzle Fixes", () => {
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

  it("1. isolates SSE cut frames, @ack, @action, and @planFallback per connection while preserving @presence broadcasts", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const route = localSingleton("route", { projectId: "p1" });
    const byProject = defineView({
      name: "byProject",
      tables: { todos, route },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .innerJoin({ route: t.route }, ({ todos: td, route: r }) => eq(td.projectId, r.projectId))
          .select(({ todos: td }) => ({ id: td.id, title: td.title, projectId: td.projectId })),
    });

    const pingDef = defineAction<string, string>({ name: "ping" });
    const pingImpl = implementAction(pingDef, {
      handler: ({ input }) => `pong:${input}`,
    });

    const sse = createSseTransportHandler({ heartbeatMs: 0 });
    const server = createServer({
      transport: sse.serverTransport,
      tables: [todos],
      views: [byProject],
      actions: [pingImpl],
      initialData: {
        todos: [
          { id: "a1", projectId: "pA", title: "Secret A", done: false },
          { id: "b1", projectId: "pB", title: "Secret B", done: false },
        ],
      },
    });
    cleanups.push(() => {
      server.close();
      sse.close();
    });

    const acA = new AbortController();
    const acB = new AbortController();
    const resA = sse.GET(new Request("http://localhost/events?connId=connA", { signal: acA.signal }));
    const resB = sse.GET(new Request("http://localhost/events?connId=connB", { signal: acB.signal }));
    const readerA = createSseReader(resA);
    const readerB = createSseReader(resB);
    cleanups.push(() => {
      acA.abort();
      acB.abort();
      void readerA.cancel();
      void readerB.cancel();
    });

    // Both clients subscribe using the SAME cutId ("shared-name") for DIFFERENT projects!
    await sse.POST(
      new Request("http://localhost/control", {
        method: "POST",
        headers: { "content-type": "application/json", "x-uivm-conn-id": "connA" },
        body: JSON.stringify({
          type: "subscribe",
          cutId: "shared-name",
          view: "byProject",
          params: { "route.projectId": ["pA"] },
          planFingerprint: "stale-fp",
          clientId: "connA",
        }),
      }),
    );
    await sse.POST(
      new Request("http://localhost/control", {
        method: "POST",
        headers: { "content-type": "application/json", "x-uivm-conn-id": "connB" },
        body: JSON.stringify({
          type: "subscribe",
          cutId: "shared-name",
          view: "byProject",
          params: { "route.projectId": ["pB"] },
          clientId: "connB",
        }),
      }),
    );

    // Client A gets @planFallback + pA cut frame; Client B gets ONLY pB cut frame!
    const eventsA = await readerA.readEvents(2);
    const eventsB = await readerB.readEvents(1);

    const textA = eventsA.map((e) => e.data).join("\n");
    const textB = eventsB.map((e) => e.data).join("\n");
    expect(textA).toContain("@planFallback");
    expect(textA).toContain("Secret A");
    expect(textA).not.toContain("Secret B");

    expect(textB).toContain("Secret B");
    expect(textB).not.toContain("Secret A");
    expect(textB).not.toContain("@planFallback");

    // Client A runs a mutation + action -> ONLY Client A receives @ack and @action!
    await sse.POST(
      new Request("http://localhost/control", {
        method: "POST",
        headers: { "content-type": "application/json", "x-uivm-conn-id": "connA" },
        body: JSON.stringify([
          {
            type: "mutate",
            clientSeq: 1,
            clientId: "inst-A",
            table: "todos",
            op: "insert",
            key: "a2",
            row: { id: "a2", projectId: "pA", title: "Private A2", done: false },
          },
          {
            type: "action",
            clientSeq: 2,
            clientId: "inst-A",
            action: "ping",
            input: "helloA",
          },
        ]),
      }),
    );

    // Client A receives cut delta + @ack + @action
    const mutEventsA = await readerA.readEvents(3);
    const mutTextA = mutEventsA.map((e) => e.data).join("\n");
    expect(mutTextA).toContain("Private A2");
    expect(mutTextA).toContain('"@ack"');
    expect(mutTextA).toContain('"@action"');
    expect(mutTextA).toContain("pong:helloA");

    // Presence broadcast MUST still reach BOTH Client A and Client B!
    await sse.POST(
      new Request("http://localhost/control", {
        method: "POST",
        headers: { "content-type": "application/json", "x-uivm-conn-id": "connA" },
        body: JSON.stringify({
          type: "presence",
          room: "doc-1",
          peerId: "peer-A",
          op: "join",
          data: { cursor: 5 },
        }),
      }),
    );

    const presA = await readerA.readEvents(1);
    const presB = await readerB.readEvents(1);
    expect(presA[0]?.data).toContain("@presence:doc-1");
    expect(presB[0]?.data).toContain("@presence:doc-1");
    // Crucially, Client B NEVER received Client A's @ack, @action, or Private A2!
    expect(presB[0]?.data).not.toContain("Private A2");
    expect(presB[0]?.data).not.toContain('"@ack"');
    expect(presB[0]?.data).not.toContain('"@action"');
  });

  it("2. cleans up owned cuts, shared arrangements, presence entries, and abort listeners on SSE disconnect", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const allTodos = defineView({
      name: "allTodos",
      tables: { todos },
      query: (q, t) => q.from({ todos: t.todos }).select(({ todos: td }) => ({ id: td.id })),
    });

    const sse = createSseTransportHandler({ heartbeatMs: 0 });
    const server = createServer({
      transport: sse.serverTransport,
      tables: [todos],
      views: [allTodos],
      initialData: { todos: [{ id: "t1", projectId: null, title: "One", done: false }] },
    });
    cleanups.push(() => {
      server.close();
      sse.close();
    });

    const acA = new AbortController();
    const acB = new AbortController();
    const reqA = new Request("http://localhost/events?connId=connA", { signal: acA.signal });
    const removeSpyA = vi.spyOn(reqA.signal, "removeEventListener");

    const resA = sse.GET(reqA);
    const resB = sse.GET(new Request("http://localhost/events?connId=connB", { signal: acB.signal }));
    const readerA = createSseReader(resA);
    const readerB = createSseReader(resB);
    cleanups.push(() => {
      acB.abort();
      void readerB.cancel();
    });

    await sse.POST(
      new Request("http://localhost/control", {
        method: "POST",
        headers: { "content-type": "application/json", "x-uivm-conn-id": "connA" },
        body: JSON.stringify([
          { type: "subscribe", cutId: "cutA", view: "allTodos", params: {} },
          { type: "presence", room: "lobby", peerId: "alice", op: "join", data: { name: "Alice" } },
        ]),
      }),
    );

    await readerA.readEvents(2);
    await readerB.readEvents(1); // Alice's presence join
    expect(server.stats().activeCuts).toBe(1);
    expect(server.stats().sharedArrangements).toBe(1);

    // Close via stream cancel (non-abort path) -> MUST remove abort listener, dispose cut + arrangement, and broadcast presence leave!
    await readerA.cancel();
    await new Promise((r) => setTimeout(r, 20));

    expect(removeSpyA).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(server.stats().activeCuts).toBe(0);
    expect(server.stats().sharedArrangements).toBe(0);

    // Client B receives Alice's presence leave delta (weight: -1)!
    const leaveEvents = await readerB.readEvents(1);
    expect(leaveEvents[0]?.data).toContain("@presence:lobby");
    expect(leaveEvents[0]?.data).toContain('"weight":-1');
  });

  it("3. replays multiple same-LSN frames via <gen>:<seq> cursor, advances client cursor after decode, and emits @resync on generation mismatch or eviction", async () => {
    const sse = createSseTransportHandler({
      heartbeatMs: 0,
      maxHistoryFrames: 3,
      disconnectGraceMs: 5_000,
    });
    cleanups.push(() => sse.close());

    // Open initial connection for connA
    const ac1 = new AbortController();
    const res1 = sse.GET(new Request("http://localhost/events?connId=connA", { signal: ac1.signal }));
    const reader1 = createSseReader(res1);

    // Associate cut1 and cut2 with connA
    await sse.POST(
      new Request("http://localhost/control", {
        method: "POST",
        headers: { "content-type": "application/json", "x-uivm-conn-id": "connA" },
        body: JSON.stringify([
          { type: "subscribe", cutId: "cut1", view: "v", params: {} },
          { type: "subscribe", cutId: "cut2", view: "v", params: {} },
        ]),
      }),
    );

    // Emit TWO frames sharing the EXACT SAME watermark (1n)!
    sse.serverTransport.send({ type: "frame", frame: { cutId: "cut1", watermark: 1n, deltas: [] } });
    sse.serverTransport.send({ type: "frame", frame: { cutId: "cut2", watermark: 1n, deltas: [] } });

    const initialEvents = await reader1.readEvents(2);
    expect(initialEvents).toHaveLength(2);
    expect(initialEvents[0]!.id).toBe(`${sse.generation}:1`);
    expect(initialEvents[1]!.id).toBe(`${sse.generation}:2`);
    ac1.abort();
    await reader1.cancel();

    // Reconnect with cursor after frame 1 (`<gen>:1`) -> MUST replay frame 2 even though watermark is STILL 1n!
    const ac2 = new AbortController();
    const res2 = sse.GET(
      new Request(
        `http://localhost/events?connId=connA&lastEventId=${encodeURIComponent(`${sse.generation}:1`)}`,
        { signal: ac2.signal },
      ),
    );
    const reader2 = createSseReader(res2);
    const replayed = await reader2.readEvents(1);
    expect(replayed).toHaveLength(1);
    expect(replayed[0]!.id).toBe(`${sse.generation}:2`);
    expect(replayed[0]!.data).toContain('"cutId":"cut2"');
    ac2.abort();
    await reader2.cancel();

    // Reconnect with wrong generation -> MUST emit @resync!
    const ac3 = new AbortController();
    const res3 = sse.GET(
      new Request("http://localhost/events?connId=connA&lastEventId=stale-gen:1", {
        signal: ac3.signal,
      }),
    );
    const reader3 = createSseReader(res3);
    const genMismatch = await reader3.readEvents(1);
    expect(genMismatch[0]!.data).toContain('"@resync"');
    ac3.abort();
    await reader3.cancel();

    // Verify client cursor does NOT advance when JSON decode fails!
    const openedUrls: string[] = [];
    let latestEs!: FakeEs;
    class FakeEs implements EventSourceLike {
      readonly listeners = new Map<string, Set<(e: any) => void>>();
      readyState = 1;
      constructor(public readonly url: string) {
        openedUrls.push(url);
        latestEs = this;
      }
      addEventListener(t: string, l: (e: any) => void) {
        if (!this.listeners.has(t)) this.listeners.set(t, new Set());
        this.listeners.get(t)!.add(l);
      }
      removeEventListener(t: string, l: (e: any) => void) {
        this.listeners.get(t)?.delete(l);
      }
      emit(t: string, e: any) {
        for (const fn of [...(this.listeners.get(t) ?? [])]) fn(e);
      }
      close() {
        this.readyState = 2;
      }
    }

    const decodeErrors: unknown[] = [];
    const clientTransport = createSseTransport({
      url: "http://localhost/events",
      connId: "client-decode-test",
      eventSourceCtor: FakeEs,
      fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      reconnect: false,
      onError: (err, kind) => {
        if (kind === "decode") decodeErrors.push(err);
      },
    });
    cleanups.push(() => clientTransport.close());

    // Deliver invalid JSON with a newer lastEventId -> cursor MUST NOT advance!
    latestEs.emit("message", { data: "{not-valid-json", lastEventId: "g1:99" });
    expect(decodeErrors).toHaveLength(1);
    expect(clientTransport.lastWatermark).toBeUndefined();

    clientTransport.reconnect();
    expect(openedUrls[1]).not.toContain("lastEventId=g1%3A99");
  });

  it("4. serializes control POSTs, validates full discriminated shapes, rejects unknown ops without deleting, and settles failed POSTs", async () => {
    // Part A: Transport boundary validation & explicit op branches
    const sse = createSseTransportHandler({ heartbeatMs: 0 });
    cleanups.push(() => sse.close());

    const malformedPayloads = [
      { type: "subscribe", cutId: "", view: "v", params: {} },
      { type: "subscribe", cutId: "c1", view: "v", params: "not-an-object" },
      { type: "setLimit", cutId: "c1", limit: "50" },
      { type: "setPriority", cutId: "c1", priority: "super-urgent" },
      { type: "mutate", clientSeq: 1, table: "todos", op: "upsert", key: "k1", row: { id: "k1" } },
      { type: "mutate", clientSeq: 1, table: "todos", op: "insert", key: "k1" }, // missing row
      { type: "action", clientSeq: "bad", action: "ping", input: null },
    ];
    for (const payload of malformedPayloads) {
      const res = await sse.POST(
        new Request("http://localhost/control", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        }),
      );
      expect(res.status).toBe(400);
    }

    // Server explicit op branch check: unknown op over direct transport must NOT fall through to delete!
    const todos = table<Todo>("todos", { key: "id" });
    const allTodos = defineView({
      name: "allTodos",
      tables: { todos },
      query: (q, t) => q.from({ todos: t.todos }).select(({ todos: td }) => ({ ...td })),
    });
    const mem = createInMemoryTransport();
    const directServer = createServer({
      transport: mem.server,
      tables: [todos],
      views: [allTodos],
      initialData: { todos: [{ id: "keep-me", projectId: null, title: "Safe", done: false }] },
    });
    cleanups.push(() => directServer.close());

    const acks: DeltaFrame[] = [];
    mem.client.onMessage((m: ServerMessage) => {
      if (m.type === "frame" && m.frame.cutId === "@ack") acks.push(m.frame);
    });
    mem.client.send({
      type: "mutate",
      clientSeq: 1,
      table: "todos",
      op: "bogus" as any,
      key: "keep-me",
    });
    await mem.idle();
    expect(acks).toHaveLength(1);
    expect(acks[0]!.deltas[0]!.weight).toBe(-1);
    expect(directServer.inspect().tables.todos).toBe(1);

    // Part B: POST serialization & failed-POST settlement on createSseTransport
    const arrivalOrder: string[] = [];
    let releaseFirstPost!: () => void;
    let callNum = 0;

    class InstantEs implements EventSourceLike {
      readyState = 1;
      addEventListener() {}
      removeEventListener() {}
      close() {}
    }

    const errors: unknown[] = [];
    const transport = createSseTransport({
      url: "http://localhost/events",
      controlUrl: "http://localhost/control",
      connId: "serial-conn",
      eventSourceCtor: InstantEs,
      reconnect: false,
      onError: (err, kind) => {
        if (kind === "send") errors.push(err);
      },
      fetch: async (_input, init) => {
        const idx = ++callNum;
        const body = JSON.parse(String(init?.body ?? "{}")) as ClientMessage;
        if (body.type === "subscribe" && body.cutId === "c1") {
          await new Promise<void>((resolve) => {
            releaseFirstPost = resolve;
          });
        }
        arrivalOrder.push(`${idx}:${body.type}`);
        if (body.type === "mutate") {
          return new Response("Internal Server Error", { status: 500 });
        }
        if (body.type === "action") {
          throw new Error("ECONNRESET");
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    cleanups.push(() => transport.close());

    const receivedFrames: DeltaFrame[] = [];
    transport.onMessage((msg: ServerMessage) => {
      if (msg.type === "frame") receivedFrames.push(msg.frame);
    });

    // Fire 4 POSTs back-to-back while POST #1 (subscribe c1) is still in flight:
    // same-cut setLimit MUST wait behind subscribe c1, while independent mutate/action lanes bypass HOL blocking!
    transport.send({ type: "subscribe", cutId: "c1", view: "allTodos", params: {} });
    transport.send({ type: "setLimit", cutId: "c1", limit: 20 });
    transport.send({
      type: "mutate",
      clientSeq: 10,
      clientId: "cli-1",
      table: "todos",
      op: "insert",
      key: "t10",
      row: { id: "t10", projectId: null, title: "Fail 500", done: false },
    });
    transport.send({
      type: "action",
      clientSeq: 11,
      clientId: "cli-1",
      action: "doSomething",
      input: {},
    });

    await new Promise((r) => setTimeout(r, 15));
    // Same-cut setLimit MUST NOT have started before subscribe(c1) finished!
    expect(arrivalOrder.some((entry) => entry.endsWith(":setLimit"))).toBe(false);
    expect(arrivalOrder.some((entry) => entry.endsWith(":subscribe"))).toBe(false);
    releaseFirstPost();
    await new Promise((r) => setTimeout(r, 30));

    const cutOrder = arrivalOrder.filter(
      (entry) => entry.endsWith(":subscribe") || entry.endsWith(":setLimit"),
    );
    expect(cutOrder.map((e) => e.split(":")[1])).toEqual(["subscribe", "setLimit"]);
    expect(errors).toHaveLength(2);

    // Failed POSTs #3 (HTTP 500) and #4 (network error) MUST synthesize correlated failure @ack / @action frames!
    const failAck = receivedFrames.find((f) => f.cutId === "@ack" && f.deltas[0]?.ackClientSeq === 10);
    const failAction = receivedFrames.find((f) => f.cutId === "@action" && f.deltas[0]?.ackClientSeq === 11);
    expect(failAck).toBeDefined();
    expect(failAck!.deltas[0]!.weight).toBe(-1);
    expect(AsyncResult.isFailure(failAck!.deltas[0]!.value)).toBe(true);
    expect(failAction).toBeDefined();
    expect(AsyncResult.isFailure(failAction!.deltas[0]!.value)).toBe(true);

    // Verify end-to-end with createClient that pending tx settles (rejects) cleanly instead of hanging!
    const failClientTransport = createSseTransport({
      url: "http://localhost/events",
      controlUrl: "http://localhost/control",
      eventSourceCtor: InstantEs,
      reconnect: false,
      fetch: async () => new Response("Service Unavailable", { status: 503 }),
    });
    const client = createClient({ transport: failClientTransport, views: [allTodos] });
    cleanups.push(() => {
      client.dispose();
      failClientTransport.close();
    });
    const tx = client.tx.insert(todos, { id: "t-hang", projectId: null, title: "No hang", done: false });
    await expect(tx.settled).rejects.toThrow(/503/);
  });

  it("5. rejects stale subscribe epochs before cancelling/disposing, requires matching setLimit paramEpoch, supports bidirectional priority, and survives queue overflow", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const route = localSingleton("route", { projectId: "p1" });
    const view = defineView({
      name: "pagedTodos",
      tables: { todos, route },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .innerJoin({ route: t.route }, ({ todos: td, route: r }) => eq(td.projectId, r.projectId))
          .select(({ todos: td }) => ({ id: td.id, title: td.title }))
          .orderBy(({ todos: td }) => td.id)
          .limit(5),
    });

    const initialTodos: Todo[] = [];
    for (const p of ["p1", "p2"]) {
      for (let i = 1; i <= 20; i++) {
        initialTodos.push({
          id: `${p}-${String(i).padStart(2, "0")}`,
          projectId: p,
          title: `${p} #${i}`,
          done: false,
        });
      }
    }

    const mem = createInMemoryTransport();
    const frames: DeltaFrame[] = [];
    mem.client.onMessage((m: ServerMessage) => {
      if (m.type === "frame") frames.push(m.frame);
    });

    const server = createServer({
      transport: mem.server,
      tables: [todos],
      views: [view],
      initialData: { todos: initialTodos },
    });
    cleanups.push(() => server.close());

    // Subscribe at epoch 2 on p2
    mem.client.send({
      type: "subscribe",
      cutId: "c1",
      view: view.name,
      params: { "route.projectId": ["p2"] },
      paramEpoch: 2,
      priority: "user-visible",
    });
    await mem.idle();
    const subCountBefore = server.stats().subscribeCount;
    expect(server.inspect().activeCuts[0]!.rootRows).toBe(5);

    // Stale subscribe with epoch 1 -> MUST be ignored without disposing or resubscribing!
    mem.client.send({
      type: "subscribe",
      cutId: "c1",
      view: view.name,
      params: { "route.projectId": ["p1"] },
      paramEpoch: 1,
    });
    await mem.idle();
    expect(server.stats().subscribeCount).toBe(subCountBefore);

    // Mismatched setLimit epochs (epoch 1, epoch 3, and missing/0) -> ALL MUST be ignored!
    mem.client.send({ type: "setLimit", cutId: "c1", limit: 10, paramEpoch: 1, requestId: 1 });
    mem.client.send({ type: "setLimit", cutId: "c1", limit: 12, paramEpoch: 3, requestId: 2 });
    mem.client.send({ type: "setLimit", cutId: "c1", limit: 14, requestId: 3 });
    await mem.idle();
    expect(server.inspect().activeCuts[0]!.rootRows).toBe(5);

    // Matching epoch 2 + newer background window request on foreground cut -> expands without downgrading resident foreground priority!
    mem.client.send({
      type: "setLimit",
      cutId: "c1",
      limit: 10,
      paramEpoch: 2,
      requestId: 1,
      priority: "background",
    });
    await mem.idle();
    expect(server.inspect().activeCuts[0]!.rootRows).toBe(10);
    expect(server.inspect().activeCuts[0]!.priority).toBe("user-visible");

    // Explicit bidirectional setPriority: downgrade to background, then promote back to user-visible and expand!
    mem.client.send({ type: "setPriority", cutId: "c1", paramEpoch: 2, priority: "background" });
    await mem.idle();
    expect(server.inspect().activeCuts[0]!.priority).toBe("background");

    mem.client.send({ type: "setPriority", cutId: "c1", paramEpoch: 2, priority: "user-visible" });
    mem.client.send({
      type: "setLimit",
      cutId: "c1",
      limit: 15,
      paramEpoch: 2,
      requestId: 1,
      priority: "user-visible",
    });
    await mem.idle();
    expect(server.inspect().activeCuts[0]!.rootRows).toBe(15);
    expect(server.inspect().activeCuts[0]!.priority).toBe("user-visible");

    // Queue overflow safety: overflowing ONE connection MUST NOT close the shared server!
    const sse = createSseTransportHandler({ heartbeatMs: 0 });
    const sharedServer = createServer({
      transport: sse.serverTransport,
      tables: [todos],
      views: [view],
      initialData: { todos: initialTodos },
      maxQueueSize: 2,
    });
    const handler = createUivmHandler({ server: sharedServer, sse });
    cleanups.push(() => {
      handler.close();
      sharedServer.close();
    });

    const acBad = new AbortController();
    const acGood = new AbortController();
    const resBad = sse.GET(new Request("http://localhost/events?connId=bad", { signal: acBad.signal }));
    const resGood = sse.GET(new Request("http://localhost/events?connId=good", { signal: acGood.signal }));
    const readerGood = createSseReader(resGood);
    cleanups.push(() => {
      acBad.abort();
      acGood.abort();
      void resBad.body?.cancel().catch(() => {});
      void readerGood.cancel();
    });

    // Good client subscribes
    await sse.POST(
      new Request("http://localhost/control", {
        method: "POST",
        headers: { "content-type": "application/json", "x-uivm-conn-id": "good" },
        body: JSON.stringify({
          type: "subscribe",
          cutId: "cut-good",
          view: view.name,
          params: { "route.projectId": ["p1"] },
        }),
      }),
    );
    await readerGood.readEvents(1);

    // Bad client blasts 5 subscribes in one POST (synchronous burst > maxQueueSize: 2)
    await sse.POST(
      new Request("http://localhost/control", {
        method: "POST",
        headers: { "content-type": "application/json", "x-uivm-conn-id": "bad" },
        body: JSON.stringify([
          { type: "subscribe", cutId: "b1", view: view.name, params: { "route.projectId": ["p1"] } },
          { type: "subscribe", cutId: "b2", view: view.name, params: { "route.projectId": ["p1"] } },
          { type: "subscribe", cutId: "b3", view: view.name, params: { "route.projectId": ["p1"] } },
          { type: "subscribe", cutId: "b4", view: view.name, params: { "route.projectId": ["p1"] } },
        ]),
      }),
    );
    await new Promise((r) => setTimeout(r, 30));

    // Shared server MUST STILL BE ALIVE and Good client still receives live updates!
    expect(sharedServer.closed).toBe(false);
    sharedServer.insert(todos, { id: "p1-00", projectId: "p1", title: "Still alive!", done: false });
    const goodUpdate = await readerGood.readEvents(1);
    expect(goodUpdate[0]?.data).toContain("Still alive!");

    // Once sharedServer IS terminally closed, http-handler returns HTTP 503!
    sharedServer.close();
    expect(sharedServer.closed).toBe(true);
    const closedEventsRes = await handler.handle(new Request("http://localhost/api/uivm/events"));
    const closedControlRes = await handler.handle(
      new Request("http://localhost/api/uivm/control", { method: "POST", body: "{}" }),
    );
    expect(closedEventsRes.status).toBe(503);
    expect(closedControlRes.status).toBe(503);
  });

  it("6. progressive form duplicate insert returns HTTP 409 and leaves SQLite/D1 completely untouched", async () => {
    const sqlite = new DatabaseSync(":memory:");
    cleanups.push(() => sqlite.close());

    const todosDrizzle = makeDrizzleTable("todos", {
      id: makeDrizzleColumn({
        name: "id",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        primary: true,
        notNull: true,
      }),
      projectId: makeDrizzleColumn({
        name: "project_id",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        notNull: false,
      }),
      title: makeDrizzleColumn({
        name: "title",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        notNull: true,
      }),
      done: makeDrizzleColumn({
        name: "done",
        sqlType: "integer",
        dataType: "boolean",
        columnType: "SQLiteBoolean",
        notNull: true,
      }),
    });

    const persistence = createSqlitePersistence(sqlite, { todos: todosDrizzle }, { autoMigrate: true });
    persistence.seedIfEmpty({
      todos: [{ id: "t-1", projectId: "p1", title: "Original Title", done: false }],
    });
    const persistSpy = vi.spyOn(persistence, "persist");

    const todos = table<Todo>("todos", {
      key: "id",
      authorize: async ({ session }) => (session as { role?: string } | undefined)?.role === "writer",
    });
    const allTodos = defineView({
      name: "allTodos",
      tables: { todos },
      query: (q, t) => q.from({ todos: t.todos }).select(({ todos: td }) => ({ ...td })),
    });

    const server = createServer({
      tables: [todos],
      views: [allTodos],
      persistence,
      initialData: persistence.loadInitial(),
    });
    const handler = createUivmHandler({
      server,
      getSession: (req) => ({ role: req.headers.get("x-role") ?? "guest" }),
      forms: {
        createTodo: {
          table: todos,
          parse: (fields) => ({
            id: String(fields.id),
            projectId: "p1",
            title: String(fields.title),
            done: false,
          }),
        },
      },
    });
    cleanups.push(() => {
      handler.close();
      server.close();
    });

    // 1. Unauthorized form insert -> 403 and persistence NOT touched
    const unauthRes = await handler.handle(
      new Request("http://localhost/api/uivm/form/createTodo", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
          "x-role": "guest",
        },
        body: "id=t-unauth&title=Blocked",
      }),
    );
    expect(unauthRes.status).toBe(403);
    expect(persistSpy).not.toHaveBeenCalled();

    // 2. Duplicate key insert -> HTTP 409 AND SQLite STILL holds "Original Title" (persist NEVER called!)
    const dupRes = await handler.handle(
      new Request("http://localhost/api/uivm/form/createTodo", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
          "x-role": "writer",
        },
        body: "id=t-1&title=OVERWRITTEN_BY_DUPLICATE",
      }),
    );
    expect(dupRes.status).toBe(409);
    expect(persistSpy).not.toHaveBeenCalled();
    expect(persistence.loadInitial().todos).toEqual([
      { id: "t-1", projectId: "p1", title: "Original Title", done: false },
    ]);

    // 3. Valid fresh insert -> HTTP 200 and persisted cleanly
    const okRes = await handler.handle(
      new Request("http://localhost/api/uivm/form/createTodo", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
          "x-role": "writer",
        },
        body: "id=t-2&title=Fresh",
      }),
    );
    expect(okRes.status).toBe(200);
    expect(persistSpy).toHaveBeenCalledTimes(1);
    expect(persistence.loadInitial().todos?.map((r) => r.id).sort()).toEqual(["t-1", "t-2"]);
  });

  it("7. Drizzle D1 & SQLite: interrupted D1 seed retry, lazy chunk binding, transactional SQLite seed, FK CASCADE DDL, unsupported op rejection, nullable IN, and JS prop preference", async () => {
    // Part A: Interrupted D1 chunked seed recovery + lazy per-chunk binding
    const d1Sqlite = new DatabaseSync(":memory:");
    cleanups.push(() => d1Sqlite.close());

    const projectsTbl = makeDrizzleTable("projects", {
      id: makeDrizzleColumn({
        name: "id",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        primary: true,
        notNull: true,
      }),
      name: makeDrizzleColumn({
        name: "name",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        notNull: true,
      }),
    });
    const issuesTbl = makeDrizzleTable(
      "issues",
      {
        id: makeDrizzleColumn({
          name: "id",
          sqlType: "text",
          dataType: "string",
          columnType: "SQLiteText",
          primary: true,
          notNull: true,
        }),
        projectId: makeDrizzleColumn({
          name: "project_id",
          sqlType: "text",
          dataType: "string",
          columnType: "SQLiteText",
          notNull: false,
        }),
        title: makeDrizzleColumn({
          name: "title",
          sqlType: "text",
          dataType: "string",
          columnType: "SQLiteText",
          notNull: true,
        }),
      },
      [
        {
          onDelete: "cascade",
          reference: () => ({
            columns: [{ name: "project_id" }],
            foreignTable: projectsTbl,
            foreignColumns: [{ name: "id" }],
          }),
        },
      ],
    );

    // Fail on batch call #4 (call 1 = migrate, call 2 = meta+exists check, call 3 = in_progress, call 4 = chunk 1, call 5 = chunk 2 -> fail on call #5!)
    const failingMock = createMockD1(d1Sqlite, { failOnBatchCall: 5 });
    const d1First = createD1Persistence(
      failingMock.d1,
      { projects: projectsTbl, issues: issuesTbl },
      { seedBatchSize: 2 },
    );
    await d1First.migrate();

    // Verify REFERENCES ... ON DELETE CASCADE preserved in DDL!
    const ddlRow = d1Sqlite
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'issues'")
      .get() as { sql: string };
    expect(ddlRow.sql).toContain('REFERENCES "projects"("id") ON DELETE CASCADE');

    const seedData = {
      projects: [
        { id: "p1", name: "Proj 1" },
        { id: "p2", name: "Proj 2" },
      ],
      issues: [
        { id: "i1", projectId: "p1", title: "One" },
        { id: "i2", projectId: "p2", title: "Two" },
        { id: "i3", projectId: null, title: "Unassigned" },
      ],
    };

    const bindsBefore = failingMock.getPrepareBindCount();
    await expect(d1First.seedIfEmpty(seedData)).rejects.toThrow(/Simulated D1 batch failure/);
    // Lazy chunk binding: chunk 1 (2 rows) + chunk 2 (2 rows) bound, NOT chunk 3 (5th row)!
    // 1 (selectSeedMeta) + 1 (markInProgress) + 2 (chunk1) + 2 (chunk2) = 6 binds (NOT 7)!
    expect(failingMock.getPrepareBindCount() - bindsBefore).toBe(6);

    // Chunk 1 (projects) was ALREADY inserted, so tables are non-empty, yet retry MUST resume & complete all rows!
    const cleanMock = createMockD1(d1Sqlite);
    const d1Retry = createD1Persistence(
      cleanMock.d1,
      { projects: projectsTbl, issues: issuesTbl },
      { seedBatchSize: 2 },
    );
    expect(await d1Retry.seedIfEmpty(seedData)).toBe(true);
    const loaded = await d1Retry.loadInitial();
    expect(loaded.projects).toHaveLength(2);
    expect(loaded.issues).toHaveLength(3);

    // Subsequent seedIfEmpty sees durable 'complete' marker -> returns false!
    expect(await d1Retry.seedIfEmpty(seedData)).toBe(false);

    // Mixed nullable IN subset filter returns BOTH projectId="p1" AND projectId IS NULL!
    const mixedSubset = await d1Retry.loadSubset({
      table: "issues",
      params: { projectId: ["p1", null] },
    });
    expect(mixedSubset.map((r) => r.id).sort()).toEqual(["i1", "i3"]);
    const lastQuery = cleanMock.executedQueries[cleanMock.executedQueries.length - 1]!;
    expect(lastQuery).toContain('("project_id" IN (?) OR "project_id" IS NULL)');

    // Reject unsupported persistence op types BEFORE starting a batch!
    const batchesBeforeInvalid = cleanMock.getBatchCallCount();
    await expect(
      d1Retry.persist([{ table: "projects", op: "upsert" as any, key: "p9", row: { id: "p9", name: "X" } }]),
    ).rejects.toThrow(TypeError);
    expect(cleanMock.getBatchCallCount()).toBe(batchesBeforeInvalid);

    // Prefer JS property name (`projectId`) over raw SQL alias (`project_id`) when both exist!
    await d1Retry.persist([
      {
        table: "issues",
        op: "insert",
        key: "i-pref",
        row: { id: "i-pref", projectId: "p2", project_id: "p1", title: "Pref JS prop" },
      },
    ]);
    const prefRow = (await d1Retry.loadInitial()).issues?.find((r) => r.id === "i-pref");
    expect(prefRow?.projectId).toBe("p2");

    // Verify real SQLite ON DELETE CASCADE works when foreign_keys = ON!
    const fkDb = new DatabaseSync(":memory:");
    cleanups.push(() => fkDb.close());
    const execLog: string[] = [];
    const loggedDb = {
      exec(sql: string) {
        execLog.push(sql);
        return fkDb.exec(sql);
      },
      prepare(sql: string) {
        execLog.push(sql);
        return fkDb.prepare(sql);
      },
    };
    const sqlitePersist = createSqlitePersistence(
      loggedDb,
      { projects: projectsTbl, issues: issuesTbl },
      { wal: true, autoMigrate: true },
    );

    execLog.length = 0;
    expect(sqlitePersist.seedIfEmpty(seedData)).toBe(true);
    // Emptiness check (`SELECT COUNT(*)`) MUST run AFTER `BEGIN IMMEDIATE`!
    const beginIdx = execLog.indexOf("BEGIN IMMEDIATE");
    const countIdx = execLog.findIndex((s) => s.includes("SELECT COUNT(*)"));
    expect(beginIdx).toBeGreaterThanOrEqual(0);
    expect(countIdx).toBeGreaterThan(beginIdx);

    // Deleting parent project p1 cascades to child issue i1!
    sqlitePersist.persist([{ table: "projects", op: "delete", key: "p1" }]);
    const remainingIssues = sqlitePersist.loadInitial().issues!.map((r) => r.id).sort();
    expect(remainingIssues).toEqual(["i2", "i3"]);

    // Unsupported op rejected BEFORE starting transaction in SQLite too!
    execLog.length = 0;
    expect(() =>
      sqlitePersist.persist([
        { table: "projects", op: "insert", key: "p9", row: { id: "p9", name: "Nine" } },
        { table: "projects", op: "bogus" as any, key: "p10" },
      ]),
    ).toThrow(TypeError);
    expect(execLog).toEqual([]);
  });

  it("8. supports CORS credentials + Vary: Origin + Authorization header and Node static .br/.gz negotiation", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const allTodos = defineView({
      name: "allTodos",
      tables: { todos },
      query: (q, t) => q.from({ todos: t.todos }).select(({ todos: td }) => ({ ...td })),
    });
    const server = createServer({ tables: [todos], views: [allTodos] });
    const router = defineRouter({
      routes: [defineRoute({ id: "home", path: "/", views: [allTodos] })],
    });
    const handler = createUivmHandler({
      server,
      router,
      cors: {
        origin: ["https://trusted.example"],
        credentials: true,
      },
    });
    cleanups.push(() => {
      handler.close();
      server.close();
    });

    // Reject wildcard + credentials
    expect(() =>
      createUivmHandler({ server, cors: { origin: "*", credentials: true } }),
    ).toThrow(TypeError);

    // Trusted origin preflight gets credentials, Vary: Origin, and Authorization header
    const preflight = await handler.handle(
      new Request("http://localhost/api/uivm/control", {
        method: "OPTIONS",
        headers: { origin: "https://trusted.example" },
      }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("https://trusted.example");
    expect(preflight.headers.get("access-control-allow-credentials")).toBe("true");
    expect(preflight.headers.get("vary")).toBe("Origin");
    expect(preflight.headers.get("access-control-allow-headers")).toContain("authorization");

    // Untrusted origin does NOT receive ACAO or credentials, still sets Vary: Origin
    const untrusted = await handler.handle(
      new Request("http://localhost/api/uivm/ssr?path=/", {
        headers: { origin: "https://evil.example" },
      }),
    );
    expect(untrusted.headers.get("access-control-allow-origin")).toBeNull();
    expect(untrusted.headers.get("access-control-allow-credentials")).toBeNull();
    expect(untrusted.headers.get("vary")).toBe("Origin");

    // Node static precompressed .br / .gz negotiation
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "uivm-static-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const assetsDir = path.join(tmpDir, "assets");
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.writeFileSync(path.join(assetsDir, "app.js"), "console.log('raw');");
    fs.writeFileSync(path.join(assetsDir, "app.js.gz"), "GZIP_BYTES");
    fs.writeFileSync(path.join(assetsDir, "app.js.br"), "BROTLI");

    const staticHandler = createStaticHandler(tmpDir);
    const httpServer = createHttpServer((req, res) => {
      if (staticHandler.serve(req, res)) return;
      res.statusCode = 404;
      res.end("not found");
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const port = (httpServer.address() as AddressInfo).port;
    cleanups.push(() => {
      httpServer.close();
    });

    // Prefer br over gzip
    const brRes = await fetch(`http://127.0.0.1:${port}/assets/app.js`, {
      headers: { "accept-encoding": "gzip, br" },
    });
    expect(brRes.status).toBe(200);
    expect(brRes.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(brRes.headers.get("content-encoding")).toBe("br");
    expect(brRes.headers.get("content-length")).toBe("6");
    expect(brRes.headers.get("vary")).toBe("Accept-Encoding");

    // Reject br;q=0 -> falls back to gzip
    const gzRes = await fetch(`http://127.0.0.1:${port}/assets/app.js`, {
      headers: { "accept-encoding": "br;q=0, gzip" },
    });
    expect(gzRes.status).toBe(200);
    expect(gzRes.headers.get("content-encoding")).toBe("gzip");
    expect(gzRes.headers.get("content-length")).toBe("10");
    expect(gzRes.headers.get("vary")).toBe("Accept-Encoding");

    // Identity only -> uncompressed raw file, still sets Vary: Accept-Encoding!
    const rawRes = await fetch(`http://127.0.0.1:${port}/assets/app.js`, {
      headers: { "accept-encoding": "identity" },
    });
    expect(rawRes.status).toBe(200);
    expect(rawRes.headers.get("content-encoding")).toBeNull();
    expect(rawRes.headers.get("vary")).toBe("Accept-Encoding");
    expect(await rawRes.text()).toBe("console.log('raw');");
  });
});
