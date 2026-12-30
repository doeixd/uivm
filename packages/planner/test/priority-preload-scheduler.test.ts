import { describe, expect, it } from "vitest";
import { eq, count } from "@tanstack/db";
import {
  decodeDeltaFrame,
  encodeDeltaFrame,
  parseDeltaFrame,
  setReactiveBridge,
  stringifyDeltaFrame,
  type DeltaFrame,
} from "@doeixd/uivm-core";
import {
  WarmError,
  createClient,
  createInMemoryTransport,
  createMemoryUrlAdapter,
  createOfflineTransport,
  createServer,
  defineDerivedView,
  defineSurface,
  defineView,
  hydrateClient,
  localSingleton,
  localTable,
  table,
  type ClientMessage,
  type CompiledPlanBundle,
  type PreloadHandle,
  type SchedulerClock,
  type ServerMessage,
  type Transport,
} from "../src/index.js";
import {
  defineRoute,
  defineRouter,
  route,
  RouteContractError,
} from "../src/router.js";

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
    for (let i = 0; i < rounds; i++) {
      await Promise.resolve();
    }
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

  pendingTimerCount(): number {
    return this.timers.size;
  }

  pendingIdleCount(): number {
    return this.idleCallbacks.size;
  }
}

interface ControlledTransport {
  readonly client: Transport;
  readonly server: Transport;
  readonly sentByClient: ClientMessage[];
  readonly sentByServer: ServerMessage[];
  holdServerFrames: boolean;
  readonly heldServerFrames: ServerMessage[];
  holdClientMessages: boolean;
  readonly heldClientMessages: ClientMessage[];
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
  const sentByClient: ClientMessage[] = [];
  const sentByServer: ServerMessage[] = [];
  const heldServerFrames: ServerMessage[] = [];
  const heldClientMessages: ClientMessage[] = [];

