import {
  defineContractRouter,
  defineDb,
  defineUrlState,
  eq,
  param,
  route,
  server,
  singleton,
  urlParam,
  view,
} from "@doeixd/uivm/client";

export interface Project {
  id: string;
  name: string;
}

export interface Issue {
  id: string;
  projectId: string;
  title: string;
  done: boolean;
}

// 1. Declarative schema (no manual `route` localSingleton boilerplate!)
export const db = defineDb({
  projects: server<Project>({ key: "id" }),
  issues: server<Issue>({ key: "id" }),
  filters: singleton({
    status: "all" as "all" | "open" | "done",
  }),
});

export const { projects, issues, filters } = db;

export const filtersUrl = defineUrlState(filters, {
  query: { status: urlParam.enum(["all", "open", "done"] as const, "all") },
});

// 2. Unified relational views with declarative reactive params (`param.string(...)`)
export const allProjectsView = view("srStarterProjects", {
  from: { projects },
  query: (q, t) =>
    q
      .from({ projects: t.projects })
      .select(({ projects: p }) => ({ id: p.id, name: p.name }))
      .orderBy(({ projects: p }) => p.id),
});

export const projectIssuesView = view("srStarterIssues", {
  from: { issues },
  params: { projectId: param.string("p-core") },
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
      .limit(20),
});

export const issueDetailView = view("srStarterIssueDetail", {
  from: { issues },
  params: { issueId: param.string("") },
  query: (q, t, p) =>
    q
      .from({ issues: t.issues })
      .where(({ issues: i }) => eq(i.id, p.issueId))
      .select(({ issues: i }) => ({
        id: i.id,
        projectId: i.projectId,
        title: i.title,
        done: i.done,
      })),
});

export const allViews = [allProjectsView, projectIssuesView, issueDetailView] as const;

// 3. Browser-safe unified route contracts (single source of truth for paths, query codecs & views)
export const overviewRoute = route("/")
  .id("overview")
  .views({ projects: allProjectsView });

export const projectIssuesRoute = route("/projects/:projectId/issues")
  .id("project-issues")
  .query({ status: urlParam.enum(["all", "open", "done"] as const, "all") })
  .views({ issues: projectIssuesView });

export const issueDetailRoute = route("/projects/:projectId/issues/:issueId")
  .id("issue-detail")
  .views({ issue: issueDetailView });

export const appRouter = defineContractRouter({
  routes: [overviewRoute, projectIssuesRoute, issueDetailRoute],
  defaultParams: { projectId: "p-core", issueId: "" },
  globalViews: [allProjectsView],
});
