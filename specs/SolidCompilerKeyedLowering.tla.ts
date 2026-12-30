/**
 * TLA-ts formal model of the Solid 2 compiler's automatic keyed `<For>` lowering
 * (`<For each={list.rows()}>` -> `<For each={list.successKeys()}>` + `list.row(id)`)
 * backed by `createIncrementalViewStore` & ref-counted BFCache mount pool
 * (`packages/dom/src/solid.ts`).
 *
 * Models:
 * - Two keyed rows (`k1`, `k2`) with `status: "absent" | "initial" | "success" | "failure"` and value `0 | 1 | 2`.
 * - Compiler-lowered `<For each={list.successKeys()}>` rendering each row via `list.row(id).value()`.
 * - Incremental row cells (`active` in `cells`, `pending` in `pendingCells` when retained by an owner
 *   pre-arrival or across delete->re-insert, `weak` in `weakAbsentCells`, or `none`).
 * - Single-row in-place edits notifying ONLY the edited key's cell with 0 sibling cell notifications
 *   and 0 `<For>` `successKeys()` list reconciliations!
 * - HMR hot-reload cycle parking the live cut into BFCache and adopting the exact same `cutId`
 *   on remount (0 extra server subscribes, 0 lost rows).
 *
 * Safety Invariants:
 * 1. `LoweredForEquivalence`: Lowered `<For each={list.successKeys()}>` + `list.row(id)` output
 *    always equals the unlowered `list.rows()` oracle in exact order whenever mounted.
 * 2. `SingleRowEditIsolation`: Single-row in-place edits produce 0 sibling notifications and
 *    0 `successKeys()` list reconciliations.
 * 3. `CellWakeupAfterPreArrivalOrReinsert`: Any live owner subscribed to `list.row(k)` (including
 *    pre-arrival or surviving delete -> re-insert) always wakes up with the exact stream value when `k` is `"success"`.
 * 4. `HmrPreservesLiveCut`: Component HMR hot reload preserves the active cut (`cutId` unchanged,
 *    0 cut drops / duplicate server subscribes).
 * 5. `NoPendingCellLeak`: Unowned cells never remain retained in `pendingCells`.
 */

type Key = "k1" | "k2";
type EntryStatus = "absent" | "initial" | "success" | "failure";
type CellLoc = "none" | "active" | "pending" | "weak";
type Order = "k1_k2" | "k2_k1";
type MountState = "mounted" | "hmr_parked" | "unmounted";

// Authoritative stream state for keys k1 and k2
let statusK1: EntryStatus = "success";
let statusK2: EntryStatus = "absent";
let valK1: 0 | 1 | 2 = 1;
let valK2: 0 | 1 | 2 = 0;
let streamOrder: Order = "k1_k2";

// Component & cut pool / HMR state
let mountState: MountState = "mounted";
let activeCutId: 1 | 2 = 1;
let hmrCutIdBeforeReload: 0 | 1 | 2 = 0;
let hmrCutLost = false;
let parkedCutAlive = false;

// Incremental keyed store state (`createIncrementalViewStore`)
let successKeys: Key[] = ["k1"];
let cellLocK1: CellLoc = "active";
let cellLocK2: CellLoc = "none";
let cellValK1: 0 | 1 | 2 = 1;
let cellValK2: 0 | 1 | 2 = 0;
let ownerK1 = true;
let ownerK2 = false;

// Single-row edit isolation telemetry (updated on every in-place edit)
let lastActionWasSingleEdit = false;
let lastEditedKey: Key = "k1";
let notifiedK1 = false;
let notifiedK2 = false;
let listReconciled = false;

const computeOracleKeys = (): Key[] => {
  const first: Key = streamOrder === "k1_k2" ? "k1" : "k2";
  const second: Key = streamOrder === "k1_k2" ? "k2" : "k1";
  const out: Key[] = [];
  if ((first === "k1" ? statusK1 : statusK2) === "success") out.push(first);
  if ((second === "k1" ? statusK1 : statusK2) === "success") out.push(second);
  return out;
};

