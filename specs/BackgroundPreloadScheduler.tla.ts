/**
 * TLA-ts formal verification model for RFC Issue #4:
 * Priority-Aware Background Preloading with Cooperative Pause, Resume,
 * Negotiated Chunked Windows, and Foreground Promotion.
 *
 * Models a bounded, realistic scheduler state machine with:
 * - 2 speculative preload jobs (`j1`, `j2`) targeting views (`v1`, `v2`)
 *   - `j1 -> v1`: negotiated chunked window (`0 -> 50 -> 100`), manual pause/resume,
 *     reactive `paramEpoch` (`1 -> 2`), parked warm cache & eviction, duplicate & late responses
 *   - `j2 -> v2`: competing speculative preload job (`0 -> 100`) sharing the 1 background permit,
 *     supporting foreground promotion, cancellation, disconnect/reconnect, and session reset
 * - 2 owners/consumers (`o1`, `o2`) with independent foreground leases (supporting co-mounted
 *   shared physical cuts on `v1` with arbitrary unmount order, plus competing foreground mounts on `v2`)
 * - 1 background concurrency permit (`bgPermitUsed` in `{0, 1}`)
 * - Nested foreground blockers (all 4 kinds from RFC Issue #4):
 *   1. Navigation hold (`navHold`)
 *   2. Active foreground subscribe (live `isFgLoadingCut(cut1) || isFgLoadingCut(cut2)`)
 *   3. In-flight mutation (`mutationHold`)
 *   4. Explicit `withPriority` scope (`priorityScope`)
 * - Foreground promotion:
 *   - Before first subscribe (queued/suspended -> 1 foreground request)
 *   - Mid-flight batch at 50/100 (atomic adoption, 0 duplicate subscribes, immediate permit release)
 *   - Parked warm cut adoption at 100/100
 *   - Obsolete `warm.cancel()` / `warm.pause()` after adoption
 * - Cancellation, reactive `paramEpoch` changes, `resetSession` (`generation` increment),
 *   late & duplicate confirmations, and transport `disconnect` / `reconnect`.
 *
 * Protocol design insight caught & verified by TLC:
 * - `reqId` MUST remain strictly monotonic per `(sessionGen, view)` across reactive
 *   `paramEpoch` changes and cut teardowns while older wire responses can still arrive;
 *   resetting `reqId` on `paramEpoch` bump allows an old epoch-1 response to alias a
 *   recreated cut's `reqId=1` after unmount + re-preload.
 *
 * Safety Invariants (RFC Issue #4 §8):
 * 1. `NoGrantWhileForegroundHeld`
 * 2. `ActiveLeaseProtectedFromObsoleteJob`
 * 3. `NoStaleGenerationOrEpochPopulation`
 * 4. `BoundedPermitAccounting`
 * 5. `NoDeadlockOrOrphanedJob`
 */

type JobId = "j1" | "j2";
type ViewId = "v1" | "v2";
type OwnerId = "o1" | "o2";
type JobState =
  | "idle"
  | "queued"
  | "running"
  | "suspended"
  | "completed"
  | "promoted"
  | "cancelled";
type Limit = 0 | 50 | 100;
type Gen = 1 | 2;
type Epoch = 1 | 2;
type ReqId = 0 | 1 | 2;

type PhysicalCut = {
  readonly active: boolean;
  readonly generation: Gen;
  readonly paramEpoch: Epoch;
  readonly priority: "background" | "foreground";
  readonly bgLease: boolean;
  readonly parked: boolean;
  readonly requestedLimit: Limit;
  readonly confirmedLimit: Limit;
  readonly confirmedGen: 0 | Gen;
  readonly confirmedEpoch: 0 | Epoch;
  readonly inFlightReqId: ReqId;
  readonly inFlightIsBg: boolean;
  readonly nextReqId: 1 | 2 | 3;
};

type PreloadJob = {
  readonly state: JobState;
  readonly generation: Gen;
  readonly paramEpoch: Epoch;
  readonly manualPaused: boolean;
  readonly obsoleteHandle: boolean;
};

type WireResp = {
  readonly present: boolean;
  readonly generation: Gen;
  readonly paramEpoch: Epoch;
  readonly reqId: 1 | 2;
  readonly appliedLimit: 50 | 100;
};

const TARGET_LIMIT: Limit = 100;

const emptyResp: WireResp = {
  present: false,
  generation: 1,
  paramEpoch: 1,
  reqId: 1,
  appliedLimit: 50,
};

