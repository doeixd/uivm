/**
 * SolidJS 2.0 DOM integration for `@doeixd/uivm/router`:
 * - `mountRouterOutlet`: nested layout + atomic off-DOM swap + BFCache parking + scroll restoration
 * - `routerLink`: type-safe `<a href>` attributes with SPA click interception & intent prefetching
 */
import {
  createSignal,
  flush,
  getOwner,
  onCleanup,
  runWithOwner,
  untrack,
  type Accessor,
} from "solid-js";
import {
  h,
  mount,
  mountSurface,
  runDomEffect,
  type AttrDescriptor,
  type AttrsInput,
  type DomChild,
  type MaybeAccessor,
  type MountHandle,
  type SurfaceDisposeOptionsLike,
  type SurfaceLike,
  type SurfaceMountHandle,
} from "./index.js";
import { withHotkeysGate } from "./hotkeys.js";

// ---------------------------------------------------------------------------
// Structural Transition Types (mirrors @doeixd/uivm-planner with 0 runtime dep)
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

export interface TransitionClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
}

export interface RouterTransitionOptions {
  /** Maximum time (ms) to retain the previous eligible screen. Default `0`. */
  readonly holdMs?: number;
  /** Earliest time (ms) to show pending feedback in the persistent shell. */
  readonly indicatorDelayMs?: number;
  /** Decorative minimum visible duration (ms) for an actually shown indicator. Never delays commit or lease release. */
  readonly minimumIndicatorMs?: number;
  /** Optional minimum duration (ms) for an actually displayed managed skeleton region. Default `0`. */
  readonly minimumSkeletonMs?: number;
  /** Optional persistent shell pending indicator renderer. */
  readonly indicator?: () => DomChild;
  /** Eager, synchronously available placeholder while destination code is unavailable. */
  readonly fallback?: () => DomChild;
  /** Explicit presentation blockers (`[]` commits immediately; omitted waits for eligible views/loaders). */
  readonly waitFor?: readonly TransitionWaitTarget[];
  /** Injectable monotonic clock for deterministic fake-clock testing. */
  readonly clock?: TransitionClock;
}

export interface RouteTransitionPolicyLike {
  readonly holdMs?: number;
  readonly indicatorDelayMs?: number;
  readonly minimumIndicatorMs?: number;
  readonly minimumSkeletonMs?: number;
  readonly waitFor?: readonly TransitionWaitTarget[];
  readonly fallback?: (() => DomChild) | unknown;
  readonly indicator?: (() => DomChild) | unknown;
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

export interface ManagedSkeletonState {
  readonly visible: boolean;
  readonly holdingMinimum: boolean;
  readonly displayedAt?: number;
  readonly remainingMs: number;
}

export interface ManagedSkeletonHandle {
  /** Reactive accessor for the managed placeholder region state. */
  readonly state: Accessor<ManagedSkeletonState>;
  /** Convenience reactive accessor for `state().visible`. */
  readonly visible: Accessor<boolean>;
  /** Mark placeholder as actually displayed (starts timing ONLY on display; never restarts/stacks). */
  show(): void;
  /** Signal that real content is ready. Returns `true` if hidden immediately, `false` if waiting out `minimumSkeletonMs`. */
  complete(onHide?: () => void): boolean;
  /** Immediately hide and cancel any minimum display timer (errors, redirects, confirmed 404, supersession). */
  bypass(reason?: string): void;
  /** Reset back to hidden state and cancel any scheduled timer. */
  reset(): void;
  /** Dispose timer and clean up. */
  dispose(): void;
}

const defaultTransitionClock: TransitionClock = {
  now: () =>
    typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now(),
  setTimeout: (fn, ms) => {
    const id = globalThis.setTimeout(fn, ms);
    (id as { unref?: () => void })?.unref?.();
    return id;
  },
  clearTimeout: (id) => {
    globalThis.clearTimeout(id as ReturnType<typeof globalThis.setTimeout>);
  },
};

function isDevEnv(): boolean {
  try {
    const proc = (globalThis as { process?: { env?: { NODE_ENV?: string } } }).process;
    if (proc?.env?.NODE_ENV !== undefined) return proc.env.NODE_ENV !== "production";
  } catch {
    /* ignore */
  }
  return true;
}

function clampDuration(val: number, field: string, label: string, dev: boolean): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
    if (dev) {
      console.warn(
        `[uivm/dom] Invalid transition.${field} (${String(val)}) in ${label}; clamped to 0.`,
      );
    }
    return 0;
  }
  return val;
}

