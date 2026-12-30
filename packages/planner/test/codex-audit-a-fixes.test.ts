// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  createInMemoryTransport, createServer, createSseTransport, createSseTransportHandler,
  defineAction, defineView, implementAction, table,
  type ClientMessage, type ServerMessage, type TransportStatus,
} from "../src/index.js";
import { serverInsertAsync } from "../src/server.js";
import { createLatency, delayControl, delayTransport, wrapTransport } from "../src/pipeline-entry.js";
import { getTransportRouting } from "../src/transport-internal.js";

const rows = table<{ id: string }>("rows");
const view = defineView({
  name: "rowsView",
  tables: { rows },
  query: (q, t) => q.from({ r: t.rows }).orderBy(({ r }) => r.id, "asc").limit(10).select(({ r }) => ({ id: r.id })),
});
const sub = (cutId: string) => ({
  type: "subscribe", cutId, view: view.name, params: {}, paramEpoch: 1,
} as const);
const action = { type: "action", action: "write", input: {}, clientSeq: 1 } as const;
const open = (id = "A", signal?: AbortSignal, cursor = "") =>
  new Request(`http://localhost/events?connId=${id}&lastEventId=${cursor}`, { signal });
const post = (msg: ClientMessage, id = "A") =>
  new Request("http://localhost/control", {
    method: "POST", headers: { "x-uivm-conn-id": id }, body: JSON.stringify(msg),
  });
const config = { views: [view], tables: [rows] };

class OpenSource {
  readyState = 1;
  addEventListener(_type: string, _fn: (event: any) => void) {}
  removeEventListener() {}
  close() {}
}