const arraysEqual = (a: Key[], b: Key[]): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);

const syncKeyCellOnUpsert = (k: Key, nextVal: 0 | 1 | 2) => {
  if (k === "k1") {
    if (cellLocK1 === "active" || cellLocK1 === "pending" || cellLocK1 === "weak") {
      cellLocK1 = "active";
      cellValK1 = nextVal;
      notifiedK1 = true;
    } else if (ownerK1) {
      cellLocK1 = "active";
      cellValK1 = nextVal;
      notifiedK1 = true;
    }
  } else {
    if (cellLocK2 === "active" || cellLocK2 === "pending" || cellLocK2 === "weak") {
      cellLocK2 = "active";
      cellValK2 = nextVal;
      notifiedK2 = true;
    } else if (ownerK2) {
      cellLocK2 = "active";
      cellValK2 = nextVal;
      notifiedK2 = true;
    }
  }
};

const syncKeyCellOnDelete = (k: Key) => {
  if (k === "k1") {
    if (cellLocK1 === "active") {
      cellValK1 = 0;
      cellLocK1 = ownerK1 ? "pending" : "weak";
      notifiedK1 = true;
    }
  } else {
    if (cellLocK2 === "active") {
      cellValK2 = 0;
      cellLocK2 = ownerK2 ? "pending" : "weak";
      notifiedK2 = true;
    }
  }
};

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/** Solid owner subscribes to `list.row(k)` (works both for present keys AND pre-arrival absent keys!). */
export const subscribeRow = (k: Key) => {
  if (mountState !== "mounted") return;
  lastActionWasSingleEdit = false;
  notifiedK1 = false;
  notifiedK2 = false;
  listReconciled = false;

  if (k === "k1") {
    if (ownerK1) return;
    ownerK1 = true;
    if (statusK1 === "success") {
      cellLocK1 = "active";
      cellValK1 = valK1;
    } else {
      // Pre-arrival or absent row: retain in `pendingCells` via `retainAbsentCell`
      cellLocK1 = "pending";
      cellValK1 = 0;
    }
  } else {
    if (ownerK2) return;
    ownerK2 = true;
    if (statusK2 === "success") {
      cellLocK2 = "active";
      cellValK2 = valK2;
    } else {
      cellLocK2 = "pending";
      cellValK2 = 0;
    }
  }
};

/** Solid owner cleans up its subscription to `list.row(k)` (`solidOnCleanup` releases `pendingCells`). */
export const unsubscribeRow = (k: Key) => {
  if (mountState !== "mounted") return;
  lastActionWasSingleEdit = false;
  notifiedK1 = false;
  notifiedK2 = false;
  listReconciled = false;

  if (k === "k1") {
    if (!ownerK1) return;
    ownerK1 = false;
    if (cellLocK1 === "pending") {
      cellLocK1 = "weak";
    }
  } else {
    if (!ownerK2) return;
    ownerK2 = false;
    if (cellLocK2 === "pending") {
      cellLocK2 = "weak";
    }
  }
};

/** GC reclaims an unowned weak absent cell (`FinalizationRegistry`). */
export const gcWeakCell = (k: Key) => {
  lastActionWasSingleEdit = false;
  notifiedK1 = false;
  notifiedK2 = false;
  listReconciled = false;

  if (k === "k1" && cellLocK1 === "weak" && !ownerK1) {
    cellLocK1 = "none";
  } else if (k === "k2" && cellLocK2 === "weak" && !ownerK2) {
    cellLocK2 = "none";
  }
};

/**
 * Stream inserts or updates key `k` to `"success"` with `nextVal`:
 * - If `k` was already `"success"`, performs O(1) single-row cell update with ZERO sibling notifications
 *   and ZERO `successKeys()` list reconciliation!
 * - If `k` was absent/initial/failure, updates `successKeys()` and wakes any pre-arrival/re-insert cell!
 */
