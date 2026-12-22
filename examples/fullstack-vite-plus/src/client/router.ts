import { createSignal, type Accessor } from "solid-js";
import {
  createMemoryUrlAdapter,
  service,
  syncUrlTable,
  type IvmClient,
  type UrlAdapter,
} from "@doeixd/uivm/client";
import type { RouteState } from "../shared/tables.js";
import { filtersUrl, routeUrl } from "../shared/url.js";
import { issueDetailView, projectIssuesView } from "../shared/views.js";

export const parsePathname = (pathname: string): RouteState => routeUrl.parse(pathname);
export const formatRoute = (state: RouteState): string => routeUrl.format(state);

export interface PulseRouter {
  readonly current: Accessor<RouteState>;
  href(next: Partial<RouteState>): string;
  navigate(next: RouteState): void;
  preloadProject(projectId: string): void;
  preloadIssue(issueId: string): void;
  dispose(): void;
}

export interface AppControls {
  readonly online: Accessor<boolean>;
  readonly queuedCount: Accessor<number>;
  readonly role: Accessor<"admin" | "member">;
  setOnline(online: boolean): void;
  setRole(role: "admin" | "member"): Promise<void>;
}

export interface FeedbackHandle {
  notify(kind: "error" | "success" | "info", message: string): void;
  setPendingDelta(delta: number): void;
}

export const RouterService = service<PulseRouter>("PulseRouter");
export const AppControlsService = service<AppControls>("AppControls");
export const FeedbackService = service<FeedbackHandle>("PulseFeedback", {
  notify() {},
  setPendingDelta() {},
});

/**
 * Powered directly by `@doeixd/uivm/client`'s `syncUrlTable`:
 * - Syncs `route` singleton <-> nested URL path (`/projects/:projectId/issues/:issueId`)
 * - Syncs `filters` singleton <-> typed URL query params (`?status=...&priority=...&q=...`)
 * - Supports browser History API by default or an isolated `createMemoryUrlAdapter` in tests.
 */
export function createPulseRouter(
  client: IvmClient,
  initialPathname?: string,
  adapterOverride?: UrlAdapter,
): PulseRouter {
  const adapter =
    adapterOverride ??
    (initialPathname !== undefined ? createMemoryUrlAdapter(initialPathname) : undefined);

  const routeSync = syncUrlTable(client, routeUrl, adapter ? { adapter } : undefined);
  const filtersSync = syncUrlTable(client, filtersUrl, adapter ? { adapter } : undefined);

  const [current, setCurrent] = createSignal<RouteState>({ ...routeSync.singleton.get() });
  const unsubSingleton = routeSync.singleton.subscribe((next) => {
    setCurrent({ ...next });
  });

  return {
    current,
    href: (next) => routeSync.href(next),
    navigate(next: RouteState) {
      routeSync.navigate(next, { history: "push" });
    },
    preloadProject(projectId: string) {
      client.preload(projectIssuesView, { "route.projectId": [projectId] }, { ttlMs: 8_000 });
    },
    preloadIssue(issueId: string) {
      client.preload(issueDetailView, { "route.issueId": [issueId] }, { ttlMs: 8_000 });
    },
    dispose() {
      unsubSingleton();
      routeSync.dispose();
      filtersSync.dispose();
    },
  };
}
