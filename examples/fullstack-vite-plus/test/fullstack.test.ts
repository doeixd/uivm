import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMemoryUrlAdapter,
  createOfflineTransport,
  createSseTransport,
  hydrateClient,
  type EventSourceLike,
} from "@doeixd/uivm/client";
import { activeKeyedListCount, flush, mount } from "@doeixd/uivm/dom";
import { createPulseRuntime, type PulseServerRuntime } from "../src/server/runtime.js";
import { pulseRouterDef } from "../src/shared/routes.js";
import { pulseDb } from "../src/shared/tables.js";
import { createPulseApp } from "../src/client/App.js";
import {
  createPulseRouter,
  pulseClientRouterDef,
  type AppControls,
} from "../src/client/router.js";

function createSseBridge(runtime: PulseServerRuntime) {
  class InProcessEventSource implements EventSourceLike {
    readonly listeners = new Map<string, Set<(e: any) => void>>();
    readonly abort = new AbortController();
    readyState = 0;

    constructor(public readonly url: string) {
      void this.pump();
    }

    private async pump() {
      const res = await runtime.handler.handle(
        new Request(`http://localhost${this.url}`, { signal: this.abort.signal }),
      );
      this.readyState = 1;
      this.emit("open", {});
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const parts = buf.split("\n\n");
          buf = parts.pop() ?? "";
          for (const part of parts) {
            let id: string | undefined;
            const dataLines: string[] = [];
            for (const line of part.split("\n")) {
              if (line.startsWith("id: ")) id = line.slice(4);
              else if (line.startsWith("data: ")) dataLines.push(line.slice(6));
            }
            if (dataLines.length > 0) {
              this.emit("message", { data: dataLines.join("\n"), lastEventId: id });
            }
          }
        }
      } catch {
        /* aborted */
      }
    }

    emit(type: string, event: any) {
      for (const l of [...(this.listeners.get(type) ?? [])]) l(event);
    }
    addEventListener(type: string, l: (e: any) => void) {
      let set = this.listeners.get(type);
      if (!set) this.listeners.set(type, (set = new Set()));
      set.add(l);
    }
    removeEventListener(type: string, l: (e: any) => void) {
      this.listeners.get(type)?.delete(l);
    }
    close() {
      this.readyState = 2;
      this.abort.abort();
    }
  }

  return createSseTransport({
    url: "/api/uivm/events",
    controlUrl: "/api/uivm/control",
    eventSourceCtor: InProcessEventSource,
    fetch: (input, init) =>
      Promise.resolve(
        runtime.handler.handle(new Request(`http://localhost${String(input)}`, init)),
      ),
  });
}

const wait = (ms = 60) => new Promise((r) => setTimeout(r, ms));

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

