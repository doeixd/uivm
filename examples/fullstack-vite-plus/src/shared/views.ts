import {
  and,
  count,
  defineDerivedValue,
  defineView,
  eq,
  param,
  view,
} from "@doeixd/uivm/client";
import {
  IssueDetailFragment,
  IssueDiscussionFragment,
  IssueRowFragment,
  ProjectCardFragment,
} from "./fragments.js";
import { comments, filters, issues, pins, projects } from "./tables.js";

/** All projects in the workspace (drives the sidebar + overview grid). */
export const allProjectsView = view("allProjects", {
  from: { projects },
  query: (q, t) =>
    q
      .from({ projects: t.projects })
      .select(({ projects: p }) => ProjectCardFragment.select(q, p, t))
      .orderBy(({ projects: p }) => p.id),
});

/** Live grouped aggregate: issue count per projectId (for workspace overview & sidebar badges). */
export const projectStatsView = view("projectStats", {
  from: { issues },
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
export const overviewProjectsView = view("overviewProjects", {
  from: allProjectsView,
  with: { stats: projectStatsView },
  matchByKey: ["stats"],
  map: (project, { stats }) => ({
    ...project,
    issueCount: Number(stats[0]?.total ?? 0),
  }),
});

/** Client-derived scalar KPI: total issues across all projects (reuses `projectStatsView`, 0 extra server cuts). */
export const totalIssuesValue = defineDerivedValue({
  name: "totalIssues",
  from: { stats: projectStatsView },
  compute: ({ stats }) => stats.reduce((sum, s) => sum + Number(s.total), 0),
});

/** Single active project bound automatically to `:projectId` via `view(..., { params })`. */
export const activeProjectView = view("activeProject", {
  from: { projects },
  params: { projectId: param.string("p-core") },
  query: (q, t, p) =>
    q
      .from({ projects: t.projects })
      .where(({ projects: proj }) => eq(proj.id, p.projectId))
      .select(({ projects: proj }) => ProjectCardFragment.select(q, proj, t)),
});

/** Parameterized cut: lean issues for the active `:projectId` (newest first, paginated in 25-row windows!). */
export const projectIssuesView = view("projectIssues", {
  from: { issues },
  params: { projectId: param.string("p-core") },
  wireProjection: "minimal",
  query: (q, t, p) =>
    q
      .from({ issues: t.issues })
      .where(({ issues: i }) => eq(i.projectId, p.projectId))
      .select(({ issues: i }) => IssueRowFragment.select(q, i, t))
      .orderBy(({ issues: i }) => i.createdAt, "desc")
      .orderBy(({ issues: i }) => i.id, "asc")
      .limit(25),
});

/** Unbounded lean sibling index for `:projectId` so IssueDetailPage's stepper & j/k navigation can step across ALL issues in the project (including ones past the 25-row list page). */
export const projectIssueIndexView = view("projectIssueIndex", {
  from: { issues },
  params: { projectId: param.string("p-core") },
  wireProjection: "minimal",
  query: (q, t, p) =>
    q
      .from({ issues: t.issues })
      .where(({ issues: i }) => eq(i.projectId, p.projectId))
      .select(({ issues: i }) => IssueRowFragment.select(q, i, t))
      .orderBy(({ issues: i }) => i.createdAt, "desc")
      .orderBy(({ issues: i }) => i.id, "asc"),
});

/** Client-derived filtered full-project sibling index for IssueDetailPage stepper (0 server round-trips on filter changes). */
export const filteredIssueIndexView = view("filteredIssueIndex", {
  from: projectIssueIndexView,
  state: { filters },
  filter: (row, { filters: f }) => {
    if (f.status !== "all" && row.status !== f.status) return false;
    if (f.priority !== "all" && row.priority !== f.priority) return false;
    if (f.search) {
      const q = f.search.trim().toLowerCase();
      if (q && !row.title.toLowerCase().includes(q) && !row.key.toLowerCase().includes(q)) {
        return false;
      }
    }
    return true;
  },
});

/** Live grouped aggregate: comment count per issueId (pure-server aggregate; full comments never cross the wire for list views!). */
export const issueCommentCountsView = view("issueCommentCounts", {
  from: { comments },
  query: (q, t) =>
    q
      .from({ comments: t.comments })
      .groupBy(({ comments: c }) => c.issueId)
      .select(({ comments: c }) => ({
        issueId: c.issueId,
        total: count(c.id),
      }))
      .orderBy(({ comments: c }) => c.issueId),
});

/** Client-derived filtered issues enriched with live `commentCount` from `issueCommentCountsView` (0 server round-trips on typing!). */
export const filteredIssuesView = view("filteredIssues", {
  from: projectIssuesView,
  with: { commentCounts: issueCommentCountsView },
  matchByKey: ["commentCounts"],
  state: { filters },
  filter: (row, { filters: f }) => {
    if (f.status !== "all" && row.status !== f.status) return false;
    if (f.priority !== "all" && row.priority !== f.priority) return false;
    if (f.search) {
      const q = f.search.trim().toLowerCase();
      if (q && !row.title.toLowerCase().includes(q) && !row.key.toLowerCase().includes(q)) {
        return false;
      }
    }
    return true;
  },
  map: (row, { commentCounts }) => ({
    ...row,
    commentCount: Number(commentCounts[0]?.total ?? 0),
  }),
});

/** Native TanStack DB `collectionOptions` (`pins`) joined directly with UIVM server `issues`! */
export const pinnedIssuesView = defineView({
  name: "pinnedIssues",
  tables: { issues, pins },
  wireProjection: "minimal",
  query: (q, t) =>
    q
      .from({ issue: t.issues })
      .innerJoin({ pin: t.pins }, ({ issue, pin }) => eq(issue.id, pin.issueId))
      .select(({ issue, pin }) => ({
        id: issue.id,
        projectId: issue.projectId,
        key: issue.key,
        title: issue.title,
        status: issue.status,
        position: pin.position,
      }))
      .orderBy(({ pin }) => pin.position),
});

/** Root fields only. An oversized discussion stays unknown until the exact read. */
const IssueBodyFragment = IssueRowFragment.extend({ description: true });
export const issueBodyView = view("issueBody", {
  from: { issues },
  params: { projectId: param.string("p-core"), issueId: param.string("") },
  wireProjection: "minimal",
  query: (q, t, p) => q.from({ issues: t.issues })
    .where(({ issues: i }) => and(eq(i.projectId, p.projectId), eq(i.id, p.issueId)))
    .select(({ issues: i }) => IssueBodyFragment.select(q, i, t)),
});

/** Load the thread for one scoped issue without resending its body. */
export const issueDiscussionView = view("issueDiscussion", {
  from: { issues, comments },
  params: { projectId: param.string("p-core"), issueId: param.string("") },
  wireProjection: "minimal",
  query: (q, t, p) => q.from({ issues: t.issues })
    .where(({ issues: i }) => and(eq(i.projectId, p.projectId), eq(i.id, p.issueId)))
    .select(({ issues: i }) => IssueDiscussionFragment.select(q, i, t)),
});

/** Parameterized single-row cut: full detail + comments thread scoped to `:projectId` + `:issueId`. */
export const issueDetailView = view("issueDetail", {
  from: { issues, comments },
  params: { projectId: param.string("p-core"), issueId: param.string("") },
  query: (q, t, p) =>
    q
      .from({ issues: t.issues })
      .where(({ issues: i }) => and(eq(i.projectId, p.projectId), eq(i.id, p.issueId)))
      .select(({ issues: i }) => IssueDetailFragment.select(q, i, t)),
});

/**
 * Project-scoped bulk detail cut for cooperative background warming (1 chunked cut
 * instead of 300 individual cuts). Intentionally omitted from `globalViews` and
 * foreground route `views`/`waitFor` so it NEVER blocks initial SSR or navigation.
 */
export const projectIssueDetailsView = view("projectIssueDetails", {
  from: { issues, comments },
  params: { projectId: param.string("p-core") },
  query: (q, t, p) =>
    q
      .from({ issues: t.issues })
      .where(({ issues: i }) => eq(i.projectId, p.projectId))
      .select(({ issues: i }) => IssueDetailFragment.select(q, i, t))
      .orderBy(({ issues: i }) => i.createdAt, "desc")
      .orderBy(({ issues: i }) => i.id, "asc")
      .limit(400),
});
