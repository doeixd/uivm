/**
 * Unified `view(...)` builder (Follow-up 2):
 * 1. Relational view with typed parameter expression references (`p.projectId`)
 *    that lowers cleanly to `defineView(...)` + `$params` join before `.where()`/`.limit()`.
 * 2. Shared local refinement (`view(name, { from: parentView, state?, with?, filter?, map? })`)
 *    lowering directly to `defineDerivedView(...)`.
 * 3. Owner-scoped bound refinement (`view({ from: mountedView, state?, filter?, map? })`)
 *    accepting plain accessors (e.g. Solid signals) alongside UIVM singletons without
 *    registering a global view.
 */
import {
  AsyncResult,
  clock,
  createLiveValue,
  mapEntry,
  matchesFilter,
  observeReactive,
  trackLiveStream,
  type Delta,
  type Entry,
  type LiveStream,
  type LiveValue,
} from "@doeixd/uivm-core";
import {
  Query,
  eq,
  type InitialQueryBuilder,
  type QueryBuilder,
} from "@tanstack/db";
import type { MountedView, MountStats, SingletonHandle } from "./client.js";
import {
  defineDerivedValue,
  defineDerivedView,
  isDerivedView,
  type DerivedContext,
  type DerivedViewDef,
} from "./derived.js";
import type { WireProjection } from "./plan.js";
import {
  defineView,
  type BoundCollections,
  type InferViewRow,
  type LocalSingleton,
  type ParamFieldDef,
  type ParamValuesOf,
  type ViewDef,
} from "./query.js";
import type { AnyTableSource, NativeSource } from "./sources.js";

/** Typed parameter expression references passed as 3rd argument `p` to `view(..., { params, query })`. */
export type ParamRefs<TParams extends Record<string, ParamFieldDef<any>> | undefined> =
  TParams extends Record<string, ParamFieldDef<any>>
    ? { readonly [K in keyof TParams]: ParamValuesOf<TParams>[K] }
    : Readonly<Record<string, never>>;

export interface RelationalViewConfig<
  TFrom extends Record<string, AnyTableSource>,
  TQuery extends QueryBuilder<any>,
  TParams extends Record<string, ParamFieldDef<any>> | undefined = undefined,
> {
  readonly from: TFrom;
  readonly params?: TParams;
  readonly query: (
    q: InitialQueryBuilder,
    tables: BoundCollections<TFrom>,
    params: ParamRefs<TParams>,
  ) => TQuery;
  readonly overscan?: number;
  readonly wireProjection?: WireProjection;
}

export interface LocalRefinementViewConfig<
  BaseRow,
  OutRow = BaseRow,
  TWith extends Record<string, ViewDef<any, any> | NativeSource> = Record<string, never>,
  TState extends Record<string, LocalSingleton<any>> = Record<string, never>,
> {
  readonly from: ViewDef<any, BaseRow>;
  readonly with?: TWith;
  readonly state?: TState;
  readonly filter?: (row: Readonly<BaseRow>, ctx: DerivedContext<TWith, TState>) => boolean;
  readonly map?: (row: Readonly<BaseRow>, ctx: DerivedContext<TWith, TState>) => OutRow;
}

export type BoundStateSource = SingletonHandle<any> | (() => any);
export type BoundStateValue<S> = S extends SingletonHandle<infer State>
  ? Readonly<State>
  : S extends () => infer V
    ? V
    : never;

export type BoundRefinementCtx<TState extends Record<string, BoundStateSource> | undefined> =
  TState extends Record<string, BoundStateSource>
    ? { readonly [K in keyof TState]: BoundStateValue<TState[K]> }
    : Readonly<Record<string, never>>;

export interface BoundRefinementConfig<
  BaseRow,
  OutRow = BaseRow,
  TState extends Record<string, BoundStateSource> = Record<string, never>,
> {
  readonly from: MountedView<BaseRow>;
  readonly state?: TState;
  readonly filter?: (row: Readonly<BaseRow>, ctx: BoundRefinementCtx<TState>) => boolean;
  readonly map?: (row: Readonly<BaseRow>, ctx: BoundRefinementCtx<TState>) => OutRow;
}

function isMountedViewLike(v: unknown): v is MountedView<any> {
  return (
    v !== null &&
    typeof v === "object" &&
    "rows" in v &&
    "cutId" in v &&
    typeof (v as { dispose?: unknown }).dispose === "function"
  );
}

