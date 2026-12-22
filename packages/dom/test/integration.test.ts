import http from "node:http";
import type { AddressInfo } from "node:net";
import { beforeEach, describe, expect, it } from "vitest";
import { AsyncResult, type Entry, type LiveStream } from "@doeixd/uivm-core";
import { untrack, type Accessor } from "solid-js";
import {
  count,
  createClient,
  createMemoryHarness,
  createServer,
  createSseTransport,
  createSseTransportHandler,
  dehydrateCut,
  defineView,
  eq,
  hydrateClient,
  include,
  localSingleton,
  localTable,
  table,
  type EventSourceLike,
} from "@doeixd/uivm-planner";
import { activeKeyedListCount, h, mount } from "../src/index.js";

interface TodoRow {
  id: string;
  projectId: string;
  title: string;
  done: boolean;
}
interface CommentRow {
  id: string;
  todoId: string;
  body: string;
}
interface RouteRow {
  id: string;
  projectId: string;
}
interface DraftRow {
  id: string;
  title: string;
}

const todos = table<TodoRow>("todos", { key: "id" });
const comments = table<CommentRow>("comments", { key: "id" });
const route = localTable<RouteRow>("route", { key: "id" });
const draft = localTable<DraftRow>("draft", { key: "id" });

const todosWithComments = defineView({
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
            .where(({ comments: comment }) => eq(comment.todoId, todo.id))
            .select(({ comments: comment }) => ({ id: comment.id, body: comment.body }))
            .orderBy(({ comments: comment }) => comment.id),
        ),
      }))
      .orderBy(({ todos: todo }) => todo.id),
});

const visibleTodos = defineView({
  name: "visibleTodos",
  tables: { todos },
  query: (q, t) =>
    q
      .from({ todos: t.todos })
      .where(({ todos: todo }) => eq(todo.done, false))
      .select(({ todos: todo }) => ({ id: todo.id, title: todo.title, done: todo.done })),
});

