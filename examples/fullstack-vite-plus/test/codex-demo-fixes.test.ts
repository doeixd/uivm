import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createMemoryUrlAdapter,
  type ClientMessage,
  type ServerMessage,
  type Transport,
} from "@doeixd/uivm/client";
import { flush, mount } from "@doeixd/uivm/dom";
import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
  D1ResultLike,
} from "@doeixd/uivm/drizzle";
import workerDefault, { ExpiringClientMap, PulseRoom } from "../cloudflare/worker.js";
import { onRequest as pagesProxyOnRequest } from "../functions/api/[[path]].js";
import { createPulseApp } from "../src/client/App.js";
import { createPulseRouter, pulseClientRouterDef, type AppControls } from "../src/client/router.js";
import { openPulseSqlite } from "../src/db/sqlite.js";
import { createPulseRuntime } from "../src/server/runtime.js";
import { pulseDb } from "../src/shared/tables.js";
import { issueDetailView } from "../src/shared/views.js";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface ControlledTransport {
  readonly client: Transport;
  readonly server: Transport;
  readonly sentByClient: ClientMessage[];
  readonly heldServerFrames: ServerMessage[];
  holdServerFrames: boolean;
  holdPredicate?: (msg: ServerMessage) => boolean;
  flushAll(): void;
  flushMatching(predicate: (msg: ServerMessage) => boolean): number;
  idle(): Promise<void>;
}

function createControlledTransport(): ControlledTransport {
  const clientListeners = new Set<(m: any) => void>();
  const serverListeners = new Set<(m: any) => void>();
  const sentByClient: ClientMessage[] = [];
  const heldServerFrames: ServerMessage[] = [];

  const deliverToClient = (msg: ServerMessage) => {
    for (const l of [...clientListeners]) l(msg);
  };

  const ctrl: ControlledTransport = {
    sentByClient,
    heldServerFrames,
    holdServerFrames: false,
    client: {
      send(msg: any) {
        sentByClient.push(msg as ClientMessage);
        queueMicrotask(() => {
          for (const l of [...serverListeners]) l(msg);
        });
      },
      onMessage(listener: (msg: any) => void) {
        clientListeners.add(listener);
        return () => clientListeners.delete(listener);
      },
    },
    server: {
      send(msg: any) {
        const sm = msg as ServerMessage;
        if (ctrl.holdServerFrames || ctrl.holdPredicate?.(sm)) {
          heldServerFrames.push(sm);
          return;
        }
        queueMicrotask(() => deliverToClient(sm));
      },
      onMessage(listener: (msg: any) => void) {
        serverListeners.add(listener);
        return () => serverListeners.delete(listener);
      },
    },
    flushAll() {
      const batch = heldServerFrames.splice(0, heldServerFrames.length);
      for (const msg of batch) deliverToClient(msg);
    },
    flushMatching(predicate: (msg: ServerMessage) => boolean) {
      const matched: ServerMessage[] = [];
      const remaining: ServerMessage[] = [];
      for (const msg of heldServerFrames) {
        if (predicate(msg)) matched.push(msg);
        else remaining.push(msg);
      }
      heldServerFrames.length = 0;
      heldServerFrames.push(...remaining);
      for (const msg of matched) deliverToClient(msg);
      return matched.length;
    },
    async idle() {
      for (let i = 0; i < 20; i++) {
        await Promise.resolve();
      }
    },
  };

  return ctrl;
}