const makeInactiveCut = (gen: Gen, nextReqId: 1 | 2 | 3): PhysicalCut => ({
  active: false,
  generation: gen,
  paramEpoch: 1,
  priority: "background",
  bgLease: false,
  parked: false,
  requestedLimit: 0,
  confirmedLimit: 0,
  confirmedGen: 0,
  confirmedEpoch: 0,
  inFlightReqId: 0,
  inFlightIsBg: false,
  nextReqId,
});

const makeIdleJob = (gen: Gen): PreloadJob => ({
  state: "idle",
  generation: gen,
  paramEpoch: 1,
  manualPaused: false,
  obsoleteHandle: false,
});

// ---------------------------------------------------------------------------
// State Variables
// ---------------------------------------------------------------------------

// Session generation & transport connectivity
let sessionGen: Gen = 1;
let connected = true;

// Nested foreground blockers (external holds + live foreground subscribe on cut1/cut2)
let navHold = false;
let mutationHold = false;
let priorityScope = false;

// Background concurrency permit (max 1 active background in-flight grant)
let bgPermitUsed: 0 | 1 = 0;

// Two independent foreground owners/consumers (`o1` mounts v1|v2, `o2` co-mounts v1)
let o1View: "none" | ViewId = "none";
let o2View: "none" | "v1" = "none";

// Two physical cuts (tracked separately from job handles & owner leases)
let cut1: PhysicalCut = makeInactiveCut(1, 1);
let cut2: PhysicalCut = makeInactiveCut(1, 1);

// Two speculative preload jobs (j1 -> v1, j2 -> v2)
let j1: PreloadJob = makeIdleJob(1);
let j2: PreloadJob = makeIdleJob(1);

// In-flight responses per view + 1 stashed late/stale/duplicate response slot for v1
let resp1: WireResp = emptyResp;
let resp2: WireResp = emptyResp;
let lateRespV1: WireResp = emptyResp;

// Transition safety monitors
let violatedFgGrant = false;
let violatedActiveLease = false;
let violatedStalePopulation = false;
let violatedDoubleAdvance = false;

// ---------------------------------------------------------------------------
// Pure Helpers
// ---------------------------------------------------------------------------

const viewOfJob = (job: JobId): ViewId => (job === "j1" ? "v1" : "v2");
const jobOfView = (view: ViewId): JobId => (view === "v1" ? "j1" : "j2");

const getCut = (view: ViewId): PhysicalCut => (view === "v1" ? cut1 : cut2);
const setCut = (view: ViewId, next: PhysicalCut) => {
  if (view === "v1") cut1 = next;
  else cut2 = next;
};

const getJob = (job: JobId): PreloadJob => (job === "j1" ? j1 : j2);
const setJob = (job: JobId, next: PreloadJob) => {
  if (job === "j1") j1 = next;
  else j2 = next;
};

const getResp = (view: ViewId): WireResp => (view === "v1" ? resp1 : resp2);
const setResp = (view: ViewId, next: WireResp) => {
  if (view === "v1") resp1 = next;
  else resp2 = next;
};

const hasFgLease = (view: ViewId): boolean =>
  o1View === view || (view === "v1" && o2View === "v1");

/** Active foreground subscribe/expansion currently loading on a physical cut. */
const isFgLoadingCut = (c: PhysicalCut): boolean =>
  c.active && c.priority === "foreground" && c.inFlightReqId > 0 && !c.inFlightIsBg;

const isJ1Active = (): boolean =>
  j1.state === "queued" || j1.state === "running" || j1.state === "suspended";

const externalBlockerCount = (): number =>
  (navHold ? 1 : 0) + (mutationHold ? 1 : 0) + (priorityScope ? 1 : 0);

/** True whenever ANY foreground blocker is active (nav, fg subscribe, mutation, or withPriority). */
const hasForegroundBlocker = (): boolean =>
  externalBlockerCount() > 0 || isFgLoadingCut(cut1) || isFgLoadingCut(cut2);

const isTerminalOrIdle = (s: JobState): boolean =>
  s === "idle" || s === "completed" || s === "promoted" || s === "cancelled";

/** Preserve an in-flight v1 response in `lateRespV1` so late/stale delivery is exhaustively tested. */
const stashV1AsLate = (r: WireResp) => {
  if (r.present) {
    lateRespV1 = r;
  }
};

/** Canonical nextReqId when deactivating a cut: reset to 1 only if no matching-gen late frame exists. */
const inactiveNextReqId = (view: ViewId, curNext: 1 | 2 | 3): 1 | 2 | 3 =>
  view === "v1" && lateRespV1.present && lateRespV1.generation === sessionGen
    ? curNext
    : 1;