export const streamUpsertSuccess = (k: Key, nextVal: 1 | 2) => {
  const prevStatus = k === "k1" ? statusK1 : statusK2;
  const prevVal = k === "k1" ? valK1 : valK2;
  if (prevStatus === "success" && prevVal === nextVal) return;

  notifiedK1 = false;
  notifiedK2 = false;
  listReconciled = false;

  const isInPlaceEdit = prevStatus === "success";
  if (k === "k1") {
    statusK1 = "success";
    valK1 = nextVal;
  } else {
    statusK2 = "success";
    valK2 = nextVal;
  }

  if (mountState !== "mounted") {
    lastActionWasSingleEdit = false;
    return;
  }

  // Push delta ONLY to touched key `k`
  syncKeyCellOnUpsert(k, nextVal);

  if (isInPlaceEdit) {
    // Membership & order unchanged -> `successKeys` stays reference-stable!
    lastActionWasSingleEdit = true;
    lastEditedKey = k;
    listReconciled = false;
  } else {
    lastActionWasSingleEdit = false;
    const nextKeys = computeOracleKeys();
    if (!arraysEqual(successKeys, nextKeys)) {
      successKeys = nextKeys;
      listReconciled = true;
    }
    // Lowered `<For each={list.successKeys()}>` mounts a row owner for newly entered success key
    if (k === "k1") {
      ownerK1 = true;
      cellLocK1 = "active";
      cellValK1 = nextVal;
    } else {
      ownerK2 = true;
      cellLocK2 = "active";
      cellValK2 = nextVal;
    }
  }
};

/** Stream deletes key `k` (moves active cell to `pending` if owned, else `weak`, and updates `successKeys`). */
export const streamDelete = (k: Key) => {
  const prevStatus = k === "k1" ? statusK1 : statusK2;
  if (prevStatus === "absent") return;

  lastActionWasSingleEdit = false;
  notifiedK1 = false;
  notifiedK2 = false;
  listReconciled = false;

  if (k === "k1") {
    statusK1 = "absent";
    valK1 = 0;
  } else {
    statusK2 = "absent";
    valK2 = 0;
  }

  if (mountState !== "mounted") return;

  syncKeyCellOnDelete(k);
  const nextKeys = computeOracleKeys();
  if (!arraysEqual(successKeys, nextKeys)) {
    successKeys = nextKeys;
    listReconciled = true;
  }
};

/** Stream reorders keys when both `k1` and `k2` are `"success"`. */
export const streamReorder = () => {
  if (statusK1 !== "success" || statusK2 !== "success") return;
  lastActionWasSingleEdit = false;
  notifiedK1 = false;
  notifiedK2 = false;
  listReconciled = false;

  streamOrder = streamOrder === "k1_k2" ? "k2_k1" : "k1_k2";
  if (mountState === "mounted") {
    successKeys = computeOracleKeys();
    listReconciled = true;
  }
};

/**
 * HMR step 1: old module disposes component -> `releaseSharedMount` parks the live cut in BFCache
 * (preserving `activeCutId` on the server with 0 unsubscribe!).
 */
export const hmrBeginReload = () => {
  if (mountState !== "mounted") return;
  lastActionWasSingleEdit = false;
  notifiedK1 = false;
  notifiedK2 = false;
  listReconciled = false;

  hmrCutIdBeforeReload = activeCutId;
  mountState = "hmr_parked";
  parkedCutAlive = true;
  // Old store disposed; pending cells released cleanly
  ownerK1 = false;
  ownerK2 = false;
  cellLocK1 = "none";
  cellLocK2 = "none";
  cellValK1 = 0;
  cellValK2 = 0;
  successKeys = [];
};

/**
 * HMR step 2: new module mounts `useView(...)` -> adopts the parked cut instantaneously
 * (same `activeCutId`, 0 extra server subscribes, synced to latest stream state!).
 */
