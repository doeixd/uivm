/**
 * Bidirectional bounded cursor windows (`createCursorWindow`, cursor codecs,
 * strict total-order comparators, and live-stream cursor adapters) — Follow-up 6 §7.
 *
 * Semantics:
 * - Strict total order over `[primaryCol, ...tieBreakers]` with explicit null handling.
 * - Cursors are bound to `(sourceId, filter, orderBy, scope, nulls)` so a token from
 *   one query shape or authorization scope is rejected if replayed against another.
 * - `mode: "live-head"` (default) follows inserts at the live head while page 0 is
 *   retained (`hasPrevious() === false`); once earlier pages are evicted by
 *   `retainPages`, the window anchors on its leading boundary cursor until
 *   `loadPrevious()` or `refresh()` returns to the head.
 * - `mode: "anchor"` always anchors on the first visible boundary key so head inserts
 *   never shift the visible viewport until explicitly requested.
 * - Partial windows expose `isPartial() === true` whenever `hasPrevious()` or
 *   `hasNext()` is true so callers never mistake a slice for the full relation.
 */
import {
  AsyncResult,
  clock,
  createLiveValue,
  trackLiveStream,
  type Delta,
  type Entry,
  type LiveStream,
  type LiveValue,
} from "@doeixd/uivm-core";

export type CursorDirection = "forward" | "backward" | "both";
export type SortDirection = "asc" | "desc";
export type NullsOrder = "first" | "last";
export type CursorWindowMode = "live-head" | "anchor";

export interface CursorOrderClause {
  readonly column: string;
  readonly direction: SortDirection;
  readonly nulls: NullsOrder;
}

export interface PaginateConfig<Row extends object = Record<string, any>> {
  /** Number of rows per page (finite integer >= 1). */
  readonly size: number;
  /**
   * Ordered cursor column tuple `[col, ...tieBreakers]`.
   * Must end with a unique tie-breaker (e.g. `"id"`) to guarantee a strict total order.
   */
  readonly cursor: readonly [keyof Row & string, ...(readonly (keyof Row & string)[])];
  /** Allowed traversal directions (default `"both"`). */
  readonly direction?: CursorDirection;
  /** Maximum retained pages in memory (finite integer >= 1; default unbounded). */
  readonly retainPages?: number;
  /** Null sort placement (default `"first"`). */
  readonly nulls?: NullsOrder;
  /** Window anchoring mode (default `"live-head"`). */
  readonly mode?: CursorWindowMode;
}

export interface WindowConfig {
  /** Maximum retained pages in memory (finite integer >= 1). */
  readonly retainPages?: number;
  /** Window anchoring mode (default `"live-head"`). */
  readonly mode?: CursorWindowMode;
}

export interface CursorBindingDescriptor {
  readonly sourceId: string;
  readonly filter?: Readonly<Record<string, unknown>>;
  readonly orderBy: readonly CursorOrderClause[];
  readonly scope?: string;
}

export interface CursorToken {
  readonly __ivmCursor: true;
  /** Deterministic binding hash tying this cursor to source, filter, ordering, and scope. */
  readonly binding: string;
  /** Ordered tuple of column values matching `orderBy` / `cursor` columns. */
  readonly values: readonly unknown[];
}

export interface CursorPageRequest {
  readonly direction: "initial" | "next" | "previous";
  readonly cursor?: CursorToken;
  readonly limit: number;
  readonly signal: AbortSignal;
  readonly generation: number;
}

export interface CursorPageResult<Row extends object> {
  readonly rows: readonly Row[];
  readonly hasMore: boolean;
  readonly watermark?: bigint;
  /** Optional per-page live subscription cleanup called when this page is evicted or disposed. */
  readonly dispose?: () => void;
}

export type CursorLiveChange<Row extends object> =
  | { readonly type: "upsert"; readonly key?: string; readonly row: Row }
  | { readonly type: "delete"; readonly key: string };

export interface CursorWindowOptions<Row extends object> {
  readonly paginate: PaginateConfig<Row>;
  /** Full ordering clauses (if omitted, derived from `paginate.cursor` ascending). */
  readonly orderBy?: ReadonlyArray<readonly [keyof Row & string, SortDirection?] | CursorOrderClause>;
  /** Primary key extractor (defaults to `String((row as any).id)`). */
  readonly getKey?: (row: Readonly<Row>) => string;
  /** Logical binding identity for cursor validation (filter + ordering + scope). */
  readonly binding?: {
    readonly sourceId?: string;
    readonly filter?: Readonly<Record<string, unknown>>;
    readonly scope?: string;
  };
  /** Async or sync page loader returning rows in window order and a `hasMore` flag. */
  readonly fetchPage: (
    request: CursorPageRequest,
  ) => CursorPageResult<Row> | Promise<CursorPageResult<Row>>;
  /**
   * Optional live change subscription. Changes emitted here are reconciled into the
   * retained window without duplicates or scroll jumps.
   */
  readonly subscribeChanges?: (
    listener: (changes: readonly CursorLiveChange<Row>[]) => void,
  ) => () => void;
  /** Automatically trigger the initial page load on creation (default `true`). */
  readonly autoLoad?: boolean;
}

