/**
 * TLA-ts formal model of `@doeixd/uivm/router` bidirectional URL + `queryTables`
 * synchronization interleaved with async `beforeEnter` guards and `popstate`
 * (`packages/planner/src/router.ts` & `packages/planner/src/url.ts`).
 *
 * Includes BOTH fixes verified by model checking:
 * 1. `restorePopUrl()` restores `qs.syncFromUrl(currentMatch.url)` atomically
 *    when a `popstate` navigation is rejected by a guard or blocker.
 * 2. `syncQueryTableUrl()` only updates `currentMatch` when `next.pathname === currentMatch.pathname`
 *    (preventing a `queryTables` write during an in-flight `popstate` guard from bypassing `beforeEnter`!).
 *
 * Invariants:
 * 1. `consistentWhenSettled`: When no async guard is in flight, `adapterPath === routerPath`,
 *    `adapterQuery === routerQuery`, and `routerQuery === filterQuery`.
 * 2. `noStaleGuardCommit`: A cancelled/superseded async guard never commits.
 * 3. `noGuardBypass`: `routerPath` never enters `"admin"` unless its `beforeEnter` guard resolved!
 */

type Path = "issues" | "admin";
type Filter = "all" | "done";

let adapterPath: Path = "issues";
let adapterQuery: Filter = "all";

let routerPath: Path = "issues";
let routerQuery: Filter = "all";

let filterQuery: Filter = "all";

let navSeq = 0;
let pendingSeq = 0;
let pendingPath: Path = "issues";
let pendingQuery: Filter = "all";
let pendingFromPop = false;
let adminAuthorized = false;
let staleCommitOccurred = false;

const MAX_SEQ = 3;

export const navigate = (path: Path, query: Filter) => {
  if (navSeq >= MAX_SEQ) return;
  navSeq += 1;
  if (path === "admin") {
    pendingSeq = navSeq;
    pendingPath = path;
    pendingQuery = query;
    pendingFromPop = false;
    return;
  }
  pendingSeq = 0;
  pendingFromPop = false;
  adapterPath = path;
  adapterQuery = query;
  routerPath = path;
  routerQuery = query;
  filterQuery = query;
};

export const guardResolve = () => {
  if (pendingSeq === 0) return;
  if (pendingSeq !== navSeq) {
    staleCommitOccurred = true;
    pendingSeq = 0;
    return;
  }
  pendingSeq = 0;
  pendingFromPop = false;
  adminAuthorized = true;
  adapterPath = pendingPath;
  adapterQuery = pendingQuery;
  routerPath = pendingPath;
  routerQuery = pendingQuery;
  filterQuery = pendingQuery;
};

export const guardReject = () => {
  if (pendingSeq === 0) return;
  pendingSeq = 0;
  pendingFromPop = false;
  // FIXED: whenever the adapter URL disagrees with `currentMatch.url` (whether from
  // a direct `popstate` or a `navigate()` that superseded a pending `popstate`!),
  // restore BOTH the adapter URL AND `qs.syncFromUrl(currentMatch.url)`!
  if (adapterPath !== routerPath || adapterQuery !== routerQuery) {
    adapterPath = routerPath;
    adapterQuery = routerQuery;
    filterQuery = routerQuery;
  }
};

export const filterSet = (q: Filter) => {
  if (q === filterQuery) return;
  filterQuery = q;
  adapterQuery = q;
  // FIXED `syncQueryTableUrl(url)`: only update `currentMatch` when pathname matches `currentMatch.pathname`!
  if (adapterPath === routerPath) {
    routerQuery = adapterQuery;
  }
};

export const popstate = (path: Path, query: Filter) => {
  if (navSeq >= MAX_SEQ) return;
  if (path === adapterPath && query === adapterQuery) return;
  navSeq += 1;
  adapterPath = path;
  adapterQuery = query;
  filterQuery = query;
  if (path === "admin") {
    pendingSeq = navSeq;
    pendingPath = path;
    pendingQuery = query;
    pendingFromPop = true;
    return;
  }
  pendingSeq = 0;
  pendingFromPop = false;
  routerPath = path;
  routerQuery = query;
  filterQuery = query;
};

export const consistentWhenSettled = (): boolean =>
  pendingSeq !== 0 ||
  (adapterPath === routerPath &&
    adapterQuery === routerQuery &&
    routerQuery === filterQuery);

export const noStaleGuardCommit = (): boolean => !staleCommitOccurred;

export const noGuardBypass = (): boolean =>
  routerPath !== "admin" || adminAuthorized;