function isViewDefLike(v: unknown): v is ViewDef<any, any> {
  return v !== null && typeof v === "object" && "plan" in v && "query" in v && "tables" in v;
}

function containsParamRef(node: any, seen = new Set<unknown>()): boolean {
  if (!node || typeof node !== "object") return false;
  if (seen.has(node)) return false;
  seen.add(node);
  if (node.type === "ref" && Array.isArray(node.path) && node.path[0] === "$params") return true;
  if (Array.isArray(node)) return node.some((el) => containsParamRef(el, seen));
  for (const [k, v] of Object.entries(node)) {
    if (k === "collection") continue;
    if (containsParamRef(v, seen)) return true;
  }
  return false;
}

interface ExtractedParamEq {
  readonly left: any;
  readonly right: any;
}

/**
 * Extracts `eq(tableCol, $params.key)` predicates from a WHERE AST, returning
 * the extracted join equalities and any remaining non-param WHERE predicate.
 */
function extractParamEqualities(expr: any): {
  readonly eqs: ExtractedParamEq[];
  readonly remaining: any | null;
} {
  if (!expr || typeof expr !== "object") return { eqs: [], remaining: expr };
  if (expr.type === "func" && expr.name === "and" && Array.isArray(expr.args)) {
    const eqs: ExtractedParamEq[] = [];
    const rest: any[] = [];
    for (const arg of expr.args) {
      const sub = extractParamEqualities(arg);
      eqs.push(...sub.eqs);
      if (sub.remaining) rest.push(sub.remaining);
    }
    const remaining =
      rest.length === 0
        ? null
        : rest.length === 1
          ? rest[0]
          : { ...expr, args: rest };
    return { eqs, remaining };
  }
  if (expr.type === "func" && expr.name === "eq" && Array.isArray(expr.args) && expr.args.length === 2) {
    const [a, b] = expr.args;
    const aIsParam = a?.type === "ref" && Array.isArray(a.path) && a.path[0] === "$params";
    const bIsParam = b?.type === "ref" && Array.isArray(b.path) && b.path[0] === "$params";
    if (aIsParam !== bIsParam) {
      const tableRef = aIsParam ? b : a;
      const paramRef = aIsParam ? a : b;
      if (tableRef?.type === "ref" && Array.isArray(tableRef.path) && tableRef.path.length >= 2) {
        return { eqs: [{ left: tableRef, right: paramRef }], remaining: null };
      }
    }
  }
  if (containsParamRef(expr)) {
    throw new Error(
      `Unsupported parameter expression position in view(): parameters (p.<name>) must be used in an equality predicate inside .where(...) (e.g. eq(row.col, p.projectId)).`,
    );
  }
  return { eqs: [], remaining: expr };
}

/**
 * Wraps a QueryBuilder with lowered `$params` innerJoin injected cleanly before
 * `.where()` / `.limit()`, producing the exact same CutPlan & runtime IR as
 * explicit `defineView` with `.innerJoin({ $params: t.$params }, ...)`.
 */
