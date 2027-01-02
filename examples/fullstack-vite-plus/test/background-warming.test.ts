import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AsyncResult, clock } from "@doeixd/uivm/core";
import {
  createMemoryUrlAdapter,
  createInMemoryTransport,
  type ClientMessage,
  type ServerMessage,
  type Transport,
} from "@doeixd/uivm/client";
import { delayTransport, offline, pipeTransport } from "@doeixd/uivm/pipeline";
import { persistRouteData, type RouteDataCacheOptions } from "@doeixd/uivm/router";
import { createPulseLatency, pulseControlDelay } from "../src/shared/latency.js";
import { createPulseControlFetch } from "../src/client/control-fetch.js";
import { memoryRouteStorage, type RouteStorage } from "@doeixd/uivm/persistence";
import { bindPulseCache } from "../src/client/route-cache.js";
import { orderedControl } from "../src/client/services.js";
import { flush, mount } from "@doeixd/uivm/dom";
import { createPulseApp } from "../src/client/App.js";
import {
  createIssueWarmingCoordinator,
  projectListConfirmed,
  pulseScheduler,
  type IssueWarmingCoordinator,
} from "../src/client/issue-warming.js";
import { createPulseRouter, pulseClientRouterDef, type AppControls } from "../src/client/router.js";
import { createPulseRuntime } from "../src/server/runtime.js";
import { pulseDb } from "../src/shared/tables.js";
import { issueBodyView, issueDiscussionView, projectIssueDetailsView } from "../src/shared/views.js";

it("releases control sockets immediately but keeps the full delay for batches containing reads", async () => {
  vi.useFakeTimers();
  const latency = createPulseLatency({ defaultDelayMs: 2000 });
  try {
    const middleware = pulseControlDelay(latency);
    const send = (messages: ClientMessage[]) => middleware({
      messages, request: new Request("https://pulse.test/control"), connId: "tab", session: { clientId: "tab" },
    }, next);
    const next = vi.fn(() => new Response("ok"));
    const housekeeping: ClientMessage[] = [
      { type: "unsubscribe", cutId: "old" },
      { type: "setPriority", cutId: "parked", priority: "background" },
    ];
    const mixed = send([...housekeeping, { type: "subscribe", cutId: "fresh", view: "issues", params: {} }]);
    await send(housekeeping);
    await vi.advanceTimersByTimeAsync(1999);
    expect(next).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await mixed;
    expect(next).toHaveBeenCalledTimes(2);
  } finally {
    latency.close();
    vi.useRealTimers();
  }
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3_000,
  stepMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    flush();
    if (predicate()) return;
    await wait(stepMs);
  }
  flush();
  if (!predicate()) {
    throw new Error(`waitFor timed out after ${timeoutMs}ms`);
  }
}

interface ControlledTransport {
  readonly client: Transport;
  readonly server: Transport;
  readonly sentByClient: ClientMessage[];
  readonly heldServerFrames: ServerMessage[];
  holdServerFrames: boolean;
  holdPredicate?: (msg: ServerMessage) => boolean;
  deliver(msg: ServerMessage): void;
  flushAll(): void;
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
    deliver: deliverToClient,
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
    async idle() {
      for (let i = 0; i < 20; i++) {
        await Promise.resolve();
      }
    },
  };

  return ctrl;
}

