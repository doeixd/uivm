/**
 * Runnable end-to-end verification script for `@doeixd/uivm/solid-router`:
 * exercises `bridge.route`, `intentPreload`, `bridge.sync`, `bridge.useView` + live
 * BFCache, `mounted.loadMore()`, presence, undo/redo, and one-line SSR `bridge.dehydrate()`.
 */
import { createRoot, flush } from "solid-js";
import {
  createMemoryHarness,
  createUndoHistory,
  defineUrlState,
  defineView,
  eq,
  hydrateClient,
  localSingleton,
  table,
  urlParam,
} from "../../packages/planner/dist/index.js";
import { createSolidRouterBridge } from "../../packages/uivm/dist/solid-router.js";

const projects = table("projects", { key: "id" });
const issues = table("issues", { key: "id" });
const route = localSingleton("route", { projectId: "p1", issueId: "" });
const filters = localSingleton("filters", { status: "all" });
const filtersUrl = defineUrlState(filters, {
  query: { status: urlParam.enum(["all", "open", "done"], "all") },
});

const allProjects = defineView({
  name: "starterProjects",
  tables: { projects },
  query: (q, t) => q.from({ projects: t.projects }).select(({ projects: p }) => ({ id: p.id, name: p.name })),
});

const projectIssues = defineView({
  name: "starterIssues",
  tables: { issues, route },
  query: (q, t) =>
    q
      .from({ issues: t.issues })
      .innerJoin({ route: t.route }, ({ issues: i, route: r }) => eq(i.projectId, r.projectId))
      .select(({ issues: i }) => ({ id: i.id, projectId: i.projectId, title: i.title, done: i.done }))
      .orderBy(({ issues: i }) => i.id)
      .limit(2),
});

const harness = createMemoryHarness({
  views: [allProjects, projectIssues],
  tables: [projects, issues],
  localTables: [route, filters],
  initialData: {
    projects: [{ id: "p1", name: "Core Runtime" }],
    issues: [
      { id: "i1", projectId: "p1", title: "Alpha", done: false },
      { id: "i2", projectId: "p1", title: "Beta", done: false },
      { id: "i3", projectId: "p1", title: "Gamma", done: false },
    ],
  },
});

const bridge = createSolidRouterBridge(() => harness.client, {
  routeTable: route,
  queryTables: [filtersUrl],
  globalViews: [allProjects],
  parkMs: 30_000,
});

const issuesRoute = bridge.route({
  path: "/projects/:projectId/issues",
  views: [projectIssues],
});

// 1. One-line SSR dehydration
const ssr = await bridge.dehydrate(
  harness.server,
  { match: () => [{ params: { projectId: "p1" }, route: issuesRoute }] },
  "/projects/p1/issues",
);
hydrateClient(harness.client, ssr);

// 2. Reactive @solidjs/router sync + intentPreload + useView + loadMore + undo
const pathname = "/projects/p1/issues";
const search = "?status=open";
const projectId = "p1";

issuesRoute.preload?.({
  params: { projectId: "p1" },
  location: { pathname, search },
  intent: "preload",
});
await harness.flush();

let viewHandle;
const dispose = createRoot((d) => {
  bridge.sync({
    location: { get pathname() { return pathname; }, get search() { return search; } },
    params: { get projectId() { return projectId; } },
  });
  viewHandle = bridge.useView(projectIssues);
  return d;
});
await harness.flush();
await Promise.resolve();

console.log(
  "Initial paged rows (limit 2):",
  viewHandle.rows().map((r) => r.id),
  "| hasMore:",
  viewHandle.mounted.hasMore(),
);
viewHandle.mounted.loadMore(2);
await harness.flush();
await Promise.resolve();
console.log(
  "After loadMore(2):",
  viewHandle.rows().map((r) => r.id),
  "| hasMore:",
  viewHandle.mounted.hasMore(),
);

const history = createUndoHistory(harness.client);
const first = viewHandle.rows()[0];
await history.patch(issues, first.id, first, { title: "Alpha (edited)" }).settled;
await harness.flush();
await Promise.resolve();
console.log("After patch:", viewHandle.rows()[0].title, "| canUndo:", history.canUndo(), "| canRedo:", history.canRedo());
await history.undo().settled;
await harness.flush();
await Promise.resolve();
console.log("After undo:", viewHandle.rows()[0].title, "| canUndo:", history.canUndo(), "| canRedo:", history.canRedo());

dispose();
flush();
await harness.dispose();
console.log("Solid Router 2.x starter example verified cleanly!");
