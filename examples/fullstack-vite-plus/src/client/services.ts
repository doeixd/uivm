import type { Accessor } from "solid-js";
import { service } from "@doeixd/uivm/client";
import type { IvmRouter } from "@doeixd/uivm/router";
import type { RouteState } from "../shared/tables.js";
import type { pulseRoutes } from "../shared/routes.js";

export type PulseIvmRouter = IvmRouter<typeof pulseRoutes>;

export interface PulseRouter {
  /** Underlying strictly typed `@doeixd/uivm/router` instance (used by `mountRouterOutlet` & `routerLink`). */
  readonly ivm: PulseIvmRouter;
  readonly current: Accessor<RouteState>;
  href(next: Partial<RouteState>): string;
  navigate(next: RouteState): void;
  back(): void;
  forward(): void;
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
  openPalette(): void;
  toggleShortcuts(): void;
}

export const RouterService = service<PulseRouter>("PulseRouter");
export const AppControlsService = service<AppControls>("AppControls");
export const FeedbackService = service<FeedbackHandle>("PulseFeedback", {
  notify() {},
  setPendingDelta() {},
  openPalette() {},
  toggleShortcuts() {},
});