/** Synchronize queued <-> suspended transitions after blocker/connectivity changes. */
const syncJobSuspension = () => {
  const blocked = !connected || hasForegroundBlocker();
  const updateOne = (j: PreloadJob): PreloadJob => {
    if (blocked) {
      if (j.state === "queued") return { ...j, state: "suspended" };
      return j;
    }
    if (j.state === "suspended" && !j.manualPaused) {
      return { ...j, state: "queued" };
    }
    return j;
  };
  j1 = updateOne(j1);
  j2 = updateOne(j2);
};

const bumpReqId = (r: 1 | 2): 2 | 3 => (r === 1 ? 2 : 3);

const issueForegroundRequest = (view: ViewId) => {
  const c = getCut(view);
  if (
    !connected ||
    !c.active ||
    c.confirmedLimit >= TARGET_LIMIT ||
    c.inFlightReqId !== 0 ||
    c.nextReqId > 2
  ) {
    return;
  }
  if (view === "v1" && resp1.present) {
    stashV1AsLate(resp1);
  }
  const reqId: 1 | 2 = view === "v1" ? (c.nextReqId as 1 | 2) : 1;
  const nextReq: 1 | 2 | 3 = view === "v1" ? bumpReqId(reqId) : 1;
  setCut(view, {
    ...c,
    requestedLimit: TARGET_LIMIT,
    inFlightReqId: reqId,
    inFlightIsBg: false,
    nextReqId: nextReq,
  });
  setResp(view, {
    present: true,
    generation: sessionGen,
    paramEpoch: c.paramEpoch,
    reqId,
    appliedLimit: TARGET_LIMIT,
  });
  syncJobSuspension();
};

// ---------------------------------------------------------------------------
// Actions: Nested Foreground Blockers (nav, mutation, withPriority + live fg subscribe)
// ---------------------------------------------------------------------------

/** Acquire or release navigation hold (nests with mutation, withPriority, and live fg subscribe). */
export const toggleNavHold = () => {
  if (!navHold) {
    if (sessionGen !== 1) return;
    if (!isJ1Active() && j1.state !== "idle") return;
    if (externalBlockerCount() >= 2) return;
  }
  navHold = !navHold;
  syncJobSuspension();
};

/** Acquire or release in-flight mutation hold (nests with navHold and live fg subscribe). */
export const toggleMutationHold = () => {
  if (!mutationHold) {
    if (sessionGen !== 1 || !isJ1Active() || priorityScope) return;
  }
  mutationHold = !mutationHold;
  syncJobSuspension();
};

/** Acquire or release explicit `withPriority` scope (nests with navHold and live fg subscribe). */
export const togglePriorityScope = () => {
  if (!priorityScope) {
    if (sessionGen !== 1 || !isJ1Active() || mutationHold) return;
  }
  priorityScope = !priorityScope;
  syncJobSuspension();
};

// ---------------------------------------------------------------------------
// Actions: Speculative Preload Jobs
// ---------------------------------------------------------------------------

/** Start a speculative background preload job for its view (`j1 -> v1`, `j2 -> v2`). */
export const startPreload = (job: JobId) => {
  if (sessionGen === 2 && job === "j2") return;

  const j = getJob(job);
  const canStart =
    j.state === "idle" || (j.state === "cancelled" && j.generation < sessionGen);
  if (!canStart) return;

  const view = viewOfJob(job);
  const c = getCut(view);

  // If compatible foreground cut is already active, coalesce/promote immediately
  if (c.active && hasFgLease(view) && c.generation === sessionGen) {
    setJob(job, {
      state: "promoted",
      generation: sessionGen,
      paramEpoch: c.paramEpoch,
      manualPaused: false,
      obsoleteHandle: job === "j1",
    });
    return;
  }

  // If a parked warm cut in the same generation already reached TARGET_LIMIT, complete immediately
  if (
    c.active &&
    c.parked &&
    c.generation === sessionGen &&
    c.confirmedLimit >= TARGET_LIMIT
  ) {
    setJob(job, {
      state: "completed",
      generation: sessionGen,
      paramEpoch: c.paramEpoch,
      manualPaused: false,
      obsoleteHandle: false,
    });
    return;
  }

  const blocked = !connected || hasForegroundBlocker();
  setJob(job, {
    state: blocked ? "suspended" : "queued",
    generation: sessionGen,
    paramEpoch: c.active && c.generation === sessionGen ? c.paramEpoch : 1,
    manualPaused: false,
    obsoleteHandle: false,
  });
};