const pagedTodos = defineView({
  name: "pagedTodos",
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

const draftTodos = defineView({
  name: "draftTodos",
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

interface CommentViewRow {
  readonly id: string;
  readonly body: string;
}
interface TodoViewRow {
  readonly id: string;
  readonly title: string;
  readonly done: boolean;
  readonly comments: LiveStream<CommentViewRow>;
}

function renderTodoRow(
  entry: Accessor<Entry<TodoViewRow, unknown>>,
  key: string,
  onToggle: (id: string) => void,
) {
  const done = (): boolean => {
    const current = entry();
    return AsyncResult.isSuccess(current) ? current.value.done : false;
  };
  return h.li(
    [h.DataKey(key), h.Class(() => ({ row: true, done: done() }))],
    [
      h.matchEntry(entry, {
        onSuccess: (value, entryAccessor) => [
          h.button(
            [h.Type("button"), h.Class("toggle"), h.OnClick(() => onToggle(key))],
            [h.text(() => value().title)],
          ),
          h.small(
            [h.Class("state")],
            [h.text(() => (entryAccessor().waiting ? "saving…" : "saved"))],
          ),
          h.keyedList(untrack(() => value().comments), {
            tag: "ul",
            attrs: h.Class("comments"),
            render: (commentEntry) =>
              h.li(
                [],
                [
                  h.matchEntry(commentEntry, {
                    onSuccess: (commentValue) => h.text(() => commentValue().body),
                    onInitial: () => "…",
                    onFailure: () => "!",
                  }),
                ],
              ),
          }),
        ],
        onInitial: () => "…",
        onFailure: () => "!",
      }),
    ],
  );
}

let root: HTMLDivElement;
beforeEach(() => {
  document.body.innerHTML = "";
  root = document.createElement("div");
  document.body.appendChild(root);
});

describe("integration NFR-1, NFR-2, NFR-3", () => {
  it("50 rows × 10 comments: 1 subscription, 0 sibling renders, bounded cleanup", async () => {
    const initialTodos = Array.from({ length: 50 }, (_, i) => ({
      id: `t${String(i).padStart(2, "0")}`,
      projectId: "p1",
      title: `Todo ${i}`,
      done: false,
    }));
    const initialComments = initialTodos.flatMap((t) =>
      Array.from({ length: 10 }, (_, j) => ({
        id: `${t.id}-c${j}`,
        todoId: t.id,
        body: `Comment ${j} on ${t.id}`,
      })),
    );
    const harness = createMemoryHarness({
      views: [todosWithComments],
      tables: [todos, comments],
      initialData: { todos: initialTodos, comments: initialComments },
    });
    const mounted = harness.client.mount(todosWithComments);
    await harness.flush();

    expect(harness.server.stats().subscribeCount).toBe(1);
    expect(mounted.rows.keys().length).toBe(50);
    expect(mounted.stats().nestedStreams).toBe(50);
    expect(mounted.stats().nestedEntries).toBe(500);
    expect(mounted.stats().mirrorRows).toBe(50);

    const renderCounts = new Map<string, number>();
    const handle = mount(root, () =>
      h.keyedList(mounted.rows, {
        tag: "ul",
        attrs: h.Class("todo-list"),
        render: (entry, key) => {
          renderCounts.set(key, (renderCounts.get(key) ?? 0) + 1);
          return renderTodoRow(entry, key, (id) => {
            harness.client.tx.update(todos, id, (row) => ({ ...row, done: !row.done }));
          });
        },
      }),
    );
    expect(root.querySelectorAll(".todo-list > li").length).toBe(50);
    expect(root.querySelectorAll(".comments > li").length).toBe(500);
    expect(handle.stats()).toEqual({ lists: 51, slots: 550 });
    expect(activeKeyedListCount()).toBe(51);
    expect(renderCounts.size).toBe(50);
    expect([...renderCounts.values()].every((n) => n === 1)).toBe(true);

    const button = root.querySelector('[data-key="t07"] .toggle') as HTMLButtonElement;
    // Spy on mounted.rows.keys() to verify DOM keyedList skips O(n) key-list reconciliation on in-place updates!
    let keysCalls = 0;
    const origKeys = mounted.rows.keys.bind(mounted.rows);
    (mounted.rows as any).keys = () => {
      keysCalls++;
      return origKeys();
    };
    button.dispatchEvent(new Event("click", { bubbles: true }));

    const optimistic = mounted.rows.get("t07")!;
    expect(AsyncResult.isSuccess(optimistic) && optimistic.waiting).toBe(true);
    expect(renderCounts.get("t07")).toBe(1);
    expect(renderCounts.size).toBe(50);
    const domRow = root.querySelector('[data-key="t07"]')!;
    expect(domRow.classList.contains("done")).toBe(true);
    expect(domRow.querySelector(".state")!.textContent).toBe("saving…");

    await harness.flush();
    const confirmed = mounted.rows.get("t07")!;
    expect(AsyncResult.isSuccess(confirmed) && confirmed.waiting).toBe(false);
    expect(renderCounts.get("t07")).toBe(1);
    expect(renderCounts.size).toBe(50);
    expect(keysCalls).toBe(0);
    expect(domRow.querySelector(".state")!.textContent).toBe("saved");
    expect(root.querySelectorAll('[data-key="t00"] .comments > li').length).toBe(10);

    const nestedBefore = mounted.stats().nestedStreams;
    harness.server.delete(todos, "t05");
    await harness.flush();
    expect(root.querySelector('[data-key="t05"]')).toBeNull();
    expect(mounted.stats().nestedStreams).toBe(nestedBefore - 1);
    expect(mounted.stats().nestedEntries).toBe(490);
    expect(() => mounted.rows.get("t05")).not.toThrow();

    handle.unmount();
    expect(activeKeyedListCount()).toBe(0);
    expect(handle.stats()).toEqual({ lists: 0, slots: 0 });
    mounted.dispose();
    await harness.flush();
    expect(mounted.stats()).toMatchObject({
      active: false,
      entries: 0,
      visible: 0,
      nestedStreams: 0,
      nestedEntries: 0,
      mirrorRows: 0,
      resultRows: 0,
    });
    expect(harness.server.stats().activeCuts).toBe(0);
    await harness.dispose();
  });

  it("filtering to 0 rows returns arrangement entries and DOM slot map to 0", async () => {
    const harness = createMemoryHarness({
      views: [visibleTodos],
      tables: [todos],
      initialData: {
        todos: [
          { id: "a", projectId: "p", title: "A", done: false },
          { id: "b", projectId: "p", title: "B", done: false },
        ],
      },
    });
    const mounted = harness.client.mount(visibleTodos);
    await harness.flush();
    expect(mounted.rows.keys()).toEqual(["a", "b"]);

    const handle = mount(root, () =>
      h.keyedList(mounted.rows, {
        tag: "ul",
        render: (entry, key) =>
          h.li(
            [h.DataKey(key)],
            [
              h.matchEntry(entry, {
                onSuccess: (value) => h.text(() => value().title),
                onInitial: () => "?",
                onFailure: () => "!",
              }),
            ],
          ),
      }),
    );
    expect(handle.stats()).toEqual({ lists: 1, slots: 2 });

    harness.client.tx.update(todos, "a", (row) => ({ ...row, done: true }));
    harness.client.tx.update(todos, "b", (row) => ({ ...row, done: true }));
    await harness.flush();
    expect(mounted.rows.keys()).toEqual([]);
    expect(mounted.stats().entries).toBe(0);
    expect(mounted.stats().visible).toBe(0);
    expect(mounted.stats().mirrorRows).toBe(0);
    expect(mounted.stats().resultRows).toBe(0);
    expect(handle.stats()).toEqual({ lists: 1, slots: 0 });
    expect(root.querySelectorAll("li").length).toBe(0);

    handle.unmount();
    mounted.dispose();
    await harness.dispose();
  });

  it("local tables drive cut params; local tx commits synchronously (FR-5, FR-6, FR-9)", async () => {
    const harness = createMemoryHarness({
      views: [pagedTodos, draftTodos],
      tables: [todos, route, draft],
      initialData: {
        todos: [
          { id: "a1", projectId: "p1", title: "A1", done: false },
          { id: "b1", projectId: "p2", title: "B1", done: false },
        ],
      },
      localData: { route: [{ id: "r", projectId: "p1" }], draft: [] },
      localTables: [route, draft],
    });
    const mounted = harness.client.mount(pagedTodos);
    await harness.flush();
    expect(mounted.rows.keys()).toEqual(["a1"]);

    const routeCollection = harness.client.localTable(route)!;
    harness.client.tx.update(route, "r", (row) => ({ ...row, projectId: "p2" }));
    expect(routeCollection.get("r")?.projectId).toBe("p2");
    const waiting = mounted.rows.get("a1")!;
    expect(waiting.waiting).toBe(true);
    expect(mounted.rows.keys()).toEqual(["a1"]);
    await harness.flush();
    expect(mounted.rows.keys()).toEqual(["b1"]);
    const b1 = mounted.rows.get("b1")!;
    expect(b1.waiting).toBe(false);

    const draftMounted = harness.client.mount(draftTodos);
    await harness.flush();
    expect(draftMounted.rows.keys()).toEqual([]);
    harness.client.tx.insert(draft, { id: "b1", title: "Draft title" });
    expect(harness.client.localTable(draft)!.get("b1")?.title).toBe("Draft title");
    await harness.flush();
    const drafted = draftMounted.rows.get("b1")!;
    expect(AsyncResult.isSuccess(drafted) && drafted.value.title).toBe("Draft title");

    draftMounted.dispose();
    mounted.dispose();
    await harness.dispose();
  });
});

/** Real Node `http.get` SSE EventSourceLike so tests traverse real TCP + HTTP/SSE streaming without happy-dom fetch buffering. */
class HttpEventSource implements EventSourceLike {
  readonly listeners = new Map<string, Set<(e: any) => void>>();
  readyState = 0;
  private req?: http.ClientRequest;
  private closed = false;

  constructor(public readonly url: string) {
    this.req = http.get(
      this.url,
      { headers: { accept: "text/event-stream" } },
      (res) => {
        if (this.closed) {
          res.destroy();
          return;
        }
        if ((res.statusCode ?? 0) !== 200) {
          this.readyState = 2;
          this.emit("error", new Event("error"));
          res.resume();
          return;
        }
        this.readyState = 1;
        this.emit("open", {});
        let buffer = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          if (this.closed) return;
          buffer += chunk;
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
        });
        res.on("error", () => {
          if (!this.closed) this.emit("error", new Event("error"));
        });
      },
    );
    this.req.on("error", () => {
      if (!this.closed) this.emit("error", new Event("error"));
    });
  }

  private emit(type: string, event: any) {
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
    this.closed = true;
    this.readyState = 2;
    this.req?.destroy();
    this.listeners.clear();
  }
}

/** Real Node `http.request` POST helper matching the Fetch signature (bypasses happy-dom's Fetch task teardown). */
function nodeHttpFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const body = typeof init?.body === "string" ? init.body : "";
  const headers: Record<string, string> = {};
  if (init?.headers && typeof init.headers === "object" && !Array.isArray(init.headers)) {
    for (const [k, v] of Object.entries(init.headers as Record<string, string>)) headers[k] = v;
  }
  headers["content-length"] = String(Buffer.byteLength(body, "utf8"));
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: init?.method ?? "POST",
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.on("end", () => {
          resolve(
            new Response(Buffer.concat(chunks).toString("utf8"), {
              status: res.statusCode ?? 200,
            }),
          );
        });
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

async function waitUntil(pred: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function startHttpSseServer(handler: ReturnType<typeof createSseTransportHandler>) {
  const httpServer = http.createServer(async (req, res) => {
    const url = `http://127.0.0.1${req.url ?? "/"}`;
    const ac = new AbortController();
    res.on("close", () => ac.abort());

    let body: string | undefined;
    if (req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      body = Buffer.concat(chunks).toString("utf8");
    }

    const webReq = new Request(url, {
      method: req.method,
      headers: req.headers as Record<string, string>,
      body,
      signal: ac.signal,
    });
    const webRes = await handler.handle(webReq);
    res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
    if (!webRes.body) {
      res.end();
      return;
    }
    const reader = webRes.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(value);
      }
    } catch {
      /* client disconnected */
    } finally {
      res.end();
    }
  });

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
  const { port } = httpServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    close: () =>
      new Promise<void>((resolve) => {
        handler.close();
        httpServer.close(() => resolve());
      }),
  };
}