function lowerParameterizedBuilder(
  viewName: string,
  builder: QueryBuilder<any>,
  paramFromRef: any,
): QueryBuilder<any> {
  const ir = (builder as unknown as { _getQuery(): any })._getQuery();
  const whereList: any[] = Array.isArray(ir.where) ? ir.where : [];
  const extractedEqs: ExtractedParamEq[] = [];
  const remainingWhere: any[] = [];

  for (const rawClause of whereList) {
    const clause =
      rawClause && typeof rawClause === "object" && "expression" in rawClause
        ? (rawClause as { expression: unknown }).expression
        : rawClause;
    const { eqs, remaining } = extractParamEqualities(clause);
    extractedEqs.push(...eqs);
    if (remaining) remainingWhere.push(remaining);
  }

  // Reject unsupported param refs in select / orderBy / groupBy / having
  if (
    containsParamRef(ir.select) ||
    containsParamRef(ir.orderBy) ||
    containsParamRef(ir.groupBy) ||
    containsParamRef(ir.having)
  ) {
    throw new Error(
      `view("${viewName}"): parameter references (p.<name>) are only supported in .where(...) equality predicates.`,
    );
  }

  if (extractedEqs.length === 0) return builder;

  // Build genuine TanStack DB join clause matching `.innerJoin({ $params: t.$params }, ...)`
  // reusing `paramFromRef` so its `bindingId` matches `firstEq.right.bindingId` exactly!
  const firstEq = extractedEqs[0]!;
  const joinClause = {
    from: paramFromRef,
    type: "inner",
    on: {
      type: "func",
      name: "eq",
      args: [firstEq.left, firstEq.right],
    },
  };

  // Any additional parameter equalities remain as WHERE filters over the now-joined `$params` relation
  for (let i = 1; i < extractedEqs.length; i++) {
    const extra = extractedEqs[i]!;
    remainingWhere.push({
      type: "func",
      name: "eq",
      args: [extra.left, extra.right],
    });
  }

  const existingJoins: any[] = Array.isArray(ir.join) ? ir.join : [];
  const loweredIr: Record<string, unknown> = {
    ...ir,
    join: [joinClause, ...existingJoins],
  };
  if (remainingWhere.length > 0) {
    loweredIr.where = remainingWhere;
  } else {
    delete loweredIr.where;
  }

  // Return a lightweight QueryBuilder proxy whose `_getQuery()` yields `loweredIr`
  return Object.create(builder, {
    _getQuery: {
      value: () => loweredIr,
    },
  });
}