export interface CursorWindow<Row extends object = Record<string, any>> {
  readonly rows: LiveStream<Row> & {
    values(): readonly Row[];
    value(key: string): Row | undefined;
    dispose(): void;
  };
  /** Auto-tracked array of visible rows in strict window order. */
  values(): readonly Row[];
  /** Auto-tracked visible row by primary key (or `undefined`). */
  value(key: string): Row | undefined;
  /** Live count of visible rows currently in the bounded window. */
  readonly count: LiveValue<number>;
  /** True when additional rows exist after the current window tail. */
  readonly hasNext: LiveValue<boolean>;
  /** True when additional rows exist before the current window head. */
  readonly hasPrevious: LiveValue<boolean>;
  /** True while `loadNext()` is in flight. */
  readonly loadingNext: LiveValue<boolean>;
  /** True while `loadPrevious()` is in flight. */
  readonly loadingPrevious: LiveValue<boolean>;
  /** True while the initial load or `refresh()` is in flight. */
  readonly loading: LiveValue<boolean>;
  /** True whenever the window is a partial slice (`hasNext() || hasPrevious()`). */
  readonly isPartial: LiveValue<boolean>;
  /** Active window anchoring mode (`"live-head"` or `"anchor"`). */
  readonly mode: CursorWindowMode;
  /** Canonical cursor binding key (source + filter + ordering + scope). */
  readonly bindingKey: string;
  /** Current number of retained pages (always `<= retainPages`). */
  retainedPages(): number;
  /** Leading boundary cursor of the current window (if non-empty). */
  startCursor(): CursorToken | undefined;
  /** Trailing boundary cursor of the current window (if non-empty). */
  endCursor(): CursorToken | undefined;
  /** Ready promise for the current initial/refresh load. */
  ready(): Promise<void>;
  /** Load the next page after `endCursor()`. Returns `true` if a page was applied. */
  loadNext(): Promise<boolean>;
  /** Load the previous page before `startCursor()`. Returns `true` if a page was applied. */
  loadPrevious(): Promise<boolean>;
  /** Abort in-flight requests, bump generation, and reload from the head. */
  refresh(): Promise<void>;
  /** Apply live row mutations directly into the bounded window. */
  applyChanges(changes: readonly CursorLiveChange<Row>[]): void;
  /** Abort in-flight loads, release all retained page subscriptions, and dispose. */
  dispose(): void;
}

// ---------------------------------------------------------------------------
// Deterministic serialization & cursor binding
// ---------------------------------------------------------------------------

