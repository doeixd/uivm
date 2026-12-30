/**
 * Framework-neutral Transition Timing & Readiness Coordinator (RFC #4 Follow-up 1 §§2–6).
 *
 * Separates:
 * - **when work runs** (foreground priority lease acquisition & release),
 * - **what must be ready for the first useful screen** (required keys, lazy code, guards, deferred keys), and
 * - **what the user sees while waiting** (hold budget, delayed indicator, decorative indicator minimum,
 *   progressive fallback reveal, and opt-in managed skeleton minimums).
 *
 * Zero DOM or framework dependencies; uses an injectable `TransitionClock` for deterministic testing
 * and `@doeixd/uivm-core`'s `createLiveValue` for reactive snapshots.
 */
import { createLiveValue, type LiveValue } from "@doeixd/uivm-core";

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

export type TransitionPhase = "idle" | "holding" | "fallback" | "committed";

export type TransitionPolicySource =
  | "override"
  | "route"
  | "parent"
  | "outlet"
  | "legacy"
  | "default";

export type TransitionWaitTarget = string | { readonly name: string };

export interface TransitionPolicy {
  /** Maximum time (ms) the outlet may retain the previous eligible screen. Default 0. */
  readonly holdMs?: number;
  /**
   * Earliest time (ms) to show pending feedback in the persistent shell.
   * Undefined disables the delayed indicator unless `indicator` is configured.
   */
  readonly indicatorDelayMs?: number;
  /**
   * Optional minimum visible duration (ms) measured from actual indicator display.
   * Purely decorative — NEVER delays commit, swap, input, or foreground lease release.
   */
  readonly minimumIndicatorMs?: number;
  /**
   * Optional minimum duration (ms) for an actually displayed managed placeholder. Default 0.
   * Never adds to initial hold and never delays errors, redirects, or superseding navigations.
   */
  readonly minimumSkeletonMs?: number;
  /**
   * Explicit presentation blockers for this route.
   * - `[]` means ready immediately without waiting for data.
   * - `undefined` means wait for all entering eligible views/loaders.
   */
  readonly waitFor?: readonly TransitionWaitTarget[];
  /** Eager, synchronously available placeholder while destination code is unavailable. */
  readonly fallback?: unknown;
  /** Persistent shell pending indicator renderer/descriptor. */
  readonly indicator?: unknown;
}

export interface TransitionPolicyInput extends TransitionPolicy {
  /** Legacy alias for `holdMs`. */
  readonly transitionHoldMs?: number;
  /** Legacy alias for `fallback`. */
  readonly loadingFallback?: unknown;
}

export interface TransitionPolicyLayers {
  /** Explicit per-navigation override (highest precedence). */
  readonly override?: TransitionPolicyInput;
  /** Deepest matched route policy. */
  readonly route?: TransitionPolicyInput;
  /** Parent layout route policy (or ancestor policies ordered nearest-parent-first). */
  readonly parent?: TransitionPolicyInput | readonly (TransitionPolicyInput | undefined)[];
  /** Outlet-level policy. */
  readonly outlet?: TransitionPolicyInput;
  /** Legacy flat options (`transitionHoldMs`, `loadingFallback`). */
  readonly legacy?: {
    readonly transitionHoldMs?: number;
    readonly loadingFallback?: unknown;
  };
  /** Emit development warnings (conflicting aliases / clamped invalid durations). Defaults to non-production. */
  readonly dev?: boolean;
  /** Optional sink invoked for each diagnostic warning. */
  readonly onWarning?: (warning: string) => void;
}

export interface TransitionPolicyFieldSources {
  readonly holdMs: TransitionPolicySource;
  readonly indicatorDelayMs: TransitionPolicySource;
  readonly minimumIndicatorMs: TransitionPolicySource;
  readonly minimumSkeletonMs: TransitionPolicySource;
  readonly waitFor: TransitionPolicySource;
  readonly fallback: TransitionPolicySource;
  readonly indicator: TransitionPolicySource;
}

const RESOLVED_POLICY_BRAND = Symbol.for("uivm.resolvedTransitionPolicy");

export interface ResolvedTransitionPolicy {
  readonly [RESOLVED_POLICY_BRAND]?: true;
  readonly holdMs: number;
  readonly indicatorDelayMs?: number;
  readonly minimumIndicatorMs: number;
  readonly minimumSkeletonMs: number;
  readonly waitFor?: readonly string[];
  readonly fallback?: unknown;
  readonly indicator?: unknown;
  /** Highest-precedence layer that contributed a configured setting, or `"default"`. */
  readonly source: TransitionPolicySource;
  /** Per-field provenance for DevTools inspection. */
  readonly fieldSources: TransitionPolicyFieldSources;
  /** Development warnings for conflicting aliases or invalid clamped durations. */
  readonly warnings: readonly string[];
}

export interface TransitionSnapshot {
  readonly navigationId: number;
  readonly from?: string;
  readonly to?: string;
  readonly phase: TransitionPhase;
  readonly indicatorVisible: boolean;
  readonly pendingRequired: readonly string[];
  readonly pendingDeferred: readonly string[];
  readonly holdRemainingMs: number;
  readonly startedAt?: number;
  readonly shellRevealedAt?: number;
  readonly committedAt?: number;
  readonly policySource?: TransitionPolicySource;
  readonly supersessionReason?: string;
}

export type TransitionOutcome =
  | "active"
  | "committed"
  | "superseded"
  | "cancelled"
  | "error"
  | "redirected"
  | "denied";

export interface TransitionHistoryEntry {
  readonly navigationId: number;
  readonly generation: number;
  readonly from?: string;
  readonly to?: string;
  readonly displayedRoute?: string;
  readonly requestedRoute?: string;
  readonly phase: TransitionPhase;
  readonly outcome: TransitionOutcome;
  readonly policySource: TransitionPolicySource;
  readonly holdMs: number;
  readonly holdReason?: string;
  readonly indicatorDelayMs?: number;
  readonly startedAt: number;
  readonly deadlineAt: number;
  readonly indicatorShownAt?: number;
  readonly indicatorHiddenAt?: number;
  readonly shellRevealedAt?: number;
  readonly committedAt?: number;
  readonly endedAt?: number;
  readonly foregroundLeaseReleasedAt?: number;
  readonly timeToShellMs?: number;
  readonly timeToUsableMs?: number;
  readonly requiredKeys: readonly string[];
  readonly deferredKeys: readonly string[];
  readonly pendingRequired: readonly string[];
  readonly pendingDeferred: readonly string[];
  readonly indicatorShown: boolean;
  readonly fallbackRevealed: boolean;
  readonly warmHit: boolean;
  readonly cacheAdopted?: boolean;
  readonly supersessionReason?: string;
  readonly redirectTo?: string;
  readonly errorMessage?: string;
}

export interface TransitionClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
}

export const defaultTransitionClock: TransitionClock = {
  now: () =>
    typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (id) => {
    globalThis.clearTimeout(id as ReturnType<typeof globalThis.setTimeout>);
  },
};

export interface FallbackRevealInfo {
  readonly kind: "code" | "data";
  readonly codeReady: boolean;
}

