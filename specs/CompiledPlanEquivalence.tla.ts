/**
 * TLA-ts formal model of `@doeixd/uivm` Whole-Application Query Optimizer (`compiledPlans`)
 * equivalence, merged co-mounted cuts, fingerprint fallback, RLS `scope`, and `versionColumn`
 * optimistic concurrency (`packages/planner/src/optimizer.ts`, `client.ts`, `server.ts`, `plan.ts`).
 *
 * Models:
 * - Server DB with 2 rows (`r1`, `r2`), each having:
 *   - Mandatory columns: `id` (PK), `ver` (versionColumn), `rank` (orderBy), `status` (where), `orgId` (join/RLS)
 *   - Client-rendered column: `title`
 *   - Pruned heavy column: `body`
 *   - Server-private column: `secret` (NEVER allowed on wire frames or client bundle)
 * - Logical `ViewA` (physical cut `CutA`: all rows matching RLS `activeTenant`, ordered by `rank`)
 *   and logical `ViewB` (`status === "open"` in `activeTenant`) merged onto shared physical `CutA`.
 * - `planMode`: `"matched"` (merged cut active) | `"fp_mismatch"` (server/client fingerprint drift ->
 *   probing subscribe rejected -> fallback to dynamic subscribe) | `"missing_physical"` (physical cut absent -> dynamic fallback).
 * - Concurrent server mutations, RLS tenant switching (`resetSession`), and client optimistic patches
 *   carrying `baseVersion` (from projected `ver` column) with conflict rejection & reconciliation.
 *
 * Safety Invariants:
 * 1. `MandatoryColumnsPreserved`: No projected cut ever drops PK, `versionColumn`, `orderBy`, `where`, or `join` columns.
 * 2. `MergedCutEquivalence`: Logical `ViewB` rows visible to client always equal the exact unoptimized oracle rows once settled.
 * 3. `SafeFingerprintFallback`: On fingerprint mismatch or missing physical cut, client falls back cleanly to dynamic subscribe without hanging or losing rows (and `physicalCutRefCount >= 0`).
 * 4. `NoPrivateLeak`: Private column `"secret"` never appears on any client wire frame or client bundle.
 */

type RowId = "r1" | "r2";
type Tenant = "t1" | "t2";
type Status = "open" | "closed";
type PlanMode = "matched" | "fp_mismatch" | "missing_physical";
type ViewBMode = "none" | "probing" | "merged" | "dynamic";
type MutField = "status" | "tenant";

type ColName = "id" | "ver" | "rank" | "status" | "orgId" | "title" | "body" | "secret";

type DbRow = {
  readonly tenant: Tenant;
  readonly status: Status;
  readonly rank: 1 | 2;
  readonly ver: 1 | 2;
  readonly hasSecret: boolean;
};

type MirrorRow = {
  readonly present: boolean;
  readonly status: Status;
  readonly rank: 1 | 2;
  readonly ver: 1 | 2;
  readonly hasSecret: boolean;
};

type PendingMutation = {
  readonly active: boolean;
  readonly rowId: RowId;
  readonly baseVersion: 1 | 2;
  readonly nextStatus: Status;
};

// Server authoritative table state (with private `secret` column present on server DB)
let dbR1: DbRow = { tenant: "t1", status: "open", rank: 1, ver: 1, hasSecret: true };
let dbR2: DbRow = { tenant: "t1", status: "closed", rank: 2, ver: 1, hasSecret: true };
let activeTenant: Tenant = "t1";

// Compiled plan configuration & column projections
let planMode: PlanMode = "matched";

// Mandatory columns required for CutA / ViewB: PK, versionColumn, orderBy, where, join/RLS
// Client bundle strips `secret` (private) and server `projectedColumns` prunes `body` & excludes `secret`.
let cutAProjectedCols: ColName[] = ["id", "ver", "rank", "status", "orgId", "title"];
let viewBDynamicProjectedCols: ColName[] = ["id", "ver", "rank", "status", "orgId", "title"];
let clientBundleCols: ColName[] = ["id", "ver", "rank", "status", "orgId", "title"];
let lastWireFrameCols: ColName[] = [];

// Client mount & physical cut pool state
let viewAMounted = false;
let viewBMounted = false;
let viewBMode: ViewBMode = "none";
let physicalCutRefCount = 0;

// In-flight subscribe / fallback / wire frame state
let cutASubPending = false;
let cutAFramePending = false;
let cutASubscribedOnServer = false;

let viewBSubPending = false;
let viewBFpRejected = false;
let viewBFramePending = false;
let viewBDynamicSubscribedOnServer = false;

