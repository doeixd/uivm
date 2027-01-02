import { expect, it } from "vitest";
import { createMemoryHarness } from "@doeixd/uivm/testing";
import { SEED_ISSUES } from "../src/db/solid-seed.js";
import { pulseDb } from "../src/shared/tables.js";
import { projectIssuesView, projectIssueIndexView, projectIssueDetailsView } from "../src/shared/views.js";

it("keeps the same project prefix across the page boundary when creation times tie", async () => {
  const params = { projectId: "p-core" };
  const issues = SEED_ISSUES.slice(0, 30).map((row, index) => ({
    ...row, ...params, id: String(99 - index), createdAt: "2026-12-01T00:00:00Z",
  }));
  const views = [projectIssuesView, projectIssueIndexView, projectIssueDetailsView];
  const h = createMemoryHarness({ views, tables: pulseDb, initialData: { issues } });
  try {
    const mounted = [
      h.client.mount(projectIssuesView, { params }),
      h.client.mount(projectIssueIndexView, { params }),
      h.client.mount(projectIssueDetailsView, { params }),
    ];
    await h.flush();
    const ordered = issues.map(i => i.id).sort();
    for (const [index, page] of mounted.entries()) {
      expect(page.values().map(i => i.id)).toEqual(index === 0 ? ordered.slice(0, 25) : ordered);
    }
  } finally {
    await h.dispose();
  }
});