export interface StartTransitionAttemptInput {
  readonly from?: string;
  readonly to?: string;
  /** Whether a previously committed eligible screen is currently displayed. */
  readonly hasPreviousScreen: boolean;
  /** True during SSR / initial server render (skips client-only hold & indicator timers). */
  readonly isSsr?: boolean;
  /** Resolved or raw transition policy. */
  readonly policy?: TransitionPolicy | ResolvedTransitionPolicy;
  /** Explicit provenance label for diagnostics/snapshot. */
  readonly policySource?: TransitionPolicySource;
  /** Currently pending required keys (views/loaders) blocking initial commit. */
  readonly requiredKeys?: readonly string[];
  /** Currently pending deferred keys that resolve independently without blocking commit or route indicator. */
  readonly deferredKeys?: readonly string[];
  /** True if destination lazy code/module is still loading. Default false. */
  readonly codePending?: boolean;
  /** True if an async navigation guard has not yet authorized the destination. Default false. */
  readonly guardPending?: boolean;
  /** Optional diagnostic flag indicating a compatible preload/cache entry was adopted. */
  readonly cacheAdopted?: boolean;
  /** Optional synchronous readiness probe rechecked at deadline tie-breaks. */
  readonly isReady?: () => boolean;
  /** Optional reason recorded if this attempt supersedes an in-flight attempt. */
  readonly supersessionReason?: string;
  /** Called synchronously when the attempt acquires a foreground priority lease. */
  readonly onAcquireForegroundLease?: (navigationId: number) => void;
  /** Called when destination content is ready to commit. */
  readonly onCommitContent?: (snapshot: TransitionSnapshot) => void;
  /** Called when the hold deadline expires (or is skipped) before required work finishes. */
  readonly onRevealFallback?: (
    snapshot: TransitionSnapshot,
    info: FallbackRevealInfo,
  ) => void;
  /** Called when lazy code resolves after an eager code fallback was already shown (no second hold). */
  readonly onCodeReadyInFallback?: (snapshot: TransitionSnapshot) => void;
  /** Called at most once when the foreground priority lease is released. Never delayed by decorative timers. */
  readonly onReleaseForegroundLease?: (navigationId: number, reason: string) => void;
  /** Called at most once when an uncommitted attempt is abandoned (superseded, cancelled, error, redirect, denied, disposed). */
  readonly onDisposeAttempt?: (navigationId: number, reason: string) => void;
  /** Called immediately on terminal error or confirmed 404. */
  readonly onError?: (error: unknown, snapshot: TransitionSnapshot) => void;
  /** Called immediately on redirect. */
  readonly onRedirect?: (nextTo: string, snapshot: TransitionSnapshot) => void;
  /** Called immediately if a guard denies navigation. */
  readonly onGuardDenied?: (snapshot: TransitionSnapshot) => void;
}

export type RedirectContinuationInput = Omit<
  StartTransitionAttemptInput,
  "to" | "from"
> & {
  readonly from?: string;
};

export interface AttemptHandle {
  readonly navigationId: number;
  readonly generation: number;
  readonly startedAt: number;
  readonly deadlineAt: number;
  /** Mark a required key as ready. Commits immediately once all required work, code, and guard are ready. */
  markReady(key: string): void;
  /** Mark a deferred key as ready. Never blocks or reopens route commit or route indicator. */
  markDeferredReady(key: string): void;
  /** Mark lazy destination code as available. Never restarts the hold budget or starts a second hold. */
  markCodeReady(): void;
  /** Complete a pending guard. `true` permits commit/reveal; `false` denies immediately and releases lease. */
  markGuardComplete(authorized: boolean): void;
  /** Report a terminal error or confirmed 404. Cancels minimum timers and releases foreground lease immediately. */
  markError(error: unknown): void;
  /**
   * Report a redirect within the same navigation intent.
   * Preserves `startedAt` and remaining budget from the original intent for the redirected destination.
   * If `continuation` is supplied, immediately starts and returns the redirected attempt handle;
   * otherwise the next `startAttempt({ to: nextTo, ... })` automatically inherits the remaining budget.
   */
  markRedirect(
    nextTo: string,
    continuation?: RedirectContinuationInput,
  ): AttemptHandle | undefined;
  /** Cancel this navigation attempt explicitly. */
  markCancelled(reason?: string): void;
  /** Immediately clear an ineligible held previous screen (e.g. lost session). */
  invalidatePreviousScreen(): void;
  /** True if this attempt is no longer the current active attempt or the coordinator was disposed. */
  isStale(): boolean;
  /** Remaining hold budget in ms at the current clock timestamp. */
  remainingHoldMs(): number;
}

export interface TransitionCoordinatorOptions {
  readonly clock?: TransitionClock;
  /** Maximum number of passive navigation history records retained for DevTools. Default 50. */
  readonly maxHistory?: number;
  /** Optional passive observer notified whenever a history record is created or updated. */
  readonly onTrace?: (entry: TransitionHistoryEntry) => void;
}

export interface TransitionCoordinator {
  /** Reactive read-only snapshot of the current transition state (`LiveValue<TransitionSnapshot>`). */
  readonly snapshot: LiveValue<TransitionSnapshot>;
  /** Start a new navigation attempt, synchronously superseding any in-flight attempt. */
  startAttempt(input: StartTransitionAttemptInput): AttemptHandle;
  /** Return passive, bounded navigation lane trace records for DevTools. */
  getHistory(): readonly TransitionHistoryEntry[];
  /** Current monotonic generation counter. */
  getGeneration(): number;
  /** Dispose the coordinator, cancelling every active timer and releasing any active lease. */
  dispose(): void;
}

export interface ManagedSkeletonState {
  readonly visible: boolean;
  readonly holdingMinimum: boolean;
  readonly displayedAt?: number;
  readonly remainingMs: number;
}

export interface ManagedSkeletonTimer {
  /** Reactive state of the managed placeholder region. */
  readonly state: LiveValue<ManagedSkeletonState>;
  /**
   * Mark the placeholder as actually displayed on screen.
   * Starts timing ONLY on actual display; repeated calls while visible never restart or stack timers.
   */
  show(): void;
  /**
   * Signal that real content is ready to replace the placeholder.
   * Returns `true` if hidden immediately, or `false` if held visible to finish `minimumSkeletonMs`.
   */
  complete(onHide?: () => void): boolean;
  /**
   * Immediately hide and cancel any minimum display timer (for errors, redirects, confirmed 404, or supersession).
   */
  bypass(reason?: string): void;
  /** Reset back to hidden state and cancel any scheduled timer. */
  reset(): void;
  /** Dispose timer and clear all listeners. */
  dispose(): void;
}

// ---------------------------------------------------------------------------
// Policy Resolution & Validation
// ---------------------------------------------------------------------------

function isDevEnvironment(): boolean {
  try {
    const proc = (globalThis as { process?: { env?: { NODE_ENV?: string } } }).process;
    if (proc?.env?.NODE_ENV !== undefined) {
      return proc.env.NODE_ENV !== "production";
    }
  } catch {
    // Ignore restricted environments.
  }
  return true;
}

function sanitizeDuration(
  value: number,
  field: string,
  layerLabel: string,
  warnings: string[],
  emitWarnings: boolean,
): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    if (emitWarnings) {
      warnings.push(
        `Invalid transition ${field} (${String(value)}) in ${layerLabel}; clamped to 0.`,
      );
    }
    return 0;
  }
  return value;
}