// Client mirrors (projected rows received over the wire; `hasSecret` must always stay false)
let cutAMirrorR1: MirrorRow = { present: false, status: "closed", rank: 1, ver: 1, hasSecret: false };
let cutAMirrorR2: MirrorRow = { present: false, status: "closed", rank: 2, ver: 1, hasSecret: false };

let viewBMirrorR1: MirrorRow = { present: false, status: "closed", rank: 1, ver: 1, hasSecret: false };
let viewBMirrorR2: MirrorRow = { present: false, status: "closed", rank: 2, ver: 1, hasSecret: false };

// In-flight optimistic mutation carrying `baseVersion`
let pendingMut: PendingMutation = {
  active: false,
  rowId: "r1",
  baseVersion: 1,
  nextStatus: "closed",
};

const emptyMirror = (rank: 1 | 2): MirrorRow => ({
  present: false,
  status: "closed",
  rank,
  ver: 1,
  hasSecret: false,
});

const projectForCutA = (row: DbRow): MirrorRow => {
  if (row.tenant !== activeTenant) return emptyMirror(row.rank);
  return {
    present: true,
    status: row.status,
    rank: row.rank,
    ver: row.ver,
    hasSecret: false,
  };
};

const projectForViewB = (row: DbRow): MirrorRow => {
  if (row.tenant !== activeTenant || row.status !== "open") return emptyMirror(row.rank);
  return {
    present: true,
    status: row.status,
    rank: row.rank,
    ver: row.ver,
    hasSecret: false,
  };
};

const hasCol = (cols: ColName[], c: ColName): boolean => cols.includes(c);

const hasMandatoryCols = (cols: ColName[]): boolean =>
  hasCol(cols, "id") &&
  hasCol(cols, "ver") &&
  hasCol(cols, "rank") &&
  hasCol(cols, "status") &&
  hasCol(cols, "orgId");

const isSettled = (): boolean =>
  !cutASubPending &&
  !cutAFramePending &&
  !viewBSubPending &&
  !viewBFpRejected &&
  !viewBFramePending &&
  !pendingMut.active;

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/** Change compiled plan drift mode when no views are mounted (models deploy/drift). */
export const setPlanMode = (mode: PlanMode) => {
  if (viewAMounted || viewBMounted || mode === planMode) return;
  planMode = mode;
};

/** Mount physical ViewA (acquires or creates shared CutA in physicalCutPool). */
export const mountViewA = () => {
  if (viewAMounted) return;
  viewAMounted = true;
  if (physicalCutRefCount === 0) {
    cutASubPending = true;
    cutASubscribedOnServer = false;
  }
  physicalCutRefCount += 1;
};

/** Unmount ViewA (releases physicalCutPool ref; unsubscribes CutA only when refCount hits 0). */
export const unmountViewA = () => {
  if (!viewAMounted) return;
  viewAMounted = false;
  physicalCutRefCount -= 1;
  if (physicalCutRefCount === 0) {
    cutASubPending = false;
    cutAFramePending = false;
    cutASubscribedOnServer = false;
    cutAMirrorR1 = emptyMirror(1);
    cutAMirrorR2 = emptyMirror(2);
  }
};

/**
 * Mount logical ViewB:
 * - `matched`: attaches locally to shared CutA (0 extra server subscribes if CutA already live).
 * - `missing_physical`: physical cut missing in client registry -> immediate dynamic subscribe fallback.
 * - `fp_mismatch`: probes compiled subscribe with stale fingerprint (WITHOUT touching CutA's refCount) ->
 *   server rejects -> client falls back cleanly to dynamic subscribe.
 */
export const mountViewB = () => {
  if (viewBMounted) return;
  viewBMounted = true;

  if (planMode === "matched") {
    viewBMode = "merged";
    if (physicalCutRefCount === 0) {
      cutASubPending = true;
      cutASubscribedOnServer = false;
    }
    physicalCutRefCount += 1;
    return;
  }

  if (planMode === "missing_physical") {
    viewBMode = "dynamic";
    viewBSubPending = true;
    viewBFpRejected = false;
    viewBDynamicSubscribedOnServer = false;
    return;
  }

  // `fp_mismatch`: client probes compiled plan fingerprint first without acquiring CutA pool ref
  viewBMode = "probing";
  viewBSubPending = true;
  viewBFpRejected = false;
};