  const ctrl: ControlledTransport = {
    sentByClient,
    sentByServer,
    holdServerFrames: false,
    heldServerFrames,
    holdClientMessages: false,
    heldClientMessages,
    client: Object.assign(
      {
        send(message: ClientMessage | ServerMessage) {
          const cm = message as ClientMessage;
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
      },
    ) as Transport,
    server: {
      send(message: ClientMessage | ServerMessage) {
        const sm = message as ServerMessage;
        sentByServer.push(sm);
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
      const msg: ServerMessage = { type: "frame", frame };
      for (const l of [...clientListeners]) l(msg);
    },
    setStatus(status: string) {
      currentStatus = status;
      for (const l of [...statusListeners]) l(status);
    },
    async idle() {
      for (let i = 0; i < 30; i++) {
        await Promise.resolve();
      }
      await new Promise((r) => setTimeout(r, 0));
      for (let i = 0; i < 20; i++) {
        await Promise.resolve();
      }
    },
  };
  return ctrl;
}

// ---------------------------------------------------------------------------
// Shared Pulse-like Test Schema & Fixtures
// ---------------------------------------------------------------------------

interface IssueRow {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly seq: number;
  readonly status: "open" | "closed";
}

interface ProjectRow {
  readonly id: string;
  readonly name: string;
}

const projects = table<ProjectRow>("projects", {
  kind: "server",
  getKey: (r) => r.id,
});

const issues = table<IssueRow>("issues", {
  kind: "server",
  getKey: (r) => r.id,
});

const routeState = localSingleton("route", {
  projectId: "p1",
  issueId: "",
});

const localSearch = localSingleton("search", {
  query: "",
});

const projectIssuesView = defineView(
  "projectIssues",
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

const filteredProjectIssuesView = defineDerivedView({
  name: "filteredProjectIssues",
  from: projectIssuesView,
  state: { search: localSearch },
  filter: (row, { search }) =>
    !search.query || row.title.toLowerCase().includes(search.query.toLowerCase()),
});

const issueDetailView = defineView(
  "issueDetail",
  { issues, route: routeState },
  (q, { issues, route }) =>
    q
      .from({ i: issues })
      .innerJoin({ r: route }, ({ i, r }) => eq(i.id, r.issueId))
      .select(({ i }) => ({
        id: i.id,
        projectId: i.projectId,
        title: i.title,
        seq: i.seq,
        status: i.status,
      })),
);

const allProjectsView = defineView(
  "allProjects",
  { projects },
  (q, { projects }) =>
    q
      .from({ p: projects })
      .orderBy(({ p }) => p.id, "asc")
      .select(({ p }) => ({ id: p.id, name: p.name })),
);

const issueCountAggView = defineView(
  "issueCountAgg",
  { issues },
  (q, { issues }) =>
    q
      .from({ i: issues })
      .groupBy(({ i }) => i.projectId)
      .select(({ i }) => ({
        projectId: i.projectId,
        total: count(i.id),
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

describe("RFC #4: Priority-aware background preloading, negotiated windows & fairness", () => {
  it("protocol codecs round-trip windowReady & capabilities with 100% backwards compatibility", () => {
    const legacyFrame: DeltaFrame = {
      cutId: "cut:1",
      watermark: 42n,
      deltas: [],
      hasMore: true,
    };
    const decodedLegacy = decodeDeltaFrame(encodeDeltaFrame(legacyFrame));
    expect(decodedLegacy.cutId).toBe("cut:1");
    expect(decodedLegacy.watermark).toBe(42n);
    expect(decodedLegacy.windowReady).toBeUndefined();
    expect(decodedLegacy.capabilities).toBeUndefined();

    const windowedFrame: DeltaFrame = {
      cutId: "cut:2",
      watermark: 99n,
      paramEpoch: 2,
      deltas: [],
      hasMore: true,
      windowReady: {
        requestId: 3,
        appliedLimit: 50,
        hasMore: true,
        exhausted: false,
      },
      capabilities: ["scheduledWindowsV1"],
    };
    const parsed = parseDeltaFrame(stringifyDeltaFrame(windowedFrame));
    expect(parsed.windowReady).toEqual({
      requestId: 3,
      appliedLimit: 50,
      hasMore: true,
      exhausted: false,
    });
    expect(parsed.capabilities).toEqual(["scheduledWindowsV1"]);
  });

  it("1. explicit-param adoption: scalar, array, canonical keys, reactive params, mismatch & explicit cutId isolation", async () => {
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [projects, issues],
      views: [projectIssuesView],
      initialData: {
        projects: [
          { id: "p1", name: "Core" },
          { id: "p2", name: "Mobile" },
          { id: "p3", name: "Web" },
        ],
        issues: [...makeIssues("p1", 5), ...makeIssues("p2", 8), ...makeIssues("p3", 4)],
      },
    });
    const client = createClient({
      transport: transport.client,
      views: [projectIssuesView],
      localTables: [routeState],
    });

    // Preload with short array param `{ projectId: ["p2"] }` while routeState is still `"p1"`
    const cancelPreload = client.preload(projectIssuesView, { projectId: ["p2"] });
    await transport.idle();
    const subsAfterPreload = transport.sentByClient.filter((m) => m.type === "subscribe").length;
    expect(subsAfterPreload).toBe(1);

    // Mount with scalar param `{ projectId: "p2" }` -> MUST adopt without duplicate subscribe!
    const mounted = client.mount(projectIssuesView, { params: { projectId: "p2" } });
    await transport.idle();
    expect(transport.sentByClient.filter((m) => m.type === "subscribe").length).toBe(1);
    expect(mounted.values().length).toBe(8);
    expect(mounted.values()[0]?.projectId).toBe("p2");

    // Cancelling old preload handle after adoption must NOT close the visible mount
    cancelPreload();
    await transport.idle();
    expect(mounted.stats().active).toBe(true);
    expect(mounted.values().length).toBe(8);
    mounted.dispose();
    await transport.idle();

    // Canonical key preload `{ "route.projectId": ["p3"] }` adopted by reactive param accessor
    let activeProject = "p3";
    let reactiveListener: (() => void) | undefined;
    setReactiveBridge({
      readValue: (src) => src.get(),
      trackStream: () => {},
      observe: (fn) => {
        reactiveListener = fn;
        fn();
        return () => {
          reactiveListener = undefined;
        };
      },
    });
    try {
      const warmP3 = client.preload(
        projectIssuesView,
        { "route.projectId": ["p3"] },
        { priority: "background", strategy: "eager" },
      );
      await transport.idle();
      expect(await warmP3.done).toEqual({ state: "completed", reason: "exhausted" });

      // Independent warm cut for p2 to verify reactive param updates NEVER mutate unrelated warm consumers
      const warmP2 = client.preload(
        projectIssuesView,
        { projectId: ["p2"] },
        { priority: "background", strategy: "eager" },
      );
      await transport.idle();
      expect(await warmP2.done).toEqual({ state: "completed", reason: "exhausted" });

      const subCountBeforeReactive = transport.sentByClient.filter((m) => m.type === "subscribe").length;
      const reactiveMount = client.mount(projectIssuesView, {
        params: { projectId: () => activeProject },
      });
      await transport.idle();
      // Adopted p3 with zero extra subscribe!
      expect(transport.sentByClient.filter((m) => m.type === "subscribe").length).toBe(
        subCountBeforeReactive,
      );
      expect(reactiveMount.values().length).toBe(4);
      expect(reactiveMount.values()[0]?.projectId).toBe("p3");

      // Change reactive param to p1 -> updates paramEpoch & fetches p1
      activeProject = "p1";
      reactiveListener?.();
      await transport.idle();
      const updateMsgs = transport.sentByClient.filter((m) => m.type === "updateParams");
      expect(updateMsgs.length).toBeGreaterThanOrEqual(1);
      expect(updateMsgs[updateMsgs.length - 1]?.paramEpoch).toBe(1);
      expect(reactiveMount.values().length).toBe(5);
      expect(reactiveMount.values()[0]?.projectId).toBe("p1");

      // Parked warm cut for p2 is still completely intact and adoptable!
      const subsBeforeP2 = transport.sentByClient.filter((m) => m.type === "subscribe").length;
      const mountedP2 = client.mount(projectIssuesView, { params: { projectId: "p2" } });
      await transport.idle();
      expect(transport.sentByClient.filter((m) => m.type === "subscribe").length).toBe(subsBeforeP2);
      expect(mountedP2.values().length).toBe(8);

      // Mismatch param (`p3` vs newly warmed `p2`) does NOT adopt
      const warmP2Again = client.preload(projectIssuesView, { projectId: ["p2"] }, { priority: "background", strategy: "eager" });
      await transport.idle();
      await warmP2Again.done;
      const subsBeforeMismatch = transport.sentByClient.filter((m) => m.type === "subscribe").length;
      const mismatchMount = client.mount(projectIssuesView, { params: { projectId: "p3" } });
      await transport.idle();
      expect(transport.sentByClient.filter((m) => m.type === "subscribe").length).toBe(
        subsBeforeMismatch + 1,
      );

      // Explicit `cutId` preserves explicit identity and NEVER adopts a preloaded cutId
      const subsBeforeExplicit = transport.sentByClient.filter((m) => m.type === "subscribe").length;
      const explicitCut = client.mount(projectIssuesView, {
        cutId: "custom-explicit-cut",
        params: { projectId: "p2" },
      });
      await transport.idle();
      expect(explicitCut.cutId).toBe("custom-explicit-cut");
      expect(transport.sentByClient.filter((m) => m.type === "subscribe").length).toBe(
        subsBeforeExplicit + 1,
      );

      reactiveMount.dispose();
      mountedP2.dispose();
      mismatchMount.dispose();
      explicitCut.dispose();
    } finally {
      setReactiveBridge(undefined);
      client.dispose();
      server.close();
    }
  });

  it("2. negotiated initial window (25 -> 50 -> 75 -> 100) advances ONLY after matching windowReady fences + derived view warming + aggregate rejection", async () => {
    const clock = new FakeClock();
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [projects, issues],
      views: [projectIssuesView, issueCountAggView],
      initialData: {
        projects: [{ id: "p2", name: "Mobile" }],
        issues: makeIssues("p2", 120),
      },
    });
    const client = createClient({
      transport: transport.client,
      views: [projectIssuesView, issueCountAggView],
      localTables: [routeState, localSearch],
      scheduler: { clock, background: { concurrency: 1, chunkSize: 25, resumeDelayMs: 150 } },
    });

    // Pure-server aggregate rejects `strategy: "expand"` with `reason: "capability"`
    const aggWarm = client.preload(issueCountAggView, undefined, {
      priority: "background",
      strategy: "expand",
      chunkSize: 10,
      maxRows: 50,
    });
    const aggResult = await aggWarm.done;
    expect(aggResult.state).toBe("failed");
    if (aggResult.state === "failed") {
      expect(aggResult.error).toBeInstanceOf(WarmError);
      expect(aggResult.error.code).toBe("capability");
    }
    expect(aggWarm.status().reason).toBe("capability");

    // Hold server frames so we can inspect EVERY single chunk step & test unrelated delta rejection!
    transport.holdServerFrames = true;

    const job = client.preload(filteredProjectIssuesView, { projectId: ["p2"] }, {
      priority: "background",
      strategy: "expand",
      chunkSize: 25,
      maxRows: 100,
      ttlMs: 120_000,
    });

    // Before microtask runs: queued!
    expect(job.status().state).toBe("queued");
    await clock.flushMicrotasks();

    // First subscribe MUST request initial window of 25 (NOT 100!)
    const subMsg = transport.sentByClient.find((m) => m.type === "subscribe");
    expect(subMsg).toBeDefined();
    if (subMsg && subMsg.type === "subscribe") {
      expect(subMsg.priority).toBe("background");
      expect(subMsg.window).toEqual({ requestId: 1, limit: 25 });
    }
    expect(job.status().state).toBe("running");
    expect(job.status().inFlight).toBe(true);

    // Server has produced frame 1 with ONLY 25 root deltas (NOT 100!)
    expect(transport.heldServerFrames.length).toBe(1);
    const frame1 = transport.heldServerFrames[0]!.frame;
    expect(frame1.deltas.length).toBe(25);
    expect(frame1.windowReady).toEqual({
      requestId: 1,
      appliedLimit: 25,
      hasMore: true,
      exhausted: false,
    });
    expect(frame1.capabilities).toContain("scheduledWindowsV1");

    // Inject an unrelated live delta (no windowReady) and a stale requestId fence BEFORE frame1:
    // MUST NOT advance `chunks` or send setLimit(50)!
    transport.deliverCustomFrame({
      cutId: frame1.cutId,
      watermark: 0n,
      deltas: [],
      capabilities: ["scheduledWindowsV1"],
    });
    transport.deliverCustomFrame({
      cutId: frame1.cutId,
      watermark: 0n,
      deltas: [],
      windowReady: { requestId: 999, appliedLimit: 25, hasMore: true },
    });
    await clock.flushMicrotasks();
    expect(job.status().chunks).toBe(0);
    expect(transport.sentByClient.filter((m) => m.type === "setLimit").length).toBe(0);

    // Now deliver chunk 1 (25), then step through 50 -> 75 -> 100 one by one
    const expectedLimits = [25, 50, 75, 100];
    for (let step = 0; step < expectedLimits.length; step++) {
      expect(transport.heldServerFrames.length).toBe(1);
      const curFrame = transport.heldServerFrames[0]!.frame;
      expect(curFrame.windowReady?.appliedLimit).toBe(expectedLimits[step]);
      transport.flushServerFrames(1);
      await clock.flushMicrotasks();
      expect(job.status().chunks).toBe(step + 1);
      expect(job.status().loadedRows).toBe(expectedLimits[step]);
    }

    const finalResult = await job.done;
    expect(finalResult).toEqual({ state: "completed", reason: "target" });
    expect(job.status().state).toBe("completed");
    expect(job.status().loadedRows).toBe(100);
    expect(job.status().chunks).toBe(4);
    expect(job.status().hasMore).toBe(true);
    expect(job.status().inFlight).toBe(false);

    const setLimitTargets = transport.sentByClient
      .filter((m): m is Extract<ClientMessage, { type: "setLimit" }> => m.type === "setLimit")
      .map((m) => m.limit);
    expect(setLimitTargets).toEqual([50, 75, 100]);

    client.dispose();
    server.close();
  });

  it("3. cooperative pause/resume at every boundary: before dispatch, mid-flight, overlapping holds, quiet timer & independent manual pause", async () => {
    const clock = new FakeClock();
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [projects, issues],
      views: [projectIssuesView, issueDetailView],
      initialData: {
        projects: [{ id: "p1", name: "Core" }, { id: "p2", name: "Mobile" }],
        issues: [...makeIssues("p1", 5), ...makeIssues("p2", 120)],
      },
    });
    const client = createClient({
      transport: transport.client,
      views: [projectIssuesView, issueDetailView],
      localTables: [routeState, localSearch],
      scheduler: {
        clock,
        background: { concurrency: 1, chunkSize: 25, resumeDelayMs: 150 },
      },
    });

    // A) Pause BEFORE first dispatch -> zero subscribes sent until resume!
    const job = client.preload(projectIssuesView, { projectId: ["p2"] }, {
      priority: "background",
      strategy: "expand",
      chunkSize: 25,
      maxRows: 100,
    });
    job.pause();
    await clock.flushMicrotasks();
    expect(job.status().state).toBe("suspended");
    expect(job.status().reason).toBe("manual");
    expect(transport.sentByClient.filter((m) => m.type === "subscribe").length).toBe(0);

    // Hold server frames so we can pause & preempt at exact chunk boundaries
    transport.holdServerFrames = true;
    job.resume();
    await clock.flushMicrotasks();

    // Chunk 1 (25) dispatched & delivered
    expect(transport.heldServerFrames.length).toBe(1);
    transport.flushServerFrames(1);
    await clock.flushMicrotasks();
    expect(job.status().loadedRows).toBe(25);
    expect(job.status().chunks).toBe(1);

    // Chunk 2 (50) is now IN-FLIGHT. Local synchronous edits MUST NOT preempt!
    client.singleton(localSearch).set({ query: "Issue" });
    await clock.flushMicrotasks();
    expect(client.inspect().scheduler.activeHoldReasons).toEqual([]);

    // Acquire overlapping foreground holds while chunk 2 (50) is in flight:
    // navigation hold + withPriority scope + pending mutation!
    const releaseNav = client.acquireForegroundHold("navigation", "critical");
    const prioScope = client.enterPriorityScope("critical");
    const mutTx = client.tx.update(issues, "p1-i001", () => ({
      id: "p1-i001",
      projectId: "p1",
      title: "Updated Title",
      seq: 1,
      status: "open",
    }));
    await clock.flushMicrotasks();

    // Deliver chunk 2 (50) frame while foreground holds are active
    const chunk2Idx = transport.heldServerFrames.findIndex((m) => m.frame.windowReady?.appliedLimit === 50);
    expect(chunk2Idx).toBeGreaterThanOrEqual(0);
    const [chunk2Msg] = transport.heldServerFrames.splice(chunk2Idx, 1);
    transport.deliverCustomFrame(chunk2Msg!.frame);
    await clock.flushMicrotasks();

    // Chunk 2 settled once (50/100), job is now SUSPENDED by foreground — NO 75-row grant!
    expect(job.status().loadedRows).toBe(50);
    expect(job.status().chunks).toBe(2);
    expect(job.status().state).toBe("suspended");
    expect(job.status().reason).toBe("foreground");
    expect(job.status().inFlight).toBe(false);
    expect(
      transport.sentByClient.filter((m) => m.type === "setLimit" && m.limit === 75).length,
    ).toBe(0);

    // Flush mutation ack & release nav hold, but keep `prioScope` active -> MUST stay suspended!
    transport.flushServerFrames();
    await mutTx.settled;
    releaseNav();
    await clock.advanceBy(500);
    expect(job.status().state).toBe("suspended");
    expect(job.status().reason).toBe("foreground");

    // Release final hold -> quiet timer (150ms) starts!
    prioScope.release();
    await clock.advanceBy(149);
    // At 149ms: STILL suspended (quiet period not elapsed!)
    expect(
      transport.sentByClient.filter((m) => m.type === "setLimit" && m.limit === 75).length,
    ).toBe(0);

    // Interrupt RIGHT BEFORE quiet timer fires (at 149ms!) with another hold -> resets quiet timer!
    const lateHold = client.acquireForegroundHold("navigation", "critical");
    await clock.advanceBy(100);
    expect(
      transport.sentByClient.filter((m) => m.type === "setLimit" && m.limit === 75).length,
    ).toBe(0);

    // Now ALSO manually pause the job, then release foreground hold and pass 200ms:
    // Manual pause MUST remain independent and hold the job!
    job.pause();
    lateHold();
    await clock.advanceBy(200);
    expect(job.status().state).toBe("suspended");
    expect(job.status().reason).toBe("manual");
    expect(
      transport.sentByClient.filter((m) => m.type === "setLimit" && m.limit === 75).length,
    ).toBe(0);

    // Resume manual hold -> chunk 3 (75) and chunk 4 (100) complete!
    transport.holdServerFrames = false;
    job.resume();
    await clock.flushMicrotasks();
    await transport.idle();

    expect(await job.done).toEqual({ state: "completed", reason: "target" });
    expect(job.status().loadedRows).toBe(100);
    expect(job.status().chunks).toBe(4);

    // Self-deadlock prevention: awaiting a background job inside `withPriority("critical", ...)`
    // promotes the dependency instead of hanging!
    const depJob = client.preload(projectIssuesView, { projectId: ["p1"] }, {
      priority: "background",
      strategy: "expand",
      chunkSize: 2,
      maxRows: 5,
    });
    const depResult = await client.withPriority("critical", async () => {
      return await depJob.done;
    });
    expect(depResult).toEqual({ state: "completed", reason: "exhausted" });

    client.dispose();
    server.close();
  });

  it("4. instant foreground promotion mid-flight at 50/100: 1 live subscribe, in-flight batch consumed once, coverage completes to 100, warm.cancel() safe", async () => {
    const clock = new FakeClock();
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [projects, issues],
      views: [projectIssuesView],
      initialData: {
        projects: [{ id: "p2", name: "Mobile" }],
        issues: makeIssues("p2", 120),
      },
    });
    const client = createClient({
      transport: transport.client,
      views: [projectIssuesView],
      localTables: [routeState],
      scheduler: { clock, background: { concurrency: 1, chunkSize: 25, resumeDelayMs: 150 } },
    });

    transport.holdServerFrames = true;

    const warm = client.preload(projectIssuesView, { projectId: ["p2"] }, {
      priority: "background",
      strategy: "expand",
      chunkSize: 25,
      maxRows: 100,
    });
    await clock.flushMicrotasks();

    // Deliver chunk 1 (25) and chunk 2 (50)
    transport.flushServerFrames(1);
    await clock.flushMicrotasks();
    transport.flushServerFrames(1);
    await clock.flushMicrotasks();

    expect(warm.status().loadedRows).toBe(50);
    expect(warm.status().chunks).toBe(2);
    // Chunk 3 (75) is NOW IN-FLIGHT on the wire!
    expect(warm.status().inFlight).toBe(true);
    expect(transport.heldServerFrames.length).toBe(1);
    expect(transport.heldServerFrames[0]!.frame.windowReady?.appliedLimit).toBe(75);

    // User navigates into p2 MID-FLIGHT at 50/100!
    const visible = client.mount(projectIssuesView, { params: { projectId: "p2" } });

    // 1. ZERO duplicate subscribes — only 1 subscribe total!
    expect(transport.sentByClient.filter((m) => m.type === "subscribe").length).toBe(1);

    // 2. Job immediately settled as `{ state: "promoted" }`!
    expect(warm.status().state).toBe("promoted");
    expect(await warm.done).toEqual({ state: "promoted" });

    // 3. Already serves 50 live rows immediately with explicit partial coverage!
    expect(visible.values().length).toBe(50);
    expect(visible.coverage()).toMatchObject({
      confirmedRows: 50,
      targetRows: 100,
      hasMore: true,
      partial: true,
      complete: false,
      freshness: "warming",
    });

    // 4. Sent `setPriority("user-visible")` AND foreground `setLimit(100)`!
    const prioMsg = transport.sentByClient.find((m) => m.type === "setPriority");
    expect(prioMsg).toBeDefined();
    if (prioMsg && prioMsg.type === "setPriority") {
      expect(prioMsg.cutId).toBe(visible.cutId);
      expect(prioMsg.priority).toBe("user-visible");
    }
    const fgExpand = transport.sentByClient.find(
      (m) => m.type === "setLimit" && m.limit === 100 && m.priority === "user-visible",
    );
    expect(fgExpand).toBeDefined();

    // 5. Calling `warm.cancel()` AFTER adoption MUST NOT close the visible view!
    warm.cancel();
    warm();
    expect(visible.stats().active).toBe(true);

    // 6. Deliver in-flight batch (75) and foreground completion batch (100):
    //    count deltas applied so in-flight batch is consumed at most once and view reaches 100!
    let duplicateKeyDetected = false;
    const unsubCheck = visible.rows.subscribe(() => {
      const keys = visible.rows.keys();
      if (new Set(keys).size !== keys.length) duplicateKeyDetected = true;
    });

    transport.holdServerFrames = false;
    transport.flushServerFrames();
    await clock.flushMicrotasks();
    await transport.idle();
    unsubCheck();

    expect(duplicateKeyDetected).toBe(false);
    expect(visible.values().length).toBe(100);
    expect(visible.coverage()).toEqual({
      confirmedRows: 100,
      targetRows: 100,
      hasMore: true,
      complete: true,
      freshness: "live",
      partial: false,
    });

    // Also test queued promotion BEFORE first subscribe!
    const hold = client.acquireForegroundHold("navigation", "critical");
    const queuedWarm = client.preload(projectIssuesView, { projectId: ["p9"] }, {
      priority: "background",
      strategy: "expand",
      chunkSize: 25,
      maxRows: 100,
    });
    await clock.flushMicrotasks();
    const subsBeforeQueuedPromote = transport.sentByClient.filter((m) => m.type === "subscribe").length;
    const visibleP9 = client.mount(projectIssuesView, { params: { projectId: "p9" } });
    hold();
    await transport.idle();
    expect(await queuedWarm.done).toEqual({ state: "promoted" });
    // Exactly ONE foreground subscribe issued!
    expect(transport.sentByClient.filter((m) => m.type === "subscribe").length).toBe(
      subsBeforeQueuedPromote + 1,
    );

    // Verify passive inspect() reports metrics accurately without starting queries
    const snap = client.inspect().scheduler;
    expect(snap.metrics.promotions).toBeGreaterThanOrEqual(2);
    expect(snap.metrics.prefetchedBytesUsed).toBeGreaterThan(0);

    visible.dispose();
    visibleP9.dispose();
    client.dispose();
    server.close();
  });

