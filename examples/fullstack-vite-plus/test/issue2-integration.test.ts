import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createEffect, createRoot, flush } from "solid-js";
import { afterEach, describe, expect, it } from "vitest";
import { createInMemoryTransport } from "@doeixd/uivm/client";
import { analyzeApplication, explainView, profileTrace, runUivmCli } from "@doeixd/uivm/compiler";
import { createTraceRecorder, inspectDomNode } from "@doeixd/uivm/devtools";
import {
  createDevtoolsRecorder,
  h,
  mount,
  trackFieldReads,
  withDevtools,
} from "@doeixd/uivm/dom";
import { UivmProvider, useView } from "@doeixd/uivm/solid";
import { createDevRuntimeManager } from "@doeixd/uivm/vite";
import { switchRoleAction } from "../src/shared/actions.js";
import { createPulseRuntime } from "../src/server/runtime.js";
import { issues, pulseDb } from "../src/shared/tables.js";
import { filteredIssuesView, issueCommentCountsView, projectIssuesView } from "../src/shared/views.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe("Issue #2 integration: Pulse compiler analysis + parallel @doeixd/uivm/solid consumer", () => {
  it("analyzes Pulse src/uivm.app.ts statically without booting SQLite and runs CLI inspect/explain", async () => {
    const appEntry = resolve(process.cwd(), "src/uivm.app.ts");
    const graph = analyzeApplication({ entry: appEntry });

    expect(graph.nodes.some((n) => n.kind === "view" && n.name === "projectIssues")).toBe(true);
    expect(graph.nodes.some((n) => n.kind === "derivedView" && n.name === "filteredIssues")).toBe(true);
    expect(graph.nodes.some((n) => n.kind === "view" && n.name === "issueCommentCounts")).toBe(true);

    const explained = explainView(graph, "filteredIssues");
    expect(explained).toBeDefined();
    expect(explained!.stages.length).toBeGreaterThan(0);

    const cliRes = await runUivmCli(["inspect", "--entry", appEntry, "--json"]);
    expect(cliRes.exitCode).toBe(0);
    const parsed = JSON.parse(cliRes.stdout);
    expect(parsed.version).toBe(1);
    expect(parsed.nodes.length).toBeGreaterThan(10);
  });

  it("drives the exact same Pulse SQLite server & views via router-free @doeixd/uivm/solid (UivmProvider + useView)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pulse-solid-"));
    tempDirs.push(dir);
    const runtime = createPulseRuntime({ dbPath: join(dir, "pulse.db") });

    const mem = createInMemoryTransport();
    const detach = runtime.server.attachTransport(mem.server);
    const client = pulseDb.createClient({
      transport: mem.client,
      views: [projectIssuesView, issueCommentCountsView],
      persist: false,
    });

    let disposeRoot!: () => void;
    let handle!: ReturnType<typeof useView<any>>;

    createRoot((dispose) => {
      disposeRoot = dispose;
      const out = UivmProvider({
        client,
        children: () => {
          handle = useView(filteredIssuesView, { parkMs: 0 });
          return null;
        },
      });
      createEffect(
        () => {
          if (typeof out === "function") (out as () => unknown)();
        },
        () => {},
      );
    });
    flush();

    await mem.idle();
    await new Promise((r) => setTimeout(r, 60));
    flush();

    // Same live Pulse data & commentCount aggregate through @doeixd/uivm/solid incremental keyed cells!
    expect(handle.error()).toBeUndefined();
    expect(handle.ready()).toBe(true);
    expect(handle.successKeys().length).toBe(25);
    expect(handle.successKeys()).toContain("solid-5798");
    const row5798 = handle.row("solid-5798");
    expect(row5798.value()?.commentCount).toBe(2);

    // Filter locally via client.db.filters -> incremental view updates live!
    client.db.filters.set({ search: "field guess" });
    flush();
    expect(handle.successKeys()).toEqual(["solid-5798"]);

    disposeRoot();
    client.dispose();
    detach();
    runtime.close();
  });

  it("runs full trace record -> redaction -> export -> profileTrace() pipeline against live Pulse client + SQLite server mutations", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pulse-trace-"));
    tempDirs.push(dir);
    const runtime = createPulseRuntime({ dbPath: join(dir, "pulse.db") });

    const mem = createInMemoryTransport();
    const detach = runtime.server.attachTransport(mem.server);
    const client = pulseDb.createClient({
      transport: mem.client,
      views: [projectIssuesView, issueCommentCountsView],
      persist: false,
    });

    const recorder = createTraceRecorder(client);
    recorder.startProfiling();

    const mounted = client.mount(filteredIssuesView);
    await mem.idle();

    // Perform a live SQLite-backed mutation + typed server action
    await client.tx.patch(issues, "solid-5798", { title: "Updated field guess title" }).when("settled");
    await client.action(switchRoleAction, { role: "member" });
    await mem.idle();

    // Inject a synthetic custom event carrying sensitive fields to verify redaction before export
    recorder.record({
      definitionId: "projectIssues",
      kind: "write",
      fields: ["title", "password", "apiKey"],
      meta: {
        authorization: "Bearer pulse-secret-token",
        password: "super-secret-password",
        safeNote: "Bearer inline-secret-123 ok",
      },
    });

    const summary = recorder.stopProfiling();
    expect(summary.active).toBe(false);
    expect(summary.totalEvents).toBeGreaterThanOrEqual(4);
    expect(summary.sends).toBeGreaterThanOrEqual(2);
    expect(summary.acks).toBeGreaterThanOrEqual(2);

    const exported = recorder.exportRedactedTrace();
    const serialized = JSON.stringify(exported);
    expect(serialized).not.toContain("pulse-secret-token");
    expect(serialized).not.toContain("super-secret-password");
    expect(serialized).not.toContain("inline-secret-123");
    expect(serialized).toContain("[REDACTED]");

    // Feed parsed export JSON straight into @doeixd/uivm/compiler profileTrace()
    const report = profileTrace(JSON.parse(serialized));
    expect(report.version).toBe(1);
    expect(report.totalEvents).toBe(exported.events.length);
    expect(report.byKind.send).toBeGreaterThanOrEqual(2);
    expect(report.byKind.ack).toBeGreaterThanOrEqual(2);
    expect(report.byKind.delta).toBeGreaterThanOrEqual(1);
    expect(report.definitions.projectIssues).toBeDefined();
    expect(report.definitions["demo.switchRole"]?.events).toBeGreaterThanOrEqual(2);

    // Verify SQLite actually persisted the mutation
    const stored = runtime.repo.loadAll().issues.find((i) => i.id === "solid-5798");
    expect(stored?.title).toBe("Updated field guess title");
    expect(runtime.getRole()).toBe("member");

    recorder.dispose();
    mounted.dispose();
    client.dispose();
    detach();
    runtime.close();
  });

  it("bridges withDevtools(h, recorder) + inspectDomNode on live Pulse rendered DOM nodes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pulse-dom-attr-"));
    tempDirs.push(dir);
    const runtime = createPulseRuntime({ dbPath: join(dir, "pulse.db") });

    const mem = createInMemoryTransport();
    const detach = runtime.server.attachTransport(mem.server);
    const client = pulseDb.createClient({
      transport: mem.client,
      views: [projectIssuesView, issueCommentCountsView],
      persist: false,
    });

    const stream = client.mount(filteredIssuesView);
    await mem.idle();

    const container = document.createElement("div");
    document.body.appendChild(container);

    const domRecorder = createDevtoolsRecorder();
    const hDev = withDevtools(h, domRecorder, {
      componentName: "PulseIssueList",
      definitionId: "filteredIssues",
      sourceSpan: { file: "src/client/surfaces/IssuesPage.ts", line: 42, column: 6 },
    });

    const domHandle = mount(container, () =>
      hDev.keyedList(stream, {
        tag: "ul",
        attrs: [hDev.Class("pulse-issues-list")],
        render: (entryAccessor, key) => {
          const tracked = trackFieldReads(() => {
            const entry = entryAccessor();
            return entry._tag === "Success" ? entry.value : undefined;
          });
          return hDev.li({ class: "pulse-issue-row", "data-key": key }, [
            hDev.span({ class: "pulse-issue-title" }, [
              hDev.text(() => tracked()?.title ?? ""),
            ]),
            hDev.span({ class: "pulse-comment-count" }, [
              hDev.text(() => String(tracked()?.commentCount ?? 0)),
            ]),
          ]);
        },
      }),
    );

    const row5798Title = container.querySelector('[data-key="solid-5798"] .pulse-issue-title') as HTMLElement;
    const row5798Count = container.querySelector('[data-key="solid-5798"] .pulse-comment-count') as HTMLElement;
    expect(row5798Title).not.toBeNull();
    expect(row5798Title.textContent).toContain("field guess");
    expect(row5798Count.textContent).toBe("2");

    // Inspect the nested Text node inside the live rendered title span
    const titleChain = inspectDomNode(row5798Title.firstChild);
    expect(titleChain).toBeDefined();
    expect(titleChain!.target).toBe("#text");
    expect(titleChain!.resolved.component).toBe("PulseIssueList");
    expect(titleChain!.resolved.view).toBe("filteredIssues");
    expect(titleChain!.resolved.key).toBe("solid-5798");
    expect(titleChain!.resolved.fields).toContain("title");
    expect(titleChain!.resolved.source).toEqual({
      file: "src/client/surfaces/IssuesPage.ts",
      line: 42,
      column: 6,
    });

    // Inspect the commentCount badge element too
    const countChain = inspectDomNode(row5798Count.firstChild);
    expect(countChain).toBeDefined();
    expect(countChain!.resolved.key).toBe("solid-5798");
    expect(countChain!.resolved.fields).toContain("commentCount");
    expect(countChain!.resolved.view).toBe("filteredIssues");

    domHandle.unmount();
    container.remove();
    stream.dispose();
    client.dispose();
    detach();
    runtime.close();
  });

  it("hot-reloads a real Pulse SQLite runtime via createDevRuntimeManager with an in-flight lease and closes SQLite cleanly on dispose", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pulse-hotreload-"));
    const dbPath = join(dir, "pulse.db");

    const disposedGens: number[] = [];
    let loadCount = 0;

    const manager = createDevRuntimeManager({
      entry: "/src/server/dev-entry.ts",
      drainTimeoutMs: 2_000,
      loadModule: async () => {
        const gen = ++loadCount;
        const rt = createPulseRuntime({ dbPath });
        return {
          default: {
            handler: rt.handler,
            ssr: rt.ssr,
            getExtra: () => ({ role: rt.getRole() }),
            dispose: () => {
              disposedGens.push(gen);
              rt.close();
            },
          },
        };
      },
    });

    const fakeViteServer = {
      middlewares: {
        use() {},
      },
      ssrLoadModule: async () => {
        throw new Error("should use custom loadModule");
      },
    };

    // 1. Acquire a lease on generation 1 and simulate an in-flight HTTP request
    const lease1 = await manager.acquireLease(fakeViteServer);
    expect(lease1.generation).toBe(1);
    expect(manager.activeLeases(1)).toBe(1);

    const roleResp1 = await lease1.entry.handler.handle(new Request("http://localhost/api/uivm/role"));
    expect(roleResp1.status).toBe(200);
    const roleData1 = (await roleResp1.json()) as { role: string; sqlite: { issues: number } };
    expect(roleData1.role).toBe("admin");
    expect(roleData1.sqlite.issues).toBe(361);

    // 2. Trigger hot reload while lease1 is STILL in-flight!
    const drainPromise = manager.invalidate("src/server/runtime.ts changed");
    expect(disposedGens).toEqual([]); // Must wait for in-flight lease1 to drain!

    // 3. New generation 2 loads immediately against the same SQLite DB while lease1 is draining
    const lease2 = await manager.acquireLease(fakeViteServer);
    expect(lease2.generation).toBe(2);
    const roleResp2 = await lease2.entry.handler.handle(
      new Request("http://localhost/api/uivm/role", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ role: "member" }),
      }),
    );
    expect(roleResp2.status).toBe(200);
    expect(((await roleResp2.json()) as { role: string }).role).toBe("member");

    // 4. Release in-flight lease1 -> gen 1 drains and disposes cleanly
    lease1.release();
    await drainPromise;
    expect(disposedGens).toEqual([1]);

    // 5. Release lease2 and close manager -> gen 2 disposes and releases ALL SQLite file handles
    lease2.release();
    await manager.close();
    expect(disposedGens).toEqual([1, 2]);
    expect(manager.closed).toBe(true);

    // 6. On Windows especially, deleting the SQLite directory proves zero leaked file locks!
    rmSync(dir, { recursive: true, force: true });
  });
});
