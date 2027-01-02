import { expect, it, vi } from "vitest";
import { createInMemoryTransport } from "@doeixd/uivm/client";
import { createBundleClient, delayTransport, offline, pipeTransport } from "@doeixd/uivm/pipeline";
import { createServer } from "@doeixd/uivm/server";
import { SEED_COMMENTS, SEED_ISSUES, SEED_PROJECTS } from "../src/db/solid-seed.js";
import { issueBodyNavigation } from "../src/shared/issue-navigation.js";
import { issueBundle } from "../src/shared/issue-bundle.js";
import { createPulseLatency } from "../src/shared/latency.js";
import { pulseDb } from "../src/shared/tables.js";
import { activeProjectView, issueBodyView, issueDetailView, projectIssueIndexView, projectIssuesView } from "../src/shared/views.js";

it.each(SEED_PROJECTS.map(project => project.id))(
  "warms the full %s sibling order and first ten threads from the shipped fixture", async projectId => {
    const views = [activeProjectView, projectIssuesView, issueDetailView, issueBodyView, projectIssueIndexView];
    const memory = createInMemoryTransport();
    const server = createServer({
      views, tables: pulseDb, bundles: [issueBundle], transport: memory.server,
      initialData: { projects: SEED_PROJECTS, issues: SEED_ISSUES, comments: SEED_COMMENTS },
    });
    vi.useFakeTimers();
    const latency = createPulseLatency({ defaultDelayMs: 2000 });
    const sent = vi.spyOn(memory.client, "send");
    const parts: string[] = [];
    const binder = createBundleClient(issueBundle, { onPart: e => parts.push(e.part + "/" + e.state) });
    const transport = binder.wrap(pipeTransport(memory.client, delayTransport(latency), offline({})));
    const client = pulseDb.createClient({ views, transport, persist: false });
    binder.bind(client);
    try {
      client.mount(activeProjectView, { params: { projectId } });
      await vi.advanceTimersByTimeAsync(2050);
      expect(parts.sort()).toEqual(["detail/adopted", "index/adopted", "overflowPreview/unneeded", "page/adopted"]);
      const order = SEED_ISSUES.filter(row => row.projectId === projectId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
        .map(row => row.id);
      const list = client.mount(projectIssuesView, { params: { projectId } });
      const index = client.mount(projectIssueIndexView, { params: { projectId } });
      expect(list.values().map(row => row.id)).toEqual(order.slice(0, 25));
      expect(index.values().map(row => row.id)).toEqual(order);
      expect(binder.inspect(projectId, order).ready).toEqual(order.slice(0, 10));
      expect(sent.mock.calls.filter(([msg]) => msg.type === "subscribe")).toHaveLength(1);
    } finally {
      client.dispose();
      transport.close();
      latency.close();
      server.close();
      vi.useRealTimers();
    }
  },
);

it.each([[false, false], [true, false], [false, true], [true, true]])(
  "delivers details in one 2 s wave without SSR (oversized: %s, via project: %s)", async (oversized, viaProject) => {
  const projectId = "p-core";
  const issues = SEED_ISSUES.slice(0, 32).map((issue, index) => ({
    ...issue, projectId: index === 31 ? "p-ssr" : projectId,
    id: String(99 - index), createdAt: "2026-12-01T00:00:00Z",
  }));
  const comments = SEED_COMMENTS.slice(0, 2).map((comment, i) => ({
    ...comment, issueId: i ? "79" : "78",
  }));
  if (oversized) comments.push({
    ...comments[0]!, id: "large", issueId: "69", body: "雪".repeat(50_000),
  });
  const views = [activeProjectView, projectIssuesView, issueDetailView, issueBodyView, projectIssueIndexView];
  const memory = createInMemoryTransport();
  const server = createServer({
    views, tables: pulseDb, bundles: [issueBundle],
    initialData: { issues, comments, projects: SEED_PROJECTS }, transport: memory.server,
  });
  vi.useFakeTimers();
  const latency = createPulseLatency({ defaultDelayMs: 2000 });
  const sent = vi.spyOn(memory.client, "send");
  const binder = createBundleClient(issueBundle);
  const transport = binder.wrap(pipeTransport(memory.client, delayTransport(latency), offline({})));
  const client = pulseDb.createClient({ views, transport, persist: false });
  binder.bind(client);
  try {
    const mountList = () => client.mount(projectIssuesView, { params: { projectId } });
    const direct = viaProject ? undefined : mountList();
    const root = direct ?? client.mount(activeProjectView, { params: { projectId } });
    expect(binder.pendingPage(projectIssuesView.name, projectId)).toBe(viaProject);
    expect(binder.pendingPage(projectIssueIndexView.name, projectId)).toBe(true);
    await vi.advanceTimersByTimeAsync(1999);
    expect(root.loading()).toBe(true);
    expect(server.stats().activeCuts).toBe(0);
    await vi.advanceTimersByTimeAsync(51);
    expect(binder.pendingPage(projectIssuesView.name, projectId)).toBe(false);
    const list = direct ?? mountList();
    expect(list.values().map(i => i.id)).toEqual(Array.from({ length: 25 }, (_, i) => String(69 + i)));
    for (const issue of issues) {
      const evidence = client.coverage(issueDetailView, { projectId, issueId: issue.id });
      expect(evidence.editable).toBe(issue.projectId === projectId && Number(issue.id) <= 78 &&
        !(oversized && issue.id === "69"));
    }
    expect(binder.pendingPage(projectIssueIndexView.name, projectId)).toBe(false);
    const index = client.mount(projectIssueIndexView, { params: { projectId } });
    expect(index.loading()).toBe(false);
    expect(index.values().map(row => row.id)).toEqual(Array.from({ length: 31 }, (_, i) => String(69 + i)));
    expect(server.stats().activeCuts).toBe((viaProject ? 4 : 3) + (oversized ? 1 : 0));
    const order = list.values().map(row => row.id);
    expect(binder.inspect(projectId, order)).toEqual({
      ready: order.slice(oversized ? 1 : 0, 10), missing: oversized ? ["69"] : [], empty: [],
    });
    const reads = () => sent.mock.calls.filter(([msg]) => msg.type === "subscribe");
    expect(reads()).toHaveLength(1);
    const params = { projectId, issueId: "78" };
    const exact = client.mount(issueDetailView, { params });
    expect(exact.first()?.comments.keys()).toEqual([comments[0]!.id]);
    expect(exact.first()?.description).toEqual(issues[21]!.description);
    await vi.advanceTimersByTimeAsync(2050);
    expect(client.coverage(issueDetailView, params).source).toBe("exact");
    expect(exact.first()?.comments.keys()).toEqual([comments[0]!.id]);
    expect(reads()).toHaveLength(2);
    if (oversized) {
      const skipped = client.mount(issueDetailView, { params: { projectId, issueId: "69" } });
      expect(skipped.loading()).toBe(true);
      expect(skipped.first()).toBeUndefined();
      const body = client.resolveDetail(issueBodyNavigation, {
        target: skipped, params: () => ({ projectId, issueId: "69" }),
      });
      expect(body.preview()).toMatchObject({ id: "69", projectId, description: issues[30]!.description });
      expect(body.preview()).not.toHaveProperty("comments");
      expect(body.coverage().state).toBe("preview");
      expect(client.coverage(issueDetailView, { projectId, issueId: "69" }).editable).toBe(false);
      await vi.advanceTimersByTimeAsync(2050);
      expect(body.coverage().state).toBe("ready");
      body.dispose();
      expect(skipped.first()?.comments.keys()).toEqual(["large"]);
      expect(skipped.first()?.comments.values?.()[0]?.body).toEqual(comments[2]!.body);
      expect(binder.inspect(projectId, order).missing).toEqual([]);
      expect(reads()).toHaveLength(3);
    }
  } finally {
    client.dispose();
    transport.close();
    latency.close();
    server.close();
    vi.useRealTimers();
  }
});