function normalizeWaitTargets(targets: readonly TransitionWaitTarget[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of targets) {
    const name = typeof t === "string" ? t : t.name;
    if (!seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

/**
 * Creates an opt-in managed region placeholder controller for `minimumSkeletonMs`:
 * - Starts timing ONLY when `show()` is called (actual display), never adding to the initial hold.
 * - Never hides ready content that arrives before `show()`.
 * - Never stacks a second minimum timer when already visible.
 * - Immediately bypasses any minimum duration on error, redirect, confirmed 404, or supersession.
 */
export function createManagedSkeleton(
  minimumSkeletonMs: number,
  clock: TransitionClock = defaultTransitionClock,
): ManagedSkeletonHandle {
  const minMs =
    typeof minimumSkeletonMs === "number" &&
    Number.isFinite(minimumSkeletonMs) &&
    minimumSkeletonMs > 0
      ? minimumSkeletonMs
      : 0;

  let visibleVal = false;
  let holdingMinimum = false;
  let displayedAt: number | undefined;
  let timerId: unknown | undefined;
  let pendingOnHide: (() => void) | undefined;
  let disposed = false;

  const [rawState, setRawState] = createSignal<ManagedSkeletonState>(
    { visible: false, holdingMinimum: false, remainingMs: 0 },
    { equals: false },
  );

  const computeRemaining = (): number => {
    if (!visibleVal || displayedAt === undefined || minMs <= 0) return 0;
    return Math.max(0, displayedAt + minMs - clock.now());
  };

  const emit = () => {
    const next: ManagedSkeletonState = {
      visible: visibleVal,
      holdingMinimum,
      ...(displayedAt !== undefined ? { displayedAt } : {}),
      remainingMs: computeRemaining(),
    };
    runWithOwner(null, () => setRawState(next));
    if (getOwner() === null) flush();
  };

  const clearTimer = () => {
    if (timerId !== undefined) {
      clock.clearTimeout(timerId);
      timerId = undefined;
    }
  };

  const state: Accessor<ManagedSkeletonState> = () => {
    const s = rawState();
    if (!visibleVal || displayedAt === undefined || minMs <= 0) return s;
    const rem = computeRemaining();
    return rem === s.remainingMs ? s : { ...s, remainingMs: rem };
  };

  const visible: Accessor<boolean> = () => rawState().visible;

  const show = () => {
    if (disposed) return;
    if (visibleVal) {
      if (holdingMinimum) {
        clearTimer();
        pendingOnHide = undefined;
        holdingMinimum = false;
        emit();
      }
      return;
    }
    visibleVal = true;
    holdingMinimum = false;
    displayedAt = clock.now();
    emit();
  };

  const complete = (onHide?: () => void): boolean => {
    if (disposed) {
      onHide?.();
      return true;
    }
    if (!visibleVal || displayedAt === undefined) {
      clearTimer();
      pendingOnHide = undefined;
      holdingMinimum = false;
      onHide?.();
      return true;
    }
    const rem = computeRemaining();
    if (rem <= 0) {
      clearTimer();
      pendingOnHide = undefined;
      visibleVal = false;
      holdingMinimum = false;
      displayedAt = undefined;
      emit();
      onHide?.();
      return true;
    }
    holdingMinimum = true;
    pendingOnHide = onHide;
    clearTimer();
    timerId = clock.setTimeout(() => {
      timerId = undefined;
      if (disposed) return;
      const cb = pendingOnHide;
      pendingOnHide = undefined;
      visibleVal = false;
      holdingMinimum = false;
      displayedAt = undefined;
      emit();
      cb?.();
    }, rem);
    emit();
    return false;
  };

  const bypass = (_reason?: string) => {
    clearTimer();
    pendingOnHide = undefined;
    if (!visibleVal && !holdingMinimum && displayedAt === undefined) return;
    visibleVal = false;
    holdingMinimum = false;
    displayedAt = undefined;
    emit();
  };

  const reset = () => bypass("reset");

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearTimer();
    pendingOnHide = undefined;
    visibleVal = false;
    holdingMinimum = false;
    displayedAt = undefined;
  };

  if (getOwner()) onCleanup(dispose);

  return { state, visible, show, complete, bypass, reset, dispose };
}

export type LazySurfaceLike<Req = any, Props = any> = () => Promise<
  SurfaceLike<Req, Props> | { readonly default: SurfaceLike<Req, Props> }
>;

const LAZY_SURFACE_CACHE_SYMBOL = Symbol.for("uivm.lazySurfaceCache");

interface LazySurfaceCacheEntry {
  status: "pending" | "resolved";
  surface?: SurfaceLike<any, any>;
  promise?: Promise<SurfaceLike<any, any>>;
}

function getLazySurfaceCache(): WeakMap<Function, LazySurfaceCacheEntry> {
  const g = globalThis as Record<PropertyKey, unknown>;
  let cache = g[LAZY_SURFACE_CACHE_SYMBOL] as WeakMap<Function, LazySurfaceCacheEntry> | undefined;
  if (!cache) {
    cache = new WeakMap();
    g[LAZY_SURFACE_CACHE_SYMBOL] = cache;
  }
  return cache;
}

function isSurfaceLike(v: unknown): v is SurfaceLike<any, any> {
  return (
    (typeof v === "object" || typeof v === "function") &&
    v !== null &&
    typeof (v as SurfaceLike<any, any>).resolve === "function" &&
    typeof (v as SurfaceLike<any, any>).render === "function"
  );
}

function unwrapLazySurface(mod: unknown): SurfaceLike<any, any> {
  const candidate =
    mod && typeof mod === "object" && "default" in mod
      ? (mod as { default: unknown }).default
      : mod;
  if (!isSurfaceLike(candidate)) {
    throw new TypeError("Lazy surface factory did not resolve to a valid Surface");
  }
  return candidate;
}

function getCachedLazySurface(lazy: LazySurfaceLike<any, any>): SurfaceLike<any, any> | undefined {
  const entry = getLazySurfaceCache().get(lazy);
  return entry?.status === "resolved" ? entry.surface : undefined;
}

function resolveLazySurface(lazy: LazySurfaceLike<any, any>): Promise<SurfaceLike<any, any>> {
  const cache = getLazySurfaceCache();
  const existing = cache.get(lazy);
  if (existing) {
    if (existing.status === "resolved" && existing.surface) {
      return Promise.resolve(existing.surface);
    }
    if (existing.promise) return existing.promise;
  }

  const entry: LazySurfaceCacheEntry = { status: "pending" };
  cache.set(lazy, entry);

  let raw: unknown;
  try {
    raw = lazy();
  } catch (err) {
    if (cache.get(lazy) === entry) cache.delete(lazy);
    return Promise.reject(err);
  }

  const promise = Promise.resolve(raw).then(
    (mod) => {
      const surface = unwrapLazySurface(mod);
      entry.status = "resolved";
      entry.surface = surface;
      entry.promise = undefined;
      return surface;
    },
    (err) => {
      if (cache.get(lazy) === entry) cache.delete(lazy);
      throw err;
    },
  );
  entry.promise = promise;
  return promise;
}

export interface RouterLayerLike {
  readonly id: string;
  readonly instanceKey: string;
  readonly loaderKey?: string;
  readonly route: {
    readonly surface?: SurfaceLike<any, any> | LazySurfaceLike<any, any>;
    readonly errorSurface?: SurfaceLike<any, any>;
    readonly loader?: (...args: any[]) => any;
    readonly views?: readonly ({ readonly name: string } | string)[];
    readonly transition?: RouteTransitionPolicyLike;
  };
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, unknown>>;
}

export interface RouterMatchLike {
  readonly id: string;
  readonly url: string;
  readonly pathname: string;
  readonly params?: Readonly<Record<string, string>>;
  readonly notFound?: boolean;
  readonly chain: readonly RouterLayerLike[];
  /** Optional per-navigation explicit transition policy override (highest precedence). */
  readonly transitionOverride?: RouteTransitionPolicyLike;
}

export interface RouterLike {
  readonly client: unknown;
  readonly cache: {
    readonly parkMs: number;
    readonly maxParked: number;
    readonly restoreScroll: boolean;
  };
  current(): RouterMatchLike;
  params?(): Readonly<Record<string, string>>;
  query?(): Readonly<Record<string, unknown>>;
  block?(guard: (ctx: any) => boolean | Promise<boolean>): () => void;
  subscribe(listener: (match: any) => void): () => void;
  onBeforeCommit?(listener: (next: any) => void): () => void;
  href(id: any, ...args: any[]): string;
  navigateUrl(url: string, options?: { readonly history?: "push" | "replace"; readonly scroll?: boolean }): void;
  isActive(id: any, params?: any): boolean;
  prefetchUrl(url: string): () => void;
  getLoaderState?(loaderKey: string): { readonly waiting?: boolean };
  subscribeLoader?(loaderKey: string, listener: () => void): () => void;
  invalidateLoader?(routeId?: string): Promise<void>;
  savedScrollY(): number | undefined;
}

export interface RouterErrorFallbackContext {
  readonly error: unknown;
  readonly reset: () => void;
  readonly routeId: string;
  readonly params: Readonly<Record<string, string>>;
}

export interface RouterOutletOptions {
  /** Shared services passed to every mounted layout & page surface. */
  readonly services?: Record<string, unknown>;
  /** Override BFCache park duration (defaults to `router.cache.parkMs`). */
  readonly parkMs?: number;
  /** Progressive transition timing, indicator, fallback, waitFor, and injectable clock policy. */
  readonly transition?: RouterTransitionOptions;
  /**
   * Legacy alias for `transition.holdMs`.
   * Maximum time (ms) to keep the previous route's DOM visible while an entering
   * route's cold views, loaders, or lazy surfaces settle. Defaults to `0` (synchronous swap).
   */
  readonly transitionHoldMs?: number;
  /** Legacy alias for `transition.fallback`. Fallback DOM node rendered while a lazy route surface is loading. */
  readonly loadingFallback?: () => DomChild;
  /** Fallback error UI rendered when a route surface throws (or a lazy surface rejects) and no route/ancestor `errorSurface` is defined. */
  readonly errorFallback?: (ctx: RouterErrorFallbackContext) => Node;
  /** Maximum passive transition history entries retained for DevTools Navigation lane (default 50). */
  readonly maxTransitionHistory?: number;
}

export interface RouterOutletHandle {
  /** True when any active layout/page surface view has `waiting` entries or a transition is in-flight. */
  readonly isTransitioning: Accessor<boolean>;
  /** Reactive progressive transition snapshot (`navigationId`, `from`, `to`, `phase`, `indicatorVisible`, `pendingRequired`, `pendingDeferred`, `holdRemainingMs`, `policySource`). */
  readonly transition: Accessor<TransitionSnapshot>;
  /** Passive bounded navigation history records for DevTools Navigation lane inspection. */
  getTransitionHistory(): readonly TransitionHistoryEntry[];
  /** Current reactive route match signal. */
  readonly match: Accessor<RouterMatchLike>;
  dispose(): void;
}

// ---------------------------------------------------------------------------
// Internal Policy Resolution & Shared Router/Link Display Bridge
// ---------------------------------------------------------------------------

interface ResolvedOutletPolicy {
  readonly holdMs: number;
  readonly indicatorDelayMs?: number;
  readonly minimumIndicatorMs: number;
  readonly minimumSkeletonMs: number;
  readonly waitFor?: readonly string[];
  readonly fallback?: () => DomChild;
  readonly indicator?: () => DomChild;
  readonly source: TransitionPolicySource;
}

function domChildToNode(child: DomChild): Node {
  if (typeof Node !== "undefined" && child instanceof Node) return child;
  return h.div([h.Style({ display: "contents" })], [child]);
}

function asRenderFn(fn: unknown): (() => DomChild) | undefined {
  return typeof fn === "function" ? (fn as () => DomChild) : undefined;
}

function resolveOutletPolicy(
  match: RouterMatchLike,
  options: RouterOutletOptions,
  dev: boolean,
): ResolvedOutletPolicy {
  const layers: Array<{
    readonly source: TransitionPolicySource;
    readonly label: string;
    readonly p: RouteTransitionPolicyLike & {
      readonly transitionHoldMs?: number;
      readonly loadingFallback?: () => DomChild;
    };
  }> = [];

  if (match.transitionOverride) {
    layers.push({ source: "override", label: "override", p: match.transitionOverride });
  }
  const chain = match.chain;
  if (chain.length > 0) {
    const leaf = chain[chain.length - 1]!;
    if (leaf.route.transition) {
      layers.push({ source: "route", label: `route(${leaf.id})`, p: leaf.route.transition });
    }
    for (let i = chain.length - 2; i >= 0; i--) {
      const parent = chain[i]!;
      if (parent.route.transition) {
        layers.push({ source: "parent", label: `parent(${parent.id})`, p: parent.route.transition });
      }
    }
  }
  if (options.transition) {
    layers.push({ source: "outlet", label: "outlet", p: options.transition });
  }
  if (options.transitionHoldMs !== undefined || options.loadingFallback !== undefined) {
    layers.push({
      source: "legacy",
      label: "legacy",
      p: {
        ...(options.transitionHoldMs !== undefined ? { holdMs: options.transitionHoldMs } : {}),
        ...(options.loadingFallback !== undefined ? { fallback: options.loadingFallback } : {}),
      },
    });
  }

  let holdMs: number | undefined;
  let holdSource: TransitionPolicySource = "default";
  let indicatorDelayMs: number | undefined;
  let indicatorDelaySource: TransitionPolicySource = "default";
  let minimumIndicatorMs: number | undefined;
  let minIndSource: TransitionPolicySource = "default";
  let minimumSkeletonMs: number | undefined;
  let minSkelSource: TransitionPolicySource = "default";
  let waitFor: readonly string[] | undefined;
  let waitForSource: TransitionPolicySource = "default";
  let fallback: (() => DomChild) | undefined;
  let fallbackSource: TransitionPolicySource = "default";
  let indicator: (() => DomChild) | undefined;
  let indicatorSource: TransitionPolicySource = "default";

  for (const { source, label, p } of layers) {
    if (holdMs === undefined && p.holdMs !== undefined) {
      holdMs = clampDuration(p.holdMs, "holdMs", label, dev);
      holdSource = source;
    }
    if (indicatorDelayMs === undefined && p.indicatorDelayMs !== undefined) {
      indicatorDelayMs = clampDuration(p.indicatorDelayMs, "indicatorDelayMs", label, dev);
      indicatorDelaySource = source;
    }
    if (minimumIndicatorMs === undefined && p.minimumIndicatorMs !== undefined) {
      minimumIndicatorMs = clampDuration(p.minimumIndicatorMs, "minimumIndicatorMs", label, dev);
      minIndSource = source;
    }
    if (minimumSkeletonMs === undefined && p.minimumSkeletonMs !== undefined) {
      minimumSkeletonMs = clampDuration(p.minimumSkeletonMs, "minimumSkeletonMs", label, dev);
      minSkelSource = source;
    }
    if (waitFor === undefined && p.waitFor !== undefined) {
      waitFor = normalizeWaitTargets(p.waitFor);
      waitForSource = source;
    }
    if (fallback === undefined && p.fallback !== undefined) {
      const fn = asRenderFn(p.fallback);
      if (fn) {
        fallback = fn;
        fallbackSource = source;
      }
    }
    if (indicator === undefined && p.indicator !== undefined) {
      const fn = asRenderFn(p.indicator);
      if (fn) {
        indicator = fn;
        indicatorSource = source;
      }
    }
  }

  const order: readonly TransitionPolicySource[] = [
    "override",
    "route",
    "parent",
    "outlet",
    "legacy",
    "default",
  ];
  const used = new Set<TransitionPolicySource>([
    holdSource,
    indicatorDelaySource,
    minIndSource,
    minSkelSource,
    waitForSource,
    fallbackSource,
    indicatorSource,
  ]);
  let topSource: TransitionPolicySource = "default";
  for (const s of order) {
    if (s !== "default" && used.has(s)) {
      topSource = s;
      break;
    }
  }

  return {
    holdMs: holdMs ?? 0,
    ...(indicatorDelayMs !== undefined ? { indicatorDelayMs } : {}),
    minimumIndicatorMs: minimumIndicatorMs ?? 0,
    minimumSkeletonMs: minimumSkeletonMs ?? 0,
    ...(waitFor !== undefined ? { waitFor } : {}),
    ...(fallback !== undefined ? { fallback } : {}),
    ...(indicator !== undefined ? { indicator } : {}),
    source: topSource,
  };
}

function diagnoseOutletAliases(options: RouterOutletOptions, dev: boolean): void {
  if (!dev || !options.transition) return;
  if (
    options.transition.holdMs !== undefined &&
    options.transitionHoldMs !== undefined &&
    clampDuration(options.transition.holdMs, "holdMs", "outlet", false) !==
      clampDuration(options.transitionHoldMs, "transitionHoldMs", "legacy", false)
  ) {
    console.warn(
      `[uivm/dom] Conflicting routerOutlet hold options: transition.holdMs (${String(options.transition.holdMs)}) disagrees with legacy transitionHoldMs (${String(options.transitionHoldMs)}). Using transition.holdMs.`,
    );
  }
  if (
    options.transition.fallback !== undefined &&
    options.loadingFallback !== undefined &&
    options.transition.fallback !== options.loadingFallback
  ) {
    console.warn(
      "[uivm/dom] Conflicting routerOutlet fallback options: transition.fallback disagrees with legacy loadingFallback. Using transition.fallback.",
    );
  }
}

interface RouterDisplayBridge {
  readonly displayed: Accessor<RouterMatchLike>;
  readonly requested: Accessor<RouterMatchLike>;
  readonly holding: Accessor<boolean>;
  readonly routeVer: Accessor<number>;
  retainRouteSub(): () => void;
  setDisplayState(displayed: RouterMatchLike, requested: RouterMatchLike, holding: boolean): void;
  setOutletActive(active: boolean): void;
  isOutletActive(): boolean;
}

const routerDisplayBridges = new WeakMap<object, RouterDisplayBridge>();

function getRouterDisplayBridge(router: RouterLike): RouterDisplayBridge {
  let bridge = routerDisplayBridges.get(router as object);
  if (!bridge) {
    const initial = untrack(() => router.current());
    const [displayed, setDisplayed] = runWithOwner(null, () =>
      createSignal<RouterMatchLike>(initial, { equals: false, ownedWrite: true }),
    );
    const [requested, setRequested] = runWithOwner(null, () =>
      createSignal<RouterMatchLike>(initial, { equals: false, ownedWrite: true }),
    );
    const [holding, setHolding] = runWithOwner(null, () =>
      createSignal(false, { ownedWrite: true }),
    );
    const [routeVer, setRouteVer] = runWithOwner(null, () =>
      createSignal(0, { ownedWrite: true }),
    );
    let outletCount = 0;
    let linkRefs = 0;
    let linkUnsub: (() => void) | undefined;

    bridge = {
      displayed,
      requested,
      holding,
      routeVer,
      retainRouteSub() {
        linkRefs++;
        if (!linkUnsub) {
          linkUnsub = router.subscribe(() => {
            runWithOwner(null, () => setRouteVer((v) => v + 1));
            if (getOwner() === null) flush();
          });
        }
        let done = false;
        return () => {
          if (done) return;
          done = true;
          if (--linkRefs <= 0 && linkUnsub) {
            const u = linkUnsub;
            linkUnsub = undefined;
            u();
          }
        };
      },
      setDisplayState(disp, req, isHolding) {
        runWithOwner(null, () => {
          setDisplayed(disp);
          setRequested(req);
          setHolding(isHolding);
        });
      },
      setOutletActive(active) {
        outletCount = Math.max(0, outletCount + (active ? 1 : -1));
      },
      isOutletActive: () => outletCount > 0,
    };
    routerDisplayBridges.set(router as object, bridge);
  }
  return bridge;
}

function normRawPath(p: string): string {
  const c = p.replace(/\/+/g, "/").replace(/\/$/, "");
  return c.length === 0 ? "/" : c.startsWith("/") ? c : `/${c}`;
}

function matchRawUrl(m: RouterMatchLike, rawHref: string): boolean {
  const target = new URL(rawHref, "http://uivm.local");
  const current = new URL(m.url || m.pathname, "http://uivm.local");
  if (normRawPath(target.pathname) !== normRawPath(current.pathname)) return false;
  if (!target.search) return true;
  for (const [k, v] of target.searchParams) {
    if (!current.searchParams.getAll(k).includes(v)) return false;
  }
  return true;
}

function matchHasLink(
  m: RouterMatchLike,
  isRawUrl: boolean,
  hrefOrId: string,
  targetParams: Record<string, string> | undefined,
  activeIds: readonly string[] | undefined,
): boolean {
  if (isRawUrl) return matchRawUrl(m, hrefOrId);
  const ids = activeIds && activeIds.length > 0 ? activeIds : [hrefOrId];
  return m.chain.some((layer) => {
    if (!ids.includes(layer.id)) return false;
    if (!targetParams) return true;
    for (const [k, v] of Object.entries(targetParams)) {
      if (v !== undefined && layer.params[k] !== v) return false;
    }
    return true;
  });
}

function acquireClientPriorityScope(client: unknown): (() => void) | undefined {
  if (!client || typeof client !== "object") return undefined;
  const c = client as {
    enterPriorityScope?: (priority: string) => { release(): void };
    acquireForegroundHold?: (reason: string, priority?: string) => () => void;
  };
  if (typeof c.enterPriorityScope === "function") {
    const scope = c.enterPriorityScope("critical");
    return () => scope.release();
  }
  if (typeof c.acquireForegroundHold === "function") {
    return c.acquireForegroundHold("navigation", "critical");
  }
  return undefined;
}

function hasFocusWithin(el: Element): boolean {
  return (
    typeof document !== "undefined" &&
    typeof Node !== "undefined" &&
    document.activeElement instanceof Node &&
    el.contains(document.activeElement)
  );
}

function focusCommittedBoundary(targetParent: Element): void {
  if (typeof document === "undefined") return;
  const candidate =
    (targetParent.querySelector(
      '[autofocus], [data-uivm-focus], h1, main, [tabindex]:not([tabindex="-1"])',
    ) as HTMLElement | null) ?? (targetParent as HTMLElement);
  if (!candidate || typeof candidate.focus !== "function") return;
  const isHeadingOrLandmark =
    candidate === targetParent || candidate.tagName === "H1" || candidate.tagName === "MAIN";
  if (!candidate.hasAttribute("tabindex") && (isHeadingOrLandmark || candidate.tabIndex < 0)) {
    candidate.setAttribute("tabindex", "-1");
  }
  if (isHeadingOrLandmark && candidate.style && !candidate.style.outline) {
    candidate.style.outline = "none";
  }
  try {
    candidate.focus({ preventScroll: true });
  } catch {
    try {
      candidate.focus();
    } catch {
      /* ignore */
    }
  }
}

interface MountedLayer {
  readonly instanceKey: string;
  loaderKey?: string;
  readonly routeId: string;
  readonly routeTransition?: RouteTransitionPolicyLike;
  readonly container: Element;
  readonly childOutlet: HTMLElement;
  handle: SurfaceMountHandle<any>;
  readonly disposeLoaderSub?: () => void;
  readonly syncLoaderKey?: (nextKey: string) => void;
  errored: boolean;
}

interface PendingDepWatcher {
  readonly key: string;
  isPending(): boolean;
  subscribe(cb: () => void): () => void;
}

/**
 * Mounts a nested `@doeixd/uivm/router` outlet into `container`:
 * - Diffs matched layout chains by `instanceKey` so parent layouts stay mounted
 *   with zero re-subscriptions across child transitions!
 * - Progressive transitions with single monotonic clock, hold budget, delayed indicator,
 *   decorative `minimumIndicatorMs`, `waitFor` required vs deferred separation,
 *   supersession cancellation, and foreground priority lease integration!
 * - Swaps changing layers off-DOM in one synchronous pass (zero blank frame!).
 * - Parks exited surfaces into `client.park()` BFCache (`parkMs`) for 0ms Back/Forward!
 * - Restores saved scroll positions & manages `aria-busy` / focus on committed boundaries.
 */
export function mountRouterOutlet(
  container: Element,
  router: RouterLike,
  options: RouterOutletOptions = {},
): RouterOutletHandle {
  const owner = getOwner();
  const dev = isDevEnv();
  diagnoseOutletAliases(options, dev);

  const clock = options.transition?.clock ?? defaultTransitionClock;
  const maxHistory = Math.max(0, options.maxTransitionHistory ?? 50);
  const initialMatch = untrack(() => router.current());
  const [match, setMatch] = createSignal<RouterMatchLike>(initialMatch, {
    equals: false,
  });
  const [retryVersion, setRetryVersion] = createSignal(0);
  const [isTransitioning, setTransitioning] = createSignal(false);
  const [rawTransition, setRawTransition] = createSignal<TransitionSnapshot>(
    {
      navigationId: 0,
      phase: "idle",
      indicatorVisible: false,
      pendingRequired: [],
      pendingDeferred: [],
      holdRemainingMs: 0,
    },
    { equals: false },
  );

  const parkMs = options.parkMs ?? router.cache.parkMs;
  const maxParked = router.cache.maxParked;
  const displayBridge = getRouterDisplayBridge(router);
  displayBridge.setOutletActive(true);

  let mountedLayers: MountedLayer[] = [];
  let viewUnsubs: Array<() => void> = [];
  let disposed = false;
  let swapSeq = 0;
  let navigationSeq = 0;
  let displayedMatch: RouterMatchLike | undefined;
  let busyTarget: Element | undefined;
  let pendingFocusRestore = false;

  // Built-in transition.indicator host (preserved across swaps)
  let indicatorHost: HTMLDivElement | undefined;
  let indicatorHandle: MountHandle | undefined;
  let activeIndicatorRenderer: (() => DomChild) | undefined;

  // Passive bounded history for DevTools Navigation lane
  const historyMap = new Map<number, TransitionHistoryEntry>();
  const historyOrder: number[] = [];

  interface ActiveTransitionAttempt {
    readonly navigationId: number;
    readonly generation: number;
    readonly from?: string;
    readonly to: string;
    readonly targetMatch: RouterMatchLike;
    readonly targetParent: Element;
    readonly policy: ResolvedOutletPolicy;
    readonly startedAt: number;
    readonly deadlineAt: number;
    phase: TransitionPhase;
    outcome: TransitionOutcome;
    stale: boolean;
    settled: boolean;
    swappedIntoDom: boolean;
    focusWasInsideReplaced: boolean;
    fallbackRevealed: boolean;
    warmHit: boolean;
    codePending: boolean;
    tieBreakScheduled: boolean;
    indicatorVisible: boolean;
    indicatorShownEver: boolean;
    indicatorShownAt?: number;
    indicatorHiddenAt?: number;
    shellRevealedAt?: number;
    committedAt?: number;
    endedAt?: number;
    foregroundLeaseReleasedAt?: number;
    holdReason?: string;
    supersessionReason?: string;
    errorMessage?: string;
    requiredKeys: string[];
    deferredKeys: string[];
    pendingRequired: Map<string, PendingDepWatcher>;
    pendingDeferred: Map<string, PendingDepWatcher>;
    stagedLayers?: MountedLayer[];
    stageRoot?: HTMLElement;
    keepCount: number;
    loadingFallbackHandle?: MountHandle;
    releasePriorityScope?: () => void;
    deadlineTimerId?: unknown;
    tieBreakTimerId?: unknown;
    indicatorDelayTimerId?: unknown;
    indicatorMinTimerId?: unknown;
    depUnsubs: Array<() => void>;
    deferredUnsubs: Array<() => void>;
    cancel(): void;
  }

  let activeAttempt: ActiveTransitionAttempt | undefined;

  const setAriaBusy = (target: Element | undefined, busy: boolean) => {
    if (busyTarget && busyTarget !== target) {
      try {
        busyTarget.removeAttribute("aria-busy");
      } catch {
        /* ignore */
      }
      busyTarget = undefined;
    }
    if (!target) return;
    try {
      if (busy) {
        target.setAttribute("aria-busy", "true");
        busyTarget = target;
      } else {
        target.removeAttribute("aria-busy");
        if (busyTarget === target) busyTarget = undefined;
      }
    } catch {
      /* ignore */
    }
  };

  const unmountIndicator = () => {
    const hnd = indicatorHandle;
    indicatorHandle = undefined;
    activeIndicatorRenderer = undefined;
    if (hnd) {
      try {
        hnd.unmount();
      } catch {
        /* ignore */
      }
    }
    if (indicatorHost && indicatorHost.parentNode) {
      try {
        indicatorHost.parentNode.removeChild(indicatorHost);
      } catch {
        /* ignore */
      }
    }
  };

  const syncIndicatorDom = (visible: boolean, renderer: (() => DomChild) | undefined) => {
    if (disposed || !visible || !renderer) {
      unmountIndicator();
      return;
    }
    if (indicatorHandle && activeIndicatorRenderer === renderer && indicatorHost?.parentNode === container) {
      return;
    }
    unmountIndicator();
    if (typeof document === "undefined") return;
    if (!indicatorHost) {
      indicatorHost = document.createElement("div");
      indicatorHost.className = "uivm-transition-indicator";
      indicatorHost.setAttribute("data-uivm-transition-indicator", "true");
      indicatorHost.setAttribute("aria-hidden", "true");
    }
    if (indicatorHost.parentNode !== container) {
      container.insertBefore(indicatorHost, container.firstChild);
    }
    activeIndicatorRenderer = renderer;
    indicatorHandle = runWithOwner(owner, () => mount(indicatorHost!, () => domChildToNode(renderer())));
  };

  const clearTargetChildren = (parent: Element) => {
    let child = parent.firstChild;
    while (child) {
      const next = child.nextSibling;
      if (child !== indicatorHost) {
        parent.removeChild(child);
      }
      child = next;
    }
  };

  const pendingDepNames = (map: ReadonlyMap<string, PendingDepWatcher>): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const w of map.values()) {
      if (!seen.has(w.key)) {
        seen.add(w.key);
        out.push(w.key);
      }
    }
    return out;
  };

  const recordHistory = (attempt: ActiveTransitionAttempt) => {
    if (maxHistory <= 0) return;
    const entry: TransitionHistoryEntry = {
      navigationId: attempt.navigationId,
      generation: attempt.generation,
      ...(attempt.from !== undefined ? { from: attempt.from } : {}),
      to: attempt.to,
      ...(displayedMatch ? { displayedRoute: displayedMatch.id } : {}),
      requestedRoute: attempt.to,
      phase: attempt.phase,
      outcome: attempt.outcome,
      policySource: attempt.policy.source,
      holdMs: attempt.policy.holdMs,
      ...(attempt.holdReason !== undefined ? { holdReason: attempt.holdReason } : {}),
      ...(attempt.policy.indicatorDelayMs !== undefined
        ? { indicatorDelayMs: attempt.policy.indicatorDelayMs }
        : {}),
      startedAt: attempt.startedAt,
      deadlineAt: attempt.deadlineAt,
      ...(attempt.indicatorShownAt !== undefined ? { indicatorShownAt: attempt.indicatorShownAt } : {}),
      ...(attempt.indicatorHiddenAt !== undefined ? { indicatorHiddenAt: attempt.indicatorHiddenAt } : {}),
      ...(attempt.shellRevealedAt !== undefined ? { shellRevealedAt: attempt.shellRevealedAt } : {}),
      ...(attempt.committedAt !== undefined ? { committedAt: attempt.committedAt } : {}),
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
      requiredKeys: [...attempt.requiredKeys],
      deferredKeys: [...attempt.deferredKeys],
      pendingRequired: pendingDepNames(attempt.pendingRequired),
      pendingDeferred: pendingDepNames(attempt.pendingDeferred),
      indicatorShown: attempt.indicatorShownEver,
      fallbackRevealed: attempt.fallbackRevealed,
      warmHit: attempt.warmHit,
      ...(attempt.supersessionReason !== undefined
        ? { supersessionReason: attempt.supersessionReason }
        : {}),
      ...(attempt.errorMessage !== undefined ? { errorMessage: attempt.errorMessage } : {}),
    };
    if (!historyMap.has(attempt.navigationId)) {
      historyOrder.push(attempt.navigationId);
      while (historyOrder.length > maxHistory) {
        const old = historyOrder.shift();
        if (old !== undefined) historyMap.delete(old);
      }
    }
    historyMap.set(attempt.navigationId, entry);
  };

  const emitTransitionSnapshot = (attempt: ActiveTransitionAttempt, flushNow = false) => {
    const holdRemainingMs =
      attempt.phase === "holding" ? Math.max(0, attempt.deadlineAt - clock.now()) : 0;
    const snap: TransitionSnapshot = {
      navigationId: attempt.navigationId,
      ...(attempt.from !== undefined ? { from: attempt.from } : {}),
      to: attempt.to,
      phase: attempt.phase,
      indicatorVisible: attempt.indicatorVisible,
      pendingRequired: pendingDepNames(attempt.pendingRequired),
      pendingDeferred: pendingDepNames(attempt.pendingDeferred),
      holdRemainingMs,
      startedAt: attempt.startedAt,
      ...(attempt.shellRevealedAt !== undefined ? { shellRevealedAt: attempt.shellRevealedAt } : {}),
      ...(attempt.committedAt !== undefined ? { committedAt: attempt.committedAt } : {}),
      policySource: attempt.policy.source,
      ...(attempt.supersessionReason !== undefined
        ? { supersessionReason: attempt.supersessionReason }
        : {}),
    };
    recordHistory(attempt);
    syncIndicatorDom(attempt.indicatorVisible, attempt.policy.indicator);
    runWithOwner(null, () => setRawTransition(snap));
    if (flushNow) flush();
  };

  const transition: Accessor<TransitionSnapshot> = () => {
    const snap = rawTransition();
    if (
      activeAttempt &&
      !activeAttempt.stale &&
      activeAttempt.phase === "holding" &&
      snap.navigationId === activeAttempt.navigationId &&
      snap.phase === "holding"
    ) {
      const rem = Math.max(0, activeAttempt.deadlineAt - clock.now());
      if (rem !== snap.holdRemainingMs) {
        return { ...snap, holdRemainingMs: rem };
      }
    }
    return snap;
  };

  const getTransitionHistory = (): readonly TransitionHistoryEntry[] => {
    const out: TransitionHistoryEntry[] = [];
    for (const id of historyOrder) {
      const e = historyMap.get(id);
      if (e) out.push(e);
    }
    return out;
  };

  const hasActivePendingTransition = (): boolean =>
    Boolean(activeAttempt && !activeAttempt.stale && !activeAttempt.settled);

  const unsubBeforeCommit = router.onBeforeCommit?.((next: RouterMatchLike) => {
    if (disposed) return;
    // Skip eager pre-commit unmount when the target navigation can hold the previous screen.
    if (mountedLayers.length > 0 && resolveOutletPolicy(next, options, false).holdMs > 0) {
      return;
    }
    const desired = next.chain.filter((l) => Boolean(l.route.surface));
    let keepCount = 0;
    while (
      keepCount < mountedLayers.length &&
      keepCount < desired.length &&
      !mountedLayers[keepCount]!.errored &&
      mountedLayers[keepCount]!.instanceKey === desired[keepCount]!.instanceKey
    ) {
      keepCount++;
    }
    if (keepCount < mountedLayers.length) {
      const preTargetParent = keepCount > 0 ? mountedLayers[keepCount - 1]!.childOutlet : container;
      if (hasFocusWithin(preTargetParent)) pendingFocusRestore = true;
      unmountLayersFrom(keepCount, true);
    }
  });

  const unsubRouter = router.subscribe((next) => {
    if (disposed) return;
    runWithOwner(null, () => setMatch(next));
    if (getOwner() === null) flush();
  });

  const detachViewWatchers = () => {
    for (const unsub of viewUnsubs.splice(0)) {
      try {
        unsub();
      } catch {
        /* ignore */
      }
    }
  };

  const watchAllActiveViews = () => {
    detachViewWatchers();
    const streams: Array<{
      keys(): readonly string[];
      get(k: string): { waiting?: boolean } | undefined;
      subscribe(fn: () => void): () => void;
    }> = [];
    const loadings: Array<{
      get(): boolean;
      subscribe(fn: () => void): () => void;
    }> = [];
    const loaderKeys: string[] = [];
    for (const layer of mountedLayers) {
      if (layer.loaderKey && router.getLoaderState) loaderKeys.push(layer.loaderKey);
      const views = (
        layer.handle.req as
          | { views?: Record<string, { rows?: any; loading?: any }> }
          | undefined
      )?.views;
      if (!views) continue;
      for (const v of Object.values(views)) {
        if (v?.rows && typeof v.rows.subscribe === "function") streams.push(v.rows);
        if (
          v?.loading &&
          typeof v.loading.get === "function" &&
          typeof v.loading.subscribe === "function"
        ) {
          loadings.push(v.loading);
        }
      }
    }
    let flushScheduled = false;
    const recompute = (scheduleFlush: boolean) => {
      if (disposed) return;
      let waiting = hasActivePendingTransition();
      if (!waiting) {
        for (const lk of loaderKeys) {
          if (router.getLoaderState?.(lk)?.waiting) {
            waiting = true;
            break;
          }
        }
      }
      if (!waiting) {
        for (const ld of loadings) {
          if (ld.get()) {
            waiting = true;
            break;
          }
        }
      }
      if (!waiting) {
        for (const s of streams) {
          for (const k of s.keys()) {
            if (s.get(k)?.waiting) {
              waiting = true;
              break;
            }
          }
          if (waiting) break;
        }
      }
      runWithOwner(null, () => setTransitioning(waiting));
      if (scheduleFlush && !flushScheduled) {
        flushScheduled = true;
        queueMicrotask(() => {
          flushScheduled = false;
          if (!disposed) flush();
        });
      }
    };
    for (const s of streams) viewUnsubs.push(s.subscribe(() => recompute(true)));
    for (const ld of loadings) viewUnsubs.push(ld.subscribe(() => recompute(true)));
    for (const lk of loaderKeys) {
      if (router.subscribeLoader) {
        viewUnsubs.push(router.subscribeLoader(lk, () => recompute(true)));
      }
    }
    recompute(false);
  };

  const disposeStagedLayers = (layers: MountedLayer[]) => {
    for (let i = layers.length - 1; i >= 0; i--) {
      const layer = layers[i]!;
      layer.disposeLoaderSub?.();
      layer.handle.unmount({ parkMs: 0 });
    }
  };

  const unmountLayersFrom = (fromIndex: number, usePark: boolean) => {
    const removed = mountedLayers.splice(fromIndex);
    for (let i = removed.length - 1; i >= 0; i--) {
      const layer = removed[i]!;
      layer.disposeLoaderSub?.();
      layer.handle.unmount(
        layer.errored
          ? { parkMs: 0 }
          : usePark && parkMs > 0
            ? { parkMs, maxParked }
            : undefined,
      );
    }
  };

  const findErrorSurface = (
    chain: readonly RouterLayerLike[],
    layerSpec: RouterLayerLike,
  ): SurfaceLike<any, any> | undefined => {
    const idx = chain.indexOf(layerSpec);
    const start = idx >= 0 ? idx : chain.length - 1;
    for (let k = start; k >= 0; k--) {
      const errSurface = chain[k]?.route.errorSurface;
      if (errSurface) return errSurface;
    }
    return undefined;
  };

  const clearTimerId = (id: unknown | undefined): undefined => {
    if (id !== undefined) clock.clearTimeout(id);
    return undefined;
  };

  const releaseAttemptLease = (attempt: ActiveTransitionAttempt) => {
    const rel = attempt.releasePriorityScope;
    if (!rel) return;
    attempt.releasePriorityScope = undefined;
    attempt.foregroundLeaseReleasedAt = clock.now();
    try {
      rel();
    } catch {
      /* ignore */
    }
  };

  const clearAttemptAllTimers = (attempt: ActiveTransitionAttempt) => {
    attempt.deadlineTimerId = clearTimerId(attempt.deadlineTimerId);
    attempt.tieBreakTimerId = clearTimerId(attempt.tieBreakTimerId);
    attempt.indicatorDelayTimerId = clearTimerId(attempt.indicatorDelayTimerId);
    attempt.indicatorMinTimerId = clearTimerId(attempt.indicatorMinTimerId);
  };

  const clearAttemptUnsubs = (list: Array<() => void>) => {
    for (const u of list.splice(0)) {
      try {
        u();
      } catch {
        /* ignore */
      }
    }
  };

  const unmountAttemptFallback = (attempt: ActiveTransitionAttempt) => {
    const hnd = attempt.loadingFallbackHandle;
    attempt.loadingFallbackHandle = undefined;
    if (hnd) {
      try {
        hnd.unmount();
      } catch {
        /* ignore */
      }
    }
  };

  runDomEffect(
    () => ({ current: match(), retry: retryVersion() }),
    ({ current }) => {
      if (disposed) return;

      let prevAttempt = activeAttempt;
      let carryIndicatorVisible = false;
      let carryIndicatorShownAt: number | undefined;
      let carryFocusRestore = pendingFocusRestore;
      pendingFocusRestore = false;

      const desired = current.chain.filter((l) => Boolean(l.route.surface));

      // Find longest matching prefix of already-mounted healthy layouts (keeps layouts alive!)
      let keepCount = 0;
      while (
        keepCount < mountedLayers.length &&
        keepCount < desired.length &&
        !mountedLayers[keepCount]!.errored &&
        mountedLayers[keepCount]!.instanceKey === desired[keepCount]!.instanceKey
      ) {
        keepCount++;
      }

      // Sync loaderKey for any kept layers whose query/loaderKey changed
      let keptLoaderChanged = false;
      for (let i = 0; i < keepCount; i++) {
        const nextKey = desired[i]!.loaderKey;
        if (nextKey && nextKey !== mountedLayers[i]!.loaderKey) {
          mountedLayers[i]!.syncLoaderKey?.(nextKey);
          mountedLayers[i]!.loaderKey = nextKey;
          keptLoaderChanged = true;
        }
      }

      if (keepCount === mountedLayers.length && keepCount === desired.length) {
        // Navigating back to the already-displayed screen while a previous attempt was holding
        // (never cancel an already-swapped fallback destination on query/filter changes!)
        if (prevAttempt && !prevAttempt.stale && !prevAttempt.settled && !prevAttempt.swappedIntoDom) {
          const { navigationId, policy } = prevAttempt;
          prevAttempt.cancel();
          activeAttempt = undefined;
          setAriaBusy(undefined, false);
          displayedMatch = current;
          displayBridge.setDisplayState(current, current, false);
          runWithOwner(null, () =>
            setRawTransition({
              navigationId,
              from: current.id,
              to: current.id,
              phase: "idle",
              indicatorVisible: false,
              pendingRequired: [],
              pendingDeferred: [],
              holdRemainingMs: 0,
              policySource: policy.source,
            }),
          );
          unmountIndicator();
          watchAllActiveViews();
        } else if (keptLoaderChanged || !displayedMatch || displayedMatch.url !== current.url) {
          displayedMatch = current;
          displayBridge.setDisplayState(current, current, false);
          watchAllActiveViews();
        }
        return;
      }

      const mySwapSeq = ++swapSeq;

      // Supersede any active in-flight attempt synchronously BEFORE starting the new attempt!
      if (prevAttempt && !prevAttempt.stale) {
        carryIndicatorVisible = prevAttempt.indicatorVisible;
        carryIndicatorShownAt = prevAttempt.indicatorShownAt;
        if (!prevAttempt.settled) {
          if (prevAttempt.focusWasInsideReplaced) carryFocusRestore = true;
          prevAttempt.supersessionReason = "superseded";
          prevAttempt.outcome = "superseded";
          prevAttempt.cancel();
        } else {
          // Already committed; cancel any lingering decorative indicator or deferred watchers
          prevAttempt.stale = true;
          clearAttemptAllTimers(prevAttempt);
          clearAttemptUnsubs(prevAttempt.deferredUnsubs);
        }
      }

      // Live layer callbacks share this scope. Release the previous attempt so its
      // cancel callback cannot retain the entire navigation history.
      prevAttempt = undefined;

      const targetParent =
        keepCount > 0 ? mountedLayers[keepCount - 1]!.childOutlet : container;
      const isSsr = Boolean(
        (globalThis as Record<PropertyKey, unknown>)[Symbol.for("uivm.ssr.active")],
      );
      const hasPreviousScreen = mountedLayers.length > keepCount;
      const policy = resolveOutletPolicy(current, options, dev);
      const navId = ++navigationSeq;
      const startedAt = clock.now();
      const deadlineAt = startedAt + policy.holdMs;
      const fromRouteId = displayedMatch?.id;

      const attempt: ActiveTransitionAttempt = {
        navigationId: navId,
        generation: mySwapSeq,
        ...(fromRouteId !== undefined ? { from: fromRouteId } : {}),
        to: current.id,
        targetMatch: current,
        targetParent,
        policy,
        startedAt,
        deadlineAt,
        phase: "holding",
        outcome: "active",
        stale: false,
        settled: false,
        swappedIntoDom: false,
        focusWasInsideReplaced: carryFocusRestore,
        fallbackRevealed: false,
        warmHit: false,
        codePending: false,
        tieBreakScheduled: false,
        indicatorVisible: false,
        indicatorShownEver: false,
        requiredKeys: [],
        deferredKeys: [],
        pendingRequired: new Map(),
        pendingDeferred: new Map(),
        keepCount,
        depUnsubs: [],
        deferredUnsubs: [],
        cancel() {
          if (attempt.stale) return;
          attempt.stale = true;
          attempt.settled = true;
          attempt.endedAt = clock.now();
          if (attempt.outcome === "active") attempt.outcome = "cancelled";
          clearAttemptAllTimers(attempt);
          clearAttemptUnsubs(attempt.depUnsubs);
          clearAttemptUnsubs(attempt.deferredUnsubs);
          unmountAttemptFallback(attempt);
          if (attempt.stagedLayers && !attempt.swappedIntoDom) {
            const staged = attempt.stagedLayers;
            attempt.stagedLayers = undefined;
            disposeStagedLayers(staged);
          }
          releaseAttemptLease(attempt);
          if (attempt.indicatorVisible) {
            attempt.indicatorVisible = false;
            attempt.indicatorHiddenAt = clock.now();
          }
          recordHistory(attempt);
        },
      };

      activeAttempt = attempt;

      const isCurrent = () => !disposed && !attempt.stale && mySwapSeq === swapSeq;

      const hasIndicatorConfigured = () =>
        policy.indicatorDelayMs !== undefined || policy.indicator !== undefined;

      const scheduleIndicator = () => {
        if (isSsr || !hasIndicatorConfigured() || attempt.indicatorVisible) return;
        const delay = policy.indicatorDelayMs ?? 0;
        if (delay <= 0) {
          attempt.indicatorVisible = true;
          attempt.indicatorShownEver = true;
          attempt.indicatorShownAt = clock.now();
          return;
        }
        attempt.indicatorDelayTimerId = clock.setTimeout(() => {
          attempt.indicatorDelayTimerId = undefined;
          if (!isCurrent() || attempt.settled) return;
          attempt.indicatorVisible = true;
          attempt.indicatorShownEver = true;
          attempt.indicatorShownAt = clock.now();
          emitTransitionSnapshot(attempt, true);
        }, delay);
      };

      const finishIndicatorOnCommit = (now: number) => {
        attempt.indicatorDelayTimerId = clearTimerId(attempt.indicatorDelayTimerId);
        if (!attempt.indicatorVisible) return;
        const minMs = policy.minimumIndicatorMs;
        const shownAt = attempt.indicatorShownAt ?? now;
        const rem = minMs > 0 ? Math.max(0, shownAt + minMs - now) : 0;
        if (rem <= 0) {
          attempt.indicatorVisible = false;
          attempt.indicatorHiddenAt = now;
          attempt.indicatorMinTimerId = clearTimerId(attempt.indicatorMinTimerId);
          return;
        }
        // Decorative minimum only: commit & foreground lease release already completed!
        attempt.indicatorMinTimerId = clearTimerId(attempt.indicatorMinTimerId);
        attempt.indicatorMinTimerId = clock.setTimeout(() => {
          attempt.indicatorMinTimerId = undefined;
          if (!isCurrent()) return;
          if (!attempt.indicatorVisible) return;
          attempt.indicatorVisible = false;
          attempt.indicatorHiddenAt = clock.now();
          emitTransitionSnapshot(attempt, true);
        }, rem);
      };

      const swapStagedIntoDom = (isCommitBoundary: boolean) => {
        if (attempt.swappedIntoDom || !attempt.stageRoot || !attempt.stagedLayers) return;
        attempt.swappedIntoDom = true;
        const staged = attempt.stagedLayers;
        const sRoot = attempt.stageRoot;
        attempt.stagedLayers = undefined;
        attempt.stageRoot = undefined;

        if (hasFocusWithin(targetParent)) attempt.focusWasInsideReplaced = true;

        unmountAttemptFallback(attempt);

        const fragment = document.createDocumentFragment();
        while (sRoot.firstChild) fragment.appendChild(sRoot.firstChild);

        unmountLayersFrom(keepCount, true);
        clearTargetChildren(targetParent);
        targetParent.appendChild(fragment);

        mountedLayers.push(...staged);
        displayedMatch = current;
        displayBridge.setDisplayState(current, current, false);
        watchAllActiveViews();

        if (isCommitBoundary) {
          if (attempt.focusWasInsideReplaced) {
            attempt.focusWasInsideReplaced = false;
            focusCommittedBoundary(targetParent);
          }
          if (router.cache.restoreScroll && typeof window !== "undefined") {
            const saved = router.savedScrollY();
            if (saved !== undefined) {
              window.scrollTo({ top: saved, behavior: "instant" as ScrollBehavior });
            }
          }
        }
      };

      const completeAttempt = (flushNow: boolean, isError = false) => {
        if (!isCurrent() || attempt.settled) return;
        const now = clock.now();
        attempt.deadlineTimerId = clearTimerId(attempt.deadlineTimerId);
        attempt.tieBreakTimerId = clearTimerId(attempt.tieBreakTimerId);
        clearAttemptUnsubs(attempt.depUnsubs);

        const wasSwapped = attempt.swappedIntoDom;

        if (!wasSwapped && attempt.stageRoot && attempt.stagedLayers) {
          swapStagedIntoDom(true);
        } else if (wasSwapped) {
          // Shell was revealed during fallback; restore focus & scroll once on commit if needed
          if (attempt.focusWasInsideReplaced) {
            attempt.focusWasInsideReplaced = false;
            focusCommittedBoundary(targetParent);
          }
          if (router.cache.restoreScroll && typeof window !== "undefined") {
            const saved = router.savedScrollY();
            if (saved !== undefined) {
              window.scrollTo({ top: saved, behavior: "instant" as ScrollBehavior });
            }
          }
        }

        attempt.settled = true;
        attempt.phase = isError ? "idle" : "committed";
        attempt.outcome = isError ? "error" : "committed";
        attempt.committedAt = now;
        attempt.endedAt = now;

        setAriaBusy(targetParent, false);
        // Release foreground priority lease IMMEDIATELY on required readiness or error!
        releaseAttemptLease(attempt);

        if (isError) {
          attempt.indicatorDelayTimerId = clearTimerId(attempt.indicatorDelayTimerId);
          attempt.indicatorMinTimerId = clearTimerId(attempt.indicatorMinTimerId);
          if (attempt.indicatorVisible) {
            attempt.indicatorVisible = false;
            attempt.indicatorHiddenAt = now;
          }
        } else {
          finishIndicatorOnCommit(now);
        }

        emitTransitionSnapshot(attempt, flushNow);
        watchAllActiveViews();
      };

      const recheckPendingRequired = (): boolean => {
        for (const [key, watcher] of [...attempt.pendingRequired]) {
          if (!watcher.isPending()) {
            attempt.pendingRequired.delete(key);
          }
        }
        return attempt.pendingRequired.size === 0;
      };

      const revealFallbackNow = (flushNow: boolean) => {
        if (!isCurrent() || attempt.settled || attempt.phase === "fallback") return;
        attempt.deadlineTimerId = clearTimerId(attempt.deadlineTimerId);
        attempt.tieBreakTimerId = clearTimerId(attempt.tieBreakTimerId);
        attempt.phase = "fallback";
        attempt.fallbackRevealed = true;
        attempt.shellRevealedAt = clock.now();

        if (!attempt.codePending && attempt.stageRoot && attempt.stagedLayers) {
          // Code is already staged: swap destination shell (with its own skeletons) directly!
          swapStagedIntoDom(false);
        } else {
          // Code is still pending: capture focus, unmount old tail & render eager route/outlet fallback!
          if (hasFocusWithin(targetParent)) attempt.focusWasInsideReplaced = true;
          unmountLayersFrom(keepCount, true);
          clearTargetChildren(targetParent);
          displayedMatch = current;
          displayBridge.setDisplayState(current, current, false);
          if (policy.fallback) {
            attempt.loadingFallbackHandle = runWithOwner(owner, () =>
              mount(targetParent, () => domChildToNode(policy.fallback!())),
            );
          }
        }

        // Keep aria-busy="true", foreground priority lease ACTIVE, and indicator running!
        if (!isSsr) setAriaBusy(targetParent, true);
        emitTransitionSnapshot(attempt, flushNow);
        watchAllActiveViews();
      };

      const onDeadlineTick = () => {
        if (!isCurrent() || attempt.settled) return;
        // 1. Recheck readiness synchronously BEFORE showing fallback!
        if (!attempt.codePending && recheckPendingRequired()) {
          completeAttempt(true);
          return;
        }
        // 2. Yield once at 0ms within the exact deadline timestamp so any readiness
        //    callback queued at the same tick wins in both callback orders!
        if (!attempt.tieBreakScheduled) {
          attempt.tieBreakScheduled = true;
          attempt.tieBreakTimerId = clock.setTimeout(() => {
            attempt.tieBreakTimerId = undefined;
            if (!isCurrent() || attempt.settled) return;
            if (!attempt.codePending && recheckPendingRequired()) {
              completeAttempt(true);
              return;
            }
            revealFallbackNow(true);
          }, 0);
          return;
        }
        revealFallbackNow(true);
      };

      type ResolvedLayerOutcome =
        | { readonly ok: true; readonly surface: SurfaceLike<any, any> }
        | { readonly ok: false; readonly error: unknown };

      const stageResolvedTail = (outcomes: readonly ResolvedLayerOutcome[]) => {
        const stageRoot = document.createElement("div");
        const newlyMounted: MountedLayer[] = [];
        let hasError = false;
        let pendingLoaderSub: (() => void) | undefined;

        let currentStageParent: Element = stageRoot;
        try {
          for (let i = keepCount; i < desired.length; i++) {
            pendingLoaderSub = undefined;
            const layerSpec = desired[i]!;
            const outcome = outcomes[i - keepCount]!;
            const childOutlet = document.createElement("div");
            childOutlet.className = "uivm-route-outlet";

            const effectiveErrorSurface = findErrorSurface(current.chain, layerSpec);

            if (!outcome.ok) {
              hasError = true;
              const err = outcome.error;
              attempt.errorMessage = err instanceof Error ? err.message : String(err);
              if (!effectiveErrorSurface && !options.errorFallback) {
                break;
              }
              let activeErrorResolved:
                | { readonly req: any; dispose(opts?: SurfaceDisposeOptionsLike): void }
                | undefined;
              const disposeErrorResolved = () => {
                const r = activeErrorResolved;
                activeErrorResolved = undefined;
                if (r) r.dispose({ parkMs: 0 });
              };
              const wrappedReset = () => {
                if (disposed) return;
                runWithOwner(null, () => setRetryVersion((v) => v + 1));
                if (getOwner() === null) flush();
              };

              const errorHandle = runWithOwner(owner, () =>
                mount(currentStageParent, () => {
                  if (effectiveErrorSurface) {
                    const errResolved = effectiveErrorSurface.resolve(
                      router.client,
                      options.services !== undefined ? { services: options.services } : undefined,
                    );
                    activeErrorResolved = errResolved;
                    if (getOwner()) {
                      onCleanup(() => {
                        if (activeErrorResolved === errResolved) {
                          activeErrorResolved = undefined;
                          errResolved.dispose({ parkMs: 0 });
                        }
                      });
                    }
                    return effectiveErrorSurface.render(errResolved.req, {
                      error: err,
                      reset: wrappedReset,
                      params: layerSpec.params,
                      query: layerSpec.query,
                      routeId: layerSpec.id,
                    });
                  }
                  return options.errorFallback!({
                    error: err,
                    reset: wrappedReset,
                    routeId: layerSpec.id,
                    params: layerSpec.params,
                  });
                }),
              );

              let unmounted = false;
              newlyMounted.push({
                instanceKey: layerSpec.instanceKey,
                routeId: layerSpec.id,
                ...(layerSpec.route.transition ? { routeTransition: layerSpec.route.transition } : {}),
                container: currentStageParent,
                childOutlet,
                errored: true,
                handle: {
                  container: errorHandle.container,
                  get root() {
                    return errorHandle.root;
                  },
                  req: undefined,
                  stats: () => errorHandle.stats(),
                  unmount() {
                    if (unmounted) return;
                    unmounted = true;
                    try {
                      errorHandle.unmount();
                    } finally {
                      disposeErrorResolved();
                    }
                  },
                },
              });
              break;
            }

            const resolvedSurface = outcome.surface;

            // Reactive loaderData signal for parallel route `loader()` results
            let currentLoaderKey = layerSpec.loaderKey;
            let loaderSub: (() => void) | undefined;
            let loaderData: Accessor<any> | undefined;
            let disposeLoaderSub: (() => void) | undefined;
            let syncLoaderKey: ((nextKey: string) => void) | undefined;
            if (currentLoaderKey && router.getLoaderState && router.subscribeLoader) {
              const [lState, setLState] = createSignal(router.getLoaderState(currentLoaderKey), {
                equals: false,
              });
              loaderData = lState;
              const bindLoader = (key: string) => {
                loaderSub?.();
                loaderSub = router.subscribeLoader!(key, () => {
                  if (disposed) return;
                  runWithOwner(null, () => setLState(router.getLoaderState!(key)));
                  queueMicrotask(() => {
                    if (!disposed) flush();
                  });
                });
              };
              bindLoader(currentLoaderKey);
              disposeLoaderSub = () => {
                loaderSub?.();
                loaderSub = undefined;
              };
              pendingLoaderSub = disposeLoaderSub;
              syncLoaderKey = (nextKey: string) => {
                if (nextKey === currentLoaderKey) return;
                currentLoaderKey = nextKey;
                mountedLayer.loaderKey = nextKey;
                bindLoader(nextKey);
                if (!disposed) {
                  runWithOwner(null, () => setLState(router.getLoaderState!(nextKey)));
                  queueMicrotask(() => {
                    if (!disposed) flush();
                  });
                }
              };
            }

            const surfaceProps = {
              child: childOutlet,
              params: layerSpec.params,
              query: layerSpec.query,
              routeId: layerSpec.id,
              ...(loaderData ? { loaderData } : {}),
            };
            const hasErrorBoundary = Boolean(effectiveErrorSurface || options.errorFallback);

            const mountedLayer: MountedLayer = {
              instanceKey: layerSpec.instanceKey,
              routeId: layerSpec.id,
              ...(layerSpec.route.transition ? { routeTransition: layerSpec.route.transition } : {}),
              ...(currentLoaderKey ? { loaderKey: currentLoaderKey } : {}),
              container: currentStageParent,
              childOutlet,
              handle: undefined as unknown as SurfaceMountHandle<any>,
              ...(disposeLoaderSub ? { disposeLoaderSub } : {}),
              ...(syncLoaderKey ? { syncLoaderKey } : {}),
              errored: false,
            };

            const mergedLayerParams =
              current.params && Object.keys(current.params).length > 0
                ? current.params
                : layerSpec.params;
            const surfaceResolveOpts = {
              ...(options.services !== undefined ? { services: options.services } : {}),
              ...(mergedLayerParams && Object.keys(mergedLayerParams).length > 0
                ? { params: mergedLayerParams }
                : {}),
            };
            const isStagedLayerVisible = () => attempt.swappedIntoDom;

            if (!hasErrorBoundary) {
              mountedLayer.handle = runWithOwner(owner, () =>
                withHotkeysGate(isStagedLayerVisible, () =>
                  mountSurface(currentStageParent, resolvedSurface, router.client, {
                    props: surfaceProps,
                    ...surfaceResolveOpts,
                  }),
                ),
              );
            } else {
              let activeResolved:
                | { readonly req: any; dispose(opts?: SurfaceDisposeOptionsLike): void }
                | undefined;
              let activeErrorResolved:
                | { readonly req: any; dispose(opts?: SurfaceDisposeOptionsLike): void }
                | undefined;
              let layerUnmounting = false;

              const disposeActiveResolved = (opts?: SurfaceDisposeOptionsLike) => {
                const r = activeResolved;
                activeResolved = undefined;
                if (r) r.dispose(opts);
              };
              const disposeErrorResolved = () => {
                const r = activeErrorResolved;
                activeErrorResolved = undefined;
                if (r) r.dispose({ parkMs: 0 });
              };

              const boundaryHandle = runWithOwner(owner, () =>
                mount(currentStageParent, () =>
                  h.div(
                    [h.Class("uivm-route-boundary"), h.Style({ display: "contents" })],
                    [
                      h.catchError(
                        () => {
                          mountedLayer.errored = false;
                          disposeErrorResolved();
                          const resolved = resolvedSurface.resolve(
                            router.client,
                            Object.keys(surfaceResolveOpts).length > 0
                              ? surfaceResolveOpts
                              : undefined,
                          );
                          activeResolved = resolved;
                          if (getOwner()) {
                            onCleanup(() => {
                              if (!layerUnmounting && activeResolved === resolved) {
                                activeResolved = undefined;
                                resolved.dispose({ parkMs: 0 });
                              }
                            });
                          }
                          try {
                            const node = withHotkeysGate(isStagedLayerVisible, () =>
                              resolvedSurface.render(resolved.req, surfaceProps),
                            );
                            if (!disposed) {
                              queueMicrotask(() => {
                                if (!disposed && !hasActivePendingTransition()) watchAllActiveViews();
                              });
                            }
                            return node;
                          } catch (err) {
                            if (activeResolved === resolved) {
                              activeResolved = undefined;
                              resolved.dispose({ parkMs: 0 });
                            }
                            throw err;
                          }
                        },
                        ({ error, reset }) => {
                          mountedLayer.errored = true;
                          disposeActiveResolved({ parkMs: 0 });
                          const wrappedReset = () => {
                            mountedLayer.errored = false;
                            disposeErrorResolved();
                            reset();
                          };
                          if (effectiveErrorSurface) {
                            const errResolved = effectiveErrorSurface.resolve(
                              router.client,
                              options.services !== undefined
                                ? { services: options.services }
                                : undefined,
                            );
                            activeErrorResolved = errResolved;
                            if (getOwner()) {
                              onCleanup(() => {
                                if (activeErrorResolved === errResolved) {
                                  activeErrorResolved = undefined;
                                  errResolved.dispose({ parkMs: 0 });
                                }
                              });
                            }
                            return effectiveErrorSurface.render(errResolved.req, {
                              error,
                              reset: wrappedReset,
                              params: layerSpec.params,
                              query: layerSpec.query,
                              routeId: layerSpec.id,
                            });
                          }
                          return options.errorFallback!({
                            error,
                            reset: wrappedReset,
                            routeId: layerSpec.id,
                            params: layerSpec.params,
                          });
                        },
                      ),
                    ],
                  ),
                ),
              );

              let unmounted = false;
              mountedLayer.handle = {
                container: boundaryHandle.container,
                get root() {
                  return boundaryHandle.root;
                },
                get req() {
                  return activeResolved?.req;
                },
                stats: () => boundaryHandle.stats(),
                unmount(disposeOptions?: SurfaceDisposeOptionsLike) {
                  if (unmounted) return;
                  unmounted = true;
                  layerUnmounting = true;
                  try {
                    boundaryHandle.unmount();
                  } finally {
                    disposeErrorResolved();
                    disposeActiveResolved(mountedLayer.errored ? { parkMs: 0 } : disposeOptions);
                  }
                },
              };
            }

            if (mountedLayer.errored) hasError = true;
            newlyMounted.push(mountedLayer);
            pendingLoaderSub = undefined;
            currentStageParent = childOutlet;
          }

          return { stageRoot, newlyMounted, hasError };
        } catch (err) {
          pendingLoaderSub?.();
          disposeStagedLayers(newlyMounted);
          throw err;
        }
      };

      const failAttempt = (err: unknown, flushNow: boolean) => {
        attempt.phase = "idle";
        attempt.outcome = "error";
        attempt.errorMessage = err instanceof Error ? err.message : String(err);
        attempt.cancel();
        setAriaBusy(targetParent, false);
        if (displayedMatch) displayBridge.setDisplayState(displayedMatch, displayedMatch, false);
        emitTransitionSnapshot(attempt, flushNow);
        watchAllActiveViews();
      };

      const classifyLayerDeps = (newlyMounted: readonly MountedLayer[]) => {
        const overrideWait = current.transitionOverride?.waitFor
          ? new Set(normalizeWaitTargets(current.transitionOverride.waitFor))
          : undefined;
        const fallbackWait = policy.waitFor ? new Set(policy.waitFor) : undefined;

        for (const layer of newlyMounted) {
          if (layer.errored) continue;
          const layerWait = overrideWait
            ? overrideWait
            : layer.routeTransition?.waitFor !== undefined
              ? new Set(normalizeWaitTargets(layer.routeTransition.waitFor))
              : fallbackWait;

          const views = (
            layer.handle.req as
              | {
                  views?: Record<
                    string,
                    {
                      name?: string;
                      view?: { name?: string };
                      loading?: {
                        get?: () => boolean;
                        subscribe?: (fn: () => void) => () => void;
                      };
                    }
                  >;
                }
              | undefined
          )?.views;

          if (views) {
            for (const [alias, v] of Object.entries(views)) {
              if (!v?.loading || typeof v.loading.get !== "function") continue;
              const ld = v.loading as { get(): boolean; subscribe?: (fn: () => void) => () => void };
              if (ld.get() !== true) continue;
              const viewName = v.view?.name ?? v.name;
              const depKey = viewName ?? alias;
              const isRequired =
                layerWait === undefined ||
                layerWait.has(alias) ||
                (viewName !== undefined && layerWait.has(viewName));

              const watcherId = `${layer.instanceKey}\u0000${alias}`;
              const watcher: PendingDepWatcher = {
                key: depKey,
                isPending: () => ld.get() === true,
                subscribe: (cb) => (typeof ld.subscribe === "function" ? ld.subscribe(cb) : () => {}),
              };
              if (isRequired) {
                attempt.pendingRequired.set(watcherId, watcher);
                if (!attempt.requiredKeys.includes(depKey)) attempt.requiredKeys.push(depKey);
              } else {
                attempt.pendingDeferred.set(watcherId, watcher);
                if (!attempt.deferredKeys.includes(depKey)) attempt.deferredKeys.push(depKey);
              }
            }
          }

          if (layer.loaderKey && router.getLoaderState?.(layer.loaderKey)?.waiting === true) {
            const lk = layer.loaderKey;
            const depKey = `loader:${layer.routeId}`;
            const watcherId = `${layer.instanceKey}\u0000loader:${lk}`;
            const isRequired =
              layerWait === undefined ||
              layerWait.has(layer.routeId) ||
              layerWait.has(lk) ||
              layerWait.has(depKey) ||
              layerWait.has("loader");
            const watcher: PendingDepWatcher = {
              key: depKey,
              isPending: () => router.getLoaderState?.(lk)?.waiting === true,
              subscribe: (cb) => (router.subscribeLoader ? router.subscribeLoader(lk, cb) : () => {}),
            };
            if (isRequired) {
              attempt.pendingRequired.set(watcherId, watcher);
              if (!attempt.requiredKeys.includes(depKey)) attempt.requiredKeys.push(depKey);
            } else {
              attempt.pendingDeferred.set(watcherId, watcher);
              if (!attempt.deferredKeys.includes(depKey)) attempt.deferredKeys.push(depKey);
            }
          }
        }
      };

      const attachDepWatchers = () => {
        clearAttemptUnsubs(attempt.depUnsubs);
        clearAttemptUnsubs(attempt.deferredUnsubs);

        const onRequiredChange = () => {
          if (!isCurrent() || attempt.settled) return;
          const prevSize = attempt.pendingRequired.size;
          const allReady = recheckPendingRequired();
          if (allReady && !attempt.codePending) {
            completeAttempt(true);
          } else if (attempt.pendingRequired.size !== prevSize) {
            emitTransitionSnapshot(attempt, true);
          }
        };

        for (const watcher of attempt.pendingRequired.values()) {
          attempt.depUnsubs.push(watcher.subscribe(onRequiredChange));
        }

        // Deferred watchers update `pendingDeferred` passively without blocking or reopening commit/indicator!
        const onDeferredChange = () => {
          if (!isCurrent()) return;
          let changed = false;
          for (const [k, w] of [...attempt.pendingDeferred]) {
            if (!w.isPending()) {
              attempt.pendingDeferred.delete(k);
              changed = true;
            }
          }
          if (changed) {
            emitTransitionSnapshot(attempt, true);
          }
        };

        for (const watcher of attempt.pendingDeferred.values()) {
          attempt.deferredUnsubs.push(watcher.subscribe(onDeferredChange));
        }
      };

      // Check whether all entering tail surfaces are already available synchronously
      const syncOutcomes: Array<ResolvedLayerOutcome | undefined> = [];
      let hasAsyncLazy = false;
      for (let i = keepCount; i < desired.length; i++) {
        const rawSurface = desired[i]!.route.surface!;
        if (typeof rawSurface === "function" && !isSurfaceLike(rawSurface)) {
          const cached = getCachedLazySurface(rawSurface);
          if (cached) {
            syncOutcomes.push({ ok: true, surface: cached });
          } else {
            syncOutcomes.push(undefined);
            hasAsyncLazy = true;
          }
        } else {
          syncOutcomes.push({ ok: true, surface: rawSurface as SurfaceLike<any, any> });
        }
      }

      if (!hasAsyncLazy) {
        let staged: ReturnType<typeof stageResolvedTail>;
        try {
          staged = stageResolvedTail(syncOutcomes as ResolvedLayerOutcome[]);
        } catch (err) {
          failAttempt(err, false);
          return;
        }
        const { stageRoot, newlyMounted, hasError } = staged;
        attempt.stageRoot = stageRoot;
        attempt.stagedLayers = newlyMounted;
        classifyLayerDeps(newlyMounted);

        // Warm hit at 0ms, explicit waitFor: [], SSR, or immediate error -> synchronous commit!
        if (hasError || attempt.pendingRequired.size === 0 || isSsr) {
          attempt.warmHit = !hasError && attempt.pendingRequired.size === 0;
          if (!isSsr && attempt.pendingDeferred.size > 0) {
            attachDepWatchers();
          }
          completeAttempt(false, hasError);
          return;
        }

        // Pending required views/loaders exist (non-SSR)
        attempt.releasePriorityScope = acquireClientPriorityScope(router.client);
        if (carryIndicatorVisible && hasIndicatorConfigured()) {
          attempt.indicatorVisible = true;
          attempt.indicatorShownEver = true;
          attempt.indicatorShownAt = carryIndicatorShownAt ?? startedAt;
        }

        const canHold = hasPreviousScreen && policy.holdMs > 0;
        setAriaBusy(targetParent, true);

        if (!canHold) {
          // First visit or holdMs === 0: reveal destination shell immediately with its own skeletons!
          attempt.phase = "fallback";
          attempt.fallbackRevealed = true;
          attempt.shellRevealedAt = startedAt;
          swapStagedIntoDom(false);
          scheduleIndicator();
          attachDepWatchers();
          emitTransitionSnapshot(attempt, false);
          runWithOwner(null, () => setTransitioning(true));
          if (recheckPendingRequired()) {
            completeAttempt(false);
          }
          return;
        }

        // Hold previous screen for up to `policy.holdMs`
        attempt.phase = "holding";
        attempt.holdReason = "data-pending";
        if (displayedMatch) {
          displayBridge.setDisplayState(displayedMatch, current, true);
        }
        scheduleIndicator();
        attachDepWatchers();

        if (recheckPendingRequired()) {
          attempt.warmHit = true;
          completeAttempt(false);
          return;
        }

        attempt.deadlineTimerId = clock.setTimeout(() => {
          attempt.deadlineTimerId = undefined;
          onDeadlineTick();
        }, policy.holdMs);

        emitTransitionSnapshot(attempt, false);
        runWithOwner(null, () => setTransitioning(true));
        return;
      }

      // ---------------------------------------------------------------------
      // Async lazy surface resolution path (shares ONE monotonic hold budget!)
      // ---------------------------------------------------------------------
      attempt.codePending = true;
      attempt.holdReason = "code-pending";
      if (!isSsr) {
        attempt.releasePriorityScope = acquireClientPriorityScope(router.client);
        if (carryIndicatorVisible && hasIndicatorConfigured()) {
          attempt.indicatorVisible = true;
          attempt.indicatorShownEver = true;
          attempt.indicatorShownAt = carryIndicatorShownAt ?? startedAt;
        }
        setAriaBusy(targetParent, true);
      }

      const canHoldLazy = !isSsr && hasPreviousScreen && policy.holdMs > 0;
      if (canHoldLazy) {
        attempt.phase = "holding";
        if (displayedMatch) {
          displayBridge.setDisplayState(displayedMatch, current, true);
        }
        scheduleIndicator();
        attempt.deadlineTimerId = clock.setTimeout(() => {
          attempt.deadlineTimerId = undefined;
          onDeadlineTick();
        }, policy.holdMs);
        emitTransitionSnapshot(attempt, false);
      } else {
        if (!isSsr) scheduleIndicator();
        revealFallbackNow(false);
      }
      runWithOwner(null, () => setTransitioning(true));

      const layerPromises: Array<Promise<ResolvedLayerOutcome>> = [];
      for (let i = keepCount; i < desired.length; i++) {
        const existing = syncOutcomes[i - keepCount];
        if (existing) {
          layerPromises.push(Promise.resolve(existing));
        } else {
          const lazyFn = desired[i]!.route.surface as LazySurfaceLike<any, any>;
          layerPromises.push(
            resolveLazySurface(lazyFn).then(
              (surface): ResolvedLayerOutcome => ({ ok: true, surface }),
              (error): ResolvedLayerOutcome => ({ ok: false, error }),
            ),
          );
        }
      }

      void Promise.all(layerPromises).then((outcomes) => {
        if (!isCurrent() || attempt.settled) return;
        attempt.codePending = false;

        let staged: ReturnType<typeof stageResolvedTail>;
        try {
          staged = stageResolvedTail(outcomes);
        } catch (err) {
          failAttempt(err, true);
          return;
        }
        const { stageRoot, newlyMounted, hasError } = staged;
        attempt.stageRoot = stageRoot;
        attempt.stagedLayers = newlyMounted;
        classifyLayerDeps(newlyMounted);

        if (hasError || attempt.pendingRequired.size === 0 || isSsr) {
          if (!isSsr && attempt.pendingDeferred.size > 0) attachDepWatchers();
          completeAttempt(true, hasError);
          return;
        }

        // Data is still pending after lazy code resolved!
        attachDepWatchers();
        if (recheckPendingRequired()) {
          completeAttempt(true);
          return;
        }

        const remainingMs = Math.max(0, attempt.deadlineAt - clock.now());
        if (attempt.phase === "holding" && remainingMs > 0) {
          // Stay inside the SAME hold budget (NO second hold, existing deadlineTimer still active!)
          attempt.holdReason = "data-pending";
          emitTransitionSnapshot(attempt, true);
          return;
        }

        // Deadline already expired (or already showing eager code fallback) ->
        // reveal destination shell with its own skeletons IMMEDIATELY with NO second hold!
        if (attempt.phase === "fallback") {
          swapStagedIntoDom(false);
          emitTransitionSnapshot(attempt, true);
        } else {
          revealFallbackNow(true);
        }
      });
    },
  );

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    swapSeq++;
    displayBridge.setOutletActive(false);
    if (activeAttempt && !activeAttempt.stale) {
      activeAttempt.cancel();
    }
    activeAttempt = undefined;
    if (!displayBridge.isOutletActive()) {
      const cur = untrack(() => router.current());
      displayBridge.setDisplayState(cur, cur, false);
    }
    setAriaBusy(undefined, false);
    unmountIndicator();
    unsubBeforeCommit?.();
    unsubRouter();
    detachViewWatchers();
    unmountLayersFrom(0, false);
  };
  if (owner) onCleanup(dispose);

  return { isTransitioning, transition, getTransitionHistory, match, dispose };
}