function createBoundRefinement<BaseRow, OutRow>(
  config: BoundRefinementConfig<BaseRow, OutRow, any>,
): MountedView<OutRow> {
  const parent = config.from;
  const stateEntries = Object.entries(config.state ?? {}) as Array<[string, BoundStateSource]>;
  let orderedKeys: string[] = [];
  const exposed = new Map<string, Entry<OutRow, unknown>>();
  let orderVer = 0;
  let disposed = false;

  const listeners = new Set<(deltas: readonly Delta<OutRow, unknown>[]) => void>();
  const oneListeners = new Set<(entry: Entry<OutRow, unknown> | undefined) => void>();
  const countListeners = new Set<(count: number) => void>();

  const readCtx = (): Record<string, unknown> => {
    const ctx: Record<string, unknown> = {};
    for (const [alias, src] of stateEntries) {
      ctx[alias] = typeof src === "function" ? src() : (src as SingletonHandle<any>).get();
    }
    return ctx;
  };

  let lastCount = 0;
  let lastOne: Entry<OutRow, unknown> | undefined;

  const recompute = (emit: boolean) => {
    if (disposed) return;
    const ctx = readCtx();
    const nextKeys: string[] = [];
    const nextExposed = new Map<string, Entry<OutRow, unknown>>();
    const deltas: Delta<OutRow, unknown>[] = [];
    const clk = clock(parent.watermark, 0);

    for (const key of parent.rows.keys()) {
      const entry = parent.rows.get(key);
      if (!entry) continue;
      if (config.filter && !matchesFilter(entry, (r) => config.filter!(r, ctx as any))) continue;
      const mapped = config.map ? mapEntry(entry, (r) => config.map!(r, ctx as any)) : (entry as unknown as Entry<OutRow, unknown>);
      nextKeys.push(key);
      nextExposed.set(key, mapped);
      const prev = exposed.get(key);
      if (!prev || prev !== mapped) {
        deltas.push({ path: [key], value: mapped, weight: 1, clock: clk });
      }
    }
    for (const [key, prev] of exposed) {
      if (!nextExposed.has(key)) {
        deltas.push({ path: [key], value: prev, weight: -1, clock: clk });
      }
    }
    if (nextKeys.length !== orderedKeys.length || nextKeys.some((k, i) => k !== orderedKeys[i])) {
      orderVer++;
    }
    orderedKeys = nextKeys;
    exposed.clear();
    for (const [k, v] of nextExposed) exposed.set(k, v);

    if (!emit) {
      lastCount = exposed.size;
      lastOne = orderedKeys.length > 0 ? exposed.get(orderedKeys[0]!) : undefined;
      return;
    }
    if (deltas.length > 0) {
      for (const l of [...listeners]) l(deltas);
    }
    if (exposed.size !== lastCount) {
      lastCount = exposed.size;
      for (const l of [...countListeners]) l(lastCount);
    }
    const nextOne = orderedKeys.length > 0 ? exposed.get(orderedKeys[0]!) : undefined;
    if (nextOne !== lastOne) {
      lastOne = nextOne;
      for (const l of [...oneListeners]) l(nextOne);
    }
  };

  recompute(false);
  const unsubs: Array<() => void> = [parent.rows.subscribe(() => recompute(true))];
  let hasAccessorState = false;
  for (const [, src] of stateEntries) {
    if (src && typeof (src as SingletonHandle<any>).subscribe === "function") {
      unsubs.push((src as SingletonHandle<any>).subscribe(() => recompute(true)));
    } else if (typeof src === "function") {
      hasAccessorState = true;
    }
  }
  if (hasAccessorState) {
    let firstRun = true;
    unsubs.push(
      observeReactive(() => {
        for (const [, src] of stateEntries) {
          if (typeof src === "function" && typeof (src as any).subscribe !== "function") {
            src();
          }
        }
        if (firstRun) {
          firstRun = false;
          return;
        }
        recompute(true);
      }),
    );
  }

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const u of unsubs.splice(0)) u();
    listeners.clear();
    oneListeners.clear();
    countListeners.clear();
    exposed.clear();
    orderedKeys = [];
  };

  // Re-evaluate lazily when read inside a reactive computation (tracks plain Solid signal accessors in state!)
  const ensureFresh = () => {
    if (!disposed && stateEntries.some(([, s]) => typeof s === "function" && !("subscribe" in s))) {
      recompute(false);
    }
  };

  const rows: LiveStream<OutRow> & {
    values(): readonly OutRow[];
    value(key: string): OutRow | undefined;
    dispose(): void;
    orderVersion(): number;
  } = {
    keys: () => {
      ensureFresh();
      trackLiveStream(rows);
      return disposed ? [] : [...orderedKeys];
    },
    get: (key: string) => {
      ensureFresh();
      trackLiveStream(rows);
      return disposed ? undefined : exposed.get(key);
    },
    entries: () => {
      ensureFresh();
      trackLiveStream(rows);
      const out = new Map<string, Entry<OutRow, unknown>>();
      for (const k of orderedKeys) {
        const e = exposed.get(k);
        if (e) out.set(k, e);
      }
      return out;
    },
    values: () => {
      ensureFresh();
      trackLiveStream(rows);
      const out: OutRow[] = [];
      for (const k of orderedKeys) {
        const e = exposed.get(k);
        if (e && AsyncResult.isSuccess(e)) out.push(e.value);
      }
      return out;
    },
    value: (key: string) => {
      ensureFresh();
      trackLiveStream(rows);
      const e = exposed.get(key);
      return e && AsyncResult.isSuccess(e) ? e.value : undefined;
    },
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    dispose,
    orderVersion: () => orderVer,
  };

  const one = createLiveValue<Entry<OutRow, unknown> | undefined>(
    () => {
      ensureFresh();
      return disposed || orderedKeys.length === 0 ? undefined : exposed.get(orderedKeys[0]!);
    },
    (l) => {
      oneListeners.add(l);
      return () => oneListeners.delete(l);
    },
  );

  const count = createLiveValue<number>(
    () => {
      ensureFresh();
      return disposed ? 0 : exposed.size;
    },
    (l) => {
      countListeners.add(l);
      return () => countListeners.delete(l);
    },
  );

  return {
    cutId: `refine:${parent.cutId}`,
    view: parent.view,
    rows,
    values: () => rows.values(),
    value: (k) => rows.value(k),
    first: () => {
      const e = one();
      return e && AsyncResult.isSuccess(e) ? e.value : undefined;
    },
    one,
    count,
    loading: parent.loading,
    hasMore: parent.hasMore,
    result: parent.result,
    tx: parent.tx,
    get watermark() {
      return parent.watermark;
    },
    params: () => parent.params(),
    updateParams: (p) => parent.updateParams(p),
    loadMore: (d) => parent.loadMore(d),
    prefetchMore: (d) => parent.prefetchMore(d),
    windowLimit: () => parent.windowLimit(),
    coverage: () => parent.coverage(),
    dispose,
    stats: (): MountStats => ({
      ...parent.stats(),
      active: !disposed,
      entries: disposed ? 0 : exposed.size,
      visible: disposed ? 0 : exposed.size,
    }),
  };
}

