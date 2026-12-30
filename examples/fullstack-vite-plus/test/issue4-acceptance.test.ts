import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMemoryUrlAdapter,
  hydrateClient,
  type ClientMessage,
  type SchedulerClock,
  type ServerMessage,
  type Transport,
} from "@doeixd/uivm/client";
import { flush, mount } from "@doeixd/uivm/dom";
import { routerOutlet, type TransitionClock } from "@doeixd/uivm/router";
import { compileSolidApp } from "@doeixd/uivm/solid-compiler";
import { createPulseRuntime } from "../src/server/runtime.js";
import { createPulseRouter, pulseClientRouterDef, type AppControls } from "../src/client/router.js";
import { pulseRouterDef } from "../src/shared/routes.js";
import { issues, projects, pulseDb } from "../src/shared/tables.js";
import {
  activeProjectView,
  issueCommentCountsView,
  issueDetailView,
  projectIssuesView,
} from "../src/shared/views.js";

// ---------------------------------------------------------------------------
// Deterministic Fake Monotonic Clock (supports both SchedulerClock & TransitionClock)
// ---------------------------------------------------------------------------

interface FakeTimer {
  readonly id: number;
  readonly dueAt: number;
  readonly fn: () => void;
  cancelled: boolean;
}

class DeterministicClock implements SchedulerClock, TransitionClock {
  private nowMs = 0;
  private seq = 0;
  private readonly timers = new Map<number, FakeTimer>();
  private readonly idleCbs = new Map<number, { fn: () => void; cancelled: boolean }>();

  now(): number {
    return this.nowMs;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.seq;
    const delay = Number.isFinite(ms) && ms > 0 ? ms : 0;
    this.timers.set(id, { id, dueAt: this.nowMs + delay, fn, cancelled: false });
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
    this.idleCbs.set(id, {
      fn: () => fn({ didTimeout: false, timeRemaining: () => 50 }),
      cancelled: false,
    });
    return id;
  }

  cancelIdleCallback(handle: unknown): void {
    const item = this.idleCbs.get(handle as number);
    if (item) {
      item.cancelled = true;
      this.idleCbs.delete(handle as number);
    }
  }

  async flushMicrotasks(rounds = 12): Promise<void> {
    for (let i = 0; i < rounds; i++) {
      await Promise.resolve();
    }
  }

  advanceToSync(targetMs: number): void {
    if (targetMs < this.nowMs) {
      throw new Error(`Clock cannot move backwards (${targetMs} < ${this.nowMs})`);
    }
    while (true) {
      let next: FakeTimer | undefined;
      for (const t of this.timers.values()) {
        if (!t.cancelled && t.dueAt <= targetMs) {
          if (!next || t.dueAt < next.dueAt || (t.dueAt === next.dueAt && t.id < next.id)) {
            next = t;
          }
        }
      }
      if (!next) break;
      this.timers.delete(next.id);
      this.nowMs = next.dueAt;
      next.fn();
    }
    this.nowMs = targetMs;
  }

