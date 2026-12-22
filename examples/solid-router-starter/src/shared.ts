import {
  createDb,
  defineUrlState,
  defineView,
  eq,
  localSingleton,
  table,
  urlParam,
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

export const projects = table<Project>("projects", { key: "id" });
export const issues = table<Issue>("issues", { key: "id" });
export const route = localSingleton("route", { projectId: "p-core", issueId: "" });
export const filters = localSingleton("filters", {
  status: "all" as "all" | "open" | "done",
});

export const filtersUrl = defineUrlState(filters, {
  query: { status: urlParam.enum(["all", "open", "done"] as const, "all") },
});

export const db = createDb({ projects, issues, route, filters });

export const allProjectsView = defineView({
  name: "srStarterProjects",
  tables: { projects },
  query: (q, t) =>
    q.from({ projects: t.projects }).select(({ projects: p }) => ({ id: p.id, name: p.name })),
});

export const projectIssuesView = defineView({
  name: "srStarterIssues",
  tables: { issues, route },
  query: (q, t) =>
    q
      .from({ issues: t.issues })
      .innerJoin({ route: t.route }, ({ issues: i, route: r }) => eq(i.projectId, r.projectId))
      .select(({ issues: i }) => ({
        id: i.id,
        projectId: i.projectId,
        title: i.title,
        done: i.done,
      }))
      .orderBy(({ issues: i }) => i.id)
      .limit(20),
});

export const issueDetailView = defineView({
  name: "srStarterIssueDetail",
  tables: { issues, route },
  query: (q, t) =>
    q
      .from({ issues: t.issues })
      .innerJoin({ route: t.route }, ({ issues: i, route: r }) => eq(i.id, r.issueId))
      .select(({ issues: i }) => ({
        id: i.id,
        projectId: i.projectId,
        title: i.title,
        done: i.done,
      })),
});

export const allViews = [allProjectsView, projectIssuesView, issueDetailView] as const;
