import { describe, expect, it } from "vitest";
import { eq } from "@tanstack/db";
import { AsyncResult, clock, type DeltaFrame } from "@doeixd/uivm-core";
import {
  createClient,
  createOfflineTransport,
  createServer,
  defineAction,
  defineDerivedValue,
  defineDerivedView,
  defineView,
  hydrateClient,
  implementAction,
  localSingleton,
  table,
  type ClientMessage,
  type ClientStatus,
  type SchedulerClock,
  type ServerMessage,
  type Transport,
} from "../src/index.js";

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
}

interface ControlledTransport {
  readonly client: Transport;
  readonly server: Transport;
  readonly sentByClient: Array<ClientMessage & { readonly clientId?: string }>;
  readonly sentByServer: ServerMessage[];
  holdServerFrames: boolean;
  readonly heldServerFrames: ServerMessage[];
  holdClientMessages: boolean;
  readonly heldClientMessages: ClientMessage[];
  flushClientMessages(count?: number): void;
  flushServerFrames(count?: number): void;
  deliverRawMessage(msg: unknown): void;
  deliverCustomFrame(frame: DeltaFrame): void;
  idle(): Promise<void>;
}

function createControlledTransport(): ControlledTransport {
  const clientListeners = new Set<(m: any) => void>();
  const serverListeners = new Set<(m: any) => void>();
  const sentByClient: Array<ClientMessage & { readonly clientId?: string }> = [];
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
    client: {
      send(message: ClientMessage | ServerMessage) {
        const cm = message as ClientMessage & { readonly clientId?: string };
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
      status: "open",
    },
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
    deliverRawMessage(msg: unknown) {
      for (const l of [...clientListeners]) l(msg);
    },
    deliverCustomFrame(frame: DeltaFrame) {
      const msg: ServerMessage = { type: "frame", frame };
      for (const l of [...clientListeners]) l(msg);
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
// Test Schema & Views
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

const routeState = localSingleton("route", {
  projectId: "pA",
});

const paged25View = defineView(
  "paged25Issues",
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
  "paged100Issues",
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

describe("Codex pagination, scheduler races, clientId controls & DevTools alignment", () => {
  it("1. attaches clientId to every cut-control message and preserves clientId + serialized FIFO replay in offline transport", async () => {
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [issues],
      views: [paged25View],
      initialData: {
        issues: [...makeIssues("pA", 60), ...makeIssues("pB", 40)],
      },
    });
    const offline = createOfflineTransport(transport.client, { autoDetectOnline: false });
    const client = createClient({
      transport: offline,
      views: [paged25View],
      localTables: [routeState],
    });

    // subscribe
    const mounted = client.mount(paged25View, { params: { projectId: "pA" } });
    await transport.idle();

    // updateParams
    mounted.updateParams({ "route.projectId": ["pB"] });
    await transport.idle();

    // park + adopt triggers setPriority
    client.park(mounted, { ttlMs: 30_000 });
    const adopted = client.mount(paged25View, { params: { projectId: "pB" } });
    await transport.idle();

    // setLimit
    adopted.loadMore(25);
    await transport.idle();

    // Verify reconnect preserves clientId on resubscribe + setLimit
    const sentBeforeDrop = transport.sentByClient.length;
    offline.setOnline(false);

    // Queue 3 offline mutations while offline
    const tx1 = client.tx.patch(issues, "pB-i001", { title: "Step 1" });
    const tx2 = client.tx.patch(issues, "pB-i002", { title: "Step 2" });
    const tx3 = client.tx.patch(issues, "pB-i003", { title: "Step 3" });
    expect(offline.queuedCount()).toBe(3);

    // Hold server frames when coming back online to verify STRICT serialized 1-at-a-time replay!
    transport.holdServerFrames = true;
    offline.setOnline(true);
    await transport.idle();

    // Resubscribe + setLimit sent on reconnect MUST carry clientId
    const reconnectControls = transport.sentByClient.slice(sentBeforeDrop);
    const resub = reconnectControls.find((m) => m.type === "subscribe");
    expect(resub?.clientId).toBeTruthy();

    // Only the FIRST offline mutation should have been sent onto the wire before its @ack returns!
    const sentMutatesWhileHeld = reconnectControls.filter((m) => m.type === "mutate");
    expect(sentMutatesWhileHeld.length).toBe(1);
    expect(sentMutatesWhileHeld[0]!.key).toBe("pB-i001");
    expect(offline.queuedCount()).toBe(2);

    // Flush frames for resubscribe + first mutation @ack -> second mutation sent!
    transport.holdServerFrames = false;
    transport.flushServerFrames();
    await Promise.all([tx1.settled, tx2.settled, tx3.settled]);
    await transport.idle();

    const allReplayMutates = transport.sentByClient
      .slice(sentBeforeDrop)
      .filter((m) => m.type === "mutate");
    expect(allReplayMutates.map((m) => m.key)).toEqual(["pB-i001", "pB-i002", "pB-i003"]);
    expect(offline.queuedCount()).toBe(0);

    // unsubscribe
    adopted.dispose();
    await transport.idle();

    // Every single cut-control message ever sent must carry the same non-empty clientId
    const controlTypes = new Set(["subscribe", "updateParams", "setLimit", "setPriority", "unsubscribe"]);
    const controls = transport.sentByClient.filter((m) => controlTypes.has(m.type));
    const seenTypes = new Set(controls.map((m) => m.type));
    expect(seenTypes).toEqual(controlTypes);
    const expectedClientId = controls[0]!.clientId;
    expect(typeof expectedClientId).toBe("string");
    expect(expectedClientId!.length).toBeGreaterThan(0);
    for (const msg of controls) {
      expect(msg.clientId).toBe(expectedClientId);
    }

    client.dispose();
    offline.close();
    server.close();
  });

  it("2. (P1-4) adopting a mid-flight chunked background preload reissues foreground setLimit with fresh monotonic requestId and completes all 100 rows", async () => {
    const clock = new FakeClock();
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [issues],
      views: [paged100View],
      initialData: {
        issues: makeIssues("pA", 120),
      },
    });
    const client = createClient({
      transport: transport.client,
      views: [paged100View],
      localTables: [routeState],
      scheduler: { clock, background: { chunkSize: 25, resumeDelayMs: 0 } },
    });

    // Hold client -> server messages after chunk 1 completes so chunk 2's background setLimit is in flight!
    const warm = client.preload(
      paged100View,
      { projectId: "pA" },
      { priority: "background", strategy: "expand", chunkSize: 25, maxRows: 100 },
    );

    // Let chunk 1 (25 rows) confirm, but hold chunk 2's setLimit on client -> server wire
    transport.holdServerFrames = true;
    await clock.flushMicrotasks();
    // Chunk 1 subscribe ran on server and its frame is held
    expect(transport.heldServerFrames.length).toBe(1);
    expect(transport.heldServerFrames[0]!.frame.windowReady?.appliedLimit).toBe(25);

    // Hold outbound client messages BEFORE delivering chunk 1 so chunk 2's background setLimit(50) stays in flight
    transport.holdClientMessages = true;
    transport.flushServerFrames(1);
    await clock.flushMicrotasks();

    // Chunk 2 background setLimit(50, priority: "background") is now queued on wire!
    expect(warm.status().loadedRows).toBe(25);
    expect(warm.status().inFlight).toBe(true);
    const bgSetLimit = transport.heldClientMessages.find((m) => m.type === "setLimit");
    expect(bgSetLimit).toBeDefined();
    expect(bgSetLimit?.type === "setLimit" && bgSetLimit.priority).toBe("background");

    // Foreground mounts! Even if setPriority("user-visible") arrives before the background setLimit
    // (causing server to drop the background setLimit!), promoteToForeground MUST reissue
    // a foreground setLimit(100) with a strictly greater monotonic requestId!
    const mounted = client.mount(paged100View, { params: { projectId: "pA" } });
    await clock.flushMicrotasks();

    const setLimitsForCut = transport.sentByClient.filter(
      (m): m is Extract<ClientMessage, { type: "setLimit" }> =>
        m.type === "setLimit" && m.cutId === mounted.cutId,
    );
    expect(setLimitsForCut.length).toBeGreaterThanOrEqual(2);
    const fgSetLimit = setLimitsForCut.at(-1)!;
    expect(fgSetLimit.priority).toBe("user-visible");
    expect(fgSetLimit.limit).toBe(100);
    expect(fgSetLimit.requestId!).toBeGreaterThan(setLimitsForCut[0]!.requestId!);

    // Deliver in worst-case order: setPriority("user-visible") FIRST, then stale bg setLimit, then fg setLimit!
    const prioIdx = transport.heldClientMessages.findIndex((m) => m.type === "setPriority");
    if (prioIdx > 0) {
      const [prio] = transport.heldClientMessages.splice(prioIdx, 1);
      transport.heldClientMessages.unshift(prio!);
    }
    transport.holdClientMessages = false;
    transport.holdServerFrames = false;
    transport.flushClientMessages();
    await transport.idle();

    expect(await warm.done).toEqual({ state: "promoted" });
    expect(mounted.values().length).toBe(100);
    expect(mounted.expanding?.()).toBe(false);
    expect(mounted.coverage().complete).toBe(true);
    expect(client.inspect().scheduler.holdCount).toBe(0);

    mounted.dispose();
    client.dispose();
    server.close();
  });

  it("3. (P1-5) reusing a parked foreground preload or parked foreground cut at background priority syncs priority bidirectionally and never stalls inFlightCount", async () => {
    const clock = new FakeClock();
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [issues],
      views: [paged100View],
      initialData: {
        issues: [...makeIssues("pA", 120), ...makeIssues("pB", 60)],
      },
    });
    const client = createClient({
      transport: transport.client,
      views: [paged100View],
      localTables: [routeState],
      scheduler: { clock, background: { concurrency: 1, chunkSize: 25, resumeDelayMs: 0 } },
    });

    // Step 1: Run a foreground-priority preload up to 25 rows -> completes & parks with server cut.priority === "user-visible"!
    const fgWarm = client.preload(
      paged100View,
      { projectId: "pA" },
      { priority: "user-visible", strategy: "expand", chunkSize: 25, maxRows: 25, ttlMs: 30_000 },
    );
    await clock.flushMicrotasks();
    await transport.idle();
    expect(await fgWarm.done).toEqual({ state: "completed", reason: "target" });
    expect(client.inspect().scheduler.inFlightCount).toBe(0);

    // Step 2: Reuse the parked foreground cut at BACKGROUND priority up to 75 rows!
    const bgWarm = client.preload(
      paged100View,
      { projectId: "pA" },
      { priority: "background", strategy: "expand", chunkSize: 25, maxRows: 75, ttlMs: 30_000 },
    );
    // Also queue a second background preload to prove concurrency=1 is NOT stalled!
    const bgWarmB = client.preload(
      paged100View,
      { projectId: "pB" },
      { priority: "background", strategy: "expand", chunkSize: 25, maxRows: 50, ttlMs: 30_000 },
    );

    await clock.advanceBy(10);
    await transport.idle();

    expect(await bgWarm.done).toEqual({ state: "completed", reason: "target" });
    expect(await bgWarmB.done).toEqual({ state: "completed", reason: "target" });
    expect(bgWarm.status().loadedRows).toBe(75);
    expect(bgWarmB.status().loadedRows).toBe(50);
    expect(client.inspect().scheduler.inFlightCount).toBe(0);

    // Verify monotonic requestIds on pA's physical cut (no collisions!)
    const pACutIds = new Set(
      transport.sentByClient
        .filter((m) => m.type === "subscribe" && (m.params["route.projectId"]?.[0] === "pA"))
        .map((m) => m.cutId),
    );
    expect(pACutIds.size).toBe(1);
    const pACutId = [...pACutIds][0]!;
    const reqIds = transport.sentByClient
      .filter((m) => m.type === "setLimit" && m.cutId === pACutId)
      .map((m) => (m as Extract<ClientMessage, { type: "setLimit" }>).requestId!);
    for (let i = 1; i < reqIds.length; i++) {
      expect(reqIds[i]!).toBeGreaterThan(reqIds[i - 1]!);
    }

    // Also verify: setPriority("background") was sent before background setLimit!
    const downgrade = transport.sentByClient.find(
      (m) => m.type === "setPriority" && m.cutId === pACutId && m.priority === "background",
    );
    expect(downgrade).toBeDefined();

    client.dispose();
    server.close();
  });

  it("4. (P1-6) SSR hydration of Project A does NOT mark speculative Project B preload as ready/empty", async () => {
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [issues],
      views: [paged25View],
      initialData: {
        issues: [...makeIssues("pA", 30), ...makeIssues("pB", 30)],
      },
    });
    const client = createClient({
      transport: transport.client,
      views: [paged25View],
      localTables: [routeState],
    });

    // Hydrate SSR snapshot for Project A ONLY
    hydrateClient(client, {
      watermark: "10",
      tables: { issues: makeIssues("pA", 25) },
    });

    transport.holdServerFrames = true;

    // Project A initial SSR mount IS hydrated immediately (loading: false, 25 rows)
    const mountA = client.mount(paged25View, { params: { projectId: "pA" } });
    expect(mountA.loading()).toBe(false);
    expect(mountA.count()).toBe(25);

    // Hovering cold Project B creates a speculative preload: MUST stay loading: true until B's frame arrives!
    client.preload(paged25View, { projectId: "pB" });
    await transport.idle();

    // Click Project B BEFORE B's server frame arrives -> adopts B's speculative preload
    const mountB = client.mount(paged25View, { params: { projectId: "pB" } });
    expect(mountB.loading()).toBe(true);
    expect(mountB.count()).toBe(0);

    // Now deliver server frames -> B transitions to loading: false with its real 25 rows!
    transport.holdServerFrames = false;
    transport.flushServerFrames();
    await transport.idle();

    expect(mountB.loading()).toBe(false);
    expect(mountB.count()).toBe(25);
    expect(mountB.values().every((r) => r.projectId === "pB")).toBe(true);

    mountA.dispose();
    mountB.dispose();
    client.dispose();
    server.close();
  });

  it("5. (P2-1) parking a cut during foreground pagination releases foreground holds immediately while late frame warms BFCache", async () => {
    const clock = new FakeClock();
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [issues],
      views: [paged25View],
      initialData: {
        issues: makeIssues("pA", 60),
      },
    });
    const client = createClient({
      transport: transport.client,
      views: [paged25View],
      localTables: [routeState],
      scheduler: { clock, background: { resumeDelayMs: 0 } },
    });

    const mounted = client.mount(paged25View, { params: { projectId: "pA" } });
    await transport.idle();
    expect(mounted.count()).toBe(25);
    expect(client.inspect().scheduler.holdCount).toBe(0);

    // Trigger foreground loadMore(25) while holding server response -> pagination hold is active!
    transport.holdServerFrames = true;
    mounted.loadMore(25);
    expect(mounted.expanding?.()).toBe(true);
    expect(client.inspect().scheduler.holdCount).toBe(1);
    expect(client.inspect().scheduler.activeHoldReasons).toContain("pagination");

    // Park the cut while pagination is still in flight -> foreground hold MUST be released immediately!
    client.park(mounted, { ttlMs: 30_000 });
    expect(client.inspect().scheduler.holdCount).toBe(0);
    expect(client.inspect().scheduler.activeHoldReasons).not.toContain("pagination");

    // Late 50-row response arrives while parked -> warms the parked cut cleanly!
    transport.holdServerFrames = false;
    transport.flushServerFrames();
    await transport.idle();
    expect(client.inspect().scheduler.holdCount).toBe(0);
    expect(mounted.expanding?.()).toBe(false);
    expect(mounted.count()).toBe(50);

    client.dispose();
    server.close();
  });

  it("6. (P2-2) parking during initial subscribe + rapid return does NOT issue duplicate same-limit setLimit or flip expanding to true", async () => {
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [issues],
      views: [paged25View],
      initialData: {
        issues: makeIssues("pA", 60),
      },
    });
    const client = createClient({
      transport: transport.client,
      views: [paged25View],
      localTables: [routeState],
    });

    // Hold initial subscribe frame on wire
    transport.holdServerFrames = true;
    const m1 = client.mount(paged25View, { params: { projectId: "pA" } });
    expect(m1.loading()).toBe(true);
    expect(m1.expanding?.()).toBe(false);
    expect(client.inspect().scheduler.holdCount).toBe(1);

    // Park BEFORE initial subscribe returns -> releases foreground-subscribe hold
    client.park(m1, { ttlMs: 30_000 });
    expect(client.inspect().scheduler.holdCount).toBe(0);

    const setLimitsBeforeReturn = transport.sentByClient.filter((m) => m.type === "setLimit").length;
    const subsBeforeReturn = transport.sentByClient.filter((m) => m.type === "subscribe").length;

    // Rapidly return to the same route BEFORE initial subscribe returns!
    const m2 = client.mount(paged25View, { params: { projectId: "pA" } });
    expect(m2.cutId).toBe(m1.cutId);
    expect(transport.sentByClient.filter((m) => m.type === "subscribe").length).toBe(subsBeforeReturn);
    // MUST NOT send duplicate same-limit setLimit and MUST NOT flip expanding to true!
    expect(transport.sentByClient.filter((m) => m.type === "setLimit").length).toBe(setLimitsBeforeReturn);
    expect(m2.expanding?.()).toBe(false);
    expect(m2.loading()).toBe(true);
    // Foreground subscribe hold IS reacquired while waiting for initial frame
    expect(client.inspect().scheduler.holdCount).toBe(1);

    // Deliver initial subscribe frame -> settles cleanly
    transport.holdServerFrames = false;
    transport.flushServerFrames();
    await transport.idle();

    expect(m2.loading()).toBe(false);
    expect(m2.expanding?.()).toBe(false);
    expect(m2.count()).toBe(25);
    expect(client.inspect().scheduler.holdCount).toBe(0);

    m2.dispose();
    client.dispose();
    server.close();
  });

  it("7. (P2-5) adopting a prefetched/buffered parked cut restores instantly with declared visible cap without exposing buffered rows prematurely", async () => {
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [issues],
      views: [paged25View],
      initialData: {
        issues: makeIssues("pA", 80),
      },
    });
    const client = createClient({
      transport: transport.client,
      views: [paged25View],
      localTables: [routeState],
    });

    const m1 = client.mount(paged25View, { params: { projectId: "pA" } });
    await transport.idle();
    expect(m1.count()).toBe(25);

    // Hover "Load 25 more" -> prefetchMore(25) buffers rows 26..50 while visible count stays 25
    m1.prefetchMore(25);
    await transport.idle();
    expect(m1.count()).toBe(25);
    expect(m1.hasMore()).toBe(true);

    // Navigate away -> park the prefetched cut
    client.park(m1, { ttlMs: 30_000 });
    const subsBefore = transport.sentByClient.filter((m) => m.type === "subscribe").length;
    const setLimitsBefore = transport.sentByClient.filter((m) => m.type === "setLimit").length;

    // Navigate back -> MUST adopt instantly (0 new subscribes, 0 setLimits), visible cap stays 25!
    const m2 = client.mount(paged25View, { params: { projectId: "pA" } });
    expect(m2.cutId).toBe(m1.cutId);
    expect(transport.sentByClient.filter((m) => m.type === "subscribe").length).toBe(subsBefore);
    expect(transport.sentByClient.filter((m) => m.type === "setLimit").length).toBe(setLimitsBefore);
    expect(m2.loading()).toBe(false);
    expect(m2.expanding?.()).toBe(false);
    expect(m2.count()).toBe(25);
    expect(m2.hasMore()).toBe(true);

    // Order-stable update on a visible row updates it without leaking hidden buffered rows!
    server.update(issues, "pA-i001", {
      id: "pA-i001",
      projectId: "pA",
      title: "Updated In Window",
      seq: 1,
      status: "closed",
    });
    await transport.idle();
    expect(m2.count()).toBe(25);
    expect(m2.value("pA-i001")?.title).toBe("Updated In Window");

    // Clicking "Load 25 more" reveals buffered rows 26..50 synchronously with 0 wire round-trips!
    m2.loadMore(25);
    expect(m2.count()).toBe(50);
    expect(m2.expanding?.()).toBe(false);
    expect(transport.sentByClient.filter((m) => m.type === "setLimit").length).toBe(setLimitsBefore);

    // Cold loadMore(25) with NO hidden buffered rows does not crash or emit spurious deltas before frame
    let deltaCount = 0;
    const unsub = m2.rows.subscribe((ds) => {
      deltaCount += ds.length;
    });
    transport.holdServerFrames = true;
    m2.loadMore(25);
    expect(deltaCount).toBe(0);
    expect(m2.expanding?.()).toBe(true);
    transport.holdServerFrames = false;
    transport.flushServerFrames();
    await transport.idle();
    expect(m2.count()).toBe(75);
    expect(m2.expanding?.()).toBe(false);

    unsub();
    m2.dispose();
    client.dispose();
    server.close();
  });

  it("8. DevTools inspect alignment: pending actions unified across status.get/subscribe/inspect, cut passive fields, derived IDs & failed ack rejection", async () => {
    const slowAction = defineAction<{ readonly tag: string }, { readonly ok: true }>({
      name: "slowAction",
    });
    const transport = createControlledTransport();
    const server = createServer({
      transport: transport.server,
      tables: [issues],
      views: [paged25View],
      initialData: {
        issues: makeIssues("pA", 40),
      },
      actions: [
        implementAction(slowAction, {
          handler: async () => ({ ok: true as const }),
        }),
      ],
    });
    const client = createClient({
      transport: transport.client,
      views: [paged25View],
      localTables: [routeState],
    });

    const statusUpdates: ClientStatus[] = [];
    const unsubStatus = client.status.subscribe((s) => statusUpdates.push(s));

    const mounted = client.mount(paged25View, { params: { projectId: "pA" } });
    await transport.idle();

    // Two derived instances with the SAME name MUST expose distinct stable IDs in inspect().derivedViews!
    const derivedSameName = defineDerivedView({
      name: "duplicateDerived",
      from: paged25View,
      filter: (r) => r.status === "open",
    });
    const dv1 = client.mount(derivedSameName, { params: { projectId: "pA" } });
    const dv2 = client.mount(derivedSameName, { params: { projectId: "pA" } });
    const valSameName = defineDerivedValue({
      name: "duplicateVal",
      from: { issues: paged25View },
      compute: ({ issues }) => issues.length,
    });
    const val1 = client.mount(valSameName);
    const val2 = client.mount(valSameName);
    await transport.idle();

    const derivedSnaps = client.inspect().derivedViews;
    const viewIds = derivedSnaps.filter((d) => d.name === "duplicateDerived").map((d) => d.id);
    const valIds = derivedSnaps.filter((d) => d.name === "duplicateVal").map((d) => d.id);
    expect(viewIds).toHaveLength(2);
    expect(viewIds[0]).toBeTruthy();
    expect(viewIds[0]).not.toBe(viewIds[1]);
    expect(valIds).toHaveLength(2);
    expect(valIds[0]).toBeTruthy();
    expect(valIds[0]).not.toBe(valIds[1]);
    // IDs are stable across repeated inspect() calls
    expect(client.inspect().derivedViews.filter((d) => d.name === "duplicateDerived").map((d) => d.id)).toEqual(viewIds);

    // Cut snapshot passive fields: confirmedRows, targetRows, expanding, hasMore, freshness, role
    const snapLive = client.inspect();
    const cutSnap = snapLive.activeCuts.find((c) => c.cutId === mounted.cutId)!;
    expect(cutSnap.confirmedRows).toBe(25);
    expect(cutSnap.targetRows).toBe(25);
    expect(cutSnap.expanding).toBe(false);
    expect(cutSnap.hasMore).toBe(true);
    expect(cutSnap.freshness).toBe("live");
    expect(cutSnap.role).toBe("foreground");

    // Hold server responses while firing 1 mutation + 1 action
    transport.holdServerFrames = true;
    const mutTx = client.tx.patch(issues, "pA-i001", { title: "Pending Mut" });
    const actRes = client.action(slowAction, { tag: "t1" });

    // status.get(), notifyStatus() subscriber, and inspect() MUST ALL agree on pendingMutations === 2!
    expect(client.status.get().pendingMutations).toBe(2);
    expect(statusUpdates.at(-1)?.pendingMutations).toBe(2);
    const snapPending = client.inspect();
    expect(snapPending.status.pendingMutations).toBe(2);
    expect(snapPending.pendingMutations).toHaveLength(2);

    const mutEntry = snapPending.pendingMutations.find((p) => p.kind === "mutation")!;
    const actEntry = snapPending.pendingMutations.find((p) => p.kind === "action")!;
    expect(mutEntry).toMatchObject({ kind: "mutation", table: "issues", op: "update", key: "pA-i001" });
    expect(typeof mutEntry.createdAt).toBe("number");
    expect(actEntry).toMatchObject({ kind: "action", table: "@action", op: "action", key: "slowAction" });
    expect(typeof actEntry.createdAt).toBe("number");

    // Deliver server frames for mutation + action
    transport.holdServerFrames = false;
    transport.flushServerFrames();
    await Promise.all([mutTx.settled, actRes.settled]);
    await transport.idle();
    expect(client.status.get().pendingMutations).toBe(0);
    expect(statusUpdates.at(-1)?.pendingMutations).toBe(0);
    expect(client.inspect().pendingMutations).toHaveLength(0);

    // Failed direct mutationAck & actionAck with ok: false cleanly release holds & reject!
    transport.holdClientMessages = true;
    const failingMut = client.tx.patch(issues, "pA-i002", { title: "Will Reject" });
    const failingAct = client.action(slowAction, { tag: "will-reject" });
    const mutMsg = transport.heldClientMessages.find((m) => m.type === "mutate") as Extract<
      ClientMessage,
      { type: "mutate" }
    >;
    const actMsg = transport.heldClientMessages.find((m) => m.type === "action") as Extract<
      ClientMessage,
      { type: "action" }
    >;
    expect(client.inspect().scheduler.holdCount).toBe(2);

    transport.deliverRawMessage({
      type: "mutationAck",
      clientSeq: mutMsg.clientSeq,
      clientId: mutMsg.clientId,
      ok: false,
      error: "Forbidden write",
    });
    transport.deliverRawMessage({
      type: "actionAck",
      clientSeq: actMsg.clientSeq,
      clientId: actMsg.clientId,
      ok: false,
      error: "Action denied",
    });

    await expect(failingMut.settled).rejects.toThrow("Forbidden write");
    await expect(failingAct.settled).rejects.toThrow("Action denied");
    expect(client.inspect().scheduler.holdCount).toBe(0);
    expect(client.status.get().pendingMutations).toBe(0);

    // Cut snapshot error field exposes rejection on cut
    const cutAfterReject = client.inspect().activeCuts.find((c) => c.cutId === mounted.cutId)!;
    expect(cutAfterReject.error).toBe("Forbidden write");

    // Also test non-Failure weight:-1 @ack frame rejects cleanly instead of silently resolving!
    const failingFrameMut = client.tx.patch(issues, "pA-i003", { title: "Weight -1" });
    const mutMsg2 = transport.heldClientMessages.at(-1) as Extract<ClientMessage, { type: "mutate" }>;
    transport.deliverCustomFrame({
      cutId: "@ack",
      watermark: 99n,
      clientId: mutMsg2.clientId,
      deltas: [
        {
          path: ["issues", "pA-i003"],
          value: AsyncResult.success(null, { waiting: false }),
          weight: -1,
          clock: clock(99n, mutMsg2.clientSeq),
          ackClientSeq: mutMsg2.clientSeq,
        },
      ],
    });
    await expect(failingFrameMut.settled).rejects.toThrow("Mutation rejected");
    expect(client.inspect().scheduler.holdCount).toBe(0);

    transport.holdClientMessages = false;
    unsubStatus();
    val1.dispose();
    val2.dispose();
    dv1.dispose();
    dv2.dispose();
    mounted.dispose();
    client.dispose();
    server.close();
  });
});
