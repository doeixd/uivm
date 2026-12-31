/**
 * Single-source-of-truth isomorphic nested route tree shared by BOTH:
 * - SSR server (`src/server/runtime.ts` -> `pulseRouterDef.dehydrate` / `createUivmHandler`)
 * - Browser client (`src/client/router.ts` -> `pulseRouterDef.withSurfaces(...)`)
 */
import { defineUrlState, urlParam } from "@doeixd/uivm/client";
import { defineRoute, defineRouter, type RouteIdOf } from "@doeixd/uivm/router";
import { priorities, statuses } from "../db/schema.js";
import { filters } from "./tables.js";
import {
  activeProjectView,
  allProjectsView,
  issueCommentCountsView,
  issueDetailView,
  projectIssueIndexView,
  projectIssuesView,
  projectStatsView,
} from "./views.js";

export const issueFilterQuery = {
  status: urlParam.enum(["all", ...statuses] as const, "all"),
  priority: urlParam.enum(["all", ...priorities] as const, "all"),
  search: urlParam.string("", { key: "q" }),
} as const;

export const filtersUrl = defineUrlState(filters, {
  query: issueFilterQuery,
  history: "replace",
});

export const pulseRoutes = [
  defineRoute({
    id: "overview",
    path: "/",
    views: [allProjectsView, projectStatsView],
  }),
  defineRoute({
    id: "project",
    path: "/projects/:projectId",
    views: [activeProjectView],
    children: [
      defineRoute({
        id: "projectIndex",
        path: "",
        query: issueFilterQuery,
        views: [projectIssuesView, issueCommentCountsView, projectStatsView],
        transition: {
          holdMs: 150,
          waitFor: [projectIssuesView],
        },
      }),
      defineRoute({
        id: "issues",
        path: "issues",
        query: issueFilterQuery,
        views: [projectIssuesView, issueCommentCountsView, projectStatsView],
        transition: {
          holdMs: 150,
          waitFor: [projectIssuesView],
        },
      }),
      defineRoute({
        id: "issueDetail",
        query: issueFilterQuery,
        path: "issues/:issueId",
        views: [projectIssueIndexView, issueDetailView],
        transition: {
          waitFor: [issueDetailView],
        },
      }),
      defineRoute({
        id: "settings",
        path: "settings",
        transition: { holdMs: 0 },
      }),
    ],
  }),
] as const;

// Only name destinations and the source of their IDs. The matched route
// always owns its required reads. Never execute a loader to discover IDs.
type PulseRouteId = RouteIdOf<typeof pulseRoutes>;
export const pulseHierarchy = {
  sidebarLimit: 3,
  sidebar: ["project", "issues"],
  next: {
    projectIndex: ["issueDetail"],
    issues: ["issueDetail"],
  },
} as const satisfies {
  sidebarLimit: number;
  sidebar: readonly PulseRouteId[];
  next: Partial<Record<PulseRouteId, readonly PulseRouteId[]>>;
};

export const pulseRouterDef = defineRouter({
  routes: pulseRoutes,
  defaultParams: { projectId: "p-core", issueId: "" },
  globalViews: [allProjectsView],
  fallbackId: "overview",
});