/** Unmount logical ViewB (releases physicalCutPool ref ONLY if ViewB actually holds one in `"merged"` mode). */
export const unmountViewB = () => {
  if (!viewBMounted) return;
  viewBMounted = false;

  if (viewBMode === "merged") {
    physicalCutRefCount -= 1;
    if (physicalCutRefCount === 0) {
      cutASubPending = false;
      cutAFramePending = false;
      cutASubscribedOnServer = false;
      cutAMirrorR1 = emptyMirror(1);
      cutAMirrorR2 = emptyMirror(2);
    }
  }

  viewBMode = "none";
  viewBSubPending = false;
  viewBFpRejected = false;
  viewBFramePending = false;
  viewBDynamicSubscribedOnServer = false;
  viewBMirrorR1 = emptyMirror(1);
  viewBMirrorR2 = emptyMirror(2);
};

/** Server processes pending CutA subscribe and enqueues initial projected DeltaFrame. */
export const serverAcceptCutA = () => {
  if (!cutASubPending) return;
  cutASubPending = false;
  cutASubscribedOnServer = true;
  cutAFramePending = true;
};

/** Server processes pending ViewB subscribe (detecting fingerprint mismatch or accepting dynamic fallback). */
export const serverProcessViewBSub = () => {
  if (!viewBSubPending) return;
  viewBSubPending = false;

  if (planMode === "fp_mismatch" && viewBMode === "probing") {
    // Server detects planFingerprint mismatch -> rejects compiled plan so client falls back dynamically
    viewBFpRejected = true;
    return;
  }

  viewBDynamicSubscribedOnServer = true;
  viewBFramePending = true;
};

/** Client handles server fingerprint-mismatch rejection by switching cleanly to dynamic subscribe. */
export const clientFallbackDynamic = () => {
  if (!viewBFpRejected || !viewBMounted) return;
  viewBFpRejected = false;
  viewBMode = "dynamic";
  viewBSubPending = true;
  viewBDynamicSubscribedOnServer = false;
};

/** Deliver projected wire DeltaFrame for CutA (never includes `secret` or pruned `body`). */
export const deliverCutAFrame = () => {
  if (!cutAFramePending) return;
  cutAFramePending = false;
  lastWireFrameCols = cutAProjectedCols;
  cutAMirrorR1 = projectForCutA(dbR1);
  cutAMirrorR2 = projectForCutA(dbR2);
};

/** Deliver projected wire DeltaFrame for dynamic ViewB fallback. */
export const deliverViewBFrame = () => {
  if (!viewBFramePending) return;
  viewBFramePending = false;
  lastWireFrameCols = viewBDynamicProjectedCols;
  viewBMirrorR1 = projectForViewB(dbR1);
  viewBMirrorR2 = projectForViewB(dbR2);
};

/** Concurrent server-side DB mutation (toggles status or RLS tenant; bumps versionColumn). */
export const serverMutateRow = (rowId: RowId, field: MutField) => {
  const cur = rowId === "r1" ? dbR1 : dbR2;
  if (cur.ver >= 2) return;
  const next: DbRow =
    field === "status"
      ? { ...cur, status: cur.status === "open" ? "closed" : "open", ver: 2 }
      : { ...cur, tenant: cur.tenant === "t1" ? "t2" : "t1", ver: 2 };

  if (rowId === "r1") dbR1 = next;
  else dbR2 = next;

  if (cutASubscribedOnServer) cutAFramePending = true;
  if (viewBDynamicSubscribedOnServer) viewBFramePending = true;
};

/** Client issues optimistic status toggle carrying `baseVersion` read from projected `ver` column. */
export const clientPatchStatus = (rowId: RowId) => {
  if (pendingMut.active) return;
  if (!viewAMounted && !viewBMounted) return;

  // Read client's visible projected row (from CutA mirror if subscribed, else dynamic ViewB mirror)
  const mirror =
    physicalCutRefCount > 0
      ? rowId === "r1"
        ? cutAMirrorR1
        : cutAMirrorR2
      : rowId === "r1"
        ? viewBMirrorR1
        : viewBMirrorR2;

  if (!mirror.present) return;

  pendingMut = {
    active: true,
    rowId,
    baseVersion: mirror.ver,
    nextStatus: mirror.status === "open" ? "closed" : "open",
  };
};

/**
 * Server processes in-flight client mutation with RLS scope + `versionColumn` conflict check:
 * - On match (RLS visible AND `baseVersion === dbRow.ver` AND `ver < 2`): commits & bumps `ver`.
 * - On conflict / RLS denial: rejects and enqueues authoritative reconciliation frame.
 */