export const hmrCompleteReload = () => {
  if (mountState !== "hmr_parked") return;
  lastActionWasSingleEdit = false;
  notifiedK1 = false;
  notifiedK2 = false;
  listReconciled = false;

  if (!parkedCutAlive) {
    hmrCutLost = true;
    activeCutId = activeCutId === 1 ? 2 : 1;
  }
  parkedCutAlive = false;
  mountState = "mounted";
  successKeys = computeOracleKeys();
  ownerK1 = statusK1 === "success";
  ownerK2 = statusK2 === "success";
  cellLocK1 = ownerK1 ? "active" : "none";
  cellLocK2 = ownerK2 ? "active" : "none";
  cellValK1 = ownerK1 ? valK1 : 0;
  cellValK2 = ownerK2 ? valK2 : 0;
};

/** Full component unmount (`parkMs: 0`, disposes cut completely) & fresh remount. */
export const fullUnmount = () => {
  if (mountState !== "mounted") return;
  lastActionWasSingleEdit = false;
  notifiedK1 = false;
  notifiedK2 = false;
  listReconciled = false;

  mountState = "unmounted";
  parkedCutAlive = false;
  hmrCutIdBeforeReload = 0;
  ownerK1 = false;
  ownerK2 = false;
  cellLocK1 = "none";
  cellLocK2 = "none";
  cellValK1 = 0;
  cellValK2 = 0;
  successKeys = [];
};

export const freshMount = () => {
  if (mountState !== "unmounted") return;
  lastActionWasSingleEdit = false;
  notifiedK1 = false;
  notifiedK2 = false;
  listReconciled = false;

  activeCutId = activeCutId === 1 ? 2 : 1;
  mountState = "mounted";
  successKeys = computeOracleKeys();
  ownerK1 = statusK1 === "success";
  ownerK2 = statusK2 === "success";
  cellLocK1 = ownerK1 ? "active" : "none";
  cellLocK2 = ownerK2 ? "active" : "none";
  cellValK1 = ownerK1 ? valK1 : 0;
  cellValK2 = ownerK2 ? valK2 : 0;
};

// ---------------------------------------------------------------------------
// Safety Invariants
// ---------------------------------------------------------------------------

/** 1. Lowered `<For each={list.successKeys()}>` + `list.row(id)` always renders the exact unlowered `list.rows()` values in exact order. */
export const LoweredForEquivalence = (): boolean => {
  if (mountState !== "mounted") return true;
  const oracleKeys = computeOracleKeys();
  if (!arraysEqual(successKeys, oracleKeys)) return false;
  for (const k of successKeys) {
    if (k === "k1" && (cellLocK1 !== "active" || cellValK1 !== valK1)) return false;
    if (k === "k2" && (cellLocK2 !== "active" || cellValK2 !== valK2)) return false;
  }
  return true;
};

/** 2. Single-row in-place edit notifies ONLY the edited key's cell (0 sibling notifications, 0 `<For>` list reconciliations). */
export const SingleRowEditIsolation = (): boolean => {
  if (!lastActionWasSingleEdit) return true;
  if (listReconciled) return false;
  if (lastEditedKey === "k1") return notifiedK1 && !notifiedK2;
  return notifiedK2 && !notifiedK1;
};

/** 3. Pre-arrival or delete->re-insert subscribed owners always wake up with the exact stream value when key is `"success"`. */
export const CellWakeupAfterPreArrivalOrReinsert = (): boolean => {
  if (mountState !== "mounted") return true;
  if (ownerK1 && statusK1 === "success" && (cellLocK1 !== "active" || cellValK1 !== valK1)) {
    return false;
  }
  if (ownerK2 && statusK2 === "success" && (cellLocK2 !== "active" || cellValK2 !== valK2)) {
    return false;
  }
  return true;
};

/** 4. HMR hot reload preserves the active live cut (`cutId` unchanged, no cut loss). */
export const HmrPreservesLiveCut = (): boolean => {
  if (hmrCutLost) return false;
  if (mountState === "mounted" && hmrCutIdBeforeReload !== 0) {
    return activeCutId === hmrCutIdBeforeReload && !parkedCutAlive;
  }
  return true;
};

/** 5. No unowned cell ever leaks inside `pendingCells`. */
export const NoPendingCellLeak = (): boolean =>
  (ownerK1 || cellLocK1 !== "pending") && (ownerK2 || cellLocK2 !== "pending");
