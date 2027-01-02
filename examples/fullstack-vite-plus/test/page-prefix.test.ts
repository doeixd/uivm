import { expect, it, vi } from "vitest";
import { createMemoryHarness } from "@doeixd/uivm/testing";
import { SEED_COMMENTS, SEED_ISSUES } from "../src/db/solid-seed.js";
import { pulseDb } from "../src/shared/tables.js";
import { issueDetailView } from "../src/shared/views.js";
import { renderedPrefix, warmPagePrefix } from "../src/client/page-prefix.js";

const projectId = "p-core";
const issues = SEED_ISSUES.slice(0, 15).map((row, i) => ({ ...row, projectId, id: "row-" + i }));
const order = issues.map(r => r.id).reverse();
const comments = [{ ...SEED_COMMENTS[0]!, issueId: order[9]! }];
const fixture = () => createMemoryHarness({
  views: [issueDetailView], tables: pulseDb, initialData: { issues, comments },
});

it("only accepts unique keys from the hydrated project in rendered order", () => {
  const root = document.createElement("ul");
  for (const id of ["other", "unknown", order[0]!, ...order]) {
    const el = document.createElement("li");
    el.dataset.issueRow = id;
    root.appendChild(el);
  }
  const rows = [...issues, { id: "other", projectId: "p-ssr" }];
  expect(renderedPrefix(projectId, rows, root)).toEqual(order.slice(0, 10));
  expect(renderedPrefix("p-ssr", rows, root)).toEqual(["other"]);
  expect(renderedPrefix(projectId, [], root)).toEqual([]);
});

it("warms one filtered page prefix and synchronously hands the tenth row to an exact live read", async () => {
  const h = fixture();
  const prefix = warmPagePrefix(h.client, projectId);
  const request = vi.spyOn(h.client, "demand");
  try {
    prefix.update([]);
    prefix.update(order);
    prefix.update([...order].reverse());
    await h.flush();
    expect(request).toHaveBeenCalledTimes(1);
    for (const [i, issueId] of order.entries()) {
      const coverage = h.client.coverage(issueDetailView, { projectId, issueId });
      expect(coverage.editable).toBe(i < 10);
      expect(h.client.coverage(issueDetailView, { projectId: "p-ssr", issueId }).editable).toBe(false);
    }
    const params = { projectId, issueId: order[9]! };
    const mounted = h.client.mount(issueDetailView, { params });
    expect(mounted.loading()).toBe(false);
    expect(mounted.values()[0]?.description).toBe(issues[5]!.description);
    expect(mounted.first()?.comments.keys()).toEqual([comments[0]!.id]);
    const empty = h.client.mount(issueDetailView, { params: { projectId, issueId: order[0]! } });
    expect(empty.first()?.comments.keys()).toEqual([]);
    prefix.dispose();
    await h.flush();
    expect(mounted.first()?.comments.keys()).toEqual([comments[0]!.id]);
    expect(empty.first()?.comments.keys()).toEqual([]);
    expect(h.client.coverage(issueDetailView, params).source).toBe("exact");
  } finally { prefix.dispose(); await h.dispose(); }
});

it("skips live and pending ownership, and never starts work after a clear", async () => {
  const h = fixture();
  const prefix = warmPagePrefix(h.client, projectId);
  try {
    h.client.mount(issueDetailView, { params: { projectId, issueId: order[0]! } });
    await h.flush();
    h.client.mount(issueDetailView, { params: { projectId, issueId: order[1]! } });
    const request = vi.spyOn(h.client, "demand");
    prefix.update(order);
    expect(request.mock.calls[0]?.[1]).toEqual({ projectId: [projectId], issueId: order.slice(2, 10) });
    prefix.clear();
    const next = warmPagePrefix(h.client, projectId);
    next.clear();
    next.update(order);
    expect(request).toHaveBeenCalledTimes(1);
  } finally { prefix.dispose(); await h.dispose(); }
});
