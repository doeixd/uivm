import { service, type IvmClient } from "@doeixd/uivm/client";
import type { IvmRouter } from "@doeixd/uivm/router";
import type { pulseRoutes } from "../shared/routes.js";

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

export const ClientService = service<IvmClient>("PulseClient");
export const RouterService = service<PulseRouter>("PulseRouter");
export const AppControlsService = service<AppControls>("AppControls");
export const FeedbackService = service<FeedbackHandle>("PulseFeedback", {
  notify() {},
  openPalette() {},
  toggleShortcuts() {},
});