/**
 * Cooperatively dispatch one background window grant:
 * - `j1` (`v1`) advances in negotiated chunks: `0 -> 50 -> 100`.
 * - `j2` (`v2`) advances `0 -> 100` while competing for the single background concurrency permit.
 * Checks blockers and permit availability immediately before dispatch.
 */
export const dispatchBackgroundGrant = (job: JobId) => {
  const j = getJob(job);
  const view = viewOfJob(job);
  const c = getCut(view);

  if (
    j.state !== "queued" ||
    !connected ||
    j.manualPaused ||
    hasForegroundBlocker() ||
    bgPermitUsed !== 0 ||
    hasFgLease(view) ||
    c.inFlightReqId !== 0 ||
    c.confirmedLimit >= TARGET_LIMIT ||
    c.nextReqId > 2
  ) {
    return;
  }

  if (hasForegroundBlocker()) {
    violatedFgGrant = true;
  }

  if (view === "v1" && resp1.present) {
    stashV1AsLate(resp1);
  }

  const reqId: 1 | 2 = view === "v1" ? (c.nextReqId as 1 | 2) : 1;
  const nextReq: 1 | 2 | 3 = view === "v1" ? bumpReqId(reqId) : 1;
  const targetLimit: 50 | 100 =
    view === "v1" && c.confirmedLimit === 0 ? 50 : 100;
  const confirmedLimit: Limit =
    c.active && c.generation === sessionGen && c.paramEpoch === j.paramEpoch
      ? c.confirmedLimit
      : 0;
  const confirmedGen: 0 | Gen = confirmedLimit > 0 ? c.confirmedGen : 0;
  const confirmedEpoch: 0 | Epoch = confirmedLimit > 0 ? c.confirmedEpoch : 0;

  bgPermitUsed = 1;
  setJob(job, { ...j, state: "running" });
  setCut(view, {
    active: true,
    generation: sessionGen,
    paramEpoch: j.paramEpoch,
    priority: "background",
    bgLease: true,
    parked: false,
    requestedLimit: targetLimit,
    confirmedLimit,
    confirmedGen,
    confirmedEpoch,
    inFlightReqId: reqId,
    inFlightIsBg: true,
    nextReqId: nextReq,
  });
  setResp(view, {
    present: true,
    generation: sessionGen,
    paramEpoch: j.paramEpoch,
    reqId,
    appliedLimit: targetLimit,
  });
};

/**
 * Manual `job.pause()` on `j1` (independent of foreground holds; `j2` remains eligible).
 * Also exercises obsolete `warm.pause()` after promotion to verify foreground lease protection.
 */
export const manualPauseJ1 = () => {
  if (sessionGen !== 1) return;

  if (j1.state === "promoted" && j1.obsoleteHandle) {
    if (hasFgLease("v1") && (!cut1.active || cut1.priority !== "foreground")) {
      violatedActiveLease = true;
    }
    return;
  }

  if (j1.manualPaused) return;
  if (j1.state === "queued") {
    j1 = { ...j1, state: "suspended", manualPaused: true };
    return;
  }
  if (j1.state === "running" || j1.state === "suspended") {
    j1 = { ...j1, manualPaused: true };
  }
};

/** Manual `job.resume()` on `j1` — releases manual hold, subject to foreground blockers & connectivity. */
export const manualResumeJ1 = () => {
  if (!j1.manualPaused) return;
  if (j1.state === "suspended") {
    const canQueue = connected && !hasForegroundBlocker();
    j1 = { ...j1, state: canQueue ? "queued" : "suspended", manualPaused: false };
    return;
  }
  if (j1.state === "running") {
    j1 = { ...j1, manualPaused: false };
  }
};

/**
 * `job.cancel()`:
 * - On an active speculative job: releases permit & bgLease cleanly, tears down unowned cut.
 * - On an obsolete handle after foreground promotion (`warm.cancel()`): disposes handle ONLY,
 *   never closing, pausing, or evicting the active foreground view!
 */