export interface DeclarativeRouterOutletOptions extends RouterOutletOptions {
  /** Optional attributes applied to the outlet wrapper element (defaults to `h.Class("route-outlet")`). */
  readonly attrs?: AttrsInput;
}

export interface DeclarativeRouterOutletHandle extends RouterOutletHandle {
  /** The host DOM element to place directly in an `h.*` tree. */
  readonly el: HTMLElement;
}

/**
 * Declarative companion to `mountRouterOutlet`: builds the outlet container,
 * mounts the nested router outlet into it, auto-disposes on owner cleanup,
 * and returns `{ el, isTransitioning, transition, getTransitionHistory, match, dispose }`.
 */
export function routerOutlet(
  router: RouterLike,
  options: DeclarativeRouterOutletOptions = {},
): DeclarativeRouterOutletHandle {
  const el = h.div(options.attrs ?? [h.Class("route-outlet")]);
  const handle = mountRouterOutlet(el, router, options);
  return {
    el,
    isTransitioning: handle.isTransitioning,
    transition: handle.transition,
    getTransitionHistory: handle.getTransitionHistory,
    match: handle.match,
    dispose: handle.dispose,
  };
}

export interface RouterLinkOptions {
  /** Prefetch strategy: `"intent"` prefetches on mouseenter & focusin (default); `"none"` disables. */
  readonly prefetch?: "intent" | "none";
  /** History update mode (defaults to `"push"`). */
  readonly history?: "push" | "replace";
  /** Scroll behavior on navigation (`false` keeps current scroll position; ideal for filter/tab links). */
  readonly scroll?: boolean;
  /** Optional CSS class automatically toggled when this link's route is active. */
  readonly activeClass?: string;
  /** Optional list of route IDs that also count as active for this link (e.g. `["issues", "issueDetail"]`). */
  readonly activeIds?: readonly string[];
}