describe("Pulse full-stack Vite+ + Drizzle + SQLite + Solid 2.0 template", () => {
  it("runs nested pages, SSR hydration, atomic tx.batch, RBAC rollback, offline replay, and persists across SQLite restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pulse-uivm-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "pulse.db");

    const runtime1 = createPulseRuntime({ dbPath });
    const sse = createSseBridge(runtime1);
    const offline = createOfflineTransport(sse);

    const client = pulseDb.createClient({
      transport: offline,
      views: pulseClientRouterDef.views,
      persist: false,
    });

    // 1. Hydrate synchronously from confirmed SSR snapshot for `/`
    const ssrSnap = pulseRouterDef.dehydrate(runtime1.server, "/");
    hydrateClient(client, ssrSnap);

    const urlAdapter = createMemoryUrlAdapter("/");
    const router = createPulseRouter(client, undefined, urlAdapter);

    const controls: AppControls = {
      setOnline: (online) => offline.setOnline(online),
      async setRole(role) {
        runtime1.setRole(role);
        client.db.runtime.set({ role });
      },
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, () => createPulseApp(client, router, controls));
    await wait(80);

    // 2. Overview page renders all 3 seeded projects & live aggregate count (361 real SolidJS issues)
    expect(container.querySelectorAll("[data-project-card]").length).toBe(3);
    expect(container.querySelector("[data-total-issues]")!.textContent).toBe("361");

    // 3. Navigate into nested Project Issues page (/projects/p-core/issues) -> paginated 25-row initial window!
    (container.querySelector('[data-project-card="p-core"]') as HTMLElement).click();
    flush();
    await wait(80);
    expect(container.querySelectorAll("[data-issue-row]").length).toBe(25);
    expect(
      container.querySelector('[data-issue-row="solid-5798"] [data-comment-count]')?.textContent,
    ).toBe("2");
    expect(
      container.querySelector('[data-issue-row="solid-5796"] [data-comment-count]')?.textContent,
    ).toBe("0");

    // 3b. Pagination: "Load 25 more" expands live cut window 25 -> 50 without remounting existing rows!
    const existingTopRow = container.querySelector('[data-issue-row="solid-5798"]');
    const loadMoreBtn = container.querySelector("[data-load-more]") as HTMLButtonElement;
    expect(loadMoreBtn).toBeTruthy();
    loadMoreBtn.click();
    flush();
    await wait(80);
    expect(container.querySelectorAll("[data-issue-row]").length).toBe(50);
    expect(container.querySelector('[data-issue-row="solid-5798"]')).toBe(existingTopRow);

    // 4a. Validation UI: too-short title triggers structured inline error & does NOT create a row
    const input = container.querySelector("[data-new-issue-input]") as HTMLInputElement;
    input.value = "ab";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    (container.querySelector("[data-create-issue]") as HTMLButtonElement).click();
    flush();
    expect(container.querySelector("[data-validation-error]")?.textContent).toContain("at least 3");
    expect(runtime1.repo.counts().issues).toBe(361);

    // 4b. Instant submit via "Add Issue" button (even without awaiting flush after input, and while a filter is active!)
    client.db.filters.set({ status: "done" });
    input.value = "Instant Add Issue test";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    (container.querySelector("[data-create-issue]") as HTMLButtonElement).click();
    await wait(90);
    expect(container.querySelector("[data-validation-error]")).toBeNull();
    expect(container.querySelectorAll("[data-issue-row]:not(.hidden)").length).toBe(50);
    expect(client.db.filters.get().status).toBe("all");
    expect(runtime1.repo.counts()).toEqual({ projects: 3, issues: 362, comments: 13 });

    // 4c. Keyboard / Vim navigation, URL query-param sync, & Theme toggle
    client.db.filters.set({ status: "backlog", search: "field guess" });
    expect(urlAdapter.getUrl()).toBe("/projects/p-core/issues?status=backlog&q=field+guess");
    expect(container.querySelectorAll("[data-issue-row]:not(.hidden)").length).toBe(1);
    client.db.filters.set({ status: "all", search: "" });
    expect(urlAdapter.getUrl()).toBe("/projects/p-core/issues");

    expect(document.documentElement.dataset.theme).toBe("dark");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "t", bubbles: true }));
    expect(document.documentElement.dataset.theme).toBe("light");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "t", bubbles: true }));
    expect(document.documentElement.dataset.theme).toBe("dark");

    // Open & close shortcuts modal via `?` + `Escape`
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "?", shiftKey: true, bubbles: true }));
    expect(document.body.querySelector("[data-shortcuts-modal]")).toBeTruthy();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(document.body.querySelector("[data-shortcuts-modal]")).toBeNull();

    // Open & close command palette via `mod+k` + `Escape`
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
    expect(document.body.querySelector("[data-command-palette]")).toBeTruthy();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(document.body.querySelector("[data-command-palette]")).toBeNull();

    // Vim `j` moves cursor to first issue row
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
    expect(container.querySelector('[data-kb-focused="true"]')).toBeTruthy();

    // 4d. Atomic tx.batch: create issue + welcome comment under 1 LSN
    input.value = "Ship full-stack Vite+ template";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    (container.querySelector("[data-create-batch]") as HTMLButtonElement).click();
    flush();
    await wait(90);
    expect(container.querySelectorAll("[data-issue-row]").length).toBe(50);
    expect(runtime1.repo.counts()).toEqual({ projects: 3, issues: 363, comments: 14 });

    // 5. Navigate into nested Issue Detail page (/projects/p-core/issues/solid-5798) by clicking anywhere on the row!
    const layoutElBefore = container.querySelector('[data-project-layout="p-core"]');
    expect(layoutElBefore).toBeTruthy();
    const issueLink = container.querySelector('[data-open-issue="solid-5798"]') as HTMLAnchorElement;
    expect(issueLink.getAttribute("href")).toBe("/projects/p-core/issues/solid-5798");
    const issueRow5798 = container.querySelector('[data-issue-row="solid-5798"] .issue-key') as HTMLElement;
    issueRow5798.click();
    flush();
    await wait(90);
    // Persistent nested ProjectLayout stayed mounted (identical DOM node!)
    expect(container.querySelector('[data-project-layout="p-core"]')).toBe(layoutElBefore);
    const titleInput = container.querySelector("[data-detail-title]") as HTMLInputElement;
    expect(titleInput.value).toContain("field guess");
    expect(container.querySelectorAll("[data-comment-id]").length).toBe(2);

    const commentInput = container.querySelector("[data-comment-input]") as HTMLInputElement;
    commentInput.value = "Persisted straight into SQLite!";
    commentInput.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    (container.querySelector("[data-add-comment]") as HTMLButtonElement).click();
    flush();
    await wait(90);
    expect(container.querySelectorAll("[data-comment-id]").length).toBe(3);
    expect(runtime1.repo.counts().comments).toBe(15);

    // 5a. Stepping next/previous issue with `j`/`k` (including held key `repeat: true`!) across ALL project issues on IssueDetailPage
    expect(container.querySelector("[data-issue-stepper]")?.textContent).toContain("3 / 301");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
    flush();
    await wait(95);
    expect(urlAdapter.getUrl()).toBe("/projects/p-core/issues/solid-5796");
    expect(container.querySelector("[data-issue-stepper]")?.textContent).toContain("4 / 301");
    // Holding `k` down (`repeat: true`) steps smoothly back to solid-5798!
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", repeat: true, bubbles: true }));
    flush();
    await wait(95);
    expect(urlAdapter.getUrl()).toBe("/projects/p-core/issues/solid-5798");
    expect(container.querySelector('[data-project-layout="p-core"]')).toBe(layoutElBefore);

    // 5b. Browser Back from IssueDetail -> Issues swaps cleanly while preserving persistent ProjectLayout!
    const subsBeforeBack = runtime1.server.stats().subscribeCount;
    // Step back across the 2 j/k history entries + initial detail entry to return to `/projects/p-core/issues`
    router.back();
    router.back();
    router.back();
    flush();
    await wait(60);
    expect(urlAdapter.getUrl()).toBe("/projects/p-core/issues");
    expect(container.querySelector('[data-project-layout="p-core"]')).toBe(layoutElBefore);
    // `projectStatsView` is adopted from BFCache (0 extra subs); only the 2 views still held by outgoing
    // `IssueDetailPage` during atomic `holdMs: 150` staging open fresh cuts (zero redundant preloads!).
    expect(runtime1.server.stats().subscribeCount).toBeLessThanOrEqual(subsBeforeBack + 2);
    // Returning via Back restores the expanded 50-row visible window instead of collapsing back to 25!
    expect(container.querySelectorAll("[data-issue-row]").length).toBe(50);
    expect(
      container.querySelector('[data-issue-row="solid-5798"] [data-comment-count]')?.textContent,
    ).toBe("3");

    // 5c. Navigating Issues -> Settings -> Browser Back adopts all 3 parked issues cuts from BFCache
    // and preserves the expanded 50-row visible window!
    // (Only `activeProjectView`, still held by outgoing SettingsPage during atomic staging, opens 1 cut.)
    (container.querySelector("[data-nav-settings]") as HTMLElement).click();
    flush();
    await wait(80);
    const subsBeforeSettingsBack = runtime1.server.stats().subscribeCount;
    router.back();
    flush();
    await wait(60);
    expect(urlAdapter.getUrl()).toBe("/projects/p-core/issues");
    expect(runtime1.server.stats().subscribeCount).toBeLessThanOrEqual(subsBeforeSettingsBack + 1);
    expect(container.querySelectorAll("[data-issue-row]").length).toBe(50);

    // 6. Navigate to nested Project Settings page -> test offline mode & RBAC role toggle
    (container.querySelector("[data-nav-settings]") as HTMLElement).click();
    flush();
    await wait(80);
    const settingsName = container.querySelector("[data-settings-name]") as HTMLInputElement;
    expect(settingsName.value).toBe("SolidJS Core & Signals");

    // Go offline -> edit project name -> buffered in offline queue -> reconnect & replay!
    (container.querySelector("[data-toggle-offline]") as HTMLButtonElement).click();
    expect(client.status().online).toBe(false);
    settingsName.value = "SolidJS Core & Signals v2";
    settingsName.dispatchEvent(new Event("change", { bubbles: true }));
    flush();
    await wait(40);
    expect(offline.queuedCount()).toBe(1);
    expect(client.status().queuedMutations).toBe(1);

    (container.querySelector("[data-toggle-offline]") as HTMLButtonElement).click();
    await wait(100);
    expect(offline.queuedCount()).toBe(0);
    expect(client.status().queuedMutations).toBe(0);

    // Switch role to member -> attempt delete on Issues page -> denied with RBAC error!
    await controls.setRole("member");
    router.navigate("issues", { projectId: "p-core" });
    flush();
    await wait(80);
    (container.querySelector('[data-delete-issue="solid-5798"]') as HTMLButtonElement).click();
    flush();
    await wait(90);
    expect(container.textContent).toContain("RBAC Denied");
    expect(runtime1.repo.counts().issues).toBe(363); // Not deleted!

    // Clean teardown -> zero leaks!
    handle.unmount();
    router.dispose();
    client.dispose();
    await wait(40);
    offline.close();
    sse.close();
    await wait(20);
    expect(activeKeyedListCount()).toBe(0);
    expect(runtime1.server.stats().activeCuts).toBe(0);
    runtime1.close();

    // 7. Restart server from the SAME SQLite file -> verify ALL mutations survived!
    const runtime2 = createPulseRuntime({ dbPath });
    const reloaded = runtime2.repo.loadAll();
    expect(reloaded.projects.find((p) => p.id === "p-core")?.name).toBe("SolidJS Core & Signals v2");
    expect(reloaded.issues.some((i) => i.title === "Ship full-stack Vite+ template")).toBe(true);
    expect(reloaded.comments.some((c) => c.body === "Persisted straight into SQLite!")).toBe(true);

    // 8. List-only SSR dehydration sends ONLY the bounded 25-row page 1 and excludes full comment bodies!
    //    and Settings route omits unused `projectIssuesView`!
    const listSnap = pulseRouterDef.dehydrate(runtime2.server, "/projects/p-core/issues");
    expect(listSnap.tables.projects?.length).toBe(3);
    expect(listSnap.tables.issues?.length).toBe(25);
    expect(listSnap.tables["__agg:issueCommentCounts"]?.length).toBeGreaterThanOrEqual(2);
    expect(listSnap.tables.comments).toBeUndefined();
    const listSnapJson = JSON.stringify(listSnap);
    expect(listSnapJson).not.toContain("Persisted straight into SQLite!");
    expect(listSnapJson).not.toContain("Reproduced on main — matches the D-34");

    const settingsSnap = pulseRouterDef.dehydrate(runtime2.server, "/projects/p-core/settings");
    expect(settingsSnap.tables.projects?.length).toBe(3);
    expect(settingsSnap.tables.issues).toBeUndefined();
    expect(settingsSnap.tables.comments).toBeUndefined();

    // 9. True HTML SSR + Progressive Enhancement (no-JS form POST + 303 redirect!)
    const ssrRes = await runtime2.ssr.render(runtime2.server, "/projects/p-core/issues", {
      extra: { role: runtime2.getRole() },
    });
    expect(ssrRes.kind).toBe("ok");
    if (ssrRes.kind !== "ok") throw new Error("Expected ok SSR result");
    expect(ssrRes.html).toContain("SolidJS Core &amp; Signals v2");
    expect(ssrRes.html).toContain('action="/api/uivm/form/issue"');
    expect(ssrRes.html).toContain('href="/projects/p-core/issues/solid-5798"');
    expect(ssrRes.html).toContain("Ship full-stack Vite+ template");

    const fd = new FormData();
    fd.set("projectId", "p-core");
    fd.set("title", "Created with JavaScript disabled");
    fd.set("priority", "high");
    const postRes = await runtime2.handler.handle(
      new Request("http://localhost/api/uivm/form/issue", { method: "POST", body: fd }),
    );
    expect(postRes.status).toBe(303);
    expect(postRes.headers.get("location")).toBe("/projects/p-core/issues");
    const ssrAfterPost = await runtime2.ssr.render(runtime2.server, "/projects/p-core/issues", {
      extra: { role: runtime2.getRole() },
    });
    expect(ssrAfterPost.kind).toBe("ok");
    if (ssrAfterPost.kind === "ok") {
      expect(ssrAfterPost.html).toContain("Created with JavaScript disabled");
    }

    runtime2.close();
  });
});