export const cancelJob = (job: JobId) => {
  const j = getJob(job);
  const view = viewOfJob(job);
  const c = getCut(view);

  if (j.state === "promoted" && j.obsoleteHandle) {
    setJob(job, { ...j, obsoleteHandle: false });
    if (hasFgLease(view) && (!c.active || c.priority !== "foreground")) {
      violatedActiveLease = true;
    }
    return;
  }

  if (j.state !== "queued" && j.state !== "running" && j.state !== "suspended") {
    return;
  }

  if (c.inFlightIsBg) {
    bgPermitUsed = 0;
  }

  if (view === "v1" && resp1.present) {
    stashV1AsLate(resp1);
    resp1 = emptyResp;
  } else if (view === "v2" && resp2.present) {
    resp2 = emptyResp;
  }

  setJob(job, {
    ...j,
    state: "cancelled",
    manualPaused: false,
    obsoleteHandle: false,
  });

  if (!hasFgLease(view)) {
    setCut(view, makeInactiveCut(sessionGen, inactiveNextReqId(view, c.nextReqId)));
  } else {
    setCut(view, { ...c, bgLease: false, inFlightIsBg: false });
  }
};

// ---------------------------------------------------------------------------
// Actions: Foreground Mount, Promotion, Param Change, Unmount & Eviction
// ---------------------------------------------------------------------------

/**
 * Mount a view at foreground priority for owner `o1` (`v1`|`v2`) or `o2` (co-mounts `v1`):
 * - Exercises co-mounting `v1` by both `o1` and `o2` (coalesced cut, independent leases,
 *   arbitrary unmount order) and competing foreground mounts on `v2`.
 * - Atomically promotes queued, running (mid-flight 50/100!), suspended, or parked preload cuts:
 *   - Releases background concurrency permit immediately on promotion.
 *   - Keeps in-flight subscription (0 duplicate subscribes) and upgrades priority to foreground.
 *   - Leaves `obsoleteHandle = true` on `j1` so `warm.cancel()` / `warm.pause()` are tested.
 */
export const mountForeground = (owner: OwnerId, view: ViewId) => {
  if (sessionGen === 2 && (owner === "o2" || view === "v2")) return;

  if (owner === "o1") {
    if (o1View !== "none") return;
    o1View = view;
  } else {
    // Co-mount v1 alongside o1 (after which either o1 or o2 may unmount first!)
    if (o2View !== "none" || view !== "v1" || o1View !== "v1") return;
    o2View = "v1";
  }

  const job = jobOfView(view);
  const j = getJob(job);
  const c = getCut(view);

  // Case 1: Compatible physical cut is already live (foreground, running/suspended bg, or parked)
  if (c.active && c.generation === sessionGen) {
    if (c.inFlightIsBg) {
      bgPermitUsed = 0;
    }

    setCut(view, {
      ...c,
      priority: "foreground",
      bgLease: false,
      parked: false,
      inFlightIsBg: false,
    });

    if (j.state === "queued" || j.state === "running" || j.state === "suspended") {
      setJob(job, {
        ...j,
        state: "promoted",
        manualPaused: false,
        obsoleteHandle: job === "j1",
      });
    }

    if (c.confirmedLimit < TARGET_LIMIT && c.inFlightReqId === 0) {
      issueForegroundRequest(view);
    } else {
      syncJobSuspension();
    }
    return;
  }

  // Case 2: No active cut yet — promote any queued/suspended job BEFORE first background subscribe
  if (j.state === "queued" || j.state === "suspended") {
    setJob(job, {
      ...j,
      state: "promoted",
      manualPaused: false,
      obsoleteHandle: job === "j1",
    });
  }

  setCut(view, {
    active: true,
    generation: sessionGen,
    paramEpoch: 1,
    priority: "foreground",
    bgLease: false,
    parked: false,
    requestedLimit: 0,
    confirmedLimit: 0,
    confirmedGen: 0,
    confirmedEpoch: 0,
    inFlightReqId: 0,
    inFlightIsBg: false,
    nextReqId: c.nextReqId,
  });

  issueForegroundRequest(view);
};

/** Request missing foreground coverage (e.g. after promoted 0->50 batch settles or after reconnect). */
export const foregroundExpand = (view: ViewId) => {
  const c = getCut(view);
  if (
    !connected ||
    !c.active ||
    !hasFgLease(view) ||
    c.confirmedLimit >= TARGET_LIMIT ||
    c.inFlightReqId !== 0 ||
    c.nextReqId > 2
  ) {
    return;
  }
  issueForegroundRequest(view);
};

/**
 * Reactive parameter change on active foreground view `v1` (`paramEpoch: 1 -> 2`):
 * Detaches old epoch demand; stashes any in-flight epoch-1 response into `lateRespV1` so
 * stale-epoch arrival is explicitly tested and ignored. Keeps `nextReqId` strictly monotonic!
 */
