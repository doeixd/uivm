import { describe, expect, it } from "vitest";
import { eq } from "@tanstack/db";
import { AsyncResult, Cause, Option, clock as makeClock, type DeltaFrame } from "@doeixd/uivm-core";
import {
  PreloadScheduler,
  WarmError,
  createClient,
  createMemoryUrlAdapter,
  createOfflineTransport,
  createServer,
  defineDerivedView,
  defineSurface,
  defineView,
  localSingleton,
  table,
  view as buildView,
  type ClientMessage,
  type PreloadHandle,
  type SchedulerClock,
  type SchedulerCutRuntime,
  type ServerMessage,
  type Transport,
} from "../src/index.js";
import { defineRoute, defineRouter } from "../src/router.js";

// ---------------------------------------------------------------------------
// Deterministic Fake Clock + Controlled Transport Harness
// ---------------------------------------------------------------------------

interface FakeTimer {
  readonly id: number;
  readonly dueAt: number;
  readonly fn: () => void;
  cancelled: boolean;
}

class FakeClock implements SchedulerClock {
  private nowMs = 0;
  private seq = 0;
  private timers = new Map<number, FakeTimer>();
  private idleCallbacks = new Map<number, { fn: () => void; cancelled: boolean }>();

  now(): number {
    return this.nowMs;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.timers.set(id, { id, dueAt: this.nowMs + Math.max(0, ms), fn, cancelled: false });
    return id;
  }

  clearTimeout(handle: unknown): void {
    const t = this.timers.get(handle as number);
    if (t) {
      t.cancelled = true;
      this.timers.delete(handle as number);
    }
  }

  requestIdleCallback(
    fn: (deadline: { readonly didTimeout: boolean; timeRemaining(): number }) => void,
  ): unknown {
    const id = ++this.seq;
    this.idleCallbacks.set(id, {
      fn: () => fn({ didTimeout: false, timeRemaining: () => 50 }),
      cancelled: false,
    });
    return id;
  }

  cancelIdleCallback(handle: unknown): void {
    const item = this.idleCallbacks.get(handle as number);
    if (item) {
      item.cancelled = true;
      this.idleCallbacks.delete(handle as number);
    }
  }

  async flushMicrotasks(rounds = 12): Promise<void> {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  }

  async advanceBy(ms: number): Promise<void> {
    const target = this.nowMs + ms;
    while (true) {
      await this.flushMicrotasks();
      let next: FakeTimer | undefined;
      for (const t of this.timers.values()) {
        if (!t.cancelled && t.dueAt <= target) {
          if (!next || t.dueAt < next.dueAt || (t.dueAt === next.dueAt && t.id < next.id)) {
            next = t;
          }
        }
      }
      if (!next) break;
      this.timers.delete(next.id);
      this.nowMs = next.dueAt;
      next.fn();
      await this.flushMicrotasks();
    }
    this.nowMs = target;
    await this.flushMicrotasks();
  }

  async runIdleCallbacks(): Promise<void> {
    const items = [...this.idleCallbacks.entries()];
    this.idleCallbacks.clear();
    for (const [, item] of items) {
      if (!item.cancelled) item.fn();
    }
    await this.flushMicrotasks();
  }
}

interface ControlledTransport {
  readonly client: Transport;
  readonly server: Transport;
  readonly sentByClient: Array<ClientMessage & { readonly clientId?: string }>;
  holdServerFrames: boolean;
  readonly heldServerFrames: ServerMessage[];
  holdClientMessages: boolean;
  readonly heldClientMessages: ClientMessage[];
  throwOnSend?: (msg: ClientMessage) => Error | undefined;
  flushClientMessages(count?: number): void;
  flushServerFrames(count?: number): void;
  deliverCustomFrame(frame: DeltaFrame): void;
  setStatus(status: string): void;
  idle(): Promise<void>;
}

function createControlledTransport(): ControlledTransport {
  const clientListeners = new Set<(m: any) => void>();
  const serverListeners = new Set<(m: any) => void>();
  const statusListeners = new Set<(status: string) => void>();
  let currentStatus = "open";
  const sentByClient: Array<ClientMessage & { readonly clientId?: string }> = [];
  const heldServerFrames: ServerMessage[] = [];
  const heldClientMessages: ClientMessage[] = [];

  const ctrl: ControlledTransport = {
    sentByClient,
    holdServerFrames: false,
    heldServerFrames,
    holdClientMessages: false,
    heldClientMessages,
    client: {
      send(message: ClientMessage | ServerMessage) {
        const cm = message as ClientMessage & { readonly clientId?: string };
        const err = ctrl.throwOnSend?.(cm);
        if (err) throw err;
        sentByClient.push(cm);
        if (ctrl.holdClientMessages) {
          heldClientMessages.push(cm);
          return;
        }
        queueMicrotask(() => {
          for (const l of [...serverListeners]) l(cm);
        });
      },
      onMessage(listener: (m: any) => void) {
        clientListeners.add(listener);
        return () => clientListeners.delete(listener);
      },
      get status() {
        return currentStatus;
      },
      onStatusChange(listener: (s: string) => void) {
        statusListeners.add(listener);
        return () => statusListeners.delete(listener);
      },
    } as Transport,
    server: {
      send(message: ClientMessage | ServerMessage) {
        const sm = message as ServerMessage;
        if (ctrl.holdServerFrames) {
          heldServerFrames.push(sm);
          return;
        }
        queueMicrotask(() => {
          for (const l of [...clientListeners]) l(sm);
        });
      },
      onMessage(listener) {
        serverListeners.add(listener);
        return () => serverListeners.delete(listener);
      },
      status: "open",
    },
    flushClientMessages(count?: number) {
      const n = count ?? heldClientMessages.length;
      const batch = heldClientMessages.splice(0, n);
      for (const m of batch) {
        for (const l of [...serverListeners]) l(m);
      }
    },
    flushServerFrames(count?: number) {
      const n = count ?? heldServerFrames.length;
      const batch = heldServerFrames.splice(0, n);
      for (const m of batch) {
        for (const l of [...clientListeners]) l(m);
      }
    },
    deliverCustomFrame(frame: DeltaFrame) {
      for (const l of [...clientListeners]) l({ type: "frame", frame });
    },
    setStatus(status: string) {
      currentStatus = status;
      for (const l of [...statusListeners]) l(status);
    },
    async idle() {
      for (let i = 0; i < 30; i++) await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
      for (let i = 0; i < 20; i++) await Promise.resolve();
    },
  };
  return ctrl;
}

