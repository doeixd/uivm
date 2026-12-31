import { service, type IvmClient } from "@doeixd/uivm/client";
import type { IvmRouter } from "@doeixd/uivm/router";
import type { pulseRoutes } from "../shared/routes.js";
import {
  NOOP_WARMING_COORDINATOR,
  type IssueWarmingCoordinator,
} from "./issue-warming.js";

export type PulseRouter = IvmRouter<typeof pulseRoutes>;

export interface AppControls {
  setOnline(online: boolean): void;
  setRole(role: "admin" | "member"): Promise<void>;
  setApiDelay?(delayMs: number): Promise<void>;
}

export interface FeedbackHandle {
  notify(kind: "error" | "success" | "info", message: string): void;
  openPalette(): void;
  toggleShortcuts(): void;
}

export const ProjectNameService = service<(id: string) => string | undefined>("ProjectName", () => undefined);
export const ClientService = service<IvmClient>("PulseClient");
export const RouterService = service<PulseRouter>("PulseRouter");
export const AppControlsService = service<AppControls>("AppControls");
export const FeedbackService = service<FeedbackHandle>("PulseFeedback", {
  notify() {},
  openPalette() {},
  toggleShortcuts() {},
});
export const WarmingService = service<IssueWarmingCoordinator>(
  "PulseWarming",
  NOOP_WARMING_COORDINATOR,
);

export type { IssueWarmingCoordinator };

/** Keep a control's writes ordered even after a rejected action. */
export function orderedControl() {
  let tail = Promise.resolve();
  return <T>(run: () => PromiseLike<T>) => {
    const result = tail.then(run);
    tail = result.then(() => {}, () => {});
    return result;
  };
}

/** Keep offline writes scoped to one demo identity across reloads. */
export function demoClientId(): string {
  const fresh = "p-" + crypto.getRandomValues(new Uint32Array(4)).join("-");
  try {
    const id = sessionStorage.getItem("pulse:client") || fresh;
    sessionStorage.setItem("pulse:client", id);
    return id;
  } catch { return fresh; }
}