export const changeParamsV1 = () => {
  if (sessionGen !== 1 || !cut1.active || !hasFgLease("v1") || cut1.paramEpoch !== 1) return;

  if (resp1.present) {
    stashV1AsLate(resp1);
    resp1 = emptyResp;
  }

  cut1 = {
    ...cut1,
    paramEpoch: 2,
    requestedLimit: 0,
    confirmedLimit: 0,
    confirmedGen: 0,
    confirmedEpoch: 0,
    inFlightReqId: 0,
    inFlightIsBg: false,
    // Keep nextReqId strictly monotonic so old epoch-1 frames can NEVER alias new requests!
    nextReqId: cut1.nextReqId,
  };

  issueForegroundRequest("v1");
};

/** Unmount a foreground owner's lease; shared physical cut stays alive if the other owner holds a lease. */
export const unmountForeground = (owner: OwnerId) => {
  const view: "none" | ViewId = owner === "o1" ? o1View : o2View;
  if (view === "none") return;

  if (owner === "o1") o1View = "none";
  else o2View = "none";

  // Independent owner lease protection: if the other owner still mounts `view`, cut stays live!
  if (hasFgLease(view)) return;

  const c = getCut(view);
  if (view === "v1" && resp1.present) {
    stashV1AsLate(resp1);
    resp1 = emptyResp;
  } else if (view === "v2" && resp2.present) {
    resp2 = emptyResp;
  }

  if (view === "v1" && c.active && c.confirmedLimit >= TARGET_LIMIT) {
    cut1 = {
      ...c,
      priority: "background",
      parked: true,
      inFlightReqId: 0,
      inFlightIsBg: false,
    };
  } else {
    setCut(view, makeInactiveCut(sessionGen, inactiveNextReqId(view, c.nextReqId)));
  }

  syncJobSuspension();
};

/** Cache eviction of a parked `v1` cut — NEVER allowed while an active foreground lease exists. */
export const evictParkedV1 = () => {
  if (!cut1.active || !cut1.parked || hasFgLease("v1") || cut1.bgLease) return;
  if (hasFgLease("v1")) {
    violatedActiveLease = true;
  }
  cut1 = makeInactiveCut(sessionGen, inactiveNextReqId("v1", cut1.nextReqId));
};

// ---------------------------------------------------------------------------
// Actions: Wire Delivery, Duplicate Frames, Reconnect & Session Reset
// ---------------------------------------------------------------------------

const applyResponse = (view: ViewId, resp: WireResp) => {
  const c = getCut(view);
  const job = jobOfView(view);
  const j = getJob(job);

  // Reject stale generation, inactive cut, stale paramEpoch, or stale/duplicate reqId
  const isStale =
    resp.generation !== sessionGen ||
    !c.active ||
    resp.paramEpoch !== c.paramEpoch ||
    resp.reqId !== c.inFlightReqId;

  if (isStale) {
    return;
  }

  const prevConfirmed = c.confirmedLimit;
  const nextConfirmed: Limit =
    resp.appliedLimit > prevConfirmed ? resp.appliedLimit : prevConfirmed;

  if (nextConfirmed > resp.appliedLimit || nextConfirmed > c.requestedLimit) {
    violatedDoubleAdvance = true;
  }

  const wasBg = c.inFlightIsBg;
  if (wasBg) {
    bgPermitUsed = 0;
  }

  const completedBg = wasBg && nextConfirmed >= TARGET_LIMIT;
  const shouldPark = view === "v1" && completedBg && !hasFgLease("v1");

  if (completedBg && !shouldPark && !hasFgLease(view)) {
    setCut(view, makeInactiveCut(sessionGen, 1));
  } else {
    setCut(view, {
      ...c,
      confirmedLimit: nextConfirmed,
      confirmedGen: nextConfirmed > 0 ? sessionGen : c.confirmedGen,
      confirmedEpoch: nextConfirmed > 0 ? c.paramEpoch : c.confirmedEpoch,
      inFlightReqId: 0,
      inFlightIsBg: false,
      bgLease: completedBg ? false : c.bgLease,
      parked: shouldPark ? true : c.parked,
    });
  }

  if (wasBg && j.state === "running") {
    if (nextConfirmed >= TARGET_LIMIT) {
      setJob(job, {
        ...j,
        state: "completed",
        manualPaused: false,
        obsoleteHandle: false,
      });
    } else if (j.manualPaused || hasForegroundBlocker()) {
      setJob(job, { ...j, state: "suspended" });
    } else {
      setJob(job, { ...j, state: "queued" });
    }
  } else {
    syncJobSuspension();
  }
};

