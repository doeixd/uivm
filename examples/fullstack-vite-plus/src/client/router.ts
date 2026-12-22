import { createSignal } from "solid-js";
import {
  createMemoryUrlAdapter,
  type IvmClient,
  type UrlAdapter,
} from "@doeixd/uivm/client";
import { flush } from "@doeixd/uivm/dom";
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
import type { PulseIvmRouter, PulseRouter } from "./services.js";

export {
  AppControlsService,
  FeedbackService,
  RouterService,
  type AppControls,
  type FeedbackHandle,
  type PulseIvmRouter,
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

  const ivm = pulseClientRouterDef.createClientRouter(
    client,
    adapter ? { adapter } : undefined,
  );

  const [current, setCurrent] = createSignal<RouteState>(toPulseRouteState(ivm.current()));
  const unsub = ivm.subscribe((match) => {
    setCurrent(toPulseRouteState(match));
    flush();
  });

  const navigate = (next: RouteState) => {
    if (next.page === "overview") {
      ivm.navigate("overview");
    } else if (next.page === "issueDetail" && next.issueId) {
      ivm.navigate("issueDetail", { projectId: next.projectId, issueId: next.issueId });
    } else if (next.page === "settings") {
      ivm.navigate("settings", { projectId: next.projectId });
    } else {
      ivm.navigate("issues", { projectId: next.projectId });
    }
  };

  const href = (next: Partial<RouteState>): string => {
    const merged: RouteState = { ...current(), ...next };
    if (merged.page === "overview") return ivm.href("overview");
    if (merged.page === "issueDetail" && merged.issueId) {
      return ivm.href("issueDetail", { projectId: merged.projectId, issueId: merged.issueId });
    }
    if (merged.page === "settings") {
      return ivm.href("settings", { projectId: merged.projectId });
    }
    return ivm.href("issues", { projectId: merged.projectId });
  };

  return {
    ivm: ivm as unknown as PulseIvmRouter,
    current,
    href,
    navigate,
    back: () => ivm.back(),
    forward: () => ivm.forward(),
    preloadProject(projectId: string) {
      ivm.prefetch("issues", { projectId });
    },
    preloadIssue(issueId: string) {
      const projectId = current().projectId || "p-core";
      ivm.prefetch("issueDetail", { projectId, issueId });
    },
    dispose() {
      unsub();
      ivm.dispose();
    },
  };
}
