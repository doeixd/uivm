import {
  count,
  defineDerivedValue,
  defineDerivedView,
  defineView,
  eq,
  param,
} from "@doeixd/uivm/client";
import {
  IssueDetailFragment,
  IssueRowFragment,
  ProjectCardFragment,
} from "./fragments.js";
import { comments, filters, issues, projects } from "./tables.js";

/** All projects in the workspace (drives the sidebar + overview grid). */
export const allProjectsView = defineView({
  name: "allProjects",
  tables: { projects },
  query: (q, t) =>
    q
      .from({ projects: t.projects })
      .select(({ projects: p }) => ProjectCardFragment.select(q, p, t))
      .orderBy(({ projects: p }) => p.id),
});

/** Live grouped aggregate: issue count per projectId (for workspace overview & sidebar badges). */
export const projectStatsView = defineView({
  name: "projectStats",
  tables: { issues },
  query: (q, t) =>
    q
      .from({ issues: t.issues })
      .groupBy(({ issues: i }) => i.projectId)
      .select(({ issues: i }) => ({
        projectId: i.projectId,
        total: count(i.id),
      }))
      .orderBy(({ issues: i }) => i.projectId),
});

/** Client-derived overview projects enriched with live `issueCount` from `projectStatsView` (0 extra server cuts). */
export const overviewProjectsView = defineDerivedView({
  name: "overviewProjects",
  from: allProjectsView,
  with: { stats: projectStatsView },
  map: (project, { stats }) => ({
    ...project,
    issueCount: Number(stats.find((s) => s.projectId === project.id)?.total ?? 0),
  }),
});

/** Client-derived scalar KPI: total issues across all projects (reuses `projectStatsView`, 0 extra server cuts). */
export const totalIssuesValue = defineDerivedValue({
  name: "totalIssues",
  from: { stats: projectStatsView },
  compute: ({ stats }) => stats.reduce((sum, s) => sum + Number(s.total), 0),
});

/** Single active project bound automatically to `:projectId` via `defineView({ params })`. */
export const activeProjectView = defineView({
  name: "activeProject",
  tables: { projects },
  params: { projectId: param.string("p-core") },
  query: (q, t) =>
    q
      .from({ projects: t.projects })
      .innerJoin({ $params: t.$params }, ({ projects: p, $params: r }) => eq(p.id, r.projectId))
      .select(({ projects: p }) => ProjectCardFragment.select(q, p, t)),
});

/** Parameterized cut: issues + nested comments for the active `:projectId`. */
export const projectIssuesView = defineView({
  name: "projectIssues",
  tables: { issues, comments },
  params: { projectId: param.string("p-core") },
  query: (q, t) =>
    q
      .from({ issues: t.issues })
      .innerJoin({ $params: t.$params }, ({ issues: i, $params: r }) => eq(i.projectId, r.projectId))
      .select(({ issues: i }) => IssueRowFragment.select(q, i, t))
      .orderBy(({ issues: i }) => i.id)
      .limit(100),
});

/** Client-derived filtered issues shared by `IssuesPage` & `IssueDetailPage` (0 server round-trips on typing!). */
export const filteredIssuesView = defineDerivedView({
  name: "filteredIssues",
  from: projectIssuesView,
  state: { filters },
  filter: (row, { filters: f }) => {
    if (f.status !== "all" && row.status !== f.status) return false;
    if (f.priority !== "all" && row.priority !== f.priority) return false;
    if (f.search.trim()) {
      const q = f.search.trim().toLowerCase();
      if (!row.title.toLowerCase().includes(q) && !row.key.toLowerCase().includes(q)) {
        return false;
      }
    }
    return true;
  },
});

/** Parameterized single-row cut: full detail + comments thread for `:issueId`. */
export const issueDetailView = defineView({
  name: "issueDetail",
  tables: { issues, comments },
  params: { issueId: param.string("") },
  query: (q, t) =>
    q
      .from({ issues: t.issues })
      .innerJoin({ $params: t.$params }, ({ issues: i, $params: r }) => eq(i.id, r.issueId))
      .select(({ issues: i }) => IssueDetailFragment.select(q, i, t)),
});
