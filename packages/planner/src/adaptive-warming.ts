import type { ClientHydrationAccess, IvmClient } from "./client.js";
import type { DetailSweepOptions } from "./detail-sweep.js";
import { observeWarm } from "./warming-signals.js";

export type AdaptiveMode = "observe" | "auto";
export type AdaptiveSnapshot = ReturnType<ReturnType<typeof createAdaptiveSweep>["snapshot"]>;
type Bucket = "adjacent" | "near" | "far" | "other";
const bucket = (distance: number): Bucket => distance < 0 ? "other" :
  distance <= 3 ? "adjacent" : distance <= 12 ? "near" : "far";
const initial = () => ({ samples: 0, used: 0, probability: 0.5, cost: 0 });
const stats = () => ({ adjacent: initial(), near: initial(), far: initial(), other: initial() });
const smooth = (old: number, next: number) => old ? old * 0.8 + next * 0.2 : next;

export function networkHints() {
  const nav = typeof navigator !== "undefined" ? navigator as Navigator & {
    connection?: { effectiveType?: string; saveData?: boolean }; deviceMemory?: number;
  } : undefined;
  return {
    constrained: (nav?.deviceMemory ?? 8) <= 2 || /2g/.test(nav?.connection?.effectiveType ?? ""),
    paused: !!nav?.connection?.saveData || (typeof document !== "undefined" && document.hidden),
  };
}

/** Each instance covers one declared route family. Keys are ephemeral join
 * handles. Only four distance buckets and aggregate counts leave the binding. */