describe("Pulse generous background warming, priority promotion & warming coordinator", () => {
  const dirs: string[] = [];
  const cleanups: Array<() => void> = [];

  afterEach(() => {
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

  function setup(initialUrl = "/projects/p-core/issues", hold?: ControlledTransport["holdPredicate"], cache?: RouteDataCacheOptions | { primary: RouteStorage; tab: string },
    pendingPage?: IssueWarmingCoordinator["pendingPage"]) {
    const dir = mkdtempSync(join(tmpdir(), "uivm-pulse-warm-"));
    dirs.push(dir);
    const runtime = createPulseRuntime({ dbPath: join(dir, "pulse.sqlite") });
    const transport = createControlledTransport();
    transport.holdPredicate = hold;
    const unbind = runtime.server.attachTransport(transport.server);
    const client = pulseDb.createClient({
      transport: transport.client,
      views: [...pulseClientRouterDef.views, projectIssueDetailsView, issueBodyView, issueDiscussionView],
      persist: false,
      scheduler: pulseScheduler,
    });
    const mirror = cache && ("primary" in cache
      ? bindPulseCache(client, cache.tab, true, cache.primary)
      : persistRouteData(client, cache));
    const urlAdapter = createMemoryUrlAdapter(initialUrl);
    const router = createPulseRouter(client, undefined, urlAdapter);
    const warming: IssueWarmingCoordinator = createIssueWarmingCoordinator(client, router, pendingPage ? { pendingPage } : undefined);
    const controls: AppControls = {
      setOnline: () => {},
      setRole: async () => {},
    };
    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, () =>
      createPulseApp(client, router, controls, { warming }),
    );

    const dispose = () => {
      mirror?.dispose();
      handle.unmount();
      warming.dispose();
      router.dispose();
      client.dispose();
      unbind();
      runtime.close();
    };
    cleanups.push(dispose);

    return { runtime, transport, client, router, warming, urlAdapter, container, dispose, mirror };
  }

  type Env = ReturnType<typeof setup>;
  const subscriptions = (env: Env, view: string, project?: string) =>
    env.transport.sentByClient.filter((m): m is Extract<ClientMessage, { type: "subscribe" }> =>
      m.type === "subscribe" && m.view === view &&
      (!project || Object.values(m.params).some(values => values.includes(project))));
  const holdWarm = (m: ServerMessage) => m.type === "frame" && m.frame.cutId.includes(":warm:");
  const release = (env: Env) => {
    env.transport.holdPredicate = undefined;
    env.transport.flushAll();
  };

  it("starts comment counts before the Settings sidebar arrives without racing the parent page", async () => {
    let parentSubscribed = false;
    const env = setup("/projects/p-core/settings", () => true, undefined,
      (view, owner) => parentSubscribed && view === "projectIssues" && owner === "p-core");
    await waitFor(() => subscriptions(env, "activeProject").length > 0 &&
      subscriptions(env, "issueCommentCounts").length > 0 && subscriptions(env, "projectStats").length > 0);
    expect(subscriptions(env, "projectIssues")).toHaveLength(0);
    parentSubscribed = true;
    release(env);
    await waitFor(() => subscriptions(env, "projectIssues").length > 0);
    expect(subscriptions(env, "projectIssues", "p-core")).toHaveLength(0);
    expect(subscriptions(env, "issueCommentCounts")).toHaveLength(1);
    expect(subscriptions(env, "projectStats")).toHaveLength(1);
  });

  it("warms outward, then other projects in batches and opens an editable thread before its response", async () => {
    const env = setup("/projects/p-compiler/issues");
    await waitFor(() => env.container.querySelectorAll("[data-issue-row]").length === 10);
    const rows = [...env.container.querySelectorAll<HTMLElement>("[data-issue-row]")];
    const ids = rows.map(row => row.dataset.issueRow!);
    rows[4]!.click();
    const reads = () => subscriptions(env, "issueDetail");
    const requested = (sub: ReturnType<typeof reads>[number]) =>
      Object.entries(sub.params).find(([name]) => name.endsWith(".issueId"))![1];
    await waitFor(() => reads().length >= 7);
    expect(new Set(reads().flatMap(requested))).toEqual(new Set(ids.slice(1, 8)));
    expect(reads().filter(sub => sub.priority === "user-visible")).toHaveLength(6);
    await waitFor(() => reads().length >= 8, 5000);
    expect(requested(reads()[7]!)).toEqual([ids[0], ids[8], ids[9]]);
    expect(reads()[7]!.priority).toBe("idle");
    await waitFor(() => env.client.inspect().activeCuts.filter(c =>
      c.view === "issueDetail" && c.freshness === "live").reduce((n, c) => n + c.confirmedRows, 0) >= 361, 12000);
    const requestedIds = reads().flatMap(requested);
    expect(new Set(requestedIds).size).toBe(361);
    expect(requestedIds).toHaveLength(361);
    expect(reads().length).toBeLessThan(20);
    expect(reads().every(sub => requested(sub).length <= 48)).toBe(true);
    env.transport.holdServerFrames = true;
    env.router.navigate("issueDetail", { projectId: "p-core", issueId: "solid-5798" });
    await waitFor(() => env.container.querySelectorAll("[data-comment-id]").length === 2 &&
      env.container.querySelector<HTMLTextAreaElement>("[data-detail-title]")?.readOnly === false);
    release(env);
  }, 20_000);

  it("pipelines disjoint batches behind six delayed neighbors and cancels on leaving detail", async () => {
    const env = setup("/projects/p-core/issues/solid-5791",
      msg => holdWarm(msg) && msg.type === "frame" && msg.frame.cutId.includes("issueDetail"));
    const batches = () => subscriptions(env, "issueDetail").filter(sub => sub.priority === "idle");
    const neighbors = () => subscriptions(env, "issueDetail").filter(sub => sub.priority === "user-visible");
    await waitFor(() => neighbors().length === 6);
    expect(batches()).toHaveLength(0);
    await waitFor(() => batches().length === 3 && env.transport.heldServerFrames.length >= 9, 5000);
    expect(neighbors()).toHaveLength(6);
    const pending = batches();
    const keys = pending.flatMap(m => Object.values(m.params).find(values => values.length > 1)!);
    expect(new Set(keys).size).toBe(144);
    for (const sub of neighbors()) {
      const ids = Object.entries(sub.params).find(([name]) => name.endsWith(".issueId"))![1];
      expect(keys).not.toContain(ids[0]);
    }
    env.router.navigate("issues", { projectId: "p-core" });
    await waitFor(() => pending.every(batch => env.transport.sentByClient.some(m =>
      m.type === "unsubscribe" && m.cutId === batch.cutId)));
    release(env);
    await wait(150);
    expect(batches()).toHaveLength(3);
    expect(env.client.inspect().activeCuts.some(c => pending.some(batch => c.cutId === batch.cutId))).toBe(false);
  }, 10_000);

  it("waits for the measured foreground list even when sidebar projects are live", async () => {
    const env = setup("/", msg => msg.type === "frame" &&
      subscriptions(env, "projectIssues", "p-core").some(sub => sub.cutId === msg.frame.cutId));
    await waitFor(() => env.client.inspect().activeCuts.some(cut =>
      cut.view === "projectIssues" && cut.role !== "foreground" && cut.freshness === "live" &&
      cut.confirmedRows > 0));
    env.router.navigate("issues", { projectId: "p-core" });
    await waitFor(() => env.client.inspect().activeCuts.some(cut =>
      cut.view === "projectIssues" && cut.role === "foreground"));
    expect(projectListConfirmed(env.client, "p-core")).toBe(false);
    expect(projectListConfirmed(env.client, "p-compiler")).toBe(false);
    release(env);
    await waitFor(() => projectListConfirmed(env.client, "p-core"));
    expect(projectListConfirmed(env.client, "p-compiler")).toBe(false);
  });

  it.each(["session", "device"] as const)("restores detail, comments and index independently from %s storage", async storage => {
    const key = "pulse:reload:test";
    const cache = { key, storage, views: ["allProjects", "issueDetail", "projectIssueIndex"] };
    const url = "/projects/p-core/issues/solid-5798";
    const store = storage === "session" ? sessionStorage : localStorage;
    store.removeItem(key);
    try {
      const first = setup(url, undefined, cache);
      const title = (env: Env) => env.container.querySelector<HTMLTextAreaElement>("[data-detail-title]")?.value;
      await waitFor(() => first.container.querySelectorAll("[data-comment-id]").length === 2 &&
        !!first.container.querySelector("[data-issue-stepper]"));
      first.mirror!.flush();
      first.mirror!.dispose();
      const second = setup(url, () => true, cache);
      await waitFor(() => !!second.container.querySelector("[data-comment-input]"));
      expect(title(second)).toBe(title(first));
      expect(second.container.querySelectorAll("[data-comment-id]")).toHaveLength(2);
      expect(second.container.querySelector("[data-issue-stepper]")?.textContent).toContain("1 / 299");
      const reads = subscriptions(second, "issueDetail");
      expect(reads.filter(m => Object.values(m.params).some(v => v.includes("solid-5798")))).toHaveLength(1);
      expect(reads.filter(m => m.priority === "user-visible")).toHaveLength(3);
      await waitFor(() => second.transport.heldServerFrames.length > 0);
      release(second);
      await waitFor(() => second.client.inspect().activeCuts.some(c => c.view === "issueDetail" && c.freshness === "live"));
      expect(second.container.querySelectorAll("[data-comment-id]")).toHaveLength(2);
      second.client.resetSession();
      expect(store.getItem(key)).toBeNull();
    } finally { store.removeItem(key); }
  });

  it("recaptures a complete session preview after quota failure and isolates other tabs", async () => {
    const url = "/projects/p-core/issues/solid-5798";
    const key = "pulse:reload:v2:public:quota";
    sessionStorage.removeItem(key);
    const primary = memoryRouteStorage();
    const cache = { primary, tab: "quota" };
    try {
      const first = setup(url, undefined, cache);
      const comments = (env: Env) => env.container.querySelectorAll("[data-comment-id]").length;
      await waitFor(() => comments(first) === 2);
      await first.mirror!.flush();
      expect(sessionStorage.getItem(key)).toBeNull();
      primary.apply = async () => { throw new DOMException("Full", "QuotaExceededError"); };
      // A different live route triggers a write while the first detail is still active.
      first.client.mount(issueBodyView, { params: { projectId: "p-core", issueId: "solid-5798" } });
      await waitFor(() => !!sessionStorage.getItem(key)?.includes("solid-5798"));
      first.mirror!.dispose();

      const other = setup(url, () => true, { primary, tab: "other" });
      const second = setup(url, () => true, cache);
      await waitFor(() => comments(second) === 2);
      expect(comments(other)).toBe(0);
      second.client.resetSession();
      await waitFor(() => sessionStorage.getItem(key) === "[]");
    } finally {
      sessionStorage.removeItem(key);
    }
  });

  it("queues the workspace in one wave, promotes an interrupted list, and never waits for other projects", async () => {
    const env = setup("/", holdWarm);
    await waitFor(() => subscriptions(env, "projectIssues").length === 3);
    expect(subscriptions(env, "activeProject")).toHaveLength(3);
    expect(subscriptions(env, "issueCommentCounts")).toHaveLength(1);
    expect(subscriptions(env, "issueDetail")).toHaveLength(0);
    expect(subscriptions(env, "projectIssueIndex")).toHaveLength(0);
    const [target] = subscriptions(env, "projectIssues", "p-compiler");
    expect(target!.priority).toBe("background");
    await waitFor(() => env.transport.heldServerFrames.some(m => m.type === "frame" && m.frame.cutId === target!.cutId));
    env.router.navigate("issues", { projectId: "p-compiler" });
    await waitFor(() => env.transport.sentByClient.some(m => m.type === "setPriority" && m.cutId === target!.cutId));
    // Only the selected project's response is allowed through.
    const held = env.transport.heldServerFrames;
    const chosen = new Set([target!.cutId, subscriptions(env, "activeProject", "p-compiler")[0]!.cutId]);
    const other = held.splice(0).filter(m => {
      if (m.type !== "frame" || !chosen.has(m.frame.cutId)) return true;
      held.push(m);
      return false;
    });
    env.transport.flushAll();
    held.push(...other);
    await waitFor(() => env.container.querySelectorAll("[data-issue-row]").length === 10);
    expect(subscriptions(env, "projectIssues", "p-compiler")).toHaveLength(1);
    expect(subscriptions(env, "activeProject", "p-compiler")).toHaveLength(1);
    expect(held.length).toBeGreaterThan(0);
    release(env);
    await waitFor(() => subscriptions(env, "projectIssueIndex", "p-compiler").length === 1);
    expect(env.container.querySelectorAll("[data-issue-row]")).toHaveLength(10);
  });

  it("respects overlapping foreground holds and resumes only after the last release", async () => {
    const env = setup("/");
    const a = env.client.acquireForegroundHold("editing");
    const b = env.client.acquireForegroundHold("navigation");
    await waitFor(() => env.client.inspect().scheduler.jobs.some(j => j.view === "projectIssues"));
    a();
    await wait(150);
    expect(subscriptions(env, "projectIssues")).toHaveLength(0);
    b();
    await waitFor(() => subscriptions(env, "projectIssues").length === 3);
    await waitFor(() => env.client.inspect().scheduler.jobs.length === 0);
    expect(subscriptions(env, "projectIssues")).toHaveLength(3);
  });

  it("drops late frames across a reset and rewarms once after cooldown", async () => {
    const env = setup("/", holdWarm);
    await waitFor(() => subscriptions(env, "projectIssues").length === 3 && env.transport.heldServerFrames.length > 0);
    const old = subscriptions(env, "projectIssues").map(m => m.cutId);
    env.client.resetSession();
    release(env);
    await wait(200);
    expect(subscriptions(env, "projectIssues")).toHaveLength(3);
    expect(env.client.inspect().activeCuts.some(c => old.includes(c.cutId))).toBe(false);
    await waitFor(() => subscriptions(env, "projectIssues").length === 6);
    await waitFor(() => env.client.inspect().scheduler.jobs.length === 0);
    expect(subscriptions(env, "projectIssues", "p-compiler")).toHaveLength(2);
    expect(env.client.inspect().activeCuts.filter(c => c.view === "projectIssues")).toHaveLength(3);
  });

  it("keeps the foreground usable in a hidden tab and resumes only unclaimed work", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const env = setup("/");
    await waitFor(() => env.client.inspect().scheduler.jobs.some(j => j.status.reason === "hidden"));
    expect(subscriptions(env, "projectIssues")).toHaveLength(0);
    env.router.navigate("issues", { projectId: "p-compiler" });
    await waitFor(() => env.container.querySelectorAll("[data-issue-row]").length === 10);
    expect(subscriptions(env, "projectIssues")).toHaveLength(1);
    expect(subscriptions(env, "projectIssueIndex")).toHaveLength(0);
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => subscriptions(env, "projectIssueIndex").length === 1 &&
      subscriptions(env, "projectIssues").length === 3);
    expect(subscriptions(env, "projectIssues", "p-compiler")).toHaveLength(1);
    expect(subscriptions(env, "issueDetail")).toHaveLength(0);
  });

  it("prioritizes the deep-linked project and discards a superseded index without cross-project rows", async () => {
    const env = setup("/projects/p-core/issues",
      m => m.type === "frame" && m.frame.cutId.includes("projectIssueIndex"));
    await waitFor(() => subscriptions(env, "projectIssues", "p-compiler").length === 1 &&
      env.transport.heldServerFrames.length > 0);
    expect(subscriptions(env, "projectIssues", "p-compiler")[0]!.priority).toBe("idle");
    const old = subscriptions(env, "projectIssueIndex", "p-core")[0]!;
    expect(old.priority).toBe("background");
    env.router.navigate("issues", { projectId: "p-compiler" });
    await waitFor(() => env.container.querySelectorAll("[data-issue-row]").length === 10);
    await waitFor(() => env.transport.sentByClient.some(m => m.type === "unsubscribe" && m.cutId === old.cutId));
    release(env);
    await waitFor(() => env.client.inspect().activeCuts.some(c =>
      c.view === "projectIssueIndex" && c.confirmedRows === 10));
    expect(env.client.inspect().activeCuts.some(c => c.cutId === old.cutId)).toBe(false);
    expect(env.container.querySelector(".issues-page-title-group h1")?.textContent).toBe("Compiler, Router & Tooling");
    expect(subscriptions(env, "projectIssues", "p-compiler")).toHaveLength(1);
  });

  it("adopts an in-flight neighbor on hover and click, then steps back without another fetch", async () => {
    const env = setup("/projects/p-core/issues/solid-5791",
      msg => holdWarm(msg) && msg.type === "frame" && msg.frame.cutId.includes("issueDetail"));
    const target = () => subscriptions(env, "issueDetail").filter(m =>
      Object.values(m.params).some(values => values.includes("solid-5790")));
    const next = () => env.container.querySelector<HTMLButtonElement>("[data-next-issue]")!;
    await waitFor(() => !!next() && !next().disabled && target().length === 1 &&
      env.transport.heldServerFrames.some(m => m.type === "frame" && m.frame.cutId === target()[0]!.cutId));
    expect(target()[0]!.priority).toBe("user-visible");
    next().dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    next().click();
    await waitFor(() => env.router.params().issueId === "solid-5790");
    expect(target()).toHaveLength(1);
    release(env);
    await waitFor(() => !!env.container.querySelector("[data-comment-input]") &&
      env.container.querySelector<HTMLTextAreaElement>("[data-detail-title]")?.readOnly === false);
    expect(target()).toHaveLength(1);
    env.transport.holdServerFrames = true;
    env.container.querySelector<HTMLButtonElement>("[data-prev-issue]")!.click();
    await waitFor(() => env.router.params().issueId === "solid-5791" &&
      !!env.container.querySelector("[data-comment-input]"));
    expect(subscriptions(env, "issueDetail").filter(m =>
      Object.values(m.params).some(values => values.includes("solid-5791")))).toHaveLength(1);
  });

  it("isolates a failed speculative subscription and allows a foreground retry", async () => {
    const env = setup("/");
    const send = env.transport.client.send.bind(env.transport.client);
    let failures = 0;
    vi.spyOn(env.transport.client, "send").mockImplementation(message => {
      if (message.type === "subscribe" && message.view === "projectIssues" &&
        Object.values(message.params).some(values => values.includes("p-compiler")) && failures === 0) {
        failures++;
        throw new Error("synthetic transport failure");
      }
      send(message);
    });
    await waitFor(() => failures > 0 && env.client.inspect().scheduler.jobs.length === 0);
    expect(subscriptions(env, "projectIssues")).toHaveLength(2);
    expect(env.router.current().id).toBe("overview");
    env.router.navigate("issues", { projectId: "p-compiler" });
    await waitFor(() => env.container.querySelectorAll("[data-issue-row]").length === 10);
    expect(subscriptions(env, "projectIssues", "p-compiler")).toHaveLength(1);
    expect(env.client.inspect().scheduler.holdCount).toBe(0);
  });

  it("releases old server subscriptions across repeated delayed cache resets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pulse-delay-"));
    dirs.push(dir);
    const runtime = createPulseRuntime({ dbPath: join(dir, "pulse.sqlite") });
    const memory = createInMemoryTransport();
    const detach = runtime.server.attachTransport(memory.server);
    const latency = createPulseLatency();
    const transport = pipeTransport(memory.client, delayTransport(latency), offline({}));
    const client = pulseDb.createClient({ transport, views: [projectIssueDetailsView], persist: false });
    try {
      for (let i = 0; i < 3; i++) {
        latency.set(0);
        const job = client.preload(projectIssueDetailsView, { projectId: ["p-core"] }, {
          priority: "background", strategy: "expand", maxRows: 400, ttlMs: 30000,
        });
        await job.done;
        expect(runtime.server.stats().activeCuts).toBe(1);
        latency.set(2000);
        client.resetSession();
        await waitFor(() => runtime.server.stats().activeCuts === 0, 500);
      }
    } finally {
      client.dispose();
      transport.close?.();
      latency.close();
      detach();
      runtime.close();
    }
  });

  it("serializes control actions and continues after rejection", async () => {
    const run = orderedControl();
    const order: number[] = [];
    const first = run(async () => {
      await Promise.resolve();
      order.push(1);
      throw new Error("failed");
    });
    const second = run(async () => order.push(2));
    await expect(first).rejects.toThrow("failed");
    await second;
    expect(order).toEqual([1, 2]);
  });

  it("combines same-session subscriptions and priority updates but isolates writes and resets", async () => {
    const sent: unknown[] = [];
    const post = createPulseControlFetch(async (_url, init) => {
      if (!init?.signal?.aborted) sent.push(JSON.parse(String(init?.body)));
      return new Response();
    });
    const controller = new AbortController();
    const send = (type: string, signal?: AbortSignal) =>
      post("/control", { method: "POST", body: JSON.stringify({ type }), signal });
    await Promise.all([send("subscribe"), send("setPriority"), send("action")]);
    expect(sent).toEqual([{ type: "action" }, [{ type: "subscribe" }, { type: "setPriority" }]]);
    const old = send("subscribe", controller.signal);
    controller.abort();
    await Promise.all([old, send("setPriority")]);
    expect(sent).toHaveLength(3);
    expect(sent[2]).toEqual({ type: "setPriority" });
  });

  it("groups parking updates across frame tasks without blocking the next route", async () => {
    vi.useFakeTimers();
    try {
      const sent: unknown[] = [];
      const post = createPulseControlFetch(async (_url, init) => {
        sent.push(JSON.parse(String(init?.body)));
        return new Response();
      });
      const send = (message: object) => post("/control", { method: "POST", body: JSON.stringify(message) });
      const updates = Array.from({ length: 5 }, (_, i) => ({
        type: "setPriority", cutId: "cut" + i, priority: i ? "background" : "idle",
      }));
      const pending = [];
      for (const message of updates) {
        pending.push(send(message));
        await vi.advanceTimersByTimeAsync(6);
      }
      const read = { type: "subscribe", view: "projectIssues" };
      const promote = { type: "setPriority", priority: "user-visible", cutId: "intent" };
      await Promise.all([send(read), send(promote)]);
      expect(sent).toEqual([[read, promote]]);
      await vi.advanceTimersByTimeAsync(2);
      await Promise.all(pending);
      expect(sent).toEqual([[read, promote], updates]);
    } finally { vi.useRealTimers(); }
  });

  it("batches covered editors across steps without delaying a cold read, promotion or write", async () => {
    vi.useFakeTimers();
    try {
      const sent: unknown[] = [];
      const post = createPulseControlFetch(async (_url, init) => {
        sent.push(JSON.parse(String(init?.body)));
        return new Response();
      }, cut => cut.startsWith("live"));
      const send = (message: object) => post("/control", { method: "POST", body: JSON.stringify(message) });
      const read = (cutId: string) => ({ type: "subscribe", view: "issueDetail", cutId });
      const first = send(read("live1"));
      await vi.advanceTimersByTimeAsync(70);
      const next = send(read("live2"));
      const promote = { type: "setPriority", priority: "user-visible", cutId: "other" };
      const write = { type: "action" };
      await Promise.all([send(read("cold")), send(promote), send(write)]);
      expect(sent).toEqual([write, [read("cold"), promote]]);
      await vi.advanceTimersByTimeAsync(50);
      await Promise.all([first, next]);
      expect(sent[2]).toEqual([read("live1"), read("live2")]);
    } finally { vi.useRealTimers(); }
  });

  it("bounds cleanup batches and keeps them separate from reads and other clients", async () => {
    const sent: string[][] = [];
    const post = createPulseControlFetch(async (_url, init) => {
      sent.push([JSON.parse(String(init?.body))].flat().map(m => m.cutId));
      return new Response();
    });
    const send = (cutId: string, clientId = "a", type = "unsubscribe") =>
      post("/control", { method: "POST", body: JSON.stringify({ type, cutId, clientId }) });
    const ids = Array.from({ length: 33 }, (_, i) => String(i));
    await Promise.all([...ids.map(id => send(id)), send("other", "b"), send("read", "b", "subscribe")]);
    expect(sent).toEqual([ids.slice(0, 32), ["32"], ["other"], ["read"]]);
  });

  it("batches idle frames without blocking foreground reads or crossing resets", async () => {
    vi.useFakeTimers();
    try {
      const sent: unknown[] = [];
      const post = createPulseControlFetch(async (_url, init) => {
        if (!init?.signal?.aborted) sent.push(JSON.parse(String(init?.body)));
        return new Response();
      });
      const read = (cutId: string, priority = "idle", signal?: AbortSignal) =>
        post("/control", { method: "POST", body: JSON.stringify({ type: "subscribe", priority, cutId }), signal });
      const session = new AbortController();
      const old = read("old", "idle", session.signal);
      session.abort();
      const first = read("first");
      await vi.advanceTimersByTimeAsync(20);
      const second = read("second");
      await read("now", "critical");
      expect(sent).toEqual([expect.objectContaining({ cutId: "now" })]);
      await vi.advanceTimersByTimeAsync(60);
      await Promise.all([old, first, second]);
      expect(sent).toHaveLength(2);
      expect(sent[1]).toEqual([
        expect.objectContaining({ cutId: "first" }),
        expect.objectContaining({ cutId: "second" }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("isolates demo roles and delay lanes by client", async () => {
    const { runtime } = setup();
    const request = async (id: string, path: string, body?: object) => {
      const res = await runtime.handler.handle(new Request("http://localhost/api/pulse/" + path, {
        headers: { "x-pulse-client-id": id },
        ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      }));
      return res!.json();
    };
    await request("A", "role", { role: "member" });
    await request("A", "delay", { delayMs: 500 });
    expect(await request("B", "role")).toMatchObject({ role: "admin", apiDelayMs: 0 });
    expect(await request("A", "role")).toMatchObject({ role: "member", apiDelayMs: 500 });
  });

  it("1. Background warming expands hidden list buffer behind 25-row cap with zero row shift or spinner, and clicking +25/+100/Load all reveals buffered rows cleanly", async () => {
    const env = setup("/projects/p-core/issues");

    // Wait for initial 25-row render
    await waitFor(() => env.container.querySelectorAll("[data-issue-row]").length === 25);

    // Wait for background `warmWindow` to expand the hidden buffer beyond 25 rows!
    await waitFor(() =>
      env.transport.sentByClient.some(
        (m) => m.type === "setLimit" && m.priority === "background" && m.limit >= 100,
      ),
    );
    await env.transport.idle();
    await wait(60);
    flush();

    // Visible row count MUST stay strictly at 25 (zero visible row shift!)
    expect(env.container.querySelectorAll("[data-issue-row]").length).toBe(25);

    // Zero spinners or busy states on ANY pagination button while background warming runs!
    const actions = env.container.querySelector(".pagination-actions") as HTMLElement;
    const load25Btn = env.container.querySelector("[data-load-more]") as HTMLButtonElement;
    const load100Btn = env.container.querySelector("[data-load-more-100]") as HTMLButtonElement;
    const loadAllBtn = env.container.querySelector("[data-load-all]") as HTMLButtonElement;
    expect(actions.getAttribute("aria-busy")).toBe("false");
    expect(load25Btn.disabled).toBe(false);
    expect(load25Btn.textContent).toBe("Load 25 more");
    expect(load25Btn.querySelector("svg")).toBeNull();
    expect(load100Btn.textContent).toBe("+100");
    expect(load100Btn.querySelector("svg")).toBeNull();
    expect(loadAllBtn.textContent).toBe("Load all");
    expect(loadAllBtn.querySelector("svg")).toBeNull();

    // Wait until full 299-row buffer is confirmed in background
    await waitFor(() => {
      const cut = env.client.inspect().activeCuts.find((c) => c.view === "projectIssues");
      return Boolean(cut && cut.confirmedRows >= 299);
    });
    expect(env.container.querySelectorAll("[data-issue-row]").length).toBe(25);

    // Clicking +25 reveals buffered rows synchronously with ZERO extra setLimit wire calls!
    const setLimitsBeforeClicks = env.transport.sentByClient.filter(
      (m) => m.type === "setLimit",
    ).length;

    load25Btn.click();
    flush();
    expect(env.container.querySelectorAll("[data-issue-row]").length).toBe(50);

    load100Btn.click();
    flush();
    expect(env.container.querySelectorAll("[data-issue-row]").length).toBe(150);

    loadAllBtn.click();
    flush();
    await env.transport.idle();
    flush();
    expect(env.container.querySelectorAll("[data-issue-row]").length).toBe(299);
    expect(env.container.querySelector(".pagination-complete")?.textContent).toBe(
      "All issues loaded",
    );

    const setLimitsAfterClicks = env.transport.sentByClient.filter(
      (m) => m.type === "setLimit",
    ).length;
    expect(setLimitsAfterClicks).toBe(setLimitsBeforeClicks);

    const subscriptions = () => env.transport.sentByClient.filter(
      m => m.type === "subscribe" && m.view === "projectIssues",
    ).length;
    const before = subscriptions();
    (env.container.querySelector("[data-issue-row]") as HTMLElement).click();
    await waitFor(() => !!env.container.querySelector("[data-issue-stepper]"));
    env.router.back();
    await waitFor(() => env.container.querySelectorAll("[data-issue-row]").length === 299);
    expect(subscriptions()).toBe(before);
  });

  it("2. Hovering Load all (footer & filtered-empty CTA) prefetches full remaining delta at user-visible, and spinner appears ONLY on explicitly clicked button", async () => {
    const env = setup("/projects/p-core/issues");
    await waitFor(() => env.container.querySelectorAll("[data-issue-row]").length === 25);

    // Wait for projectStats so total 299 is known (before 180ms background warm fires)
    await waitFor(
      () => env.container.querySelector("[data-issues-count]")?.textContent === "25 of 299 issues",
    );

    // Hover footer Load all -> must prefetch full remaining delta (299) at user-visible!
    const loadAllBtn = env.container.querySelector("[data-load-all]") as HTMLButtonElement;
    loadAllBtn.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    await env.transport.idle();
    const userVisibleLimits = env.transport.sentByClient
      .filter(
        (m): m is Extract<ClientMessage, { type: "setLimit" }> =>
          m.type === "setLimit" && m.priority === "user-visible",
      )
      .map((m) => m.limit);
    expect(userVisibleLimits).toContain(299);

    // Switch to filtered-empty CTA on a cold project (`p-ssr`) and click "Load all to search":
    // spinner MUST show ONLY on `data-load-all-to-search`, NOT on footer buttons!
    await env.router.navigate("issues", { projectId: "p-ssr" });
    await waitFor(
      () =>
        Boolean(env.container.querySelector('[data-project-layout="p-ssr"]')) &&
        env.container.querySelectorAll("[data-issue-row]").length === 25,
    );

    env.client.db.filters.set({ search: "zzz-no-match-in-first-25" });
    flush();

    const searchAllBtn = env.container.querySelector(
      "[data-load-all-to-search]",
    ) as HTMLButtonElement;
    expect(searchAllBtn).toBeTruthy();

    // Hovering "Load all to search" prefetches full remaining delta at user-visible
    const sentBeforeSearchHover = env.transport.sentByClient.length;
    env.transport.holdServerFrames = true;
    searchAllBtn.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    await env.transport.idle();
    const searchHoverLimits = env.transport.sentByClient
      .slice(sentBeforeSearchHover)
      .filter(
        (m): m is Extract<ClientMessage, { type: "setLimit" }> =>
          m.type === "setLimit" && m.priority === "user-visible",
      )
      .map((m) => m.limit);
    expect(searchHoverLimits.length).toBeGreaterThan(0);

    searchAllBtn.click();
    flush();

    const load25Btn = env.container.querySelector("[data-load-more]") as HTMLButtonElement;
    const footerLoadAllBtn = env.container.querySelector("[data-load-all]") as HTMLButtonElement;
    expect(searchAllBtn.textContent).toContain("Loading…");
    expect(searchAllBtn.querySelector("svg")).toBeTruthy();
    expect(load25Btn.textContent).toBe("Load 25 more");
    expect(load25Btn.querySelector("svg")).toBeNull();
    expect(footerLoadAllBtn.textContent).toBe("Load all");
    expect(footerLoadAllBtn.querySelector("svg")).toBeNull();

    env.transport.holdServerFrames = false;
    env.transport.flushAll();
    await env.transport.idle();
    await wait(50);
    flush();
  });

  it("preloads only intersecting rows of a large list without a hover", async () => {
    const tracked = new Map<Element, (visible: boolean) => void>();
    class Observer {
      constructor(private notify: (entries: { target: Element; isIntersecting: boolean }[]) => void) {}
      observe(el: Element) {
        if (el.hasAttribute("data-issue-row")) {
          tracked.set(el, isIntersecting => this.notify([{ target: el, isIntersecting }]));
        }
      }
      unobserve(el: Element) { tracked.delete(el); }
      disconnect() {}
    }
    vi.stubGlobal("IntersectionObserver", Observer);
    try {
      const env = setup();
      await waitFor(() => tracked.size === 25);
      const rows = [...tracked.keys()];
      tracked.get(rows[0]!)!(true);
      tracked.get(rows[0]!)!(false);
      tracked.get(rows[14]!)!(true);
      const details = () => env.transport.sentByClient.filter(
        (m): m is Extract<ClientMessage, { type: "subscribe" }> => m.type === "subscribe" && m.view === "issueDetail",
      );
      await waitFor(() => details().length > 0);
      expect(details()).toHaveLength(1);
      expect(Object.values(details()[0]!.params)).toContainEqual([rows[14]!.getAttribute("data-issue-row")]);
      expect(details()[0]?.priority).toBe("background");
    } finally { vi.unstubAllGlobals(); }
  });

  it("opens and steps through warmed Compiler issues while the sibling index is delayed", async () => {
    const env = setup("/projects/p-compiler/issues",
      msg => msg.type === "frame" && msg.frame.cutId.includes("projectIssueIndex"));
    const links = () => env.container.querySelectorAll<HTMLAnchorElement>("[data-open-issue]");
    const details = () => env.transport.sentByClient.filter(
      m => m.type === "subscribe" && m.view === "issueDetail",
    );
    await waitFor(() => links().length === 10);
    expect(details()).toHaveLength(0);
    await waitFor(() => env.client.inspect().activeCuts.filter(
      cut => cut.view === "issueDetail" && cut.freshness === "live" && cut.confirmedRows === 1,
    ).length === 10, 4000);
    expect(details()).toHaveLength(10);
    const titles = Array.from(links(), link => link.textContent!.trim());
    // Even the sibling index cannot arrive. Each destination must be fully
    // editable from its preload, beyond just showing the list preview.
    env.transport.holdServerFrames = true;
    const expectEditable = (index: number) => waitFor(() => {
      const editor = env.container.querySelector<HTMLTextAreaElement>("[data-detail-title]");
      return !!editor && !editor.readOnly && editor.value === titles[index]
        && !!env.container.querySelector("[data-comment-input]");
    });
    links()[9]!.click();
    await expectEditable(9);
    for (const [key, index] of [["k", 8], ["k", 7], ["j", 8], ["j", 9]] as const) {
      window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      await expectEditable(index);
    }
    expect(details()).toHaveLength(10);
  });

  // Hold actual server replies by cut. An injected control error can race
  // the original success and a fresh retry, including retries on the same cut.
  async function splitRecovery(issueId: string, refresh = false) {
    const env = setup("/projects/p-core/issues");
    const { container, transport, client } = env;
    await waitFor(() => !!container.querySelector("[data-open-issue]"));
    const byIssue = { [issueId]: "Resume here", other: "Separate draft" };
    client.db.commentDraft.set({ byIssue });
    const retry = () => container.querySelector<HTMLButtonElement>("[data-retry-issue]");
    const draft = () => container.querySelector<HTMLInputElement>("[data-comment-input]");
    const title = () => container.querySelector<HTMLTextAreaElement>("[data-detail-title]");
    const retryDiscussion = () => container.querySelector<HTMLButtonElement>("[data-retry-discussion]");
    const open = () => env.router.navigate("issueDetail", { projectId: "p-core", issueId });
    if (refresh) {
      void open();
      await waitFor(() => !!draft());
      expect(draft()?.value).toBe("Resume here");
      expect(subscriptions(env, "issueBody")).toHaveLength(0);
      expect(subscriptions(env, "issueDiscussion")).toHaveLength(0);
    }
    type Read = "issueDetail" | "issueBody" | "issueDiscussion";
    const requests = (view: Read) => subscriptions(env, view, issueId);
    const matches = (msg: ServerMessage, view: Read) =>
      requests(view).some(sub => sub.cutId === msg.frame.cutId);
    transport.holdPredicate = msg => matches(msg, "issueDetail") || matches(msg, "issueBody") || matches(msg, "issueDiscussion");
    const take = async (view: Read) => {
      const index = () => transport.heldServerFrames.findIndex(msg => matches(msg, view));
      await waitFor(() => index() >= 0);
      return transport.heldServerFrames.splice(index(), 1)[0]!;
    };
    const fail = ({ frame }: ServerMessage) => transport.deliver({ type: "frame", frame: {
      cutId: "@controlError", watermark: 0n, deltas: [{
        path: [frame.cutId, "subscribe", String(frame.paramEpoch ?? 0)],
        weight: -1, clock: clock(0n, 0), value: AsyncResult.fail(new Error("private failure details")),
      }],
    } });
    if (refresh) transport.deliver({ type: "frame", frame: { cutId: "@resync", watermark: 0n, deltas: [] } });
    else void open();
    const original = await take("issueDetail");
    fail(original);
    await waitFor(() => !!retry());
    expect(container.textContent).toContain("Back to Issues");
    expect(container.textContent).not.toContain("private failure details");
    expect(container.querySelector('[data-empty-state="issue-not-found"], [data-detail-title], [data-comment-input]')).toBeNull();
    expect(client.db.commentDraft.get().byIssue).toEqual(byIssue);
    expect(requests("issueBody")).toHaveLength(0);
    expect(requests("issueDiscussion")).toHaveLength(0);
    const start = retry()!;
    start.click();
    start.click();
    // Both requests must reach the server before either result is released.
    const [body, discussion] = await Promise.all([take("issueBody"), take("issueDiscussion")]);
    const expectedCombined = refresh ? 2 : 1;
    expect(requests("issueDetail")).toHaveLength(expectedCombined);
    expect(requests("issueBody")).toHaveLength(1);
    expect(requests("issueDiscussion")).toHaveLength(1);
    transport.deliver(original);
    await transport.idle();
    flush();
    expect(retry()).toBeNull();
    expect(container.querySelector("[data-detail-title], [data-comment-id], [data-comment-input]")).toBeNull();
    return { router: env.router, transport, container, client, byIssue, retry, retryDiscussion, draft, title,
      requests, take, fail, body, discussion, expectedCombined };
  }

  it("saves a scoped draft from the recovered discussion without restarting either part", async () => {
    const { transport, container, client, draft, body, discussion, requests } = await splitRecovery("solid-5798");
    transport.holdPredicate = () => false;
    transport.deliver(body);
    transport.deliver(discussion);
    await waitFor(() => !!draft());
    const input = draft()!;
    input.value = "Posted after recovery";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    container.querySelector<HTMLButtonElement>("[data-add-comment]")!.click();
    await waitFor(() => container.querySelectorAll("[data-comment-id]").length === 3);
    await transport.idle();
    flush();
    expect(container.textContent).toContain("Posted after recovery");
    expect(client.db.commentDraft.get().byIssue).toEqual({ other: "Separate draft" });
    expect(requests("issueBody")).toHaveLength(1);
    expect(requests("issueDiscussion")).toHaveLength(1);
  });

  it("releases both recovery reads before a late discussion can reach a different issue", async () => {
    const { router, transport, body, discussion, client, title, draft } = await splitRecovery("solid-5798");
    transport.deliver(body);
    await waitFor(() => !!title());
    const old = title()!.value;
    void router.navigate("issueDetail", { projectId: "p-core", issueId: "solid-5796" });
    await waitFor(() => !!title() && title()!.value !== old && !!draft());
    const next = title()!.value;
    await waitFor(() => !client.inspect().activeCuts.some(c =>
      c.cutId === body.frame.cutId || c.cutId === discussion.frame.cutId));
    transport.deliver(discussion);
    await transport.idle();
    flush();
    expect(title()?.value).toBe(next);
    expect(draft()?.value).not.toBe("Resume here");
  });

  it.each([false, true])("recovers in parallel and retries only discussion without disturbing the editor (refresh: %s)", async refresh => {
    const { transport, container, client, byIssue, retryDiscussion, draft, title,
      requests, take, fail, body, discussion, expectedCombined } = await splitRecovery("solid-5798", refresh);
    transport.deliver(body);
    await waitFor(() => title()?.readOnly === false);
    const editor = title()!;
    editor.focus();
    editor.setSelectionRange(1, 3);
    fail(discussion);
    await waitFor(() => !!retryDiscussion());
    expect(container.querySelector('[data-empty-state="comments-empty"], [data-comment-input]')).toBeNull();
    expect(container.textContent).not.toContain("private failure details");
    expect(document.activeElement).toBe(editor);
    retryDiscussion()!.click();
    const fresh = await take("issueDiscussion");
    transport.deliver(discussion);
    await transport.idle();
    flush();
    expect(draft()).toBeNull();
    expect(container.querySelector("[data-comment-id]")).toBeNull();
    expect(document.activeElement).toBe(editor);
    expect(editor.readOnly).toBe(false);
    transport.deliver(fresh);
    await waitFor(() => !!draft());
    expect(retryDiscussion()).toBeNull();
    expect(container.querySelectorAll("[data-comment-id]")).toHaveLength(2);
    expect(draft()?.value).toBe("Resume here");
    expect(client.db.commentDraft.get().byIssue).toEqual(byIssue);
    expect(title()).toBe(editor);
    expect(document.activeElement).toBe(editor);
    expect([editor.selectionStart, editor.selectionEnd]).toEqual([1, 3]);
    expect(requests("issueDetail")).toHaveLength(expectedCombined);
    expect(requests("issueBody")).toHaveLength(1);
    expect(requests("issueDiscussion")).toHaveLength(2);
  });

  it("keeps a ready discussion hidden while the failed body retries independently", async () => {
    const { transport, container, retry, draft, title, requests, take, fail, body, discussion } =
      await splitRecovery("solid-5798");
    transport.deliver(discussion);
    fail(body);
    await waitFor(() => !!retry());
    expect(container.querySelector("[data-detail-title], [data-comment-id], [data-comment-input]")).toBeNull();
    retry()!.click();
    const fresh = await take("issueBody");
    transport.deliver(body);
    await transport.idle();
    flush();
    expect(title()).toBeNull();
    expect(draft()).toBeNull();
    transport.deliver(fresh);
    await waitFor(() => !!draft());
    expect(title()?.readOnly).toBe(false);
    expect(draft()?.value).toBe("Resume here");
    expect(container.querySelectorAll("[data-comment-id]")).toHaveLength(2);
    expect(requests("issueDetail")).toHaveLength(1);
    expect(requests("issueBody")).toHaveLength(2);
    expect(requests("issueDiscussion")).toHaveLength(1);
  });

  it.each(["solid-5796", "missing-issue"])("distinguishes an empty discussion from a missing issue after recovery (%s)", async issueId => {
    const { container, transport, body, discussion, draft, title } = await splitRecovery(issueId);
    transport.deliver(discussion);
    await transport.idle();
    flush();
    expect(draft()).toBeNull();
    expect(container.querySelector('[data-empty-state="comments-empty"]')).toBeNull();
    transport.deliver(body);
    if (issueId === "missing-issue") {
      await waitFor(() => !!container.querySelector('[data-empty-state="issue-not-found"]'));
      expect(draft()).toBeNull();
      expect(title()).toBeNull();
    } else {
      await waitFor(() => !!container.querySelector('[data-empty-state="comments-empty"]'));
      expect(draft()?.value).toBe("Resume here");
      expect(title()?.readOnly).toBe(false);
    }
  });

  it.each([true, false])("keeps a parked overflow preview read-only and scoped to its issue (matches: %s)", async matches => {
    const env = setup("/projects/p-core/issues");
    const issueId = "solid-5798";
    const link = () => env.container.querySelector<HTMLAnchorElement>(`[data-open-issue="${issueId}"]`);
    await waitFor(() => !!link());
    const other = env.container.querySelector<HTMLElement>(`[data-open-issue]:not([data-open-issue="${issueId}"])`)!;
    const body = env.client.mount(issueBodyView, {
      params: { projectId: "p-core", issueId: matches ? issueId : other.dataset.openIssue! },
    });
    await waitFor(() => !!body.first());
    const { description } = body.first()!;
    const title = link()!.textContent!.trim();
    env.client.park(body, { ttlMs: 120_000 });
    env.transport.holdServerFrames = true;
    link()!.click();
    const field = (selector: string) => env.container.querySelector<HTMLTextAreaElement>(selector);
    const text = () => field("textarea.detail-description");
    await waitFor(() => !!field("[data-detail-title]"));
    expect(field("[data-detail-title]")?.value).toBe(title);
    expect(field("[data-detail-title]")?.readOnly).toBe(true);
    if (matches) {
      expect(text()?.value).toBe(description);
      expect(text()?.readOnly).toBe(true);
      expect(text()?.closest("[aria-hidden=true]")).toBeNull();
      expect(env.container.querySelector(".skel-description")).toBeNull();
    } else {
      expect(text()).toBeNull();
      expect(env.container.querySelector(".skel-description")).toBeTruthy();
    }
    expect(env.container.querySelector("[data-issue-comments-loading]")).toBeTruthy();
    expect(env.container.querySelector("[data-comment-input], [data-comment-id]")).toBeNull();
    expect(subscriptions(env, "issueBody")).toHaveLength(1);
    env.transport.holdServerFrames = false;
    release(env);
    await waitFor(() => !!field("[data-comment-input]"));
    if (matches) expect(text()?.value).toBe(description);
    expect(text()?.readOnly).toBe(false);
    expect(field("[data-detail-title]")?.readOnly).toBe(false);
    expect(env.container.querySelector("[data-issue-comments-loading]")).toBeNull();
  });

  it("opens a confirmed header immediately without warming unbounded comment threads", async () => {
    const env = setup("/projects/p-core/issues");
    await waitFor(() => env.container.querySelectorAll("[data-issue-row]").length === 25);
    await wait(450);
    const subscriptions = (name: string) => env.transport.sentByClient.filter(
      m => m.type === "subscribe" && m.view === name,
    );
    expect(subscriptions("projectIssueDetails")).toHaveLength(0);
    expect(subscriptions("issueDetail")).toHaveLength(0);
    const link = env.container.querySelector<HTMLAnchorElement>('[data-open-issue="solid-5798"]')!;
    const title = link.textContent!.trim();
    env.transport.holdServerFrames = true;
    link.click();
    await env.transport.idle();
    flush();
    const header = () => env.container.querySelector<HTMLTextAreaElement>("[data-detail-title]");
    expect(header()?.value).toBe(title);
    expect(header()?.readOnly).toBe(true);
    expect(env.container.querySelector('[data-issue-comments-loading="true"]')).toBeTruthy();
    expect(env.container.querySelectorAll("[data-comment-id]")).toHaveLength(0);
    // A ready sibling index allows the first three successors to start
    // alongside the cold destination, even while its comments are blocked.
    const details = subscriptions("issueDetail");
    expect(details).toHaveLength(4);
    expect(details.filter(m => m.type === "subscribe" && m.priority === "user-visible")).toHaveLength(3);
    expect(details.filter(m => m.type === "subscribe" && Object.values(m.params)
      .some(values => values.includes("solid-5798")))).toHaveLength(1);
    expect("previewIssue" in env.client.db.ui.get()).toBe(false);
    expect(env.client.db.ui.get().siblingList).not.toHaveProperty("previews");

    env.transport.holdServerFrames = false;
    env.transport.flushAll();
    await env.transport.idle();
    await waitFor(() => !!env.container.querySelector("[data-comment-id]"));
    expect(header()?.readOnly).toBe(false);
    expect(header()?.value).toBe(title);
  });

  it("enables Next at row 25 as soon as the delayed sibling index arrives", async () => {
    const env = setup(undefined, msg => msg.type === "frame" && msg.frame.cutId.includes("projectIssueIndex"));
    await waitFor(() => env.container.querySelectorAll("[data-issue-row]").length === 25);
    (env.container.querySelectorAll("[data-issue-row]")[24] as HTMLElement).click();
    const next = () => env.container.querySelector<HTMLButtonElement>("[data-next-issue]");
    await waitFor(() => !!next() && env.transport.heldServerFrames.length > 0);
    expect(next()!.disabled).toBe(true);
    env.transport.holdPredicate = undefined;
    env.transport.flushAll();
    await waitFor(() => next()?.disabled === false);
    expect(env.container.querySelector("[data-issue-stepper]")?.textContent).toContain("25 / 299");
  });

  it("4. j/k step preserves destination preload lease across unmount -> mount (0 duplicate subscribes), enforces persistent 85ms repeat throttle, promotes stepper hover, and preserves filter context", async () => {
    const env = setup("/projects/p-core/issues");
    await waitFor(() => env.container.querySelectorAll("[data-issue-row]").length === 25);

    // Apply a filter on IssuesPage before opening an issue
    env.client.db.filters.set({ status: "backlog" });
    flush();

    const firstRow = env.container.querySelector("[data-issue-row]") as HTMLElement;
    const firstId = firstRow.getAttribute("data-issue-row")!;
    const nextFilteredId = env.container.querySelectorAll("[data-issue-row]")[1]!.getAttribute("data-issue-row");
    firstRow.click();
    await waitFor(() => env.router.current().id === "issueDetail");
    await env.transport.idle();
    await wait(50);
    flush();

    const getDetailSubMessagesFor = (issueId: string) =>
      env.transport.sentByClient.filter(
        (m): m is Extract<ClientMessage, { type: "subscribe" }> =>
          m.type === "subscribe" &&
          m.view === "issueDetail" &&
          Object.values(m.params).some((v) => Array.isArray(v) && v.includes(issueId)),
      );

    // Capture the second issue id from stepper position
    const nextBtn = env.container.querySelector("[data-next-issue]") as HTMLButtonElement;
    expect(nextBtn).toBeTruthy();

    // Hover signals immediate intent, even if the neighbor is already warm.
    const hasIntent = (kind: "focus" | "hover") => env.client.inspect().listDetails?.bindings
      .some(binding => binding.leases.some(lease => lease.reasons.includes(kind)));
    nextBtn.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    expect(hasIntent("hover")).toBe(true);
    nextBtn.dispatchEvent(new FocusEvent("focus"));
    nextBtn.dispatchEvent(new PointerEvent("pointerleave", { pointerType: "mouse" }));
    expect(hasIntent("hover")).toBe(false);
    expect(hasIntent("focus")).toBe(true);
    await env.transport.idle();
    expect(getDetailSubMessagesFor(nextFilteredId!)).toHaveLength(1);

    // Step forward with `j` from Issue 1 -> Issue 2
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
    await env.transport.idle();
    flush();

    const secondId = env.router.params().issueId;
    expect(secondId).toBeTruthy();
    expect(secondId).not.toBe(firstId);
    expect(secondId).toBe(nextFilteredId);
    expect(env.client.db.filters.get().status).toBe("backlog");

    // Destination lease MUST have survived Issue 1 unmount -> Issue 2 mount with ZERO duplicate subscribes!
    expect(getDetailSubMessagesFor(secondId!).length).toBe(1);

    // Persistent 85ms repeat throttle across unmount -> mount (P2-06):
    // Firing `repeat: true` immediately (< 85ms after the previous step) MUST be throttled!
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", repeat: true, bubbles: true }));
    await env.transport.idle();
    flush();
    expect(env.router.params().issueId).toBe(secondId);

    // After > 85ms, a held `repeat: true` step succeeds!
    await wait(95);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", repeat: true, bubbles: true }));
    await env.transport.idle();
    flush();
    const thirdId = env.router.params().issueId;
    expect(thirdId).not.toBe(secondId);

    // Going back via `u` preserves the filter context (`status=backlog`)!
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "u", bubbles: true }));
    await waitFor(() => env.router.current().id === "issues");
    flush();
    expect(env.client.db.filters.get().status).toBe("backlog");
  });

  it("5. Clear Cache clears siblingList, focusedIssueId (preserving drafts & theme), cancels active warming leases, and enforces 750ms quiet cooldown", async () => {
    const env = setup("/projects/p-core/issues");
    await waitFor(() => env.container.querySelectorAll("[data-issue-row]").length === 25);

    // Populate UI state, user draft, theme, and hover lease
    env.client.db.theme.set({ mode: "light" });
    env.client.db.issueDraft.set({
      byProject: { "p-core": { title: "Keep my unsaved draft", priority: "high" } },
    });
    env.client.db.ui.set({
      focusedIssueId: "solid-5798",
      siblingList: {
        projectId: "p-core",
        ids: ["solid-5798"],
      },
    });

    // Trigger hover lease on a row
    const firstRow = env.container.querySelector("[data-issue-row]") as HTMLElement;
    firstRow.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    await wait(60);
    await env.transport.idle();

    const clearBtn = env.container.querySelector("[data-clear-cache]") as HTMLButtonElement;
    expect(clearBtn.disabled).toBe(false);

    const setLimitsBeforeClear = env.transport.sentByClient.filter(
      (m) => m.type === "setLimit",
    ).length;
    const bulkSubsBeforeClear = env.transport.sentByClient.filter(
      (m) => m.type === "subscribe" && m.view === "projectIssueDetails",
    ).length;

    clearBtn.click();
    flush();

    // Ephemeral cache/UI state cleared immediately
    expect(env.client.db.ui.get().siblingList).toBeNull();
    expect(env.client.db.ui.get().focusedIssueId).toBe("");

    // User drafts & theme preserved!
    expect(env.client.db.theme.get().mode).toBe("light");
    expect(env.client.db.issueDraft.get().byProject["p-core"]?.title).toBe(
      "Keep my unsaved draft",
    );

    // During the 750ms quiet cooldown (check at 250ms), ZERO background warming fires!
    await env.transport.idle();
    await wait(250);
    flush();
    expect(env.container.querySelectorAll("[data-issue-row]").length).toBe(25);
    expect(
      env.transport.sentByClient.filter((m) => m.type === "setLimit").length,
    ).toBe(setLimitsBeforeClear);
    expect(
      env.transport.sentByClient.filter(
        (m) => m.type === "subscribe" && m.view === "projectIssueDetails",
      ).length,
    ).toBe(bulkSubsBeforeClear);

    // After the 750ms quiet cooldown elapses, background warming resumes cleanly!
    await waitFor(
      () =>
        env.transport.sentByClient.filter((m) => m.type === "setLimit").length >
        setLimitsBeforeClear,
      2_000,
    );
  });
});