/**
 * Unified `view(...)` entry point:
 * - `view(name, { from: { ... }, params?, query })`: relational view with typed parameter refs `p.<name>`
 * - `view(name, { from: parentView, with?, state?, filter?, map? })`: shared local refinement
 * - `view({ from: mountedView, state?, filter?, map? })`: owner-scoped bound refinement
 */
export function view<
  TFrom extends Record<string, AnyTableSource>,
  TParams extends Record<string, ParamFieldDef<any>>,
  TQuery extends QueryBuilder<any>,
>(
  name: string,
  config: RelationalViewConfig<TFrom, TQuery, TParams> & { readonly params: TParams },
): ViewDef<
  TFrom & { readonly $params: LocalSingleton<ParamValuesOf<TParams>> },
  InferViewRow<TQuery>
>;
export function view<
  TFrom extends Record<string, AnyTableSource>,
  TQuery extends QueryBuilder<any>,
>(
  name: string,
  config: RelationalViewConfig<TFrom, TQuery, undefined>,
): ViewDef<TFrom, InferViewRow<TQuery>>;
export function view<
  BaseRow,
  OutRow = BaseRow,
  const TWith extends Record<string, ViewDef<any, any> | NativeSource> = Record<string, never>,
  const TState extends Record<string, LocalSingleton<any>> = Record<string, never>,
>(
  name: string,
  config: LocalRefinementViewConfig<BaseRow, OutRow, TWith, TState>,
): DerivedViewDef<BaseRow, OutRow, TWith, TState>;
export function view<
  BaseRow,
  OutRow = BaseRow,
  const TState extends Record<string, BoundStateSource> = Record<string, never>,
>(
  config: BoundRefinementConfig<BaseRow, OutRow, TState>,
): MountedView<OutRow>;
export function view(nameOrConfig: any, maybeConfig?: any): any {
  // Bound owner-scoped refinement: view({ from: req.views.visible, state, filter, map })
  if (typeof nameOrConfig === "object" && nameOrConfig !== null && isMountedViewLike(nameOrConfig.from)) {
    return createBoundRefinement(nameOrConfig);
  }
  const name = String(nameOrConfig);
  const config = maybeConfig;
  if (!config || typeof config !== "object") {
    throw new TypeError(`view("${name}", config) requires a configuration object.`);
  }
  // Shared local refinement: view("visibleIssues", { from: projectIssues, state, filter, map })
  if (isViewDefLike(config.from) || isDerivedView(config.from)) {
    return defineDerivedView({
      name,
      from: config.from,
      ...(config.with ? { with: config.with } : {}),
      ...(config.state ? { state: config.state } : {}),
      ...(config.filter ? { filter: config.filter } : {}),
      ...(config.map ? { map: config.map } : {}),
    });
  }
  // Relational view with optional typed parameter expression references `p`
  const hasParams = Boolean(config.params && Object.keys(config.params).length > 0);
  return defineView({
    name,
    tables: config.from,
    ...(hasParams ? { params: config.params } : {}),
    ...(config.overscan !== undefined ? { overscan: config.overscan } : {}),
    ...(config.wireProjection !== undefined ? { wireProjection: config.wireProjection } : {}),
    query: (q: InitialQueryBuilder, t: any) => {
      let paramRefs: any = {};
      let paramFromRef: any;
      if (hasParams && t.$params) {
        const probe = new Query().from({ $params: t.$params }).where(({ $params }: any) => {
          paramRefs = $params;
          return eq($params.id, $params.id);
        });
        paramFromRef = (probe as unknown as { _getQuery(): any })._getQuery().from;
      }
      const rawBuilder = config.query(q, t, paramRefs);
      if (hasParams && paramFromRef) {
        return lowerParameterizedBuilder(name, rawBuilder, paramFromRef);
      }
      return rawBuilder;
    },
  } as any);
}

/**
 * Effect-style companion namespace for defining views and derived projections:
 * - `View.make`: unified `view(...)` builder (relational, parameterized, derived, or bound refinement)
 * - `View.define`: low-level `defineView(...)`
 * - `View.derived`: shared client-side `defineDerivedView(...)`
 * - `View.value`: shared client-side scalar `defineDerivedValue(...)`
 */
export const View = {
  make: view,
  define: defineView,
  derived: defineDerivedView,
  value: defineDerivedValue,
} as const;
