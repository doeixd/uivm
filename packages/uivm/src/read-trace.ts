import type { IvmClient, Params, QueryCoverage, ViewDef } from "@doeixd/uivm-planner/client";

type Evidence = Pick<QueryCoverage, "state" | "source" | "freshness" | "missing" | "pendingCutId">;

/** A recommendation only. Neither an authorization check nor a lease. */
export function planRead({ state, source, freshness, missing, pendingCutId }: Evidence) {
  const decision = (action: "adopt" | "join" | "seed" | "subscribe", reason: string) =>
    ({ action, reason, state, source, freshness, missing: [...missing] } as const);
  if (state === "failed") return decision("subscribe", "failed read");
  if (pendingCutId || (source === "exact" && state === "loading")) return decision("join", "exact read in flight");
  if (freshness === "live") {
    if (source === "exact" && (state === "empty" || state === "complete"))
      return decision("adopt", state === "empty" ? "confirmed empty" : "confirmed exact");
    if (source === "batch" && state === "complete")
      return decision("seed", "confirmed batch member");
  }
  if (state === "absent") return decision("subscribe", "no coverage");
  if (source === "hydration") return decision("subscribe", "preview needs confirmation");
  if (source === "projection" || source === "composition")
    return decision("subscribe", "preview fields only");
  return decision("subscribe", freshness === "stale" ? "stale source" : "incomplete source");
}

type Stage = "mount" | "frame" | "visible" | "editable" | "complete";
type Trace = {
  id: number;
  generation: number;
  decision: ReturnType<typeof planRead>;
  observed?: "batch" | "preload" | "mount" | "params";
  ms: Partial<Record<Stage, number>>;
  frames: number;
  measuredBytes: number;
  unmeasuredFrames: number;
  outcome: "active" | "finished" | "cancelled";
};
type Scalar = string | number | boolean;

/** One active destination per recorder. Supply every parameter as a scalar.
 * Events are correlated in memory. Snapshots omit parameters, cut IDs and rows. */
export function createReadTracer(client: IvmClient, options: { limit?: number; now?: () => number } = {}) {
  const limit = options.limit ?? 32;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256) throw new RangeError("Invalid trace limit");
  const now = options.now ?? (() => performance.now());
  const history: Trace[] = [];
  let generation = 0, sequence = 0, disposed = false;
  let active: {
    trace: Trace; started: number; view: ViewDef<any, any>;
    matches(params: Params): boolean; cut?: string;
  } | undefined;
  function mark(stage: Stage) {
    if (active) active.trace.ms[stage] ??= Math.max(0, now() - active.started);
  }
  function cancel() {
    if (active) active.trace.outcome = "cancelled";
    active = undefined;
  }
  function reset() {
    cancel();
    generation++;
    history.length = 0;
  }
  const off = client.subscribeEvents(e => {
    if (e.type === "session:reset") return reset();
    if (!active || !("cutId" in e)) return;
    if (e.type === "cut:mount" || e.type === "cut:params") {
      if (e.view !== active.view.name || (e.type === "cut:mount" && e.plan !== active.view.plan)) return;
      if (!active.matches(e.params)) {
        if (active.cut === e.cutId) cancel();
        return;
      }
      if (active.trace.observed && active.cut !== e.cutId) return;
      active.cut = e.cutId;
      active.trace.observed = e.type === "cut:params" ? "params" :
        e.batchSource ? "batch" : e.fromPreload ? "preload" : "mount";
      mark("mount");
    } else if (e.cutId === active.cut) {
      if (e.type === "cut:dispose") cancel();
      if (e.type !== "cut:frame") return;
      mark("frame");
      active.trace.frames++;
      if (e.payloadBytes === undefined) active.trace.unmeasuredFrames++;
      else active.trace.measuredBytes += e.payloadBytes;
    }
  });
  return {
    begin(view: ViewDef<any, any>, params: Readonly<Record<string, Scalar>> = {}) {
      if (disposed) throw new Error("Read tracer disposed");
      const started = now();
      const keys = new Set<string>();
      const expected = view.plan.params.map(({ key, column }) => {
        const name = Object.hasOwn(params, key) ? key : column;
        const value = params[name];
        if (!Object.hasOwn(params, name) || !(typeof value === "string" || typeof value === "boolean" ||
            (typeof value === "number" && Number.isFinite(value)))) throw new TypeError("Missing scalar " + key);
        keys.add(name);
        return { key, value };
      });
      if (Object.keys(params).some(k => !keys.has(k))) throw new TypeError("Unexpected trace parameter");
      const coverage = client.coverage(view, params);
      cancel();
      const trace: Trace = { id: ++sequence, generation, decision: planRead(coverage), ms: {},
        outcome: "active", frames: 0, measuredBytes: 0, unmeasuredFrames: 0 };
      if (history.length === limit) history.shift();
      history.push(trace);
      const cut = coverage.pendingCutId ?? (coverage.source === "exact" ? coverage.cutId : undefined);
      active = { trace, view, started, ...(cut && { cut }),
        matches: p => expected.every(({ key, value }) => p[key]?.length === 1 && p[key]![0] === value),
      };
      return {
        mark(stage: "visible" | "editable") { if (active?.trace === trace) mark(stage); },
        finish() {
          if (active?.trace !== trace) return;
          mark("complete");
          trace.outcome = "finished";
          active = undefined;
        },
        cancel() { if (active?.trace === trace) cancel(); },
      };
    },
    snapshot: () => structuredClone(history),
    dispose() { if (!disposed) { disposed = true; off(); reset(); } },
  };
}