  it("5. capability negotiation: unsupported scheduledWindowsV1 fails cleanly unless fallback: 'eager'", async () => {
    const clock = new FakeClock();
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [projects, issues],
      views: [projectIssuesView],
      initialData: {
        projects: [{ id: "p2", name: "Mobile" }],
        issues: makeIssues("p2", 60),
      },
      // Simulate a legacy server that does NOT advertise scheduledWindowsV1
      scheduler: { advertisedCapabilities: [] },
    });
    const client = createClient({
      transport: transport.client,
      views: [projectIssuesView],
      localTables: [routeState],
      scheduler: { clock },
    });

    // First expand attempt discovers capability is unsupported -> fails cleanly!
    const job1 = client.preload(projectIssuesView, { projectId: ["p2"] }, {
      priority: "background",
      strategy: "expand",
      chunkSize: 25,
      maxRows: 100,
    });
    await transport.idle();
    const res1 = await job1.done;
    expect(res1.state).toBe("failed");
    if (res1.state === "failed") {
      expect(res1.error.code).toBe("capability");
    }
    expect(job1.status().reason).toBe("capability");

    // Second expand attempt WITHOUT fallback fails IMMEDIATELY with ZERO network subscribe!
    const subsBefore = transport.sentByClient.filter((m) => m.type === "subscribe").length;
    const job2 = client.preload(projectIssuesView, { projectId: ["p2"] }, {
      priority: "background",
      strategy: "expand",
      chunkSize: 25,
      maxRows: 100,
    });
    const res2 = await job2.done;
    expect(res2.state).toBe("failed");
    expect(transport.sentByClient.filter((m) => m.type === "subscribe").length).toBe(subsBefore);

    // Explicit `fallback: "eager"` knowingly succeeds eagerly!
    const job3 = client.preload(projectIssuesView, { projectId: ["p2"] }, {
      priority: "background",
      strategy: "expand",
      chunkSize: 25,
      maxRows: 100,
      fallback: "eager",
    });
    await transport.idle();
    const res3 = await job3.done;
    expect(res3.state).toBe("completed");
    expect(job3.status().loadedRows).toBe(60);

