/**
 * Runnable end-to-end verification script for `@doeixd/uivm/solid-router` & `@doeixd/uivm/solid`:
 * exercises `defineDb`, unified `view()` + `param.string`, `route()` + `defineContractRouter`,
 * `bridge.route({ contract })`, one-line SSR `bridge.dehydrate()`, `intentPreload`,
 * `bridge.useView` incremental `successKeys()` + `row(id)`, `loadMore(2)`, `createUndoHistory`
 * undo/redo, AND router-free `@doeixd/uivm/solid` (`UivmProvider` + `useView`) on the same client!
 */
import { createEffect, createRoot, flush } from "solid-js";
import {
  createUndoHistory,
  defineContractRouter,
  defineDb,
  defineUrlState,
  eq,
  hydrateClient,
  param,
  route,
  server,
  singleton,
  urlParam,
  view,
} from "@doeixd/uivm/client";
import { createMemoryHarness } from "@doeixd/uivm/testing";
import { UivmProvider, useView } from "@doeixd/uivm/solid";
import { createSolidRouterBridge } from "@doeixd/uivm/solid-router";

const db = defineDb({
  projects: server({ key: "id" }),
  issues: server({ key: "id" }),
  filters: singleton({ status: "all" }),
});

const { projects, issues, filters } = db;

const filtersUrl = defineUrlState(filters, {
  query: { status: urlParam.enum(["all", "open", "done"], "all") },
});

const allProjects = view("starterProjects", {
  from: { projects },
  query: (q, t) =>
    q
      .from({ projects: t.projects })
      .select(({ projects: p }) => ({ id: p.id, name: p.name }))
      .orderBy(({ projects: p }) => p.id),
});

const projectIssues = view("starterIssues", {
  from: { issues },
  params: { projectId: param.string("p1") },
  query: (q, t, p) =>
    q
      .from({ issues: t.issues })
      .where(({ issues: i }) => eq(i.projectId, p.projectId))
      .select(({ issues: i }) => ({
        id: i.id,
        projectId: i.projectId,
        title: i.title,
        done: i.done,
      }))
      .orderBy(({ issues: i }) => i.id)
      .limit(2),
});

const projectIssuesContract = route("/projects/:projectId/issues")
  .id("project-issues")
  .query({ status: urlParam.enum(["all", "open", "done"], "all") })
  .views({ issues: projectIssues });

const appRouter = defineContractRouter({
  routes: [projectIssuesContract],
  defaultParams: { projectId: "p1" },
  globalViews: [allProjects],
});

const harness = createMemoryHarness({
  views: [allProjects, projectIssues],
  tables: [projects, issues],
  localTables: [filters, appRouter.routerDef.routeTable],
  initialData: {
    projects: [
      { id: "p1", name: "Core Runtime" },
      { id: "p2", name: "Sync Engine" },
    ],
    issues: [
      { id: "i1", projectId: "p1", title: "Alpha", done: false },
      { id: "i2", projectId: "p1", title: "Beta", done: false },
      { id: "i3", projectId: "p1", title: "Gamma", done: false },
      { id: "i4", projectId: "p2", title: "Delta", done: false },
    ],
  },
});

const bridge = createSolidRouterBridge(() => harness.client, {
  routeTable: appRouter.routerDef.routeTable,
  queryTables: [filtersUrl],
  globalViews: [allProjects],
  parkMs: 30_000,
});

// 1. Contract-backed route config (zero duplicated paths or view lists!)
const issuesRoute = bridge.route({
  contract: projectIssuesContract,
  component: () => null,
});
console.log("Contract route path:", issuesRoute.path, "| contract id:", issuesRoute.info.uivmRouteId);

// 2. One-line SSR dehydration
const ssr = await bridge.dehydrate(
  harness.server,
  { match: () => [{ params: { projectId: "p1" }, route: issuesRoute }] },
  "/projects/p1/issues?status=open",
);
hydrateClient(harness.client, ssr);