describe("SSE session and worker lifetimes", () => {
  it("evicts the largest queued owner and does not recreate a cut after fallback overflow", () => {
    function endpoint() {
      let dispatch!: (message: ClientMessage) => void;
      return {
        transport: {
          send() {},
          onMessage(fn: typeof dispatch) { dispatch = fn; return () => {}; },
        },
        dispatch: (message: ClientMessage) => dispatch(message),
      };
    }
    const a = endpoint();
    const b = endpoint();
    const server = createServer({ ...config, transport: a.transport, maxQueueSize: 1 });
    server.attachTransport(b.transport);
    try {
      a.dispatch(sub("a"));
      b.dispatch(sub("b"));
      expect(server.inspect().activeCuts.map(c => c.cutId)).toEqual(["b"]);
      b.dispatch({ ...sub("zombie"), planFingerprint: "mismatch" });
      expect(server.stats().activeCuts).toBe(0);
      expect(server.stats().sharedArrangements).toBe(0);
    } finally { server.close(); }
  });

  it("returns permits and removes partial cuts on synchronous subscribe errors", async () => {
    const sse = createSseTransportHandler();
    const server = createServer({
      ...config,
      transport: sse.serverTransport,
      scheduler: { maxBackgroundQueries: 1 },
      scope: () => true,
      scopeKey: () => { throw Error("scope unavailable"); },
    });
    try {
      await expect(sse.POST(post({ ...sub("bad"), priority: "background" }))).rejects.toThrow("scope unavailable");
      expect(server.inspect().scheduler?.inFlightBackgroundQueries).toBe(0);
      expect(server.stats().activeCuts).toBe(0);
    } finally { sse.close(); server.close(); }
  });

  it("folds controls into a queued subscribe without promoting a stale epoch", async () => {
    const pair = createInMemoryTransport();
    const frames: ServerMessage[] = [];
    pair.client.onMessage(m => frames.push(m));
    const server = createServer({
      ...config, transport: pair.server, initialData: { rows: [{ id: "a" }] },
      scheduler: { maxBackgroundQueries: 1, maxBackgroundBytesPerSecond: 1 },
    });
    try {
      pair.client.send({ ...sub("warmup"), priority: "background" });
      await pair.idle();
      pair.client.send({ ...sub("blocked"), priority: "background" });
      pair.client.send({ ...sub("target"), priority: "background" });
      pair.client.send({ type: "updateParams", params: {}, cutId: "target", paramEpoch: 2 });
      pair.client.send({ type: "setLimit", cutId: "target", paramEpoch: 2, limit: 25, requestId: 17, priority: "background" });
      pair.client.send({ type: "setPriority", cutId: "target", paramEpoch: 1, priority: "critical" });
      await pair.idle();
      expect(server.inspect().scheduler?.queuedBackgroundTasks).toBe(1);
      pair.client.send({ type: "setPriority", cutId: "target", paramEpoch: 2, priority: "critical" });
      await pair.idle();
      expect(frames.find(m => m.frame.cutId === "target")?.frame).toMatchObject({
        paramEpoch: 2, windowReady: { requestId: 17, appliedLimit: 25 },
      });
    } finally { server.close(); }
  });

  it("prevents delayed controls and async forwards from reattaching to a replacement owner", async () => {
    const latency = createLatency({ defaultDelayMs: 5000 });
    const sse = createSseTransportHandler({ control: [delayControl(latency)] });
    let release!: () => void;
    const wrapped = wrapTransport(sse.serverTransport, {
      receive(msg, forward) { release = () => forward(msg); },
    });
    const server = createServer({ ...config, transport: wrapped });
    try {
      const ac = new AbortController();
      sse.GET(open("A", ac.signal));
      const req = sse.POST(post(sub("first")));
      await vi.waitFor(() => expect(latency.pending()).toBe(1));
      ac.abort();
      const next = new AbortController();
      sse.GET(open("A", next.signal));
      latency.set(0);
      expect((await req).status).toBe(409);
      expect((await sse.POST(post(sub("second")))).ok).toBe(true);
      next.abort();
      sse.GET(open());
      release();
      expect(server.stats().activeCuts).toBe(0);
      await sse.POST(post(sub("last")));
      release();
      expect(server.stats().activeCuts).toBe(1);
      sse.close();
      expect(server.stats().activeCuts).toBe(0);
    } finally { latency.close(); wrapped.close(); sse.close(); server.close(); }
  });

  it("bounds POST-only ownership, allowing a timely GET to claim it", async () => {
    const sse = createSseTransportHandler({ postLeaseMs: 30 });
    const server = createServer({ ...config, transport: sse.serverTransport });
    try {
      await sse.POST(post(sub("a")));
      sse.GET(open());
      await sse.POST(post(sub("b"), "B"));
      expect(server.stats().activeCuts).toBe(2);
      await vi.waitFor(() => expect(server.stats().activeCuts).toBe(1));
      expect((await sse.POST(post(sub("c"), "B"))).status).toBe(409);
    } finally { sse.close(); server.close(); }
  });

  it("allows awaited inserts inside the action worker and scopes action dedup to one owner", async () => {
    const sse = createSseTransportHandler();
    let n = 0;
    const write = implementAction(defineAction({ name: "write" }), {
      async handler({ server }) {
        const row = await serverInsertAsync(server, rows, { id: String(++n) });
        return row.id;
      },
    });
    const server = createServer({ ...config, transport: sse.serverTransport, actions: [write] });
    try {
      const ac = new AbortController();
      sse.GET(open("A", ac.signal));
      await sse.POST(post(action));
      await sse.POST(post(action));
      await serverInsertAsync(server, rows, { id: "barrier" });
      expect(n).toBe(1);
      ac.abort();
      sse.GET(open());
      await sse.POST(post(action));
      await vi.waitFor(() => expect(server.inspect().tables.rows).toBe(3));
      server.close();
      expect(() => server.insert("rows", { id: "late" })).toThrow(/closed/);
      expect(() => server.update("rows", "1", {})).toThrow(/closed/);
      expect(() => server.delete("rows", "1")).toThrow(/closed/);
    } finally { sse.close(); server.close(); }
  });

  it("drains terminal frames on cursor resume and rejects future cursors", async () => {
    const sse = createSseTransportHandler({ disconnectGraceMs: 5000, heartbeatMs: 0 });
    const routing = getTransportRouting(sse.serverTransport)!;
    try {
      const ac = new AbortController();
      sse.GET(open("A", ac.signal));
      ac.abort();
      routing.sendTo("A", { type: "frame", frame: { cutId: "@ack", watermark: 1n, deltas: [] } });
      const read = async (seq: number) => {
        const body = sse.GET(open("A", undefined, `${sse.generation}:${seq}`)).body!;
        return new TextDecoder().decode((await body.getReader().read()).value);
      };
      expect(await read(0)).toContain("@ack");
      expect(await read(1)).toContain("@resync");
    } finally { sse.close(); }
  });

  it("merges only adjacent queued priorities for the same cut and epoch", async () => {
    const calls: string[] = [];
    const client = createSseTransport({
      url: "/events", eventSourceCtor: OpenSource,
      fetch: async (_, init) => {
        const post = JSON.parse(String(init!.body));
        calls.push(post.priority ?? post.type);
        return new Response();
      },
    });
    const priority = (priority: "background" | "user-visible", paramEpoch = 1) =>
      client.send({ type: "setPriority", cutId: "c", priority, paramEpoch });
    try {
      priority("background");
      priority("user-visible");
      priority("background", 2);
      client.send({ type: "setLimit", cutId: "c", limit: 10, paramEpoch: 2 });
      priority("user-visible", 2);
      await vi.waitFor(() => expect(calls).toEqual(["user-visible", "background", "setLimit", "user-visible"]));
    } finally { client.close(); }
  });

  it("ignores stale refresh completions, queued actions and retries after reset", async () => {
    const calls: RequestInit[] = [];
    let resolve!: (headers: Record<string, string>) => void;
    const client = createSseTransport({
      url: "/events", eventSourceCtor: OpenSource,
      onAuthExpired: () => new Promise(r => { resolve = r; }),
      fetch: async (_, init) => {
        calls.push(init!);
        return new Response(null, { status: calls.length === 1 ? 401 : 200 });
      },
    });
    try {
      client.send(action);
      await vi.waitFor(() => expect(resolve).toBeDefined());
      client.send(action);
      client.resetSession();
      resolve({ "x-old": "A" });
      client.send(sub("new"));
      await vi.waitFor(() => expect(calls).toHaveLength(2));
      expect(calls[0]!.signal?.aborted).toBe(true);
      expect(calls[1]!.headers).not.toHaveProperty("x-old");
      expect(JSON.parse(String(calls[1]!.body)).cutId).toBe("new");
    } finally { client.close(); }
  });

  it("admits pending subscriptions before open listeners and reports failed controls", async () => {
    const calls: string[] = [];
    const frames: ServerMessage[] = [];
    let trigger!: () => void;
    class Connecting extends OpenSource {
      readyState = 0;
      addEventListener(type: string, fn: (event: any) => void) {
        if (type === "open") trigger = () => fn({});
      }
    }
    const client = createSseTransport({
      url: "/events", eventSourceCtor: Connecting,
      fetch: async (_, init) => {
        calls.push(JSON.parse(String(init!.body)).type);
        return new Response(null, { status: 400 });
      },
    });
    try {
      client.onMessage(m => frames.push(m));
      client.onStatusChange(status => {
        if (status === "open") client.send({ type: "unsubscribe", cutId: "c" });
      });
      client.send(sub("c"));
      trigger();
      await vi.waitFor(() => expect(calls).toEqual(["subscribe", "unsubscribe"]));
      expect(frames[0]!.frame.cutId).toBe("@controlError");
      expect(frames[0]!.frame.deltas[0]!.path).toEqual(["c", "subscribe", "1", ""]);
    } finally { client.close(); }
  });
});