    client.dispose();
    server.close();
  });

  it("6. empty page, exact multiple (50/50), duplicate setLimit fence, AbortSignal, deadlineMs, LRU eviction & resetSession/dispose late-frame rejection", async () => {
    const clock = new FakeClock();
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [projects, issues],
      views: [projectIssuesView],
      initialData: {
        projects: [
          { id: "p-empty", name: "Empty" },
          { id: "p-exact", name: "Exact50" },
          { id: "p-other", name: "Other50" },
        ],
        issues: [...makeIssues("p-exact", 50), ...makeIssues("p-other", 50)],
      },
    });
    const client = createClient({
      transport: transport.client,
      views: [projectIssuesView],
      localTables: [routeState],
      scheduler: {
        clock,
        background: { concurrency: 1, chunkSize: 25, resumeDelayMs: 50 },
        cache: { maxViews: 2, eviction: "lru" },
      },
    });

    // A) Empty page terminates deterministically with exhausted
    const emptyJob = client.preload(projectIssuesView, { projectId: ["p-empty"] }, {
      priority: "background",
      strategy: "expand",
      chunkSize: 25,
      maxRows: 100,
    });
    await transport.idle();
    expect(await emptyJob.done).toEqual({ state: "completed", reason: "exhausted" });
    expect(emptyJob.status().loadedRows).toBe(0);
    expect(emptyJob.status().hasMore).toBe(false);
    expect(emptyJob.status().chunks).toBe(1);

    // B) Exact multiple (50 rows for p-exact inside a 100-row table!):
    //    25 -> 50, then STOPS immediately with exhausted (NO wasted 3rd request for 75!)
    const setLimitsBefore = transport.sentByClient.filter((m) => m.type === "setLimit").length;
    const exactJob = client.preload(projectIssuesView, { projectId: ["p-exact"] }, {
      priority: "background",
      strategy: "expand",
      chunkSize: 25,
      maxRows: 100,
    });
    await transport.idle();
    expect(await exactJob.done).toEqual({ state: "completed", reason: "exhausted" });
    expect(exactJob.status().loadedRows).toBe(50);
    expect(exactJob.status().chunks).toBe(2);
    expect(exactJob.status().hasMore).toBe(false);
    const setLimitsExact = transport.sentByClient
      .slice(setLimitsBefore)
      .filter((m): m is Extract<ClientMessage, { type: "setLimit" }> => m.type === "setLimit");
    expect(setLimitsExact.map((m) => m.limit)).toEqual([50]);

    // C) Duplicate unchanged `setLimit` still receives deterministic `windowReady` completion fence!
    const dupFrames: DeltaFrame[] = [];
    const unsubDup = transport.client.onMessage((m: ServerMessage) => {
      if (m.type === "frame" && m.frame.cutId === "dup-test-cut") dupFrames.push(m.frame);
    });
    transport.client.send({
      type: "subscribe",
      cutId: "dup-test-cut",
      view: "projectIssues",
      params: { "route.projectId": ["p-exact"] },
      window: { requestId: 10, limit: 25 },
    });
    await transport.idle();
    transport.client.send({
      type: "setLimit",
      cutId: "dup-test-cut",
      limit: 25,
      requestId: 11,
    });
    await transport.idle();
    unsubDup();
    expect(dupFrames.map((f) => f.windowReady?.requestId)).toEqual([10, 11]);
    expect(dupFrames[1]?.windowReady?.appliedLimit).toBe(25);
    transport.client.send({ type: "unsubscribe", cutId: "dup-test-cut" });
    await transport.idle();

    // D) AbortSignal cancel (pre-aborted & mid-flight) + deadlineMs expiry
    const preAborted = new AbortController();
    preAborted.abort();
    const abortedJob = client.preload(projectIssuesView, { projectId: ["p-other"] }, {
      priority: "background",
      signal: preAborted.signal,
    });
    expect(await abortedJob.done).toEqual({ state: "cancelled", reason: "aborted" });

    const hold = client.acquireForegroundHold("navigation", "critical");
    const deadlineJob = client.preload(projectIssuesView, { projectId: ["p-other"] }, {
      priority: "background",
      deadlineMs: 100,
    });
    await clock.advanceBy(100);
    expect(await deadlineJob.done).toEqual({ state: "cancelled", reason: "deadline" });
    hold();

    // E) LRU cache eviction (maxViews: 2) NEVER evicts an active foreground view!
    const activeFg = client.mount(projectIssuesView, { params: { projectId: "p-exact" } });
    await transport.idle();
    const wA = client.preload(projectIssuesView, { projectId: ["p-a"] }, { priority: "background", strategy: "eager", ttlMs: 60_000 });
    const wB = client.preload(projectIssuesView, { projectId: ["p-b"] }, { priority: "background", strategy: "eager", ttlMs: 60_000 });
    const wC = client.preload(projectIssuesView, { projectId: ["p-c"] }, { priority: "background", strategy: "eager", ttlMs: 60_000 });
    await clock.advanceBy(100);
    await transport.idle();
    await Promise.all([wA.done, wB.done, wC.done]);
    expect(client.inspect().scheduler.cache.parkedViews).toBeLessThanOrEqual(2);
    expect(client.inspect().scheduler.metrics.evictions).toBeGreaterThanOrEqual(1);
    expect(activeFg.stats().active).toBe(true);

    // F) Idle priority uses requestIdleCallback & can be cancelled before idle fires
    const idleJob = client.preload(projectIssuesView, { projectId: ["p-idle"] }, {
      priority: "idle",
      strategy: "eager",
    });
    await clock.flushMicrotasks();
    expect(clock.pendingIdleCount()).toBe(1);
    await clock.runIdleCallbacks();
    await transport.idle();
    expect(await idleJob.done).toEqual({ state: "completed", reason: "exhausted" });

    // G) resetSession() cancels all jobs, settles done, and late frames NEVER repopulate caches!
    transport.holdServerFrames = true;
    const resetJob = client.preload(projectIssuesView, { projectId: ["p-other"] }, {
      priority: "background",
      strategy: "expand",
      chunkSize: 25,
      maxRows: 100,
    });
    await clock.flushMicrotasks();
    expect(transport.heldServerFrames.length).toBeGreaterThanOrEqual(1);
    const lateFrames = [...transport.heldServerFrames];
    client.resetSession();
    expect(await resetJob.done).toEqual({ state: "cancelled", reason: "session-reset" });
    expect(client.inspect().scheduler.cache.parkedViews).toBe(0);

    // Deliver late frames from BEFORE resetSession -> MUST NOT repopulate warm cache!
    for (const f of lateFrames) transport.deliverCustomFrame(f.frame);
    await clock.flushMicrotasks();
    expect(client.inspect().scheduler.cache.parkedViews).toBe(0);

    activeFg.dispose();
    client.dispose();
    server.close();
  });

  it("7. server fairness: maxBackgroundQueriesPerClient: 1 + foreground @ack never waits behind background work + shared arrangement never deprioritized", async () => {
    const t1 = createInMemoryTransport();
    const t2 = createInMemoryTransport();
    const receivedFramesT1: DeltaFrame[] = [];
    const server = createServer({
      tables: [projects, issues],
      views: [projectIssuesView],
      initialData: {
        projects: [{ id: "p1", name: "Core" }, { id: "p2", name: "Mobile" }],
        issues: [...makeIssues("p1", 40), ...makeIssues("p2", 40)],
      },
      scheduler: {
        maxBackgroundQueries: 2,
        maxBackgroundQueriesPerClient: 1,
        maxBackgroundBytesPerSecond: 1_000_000,
      },
    });
    server.attachTransport(t1.server);
    server.attachTransport(t2.server);

    const receivedFramesAll: DeltaFrame[] = [];
    const unsubTrack1 = t1.client.onMessage((m: ServerMessage) => {
      if (m.type === "frame") {
        receivedFramesT1.push(m.frame);
        receivedFramesAll.push(m.frame);
      }
    });
    const unsubTrack2 = t2.client.onMessage((m: ServerMessage) => {
      if (m.type === "frame") receivedFramesAll.push(m.frame);
    });

    // Send 2 background subscribes from client 1 AND a foreground mutation in the same turn!
    t1.client.send({
      type: "subscribe",
      cutId: "c1:bg1",
      view: "projectIssues",
      params: { "route.projectId": ["p1"] },
      priority: "background",
      window: { requestId: 1, limit: 25 },
    });
    t1.client.send({
      type: "subscribe",
      cutId: "c1:bg2",
      view: "projectIssues",
      params: { "route.projectId": ["p2"] },
      priority: "background",
      window: { requestId: 2, limit: 25 },
    });
    // Also enqueue a foreground subscribe on the SAME arrangement as bg1 (from client 2)!
    t2.client.send({
      type: "subscribe",
      cutId: "c2:fg1",
      view: "projectIssues",
      params: { "route.projectId": ["p1"] },
      priority: "user-visible",
      window: { requestId: 1, limit: 25 },
    });
    t1.client.send({
      type: "mutate",
      clientSeq: 1,
      clientId: "c1",
      table: "issues",
      op: "update",
      key: "p1-i001",
      row: { id: "p1-i001", projectId: "p1", title: "Fast Save", seq: 1, status: "open" },
    });

    await t1.idle();
    await t2.idle();
    unsubTrack1();
    unsubTrack2();

    // Foreground subscribe (c2:fg1) & @ack MUST arrive before queued background work (c1:bg2)!
    // And t2's private cut c2:fg1 MUST NOT leak to t1!
    expect(receivedFramesT1.some((f) => f.cutId === "c2:fg1")).toBe(false);
    const fgIdx = receivedFramesAll.findIndex((f) => f.cutId === "c2:fg1");
    const ackIdx = receivedFramesAll.findIndex((f) => f.cutId === "@ack");
    const bg2Idx = receivedFramesAll.findIndex((f) => f.cutId === "c1:bg2");
    expect(fgIdx).toBeGreaterThanOrEqual(0);
    expect(ackIdx).toBeGreaterThanOrEqual(0);
    expect(bg2Idx).toBeGreaterThanOrEqual(0);
    expect(fgIdx).toBeLessThan(bg2Idx);
    expect(ackIdx).toBeLessThan(bg2Idx);

    // Shared arrangement with foreground subscriber c2:fg1 + background subscriber c1:bg1
    // MUST report effective arrangementPriority === "user-visible" (never deprioritized!)
    const serverSnap = server.inspect();
    const bg1Cut = serverSnap.activeCuts.find((c) => c.cutId === "c1:bg1");
    const fg1Cut = serverSnap.activeCuts.find((c) => c.cutId === "c2:fg1");
    expect(bg1Cut?.priority).toBe("background");
    expect(bg1Cut?.arrangementPriority).toBe("user-visible");
    expect(fg1Cut?.arrangementPriority).toBe("user-visible");

    server.close();
  });

  it("8. route .prefetch(...) & .transition(...) stay out of SSR required views, cancel on route leave & never fail navigation", async () => {
    const clock = new FakeClock();
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [projects, issues],
      views: [allProjectsView, projectIssuesView],
      initialData: {
        projects: [
          { id: "p1", name: "Core" },
          { id: "p2", name: "Mobile" },
        ],
        issues: [...makeIssues("p1", 30), ...makeIssues("p2", 30)],
      },
    });

    // Validation: negative duration & unknown waitFor rejected; explicit 0 preserved!
    expect(() =>
      defineRoute({
        id: "bad",
        path: "/bad",
        transition: { holdMs: -1 },
      }),
    ).toThrow(RangeError);

    expect(() =>
      route("/projects/:projectId")
        .views(() => ({ projects: allProjectsView }))
        .transition({ holdMs: 150, waitFor: ["nonExistentAlias"] }),
    ).toThrow(RouteContractError);

    let prefetchCallbackCalls = 0;
    const overviewContract = route("/projects")
      .id("overview")
      .views(() => ({ projects: allProjectsView }))
      .transition({ holdMs: 0, indicatorDelayMs: 50, waitFor: ["projects"] })
      .prefetch(() => {
        prefetchCallbackCalls++;
        return [
          {
            view: projectIssuesView,
            params: { projectId: ["p2"] },
            priority: "background",
            strategy: "expand",
            chunkSize: 10,
            maxRows: 30,
          },
        ];
      });

    const brokenPrefetchRoute = defineRoute({
      id: "settings",
      path: "/settings",
      transition: { holdMs: 0 },
      prefetch: () => {
        throw new Error("Speculative prefetch failure must not break navigation!");
      },
    });

    // SSR: `overviewContract.resolve(server, "/projects")` MUST NOT include `projectIssuesView` or invoke `.prefetch()`!
    const ssrRes = await overviewContract.resolve(server, "/projects");
    expect(ssrRes.kind).toBe("ok");
    if (ssrRes.kind === "ok") {
      expect(ssrRes.snapshot.tables.projects?.length).toBe(2);
      expect(ssrRes.snapshot.tables.issues).toBeUndefined();
    }
    expect(prefetchCallbackCalls).toBe(0);

    // Router SSR dehydrate & `routerDef.views` MUST ALSO exclude `.prefetch(...)` views!
    const routerDef = defineRouter({
      routes: [overviewContract.toRouteDef(), brokenPrefetchRoute],
    });
    expect(routerDef.views.map((v) => v.name)).toEqual(["allProjects"]);
    const dehydrated = routerDef.dehydrate(server, "/projects");
    expect(dehydrated.tables.projects?.length).toBe(2);
    expect(dehydrated.tables.issues).toBeUndefined();
    expect(prefetchCallbackCalls).toBe(0);

    // Client router runs `.prefetch(...)` after entering `/projects`, and cancels speculative
    // leases when navigating away to `/settings` (whose throwing `.prefetch` does NOT fail nav!)
    const client = createClient({
      transport: transport.client,
      views: [allProjectsView, projectIssuesView],
      localTables: [routeState, routerDef.routeTable],
      scheduler: { clock, background: { concurrency: 1, chunkSize: 10, resumeDelayMs: 50 } },
    });

    transport.holdServerFrames = true;
    const adapter = createMemoryUrlAdapter("/projects");
    const router = routerDef.createClientRouter(client, { adapter });
    await clock.flushMicrotasks();

    expect(prefetchCallbackCalls).toBe(1);
    const activeBeforeLeave = client.inspect().scheduler.jobs.length;
    expect(activeBeforeLeave).toBe(1);

    // Navigate to `/settings` (throws inside prefetch -> navigation MUST still succeed, and overview's warm job cancels!)
    router.navigate("settings");
    await clock.flushMicrotasks();
    expect(router.current().id).toBe("settings");
    expect(client.inspect().scheduler.jobs.length).toBe(0);

    // Also test `overviewContract.mount(client, "/projects")` starts and cancels speculative prefetches on dispose!
    const mountedContract = await overviewContract.mount(client, "/projects");
    await clock.flushMicrotasks();
    expect(prefetchCallbackCalls).toBe(2);
    expect(client.inspect().scheduler.jobs.length).toBe(1);
    mountedContract.dispose();
    await clock.flushMicrotasks();
    expect(client.inspect().scheduler.jobs.length).toBe(0);

    router.dispose();
    client.dispose();
    server.close();
  });

  it("10. prefetchMore(delta) buffers extra rows silently without expanding visible window until loadMore(delta) reveals them synchronously", async () => {
    const pagedIssuesView = defineView(
      "pagedIssues25",
      { issues, route: routeState },
      (q, { issues, route }) =>
        q
          .from({ i: issues })
          .innerJoin({ r: route }, ({ i, r }) => eq(i.projectId, r.projectId))
          .orderBy(({ i }) => i.seq, "asc")
          .limit(25),
    );
    const clock = new FakeClock();
    const transport = createControlledTransport();
    const server = createServer({
      tables: [projects, issues],
      views: [pagedIssuesView],
      initialData: {
        projects: [{ id: "p1", name: "Core" }],
        issues: makeIssues("p1", 60),
      },
    });
    server.attachTransport(transport.server);
    const client = createClient({
      transport: transport.client,
      views: [pagedIssuesView],
      localTables: [routeState],
      scheduler: { clock },
    });

    const mounted = client.mount(pagedIssuesView, { params: { projectId: ["p1"] } });
    await transport.idle();

    // Initial window is 25 rows with more available on server
    expect(mounted.count()).toBe(25);
    expect(mounted.hasMore()).toBe(true);
    expect(mounted.windowLimit()).toBe(25);

    // Hovering "Load 25 more" calls prefetchMore(25): fetches 50 rows into buffer WITHOUT changing visible count!
    const setLimitsBefore = transport.sentByClient.filter((m) => m.type === "setLimit").length;
    mounted.prefetchMore(25);
    await transport.idle();
    const setLimitsAfterPrefetch = transport.sentByClient.filter((m) => m.type === "setLimit").length;
    expect(setLimitsAfterPrefetch).toBe(setLimitsBefore + 1);
    expect(mounted.count()).toBe(25);
    expect(mounted.values().length).toBe(25);
    expect(mounted.hasMore()).toBe(true);
    expect(mounted.coverage().complete).toBe(true);

    // Duplicate hover is a no-op (0 extra setLimit messages)
    mounted.prefetchMore(25);
    expect(transport.sentByClient.filter((m) => m.type === "setLimit").length).toBe(setLimitsAfterPrefetch);

    // Clicking "Load 25 more" reveals the 25 buffered rows SYNCHRONOUSLY (0ms, 0 extra setLimit wire calls!)
    mounted.loadMore(25);
    expect(mounted.count()).toBe(50);
    expect(mounted.values().length).toBe(50);
    expect(mounted.hasMore()).toBe(true);
    expect(transport.sentByClient.filter((m) => m.type === "setLimit").length).toBe(setLimitsAfterPrefetch);

    // Hovering "Load all" fetches remaining 10 rows (total 60); serverHasMore becomes false,
    // yet mounted.hasMore() stays true until loadMore reveals those last 10 buffered rows!
    mounted.prefetchMore(50);
    await transport.idle();
    expect(mounted.count()).toBe(50);
    expect(mounted.hasMore()).toBe(true);
    mounted.loadMore(50);
    expect(mounted.count()).toBe(60);
    expect(mounted.hasMore()).toBe(false);

    mounted.dispose();
    client.dispose();
    server.close();
  });

  it("11. buffered cap regressions: refreshKeys never leaks buffered rows, syncVisibleCap bumps orderVer on in-window reorder, sendParams shrinks prefetched window & loadMore/prefetchMore respect awaitingParamFrame", async () => {
    const paged5View = defineView(
      "paged5",
      { issues, route: routeState },
      (q, { issues, route }) =>
        q
          .from({ i: issues })
          .innerJoin({ r: route }, ({ i, r }) => eq(i.projectId, r.projectId))
          .orderBy(({ i }) => i.seq, "asc")
          .limit(5)
          .select(({ i }) => ({
            id: i.id,
            projectId: i.projectId,
            title: i.title,
            seq: i.seq,
            status: i.status,
          })),
    );
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [projects, issues],
      views: [paged5View],
      initialData: {
        projects: [{ id: "p1", name: "Core" }, { id: "p2", name: "Mobile" }],
        issues: [...makeIssues("p1", 15), ...makeIssues("p2", 15)],
      },
    });
    const client = createClient({
      transport: transport.client,
      views: [paged5View],
      localTables: [routeState],
    });

    const mounted = client.mount(paged5View, { params: { projectId: "p1" } });
    await transport.idle();
    expect(mounted.count()).toBe(5);

    // Prefetch 5 extra rows into buffer (rows 6..10 are in mirror/result, NOT exposed)
    mounted.prefetchMore(5);
    await transport.idle();
    expect(mounted.count()).toBe(5);

    // (Bug 1) Optimistic mutation on buffered row 6 triggers rootSub -> refreshKeys:
    // MUST NOT emit buffered row 6 into exposed stream!
    const emittedKeys: string[] = [];
    const unsub = mounted.rows.subscribe((deltas) => {
      for (const d of deltas) emittedKeys.push(d.path[0]!);
    });
    const patchTx = client.tx.patch(issues, "p1-i006", { title: "Buffered Edit" });
    await transport.idle();
    await patchTx.settled;
    expect(emittedKeys).not.toContain("p1-i006");
    expect(mounted.count()).toBe(5);
    expect(mounted.value("p1-i006")).toBeUndefined();

    // (Bug 2) In-window reorder while buffered cap is active MUST bump orderVersion()!
    const orderVerBefore = (mounted.rows as unknown as { orderVersion(): number }).orderVersion();
    const reorderTx = client.tx.patch(issues, "p1-i001", { seq: 3.5 });
    await transport.idle();
    await reorderTx.settled;
    const orderVerAfter = (mounted.rows as unknown as { orderVersion(): number }).orderVersion();
    expect(orderVerAfter).toBeGreaterThan(orderVerBefore);
    expect(mounted.values().map((r) => r.id)).toEqual([
      "p1-i002",
      "p1-i003",
      "p1-i001",
      "p1-i004",
      "p1-i005",
    ]);
    unsub();

    // (Bug 3A) Switching params while prefetchedLimit > currentLimit shrinks server window back to 5!
    const seenCountsDuringSwitch: number[] = [];
    const unsubCount = mounted.count.subscribe((c) => seenCountsDuringSwitch.push(c));
    mounted.updateParams({ "route.projectId": ["p2"] });
    await transport.idle();
    unsubCount();
    expect(mounted.count()).toBe(5);
    expect(mounted.values().every((r) => r.projectId === "p2")).toBe(true);
    expect(seenCountsDuringSwitch.every((c) => c <= 5)).toBe(true);

    // (Bug 3B) Calling loadMore / prefetchMore while awaitingParamFrame MUST NOT short-circuit as confirmed!
    transport.holdServerFrames = true;
    const setLimitsBefore = transport.sentByClient.filter((m) => m.type === "setLimit").length;
    mounted.updateParams({ "route.projectId": ["p1"] });
    mounted.prefetchMore(5);
    mounted.loadMore(5);
    expect(
      transport.sentByClient.filter((m) => m.type === "setLimit").length,
    ).toBeGreaterThan(setLimitsBefore);
    transport.holdServerFrames = false;
    transport.flushServerFrames();
    await transport.idle();
    expect(mounted.count()).toBe(10);

    mounted.dispose();
    client.dispose();
    server.close();
  });

  it("12. in-flight eager preload adoption releases holds cleanly + promoteToForeground expand edge cases (7A/7B) + legacy server fallback", async () => {
    const clock = new FakeClock();
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [projects, issues],
      views: [projectIssuesView, allProjectsView],
      initialData: {
        projects: Array.from({ length: 30 }, (_, i) => ({
          id: `p${String(i + 1).padStart(2, "0")}`,
          name: `Project ${i + 1}`,
        })),
        issues: makeIssues("p01", 5),
      },
    });
    const client = createClient({
      transport: transport.client,
      views: [projectIssuesView, allProjectsView],
      localTables: [routeState],
      scheduler: { clock, background: { concurrency: 2, chunkSize: 10, resumeDelayMs: 50 } },
    });

    // (Bug 4) In-flight eager preload adoption for both bounded & unbounded views MUST release holds!
    transport.holdServerFrames = true;
    const warmBounded = client.preload(projectIssuesView, { projectId: ["p01"] }, {
      priority: "background",
      strategy: "eager",
    });
    const warmUnbounded = client.preload(allProjectsView, undefined, {
      priority: "background",
      strategy: "eager",
    });
    await clock.flushMicrotasks();

    const fgBounded = client.mount(projectIssuesView, { params: { projectId: "p01" } });
    const fgUnbounded = client.mount(allProjectsView);
    expect(client.inspect().scheduler.holdCount).toBeGreaterThanOrEqual(2);
    expect(await warmBounded.done).toEqual({ state: "promoted" });
    expect(await warmUnbounded.done).toEqual({ state: "promoted" });

    transport.holdServerFrames = false;
    transport.flushServerFrames();
    await clock.flushMicrotasks();
    await transport.idle();

    expect(client.inspect().scheduler.holdCount).toBe(0);
    expect(fgBounded.coverage().complete).toBe(true);
    expect(fgUnbounded.coverage().complete).toBe(true);
    fgBounded.dispose();
    fgUnbounded.dispose();
    await clock.advanceBy(100);
    await transport.idle();

    // (Bug 7A) Unbounded expand preload promoted mid-flight MUST NOT complete on intermediate chunk!
    transport.holdServerFrames = true;
    const warmUnboundedExpand = client.preload(allProjectsView, undefined, {
      priority: "background",
      strategy: "expand",
      chunkSize: 10,
    });
    await clock.flushMicrotasks();
    // Deliver chunk 1 (10 rows); chunk 2 (20 rows, hasMore: true) is now held on wire
    transport.flushServerFrames(1);
    await clock.flushMicrotasks();
    expect(warmUnboundedExpand.status().loadedRows).toBe(10);
    expect(transport.heldServerFrames.length).toBe(1);
    expect(transport.heldServerFrames[0]!.frame.windowReady?.appliedLimit).toBe(20);

    // Promote unbounded view while chunk 2 (20, hasMore: true) is in flight -> sends setLimit(0)
    const mountedAll = client.mount(allProjectsView);
    await clock.flushMicrotasks();
    // Deliver chunk 2 (appliedLimit: 20, hasMore: true) ONLY
    transport.flushServerFrames(1);
    await clock.flushMicrotasks();
    // MUST STILL be warming & hold active until setLimit(0) exhausted frame arrives!
    expect(mountedAll.coverage().complete).toBe(false);
    expect(client.inspect().scheduler.holdCount).toBeGreaterThan(0);

    // Deliver setLimit(0) exhausted frame (30 rows)
    transport.holdServerFrames = false;
    transport.flushServerFrames();
    await clock.flushMicrotasks();
    await transport.idle();
    expect(mountedAll.values().length).toBe(30);
    expect(mountedAll.coverage().complete).toBe(true);
    expect(client.inspect().scheduler.holdCount).toBe(0);
    mountedAll.dispose();
    await clock.advanceBy(100);
    await transport.idle();

    // (Bug 7B) Exhausted expand preload with smaller chunkSize restores declared limit / unbounded on mount!
    const exhaustedBounded = client.preload(projectIssuesView, { projectId: ["p01"] }, {
      priority: "background",
      strategy: "expand",
      chunkSize: 10,
      maxRows: 100,
    });
    await transport.idle();
    expect(await exhaustedBounded.done).toEqual({ state: "completed", reason: "exhausted" });

    const mountedP01 = client.mount(projectIssuesView, { params: { projectId: "p01" } });
    await transport.idle();
    expect(mountedP01.windowLimit()).toBe(100);
    // Insert 15 more rows on server -> all 20 MUST flow through (not capped at chunkSize 10!)
    for (const row of makeIssues("p01", 15, 6)) {
      await client.tx.insert(issues, row).settled;
    }
    await transport.idle();
    expect(mountedP01.values().length).toBe(20);

    mountedP01.dispose();
    client.dispose();
    server.close();
  });

  it("13. seedLoadingRuntimeFromSettled filters partial/unadopted/mismatched cuts, copies hasMore, and reconciles ghost rows on first confirmed frame", async () => {
    const paged5View = defineView(
      "paged5Seed",
      { issues, route: routeState },
      (q, { issues, route }) =>
        q
          .from({ i: issues })
          .innerJoin({ r: route }, ({ i, r }) => eq(i.projectId, r.projectId))
          .orderBy(({ i }) => i.seq, "asc")
          .limit(5)
          .select(({ i }) => ({
            id: i.id,
            projectId: i.projectId,
            title: i.title,
            seq: i.seq,
            status: i.status,
          })),
    );
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [projects, issues],
      views: [paged5View],
      initialData: {
        projects: [{ id: "p1", name: "Core" }],
        issues: makeIssues("p1", 12),
      },
    });
    const client = createClient({
      transport: transport.client,
      views: [paged5View],
      localTables: [routeState],
    });

    const m1 = client.mount(paged5View, { params: { projectId: "p1" } });
    await transport.idle();
    expect(m1.values().length).toBe(5);
    expect(m1.hasMore()).toBe(true);

    // Mount m2 with explicit cutId while holding server frames so it seeds from m1
    transport.holdServerFrames = true;
    const m2 = client.mount(paged5View, { cutId: "explicit-m2", params: { projectId: "p1" } });
    expect(m2.loading()).toBe(false);
    expect(m2.hasMore()).toBe(true);
    expect(m2.values().length).toBe(5);
    await transport.idle();

    // Deliver a first confirmed snapshot frame for m2 where p1-i001 was removed on server:
    // ghost row p1-i001 MUST be reconciled away!
    const m2FrameIdx = transport.heldServerFrames.findIndex((m) => m.frame.cutId === "explicit-m2");
    expect(m2FrameIdx).toBeGreaterThanOrEqual(0);
    const [m2Msg] = transport.heldServerFrames.splice(m2FrameIdx, 1);
    const filteredFrame: DeltaFrame = {
      ...m2Msg!.frame,
      deltas: m2Msg!.frame.deltas.filter((d) => d.path[0] !== "p1-i001"),
    };
    transport.deliverCustomFrame(filteredFrame);
    await transport.idle();
    expect(m2.values().map((r) => r.id)).not.toContain("p1-i001");
    expect(m2.values().length).toBe(4);

    // Expand m1 to limit 10 (and dispose m2 so only m1 remains) -> m3 (limit 5) MUST NOT seed 10 rows from m1!
    m2.dispose();
    transport.holdServerFrames = false;
    m1.loadMore(5);
    await transport.idle();
    expect(m1.windowLimit()).toBe(10);
    expect(m1.values().length).toBe(10);

    transport.holdServerFrames = true;
    const m3 = client.mount(paged5View, { cutId: "explicit-m3", params: { projectId: "p1" } });
    expect(m3.loading()).toBe(true);
    expect(m3.values().length).toBe(0);
    transport.holdServerFrames = false;
    transport.flushServerFrames();
    await transport.idle();
    expect(m3.values().length).toBe(5);

    m1.dispose();
    m3.dispose();
    client.dispose();
    server.close();
  });

  it("14. parkRuntime + onFrameApplied reject adopting wider in-flight/settled loadMore + adoption isolation (8A) + hasForegroundCut (14)", async () => {
    const paged5View = defineView(
      "paged5Park",
      { issues, route: routeState },
      (q, { issues, route }) =>
        q
          .from({ i: issues })
          .innerJoin({ r: route }, ({ i, r }) => eq(i.projectId, r.projectId))
          .orderBy(({ i }) => i.seq, "asc")
          .limit(5)
          .select(({ i }) => ({
            id: i.id,
            projectId: i.projectId,
            title: i.title,
            seq: i.seq,
            status: i.status,
          })),
    );
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [projects, issues],
      views: [paged5View],
      initialData: {
        projects: [{ id: "p1", name: "Core" }, { id: "p2", name: "Mobile" }],
        issues: [...makeIssues("p1", 15), ...makeIssues("p2", 15)],
      },
    });
    const client = createClient({
      transport: transport.client,
      views: [paged5View],
      localTables: [routeState],
    });

    // (Bug 14) hasForegroundCut distinguishes foreground mounts from preloads & parked cuts
    expect(client.hasForegroundCut(paged5View, { projectId: "p1" })).toBe(false);
    const warm = client.preload(paged5View, { projectId: ["p1"] }, { priority: "background", strategy: "eager" });
    await transport.idle();
    await warm.done;
    expect(client.hasForegroundCut(paged5View, { projectId: "p1" })).toBe(false);

    const m1 = client.mount(paged5View, { params: { projectId: "p1" } });
    await transport.idle();
    expect(client.hasForegroundCut(paged5View, { projectId: "p1" })).toBe(true);
    expect(client.hasForegroundCut("paged5Park", { "route.projectId": ["p1"] })).toBe(true);
    expect(client.hasForegroundCut(paged5View, { projectId: "p2" })).toBe(false);

    // (Bug 6) Park with an IN-FLIGHT loadMore(5): must NOT be adopted before OR after the 10-row frame arrives!
    transport.holdServerFrames = true;
    m1.loadMore(5);
    client.park(m1, { ttlMs: 30_000 });
    expect(client.hasForegroundCut(paged5View, { projectId: "p1" })).toBe(false);

    const subsBefore = transport.sentByClient.filter((m) => m.type === "subscribe").length;
    // Before 10-row frame arrives: adoptForMount MUST refuse (requestedLimit 10 > declaredLimit 5)
    const m2 = client.mount(paged5View, { params: { projectId: "p1" } });
    expect(transport.sentByClient.filter((m) => m.type === "subscribe").length).toBe(subsBefore + 1);
    // Deliver held frames (including parked m1's 10-row windowReady frame with !grant!)
    transport.holdServerFrames = false;
    transport.flushServerFrames();
    await transport.idle();
    expect(m2.values().length).toBe(5);
    m2.dispose();
    await transport.idle();

    // After parked m1's 10-row frame arrived while parked: adoptForMount STILL refuses (confirmedLimit 10 > 5)!
    const subsBeforeM3 = transport.sentByClient.filter((m) => m.type === "subscribe").length;
    const m3 = client.mount(paged5View, { params: { projectId: "p1" } });
    await transport.idle();
    expect(transport.sentByClient.filter((m) => m.type === "subscribe").length).toBe(subsBeforeM3 + 1);
    expect(m3.values().length).toBe(5);
    m3.dispose();
    await transport.idle();

    // (Bug 8A) Mount WITHOUT explicit params (no privateParamsMirror), park it,
    // then mount WITH explicit params -> MUST NOT adopt (must stay isolated from global routeState)!
    client.singleton(routeState).set({ projectId: "p2" });
    await transport.idle();
    const unisolated = client.mount(paged5View);
    await transport.idle();
    client.park(unisolated, { ttlMs: 30_000 });

    const subsBeforeIsolated = transport.sentByClient.filter((m) => m.type === "subscribe").length;
    const isolated = client.mount(paged5View, { params: { projectId: "p2" } });
    await transport.idle();
    expect(transport.sentByClient.filter((m) => m.type === "subscribe").length).toBe(
      subsBeforeIsolated + 1,
    );
    // Changing global routeState MUST NOT affect isolated mount!
    client.singleton(routeState).set({ projectId: "p1" });
    await transport.idle();
    expect(isolated.values().every((r) => r.projectId === "p2")).toBe(true);

    isolated.dispose();
    client.dispose();
    server.close();
  });

  it("15. resetForSession clears rows while awaitingParamFrame + @resync evicts parked/warming cuts & resubscribes with paramEpoch/requestId", async () => {
    const paged5View = defineView(
      "paged5Reset",
      { issues, route: routeState },
      (q, { issues, route }) =>
        q
          .from({ i: issues })
          .innerJoin({ r: route }, ({ i, r }) => eq(i.projectId, r.projectId))
          .orderBy(({ i }) => i.seq, "asc")
          .limit(5)
          .select(({ i }) => ({
            id: i.id,
            projectId: i.projectId,
            title: i.title,
            seq: i.seq,
            status: i.status,
          })),
    );
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [projects, issues],
      views: [paged5View],
      initialData: {
        projects: [{ id: "p1", name: "Core" }, { id: "p2", name: "Mobile" }],
        issues: [...makeIssues("p1", 15), ...makeIssues("p2", 15)],
      },
    });
    const client = createClient({
      transport: transport.client,
      views: [paged5View],
      localTables: [routeState],
    });

    const mounted = client.mount(paged5View, { params: { projectId: "p1" } });
    await transport.idle();
    expect(mounted.count()).toBe(5);
    expect(mounted.hasMore()).toBe(true);

    // Put mount into awaitingParamFrame = true, then call resetSession():
    // old rows MUST clear synchronously, hasMore -> false, holds released!
    transport.holdServerFrames = true;
    mounted.updateParams({ "route.projectId": ["p2"] });
    client.resetSession();
    expect(mounted.count()).toBe(0);
    expect(mounted.hasMore()).toBe(false);
    expect(mounted.loading()).toBe(true);

    transport.holdServerFrames = false;
    transport.flushServerFrames();
    await transport.idle();
    expect(mounted.count()).toBe(5);
    expect(mounted.values().every((r) => r.projectId === "p2")).toBe(true);
    expect(client.inspect().scheduler.holdCount).toBe(0);

    // Expand window to 10, park another warm cut, then trigger @resync!
    mounted.loadMore(5);
    await transport.idle();
    expect(mounted.count()).toBe(10);

    const warmP1 = client.preload(paged5View, { projectId: ["p1"] }, {
      priority: "background",
      strategy: "eager",
      ttlMs: 30_000,
    });
    await transport.idle();
    await warmP1.done;
    expect(client.inspect().scheduler.cache.parkedViews).toBe(1);

    const sentBeforeResync = transport.sentByClient.length;
    transport.deliverCustomFrame({ cutId: "@resync", watermark: 100n, deltas: [] });
    await transport.idle();

    expect(client.inspect().scheduler.cache.parkedViews).toBe(0);
    const resyncMsgs = transport.sentByClient.slice(sentBeforeResync);
    const resyncSub = resyncMsgs.find((m) => m.type === "subscribe");
    const resyncLimit = resyncMsgs.find((m) => m.type === "setLimit");
    expect(resyncSub).toBeDefined();
    expect(resyncLimit).toBeDefined();
    if (resyncSub?.type === "subscribe" && resyncLimit?.type === "setLimit") {
      expect(resyncLimit.limit).toBe(10);
      expect(resyncLimit.paramEpoch).toBe(resyncSub.paramEpoch);
      expect(resyncLimit.requestId).toBeTypeOf("number");
    }
    expect(mounted.count()).toBe(10);
    expect(client.inspect().scheduler.holdCount).toBe(0);

    mounted.dispose();
    client.dispose();
    server.close();
  });

  it("16. scheduler regressions: eager-over-partial-expand, no orphaning, parked TTL preservation, idle queue recovery, byte-budget eviction, and online wakeup under holds", async () => {
    const clock = new FakeClock();
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [projects, issues],
      views: [projectIssuesView],
      initialData: {
        projects: [
          { id: "p1", name: "P1" },
          { id: "p2", name: "P2" },
          { id: "p3", name: "P3" },
          { id: "p4", name: "P4" },
          { id: "p5", name: "P5" },
        ],
        issues: [
          ...makeIssues("p1", 120),
          ...makeIssues("p2", 120),
          ...makeIssues("p3", 30),
          ...makeIssues("p4", 30),
          ...makeIssues("p5", 30),
        ],
      },
    });
    const client = createClient({
      transport: transport.client,
      views: [projectIssuesView],
      localTables: [routeState],
      scheduler: {
        clock,
        background: { concurrency: 1, chunkSize: 25, resumeDelayMs: 50, maxBufferedBytes: 24_000 },
        cache: { maxViews: 10 },
      },
    });

    // (Bug 10A/10B) Expand job paused at 25/100 + smaller job completes without orphaning + eager job requests 100!
    transport.holdServerFrames = true;
    const expand100 = client.preload(projectIssuesView, { projectId: ["p1"] }, {
      priority: "background",
      strategy: "expand",
      chunkSize: 25,
      maxRows: 100,
      ttlMs: 60_000,
    });
    await clock.flushMicrotasks();
    expand100.pause();
    transport.flushServerFrames(1);
    await clock.flushMicrotasks();
    expect(expand100.status().loadedRows).toBe(25);
    expect(expand100.status().state).toBe("suspended");

    // Smaller job (maxRows: 25) settles immediately WITHOUT parking/orphaning expand100!
    const small25 = client.preload(projectIssuesView, { projectId: ["p1"] }, {
      priority: "background",
      strategy: "expand",
      chunkSize: 25,
      maxRows: 25,
      ttlMs: 5_000,
    });
    expect(await small25.done).toEqual({ state: "completed", reason: "target" });
    expect(client.inspect().scheduler.cache.parkedViews).toBe(0);

    // Eager job on same partial cut MUST NOT complete at 25 rows — must request declaredLimit (100)!
    const eager100 = client.preload(projectIssuesView, { projectId: ["p1"] }, {
      priority: "background",
      strategy: "eager",
      ttlMs: 60_000,
    });
    await clock.flushMicrotasks();
    expect(eager100.status().state).toBe("running");
    const lastSetLimit = [...transport.sentByClient]
      .reverse()
      .find((m) => m.type === "setLimit");
    expect(lastSetLimit && lastSetLimit.type === "setLimit" ? lastSetLimit.limit : undefined).toBe(100);

    transport.holdServerFrames = false;
    transport.flushServerFrames();
    await clock.flushMicrotasks();
    await transport.idle();
    expect(await eager100.done).toEqual({ state: "completed", reason: "target" });
    expect(await expand100.done).toEqual({ state: "completed", reason: "target" });

    // (Bug 10C) Already-done parked cut preserves Math.max(remainingParkedTtlMs, ttlMs)
    await clock.advanceBy(5_000); // 55s remaining on p1
    const beforeHit = transport.sentByClient.length;
    const quickHit = client.preload(projectIssuesView, { projectId: ["p1"] }, {
      priority: "user-visible",
      strategy: "eager",
      ttlMs: 1_000,
    });
    expect(await quickHit.done).toEqual({ state: "completed", reason: "target" });
    // A fully covered user-visible hit must not promote then demote the parked cut.
    expect(transport.sentByClient).toHaveLength(beforeHit);
    await clock.advanceBy(2_000); // Would have expired if 1_000 overwrote 55_000!
    expect(client.inspect().scheduler.cache.parkedViews).toBe(1);

    // (Bug 12) pump() evicts oldest parked cut (p1, >5KB) so p3 can dispatch under maxBufferedBytes: 5_000!
    const warmP3 = client.preload(projectIssuesView, { projectId: ["p3"] }, {
      priority: "background",
      strategy: "eager",
      ttlMs: 60_000,
    });
    await clock.flushMicrotasks();
    await transport.idle();
    expect(await warmP3.done).toEqual({ state: "completed", reason: "exhausted" });
    expect(client.inspect().scheduler.metrics.evictions).toBeGreaterThanOrEqual(1);

    // (Bug 11A) Idle cut cancelled by foreground hold MUST re-queue and complete after hold releases!
    const idleJob = client.preload(projectIssuesView, { projectId: ["p4"] }, {
      priority: "idle",
      strategy: "eager",
    });
    await clock.flushMicrotasks();
    expect(clock.pendingIdleCount()).toBe(1);
    const hold = client.acquireForegroundHold("navigation", "critical");
    expect(clock.pendingIdleCount()).toBe(0);
    hold();
    await clock.advanceBy(50);
    expect(clock.pendingIdleCount()).toBe(1);
    await clock.runIdleCallbacks();
    await transport.idle();
    expect(await idleJob.done).toEqual({ state: "completed", reason: "exhausted" });

    // (Bug 11B) Idle cut promoted by a higher-priority job cancels idlePendingHandle & dispatches immediately!
    const idleP5 = client.preload(projectIssuesView, { projectId: ["p5"] }, {
      priority: "idle",
      strategy: "eager",
    });
    await clock.flushMicrotasks();
    expect(clock.pendingIdleCount()).toBe(1);
    const bgP5 = client.preload(projectIssuesView, { projectId: ["p5"] }, {
      priority: "background",
      strategy: "eager",
    });
    await clock.flushMicrotasks();
    expect(clock.pendingIdleCount()).toBe(0);
    await transport.idle();
    expect(await idleP5.done).toEqual({ state: "completed", reason: "exhausted" });
    expect(await bgP5.done).toEqual({ state: "completed", reason: "exhausted" });

    // (Bug 13) onOnlineChange(true) wakes queued user-visible preloads even while a foreground hold is active!
    transport.setStatus("reconnecting");
    const navHold = client.acquireForegroundHold("navigation", "critical");
    const uvOnline = client.preload(projectIssuesView, { projectId: ["p2"] }, {
      priority: "user-visible",
      strategy: "eager",
    });
    await clock.flushMicrotasks();
    expect(uvOnline.status().state).toBe("suspended");
    expect(uvOnline.status().reason).toBe("offline");

    // Go back online while navHold is STILL active -> user-visible preload MUST wake immediately!
    transport.setStatus("open");
    await clock.flushMicrotasks();
    await transport.idle();
    expect(await uvOnline.done).toEqual({ state: "completed", reason: "target" });
    navHold();

    client.dispose();
    server.close();
  });

  it("17. reactive params on physicalCutPool merged cuts route through managed handle without corrupting sibling pooled mounts (8B)", async () => {
    const openProjectIssuesView = defineView(
      "openProjectIssues",
      { issues, route: routeState },
      (q, { issues, route }) =>
        q
          .from({ i: issues })
          .innerJoin({ r: route }, ({ i, r }) => eq(i.projectId, r.projectId))
          .where(({ i }) => eq(i.status, "open"))
          .orderBy(({ i }) => i.seq, "asc")
          .select(({ i }) => ({
            id: i.id,
            projectId: i.projectId,
            title: i.title,
            seq: i.seq,
            status: i.status,
          })),
    );
    const bundle: CompiledPlanBundle = {
      protocolVersion: 1,
      graphFingerprint: "g-reactive-pool",
      bundleFingerprint: "b-reactive-pool",
      views: {
        projectIssues: {
          viewName: "projectIssues",
          planFingerprint: "fp-all",
          rootTable: "issues",
          wireProjection: "minimal",
          projectedColumns: { issues: ["id", "projectId", "title", "seq", "status"] },
        },
        openProjectIssues: {
          viewName: "openProjectIssues",
          planFingerprint: "fp-open",
          rootTable: "issues",
          wireProjection: "minimal",
          projectedColumns: { issues: ["id", "projectId", "title", "seq", "status"] },
          mergedInto: "projectIssues",
        },
      },
      mergedCuts: [
        {
          physicalCutName: "projectIssues",
          rootTable: "issues",
          routeIds: ["board"],
          logicalViews: ["projectIssues", "openProjectIssues"],
          subsumedViews: ["openProjectIssues"],
          unionProjectedColumns: { issues: ["id", "projectId", "title", "seq", "status"] },
          clientRefinements: {
            openProjectIssues: {
              columns: ["id", "projectId", "title", "seq", "status"],
              filterPredicate: { op: "eq", field: "status", value: "open" },
            },
          },
          savedSubscriptions: 1,
        },
      ],
      relCountRewrites: [],
      pushdownRewrites: [],
      sqlProjections: { projectIssues: { issues: ["id", "projectId", "title", "seq", "status"] } },
      routeSsrPlans: {},
    };

    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [projects, issues],
      views: [projectIssuesView, openProjectIssuesView],
      compiledPlans: bundle,
      initialData: {
        projects: [{ id: "p1", name: "Core" }, { id: "p2", name: "Mobile" }],
        issues: [...makeIssues("p1", 6), ...makeIssues("p2", 4)],
      },
    });
    const client = createClient({
      transport: transport.client,
      views: [projectIssuesView, openProjectIssuesView],
      localTables: [routeState],
      compiledPlans: bundle,
    });

    let activeProject = "p1";
    const reactiveObservers = new Set<() => void>();
    setReactiveBridge({
      readValue: (src) => src.get(),
      trackStream: () => {},
      observe: (fn) => {
        reactiveObservers.add(fn);
        fn();
        return () => reactiveObservers.delete(fn);
      },
    });
    try {
      // Both physical and subsumed mounts share one physicalCutPool cut for p1
      const physHandle = client.mount(projectIssuesView, {
        params: { projectId: () => activeProject },
      });
      const subHandle = client.mount(openProjectIssuesView, {
        params: { projectId: "p1" },
      });
      await transport.idle();
      expect(transport.sentByClient.filter((m) => m.type === "subscribe").length).toBe(1);
      expect(physHandle.values().length).toBe(6);
      expect(subHandle.values().length).toBe(3);

      // Update reactive param on physHandle -> MUST detach physHandle to p2 via handle.updateParams
      // WITHOUT corrupting sibling pooled subHandle (which stays on p1)!
      activeProject = "p2";
      for (const fn of [...reactiveObservers]) fn();
      await transport.idle();
      expect(physHandle.values().length).toBe(4);
      expect(physHandle.values().every((r) => r.projectId === "p2")).toBe(true);
      expect(subHandle.values().length).toBe(3);
      expect(subHandle.values().every((r) => r.projectId === "p1")).toBe(true);

      physHandle.dispose();
      subHandle.dispose();
    } finally {
      setReactiveBridge(undefined);
      client.dispose();
      server.close();
    }
  });

  it("18. surface wrapNoopDispose binds prefetchMore/loadMore to underlying MountRuntime without spilling buffered rows or leaking pagination holds (P0-1, P0-2)", async () => {
    const paged25View = defineView(
      "paged25Surface",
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
    const issuesSurface = defineSurface({ views: { list: paged25View } }, () => null);
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [projects, issues],
      views: [paged25View],
      initialData: {
        projects: [{ id: "p1", name: "Core" }],
        issues: makeIssues("p1", 150),
      },
    });
    const client = createClient({
      transport: transport.client,
      views: [paged25View],
      localTables: [routeState],
    });

    const resolved = issuesSurface.resolve(client);
    const list = resolved.req.views.list;
    await transport.idle();

    expect(list.count()).toBe(25);
    expect(list.values().length).toBe(25);
    expect(list.hasMore()).toBe(true);
    expect(client.inspect().scheduler.holdCount).toBe(0);

    // Calling wrapper.dispose() / wrapper.rows.dispose() must be a no-op
    list.dispose();
    list.rows.dispose();
    expect(list.stats().active).toBe(true);

    // Hover +25 via surface wrapper -> visible count MUST stay 25 (zero spill!)
    list.prefetchMore(25);
    await transport.idle();
    expect(list.count()).toBe(25);
    expect(list.values().length).toBe(25);
    expect(client.inspect().scheduler.holdCount).toBe(0);

    // Hover +100 via surface wrapper -> visible count MUST stay 25!
    list.prefetchMore(100);
    await transport.idle();
    expect(list.count()).toBe(25);
    expect(list.values().length).toBe(25);
    expect(client.inspect().scheduler.holdCount).toBe(0);

    // Click loadMore(25) after hover +100 -> reveals 50 synchronously and NEVER shrinks back or spills!
    const setLimitsBefore = transport.sentByClient.filter((m) => m.type === "setLimit").length;
    list.loadMore(25);
    expect(list.count()).toBe(50);
    expect(list.values().length).toBe(50);
    expect(list.windowLimit()).toBe(50);
    expect(transport.sentByClient.filter((m) => m.type === "setLimit").length).toBe(setLimitsBefore);
    await transport.idle();
    expect(list.count()).toBe(50);
    expect(client.inspect().scheduler.holdCount).toBe(0);

    // Cold loadMore(100) beyond buffered 125 acquires hold, settles cleanly, and releases hold to 0
    transport.holdServerFrames = true;
    list.loadMore(100);
    expect(client.inspect().scheduler.holdCount).toBe(1);
    transport.holdServerFrames = false;
    transport.flushServerFrames();
    await transport.idle();
    expect(list.count()).toBe(150);
    expect(client.inspect().scheduler.holdCount).toBe(0);

    // Hold during dispose also returns to 0
    resolved.dispose();
    await transport.idle();
    expect(client.inspect().scheduler.holdCount).toBe(0);

    client.dispose();
    server.close();
  });

  it("19. resetSession rejects delayed old-epoch prefetchMore frames (P0-3), resubscribe with hidden buffer reveals all 50 on loadMore (P1-2), second mount never flashes >25 (P1-5), SSR hydration respects cap (P1-7), offline pagination replays on reconnect (P1-8)", async () => {
    const paged25View = defineView(
      "paged25Regressions",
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
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [projects, issues],
      views: [paged25View],
      initialData: {
        projects: [{ id: "p1", name: "Core" }],
        issues: makeIssues("p1", 80),
      },
    });
    const client = createClient({
      transport: transport.client,
      views: [paged25View],
      localTables: [routeState],
    });

    const m1 = client.mount(paged25View, { params: { projectId: "p1" } });
    await transport.idle();
    expect(m1.count()).toBe(25);

    // (P0-3) Delayed old-epoch prefetchMore frame arriving after resetSession() MUST be rejected
    transport.holdServerFrames = true;
    m1.prefetchMore(25);
    await transport.idle();
    const oldPrefetchFrame = transport.heldServerFrames.splice(0, 1)[0]!;
    expect(oldPrefetchFrame.frame.deltas.length).toBe(25);

    client.resetSession();
    expect(m1.count()).toBe(0);
    // Deliver delayed old-epoch prefetchMore frame BEFORE the fresh subscribe snapshot arrives!
    transport.deliverCustomFrame(oldPrefetchFrame.frame);
    await transport.idle();
    expect(m1.count()).toBe(0);

    // Now deliver fresh snapshot -> ONLY 25 rows (rows 26..50 never resurrected!)
    transport.holdServerFrames = false;
    transport.flushServerFrames();
    await transport.idle();
    expect(m1.count()).toBe(25);
    expect(m1.values().length).toBe(25);
    expect(m1.stats().mirrorRows).toBe(25);

    // (P1-5) Second mount while first mount has hidden buffered rows (50 in mirror, 25 visible) MUST NEVER flash >25!
    m1.prefetchMore(25);
    await transport.idle();
    expect(m1.count()).toBe(25);
    expect(m1.stats().mirrorRows).toBe(50);

    transport.holdServerFrames = true;
    const seenM2Counts: number[] = [];
    const m2 = client.mount(paged25View, { cutId: "explicit-m2-buf", params: { projectId: "p1" } });
    seenM2Counts.push(m2.count());
    const unsubM2 = m2.count.subscribe((c) => seenM2Counts.push(c));
    expect(m2.count()).toBe(25);
    expect(m2.values().length).toBe(25);
    expect(m2.hasMore()).toBe(true);
    transport.holdServerFrames = false;
    transport.flushServerFrames();
    await transport.idle();
    unsubM2();
    expect(seenM2Counts.every((c) => c <= 25)).toBe(true);
    expect(m2.count()).toBe(25);
    m2.dispose();
    await transport.idle();

    // (P1-2) Resubscribe with hidden buffer: subsequent loadMore(25) still reveals all 50 rows!
    // m1 still has 50 rows in mirror & 25 visible; trigger @resync (resubscribe) and deliver a snapshot with 50 rows
    transport.holdServerFrames = true;
    transport.deliverCustomFrame({ cutId: "@resync", watermark: 500n, deltas: [] });
    await transport.idle();
    // Flush fresh snapshot & then loadMore(25)
    transport.holdServerFrames = false;
    transport.flushServerFrames();
    await transport.idle();
    expect(m1.count()).toBe(25);
    m1.loadMore(25);
    await transport.idle();
    expect(m1.count()).toBe(50);
    expect(m1.values().length).toBe(50);

    m1.dispose();
    client.dispose();

    // (P1-7) SSR hydration with >25 rows respects currentLimit(25) and does NOT assume confirmed window
    const ssrTransport = createControlledTransport();
    server.attachTransport(ssrTransport.server);
    const ssrClient = createClient({
      transport: ssrTransport.client,
      views: [paged25View],
      localTables: [routeState],
    });
    hydrateClient(ssrClient, {
      watermark: "10",
      tables: { issues: makeIssues("p1", 50) },
    });
    ssrTransport.holdServerFrames = true;
    const ssrMount = ssrClient.mount(paged25View, { params: { projectId: "p1" } });
    expect(ssrMount.loading()).toBe(false);
    expect(ssrMount.count()).toBe(25);
    expect(ssrMount.coverage().complete).toBe(false);
    ssrTransport.holdServerFrames = false;
    ssrTransport.flushServerFrames();
    await ssrTransport.idle();
    expect(ssrMount.count()).toBe(25);
    expect(ssrMount.coverage().complete).toBe(true);
    ssrMount.dispose();
    ssrClient.dispose();

    // (P1-8) Offline pagination: reveals buffered rows offline without acquiring holds/stuck expanding, and replays setLimit on reconnect
    const rawOff = createControlledTransport();
    const offlineTransport = createOfflineTransport(rawOff.client, { autoDetectOnline: false });
    server.attachTransport(rawOff.server);
    const offClient = createClient({
      transport: offlineTransport,
      views: [paged25View],
      localTables: [routeState],
    });
    const offMount = offClient.mount(paged25View, { params: { projectId: "p1" } });
    await rawOff.idle();
    expect(offMount.count()).toBe(25);

    offMount.prefetchMore(25);
    await rawOff.idle();
    expect(offMount.count()).toBe(25);

    offlineTransport.setOnline(false);
    // Offline loadMore(25) reveals buffered rows synchronously
    offMount.loadMore(25);
    expect(offMount.count()).toBe(50);
    expect(offMount.expanding?.()).toBe(false);
    expect(offClient.inspect().scheduler.holdCount).toBe(0);

    // Offline loadMore(25) beyond buffer does NOT stick expanding=true or acquire holds, and replays limit=75 on reconnect!
    offMount.loadMore(25);
    expect(offMount.expanding?.()).toBe(false);
    expect(offClient.inspect().scheduler.holdCount).toBe(0);

    offlineTransport.setOnline(true);
    await rawOff.idle();
    expect(offMount.count()).toBe(75);
    expect(offMount.expanding?.()).toBe(false);

    offMount.dispose();
    offClient.dispose();
    offlineTransport.close();
    server.close();
  });

  it("20. reactive expanding() LiveValue tracks cold loadMore, stays false on prefetchMore & 0ms buffered loadMore, and forwards through derived & surface views (P1-12)", async () => {
    const paged25View = defineView(
      "paged25Expanding",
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
    const derivedPaged = defineDerivedView({
      name: "derivedPaged25Expanding",
      from: paged25View,
    });
    const surf = defineSurface({ views: { base: paged25View, derived: derivedPaged } }, () => null);
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [projects, issues],
      views: [paged25View],
      initialData: {
        projects: [{ id: "p1", name: "Core" }],
        issues: makeIssues("p1", 100),
      },
    });
    const client = createClient({
      transport: transport.client,
      views: [paged25View],
      localTables: [routeState],
    });

    const resolved = surf.resolve(client);
    const base = resolved.req.views.base;
    const derived = resolved.req.views.derived;
    await transport.idle();

    const baseTransitions: boolean[] = [];
    const derivedTransitions: boolean[] = [];
    const u1 = base.expanding!.subscribe((v) => baseTransitions.push(v));
    const u2 = derived.expanding!.subscribe((v) => derivedTransitions.push(v));

    expect(base.expanding!()).toBe(false);
    expect(derived.expanding!()).toBe(false);

    // 1. Cold loadMore(25) -> expanding flips true while awaiting server, then false on confirm!
    transport.holdServerFrames = true;
    base.loadMore(25);
    expect(base.expanding!()).toBe(true);
    expect(derived.expanding!()).toBe(true);
    expect(baseTransitions).toEqual([true]);
    expect(derivedTransitions).toEqual([true]);

    transport.holdServerFrames = false;
    transport.flushServerFrames();
    await transport.idle();
    expect(base.count()).toBe(50);
    expect(base.expanding!()).toBe(false);
    expect(derived.expanding!()).toBe(false);
    expect(baseTransitions).toEqual([true, false]);
    expect(derivedTransitions).toEqual([true, false]);

    // 2. prefetchMore(25) -> expanding MUST stay false!
    transport.holdServerFrames = true;
    base.prefetchMore(25);
    expect(base.expanding!()).toBe(false);
    expect(derived.expanding!()).toBe(false);
    transport.holdServerFrames = false;
    transport.flushServerFrames();
    await transport.idle();
    expect(base.count()).toBe(50);
    expect(base.expanding!()).toBe(false);
    expect(baseTransitions).toEqual([true, false]);

    // 3. loadMore(25) revealing already-buffered rows in 0ms -> expanding MUST stay false!
    base.loadMore(25);
    expect(base.count()).toBe(75);
    expect(base.expanding!()).toBe(false);
    expect(derived.expanding!()).toBe(false);
    expect(baseTransitions).toEqual([true, false]);
    expect(derivedTransitions).toEqual([true, false]);

    u1();
    u2();
    resolved.dispose();
    client.dispose();
    server.close();
  });
});
