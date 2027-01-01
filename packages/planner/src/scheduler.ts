/**
 * Priority-aware background preload scheduler with cooperative pause/resume,
 * negotiated chunked expansion (`scheduledWindowsV1`), foreground holds,
 * instant foreground promotion, LRU warm cache eviction, and passive DevTools telemetry.
 */
import {
  createLiveValue,
  type DeltaFrame,
  type LiveValue,
  type Priority,
  type WindowReadyMeta,
} from "@doeixd/uivm-core";
import type { Params } from "./plan.js";
import type { ViewDef } from "./query.js";
import { batchIdentity } from "./projection-metadata.js";

export type { Priority, WindowReadyMeta };

export type WarmState =
  | "queued"
  | "running"
  | "suspended"
  | "completed"
  | "promoted"
  | "cancelled"
  | "failed";

export type WarmReason =
  | "manual"
  | "foreground"
  | "offline"
  | "hidden"
  | "budget"
  | "backpressure"
  | "capability";

export interface WarmStatus {
  readonly state: WarmState;
  readonly reason?: WarmReason;
  readonly loadedRows: number;
  readonly targetRows?: number;
  readonly chunks: number;
  readonly bytes?: number;
  readonly inFlight: boolean;
  readonly hasMore?: boolean;
}

export class WarmError extends Error {
  readonly code: WarmReason | "aborted" | "deadline" | "disposed" | "unknown";

  constructor(code: WarmError["code"], message: string) {
    super(message);
    this.name = "WarmError";
    this.code = code;
  }
}

export type WarmResult =
  | { readonly state: "completed"; readonly reason: "target" | "exhausted" | "budget" }
  | { readonly state: "promoted" }
  | { readonly state: "cancelled"; readonly reason: string }
  | { readonly state: "failed"; readonly error: WarmError };

export type DemandReason = "viewport" | "adjacent" | "hover" | "focus" | "touch" | "small-list" |
  "predicted" | "route" | "index" | "sweep" | "intent" | "manual";

export interface PreloadOptions {
  readonly demandReason?: DemandReason;
  readonly ttlMs?: number;
  readonly priority?: Priority;
  readonly strategy?: "eager" | "expand";
  readonly chunkSize?: number;
  readonly maxRows?: number;
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
  readonly fallback?: "eager" | "error";
}

export interface ScheduledPreloadOptions extends PreloadOptions {
  readonly priority?: Priority;
  readonly strategy?: "eager" | "expand";
  readonly chunkSize?: number;
  readonly maxRows?: number;
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
  readonly fallback?: "eager" | "error";
}

export interface PreloadHandle {
  (): void;
  readonly id: string;
  readonly status: LiveValue<WarmStatus>;
  /** Physical subscription shared by scheduled jobs, when dispatched. */
  cutId?(): string | undefined;
  pause(): void;
  /** Raise this consumer's priority without creating a second job. */
  promote(priority?: Priority): void;
  /** Change either direction. The highest active owner still wins. */
  setPriority(priority: Priority): void;
  /** Release this consumer only. Other owners retain their interest. */
  release(): void;
  resume(): void;
  cancel(reason?: string): void;
  readonly done: Promise<WarmResult>;
}

export interface ViewCoverage {
  readonly confirmedRows: number;
  readonly targetRows?: number;
  readonly hasMore: boolean;
  readonly complete: boolean;
  readonly freshness: "live" | "warming" | "stale";
  readonly partial: boolean;
}

export interface PriorityScopeHandle {
  readonly id: string;
  readonly priority: Priority;
  readonly active: boolean;
  release(): void;
}

export interface SchedulerClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  requestIdleCallback?(
    fn: (deadline: { readonly didTimeout: boolean; timeRemaining(): number }) => void,
  ): unknown;
  cancelIdleCallback?(handle: unknown): void;
}

export interface ClientSchedulerConfig {
  readonly clock?: SchedulerClock;
  readonly background?: {
    /** Only unwindowed primary-key equality reads from these views may share an IN request. */
    readonly batch?: { readonly views: readonly ViewDef<any, any>[]; readonly maxKeys: number };
    readonly concurrency?: number;
    readonly chunkSize?: number;
    readonly resumeDelayMs?: number;
    readonly maxBytesPerSecond?: number;
    readonly maxBufferedBytes?: number;
  };
  readonly idle?: {
    readonly pauseWhenHidden?: boolean;
    readonly respectSaveData?: boolean;
  };
  readonly cache?: {
    readonly maxViews?: number;
    readonly maxBytes?: number;
    readonly eviction?: "lru";
  };
}

export interface SchedulerJobSnapshot {
  readonly demandReason?: DemandReason;
  readonly id: string;
  readonly view: string;
  readonly paramsRedacted: true;
  readonly requestedPriority: Priority;
  readonly effectivePriority: Priority;
  readonly strategy: "eager" | "expand";
  readonly status: WarmStatus;
  readonly requestedLimit?: number;
  readonly confirmedLimit?: number;
  readonly cutId?: string;
  readonly promotionReason?: string;
  readonly queuedAt: number;
  readonly lastTransitionAt: number;
}

export interface SchedulerTraceEntry {
  readonly timestamp: number;
  readonly jobId: string;
  readonly view: string;
  readonly event:
    | "queued"
    | "dispatched"
    | "confirmed"
    | "suspended"
    | "resumed"
    | "promoted"
    | "demoted"
    | "completed"
    | "cancelled"
    | "failed"
    | "evicted";
  readonly reason?: string;
  readonly cutId?: string;
  readonly requestId?: number;
}

export interface SchedulerInspectSnapshot {
  readonly activeHoldReasons: readonly string[];
  readonly holdCount: number;
  readonly inFlightCount: number;
  readonly capabilities: readonly string[];
  readonly jobs: readonly SchedulerJobSnapshot[];
  readonly metrics: {
    readonly prefetchedBytesUsed: number;
    readonly prefetchedBytesWasted: number;
    readonly totalBytesMeasured: number;
    readonly promotions: number;
    readonly evictions: number;
    readonly totalQueueDelayMs: number;
    readonly completedJobs: number;
  };
  readonly cache: {
    readonly parkedViews: number;
    readonly maxViews: number;
    readonly estimatedBytes: number;
    readonly maxBytes: number;
  };
  readonly trace: readonly SchedulerTraceEntry[];
}

export const SCHEDULED_WINDOWS_CAPABILITY = "scheduledWindowsV1" as const;

const PRIO_RANK: Record<Priority, number> = { critical: 3, "user-visible": 2, background: 1, idle: 0 };

export function priorityRank(priority: Priority): number {
  return PRIO_RANK[priority];
}

export function maxPriority(a: Priority, b: Priority): Priority {
  return priorityRank(a) >= priorityRank(b) ? a : b;
}

export function isForegroundPriority(priority: Priority): boolean {
  return priority === "critical" || priority === "user-visible";
}

export function isScheduledPreloadOptions(o: PreloadOptions | undefined): boolean {
  return Boolean(
    o &&
      (o.priority !== undefined ||
        o.demandReason !== undefined ||
        o.strategy !== undefined ||
        o.chunkSize !== undefined ||
        o.maxRows !== undefined ||
        o.signal !== undefined ||
        o.deadlineMs !== undefined ||
        o.fallback !== undefined),
  );
}

function estBytes(v: unknown, d = 0): number {
  if (v == null) return 4;
  const t = typeof v;
  if (t === "string") return (v as string).length + 2;
  if (t !== "object") return t === "boolean" ? 5 : t === "number" || t === "bigint" ? 6 : 0;
  if (d >= 8) return 16;
  let n = 2;
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) n += estBytes(v[i], d + 1) + 1;
  } else {
    for (const k in v as Record<string, unknown>) {
      if (!Object.hasOwn(v, k)) continue;
      const x = (v as Record<string, unknown>)[k];
      if (x !== undefined && typeof x !== "function") n += k.length + 4 + estBytes(x, d + 1);
    }
  }
  return n;
}

function deltaBytes(d: DeltaFrame["deltas"][number]): number {
  let n = 42 + estBytes(d.value);
  for (const s of d.path) n += s.length + 3;
  return n;
}

export function estimateFrameBytes(frame: DeltaFrame): number {
  let n = 48 + frame.cutId.length + (frame.windowReady ? 64 : 0);
  for (const d of frame.deltas) n += deltaBytes(d);
  if (frame.capabilities) for (const c of frame.capabilities) n += c.length + 3;
  return n;
}

function retainedDeltaBytes(frame: DeltaFrame): number {
  let n = 0;
  for (const d of frame.deltas) {
    const b = deltaBytes(d);
    n += d.weight < 0 ? -b : b;
  }
  return n > 0 ? n + 48 + frame.cutId.length + (frame.windowReady ? 64 : 0) : n;
}