describe("pipeline lifecycle", () => {
  it("rechecks shared cancellation before pumping the next task and isolates idle waits", async () => {
    const latency = createLatency();
    let now = 0;
    const delayed = createLatency({
      defaultDelayMs: 20,
      clock: { now: () => now, setTimeout: () => 1, clearTimeout: () => {} },
    });
    const ac = new AbortController();
    const invoked = vi.fn();
    const tasks = [1, 2].map(() => delayed.schedule(invoked, { signal: ac.signal }));
    now = 21;
    ac.abort();
    await Promise.allSettled(tasks);
    expect(invoked).not.toHaveBeenCalled();
    expect(delayed.pending()).toBe(0);
    delayed.close();

    latency.set(3000);
    const other = latency.schedule(() => {});
    const wrapped = delayTransport(latency)(createInMemoryTransport().client);
    await wrapped.idle();
    expect(latency.pending()).toBe(1);
    wrapped.close();
    latency.close();
    await expect(other).rejects.toThrow();
  });

  it("checks abort and shutdown even for singleton bypass", async () => {
    const latency = createLatency();
    const next = vi.fn(async () => new Response());
    const middleware = delayControl(latency, { bypass: () => true });
    const ac = new AbortController();
    ac.abort();
    const ctx = { messages: [action], request: open("A", ac.signal), session: undefined, connId: "A" };
    expect((await middleware(ctx, next)).status).toBe(499);
    latency.close();
    expect((await middleware({ ...ctx, request: open() }, next)).status).toBe(503);
    expect(next).not.toHaveBeenCalled();
  });

  it("settles standalone delayed writes and flushes cleanup on reset", async () => {
    const latency = createLatency({ defaultDelayMs: 2000 });
    const pair = createInMemoryTransport();
    let status!: (s: TransportStatus) => void;
    const delayed = delayTransport(latency)({
      ...pair.client, onStatusChange(fn: typeof status) { status = fn; return () => {}; },
    });
    const frames: ServerMessage[] = [];
    const calls: ClientMessage[] = [];
    pair.server.onMessage(m => calls.push(m));
    delayed.onMessage(m => frames.push(m));
    delayed.send(sub("a"));
    status("reconnecting");
    await delayed.idle();
    expect(latency.pending()).toBe(0);
    delayed.send({ type: "unsubscribe", cutId: "a" });
    delayed.resetSession();
    delayed.send(action);
    delayed.setConnected(false);
    pair.server.send({ type: "frame", frame: { cutId: "@ack", deltas: [], watermark: 0n } });
    await pair.idle();
    expect(calls).toEqual([{ type: "unsubscribe", cutId: "a" }]);
    expect(frames.map(f => f.frame.cutId)).toEqual(expect.arrayContaining(["@action", "@ack"]));
    delayed.close();
    latency.close();
  });

  it("preserves a configured lane on rejected admission and recovers from throwing thenables", async () => {
    const latency = createLatency({ maxLanes: 2, maxPendingTotal: 1 });
    latency.set(5000, "configured");
    const ac = new AbortController();
    const pending = latency.schedule(() => 1, { lane: "busy", signal: ac.signal });
    await pending;
    const blocker = latency.schedule(() => 1, { lane: "configured", signal: ac.signal });
    latency.set(400, "busy");
    await expect(latency.schedule(() => 2, { lane: "new" })).rejects.toThrow();
    expect(latency.get("busy")).toBe(400);
    ac.abort();
    await expect(blocker).rejects.toThrow();
    await expect(latency.schedule(() => ({ get then() { throw Error("bad"); } }))).rejects.toThrow("bad");
    expect(latency.pending()).toBe(0);
    latency.close();
  });
});