/** Deliver an in-flight window confirmation for `v1` or `v2`. */
export const deliverViewResponse = (view: ViewId) => {
  const r = getResp(view);
  if (!connected || !r.present) return;
  setResp(view, emptyResp);
  applyResponse(view, r);
};

/** Deliver a stashed late, stale-generation, stale-epoch, or duplicate confirmation for `v1`. */
export const deliverLateResponseV1 = () => {
  if (!connected || !lateRespV1.present) return;
  const r = lateRespV1;
  lateRespV1 = emptyResp;
  const willResolveActive =
    r.generation === sessionGen &&
    cut1.active &&
    r.paramEpoch === cut1.paramEpoch &&
    r.reqId === cut1.inFlightReqId;
  applyResponse("v1", r);
  if (
    willResolveActive &&
    resp1.present &&
    resp1.generation === r.generation &&
    resp1.paramEpoch === r.paramEpoch &&
    resp1.reqId === r.reqId
  ) {
    lateRespV1 = resp1;
    resp1 = emptyResp;
  }
};

/** Duplicate `v1`'s first background chunk confirmation into `lateRespV1` (models duplicate ack / retry race). */
export const duplicateV1BgResponse = () => {
  if (
    sessionGen !== 1 ||
    !resp1.present ||
    !cut1.inFlightIsBg ||
    resp1.reqId !== 1 ||
    lateRespV1.present
  ) {
    return;
  }
  lateRespV1 = resp1;
};

/** Transport disconnect while work is active/in-flight: releases bg permit, suspends jobs, stashes v1 frame. */
export const disconnect = () => {
  if (
    !connected ||
    sessionGen !== 1 ||
    (cut1.inFlightReqId === 0 && cut2.inFlightReqId === 0)
  ) {
    return;
  }
  connected = false;

  if (resp1.present) {
    stashV1AsLate(resp1);
    resp1 = emptyResp;
  }
  if (resp2.present) {
    resp2 = emptyResp;
  }

  const detachOnDisconnect = (view: ViewId) => {
    const c = getCut(view);
    const job = jobOfView(view);
    const j = getJob(job);

    if (c.inFlightIsBg) {
      bgPermitUsed = 0;
      setCut(view, { ...c, inFlightReqId: 0, inFlightIsBg: false });
      if (j.state === "running") {
        setJob(job, { ...j, state: "suspended" });
      }
    } else if (c.inFlightReqId > 0) {
      setCut(view, { ...c, inFlightReqId: 0 });
    }

    if (j.state === "queued") {
      setJob(job, { ...j, state: "suspended" });
    }
  };

  detachOnDisconnect("v1");
  detachOnDisconnect("v2");
};

/** Transport reconnect: wakes eligible suspended jobs to resume from confirmedLimit. */
export const reconnect = () => {
  if (connected) return;
  connected = true;
  syncJobSuspension();
};

/**
 * `resetSession`: increments generation (`1 -> 2`), cancels all active/suspended jobs,
 * releases permits, detaches cuts & owners, and stashes any gen-1 v1 wire frame in `lateRespV1`.
 */
export const resetSession = () => {
  if (sessionGen !== 1) return;
  sessionGen = 2;
  bgPermitUsed = 0;
  o1View = "none";
  o2View = "none";

  if (resp1.present) {
    stashV1AsLate(resp1);
    resp1 = emptyResp;
  }
  resp2 = emptyResp;

  const resetJob = (j: PreloadJob): PreloadJob => {
    if (j.state === "queued" || j.state === "running" || j.state === "suspended") {
      return {
        ...j,
        state: "cancelled",
        manualPaused: false,
        obsoleteHandle: false,
      };
    }
    if (j.state === "idle") {
      return makeIdleJob(2);
    }
    return { ...j, manualPaused: false, obsoleteHandle: false };
  };

  j1 = resetJob(j1);
  j2 = resetJob(j2);

  cut1 = makeInactiveCut(2, 1);
  cut2 = makeInactiveCut(2, 1);
};

// ---------------------------------------------------------------------------
// Safety Invariants (RFC Issue #4 §8)
// ---------------------------------------------------------------------------

/**
 * 1. Once any foreground hold is acquired, no new lower-priority grant starts
 *    until all blockers clear (previously dispatched work remains bounded to
 *    at most 1 in-flight grant per job).
 */