export function createAdaptiveSweep(
  client: IvmClient, mounts: ClientHydrationAccess["mounts"], view: string,
  scope: string, id: string, options: DetailSweepOptions, mode: AdaptiveMode,
  hints = networkHints,
) {
  const cap = options.maxBytes ?? Infinity;
  // The scheduler throttles measured traffic across all reads. Admit a detail
  // request only if its predicted cost also fits this binding's own allowance.
  const rate = options.maxBytesPerSecond ?? Infinity;
  let credit = rate, updated = Date.now(), estimatedBytes = 0;
  function available() {
    if (rate === Infinity) return rate;
    const now = Date.now();
    credit = Math.min(rate - reserved, credit + Math.max(0, now - updated) * rate / 1000);
    updated = now;
    return credit;
  }
  const baseline = Math.max(1, Math.ceil((options.targetBatchBytes ?? 2048 * options.batchSize) / options.batchSize));
  let cost = baseline, latency = 0, reserved = 0, spent = 0, transfers = 0, measured = 0;
  let visits = 0, hits = 0, partial = 0, hovers = 0, conversions = 0, failures = 0;
  let model = stats(), lastHover: { id: string; time: number } | undefined;
  let limit = options.maxRows, proposed = limit, reason = "collecting observations", adjusted = -Infinity;
  let epoch = 0;
  const cold = new Map<string, number>();
  const entries = new Map<string, Map<string, Bucket>>();
  type Reservation = { keys: Map<string, Bucket>; estimate: number; bytes?: number; cut?: string };
  const requests = new Map<string, Reservation>();
  const token = (project: unknown, keys: readonly unknown[]) => JSON.stringify([project, keys]);
  function outcome(b: Bucket, used: boolean) {
    const history = model[b];
    history.samples++;
    history.used += Number(used);
    history.probability = 0.85 * history.probability + 0.15 * Number(used);
  }
  function retire(cut: string) {
    for (const b of entries.get(cut)?.values() ?? []) outcome(b, false);
    entries.delete(cut);
    cold.delete(cut);
  }
  function reset() {
    epoch++;
    credit = rate;
    estimatedBytes = 0;
    model = stats();
    entries.clear();
    requests.clear();
    cold.clear();
    cost = baseline;
    latency = reserved = spent = transfers = measured = visits = hits = partial = hovers = conversions = failures = 0;
    limit = proposed = options.maxRows;
    adjusted = -Infinity;
    reason = "collecting observations";
    lastHover = undefined;
  }
  const unsubscribe = client.subscribeEvents(event => {
    if (event.type === "session:reset") return reset();
    if (event.type === "cut:dispose") return retire(event.cutId);
    if ((event.type !== "cut:frame" && event.type !== "cut:mount") || event.view !== view) return;
    const runtime = mounts.get(event.cutId);
    if (!runtime) return;
    const params = runtime.params(), keys = params[id];
    if (!keys?.length) return;
    if (event.type === "cut:frame") {
      const start = cold.get(event.cutId);
      if (start !== undefined) {
        latency = smooth(latency, Math.max(1, Date.now() - start));
        cold.delete(event.cutId);
      }
      if (!requests.size || runtime.foreground()) return;
      const request = requests.get(token(params[scope]?.[0], keys));
      if (!request) return;
      if (!request.cut) {
        request.cut = event.cutId;
        entries.set(event.cutId, request.keys);
      }
      if (event.payloadBytes !== undefined && request.cut === event.cutId) {
        request.bytes = (request.bytes ?? 0) + event.payloadBytes;
      }
      return;
    }
    if (keys.length !== 1) return;
    const key = String(keys[0]);
    visits++;
    if (lastHover?.id === key && Date.now() - lastHover.time < 5_000) conversions++;
    lastHover = undefined;
    const source = event.batchSource ?? event.cutId;
    const members = entries.get(source);
    if (event.batchSource || (event.fromPreload && runtime.detailPhase() === "confirmed" && runtime.coverage().freshness === "live")) {
      hits++;
      const b = members?.get(key);
      if (b) {
        outcome(b, true);
        members!.delete(key);
      }
    } else {
      if (runtime.detailHydrated()) partial++;
      cold.set(event.cutId, Date.now());
    }
  });
  const snapshot = () => ({
    view, mode, reason, limit, proposed, visits, hits, partial, hovers, conversions,
    unclaimedMembers: Array.from(entries.values()).reduce((n, keys) => n + keys.size, 0),
    coldMs: Math.round(latency), bytesPerRow: Math.ceil(cost), payloadBytes: measured,
    estimatedBytes, transfers, failures, reserved, spent, remainingBytes: Number.isFinite(cap) ? Math.max(0, cap - spent - reserved) : undefined,
    buckets: Object.fromEntries(Object.entries(model).map(([k, v]) => [k, { ...v }])),
  });
  const stop = observeWarm(client, { view, snapshot, hover(key) {
    hovers++;
    lastHover = { id: key, time: Date.now() };
  } });
  function cancel() {
    epoch++;
    // Released jobs may already be in transit. Keep their debit across route changes.
    available();
    for (const { bytes, estimate } of requests.values()) {
      if (bytes === undefined) continue;
      measured += bytes;
      credit -= Math.max(0, bytes - estimate);
    }
    reserved = spent = 0;
    requests.clear();
  }
  function begin() {
    cancel();
    const values = Object.values(model);
    const count = values.reduce((n, b) => n + b.samples, 0);
    const used = values.reduce((n, b) => n + b.used, 0);
    const { constrained, paused } = hints();
    // Change lookahead only at pass boundaries, never cancel foreground work.
    if (paused || constrained) {
      proposed = paused ? 0 : Math.min(options.maxRows, options.batchSize);
      reason = paused ? "hidden or data saver" : "limited network or memory";
      adjusted = -Infinity;
    } else if (Date.now() - adjusted >= 5000) {
      const waste = count >= 8 && used / count < 0.25;
      const expensive = cost > 2 * baseline && latency < 200;
      const abandoned = hovers >= 8 && conversions / hovers < 0.1 && hits < visits / 2;
      const reduce = waste || (transfers >= 4 && (expensive || abandoned)) || (failures >= 3 && failures > transfers / 2);
      proposed = reduce ? Math.max(1, Math.floor((proposed || options.maxRows) / 2))
        : Math.min(options.maxRows, (proposed || options.maxRows) + options.batchSize);
      reason = reduce ? "low adoption or high cost" : count >= 8 ? "useful prefetches" : "collecting observations";
      adjusted = Date.now();
    }
    limit = mode === "auto" && !paused ? proposed : options.maxRows;
    return limit;
  }
  function score(distance: number) {
    const b = model[bucket(distance)];
    return b.samples < 8 ? 0 : b.probability * (latency || 1) / (b.cost || cost);
  }
  return {
    begin, snapshot, cancel,
    setMode(next: AdaptiveMode) {
      mode = next;
      return limit = mode === "auto" && proposed ? proposed : options.maxRows;
    },
    farFirst() {
      return mode === "auto" && model.near.samples >= 8 && model.far.samples >= 8 &&
        score(13) > score(4) * 1.25;
    },
    capacity() {
      const budget = cap - spent - reserved;
      const bytes = available();
      if (budget < Math.ceil(cost)) reason = "pass byte budget";
      else if (bytes < Math.ceil(cost)) reason = "detail rate limit";
      return Math.max(0, Math.floor(Math.min(budget, bytes) / Math.ceil(cost)));
    },
    delay(rows = 1) {
      const bytes = rows * Math.ceil(cost);
      if (bytes <= Math.min(rate - reserved, cap - spent - reserved)) {
        return Math.min(2_147_483_647, Math.ceil((bytes - available()) * 1000 / rate));
      }
    },
    reserve(project: string, keys: readonly string[], distances: readonly number[]) {
      const name = token(project, keys), pass = epoch, estimate = keys.length * Math.ceil(cost);
      const request: Reservation = { estimate, keys: new Map(keys.map((key, i) => [key, bucket(distances[i]!)])) };
      requests.set(name, request);
      credit = available() - estimate;
      reserved += estimate;
      return (completed: boolean, estimated?: number) => {
        if (epoch !== pass || !requests.delete(name)) return;
        available();
        reserved -= estimate;
        const bytes = request.bytes ?? (estimated || estimate);
        spent += bytes;
        credit += estimate - bytes;
        if (request.bytes === undefined) estimatedBytes += bytes;
        if (request.bytes !== undefined) measured += request.bytes;
        if (!completed) { failures++; return; }
        if (!request.cut) return;
        transfers++;
        cost = smooth(cost, bytes / keys.length);
        for (const b of new Set(request.keys.values())) model[b].cost = smooth(model[b].cost, bytes / keys.length);
      };
    },
    paused() { return mode === "auto" && hints().paused; },
    dispose() { stop(); unsubscribe(); reset(); },
  };
}
