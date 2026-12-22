import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSignal } from "solid-js";
import { afterEach, describe, expect, it } from "vitest";
import {
  attachBroadcastSync,
  createOfflineTransport,
  createSseTransport,
  type BroadcastChannelLike,
  type EventSourceLike,
} from "@doeixd/uivm/client";
import { activeKeyedListCount, flush, mount } from "@doeixd/uivm/dom";
import { createPulseRuntime, type PulseServerRuntime } from "../src/server/runtime.js";
import { pulseDb } from "../src/shared/tables.js";
import { allPulseViews } from "../src/shared/views.js";
import { createPulseApp } from "../src/client/App.js";
import { createPulseRouter, type AppControls } from "../src/client/router.js";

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

/**
 * Real HTTP EventSource adapter backed by Node `fetch()` against a live TCP
 * HTTP server running `runtime.handleNodeRequest`.
 */
function createHttpEventSourceCtor(baseUrl: string) {
  return class HttpEventSource implements EventSourceLike {
    readonly listeners = new Map<string, Set<(e: any) => void>>();
    readonly abort = new AbortController();
    readyState = 0;

    constructor(public readonly url: string) {
      void this.pump();
    }

    private async pump() {
      try {
        const fullUrl = this.url.startsWith("http") ? this.url : `${baseUrl}${this.url}`;
        const res = await fetch(fullUrl, { signal: this.abort.signal });
        this.readyState = 1;
        this.emit("open", {});
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const blocks = buf.split("\n\n");
          buf = blocks.pop() ?? "";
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
        }
      } catch {
        /* aborted or closed */
      }
    }

    emit(type: string, event: any) {
      for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
    }
    addEventListener(type: string, fn: (e: any) => void) {
      let set = this.listeners.get(type);
      if (!set) this.listeners.set(type, (set = new Set()));
      set.add(fn);
    }
    removeEventListener(type: string, fn: (e: any) => void) {
      this.listeners.get(type)?.delete(fn);
    }
    close() {
      this.readyState = 2;
      this.abort.abort();
    }
  };
}

