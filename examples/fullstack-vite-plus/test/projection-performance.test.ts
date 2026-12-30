import { expect, it, vi } from "vitest";
import { AsyncResult, stringifyDeltaFrame } from "@doeixd/uivm/core";
import { createMemoryHarness } from "@doeixd/uivm/testing";
import { SEED_ISSUES, SEED_COMMENTS } from "../src/db/solid-seed.js";
import { pulseDb, comments, issues } from "../src/shared/tables.js";
import { projectIssuesView, projectIssueIndexView, filteredIssuesView, issueCommentCountsView, issueDetailView } from "../src/shared/views.js";

const params = { projectId: "p-core" };

it("keeps descriptions off the paginated list and sibling index", async () => {
  async function measure(source: typeof projectIssuesView | typeof projectIssueIndexView) {
    const h = createMemoryHarness({
      views: [source], tables: pulseDb, initialData: { issues: SEED_ISSUES },
    });
    try {
      const send = h.transport.server.send;
      let bytes = 0, bodies = 0;
      h.transport.server.send = msg => {
        if (msg.type === "frame") {
          bytes += new TextEncoder().encode(stringifyDeltaFrame(msg.frame)).length;
          for (const delta of msg.frame.deltas) {
            if (AsyncResult.isSuccess(delta.value) && Object.hasOwn(delta.value.value as object, "description")) bodies++;
          }
        }
        send(msg);
      };
      const mounted = h.client.mount(source, { params });
      await h.flush();
      return { bytes, bodies, rows: mounted.values() };
    } finally { await h.dispose(); }
  }
  for (const source of [projectIssuesView, projectIssueIndexView]) {
    const slim = await measure(source);
    const full = await measure({ ...source, plan: { ...source.plan, wireProjection: "full" } });
    expect(slim.rows.length).toBeGreaterThan(0);
    expect(slim.rows).toEqual(full.rows);
    expect(full.bodies).toBe(full.rows.length);
    expect(slim.bodies).toBe(0);
    expect(slim.bytes).toBeLessThan(full.bytes);
  }
});

it("updates one comment badge without remapping siblings", async () => {
  const h = createMemoryHarness({
    views: [projectIssuesView, issueCommentCountsView], tables: pulseDb,
    initialData: { issues: SEED_ISSUES, comments: SEED_COMMENTS },
  });
  try {
    const derived = { ...filteredIssuesView };
    const map = vi.spyOn(derived, "map");
    const mounted = h.client.mount(derived, { params });
    await h.flush();
    const first = mounted.value("solid-5798")!;
    expect(first.commentCount).toBe(2);
    map.mockClear();
    const comment = { ...SEED_COMMENTS[0]!, id: "new", issueId: first.id };
    h.server.insert(comments, comment);
    await h.flush();
    expect(map).toHaveBeenCalledTimes(1);
    expect(mounted.value(first.id)?.commentCount).toBe(3);
    h.server.delete(comments, comment.id);
    await h.flush();
    expect(map).toHaveBeenCalledTimes(2);
    expect(mounted.value(first.id)?.commentCount).toBe(2);
  } finally { await h.dispose(); }
});

it("preserves the original description across a list edit", async () => {
  const h = createMemoryHarness({
    views: [projectIssuesView, issueDetailView], tables: pulseDb,
    initialData: { issues: SEED_ISSUES },
  });
  try {
    const list = h.client.mount(projectIssuesView, { params });
    await h.flush();
    const issueId = list.values()[0]!.id;
    const description = SEED_ISSUES.find(issue => issue.id === issueId)!.description;
    expect(description).toBeTruthy();
    await h.client.tx.patch(issues, issueId, { title: "Changed from list" }).when("settled");
    const detail = h.client.mount(issueDetailView, { params: { ...params, issueId } });
    await h.flush();
    expect(detail.value(issueId)).toMatchObject({ title: "Changed from list", description });
  } finally { await h.dispose(); }
});