const normPosInt = (n: number): number => Math.max(1, Math.floor(n));
const delIf = <K, V>(m: Map<K, V>, k: K, v: V): void => {
  if (m.get(k) === v) m.delete(k);
};

export function compactObj<T extends Record<string, unknown>>(o: T): T {
  for (const k in o) if (o[k] === undefined) delete o[k];
  return o;
}

const gIdle = globalThis as unknown as {
  requestIdleCallback?: (cb: (d: { didTimeout: boolean; timeRemaining(): number }) => void) => unknown;
  cancelIdleCallback?: (h: unknown) => void;
};

export const defaultSchedulerClock: SchedulerClock = {
  now: () => Date.now(),
  setTimeout(fn, ms) {
    const t = setTimeout(fn, ms);
    (t as { unref?: () => void }).unref?.();
    return t;
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  ...(typeof gIdle.requestIdleCallback === "function"
    ? {
        requestIdleCallback: (fn) => gIdle.requestIdleCallback!(fn),
        cancelIdleCallback: (h) => gIdle.cancelIdleCallback?.(h),
      }
    : {}),
};

/** Host interface implemented by `ClientRuntime` so `PreloadScheduler` stays decoupled. */
export interface SchedulerCutRuntime {
  readonly cutId: string;
  readonly view: ViewDef<any, any>;
  readonly remote: boolean;
  readonly hasPrivateParamsMirror?: boolean;
  params(): Params;
  getParamEpoch(): number;
  confirmedRowCount(): number;
  windowLimit(): number | undefined;
  confirmedWindowState?(): {
    readonly confirmedLimit?: number;
    readonly hasMore: boolean;
    readonly hasConfirmedFrame: boolean;
    readonly exhausted: boolean;
  };
  pendingWindow?(): { readonly requestId: number; readonly requestedLimit: number; readonly priority: Priority } | undefined;
  promotePendingWindow?(priority: Priority): void;
  nextWindowRequestId(): number;
  requestWindowLimit(limit: number, requestId: number, priority: Priority): void;
  requestHiddenWindowLimit?(limit: number, requestId: number, priority: Priority): void;
  sendPriority(priority: Priority): void;
  dispose(): void;
}

export interface SchedulerHost {
  isOnline(): boolean;
  createWarmRuntime(
    view: ViewDef<any, any>,
    params: Params,
    options: {
      readonly priority: Priority;
      readonly window?: { readonly requestId: number; readonly limit: number };
    },
  ): SchedulerCutRuntime;
  hasForegroundLease(cutId: string): boolean;
  hasForegroundRead?(view: ViewDef<any, any>, params: Params): boolean;
  canonicalKey(viewName: string, params: Params): string;
}

export type AdoptionOutcome =
  | { readonly kind: "none" }
  | { readonly kind: "promoted-queued" }
  | {
      readonly kind: "adopted-runtime";
      readonly runtime: SchedulerCutRuntime;
      readonly confirmedLimit?: number;
      readonly requestedLimit?: number;
      readonly hasMore?: boolean;
      readonly exhausted: boolean;
      readonly inFlightRequestId?: number;
      readonly hadInFlightBackgroundWindow?: boolean;
      readonly wasParked: boolean;
    };

interface Grant {
  readonly id: number;
  readonly reqId: number;
  readonly rLim?: number;
  readonly prevLim?: number;
  readonly epoch: number;
  readonly init: boolean;
  readonly win: boolean;
}

interface CutRec {
  members?: readonly string[];
  readonly k: string;
  readonly v: ViewDef<any, any>;
  readonly p: Params;
  readonly gen: number;
  readonly brw?: boolean;
  rt?: SchedulerCutRuntime;
  readonly jobs: Set<JobRec>;
  fl?: Grant;
  cLim?: number;
  confirmedAtPark?: number;
  rLim?: number;
  cRows: number;
  more?: boolean;
  exh: boolean;
  ch: number;
  b: number;
  tb?: number;
  prio: Priority;
  sPrio?: Priority;
  prom: boolean;
  pk: boolean;
  pkT?: unknown;
  pkExp?: number;
  maxTtl: number;
  disp: boolean;
  idleH?: { readonly h: unknown; readonly api: boolean };
}

interface JobRec {
  readonly demandReason?: DemandReason;
  readonly id: string;
  cut: CutRec;
  readonly v: ViewDef<any, any>;
  readonly rPrio: Priority;
  ePrio: Priority;
  strat: "eager" | "expand";
  readonly chunk?: number;
  readonly tgt?: number;
  readonly ttl: number;
  readonly fb: "eager" | "error";
  paused: boolean;
  done: boolean;
  readonly qAt: number;
  lAt: number;
  pRsn?: string;
  dlT?: unknown;
  abOff?: () => void;
  st: WarmStatus;
  readonly stL: Set<(s: WarmStatus) => void>;
  res: (r: WarmResult) => void;
}

interface HoldRec {
  readonly rsn: string;
  readonly prio: Priority;
  readonly wp: boolean;
}

interface Destination {
  syncDemand(): void;
}

const MAX_TRACE = 128;
const NO_WIN = `Server does not support "${SCHEDULED_WINDOWS_CAPABILITY}".`;
const REASONS = new Set<string>(["manual", "foreground", "offline", "hidden", "budget", "backpressure", "capability"]);

export interface PreloadScheduler {
  navigating(target?: Destination, pending?: boolean): boolean;
  readonly generation: number;
  readonly parkedCount: number;
  isUnadoptedWarmCut(cutId: string): boolean;
  useBatch(cutId: string): void;
  retainBatch(cutId: string, ttl?: number): boolean;
  isParkedCut(cutId: string): boolean;
  recordServerCapabilities(capabilities: readonly string[] | undefined): void;
  noteScheduledWindowsSupported(): void;
  isScheduledWindowsUnsupported(): boolean;
  acquireHold(reason: string, priority?: Priority, isWithPriority?: boolean): () => void;
  enterPriorityScope(priority: Priority): PriorityScopeHandle;
  withPriority<T>(priority: Priority, fn: () => T): T;
  onOnlineChange(online: boolean): void;
  createSettledHandle(
    view: ViewDef<any, any>,
    state: "completed" | "cancelled" | "failed",
    result: WarmResult,
    reason?: WarmReason,
    targetRows?: number,
  ): PreloadHandle;
  schedulePreload(view: ViewDef<any, any>, params: Params, options?: PreloadOptions): PreloadHandle;
  scheduleMountedWarm(
    runtime: SchedulerCutRuntime,
    options: {
      readonly maxRows: number;
      readonly chunkSize?: number;
      readonly priority?: Priority;
      readonly signal?: AbortSignal;
    },
  ): PreloadHandle;
  onControlError(cutId: string, message: string): void;
  onFrameApplied(cutId: string, frame: DeltaFrame): void;
  adoptForMount(
    view: ViewDef<any, any>,
    params: Params,
    options?: { readonly requirePrivateParamsMirror?: boolean },
  ): AdoptionOutcome;
  parkRuntime(
    runtime: SchedulerCutRuntime,
    ttlMs: number,
    maxParkedOverride?: number,
    confirmedMeta?: {
      readonly confirmedLimit?: number;
      readonly requestedLimit?: number;
      readonly hasMore?: boolean;
      readonly exhausted?: boolean;
      readonly bytes?: number;
    },
  ): void;
  cancelBorrowedCut(cutId: string, reason: string): void;
  unregisterCut(cutId: string): void;
  resetSession(reason?: "session-reset" | "resync" | "disposed"): void;
  dispose(): void;
  inspect(): SchedulerInspectSnapshot;
}

function createSchedulerImpl(host: SchedulerHost, cfg: ClientSchedulerConfig = {}): PreloadScheduler {
  const clk = cfg.clock ?? defaultSchedulerClock;
  const integer = (n: number | undefined, fallback: number, min = 1) =>
    n !== undefined && Number.isFinite(n) ? Math.max(min, Math.floor(n)) : fallback;
  const bgConc = integer(cfg.background?.concurrency, 1);
  const defChunk = integer(cfg.background?.chunkSize, 25);
  const resDelay = integer(cfg.background?.resumeDelayMs, 150, 0);
  const maxBps = cfg.background?.maxBytesPerSecond && cfg.background.maxBytesPerSecond > 0 ? cfg.background.maxBytesPerSecond : Infinity;
  const maxBuf = cfg.background?.maxBufferedBytes && cfg.background.maxBufferedBytes > 0 ? cfg.background.maxBufferedBytes : Infinity;
  const pauseHidden = cfg.idle?.pauseWhenHidden ?? true;
  const respectSave = cfg.idle?.respectSaveData ?? true;
  const maxViews = integer(cfg.cache?.maxViews, 12);
  const maxCacheB = cfg.cache?.maxBytes && cfg.cache.maxBytes > 0 ? cfg.cache.maxBytes : 32_000_000;

  let gen = 0, jobSeq = 0, holdSeq = 0, grantSeq = 0, disposed = false, pumpSched = false;
  let resT: unknown, refT: unknown, visOff: (() => void) | undefined;
  let lastRef = clk.now();
  let tokens = Number.isFinite(maxBps) ? Math.max(maxBps, 64_000) : Infinity;
  let caps: Set<string> | undefined;
  let winUnsup = false;
  let bUsed = 0, bWaste = 0, bTotal = 0, promos = 0, evicts = 0, qDelay = 0, doneJobs = 0;

  const active = new Map<string, CutRec>();
  const members = new Map<string, CutRec>();
  const batchKeys = new Map<ViewDef<any, any>, string>();
  const batching = cfg.background?.batch;
  if (batching && Number.isSafeInteger(batching.maxKeys) && batching.maxKeys > 1) {
    for (const view of batching.views) {
      const key = batchIdentity(view.plan);
      if (key) batchKeys.set(view, key.key);
    }
  }
  const byId = new Map<string, CutRec>();
  const borrowed = new Map<string, CutRec>();
  const parked = new Map<string, CutRec>();
  const queue: CutRec[] = [];
  const jobs = new Map<string, JobRec>();
  const holds = new Map<string, HoldRec>();
  const destinations = new Set<Destination>();
  let navigation = 0, session = 0;
  const bgGrants = new Map<number, Grant>();
  const trace: SchedulerTraceEntry[] = [];

  const isHidden = () => pauseHidden && typeof document !== "undefined" && document.visibilityState === "hidden";
  const isSaveData = () =>
    respectSave &&
    (globalThis.navigator as { readonly connection?: { readonly saveData?: boolean } } | undefined)?.connection?.saveData === true;
  const isWinUnsup = () => winUnsup || (caps !== undefined && !caps.has(SCHEDULED_WINDOWS_CAPABILITY));
  const expandCapErr = (v: ViewDef<any, any>, allowEager: boolean) =>
    v.plan.serverAggregate || (v as { opaque?: boolean }).opaque === true
      ? `View "${v.name}" does not support "expand".`
      : isWinUnsup() && !allowEager
        ? NO_WIN
        : undefined;

  const pushTrace = (e: Omit<SchedulerTraceEntry, "timestamp">) => {
    if (trace.length >= MAX_TRACE) trace.shift();
    trace.push({ timestamp: clk.now(), ...e });
  };
  const traceJob = (j: JobRec, event: SchedulerTraceEntry["event"], reason?: string, requestId?: number) =>
    pushTrace(compactObj({ jobId: j.id, view: j.v.name, event, reason, cutId: j.cut.rt?.cutId, requestId }) as Omit<SchedulerTraceEntry, "timestamp">);

  const mkStatus = (
    j: JobRec,
    state: WarmState,
    inFlight: boolean,
    reason?: WarmReason,
    o?: { readonly chunks?: number; readonly bytes?: number; readonly hasMore?: boolean },
  ): WarmStatus => {
    const c = j.cut;
    const b = o?.bytes ?? c.b;
    return compactObj({
      state,
      reason,
      loadedRows: c.cRows,
      targetRows: j.tgt,
      chunks: o?.chunks ?? c.ch,
      bytes: b > 0 || o?.bytes !== undefined ? b : undefined,
      inFlight,
      hasMore: o && "hasMore" in o ? o.hasMore : c.more,
    }) as WarmStatus;
  };

  const setSt = (j: JobRec, next: WarmStatus) => {
    const p = j.st;
    if (
      p.state === next.state && p.reason === next.reason && p.loadedRows === next.loadedRows &&
      p.targetRows === next.targetRows && p.chunks === next.chunks && p.bytes === next.bytes &&
      p.inFlight === next.inFlight && p.hasMore === next.hasMore
    ) return;
    j.st = next;
    j.lAt = clk.now();
    for (const l of [...j.stL]) try { l(next); } catch { /* ignore */ }
  };

  const clrPkT = (c: CutRec) => {
    if (c.pkT !== undefined) {
      clk.clearTimeout(c.pkT);
      c.pkT = undefined;
    }
  };
  const deq = (c: CutRec) => {
    const i = queue.indexOf(c);
    if (i >= 0) queue.splice(i, 1);
  };
  const relGrant = (c: CutRec): Grant | undefined => {
    const g = c.fl;
    c.fl = undefined;
    if (g) bgGrants.delete(g.id);
    return g;
  };
  const isOwned = (c: CutRec) => (c.brw ? Boolean(c.rt && borrowed.get(c.rt.cutId) === c) : active.get(c.k) === c);

  const clrIdle = (c: CutRec) => {
    const p = c.idleH;
    if (!p) return;
    c.idleH = undefined;
    if (p.api && clk.cancelIdleCallback) clk.cancelIdleCallback(p.h);
    else clk.clearTimeout(p.h);
    if (!c.disp && !c.prom && !c.fl && c.jobs.size > 0 && c.gen === gen && isOwned(c) && !queue.includes(c)) {
      queue.push(c);
    }
  };
  const clrAllIdle = () => {
    for (const c of active.values()) clrIdle(c);
    for (const c of borrowed.values()) clrIdle(c);
  };
  const clrResT = () => {
    if (resT !== undefined) {
      clk.clearTimeout(resT);
      resT = undefined;
    }
  };

  const refill = () => {
    if (!Number.isFinite(maxBps)) return;
    const now = clk.now();
    tokens = Math.min(Math.max(maxBps, 64_000), tokens + (Math.max(0, now - lastRef) / 1000) * maxBps);
    lastRef = now;
  };
  const charge = (b: number) => {
    if (!Number.isFinite(maxBps)) return;
    refill();
    tokens -= b;
  };
  const totalRetained = () => {
    let t = 0;
    for (const c of active.values()) if (!c.prom && !c.disp) t += c.b;
    for (const c of parked.values()) if (!c.prom && !c.disp && active.get(c.k) !== c) t += c.b;
    for (const c of borrowed.values()) if (!c.disp) t += c.b;
    return t;
  };
  const retIfB = () => (Number.isFinite(maxBuf) ? totalRetained() : 0);

  const blockPrio = (prio: Priority, ret?: number): WarmReason | undefined => {
    if (!host.isOnline()) return "offline";
    // A hover can have foreground priority while still being speculative.
    // Critical destination work and explicit dependencies must remain runnable.
    if (prio === "user-visible" && isHidden() && !activeWpHold()) return "hidden";
    if (isForegroundPriority(prio)) return undefined;
    if (holds.size > 0 || resT !== undefined) return "foreground";
    if (isHidden()) return "hidden";
    if (isSaveData()) return "budget";
    if (Number.isFinite(maxBps)) {
      refill();
      if (tokens <= 0) return "budget";
    }
    if (Number.isFinite(maxBuf) && (ret ?? totalRetained()) >= maxBuf) return "budget";
    return undefined;
  };
  const blockJob = (j: JobRec, ret?: number) => (j.paused ? "manual" : blockPrio(j.ePrio, ret));

  const refreshSusp = (ret = retIfB()) => {
    for (const j of jobs.values()) {
      if (j.done || j.cut.fl) continue;
      const r = blockJob(j, ret);
      if (r) {
        if (j.st.state !== "suspended" || j.st.reason !== r) {
          setSt(j, { ...j.st, state: "suspended", reason: r, inFlight: false });
          traceJob(j, "suspended", r);
        }
      } else if (j.st.state === "suspended") {
        setSt(j, mkStatus(j, "queued", false));
        traceJob(j, "resumed");
      }
    }
  };

  const schedPump = () => {
    if (disposed || pumpSched) return;
    pumpSched = true;
    queueMicrotask(() => {
      pumpSched = false;
      if (!disposed) pump();
    });
  };
  const schedRefill = () => {
    if (refT !== undefined || !Number.isFinite(maxBps) || disposed) return;
    refill();
    if (tokens > 0) return;
    refT = clk.setTimeout(() => {
      refT = undefined;
      if (disposed) return;
      refill();
      refreshSusp();
      pump();
    }, Math.max(1, Math.ceil((-tokens / maxBps) * 1000)));
  };
  const schedResume = () => {
    clrResT();
    if (disposed) return;
    if (resDelay <= 0) {
      refreshSusp();
      schedPump();
      return;
    }
    resT = clk.setTimeout(() => {
      resT = undefined;
      if (disposed || holds.size > 0) return;
      refreshSusp();
      pump();
    }, resDelay);
  };

  const settle = (j: JobRec, r: WarmResult, st: WarmStatus) => {
    if (j.done) return;
    j.done = true;
    if (j.dlT !== undefined) {
      clk.clearTimeout(j.dlT);
      j.dlT = undefined;
    }
    j.abOff?.();
    j.abOff = undefined;
    j.cut.jobs.delete(j);
    jobs.delete(j.id);
    if (r.state === "completed") doneJobs += 1;
    setSt(j, st);
    j.stL.clear();
    j.res(r);
  };
  const failJob = (j: JobRec, code: WarmError["code"], msg: string) => {
    settle(j, { state: "failed", error: new WarmError(code, msg) }, mkStatus(j, "failed", false, REASONS.has(code) ? (code as WarmReason) : undefined));
    traceJob(j, "failed", code);
  };

  const bestPriority = (c: CutRec) => {
    let best: Priority | undefined;
    for (const j of c.jobs) if (!j.done && !j.paused) best = best ? maxPriority(best, j.ePrio) : j.ePrio;
    return best;
  };
  const recompPrio = (c: CutRec) => {
    const best = bestPriority(c);
    if (!best) return;
    c.prio = best;
    if (c.idleH && priorityRank(best) > 0) clrIdle(c);
    if (c.brw && c.fl) c.rt?.promotePendingWindow?.(best);
    if (c.rt && !c.prom && !c.brw && best !== c.sPrio) {
      c.rt.sendPriority(best);
      c.sPrio = best;
    }
  };

  const newCut = (k: string, v: CutRec["v"], p: Params, prio: Priority): CutRec => ({
    k, v, p, gen, jobs: new Set(), cRows: 0, exh: false, ch: 0, b: 0,
    prio, prom: false, pk: false, maxTtl: 0, disp: false,
  });
  const releaseMembers = (c: CutRec) => {
    if (c.members) for (const k of c.members) delIf(members, k, c);
    c.members = undefined;
  };
  const detachCut = (c: CutRec) => {
    releaseMembers(c);
    clrIdle(c);
    clrPkT(c);
    delIf(active, c.k, c);
    delIf(parked, c.k, c);
    deq(c);
    return relGrant(c);
  };
  const disposeCut = (c: CutRec, wasted: boolean) => {
    if (c.disp) return;
    c.disp = true;
    detachCut(c);
    if (wasted && !c.prom) bWaste += c.tb ?? 0;
    if (c.rt) {
      delIf(byId, c.rt.cutId, c);
      if (!host.hasForegroundLease(c.rt.cutId)) c.rt.dispose();
    }
  };
  const detachBrw = (c: CutRec) => {
    clrIdle(c);
    deq(c);
    relGrant(c);
    // setLimit priority is scoped to the expansion. The resident cut keeps its priority.
    if (c.rt) delIf(borrowed, c.rt.cutId, c);
    c.disp = true;
  };
  const finishEmptyCut = (c: CutRec) => {
    if (c.jobs.size === 0 && !c.prom) {
      if (c.brw) detachBrw(c);
      else disposeCut(c, false);
    }
  };

  const evictPk = (k: string, c: CutRec, count: boolean) => {
    delIf(parked, k, c);
    clrPkT(c);
    c.pk = false;
    if (c.rt && host.hasForegroundLease(c.rt.cutId)) return;
    if (count) {
      evicts += 1;
      bWaste += c.tb ?? 0;
      pushTrace(compactObj({ jobId: "cache", view: c.v.name, event: "evicted", reason: "lru-or-ttl", cutId: c.rt?.cutId }) as Omit<SchedulerTraceEntry, "timestamp">);
    }
    disposeCut(c, false);
  };
  const evictToFit = (lim: number) => {
    if (!Number.isFinite(lim)) return;
    let t = 0;
    for (const c of parked.values()) t += c.b;
    while (t > lim && parked.size > 0) {
      const old = parked.entries().next().value;
      if (!old) break;
      t -= old[1].b;
      evictPk(old[0], old[1], true);
    }
  };
  const insertPk = (c: CutRec, ttl: number, maxOv?: number) => {
    const cap = Math.min(integer(maxOv, maxViews), maxViews);
    const prev = parked.get(c.k);
    if (prev && prev !== c) evictPk(c.k, prev, false);
    else delIf(parked, c.k, c);
    clrPkT(c);
    while (parked.size >= cap) {
      const old = parked.entries().next().value;
      if (!old) break;
      evictPk(old[0], old[1], true);
    }
    if (c.rt) {
      byId.set(c.rt.cutId, c);
      if (c.sPrio && isForegroundPriority(c.sPrio)) {
        try { c.rt.sendPriority("background"); } catch { /* ignore */ }
        c.sPrio = "background";
      }
    }
    // Confirmed members now live in the coverage index.
    releaseMembers(c);
    c.pk = true;
    c.pkExp = clk.now() + ttl;
    c.pkT = clk.setTimeout(() => {
      c.pkT = undefined;
      if (parked.get(c.k) === c) evictPk(c.k, c, true);
    }, ttl);
    parked.set(c.k, c);
    evictToFit(maxCacheB);
  };
  const parkOrDrop = (c: CutRec, ttl: number) => {
    delIf(active, c.k, c);
    deq(c);
    if (c.disp || c.prom || !c.rt) return;
    if (ttl <= 0) disposeCut(c, true);
    else insertPk(c, ttl);
  };

  const eligJobs = (c: CutRec) => {
    const out: JobRec[] = [];
    for (const j of c.jobs) if (!j.done && !j.paused) out.push(j);
    return out;
  };
  const cutPrioNow = (c: CutRec, ret?: number): Priority | undefined => {
    if (c.disp || c.prom || c.fl || c.gen !== gen) return undefined;
    if (c.brw && c.rt?.confirmedWindowState?.().hasConfirmedFrame === false) return undefined;
    const best = bestPriority(c);
    if (!best) return;
    if (!isForegroundPriority(best) && bgGrants.size >= bgConc) return undefined;
    return blockPrio(best, ret) ? undefined : best;
  };

  const settleAfter = (c: CutRec, reqId?: number) => {
    let anyDone = c.maxTtl > 0;
    const ret = retIfB();
    for (const j of [...c.jobs]) {
      if (j.done) continue;
      if (reqId !== undefined) traceJob(j, "confirmed", undefined, reqId);
      if (c.exh || (j.tgt !== undefined && c.cLim !== undefined && c.cLim >= j.tgt)) {
        const rsn: "target" | "exhausted" = c.exh ? "exhausted" : "target";
        c.maxTtl = Math.max(c.maxTtl, j.ttl);
        anyDone = true;
        settle(j, { state: "completed", reason: rsn }, mkStatus(j, "completed", false, undefined, { bytes: c.b }));
        traceJob(j, "completed", rsn);
      } else {
        const blk = blockJob(j, ret);
        setSt(j, mkStatus(j, blk ? "suspended" : "queued", false, blk, { bytes: c.b }));
        if (reqId !== undefined && blk) traceJob(j, "suspended", blk);
      }
    }
    if (c.jobs.size === 0) {
      if (c.brw) detachBrw(c);
      else if (anyDone) parkOrDrop(c, c.maxTtl);
      else disposeCut(c, false);
    } else if (!queue.includes(c)) {
      queue.push(c);
    }
    schedPump();
  };

  const dispatch = (c: CutRec, prio: Priority) => {
    const now = clk.now();
    if ((!c.rt || c.brw) && isWinUnsup()) {
      for (const j of eligJobs(c)) if (j.strat === "expand") {
        if (!c.brw && j.fb === "eager") j.strat = "eager";
        else failJob(j, "capability", NO_WIN);
      }
    }
    const act = eligJobs(c);
    if (!act.length) return finishEmptyCut(c);
    const actExp = act.filter((j) => j.strat === "expand");
    const useExp = actExp.length > 0;
    let tgt: number | undefined;
    let ch = defChunk;
    if (useExp) {
      ch = Infinity;
      for (const j of actExp) {
        if (j.chunk !== undefined && j.chunk < ch) ch = j.chunk;
        if (j.tgt !== undefined) tgt = tgt === undefined ? j.tgt : Math.max(tgt, j.tgt);
      }
      if (!Number.isFinite(ch)) ch = defChunk;
    }

    if (c.brw && c.rt) {
      const ws = c.rt.confirmedWindowState?.();
      if (ws?.confirmedLimit !== undefined) c.cLim = Math.max(c.cLim ?? 0, ws.confirmedLimit);
      c.cRows = c.rt.confirmedRowCount();
      if (ws?.exhausted) {
        c.exh = true;
        c.more = false;
        return settleAfter(c);
      }
      const base = c.cLim ?? c.rt.windowLimit() ?? c.cRows;
      if (tgt !== undefined && base >= tgt) return settleAfter(c);
    }

    const isBg = !isForegroundPriority(prio);
    const init = !c.rt;
    const baseLim = c.cLim ?? (c.brw ? c.rt?.windowLimit() : undefined) ?? c.cRows;
    const lim = init
      ? useExp
        ? tgt !== undefined ? Math.min(ch, tgt) : ch
        : c.v.plan.server.limit?.count
      : useExp
        ? tgt !== undefined ? Math.min(baseLim + ch, tgt) : baseLim + ch
        : (c.v.plan.server.limit?.count ?? 0);
    const win = !init || (useExp && lim !== undefined);
    const pending = c.brw ? c.rt?.pendingWindow?.() : undefined;
    // Join an already covering foreground or cancelled warm request by its real wire id.
    const reqId = init ? 1 : pending && pending.requestedLimit >= lim!
      ? pending.requestId : c.rt!.nextWindowRequestId();

    const g: Grant = compactObj({
      id: ++grantSeq,
      reqId,
      rLim: lim !== undefined && (init || lim > 0) ? lim : undefined,
      prevLim: c.cLim,
      epoch: init ? 0 : c.rt!.getParamEpoch(),
      init,
      win,
    }) as Grant;
    c.fl = g;
    if (isBg) bgGrants.set(g.id, g);

    try {
      if (init) {
        const rt = host.createWarmRuntime(c.v, c.p, win ? { priority: prio, window: { requestId: reqId, limit: lim! } } : { priority: prio });
        c.rt = rt;
        c.sPrio = prio;
        byId.set(rt.cutId, c);
      } else if (c.brw) {
        c.sPrio = prio;
        c.rt!.requestHiddenWindowLimit!(lim!, reqId, prio);
      } else {
        if (c.sPrio !== prio) {
          c.rt!.sendPriority(prio);
          c.sPrio = prio;
        }
        c.rt!.requestWindowLimit(lim!, reqId, prio);
      }
    } catch (err) {
      relGrant(c);
      const msg = err instanceof Error ? err.message : String(err);
      for (const j of act) if (!j.done) failJob(j, "unknown", msg);
      finishEmptyCut(c);
      schedPump();
      return;
    }

    for (const j of act) {
      if (j.done || j.paused) continue;
      if (init) qDelay += Math.max(0, now - j.qAt);
      setSt(j, mkStatus(j, "running", true));
      if (!j.done && !j.paused) traceJob(j, "dispatched", undefined, reqId);
    }

    if (init && !c.rt!.remote) {
      relGrant(c);
      c.cRows = c.rt?.confirmedRowCount() ?? 0;
      c.ch += 1;
      c.more = false;
      c.exh = true;
      settleAfter(c);
    }
  };

  // Group only undispatched jobs. Keep each handle, deadline, cancellation
  // and priority independent. Never union two parameter dimensions.
  function coalesce() {
    const groups = new Map<string, CutRec[]>();
    for (const c of queue) {
      const key = batchKeys.get(c.v);
      if (!key || c.rt || c.fl || c.brw || c.prom || c.disp || c.members || isForegroundPriority(c.prio) ||
          c.v.plan.params.some(p => c.p[p.key]?.length !== 1 || !["string", "number"].includes(typeof c.p[p.key]![0])) ||
          [...c.jobs].some(j => j.paused || j.strat !== "eager" || j.tgt !== undefined)) continue;
      const group = host.canonicalKey(c.v.name, { ...c.p, [key]: [] }) + ":" + c.prio;
      const bucket = groups.get(group) ?? [];
      bucket.push(c);
      groups.set(group, bucket);
    }
    for (const group of groups.values()) {
      for (let i = 0; i < group.length; i += batching!.maxKeys) {
        const parts = group.slice(i, i + batching!.maxKeys);
        if (parts.length < 2 || parts.some(c => c.v !== parts[0]!.v)) continue;
        const first = parts[0]!;
        const key = batchKeys.get(first.v)!;
        const p = { ...first.p, [key]: parts.map(c => c.p[key]![0]) };
        const k = host.canonicalKey(first.v.name, p);
        if (active.has(k) || parked.has(k)) continue;
        const merged = newCut(k, first.v, p, first.prio);
        merged.members = parts.map(c => c.k);
        for (const part of parts) {
          for (const job of part.jobs) {
            job.cut = merged;
            merged.jobs.add(job);
          }
          part.jobs.clear();
          disposeCut(part, false);
          members.set(part.k, merged);
        }
        queue.push(merged);
        active.set(k, merged);
      }
    }
  }
  const pump = () => {
    if (disposed) return;
    if (batchKeys.size && queue.length > 1) coalesce();
    refill();
    let ret = retIfB();
    if (Number.isFinite(maxBuf)) {
      while (ret >= maxBuf && parked.size > 0) {
        const old = parked.entries().next().value;
        if (!old) break;
        const c = old[1];
        const b = !c.prom && !c.disp ? c.b : 0;
        evictPk(old[0], c, true);
        if (c.disp || active.get(c.k) !== c) ret = Math.max(0, ret - b);
      }
      if (ret >= maxBuf && parked.size === 0) {
        const victims: CutRec[] = [];
        for (const c of active.values()) if (!c.disp && !c.prom && !c.fl && c.b > 0) victims.push(c);
        for (const c of borrowed.values()) if (!c.disp && !c.fl && c.b > 0) victims.push(c);
        victims.sort((a, b) => b.b - a.b);
        for (const c of victims) {
          if (ret < maxBuf) break;
          if (isForegroundPriority(bestPriority(c) ?? "idle")) continue;
          const b = c.b;
          for (const j of [...c.jobs]) {
            if (j.done) continue;
            settle(j, { state: "completed", reason: "budget" }, mkStatus(j, "completed", false, "budget", { bytes: c.b }));
            traceJob(j, "completed", "budget");
          }
          if (c.brw) detachBrw(c);
          else disposeCut(c, false);
          ret = Math.max(0, ret - b);
        }
      }
    }

    refreshSusp(ret);

    while (!disposed) {
      let bestI = -1, bestR = -1, bestP: Priority = "idle";
      for (let i = queue.length - 1; i >= 0; i--) {
        const c = queue[i]!;
        if (c.disp || c.prom || c.jobs.size === 0) queue.splice(i, 1);
      }
      for (let i = 0; i < queue.length; i++) {
        const c = queue[i]!;
        if (c.idleH) continue;
        const p = cutPrioNow(c, ret);
        if (!p) continue;
        const r = priorityRank(p);
        if (r > bestR) {
          bestR = r;
          bestI = i;
          bestP = p;
        }
      }
      if (bestI < 0) break;
      const c = queue.splice(bestI, 1)[0]!;
      if (bestP === "idle") {
        if (c.idleH) break;
        const g = gen;
        const runIdle = () => {
          c.idleH = undefined;
          if (disposed || g !== gen || c.disp || c.prom || c.fl) return;
          const ir = retIfB();
          const ep = cutPrioNow(c, ir);
          if (!ep) {
            if (c.jobs.size > 0 && isOwned(c) && !queue.includes(c)) queue.push(c);
            refreshSusp(ir);
            return;
          }
          dispatch(c, ep);
          schedPump();
        };
        c.idleH = clk.requestIdleCallback
          ? { h: clk.requestIdleCallback(() => runIdle()), api: true }
          : { h: clk.setTimeout(runIdle, 0), api: false };
        break;
      }
      const bBefore = c.b;
      dispatch(c, bestP);
      if (c.disp && bBefore > 0) ret = Math.max(0, ret - bBefore);
    }

    if (Number.isFinite(maxBps) && tokens <= 0 && queue.length > 0) schedRefill();
  };

  const activeWpHold = () => {
    let hi: HoldRec | undefined;
    for (const h of holds.values()) if (h.wp && (!hi || priorityRank(h.prio) > priorityRank(hi.prio))) hi = h;
    return hi;
  };

  const createSettledHandle = (
    v: ViewDef<any, any>,
    state: "completed" | "cancelled" | "failed" | "promoted",
    res: WarmResult,
    reason?: WarmReason,
    targetRows?: number,
    id = `warm:${++jobSeq}`,
  ): PreloadHandle => {
    const st = compactObj({ state, reason, loadedRows: 0, targetRows, chunks: 0, inFlight: false }) as WarmStatus;
    pushTrace(compactObj({ jobId: id, view: v.name, event: state, reason }) as Omit<SchedulerTraceEntry, "timestamp">);
    return Object.assign(() => {}, {
      id,
      status: createLiveValue<WarmStatus>(() => st, () => () => {}),
      pause() {},
      promote() {},
      setPriority() {},
      release() {},
      resume() {},
      cancel() {},
      done: Promise.resolve(res),
    });
  };
  const cancelJob = (j: JobRec, rsn: string) => {
    if (j.done) return;
    const c = j.cut;
    settle(j, { state: "cancelled", reason: rsn }, mkStatus(j, "cancelled", false));
    traceJob(j, "cancelled", rsn);
    if (!c.brw && (c.prom || (c.rt && host.hasForegroundLease(c.rt.cutId)))) return;
    if (c.jobs.size === 0 && !c.pk) {
      if (c.brw) detachBrw(c);
      else if (c.maxTtl > 0 && c.rt) parkOrDrop(c, c.maxTtl);
      else disposeCut(c, true);
      schedPump();
    } else recompPrio(c);
  };

  const attachJob = (
    c: CutRec,
    id: string,
    now: number,
    rPrio: Priority,
    strat: "eager" | "expand",
    chunk: number | undefined,
    tgt: number | undefined,
    ttl: number,
    remTtl: number,
    fb: "eager" | "error",
    signal?: AbortSignal,
    dlMs?: number,
    demandReason?: DemandReason,
  ): PreloadHandle => {
    let resFn!: (r: WarmResult) => void;
    const rawDone = new Promise<WarmResult>((r) => { resFn = r; });
    const j: JobRec = compactObj({
      id,
      cut: c,
      demandReason,
      v: c.v,
      rPrio,
      ePrio: rPrio,
      strat,
      chunk,
      tgt,
      ttl,
      fb,
      paused: false,
      done: false,
      qAt: now,
      lAt: now,
      st: compactObj({ state: "queued", loadedRows: c.cRows, targetRows: tgt, chunks: c.ch, bytes: c.b > 0 ? c.b : undefined, inFlight: Boolean(c.fl), hasMore: c.more }),
      stL: new Set(),
      res: resFn,
    }) as unknown as JobRec;

    const statusLive = createLiveValue<WarmStatus>(() => j.st, (l) => (j.stL.add(l), () => j.stL.delete(l)));
    const checkDl = () => {
      if (j.done || j.paused) return;
      const wp = activeWpHold();
      if (!wp || isForegroundPriority(j.ePrio)) return;
      j.ePrio = wp.prio;
      j.pRsn = "with-priority-dependency";
      recompPrio(j.cut);
      traceJob(j, "promoted", "with-priority-dependency");
      schedPump();
    };
    const doneWrap = warmCompletion(() => {
      checkDl();
      return rawDone;
    });
    const cancelFn = (rsn = "manual") => cancelJob(j, rsn);
    const setPriority = (priority: Priority) => {
      if (j.done || priority === j.ePrio) return;
      const raised = priorityRank(priority) > priorityRank(j.ePrio);
      j.ePrio = priority;
      j.pRsn = "explicit-demand";
      recompPrio(j.cut);
      traceJob(j, raised ? "promoted" : "demoted", j.pRsn);
      schedPump();
    };
    const handle: PreloadHandle = Object.assign(() => cancelFn("manual"), {
      id,
      status: statusLive,
      cutId: () => j.cut.rt?.cutId,
      promote: (priority: Priority = "user-visible") => {
        if (priorityRank(priority) > priorityRank(j.ePrio)) setPriority(priority);
      },
      setPriority,
      release: () => cancelFn("released"),
      pause: () => {
        if (j.done || j.paused) return;
        j.paused = true;
        recompPrio(j.cut);
        setSt(j, { ...j.st, state: "suspended", reason: "manual", inFlight: Boolean(j.cut.fl) });
        traceJob(j, "suspended", "manual");
      },
      resume: () => {
        if (j.done || !j.paused) return;
        j.paused = false;
        recompPrio(j.cut);
        const b = blockJob(j);
        if (b) setSt(j, { ...j.st, state: "suspended", reason: b, inFlight: Boolean(j.cut.fl) });
        else {
          setSt(j, { ...j.st, state: j.cut.fl ? "running" : "queued", inFlight: Boolean(j.cut.fl) });
          traceJob(j, "resumed");
          if (!queue.includes(j.cut)) queue.push(j.cut);
          schedPump();
        }
      },
      cancel: cancelFn,
      done: doneWrap,
    });

    c.jobs.add(j);
    jobs.set(id, j);
    pushTrace({ jobId: id, view: c.v.name, event: "queued" });

    if (signal) {
      const onAb = () => cancelJob(j, "aborted");
      signal.addEventListener("abort", onAb, { once: true });
      j.abOff = () => signal.removeEventListener("abort", onAb);
    }
    if (dlMs !== undefined && Number.isFinite(dlMs) && dlMs >= 0) {
      j.dlT = clk.setTimeout(() => cancelJob(j, "deadline"), dlMs);
    }

    if (c.rt && !c.fl && !c.brw && (c.exh || (tgt !== undefined && c.cLim !== undefined && c.cLim >= tgt))) {
      settle(j, { state: "completed", reason: c.exh ? "exhausted" : "target" }, mkStatus(j, "completed", false));
      const effTtl = Math.max(remTtl, ttl);
      if (c.jobs.size === 0) parkOrDrop(c, effTtl);
      else c.maxTtl = Math.max(c.maxTtl, effTtl);
      return handle;
    }

    // A covered request settles above. Promoting it and immediately parking
    // it would send two priority controls without doing any work.
    recompPrio(c);
    const blk = blockJob(j);
    if (blk) setSt(j, { ...j.st, state: "suspended", reason: blk });
    if (!queue.includes(c)) queue.push(c);
    schedPump();
    return handle;
  };

  const acquireHold = (rsn: string, prio: Priority = "user-visible", wp = false) => {
    if (disposed) return () => {};
    const id = `hold:${++holdSeq}`;
    holds.set(id, { rsn, prio, wp });
    const critical = prio === "critical" && (wp || rsn === "navigation");
    if (critical) navigation++;
    clrResT();
    clrAllIdle();
    refreshSusp();
    let rel = false;
    return () => {
      if (rel) return;
      rel = true;
      if (!holds.delete(id) || disposed) return;
      // A cancelled transition may never produce a frame. Only revisit cuts
      // which actually borrowed priority, and only on the last release.
      if (critical && --navigation === 0) for (const cut of destinations) cut.syncDemand();
      if (holds.size === 0) schedResume();
      else refreshSusp();
    };
  };

  const enterPriorityScope = (priority: Priority): PriorityScopeHandle => {
    const id = `scope:${++holdSeq}`;
    const created = session;
    let on = true;
    const rel = isForegroundPriority(priority) ? acquireHold("with-priority", priority, true) : () => {};
    return {
      id,
      priority,
      get active() { return on && created === session; },
      release: () => { if (on) { on = false; rel(); } },
    };
  };

  const cancelBorrowedCut = (cutId: string, reason: string) => {
    const c = borrowed.get(cutId);
    if (!c) return;
    for (const j of [...c.jobs]) {
      settle(j, { state: "cancelled", reason }, mkStatus(j, "cancelled", false));
      traceJob(j, "cancelled", reason);
    }
    detachBrw(c);
    schedPump();
  };

  const resetSession = (reason: "session-reset" | "resync" | "disposed" = "session-reset") => {
    gen += 1;
    if (reason !== "resync") {
      session++;
      destinations.clear();
      navigation = 0;
      for (const [id, h] of holds) if (h.wp || h.rsn === "navigation") holds.delete(id);
    }
    clrResT();
    if (refT !== undefined) {
      clk.clearTimeout(refT);
      refT = undefined;
    }
    clrAllIdle();
    for (const j of [...jobs.values()]) settle(j, { state: "cancelled", reason }, mkStatus(j, "cancelled", false));
    jobs.clear();
    for (const c of [...borrowed.values()]) detachBrw(c);
    borrowed.clear();
    const all = new Set<CutRec>([...active.values(), ...parked.values(), ...byId.values()]);
    active.clear();
    members.clear();
    parked.clear();
    byId.clear();
    queue.length = 0;
    bgGrants.clear();
    for (const c of all) disposeCut(c, false);
    if (reason !== "disposed") {
      caps = undefined;
      winUnsup = false;
    }
  };

  const connection = respectSave ? (globalThis.navigator as { connection?: EventTarget } | undefined)?.connection : undefined;
  const onDataChange = () => {
    if (disposed) return;
    refreshSusp();
    schedPump();
  };
  connection?.addEventListener?.("change", onDataChange);

  if (pauseHidden && typeof document !== "undefined" && typeof document.addEventListener === "function") {
    const onVis = () => {
      if (disposed) return;
      refreshSusp();
      if (!isHidden()) schedPump();
    };
    document.addEventListener("visibilitychange", onVis);
    visOff = () => document.removeEventListener("visibilitychange", onVis);
  }

  return {
    navigating(target, pending) {
      if (target) {
        if (navigation && pending) destinations.add(target);
        else destinations.delete(target);
      }
      return navigation > 0;
    },
    get generation() { return gen; },
    get parkedCount() { return parked.size; },
    isUnadoptedWarmCut(cutId) {
      const c = byId.get(cutId);
      return Boolean(c && !c.prom && !c.disp);
    },
    useBatch(cutId) {
      const c = byId.get(cutId);
      if (!c) return;
      // Credit each physical transfer once, even when several members are used.
      bUsed += c.tb ?? 0;
      c.tb = 0;
    },
    retainBatch(cutId, ttl = 30_000) {
      const c = byId.get(cutId);
      if (!c?.pk || c.disp) return false;
      if (clk.now() + ttl > c.pkExp!) insertPk(c, ttl);
      return true;
    },
    isParkedCut(cutId) {
      const c = byId.get(cutId);
      return Boolean(c && c.pk && !c.disp);
    },
    recordServerCapabilities(list) {
      if (!list) return;
      caps = new Set(list);
      winUnsup = !caps.has(SCHEDULED_WINDOWS_CAPABILITY);
    },
    noteScheduledWindowsSupported() {
      (caps ??= new Set()).add(SCHEDULED_WINDOWS_CAPABILITY);
      winUnsup = false;
    },
    isScheduledWindowsUnsupported: isWinUnsup,
    acquireHold,
    enterPriorityScope,
    withPriority<T>(priority: Priority, fn: () => T): T {
      const s = enterPriorityScope(priority);
      try {
        const r = fn();
        if (r && (typeof r === "object" || typeof r === "function") && typeof (r as unknown as PromiseLike<unknown>).then === "function") {
          return Promise.resolve(r).finally(() => s.release()) as unknown as T;
        }
        s.release();
        return r;
      } catch (e) {
        s.release();
        throw e;
      }
    },
    onOnlineChange(online) {
      if (disposed) return;
      refreshSusp();
      if (online) schedPump();
    },
    createSettledHandle,
    schedulePreload(view, params, opts = {}) {
      const id = `warm:${++jobSeq}`, now = clk.now(), k = host.canonicalKey(view.name, params);
      const rPrio: Priority = opts.priority ?? "background";
      const strat: "eager" | "expand" = opts.strategy ?? (opts.chunkSize !== undefined || opts.maxRows !== undefined ? "expand" : "eager");
      const decl = view.plan.server.limit?.count;
      const rawTgt = (opts.maxRows !== undefined && Number.isFinite(opts.maxRows) ? normPosInt(opts.maxRows) : undefined) ?? decl;
      const tgt = rawTgt !== undefined && decl !== undefined ? Math.min(rawTgt, decl) : rawTgt;
      const chunk = strat === "expand" ? normPosInt(opts.chunkSize !== undefined && Number.isFinite(opts.chunkSize) ? opts.chunkSize : defChunk) : undefined;
      const ttl = opts.ttlMs ?? 30_000, fb = opts.fallback ?? "error";

      const imm = (st: "cancelled" | "failed", r: WarmResult, rsn?: WarmReason) =>
        createSettledHandle(view, st, r, rsn, tgt, id);

      if (disposed) return imm("cancelled", { state: "cancelled", reason: "disposed" });
      if (opts.signal?.aborted) return imm("cancelled", { state: "cancelled", reason: "aborted" });
      // Symmetric with adoptForMount: the foreground read already owns this request.
      if (strat === "eager" && host.hasForegroundRead?.(view, params)) {
        return createSettledHandle(view, "promoted", { state: "promoted" }, undefined, tgt, id);
      }
      if (strat === "expand") {
        const msg = expandCapErr(view, fb === "eager");
        if (msg) return imm("failed", { state: "failed", error: new WarmError("capability", msg) }, "capability");
      }

      const exPk = parked.get(k);
      let c = active.get(k), remTtl = 0;
      if (!c && exPk && !exPk.disp && exPk.gen === gen) {
        remTtl = exPk.pkExp !== undefined ? Math.max(0, exPk.pkExp - now) : 0;
        delIf(parked, k, exPk);
        clrPkT(exPk);
        exPk.pk = false;
        exPk.maxTtl = Math.max(exPk.maxTtl, remTtl);
        active.set(k, (c = exPk));
      }
      if (!c && strat === "eager" && tgt === undefined && rPrio !== "critical") {
        const owner = members.get(k);
        if (owner?.v === view && !owner.prom) c = owner;
      }
      if (!c) {
        c = newCut(k, view, params, rPrio);
        active.set(k, c);
        // A moving adjacent ring may enter a still-running sweep. Share its
        // physical request just like coalesced keys, with independent leases.
        const key = opts.demandReason === "sweep" && batchIdentity(view.plan)?.key;
        if (key && params[key] && params[key]!.length > 1) {
          c.members = params[key]!.map(value => host.canonicalKey(view.name, { ...params, [key]: [value] }));
          for (const member of c.members) members.set(member, c);
        }
      }
      return attachJob(c, id, now, rPrio, strat === "expand" && isWinUnsup() && fb === "eager" ? "eager" : strat, chunk, tgt, ttl, remTtl, fb, opts.signal, opts.deadlineMs, opts.demandReason);
    },
    scheduleMountedWarm(rt, opts) {
      const v = rt.view;
      if (disposed) return createSettledHandle(v, "cancelled", { state: "cancelled", reason: "disposed" });
      if (opts.signal?.aborted) return createSettledHandle(v, "cancelled", { state: "cancelled", reason: "aborted" });
      if (!Number.isFinite(opts.maxRows) || opts.maxRows <= 0) return createSettledHandle(v, "completed", { state: "completed", reason: "target" });
      const tgt = normPosInt(opts.maxRows);
      const chunk = normPosInt(opts.chunkSize !== undefined && Number.isFinite(opts.chunkSize) ? opts.chunkSize : 50);
      const prio: Priority = opts.priority ?? "background";
      if (!host.hasForegroundLease(rt.cutId)) return createSettledHandle(v, "cancelled", { state: "cancelled", reason: "parked" });
      if (!rt.remote) return createSettledHandle(v, "completed", { state: "completed", reason: "exhausted" }, undefined, tgt);
      const msg = expandCapErr(v, false);
      if (msg) return createSettledHandle(v, "failed", { state: "failed", error: new WarmError("capability", msg) }, "capability", tgt);

      const ws = rt.confirmedWindowState?.();
      const curLim = ws?.hasConfirmedFrame === false ? undefined : ws?.confirmedLimit ?? rt.windowLimit();
      if (ws?.exhausted) return createSettledHandle(v, "completed", { state: "completed", reason: "exhausted" }, undefined, tgt);
      if (ws?.hasConfirmedFrame && curLim !== undefined && curLim >= tgt) return createSettledHandle(v, "completed", { state: "completed", reason: "target" }, undefined, tgt);

      let c = borrowed.get(rt.cutId);
      if (!c || c.disp || c.gen !== gen) {
        c = compactObj({ k: `borrowed:${rt.cutId}`, v, p: rt.params(), gen, brw: true, rt, jobs: new Set(), cLim: curLim, cRows: rt.confirmedRowCount(), more: ws?.hasMore, exh: ws?.exhausted ?? false, ch: 0, b: 0, prio, prom: false, pk: false, maxTtl: 0, disp: false }) as unknown as CutRec;
        borrowed.set(rt.cutId, c);
      } else {
        if (curLim !== undefined) c.cLim = Math.max(c.cLim ?? 0, curLim);
        c.cRows = rt.confirmedRowCount();
      }
      return attachJob(c, `warm:${++jobSeq}`, clk.now(), prio, "expand", chunk, tgt, 0, 0, "error", opts.signal);
    },
    onControlError(cutId, msg) {
      const c = byId.get(cutId) ?? borrowed.get(cutId);
      if (!c || c.disp || c.prom) return;
      relGrant(c);
      for (const j of [...c.jobs]) if (!j.done) failJob(j, "unknown", msg);
      finishEmptyCut(c);
      schedPump();
    },
    onFrameApplied(cutId, frame) {
      if (frame.capabilities !== undefined) {
        caps = new Set(frame.capabilities);
        winUnsup = !caps.has(SCHEDULED_WINDOWS_CAPABILITY);
      } else if (frame.windowReady !== undefined) {
        (caps ??= new Set()).add(SCHEDULED_WINDOWS_CAPABILITY);
        winUnsup = false;
      }
      const c = byId.get(cutId) ?? borrowed.get(cutId);
      if (!c || c.disp || c.prom || c.gen !== gen) return;

      const xfer = estimateFrameBytes(frame);
      c.tb = (c.tb ?? 0) + xfer;
      c.b = Math.max(0, c.b + retainedDeltaBytes(frame));
      bTotal += xfer;
      charge(xfer);
      if (c.rt) c.cRows = c.rt.confirmedRowCount();

      const g = c.fl;
      if (!g) {
        if (!c.brw) c.sPrio = undefined;
        if (frame.windowReady) {
          c.cLim = frame.windowReady.appliedLimit;
          c.more = frame.windowReady.hasMore;
          c.exh = frame.windowReady.exhausted === true || frame.windowReady.hasMore === false;
        } else if (frame.hasMore !== undefined) {
          c.more = frame.hasMore;
          c.exh = !frame.hasMore;
        }
        for (const j of c.jobs) {
          if (!j.done) setSt(j, compactObj({ ...j.st, loadedRows: c.cRows, bytes: c.b, hasMore: c.more }) as WarmStatus);
        }
        if (c.pk) evictToFit(maxCacheB);
        if (c.brw) schedPump();
        return;
      }

      const fEp = frame.paramEpoch ?? 0;
      if (g.win) {
        if (!frame.windowReady) {
          if ((g.init && !caps?.has(SCHEDULED_WINDOWS_CAPABILITY)) || isWinUnsup()) {
            winUnsup = true;
            relGrant(c);
            c.cLim = c.v.plan.server.limit?.count;
            c.more = frame.hasMore ?? false;
            c.exh = !c.more;
            let maxTtl = c.maxTtl, anyDone = false;
            for (const j of [...c.jobs]) {
              if (j.done) continue;
              if (!c.brw && (j.strat === "eager" || j.fb === "eager")) {
                maxTtl = Math.max(maxTtl, j.ttl);
                anyDone = true;
                settle(j, { state: "completed", reason: c.exh ? "exhausted" : "target" }, mkStatus(j, "completed", false, undefined, { chunks: c.ch + 1, bytes: c.b, hasMore: frame.hasMore }));
              } else failJob(j, "capability", NO_WIN);
            }
            if (c.brw) finishEmptyCut(c);
            else if (anyDone) {
              c.ch += 1;
              if (c.jobs.size === 0) parkOrDrop(c, maxTtl);
            } else finishEmptyCut(c);
            schedPump();
          }
          return;
        }
        const wr = frame.windowReady;
        const okReq = c.brw
          ? wr.requestId === g.reqId || (wr.requestId > g.reqId && (wr.exhausted === true || wr.hasMore === false || wr.appliedLimit >= (g.rLim ?? 0)))
          : wr.requestId === g.reqId;
        if (fEp !== g.epoch || !okReq) return;

        relGrant(c);
        c.cLim = wr.appliedLimit;
        c.more = wr.hasMore;
        c.exh = wr.exhausted === true || wr.hasMore === false;
        c.ch += 1;

        if (!wr.rejected && !c.exh && !g.init && g.rLim !== undefined && g.prevLim !== undefined && wr.appliedLimit <= g.prevLim && wr.appliedLimit < g.rLim) {
          c.exh = true;
          c.more = false;
        }
        if (wr.rejected) {
          for (const j of [...c.jobs]) if (!j.done) failJob(j, "backpressure", "Server rejected scheduled window request.");
          finishEmptyCut(c);
          return schedPump();
        }
        return settleAfter(c, wr.requestId);
      }

      if (fEp !== g.epoch) return;
      relGrant(c);
      c.ch += 1;
      c.cLim = frame.windowReady?.appliedLimit ?? c.v.plan.server.limit?.count;
      c.more = frame.windowReady?.hasMore ?? frame.hasMore ?? false;
      c.exh = frame.windowReady ? frame.windowReady.exhausted === true || frame.windowReady.hasMore === false : !c.more;
      settleAfter(c);
    },
    adoptForMount(view, params, opts) {
      const k = host.canonicalKey(view.name, params), decl = view.plan.server.limit?.count;
      let c = active.get(k), wasPk = false;
      if (!c) {
        c = parked.get(k);
        wasPk = Boolean(c);
      }
      if (!c || c.disp || c.prom || c.gen !== gen) return { kind: "none" };
      if (opts?.requirePrivateParamsMirror && c.rt && !c.rt.hasPrivateParamsMirror) return { kind: "none" };
      if (decl !== undefined) {
        const rl = c.rt?.windowLimit();
        // A confirmed parked window can be capped by promoteToForeground
        // and revealed again by loadMore without a second subscription.
        if (rl !== undefined && rl > decl && !(wasPk && (c.confirmedAtPark ?? 0) >= rl && (c.cLim ?? 0) >= rl)) {
          return { kind: "none" };
        }
      }
      c.pk = false;
      c.prom = true;
      const g = detachCut(c);
      if (c.rt) delIf(byId, c.rt.cutId, c);
      // A foreground cut parked again has resident bytes but no new
      // speculative transfer. Credit only frames measured by this scheduler.
      bUsed += c.tb ?? 0;
      promos += 1;
      for (const j of [...c.jobs]) {
        j.pRsn = "foreground-mount";
        settle(j, { state: "promoted" }, mkStatus(j, "promoted", false));
        traceJob(j, "promoted", c.rt ? "mid-flight-adoption" : "queued-promotion");
      }
      schedPump();
      if (!c.rt) return { kind: "promoted-queued" };
      return compactObj({
        kind: "adopted-runtime",
        runtime: c.rt,
        confirmedLimit: c.cLim,
        requestedLimit: g?.rLim ?? c.rLim,
        hasMore: c.more,
        exhausted: c.exh,
        inFlightRequestId: g?.reqId,
        hadInFlightBackgroundWindow: g && !g.init ? true : undefined,
        wasParked: wasPk,
      }) as AdoptionOutcome;
    },
    parkRuntime(rt, ttl, maxOv, meta) {
      if (disposed || ttl <= 0) {
        if (!host.hasForegroundLease(rt.cutId)) rt.dispose();
        return;
      }
      const k = host.canonicalKey(rt.view.name, rt.params());
      const ex = parked.get(k);
      if (ex?.rt === rt) {
        insertPk(ex, ttl, maxOv);
        return;
      }
      if (ex) evictPk(k, ex, false);
      const c: CutRec = compactObj({
        k,
        v: rt.view,
        p: rt.params(),
        gen,
        rt,
        jobs: new Set(),
        confirmedAtPark: meta?.confirmedLimit,
        cLim: meta ? meta.confirmedLimit : rt.windowLimit(),
        rLim: meta?.requestedLimit ?? rt.windowLimit(),
        cRows: rt.confirmedRowCount(),
        more: meta?.hasMore,
        exh: meta?.exhausted ?? false,
        ch: 1,
        b: meta?.bytes ?? Math.max(256, rt.confirmedRowCount() * 256),
        prio: "background",
        sPrio: "user-visible",
        prom: false,
        pk: true,
        maxTtl: ttl,
        disp: false,
      }) as unknown as CutRec;
      insertPk(c, ttl, maxOv);
    },
    cancelBorrowedCut,
    unregisterCut(cutId) {
      cancelBorrowedCut(cutId, "disposed");
      const c = byId.get(cutId);
      if (!c) return;
      delIf(byId, cutId, c);
      detachCut(c);
    },
    resetSession,
    dispose() {
      if (disposed) return;
      disposed = true;
      connection?.removeEventListener?.("change", onDataChange);
      visOff?.();
      visOff = undefined;
      holds.clear();
      resetSession("disposed");
    },
    inspect() {
      const reasons = new Set<string>();
      for (const h of holds.values()) reasons.add(h.rsn);
      if (resT !== undefined) reasons.add("quiet-resume-delay");
      let pkBytes = 0;
      for (const c of parked.values()) pkBytes += c.b;
      return {
        activeHoldReasons: [...reasons],
        holdCount: holds.size,
        inFlightCount: bgGrants.size,
        capabilities: caps ? [...caps] : [],
        jobs: [...jobs.values()].map(
          (j) =>
            compactObj({
              id: j.id,
              view: j.v.name,
              paramsRedacted: true as const,
              requestedPriority: j.rPrio,
              demandReason: j.demandReason,
              effectivePriority: j.ePrio,
              strategy: j.strat,
              status: j.st,
              requestedLimit: j.cut.fl?.rLim,
              confirmedLimit: j.cut.cLim,
              cutId: j.cut.rt?.cutId,
              promotionReason: j.pRsn,
              queuedAt: j.qAt,
              lastTransitionAt: j.lAt,
            }) as SchedulerJobSnapshot,
        ),
        metrics: {
          prefetchedBytesUsed: bUsed,
          prefetchedBytesWasted: bWaste,
          totalBytesMeasured: bTotal,
          promotions: promos,
          evictions: evicts,
          totalQueueDelayMs: qDelay,
          completedJobs: doneJobs,
        },
        cache: {
          parkedViews: parked.size,
          maxViews,
          estimatedBytes: pkBytes,
          maxBytes: maxCacheB,
        },
        trace: [...trace],
      };
    },
  };
}

export class PreloadScheduler {
  constructor(host: SchedulerHost, config: ClientSchedulerConfig = {}) {
    Object.defineProperties(this, Object.getOwnPropertyDescriptors(createSchedulerImpl(host, config)));
  }
}

// Resolve on observation so awaiting a preload can promote its dependencies.
export function warmCompletion(wait: () => Promise<WarmResult>): Promise<WarmResult> {
  return {
    [Symbol.toStringTag]: "Promise",
    then: (f, r) => wait().then(f, r),
    catch: (r) => wait().catch(r),
    finally: (f) => wait().finally(f),
  };
}