async function startLiveHttpRuntime() {
  const dir = mkdtempSync(join(tmpdir(), "pulse-int-"));
  tempDirs.push(dir);
  const dbPath = join(dir, "pulse.db");
  const runtime: PulseServerRuntime = createPulseRuntime({ dbPath });

  const httpServer = createHttpServer((req, res) => {
    void runtime.handleNodeRequest(req, res).then((handled) => {
      if (!handled && !res.writableEnded) {
        res.statusCode = 404;
        res.end("not found");
      }
    });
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
  it("serves SSR JSON, live SSE cuts, RBAC role API, and rejects malformed control requests over real TCP HTTP", async () => {
    const { baseUrl, runtime } = await startLiveHttpRuntime();

    // 1. SSR endpoint returns confirmed snapshot tailored to nested issue detail route
    const ssrRes = await fetch(`${baseUrl}/api/uivm/ssr?path=/projects/p-core/issues/i-102`);
    expect(ssrRes.status).toBe(200);
    const ssrJson = (await ssrRes.json()) as {
      snapshot: { watermark: string; tables: Record<string, any[]> };
      role: string;
      sqlite: { projects: number; issues: number; comments: number };
    };
    expect(ssrJson.role).toBe("admin");
    expect(ssrJson.sqlite).toEqual({ projects: 3, issues: 6, comments: 3 });
    expect(ssrJson.snapshot.tables.projects?.length).toBe(3);
    expect(ssrJson.snapshot.tables.issues?.some((i) => i.id === "i-102")).toBe(true);
    expect(ssrJson.snapshot.tables.comments?.length).toBe(2);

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
    const HttpES = createHttpEventSourceCtor(baseUrl);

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
      const sse = createSseTransport({
        url: `${baseUrl}/api/uivm/events`,
        controlUrl: `${baseUrl}/api/uivm/control`,
        eventSourceCtor: HttpES,
        fetch,
      });
      const offline = createOfflineTransport(sse);
      const client = pulseDb.createClient({
        transport: offline,
        views: allPulseViews,
        cutIdPrefix: `cut-${tabId}`,
      });
      const sync = attachBroadcastSync(client, {
        channelName: "pulse:int:local",
        tables: ["filters"],
        channelCtor: MockChannel,
        tabId,
      });
      const router = createPulseRouter(client, initialPath);
      const [online, setOnlineSig] = createSignal(true);
      const [queuedCount, setQueuedSig] = createSignal(0);
      const [role, setRoleSig] = createSignal<"admin" | "member">("admin");
      offline.onQueueChange((n) => {
        setQueuedSig(n);
        flush();
      });

      const controls: AppControls = {
        online,
        queuedCount,
        role,
        setOnline(next) {
          offline.setOnline(next);
          setOnlineSig(next);
          flush();
        },
        async setRole(next) {
          await fetch(`${baseUrl}/api/uivm/role`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ role: next }),
          });
          setRoleSig(next);
          flush();
        },
      };

      const rootEl = document.createElement("div");
      document.body.appendChild(rootEl);
      const handle = mount(rootEl, () => createPulseApp(client, router, controls));

      cleanups.push(() => {
        // Close transport before client.dispose() so post-test teardown doesn't fire stray POSTs after httpServer closes
        sse.close();
        offline.close();
        handle.unmount();
        sync.close();
        router.dispose();
        client.dispose();
      });

      return { client, offline, router, controls, rootEl };
    };

    // Tab A opens `/projects/p-core/issues`, Tab B opens `/projects/p-core/issues/i-102`
    const tabA = makeClientApp("/projects/p-core/issues", "tabA");
    const tabB = makeClientApp("/projects/p-core/issues/i-102", "tabB");
    await waitFor(
      () =>
        tabA.rootEl.querySelectorAll("[data-issue-row]").length === 3 &&
        tabB.rootEl.querySelectorAll("[data-comment-id]").length === 2,
    );

    expect(tabA.rootEl.querySelectorAll("[data-issue-row]").length).toBe(3);
    expect(tabB.rootEl.querySelectorAll("[data-comment-id]").length).toBe(2);

    // 1. Tab B posts a comment on i-102 over real HTTP -> Tab A's live comment pill updates 2 -> 3!
    const commentInput = tabB.rootEl.querySelector("[data-comment-input]") as HTMLInputElement;
    commentInput.value = "Live across real HTTP SSE!";
    commentInput.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    (tabB.rootEl.querySelector("[data-add-comment]") as HTMLButtonElement).click();
    flush();
    await waitFor(
      () =>
        tabB.rootEl.querySelectorAll("[data-comment-id]").length === 3 &&
        (tabA.rootEl.querySelector('[data-issue-row="i-102"] .comment-pill')?.textContent?.includes("3") ?? false),
    );

    expect(tabB.rootEl.querySelectorAll("[data-comment-id]").length).toBe(3);
    const tabARow102 = tabA.rootEl.querySelector('[data-issue-row="i-102"]')!;
    expect(tabARow102.querySelector(".comment-pill")!.textContent).toContain("3");

    // 2. Local filter sync across tabs via BroadcastChannel (zero server round-trip)
    tabA.client.db.filters.set({ search: "paramEpoch" });
    await wait(60);
    expect(tabB.client.db.filters.get().search).toBe("paramEpoch");
    // On Tab A, only i-102 matches search "paramEpoch" (other 2 rows get `.hidden`)
    expect(tabA.rootEl.querySelectorAll("[data-issue-row]:not(.hidden)").length).toBe(1);

    // 3. Tab A goes offline, queues a patch + new issue, then reconnects -> both persist to SQLite & appear on Tab B!
    tabA.client.db.filters.set({ search: "" });
    tabA.controls.setOnline(false);
    tabA.client.db.issues.patch("i-102", { title: "Updated while offline" });
    tabA.client.db.comments.insert({
      id: "c-offline-1",
      issueId: "i-102",
      author: "OfflineUser",
      body: "Replayed in FIFO order!",
      createdAt: new Date().toISOString(),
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
    expect(verifyRepo.repo.loadAll().issues.find((i) => i.id === "i-102")?.title).toBe(
      "Updated while offline",
    );
    verifyRepo.close();
  });

  it("creates a new project via h.portal modal on OverviewPage and navigates into it cleanly", async () => {
    const { baseUrl, runtime } = await startLiveHttpRuntime();
    const HttpES = createHttpEventSourceCtor(baseUrl);

    const sse = createSseTransport({
      url: `${baseUrl}/api/uivm/events`,
      controlUrl: `${baseUrl}/api/uivm/control`,
      eventSourceCtor: HttpES,
      fetch,
    });
    const client = pulseDb.createClient({ transport: sse, views: allPulseViews });
    const router = createPulseRouter(client, "/");
    const [online] = createSignal(true);
    const [queuedCount] = createSignal(0);
    const [role] = createSignal<"admin" | "member">("admin");
    const controls: AppControls = {
      online,
      queuedCount,
      role,
      setOnline: () => {},
      setRole: async () => {},
    };

    const rootEl = document.createElement("div");
    document.body.appendChild(rootEl);
    const handle = mount(rootEl, () => createPulseApp(client, router, controls));
    cleanups.push(() => {
      sse.close();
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
    expect(router.current().page).toBe("issues");
    expect(runtime.repo.counts().projects).toBe(4);
    expect(rootEl.querySelectorAll("[data-nav-project]").length).toBe(4);

    sse.close();
    handle.unmount();
    expect(activeKeyedListCount()).toBe(0);
  });
});
