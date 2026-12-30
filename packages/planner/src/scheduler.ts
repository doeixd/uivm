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

  constructor(
    code: WarmError["code"],
    message: string,
  ) {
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

export interface PreloadOptions {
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
  pause(): void;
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

export function priorityRank(priority: Priority): number {
  switch (priority) {
    case "critical":
      return 3;
    case "user-visible":
      return 2;
    case "background":
      return 1;
    case "idle":
      return 0;
  }
}

export function maxPriority(a: Priority, b: Priority): Priority {
  return priorityRank(a) >= priorityRank(b) ? a : b;
}

export function isForegroundPriority(priority: Priority): boolean {
  return priority === "critical" || priority === "user-visible";
}

export function isScheduledPreloadOptions(options: PreloadOptions | undefined): boolean {
  if (!options) return false;
  return (
    options.priority !== undefined ||
    options.strategy !== undefined ||
    options.chunkSize !== undefined ||
    options.maxRows !== undefined ||
    options.signal !== undefined ||
    options.deadlineMs !== undefined ||
    options.fallback !== undefined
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

export function estimateFrameBytes(frame: DeltaFrame): number {
  let n = 48 + frame.cutId.length + (frame.windowReady ? 64 : 0);
  for (const d of frame.deltas) {
    n += 42 + estBytes(d.value);
    for (const s of d.path) n += s.length + 3;
  }
  if (frame.capabilities) for (const c of frame.capabilities) n += c.length + 3;
  return n;
}

export const defaultSchedulerClock: SchedulerClock = {
  now: () => Date.now(),
  setTimeout(fn, ms) {
    const t = setTimeout(fn, ms);
    (t as { unref?: () => void }).unref?.();
    return t;
  },
  clearTimeout(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
  ...(typeof (globalThis as { requestIdleCallback?: unknown }).requestIdleCallback === "function"
    ? {
        requestIdleCallback(fn) {
          return (globalThis as unknown as {
            requestIdleCallback: (
              cb: (d: { didTimeout: boolean; timeRemaining(): number }) => void,
            ) => unknown;
          }).requestIdleCallback(fn);
        },
        cancelIdleCallback(handle) {
          (globalThis as unknown as {
            cancelIdleCallback?: (h: unknown) => void;
          }).cancelIdleCallback?.(handle);
        },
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
  requestWindowLimit(limit: number, requestId: number, priority: Priority): void;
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
      readonly wasParked: boolean;
    };

interface InFlightGrant {
  readonly requestId: number;
  readonly requestedLimit?: number;
  readonly paramEpoch: number;
  readonly isInitial: boolean;
  readonly usedWindow: boolean;
  readonly countedInBgConcurrency: boolean;
}

interface WarmCutRecord {
  readonly key: string;
  readonly view: ViewDef<any, any>;
  readonly params: Params;
  readonly sessionGeneration: number;
  runtime?: SchedulerCutRuntime;
  readonly jobs: Set<WarmJobRecord>;
  inFlight?: InFlightGrant;
  confirmedLimit?: number;
  requestedLimit?: number;
  confirmedRows: number;
  hasMore?: boolean;
  exhausted: boolean;
  chunks: number;
  bytes: number;
  effectivePriority: Priority;
  promoted: boolean;
  parked: boolean;
  parkedTimer?: unknown;
  parkedExpiresAt?: number;
  completedMaxTtlMs: number;
  disposed: boolean;
  idlePendingHandle?: { readonly handle: unknown; readonly isIdleApi: boolean };
}

interface WarmJobRecord {
  readonly id: string;
  readonly cut: WarmCutRecord;
  readonly view: ViewDef<any, any>;
  readonly requestedPriority: Priority;
  effectivePriority: Priority;
  strategy: "eager" | "expand";
  readonly chunkSize?: number;
  readonly targetRows?: number;
  readonly ttlMs: number;
  readonly fallback: "eager" | "error";
  manualPaused: boolean;
  settled: boolean;
  readonly queuedAt: number;
  lastTransitionAt: number;
  promotionReason?: string;
  deadlineTimer?: unknown;
  abortCleanup?: () => void;
  statusValue: WarmStatus;
  readonly statusListeners: Set<(status: WarmStatus) => void>;
  resolveDone: (result: WarmResult) => void;
  handle?: PreloadHandle;
}

interface HoldEntry {
  readonly id: string;
  readonly reason: string;
  readonly priority: Priority;
  readonly isWithPriority: boolean;
}

const MAX_TRACE_ENTRIES = 128;

export class PreloadScheduler {
  private readonly clock: SchedulerClock;
  private readonly bgConcurrency: number;
  private readonly defaultChunkSize: number;
  private readonly resumeDelayMs: number;
  private readonly maxBytesPerSecond: number;
  private readonly maxBufferedBytes: number;
  private readonly pauseWhenHidden: boolean;
  private readonly respectSaveData: boolean;
  private readonly cacheMaxViews: number;
  private readonly cacheMaxBytes: number;

  private sessionGeneration = 0;
  private jobSeq = 0;
  private requestSeq = 0;
  private holdSeq = 0;
  private disposed = false;

  private readonly activeCutsByKey = new Map<string, WarmCutRecord>();
  private readonly cutsByCutId = new Map<string, WarmCutRecord>();
  private readonly parkedCuts = new Map<string, WarmCutRecord>();
  private readonly queue: WarmCutRecord[] = [];
  private readonly activeJobs = new Map<string, WarmJobRecord>();

  private readonly activeHolds = new Map<string, HoldEntry>();
  private resumeTimer?: unknown;
  private refillTimer?: unknown;
  private pumpScheduled = false;
  private inFlightBgCount = 0;

  private byteTokens: number;
  private lastRefillAt: number;

  private knownCapabilities?: Set<string>;
  private scheduledWindowsUnsupported = false;

  private prefetchedBytesUsed = 0;
  private prefetchedBytesWasted = 0;
  private totalBytesMeasured = 0;
  private promotions = 0;
  private evictions = 0;
  private totalQueueDelayMs = 0;
  private completedJobs = 0;
  private readonly trace: SchedulerTraceEntry[] = [];

  private visibilityCleanup?: () => void;

  constructor(
    private readonly host: SchedulerHost,
    config: ClientSchedulerConfig = {},
  ) {
    this.clock = config.clock ?? defaultSchedulerClock;
    this.bgConcurrency = Math.max(1, config.background?.concurrency ?? 1);
    this.defaultChunkSize = Math.max(1, config.background?.chunkSize ?? 25);
    this.resumeDelayMs = Math.max(0, config.background?.resumeDelayMs ?? 150);
    this.maxBytesPerSecond =
      config.background?.maxBytesPerSecond !== undefined && config.background.maxBytesPerSecond > 0
        ? config.background.maxBytesPerSecond
        : Number.POSITIVE_INFINITY;
    this.maxBufferedBytes =
      config.background?.maxBufferedBytes !== undefined && config.background.maxBufferedBytes > 0
        ? config.background.maxBufferedBytes
        : Number.POSITIVE_INFINITY;
    this.pauseWhenHidden = config.idle?.pauseWhenHidden ?? true;
    this.respectSaveData = config.idle?.respectSaveData ?? true;
    this.cacheMaxViews = Math.max(1, config.cache?.maxViews ?? 12);
    this.cacheMaxBytes =
      config.cache?.maxBytes !== undefined && config.cache.maxBytes > 0
        ? config.cache.maxBytes
        : 32_000_000;

    this.lastRefillAt = this.clock.now();
    this.byteTokens = Number.isFinite(this.maxBytesPerSecond)
      ? Math.max(this.maxBytesPerSecond, 64_000)
      : Number.POSITIVE_INFINITY;

    if (
      this.pauseWhenHidden &&
      typeof document !== "undefined" &&
      typeof document.addEventListener === "function"
    ) {
      const onVis = () => {
        if (this.disposed) return;
        this.refreshSuspendedStatuses();
        if (!this.isDocumentHidden()) this.schedulePump();
      };
      document.addEventListener("visibilitychange", onVis);
      this.visibilityCleanup = () => document.removeEventListener("visibilitychange", onVis);
    }
  }

  get generation(): number {
    return this.sessionGeneration;
  }

  get parkedCount(): number {
    return this.parkedCuts.size;
  }

  isUnadoptedWarmCut(cutId: string): boolean {
    const cut = this.cutsByCutId.get(cutId);
    return Boolean(cut && !cut.promoted && !cut.disposed);
  }

  // ---- Capabilities -------------------------------------------------------

  recordServerCapabilities(capabilities: readonly string[] | undefined): void {
    if (!capabilities) return;
    this.knownCapabilities = new Set(capabilities);
    this.scheduledWindowsUnsupported = !this.knownCapabilities.has(SCHEDULED_WINDOWS_CAPABILITY);
  }

  noteScheduledWindowsSupported(): void {
    if (!this.knownCapabilities) this.knownCapabilities = new Set();
    this.knownCapabilities.add(SCHEDULED_WINDOWS_CAPABILITY);
    this.scheduledWindowsUnsupported = false;
  }

  private isScheduledWindowsKnownUnsupported(): boolean {
    return (
      this.scheduledWindowsUnsupported ||
      (this.knownCapabilities !== undefined &&
        !this.knownCapabilities.has(SCHEDULED_WINDOWS_CAPABILITY))
    );
  }

  isScheduledWindowsUnsupported(): boolean {
    return this.isScheduledWindowsKnownUnsupported();
  }

  // ---- Environment checks -------------------------------------------------

  private isDocumentHidden(): boolean {
    if (!this.pauseWhenHidden) return false;
    return typeof document !== "undefined" && document.visibilityState === "hidden";
  }

  private isSaveDataEnabled(): boolean {
    if (!this.respectSaveData) return false;
    const nav = globalThis.navigator as
      | { readonly connection?: { readonly saveData?: boolean } }
      | undefined;
    return nav?.connection?.saveData === true;
  }

  // ---- Foreground holds & priority scopes ---------------------------------

  acquireHold(
    reason: string,
    priority: Priority = "user-visible",
    isWithPriority = false,
  ): () => void {
    if (this.disposed) return () => {};
    const id = `hold:${++this.holdSeq}`;
    this.activeHolds.set(id, { id, reason, priority, isWithPriority });
    this.cancelResumeTimer();
    this.cancelPendingIdleCallbacks();
    this.refreshSuspendedStatuses();

    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (!this.activeHolds.delete(id)) return;
      if (this.disposed) return;
      if (this.activeHolds.size === 0) {
        this.scheduleResumeAfterQuiet();
      } else {
        this.refreshSuspendedStatuses();
      }
    };
  }

  enterPriorityScope(priority: Priority): PriorityScopeHandle {
    const id = `scope:${++this.holdSeq}`;
    let active = true;
    const releaseHold = isForegroundPriority(priority)
      ? this.acquireHold("with-priority", priority, true)
      : () => {};
    return {
      id,
      priority,
      get active() {
        return active;
      },
      release: () => {
        if (!active) return;
        active = false;
        releaseHold();
      },
    };
  }

  withPriority<T>(priority: Priority, fn: () => T): T {
    const scope = this.enterPriorityScope(priority);
    try {
      const result = fn();
      if (
        result !== null &&
        (typeof result === "object" || typeof result === "function") &&
        typeof (result as unknown as PromiseLike<unknown>).then === "function"
      ) {
        return Promise.resolve(result).finally(() => scope.release()) as unknown as T;
      }
      scope.release();
      return result;
    } catch (error) {
      scope.release();
      throw error;
    }
  }

  private activeWithPriorityHold(): HoldEntry | undefined {
    let highest: HoldEntry | undefined;
    for (const h of this.activeHolds.values()) {
      if (!h.isWithPriority) continue;
      if (!highest || priorityRank(h.priority) > priorityRank(highest.priority)) {
        highest = h;
      }
    }
    return highest;
  }

  onOnlineChange(online: boolean): void {
    if (this.disposed) return;
    this.refreshSuspendedStatuses();
    if (online) {
      this.schedulePump();
    }
  }

  private cancelResumeTimer(): void {
    if (this.resumeTimer !== undefined) {
      this.clock.clearTimeout(this.resumeTimer);
      this.resumeTimer = undefined;
    }
  }

  private scheduleResumeAfterQuiet(): void {
    this.cancelResumeTimer();
    if (this.disposed) return;
    if (this.resumeDelayMs <= 0) {
      this.refreshSuspendedStatuses();
      this.schedulePump();
      return;
    }
    this.resumeTimer = this.clock.setTimeout(() => {
      this.resumeTimer = undefined;
      if (this.disposed) return;
      if (this.activeHolds.size > 0) return;
      this.refreshSuspendedStatuses();
      this.pump();
    }, this.resumeDelayMs);
  }

  private cancelPendingIdleCallbacks(): void {
    for (const cut of this.activeCutsByKey.values()) {
      this.cancelCutIdleCallback(cut);
    }
  }

  private cancelCutIdleCallback(cut: WarmCutRecord): void {
    const pending = cut.idlePendingHandle;
    if (!pending) return;
    cut.idlePendingHandle = undefined;
    if (pending.isIdleApi && this.clock.cancelIdleCallback) {
      this.clock.cancelIdleCallback(pending.handle);
    } else {
      this.clock.clearTimeout(pending.handle);
    }
    if (
      !cut.disposed &&
      !cut.promoted &&
      !cut.inFlight &&
      cut.jobs.size > 0 &&
      cut.sessionGeneration === this.sessionGeneration &&
      this.activeCutsByKey.get(cut.key) === cut &&
      !this.queue.includes(cut)
    ) {
      this.queue.push(cut);
    }
  }

  // ---- Byte budget token bucket -------------------------------------------

  private refillTokens(): void {
    if (!Number.isFinite(this.maxBytesPerSecond)) return;
    const now = this.clock.now();
    const elapsedMs = Math.max(0, now - this.lastRefillAt);
    this.lastRefillAt = now;
    const burst = Math.max(this.maxBytesPerSecond, 64_000);
    this.byteTokens = Math.min(burst, this.byteTokens + (elapsedMs / 1000) * this.maxBytesPerSecond);
  }

  private chargeBytes(bytes: number): void {
    if (!Number.isFinite(this.maxBytesPerSecond)) return;
    this.refillTokens();
    this.byteTokens -= bytes;
  }

  private scheduleRefillWakeup(): void {
    if (this.refillTimer !== undefined || !Number.isFinite(this.maxBytesPerSecond) || this.disposed) {
      return;
    }
    this.refillTokens();
    if (this.byteTokens > 0) return;
    const waitMs = Math.max(1, Math.ceil((-this.byteTokens / this.maxBytesPerSecond) * 1000));
    this.refillTimer = this.clock.setTimeout(() => {
      this.refillTimer = undefined;
      if (this.disposed) return;
      this.refillTokens();
      this.refreshSuspendedStatuses();
      this.pump();
    }, waitMs);
  }

  private totalRetainedWarmBytes(): number {
    let total = 0;
    for (const cut of this.activeCutsByKey.values()) {
      if (!cut.promoted && !cut.disposed) total += cut.bytes;
    }
    for (const cut of this.parkedCuts.values()) {
      if (!cut.promoted && !cut.disposed && !this.activeCutsByKey.has(cut.key)) {
        total += cut.bytes;
      }
    }
    return total;
  }

  // ---- Trace helper -------------------------------------------------------

  private recordTrace(entry: Omit<SchedulerTraceEntry, "timestamp">): void {
    if (this.trace.length >= MAX_TRACE_ENTRIES) this.trace.shift();
    this.trace.push({ timestamp: this.clock.now(), ...entry });
  }

  // ---- Public scheduled preload entry -------------------------------------

  schedulePreload(
    view: ViewDef<any, any>,
    params: Params,
    options: PreloadOptions = {},
  ): PreloadHandle {
    const id = `warm:${++this.jobSeq}`;
    const now = this.clock.now();
    const key = this.host.canonicalKey(view.name, params);
    const requestedPriority: Priority = options.priority ?? "background";
    const strategy: "eager" | "expand" =
      options.strategy ??
      (options.chunkSize !== undefined || options.maxRows !== undefined ? "expand" : "eager");
    const declaredLimit = view.plan.server.limit?.count;
    const rawTarget = options.maxRows ?? declaredLimit;
    const targetRows =
      rawTarget !== undefined && declaredLimit !== undefined
        ? Math.min(rawTarget, declaredLimit)
        : rawTarget;
    const chunkSize =
      strategy === "expand"
        ? Math.max(1, Math.floor(options.chunkSize ?? this.defaultChunkSize))
        : undefined;
    const ttlMs = options.ttlMs ?? 30_000;
    const fallback = options.fallback ?? "error";

    // Check immediate failure/abort conditions BEFORE touching any cuts
    if (options.signal?.aborted) {
      return this.createImmediateSettledHandle(
        id,
        view,
        { state: "cancelled", loadedRows: 0, ...(targetRows !== undefined ? { targetRows } : {}), chunks: 0, inFlight: false },
        { state: "cancelled", reason: "aborted" },
      );
    }

    if (strategy === "expand") {
      if (view.plan.serverAggregate || (view as { opaque?: boolean }).opaque === true) {
        const err = new WarmError(
          "capability",
          `View "${view.name}" does not support strategy "expand" (aggregate or opaque view).`,
        );
        return this.createImmediateSettledHandle(
          id,
          view,
          {
            state: "failed",
            reason: "capability",
            loadedRows: 0,
            ...(targetRows !== undefined ? { targetRows } : {}),
            chunks: 0,
            inFlight: false,
          },
          { state: "failed", error: err },
        );
      }
      if (this.isScheduledWindowsKnownUnsupported() && fallback !== "eager") {
        const err = new WarmError(
          "capability",
          `Server does not advertise "${SCHEDULED_WINDOWS_CAPABILITY}" capability for chunked expansion.`,
        );
        return this.createImmediateSettledHandle(
          id,
          view,
          {
            state: "failed",
            reason: "capability",
            loadedRows: 0,
            ...(targetRows !== undefined ? { targetRows } : {}),
            chunks: 0,
            inFlight: false,
          },
          { state: "failed", error: err },
        );
      }
    }

    // Check if an already-parked warm cut satisfies this request!
    const existingParked = this.parkedCuts.get(key);
    let cut = this.activeCutsByKey.get(key);
    let remainingParkedTtlMs = 0;
    if (!cut && existingParked && !existingParked.disposed && existingParked.sessionGeneration === this.sessionGeneration) {
      // Refresh LRU position & preserve remaining parked TTL
      remainingParkedTtlMs =
        existingParked.parkedExpiresAt !== undefined
          ? Math.max(0, existingParked.parkedExpiresAt - now)
          : 0;
      this.parkedCuts.delete(key);
      if (existingParked.parkedTimer !== undefined) {
        this.clock.clearTimeout(existingParked.parkedTimer);
        existingParked.parkedTimer = undefined;
      }
      existingParked.parked = false;
      existingParked.completedMaxTtlMs = Math.max(existingParked.completedMaxTtlMs, remainingParkedTtlMs);
      cut = existingParked;
      this.activeCutsByKey.set(key, cut);
    }

    if (!cut) {
      cut = {
        key,
        view,
        params,
        sessionGeneration: this.sessionGeneration,
        jobs: new Set(),
        confirmedRows: 0,
        exhausted: false,
        chunks: 0,
        bytes: 0,
        effectivePriority: requestedPriority,
        promoted: false,
        parked: false,
        completedMaxTtlMs: 0,
        disposed: false,
      };
      this.activeCutsByKey.set(key, cut);
    }

    let resolveDone!: (result: WarmResult) => void;
    const rawDone = new Promise<WarmResult>((resolve) => {
      resolveDone = resolve;
    });

    const effectiveStrategy: "eager" | "expand" =
      strategy === "expand" && this.isScheduledWindowsKnownUnsupported() && fallback === "eager"
        ? "eager"
        : strategy;

    const job: WarmJobRecord = {
      id,
      cut,
      view,
      requestedPriority,
      effectivePriority: requestedPriority,
      strategy: effectiveStrategy,
      ...(chunkSize !== undefined ? { chunkSize } : {}),
      ...(targetRows !== undefined ? { targetRows } : {}),
      ttlMs,
      fallback,
      manualPaused: false,
      settled: false,
      queuedAt: now,
      lastTransitionAt: now,
      statusValue: {
        state: "queued",
        loadedRows: cut.confirmedRows,
        ...(targetRows !== undefined ? { targetRows } : {}),
        chunks: cut.chunks,
        ...(cut.bytes > 0 ? { bytes: cut.bytes } : {}),
        inFlight: Boolean(cut.inFlight),
        ...(cut.hasMore !== undefined ? { hasMore: cut.hasMore } : {}),
      },
      statusListeners: new Set(),
      resolveDone,
    };

    const statusLive = createLiveValue<WarmStatus>(
      () => job.statusValue,
      (listener) => {
        job.statusListeners.add(listener);
        return () => job.statusListeners.delete(listener);
      },
    );

    const checkSelfDeadlock = () => {
      if (job.settled || job.manualPaused) return;
      const withPrio = this.activeWithPriorityHold();
      if (!withPrio) return;
      if (!isForegroundPriority(job.effectivePriority)) {
        job.effectivePriority = withPrio.priority;
        job.promotionReason = "with-priority-dependency";
        this.recomputeCutPriority(job.cut);
        this.traceJob(job, "promoted", "with-priority-dependency");
        this.schedulePump();
      }
    };

    // Wrap `done` so awaiting `job.done` inside `client.withPriority(...)` detects and resolves self-deadlock!
    const doneWrapper: Promise<WarmResult> = {
      [Symbol.toStringTag]: "Promise",
      then(onfulfilled, onrejected) {
        checkSelfDeadlock();
        return rawDone.then(onfulfilled, onrejected);
      },
      catch(onrejected) {
        checkSelfDeadlock();
        return rawDone.catch(onrejected);
      },
      finally(onfinally) {
        checkSelfDeadlock();
        return rawDone.finally(onfinally);
      },
    };

    const cancelFn = (reason = "manual") => {
      this.cancelJob(job, reason);
    };

    const handle: PreloadHandle = Object.assign(
      () => cancelFn("manual"),
      {
        id,
        status: statusLive,
        pause: () => this.pauseJob(job),
        resume: () => this.resumeJob(job),
        cancel: cancelFn,
        get done(): Promise<WarmResult> {
          checkSelfDeadlock();
          return doneWrapper;
        },
      },
    );
    job.handle = handle;

    cut.jobs.add(job);
    this.activeJobs.set(id, job);
    this.recomputeCutPriority(cut);
    this.recordTrace({ jobId: id, view: view.name, event: "queued" });

    // Wire AbortSignal
    if (options.signal) {
      const onAbort = () => this.cancelJob(job, "aborted");
      options.signal.addEventListener("abort", onAbort, { once: true });
      job.abortCleanup = () => options.signal!.removeEventListener("abort", onAbort);
    }

    // Wire deadlineMs
    if (options.deadlineMs !== undefined && Number.isFinite(options.deadlineMs) && options.deadlineMs >= 0) {
      job.deadlineTimer = this.clock.setTimeout(() => {
        job.deadlineTimer = undefined;
        if (!job.settled) this.cancelJob(job, "deadline");
      }, options.deadlineMs);
    }

    // If the cut already satisfies this job, settle immediately!
    if (cut.runtime && !cut.inFlight) {
      const alreadyDone =
        cut.exhausted ||
        (targetRows !== undefined &&
          cut.confirmedLimit !== undefined &&
          cut.confirmedLimit >= targetRows);
      if (alreadyDone) {
        const reason: "target" | "exhausted" = cut.exhausted ? "exhausted" : "target";
        this.settleJob(job, { state: "completed", reason }, this.makeStatus(job, "completed", false));
        const effectiveTtlMs = Math.max(remainingParkedTtlMs, ttlMs);
        if (cut.jobs.size === 0) {
          this.maybeParkOrReleaseCut(cut, effectiveTtlMs);
        } else {
          cut.completedMaxTtlMs = Math.max(cut.completedMaxTtlMs, effectiveTtlMs);
        }
        return handle;
      }
    }

    // Update initial status if currently blocked (e.g. foreground hold / offline / hidden)
    const initialBlock = this.blockerReasonForJob(job);
    if (initialBlock) {
      this.updateJobStatus(job, {
        ...job.statusValue,
        state: "suspended",
        reason: initialBlock,
      });
    }

    if (!this.queue.includes(cut)) {
      this.queue.push(cut);
    }
    this.schedulePump();
    return handle;
  }

  private createImmediateSettledHandle(
    id: string,
    view: ViewDef<any, any>,
    status: WarmStatus,
    result: WarmResult,
  ): PreloadHandle {
    const done = Promise.resolve(result);
    const statusLive = createLiveValue<WarmStatus>(
      () => status,
      () => () => {},
    );
    this.recordTrace({
      jobId: id,
      view: view.name,
      event: result.state === "failed" ? "failed" : "cancelled",
      ...(status.reason ? { reason: status.reason } : {}),
    });
    return Object.assign(() => {}, {
      id,
      status: statusLive,
      pause() {},
      resume() {},
      cancel() {},
      done,
    });
  }

  // ---- Job controls -------------------------------------------------------

  private pauseJob(job: WarmJobRecord): void {
    if (job.settled || job.manualPaused) return;
    job.manualPaused = true;
    this.recomputeCutPriority(job.cut);
    this.updateJobStatus(job, {
      ...job.statusValue,
      state: "suspended",
      reason: "manual",
      inFlight: Boolean(job.cut.inFlight),
    });
    this.traceJob(job, "suspended", "manual");
  }

  private resumeJob(job: WarmJobRecord): void {
    if (job.settled || !job.manualPaused) return;
    job.manualPaused = false;
    this.recomputeCutPriority(job.cut);
    const block = this.blockerReasonForJob(job);
    if (block) {
      this.updateJobStatus(job, {
        ...job.statusValue,
        state: "suspended",
        reason: block,
        inFlight: Boolean(job.cut.inFlight),
      });
    } else {
      this.updateJobStatus(job, {
        ...job.statusValue,
        state: job.cut.inFlight ? "running" : "queued",
        inFlight: Boolean(job.cut.inFlight),
      });
      this.traceJob(job, "resumed");
      if (!this.queue.includes(job.cut)) this.queue.push(job.cut);
      this.schedulePump();
    }
  }

  private cancelJob(job: WarmJobRecord, reason: string): void {
    if (job.settled) return;
    const cut = job.cut;
    this.settleJob(job, { state: "cancelled", reason }, this.makeStatus(job, "cancelled", false));
    this.traceJob(job, "cancelled", reason);

    // If cut was already promoted to a visible foreground view, NEVER touch or dispose it!
    if (cut.promoted || (cut.runtime && this.host.hasForegroundLease(cut.runtime.cutId))) {
      return;
    }

    // Only dispose the physical cut if NO remaining active jobs hold a lease on it
    if (cut.jobs.size === 0 && !cut.parked) {
      if (cut.completedMaxTtlMs > 0 && cut.runtime) {
        this.maybeParkOrReleaseCut(cut, cut.completedMaxTtlMs);
      } else {
        this.disposeCut(cut, true);
      }
      this.schedulePump();
    } else {
      this.recomputeCutPriority(cut);
    }
  }

  private settleJob(job: WarmJobRecord, result: WarmResult, finalStatus: WarmStatus): void {
    if (job.settled) return;
    job.settled = true;
    if (job.deadlineTimer !== undefined) {
      this.clock.clearTimeout(job.deadlineTimer);
      job.deadlineTimer = undefined;
    }
    if (job.abortCleanup) {
      job.abortCleanup();
      job.abortCleanup = undefined;
    }
    job.cut.jobs.delete(job);
    this.activeJobs.delete(job.id);
    if (result.state === "completed") this.completedJobs += 1;
    this.updateJobStatus(job, finalStatus);
    job.statusListeners.clear();
    job.resolveDone(result);
  }

  private updateJobStatus(job: WarmJobRecord, next: WarmStatus): void {
    const prev = job.statusValue;
    if (
      prev.state === next.state &&
      prev.reason === next.reason &&
      prev.loadedRows === next.loadedRows &&
      prev.targetRows === next.targetRows &&
      prev.chunks === next.chunks &&
      prev.bytes === next.bytes &&
      prev.inFlight === next.inFlight &&
      prev.hasMore === next.hasMore
    ) {
      return;
    }
    job.statusValue = next;
    job.lastTransitionAt = this.clock.now();
    for (const listener of [...job.statusListeners]) {
      try {
        listener(next);
      } catch {
        /* ignore subscriber errors */
      }
    }
  }

  private recomputeCutPriority(cut: WarmCutRecord): void {
    let best: Priority | undefined;
    for (const j of cut.jobs) {
      if (j.settled || j.manualPaused) continue;
      best = best ? maxPriority(best, j.effectivePriority) : j.effectivePriority;
    }
    if (!best) return;
    const prev = cut.effectivePriority;
    cut.effectivePriority = best;
    if (cut.idlePendingHandle && priorityRank(best) > priorityRank("idle")) {
      this.cancelCutIdleCallback(cut);
    }
    if (cut.runtime && !cut.promoted && priorityRank(best) > priorityRank(prev)) {
      cut.runtime.sendPriority(best);
    }
  }

  // ---- Blocker evaluation -------------------------------------------------

  private traceJob(
    job: WarmJobRecord,
    event: SchedulerTraceEntry["event"],
    reason?: string,
    requestId?: number,
  ): void {
    this.recordTrace({
      jobId: job.id,
      view: job.view.name,
      event,
      ...(reason ? { reason } : {}),
      ...(job.cut.runtime ? { cutId: job.cut.runtime.cutId } : {}),
      ...(requestId !== undefined ? { requestId } : {}),
    });
  }

  private makeStatus(
    job: WarmJobRecord,
    state: WarmState,
    inFlight: boolean,
    reason?: WarmReason,
    opts?: { readonly chunks?: number; readonly bytes?: number; readonly hasMore?: boolean },
  ): WarmStatus {
    const cut = job.cut;
    const bytes = opts?.bytes ?? cut.bytes;
    const hasMore = opts && "hasMore" in opts ? opts.hasMore : cut.hasMore;
    return {
      state,
      ...(reason ? { reason } : {}),
      loadedRows: cut.confirmedRows,
      ...(job.targetRows !== undefined ? { targetRows: job.targetRows } : {}),
      chunks: opts?.chunks ?? cut.chunks,
      ...(bytes > 0 || opts?.bytes !== undefined ? { bytes } : {}),
      inFlight,
      ...(hasMore !== undefined ? { hasMore } : {}),
    };
  }

  private retainedBytesIfBounded(): number {
    return Number.isFinite(this.maxBufferedBytes) ? this.totalRetainedWarmBytes() : 0;
  }

  private blockerReasonForJob(job: WarmJobRecord, retainedBytes?: number): WarmReason | undefined {
    if (job.manualPaused) return "manual";
    if (!this.host.isOnline()) return "offline";
    if (isForegroundPriority(job.effectivePriority)) return undefined;
    if (this.activeHolds.size > 0 || this.resumeTimer !== undefined) return "foreground";
    if (job.effectivePriority === "idle") {
      if (this.isDocumentHidden()) return "hidden";
      if (this.isSaveDataEnabled()) return "budget";
    }
    if (Number.isFinite(this.maxBytesPerSecond)) {
      this.refillTokens();
      if (this.byteTokens <= 0) return "budget";
    }
    if (Number.isFinite(this.maxBufferedBytes) && (retainedBytes ?? this.totalRetainedWarmBytes()) >= this.maxBufferedBytes) {
      return "budget";
    }
    return undefined;
  }

  private refreshSuspendedStatuses(retainedBytes = this.retainedBytesIfBounded()): void {
    for (const job of this.activeJobs.values()) {
      if (job.settled) continue;
      if (job.cut.inFlight) continue;
      const reason = this.blockerReasonForJob(job, retainedBytes);
      if (reason) {
        if (job.statusValue.state !== "suspended" || job.statusValue.reason !== reason) {
          this.updateJobStatus(job, {
            ...job.statusValue,
            state: "suspended",
            reason,
            inFlight: false,
          });
          this.traceJob(job, "suspended", reason);
        }
      } else if (job.statusValue.state === "suspended") {
        this.updateJobStatus(job, this.makeStatus(job, "queued", false));
        this.traceJob(job, "resumed");
      }
    }
  }

  // ---- Scheduling pump (round-robin + aging + idle callback) --------------

  private schedulePump(): void {
    if (this.disposed || this.pumpScheduled) return;
    this.pumpScheduled = true;
    queueMicrotask(() => {
      this.pumpScheduled = false;
      if (!this.disposed) this.pump();
    });
  }

  private pump(): void {
    if (this.disposed) return;
    this.refillTokens();

    let retainedBytes = this.retainedBytesIfBounded();
    if (Number.isFinite(this.maxBufferedBytes)) {
      while (retainedBytes >= this.maxBufferedBytes && this.parkedCuts.size > 0) {
        const oldest = this.parkedCuts.entries().next().value;
        if (!oldest) break;
        const cut = oldest[1];
        const b = !cut.promoted && !cut.disposed ? cut.bytes : 0;
        this.evictParkedEntry(oldest[0], cut, true);
        if (cut.disposed || this.activeCutsByKey.get(cut.key) !== cut) retainedBytes = Math.max(0, retainedBytes - b);
      }
    }

    this.refreshSuspendedStatuses(retainedBytes);

    while (!this.disposed) {
      const next = this.selectNextDispatchableCut(retainedBytes);
      if (!next) break;
      const { cut, priority } = next;

      if (priority === "idle") {
        if (cut.idlePendingHandle) break;
        const gen = this.sessionGeneration;
        const runIdle = () => {
          cut.idlePendingHandle = undefined;
          if (this.disposed || gen !== this.sessionGeneration) return;
          if (cut.disposed || cut.promoted || cut.inFlight) return;
          const idleRetained = this.retainedBytesIfBounded();
          const eligiblePriority = this.isCutEligibleNow(cut, idleRetained);
          if (!eligiblePriority) {
            if (
              cut.jobs.size > 0 &&
              this.activeCutsByKey.get(cut.key) === cut &&
              !this.queue.includes(cut)
            ) {
              this.queue.push(cut);
            }
            this.refreshSuspendedStatuses(idleRetained);
            return;
          }
          this.dispatchCut(cut, eligiblePriority);
          this.schedulePump();
        };
        if (this.clock.requestIdleCallback) {
          const handle = this.clock.requestIdleCallback(() => runIdle());
          cut.idlePendingHandle = { handle, isIdleApi: true };
        } else {
          const handle = this.clock.setTimeout(runIdle, 0);
          cut.idlePendingHandle = { handle, isIdleApi: false };
        }
        // Only schedule one idle callback per pump tick when concurrency is tight
        break;
      }

      const bytesBefore = cut.bytes;
      this.dispatchCut(cut, priority);
      if (cut.disposed && bytesBefore > 0) {
        retainedBytes = Math.max(0, retainedBytes - bytesBefore);
      }
    }

    // If blocked on byte tokens, schedule automatic refill wakeup
    if (Number.isFinite(this.maxBytesPerSecond) && this.byteTokens <= 0 && this.queue.length > 0) {
      this.scheduleRefillWakeup();
    }
  }

  private eligibleJobsOf(cut: WarmCutRecord): WarmJobRecord[] {
    const out: WarmJobRecord[] = [];
    for (const j of cut.jobs) {
      if (!j.settled && !j.manualPaused) out.push(j);
    }
    return out;
  }

  private isCutEligibleNow(cut: WarmCutRecord, retainedBytes?: number): Priority | undefined {
    if (cut.disposed || cut.promoted || cut.inFlight) return undefined;
    if (cut.sessionGeneration !== this.sessionGeneration) return undefined;
    const eligible = this.eligibleJobsOf(cut);
    if (eligible.length === 0) return undefined;
    let best: Priority = eligible[0]!.effectivePriority;
    for (let i = 1; i < eligible.length; i++) {
      best = maxPriority(best, eligible[i]!.effectivePriority);
    }
    if (!this.host.isOnline()) return undefined;
    if (isForegroundPriority(best)) return best;
    if (this.activeHolds.size > 0 || this.resumeTimer !== undefined) return undefined;
    if (this.inFlightBgCount >= this.bgConcurrency) return undefined;
    if (best === "idle" && (this.isDocumentHidden() || this.isSaveDataEnabled())) return undefined;
    if (Number.isFinite(this.maxBytesPerSecond) && this.byteTokens <= 0) return undefined;
    if (Number.isFinite(this.maxBufferedBytes)) {
      const retained = retainedBytes ?? this.totalRetainedWarmBytes();
      if (retained >= this.maxBufferedBytes) return undefined;
    }
    return best;
  }

  private selectNextDispatchableCut(
    retainedBytes: number,
  ):
    | { readonly cut: WarmCutRecord; readonly priority: Priority }
    | undefined {
    const now = this.clock.now();
    let bestIdx = -1;
    let bestScore = -Infinity;
    let bestPriority: Priority = "idle";

    // Clean out dead entries while scanning
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const c = this.queue[i]!;
      if (c.disposed || c.promoted || c.jobs.size === 0) {
        this.queue.splice(i, 1);
      }
    }

    for (let i = 0; i < this.queue.length; i++) {
      const cut = this.queue[i]!;
      if (cut.idlePendingHandle) continue;
      const prio = this.isCutEligibleNow(cut, retainedBytes);
      if (!prio) continue;

      // Priority class dominates; within same class, FIFO round-robin + aging
      let oldestQueuedAt = now;
      for (const j of cut.jobs) {
        if (!j.settled && !j.manualPaused && j.queuedAt < oldestQueuedAt) {
          oldestQueuedAt = j.queuedAt;
        }
      }
      const ageMs = Math.max(0, now - oldestQueuedAt);
      const agingBoost = Math.min(500, ageMs / 10);
      const score = priorityRank(prio) * 100_000 + agingBoost - i;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
        bestPriority = prio;
      }
    }

    if (bestIdx < 0) return undefined;
    const [cut] = this.queue.splice(bestIdx, 1);
    return { cut: cut!, priority: bestPriority };
  }

  private dispatchCut(cut: WarmCutRecord, priority: Priority): void {
    const eligible = this.eligibleJobsOf(cut);
    if (eligible.length === 0) return;

    const now = this.clock.now();
    const expandJobs = eligible.filter((j) => j.strategy === "expand");
    const wantExpand = expandJobs.length > 0;

    // Re-check capability right before first dispatch
    if (wantExpand && !cut.runtime && this.isScheduledWindowsKnownUnsupported()) {
      for (const j of expandJobs) {
        if (j.fallback === "eager") {
          j.strategy = "eager";
        } else {
          this.failJob(
            j,
            "capability",
            `Server does not advertise "${SCHEDULED_WINDOWS_CAPABILITY}" capability.`,
          );
        }
      }
      if (this.eligibleJobsOf(cut).length === 0) {
        if (cut.jobs.size === 0 && !cut.promoted) this.disposeCut(cut, false);
        return;
      }
    }

    const activeEligible = this.eligibleJobsOf(cut);
    const activeExpand = activeEligible.filter((j) => j.strategy === "expand");
    const useExpand = activeExpand.length > 0;

    let desiredTarget: number | undefined;
    let effectiveChunk = this.defaultChunkSize;
    if (useExpand) {
      effectiveChunk = Number.POSITIVE_INFINITY;
      for (const j of activeExpand) {
        if (j.chunkSize !== undefined && j.chunkSize < effectiveChunk) {
          effectiveChunk = j.chunkSize;
        }
        if (j.targetRows !== undefined) {
          desiredTarget = desiredTarget === undefined ? j.targetRows : Math.max(desiredTarget, j.targetRows);
        }
      }
      if (!Number.isFinite(effectiveChunk)) effectiveChunk = this.defaultChunkSize;
    }

    const countedInBg = !isForegroundPriority(priority);
    const reqId = ++this.requestSeq;

    if (!cut.runtime) {
      const firstLimit = useExpand
        ? desiredTarget !== undefined
          ? Math.min(effectiveChunk, desiredTarget)
          : effectiveChunk
        : cut.view.plan.server.limit?.count;
      const usedWindow = useExpand && firstLimit !== undefined;

      cut.inFlight = {
        requestId: reqId,
        ...(firstLimit !== undefined ? { requestedLimit: firstLimit } : {}),
        paramEpoch: 0,
        isInitial: true,
        usedWindow,
        countedInBgConcurrency: countedInBg,
      };
      if (countedInBg) this.inFlightBgCount += 1;

      const runtime = this.host.createWarmRuntime(cut.view, cut.params, {
        priority,
        ...(usedWindow ? { window: { requestId: reqId, limit: firstLimit } } : {}),
      });
      cut.runtime = runtime;
      this.cutsByCutId.set(runtime.cutId, cut);

      for (const j of activeEligible) {
        this.totalQueueDelayMs += Math.max(0, now - j.queuedAt);
        this.updateJobStatus(j, this.makeStatus(j, "running", true));
        this.traceJob(j, "dispatched", undefined, reqId);
      }

      // Local-only views have no remote round-trip: settle immediately!
      if (!runtime.remote) {
        this.completeLocalWarmCut(cut);
      }
    } else {
      const baseConfirmed = cut.confirmedLimit ?? cut.confirmedRows;
      const nextLimit = useExpand
        ? desiredTarget !== undefined
          ? Math.min(baseConfirmed + effectiveChunk, desiredTarget)
          : baseConfirmed + effectiveChunk
        : (cut.view.plan.server.limit?.count ?? 0);
      const paramEpoch = cut.runtime.getParamEpoch();

      cut.inFlight = {
        requestId: reqId,
        ...(nextLimit > 0 ? { requestedLimit: nextLimit } : {}),
        paramEpoch,
        isInitial: false,
        usedWindow: true,
        countedInBgConcurrency: countedInBg,
      };
      if (countedInBg) this.inFlightBgCount += 1;

      cut.runtime.requestWindowLimit(nextLimit, reqId, priority);

      for (const j of activeEligible) {
        this.updateJobStatus(j, this.makeStatus(j, "running", true));
        this.traceJob(j, "dispatched", undefined, reqId);
      }
    }
  }

  private completeLocalWarmCut(cut: WarmCutRecord): void {
    const grant = cut.inFlight;
    cut.inFlight = undefined;
    if (grant?.countedInBgConcurrency) {
      this.inFlightBgCount = Math.max(0, this.inFlightBgCount - 1);
    }
    cut.confirmedRows = cut.runtime?.confirmedRowCount() ?? 0;
    cut.chunks += 1;
    cut.hasMore = false;
    cut.exhausted = true;
    let maxTtl = 0;
    for (const j of [...cut.jobs]) {
      maxTtl = Math.max(maxTtl, j.ttlMs);
      this.settleJob(j, { state: "completed", reason: "exhausted" }, this.makeStatus(j, "completed", false));
    }
    this.maybeParkOrReleaseCut(cut, maxTtl);
    this.schedulePump();
  }

  private failJob(job: WarmJobRecord, code: WarmReason, message: string): void {
    const err = new WarmError(code, message);
    this.settleJob(job, { state: "failed", error: err }, this.makeStatus(job, "failed", false, code));
    this.traceJob(job, "failed", code);
  }

  // ---- Frame confirmation hook (called by ClientRuntime after applying deltas) ----

  onFrameApplied(cutId: string, frame: DeltaFrame): void {
    if (frame.capabilities !== undefined) {
      this.recordServerCapabilities(frame.capabilities);
    } else if (frame.windowReady !== undefined) {
      this.noteScheduledWindowsSupported();
    }

    const cut = this.cutsByCutId.get(cutId);
    if (!cut || cut.disposed || cut.promoted) return;
    if (cut.sessionGeneration !== this.sessionGeneration) return;

    const bytes = estimateFrameBytes(frame);
    cut.bytes += bytes;
    this.totalBytesMeasured += bytes;
    this.chargeBytes(bytes);

    if (cut.runtime) {
      cut.confirmedRows = cut.runtime.confirmedRowCount();
    }

    const grant = cut.inFlight;
    if (!grant) {
      if (frame.windowReady) {
        cut.confirmedLimit = frame.windowReady.appliedLimit;
        cut.hasMore = frame.windowReady.hasMore;
        cut.exhausted = frame.windowReady.exhausted === true || frame.windowReady.hasMore === false;
      } else if (frame.hasMore !== undefined) {
        cut.hasMore = frame.hasMore;
        cut.exhausted = !frame.hasMore;
      }
      // Unrelated live delta or heartbeat on a paused/parked warm cut: update loadedRows/bytes ONLY!
      for (const j of cut.jobs) {
        if (j.settled) continue;
        this.updateJobStatus(j, {
          ...j.statusValue,
          loadedRows: cut.confirmedRows,
          bytes: cut.bytes,
          ...(cut.hasMore !== undefined ? { hasMore: cut.hasMore } : {}),
        });
      }
      return;
    }

    const frameEpoch = frame.paramEpoch ?? 0;

    if (grant.usedWindow) {
      if (!frame.windowReady) {
        if (
          (grant.isInitial && !this.knownCapabilities?.has(SCHEDULED_WINDOWS_CAPABILITY)) ||
          this.isScheduledWindowsKnownUnsupported()
        ) {
          // Server responded to a windowed request with NO windowReady and NO capability!
          this.scheduledWindowsUnsupported = true;
          cut.inFlight = undefined;
          if (grant.countedInBgConcurrency) {
            this.inFlightBgCount = Math.max(0, this.inFlightBgCount - 1);
          }
          cut.confirmedLimit = cut.view.plan.server.limit?.count;
          cut.hasMore = frame.hasMore ?? false;
          cut.exhausted = !cut.hasMore;
          let maxTtl = cut.completedMaxTtlMs;
          let anyCompleted = false;
          for (const j of [...cut.jobs]) {
            if (j.settled) continue;
            if (j.strategy === "eager" || j.fallback === "eager") {
              maxTtl = Math.max(maxTtl, j.ttlMs);
              anyCompleted = true;
              const reason: "target" | "exhausted" = cut.exhausted ? "exhausted" : "target";
              this.settleJob(j, { state: "completed", reason }, this.makeStatus(j, "completed", false, undefined, { chunks: cut.chunks + 1, bytes: cut.bytes, hasMore: frame.hasMore }));
            } else {
              this.failJob(
                j,
                "capability",
                `Server does not support "${SCHEDULED_WINDOWS_CAPABILITY}" (missing windowReady fence).`,
              );
            }
          }
          if (anyCompleted) {
            cut.chunks += 1;
            if (cut.jobs.size === 0) this.maybeParkOrReleaseCut(cut, maxTtl);
          } else if (cut.jobs.size === 0 && !cut.promoted) {
            this.disposeCut(cut, false);
          }
          this.schedulePump();
          return;
        }
        // Otherwise: unrelated live delta / heartbeat before windowReady arrives -> DO NOT ADVANCE!
        return;
      }

      // Verify exact fence match: (paramEpoch, requestId)
      if (frameEpoch !== grant.paramEpoch || frame.windowReady.requestId !== grant.requestId) {
        return;
      }

      // Fence confirmed!
      cut.inFlight = undefined;
      if (grant.countedInBgConcurrency) {
        this.inFlightBgCount = Math.max(0, this.inFlightBgCount - 1);
      }

      const wr = frame.windowReady;
      cut.confirmedLimit = wr.appliedLimit;
      cut.hasMore = wr.hasMore;
      cut.exhausted = wr.exhausted === true || wr.hasMore === false;
      cut.chunks += 1;

      if (wr.rejected) {
        for (const j of [...cut.jobs]) {
          if (!j.settled) {
            this.failJob(j, "backpressure", "Server rejected scheduled window request.");
          }
        }
        if (cut.jobs.size === 0 && !cut.promoted) this.disposeCut(cut, false);
        this.schedulePump();
        return;
      }

      let maxCompletedTtl = cut.completedMaxTtlMs;
      let anyCompleted = cut.completedMaxTtlMs > 0;
      const retainedBytes = this.retainedBytesIfBounded();

      for (const j of [...cut.jobs]) {
        if (j.settled) continue;
        this.traceJob(j, "confirmed", undefined, wr.requestId);

        const reachedTarget =
          j.targetRows !== undefined && cut.confirmedLimit >= j.targetRows;

        if (cut.exhausted || reachedTarget) {
          const reason: "target" | "exhausted" = cut.exhausted ? "exhausted" : "target";
          maxCompletedTtl = Math.max(maxCompletedTtl, j.ttlMs);
          cut.completedMaxTtlMs = Math.max(cut.completedMaxTtlMs, j.ttlMs);
          anyCompleted = true;
          this.settleJob(j, { state: "completed", reason }, this.makeStatus(j, "completed", false, undefined, { bytes: cut.bytes }));
          this.traceJob(j, "completed", reason);
        } else {
          // Job still needs more chunks; check if paused or blocked right now!
          const block = this.blockerReasonForJob(j, retainedBytes);
          this.updateJobStatus(j, this.makeStatus(j, block ? "suspended" : "queued", false, block, { bytes: cut.bytes }));
          if (block) this.traceJob(j, "suspended", block);
        }
      }

      if (cut.jobs.size === 0) {
        if (anyCompleted) {
          this.maybeParkOrReleaseCut(cut, maxCompletedTtl);
        } else {
          this.disposeCut(cut, false);
        }
      } else {
        // Round-robin: push cut to the back of the queue for its next chunk
        if (!this.queue.includes(cut)) this.queue.push(cut);
      }

      this.schedulePump();
      return;
    }

    // Eager scheduled job completion on matching epoch frame
    if (frameEpoch !== grant.paramEpoch) return;
    cut.inFlight = undefined;
    if (grant.countedInBgConcurrency) {
      this.inFlightBgCount = Math.max(0, this.inFlightBgCount - 1);
    }
    cut.chunks += 1;
    cut.confirmedLimit = frame.windowReady?.appliedLimit ?? cut.view.plan.server.limit?.count;
    cut.hasMore = frame.windowReady?.hasMore ?? frame.hasMore ?? false;
    cut.exhausted = frame.windowReady
      ? frame.windowReady.exhausted === true || frame.windowReady.hasMore === false
      : !cut.hasMore;

    let maxTtl = cut.completedMaxTtlMs;
    let anyCompleted = cut.completedMaxTtlMs > 0;
    const eagerRetainedBytes = this.retainedBytesIfBounded();
    for (const j of [...cut.jobs]) {
      if (j.settled) continue;
      const reachedTarget =
        cut.exhausted ||
        (j.targetRows !== undefined &&
          cut.confirmedLimit !== undefined &&
          cut.confirmedLimit >= j.targetRows);
      if (reachedTarget) {
        maxTtl = Math.max(maxTtl, j.ttlMs);
        cut.completedMaxTtlMs = Math.max(cut.completedMaxTtlMs, j.ttlMs);
        anyCompleted = true;
        const reason: "target" | "exhausted" = cut.exhausted ? "exhausted" : "target";
        this.settleJob(j, { state: "completed", reason }, this.makeStatus(j, "completed", false, undefined, { bytes: cut.bytes }));
        this.traceJob(j, "completed", reason);
      } else {
        const block = this.blockerReasonForJob(j, eagerRetainedBytes);
        this.updateJobStatus(j, this.makeStatus(j, block ? "suspended" : "queued", false, block, { bytes: cut.bytes }));
      }
    }
    if (cut.jobs.size === 0) {
      if (anyCompleted) {
        this.maybeParkOrReleaseCut(cut, maxTtl);
      } else {
        this.disposeCut(cut, false);
      }
    } else if (!this.queue.includes(cut)) {
      this.queue.push(cut);
    }
    this.schedulePump();
  }

  // ---- Foreground promotion & adoption ------------------------------------

  adoptForMount(
    view: ViewDef<any, any>,
    params: Params,
    options?: { readonly requirePrivateParamsMirror?: boolean },
  ): AdoptionOutcome {
    const key = this.host.canonicalKey(view.name, params);
    const declaredLimit = view.plan.server.limit?.count;

    // 1. Check active warming cuts first, then parked cuts
    let cut = this.activeCutsByKey.get(key);
    let wasParked = false;
    if (!cut) {
      cut = this.parkedCuts.get(key);
      wasParked = Boolean(cut);
    }
    if (!cut || cut.disposed || cut.promoted) return { kind: "none" };
    if (cut.sessionGeneration !== this.sessionGeneration) return { kind: "none" };

    // Params isolation check: never adopt a runtime lacking a private params mirror when explicit params are bound
    if (
      options?.requirePrivateParamsMirror &&
      cut.runtime &&
      !cut.runtime.hasPrivateParamsMirror
    ) {
      return { kind: "none" };
    }

    // Window compatibility check: never admit a superset wider than the route's declared window
    if (declaredLimit !== undefined) {
      if (cut.confirmedLimit !== undefined && cut.confirmedLimit > declaredLimit) {
        return { kind: "none" };
      }
      const effectiveRequested = cut.inFlight?.requestedLimit ?? cut.requestedLimit;
      if (effectiveRequested !== undefined && effectiveRequested > declaredLimit) {
        return { kind: "none" };
      }
      const runtimeLimit = cut.runtime?.windowLimit();
      if (runtimeLimit !== undefined && runtimeLimit > declaredLimit) {
        return { kind: "none" };
      }
    }

    // Remove from scheduler ownership atomically
    this.cancelCutIdleCallback(cut);
    if (cut.parkedTimer !== undefined) {
      this.clock.clearTimeout(cut.parkedTimer);
      cut.parkedTimer = undefined;
    }
    cut.parked = false;
    cut.promoted = true;
    this.activeCutsByKey.delete(key);
    this.parkedCuts.delete(key);
    const qIdx = this.queue.indexOf(cut);
    if (qIdx >= 0) this.queue.splice(qIdx, 1);

    const grant = cut.inFlight;
    cut.inFlight = undefined;
    if (grant?.countedInBgConcurrency) {
      this.inFlightBgCount = Math.max(0, this.inFlightBgCount - 1);
    }

    if (cut.runtime) {
      this.cutsByCutId.delete(cut.runtime.cutId);
    }

    this.prefetchedBytesUsed += cut.bytes;
    this.promotions += 1;

    // Settle every job pointing at this cut with `{ state: "promoted" }`
    for (const j of [...cut.jobs]) {
      j.promotionReason = "foreground-mount";
      this.settleJob(j, { state: "promoted" }, this.makeStatus(j, "promoted", false));
      this.traceJob(j, "promoted", cut.runtime ? "mid-flight-adoption" : "queued-promotion");
    }

    this.schedulePump();

    if (!cut.runtime) {
      return { kind: "promoted-queued" };
    }

    const effectiveRequestedLimit = grant?.requestedLimit ?? cut.requestedLimit;
    return {
      kind: "adopted-runtime",
      runtime: cut.runtime,
      ...(cut.confirmedLimit !== undefined ? { confirmedLimit: cut.confirmedLimit } : {}),
      ...(effectiveRequestedLimit !== undefined ? { requestedLimit: effectiveRequestedLimit } : {}),
      ...(cut.hasMore !== undefined ? { hasMore: cut.hasMore } : {}),
      exhausted: cut.exhausted,
      ...(grant?.requestId !== undefined ? { inFlightRequestId: grant.requestId } : {}),
      wasParked,
    };
  }

  // ---- Parked LRU warm cache (used by completed preloads & `client.park`) ----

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
  ): void {
    if (this.disposed || ttlMs <= 0) {
      if (!this.host.hasForegroundLease(runtime.cutId)) runtime.dispose();
      return;
    }
    const key = this.host.canonicalKey(runtime.view.name, runtime.params());
    const existing = this.parkedCuts.get(key);
    if (existing && existing.runtime !== runtime) {
      this.evictParkedEntry(key, existing, false);
    }
    const confirmedLimit = confirmedMeta ? confirmedMeta.confirmedLimit : runtime.windowLimit();
    const requestedLimit = confirmedMeta?.requestedLimit ?? runtime.windowLimit();
    const cut: WarmCutRecord = {
      key,
      view: runtime.view,
      params: runtime.params(),
      sessionGeneration: this.sessionGeneration,
      runtime,
      jobs: new Set(),
      ...(confirmedLimit !== undefined ? { confirmedLimit } : {}),
      ...(requestedLimit !== undefined ? { requestedLimit } : {}),
      confirmedRows: runtime.confirmedRowCount(),
      ...(confirmedMeta?.hasMore !== undefined ? { hasMore: confirmedMeta.hasMore } : {}),
      exhausted: confirmedMeta?.exhausted ?? false,
      chunks: 1,
      bytes: confirmedMeta?.bytes ?? Math.max(256, runtime.confirmedRowCount() * 256),
      effectivePriority: "background",
      promoted: false,
      parked: true,
      completedMaxTtlMs: ttlMs,
      disposed: false,
    };
    this.insertParkedCut(cut, ttlMs, maxParkedOverride);
  }

  private maybeParkOrReleaseCut(cut: WarmCutRecord, ttlMs: number): void {
    this.activeCutsByKey.delete(cut.key);
    const qIdx = this.queue.indexOf(cut);
    if (qIdx >= 0) this.queue.splice(qIdx, 1);
    if (cut.disposed || cut.promoted || !cut.runtime) return;
    if (ttlMs <= 0) {
      this.disposeCut(cut, true);
      return;
    }
    cut.parked = true;
    this.insertParkedCut(cut, ttlMs);
  }

  private insertParkedCut(cut: WarmCutRecord, ttlMs: number, maxParkedOverride?: number): void {
    const maxViews = Math.max(1, maxParkedOverride ?? this.cacheMaxViews);
    this.parkedCuts.delete(cut.key);
    if (cut.parkedTimer !== undefined) {
      this.clock.clearTimeout(cut.parkedTimer);
      cut.parkedTimer = undefined;
    }

    // Evict LRU parked entries (never active foreground views!)
    while (this.parkedCuts.size >= maxViews) {
      const oldest = this.parkedCuts.entries().next().value;
      if (!oldest) break;
      this.evictParkedEntry(oldest[0], oldest[1], true);
    }

    if (cut.runtime) {
      this.cutsByCutId.set(cut.runtime.cutId, cut);
    }
    cut.parked = true;
    cut.parkedExpiresAt = this.clock.now() + ttlMs;
    cut.parkedTimer = this.clock.setTimeout(() => {
      cut.parkedTimer = undefined;
      if (this.parkedCuts.get(cut.key) === cut) {
        this.evictParkedEntry(cut.key, cut, true);
      }
    }, ttlMs);
    this.parkedCuts.set(cut.key, cut);

    // Enforce maxBytes across parked entries
    this.evictParkedToFit(this.cacheMaxBytes);
  }

  private evictParkedToFit(maxBytes: number): void {
    if (!Number.isFinite(maxBytes)) return;
    let total = 0;
    for (const c of this.parkedCuts.values()) total += c.bytes;
    while (total > maxBytes && this.parkedCuts.size > 0) {
      const oldest = this.parkedCuts.entries().next().value;
      if (!oldest) break;
      total -= oldest[1].bytes;
      this.evictParkedEntry(oldest[0], oldest[1], true);
    }
  }

  private evictParkedEntry(key: string, cut: WarmCutRecord, countAsEviction: boolean): void {
    this.parkedCuts.delete(key);
    if (cut.parkedTimer !== undefined) {
      this.clock.clearTimeout(cut.parkedTimer);
      cut.parkedTimer = undefined;
    }
    cut.parked = false;
    if (cut.runtime && this.host.hasForegroundLease(cut.runtime.cutId)) {
      // Never evict an active foreground view!
      return;
    }
    if (countAsEviction) {
      this.evictions += 1;
      this.prefetchedBytesWasted += cut.bytes;
      this.recordTrace({
        jobId: "cache",
        view: cut.view.name,
        event: "evicted",
        reason: "lru-or-ttl",
        ...(cut.runtime ? { cutId: cut.runtime.cutId } : {}),
      });
    }
    this.disposeCut(cut, false);
  }

  private disposeCut(cut: WarmCutRecord, countWasted: boolean): void {
    if (cut.disposed) return;
    cut.disposed = true;
    this.cancelCutIdleCallback(cut);
    if (cut.parkedTimer !== undefined) {
      this.clock.clearTimeout(cut.parkedTimer);
      cut.parkedTimer = undefined;
    }
    this.activeCutsByKey.delete(cut.key);
    this.parkedCuts.delete(cut.key);
    const qIdx = this.queue.indexOf(cut);
    if (qIdx >= 0) this.queue.splice(qIdx, 1);

    const grant = cut.inFlight;
    cut.inFlight = undefined;
    if (grant?.countedInBgConcurrency) {
      this.inFlightBgCount = Math.max(0, this.inFlightBgCount - 1);
    }
    if (countWasted && !cut.promoted) {
      this.prefetchedBytesWasted += cut.bytes;
    }
    if (cut.runtime) {
      const rt = cut.runtime;
      this.cutsByCutId.delete(rt.cutId);
      if (!this.host.hasForegroundLease(rt.cutId)) {
        rt.dispose();
      }
    }
  }

  unregisterCut(cutId: string): void {
    const cut = this.cutsByCutId.get(cutId);
    if (!cut) return;
    this.cutsByCutId.delete(cutId);
    this.activeCutsByKey.delete(cut.key);
    this.parkedCuts.delete(cut.key);
    if (cut.parkedTimer !== undefined) {
      this.clock.clearTimeout(cut.parkedTimer);
      cut.parkedTimer = undefined;
    }
    this.cancelCutIdleCallback(cut);
    const grant = cut.inFlight;
    cut.inFlight = undefined;
    if (grant?.countedInBgConcurrency) {
      this.inFlightBgCount = Math.max(0, this.inFlightBgCount - 1);
    }
  }

  // ---- Session reset & disposal -------------------------------------------

  resetSession(reason: "session-reset" | "resync" | "disposed" = "session-reset"): void {
    // 1. Invalidate generation FIRST so late responses can NEVER repopulate caches!
    this.sessionGeneration += 1;
    this.cancelResumeTimer();
    if (this.refillTimer !== undefined) {
      this.clock.clearTimeout(this.refillTimer);
      this.refillTimer = undefined;
    }
    this.cancelPendingIdleCallbacks();

    // 2. Cancel and settle every active job cleanly
    for (const job of [...this.activeJobs.values()]) {
      this.settleJob(job, { state: "cancelled", reason }, {
        state: "cancelled",
        loadedRows: job.cut.confirmedRows,
        ...(job.targetRows !== undefined ? { targetRows: job.targetRows } : {}),
        chunks: job.cut.chunks,
        ...(job.cut.bytes > 0 ? { bytes: job.cut.bytes } : {}),
        inFlight: false,
        ...(job.cut.hasMore !== undefined ? { hasMore: job.cut.hasMore } : {}),
      });
    }
    this.activeJobs.clear();

    // 3. Dispose all warm & parked cuts
    const allCuts = new Set<WarmCutRecord>([
      ...this.activeCutsByKey.values(),
      ...this.parkedCuts.values(),
      ...this.cutsByCutId.values(),
    ]);
    this.activeCutsByKey.clear();
    this.parkedCuts.clear();
    this.cutsByCutId.clear();
    this.queue.length = 0;
    this.inFlightBgCount = 0;

    for (const cut of allCuts) {
      this.disposeCut(cut, false);
    }

    // 4. Reset capability cache on session reset / resync (new connection may differ)
    if (reason !== "disposed") {
      this.knownCapabilities = undefined;
      this.scheduledWindowsUnsupported = false;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.visibilityCleanup?.();
    this.visibilityCleanup = undefined;
    this.activeHolds.clear();
    this.resetSession("disposed");
  }

  // ---- Passive DevTools inspection (NEVER starts or keeps queries alive!) --

  inspect(): SchedulerInspectSnapshot {
    const holdReasons = new Set<string>();
    for (const h of this.activeHolds.values()) holdReasons.add(h.reason);
    if (this.resumeTimer !== undefined) holdReasons.add("quiet-resume-delay");

    let parkedEstimatedBytes = 0;
    for (const cut of this.parkedCuts.values()) parkedEstimatedBytes += cut.bytes;

    const jobs: SchedulerJobSnapshot[] = [...this.activeJobs.values()].map((j) => ({
      id: j.id,
      view: j.view.name,
      paramsRedacted: true as const,
      requestedPriority: j.requestedPriority,
      effectivePriority: j.effectivePriority,
      strategy: j.strategy,
      status: j.statusValue,
      ...(j.cut.inFlight?.requestedLimit !== undefined
        ? { requestedLimit: j.cut.inFlight.requestedLimit }
        : {}),
      ...(j.cut.confirmedLimit !== undefined ? { confirmedLimit: j.cut.confirmedLimit } : {}),
      ...(j.cut.runtime ? { cutId: j.cut.runtime.cutId } : {}),
      ...(j.promotionReason ? { promotionReason: j.promotionReason } : {}),
      queuedAt: j.queuedAt,
      lastTransitionAt: j.lastTransitionAt,
    }));

    return {
      activeHoldReasons: [...holdReasons],
      holdCount: this.activeHolds.size,
      inFlightCount: this.inFlightBgCount,
      capabilities: this.knownCapabilities ? [...this.knownCapabilities] : [],
      jobs,
      metrics: {
        prefetchedBytesUsed: this.prefetchedBytesUsed,
        prefetchedBytesWasted: this.prefetchedBytesWasted,
        totalBytesMeasured: this.totalBytesMeasured,
        promotions: this.promotions,
        evictions: this.evictions,
        totalQueueDelayMs: this.totalQueueDelayMs,
        completedJobs: this.completedJobs,
      },
      cache: {
        parkedViews: this.parkedCuts.size,
        maxViews: this.cacheMaxViews,
        estimatedBytes: parkedEstimatedBytes,
        maxBytes: this.cacheMaxBytes,
      },
      trace: [...this.trace],
    };
  }
}