/** Lightweight in-memory Cloudflare D1 mock backed by `node:sqlite` for testing `PulseRoom` end-to-end. */
function createSqliteD1Mock(): { db: D1DatabaseLike; close(): void } {
  const sqlite = new DatabaseSync(":memory:");
  type MockStmt = D1PreparedStatementLike & { readonly __sql: string; readonly __bound: unknown[] };
  const makeStmt = (sql: string, bound: unknown[] = []): MockStmt => ({
    __sql: sql,
    __bound: bound,
    bind(...values: unknown[]) {
      return makeStmt(sql, values);
    },
    async all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
      const stmt = sqlite.prepare(sql);
      const rows = stmt.all(...(bound as any[])) as T[];
      return { success: true, results: rows };
    },
    async run(): Promise<D1ResultLike<unknown>> {
      const stmt = sqlite.prepare(sql);
      stmt.run(...(bound as any[]));
      return { success: true, results: [] };
    },
  });

  const db: D1DatabaseLike = {
    prepare(query: string) {
      return makeStmt(query);
    },
    async batch<T = unknown>(
      statements: readonly D1PreparedStatementLike[],
    ): Promise<readonly D1ResultLike<T>[]> {
      const out: D1ResultLike<T>[] = [];
      for (const s of statements) {
        const ms = s as MockStmt;
        if (/^\s*SELECT\b/i.test(ms.__sql)) {
          out.push(await ms.all<T>());
        } else {
          out.push((await ms.run()) as D1ResultLike<T>);
        }
      }
      return out;
    },
    async exec(query: string) {
      sqlite.exec(query);
    },
  };

  return {
    db,
    close: () => sqlite.close(),
  };
}