export const NoGrantWhileForegroundHeld = (): boolean =>
  !violatedFgGrant &&
  (j1.state !== "running" || (cut1.active && cut1.inFlightIsBg && cut1.inFlightReqId > 0)) &&
  (j2.state !== "running" || (cut2.active && cut2.inFlightIsBg && cut2.inFlightReqId > 0)) &&
  (!hasForegroundBlocker() || (j1.state !== "queued" && j2.state !== "queued")) &&
  (!resp1.present || resp1.reqId === cut1.inFlightReqId) &&
  (!resp2.present || resp2.reqId === cut2.inFlightReqId);

/**
 * 2. A valid active foreground lease cannot be cancelled, paused, or evicted
 *    by an obsolete job handle (e.g. `warm.cancel()` after promotion).
 */
export const ActiveLeaseProtectedFromObsoleteJob = (): boolean =>
  !violatedActiveLease &&
  (!hasFgLease("v1") ||
    (cut1.active &&
      cut1.priority === "foreground" &&
      cut1.generation === sessionGen &&
      !cut1.parked &&
      !cut1.bgLease)) &&
  (!hasFgLease("v2") ||
    (cut2.active &&
      cut2.priority === "foreground" &&
      cut2.generation === sessionGen &&
      !cut2.parked &&
      !cut2.bgLease)) &&
  (j1.state !== "promoted" || !cut1.bgLease) &&
  (j2.state !== "promoted" || !cut2.bgLease);

/**
 * 3. No stale session generation, parameter epoch, or late response can populate
 *    an incompatible view, and retries never double-advance `confirmedLimit`.
 */
export const NoStaleGenerationOrEpochPopulation = (): boolean =>
  !violatedStalePopulation &&
  !violatedDoubleAdvance &&
  (cut1.confirmedLimit === 0 ||
    (cut1.active &&
      cut1.confirmedGen === sessionGen &&
      cut1.confirmedEpoch === cut1.paramEpoch)) &&
  (cut2.confirmedLimit === 0 ||
    (cut2.active &&
      cut2.confirmedGen === sessionGen &&
      cut2.confirmedEpoch === cut2.paramEpoch)) &&
  cut1.confirmedLimit <= cut1.requestedLimit &&
  cut2.confirmedLimit <= cut2.requestedLimit &&
  cut1.confirmedLimit <= TARGET_LIMIT &&
  cut2.confirmedLimit <= TARGET_LIMIT;

/**
 * 4. Active background in-flight grants never exceed the concurrency permit (<= 1)
 *    and permits are released on every terminal path (completed, promoted, cancelled, reset).
 */
export const BoundedPermitAccounting = (): boolean => {
  const activeBgGrants = (cut1.inFlightIsBg ? 1 : 0) + (cut2.inFlightIsBg ? 1 : 0);
  const runningJobs = (j1.state === "running" ? 1 : 0) + (j2.state === "running" ? 1 : 0);

  return (
    bgPermitUsed >= 0 &&
    bgPermitUsed <= 1 &&
    activeBgGrants <= 1 &&
    runningJobs <= 1 &&
    bgPermitUsed === activeBgGrants &&
    bgPermitUsed === runningJobs &&
    (!isTerminalOrIdle(j1.state) || (!cut1.inFlightIsBg && !cut1.bgLease)) &&
    (!isTerminalOrIdle(j2.state) || (!cut2.inFlightIsBg && !cut2.bgLease)) &&
    ((j1.state !== "queued" && j1.state !== "suspended") || !cut1.inFlightIsBg) &&
    ((j2.state !== "queued" && j2.state !== "suspended") || !cut2.inFlightIsBg)
  );
};

/**
 * 5. After `resetSession` or cancellation, no job remains stuck in `running`/`suspended`
 *    and no orphaned permit remains held.
 */
export const NoDeadlockOrOrphanedJob = (): boolean =>
  (j1.generation === sessionGen || isTerminalOrIdle(j1.state)) &&
  (j2.generation === sessionGen || isTerminalOrIdle(j2.state)) &&
  (j1.state !== "cancelled" || (!cut1.bgLease && !cut1.inFlightIsBg)) &&
  (j2.state !== "cancelled" || (!cut2.bgLease && !cut2.inFlightIsBg)) &&
  (!(isTerminalOrIdle(j1.state) && isTerminalOrIdle(j2.state)) || bgPermitUsed === 0) &&
  (connected || (bgPermitUsed === 0 && j1.state !== "running" && j2.state !== "running"));
