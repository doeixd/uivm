import {
  createLatency,
  delayControl,
  type ControlMiddleware,
  type LatencyController,
  type LatencyOptions,
} from "@doeixd/uivm/pipeline";

import { sessionClientIdOf } from "./demo-session.js";

// Holding cleanup POSTs for two seconds can occupy the last HTTP/1.1
// connection during reload. Only skip latency for pure bookkeeping batches.
export function pulseControlDelay(latency: LatencyController): ControlMiddleware {
  const delayed = delayControl(latency, { lane: ctx => sessionClientIdOf(ctx.session), bypass: isDelayAction });
  return (ctx, next) => ctx.messages.length && ctx.messages.every(m =>
    m.type === "unsubscribe" || m.type === "setPriority")
    ? next() : delayed(ctx, next);
}

export const PULSE_MAX_DELAY_MS = 2000;

export function clampPulseDelayMs(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(PULSE_MAX_DELAY_MS, Math.round(n));
}

export function isDelayAction(message: unknown): boolean {
  if (!message || typeof message !== "object") return false;
  const msg = message as {
    readonly type?: unknown;
    readonly action?: unknown;
    readonly name?: unknown;
  };
  return (
    msg.type === "action" &&
    (msg.action === "demo.setApiDelay" || msg.name === "demo.setApiDelay")
  );
}

export function createPulseLatency(options?: LatencyOptions): LatencyController {
  return createLatency({
    maxDelayMs: PULSE_MAX_DELAY_MS,
    maxPendingPerLane: 64,
    maxPendingTotal: 512,
    maxLanes: 500,
    idleTtlMs: 30 * 60_000,
    ...options,
  });
}
