/**
 * TLA-ts formal model of `mountRouterOutlet` with lazy code-split surfaces and
 * `transitionHoldMs` (`packages/dom/src/router.ts`, lines 380-950).
 *
 * Models:
 * - Current matched route (`route`: "A" eager | "B" lazy | "C" lazy)
 * - Currently mounted DOM screen (`mounted`: "A" | "B" | "C" | "loading" | "error" | "empty")
 * - `isTransitioning` indicator
 * - Pending lazy resolution (`pendingSeq`, `pendingRoute`, `holdActive`)
 *
 * Invariants:
 * 1. `noStuckTransitioning`: Whenever no lazy load is pending (`pendingSeq === 0`),
 *    `isTransitioning` MUST be `false`!
 * 2. `settledMatchesRoute`: Whenever no lazy load is pending (`pendingSeq === 0`),
 *    `mounted` MUST match `route` (or `"error"` if that route's lazy import rejected)!
 */

type Route = "A" | "B" | "C";
type Screen = "A" | "B" | "C" | "loading" | "error" | "empty";

let route: Route = "A";
let mounted: Screen = "A";
let isTransitioning = false;
let swapSeq = 1;
let pendingSeq = 0;
let pendingRoute: Route = "A";
let holdActive = false;
let routeErrored = false;

const MAX_SWAPS = 4;

export const navigate = (target: Route) => {
  if (swapSeq >= MAX_SWAPS || target === route) return;
  route = target;
  routeErrored = false;
  swapSeq += 1;

  // Cancel any pending hold / lazy transition (`cancelPendingHold`)
  const hadPendingHold = holdActive || pendingSeq !== 0;
  pendingSeq = 0;
  holdActive = false;

  // Eager route "A"
  if (target === "A") {
    if (mounted === "A") {
      // Models `keepCount === mountedLayers.length && keepCount === desired.length`
      // BUG CHECK: In `packages/dom/src/router.ts:407`, if Route A has NO active views
      // (`watchAllActiveViews` only clears `isTransitioning` if views exist or recompute runs!),
      // what happens if `hadPendingHold` was true?
      if (hadPendingHold) {
        // Check what `watchAllActiveViews()` actually does in dom/router.ts!
        // In dom/router.ts: if mountedLayers has views, recompute(false) sets transitioning=false.
        // If mountedLayers has 0 views, recompute(false) ALSO sets transitioning=false!
        isTransitioning = false;
      }
      return;
    }
    mounted = "A";
    isTransitioning = false;
    return;
  }

  // Lazy routes "B" or "C"
  isTransitioning = true;
  pendingSeq = swapSeq;
  pendingRoute = target;
  if (mounted !== "empty" && mounted !== "loading") {
    holdActive = true;
  } else {
    mounted = "loading";
  }
};

export const holdTimerExpire = () => {
  if (pendingSeq === 0 || !holdActive) return;
  holdActive = false;
  mounted = "loading";
};

export const lazyResolve = () => {
  if (pendingSeq === 0) return;
  if (pendingSeq !== swapSeq) {
    pendingSeq = 0;
    holdActive = false;
    return;
  }
  mounted = pendingRoute;
  pendingSeq = 0;
  holdActive = false;
  isTransitioning = false;
};

export const lazyRejectWithoutFallback = () => {
  if (pendingSeq === 0) return;
  if (pendingSeq !== swapSeq) {
    pendingSeq = 0;
    holdActive = false;
    return;
  }
  // Models packages/dom/src/router.ts:448 when `!outcome.ok` AND no `errorSurface`/`errorFallback`!
  // `mountResolvedTail` breaks out of loop, `newlyMounted = []`, `commitSwap` runs,
  // `watchAllActiveViews` runs -> sets `isTransitioning = false`... EXCEPT what is `mounted`?
  pendingSeq = 0;
  holdActive = false;
  routeErrored = true;
  mounted = "error";
  isTransitioning = false;
};

export const noStuckTransitioning = (): boolean =>
  pendingSeq !== 0 || !isTransitioning;

export const settledMatchesRoute = (): boolean =>
  pendingSeq !== 0 || mounted === route || (routeErrored && mounted === "error");
