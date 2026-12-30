/**
 * Zero-dependency bounded, keyed arrival-deadline FIFO latency scheduler.
 *
 * Invariants:
 * - Each lane schedules tasks in strict FIFO order with `deadline = arrivedAt + delay`.
 * - Lowering delay reclamps queued deadlines via `Math.min(deadline, arrivedAt + newDelay)`
 *   (never extending work already shortened); raising delay leaves existing deadlines unchanged.
 * - Zero delay on an idle lane invokes `task` synchronously; queued work on a lane is never
 *   overtaken when transitioning to 0.
 * - At most 1 timer is armed per lane at any time.
 * - Aborting a queued task detaches its listener and removes it without poisoning the lane.
 * - Bounded by `maxPendingPerLane`, `maxPendingTotal`, `maxLanes`, and `idleTtlMs` (active lanes
 *   are never evicted).
 */

export interface LatencyClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface LatencyOptions {
  /** Initial delay in ms for lanes without an explicit `set(ms, lane)`. Defaults to `0`. */
  readonly defaultDelayMs?: number;
  /** Maximum delay allowed when clamping `set(ms, lane)`. Defaults to `Infinity`. */
  readonly maxDelayMs?: number;
  /** Maximum pending tasks (queued + running) per lane. Defaults to `64`. */
  readonly maxPendingPerLane?: number;
  /** Maximum pending tasks (queued + running) across all lanes. Defaults to `512`. */
  readonly maxPendingTotal?: number;
  /** Maximum tracked lane entries (idle lanes evicted LRU). Defaults to `500`. */
  readonly maxLanes?: number;
  /** Idle TTL in ms after which an idle lane's state may be evicted. Defaults to `30 * 60_000`. */
  readonly idleTtlMs?: number;
  /** Injectable monotonic clock & timer primitives for deterministic testing. */
  readonly clock?: LatencyClock;
}

export type LatencyOverflowReason = "lane" | "total" | "closed";

export class LatencyOverflowError extends Error {
  readonly reason: LatencyOverflowReason;
  readonly lane: string;

  constructor(reason: LatencyOverflowReason, lane: string, message?: string) {
    super(
      message ??
        (reason === "closed"
          ? "Latency scheduler is closed"
          : reason === "lane"
            ? `Latency queue limit exceeded for lane "${lane}"`
            : "Latency global queue limit exceeded"),
    );
    this.name = "LatencyOverflowError";
    this.reason = reason;
    this.lane = lane;
  }
}

export interface LatencyScheduleOptions {
  readonly lane?: string;
  readonly signal?: AbortSignal;
  readonly bypass?: boolean;
}

export interface LatencyController {
  get(lane?: string): number;
  set(ms: number, lane?: string): number;
  schedule<T>(task: () => T | Promise<T>, options?: LatencyScheduleOptions): Promise<T>;
  pending(lane?: string): number;
  cancel(lane?: string, reason?: unknown): number;
  idle(lane?: string): Promise<void>;
  close(reason?: unknown): void;
}

const DEFAULT_LANE = "__default__";

const defaultClock: LatencyClock = {
  now: () =>
    typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now(),
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  },
  clearTimeout: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

function makeAbortError(message = "Aborted"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function abortReasonOf(signal: AbortSignal): unknown {
  return signal.reason !== undefined ? signal.reason : makeAbortError();
}

function isThenable<T>(value: unknown): value is PromiseLike<T> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as PromiseLike<T>).then === "function"
  );
}

interface QueuedTask<T = any> {
  readonly arrivedAt: number;
  deadline: number;
  readonly task: () => T | Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
  readonly signal?: AbortSignal;
  onAbort?: () => void;
  settled: boolean;
}

interface LaneState {
  readonly key: string;
  delayMs: number;
  readonly queue: QueuedTask[];
  running: boolean;
  timer: unknown | undefined;
  timerDueAt: number | undefined;
  lastUsedAt: number;
  readonly idleResolvers: Array<() => void>;
}

