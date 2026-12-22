/**
 * Isomorphic, strictly typed nested route tree shared by BOTH:
 * - SSR server (`src/server/runtime.ts` -> one-line `pulseRouterDef.dehydrate(server, pathname)`)
 * - Browser client (`src/client/router.ts` -> nested `ProjectLayout`, intent prefetch, live BFCache)
 */
import { defineRoute, defineRouter } from "@doeixd/uivm/router";
import { urlParam } from "@doeixd/uivm/client";
import { route, type RouteState } from "./tables.js";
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

export const toPulseRouteState = (match: {
  readonly id: string;
  readonly params: Readonly<Record<string, string>>;
}): RouteState => ({
  page:
    match.id === "overview"
      ? "overview"
      : match.id === "issueDetail"
        ? "issueDetail"
        : match.id === "settings"
          ? "settings"
          : "issues",
  projectId: match.params.projectId || "p-core",
  issueId: match.params.issueId || "",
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
  routeTable: route,
  toRouteTable: toPulseRouteState,
  globalViews: [allProjectsView],
  fallbackId: "overview",
});