// 3. Intent preload + reactive sync + incremental keyed useView (`successKeys()` + `row(id)`)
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
let row1Notifications = 0;
let row2Notifications = 0;
const dispose = createRoot((d) => {
  bridge.sync({
    location: {
      get pathname() {
        return pathname;
      },
      get search() {
        return search;
      },
    },
    params: {
      get projectId() {
        return projectId;
      },
    },
  });
  viewHandle = bridge.useView(projectIssues);

  const cell1 = viewHandle.row("i1");
  const cell2 = viewHandle.row("i2");
  createEffect(
    () => cell1.value()?.title,
    () => {
      row1Notifications++;
    },
  );
  createEffect(
    () => cell2.value()?.title,
    () => {
      row2Notifications++;
    },
  );
  return d;
});
await harness.flush();
await Promise.resolve();
flush();

console.log(
  "Initial paged keys (limit 2):",
  viewHandle.successKeys(),
  "| ready:",
  viewHandle.ready(),
  "| hasMore:",
  viewHandle.mounted.hasMore(),
  "| filter:",
  harness.client.singleton(filters).get().status,
);

// 4. Incremental `loadMore(2)`
viewHandle.mounted.loadMore(2);
await harness.flush();
await Promise.resolve();
flush();
console.log(
  "After loadMore(2):",
  viewHandle.successKeys(),
  "| hasMore:",
  viewHandle.mounted.hasMore(),
);

// 5. Undo / Redo + proof that editing i1 notifies ONLY row("i1"), NOT sibling row("i2")
row1Notifications = 0;
row2Notifications = 0;
const history = createUndoHistory(harness.client);
const first = viewHandle.row("i1").value();
await history.patch(issues, first.id, first, { title: "Alpha (edited)" }).settled;
await harness.flush();
await Promise.resolve();
flush();
console.log(
  "After patch:",
  viewHandle.row("i1").value()?.title,
  "| row1 updates:",
  row1Notifications,
  "| sibling row2 updates:",
  row2Notifications,
  "| canUndo:",
  history.canUndo(),
);
if (row1Notifications < 1 || row2Notifications !== 0) {
  throw new Error(`Expected fine-grained row isolation (got row1=${row1Notifications}, row2=${row2Notifications})`);
}

await history.undo().settled;
await harness.flush();
await Promise.resolve();
flush();
console.log(
  "After undo:",
  viewHandle.row("i1").value()?.title,
  "| canUndo:",
  history.canUndo(),
  "| canRedo:",
  history.canRedo(),
);

await history.redo().settled;
await harness.flush();
await Promise.resolve();
flush();
console.log(
  "After redo:",
  viewHandle.row("i1").value()?.title,
  "| canUndo:",
  history.canUndo(),
  "| canRedo:",
  history.canRedo(),
);

// 6. Router-free `@doeixd/uivm/solid` (`UivmProvider` + `useView`) on the SAME client!
let standaloneHandle;
const disposeStandalone = createRoot((d) => {
  const tree = UivmProvider({
    client: harness.client,
    children: () => {
      standaloneHandle = useView(projectIssues, {
        params: () => ({ projectId: "p2" }),
      });
      return null;
    },
  });
  createEffect(() => tree(), () => {});
  return d;
});
flush();
await harness.flush();
await Promise.resolve();
flush();
console.log(
  "Router-free @doeixd/uivm/solid (p2):",
  standaloneHandle.successKeys(),
  standaloneHandle.rows().map((r) => r.title),
);
if (standaloneHandle.rows().length !== 1 || standaloneHandle.rows()[0]?.id !== "i4") {
  throw new Error("Expected router-free useView(projectIssues, { params: p2 }) to return [i4]");
}

disposeStandalone();
dispose();
flush();
await harness.dispose();
console.log("Solid Router 2.x + router-free @doeixd/uivm/solid starter verified cleanly!");