type RouteRegEntry = {
  readonly params: Record<string, string>;
  readonly query: Record<string, unknown>;
};

type LinkParamsArgs<Entry extends RouteRegEntry> = keyof Entry["params"] extends never
  ? [
      params?: MaybeAccessor<Entry["params"] | undefined>,
      query?: MaybeAccessor<Partial<Entry["query"]> | undefined>,
      options?: RouterLinkOptions,
    ]
  : [
      params: MaybeAccessor<Entry["params"]>,
      query?: MaybeAccessor<Partial<Entry["query"]> | undefined>,
      options?: RouterLinkOptions,
    ];

/**
 * Returns type-safe `@doeixd/uivm/dom` attribute descriptors for an `<a href>` link:
 * - Compile-time route ID, required path params, and typed query inference from `defineRouter`
 * - Accepts static objects or reactive accessors (`() => params` / `() => query`)
 * - Real `href` for native right-click, Ctrl/Cmd+click new tab, and accessibility
 * - `aria-current="page"` for the displayed destination & `data-uivm-pending="true"` while held
 * - SPA click interception for instant navigation
 * - Automatic intent prefetching (`mouseenter` / `focusin`) of the target route's cuts!
 */
export function routerLink<
  R extends RouterLike & { readonly __routes?: Record<string, RouteRegEntry> },
  Id extends keyof NonNullable<R["__routes"]> & string,