function normalizeWaitFor(
  waitFor: readonly TransitionWaitTarget[],
): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of waitFor) {
    const name = typeof item === "string" ? item : item.name;
    if (!seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

/**
 * Resolve and validate a route's `waitFor` references against declared route requirements
 * (views and loader keys). Rejects unknown references per RFC #4 Follow-up 1 §3.
 */
export function resolveWaitForKeys(
  waitFor: readonly TransitionWaitTarget[] | undefined,
  declaredKeys: readonly string[],
): readonly string[] {
  if (waitFor === undefined) {
    return [...declaredKeys];
  }
  const normalized = normalizeWaitFor(waitFor);
  const declaredSet = new Set(declaredKeys);
  const unknown: string[] = [];
  for (const key of normalized) {
    if (!declaredSet.has(key)) {
      unknown.push(key);
    }
  }
  if (unknown.length > 0) {
    throw new Error(
      `Unknown transition.waitFor reference(s): ${unknown.join(", ")}. Declared requirements: ${
        declaredKeys.length > 0 ? declaredKeys.join(", ") : "(none)"
      }.`,
    );
  }
  return normalized;
}

function isResolvedPolicy(
  policy: TransitionPolicy | ResolvedTransitionPolicy | undefined,
): policy is ResolvedTransitionPolicy {
  return (
    policy !== undefined &&
    typeof policy === "object" &&
    (policy as ResolvedTransitionPolicy)[RESOLVED_POLICY_BRAND] === true
  );
}

/**
 * Resolves layered transition policy in exact precedence order:
 * `override` -> `route` -> `parent` (nearest first) -> `outlet` -> `legacy` -> `default`.
 *
 * - Preserves explicit `0` at every layer.
 * - Clamps negative / NaN / non-finite durations cleanly to `0`.
 * - Diagnoses conflicting aliases (`holdMs` vs `transitionHoldMs`, `fallback` vs `loadingFallback`) in dev.
 */
export function resolveTransitionPolicy(
  layers: TransitionPolicyLayers = {},
): ResolvedTransitionPolicy {
  const emitWarnings = layers.dev ?? isDevEnvironment();
  const warnings: string[] = [];

  type NormalizedLayer = {
    readonly source: TransitionPolicySource;
    readonly label: string;
    readonly holdMs?: number;
    readonly indicatorDelayMs?: number;
    readonly minimumIndicatorMs?: number;
    readonly minimumSkeletonMs?: number;
    readonly waitFor?: readonly string[];
    readonly fallback?: unknown;
    readonly indicator?: unknown;
  };

  const orderedInputs: Array<{
    readonly source: TransitionPolicySource;
    readonly label: string;
    readonly input: TransitionPolicyInput;
  }> = [];

  if (layers.override) {
    orderedInputs.push({ source: "override", label: "override", input: layers.override });
  }
  if (layers.route) {
    orderedInputs.push({ source: "route", label: "route", input: layers.route });
  }
  if (layers.parent) {
    if (Array.isArray(layers.parent)) {
      layers.parent.forEach((p, idx) => {
        if (p) {
          orderedInputs.push({ source: "parent", label: `parent[${idx}]`, input: p });
        }
      });
    } else {
      orderedInputs.push({
        source: "parent",
        label: "parent",
        input: layers.parent as TransitionPolicyInput,
      });
    }
  }
  if (layers.outlet) {
    orderedInputs.push({ source: "outlet", label: "outlet", input: layers.outlet });
  }
  if (layers.legacy) {
    orderedInputs.push({ source: "legacy", label: "legacy", input: layers.legacy });
  }

  // Diagnose cross-layer conflict between outlet modern fields and legacy flat aliases.
  if (layers.outlet && layers.legacy) {
    if (
      layers.outlet.holdMs !== undefined &&
      layers.legacy.transitionHoldMs !== undefined
    ) {
      const a = sanitizeDuration(layers.outlet.holdMs, "holdMs", "outlet", [], false);
      const b = sanitizeDuration(
        layers.legacy.transitionHoldMs,
        "transitionHoldMs",
        "legacy",
        [],
        false,
      );
      if (a !== b && emitWarnings) {
        warnings.push(
          `Conflicting transition hold aliases: outlet.holdMs (${String(layers.outlet.holdMs)}) disagrees with legacy.transitionHoldMs (${String(layers.legacy.transitionHoldMs)}). Using outlet.holdMs.`,
        );
      }
    }
    if (
      layers.outlet.fallback !== undefined &&
      layers.legacy.loadingFallback !== undefined &&
      layers.outlet.fallback !== layers.legacy.loadingFallback &&
      emitWarnings
    ) {
      warnings.push(
        "Conflicting transition fallback aliases: outlet.fallback disagrees with legacy.loadingFallback. Using outlet.fallback.",
      );
    }
  }

  const normalizedLayers: NormalizedLayer[] = orderedInputs.map(
    ({ source, label, input }) => {
      let holdMs: number | undefined;
      if (input.holdMs !== undefined && input.transitionHoldMs !== undefined) {
        const modern = sanitizeDuration(
          input.holdMs,
          "holdMs",
          label,
          warnings,
          emitWarnings,
        );
        const legacy = sanitizeDuration(
          input.transitionHoldMs,
          "transitionHoldMs",
          label,
          warnings,
          emitWarnings,
        );
        if (modern !== legacy && emitWarnings) {
          warnings.push(
            `Conflicting transition hold aliases in ${label}: holdMs (${String(input.holdMs)}) disagrees with transitionHoldMs (${String(input.transitionHoldMs)}). Using holdMs.`,
          );
        }
        holdMs = modern;
      } else if (input.holdMs !== undefined) {
        holdMs = sanitizeDuration(input.holdMs, "holdMs", label, warnings, emitWarnings);
      } else if (input.transitionHoldMs !== undefined) {
        holdMs = sanitizeDuration(
          input.transitionHoldMs,
          "transitionHoldMs",
          label,
          warnings,
          emitWarnings,
        );
      }

      let fallback: unknown;
      let hasFallback = false;
      if (input.fallback !== undefined && input.loadingFallback !== undefined) {
        if (input.fallback !== input.loadingFallback && emitWarnings) {
          warnings.push(
            `Conflicting transition fallback aliases in ${label}: fallback disagrees with loadingFallback. Using fallback.`,
          );
        }
        fallback = input.fallback;
        hasFallback = true;
      } else if (input.fallback !== undefined) {
        fallback = input.fallback;
        hasFallback = true;
      } else if (input.loadingFallback !== undefined) {
        fallback = input.loadingFallback;
        hasFallback = true;
      }

      const indicatorDelayMs =
        input.indicatorDelayMs !== undefined
          ? sanitizeDuration(
              input.indicatorDelayMs,
              "indicatorDelayMs",
              label,
              warnings,
              emitWarnings,
            )
          : undefined;

      const minimumIndicatorMs =
        input.minimumIndicatorMs !== undefined
          ? sanitizeDuration(
              input.minimumIndicatorMs,
              "minimumIndicatorMs",
              label,
              warnings,
              emitWarnings,
            )
          : undefined;

      const minimumSkeletonMs =
        input.minimumSkeletonMs !== undefined
          ? sanitizeDuration(
              input.minimumSkeletonMs,
              "minimumSkeletonMs",
              label,
              warnings,
              emitWarnings,
            )
          : undefined;

      const waitFor =
        input.waitFor !== undefined ? normalizeWaitFor(input.waitFor) : undefined;

      return {
        source,
        label,
        ...(holdMs !== undefined ? { holdMs } : {}),
        ...(indicatorDelayMs !== undefined ? { indicatorDelayMs } : {}),
        ...(minimumIndicatorMs !== undefined ? { minimumIndicatorMs } : {}),
        ...(minimumSkeletonMs !== undefined ? { minimumSkeletonMs } : {}),
        ...(waitFor !== undefined ? { waitFor } : {}),
        ...(hasFallback ? { fallback } : {}),
        ...(input.indicator !== undefined ? { indicator: input.indicator } : {}),
      };
    },
  );

  const pick = <K extends keyof Omit<NormalizedLayer, "source" | "label">>(
    field: K,
  ): { value: NormalizedLayer[K]; source: TransitionPolicySource } => {
    for (const layer of normalizedLayers) {
      if (layer[field] !== undefined) {
        return { value: layer[field], source: layer.source };
      }
    }
    return { value: undefined, source: "default" };
  };

  const holdPick = pick("holdMs");
  const indicatorDelayPick = pick("indicatorDelayMs");
  const minIndicatorPick = pick("minimumIndicatorMs");
  const minSkeletonPick = pick("minimumSkeletonMs");
  const waitForPick = pick("waitFor");
  const fallbackPick = pick("fallback");
  const indicatorPick = pick("indicator");

  const precedenceOrder: readonly TransitionPolicySource[] = [
    "override",
    "route",
    "parent",
    "outlet",
    "legacy",
    "default",
  ];
  const activeSources = new Set<TransitionPolicySource>([
    holdPick.source,
    indicatorDelayPick.source,
    minIndicatorPick.source,
    minSkeletonPick.source,
    waitForPick.source,
    fallbackPick.source,
    indicatorPick.source,
  ]);
  let topSource: TransitionPolicySource = "default";
  for (const s of precedenceOrder) {
    if (s !== "default" && activeSources.has(s)) {
      topSource = s;
      break;
    }
  }

  if (emitWarnings && layers.onWarning) {
    for (const warning of warnings) {
      layers.onWarning(warning);
    }
  }

  return {
    [RESOLVED_POLICY_BRAND]: true,
    holdMs: holdPick.value ?? 0,
    ...(indicatorDelayPick.value !== undefined
      ? { indicatorDelayMs: indicatorDelayPick.value }
      : {}),
    minimumIndicatorMs: minIndicatorPick.value ?? 0,
    minimumSkeletonMs: minSkeletonPick.value ?? 0,
    ...(waitForPick.value !== undefined ? { waitFor: waitForPick.value } : {}),
    ...(fallbackPick.value !== undefined ? { fallback: fallbackPick.value } : {}),
    ...(indicatorPick.value !== undefined ? { indicator: indicatorPick.value } : {}),
    source: topSource,
    fieldSources: {
      holdMs: holdPick.source,
      indicatorDelayMs: indicatorDelayPick.source,
      minimumIndicatorMs: minIndicatorPick.source,
      minimumSkeletonMs: minSkeletonPick.source,
      waitFor: waitForPick.source,
      fallback: fallbackPick.source,
      indicator: indicatorPick.source,
    },
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Managed Skeleton Timer (§2, §4)
// ---------------------------------------------------------------------------

/**
 * Creates a managed region placeholder timer that:
 * - Starts timing ONLY when `show()` is called (actual display), never adding to the initial hold.
 * - Never hides ready content that arrives before `show()`.
 * - Never stacks or restarts a second minimum timer when a lazy fallback transitions to a data fallback.
 * - Immediately bypasses any minimum duration on error, redirect, confirmed 404, or supersession.
 */
export function createManagedSkeletonTimer(
  minimumSkeletonMs: number,
  clock: TransitionClock = defaultTransitionClock,
): ManagedSkeletonTimer {
  const minMs =
    typeof minimumSkeletonMs === "number" &&
    Number.isFinite(minimumSkeletonMs) &&
    minimumSkeletonMs > 0
      ? minimumSkeletonMs
      : 0;

  let visible = false;
  let holdingMinimum = false;
  let displayedAt: number | undefined;
  let timerId: unknown | undefined;
  let pendingOnHide: (() => void) | undefined;
  let disposed = false;

  const listeners = new Set<(state: ManagedSkeletonState) => void>();

  const computeRemaining = (): number => {
    if (!visible || displayedAt === undefined || minMs <= 0) return 0;
    return Math.max(0, displayedAt + minMs - clock.now());
  };

  let cachedState: ManagedSkeletonState = {
    visible: false,
    holdingMinimum: false,
    remainingMs: 0,
  };

  const buildState = (): ManagedSkeletonState => ({
    visible,
    holdingMinimum,
    ...(displayedAt !== undefined ? { displayedAt } : {}),
    remainingMs: computeRemaining(),
  });

  const emit = (): void => {
    cachedState = buildState();
    for (const listener of listeners) {
      listener(cachedState);
    }
  };

  const clearScheduledTimer = (): void => {
    if (timerId !== undefined) {
      clock.clearTimeout(timerId);
      timerId = undefined;
    }
  };

  const getState = (): ManagedSkeletonState => {
    if (!visible || displayedAt === undefined || minMs <= 0) {
      return cachedState;
    }
    const rem = computeRemaining();
    if (rem === cachedState.remainingMs) {
      return cachedState;
    }
    return {
      ...cachedState,
      remainingMs: rem,
    };
  };

  const state = createLiveValue<ManagedSkeletonState>(
    getState,
    (listener) => {
      if (disposed) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  );

  const show = (): void => {
    if (disposed) return;
    // Never restart or stack a second minimum timer if already visible.
    if (visible) {
      if (holdingMinimum) {
        // Content became pending again while still showing; cancel pending hide
        // while preserving original `displayedAt`!
        clearScheduledTimer();
        pendingOnHide = undefined;
        holdingMinimum = false;
        emit();
      }
      return;
    }
    visible = true;
    holdingMinimum = false;
    displayedAt = clock.now();
    emit();
  };

  const complete = (onHide?: () => void): boolean => {
    if (disposed) {
      onHide?.();
      return true;
    }
    // Never hide a ready page to satisfy a cosmetic minimum when placeholder was never shown.
    if (!visible || displayedAt === undefined) {
      clearScheduledTimer();
      pendingOnHide = undefined;
      holdingMinimum = false;
      onHide?.();
      return true;
    }

    const remaining = computeRemaining();
    if (remaining <= 0) {
      clearScheduledTimer();
      pendingOnHide = undefined;
      visible = false;
      holdingMinimum = false;
      displayedAt = undefined;
      emit();
      onHide?.();
      return true;
    }

    holdingMinimum = true;
    pendingOnHide = onHide;
    clearScheduledTimer();
    timerId = clock.setTimeout(() => {
      timerId = undefined;
      if (disposed) return;
      const cb = pendingOnHide;
      pendingOnHide = undefined;
      visible = false;
      holdingMinimum = false;
      displayedAt = undefined;
      emit();
      cb?.();
    }, remaining);
    emit();
    return false;
  };

  const bypass = (_reason?: string): void => {
    clearScheduledTimer();
    pendingOnHide = undefined;
    if (!visible && !holdingMinimum && displayedAt === undefined) {
      return;
    }
    visible = false;
    holdingMinimum = false;
    displayedAt = undefined;
    emit();
  };

  const reset = (): void => {
    bypass("reset");
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    clearScheduledTimer();
    pendingOnHide = undefined;
    visible = false;
    holdingMinimum = false;
    displayedAt = undefined;
    cachedState = {
      visible: false,
      holdingMinimum: false,
      remainingMs: 0,
    };
    listeners.clear();
  };

  return {
    state,
    show,
    complete,
    bypass,
    reset,
    dispose,
  };
}

// ---------------------------------------------------------------------------
// Transition Timing & Readiness Coordinator (§2–§6)
// ---------------------------------------------------------------------------

interface InternalAttempt {
  readonly navigationId: number;
  readonly generation: number;
  readonly from?: string;
  readonly to?: string;
  readonly hasPreviousScreen: boolean;
  readonly isSsr: boolean;
  readonly policy: ResolvedTransitionPolicy;
  readonly policySource: TransitionPolicySource;
  readonly startedAt: number;
  readonly deadlineAt: number;
  readonly initialRequiredKeys: readonly string[];
  readonly initialDeferredKeys: readonly string[];
  readonly pendingRequired: Set<string>;
  readonly pendingDeferred: Set<string>;
  readonly cacheAdopted?: boolean;
  readonly isReadyProbe?: () => boolean;
  readonly onAcquireForegroundLease?: (navigationId: number) => void;
  readonly onCommitContent?: (snapshot: TransitionSnapshot) => void;
  readonly onRevealFallback?: (
    snapshot: TransitionSnapshot,
    info: FallbackRevealInfo,
  ) => void;
  readonly onCodeReadyInFallback?: (snapshot: TransitionSnapshot) => void;
  readonly onReleaseForegroundLease?: (navigationId: number, reason: string) => void;
  readonly onDisposeAttempt?: (navigationId: number, reason: string) => void;
  readonly onError?: (error: unknown, snapshot: TransitionSnapshot) => void;
  readonly onRedirect?: (nextTo: string, snapshot: TransitionSnapshot) => void;
  readonly onGuardDenied?: (snapshot: TransitionSnapshot) => void;

  phase: TransitionPhase;
  outcome: TransitionOutcome;
  codeReady: boolean;
  guardAuthorized: boolean;
  deadlineExpired: boolean;
  tieBreakScheduled: boolean;
  stale: boolean;
  settled: boolean;
  leaseActive: boolean;
  disposedOnce: boolean;
  warmHit: boolean;
  fallbackRevealed: boolean;
  indicatorVisible: boolean;
  indicatorShownEver: boolean;
  indicatorShownAt?: number;
  indicatorHiddenAt?: number;
  shellRevealedAt?: number;
  committedAt?: number;
  endedAt?: number;
  foregroundLeaseReleasedAt?: number;
  supersessionReason?: string;
  redirectTo?: string;
  errorMessage?: string;
  holdReason?: string;

  deadlineTimerId?: unknown;
  tieBreakTimerId?: unknown;
  indicatorDelayTimerId?: unknown;
  indicatorMinTimerId?: unknown;
}

interface PendingRedirectBudget {
  readonly to: string;
  readonly from?: string;
  readonly startedAt: number;
  readonly deadlineAt: number;
  readonly indicatorVisible: boolean;
  readonly indicatorShownAt?: number;
}

export function createTransitionCoordinator(
  options: TransitionCoordinatorOptions = {},
): TransitionCoordinator {
  const clock = options.clock ?? defaultTransitionClock;
  const maxHistory = Math.max(0, options.maxHistory ?? 50);
  const onTrace = options.onTrace;

  let nextNavigationId = 0;
  let generation = 0;
  let disposed = false;
  let activeAttempt: InternalAttempt | undefined;
  let displayedRoute: string | undefined;
  let pendingRedirect: PendingRedirectBudget | undefined;

  const historyMap = new Map<number, TransitionHistoryEntry>();
  const historyOrder: number[] = [];

  const listeners = new Set<(snapshot: TransitionSnapshot) => void>();

  let currentSnapshot: TransitionSnapshot = {
    navigationId: 0,
    phase: "idle",
    indicatorVisible: false,
    pendingRequired: [],
    pendingDeferred: [],
    holdRemainingMs: 0,
  };

  const clearTimer = (id: unknown | undefined): undefined => {
    if (id !== undefined) {
      clock.clearTimeout(id);
    }
    return undefined;
  };

  const clearAttemptTimers = (attempt: InternalAttempt): void => {
    attempt.deadlineTimerId = clearTimer(attempt.deadlineTimerId);
    attempt.tieBreakTimerId = clearTimer(attempt.tieBreakTimerId);
    attempt.indicatorDelayTimerId = clearTimer(attempt.indicatorDelayTimerId);
    attempt.indicatorMinTimerId = clearTimer(attempt.indicatorMinTimerId);
  };

  const clearNonDecorativeTimers = (attempt: InternalAttempt): void => {
    attempt.deadlineTimerId = clearTimer(attempt.deadlineTimerId);
    attempt.tieBreakTimerId = clearTimer(attempt.tieBreakTimerId);
    attempt.indicatorDelayTimerId = clearTimer(attempt.indicatorDelayTimerId);
  };

  const computeHoldRemaining = (attempt: InternalAttempt): number => {
    if (attempt.phase !== "holding") return 0;
    return Math.max(0, attempt.deadlineAt - clock.now());
  };

  const buildSnapshotForAttempt = (
    attempt: InternalAttempt,
    overridePhase?: TransitionPhase,
  ): TransitionSnapshot => {
    const phase = overridePhase ?? attempt.phase;
    const holdRemainingMs =
      phase === "holding" ? Math.max(0, attempt.deadlineAt - clock.now()) : 0;
    return {
      navigationId: attempt.navigationId,
      ...(attempt.from !== undefined ? { from: attempt.from } : {}),
      ...(attempt.to !== undefined ? { to: attempt.to } : {}),
      phase,
      indicatorVisible: attempt.indicatorVisible,
      pendingRequired: Array.from(attempt.pendingRequired),
      pendingDeferred: Array.from(attempt.pendingDeferred),
      holdRemainingMs,
      startedAt: attempt.startedAt,
      ...(attempt.shellRevealedAt !== undefined
        ? { shellRevealedAt: attempt.shellRevealedAt }
        : {}),
      ...(attempt.committedAt !== undefined
        ? { committedAt: attempt.committedAt }
        : {}),
      policySource: attempt.policySource,
      ...(attempt.supersessionReason !== undefined
        ? { supersessionReason: attempt.supersessionReason }
        : {}),
    };
  };

  const recordHistory = (attempt: InternalAttempt): void => {
    if (maxHistory <= 0 && !onTrace) return;
    const entry: TransitionHistoryEntry = {
      navigationId: attempt.navigationId,
      generation: attempt.generation,
      ...(attempt.from !== undefined ? { from: attempt.from } : {}),
      ...(attempt.to !== undefined ? { to: attempt.to } : {}),
      ...(displayedRoute !== undefined ? { displayedRoute } : {}),
      ...(attempt.to !== undefined ? { requestedRoute: attempt.to } : {}),
      phase: attempt.phase,
      outcome: attempt.outcome,
      policySource: attempt.policySource,
      holdMs: attempt.policy.holdMs,
      ...(attempt.holdReason !== undefined ? { holdReason: attempt.holdReason } : {}),
      ...(attempt.policy.indicatorDelayMs !== undefined
        ? { indicatorDelayMs: attempt.policy.indicatorDelayMs }
        : {}),
      startedAt: attempt.startedAt,
      deadlineAt: attempt.deadlineAt,
      ...(attempt.indicatorShownAt !== undefined
        ? { indicatorShownAt: attempt.indicatorShownAt }
        : {}),
      ...(attempt.indicatorHiddenAt !== undefined
        ? { indicatorHiddenAt: attempt.indicatorHiddenAt }
        : {}),
      ...(attempt.shellRevealedAt !== undefined
        ? { shellRevealedAt: attempt.shellRevealedAt }
        : {}),
      ...(attempt.committedAt !== undefined
        ? { committedAt: attempt.committedAt }
        : {}),
      ...(attempt.endedAt !== undefined ? { endedAt: attempt.endedAt } : {}),
      ...(attempt.foregroundLeaseReleasedAt !== undefined
        ? { foregroundLeaseReleasedAt: attempt.foregroundLeaseReleasedAt }
        : {}),
      ...(attempt.shellRevealedAt !== undefined
        ? { timeToShellMs: Math.max(0, attempt.shellRevealedAt - attempt.startedAt) }
        : {}),
      ...(attempt.committedAt !== undefined
        ? { timeToUsableMs: Math.max(0, attempt.committedAt - attempt.startedAt) }
        : {}),
      requiredKeys: attempt.initialRequiredKeys,
      deferredKeys: attempt.initialDeferredKeys,
      pendingRequired: Array.from(attempt.pendingRequired),
      pendingDeferred: Array.from(attempt.pendingDeferred),
      indicatorShown: attempt.indicatorShownEver,
      fallbackRevealed: attempt.fallbackRevealed,
      warmHit: attempt.warmHit,
      ...(attempt.cacheAdopted !== undefined
        ? { cacheAdopted: attempt.cacheAdopted }
        : {}),
      ...(attempt.supersessionReason !== undefined
        ? { supersessionReason: attempt.supersessionReason }
        : {}),
      ...(attempt.redirectTo !== undefined ? { redirectTo: attempt.redirectTo } : {}),
      ...(attempt.errorMessage !== undefined
        ? { errorMessage: attempt.errorMessage }
        : {}),
    };

    if (maxHistory > 0) {
      if (!historyMap.has(attempt.navigationId)) {
        historyOrder.push(attempt.navigationId);
        while (historyOrder.length > maxHistory) {
          const evicted = historyOrder.shift();
          if (evicted !== undefined) {
            historyMap.delete(evicted);
          }
        }
      }
      historyMap.set(attempt.navigationId, entry);
    }

    onTrace?.(entry);
  };

  const emitSnapshot = (next: TransitionSnapshot): void => {
    currentSnapshot = next;
    for (const listener of listeners) {
      listener(currentSnapshot);
    }
  };

  const isCurrentAttempt = (attempt: InternalAttempt): boolean =>
    !disposed &&
    !attempt.stale &&
    activeAttempt === attempt &&
    attempt.generation === generation;

  const isFullyReady = (attempt: InternalAttempt): boolean =>
    attempt.guardAuthorized &&
    attempt.codeReady &&
    attempt.pendingRequired.size === 0;

  const releaseLeaseOnce = (attempt: InternalAttempt, reason: string): void => {
    if (!attempt.leaseActive) return;
    attempt.leaseActive = false;
    attempt.foregroundLeaseReleasedAt = clock.now();
    attempt.onReleaseForegroundLease?.(attempt.navigationId, reason);
  };

  const disposeAttemptOnce = (attempt: InternalAttempt, reason: string): void => {
    if (attempt.disposedOnce) return;
    attempt.disposedOnce = true;
    attempt.onDisposeAttempt?.(attempt.navigationId, reason);
  };

  const hasIndicatorConfigured = (policy: ResolvedTransitionPolicy): boolean =>
    policy.indicatorDelayMs !== undefined || policy.indicator !== undefined;

  const effectiveIndicatorDelay = (policy: ResolvedTransitionPolicy): number =>
    policy.indicatorDelayMs ?? 0;

  const finishIndicatorOnCommit = (attempt: InternalAttempt, now: number): void => {
    attempt.indicatorDelayTimerId = clearTimer(attempt.indicatorDelayTimerId);
    if (!attempt.indicatorVisible) {
      return;
    }
    const minMs = attempt.policy.minimumIndicatorMs;
    const shownAt = attempt.indicatorShownAt ?? now;
    const remaining = minMs > 0 ? Math.max(0, shownAt + minMs - now) : 0;

    if (remaining <= 0) {
      attempt.indicatorVisible = false;
      attempt.indicatorHiddenAt = now;
      attempt.indicatorMinTimerId = clearTimer(attempt.indicatorMinTimerId);
      return;
    }

    // Purely decorative minimum: commit & lease release have already happened!
    attempt.indicatorMinTimerId = clearTimer(attempt.indicatorMinTimerId);
    attempt.indicatorMinTimerId = clock.setTimeout(() => {
      attempt.indicatorMinTimerId = undefined;
      if (!isCurrentAttempt(attempt)) return;
      if (!attempt.indicatorVisible) return;
      attempt.indicatorVisible = false;
      attempt.indicatorHiddenAt = clock.now();
      recordHistory(attempt);
      emitSnapshot(buildSnapshotForAttempt(attempt));
    }, remaining);
  };

  const commitAttempt = (attempt: InternalAttempt): void => {
    if (!isCurrentAttempt(attempt) || attempt.settled) return;
    const now = clock.now();
    clearNonDecorativeTimers(attempt);

    attempt.settled = true;
    attempt.phase = "committed";
    attempt.outcome = "committed";
    attempt.committedAt = now;
    attempt.endedAt = now;
    if (attempt.to !== undefined) {
      displayedRoute = attempt.to;
    }

    // Settle decorative indicator state before emitting snapshot so `indicatorVisible`
    // is accurate immediately (either hidden now, or kept visible for remaining minimum).
    finishIndicatorOnCommit(attempt, now);

    const snap = buildSnapshotForAttempt(attempt);
    recordHistory(attempt);
    emitSnapshot(snap);

    attempt.onCommitContent?.(snap);
    // Release foreground lease immediately upon required readiness — never delayed by decorative timers!
    releaseLeaseOnce(attempt, "committed");
    recordHistory(attempt);
  };

  const revealFallback = (attempt: InternalAttempt): void => {
    if (!isCurrentAttempt(attempt) || attempt.settled) return;
    // Never reveal protected destination or bypass an unresolved guard.
    if (!attempt.guardAuthorized) {
      attempt.deadlineExpired = true;
      attempt.holdReason = "guard-pending";
      recordHistory(attempt);
      emitSnapshot(buildSnapshotForAttempt(attempt));
      return;
    }

    if (attempt.phase === "fallback") return;

    const now = clock.now();
    attempt.deadlineTimerId = clearTimer(attempt.deadlineTimerId);
    attempt.tieBreakTimerId = clearTimer(attempt.tieBreakTimerId);
    attempt.deadlineExpired = true;
    attempt.phase = "fallback";
    attempt.fallbackRevealed = true;
    attempt.shellRevealedAt = now;
    if (attempt.to !== undefined) {
      displayedRoute = attempt.to;
    }

    const snap = buildSnapshotForAttempt(attempt);
    recordHistory(attempt);
    emitSnapshot(snap);

    // Keep foreground priority lease ACTIVE during fallback until required keys settle or terminal error!
    attempt.onRevealFallback?.(snap, {
      kind: attempt.codeReady ? "data" : "code",
      codeReady: attempt.codeReady,
    });
  };

  const checkProbeReadiness = (attempt: InternalAttempt): boolean => {
    if (!attempt.guardAuthorized) return false;
    if (isFullyReady(attempt)) return true;
    if (attempt.isReadyProbe?.()) {
      attempt.pendingRequired.clear();
      attempt.codeReady = true;
      return true;
    }
    return false;
  };

  const handleDeadlineExpiry = (attempt: InternalAttempt): void => {
    if (!isCurrentAttempt(attempt) || attempt.settled) return;

    // 1. Recheck readiness BEFORE showing fallback so ready content wins on tie.
    if (checkProbeReadiness(attempt)) {
      commitAttempt(attempt);
      return;
    }

    // 2. If guard is still pending, never bypass it or reveal protected content.
    if (!attempt.guardAuthorized) {
      attempt.deadlineExpired = true;
      attempt.holdReason = "guard-pending";
      recordHistory(attempt);
      emitSnapshot(buildSnapshotForAttempt(attempt));
      return;
    }

    // 3. Yield once within the exact same tick (0 ms) so any readiness callback queued at
    //    the exact same deadline timestamp runs before fallback is revealed (both callback orders).
    if (!attempt.tieBreakScheduled) {
      attempt.tieBreakScheduled = true;
      attempt.tieBreakTimerId = clock.setTimeout(() => {
        attempt.tieBreakTimerId = undefined;
        if (!isCurrentAttempt(attempt) || attempt.settled) return;
        if (checkProbeReadiness(attempt)) {
          commitAttempt(attempt);
          return;
        }
        revealFallback(attempt);
      }, 0);
      return;
    }

    revealFallback(attempt);
  };

  const scheduleIndicatorTimer = (attempt: InternalAttempt): void => {
    if (attempt.isSsr) return;
    if (!hasIndicatorConfigured(attempt.policy)) return;
    if (attempt.indicatorVisible) return;

    const delay = effectiveIndicatorDelay(attempt.policy);
    if (delay <= 0) {
      attempt.indicatorVisible = true;
      attempt.indicatorShownEver = true;
      attempt.indicatorShownAt = clock.now();
      return;
    }

    attempt.indicatorDelayTimerId = clock.setTimeout(() => {
      attempt.indicatorDelayTimerId = undefined;
      if (!isCurrentAttempt(attempt) || attempt.settled) return;
      if (isFullyReady(attempt)) return;
      attempt.indicatorVisible = true;
      attempt.indicatorShownEver = true;
      attempt.indicatorShownAt = clock.now();
      recordHistory(attempt);
      emitSnapshot(buildSnapshotForAttempt(attempt));
    }, delay);
  };

  const abortAttempt = (
    attempt: InternalAttempt,
    outcome: Exclude<TransitionOutcome, "active" | "committed">,
    reason: string,
    opts?: {
      readonly error?: unknown;
      readonly redirectTo?: string;
      readonly emitIdleSnapshot?: boolean;
    },
  ): void => {
    const now = clock.now();
    // Synchronously invalidate BEFORE invoking any user callbacks so re-entrant stale callbacks are ignored.
    attempt.stale = true;
    attempt.settled = true;
    attempt.outcome = outcome;
    attempt.endedAt = now;
    if (outcome === "superseded") {
      attempt.supersessionReason = reason;
    }
    if (opts?.redirectTo !== undefined) {
      attempt.redirectTo = opts.redirectTo;
    }
    if (opts?.error !== undefined) {
      attempt.errorMessage =
        opts.error instanceof Error ? opts.error.message : String(opts.error);
    }

    clearAttemptTimers(attempt);
    const wasIndicatorVisible = attempt.indicatorVisible;
    attempt.indicatorVisible = false;
    if (wasIndicatorVisible) {
      attempt.indicatorHiddenAt = now;
    }

    const idleSnap: TransitionSnapshot = {
      navigationId: attempt.navigationId,
      ...(attempt.from !== undefined ? { from: attempt.from } : {}),
      ...(attempt.to !== undefined ? { to: attempt.to } : {}),
      phase: "idle",
      indicatorVisible: false,
      pendingRequired: [],
      pendingDeferred: [],
      holdRemainingMs: 0,
      startedAt: attempt.startedAt,
      ...(attempt.shellRevealedAt !== undefined
        ? { shellRevealedAt: attempt.shellRevealedAt }
        : {}),
      policySource: attempt.policySource,
      ...(attempt.supersessionReason !== undefined
        ? { supersessionReason: attempt.supersessionReason }
        : {}),
    };

    if (opts?.emitIdleSnapshot) {
      emitSnapshot(idleSnap);
    }

    releaseLeaseOnce(attempt, reason);

    if (outcome === "error") {
      attempt.onError?.(opts?.error, idleSnap);
    } else if (outcome === "redirected" && opts?.redirectTo !== undefined) {
      attempt.onRedirect?.(opts.redirectTo, idleSnap);
    } else if (outcome === "denied") {
      attempt.onGuardDenied?.(idleSnap);
    }

    disposeAttemptOnce(attempt, reason);
    recordHistory(attempt);
  };

  const normalizeInputPolicy = (
    policy: TransitionPolicy | ResolvedTransitionPolicy | undefined,
    policySource: TransitionPolicySource | undefined,
  ): { resolved: ResolvedTransitionPolicy; source: TransitionPolicySource } => {
    if (isResolvedPolicy(policy)) {
      return {
        resolved: policy,
        source: policySource ?? policy.source,
      };
    }
    if (policy === undefined) {
      const resolved = resolveTransitionPolicy({});
      return {
        resolved,
        source: policySource ?? "default",
      };
    }
    const resolved = resolveTransitionPolicy({ route: policy });
    return {
      resolved,
      source: policySource ?? resolved.source,
    };
  };

  const startAttempt = (input: StartTransitionAttemptInput): AttemptHandle => {
    if (disposed) {
      throw new Error("TransitionCoordinator has been disposed.");
    }

    const now = clock.now();
    const prev = activeAttempt;

    // Preserve indicator continuity if an indicator is already visible from the previous attempt.
    let carryIndicatorVisible = false;
    let carryIndicatorShownAt: number | undefined;

    // Check if this startAttempt consumes a pending same-intent redirect budget.
    let inheritedRedirect: PendingRedirectBudget | undefined;
    if (pendingRedirect) {
      if (input.to !== undefined && pendingRedirect.to === input.to) {
        inheritedRedirect = pendingRedirect;
        carryIndicatorVisible = pendingRedirect.indicatorVisible;
        carryIndicatorShownAt = pendingRedirect.indicatorShownAt;
      }
      pendingRedirect = undefined;
    }

    // Advance generation synchronously BEFORE superseding callbacks so stale callbacks are blocked.
    generation += 1;
    const currentGen = generation;
    const navId = ++nextNavigationId;

    let effectiveFrom = input.from;
    const supersessionReason = input.supersessionReason ?? "superseded";

    if (prev && !prev.stale) {
      if (!prev.settled) {
        // Uncommitted attempt B is being superseded by C!
        carryIndicatorVisible = prev.indicatorVisible;
        carryIndicatorShownAt = prev.indicatorShownAt;

        // If B never committed and never revealed its shell, retain A (displayedRoute).
        // If B already revealed its shell (phase === "fallback"), displayedRoute is B.to!
        if (prev.phase === "holding") {
          if (
            displayedRoute !== undefined &&
            (effectiveFrom === undefined || effectiveFrom === prev.to)
          ) {
            effectiveFrom = displayedRoute;
          }
        } else if (prev.phase === "fallback") {
          if (effectiveFrom === undefined && displayedRoute !== undefined) {
            effectiveFrom = displayedRoute;
          }
        }

        abortAttempt(prev, "superseded", supersessionReason, {
          emitIdleSnapshot: false,
        });
      } else {
        // Previous attempt already committed; stop any lingering decorative indicator timer.
        carryIndicatorVisible = prev.indicatorVisible;
        carryIndicatorShownAt = prev.indicatorShownAt;
        prev.stale = true;
        clearAttemptTimers(prev);
        if (effectiveFrom === undefined && displayedRoute !== undefined) {
          effectiveFrom = displayedRoute;
        }
      }
    } else if (inheritedRedirect) {
      if (
        displayedRoute !== undefined &&
        (effectiveFrom === undefined || effectiveFrom === inheritedRedirect.from)
      ) {
        effectiveFrom = displayedRoute;
      }
    } else if (effectiveFrom === undefined && displayedRoute !== undefined) {
      effectiveFrom = displayedRoute;
    }

    // Record initial displayed route if this is the first transition with a previous screen.
    if (input.hasPreviousScreen && displayedRoute === undefined && effectiveFrom !== undefined) {
      displayedRoute = effectiveFrom;
    }

    const { resolved: policy, source: policySource } = normalizeInputPolicy(
      input.policy,
      input.policySource,
    );

    // Compute effective required & deferred sets honoring `policy.waitFor`.
    const pendingRequired = new Set<string>();
    const pendingDeferred = new Set<string>(input.deferredKeys ?? []);

    if (input.requiredKeys && input.requiredKeys.length > 0) {
      if (policy.waitFor === undefined) {
        for (const k of input.requiredKeys) {
          pendingRequired.add(k);
        }
      } else {
        const waitForSet = new Set(policy.waitFor);
        for (const k of input.requiredKeys) {
          if (waitForSet.has(k)) {
            pendingRequired.add(k);
          } else {
            pendingDeferred.add(k);
          }
        }
      }
    }

    // Single monotonic clock per intent; redirects share remaining budget from original startedAt.
    const startedAt = inheritedRedirect ? inheritedRedirect.startedAt : now;
    const deadlineAt = inheritedRedirect
      ? Math.min(inheritedRedirect.deadlineAt, startedAt + policy.holdMs)
      : startedAt + policy.holdMs;

    const codeReady = !(input.codePending ?? false);
    const guardAuthorized = !(input.guardPending ?? false);
    const isSsr = input.isSsr ?? false;

    const attempt: InternalAttempt = {
      navigationId: navId,
      generation: currentGen,
      ...(effectiveFrom !== undefined ? { from: effectiveFrom } : {}),
      ...(input.to !== undefined ? { to: input.to } : {}),
      hasPreviousScreen: input.hasPreviousScreen,
      isSsr,
      policy,
      policySource,
      startedAt,
      deadlineAt,
      initialRequiredKeys: Array.from(pendingRequired),
      initialDeferredKeys: Array.from(pendingDeferred),
      pendingRequired,
      pendingDeferred,
      ...(input.cacheAdopted !== undefined ? { cacheAdopted: input.cacheAdopted } : {}),
      ...(input.isReady ? { isReadyProbe: input.isReady } : {}),
      ...(input.onAcquireForegroundLease
        ? { onAcquireForegroundLease: input.onAcquireForegroundLease }
        : {}),
      ...(input.onCommitContent ? { onCommitContent: input.onCommitContent } : {}),
      ...(input.onRevealFallback ? { onRevealFallback: input.onRevealFallback } : {}),
      ...(input.onCodeReadyInFallback
        ? { onCodeReadyInFallback: input.onCodeReadyInFallback }
        : {}),
      ...(input.onReleaseForegroundLease
        ? { onReleaseForegroundLease: input.onReleaseForegroundLease }
        : {}),
      ...(input.onDisposeAttempt ? { onDisposeAttempt: input.onDisposeAttempt } : {}),
      ...(input.onError ? { onError: input.onError } : {}),
      ...(input.onRedirect ? { onRedirect: input.onRedirect } : {}),
      ...(input.onGuardDenied ? { onGuardDenied: input.onGuardDenied } : {}),
      phase: "holding",
      outcome: "active",
      codeReady,
      guardAuthorized,
      deadlineExpired: false,
      tieBreakScheduled: false,
      stale: false,
      settled: false,
      leaseActive: false,
      disposedOnce: false,
      warmHit: false,
      fallbackRevealed: false,
      indicatorVisible: false,
      indicatorShownEver: false,
    };

    activeAttempt = attempt;

    // Warm hit at 0 ms: immediate commit with 0 indicator, 0 skeleton, 0 timers!
    if (isFullyReady(attempt)) {
      attempt.warmHit = true;
      attempt.settled = true;
      attempt.phase = "committed";
      attempt.outcome = "committed";
      attempt.committedAt = now;
      attempt.endedAt = now;
      attempt.indicatorVisible = false;
      if (attempt.to !== undefined) {
        displayedRoute = attempt.to;
      }

      const snap = buildSnapshotForAttempt(attempt);
      recordHistory(attempt);
      emitSnapshot(snap);
      attempt.onCommitContent?.(snap);
    } else {
      // Acquire foreground lease for pending non-SSR work.
      if (!isSsr) {
        attempt.leaseActive = true;
        attempt.onAcquireForegroundLease?.(navId);
      }

      // Preserve already-visible indicator across supersession/redirect without restarting it.
      if (!isSsr && carryIndicatorVisible && hasIndicatorConfigured(policy)) {
        attempt.indicatorVisible = true;
        attempt.indicatorShownEver = true;
        attempt.indicatorShownAt = carryIndicatorShownAt ?? now;
      }

      const remainingHold = Math.max(0, deadlineAt - now);
      const shouldSkipHold = isSsr || !input.hasPreviousScreen || remainingHold <= 0;

      if (shouldSkipHold) {
        attempt.deadlineExpired = true;
        if (!isSsr) {
          scheduleIndicatorTimer(attempt);
        }
        if (attempt.guardAuthorized) {
          revealFallback(attempt);
        } else {
          // Guard still pending: do NOT expose protected destination yet.
          attempt.phase = "holding";
          attempt.holdReason = "guard-pending";
          recordHistory(attempt);
          emitSnapshot(buildSnapshotForAttempt(attempt));
        }
      } else {
        // Enter holding phase with a single deadline timer and optional indicator delay timer.
        attempt.phase = "holding";
        attempt.holdReason = !attempt.guardAuthorized
          ? "guard-pending"
          : !attempt.codeReady
            ? "code-pending"
            : "data-pending";

        scheduleIndicatorTimer(attempt);

        attempt.deadlineTimerId = clock.setTimeout(() => {
          attempt.deadlineTimerId = undefined;
          handleDeadlineExpiry(attempt);
        }, remainingHold);

        recordHistory(attempt);
        emitSnapshot(buildSnapshotForAttempt(attempt));
      }
    }

    const handle: AttemptHandle = {
      navigationId: navId,
      generation: currentGen,
      startedAt,
      deadlineAt,

      markReady(key: string): void {
        if (!isCurrentAttempt(attempt)) return;
        if (attempt.settled) {
          // If already committed, still allow clearing deferred keys passively without reopening.
          if (attempt.pendingDeferred.delete(key)) {
            recordHistory(attempt);
            emitSnapshot(buildSnapshotForAttempt(attempt));
          }
          return;
        }
        const removedReq = attempt.pendingRequired.delete(key);
        const removedDef = attempt.pendingDeferred.delete(key);
        if (!removedReq && !removedDef) return;

        if (isFullyReady(attempt)) {
          commitAttempt(attempt);
        } else {
          recordHistory(attempt);
          emitSnapshot(buildSnapshotForAttempt(attempt));
        }
      },

      markDeferredReady(key: string): void {
        if (!isCurrentAttempt(attempt)) return;
        if (!attempt.pendingDeferred.delete(key)) return;
        // Deferred keys NEVER block or reopen commit or route indicator.
        recordHistory(attempt);
        emitSnapshot(buildSnapshotForAttempt(attempt));
      },

      markCodeReady(): void {
        if (!isCurrentAttempt(attempt) || attempt.settled) return;
        if (attempt.codeReady) return;
        attempt.codeReady = true;

        if (isFullyReady(attempt)) {
          commitAttempt(attempt);
          return;
        }

        if (attempt.phase === "fallback") {
          // Already past deadline: transition from eager code fallback to destination shell
          // with NO second hold!
          const snap = buildSnapshotForAttempt(attempt);
          recordHistory(attempt);
          emitSnapshot(snap);
          attempt.onCodeReadyInFallback?.(snap);
          return;
        }

        // Still inside hold budget: keep the SAME deadline (never restart budget!).
        if (attempt.guardAuthorized && attempt.pendingRequired.size > 0) {
          attempt.holdReason = "data-pending";
        }
        recordHistory(attempt);
        emitSnapshot(buildSnapshotForAttempt(attempt));
      },

      markGuardComplete(authorized: boolean): void {
        if (!isCurrentAttempt(attempt) || attempt.settled) return;
        if (!authorized) {
          abortAttempt(attempt, "denied", "guard-denied", {
            emitIdleSnapshot: true,
          });
          return;
        }
        if (attempt.guardAuthorized) return;
        attempt.guardAuthorized = true;

        if (isFullyReady(attempt)) {
          commitAttempt(attempt);
          return;
        }

        // If deadline already expired while guard was pending, reveal safe fallback immediately!
        if (attempt.deadlineExpired || clock.now() >= attempt.deadlineAt) {
          revealFallback(attempt);
          return;
        }

        // Otherwise continue holding for the remaining original budget.
        attempt.holdReason = !attempt.codeReady ? "code-pending" : "data-pending";
        recordHistory(attempt);
        emitSnapshot(buildSnapshotForAttempt(attempt));
      },

      markError(error: unknown): void {
        if (!isCurrentAttempt(attempt) || attempt.settled) return;
        abortAttempt(attempt, "error", "error", {
          error,
          emitIdleSnapshot: true,
        });
      },

      markRedirect(
        nextTo: string,
        continuation?: RedirectContinuationInput,
      ): AttemptHandle | undefined {
        if (!isCurrentAttempt(attempt) || attempt.settled) return undefined;

        const savedRedirect: PendingRedirectBudget = {
          to: nextTo,
          ...(attempt.to !== undefined ? { from: attempt.to } : {}),
          startedAt: attempt.startedAt,
          deadlineAt: attempt.deadlineAt,
          indicatorVisible: attempt.indicatorVisible,
          ...(attempt.indicatorShownAt !== undefined
            ? { indicatorShownAt: attempt.indicatorShownAt }
            : {}),
        };

        pendingRedirect = savedRedirect;

        abortAttempt(attempt, "redirected", "redirect", {
          redirectTo: nextTo,
          emitIdleSnapshot: continuation === undefined,
        });

        if (continuation !== undefined) {
          return startAttempt({
            ...continuation,
            from: continuation.from ?? attempt.from,
            to: nextTo,
          });
        }
        return undefined;
      },

      markCancelled(reason = "cancelled"): void {
        if (!isCurrentAttempt(attempt) || attempt.settled) return;
        abortAttempt(attempt, "cancelled", reason, {
          emitIdleSnapshot: true,
        });
      },

      invalidatePreviousScreen(): void {
        if (!isCurrentAttempt(attempt) || attempt.settled) return;
        displayedRoute = undefined;
        attempt.deadlineTimerId = clearTimer(attempt.deadlineTimerId);
        attempt.tieBreakTimerId = clearTimer(attempt.tieBreakTimerId);
        attempt.deadlineExpired = true;
        if (attempt.phase === "holding" && attempt.guardAuthorized) {
          revealFallback(attempt);
        } else {
          recordHistory(attempt);
          emitSnapshot(buildSnapshotForAttempt(attempt));
        }
      },

      isStale(): boolean {
        return !isCurrentAttempt(attempt);
      },

      remainingHoldMs(): number {
        if (!isCurrentAttempt(attempt)) return 0;
        return computeHoldRemaining(attempt);
      },
    };

    return handle;
  };

  const getSnapshotRaw = (): TransitionSnapshot => {
    if (
      activeAttempt &&
      !activeAttempt.stale &&
      activeAttempt.phase === "holding" &&
      currentSnapshot.navigationId === activeAttempt.navigationId &&
      currentSnapshot.phase === "holding"
    ) {
      const rem = computeHoldRemaining(activeAttempt);
      if (rem !== currentSnapshot.holdRemainingMs) {
        return {
          ...currentSnapshot,
          holdRemainingMs: rem,
        };
      }
    }
    return currentSnapshot;
  };

  const snapshot = createLiveValue<TransitionSnapshot>(
    getSnapshotRaw,
    (listener) => {
      if (disposed) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  );

  const getHistory = (): readonly TransitionHistoryEntry[] => {
    const out: TransitionHistoryEntry[] = [];
    for (const id of historyOrder) {
      const entry = historyMap.get(id);
      if (entry) out.push(entry);
    }
    return out;
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    generation += 1;
    pendingRedirect = undefined;

    if (activeAttempt) {
      const prev = activeAttempt;
      activeAttempt = undefined;
      if (!prev.settled && !prev.stale) {
        abortAttempt(prev, "cancelled", "disposed", {
          emitIdleSnapshot: false,
        });
      } else {
        prev.stale = true;
        clearAttemptTimers(prev);
        releaseLeaseOnce(prev, "disposed");
      }
    }

    currentSnapshot = {
      navigationId: currentSnapshot.navigationId,
      phase: "idle",
      indicatorVisible: false,
      pendingRequired: [],
      pendingDeferred: [],
      holdRemainingMs: 0,
    };
    listeners.clear();
  };

  return {
    snapshot,
    startAttempt,
    getHistory,
    getGeneration: () => generation,
    dispose,
  };
}
