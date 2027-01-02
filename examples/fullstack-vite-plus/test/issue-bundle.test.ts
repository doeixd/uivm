import { expect, it, vi } from "vitest";
import { createInMemoryTransport } from "@doeixd/uivm/client";
import { createBundleClient, delayTransport, offline, pipeTransport } from "@doeixd/uivm/pipeline";
import { createServer } from "@doeixd/uivm/server";
import { SEED_COMMENTS, SEED_ISSUES } from "../src/db/solid-seed.js";
import { issueBundle } from "../src/shared/issue-bundle.js";
import { createPulseLatency } from "../src/shared/latency.js";
import { pulseDb } from "../src/shared/tables.js";
import { issueDetailView, projectIssuesView } from "../src/shared/views.js";

it.each([false, true])("delivers complete details in one 2 s wave without SSR (oversized thread: %s)", async oversized => {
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
  const views = [projectIssuesView, issueDetailView];
  const memory = createInMemoryTransport();
  const server = createServer({
    views, tables: pulseDb, bundles: [issueBundle],
    initialData: { issues, comments }, transport: memory.server,
  });
  vi.useFakeTimers();
  const latency = createPulseLatency({ defaultDelayMs: 2000 });
  const sent = vi.spyOn(memory.client, "send");
  const binder = createBundleClient(issueBundle);
  const transport = binder.wrap(pipeTransport(memory.client, delayTransport(latency), offline({})));
  const client = pulseDb.createClient({ views, transport, persist: false });
  binder.bind(client);
  try {
    const list = client.mount(projectIssuesView, { params: { projectId } });
    await vi.advanceTimersByTimeAsync(1999);
    expect(list.loading()).toBe(true);
    expect(server.stats().activeCuts).toBe(0);
    await vi.advanceTimersByTimeAsync(51);
    expect(list.values().map(i => i.id)).toEqual(Array.from({ length: 25 }, (_, i) => String(69 + i)));
    for (const issue of issues) {
      const evidence = client.coverage(issueDetailView, { projectId, issueId: issue.id });
      expect(evidence.editable).toBe(issue.projectId === projectId && Number(issue.id) <= 78 &&
        !(oversized && issue.id === "69"));
    }
    expect(server.stats().activeCuts).toBe(2);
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
      await vi.advanceTimersByTimeAsync(2050);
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