>(
  router: R,
  id: Id,
  ...args: LinkParamsArgs<NonNullable<R["__routes"]>[Id]>
): readonly AttrDescriptor[];
export function routerLink(
  router: RouterLike,
  hrefOrId: string,
  params?: MaybeAccessor<Record<string, string> | undefined>,
  query?: MaybeAccessor<Record<string, unknown> | undefined>,
  options?: RouterLinkOptions,
): readonly AttrDescriptor[];
export function routerLink(
  router: RouterLike,
  hrefOrId: string,
  params?: MaybeAccessor<Record<string, string> | undefined>,
  query?: MaybeAccessor<Record<string, unknown> | undefined>,
  options: RouterLinkOptions = {},
): readonly AttrDescriptor[] {
  const isRawUrl = hrefOrId.startsWith("/");
  const hasReactiveParams = typeof params === "function";
  const hasReactiveQuery = typeof query === "function";
  const isReactiveHref = !isRawUrl && (hasReactiveParams || hasReactiveQuery);
  const resolveParams = () =>
    hasReactiveParams ? (params as () => Record<string, string> | undefined)() : params;
  const resolveQuery = () =>
    hasReactiveQuery ? (query as () => Record<string, unknown> | undefined)() : query;
  const computeHref = () =>
    isRawUrl ? hrefOrId : router.href(hrefOrId, resolveParams(), resolveQuery());
  const prefetchMode = options.prefetch ?? "intent";
  const activeIds = options.activeIds;
  const bridge = getRouterDisplayBridge(router);

  const triggerPrefetch = () => {
    if (prefetchMode !== "intent") return;
    router.prefetchUrl(untrack(computeHref));
  };

  const unsub = bridge.retainRouteSub();

  const isDisplayedActive = () => {
    bridge.routeVer();
    const currentParams = resolveParams();
    if (bridge.isOutletActive()) {
      return matchHasLink(bridge.displayed(), isRawUrl, hrefOrId, currentParams, activeIds);
    }
    if (isRawUrl) return matchRawUrl(router.current(), hrefOrId);
    if (typeof router.isActive !== "function") return false;
    return activeIds && activeIds.length > 0
      ? activeIds.some((id) => router.isActive(id, currentParams))
      : router.isActive(hrefOrId, currentParams);
  };

  const isRequestedPending = () => {
    bridge.routeVer();
    if (!bridge.isOutletActive() || !bridge.holding()) return false;
    const currentParams = resolveParams();
    const disp = bridge.displayed();
    const req = bridge.requested();
    if (disp.url === req.url && disp.id === req.id) return false;
    const matchesDisplayed = matchHasLink(disp, isRawUrl, hrefOrId, currentParams, activeIds);
    if (matchesDisplayed) return false;
    return matchHasLink(req, isRawUrl, hrefOrId, currentParams, activeIds);
  };

  const attrs: AttrDescriptor[] = [
    h.Href(isReactiveHref ? computeHref : computeHref()),
    h.Attr("aria-current", () => (isDisplayedActive() ? "page" : undefined)),
    h.Attr("data-uivm-pending", () => (isRequestedPending() ? "true" : undefined)),
    h.OnClick((e) => {
      const me = e as MouseEvent;
      if (
        me.defaultPrevented ||
        me.button !== 0 ||
        me.metaKey ||
        me.ctrlKey ||
        me.shiftKey ||
        me.altKey
      ) {
        return;
      }
      me.preventDefault();
      if (me.detail > 0) {
        const anchorEl = me.currentTarget as HTMLElement | null;
        if (anchorEl && typeof anchorEl.blur === "function") anchorEl.blur();
      }
      router.navigateUrl(untrack(computeHref), {
        ...(options.history ? { history: options.history } : {}),
        ...(options.scroll !== undefined ? { scroll: options.scroll } : {}),
      });
    }),
  ];

  if (getOwner()) onCleanup(unsub);
  else attrs.push(h.Ref(() => unsub));

  if (prefetchMode === "intent") {
    attrs.push(h.OnMouseEnter(triggerPrefetch), h.OnFocus(triggerPrefetch));
  }

  if (options.activeClass) {
    const activeCls = options.activeClass;
    attrs.push(h.Class(() => ({ [activeCls]: isDisplayedActive() })));
  }

  return attrs;
}

