/**
 * Single-source-of-truth isomorphic nested route tree shared by BOTH:
 * - SSR server (`src/server/runtime.ts` -> `pulseRouterDef.dehydrate` / `createUivmHandler`)
 * - Browser client (`src/client/router.ts` -> `pulseRouterDef.withSurfaces(...)`)
 */
import { defineUrlState, urlParam } from "@doeixd/uivm/client";
import { defineRoute, defineRouter } from "@doeixd/uivm/router";
import { filters } from "./tables.js";
import {
  activeProjectView,
  allProjectsView,
  issueDetailView,
  projectIssuesView,
  projectStatsView,
} from "./views.js";

export const issueFilterQuery = {
  status: urlParam.enum(["all", "backlog", "in_progress", "done"] as const, "all"),
  priority: urlParam.enum(["all", "low", "medium", "high"] as const, "all"),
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
        views: [projectIssuesView],
      }),
      defineRoute({
        id: "issues",
        path: "issues",
        query: issueFilterQuery,
        views: [projectIssuesView],
      }),
      defineRoute({
        id: "issueDetail",
        path: "issues/:issueId",
        views: [projectIssuesView, issueDetailView],
      }),
      defineRoute({
        id: "settings",
        path: "settings",
        views: [projectIssuesView],
      }),
    ],
  }),
] as const;

export const pulseRouterDef = defineRouter({
  routes: pulseRoutes,
  defaultParams: { projectId: "p-core", issueId: "" },
  globalViews: [allProjectsView],
  fallbackId: "overview",
});
