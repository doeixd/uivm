import {
  createMemoryUrlAdapter,
  type IvmClient,
  type UrlAdapter,
} from "@doeixd/uivm/client";
import { filtersUrl, pulseRouterDef } from "../shared/routes.js";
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
  WarmingService,
  type AppControls,
  type FeedbackHandle,
  type IssueWarmingCoordinator,
  type PulseRouter,
} from "./services.js";

export const pulseClientRouterDef = pulseRouterDef.withSurfaces(
  {
    overview: OverviewPage,
    project: ProjectLayout,
    projectIndex: IssuesPage,
    issues: IssuesPage,
    issueDetail: IssueDetailPage,
    settings: SettingsPage,
  },
  {
    queryTables: [filtersUrl],
    cache: {
      parkMs: 120_000,
      maxParked: 64,
      prefetchTtlMs: 120_000,
      restoreScroll: true,
    },
  },
);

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
  ) as PulseRouter;
}
