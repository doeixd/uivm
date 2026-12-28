import {
  createMemoryUrlAdapter,
  type IvmClient,
  type UrlAdapter,
} from "@doeixd/uivm/client";
import { defineRoute, defineRouter } from "@doeixd/uivm/router";
import { route, type RouteState } from "../shared/tables.js";
import {
  issueFilterQuery,
  pulseRouterDef,
  toPulseRouteState,
} from "../shared/routes.js";
import { filtersUrl, routeUrl } from "../shared/url.js";
import { allProjectsView } from "../shared/views.js";
import { OverviewPage } from "./surfaces/OverviewPage.js";
import { ProjectLayout } from "./surfaces/ProjectLayout.js";
import { IssuesPage } from "./surfaces/IssuesPage.js";
import { IssueDetailPage } from "./surfaces/IssueDetailPage.js";
import { SettingsPage } from "./surfaces/SettingsPage.js";
import type { PulseRouter } from "./services.js";

export {
  AppControlsService,
  ClientService,
  FeedbackService,
  RouterService,
  type AppControls,
  type FeedbackHandle,
  type PulseRouter,
} from "./services.js";

export const parsePathname = (pathname: string): RouteState =>
  toPulseRouteState(pulseRouterDef.match(pathname));
export const formatRoute = (state: RouteState): string => routeUrl.format(state);

/**
 * Client-side nested route tree attaching surfaces (`OverviewPage`, persistent
 * `ProjectLayout`, `IssuesPage`, `IssueDetailPage`, `SettingsPage`) with:
 * - Automatic hover/focus intent prefetching of route views
 * - Live Back/Forward Cut Cache (`parkMs: 30_000`, `maxParked: 12`)
 * - Automatic scroll restoration & typed query param sync (`filtersUrl`)
 */
const pulseClientRoutes = [
  defineRoute({
    id: "overview",
    path: "/",
    surface: OverviewPage,
  }),
  defineRoute({
    id: "project",
    path: "/projects/:projectId",
    surface: ProjectLayout,
    children: [
      defineRoute({
        id: "projectIndex",
        path: "",
        query: issueFilterQuery,
        surface: IssuesPage,
      }),
      defineRoute({
        id: "issues",
        path: "issues",
        query: issueFilterQuery,
        surface: IssuesPage,
      }),
      defineRoute({
        id: "issueDetail",
        path: "issues/:issueId",
        surface: IssueDetailPage,
      }),
      defineRoute({
        id: "settings",
        path: "settings",
        surface: SettingsPage,
      }),
    ],
  }),
] as const;

export const pulseClientRouterDef = defineRouter({
  routes: pulseClientRoutes,
  routeTable: route,
  defaultParams: { projectId: "p-core", issueId: "" },
  toRouteTable: toPulseRouteState,
  queryTables: [filtersUrl],
  globalViews: [allProjectsView],
  fallbackId: "overview",
  cache: {
    parkMs: 30_000,
    maxParked: 12,
    prefetchTtlMs: 8_000,
    restoreScroll: true,
  },
});

export function createPulseRouter(
  client: IvmClient,
  initialPathname?: string,
  adapterOverride?: UrlAdapter,
): PulseRouter {
  const adapter =
    adapterOverride ??
    (initialPathname !== undefined ? createMemoryUrlAdapter(initialPathname) : undefined);

  return pulseClientRouterDef.createClientRouter(
    client,
    adapter ? { adapter } : undefined,
  ) as unknown as PulseRouter;
}
