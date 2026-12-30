import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createMemoryUrlAdapter,
  type ClientMessage,
  type ServerMessage,
  type Transport,
} from "@doeixd/uivm/client";
import { flush, mount } from "@doeixd/uivm/dom";
import { createPulseRuntime } from "../src/server/runtime.js";
import { createPulseApp } from "../src/client/App.js";
import { NOOP_WARMING_COORDINATOR, type IssueWarmingCoordinator } from "../src/client/issue-warming.js";
import { createPulseRouter, pulseClientRouterDef, type AppControls } from "../src/client/router.js";
import { pulseDb } from "../src/shared/tables.js";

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

function makeControls(): AppControls {
  return {
    setOnline: () => {},
    setRole: async () => {},
  };
}

describe("IssuesPage pagination UX fixes (P1-12..14 & P2-2..7)", () => {
  const dirs: string[] = [];
  const origIO = globalThis.IntersectionObserver;

  afterEach(() => {
    globalThis.IntersectionObserver = origIO;
    vi.restoreAllMocks();
    document.body.innerHTML = "";
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  function setup(
    initialUrl = "/projects/p-core/issues",
    configureTransport?: (transport: ControlledTransport) => void,
    warming?: IssueWarmingCoordinator,
  ) {
    const dir = mkdtempSync(join(tmpdir(), "uivm-issues-ux-"));
    dirs.push(dir);
    const runtime = createPulseRuntime({ dbPath: join(dir, "pulse.sqlite") });
    const transport = createControlledTransport();
    configureTransport?.(transport);
    const unbind = runtime.server.attachTransport(transport.server);
    const client = pulseDb.createClient({
      transport: transport.client,
      views: pulseClientRouterDef.views,
      persist: false,
    });
    const urlAdapter = createMemoryUrlAdapter(initialUrl);
    const router = createPulseRouter(client, undefined, urlAdapter);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, () =>
      createPulseApp(client, router, makeControls(), warming ? { warming } : undefined),
    );

    return {
      runtime,
      transport,
      client,
      router,
      container,
      dispose() {
        handle.unmount();
        router.dispose();
        client.dispose();
        unbind();
        runtime.close();
      },
    };
  }

  it("P1-13 & P2-3 & P2-2: renders pagination bar before projectStats arrives, honest footer copy, and honest filtered-to-zero empty state", async () => {
    const statsCutIds = new Set<string>();
    const env = setup("/projects/p-core/issues", (transport) => {
      const origSend = transport.client.send.bind(transport.client);
      transport.client.send = (msg: any) => {
        if (msg?.type === "subscribe" && msg?.view === "projectStats") {
          statsCutIds.add(msg.cutId);
        }
        return origSend(msg);
      };
      transport.holdPredicate = (msg: any) =>
        typeof msg?.frame?.cutId === "string" && statsCutIds.has(msg.frame.cutId);
    });

    try {
      await env.transport.idle();
      await wait(40);
      flush();

      // Pagination bar MUST render even before projectStats arrives
      const bar = env.container.querySelector("[data-pagination-bar]");
      expect(bar).toBeTruthy();
      expect(bar?.querySelector(".pagination-info")?.textContent).toBe("25 issues loaded");

      // Filtered copy when stats unknown
      env.client.db.filters.set({ search: "field guess" });
      flush();
      expect(bar?.querySelector(".pagination-info")?.textContent).toBe("1 matching · 25 loaded");

      // Filtered-to-zero while hasMore() is true: honest copy + BOTH "Load all to search" and "Clear filters"
      env.client.db.filters.set({ search: "zzz-definitely-no-match-xyz" });
      flush();
      const empty = env.container.querySelector('[data-empty-state="issues-filtered-empty"]');
      expect(empty).toBeTruthy();
      expect(empty?.querySelector(".empty-state-title")?.textContent).toBe(
        "No matches in the 25 loaded issues",
      );
      expect(empty?.querySelector(".empty-state-desc")?.textContent).toBe(
        "More issues exist in this project — load more to search them or clear your filters.",
      );
      expect(empty?.querySelector("[data-load-all-to-search]")?.textContent).toContain(
        "Load all to search",
      );
      expect(empty?.querySelector("[data-clear-filters]")?.textContent).toBe("Clear filters");

      // Deliver projectStats now -> footer copy updates to known total (p-core has 299 issues)
      env.transport.holdPredicate = undefined;
      env.transport.flushAll();
      await env.transport.idle();
      flush();
      expect(bar?.querySelector(".pagination-info")?.textContent).toBe(
        "0 matching · 25 of 299 loaded",
      );

      // Clear filter -> unfiltered known total copy
      (empty?.querySelector("[data-clear-filters]") as HTMLButtonElement).click();
      flush();
      expect(bar?.querySelector(".pagination-info")?.textContent).toBe("25 of 299 issues");
    } finally {
      env.dispose();
    }
  });

  it("P1-12 & P2-4 & P1-14: shows spinner only on initiating button with aria-busy, and Load all continues until !hasMore()", async () => {
    const statsCutIds = new Set<string>();
    const env = setup("/projects/p-core/issues", (transport) => {
      const origSend = transport.client.send.bind(transport.client);
      transport.client.send = (msg: any) => {
        if (msg?.type === "subscribe" && msg?.view === "projectStats") {
          statsCutIds.add(msg.cutId);
        }
        return origSend(msg);
      };
      transport.holdPredicate = (msg: any) =>
        typeof msg?.frame?.cutId === "string" && statsCutIds.has(msg.frame.cutId);
    });

    try {
      await env.transport.idle();
      await wait(40);
      flush();

      // Hold server frames before clicking +100
      env.transport.holdServerFrames = true;
      const load25Btn = env.container.querySelector("[data-load-more]") as HTMLButtonElement;
      const load100Btn = env.container.querySelector("[data-load-more-100]") as HTMLButtonElement;
      const loadAllBtn = env.container.querySelector("[data-load-all]") as HTMLButtonElement;
      const actions = env.container.querySelector(".pagination-actions") as HTMLElement;

      expect(actions.getAttribute("aria-busy")).toBe("false");
      load100Btn.click();
      flush();

      // Only +100 shows spinner/Loading…; other buttons disabled with original text; aria-busy="true"
      expect(actions.getAttribute("aria-busy")).toBe("true");
      expect(load100Btn.disabled).toBe(true);
      expect(load25Btn.disabled).toBe(true);
      expect(loadAllBtn.disabled).toBe(true);
      expect(load100Btn.textContent).toContain("Loading…");
      expect(load100Btn.querySelector("svg")).toBeTruthy();
      expect(load25Btn.textContent).toBe("Load 25 more");
      expect(load25Btn.querySelector("svg")).toBeNull();
      expect(loadAllBtn.textContent).toBe("Load all");
      expect(loadAllBtn.querySelector("svg")).toBeNull();

      // Flush +100 response -> returns to idle with 125 rows
      env.transport.holdServerFrames = false;
      env.transport.flushMatching((m: any) => !statsCutIds.has(m?.frame?.cutId));
      await env.transport.idle();
      await wait(40);
      flush();

      expect(actions.getAttribute("aria-busy")).toBe("false");
      expect(load100Btn.textContent).toBe("+100");
      expect(env.container.querySelectorAll("[data-issue-row]").length).toBe(125);

      // Click Load all while stats are STILL unknown -> must continue loading in chunks until all 299 rows arrive!
      loadAllBtn.click();
      flush();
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

      // Now filtered-to-zero with !hasMore() shows definitive "No matching issues" + only Clear filters
      env.client.db.filters.set({ search: "zzz-definitely-no-match-xyz" });
      flush();
      const empty = env.container.querySelector('[data-empty-state="issues-filtered-empty"]');
      expect(empty?.querySelector(".empty-state-title")?.textContent).toBe("No matching issues");
      expect(empty?.querySelector("[data-load-all-to-search]")).toBeNull();
      expect(empty?.querySelector("[data-clear-filters]")).toBeTruthy();
    } finally {
      env.dispose();
    }
  });

  it("P2-6 & P2-7: continuous intersection prefetch deduplicates per count at background priority, +100 has 60ms hover-intent, and Load all hover prefetches full remaining delta at user-visible", async () => {
    const callbacks: Array<(entries: Array<{ isIntersecting: boolean }>) => void> = [];
    class MockIntersectionObserver {
      constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
        callbacks.push(cb);
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    }
    globalThis.IntersectionObserver = MockIntersectionObserver as any;

    // Disable background auto-warmer here so manual intersection + hover-intent
    // timings are tested deterministically without racing `warmWindow` (covered in background-warming.test.ts).
    const env = setup("/projects/p-core/issues", undefined, NOOP_WARMING_COORDINATOR);
    try {
      await env.transport.idle();
      await wait(40);
      flush();

      const getSetLimitMsgs = () =>
        env.transport.sentByClient.filter(
          (m): m is Extract<ClientMessage, { type: "setLimit" }> => m.type === "setLimit",
        );
      const getUserVisibleSetLimits = () =>
        getSetLimitMsgs()
          .filter((m) => m.priority === "user-visible")
          .map((m) => m.limit);

      // 1. Trigger intersection -> prefetches next 25 (limit 50) at background priority once without expanding visible count
      expect(callbacks.length).toBeGreaterThan(0);
      callbacks[callbacks.length - 1]!([{ isIntersecting: true }]);
      await env.transport.idle();
      flush();
      expect(env.container.querySelectorAll("[data-issue-row]").length).toBe(25);
      expect(getSetLimitMsgs().map((m) => [m.limit, m.priority])).toEqual([[50, "background"]]);

      // Repeating intersection while count is still 25 does NOT prefetch again
      callbacks[callbacks.length - 1]!([{ isIntersecting: true }]);
      await env.transport.idle();
      expect(getSetLimitMsgs().map((m) => m.limit)).toEqual([50]);

      // 2. Click Load 25 more while footer stays intersecting -> advances 25 -> 50 and automatically prefetches next 25 (limit 75) at background priority!
      const load25Btn = env.container.querySelector("[data-load-more]") as HTMLButtonElement;
      load25Btn.click();
      await env.transport.idle();
      await wait(40);
      flush();
      expect(env.container.querySelectorAll("[data-issue-row]").length).toBe(50);
      expect(getSetLimitMsgs().some((m) => m.limit === 75 && m.priority === "background")).toBe(
        true,
      );

      // 3. Sweeping past +100 (leave within 20ms) does NOT trigger a user-visible 100-row prefetch
      const load100Btn = env.container.querySelector("[data-load-more-100]") as HTMLButtonElement;
      load100Btn.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
      await wait(20);
      load100Btn.dispatchEvent(new PointerEvent("pointerleave", { pointerType: "mouse" }));
      await wait(65);
      await env.transport.idle();
      expect(getUserVisibleSetLimits()).not.toContain(150);

      // 4. Dwelling on +100 for > 60ms DOES trigger the +100 prefetch at user-visible (50 + 100 = 150)
      load100Btn.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
      await wait(70);
      await env.transport.idle();
      expect(getUserVisibleSetLimits()).toContain(150);

      // 5. Hovering Load all prefetches the full remaining delta (299) at user-visible!
      const loadAllBtn = env.container.querySelector("[data-load-all]") as HTMLButtonElement;
      loadAllBtn.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
      await env.transport.idle();
      expect(getUserVisibleSetLimits()).toContain(299);
    } finally {
      env.dispose();
    }
  });
});