export function createLatency(options: LatencyOptions = {}): LatencyController {
  const clk = options.clock ?? defaultClock;
  const maxDelayMs =
    options.maxDelayMs !== undefined && Number.isFinite(options.maxDelayMs) && options.maxDelayMs >= 0
      ? options.maxDelayMs
      : Number.POSITIVE_INFINITY;
  const clampDelay = (ms: number): number => {
    if (!Number.isFinite(ms) || ms <= 0) return 0;
    return Math.min(maxDelayMs, ms);
  };

  const defaultDelayMs = clampDelay(options.defaultDelayMs ?? 0);
  const maxPendingPerLane = Math.max(1, Math.floor(options.maxPendingPerLane ?? 64));
  const maxPendingTotal = Math.max(1, Math.floor(options.maxPendingTotal ?? 512));
  const maxLanes = Math.max(1, Math.floor(options.maxLanes ?? 500));
  const idleTtlMs =
    options.idleTtlMs !== undefined && options.idleTtlMs >= 0 ? options.idleTtlMs : 30 * 60_000;

  const lanes = new Map<string, LaneState>();
  const globalIdleResolvers: Array<() => void> = [];
  let totalPending = 0;
  let closed = false;

  const isLaneActive = (lane: LaneState): boolean => lane.running || lane.queue.length > 0;
  const lanePendingCount = (lane: LaneState): number => lane.queue.length + (lane.running ? 1 : 0);

  const clearLaneTimer = (lane: LaneState) => {
    if (lane.timer !== undefined) {
      clk.clearTimeout(lane.timer);
      lane.timer = undefined;
      lane.timerDueAt = undefined;
    }
  };

  const detachAbort = (item: QueuedTask) => {
    if (item.signal && item.onAbort) {
      try {
        item.signal.removeEventListener("abort", item.onAbort);
      } catch {
        /* ignore */
      }
      item.onAbort = undefined;
    }
  };

  const flushIdleResolvers = (lane: LaneState) => {
    if (!isLaneActive(lane) && lane.idleResolvers.length > 0) {
      const resolvers = lane.idleResolvers.splice(0);
      for (const resolve of resolvers) resolve();
    }
    if (totalPending === 0 && globalIdleResolvers.length > 0) {
      const resolvers = globalIdleResolvers.splice(0);
      for (const resolve of resolvers) resolve();
    }
  };

  const touchLane = (lane: LaneState, now: number) => {
    lane.lastUsedAt = now;
    if (lanes.get(lane.key) === lane) {
      lanes.delete(lane.key);
      lanes.set(lane.key, lane);
    }
  };

  const pruneExpiredIdleLanes = (now: number) => {
    if (!Number.isFinite(idleTtlMs)) return;
    for (const [key, lane] of [...lanes]) {
      if (!isLaneActive(lane) && now - lane.lastUsedAt >= idleTtlMs) {
        clearLaneTimer(lane);
        lanes.delete(key);
      }
    }
  };

  const ensureLaneCapacity = (now: number) => {
    if (lanes.size < maxLanes) return;
    pruneExpiredIdleLanes(now);
    if (lanes.size < maxLanes) return;
    for (const [key, lane] of [...lanes]) {
      if (!isLaneActive(lane)) {
        clearLaneTimer(lane);
        lanes.delete(key);
        if (lanes.size < maxLanes) break;
      }
    }
  };

  const getExistingLane = (laneKey: string, now: number): LaneState | undefined => {
    const lane = lanes.get(laneKey);
    if (!lane) return undefined;
    if (!isLaneActive(lane) && Number.isFinite(idleTtlMs) && now - lane.lastUsedAt >= idleTtlMs) {
      clearLaneTimer(lane);
      lanes.delete(laneKey);
      return undefined;
    }
    return lane;
  };

  const getOrCreateLane = (laneKey: string, now: number): LaneState => {
    const existing = getExistingLane(laneKey, now);
    if (existing) {
      touchLane(existing, now);
      return existing;
    }
    ensureLaneCapacity(now);
    if (lanes.size >= maxLanes) throw new LatencyOverflowError("total", laneKey);
    const created: LaneState = {
      key: laneKey,
      delayMs: defaultDelayMs,
      queue: [],
      running: false,
      timer: undefined,
      timerDueAt: undefined,
      lastUsedAt: now,
      idleResolvers: [],
    };
    lanes.set(laneKey, created);
    return created;
  };

  const armLaneTimer = (lane: LaneState, dueAt: number, now: number) => {
    if (lane.timer !== undefined && lane.timerDueAt === dueAt) return;
    clearLaneTimer(lane);
    const waitMs = Math.min(2_147_483_647, Math.max(0, dueAt - now));
    lane.timerDueAt = dueAt;
    lane.timer = clk.setTimeout(() => {
      lane.timer = undefined;
      lane.timerDueAt = undefined;
      pump(lane);
    }, waitMs);
  };

  const finishAsync = (lane: LaneState, item: QueuedTask, ok: boolean, result: unknown) => {
    lane.running = false;
    totalPending--;
    item.settled = true;
    touchLane(lane, clk.now());
    if (ok) item.resolve(result);
    else item.reject(result);
    pump(lane);
  };

  const runItem = (lane: LaneState, item: QueuedTask): boolean => {
    lane.running = true;
    let outcome: unknown;
    try {
      if (item.signal?.aborted) throw abortReasonOf(item.signal);
      outcome = item.task();
      if (isThenable(outcome)) {
        Promise.resolve(outcome).then(
          val => finishAsync(lane, item, true, val),
          err => finishAsync(lane, item, false, err),
        );
        return true;
      }
    } catch (err) {
      lane.running = false;
      totalPending = Math.max(0, totalPending - 1);
      item.settled = true;
      touchLane(lane, clk.now());
      item.reject(err);
      return false;
    }

    lane.running = false;
    totalPending = Math.max(0, totalPending - 1);
    item.settled = true;
    touchLane(lane, clk.now());
    item.resolve(outcome);
    return false;
  };

  const pump = (lane: LaneState) => {
    if (lane.running) return;
    while (!lane.running && lane.queue.length > 0) {
      const head = lane.queue[0]!;
      const now = clk.now();
      const remaining = head.deadline - now;
      if (remaining > 0) {
        armLaneTimer(lane, head.deadline, now);
        return;
      }
      clearLaneTimer(lane);
      lane.queue.shift();
      detachAbort(head);
      if (head.settled) {
        totalPending = Math.max(0, totalPending - 1);
        continue;
      }
      const wentAsync = runItem(lane, head);
      if (wentAsync) return;
    }
    if (!lane.running && lane.queue.length === 0) {
      clearLaneTimer(lane);
      flushIdleResolvers(lane);
    }
  };

  const cancelLaneQueue = (lane: LaneState, reason: unknown): number => {
    if (lane.queue.length === 0) return 0;
    clearLaneTimer(lane);
    const items = lane.queue.splice(0);
    let count = 0;
    for (const item of items) {
      detachAbort(item);
      if (item.settled) continue;
      item.settled = true;
      totalPending = Math.max(0, totalPending - 1);
      count += 1;
      item.reject(reason);
    }
    touchLane(lane, clk.now());
    flushIdleResolvers(lane);
    return count;
  };

  return {
    get(lane?: string): number {
      const now = clk.now();
      const key = lane ?? DEFAULT_LANE;
      const state = getExistingLane(key, now);
      if (!state) return defaultDelayMs;
      touchLane(state, now);
      return state.delayMs;
    },

    set(ms: number, lane?: string): number {
      if (closed) throw new LatencyOverflowError("closed", lane ?? DEFAULT_LANE);
      const now = clk.now();
      const clamped = clampDelay(ms);
      const key = lane ?? DEFAULT_LANE;
      const existing = getExistingLane(key, now);
      if (!existing && clamped === defaultDelayMs) {
        return clamped;
      }
      const state = existing ?? getOrCreateLane(key, now);
      touchLane(state, now);
      state.delayMs = clamped;
      if (state.queue.length > 0) {
        for (const item of state.queue) {
          const candidate = item.arrivedAt + clamped;
          if (candidate < item.deadline) {
            item.deadline = candidate;
          }
        }
        pump(state);
      }
      return clamped;
    },

    schedule<T>(task: () => T | Promise<T>, scheduleOptions?: LatencyScheduleOptions): Promise<T> {
      const laneKey = scheduleOptions?.lane ?? DEFAULT_LANE;
      if (closed) {
        return Promise.reject(new LatencyOverflowError("closed", laneKey));
      }
      const signal = scheduleOptions?.signal;
      if (signal?.aborted) {
        return Promise.reject(abortReasonOf(signal));
      }
      if (scheduleOptions?.bypass) {
        try {
          return Promise.resolve(task());
        } catch (err) {
          return Promise.reject(err);
        }
      }

      const now = clk.now();
      const existing = getExistingLane(laneKey, now);
      const currentLanePending = existing ? lanePendingCount(existing) : 0;
      if (currentLanePending >= maxPendingPerLane) {
        return Promise.reject(new LatencyOverflowError("lane", laneKey));
      }
      if (totalPending >= maxPendingTotal) {
        return Promise.reject(new LatencyOverflowError("total", laneKey));
      }

      let state: LaneState;
      try {
        state = getOrCreateLane(laneKey, now);
      } catch (error) {
        return Promise.reject(error);
      }

      // Fast path: zero delay on an idle lane executes `task` synchronously (no overtaking possible).
      if (state.delayMs === 0 && !state.running && state.queue.length === 0) {
        totalPending += 1;
        return new Promise<T>((resolve, reject) => {
          const item: QueuedTask<T> = {
            arrivedAt: now,
            deadline: now,
            task,
            resolve,
            reject,
            settled: false,
          };
          const wentAsync = runItem(state, item);
          if (!wentAsync) {
            pump(state);
          }
        });
      }

      totalPending += 1;
      return new Promise<T>((resolve, reject) => {
        const item: QueuedTask<T> = {
          arrivedAt: now,
          deadline: now + state.delayMs,
          task,
          resolve,
          reject,
          ...(signal ? { signal } : {}),
          settled: false,
        };

        if (signal) {
          const onAbort = () => {
            if (item.settled) return;
            const idx = state.queue.indexOf(item);
            if (idx === -1) return;
            state.queue.splice(idx, 1);
            item.settled = true;
            item.onAbort = undefined;
            totalPending = Math.max(0, totalPending - 1);
            touchLane(state, clk.now());
            item.reject(abortReasonOf(signal));
            if (idx === 0) {
              clearLaneTimer(state);
              pump(state);
            } else {
              flushIdleResolvers(state);
            }
          };
          item.onAbort = onAbort;
          signal.addEventListener("abort", onAbort, { once: true });
        }

        state.queue.push(item);
        pump(state);
      });
    },

    pending(lane?: string): number {
      if (lane !== undefined) {
        const state = lanes.get(lane);
        return state ? lanePendingCount(state) : 0;
      }
      return totalPending;
    },

    cancel(lane?: string, reason?: unknown): number {
      const cancelReason = reason !== undefined ? reason : makeAbortError("Latency task cancelled");
      if (lane !== undefined) {
        const state = lanes.get(lane);
        return state ? cancelLaneQueue(state, cancelReason) : 0;
      }
      let cancelled = 0;
      for (const state of [...lanes.values()]) {
        cancelled += cancelLaneQueue(state, cancelReason);
      }
      return cancelled;
    },

    idle(lane?: string): Promise<void> {
      if (lane !== undefined) {
        const state = lanes.get(lane);
        if (!state || !isLaneActive(state)) return Promise.resolve();
        return new Promise<void>((resolve) => {
          state.idleResolvers.push(resolve);
        });
      }
      if (totalPending === 0) return Promise.resolve();
      return new Promise<void>((resolve) => {
        globalIdleResolvers.push(resolve);
      });
    },

    close(reason?: unknown): void {
      if (closed) return;
      closed = true;
      for (const state of [...lanes.values()]) {
        const closeReason =
          reason !== undefined ? reason : new LatencyOverflowError("closed", state.key);
        cancelLaneQueue(state, closeReason);
        clearLaneTimer(state);
      }
    },
  };
}