// ---------------------------------------------------------------------------
// Schema & Fixtures
// ---------------------------------------------------------------------------

interface IssueRow {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly seq: number;
  readonly status: "open" | "closed";
}

const issues = table<IssueRow>("issues", {
  kind: "server",
  getKey: (r) => r.id,
});

const routeState = localSingleton("route", { projectId: "p1" });

const paged25View = defineView(
  "paged25Warm",
  { issues, route: routeState },
  (q, { issues, route }) =>
    q
      .from({ i: issues })
      .innerJoin({ r: route }, ({ i, r }) => eq(i.projectId, r.projectId))
      .orderBy(({ i }) => i.seq, "asc")
      .limit(25)
      .select(({ i }) => ({
        id: i.id,
        projectId: i.projectId,
        title: i.title,
        seq: i.seq,
        status: i.status,
      })),
);

const paged100View = defineView(
  "paged100Warm",
  { issues, route: routeState },
  (q, { issues, route }) =>
    q
      .from({ i: issues })
      .innerJoin({ r: route }, ({ i, r }) => eq(i.projectId, r.projectId))
      .orderBy(({ i }) => i.seq, "asc")
      .limit(100)
      .select(({ i }) => ({
        id: i.id,
        projectId: i.projectId,
        title: i.title,
        seq: i.seq,
        status: i.status,
      })),
);