describe("Codex demo fixes regression suite (Pulse UI, SQLite, Cloudflare Worker & Proxy)", () => {
  const dirs: string[] = [];
  const cleanups: Array<() => void> = [];
  const origIO = globalThis.IntersectionObserver;

  afterEach(() => {
    globalThis.IntersectionObserver = origIO;
    vi.restoreAllMocks();
    document.body.innerHTML = "";
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  function setupApp(
    initialUrl = "/projects/p-core/issues",
    opts?: {
      configureTransport?: (transport: ControlledTransport) => void;
      controls?: AppControls;
    },
  ) {
    const dir = mkdtempSync(join(tmpdir(), "uivm-codex-demo-"));
    dirs.push(dir);
    const runtime = createPulseRuntime({ dbPath: join(dir, "pulse.sqlite") });
    const transport = createControlledTransport();
    opts?.configureTransport?.(transport);
    const unbind = runtime.server.attachTransport(transport.server);
    const client = pulseDb.createClient({
      transport: transport.client,
      views: pulseClientRouterDef.views,
      persist: false,
    });
    const urlAdapter = createMemoryUrlAdapter(initialUrl);
    const router = createPulseRouter(client, undefined, urlAdapter);
    const controls: AppControls = opts?.controls ?? {
      setOnline: () => {},
      setRole: async () => {},
    };
    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, () => createPulseApp(client, router, controls));

    const dispose = () => {
      handle.unmount();
      router.dispose();
      client.dispose();
      unbind();
      runtime.close();
    };
    cleanups.push(dispose);

    return { runtime, transport, client, router, urlAdapter, container, dispose };
  }

  it("1. P0: Project A form submission during 150ms transition hold to Project B writes strictly to Project A (not B)", async () => {
    const env = setupApp("/projects/p-core/issues");
    await env.transport.idle();
    await wait(40);
    flush();

    expect(env.container.querySelectorAll("[data-issue-row]").length).toBe(25);

    // Hold server frames and start navigating to Project B (`p-ssr`).
    // During the 150ms hold, router.params().projectId is ALREADY "p-ssr" while Project A is still visible!
    env.transport.holdServerFrames = true;
    void env.router.navigate("issues", { projectId: "p-ssr" });
    await env.transport.idle();
    flush();

    expect(env.router.params().projectId).toBe("p-ssr");

    // Hidden projectId input on the visible Project A form MUST stay pinned to "p-core"!
    const hiddenProjectInput = env.container.querySelector(
      'input[type="hidden"][name="projectId"]',
    ) as HTMLInputElement;
    expect(hiddenProjectInput.value).toBe("p-core");

    // Submit single issue AND batch-with-note during the transition hold
    const input = env.container.querySelector("[data-new-issue-input]") as HTMLInputElement;
    input.value = "Created on A during hold";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    (env.container.querySelector("[data-create-issue]") as HTMLButtonElement).click();
    flush();

    input.value = "Batch on A during hold";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    (env.container.querySelector("[data-create-batch]") as HTMLButtonElement).click();
    flush();

    // Release server frames and let mutations commit
    env.transport.holdServerFrames = false;
    env.transport.flushAll();
    await env.transport.idle();
    await wait(60);

    const allIssues = env.runtime.repo.loadAll().issues;
    const single = allIssues.find((i) => i.title === "Created on A during hold");
    const batched = allIssues.find((i) => i.title === "Batch on A during hold");
    expect(single).toBeDefined();
    expect(single!.projectId).toBe("p-core");
    expect(batched).toBeDefined();
    expect(batched!.projectId).toBe("p-core");
  });

  it("2. P0: A -> Load all -> B -> A within 150ms keeps spinner active and finishes Load all cleanly", async () => {
    const statsCutIds = new Set<string>();
    const env = setupApp("/projects/p-core/issues", {
      configureTransport: (transport) => {
        const origSend = transport.client.send.bind(transport.client);
        transport.client.send = (msg: any) => {
          if (msg?.type === "subscribe" && msg?.view === "projectStats") {
            statsCutIds.add(msg.cutId);
          }
          return origSend(msg);
        };
        transport.holdPredicate = (msg: any) =>
          typeof msg?.frame?.cutId === "string" && statsCutIds.has(msg.frame.cutId);
      },
    });

    await env.transport.idle();
    await wait(40);
    flush();

    // Hold server frames before clicking Load all
    env.transport.holdServerFrames = true;
    const loadAllBtn = env.container.querySelector("[data-load-all]") as HTMLButtonElement;
    loadAllBtn.click();
    flush();

    expect(loadAllBtn.textContent).toContain("Loading…");
    expect(loadAllBtn.disabled).toBe(true);

    // Navigate A -> B -> A within 150ms transition hold!
    void env.router.navigate("issues", { projectId: "p-ssr" });
    await env.transport.idle();
    flush();
    expect(env.router.params().projectId).toBe("p-ssr");

    void env.router.navigate("issues", { projectId: "p-core" });
    await env.transport.idle();
    flush();
    expect(env.router.params().projectId).toBe("p-core");

    // Spinner MUST still be active on Load all (NOT wiped by the transient B navigation!)
    expect(loadAllBtn.textContent).toContain("Loading…");
    expect(loadAllBtn.disabled).toBe(true);

    // Release non-stats frames and verify Load all finishes loading all 299 issues!
    env.transport.holdServerFrames = false;
    env.transport.flushMatching((m: any) => !statsCutIds.has(m?.frame?.cutId));
    for (let i = 0; i < 12; i++) {
      await env.transport.idle();
      await wait(25);
      flush();
      if (env.container.querySelector(".pagination-complete")) break;
    }

    expect(env.container.querySelectorAll("[data-issue-row]").length).toBe(299);
    expect(env.container.querySelector(".pagination-complete")?.textContent).toBe(
      "All issues loaded",
    );
  });

  it("3. P2-4 & Clear Cache guard: Clear Cache disconnects IntersectionObserver, resets visibility, and is disabled while writes are pending", async () => {
    let disconnectCount = 0;
    const observers: Array<{
      cb: (entries: Array<{ isIntersecting: boolean }>) => void;
      disconnected: boolean;
    }> = [];
    class MockIO {
      readonly rec: { cb: (entries: Array<{ isIntersecting: boolean }>) => void; disconnected: boolean };
      constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
        this.rec = { cb, disconnected: false };
        observers.push(this.rec);
      }
      observe() {}
      disconnect() {
        this.rec.disconnected = true;
        disconnectCount += 1;
      }
      unobserve() {}
    }
    globalThis.IntersectionObserver = MockIO as any;

    const env = setupApp("/projects/p-core/issues");
    await env.transport.idle();
    await wait(40);
    flush();

    expect(observers.length).toBeGreaterThan(0);
    const firstObserver = observers[observers.length - 1]!;
    firstObserver.cb([{ isIntersecting: true }]);
    await env.transport.idle();
    flush();

    // Hold server frames and start an optimistic mutation -> Clear Cache MUST be disabled!
    env.transport.holdServerFrames = true;
    const pendingTx = env.client.db.issues.patch("solid-5798", { title: "In-flight write test" });
    flush();

    const clearBtn = env.container.querySelector("[data-clear-cache]") as HTMLButtonElement;
    expect(clearBtn.disabled).toBe(true);

    // Finish the mutation -> Clear Cache becomes enabled again
    env.transport.holdServerFrames = false;
    env.transport.flushAll();
    await pendingTx.settled;
    await env.transport.idle();
    flush();
    expect(clearBtn.disabled).toBe(false);

    // Click Clear Cache -> pagination bar unmounts -> IntersectionObserver disconnects cleanly!
    const setLimitsBeforeClear = env.transport.sentByClient.filter((m) => m.type === "setLimit").length;
    clearBtn.click();
    flush();

    expect(firstObserver.disconnected).toBe(true);
    expect(disconnectCount).toBeGreaterThanOrEqual(1);

    // Late callback from the disconnected observer must be ignored
    firstObserver.cb([{ isIntersecting: true }]);
    await env.transport.idle();
    await wait(40);
    flush();

    // After re-hydration completes without a fresh intersection event on the new observer,
    // no spurious setLimit(50) prefetch should have fired!
    const setLimitsAfterClear = env.transport.sentByClient.filter((m) => m.type === "setLimit").length;
    expect(setLimitsAfterClear).toBe(setLimitsBeforeClear);
  });

  it("4. P0: sqlite.ts uses prepared scalar counts() without loadInitial() and server executes zero loadSubset rereads after loadInitial()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "uivm-sqlite-counts-"));
    dirs.push(dir);
    const dbPath = join(dir, "pulse.db");

    const repo = openPulseSqlite(dbPath);
    cleanups.push(() => repo.close());

    const loadInitialSpy = vi.spyOn(repo.persistence, "loadInitial");
    expect(repo.counts()).toEqual({ projects: 3, issues: 361, comments: 13 });
    expect(loadInitialSpy).not.toHaveBeenCalled();

    // Runtime passes ONLY `{ persist }` to createServer -> zero loadSubset scans on cut subscribe!
    const runtime = createPulseRuntime({ dbPath });
    cleanups.push(() => runtime.close());
    const loadSubsetSpy = vi.spyOn(runtime.repo.persistence, "loadSubset");

    const transport = createControlledTransport();
    const unbind = runtime.server.attachTransport(transport.server);
    cleanups.push(unbind);

    const client = pulseDb.createClient({
      transport: transport.client,
      views: pulseClientRouterDef.views,
      persist: false,
    });
    cleanups.push(() => client.dispose());

    const detail = client.mount(issueDetailView, {
      params: { projectId: "p-core", issueId: "solid-5798" },
    });
    cleanups.push(() => detail.dispose());
    await transport.idle();

    expect(detail.first()?.id).toBe("solid-5798");
    expect(loadSubsetSpy).not.toHaveBeenCalled();
  });

  it("5. P0/P1: PulseRoom isolates roles & delays per clientId, uses arrival-deadline FIFO without stacking, prevents overtaking, and sanitizes errors", async () => {
    // 5a. ExpiringClientMap enforces maxEntries & TTL eviction
    const map = new ExpiringClientMap<string>(2, 100);
    map.set("a", "1", 1000);
    map.set("b", "2", 1000);
    map.set("c", "3", 1000); // evicts LRU "a"
    expect(map.get("a", 1050)).toBeUndefined();
    expect(map.get("b", 1050)).toBe("2");
    expect(map.get("c", 1150)).toBeUndefined(); // TTL expired

    // 5b. Live PulseRoom with sqlite-backed D1 mock
    const d1 = createSqliteD1Mock();
    cleanups.push(() => d1.close());
    const room = new PulseRoom({}, { DB: d1.db, PULSE_ROOM: {} as any });
    cleanups.push(() => room.close());

    // Open SSE stream to observe @ack / @action frames
    const sseAbort = new AbortController();
    cleanups.push(() => sseAbort.abort());
    const sseRes = await room.fetch(
      new Request("https://pulse.example/api/uivm/events?clientId=client-a", {
        signal: sseAbort.signal,
      }),
    );
    expect(sseRes.status).toBe(200);

    const postControl = (body: unknown, clientHeader?: string) =>
      room.fetch(
        new Request("https://pulse.example/api/uivm/control", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(clientHeader ? { "x-pulse-client-id": clientHeader } : {}),
          },
          body: JSON.stringify(body),
        }),
      );

    // Client A switches to `member`; Client B stays default `admin`
    const switchRes = await postControl({
      type: "action",
      clientSeq: 1,
      clientId: "client-a",
      action: "demo.switchRole",
      input: { role: "member" },
    });
    expect(switchRes.status).toBe(200);

    // Verify health reports isolated roles per client
    const healthA = (await (
      await room.fetch(new Request("https://pulse.example/api/uivm/health?clientId=client-a"))
    ).json()) as { role: string };
    const healthB = (await (
      await room.fetch(new Request("https://pulse.example/api/uivm/health?clientId=client-b"))
    ).json()) as { role: string };
    expect(healthA.role).toBe("member");
    expect(healthB.role).toBe("admin");

    // Client A tries to delete solid-5798 -> MUST be denied (row remains in D1!)
    await postControl({
      type: "mutate",
      clientSeq: 2,
      clientId: "client-a",
      table: "issues",
      op: "delete",
      key: "solid-5798",
    });
    await wait(30);
    const afterADelete = await d1.db
      .prepare("SELECT id FROM issues WHERE id = ?")
      .bind("solid-5798")
      .all();
    expect(afterADelete.results?.length).toBe(1);

    // Client B deletes solid-5798 -> MUST SUCCEED because Client A's role did not leak to Client B!
    await postControl({
      type: "mutate",
      clientSeq: 1,
      clientId: "client-b",
      table: "issues",
      op: "delete",
      key: "solid-5798",
    });
    await wait(30);
    const afterBDelete = await d1.db
      .prepare("SELECT id FROM issues WHERE id = ?")
      .bind("solid-5798")
      .all();
    expect(afterBDelete.results?.length).toBe(0);

    // 5c. Arrival-deadline FIFO: 4 concurrent requests for Client A with 120ms delay finish
    // in ~120ms (NOT 4 * 120ms = 480ms cumulative stacking!) and Client B is unaffected!
    await postControl({
      type: "action",
      clientSeq: 3,
      clientId: "client-a",
      action: "demo.setApiDelay",
      input: { delayMs: 120 },
    });

    const t0 = Date.now();
    const completionOrder: number[] = [];
    const clientAPromises = [1, 2, 3, 4].map((idx) =>
      postControl({
        type: "subscribe",
        cutId: `cut:client-a:test:${idx}`,
        view: "allProjects",
        params: {},
      }).then((res) => {
        completionOrder.push(idx);
        return res;
      }),
    );

    // Client B fires concurrently with 0ms delay -> finishes immediately!
    const tB0 = Date.now();
    const bRes = await postControl({
      type: "subscribe",
      cutId: "cut:client-b:test:1",
      view: "allProjects",
      params: {},
    });
    const bElapsed = Date.now() - tB0;
    expect(bRes.status).toBe(200);
    expect(bElapsed).toBeLessThan(80);

    const aResponses = await Promise.all(clientAPromises);
    const aTotalElapsed = Date.now() - t0;
    for (const r of aResponses) expect(r.status).toBe(200);
    expect(completionOrder).toEqual([1, 2, 3, 4]);
    expect(aTotalElapsed).toBeGreaterThanOrEqual(95);
    expect(aTotalElapsed).toBeLessThan(340);

    // No overtaking when delay drops to 0 while an earlier request is queued:
    await postControl({
      type: "action",
      clientSeq: 4,
      clientId: "client-a",
      action: "demo.setApiDelay",
      input: { delayMs: 120 },
    });
    const orderAfterDrop: string[] = [];
    const queuedFirst = postControl({
      type: "subscribe",
      cutId: "cut:client-a:order:1",
      view: "allProjects",
      params: {},
    }).then((r) => {
      orderAfterDrop.push("first");
      return r;
    });
    // Lower delay to 0 immediately, then send a second request -> must NOT overtake `queuedFirst`!
    await postControl({
      type: "action",
      clientSeq: 5,
      clientId: "client-a",
      action: "demo.setApiDelay",
      input: { delayMs: 0 },
    });
    const queuedSecond = postControl({
      type: "subscribe",
      cutId: "cut:client-a:order:2",
      view: "allProjects",
      params: {},
    }).then((r) => {
      orderAfterDrop.push("second");
      return r;
    });
    const [r1, r2] = await Promise.all([queuedFirst, queuedSecond]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(orderAfterDrop).toEqual(["first", "second"]);

    // 5d. Sanitized Worker error responses (never leak stack traces!)
    const consoleErrSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const brokenEnv = {
      DB: d1.db,
      PULSE_ROOM: {
        idFromName() {
          return { toString: () => "broken" };
        },
        get() {
          return {
            async fetch() {
              throw new Error("SECRET_INTERNAL_STACK_TOKEN_XYZ");
            },
          };
        },
      },
    };
    const errRes = await workerDefault.fetch(
      new Request("https://pulse.example/api/uivm/health"),
      brokenEnv,
    );
    expect(errRes.status).toBe(500);
    const errBody = await errRes.text();
    expect(errBody).not.toContain("SECRET_INTERNAL_STACK_TOKEN_XYZ");
    expect(errBody).not.toContain("worker.ts");
    expect(JSON.parse(errBody)).toEqual({ ok: false, error: "Internal server error" });
    expect(consoleErrSpy).toHaveBeenCalled();

    // 5e. Pages proxy forwards request.signal, returns sanitized 502 on upstream failure, 499 on abort
    let capturedSignal: AbortSignal | undefined;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      capturedSignal = init?.signal ?? undefined;
      throw new Error("ECONNREFUSED secret-upstream-host");
    });
    const proxyAc = new AbortController();
    const proxy502 = await pagesProxyOnRequest({
      request: new Request("https://uivm-pulse-demo.pages.dev/api/uivm/health", {
        signal: proxyAc.signal,
      }),
    });
    expect(capturedSignal).toBe(proxyAc.signal);
    expect(proxy502.status).toBe(502);
    const proxy502Text = await proxy502.text();
    expect(proxy502Text).not.toContain("secret-upstream-host");
    expect(JSON.parse(proxy502Text)).toEqual({
      ok: false,
      error: "Upstream service unavailable",
    });

    // Client abort -> 499
    fetchSpy.mockImplementation(async () => {
      proxyAc.abort();
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      throw abortErr;
    });
    const proxy499 = await pagesProxyOnRequest({
      request: new Request("https://uivm-pulse-demo.pages.dev/api/uivm/events", {
        signal: proxyAc.signal,
      }),
    });
    expect(proxy499.status).toBe(499);
  });

  it("6. P1: Narrowed detail neighbor prefetch ([-1, 1]) and cross-project ownership enforcement on IssueDetailPage", async () => {
    const env = setupApp("/projects/p-core/issues/solid-5792");
    await env.transport.idle();
    await wait(50);
    flush();

    // Count distinct issueDetail subscriptions opened on idle detail page load:
    // current issue + [-1, +1] = at most 3 total (down from 33!).
    const detailSubIds = new Set(
      env.transport.sentByClient
        .filter((m): m is Extract<ClientMessage, { type: "subscribe" }> =>
          m.type === "subscribe" && m.view === "issueDetail",
        )
        .map((m) => {
          const entry = Object.entries(m.params).find(
            ([k]) => k === "issueId" || k.endsWith(".issueId"),
          );
          const vals = entry?.[1] as readonly unknown[] | undefined;
          return String(vals?.[0] ?? "");
        }),
    );
    expect(detailSubIds.size).toBeLessThanOrEqual(3);
    expect(detailSubIds.has("solid-5792")).toBe(true);

    // Pre-populate ui.previewIssue with a p-core issue, then deep-link to mismatched `/projects/p-ssr/issues/solid-5798`!
    env.client.db.ui.set({
      previewIssue: {
        id: "solid-5798",
        projectId: "p-core",
        key: "SOLID-5798",
        title: "Cross-project spoofed preview",
        status: "backlog",
        priority: "high",
        assignee: "Ada",
      },
    });
    await env.router.navigate("issueDetail", { projectId: "p-ssr", issueId: "solid-5798" });
    await env.transport.idle();
    await wait(50);
    flush();

    // Must render "Issue not found" — NEVER the p-core issue!
    expect(env.container.querySelector('[data-empty-state="issue-not-found"]')).toBeTruthy();
    expect(env.container.querySelector("[data-detail-title]")).toBeNull();
  });

  it("7. P1/P2: Draft isolation across projects/issues and generation-guarded optimistic delay updates", async () => {
    let resolveFirstDelay!: () => void;
    let rejectFirstDelay!: (err: Error) => void;
    let delayCall = 0;

    const env = setupApp("/projects/p-core/issues", {
      controls: {
        setOnline: () => {},
        setRole: async () => {},
        setApiDelay(ms: number) {
          delayCall += 1;
          if (delayCall === 1) {
            return new Promise<void>((res, rej) => {
              resolveFirstDelay = res;
              rejectFirstDelay = rej;
            });
          }
          return Promise.resolve().then(() => {
            void ms;
          });
        },
      },
    });
    await env.transport.idle();
    await wait(40);
    flush();

    // 7a. Issue draft on Project A (`p-core`) does NOT bleed into Project B (`p-ssr`)
    const inputA = env.container.querySelector("[data-new-issue-input]") as HTMLInputElement;
    inputA.value = "Draft strictly for Core";
    inputA.dispatchEvent(new Event("input", { bubbles: true }));
    flush();

    await env.router.navigate("issues", { projectId: "p-ssr" });
    await env.transport.idle();
    await wait(40);
    flush();
    const inputB = env.container.querySelector("[data-new-issue-input]") as HTMLInputElement;
    expect(inputB.value).toBe("");

    // Returning to Project A preserves Project A's draft
    await env.router.navigate("issues", { projectId: "p-core" });
    await env.transport.idle();
    await wait(40);
    flush();
    expect((env.container.querySelector("[data-new-issue-input]") as HTMLInputElement).value).toBe(
      "Draft strictly for Core",
    );

    // 7b. Comment draft on solid-5798 does NOT bleed into solid-5796
    await env.router.navigate("issueDetail", { projectId: "p-core", issueId: "solid-5798" });
    await env.transport.idle();
    await wait(40);
    flush();
    const commentInput1 = env.container.querySelector("[data-comment-input]") as HTMLInputElement;
    commentInput1.value = "Unfinished comment on 5798";
    commentInput1.dispatchEvent(new Event("input", { bubbles: true }));
    flush();

    await env.router.navigate("issueDetail", { projectId: "p-core", issueId: "solid-5796" });
    await env.transport.idle();
    await wait(40);
    flush();
    expect((env.container.querySelector("[data-comment-input]") as HTMLInputElement).value).toBe("");

    // 7c. Generation-guarded optimistic delay update: stale failure for 500ms must NOT overwrite newer 2000ms choice!
    const btn500 = env.container.querySelector('[data-api-delay="500"]') as HTMLButtonElement;
    const btn2000 = env.container.querySelector('[data-api-delay="2000"]') as HTMLButtonElement;
    btn500.click();
    flush();
    expect(env.client.db.runtime.get().apiDelayMs).toBe(500);

    btn2000.click();
    flush();
    await wait(10);
    expect(env.client.db.runtime.get().apiDelayMs).toBe(2000);

    // Now the stale 500ms request rejects late -> MUST NOT revert runtime.apiDelayMs from 2000 back to 0!
    rejectFirstDelay(new Error("Stale timeout"));
    void resolveFirstDelay;
    await wait(20);
    flush();
    expect(env.client.db.runtime.get().apiDelayMs).toBe(2000);

    // 7d. OverviewPage project creation failure keeps modal open with typed text and does NOT navigate
    await env.router.navigate("overview");
    await env.transport.idle();
    await wait(40);
    flush();

    // Force a server-side validation/conflict rejection by colliding with existing project slug/failure
    const origPersist = env.runtime.repo.persistence.persist.bind(env.runtime.repo.persistence);
    const persistSpy = vi
      .spyOn(env.runtime.repo.persistence, "persist")
      .mockImplementationOnce(() => {
        throw new Error("Simulated SQLite write error");
      });

    (env.container.querySelector("[data-open-project-modal]") as HTMLButtonElement).click();
    flush();
    const modalForm = document.body.querySelector("[data-project-modal]") as HTMLFormElement;
    const nameInput = modalForm.querySelector('input[type="text"]') as HTMLInputElement;
    nameInput.value = "Should Not Be Lost";
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    modalForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    flush();
    await env.transport.idle();
    await wait(60);
    flush();

    // Must remain on overview with modal still open and draft text preserved!
    expect(env.router.current().id).toBe("overview");
    expect(document.body.querySelector("[data-project-modal]")).toBeTruthy();
    expect(env.client.db.projectModal.get().name).toBe("Should Not Be Lost");
    persistSpy.mockImplementation(origPersist);
  });
});
