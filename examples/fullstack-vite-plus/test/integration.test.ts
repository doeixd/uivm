import { openLiveSse } from "./live-sse.js";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createOfflineTransport,
  type BroadcastChannelLike,
} from "@doeixd/uivm/client";
import { activeKeyedListCount, flush, mount } from "@doeixd/uivm/dom";
import { toNodeHandler } from "@doeixd/uivm/server";
import { createPulseRuntime, type PulseServerRuntime } from "../src/server/runtime.js";
import { pulseDb } from "../src/shared/tables.js";
import { createPulseApp } from "../src/client/App.js";
import {
  createPulseRouter,
  pulseClientRouterDef,
  type AppControls,
} from "../src/client/router.js";

const wait = (ms = 80) => new Promise((r) => setTimeout(r, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 2_000, intervalMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await wait(intervalMs);
  }
}

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  document.body.innerHTML = "";
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

async function startLiveHttpRuntime(beforeControl?: () => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "pulse-int-"));
  tempDirs.push(dir);
  const dbPath = join(dir, "pulse.db");
  const runtime: PulseServerRuntime = createPulseRuntime({ dbPath });

  const nodeHandler = toNodeHandler(runtime.handler);
  const httpServer = createHttpServer(async (req, res) => {
    if (beforeControl && req.url === "/api/uivm/control") await beforeControl();
    return nodeHandler(req as Parameters<typeof nodeHandler>[0], res);
  });

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
  const { port } = httpServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  // Align happy-dom window origin with the live ephemeral HTTP server
  (window as any).happyDOM?.setURL?.(`${baseUrl}/`);

  cleanups.push(async () => {
    runtime.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  return { baseUrl, dbPath, runtime };
}

describe("Pulse full-stack HTTP + SSE + multi-client integration tests", () => {
  it("finishes a pending control POST before closing its live SSE transport", async () => {
    let received = false;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { baseUrl } = await startLiveHttpRuntime(() => {
      received = true;
      return gate;
    });
    const { sse, closeSse } = openLiveSse(baseUrl);
    try {
      sse.send({ type: "setPriority", cutId: "teardown", priority: "background" });
      await waitFor(() => received);
      expect(received).toBe(true);
      const closing = closeSse();
      await Promise.resolve();
      expect(sse.status).toBe("open");
      release();
      await closing;
      expect(sse.status).toBe("closed");
    } finally {
      release();
      await closeSse();
    }
  });

  it("serves SSR JSON, live SSE cuts, RBAC role API, and rejects malformed control requests over real TCP HTTP", async () => {
    const { baseUrl, runtime } = await startLiveHttpRuntime();

    // 1. SSR endpoint returns confirmed snapshot tailored to nested issue detail route
    const ssrRes = await fetch(`${baseUrl}/api/uivm/ssr?path=/projects/p-core/issues/solid-5798`);
    expect(ssrRes.status).toBe(200);
    const snapshot = (await ssrRes.json()) as {
      watermark: string;
      tables: Record<string, any[]>;
    };
    expect(snapshot.tables.projects?.length).toBe(3);
    expect(snapshot.tables.issues?.some((i) => i.id === "solid-5798")).toBe(true);
    expect(snapshot.tables.comments?.length).toBe(2);

    // 2. Malformed control POST rejected cleanly with HTTP 400
    const badRes = await fetch(`${baseUrl}/api/uivm/control`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "bogus" }),
    });
    expect(badRes.status).toBe(400);

    // 3. CORS preflight on control endpoint
    const corsRes = await fetch(`${baseUrl}/api/uivm/control`, { method: "OPTIONS" });
    expect(corsRes.status).toBe(204);
    expect(corsRes.headers.get("access-control-allow-origin")).toBe("*");

    // 4. Role API updates server RBAC state over HTTP
    const roleRes = await fetch(`${baseUrl}/api/uivm/role`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role: "member" }),
    });
    expect(roleRes.status).toBe(200);
    expect(runtime.getRole()).toBe("member");
  });

  it("synchronizes two independent browser clients in real time over HTTP SSE + BroadcastChannel + Offline Replay", async () => {
    const { baseUrl, dbPath, runtime } = await startLiveHttpRuntime();

    // Shared in-memory BroadcastChannel hub simulating two tabs of the same origin
    const hubs = new Map<string, Set<MockChannel>>();
    class MockChannel implements BroadcastChannelLike {
      readonly listeners = new Set<(event: { data: unknown }) => void>();
      constructor(public readonly name: string) {
        let set = hubs.get(name);
        if (!set) hubs.set(name, (set = new Set()));
        set.add(this);
      }
      postMessage(data: unknown) {
        const cloned = structuredClone(data);
        for (const peer of [...(hubs.get(this.name) ?? [])]) {
          if (peer === this) continue;
          queueMicrotask(() => {
            for (const l of [...peer.listeners]) l({ data: cloned });
          });
        }
      }
      addEventListener(_type: "message", fn: (e: { data: unknown }) => void) {
        this.listeners.add(fn);
      }
      removeEventListener(_type: "message", fn: (e: { data: unknown }) => void) {
        this.listeners.delete(fn);
      }
      close() {
        hubs.get(this.name)?.delete(this);
        this.listeners.clear();
      }
    }

    const makeClientApp = (initialPath: string, tabId: string) => {
      const { sse, closeSse } = openLiveSse(baseUrl);
      const offline = createOfflineTransport(sse);
      const client = pulseDb.createClient({
        transport: offline,
        views: pulseClientRouterDef.views,
        persist: false,
        broadcast: {
          channelName: "pulse:int:local",
          channelCtor: MockChannel,
          tabId,
        },
        cutIdPrefix: `cut-${tabId}`,
      });
      const router = createPulseRouter(client, initialPath);

      const controls: AppControls = {
        setOnline: (online) => offline.setOnline(online),
        async setRole(role) {
          await fetch(`${baseUrl}/api/uivm/role`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ role }),
          });
          client.db.runtime.set({ role });
        },
      };

      const rootEl = document.createElement("div");
      document.body.appendChild(rootEl);
      const handle = mount(rootEl, () => createPulseApp(client, router, controls));

      cleanups.push(async () => {
        // Close transport before client.dispose() so post-test teardown doesn't fire stray POSTs after httpServer closes
        await closeSse();
        offline.close();
        handle.unmount();
        router.dispose();
        client.dispose();
      });

      return { client, offline, router, controls, rootEl };
    };

    // Tab A opens `/projects/p-core/issues`, Tab B opens `/projects/p-core/issues/solid-5798`
    const tabA = makeClientApp("/projects/p-core/issues", "tabA");
    const tabB = makeClientApp("/projects/p-core/issues/solid-5798", "tabB");
    await waitFor(
      () =>
        tabA.rootEl.querySelectorAll("[data-issue-row]").length === 25 &&
        tabB.rootEl.querySelectorAll("[data-comment-id]").length === 2,
    );

    expect(tabA.rootEl.querySelectorAll("[data-issue-row]").length).toBe(25);
    expect(tabB.rootEl.querySelectorAll("[data-comment-id]").length).toBe(2);

    // 1. Tab B posts a comment on solid-5798 over real HTTP -> Tab A's live comment pill updates 2 -> 3!
    const commentInput = tabB.rootEl.querySelector("[data-comment-input]") as HTMLInputElement;
    commentInput.value = "Live across real HTTP SSE!";
    commentInput.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    (tabB.rootEl.querySelector("[data-add-comment]") as HTMLButtonElement).click();
    flush();
    await waitFor(
      () =>
        tabB.rootEl.querySelectorAll("[data-comment-id]").length === 3 &&
        (tabA.rootEl.querySelector('[data-issue-row="solid-5798"] .comment-pill')?.textContent?.includes("3") ?? false),
    );

    expect(tabB.rootEl.querySelectorAll("[data-comment-id]").length).toBe(3);
    const tabARow5798 = tabA.rootEl.querySelector('[data-issue-row="solid-5798"]')!;
    expect(tabARow5798.querySelector(".comment-pill")!.textContent).toContain("3");

    // 2. Local filter sync across tabs via BroadcastChannel (zero server round-trip)
    tabA.client.db.filters.set({ search: "field guess" });
    await wait(60);
    expect(tabB.client.db.filters.get().search).toBe("field guess");
    // On Tab A, only solid-5798 matches search "field guess"
    expect(tabA.rootEl.querySelectorAll("[data-issue-row]:not(.hidden)").length).toBe(1);

    // 3. Tab A goes offline, queues a patch + new comment, then reconnects -> both persist to SQLite & appear on Tab B!
    tabA.client.db.filters.set({ search: "" });
    tabA.controls.setOnline(false);
    tabA.client.db.issues.patch("solid-5798", { title: "Updated while offline" });
    tabA.client.db.comments.insert({
      id: "c-offline-1",
      issueId: "solid-5798",
      author: "OfflineUser",
      body: "Replayed in FIFO order!",
    });
    await wait(50);
    expect(tabA.offline.queuedCount()).toBe(2);

    tabA.controls.setOnline(true);
    await waitFor(
      () =>
        tabA.offline.queuedCount() === 0 &&
        tabB.rootEl.querySelectorAll("[data-comment-id]").length === 4 &&
        (tabB.rootEl.querySelector("[data-detail-title]") as HTMLInputElement | null)?.value ===
          "Updated while offline",
    );
    expect(tabA.offline.queuedCount()).toBe(0);
    expect((tabB.rootEl.querySelector("[data-detail-title]") as HTMLInputElement).value).toBe(
      "Updated while offline",
    );
    expect(tabB.rootEl.querySelectorAll("[data-comment-id]").length).toBe(4);
    expect(runtime.repo.loadAll().comments.some((c) => c.id === "c-offline-1")).toBe(true);

    // 4. Verify SQLite file directly reflects all cross-client mutations
    const verifyRepo = createPulseRuntime({ dbPath });
    expect(verifyRepo.repo.loadAll().issues.find((i) => i.id === "solid-5798")?.title).toBe(
      "Updated while offline",
    );
    verifyRepo.close();
  });

  it("creates a new project via h.portal modal on OverviewPage and navigates into it cleanly", async () => {
    const { baseUrl, runtime } = await startLiveHttpRuntime();

    const { sse, closeSse } = openLiveSse(baseUrl);
    const client = pulseDb.createClient({
      transport: sse,
      views: pulseClientRouterDef.views,
      persist: false,
    });
    const router = createPulseRouter(client, "/");
    const controls: AppControls = {
      setOnline: () => {},
      setRole: async () => {},
    };

    const rootEl = document.createElement("div");
    document.body.appendChild(rootEl);
    const handle = mount(rootEl, () => createPulseApp(client, router, controls));
    cleanups.push(async () => {
      await closeSse();
      handle.unmount();
      router.dispose();
      client.dispose();
    });

    await waitFor(() => rootEl.querySelectorAll("[data-project-card]").length === 3);
    expect(rootEl.querySelectorAll("[data-project-card]").length).toBe(3);

    // Open h.portal modal on document.body
    (rootEl.querySelector("[data-open-project-modal]") as HTMLButtonElement).click();
    flush();
    const modalForm = document.body.querySelector(".modal-card") as HTMLFormElement;
    expect(modalForm).toBeTruthy();

    const nameInput = modalForm.querySelector('input[type="text"]') as HTMLInputElement;
    nameInput.value = "Mobile App";
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    flush();

    modalForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    flush();
    await wait(140);

    // Modal closed, navigated to new project's issues page, and persisted to SQLite!
    expect(document.body.querySelector(".modal-card")).toBeNull();
    expect(router.current().id).toBe("issues");
    expect(runtime.repo.counts().projects).toBe(4);
    expect(rootEl.querySelectorAll("[data-nav-project]").length).toBe(4);

    await closeSse();
    handle.unmount();
    expect(activeKeyedListCount()).toBe(0);
  });
});
