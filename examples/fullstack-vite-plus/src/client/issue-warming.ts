import type { IvmClient } from "@doeixd/uivm/client";
import type { PulseRouter } from "./services.js";

interface Navigation {
  clear(options: { cooldownMs: number }): void;
  dispose(): void;
}

/** Pulse owns keyboard repeat and the cache button across route changes.
 * Per-view timers, demand and leases belong to bindListDetail. */
export interface IssueWarmingCoordinator {
  readonly enabled: boolean;
  attach(nav: Navigation): () => void;
  shouldAllowStepRepeat(isRepeat: boolean, intervalMs?: number): boolean;
  onClearCache(cooldownMs?: number): void;
  dispose(): void;
}

export const NOOP_WARMING_COORDINATOR: IssueWarmingCoordinator = {
  enabled: false,
  attach: nav => () => nav.dispose(),
  shouldAllowStepRepeat: () => true,
  onClearCache() {},
  dispose() {},
};

export function createIssueWarmingCoordinator(client: IvmClient, _router: PulseRouter): IssueWarmingCoordinator {
  const bindings = new Set<Navigation>();
  let cooldownUntil = 0;
  let lastStep = -Infinity;
  const onClearCache = (cooldownMs = 750) => {
    cooldownUntil = Date.now() + cooldownMs;
    for (const nav of bindings) nav.clear({ cooldownMs });
  };
  const unsubscribe = client.subscribeEvents(event => {
    if (event.type === "session:reset") onClearCache();
  });
  return {
    enabled: true,
    attach(nav) {
      bindings.add(nav);
      const remaining = cooldownUntil - Date.now();
      if (remaining > 0) nav.clear({ cooldownMs: remaining });
      return () => { bindings.delete(nav); nav.dispose(); };
    },
    shouldAllowStepRepeat(repeat, intervalMs = 85) {
      const now = Date.now();
      if (repeat && now - lastStep < intervalMs) return false;
      lastStep = now;
      return true;
    },
    onClearCache,
    dispose() {
      unsubscribe();
      for (const nav of bindings) nav.dispose();
      bindings.clear();
    },
  };
}
