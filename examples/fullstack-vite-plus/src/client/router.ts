import { createSignal, type Accessor } from "solid-js";
import { service, type IvmClient } from "@doeixd/uivm/client";
import { route, type RouteState } from "../shared/tables.js";
import { issueDetailView, projectIssuesView } from "../shared/views.js";

export function parsePathname(pathname: string): RouteState {
  const clean = pathname.replace(/\/+$/, "") || "/";
  const detailMatch = /^\/projects\/([^/]+)\/issues\/([^/]+)$/.exec(clean);
  if (detailMatch) {
    return {
      page: "issueDetail",
      projectId: decodeURIComponent(detailMatch[1]!),
      issueId: decodeURIComponent(detailMatch[2]!),
    };
  }
  const settingsMatch = /^\/projects\/([^/]+)\/settings$/.exec(clean);
  if (settingsMatch) {
    return {
      page: "settings",
      projectId: decodeURIComponent(settingsMatch[1]!),
      issueId: "",
    };
  }
  const issuesMatch = /^\/projects\/([^/]+)(?:\/issues)?$/.exec(clean);
  if (issuesMatch) {
    return {
      page: "issues",
      projectId: decodeURIComponent(issuesMatch[1]!),
      issueId: "",
    };
  }
  return { page: "overview", projectId: "p-core", issueId: "" };
}

export function formatRoute(state: RouteState): string {
  if (state.page === "issueDetail" && state.projectId && state.issueId) {
    return `/projects/${encodeURIComponent(state.projectId)}/issues/${encodeURIComponent(state.issueId)}`;
  }
  if (state.page === "settings" && state.projectId) {
    return `/projects/${encodeURIComponent(state.projectId)}/settings`;
  }
  if (state.page === "issues" && state.projectId) {
    return `/projects/${encodeURIComponent(state.projectId)}/issues`;
  }
  return "/";
}

export interface PulseRouter {
  readonly current: Accessor<RouteState>;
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

export function createPulseRouter(
  client: IvmClient,
  initialPathname = typeof window !== "undefined" ? window.location.pathname : "/",
): PulseRouter {
  const initial = parsePathname(initialPathname);
  const routeSingleton = client.singleton(route);
  routeSingleton.replace(initial);

  const [current, setCurrent] = createSignal<RouteState>(initial);
  const unsubSingleton = routeSingleton.subscribe((next) => {
    setCurrent({ ...next });
  });

  const navigate = (next: RouteState) => {
    routeSingleton.replace(next);
    if (typeof window !== "undefined" && window.history?.pushState) {
      const targetUrl = formatRoute(next);
      if (window.location.pathname !== targetUrl) {
        window.history.pushState(null, "", targetUrl);
      }
    }
  };

  const onPopState = () => {
    if (typeof window === "undefined") return;
    routeSingleton.replace(parsePathname(window.location.pathname));
  };
  if (typeof window !== "undefined") {
    window.addEventListener("popstate", onPopState);
  }

  return {
    current,
    navigate,
    preloadProject(projectId: string) {
      client.preload(projectIssuesView, { "route.projectId": [projectId] }, { ttlMs: 8_000 });
    },
    preloadIssue(issueId: string) {
      client.preload(issueDetailView, { "route.issueId": [issueId] }, { ttlMs: 8_000 });
    },
    dispose() {
      unsubSingleton();
      if (typeof window !== "undefined") {
        window.removeEventListener("popstate", onPopState);
      }
    },
  };
}
