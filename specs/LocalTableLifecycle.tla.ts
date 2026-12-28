/**
 * TLA-ts formal model of `localTable({ maxRows, ttlMs })` lifecycle in
 * `packages/planner/src/client.ts` (lines 2150-2240, 2600-2700, 3040-3070).
 *
 * Models:
 * - `rows`: active keys in the local collection (`"k1" | "k2" | "k3"`)
 * - `order`: FIFO insertion-order array
 * - `timers`: active TTL timers per key
 *
 * Invariants:
 * 1. `boundedSize`: `rows.size <= MAX_ROWS` always holds.
 * 2. `noOrphanTimers`: every active timer key exists in `rows`.
 * 3. `orderMatchesRows`: `order` has no duplicates and matches `rows` 1-to-1.
 */

type Key = "k1" | "k2" | "k3";
const MAX_ROWS = 2;

let rows: Key[] = [];
let order: Key[] = [];
let timers: Key[] = [];

const has = (arr: Key[], k: Key) => arr.includes(k);
const addUnique = (arr: Key[], k: Key): Key[] => (arr.includes(k) ? arr : [...arr, k]);
const removeKey = (arr: Key[], k: Key): Key[] => arr.filter((x) => x !== k);

export const insert = (k: Key) => {
  if (has(rows, k)) return;
  // `evictLocalMaxRowsBeforeInsert`
  while (order.length >= MAX_ROWS) {
    const oldest = order[0]!;
    order = order.slice(1);
    timers = removeKey(timers, oldest);
    rows = removeKey(rows, oldest);
  }
  rows = addUnique(rows, k);
  order = addUnique(order, k);
  timers = addUnique(timers, k);
};

export const update = (k: Key) => {
  if (!has(rows, k)) return;
  // Reset TTL timer on update
  timers = addUnique(removeKey(timers, k), k);
};

export const del = (k: Key) => {
  if (!has(rows, k)) return;
  rows = removeKey(rows, k);
  order = removeKey(order, k);
  timers = removeKey(timers, k);
};

export const ttlFire = (k: Key) => {
  if (!has(timers, k)) return;
  timers = removeKey(timers, k);
  if (!has(rows, k)) return;
  rows = removeKey(rows, k);
  order = removeKey(order, k);
};

export const resetSession = () => {
  rows = [];
  order = [];
  timers = [];
};

export const boundedSize = (): boolean => rows.length <= MAX_ROWS;
export const noOrphanTimers = (): boolean => timers.every((k) => has(rows, k));
export const orderMatchesRows = (): boolean =>
  order.length === rows.length && order.every((k) => has(rows, k));
