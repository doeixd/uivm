import { count, defineView, eq } from "@doeixd/uivm/client";
import {
  IssueDetailFragment,
  IssueRowFragment,
  ProjectCardFragment,
} from "./fragments.js";
import { comments, issues, projects, route, toasts } from "./tables.js";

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

/** Single active project (for Project Shell header + Settings page). */
export const activeProjectView = defineView({
  name: "activeProject",
  tables: { projects, route },
  query: (q, t) =>
    q
      .from({ projects: t.projects })
      .innerJoin({ route: t.route }, ({ projects: p, route: r }) => eq(p.id, r.projectId))
      .select(({ projects: p }) => ProjectCardFragment.select(q, p, t)),
});

/** Parameterized cut: issues + nested comments for the active `route.projectId`. */
export const projectIssuesView = defineView({
  name: "projectIssues",
  tables: { issues, comments, route },
  query: (q, t) =>
    q
      .from({ issues: t.issues })
      .innerJoin({ route: t.route }, ({ issues: i, route: r }) => eq(i.projectId, r.projectId))
      .select(({ issues: i }) => IssueRowFragment.select(q, i, t))
      .orderBy(({ issues: i }) => i.id)
      .limit(100),
});

/** Parameterized single-row cut: full detail + comments thread for `route.issueId`. */
export const issueDetailView = defineView({
  name: "issueDetail",
  tables: { issues, comments, route },
  query: (q, t) =>
    q
      .from({ issues: t.issues })
      .innerJoin({ route: t.route }, ({ issues: i, route: r }) => eq(i.id, r.issueId))
      .select(({ issues: i }) => IssueDetailFragment.select(q, i, t)),
});

/** Local-only view over the `toasts` localTable (0 server cuts, synchronous instant updates). */
export const toastsView = defineView({
  name: "toasts",
  tables: { toasts },
  query: (q, t) =>
    q
      .from({ toasts: t.toasts })
      .select(({ toasts: item }) => ({
        id: item.id,
        seq: item.seq,
        kind: item.kind,
        message: item.message,
      }))
      .orderBy(({ toasts: item }) => item.seq),
});

export const allPulseViews = [
  allProjectsView,
  projectStatsView,
  activeProjectView,
  projectIssuesView,
  issueDetailView,
] as const;