function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  const t = typeof value;
  if (t === "number") {
    if (Number.isNaN(value)) return '"__NaN__"';
    if (!Number.isFinite(value)) return value === Infinity ? '"__Inf__"' : '"__-Inf__"';
    return JSON.stringify(value);
  }
  if (t === "bigint") return JSON.stringify(`__bigint:${String(value)}`);
  if (t === "string" || t === "boolean") return JSON.stringify(value);
  if (value instanceof Date) return JSON.stringify(`__date:${value.toISOString()}`);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (t === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const parts: string[] = [];
    for (const k of keys) {
      if (obj[k] === undefined) continue;
      parts.push(`${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
    }
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(String(value));
}

export function computeCursorBindingKey(descriptor: CursorBindingDescriptor): string {
  return canonicalJson({
    sourceId: descriptor.sourceId,
    filter: descriptor.filter ?? {},
    orderBy: descriptor.orderBy.map((c) => [c.column, c.direction, c.nulls]),
    scope: descriptor.scope ?? "public",
  });
}

// ---------------------------------------------------------------------------
// Strict total-order validation & comparison
// ---------------------------------------------------------------------------

export function validatePaginateConfig<Row extends object>(
  config: PaginateConfig<Row>,
): PaginateConfig<Row> {
  if (!config || typeof config !== "object") {
    throw new TypeError("paginate() requires a configuration object.");
  }
  if (!Number.isFinite(config.size) || !Number.isInteger(config.size) || config.size < 1) {
    throw new RangeError(`paginate.size must be a finite integer >= 1 (received ${String(config.size)}).`);
  }
  if (!Array.isArray(config.cursor) || config.cursor.length === 0) {
    throw new Error("paginate.cursor must be a non-empty tuple of column names ending in a unique tie-breaker.");
  }
  const seen = new Set<string>();
  for (const col of config.cursor) {
    if (typeof col !== "string" || col.length === 0) {
      throw new Error("paginate.cursor columns must be non-empty strings.");
    }
    if (seen.has(col)) {
      throw new Error(`paginate.cursor contains duplicate column "${col}".`);
    }
    seen.add(col);
  }
  if (config.retainPages !== undefined) {
    if (
      !Number.isFinite(config.retainPages) ||
      !Number.isInteger(config.retainPages) ||
      config.retainPages < 1
    ) {
      throw new RangeError(
        `paginate.retainPages must be a finite integer >= 1 (received ${String(config.retainPages)}).`,
      );
    }
  }
  if (
    config.direction !== undefined &&
    config.direction !== "forward" &&
    config.direction !== "backward" &&
    config.direction !== "both"
  ) {
    throw new Error(`Invalid paginate.direction "${String(config.direction)}".`);
  }
  return config;
}

export function resolveCursorOrderClauses<Row extends object>(
  paginate: PaginateConfig<Row>,
  orderBy?: ReadonlyArray<readonly [string, SortDirection?] | CursorOrderClause>,
): readonly CursorOrderClause[] {
  const defaultNulls: NullsOrder = paginate.nulls ?? "first";
  const orderMap = new Map<string, CursorOrderClause>();
  const normalizedOrder: CursorOrderClause[] = [];
  for (const item of orderBy ?? []) {
    if (Array.isArray(item)) {
      const clause: CursorOrderClause = {
        column: item[0],
        direction: item[1] === "desc" ? "desc" : "asc",
        nulls: defaultNulls,
      };
      normalizedOrder.push(clause);
      orderMap.set(clause.column, clause);
    } else {
      const clause: CursorOrderClause = {
        column: (item as CursorOrderClause).column,
        direction: (item as CursorOrderClause).direction === "desc" ? "desc" : "asc",
        nulls: (item as CursorOrderClause).nulls ?? defaultNulls,
      };
      normalizedOrder.push(clause);
      orderMap.set(clause.column, clause);
    }
  }

  // If explicit orderBy is provided, verify the cursor tuple matches its columns in order
  if (normalizedOrder.length > 0) {
    if (normalizedOrder.length > paginate.cursor.length) {
      throw new Error(
        `paginate.cursor [${paginate.cursor.join(", ")}] must cover every orderBy column [${normalizedOrder.map((c) => c.column).join(", ")}].`,
      );
    }
    for (let i = 0; i < normalizedOrder.length; i++) {
      if (normalizedOrder[i]!.column !== paginate.cursor[i]) {
        throw new Error(
          `paginate.cursor column "${paginate.cursor[i]}" at index ${i} does not match orderBy column "${normalizedOrder[i]!.column}".`,
        );
      }
    }
  }

  return paginate.cursor.map((col) => {
    const existing = orderMap.get(col);
    return existing ?? { column: col, direction: "asc", nulls: defaultNulls };
  });
}

function isNullish(v: unknown): boolean {
  return v === null || v === undefined;
}

/**
 * Deterministic scalar comparison with explicit null placement (`nulls: "first" | "last"`).
 */
export function compareScalarValues(
  a: unknown,
  b: unknown,
  direction: SortDirection = "asc",
  nulls: NullsOrder = "first",
): number {
  const aNull = isNullish(a);
  const bNull = isNullish(b);
  if (aNull && bNull) return 0;
  if (aNull) return nulls === "first" ? -1 : 1;
  if (bNull) return nulls === "first" ? 1 : -1;

  let cmp = 0;
  if (a instanceof Date && b instanceof Date) {
    const ta = a.getTime();
    const tb = b.getTime();
    cmp = ta < tb ? -1 : ta > tb ? 1 : 0;
  } else if (typeof a === "number" && typeof b === "number") {
    const aNaN = Number.isNaN(a);
    const bNaN = Number.isNaN(b);
    if (aNaN && bNaN) cmp = 0;
    else if (aNaN) cmp = -1;
    else if (bNaN) cmp = 1;
    else cmp = a < b ? -1 : a > b ? 1 : 0;
  } else if (typeof a === "bigint" && typeof b === "bigint") {
    cmp = a < b ? -1 : a > b ? 1 : 0;
  } else if (typeof a === "boolean" && typeof b === "boolean") {
    cmp = a === b ? 0 : a ? 1 : -1;
  } else if (typeof a === "string" && typeof b === "string") {
    cmp = a < b ? -1 : a > b ? 1 : 0;
  } else {
    const sa = String(a);
    const sb = String(b);
    cmp = sa < sb ? -1 : sa > sb ? 1 : 0;
  }

  return direction === "desc" ? -cmp : cmp;
}

export function extractCursorValues(
  row: Readonly<Record<string, unknown>>,
  clauses: readonly CursorOrderClause[],
): readonly unknown[] {
  return clauses.map((c) => row[c.column]);
}

export function compareCursorTuples(
  a: readonly unknown[],
  b: readonly unknown[],
  clauses: readonly CursorOrderClause[],
): number {
  for (let i = 0; i < clauses.length; i++) {
    const clause = clauses[i]!;
    const cmp = compareScalarValues(a[i], b[i], clause.direction, clause.nulls);
    if (cmp !== 0) return cmp;
  }
  return 0;
}

export function compareRowsByCursor<Row extends object>(
  a: Readonly<Row>,
  b: Readonly<Row>,
  clauses: readonly CursorOrderClause[],
): number {
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  for (let i = 0; i < clauses.length; i++) {
    const clause = clauses[i]!;
    const cmp = compareScalarValues(
      recA[clause.column],
      recB[clause.column],
      clause.direction,
      clause.nulls,
    );
    if (cmp !== 0) return cmp;
  }
  return 0;
}

export function makeCursorToken(
  binding: string,
  values: readonly unknown[],
): CursorToken {
  return {
    __ivmCursor: true,
    binding,
    values: [...values],
  };
}

export function encodeCursorToken(token: CursorToken): string {
  return JSON.stringify({ b: token.binding, v: token.values });
}

export function decodeCursorToken(encoded: string, expectedBinding: string): CursorToken {
  let parsed: unknown;
  try {
    parsed = JSON.parse(encoded);
  } catch {
    throw new Error("Invalid cursor token: malformed JSON.");
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof (parsed as { b?: unknown }).b !== "string" ||
    !Array.isArray((parsed as { v?: unknown }).v)
  ) {
    throw new Error("Invalid cursor token structure.");
  }
  const token = makeCursorToken(
    (parsed as { b: string }).b,
    (parsed as { v: unknown[] }).v,
  );
  assertCursorBinding(token, expectedBinding);
  return token;
}

export function assertCursorBinding(token: CursorToken, expectedBinding: string): void {
  if (token.binding !== expectedBinding) {
    throw new Error(
      `Cursor binding mismatch: cursor was created for a different filter, ordering, or scope.`,
    );
  }
}

// ---------------------------------------------------------------------------
// Reference slice helper (also powers in-memory / LiveStream cursor loaders)
// ---------------------------------------------------------------------------

export function sliceRowsByCursor<Row extends object>(
  allRows: readonly Row[],
  clauses: readonly CursorOrderClause[],
  request: {
    readonly direction: "initial" | "next" | "previous";
    readonly cursor?: CursorToken;
    readonly limit: number;
    readonly expectedBinding?: string;
  },
): { readonly rows: readonly Row[]; readonly hasMore: boolean } {
  if (request.cursor && request.expectedBinding) {
    assertCursorBinding(request.cursor, request.expectedBinding);
  }
  const sorted = [...allRows].sort((a, b) => compareRowsByCursor(a, b, clauses));
  const limit = Math.max(1, Math.floor(request.limit));

  if (request.direction === "initial" || !request.cursor) {
    const hasMore = sorted.length > limit;
    return { rows: sorted.slice(0, limit), hasMore };
  }

  const cursorVals = request.cursor.values;
  if (request.direction === "next") {
    const after = sorted.filter(
      (row) =>
        compareCursorTuples(
          extractCursorValues(row as Record<string, unknown>, clauses),
          cursorVals,
          clauses,
        ) > 0,
    );
    const hasMore = after.length > limit;
    return { rows: after.slice(0, limit), hasMore };
  }

  // Backward: take the `limit` rows immediately preceding `cursorVals` in window order
  const before = sorted.filter(
    (row) =>
      compareCursorTuples(
        extractCursorValues(row as Record<string, unknown>, clauses),
        cursorVals,
        clauses,
      ) < 0,
  );
  const hasMore = before.length > limit;
  const rows = before.length > limit ? before.slice(before.length - limit) : before;
  return { rows, hasMore };
}

// ---------------------------------------------------------------------------
// Bidirectional bounded cursor window runtime
// ---------------------------------------------------------------------------

interface RetainedPage<Row extends object> {
  readonly id: number;
  readonly rows: Map<string, Row>;
  dispose?: () => void;
}

export function createCursorWindow<Row extends object>(
  options: CursorWindowOptions<Row>,
): CursorWindow<Row> {
  const paginate = validatePaginateConfig(options.paginate);
  const clauses = resolveCursorOrderClauses(paginate, options.orderBy);
  const direction: CursorDirection = paginate.direction ?? "both";
  const retainPages = paginate.retainPages ?? Number.POSITIVE_INFINITY;
  const mode: CursorWindowMode = paginate.mode ?? "live-head";
  const getKey =
    options.getKey ?? ((row: Readonly<Row>) => String((row as Record<string, unknown>).id));

  const bindingKey = computeCursorBindingKey({
    sourceId: options.binding?.sourceId ?? "window",
    filter: options.binding?.filter,
    orderBy: clauses,
    scope: options.binding?.scope,
  });

  let pages: RetainedPage<Row>[] = [];
  let pageSeq = 0;
  let generation = 0;
  let disposed = false;
  let watermark = 0n;

  let orderedKeys: string[] = [];
  const exposed = new Map<string, Entry<Row, unknown>>();
  const keyToRow = new Map<string, Row>();
  let orderVer = 0;

  let hasNextVal = false;
  let hasPrevVal = false;
  let loadingNextVal = false;
  let loadingPrevVal = false;
  let loadingVal = false;

  // Retained boundary anchors in case an edge row is deleted while page is empty
  let headAnchorTuple: readonly unknown[] | undefined;
  let tailAnchorTuple: readonly unknown[] | undefined;

  let activeInitialCtrl: AbortController | undefined;
  let activeNextCtrl: AbortController | undefined;
  let activePrevCtrl: AbortController | undefined;
  let initialReadyPromise: Promise<void> = Promise.resolve();

  const rowListeners = new Set<(deltas: readonly Delta<Row, unknown>[]) => void>();
  const countListeners = new Set<(v: number) => void>();
  const hasNextListeners = new Set<(v: boolean) => void>();
  const hasPrevListeners = new Set<(v: boolean) => void>();
  const loadingNextListeners = new Set<(v: boolean) => void>();
  const loadingPrevListeners = new Set<(v: boolean) => void>();
  const loadingListeners = new Set<(v: boolean) => void>();
  const partialListeners = new Set<(v: boolean) => void>();

  let lastCount = 0;
  let lastPartial = false;

  const notifyBool = (listeners: Set<(v: boolean) => void>, value: boolean) => {
    for (const l of [...listeners]) l(value);
  };

  const syncPartial = () => {
    const nextPartial = !disposed && (hasNextVal || hasPrevVal);
    if (nextPartial !== lastPartial) {
      lastPartial = nextPartial;
      notifyBool(partialListeners, nextPartial);
    }
  };

  const setHasNext = (v: boolean) => {
    const effective = direction === "backward" ? false : v;
    if (hasNextVal === effective) return;
    hasNextVal = effective;
    notifyBool(hasNextListeners, effective);
    syncPartial();
  };

  const setHasPrev = (v: boolean) => {
    const effective = direction === "forward" ? false : v;
    if (hasPrevVal === effective) return;
    hasPrevVal = effective;
    notifyBool(hasPrevListeners, effective);
    syncPartial();
  };

  const setLoadingNext = (v: boolean) => {
    if (loadingNextVal === v) return;
    loadingNextVal = v;
    notifyBool(loadingNextListeners, v);
  };

  const setLoadingPrev = (v: boolean) => {
    if (loadingPrevVal === v) return;
    loadingPrevVal = v;
    notifyBool(loadingPrevListeners, v);
  };

  const setLoading = (v: boolean) => {
    if (loadingVal === v) return;
    loadingVal = v;
    notifyBool(loadingListeners, v);
  };

  const disposePages = (toDispose: readonly RetainedPage<Row>[]) => {
    for (const p of toDispose) {
      try {
        p.dispose?.();
      } catch {
        /* ignore */
      }
    }
  };

  const recompute = (emit: boolean) => {
    if (disposed) return;

    // Deduplicate across retained pages (later page wins on overlapping key)
    const merged = new Map<string, Row>();
    for (const page of pages) {
      for (const [k, row] of page.rows) {
        merged.set(k, row);
      }
    }

    const sortedEntries = [...merged.entries()].sort((a, b) =>
      compareRowsByCursor(a[1], b[1], clauses),
    );

    const nextKeys: string[] = [];
    const nextRows = new Map<string, Row>();
    for (const [k, row] of sortedEntries) {
      nextKeys.push(k);
      nextRows.set(k, row);
    }

    if (sortedEntries.length > 0) {
      headAnchorTuple = extractCursorValues(
        sortedEntries[0]![1] as Record<string, unknown>,
        clauses,
      );
      tailAnchorTuple = extractCursorValues(
        sortedEntries[sortedEntries.length - 1]![1] as Record<string, unknown>,
        clauses,
      );
    }

    const deltas: Delta<Row, unknown>[] = [];
    const clk = clock(watermark, 0);

    let orderChanged = nextKeys.length !== orderedKeys.length;
    if (!orderChanged) {
      for (let i = 0; i < nextKeys.length; i++) {
        if (nextKeys[i] !== orderedKeys[i]) {
          orderChanged = true;
          break;
        }
      }
    }

    for (const [k, prevEntry] of exposed) {
      if (!nextRows.has(k)) {
        exposed.delete(k);
        keyToRow.delete(k);
        deltas.push({ path: [k], value: prevEntry, weight: -1, clock: clk });
      }
    }
    for (const [k, row] of nextRows) {
      const prevRow = keyToRow.get(k);
      if (prevRow !== row) {
        const prevEntry = exposed.get(k);
        const nextEntry = AsyncResult.success(row, { waiting: false }) as Entry<Row, unknown>;
        keyToRow.set(k, row);
        exposed.set(k, nextEntry);
        if (prevEntry) {
          deltas.push({ path: [k], value: prevEntry, weight: -1, clock: clk });
        }
        deltas.push({ path: [k], value: nextEntry, weight: 1, clock: clk });
      }
    }

    orderedKeys = nextKeys;
    if (orderChanged) orderVer++;

    if (!emit) {
      lastCount = exposed.size;
      return;
    }
    if (deltas.length > 0) {
      for (const l of [...rowListeners]) l(deltas);
    }
    if (exposed.size !== lastCount) {
      lastCount = exposed.size;
      for (const l of [...countListeners]) l(lastCount);
    }
  };

  const removeKeyFromPages = (key: string): boolean => {
    let removed = false;
    for (const page of pages) {
      if (page.rows.delete(key)) removed = true;
    }
    return removed;
  };

  const applyChanges = (changes: readonly CursorLiveChange<Row>[]) => {
    if (disposed || changes.length === 0) return;

    let changed = false;
    for (const ch of changes) {
      if (ch.type === "delete") {
        if (removeKeyFromPages(ch.key)) changed = true;
        continue;
      }

      const row = ch.row;
      const key = ch.key ?? getKey(row);
      const tuple = extractCursorValues(row as Record<string, unknown>, clauses);

      const lowerBound =
        hasPrevVal || mode === "anchor" ? headAnchorTuple : undefined;
      const upperBound = hasNextVal ? tailAnchorTuple : undefined;

      const afterLower =
        lowerBound === undefined || compareCursorTuples(tuple, lowerBound, clauses) >= 0;
      const beforeUpper =
        upperBound === undefined || compareCursorTuples(tuple, upperBound, clauses) <= 0;

      const existed = removeKeyFromPages(key);

      if (afterLower && beforeUpper) {
        if (pages.length === 0) {
          pages.push({ id: ++pageSeq, rows: new Map() });
        }
        // Place into the page whose sort range matches (or first/last page)
        let targetPage = pages[0]!;
        for (let i = 0; i < pages.length; i++) {
          const p = pages[i]!;
          if (p.rows.size === 0) continue;
          let maxInPage: Row | undefined;
          for (const r of p.rows.values()) {
            if (!maxInPage || compareRowsByCursor(r, maxInPage, clauses) > 0) {
              maxInPage = r;
            }
          }
          if (maxInPage && compareRowsByCursor(row, maxInPage, clauses) <= 0) {
            targetPage = p;
            break;
          }
          targetPage = p;
        }
        targetPage.rows.set(key, row);
        changed = true;
      } else {
        if (existed) changed = true;
        if (!afterLower && direction !== "forward") {
          setHasPrev(true);
        }
        if (!beforeUpper && direction !== "backward") {
          setHasNext(true);
        }
      }
    }

    if (changed) {
      watermark += 1n;
      recompute(true);
    }
  };

  const makePageFromResult = (res: CursorPageResult<Row>): RetainedPage<Row> => {
    const map = new Map<string, Row>();
    for (const row of res.rows) {
      map.set(getKey(row), row);
    }
    return {
      id: ++pageSeq,
      rows: map,
      ...(res.dispose ? { dispose: res.dispose } : {}),
    };
  };

  const loadInitial = async (): Promise<void> => {
    if (disposed) return;
    activeInitialCtrl?.abort();
    activeNextCtrl?.abort();
    activePrevCtrl?.abort();
    setLoadingNext(false);
    setLoadingPrev(false);

    const myGen = ++generation;
    const ctrl = new AbortController();
    activeInitialCtrl = ctrl;
    setLoading(true);

    try {
      const res = await options.fetchPage({
        direction: "initial",
        limit: paginate.size,
        signal: ctrl.signal,
        generation: myGen,
      });
      if (disposed || ctrl.signal.aborted || myGen !== generation) {
        try {
          res.dispose?.();
        } catch {
          /* ignore */
        }
        return;
      }
      const oldPages = pages;
      pages = [makePageFromResult(res)];
      disposePages(oldPages);
      if (res.watermark !== undefined) watermark = res.watermark;
      headAnchorTuple = undefined;
      tailAnchorTuple = undefined;
      setHasPrev(false);
      setHasNext(res.hasMore);
      recompute(true);
    } finally {
      if (activeInitialCtrl === ctrl) {
        activeInitialCtrl = undefined;
        setLoading(false);
      }
    }
  };

  const startCursor = (): CursorToken | undefined => {
    if (orderedKeys.length > 0) {
      const firstRow = keyToRow.get(orderedKeys[0]!);
      if (firstRow) {
        return makeCursorToken(
          bindingKey,
          extractCursorValues(firstRow as Record<string, unknown>, clauses),
        );
      }
    }
    return headAnchorTuple ? makeCursorToken(bindingKey, headAnchorTuple) : undefined;
  };

  const endCursor = (): CursorToken | undefined => {
    if (orderedKeys.length > 0) {
      const lastRow = keyToRow.get(orderedKeys[orderedKeys.length - 1]!);
      if (lastRow) {
        return makeCursorToken(
          bindingKey,
          extractCursorValues(lastRow as Record<string, unknown>, clauses),
        );
      }
    }
    return tailAnchorTuple ? makeCursorToken(bindingKey, tailAnchorTuple) : undefined;
  };

  const loadNext = async (): Promise<boolean> => {
    if (disposed || direction === "backward" || !hasNextVal) return false;
    const cursor = endCursor();
    if (!cursor) return false;

    activeNextCtrl?.abort();
    const myGen = generation;
    const ctrl = new AbortController();
    activeNextCtrl = ctrl;
    setLoadingNext(true);

    try {
      const res = await options.fetchPage({
        direction: "next",
        cursor,
        limit: paginate.size,
        signal: ctrl.signal,
        generation: myGen,
      });
      if (disposed || ctrl.signal.aborted || myGen !== generation) {
        try {
          res.dispose?.();
        } catch {
          /* ignore */
        }
        return false;
      }
      if (res.watermark !== undefined) watermark = res.watermark;
      if (res.rows.length === 0) {
        try {
          res.dispose?.();
        } catch {
          /* ignore */
        }
        setHasNext(false);
        return false;
      }

      // Deduplicate any keys already held by earlier retained pages
      const existingKeys = new Set(keyToRow.keys());
      const page = makePageFromResult({
        ...res,
        rows: res.rows.filter((r) => !existingKeys.has(getKey(r))),
      });
      pages.push(page);

      let evictedHead = false;
      while (pages.length > retainPages) {
        const dropped = pages.shift()!;
        disposePages([dropped]);
        evictedHead = true;
      }
      if (evictedHead && direction !== "forward") {
        setHasPrev(true);
      }
      setHasNext(res.hasMore);
      recompute(true);
      return true;
    } finally {
      if (activeNextCtrl === ctrl) {
        activeNextCtrl = undefined;
        setLoadingNext(false);
      }
    }
  };

  const loadPrevious = async (): Promise<boolean> => {
    if (disposed || direction === "forward" || !hasPrevVal) return false;
    const cursor = startCursor();
    if (!cursor) return false;

    activePrevCtrl?.abort();
    const myGen = generation;
    const ctrl = new AbortController();
    activePrevCtrl = ctrl;
    setLoadingPrev(true);

    try {
      const res = await options.fetchPage({
        direction: "previous",
        cursor,
        limit: paginate.size,
        signal: ctrl.signal,
        generation: myGen,
      });
      if (disposed || ctrl.signal.aborted || myGen !== generation) {
        try {
          res.dispose?.();
        } catch {
          /* ignore */
        }
        return false;
      }
      if (res.watermark !== undefined) watermark = res.watermark;
      if (res.rows.length === 0) {
        try {
          res.dispose?.();
        } catch {
          /* ignore */
        }
        setHasPrev(false);
        return false;
      }

      const existingKeys = new Set(keyToRow.keys());
      const page = makePageFromResult({
        ...res,
        rows: res.rows.filter((r) => !existingKeys.has(getKey(r))),
      });
      pages.unshift(page);

      let evictedTail = false;
      while (pages.length > retainPages) {
        const dropped = pages.pop()!;
        disposePages([dropped]);
        evictedTail = true;
      }
      if (evictedTail && direction !== "backward") {
        setHasNext(true);
      }
      setHasPrev(res.hasMore);
      recompute(true);
      return true;
    } finally {
      if (activePrevCtrl === ctrl) {
        activePrevCtrl = undefined;
        setLoadingPrev(false);
      }
    }
  };

  const refresh = async (): Promise<void> => {
    initialReadyPromise = loadInitial();
    await initialReadyPromise;
  };

  const unsubLive = options.subscribeChanges?.((changes) => applyChanges(changes));

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    generation++;
    activeInitialCtrl?.abort();
    activeNextCtrl?.abort();
    activePrevCtrl?.abort();
    try {
      unsubLive?.();
    } catch {
      /* ignore */
    }
    disposePages(pages);
    pages = [];
    exposed.clear();
    keyToRow.clear();
    orderedKeys = [];
    rowListeners.clear();
    countListeners.clear();
    hasNextListeners.clear();
    hasPrevListeners.clear();
    loadingNextListeners.clear();
    loadingPrevListeners.clear();
    loadingListeners.clear();
    partialListeners.clear();
  };

  const rowsStream: LiveStream<Row> & {
    values(): readonly Row[];
    value(key: string): Row | undefined;
    dispose(): void;
    orderVersion(): number;
  } = Object.assign(
    {
      keys: () => {
        trackLiveStream(rowsStream);
        return disposed ? [] : [...orderedKeys];
      },
      get: (key: string) => {
        trackLiveStream(rowsStream);
        return disposed ? undefined : exposed.get(key);
      },
      entries: () => {
        trackLiveStream(rowsStream);
        const out = new Map<string, Entry<Row, unknown>>();
        if (disposed) return out;
        for (const k of orderedKeys) {
          const e = exposed.get(k);
          if (e) out.set(k, e);
        }
        return out;
      },
      values: () => {
        trackLiveStream(rowsStream);
        if (disposed) return [];
        const out: Row[] = [];
        for (const k of orderedKeys) {
          const r = keyToRow.get(k);
          if (r !== undefined) out.push(r);
        }
        return out;
      },
      value: (key: string) => {
        trackLiveStream(rowsStream);
        return disposed ? undefined : keyToRow.get(key);
      },
      subscribe: (l: (deltas: readonly Delta<Row, unknown>[]) => void) => {
        rowListeners.add(l);
        return () => rowListeners.delete(l);
      },
      dispose,
    },
    { orderVersion: () => orderVer },
  );

  const count = createLiveValue<number>(
    () => (disposed ? 0 : exposed.size),
    (l) => {
      countListeners.add(l);
      return () => countListeners.delete(l);
    },
  );
  const hasNext = createLiveValue<boolean>(
    () => (disposed ? false : hasNextVal),
    (l) => {
      hasNextListeners.add(l);
      return () => hasNextListeners.delete(l);
    },
  );
  const hasPrevious = createLiveValue<boolean>(
    () => (disposed ? false : hasPrevVal),
    (l) => {
      hasPrevListeners.add(l);
      return () => hasPrevListeners.delete(l);
    },
  );
  const loadingNext = createLiveValue<boolean>(
    () => (disposed ? false : loadingNextVal),
    (l) => {
      loadingNextListeners.add(l);
      return () => loadingNextListeners.delete(l);
    },
  );
  const loadingPrevious = createLiveValue<boolean>(
    () => (disposed ? false : loadingPrevVal),
    (l) => {
      loadingPrevListeners.add(l);
      return () => loadingPrevListeners.delete(l);
    },
  );
  const loading = createLiveValue<boolean>(
    () => (disposed ? false : loadingVal),
    (l) => {
      loadingListeners.add(l);
      return () => loadingListeners.delete(l);
    },
  );
  const isPartial = createLiveValue<boolean>(
    () => !disposed && (hasNextVal || hasPrevVal),
    (l) => {
      partialListeners.add(l);
      return () => partialListeners.delete(l);
    },
  );

  if (options.autoLoad !== false) {
    initialReadyPromise = loadInitial();
  }

  return {
    rows: rowsStream,
    values: () => rowsStream.values(),
    value: (key: string) => rowsStream.value(key),
    count,
    hasNext,
    hasPrevious,
    loadingNext,
    loadingPrevious,
    loading,
    isPartial,
    mode,
    bindingKey,
    retainedPages: () => (disposed ? 0 : pages.length),
    startCursor,
    endCursor,
    ready: () => initialReadyPromise,
    loadNext,
    loadPrevious,
    refresh,
    applyChanges,
    dispose,
  };
}

/**
 * Wraps any reactive `LiveStream<Row>` (e.g. a `MountedView.rows`) as a bidirectional
 * bounded `CursorWindow<Row>` with automatic live delta reconciliation.
 */
export function createCursorWindowFromStream<Row extends object>(
  stream: LiveStream<Row> & { values?: () => readonly Row[] },
  options: Omit<CursorWindowOptions<Row>, "fetchPage" | "subscribeChanges">,
): CursorWindow<Row> {
  const paginate = validatePaginateConfig(options.paginate);
  const clauses = resolveCursorOrderClauses(paginate, options.orderBy);
  const bindingKey = computeCursorBindingKey({
    sourceId: options.binding?.sourceId ?? "stream",
    filter: options.binding?.filter,
    orderBy: clauses,
    scope: options.binding?.scope,
  });

  const readAll = (): Row[] => {
    if (typeof stream.values === "function") return [...stream.values()];
    const out: Row[] = [];
    for (const key of stream.keys()) {
      const entry = stream.get(key);
      if (entry && AsyncResult.isSuccess(entry)) out.push(entry.value);
    }
    return out;
  };

  return createCursorWindow<Row>({
    ...options,
    paginate,
    orderBy: clauses,
    fetchPage: (req) =>
      sliceRowsByCursor(readAll(), clauses, {
        direction: req.direction,
        cursor: req.cursor,
        limit: req.limit,
        expectedBinding: bindingKey,
      }),
    subscribeChanges: (listener) =>
      stream.subscribe((deltas) => {
        const net = new Map<string, { weight: number; row?: Row }>();
        for (const d of deltas) {
          const key = String(d.path[0] ?? "");
          if (!key) continue;
          let rec = net.get(key);
          if (!rec) net.set(key, (rec = { weight: 0 }));
          rec.weight += d.weight;
          if (d.weight > 0 && AsyncResult.isSuccess(d.value)) {
            rec.row = d.value.value;
          }
        }
        const changes: CursorLiveChange<Row>[] = [];
        for (const [key, rec] of net) {
          if (rec.weight >= 0 && rec.row !== undefined) {
            changes.push({ type: "upsert", key, row: rec.row });
          } else if (rec.weight < 0) {
            changes.push({ type: "delete", key });
          }
        }
        if (changes.length > 0) listener(changes);
      }),
  });
}