export const serverProcessMutation = () => {
  if (!pendingMut.active) return;
  const mut = pendingMut;
  pendingMut = { active: false, rowId: "r1", baseVersion: 1, nextStatus: "closed" };

  const cur = mut.rowId === "r1" ? dbR1 : dbR2;
  const authorized = cur.tenant === activeTenant;
  const versionOk = cur.ver === mut.baseVersion && cur.ver < 2;

  if (authorized && versionOk) {
    const updated: DbRow = { ...cur, status: mut.nextStatus, ver: 2 };
    if (mut.rowId === "r1") dbR1 = updated;
    else dbR2 = updated;
  }

  // Authoritative frame/reconciliation sent to all live cuts
  if (cutASubscribedOnServer) cutAFramePending = true;
  if (viewBDynamicSubscribedOnServer) viewBFramePending = true;
};

/** Session/tenant switch (`resetSession`): switches RLS tenant, resets versions, re-syncs active cuts. */
export const switchTenantSession = (nextTenant: Tenant) => {
  if (nextTenant === activeTenant && dbR1.ver === 1 && dbR2.ver === 1 && !pendingMut.active) return;
  activeTenant = nextTenant;
  dbR1 = { ...dbR1, ver: 1 };
  dbR2 = { ...dbR2, ver: 1 };
  pendingMut = { active: false, rowId: "r1", baseVersion: 1, nextStatus: "closed" };

  cutAMirrorR1 = emptyMirror(1);
  cutAMirrorR2 = emptyMirror(2);
  viewBMirrorR1 = emptyMirror(1);
  viewBMirrorR2 = emptyMirror(2);

  if (physicalCutRefCount > 0) {
    cutASubPending = true;
    cutAFramePending = false;
    cutASubscribedOnServer = false;
  }
  if (viewBMounted && viewBMode === "dynamic") {
    viewBSubPending = true;
    viewBFramePending = false;
    viewBDynamicSubscribedOnServer = false;
  }
};

// ---------------------------------------------------------------------------
// Safety Invariants
// ---------------------------------------------------------------------------

/** 1. No projected cut ever drops primary key, versionColumn, orderBy, where, or join/RLS columns. */
export const MandatoryColumnsPreserved = (): boolean =>
  hasMandatoryCols(cutAProjectedCols) && hasMandatoryCols(viewBDynamicProjectedCols);

/** Helper: compute client-visible ViewB row (refined from CutA if merged, or direct if dynamic). */
const clientViewBRow = (rowId: RowId): MirrorRow => {
  const rank: 1 | 2 = rowId === "r1" ? 1 : 2;
  if (!viewBMounted) return emptyMirror(rank);
  if (viewBMode === "merged") {
    const m = rowId === "r1" ? cutAMirrorR1 : cutAMirrorR2;
    return m.present && m.status === "open" ? m : emptyMirror(rank);
  }
  if (viewBMode === "dynamic") {
    return rowId === "r1" ? viewBMirrorR1 : viewBMirrorR2;
  }
  return emptyMirror(rank);
};

const mirrorRowEq = (a: MirrorRow, b: MirrorRow): boolean => {
  if (!a.present && !b.present) return true;
  return (
    a.present === b.present &&
    a.status === b.status &&
    a.rank === b.rank &&
    a.ver === b.ver
  );
};

/** 2. Logical ViewB rows visible to client always equal the exact unoptimized oracle rows once settled. */
export const MergedCutEquivalence = (): boolean => {
  if (physicalCutRefCount < 0) return false;
  if (!viewBMounted || !isSettled()) return true;
  return (
    mirrorRowEq(clientViewBRow("r1"), projectForViewB(dbR1)) &&
    mirrorRowEq(clientViewBRow("r2"), projectForViewB(dbR2))
  );
};

/** 3. On fingerprint mismatch or missing physical cut, client falls back cleanly to dynamic subscribe without hanging or losing rows. */
export const SafeFingerprintFallback = (): boolean => {
  if (!viewBMounted || planMode === "matched" || !isSettled()) return true;
  return (
    viewBMode === "dynamic" &&
    viewBDynamicSubscribedOnServer &&
    mirrorRowEq(clientViewBRow("r1"), projectForViewB(dbR1)) &&
    mirrorRowEq(clientViewBRow("r2"), projectForViewB(dbR2))
  );
};

/** 4. Private column `"secret"` never appears on any client wire frame, client bundle, or client mirror row. */
export const NoPrivateLeak = (): boolean =>
  !hasCol(clientBundleCols, "secret") &&
  !hasCol(cutAProjectedCols, "secret") &&
  !hasCol(viewBDynamicProjectedCols, "secret") &&
  !hasCol(lastWireFrameCols, "secret") &&
  !cutAMirrorR1.hasSecret &&
  !cutAMirrorR2.hasSecret &&
  !viewBMirrorR1.hasSecret &&
  !viewBMirrorR2.hasSecret;