function makeIssues(projectId: string, n: number, startSeq = 1): IssueRow[] {
  const out: IssueRow[] = [];
  for (let i = 0; i < n; i++) {
    const seq = startSeq + i;
    out.push({
      id: `${projectId}-i${String(seq).padStart(3, "0")}`,
      projectId,
      title: `Issue ${projectId} #${seq}`,
      seq,
      status: seq % 2 === 0 ? "closed" : "open",
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Mounted-window warming, true priority promotion & Codex audit invariants", () => {
  it("1. warmWindow() warms hidden buffer behind 25-row cap with expanding() === false, instant 0-wire loadMore(), and cancel() never disposes view", async () => {
    const clock = new FakeClock();
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [issues],
      views: [paged25View],
      initialData: { issues: makeIssues("p1", 120) },
    });
    const client = createClient({
      transport: transport.client,
      views: [paged25View],
      localTables: [routeState],
      scheduler: { clock, background: { concurrency: 1, chunkSize: 25, resumeDelayMs: 0 } },
    });

    // Forward through Surface wrapNoopDispose, DerivedView, and bound refinement!
    const derivedView = defineDerivedView({ name: "derivedPaged25", from: paged25View });
    const surf = defineSurface({ views: { list: paged25View, derived: derivedView } }, () => null);
    const resolved = surf.resolve(client);
    const list = resolved.req.views.list;
    const derived = resolved.req.views.derived;
    const refined = buildView({ from: list, filter: () => true });

    await transport.idle();
    expect(list.count()).toBe(25);
    expect(list.expanding?.()).toBe(false);
    expect(list.hasMore()).toBe(true);

    // Hold server frames to inspect chunk-by-chunk warming (25 -> 50 -> 75 -> 100)
    transport.holdServerFrames = true;
    const warm = list.warmWindow({ maxRows: 100, chunkSize: 25, priority: "background" });
    await clock.flushMicrotasks();

    expect(warm.status().state).toBe("running");
    expect(list.expanding?.()).toBe(false);
    expect(list.count()).toBe(25);
    expect(client.inspect().scheduler.inFlightCount).toBe(1);

    // Deliver chunk 1 (50) & chunk 2 (75)
    expect(transport.heldServerFrames.length).toBe(1);
    expect(transport.heldServerFrames[0]!.frame.windowReady?.appliedLimit).toBe(50);
    transport.flushServerFrames(1);
    await clock.flushMicrotasks();
    expect(list.count()).toBe(25);
    expect(list.expanding?.()).toBe(false);
    expect(list.windowLimit()).toBe(25);

    expect(transport.heldServerFrames.length).toBe(1);
    expect(transport.heldServerFrames[0]!.frame.windowReady?.appliedLimit).toBe(75);
    transport.flushServerFrames(1);
    await clock.flushMicrotasks();
    expect(list.count()).toBe(25);
    expect(list.expanding?.()).toBe(false);

    // Chunk 3 (100) is in flight -> cancel warmWindow!
    // Must stop further chunks, release grant, and NEVER dispose the mounted foreground view!
    warm.cancel("user-scrolled-away");
    expect(await warm.done).toEqual({ state: "cancelled", reason: "user-scrolled-away" });
    expect(client.inspect().scheduler.inFlightCount).toBe(0);
    expect(list.stats().active).toBe(true);
    expect(list.count()).toBe(25);

    // Instant 0-wire synchronous loadMore(25) x2 reveals the 50 already-buffered rows!
    transport.holdServerFrames = false;
    transport.flushServerFrames();
    await transport.idle();

    const setLimitsBefore = transport.sentByClient.filter((m) => m.type === "setLimit").length;
    list.loadMore(25);
    expect(list.count()).toBe(50);
    expect(list.expanding?.()).toBe(false);
    expect(transport.sentByClient.filter((m) => m.type === "setLimit").length).toBe(setLimitsBefore);

    list.loadMore(25);
    expect(list.count()).toBe(75);
    expect(list.expanding?.()).toBe(false);
    expect(transport.sentByClient.filter((m) => m.type === "setLimit").length).toBe(setLimitsBefore);

    // Verify warmWindow forwarded through derived & bound refinement reaches server exhaustion (120 rows)!
    const warmAll = derived.warmWindow({ maxRows: 200, chunkSize: 50, priority: "background" });
    await clock.flushMicrotasks();
    await transport.idle();
    expect(await warmAll.done).toEqual({ state: "completed", reason: "exhausted" });
    expect(list.count()).toBe(75);
    expect(list.hasMore()).toBe(true);
    expect(client.inspect().scheduler.inFlightCount).toBe(0);

    // Bound refinement warmWindow sees already-exhausted state & settles immediately
    const warmRefined = refined.warmWindow({ maxRows: 200 });
    expect(await warmRefined.done).toEqual({ state: "completed", reason: "exhausted" });

    // Revealing remaining buffered rows synchronously with 0 wire calls
    const setLimitsAfterWarm = transport.sentByClient.filter((m) => m.type === "setLimit").length;
    list.loadMore(50);
    expect(list.count()).toBe(120);
    expect(list.hasMore()).toBe(false);
    expect(transport.sentByClient.filter((m) => m.type === "setLimit").length).toBe(setLimitsAfterWarm);

    refined.dispose();
    resolved.dispose();
    client.dispose();
    server.close();
  });

  it("2. true wire priority promotion: hover/click upgrades in-flight background window via setPriority('user-visible') without duplicate setLimit, and higher target sends next monotonic requestId", async () => {
    const clock = new FakeClock();
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [issues],
      views: [paged25View],
      initialData: { issues: makeIssues("p1", 120) },
    });
    const client = createClient({
      transport: transport.client,
      views: [paged25View],
      localTables: [routeState],
      scheduler: { clock, background: { concurrency: 1, chunkSize: 25, resumeDelayMs: 0 } },
    });

    const mounted = client.mount(paged25View, { params: { projectId: "p1" } });
    await transport.idle();
    expect(mounted.count()).toBe(25);

    // A) Background warmWindow dispatches setLimit(50, priority: "background", reqId: R)
    transport.holdServerFrames = true;
    const warm = mounted.warmWindow({ maxRows: 100, chunkSize: 25, priority: "background" });
    await clock.flushMicrotasks();

    const setLimits1 = transport.sentByClient.filter((m) => m.type === "setLimit");
    expect(setLimits1.length).toBe(1);
    const bgReq = setLimits1[0] as Extract<ClientMessage, { type: "setLimit" }>;
    expect(bgReq.limit).toBe(50);
    expect(bgReq.priority).toBe("background");

    // Hover calls prefetchMore(25, { priority: "user-visible" }) targeting 50 (already covered by in-flight bg request!)
    // MUST send setPriority("user-visible") WITHOUT issuing a duplicate setLimit!
    mounted.prefetchMore(25, { priority: "user-visible" });
    expect(transport.sentByClient.filter((m) => m.type === "setLimit").length).toBe(1);
    const promotedMsgs = transport.sentByClient.filter(
      (m) => m.type === "setPriority" && m.cutId === mounted.cutId && m.priority === "user-visible",
    );
    expect(promotedMsgs.length).toBe(1);

    // Deliver the 50-row response -> cancel warm BEFORE chunk 2 (75) dispatches, then reveal 50!
    warm.cancel();
    transport.flushServerFrames(1);
    await clock.flushMicrotasks();
    expect(mounted.count()).toBe(25); // still capped at 25 until loadMore
    mounted.loadMore(25);
    expect(mounted.count()).toBe(50);

    // B) Direct background prefetchMore(25, { priority: "background" }) -> target 75,
    //    then loadMore(25) promotes it on wire via setPriority("user-visible") without duplicate setLimit!
    const setLimitsBeforeB = transport.sentByClient.filter((m) => m.type === "setLimit").length;
    const priosBeforeB = transport.sentByClient.filter(
      (m) => m.type === "setPriority" && m.priority === "user-visible",
    ).length;
    mounted.prefetchMore(25, { priority: "background" });
    expect(transport.sentByClient.filter((m) => m.type === "setLimit").length).toBe(setLimitsBeforeB + 1);
    const req75 = transport.sentByClient.filter((m) => m.type === "setLimit").at(-1) as Extract<
      ClientMessage,
      { type: "setLimit" }
    >;
    expect(req75.limit).toBe(75);
    expect(req75.priority).toBe("background");

    mounted.loadMore(25);
    expect(mounted.expanding?.()).toBe(true);
    expect(transport.sentByClient.filter((m) => m.type === "setLimit").length).toBe(setLimitsBeforeB + 1);
    expect(
      transport.sentByClient.filter((m) => m.type === "setPriority" && m.priority === "user-visible").length,
    ).toBe(priosBeforeB + 1);

    // C) Calling loadMore(25) AGAIN (target 100 > in-flight 75) issues a higher setLimit(100) with strictly greater requestId!
    mounted.loadMore(25);
    const req100 = transport.sentByClient.filter((m) => m.type === "setLimit").at(-1) as Extract<
      ClientMessage,
      { type: "setLimit" }
    >;
    expect(req100.limit).toBe(100);
    expect(req100.priority).toBe("user-visible");
    expect(req100.requestId!).toBeGreaterThan(req75.requestId!);

    transport.holdServerFrames = false;
    transport.flushServerFrames();
    await transport.idle();
    expect(mounted.count()).toBe(100);
    expect(mounted.expanding?.()).toBe(false);

    mounted.dispose();
    client.dispose();
    server.close();
  });

  it("3. dispatch throw rollback releases background grant (inFlightCount === 0) so queued jobs keep making progress", async () => {
    const clock = new FakeClock();
    let calls = 0;
    const scheduler = new PreloadScheduler(
      {
        isOnline: () => true,
        hasForegroundLease: () => false,
        canonicalKey: (v, p) => `${v}:${JSON.stringify(p)}`,
        createWarmRuntime(view, params) {
          calls++;
          if (calls === 1) throw new Error("boom during createWarmRuntime");
          const rt: SchedulerCutRuntime = {
            cutId: `rt:${calls}`,
            view,
            remote: false,
            params: () => params,
            getParamEpoch: () => 0,
            confirmedRowCount: () => 5,
            windowLimit: () => 25,
            nextWindowRequestId: () => 1,
            requestWindowLimit() {},
            sendPriority() {},
            dispose() {},
          };
          return rt;
        },
      },
      { clock, background: { concurrency: 1, resumeDelayMs: 0 } },
    );

    const job1 = scheduler.schedulePreload(paged25View, { "route.projectId": ["p1"] }, { priority: "background", strategy: "eager" });
    const job2 = scheduler.schedulePreload(paged25View, { "route.projectId": ["p2"] }, { priority: "background", strategy: "eager" });
    await clock.flushMicrotasks();

    const r1 = await job1.done;
    expect(r1.state).toBe("failed");
    if (r1.state === "failed") {
      expect(r1.error).toBeInstanceOf(WarmError);
      expect(r1.error.message).toContain("boom");
    }
    expect(await job2.done).toEqual({ state: "completed", reason: "exhausted" });
    expect(scheduler.inspect().inFlightCount).toBe(0);

    scheduler.dispose();
  });

  it("4. P1-05 same-key parked replacement evicts prior cut cleanly (zero orphans after TTL), P2-01 parked demotes to background, P2-04 maxParked clamped, and legacy cancelPreload captures entry identity", async () => {
    const clock = new FakeClock();
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [issues],
      views: [paged25View],
      initialData: { issues: [...makeIssues("p1", 30), ...makeIssues("p2", 30), ...makeIssues("p3", 30)] },
    });
    const client = createClient({
      transport: transport.client,
      views: [paged25View],
      localTables: [routeState],
      scheduler: { clock, cache: { maxViews: 2 } },
    });

    // Park two distinct foreground mounts for the SAME key ("p1") -> second MUST evict/dispose the first!
    const m1 = client.mount(paged25View, { cutId: "same-key-1", params: { projectId: "p1" } });
    const m2 = client.mount(paged25View, { cutId: "same-key-2", params: { projectId: "p1" } });
    await transport.idle();

    client.park(m1, { ttlMs: 5_000 });
    // P2-01: Parking a foreground cut sends setPriority("background")
    expect(
      transport.sentByClient.some((m) => m.type === "setPriority" && m.cutId === "same-key-1" && m.priority === "background"),
    ).toBe(true);

    client.park(m2, { ttlMs: 5_000 });
    await transport.idle();
    // First parked cut must have been unsubscribed & disposed (not orphaned!)
    expect(transport.sentByClient.some((m) => m.type === "unsubscribe" && m.cutId === "same-key-1")).toBe(true);
    expect(client.inspect().scheduler.cache.parkedViews).toBe(1);

    // Advance past TTL -> zero orphaned cuts remain on client or server!
    await clock.advanceBy(5_001);
    await transport.idle();
    expect(client.inspect().scheduler.cache.parkedViews).toBe(0);
    expect(client.activeCuts()).toBe(0);
    expect(server.inspect().activeCuts.length).toBe(0);

    // P2-04: Explicit maxParked: 99 is clamped against global cache.maxViews (2)
    const a = client.mount(paged25View, { params: { projectId: "p1" } });
    const b = client.mount(paged25View, { params: { projectId: "p2" } });
    const c = client.mount(paged25View, { params: { projectId: "p3" } });
    await transport.idle();
    client.park(a, { ttlMs: 30_000, maxParked: 99 });
    client.park(b, { ttlMs: 30_000, maxParked: 99 });
    client.park(c, { ttlMs: 30_000, maxParked: 99 });
    expect(client.inspect().scheduler.cache.parkedViews).toBe(2);

    // Legacy cancelPreload captures entry identity so stale cancel closure cannot kill newer preload
    const cancelOld = client.preload(paged25View, { projectId: "p1" }, { ttlMs: 30_000 });
    await transport.idle();
    // Adopt the old preload, then create a fresh legacy preload at the same key
    const adopted = client.mount(paged25View, { params: { projectId: "p1" } });
    adopted.dispose();
    const cancelNew = client.preload(paged25View, { projectId: "p1" }, { ttlMs: 30_000 });
    await transport.idle();
    const unsubsBefore = transport.sentByClient.filter((m) => m.type === "unsubscribe").length;
    cancelOld(); // MUST be a no-op!
    expect(transport.sentByClient.filter((m) => m.type === "unsubscribe").length).toBe(unsubsBefore);
    cancelNew();
    expect(transport.sentByClient.filter((m) => m.type === "unsubscribe").length).toBe(unsubsBefore + 1);

    client.dispose();
    server.close();
  });

  it("5. P1-04 maxBufferedBytes oversized expansion settles cleanly with reason 'budget' without deadlocking queued job B", async () => {
    const clock = new FakeClock();
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [issues],
      views: [paged100View],
      initialData: { issues: [...makeIssues("p1", 120), ...makeIssues("p2", 20)] },
    });
    const client = createClient({
      transport: transport.client,
      views: [paged100View],
      localTables: [routeState],
      // 25 rows is ~6 KB (> 4_000 bytes), so Job A's chunk 1 alone exceeds maxBufferedBytes!
      scheduler: {
        clock,
        background: { concurrency: 1, chunkSize: 25, resumeDelayMs: 0, maxBufferedBytes: 4_000 },
      },
    });

    const jobA = client.preload(paged100View, { projectId: "p1" }, {
      priority: "background",
      strategy: "expand",
      chunkSize: 25,
      maxRows: 100,
    });
    const jobB = client.preload(paged100View, { projectId: "p2" }, {
      priority: "background",
      strategy: "expand",
      chunkSize: 10,
      maxRows: 10,
    });

    await clock.flushMicrotasks();
    await transport.idle();

    expect(await jobA.done).toEqual({ state: "completed", reason: "budget" });
    expect(jobA.status().reason).toBe("budget");
    // Queued job B MUST NOT deadlock — it dispatches and completes cleanly!
    expect(await jobB.done).toEqual({ state: "completed", reason: "target" });
    expect(jobB.status().loadedRows).toBe(10);
    expect(client.inspect().scheduler.inFlightCount).toBe(0);

    client.dispose();
    server.close();
  });

  it("6. P1-10 fractional maxRows: 25.5 & chunkSize: 12.9 terminate cleanly + no-progress guard stops clamped server loop", async () => {
    const clock = new FakeClock();
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [issues],
      views: [paged100View],
      initialData: { issues: makeIssues("p1", 80) },
    });
    const client = createClient({
      transport: transport.client,
      views: [paged100View],
      localTables: [routeState],
      scheduler: { clock, background: { concurrency: 1, resumeDelayMs: 0 } },
    });

    const fracJob = client.preload(paged100View, { projectId: "p1" }, {
      priority: "background",
      strategy: "expand",
      chunkSize: 12.9,
      maxRows: 25.5,
    });
    await clock.flushMicrotasks();
    await transport.idle();

    expect(await fracJob.done).toEqual({ state: "completed", reason: "target" });
    expect(fracJob.status().loadedRows).toBe(25);
    expect(fracJob.status().chunks).toBeLessThanOrEqual(3);
    expect(client.inspect().scheduler.inFlightCount).toBe(0);

    // No-progress guard: buggy server returning same appliedLimit=25 with hasMore=true on subsequent chunk
    let reqSeq = 1;
    const scheduler = new PreloadScheduler(
      {
        isOnline: () => true,
        hasForegroundLease: () => false,
        canonicalKey: (v, p) => `${v}:${JSON.stringify(p)}`,
        createWarmRuntime(view, params, opts) {
          const cutId = "clamped-cut";
          const rt: SchedulerCutRuntime = {
            cutId,
            view,
            remote: true,
            params: () => params,
            getParamEpoch: () => 0,
            confirmedRowCount: () => 25,
            windowLimit: () => 25,
            nextWindowRequestId: () => ++reqSeq,
            requestWindowLimit(_limit, requestId) {
              queueMicrotask(() => {
                scheduler.onFrameApplied(cutId, {
                  cutId,
                  watermark: 2n,
                  deltas: [],
                  windowReady: { requestId, appliedLimit: 25, hasMore: true, exhausted: false },
                });
              });
            },
            sendPriority() {},
            dispose() {},
          };
          queueMicrotask(() => {
            scheduler.onFrameApplied(cutId, {
              cutId,
              watermark: 1n,
              deltas: [],
              capabilities: ["scheduledWindowsV1"],
              windowReady: { requestId: opts.window!.requestId, appliedLimit: 25, hasMore: true, exhausted: false },
            });
          });
          return rt;
        },
      },
      { clock, background: { concurrency: 1, resumeDelayMs: 0 } },
    );

    const clampedJob = scheduler.schedulePreload(paged100View, { "route.projectId": ["p1"] }, {
      priority: "background",
      strategy: "expand",
      chunkSize: 25,
      maxRows: 100,
    });
    await clock.flushMicrotasks();
    expect(await clampedJob.done).toEqual({ state: "completed", reason: "exhausted" });
    expect(scheduler.inspect().inFlightCount).toBe(0);

    scheduler.dispose();
    client.dispose();
    server.close();
  });

  it("7. P1-01 sync.ts preserves { limit, requestId } fence across reconnect so chunked preloads never strand inFlightCount, and forwards resetSession()", async () => {
    const clock = new FakeClock();
    const transport = createControlledTransport();
    let baseResetCalled = 0;
    const baseWithReset = Object.assign(transport.client, {
      resetSession() {
        baseResetCalled++;
      },
    });
    const offline = createOfflineTransport(baseWithReset, { autoDetectOnline: false });
    const server = createServer({
      transport: transport.server,
      tables: [issues],
      views: [paged100View],
      initialData: { issues: makeIssues("p1", 120) },
    });
    const client = createClient({
      transport: offline,
      views: [paged100View],
      localTables: [routeState],
      scheduler: { clock, background: { concurrency: 1, chunkSize: 25, resumeDelayMs: 0 } },
    });

    // Hold server frames so chunk 1 (25) confirms, then chunk 2 (50, requestId: 2) is dropped offline!
    transport.holdServerFrames = true;
    const warm = client.preload(paged100View, { projectId: "p1" }, {
      priority: "background",
      strategy: "expand",
      chunkSize: 25,
      maxRows: 75,
    });
    await clock.flushMicrotasks();
    // Deliver chunk 1 (25)
    transport.flushServerFrames(1);
    await clock.flushMicrotasks();
    expect(warm.status().loadedRows).toBe(25);
    expect(client.inspect().scheduler.inFlightCount).toBe(1);

    // Drop the in-flight chunk 2 frame and disconnect!
    transport.heldServerFrames.length = 0;
    offline.setOnline(false);
    await clock.flushMicrotasks();

    // Reconnect: offline transport MUST replay subscribe with `window: { requestId: 2, limit: 50 }` atomically!
    const sentBeforeReconnect = transport.sentByClient.length;
    transport.holdServerFrames = false;
    offline.setOnline(true);
    await clock.flushMicrotasks();
    await transport.idle();

    const replayedSub = transport.sentByClient
      .slice(sentBeforeReconnect)
      .find((m): m is Extract<ClientMessage, { type: "subscribe" }> => m.type === "subscribe");
    expect(replayedSub?.window).toEqual({ requestId: 2, limit: 50 });

    expect(await warm.done).toEqual({ state: "completed", reason: "target" });
    expect(warm.status().loadedRows).toBe(75);
    expect(client.inspect().scheduler.inFlightCount).toBe(0);

    // Verify resetSession() resets client.lastWatermark to 0n and forwards to base transport!
    expect(client.lastWatermark).toBeGreaterThanOrEqual(0n);
    client.resetSession();
    expect(baseResetCalled).toBe(1);
    expect(client.lastWatermark).toBe(0n);

    client.dispose();
    offline.close();
    server.close();
  });

  it("8. P1-08 router blocker sync throw & superseded async rejection hold ownership + P1-09 route.prefetch not promoted to critical + params hold reason & @controlError cleanup", async () => {
    const clock = new FakeClock();
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [issues],
      views: [paged25View],
      initialData: { issues: [...makeIssues("p1", 30), ...makeIssues("p2", 30)] },
    });
    const client = createClient({
      transport: transport.client,
      views: [paged25View],
      localTables: [routeState],
      scheduler: { clock, background: { concurrency: 1, resumeDelayMs: 0 } },
    });

    // Param update hold reason is "params" (not "foreground-subscribe") and @controlError releases holds
    const m = client.mount(paged25View, { params: { projectId: "p1" } });
    await transport.idle();
    transport.holdServerFrames = true;
    m.updateParams({ "route.projectId": ["p2"] });
    expect(client.inspect().scheduler.activeHoldReasons).toContain("params");

    // Emit @controlError frame -> releases param hold cleanly!
    transport.deliverCustomFrame({
      cutId: "@controlError",
      watermark: 0n,
      deltas: [
        {
          path: [m.cutId, "updateParams"],
          value: AsyncResult.fail(new Error("403 forbidden"), { waiting: false, previousSuccess: Option.none() }),
          weight: -1,
          clock: makeClock(0n, 0),
        },
      ],
    });
    expect(client.inspect().scheduler.holdCount).toBe(0);
    transport.holdServerFrames = false;
    transport.heldServerFrames.length = 0;
    m.dispose();
    await transport.idle();

    // Router P1-08 & P1-09
    const routerDef = defineRouter({
      routes: [
        defineRoute({
          id: "home",
          path: "/",
          prefetch: () => [{ view: paged25View, params: { projectId: "p2" }, priority: "background", strategy: "eager" }],
        }),
        defineRoute({ id: "a", path: "/a" }),
        defineRoute({ id: "b", path: "/b" }),
      ],
    });
    const adapter = createMemoryUrlAdapter("/");
    // P1-09: Creating router inside withPriority("critical") must NOT promote background route.prefetch to critical!
    transport.holdServerFrames = true;
    const router = client.withPriority("critical", () =>
      routerDef.createClientRouter(client, { adapter }),
    );
    await clock.flushMicrotasks();
    const specJob = client.inspect().scheduler.jobs[0];
    expect(specJob?.effectivePriority).toBe("background");
    transport.holdServerFrames = false;
    transport.flushServerFrames();
    await transport.idle();

    // P1-08A: Sync throwing blocker releases navigation hold cleanly
    const unsubSyncThrow = router.block(() => {
      throw new Error("sync blocker boom");
    });
    router.navigate("a");
    expect(router.current().id).toBe("home");
    expect(client.inspect().scheduler.holdCount).toBe(0);
    unsubSyncThrow();

    // P1-08B: Superseded async blocker rejection MUST NOT steal nav #2's active navigation hold!
    let rejectNav1!: (e: Error) => void;
    let resolveNav2!: (v: boolean) => void;
    let blockerCalls = 0;
    const unsubAsync = router.block(() => {
      blockerCalls++;
      if (blockerCalls === 1) {
        return new Promise<boolean>((_, rej) => {
          rejectNav1 = rej;
        });
      }
      return new Promise<boolean>((res) => {
        resolveNav2 = res;
      });
    });

    router.navigate("a"); // nav #1 acquires hold
    expect(client.inspect().scheduler.holdCount).toBe(1);
    router.navigate("b"); // nav #2 supersedes nav #1 and acquires its own hold
    expect(client.inspect().scheduler.holdCount).toBe(1);

    // Nav #1 rejects AFTER nav #2 started -> nav #2's hold MUST remain active!
    rejectNav1(new Error("nav 1 failed"));
    await clock.flushMicrotasks();
    expect(client.inspect().scheduler.holdCount).toBe(1);
    expect(client.inspect().scheduler.activeHoldReasons).toContain("navigation");

    // Nav #2 resolves (allowed) -> commits "/b" and releases its hold cleanly!
    resolveNav2(false);
    await clock.flushMicrotasks();
    expect(router.current().id).toBe("b");
    expect(client.inspect().scheduler.holdCount).toBe(0);
    unsubAsync();

    router.dispose();
    client.dispose();
    server.close();
  });

  it("9. model-based randomized event-sequence invariant checker (250 steps)", async () => {
    const clock = new FakeClock();
    const bgConcurrency = 2;
    const cacheMaxViews = 3;

    // Seeded deterministic PRNG (Mulberry32)
    let seed = 0x5eed1234;
    const rand = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)]!;

    interface FakeRuntime extends SchedulerCutRuntime {
      disposed: boolean;
      epoch: number;
      reqSeq: number;
      limit?: number;
      confirmedLimit?: number;
      hasMore: boolean;
      pendingFrames: DeltaFrame[];
    }

    let online = true;
    let rtSeq = 0;
    const foregroundIds = new Set<string>();
    const allRuntimes = new Map<string, FakeRuntime>();
    const pendingFrames: DeltaFrame[] = [];

    const makeRuntime = (view: typeof paged100View, params: Record<string, readonly unknown[]>, initWindow?: { requestId: number; limit: number }): FakeRuntime => {
      const cutId = `sim:${++rtSeq}`;
      const rt: FakeRuntime = {
        cutId,
        view,
        remote: true,
        disposed: false,
        epoch: 0,
        reqSeq: initWindow?.requestId ?? 0,
        limit: initWindow?.limit ?? 25,
        confirmedLimit: undefined,
        hasMore: true,
        pendingFrames: [],
        params: () => params,
        getParamEpoch: () => rt.epoch,
        confirmedRowCount: () => rt.confirmedLimit ?? 0,
        windowLimit: () => rt.limit,
        confirmedWindowState: () => ({
          ...(rt.confirmedLimit !== undefined ? { confirmedLimit: rt.confirmedLimit } : {}),
          hasMore: rt.hasMore,
          hasConfirmedFrame: rt.confirmedLimit !== undefined,
          exhausted: !rt.hasMore && rt.confirmedLimit !== undefined,
        }),
        nextWindowRequestId: () => ++rt.reqSeq,
        requestWindowLimit(limit, requestId) {
          if (rt.disposed) return;
          rt.limit = limit > 0 ? limit : undefined;
          const applied = limit > 0 ? Math.min(limit, 80) : 80;
          const exhausted = applied >= 80;
          pendingFrames.push({
            cutId,
            watermark: BigInt(requestId),
            paramEpoch: rt.epoch,
            deltas: [],
            capabilities: ["scheduledWindowsV1"],
            windowReady: { requestId, appliedLimit: applied, hasMore: !exhausted, exhausted },
          });
        },
        requestHiddenWindowLimit(limit, requestId) {
          if (rt.disposed) return;
          const applied = Math.min(limit, 80);
          const exhausted = applied >= 80;
          pendingFrames.push({
            cutId,
            watermark: BigInt(requestId),
            paramEpoch: rt.epoch,
            deltas: [],
            capabilities: ["scheduledWindowsV1"],
            windowReady: { requestId, appliedLimit: applied, hasMore: !exhausted, exhausted },
          });
        },
        sendPriority() {},
        dispose() {
          rt.disposed = true;
          allRuntimes.delete(cutId);
        },
      };
      allRuntimes.set(cutId, rt);
      if (initWindow) {
        const applied = Math.min(initWindow.limit, 80);
        const exhausted = applied >= 80;
        pendingFrames.push({
          cutId,
          watermark: 1n,
          paramEpoch: 0,
          deltas: [],
          capabilities: ["scheduledWindowsV1"],
          windowReady: { requestId: initWindow.requestId, appliedLimit: applied, hasMore: !exhausted, exhausted },
        });
      } else {
        pendingFrames.push({
          cutId,
          watermark: 1n,
          paramEpoch: 0,
          deltas: [],
          hasMore: false,
          capabilities: ["scheduledWindowsV1"],
        });
      }
      return rt;
    };

    const scheduler = new PreloadScheduler(
      {
        isOnline: () => online,
        hasForegroundLease: (cutId) => foregroundIds.has(cutId),
        canonicalKey: (v, p) => `${v}:${JSON.stringify(p)}`,
        createWarmRuntime(view, params, opts) {
          if (rand() < 0.06) throw new Error("injected dispatch failure");
          return makeRuntime(view as typeof paged100View, params, opts.window);
        },
      },
      {
        clock,
        background: { concurrency: bgConcurrency, chunkSize: 20, resumeDelayMs: 50, maxBufferedBytes: 12_000 },
        cache: { maxViews: cacheMaxViews },
      },
    );

    const handles: PreloadHandle[] = [];
    const activeHolds: Array<() => void> = [];
    const fgRuntimes: FakeRuntime[] = [];
    const keys = ["p1", "p2", "p3", "p4", "p5"];
    const priorities = ["idle", "background", "user-visible", "critical"] as const;

    const assertInvariants = (step: number) => {
      const snap = scheduler.inspect();
      expect(snap.inFlightCount, `step ${step}: inFlightCount >= 0`).toBeGreaterThanOrEqual(0);
      expect(snap.inFlightCount, `step ${step}: inFlightCount <= bgConcurrency`).toBeLessThanOrEqual(bgConcurrency);
      expect(snap.cache.parkedViews, `step ${step}: parkedViews <= cacheMaxViews`).toBeLessThanOrEqual(cacheMaxViews);
      expect(snap.holdCount, `step ${step}: holdCount matches tracked`).toBe(activeHolds.length);
      const seenJobIds = new Set<string>();
      for (const j of snap.jobs) {
        expect(seenJobIds.has(j.id), `step ${step}: unique job id ${j.id}`).toBe(false);
        seenJobIds.add(j.id);
        expect(["queued", "running", "suspended"], `step ${step}: active job state`).toContain(j.status.state);
      }
      // Every foreground runtime must still be alive (never disposed by scheduler!)
      for (const rt of fgRuntimes) {
        expect(rt.disposed, `step ${step}: foreground runtime ${rt.cutId} never evicted`).toBe(false);
      }
    };

    for (let step = 0; step < 250; step++) {
      const op = Math.floor(rand() * 12);
      if (op === 0) {
        // Schedule preload (including occasional fractional maxRows/chunkSize)
        const k = pick(keys);
        const h = scheduler.schedulePreload(paged100View, { "route.projectId": [k] }, {
          priority: pick(priorities),
          strategy: rand() < 0.6 ? "expand" : "eager",
          chunkSize: rand() < 0.3 ? 15.7 : 20,
          maxRows: rand() < 0.3 ? 45.5 : 60,
          ttlMs: Math.floor(rand() * 400),
          ...(rand() < 0.2 ? { deadlineMs: 120 } : {}),
        });
        handles.push(h);
      } else if (op === 1) {
        // Mount or warmWindow on a foreground runtime
        if (fgRuntimes.length < 3 && rand() < 0.5) {
          const k = pick(keys);
          const outcome = scheduler.adoptForMount(paged100View, { "route.projectId": [k] });
          const rt = outcome.kind === "adopted-runtime"
            ? (outcome.runtime as FakeRuntime)
            : makeRuntime(paged100View, { "route.projectId": [k] }, { requestId: 1, limit: 25 });
          foregroundIds.add(rt.cutId);
          fgRuntimes.push(rt);
        } else if (fgRuntimes.length > 0) {
          const rt = pick(fgRuntimes);
          handles.push(
            scheduler.scheduleMountedWarm(rt, {
              maxRows: rand() < 0.3 ? 55.5 : 80,
              chunkSize: 20,
              priority: pick(["background", "idle"] as const),
            }),
          );
        }
      } else if (op === 2 && fgRuntimes.length > 0) {
        // Park or dispose a foreground runtime
        const idx = Math.floor(rand() * fgRuntimes.length);
        const [rt] = fgRuntimes.splice(idx, 1);
        foregroundIds.delete(rt!.cutId);
        scheduler.cancelBorrowedCut(rt!.cutId, "parked");
        if (rand() < 0.6) {
          scheduler.parkRuntime(rt!, 300, rand() < 0.5 ? 10 : undefined);
        } else {
          scheduler.unregisterCut(rt!.cutId);
          rt!.dispose();
        }
      } else if (op === 3 && pendingFrames.length > 0) {
        // Deliver a pending frame (or stale/rejected/unrelated frame)
        const idx = Math.floor(rand() * pendingFrames.length);
        const [frame] = pendingFrames.splice(idx, 1);
        const rt = allRuntimes.get(frame!.cutId);
        if (rt && frame!.windowReady && !frame!.windowReady.rejected) {
          rt.confirmedLimit = frame!.windowReady.appliedLimit;
          rt.hasMore = frame!.windowReady.hasMore;
        }
        scheduler.onFrameApplied(frame!.cutId, frame!);
      } else if (op === 4 && handles.length > 0) {
        // Pause / resume / cancel random handle
        const h = pick(handles);
        const sub = Math.floor(rand() * 3);
        if (sub === 0) h.pause();
        else if (sub === 1) h.resume();
        else h.cancel("fuzz");
      } else if (op === 5) {
        // Acquire or release hold
        if (activeHolds.length < 3 && rand() < 0.55) {
          activeHolds.push(scheduler.acquireHold("fuzz", "critical"));
        } else if (activeHolds.length > 0) {
          activeHolds.pop()!();
        }
      } else if (op === 6) {
        // Advance clock & run idle callbacks
        await clock.advanceBy(Math.floor(rand() * 150));
        if (rand() < 0.5) await clock.runIdleCallbacks();
      } else if (op === 7) {
        // Toggle online/offline
        online = !online;
        scheduler.onOnlineChange(online);
      } else if (op === 8 && allRuntimes.size > 0) {
        // Deliver unrelated live delta or stale requestId
        const rt = pick([...allRuntimes.values()]);
        scheduler.onFrameApplied(rt.cutId, {
          cutId: rt.cutId,
          watermark: 999n,
          deltas: [],
          ...(rand() < 0.5 ? { windowReady: { requestId: 99999, appliedLimit: 10, hasMore: true } } : {}),
        });
      } else if (op === 9 && rand() < 0.25) {
        // Reset session
        scheduler.resetSession("session-reset");
        pendingFrames.length = 0;
      } else if (op === 10 && allRuntimes.size > 0) {
        // Control error on random cut
        const rt = pick([...allRuntimes.values()]);
        scheduler.onControlError(rt.cutId, "injected control error");
      } else {
        await clock.flushMicrotasks();
      }

      await clock.flushMicrotasks(4);
      assertInvariants(step);
    }

    // Drain everything cleanly and assert quiescent zero state!
    online = true;
    scheduler.onOnlineChange(true);
    while (activeHolds.length > 0) activeHolds.pop()!();
    for (const h of handles) h.cancel("drain");
    for (const rt of fgRuntimes.splice(0)) {
      foregroundIds.delete(rt.cutId);
      scheduler.unregisterCut(rt.cutId);
      rt.dispose();
    }
    await clock.advanceBy(2_000);
    await clock.runIdleCallbacks();
    await clock.flushMicrotasks();

    const finalSnap = scheduler.inspect();
    expect(finalSnap.holdCount).toBe(0);
    expect(finalSnap.inFlightCount).toBe(0);
    expect(finalSnap.jobs.length).toBe(0);
    expect(finalSnap.cache.parkedViews).toBe(0);

    scheduler.dispose();
  });
});