  async advanceTo(targetMs: number): Promise<void> {
    if (targetMs < this.nowMs) {
      throw new Error(`Clock cannot move backwards (${targetMs} < ${this.nowMs})`);
    }
    while (true) {
      await this.flushMicrotasks();
      let next: FakeTimer | undefined;
      for (const t of this.timers.values()) {
        if (!t.cancelled && t.dueAt <= targetMs) {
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
    this.nowMs = targetMs;
    await this.flushMicrotasks();
  }

  async advanceBy(ms: number): Promise<void> {
    await this.advanceTo(this.nowMs + ms);
  }

  pendingTimerCount(): number {
    return this.timers.size;
  }
}

// ---------------------------------------------------------------------------
// Controlled In-Process Transport (intercepts & steps individual server frames)
// ---------------------------------------------------------------------------

interface ControlledTransport {
  readonly client: Transport;
  readonly server: Transport;
  readonly sentByClient: ClientMessage[];
  readonly sentByServer: ServerMessage[];
  readonly heldServerFrames: ServerMessage[];
  holdServerFrames: boolean;
  flushServerFrames(count?: number): void;
  flushMatchingFrames(predicate: (msg: ServerMessage) => boolean): number;
  idle(): Promise<void>;
}

function createControlledTransport(): ControlledTransport {
  const clientListeners = new Set<(m: any) => void>();
  const serverListeners = new Set<(m: any) => void>();
  const sentByClient: ClientMessage[] = [];
  const sentByServer: ServerMessage[] = [];
  const heldServerFrames: ServerMessage[] = [];

  const deliverToClient = (msg: ServerMessage) => {
    for (const l of [...clientListeners]) l(msg);
  };

  const ctrl: ControlledTransport = {
    sentByClient,
    sentByServer,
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
        sentByServer.push(sm);
        if (ctrl.holdServerFrames) {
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
    flushServerFrames(count?: number) {
      const n = count === undefined ? heldServerFrames.length : Math.min(count, heldServerFrames.length);
      const batch = heldServerFrames.splice(0, n);
      for (const msg of batch) deliverToClient(msg);
    },
    flushMatchingFrames(predicate: (msg: ServerMessage) => boolean): number {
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
      for (let i = 0; i < 16; i++) {
        await Promise.resolve();
      }
    },
  };

  return ctrl;
}

function seedNextProject(runtime: ReturnType<typeof createPulseRuntime>, issueCount = 85): void {
  runtime.server.insert(projects, {
    id: "p-next",
    slug: "next-project",
    name: "Next Project",
    description: "Background preload acceptance test project with 85+ issues.",
    color: "#f59e0b",
    createdAt: "2026-02-10T09:00:00.000Z",
  });
  for (let i = 1; i <= issueCount; i++) {
    const num = String(i).padStart(3, "0");
    runtime.server.insert(issues, {
      id: `i-next-${num}`,
      projectId: "p-next",
      key: `NEXT-${num}`,
      title: `Next issue #${num} for scheduled warm`,
      description: `Detailed specification for NEXT-${num}`,
      status: i % 3 === 0 ? "done" : i % 2 === 0 ? "in_progress" : "backlog",
      priority: i % 3 === 0 ? "high" : i % 2 === 0 ? "medium" : "low",
      assignee: i % 2 === 0 ? "Ada" : "Grace",
      done: i % 3 === 0,
      createdAt: `2026-02-11T10:${String(i % 60).padStart(2, "0")}:00.000Z`,
    });
  }
}

const tempDirs: string[] = [];
afterEach(() => {
  document.body.innerHTML = "";
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe("Pulse Issue #4 + Comment 1 E2E Acceptance Suite", () => {
  it("Test 1 — Pulse Acceptance Story: background warm 8->16, preempt on detail + SQLite save, local search stays local, resume after foreground settles", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pulse-issue4-t1-"));
    tempDirs.push(dir);
    const runtime = createPulseRuntime({ dbPath: join(dir, "pulse.db") });
    seedNextProject(runtime, 22);

    const clock = new DeterministicClock();
    const transport = createControlledTransport();
    const detach = runtime.server.attachTransport(transport.server);

    const client = pulseDb.createClient({
      transport: transport.client,
      views: pulseClientRouterDef.views,
      persist: false,
      scheduler: {
        clock,
        background: { concurrency: 1, chunkSize: 8, resumeDelayMs: 150 },
      },
    });

    // Alice has `p-core` loaded (so `solid-5798` exists in her client mirror, matching real app usage)
    const activeCore = client.mount(projectIssuesView, { params: { projectId: "p-core" } });
    await clock.flushMicrotasks();
    expect(activeCore.count()).toBe(25);

    // Let foreground quiet interval (150ms) elapse before background warming starts
    await clock.advanceBy(150);

    transport.holdServerFrames = true;

    // 1. Background warm `projectIssuesView` for `p-next` in chunks of 8 up to its 25-row window
    const warm = client.preload(
      projectIssuesView,
      { projectId: ["p-next"] },
      {
        priority: "background",
        strategy: "expand",
        chunkSize: 8,
        maxRows: 25,
        ttlMs: 120_000,
      },
    );
    await clock.advanceBy(1);

    // Chunk 1: 8 rows confirmed
    expect(transport.heldServerFrames.length).toBe(1);
    expect(transport.heldServerFrames[0]!.frame.windowReady?.appliedLimit).toBe(8);
    transport.flushServerFrames(1);
    await clock.flushMicrotasks();
    expect(warm.status().loadedRows).toBe(8);
    expect(warm.status().chunks).toBe(1);

    // Chunk 2 (16) is now in-flight. Local search typing MUST stay 100% local (0 server frames / 0 preemption!)
    const sentBeforeSearch = transport.sentByClient.length;
    client.db.filters.set({ search: "createProjection" });
    await clock.flushMicrotasks();
    expect(client.db.filters.get().search).toBe("createProjection");
    expect(transport.sentByClient.length).toBe(sentBeforeSearch);
    expect(client.inspect().scheduler.activeHoldReasons).toEqual([]);

    // 2. Interrupt at 16 rows: open a different issue detail (`solid-5798`) + save an issue title!
    const detailMount = client.mount(issueDetailView, { params: { issueId: "solid-5798" } });
    const saveTx = client.db.issues.patch("solid-5798", {
      title: "Saved while background warm paused",
    });
    await clock.flushMicrotasks();

    // Deliver the already-in-flight chunk 2 (16) frame while detail + save are active
    const flushedChunk2 = transport.flushMatchingFrames(
      (m) => m.frame.windowReady?.appliedLimit === 16,
    );
    expect(flushedChunk2).toBe(1);
    await clock.flushMicrotasks();

    // Confirmed progress reaches 16, then scheduler MUST suspend — NO 24-row speculative batch starts!
    expect(warm.status().loadedRows).toBe(16);
    expect(warm.status().chunks).toBe(2);
    expect(warm.status().state).toBe("suspended");
    expect(warm.status().reason).toBe("foreground");
    expect(
      transport.sentByClient.filter((m) => m.type === "setLimit" && m.limit === 24).length,
    ).toBe(0);

    // 3. Deliver foreground detail + mutation ack frames -> save commits cleanly to SQLite!
    transport.flushServerFrames();
    await saveTx.when("settled");
    await clock.flushMicrotasks();

    expect(detailMount.first()?.title).toBe("Saved while background warm paused");
    const persisted = runtime.repo.loadAll().issues.find((r) => r.id === "solid-5798");
    expect(persisted?.title).toBe("Saved while background warm paused");

    // Local search state is untouched throughout foreground detail + save
    expect(client.db.filters.get().search).toBe("createProjection");

    // 4. Before quiet interval (149ms), background warm has NOT resumed yet
    await clock.advanceBy(149);
    expect(
      transport.sentByClient.filter((m) => m.type === "setLimit" && m.limit === 24).length,
    ).toBe(0);

    // At 150ms quiet interval, background warm resumes from confirmed 16 -> 24 (exhausted at 22)!
    await clock.advanceBy(1);
    expect(
      transport.sentByClient.filter((m) => m.type === "setLimit" && m.limit === 24).length,
    ).toBe(1);

    // Deliver remaining chunks (24 -> 22 exhausted)
    transport.holdServerFrames = false;
    transport.flushServerFrames();
    await clock.advanceBy(50);

    const outcome = await warm.done;
    expect(outcome).toEqual({ state: "completed", reason: "exhausted" });
    expect(warm.status().loadedRows).toBe(22);
    expect(warm.status().hasMore).toBe(false);

    activeCore.dispose();
    detailMount.dispose();
    client.dispose();
    detach();
    runtime.close();
  });

  it("Test 2 — Mid-flight foreground promotion at 16/25 + safe warm.cancel() without closing visible view", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pulse-issue4-t2-"));
    tempDirs.push(dir);
    const runtime = createPulseRuntime({ dbPath: join(dir, "pulse.db") });
    seedNextProject(runtime, 22);

    const clock = new DeterministicClock();
    const transport = createControlledTransport();
    const detach = runtime.server.attachTransport(transport.server);

    const client = pulseDb.createClient({
      transport: transport.client,
      views: pulseClientRouterDef.views,
      persist: false,
      scheduler: {
        clock,
        background: { concurrency: 1, chunkSize: 8, resumeDelayMs: 150 },
      },
    });

    transport.holdServerFrames = true;

    const warm = client.preload(
      projectIssuesView,
      { projectId: ["p-next"] },
      {
        priority: "background",
        strategy: "expand",
        chunkSize: 8,
        maxRows: 25,
        ttlMs: 120_000,
      },
    );
    await clock.flushMicrotasks();

    // Advance warm through chunk 1 (8) and chunk 2 (16)
    transport.flushServerFrames(1);
    await clock.flushMicrotasks();
    expect(warm.status().loadedRows).toBe(8);

    transport.flushServerFrames(1);
    await clock.flushMicrotasks();
    expect(warm.status().loadedRows).toBe(16);

    const subsBeforeMount = runtime.server.stats().subscribeCount;
    expect(subsBeforeMount).toBe(1);

    // Mount visible foreground view with scalar param `{ projectId: "p-next" }` while warm is at 16/25!
    const visible = client.mount(projectIssuesView, { params: { projectId: "p-next" } });
    await clock.flushMicrotasks();

    // 0 duplicate server subscribes — exact same subscription promoted immediately!
    expect(runtime.server.stats().subscribeCount).toBe(subsBeforeMount);
    expect(visible.count()).toBeGreaterThanOrEqual(16);
    expect(warm.status().state).toBe("promoted");
    expect(await warm.done).toEqual({ state: "promoted" });

    // Calling `warm.cancel()` after promotion MUST be a safe no-op for the visible view!
    warm.cancel("route-left-preview");
    await clock.flushMicrotasks();
    expect(visible.stats().active).toBe(true);

    // Flush foreground expansion so visible view finishes loading to its full window (22 rows in p-next)
    transport.holdServerFrames = false;
    transport.flushServerFrames();
    await clock.advanceBy(50);

    expect(visible.stats().active).toBe(true);
    expect(visible.count()).toBe(22);
    expect(visible.loading()).toBe(false);

    visible.dispose();
    client.dispose();
    detach();
    runtime.close();
  });

  it("Test 3 — Progressive transition timing (0, 49, 50, 90, 149, 150, 151 ms), settings 0ms override, skeletons, neutral comment count, & A -> B -> C supersession", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pulse-issue4-t3-"));
    tempDirs.push(dir);
    const runtime = createPulseRuntime({ dbPath: join(dir, "pulse.db") });

    const clock = new DeterministicClock();
    const transport = createControlledTransport();
    const detach = runtime.server.attachTransport(transport.server);

    const client = pulseDb.createClient({
      transport: transport.client,
      views: pulseClientRouterDef.views,
      persist: false,
    });

    // Hydrate overview (`/`) + warm `p-core` issues so initial render & warm hit are 0ms
    const ssrSnap = pulseRouterDef.dehydrate(runtime.server, "/");
    hydrateClient(client, ssrSnap);

    const urlAdapter = createMemoryUrlAdapter("/");
    const router = createPulseRouter(client, undefined, urlAdapter);

    const controls: AppControls = {
      setOnline() {},
      async setRole(role) {
        runtime.setRole(role);
        client.db.runtime.set({ role });
      },
    };
    const feedback = {
      notify() {},
      openPalette() {},
      toggleShortcuts() {},
    };

    const container = document.createElement("div");
    document.body.appendChild(container);

    let outlet!: ReturnType<typeof routerOutlet>;
    const appHandle = mount(container, () => {
      outlet = routerOutlet(router, {
        services: { client, router, controls, feedback },
        transition: {
          holdMs: 150,
          indicatorDelayMs: 50,
          minimumIndicatorMs: 100,
          clock,
        },
      });
      return outlet.el;
    });
    await transport.idle();
    flush();

    expect(container.querySelectorAll("[data-project-card]").length).toBe(3);

    // -----------------------------------------------------------------------
    // A) Warm hit at 0 ms: preload `p-core` layout + issues + commentCounts, then navigate -> instant commit, no indicator/skeleton!
    // -----------------------------------------------------------------------
    const cancelWarmProject = client.preload(activeProjectView, { projectId: ["p-core"] }, { ttlMs: 30_000 });
    const cancelWarmCore = client.preload(projectIssuesView, { projectId: ["p-core"] }, { ttlMs: 30_000 });
    const cancelWarmCounts = client.preload(issueCommentCountsView, undefined, { ttlMs: 30_000 });
    await transport.idle();

    const tWarmStart = clock.now();
    await router.navigate("issues", { projectId: "p-core" });
    flush();
    expect(clock.now()).toBe(tWarmStart);
    expect(outlet.transition().phase).toBe("committed");
    expect(outlet.transition().indicatorVisible).toBe(false);
    expect(container.querySelectorAll("[data-issue-row]").length).toBe(25);
    expect(container.querySelectorAll("[data-issue-skeleton]").length).toBe(0);
    cancelWarmProject();
    cancelWarmCore();
    cancelWarmCounts();

    // -----------------------------------------------------------------------
    // B) Ready at 90 ms (checkpoints 0, 49, 50, 90 ms):
    //    Navigate to cold `issueDetail` (`solid-5798`) while holding server frames
    // -----------------------------------------------------------------------
    transport.holdServerFrames = true;
    const tDetailStart = clock.now();
    void router.navigate("issueDetail", { projectId: "p-core", issueId: "solid-5798" });
    await clock.flushMicrotasks();
    flush();

    // 0 ms: holding previous `issues` screen, indicator NOT yet visible
    expect(outlet.transition().phase).toBe("holding");
    expect(outlet.transition().indicatorVisible).toBe(false);
    expect(container.querySelectorAll("[data-issue-row]").length).toBe(25);
    expect(container.querySelector("[data-detail-title]")).toBeNull();

    // 49 ms: still holding, indicator STILL hidden
    await clock.advanceTo(tDetailStart + 49);
    flush();
    expect(outlet.transition().phase).toBe("holding");
    expect(outlet.transition().indicatorVisible).toBe(false);

    // 50 ms: delayed navigation indicator turns ON while still holding previous screen
    await clock.advanceTo(tDetailStart + 50);
    flush();
    expect(outlet.transition().phase).toBe("holding");
    expect(outlet.transition().indicatorVisible).toBe(true);
    expect(container.querySelectorAll("[data-issue-row]").length).toBe(25);

    // 90 ms: `issueDetailView` arrives -> commits immediately at 90 ms!
    await clock.advanceTo(tDetailStart + 90);
    transport.flushServerFrames();
    await clock.flushMicrotasks();
    flush();

    expect(outlet.transition().phase).toBe("committed");
    const titleInput = container.querySelector("[data-detail-title]") as HTMLInputElement | null;
    expect(titleInput).not.toBeNull();
    expect(titleInput!.value).toContain("field guess");

    // Decorative minimumIndicatorMs (100ms from 50ms = 150ms) finishes without delaying commit
    expect(outlet.transition().indicatorVisible).toBe(true);
    await clock.advanceTo(tDetailStart + 150);
    flush();
    expect(outlet.transition().indicatorVisible).toBe(false);

    // -----------------------------------------------------------------------
    // C) Cold miss hitting 150 ms hold deadline (checkpoints 149, 150, 151 ms):
    //    Navigate to cold `p-ssr` issues -> holds until 149ms, reveals 6 non-focusable
    //    `IssueSkeletonLi` skeletons at 150ms, stays clean at 151ms, and renders neutral
    //    `–` comment count placeholder until `issueCommentCountsView` settles!
    // -----------------------------------------------------------------------
    const tColdStart = clock.now();
    void router.navigate("issues", { projectId: "p-ssr" });
    await clock.flushMicrotasks();
    flush();

    // 149 ms: still holding previous detail screen
    await clock.advanceTo(tColdStart + 149);
    flush();
    expect(outlet.transition().phase).toBe("holding");
    expect(outlet.transition().indicatorVisible).toBe(true);
    expect(container.querySelector("[data-detail-title]")).not.toBeNull();
    expect(container.querySelectorAll("[data-issue-skeleton]").length).toBe(0);

    // 150 ms: deadline expires -> destination IssuesPage shell + 6 list skeletons revealed!
    await clock.advanceTo(tColdStart + 150);
    flush();
    expect(outlet.transition().phase).toBe("fallback");
    const skeletons = container.querySelectorAll("[data-issue-skeleton]");
    expect(skeletons.length).toBe(6);
    expect(container.textContent).not.toContain("Loading issues…");
    for (const skel of skeletons) {
      expect(skel.getAttribute("aria-hidden")).toBe("true");
      expect(skel.querySelectorAll("a, button, input, select, textarea, [tabindex]").length).toBe(0);
    }

    // 151 ms: steady skeleton state, no stale timer flicker
    await clock.advanceTo(tColdStart + 151);
    flush();
    expect(container.querySelectorAll("[data-issue-skeleton]").length).toBe(6);

    // Flush ONLY `projectIssues` & `activeProject` frames (keep any `issueCommentCounts` frames held if present)
    transport.flushServerFrames();
    await clock.flushMicrotasks();
    flush();
    expect(container.querySelectorAll("[data-issue-row]").length).toBe(25);
    expect(container.querySelectorAll("[data-issue-skeleton]").length).toBe(0);

    // -----------------------------------------------------------------------
    // D) Explicit `settings` route `transition: { holdMs: 0 }` override
    // -----------------------------------------------------------------------
    const tSettingsStart = clock.now();
    await router.navigate("settings", { projectId: "p-ssr" });
    await clock.flushMicrotasks();
    flush();
    expect(clock.now()).toBe(tSettingsStart);
    expect(outlet.transition().phase).toBe("committed");
    expect(outlet.transition().indicatorVisible).toBe(false);
    expect(outlet.transition().policySource).toBe("route");

    // -----------------------------------------------------------------------
    // E) A -> B -> C supersession:
    //    Start at A (`settings`), request cold B (`issueDetail` `solid-5805`), supersede at 60ms with C (`issueDetail` `solid-5811`)
    // -----------------------------------------------------------------------
    const tSuperStart = clock.now();
    void router.navigate("issueDetail", { projectId: "p-ssr", issueId: "solid-5805" });
    await clock.flushMicrotasks();
    flush();
    await clock.advanceTo(tSuperStart + 60);
    flush();
    expect(outlet.transition().phase).toBe("holding");
    expect(outlet.transition().indicatorVisible).toBe(true);

    // Supersede B with C (`solid-5811`) before B settles!
    void router.navigate("issueDetail", { projectId: "p-ssr", issueId: "solid-5811" });
    await clock.flushMicrotasks();
    flush();

    // Flush all server frames (both stale B and live C) -> ONLY C commits!
    transport.holdServerFrames = false;
    transport.flushServerFrames();
    await clock.advanceBy(200);
    flush();

    const history = outlet.getTransitionHistory();
    expect(history.some((entry) => entry.outcome === "superseded")).toBe(true);
    const finalTitle = container.querySelector("[data-detail-title]") as HTMLInputElement | null;
    expect(finalTitle).not.toBeNull();
    expect(finalTitle!.value).toContain("streamed store");

    // Verify neutral comment-count placeholder (`–`) on a cold client before `issueCommentCountsView` settles,
    // and exact count (including genuine `0`) once confirmed!
    appHandle.unmount();
    client.dispose();
    detach();

    const transport2 = createControlledTransport();
    const detach2 = runtime.server.attachTransport(transport2.server);
    const client2 = pulseDb.createClient({
      transport: transport2.client,
      views: pulseClientRouterDef.views,
      persist: false,
    });
    const urlAdapter2 = createMemoryUrlAdapter("/projects/p-core/issues");
    const router2 = createPulseRouter(client2, undefined, urlAdapter2);
    const container2 = document.createElement("div");
    document.body.appendChild(container2);

    transport2.holdServerFrames = true;
    const handle2 = mount(container2, () => {
      const o2 = routerOutlet(router2, {
        services: { client: client2, router: router2, controls, feedback },
        transition: { holdMs: 0, clock },
      });
      return o2.el;
    });
    await clock.flushMicrotasks();
    flush();

    // Initially loading: 6 skeletons visible
    expect(container2.querySelectorAll("[data-issue-skeleton]").length).toBe(6);

    // Find cutId of `issueCommentCounts` vs `projectIssues`
    const countSub = transport2.sentByClient.find(
      (m) => m.type === "subscribe" && m.view === "issueCommentCounts",
    );
    expect(countSub).toBeDefined();
    const countCutId = countSub && countSub.type === "subscribe" ? countSub.cutId : "";

    // Deliver all non-commentCounts frames (`activeProject` + `projectIssues`) while keeping `issueCommentCounts` pending!
    transport2.flushMatchingFrames((m) => m.frame.cutId !== countCutId);
    await clock.flushMicrotasks();
    flush();

    // Rows render immediately, and comment counts show neutral `–` placeholder (NEVER false `0`!)
    expect(container2.querySelectorAll("[data-issue-row]").length).toBe(25);
    expect(
      container2.querySelector('[data-issue-row="solid-5796"] [data-comment-count]')?.textContent,
    ).toBe("–");
    expect(
      container2.querySelector('[data-issue-row="solid-5798"] [data-comment-count]')?.textContent,
    ).toBe("–");
    expect(
      container2
        .querySelector('[data-issue-row="solid-5796"] [data-comment-count]')
        ?.getAttribute("data-comment-count-state"),
    ).toBe("loading");

    // Now deliver `issueCommentCounts` -> exact counts appear, including genuine `0` for `solid-5796` and `2` for `solid-5798`!
    transport2.holdServerFrames = false;
    transport2.flushServerFrames();
    await clock.flushMicrotasks();
    flush();

    expect(
      container2.querySelector('[data-issue-row="solid-5796"] [data-comment-count]')?.textContent,
    ).toBe("0");
    expect(
      container2.querySelector('[data-issue-row="solid-5798"] [data-comment-count]')?.textContent,
    ).toBe("2");
    expect(
      container2
        .querySelector('[data-issue-row="solid-5796"] [data-comment-count]')
        ?.getAttribute("data-comment-count-state"),
    ).toBe("ready");

    handle2.unmount();
    client2.dispose();
    detach2();
    runtime.close();
  });

  it("Test 4 — Closed-loop Solid 2 compiler + Whole-App Query Optimizer prunes unused heavy columns and lowers <For each={list.rows()}>", () => {
    const projectFiles: Record<string, string> = {
      "/pulse/src/uivm.app.ts": `
        import { defineDb, eq, fragment, includeFragment, param, table, view } from "@doeixd/uivm";

        export const issues = table("issues", {
          key: "id",
          fields: {
            id: { type: "string", primaryKey: true },
            projectId: { type: "string" },
            key: { type: "string" },
            title: { type: "string" },
            status: { type: "string" },
            description: { type: "string" },
            auditLog: { type: "string" },
            internalNotes: { type: "string", private: true },
          },
        });

        export const comments = table("comments", {
          key: "id",
          fields: {
            id: { type: "string", primaryKey: true },
            issueId: { type: "string" },
            author: { type: "string" },
            body: { type: "string" },
          },
        });

        export const db = defineDb({ issues, comments });

        export const CommentFrag = fragment(comments, {
          id: true,
          issueId: true,
          author: true,
          body: true,
        });

        export const IssueFrag = fragment(issues, {
          id: true,
          projectId: true,
          key: true,
          title: true,
          status: true,
          description: true,
          auditLog: true,
          internalNotes: true,
          comments: includeFragment(CommentFrag, {
            on: (i, c) => eq(c.issueId, i.id),
            limit: 50,
          }),
        });

        export const projectIssuesView = view("projectIssues", {
          from: { issues, comments },
          params: { projectId: param.string("p-core") },
          query: (q, t, p) =>
            q
              .from({ issues: t.issues })
              .where(({ issues: i }) => eq(i.projectId, p.projectId))
              .select(({ issues: i }) => IssueFrag.select(q, i, t))
              .orderBy(({ issues: i }) => i.id),
        });
      `,
      "/pulse/src/PulseIssuesSolid.tsx": `
        import { For, Show } from "solid-js";
        import { useView } from "@doeixd/uivm/solid";
        import { projectIssuesView } from "./uivm.app";

        export function PulseIssuesSolid() {
          const list = useView(projectIssuesView);
          return (
            <Show when={!list.error()} fallback={<p>Error loading issues</p>}>
              <ul class="issue-list">
                <For each={list.rows()}>
                  {(issue) => (
                    <li class="issue-row">
                      <span class="issue-key">{issue.key}</span>
                      <span class="issue-title">{issue.title}</span>
                      <span class="issue-status">{issue.status}</span>
                      <span class="comment-pill">{issue.comments.length}</span>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          );
        }
      `,
    };

    const result = compileSolidApp({
      entry: "/pulse/src/uivm.app.ts",
      rootDir: "/pulse",
      files: projectFiles,
    });

    // 1. FieldDemand extracted strictly from the Pulse JSX consumer
    const demand = result.fieldDemands.find((d) => d.viewName === "projectIssues");
    expect(demand).toBeDefined();
    expect(demand!.columns).toEqual(["key", "status", "title"]);
    expect(demand!.includeFields).toEqual([{ field: "comments", columns: "count-only" }]);

    // 2. Whole-App Query Optimizer pruned heavy unused columns (`description`, `auditLog`, `internalNotes`)
    const plan = result.optimization.bundle.views["projectIssues"];
    expect(plan).toBeDefined();
    expect(plan!.wireProjection).toBe("minimal");
    const projected = plan!.projectedColumns?.["issues"] ?? [];
    expect(projected).toContain("id");
    expect(projected).toContain("key");
    expect(projected).toContain("title");
    expect(projected).toContain("status");
    expect(projected).not.toContain("description");
    expect(projected).not.toContain("auditLog");
    expect(projected).not.toContain("internalNotes");

    // SQL projection matches pruned minimal columns
    const sqlCols = result.optimization.bundle.sqlProjections["projectIssues"]?.["issues"] ?? [];
    expect(sqlCols).toEqual(projected);

    // Count-only `comments` include rewritten to pure-server `relCount`
    expect(
      result.optimization.bundle.relCountRewrites.some(
        (r) => r.viewName === "projectIssues" && r.includeField === "comments",
      ),
    ).toBe(true);

    // 3. `<For each={list.rows()}>` lowered cleanly to `list.successKeys()` + `list.row(id)` with 0 diagnostics
    const compiled = result.compiledModules["/pulse/src/PulseIssuesSolid.tsx"];
    expect(compiled).toBeDefined();
    expect(compiled!.metadata.listsLowered).toBe(1);
    expect(compiled!.code).toContain("list.successKeys()");
    expect(compiled!.code).toContain("list.row(");
    expect(result.uiDiagnostics).toEqual([]);
  });

  it("Test 5 — Holding j/k on IssueDetailPage changes issues instantaneously without double-firing, full-page skeletons, or 'Issue not found' flashes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pulse-issue4-jk-"));
    tempDirs.push(dir);
    const runtime = createPulseRuntime({ dbPath: join(dir, "pulse.db") });

    const clock = new DeterministicClock();
    const transport = createControlledTransport();
    const detach = runtime.server.attachTransport(transport.server);

    const client = pulseDb.createClient({
      transport: transport.client,
      views: pulseClientRouterDef.views,
      persist: false,
    });

    const urlAdapter = createMemoryUrlAdapter("/projects/p-core/issues/solid-5798");
    const router = createPulseRouter(client, undefined, urlAdapter);

    const controls: AppControls = {
      setOnline() {},
      async setRole(role) {
        runtime.setRole(role);
        client.db.runtime.set({ role });
      },
    };
    const feedback = {
      notify() {},
      openPalette() {},
      toggleShortcuts() {},
    };

    const container = document.createElement("div");
    document.body.appendChild(container);

    let outlet!: ReturnType<typeof routerOutlet>;
    const appHandle = mount(container, () => {
      outlet = routerOutlet(router, {
        services: { client, router, controls, feedback },
        transition: {
          holdMs: 150,
          indicatorDelayMs: 50,
          minimumIndicatorMs: 100,
          clock,
        },
      });
      return outlet.el;
    });

    await transport.idle();
    flush();

    expect(router.params().issueId).toBe("solid-5798");
    expect((container.querySelector("[data-detail-title]") as HTMLInputElement).value).toContain(
      "field guess",
    );

    // Hold server frames to simulate a slower network while scanning rapidly past the prefetch window!
    transport.holdServerFrames = true;

    const pressKey = (key: "j" | "k", repeat: boolean) => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key, repeat, bubbles: true }));
      flush();
    };

    // Rapidly scan forward through the seeded SolidJS p-core issues (no double-stepping!)
    const expectedIds = ["solid-5796", "solid-5792", "solid-5791", "solid-5790", "solid-5789"];
    for (let i = 0; i < expectedIds.length; i++) {
      // Wait > 85ms real wall time between repeats or send non-repeat / repeat cleanly
      pressKey("j", false);
      expect(router.params().issueId).toBe(expectedIds[i]);
      // Instant UI swap with real title from cached projectIssuesView — ZERO full-page skeleton, ZERO 'not found'!
      expect(container.querySelector("[data-issue-detail-skeleton]")).toBeNull();
      expect(container.querySelector('[data-testid="issue-not-found"]')).toBeNull();
      const titleEl = container.querySelector("[data-detail-title]") as HTMLInputElement | null;
      expect(titleEl).not.toBeNull();
      expect(titleEl!.value.length).toBeGreaterThan(10);
      // Indicator must NOT flash during cached instant sibling stepping!
      expect(outlet.transition().indicatorVisible).toBe(false);
    }

    // Scan back with k -> solid-5790 instantaneously
    pressKey("k", false);
    expect(router.params().issueId).toBe("solid-5790");
    expect((container.querySelector("[data-detail-title]") as HTMLInputElement).value).toContain(
      "keyed projection",
    );
    expect(container.querySelector("[data-issue-detail-skeleton]")).toBeNull();

    const propertyLabels = () => Array.from(
      container.querySelectorAll(".properties-rail .prop-label"), el => el.textContent,
    );
    const labels = ["Status", "Priority", "Assignee", "Sync", "Issue ID"];
    expect(propertyLabels()).toEqual(labels);
    const disabledControls = () => Array.from(
      container.querySelectorAll<HTMLSelectElement>(".properties-rail select"), el => el.disabled,
    );
    expect(disabledControls()).toEqual([true, true]);

    // Release server frames -> full description & comments settle cleanly on solid-5790!
    transport.holdServerFrames = false;
    transport.flushServerFrames();
    await transport.idle();
    flush();

    expect((container.querySelector("[data-detail-title]") as HTMLInputElement).value).toContain(
      "keyed projection",
    );
    expect(container.querySelector("[data-issue-comments-loading]")).toBeNull();
    expect(propertyLabels()).toEqual(labels);
    expect(disabledControls()).toEqual([false, false]);

    appHandle.unmount();
    container.remove();
    router.dispose();
    client.dispose();
    detach();
    runtime.close();
  });
});