export interface BlockNavigationOptions {
  /**
   * Optional confirmation prompt invoked when `shouldBlock()` is true during SPA navigation.
   * Return `true` (or resolve to `true`) to ALLOW leaving (e.g. `window.confirm("Discard changes?")`),
   * or `false` to BLOCK navigation and remain on the current route.
   */
  readonly confirm?: (ctx: any) => boolean | Promise<boolean>;
}

/**
 * Registers an unsaved-changes navigation blocker on `router` and automatically
 * unregisters it via `onCleanup` when called inside a SolidJS owner (such as a `Surface`).
 */
export function blockNavigation(
  router: RouterLike & {
    block?(guard: (ctx: any) => boolean | Promise<boolean>): () => void;
  },
  shouldBlock: () => boolean,
  options?: BlockNavigationOptions,
): () => void {
  if (typeof router.block !== "function") return () => {};
  const unsub = router.block((ctx) => {
    if (!shouldBlock()) return false;
    if ((ctx as { beforeUnload?: boolean } | undefined)?.beforeUnload) return true;
    if (!options?.confirm) return true;
    const confirmed = options.confirm(ctx);
    if (
      (typeof confirmed === "object" || typeof confirmed === "function") &&
      confirmed !== null &&
      typeof (confirmed as PromiseLike<boolean>).then === "function"
    ) {
      return Promise.resolve(confirmed).then((allow) => !allow);
    }
    return !confirmed;
  });
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    unsub();
  };
  if (getOwner()) onCleanup(dispose);
  return dispose;
}
