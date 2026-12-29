import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSseTransport,
  type EventSourceLike,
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

const wait = (ms = 60) => new Promise((r) => setTimeout(r, ms));

async function waitFor(
  predicate: () => boolean,
  label = "condition",
  timeoutMs = 2_000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await wait(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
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
 * HTTP server running `toNodeHandler(runtime.handler)`.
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
  const dir = mkdtempSync(join(tmpdir(), "pulse-edge-"));
  tempDirs.push(dir);
  const dbPath = join(dir, "pulse.db");
  const runtime: PulseServerRuntime = createPulseRuntime({ dbPath });

  const nodeHandler = toNodeHandler(runtime.handler);
  const httpServer = createHttpServer((req, res) =>
    nodeHandler(req as Parameters<typeof nodeHandler>[0], res),
  );

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
  const { port } = httpServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  (window as any).happyDOM?.setURL?.(`${baseUrl}/`);

  cleanups.push(async () => {
    runtime.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  return { baseUrl, dbPath, runtime };
}

function mountLiveClient(
  baseUrl: string,
  initialPath: string,
  clientId: string,
) {
  const HttpES = createHttpEventSourceCtor(baseUrl);
  const sse = createSseTransport({
    url: `${baseUrl}/api/uivm/events`,
    controlUrl: `${baseUrl}/api/uivm/control`,
    eventSourceCtor: HttpES,
    fetch,
  });
  const client = pulseDb.createClient({
    transport: sse,
    views: pulseClientRouterDef.views,
    persist: false,
    cutIdPrefix: `cut-${clientId}`,
  });
  const router = createPulseRouter(client, initialPath);
  const controls: AppControls = {
    setOnline: () => {},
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

  const dispose = () => {
    sse.close();
    handle.unmount();
    router.dispose();
    client.dispose();
  };
  cleanups.push(dispose);

  return { client, router, rootEl, sse, handle, dispose };
}

describe("Pulse full-stack edge-case & integration suite", () => {
  it("1. Keyboard safety under active filtering: destructive shortcuts (d, x, s) never retarget another row when focused row disappears", async () => {
    const { baseUrl, runtime } = await startLiveHttpRuntime();
    const app = mountLiveClient(baseUrl, "/projects/p-core/issues", "kb-filter");

    await waitFor(() => app.rootEl.querySelectorAll("[data-issue-row]").length === 3);
    expect(app.rootEl.querySelectorAll("[data-issue-row]").length).toBe(3);

    // Record baseline state of i-101 and i-102 in SQLite
    const before101 = runtime.repo.loadAll().issues.find((i) => i.id === "i-101")!;
    const before102 = runtime.repo.loadAll().issues.find((i) => i.id === "i-102")!;
    expect(before101.done).toBe(true);
    expect(before101.status).toBe("done");
    expect(before102.done).toBe(false);
    expect(before102.status).toBe("in_progress");

    // Focus i-101 via Vim `j` keydown and verify data-kb-focused="true"
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
    flush();
    expect(
      app.rootEl.querySelector('[data-issue-row="i-101"][data-kb-focused="true"]'),
    ).toBeTruthy();

    // Filter via the search input so i-101 disappears and ONLY i-102 remains visible
    const searchInput = app.rootEl.querySelector('input[type="search"]') as HTMLInputElement;
    expect(searchInput).toBeTruthy();
    searchInput.value = "paramEpoch";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    flush();

    // Blur search input so single-key hotkeys (`d`, `x`, `s`) are NOT suppressed by input focus
    searchInput.blur();
    if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
      document.activeElement.blur();
    }

    // Only i-102 is visible; i-101 is filtered out
    const visibleRows = app.rootEl.querySelectorAll("[data-issue-row]");
    expect(visibleRows.length).toBe(1);
    expect(visibleRows[0]!.getAttribute("data-issue-row")).toBe("i-102");
    expect(app.rootEl.querySelector('[data-issue-row="i-101"]')).toBeNull();
    expect(app.rootEl.querySelector('[data-issue-row="i-102"][data-kb-focused="true"]')).toBeNull();

    // Dispatch destructive shortcuts: d (delete), x (toggle done), s (cycle status)
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "d", bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "x", bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", bubbles: true }));
    flush();
    await wait(120);

    // Assert i-102 was NOT deleted, NOT toggled done, and status did NOT change
    const afterFilterIssues = runtime.repo.loadAll().issues;
    expect(afterFilterIssues.length).toBe(6);
    const mid102 = afterFilterIssues.find((i) => i.id === "i-102")!;
    expect(mid102).toBeTruthy();
    expect(mid102.done).toBe(before102.done);
    expect(mid102.status).toBe(before102.status);
    expect(app.rootEl.querySelectorAll("[data-issue-row]").length).toBe(1);
    expect(
      (app.rootEl.querySelector('[data-issue-row="i-102"] input[type="checkbox"]') as HTMLInputElement)
        .checked,
    ).toBe(false);

    // Clear filter -> verify i-101 reappears intact and unchanged too!
    searchInput.value = "";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    await wait(60);

    expect(app.rootEl.querySelectorAll("[data-issue-row]").length).toBe(3);
    const after101 = runtime.repo.loadAll().issues.find((i) => i.id === "i-101")!;
    expect(after101).toBeTruthy();
    expect(after101.done).toBe(before101.done);
    expect(after101.status).toBe(before101.status);
    expect(after101.title).toBe(before101.title);
    expect(
      app.rootEl.querySelector('[data-issue-row="i-101"][data-kb-focused="true"]'),
    ).toBeTruthy();
  });

  it("2. Per-client native `pins` collection isolation & UI pin/unpin interactions", async () => {
    const { baseUrl } = await startLiveHttpRuntime();
    const clientA = mountLiveClient(baseUrl, "/projects/p-core/issues", "pins-A");
    const clientB = mountLiveClient(baseUrl, "/projects/p-core/issues", "pins-B");

    await waitFor(
      () =>
        clientA.rootEl.querySelectorAll("[data-issue-row]").length === 3 &&
        clientB.rootEl.querySelectorAll("[data-issue-row]").length === 3,
    );

    const pinBtnA101 = clientA.rootEl.querySelector('[data-pin-issue="i-101"]') as HTMLButtonElement;
    const pinBtnB101 = clientB.rootEl.querySelector('[data-pin-issue="i-101"]') as HTMLButtonElement;
    expect(pinBtnA101.textContent).toBe("☆");
    expect(pinBtnB101.textContent).toBe("☆");
    expect(clientA.rootEl.querySelectorAll("[data-pinned-bar] [data-pin-key]").length).toBe(0);
    expect(clientB.rootEl.querySelectorAll("[data-pinned-bar] [data-pin-key]").length).toBe(0);

    // Client A pins i-101
    pinBtnA101.click();
    flush();

    const chipA101 = clientA.rootEl.querySelector('[data-pinned-bar] [data-pin-key="i-101"]');
    expect(chipA101).toBeTruthy();
    expect(chipA101!.textContent).toContain("CORE-101");
    expect(pinBtnA101.textContent).toBe("★");

    // Client B's pinned bar MUST stay strictly empty and star stays "☆"
    await wait(60);
    expect(clientB.rootEl.querySelectorAll("[data-pinned-bar] [data-pin-key]").length).toBe(0);
    expect(pinBtnB101.textContent).toBe("☆");

    // Client B pinning a different issue (i-103) stays isolated from Client A
    (clientB.rootEl.querySelector('[data-pin-issue="i-103"]') as HTMLButtonElement).click();
    flush();
    expect(clientB.rootEl.querySelectorAll("[data-pinned-bar] [data-pin-key]").length).toBe(1);
    expect(clientB.rootEl.querySelector('[data-pinned-bar] [data-pin-key="i-103"]')).toBeTruthy();
    expect(clientA.rootEl.querySelectorAll("[data-pinned-bar] [data-pin-key]").length).toBe(1);
    expect(clientA.rootEl.querySelector('[data-pinned-bar] [data-pin-key="i-103"]')).toBeNull();

    // Client A unpins i-101 via the pinned-bar `×` button
    const unpinBtnA = chipA101!.querySelector("button") as HTMLButtonElement;
    expect(unpinBtnA.textContent).toBe("×");
    unpinBtnA.click();
    flush();

    expect(clientA.rootEl.querySelector('[data-pinned-bar] [data-pin-key="i-101"]')).toBeNull();
    expect(clientA.rootEl.querySelectorAll("[data-pinned-bar] [data-pin-key]").length).toBe(0);
    expect(pinBtnA101.textContent).toBe("☆");

    // Client B's pin on i-103 remains unaffected
    expect(clientB.rootEl.querySelector('[data-pinned-bar] [data-pin-key="i-103"]')).toBeTruthy();
  });

  it("3. Live `commentCount` aggregate over real HTTP SSE: edit preserves count, insert 0->1, delete 1->0", async () => {
    const { baseUrl, runtime } = await startLiveHttpRuntime();
    const tabA = mountLiveClient(baseUrl, "/projects/p-core/issues", "agg-A");
    const tabB = mountLiveClient(baseUrl, "/projects/p-core/issues/i-102", "agg-B");

    await waitFor(
      () =>
        tabA.rootEl.querySelectorAll("[data-issue-row]").length === 3 &&
        tabB.rootEl.querySelectorAll("[data-comment-id]").length === 2,
      "initial tabA issues & tabB comments",
    );

    const countOf = (issueId: string) =>
      tabA.rootEl.querySelector(`[data-issue-row="${issueId}"] [data-comment-count]`)?.textContent;

    expect(countOf("i-101")).toBe("0");
    expect(countOf("i-102")).toBe("2");

    // Step A: Tab B edits an existing comment's body on i-102 -> Tab A's count stays "2"
    const patchTx = tabB.client.db.comments.patch("c-1", {
      body: "Edited comment body without changing count",
    });
    await patchTx.settled;
    await wait(80);
    expect(
      runtime.repo.loadAll().comments.find((c) => c.id === "c-1")?.body,
    ).toBe("Edited comment body without changing count");
    expect(countOf("i-102")).toBe("2");
    expect(countOf("i-101")).toBe("0");

    // Step B: Tab B adds a comment on i-101 (0 -> 1) -> Tab A's count updates live "0" -> "1"
    const insertTx = tabB.client.db.comments.insert({
      id: "c-live-101",
      issueId: "i-101",
      author: "Grace",
      body: "First comment on i-101 over SSE",
    });
    await insertTx.settled;
    await waitFor(() => countOf("i-101") === "1", "tabA i-101 count 0 -> 1");
    expect(countOf("i-101")).toBe("1");
    expect(countOf("i-102")).toBe("2");

    // Step C: Tab B opens i-101 and deletes that comment via the UI delete button (1 -> 0)
    //         -> Tab A's count decrements live "1" -> "0"
    tabB.router.navigate("issueDetail", { projectId: "p-core", issueId: "i-101" });
    flush();
    await waitFor(
      () => tabB.rootEl.querySelector('[data-comment-id="c-live-101"]') !== null,
      "tabB renders c-live-101 on i-101",
    );
    const delBtn = tabB.rootEl.querySelector(
      '[data-comment-id="c-live-101"] button[aria-label="Delete comment"]',
    ) as HTMLButtonElement;
    expect(delBtn).toBeTruthy();
    delBtn.click();
    flush();
    await waitFor(() => countOf("i-101") === "0", "tabA i-101 count 1 -> 0");
    expect(countOf("i-101")).toBe("0");
    expect(countOf("i-102")).toBe("2");
    expect(runtime.repo.loadAll().comments.some((c) => c.id === "c-live-101")).toBe(false);
    expect(tabB.rootEl.querySelector('[data-comment-id="c-live-101"]')).toBeNull();
  });

  it("4. Cold `/projects/p-core/settings` route isolation: renders Core Runtime with zero active cuts for projectIssues or issueCommentCounts", async () => {
    const { baseUrl, runtime } = await startLiveHttpRuntime();
    const app = mountLiveClient(baseUrl, "/projects/p-core/settings", "cold-settings");

    await waitFor(
      () =>
        (app.rootEl.querySelector("[data-settings-name]") as HTMLInputElement | null)?.value ===
        "Core Runtime",
    );

    const nameInput = app.rootEl.querySelector("[data-settings-name]") as HTMLInputElement;
    expect(nameInput).toBeTruthy();
    expect(nameInput.value).toBe("Core Runtime");

    // Inspect active server cuts: ZERO cuts for projectIssues, issueCommentCounts, issueDetail, or projectStats
    const snapshot = runtime.server.inspect();
    const activeViews = snapshot.activeCuts.map((c) => c.view);
    expect(activeViews).not.toContain("projectIssues");
    expect(activeViews).not.toContain("issueCommentCounts");
    expect(activeViews).not.toContain("issueDetail");
    expect(activeViews).not.toContain("projectStats");
    expect(new Set(activeViews)).toEqual(new Set(["allProjects", "activeProject"]));
    expect(runtime.server.stats().activeCuts).toBe(activeViews.length);
    // Server shares arrangements across duplicate cuts (e.g. ProjectLayout + SettingsPage both mounting activeProject)
    expect(runtime.server.stats().sharedArrangements).toBe(2);

    // Also verify HTTP SSR JSON snapshot for `/projects/p-core/settings` excludes issues & comments
    const ssrRes = await fetch(`${baseUrl}/api/uivm/ssr?path=/projects/p-core/settings`);
    expect(ssrRes.status).toBe(200);
    const ssrJson = (await ssrRes.json()) as { tables: Record<string, unknown> };
    expect(Array.isArray(ssrJson.tables.projects)).toBe(true);
    expect(ssrJson.tables.issues).toBeUndefined();
    expect(ssrJson.tables.comments).toBeUndefined();
    expect(ssrJson.tables["__agg:issueCommentCounts"]).toBeUndefined();

    // Teardown verifies zero leaked keyed lists
    app.dispose();
    expect(activeKeyedListCount()).toBe(0);
  });

  it("5. Progressive native POST `/api/uivm/form/issue` edge cases: validation, defaults, 303 redirect, and JSON negotiation", async () => {
    const { baseUrl, runtime } = await startLiveHttpRuntime();
    const initialCount = runtime.repo.counts().issues;
    expect(initialCount).toBe(6);

    // 5a. Whitespace-padded 2-char title ("  ab  ") with Accept: application/json -> 400 & NOT created in SQLite
    {
      const fd = new FormData();
      fd.set("projectId", "p-core");
      fd.set("title", "  ab  ");
      fd.set("priority", "high");
      const res = await fetch(`${baseUrl}/api/uivm/form/issue`, {
        method: "POST",
        headers: { accept: "application/json" },
        body: fd,
        redirect: "manual",
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as {
        ok: boolean;
        error: { _tag: string; message: string; issues?: Array<{ path?: string; message: string }> };
      };
      expect(body.ok).toBe(false);
      expect(body.error._tag).toBe("IvmValidationError");
      expect(body.error.message).toContain("at least 3");
      expect(runtime.repo.counts().issues).toBe(initialCount);
    }

    // 5b. Invalid priority ("super-urgent") with Accept: application/json -> 400 & NOT created in SQLite
    {
      const fd = new FormData();
      fd.set("projectId", "p-core");
      fd.set("title", "Valid issue title");
      fd.set("priority", "super-urgent");
      const res = await fetch(`${baseUrl}/api/uivm/form/issue`, {
        method: "POST",
        headers: { accept: "application/json" },
        body: fd,
        redirect: "manual",
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as {
        ok: boolean;
        error: { _tag: string; message: string };
      };
      expect(body.ok).toBe(false);
      expect(body.error._tag).toBe("IvmValidationError");
      expect(body.error.message).toContain("Invalid issue priority");
      expect(runtime.repo.counts().issues).toBe(initialCount);
    }

    // 5c. Native HTML form POST (no Accept: application/json) with invalid inputs also MUST NOT persist
    {
      const badTitleFd = new FormData();
      badTitleFd.set("projectId", "p-core");
      badTitleFd.set("title", "  ab  ");
      const res1 = await fetch(`${baseUrl}/api/uivm/form/issue`, {
        method: "POST",
        body: badTitleFd,
        redirect: "manual",
      });
      // Pulse runtime configures onError -> 303 PRG redirect for non-JSON browser forms
      expect([303, 400]).toContain(res1.status);
      expect(runtime.repo.counts().issues).toBe(initialCount);

      const badPrioFd = new FormData();
      badPrioFd.set("projectId", "p-core");
      badPrioFd.set("title", "Valid title bad priority");
      badPrioFd.set("priority", "super-urgent");
      const res2 = await fetch(`${baseUrl}/api/uivm/form/issue`, {
        method: "POST",
        body: badPrioFd,
        redirect: "manual",
      });
      expect([303, 400]).toContain(res2.status);
      expect(runtime.repo.counts().issues).toBe(initialCount);
    }

    // 5d. Valid title with omitted `priority` -> defaults to "medium", returns 303 redirect to /projects/p-core/issues, persisted in SQLite!
    {
      const fd = new FormData();
      fd.set("projectId", "p-core");
      fd.set("title", "  Omitted priority defaults cleanly  ");
      const res = await fetch(`${baseUrl}/api/uivm/form/issue`, {
        method: "POST",
        body: fd,
        redirect: "manual",
      });
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe("/projects/p-core/issues");

      const created = runtime.repo
        .loadAll()
        .issues.find((i) => i.title === "Omitted priority defaults cleanly");
      expect(created).toBeTruthy();
      expect(created!.priority).toBe("medium");
      expect(created!.status).toBe("backlog");
      expect(created!.projectId).toBe("p-core");
      expect(runtime.repo.counts().issues).toBe(initialCount + 1);
    }

    // 5e. Accept: application/json header on valid POST -> returns 200 JSON instead of 303 redirect & persists in SQLite!
    {
      const fd = new FormData();
      fd.set("projectId", "p-core");
      fd.set("title", "  JSON negotiated issue  ");
      // Empty priority string also falls back to default "medium" via emptyAsUndefined
      fd.set("priority", "   ");
      const res = await fetch(`${baseUrl}/api/uivm/form/issue`, {
        method: "POST",
        headers: { accept: "application/json" },
        body: fd,
        redirect: "manual",
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/json");
      const json = (await res.json()) as {
        ok: boolean;
        value: { id: string; title: string; priority: string; projectId: string };
      };
      expect(json.ok).toBe(true);
      expect(json.value.title).toBe("JSON negotiated issue");
      expect(json.value.priority).toBe("medium");
      expect(json.value.projectId).toBe("p-core");

      const persisted = runtime.repo.loadAll().issues.find((i) => i.id === json.value.id);
      expect(persisted).toBeTruthy();
      expect(persisted!.title).toBe("JSON negotiated issue");
      expect(persisted!.priority).toBe("medium");
      expect(runtime.repo.counts().issues).toBe(initialCount + 2);
    }
  });
});