describe("end-to-end HTTP/SSE + DOM + shared arrangements + server aggregates + SSR", () => {
  it("runs two HTTP/SSE clients against one shared server arrangement with incremental updateParams and fine-grained DOM", async () => {
    const activeRoute = localSingleton("activeRoute", { projectId: "p1" });
    const projectTodos = defineView({
      name: "httpProjectTodos",
      tables: { todos, route: activeRoute },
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

    const sseHandler = createSseTransportHandler({ heartbeatMs: 0, cors: true });
    const server = createServer({
      transport: sseHandler.serverTransport,
      views: [projectTodos],
      tables: [todos],
      initialData: {
        todos: [
          { id: "a1", projectId: "p1", title: "Alpha 1", done: false },
          { id: "a2", projectId: "p1", title: "Alpha 2", done: false },
          { id: "b1", projectId: "p2", title: "Beta 1", done: false },
        ],
      },
    });
    const httpSrv = await startHttpSseServer(sseHandler);

    const transportA = createSseTransport({
      url: `${httpSrv.baseUrl}/events`,
      controlUrl: `${httpSrv.baseUrl}/control`,
      eventSourceCtor: HttpEventSource,
      fetch: nodeHttpFetch,
    });
    const transportB = createSseTransport({
      url: `${httpSrv.baseUrl}/events`,
      controlUrl: `${httpSrv.baseUrl}/control`,
      eventSourceCtor: HttpEventSource,
      fetch: nodeHttpFetch,
    });
    const clientA = createClient({
      transport: transportA,
      views: [projectTodos],
      localTables: [activeRoute],
    });
    const clientB = createClient({
      transport: transportB,
      views: [projectTodos],
      localTables: [activeRoute],
    });

    const mountA = clientA.mount(projectTodos);
    const mountB = clientB.mount(projectTodos);

    const rootA = document.createElement("div");
    const rootB = document.createElement("div");
    document.body.append(rootA, rootB);

    const renderCountsA = new Map<string, number>();
    const domA = mount(rootA, () =>
      h.list(mountA, {
        tag: "ul",
        render: (entry, key) => {
          renderCountsA.set(key, (renderCountsA.get(key) ?? 0) + 1);
          return h.li(
            [h.DataKey(key)],
            [
              h.matchEntry(entry, {
                onSuccess: (v, e) => [
                  h.span([h.Class("title")], [h.text(() => v().title)]),
                  h.span([h.Class("status")], [h.text(() => (e().waiting ? "saving" : "synced"))]),
                ],
                onInitial: () => "…",
                onFailure: () => "!",
              }),
            ],
          );
        },
      }),
    );
    const domB = mount(rootB, () =>
      h.list(mountB, {
        tag: "ul",
        render: (entry, key) =>
          h.li(
            [h.DataKey(key)],
            [
              h.matchEntry(entry, {
                onSuccess: (v) => h.span([h.Class("title")], [h.text(() => v().title)]),
                onInitial: () => "…",
                onFailure: () => "!",
              }),
            ],
          ),
      }),
    );

    await waitUntil(
      () =>
        rootA.querySelectorAll("li").length === 2 &&
        rootB.querySelectorAll("li").length === 2,
    );

    // Both HTTP/SSE clients share ONE server arrangement!
    expect(server.stats().activeCuts).toBe(2);
    expect(server.stats().sharedArrangements).toBe(1);
    expect(server.stats().arrangementBuilds).toBe(1);

    // Client A mutates a1 over HTTP POST -> optimistic DOM in A, live SSE update in BOTH A & B!
    const tx = clientA.tx.patch(todos, "a1", { title: "Alpha 1 (edited)" });
    expect(rootA.querySelector('[data-key="a1"] .title')?.textContent).toBe("Alpha 1 (edited)");
    expect(rootA.querySelector('[data-key="a1"] .status')?.textContent).toBe("saving");
    expect(renderCountsA.get("a1")).toBe(1);
    expect(renderCountsA.get("a2")).toBe(1);

    await tx.when("settled");
    await waitUntil(
      () =>
        rootA.querySelector('[data-key="a1"] .status')?.textContent === "synced" &&
        rootB.querySelector('[data-key="a1"] .title')?.textContent === "Alpha 1 (edited)",
    );
    expect(renderCountsA.get("a1")).toBe(1);
    expect(renderCountsA.get("a2")).toBe(1);

    // Client A switches p1 -> p2, then Client B switches p1 -> p2 (warm adoption & GC of p1!)
    clientA.singleton(activeRoute).set({ projectId: "p2" });
    await waitUntil(() => rootA.querySelector('[data-key="b1"]')?.textContent?.includes("Beta 1") === true);
    expect(server.stats().sharedArrangements).toBe(2);
    expect(server.stats().arrangementBuilds).toBe(2);

    clientB.singleton(activeRoute).set({ projectId: "p2" });
    await waitUntil(() => rootB.querySelector('[data-key="b1"]')?.textContent?.includes("Beta 1") === true);
    expect(server.stats().sharedArrangements).toBe(1);
    expect(server.stats().arrangementBuilds).toBe(2);

    // Client B leaves; Client A switches p2 -> p1 as sole owner -> IN-PLACE reactive param update (0 rebuilds!)
    domB.unmount();
    mountB.dispose();
    await waitUntil(() => server.stats().activeCuts === 1);
    clientA.singleton(activeRoute).set({ projectId: "p1" });
    await waitUntil(() => rootA.querySelectorAll("li").length === 2);
    expect(server.stats().arrangementBuilds).toBe(2);
    expect(server.stats().sharedArrangements).toBe(1);

    domA.unmount();
    mountA.dispose();
    await waitUntil(() => server.stats().activeCuts === 0);
    expect(server.stats().sharedArrangements).toBe(0);
    expect(activeKeyedListCount()).toBe(0);

    clientA.dispose();
    clientB.dispose();
    transportA.close();
    transportB.close();
    server.close();
    await httpSrv.close();
  });

  it("hydrates a server-side groupBy aggregate view from SSR and streams only group deltas to the DOM over HTTP/SSE", async () => {
    const dashboardView = defineView({
      name: "httpProjectCounts",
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
    expect(dashboardView.plan.serverAggregate).toBe(true);

    const seedTodos: TodoRow[] = [
      ...Array.from({ length: 70 }, (_, i) => ({
        id: `p1-${i}`,
        projectId: "p1",
        title: `P1 ${i}`,
        done: false,
      })),
      ...Array.from({ length: 70 }, (_, i) => ({
        id: `p2-${i}`,
        projectId: "p2",
        title: `P2 ${i}`,
        done: false,
      })),
      ...Array.from({ length: 60 }, (_, i) => ({
        id: `p3-${i}`,
        projectId: "p3",
        title: `P3 ${i}`,
        done: false,
      })),
    ];

    const sseHandler = createSseTransportHandler({ heartbeatMs: 0, cors: true });
    const server = createServer({
      transport: sseHandler.serverTransport,
      views: [dashboardView],
      tables: [todos],
      initialData: { todos: seedTodos },
    });

    // 1. SSR dehydrateCut sends ONLY 3 aggregated group rows (NOT 200 raw rows!)
    const ssrSnap = dehydrateCut(server, dashboardView);
    expect(Object.keys(ssrSnap.tables)).toEqual(["__agg:httpProjectCounts"]);
    expect(ssrSnap.tables["__agg:httpProjectCounts"]).toHaveLength(3);

    const httpSrv = await startHttpSseServer(sseHandler);
    const transport = createSseTransport({
      url: `${httpSrv.baseUrl}/events`,
      controlUrl: `${httpSrv.baseUrl}/control`,
      eventSourceCtor: HttpEventSource,
      fetch: nodeHttpFetch,
    });
    const frames: number[] = [];
    const client = createClient({
      transport,
      views: [dashboardView],
      onEvent: (ev) => {
        if (ev.type === "cut:frame") frames.push(ev.deltaCount);
      },
    });
    hydrateClient(client, ssrSnap);

    const mounted = client.mount(dashboardView);
    const renderCounts = new Map<string, number>();
    const handle = mount(root, () =>
      h.list(mounted, {
        tag: "ul",
        render: (entry, key) => {
          renderCounts.set(key, (renderCounts.get(key) ?? 0) + 1);
          return h.li(
            [h.DataKey(key)],
            [
              h.matchEntry(entry, {
                onSuccess: (v) =>
                  h.text(() => `${v().projectId}:${v().total}`),
                onInitial: () => "…",
                onFailure: () => "!",
              }),
            ],
          );
        },
      }),
    );

    // 2. Instant SSR first paint BEFORE live SSE frame arrives!
    expect(root.querySelector('[data-key="p1"]')?.textContent).toBe("p1:70");
    expect(root.querySelector('[data-key="p2"]')?.textContent).toBe("p2:70");
    expect(root.querySelector('[data-key="p3"]')?.textContent).toBe("p3:60");

    // Wait for initial SSE frame to establish subscription
    await waitUntil(() => frames.length >= 1);
    const framesBeforeMut = frames.length;

    // 3. Mutate 1 raw row on the server (move p1-0 -> p2): ONLY p1 and p2 group deltas cross HTTP/SSE!
    server.update(todos, "p1-0", { id: "p1-0", projectId: "p2", title: "P1 0", done: false });
    await waitUntil(
      () =>
        root.querySelector('[data-key="p1"]')?.textContent === "p1:69" &&
        root.querySelector('[data-key="p2"]')?.textContent === "p2:71",
    );
    expect(root.querySelector('[data-key="p3"]')?.textContent).toBe("p3:60");
    // Only 1 incremental frame arrived with 4 group deltas (-p1:70, +p1:69, -p2:70, +p2:71) — never 200 raw rows!
    expect(frames.length).toBe(framesBeforeMut + 1);
    expect(frames[frames.length - 1]).toBeLessThanOrEqual(4);
    // Zero sibling DOM re-renders!
    expect(renderCounts.get("p1")).toBe(1);
    expect(renderCounts.get("p2")).toBe(1);
    expect(renderCounts.get("p3")).toBe(1);

    handle.unmount();
    mounted.dispose();
    await waitUntil(() => server.stats().activeCuts === 0);
    expect(server.stats().sharedArrangements).toBe(0);
    expect(activeKeyedListCount()).toBe(0);

    client.dispose();
    transport.close();
    server.close();
    await httpSrv.close();
  });
});
