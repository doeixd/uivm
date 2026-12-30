import { BaseQueryBuilder, IR, Query, type Collection } from "@tanstack/db";
import {
  createLocalCollection,
  createManualCollection,
  safeCleanupCollection,
  type ManualCollection,
} from "./collections.js";
import type { CompiledViewPlan, PushdownPredicateIr } from "./optimizer.js";
import { getTableMeta, type TableKind, type TableMeta, type ViewDef } from "./query.js";

export type Params = Readonly<Record<string, readonly unknown[]>>;

export interface ParamSpec {
  /** Canonical key in Params: `${localTable}.${localColumn}` */
  readonly key: string;
  readonly table: string;
  readonly column: string;
  readonly serverAlias: string;
  readonly serverColumn: string;
}

export type JoinType = "inner" | "left";

export interface SideJoinSpec {
  readonly alias: string;
  readonly table: string;
  readonly kind: TableKind;
  readonly joinType: JoinType;
  readonly on: unknown;
}

export interface OrderBySpec {
  readonly expression: unknown;
  readonly compareOptions: {
    readonly direction: "asc" | "desc";
    readonly nulls?: string;
    readonly [key: string]: unknown;
  };
}

export interface IncludeSpec {
  readonly field: string;
  readonly table: string;
  readonly kind: TableKind;
  readonly parentAlias: string;
  readonly parentColumn: string;
  readonly childAlias: string;
  readonly childColumn: string;
  readonly childWhere: readonly unknown[];
  readonly childOrderBy: readonly OrderBySpec[];
  readonly materialization?: string;
}

export type WireProjection = "full" | "minimal";

export interface CutPlan {
  readonly root: string;
  readonly rootAlias: string;
  readonly rootKeyColumn: string;
  readonly placement: TableKind;
  readonly overscan: number;
  readonly wireProjection?: WireProjection;
  /** True when pure-server `groupBy`/aggregates execute remotely and only group rows cross the wire. */
  readonly serverAggregate?: boolean;
  readonly projectedColumns?: Readonly<Record<string, readonly string[]>>;
  readonly params: readonly ParamSpec[];
  readonly server: {
    readonly where: readonly unknown[];
    readonly rootWhere: readonly unknown[];
    readonly joins: readonly SideJoinSpec[];
    readonly includes: readonly IncludeSpec[];
    readonly orderBy: readonly OrderBySpec[];
    readonly limit?: { readonly count: number; readonly overscan: number };
  };
  readonly client: {
    readonly where: readonly unknown[];
    readonly joins: readonly SideJoinSpec[];
    readonly includes: readonly IncludeSpec[];
    readonly orderBy: readonly OrderBySpec[];
    readonly limit?: { readonly count: number };
  };
}

type IrRef = {
  readonly type: "ref";
  readonly path: readonly string[];
  readonly sourceAlias?: string;
  readonly bindingId?: string;
};

const aliasOf = (ref: { sourceAlias?: string; path?: readonly string[] }): string | undefined =>
  ref.sourceAlias ?? ref.path?.[0];

const columnOf = (ref: { path?: readonly string[] }): string | undefined => {
  const path = ref.path ?? [];
  if (path.length === 0) return undefined;
  return path[path.length - 1];
};

const collectRefs = (expression: unknown): IrRef[] => {
  if (expression === null || typeof expression !== "object") return [];
  try {
    const refs = IR.collectPropRefs(expression as never) as unknown as IrRef[];
    if (Array.isArray(refs)) return refs;
  } catch {
    /* fall through to structural walk */
  }
  const expr = expression as Record<string, unknown>;
  if (expr.type === "ref") return [expr as unknown as IrRef];
  if ((expr.type === "func" || expr.type === "agg") && Array.isArray(expr.args)) {
    return (expr.args as unknown[]).flatMap((arg) => collectRefs(arg));
  }
  return [];
};

const unwrapWhere = (where: unknown): unknown => {
  if (
    where !== null &&
    typeof where === "object" &&
    !("type" in where) &&
    "expression" in where
  ) {
    return (where as { expression: unknown }).expression;
  }
  return where;
};

const splitAnd = (expression: unknown): unknown[] => {
  if (
    expression !== null &&
    typeof expression === "object" &&
    (expression as Record<string, unknown>).type === "func" &&
    (expression as Record<string, unknown>).name === "and" &&
    Array.isArray((expression as Record<string, unknown>).args)
  ) {
    const args = (expression as Record<string, unknown>).args as unknown[];
    return args.flatMap((arg) => splitAnd(arg));
  }
  return [expression];
};

const hasAggNode = (node: unknown): boolean => {
  if (!node || typeof node !== "object") return false;
  const o = node as Record<string, unknown>;
  if (o.type === "agg") return true;
  if (o.type === "ref" || o.type === "val" || o.type === "includesSubquery") return false;
  return (Array.isArray(o) ? o : o.type === "func" && Array.isArray(o.args) ? o.args : Object.values(o)).some(hasAggNode);
};

const joinTypeOf = (raw: unknown): JoinType =>
  raw === "left" || raw === "right" || raw === "outer" || raw === "full" ? "left" : "inner";

const mapOrderBy = (raw: unknown): OrderBySpec[] => {
  if (!Array.isArray(raw)) return [];
  return raw.map((order: any) => ({
    expression: order?.expression,
    compareOptions: {
      direction: order?.compareOptions?.direction === "desc" ? "desc" : "asc",
      ...(order?.compareOptions && typeof order.compareOptions === "object"
        ? { ...order.compareOptions }
        : {}),
      ...(order?.compareOptions?.nulls !== undefined
        ? { nulls: order.compareOptions.nulls }
        : { nulls: "first" }),
    },
  }));
};

export function analyzeCutPlan(
  ir: any,
  stubIdToMeta: Map<string, TableMeta<any, any>>,
  overscan: number,
  wireProjection: WireProjection = "full",
): CutPlan {
  const metaByCollectionId = (ref: any): TableMeta<any, any> => {
    const id = ref?.collection?.id;
    const meta = id ? stubIdToMeta.get(id) : undefined;
    if (!meta) {
      throw new Error(
        `defineView could not resolve table metadata for collection "${id ?? "<unknown>"}"`,
      );
    }
    return meta;
  };

  const fromRef = ir.from;
  if (!fromRef || fromRef.type !== "collectionRef") {
    throw new Error("defineView requires a `from({ alias: table })` single collection source");
  }
  const rootMeta = metaByCollectionId(fromRef);
  const rootAlias: string = fromRef.alias;

  const aliasMeta = new Map<string, TableMeta<any, any>>();
  aliasMeta.set(rootAlias, rootMeta);

  const joinEntries: Array<{ clause: any; rightMeta: TableMeta<any, any>; alias: string }> = [];
  for (const joinClause of ir.join ?? []) {
    const rightRef = joinClause?.from;
    if (!rightRef || rightRef.type !== "collectionRef") continue;
    const rightMeta = metaByCollectionId(rightRef);
    const alias: string = rightRef.alias;
    aliasMeta.set(alias, rightMeta);
    joinEntries.push({ clause: joinClause, rightMeta, alias });
  }

  const params: ParamSpec[] = [];
  const paramSeen = new Set<string>();
  const addParam = (spec: ParamSpec) => {
    const identity = `${spec.key}->${spec.serverAlias}.${spec.serverColumn}`;
    if (paramSeen.has(identity)) return;
    paramSeen.add(identity);
    params.push(spec);
  };

  const matchParamEq = (expression: unknown): ParamSpec | undefined => {
    if (!expression || typeof expression !== "object") return undefined;
    const expr = expression as Record<string, any>;
    if (expr.type !== "func" || expr.name !== "eq" || !Array.isArray(expr.args) || expr.args.length !== 2) {
      return undefined;
    }
    const [left, right] = expr.args as [IrRef, IrRef];
    if (left?.type !== "ref" || right?.type !== "ref") return undefined;
    const la = aliasOf(left);
    const ra = aliasOf(right);
    const lm = la ? aliasMeta.get(la) : undefined;
    const rm = ra ? aliasMeta.get(ra) : undefined;
    const lc = columnOf(left);
    const rc = columnOf(right);
    if (!la || !ra || !lm || !rm || !lc || !rc) return undefined;
    if (lm.kind === "server" && rm.kind === "local") {
      return { key: `${rm.name}.${rc}`, table: rm.name, column: rc, serverAlias: la, serverColumn: lc };
    }
    if (lm.kind === "local" && rm.kind === "server") {
      return { key: `${lm.name}.${lc}`, table: lm.name, column: lc, serverAlias: ra, serverColumn: rc };
    }
    return undefined;
  };

  const extractParams = (expression: unknown) => {
    for (const conjunct of splitAnd(expression)) {
      const spec = matchParamEq(conjunct);
      if (spec) addParam(spec);
    }
  };

  const serverJoins: SideJoinSpec[] = [];
  const clientJoins: SideJoinSpec[] = [];
  for (const { clause, rightMeta, alias } of joinEntries) {
    const spec: SideJoinSpec = {
      alias,
      table: rightMeta.name,
      kind: rightMeta.kind,
      joinType: joinTypeOf(clause.type),
      on: clause.on,
    };
    if (rightMeta.kind === "local") {
      clientJoins.push(spec);
    } else {
      serverJoins.push(spec);
    }
    // Only INNER joins with a local table constrain the server cut; LEFT joins
    // must preserve unmatched server root rows!
    if (spec.joinType === "inner") {
      extractParams(clause.on);
    }
  }

  const serverWhere: unknown[] = [];
  const rootWhere: unknown[] = [];
  const clientWhere: unknown[] = [];

  for (const where of ir.where ?? []) {
    const expression = unwrapWhere(where);
    for (const conjunct of splitAnd(expression)) {
      extractParams(conjunct);
      const refs = collectRefs(conjunct);
      const aliases = refs
        .map((ref) => aliasOf(ref))
        .filter((alias): alias is string => alias !== undefined);
      const referencesLocal = aliases.some((alias) => aliasMeta.get(alias)?.kind === "local");
      if (referencesLocal) {
        clientWhere.push(conjunct);
      } else {
        serverWhere.push(conjunct);
        const allRoot = aliases.every((alias) => alias === rootAlias);
        if (allRoot) rootWhere.push(conjunct);
      }
    }
  }

  const serverIncludes: IncludeSpec[] = [];
  const clientIncludes: IncludeSpec[] = [];

  const scanSelect = (select: Record<string, unknown> | undefined) => {
    if (!select || typeof select !== "object") return;
    for (const [key, node] of Object.entries(select)) {
      if (!node || typeof node !== "object") continue;
      const value = node as Record<string, any>;
      if (value.type === "includesSubquery") {
        const childFrom = value.query?.from;
        if (!childFrom || childFrom.type !== "collectionRef") continue;
        const childMeta = metaByCollectionId(childFrom);
        const parentAlias = aliasOf(value.correlationField) ?? rootAlias;
        const childAlias = childFrom.alias ?? aliasOf(value.childCorrelationField);
        const parentColumn = columnOf(value.correlationField);
        const childColumn = columnOf(value.childCorrelationField);
        if (!childAlias || !parentColumn || !childColumn) continue;
        const childWhere = (value.query?.where ?? []).map(unwrapWhere).filter((expr: unknown) => expr !== undefined);
        const childOrderBy = mapOrderBy(value.query?.orderBy);
        const spec: IncludeSpec = {
          field: value.fieldName ?? key,
          table: childMeta.name,
          kind: childMeta.kind,
          parentAlias,
          parentColumn,
          childAlias,
          childColumn,
          childWhere,
          childOrderBy,
          ...(typeof value.materialization === "string"
            ? { materialization: value.materialization }
            : {}),
        };
        if (childMeta.kind === "local") clientIncludes.push(spec);
        else serverIncludes.push(spec);
      } else if (!("type" in value)) {
        scanSelect(value as Record<string, unknown>);
      }
    }
  };
  scanSelect(ir.select as Record<string, unknown> | undefined);

  const orderBy = mapOrderBy(ir.orderBy);

  const rootOrderable = orderBy.every((order) =>
    collectRefs(order.expression).every((ref) => aliasOf(ref) === rootAlias),
  );

  const hasUnpushedClientFilter = clientWhere.some((expr) => !matchParamEq(expr));
  const hasServerJoinFilter =
    serverJoins.some((j) => j.joinType === "inner") || serverWhere.length > rootWhere.length;
  const hasUnpushedClientJoin = clientJoins.some(
    (j) => j.joinType === "inner" && !splitAnd(j.on).every((c) => matchParamEq(c)?.serverAlias === rootAlias),
  );
  const hasBlockingClause = Boolean(
    ir.distinct || ir.groupBy?.length || ir.having?.length || ir.fnWhere?.length,
  );
  const aggOrderable = orderBy.every((o) => {
    const expr = o.expression as Record<string, any> | undefined;
    const col = expr?.type === "ref" ? columnOf(expr) : undefined;
    return Boolean(col && ir.select && typeof ir.select === "object" && col in ir.select);
  });
  const serverAggregate = Boolean(
    rootMeta.kind === "server" &&
      (ir.groupBy?.length || hasAggNode(ir.select)) &&
      aggOrderable &&
      !hasUnpushedClientFilter &&
      !hasUnpushedClientJoin &&
      clientJoins.every((j) => j.joinType === "inner") &&
      serverIncludes.length === 0 &&
      clientIncludes.length === 0 &&
      !ir.fnSelect &&
      !ir.fnWhere?.length,
  );

  let serverOrderBy: OrderBySpec[] = [];
  let serverLimit: { count: number; overscan: number } | undefined;
  if (rootOrderable) {
    serverOrderBy = [...orderBy];
    if (
      ir.limit != null &&
      !hasUnpushedClientFilter &&
      !hasServerJoinFilter &&
      !hasUnpushedClientJoin &&
      !hasBlockingClause
    ) {
      const offset = typeof ir.offset === "number" && ir.offset > 0 ? ir.offset : 0;
      serverLimit = { count: ir.limit + offset, overscan };
      if (serverOrderBy.length === 0) {
        serverOrderBy = [
          {
            expression: {
              type: "ref",
              path: [rootAlias, rootMeta.keyColumn],
              sourceAlias: rootAlias,
            },
            compareOptions: { direction: "asc", nulls: "first" },
          },
        ];
      }
    }
  }

  const clientLimit = ir.limit != null ? { count: ir.limit } : undefined;

  return {
    root: rootMeta.name,
    rootAlias,
    rootKeyColumn: rootMeta.keyColumn,
    placement: rootMeta.kind,
    overscan,
    ...(wireProjection !== "full" ? { wireProjection } : {}),
    ...(serverAggregate ? { serverAggregate: true } : {}),
    params,
    server: {
      where: serverWhere,
      rootWhere,
      joins: serverJoins,
      includes: serverIncludes,
      orderBy: serverOrderBy,
      ...(serverLimit ? { limit: serverLimit } : {}),
    },
    client: {
      where: clientWhere,
      joins: clientJoins,
      includes: clientIncludes,
      orderBy,
      ...(clientLimit ? { limit: clientLimit } : {}),
    },
  };
}

export function planView(view: ViewDef<any, any>, _params?: Params): CutPlan {
  return view.plan;
}

/** JSON-safe descriptor of a view (no functions or Collection instances). */
export function serializeView(view: ViewDef<any, any>): unknown {
  return JSON.parse(
    JSON.stringify({
      name: view.name,
      placement: view.plan.placement,
      root: view.plan.root,
      params: view.plan.params,
      server: view.plan.server,
      client: view.plan.client,
    }),
  ) as unknown;
}

// ---------------------------------------------------------------------------
// Server query builders (using TanStack DB IR + BaseQueryBuilder)
// ---------------------------------------------------------------------------

type BindingMap = ReadonlyMap<string, string | undefined>;

const cloneExpr = (expression: unknown, bindings: BindingMap): any => {
  if (expression === null || typeof expression !== "object") return expression;
  const expr = expression as Record<string, any>;
  switch (expr.type) {
    case "ref": {
      const alias = aliasOf(expr as { sourceAlias?: string; path?: readonly string[] });
      const binding = alias !== undefined ? bindings.get(alias) : undefined;
      return new IR.PropRef(
        [...(expr.path ?? [])],
        expr.sourceAlias,
        binding,
      );
    }
    case "val":
      return new IR.Value(expr.value);
    case "func":
      return new IR.Func(
        expr.name,
        (expr.args ?? []).map((arg: unknown) => cloneExpr(arg, bindings)),
      );
    default:
      return expression;
  }
};

const cloneOrderBy = (order: OrderBySpec, bindings: BindingMap) => ({
  expression: cloneExpr(order.expression, bindings),
  compareOptions: {
    ...order.compareOptions,
    direction: order.compareOptions.direction ?? "asc",
  },
});

const makeBuilder = (ir: Record<string, unknown>): BaseQueryBuilder<any> =>
  new BaseQueryBuilder(ir as never) as BaseQueryBuilder<any>;

const bindingMapFor = (refs: Array<{ alias: string; ref: any }>): Map<string, string | undefined> => {
  const map = new Map<string, string | undefined>();
  for (const { alias, ref } of refs) map.set(alias, ref.bindingId);
  return map;
};

const paramWhereClause = (
  alias: string,
  column: string,
  values: readonly unknown[],
  bindingId: string | undefined,
): unknown => {
  if (!Array.isArray(values) || values.length === 0) return new IR.Value(false);
  return new IR.Func("in", [
    new IR.PropRef([alias, column], alias, bindingId),
    new IR.Value([...values]),
  ]);
};

export interface ReactiveParamRelation {
  readonly manual: ManualCollection<{ readonly id: string; readonly value: unknown }>;
  readonly keys: Set<string>;
}

const PARAM_META: TableMeta<{ readonly id: string; readonly value: unknown }> = {
  kind: "local",
  name: "__ivm_param",
  keyColumn: "id",
  getKey: (row) => String(row.id),
};

export function paramValueKey(value: unknown): string {
  return `${typeof value}:${JSON.stringify(value)}`;
}

export function createReactiveParamRelation(
  id: string,
  initialValues: readonly unknown[] = [],
): ReactiveParamRelation {
  const keys = new Set<string>();
  const initialRows: Array<{ readonly id: string; readonly value: unknown }> = [];
  for (const value of initialValues) {
    if (value === undefined || value === null) continue;
    const key = paramValueKey(value);
    if (keys.has(key)) continue;
    keys.add(key);
    initialRows.push({ id: key, value });
  }
  const manual = createManualCollection(PARAM_META, {
    id,
    initialRows,
    withSchema: false,
  });
  return { manual, keys };
}

export function syncReactiveParamRelation(
  rel: ReactiveParamRelation,
  nextValues: readonly unknown[],
): boolean {
  const desired = new Map<string, unknown>();
  for (const value of nextValues) {
    if (value === undefined || value === null) continue;
    const key = paramValueKey(value);
    if (!desired.has(key)) desired.set(key, value);
  }
  const changes: Array<
    | { readonly type: "insert"; readonly key: string; readonly value: { readonly id: string; readonly value: unknown } }
    | { readonly type: "delete"; readonly key: string }
  > = [];
  for (const oldKey of [...rel.keys]) {
    if (!desired.has(oldKey)) {
      rel.keys.delete(oldKey);
      changes.push({ type: "delete", key: oldKey });
    }
  }
  for (const [key, value] of desired) {
    if (!rel.keys.has(key)) {
      rel.keys.add(key);
      changes.push({ type: "insert", key, value: { id: key, value } });
    }
  }
  if (changes.length === 0) return false;
  rel.manual.apply(changes);
  return true;
}

export function buildServerRootQuery(
  plan: CutPlan,
  serverRootCollection: Collection<any, string>,
  params: Params = {},
  options?: {
    readonly rootFilter?: (row: Record<string, unknown>) => boolean;
    readonly paramCollections?: ReadonlyMap<string, Collection<any, string>>;
  },
): BaseQueryBuilder<any> {
  const rootRef = new IR.CollectionRef(serverRootCollection as never, plan.rootAlias);
  const refList: Array<{ alias: string; ref: any }> = [{ alias: plan.rootAlias, ref: rootRef }];
  const joinClauses: Array<{ from: any; type: JoinType; on: unknown }> = [];
  const where: unknown[] = [];
  const rootBindings = bindingMapFor(refList);

  for (const expression of plan.server.rootWhere) {
    where.push(cloneExpr(expression, rootBindings));
  }

  let paramIdx = 0;
  for (const spec of plan.params) {
    if (spec.serverAlias !== plan.rootAlias) continue;
    const paramColl = options?.paramCollections?.get(spec.key);
    if (paramColl) {
      const pAlias = `__p${paramIdx++}`;
      const pRef = new IR.CollectionRef(paramColl as never, pAlias);
      refList.push({ alias: pAlias, ref: pRef });
      joinClauses.push({
        from: pRef,
        type: "inner",
        on: new IR.Func("eq", [
          new IR.PropRef([plan.rootAlias, spec.serverColumn], plan.rootAlias, rootRef.bindingId),
          new IR.PropRef([pAlias, "value"], pAlias, pRef.bindingId),
        ]),
      });
    } else {
      const rawValues = params[spec.key];
      const values = Array.isArray(rawValues) ? rawValues : [];
      where.push(
        paramWhereClause(
          plan.rootAlias,
          spec.serverColumn,
          values,
          rootRef.bindingId,
        ),
      );
    }
  }

  const bindings = bindingMapFor(refList);
  const orderBy = plan.server.orderBy.map((order) => cloneOrderBy(order, bindings));
  const limit = plan.server.limit
    ? plan.server.limit.count + plan.server.limit.overscan
    : undefined;

  const ir: Record<string, unknown> = { from: rootRef };
  if (joinClauses.length > 0) {
    ir.join = joinClauses;
    const alias = plan.rootAlias;
    ir.fnSelect = (row: Record<string, unknown>) => row[alias];
  }
  if (where.length) ir.where = where;
  if (options?.rootFilter) {
    const filter = options.rootFilter;
    const alias = plan.rootAlias;
    ir.fnWhere = [
      (ns: Record<string, unknown>) => {
        const row = ns[alias];
        return row !== null && typeof row === "object"
          ? filter(row as Record<string, unknown>)
          : false;
      },
    ];
  }
  if (orderBy.length) ir.orderBy = orderBy;
  if (limit !== undefined) ir.limit = limit;
  return makeBuilder(ir);
}

/**
 * Server-only column-pruning analyzer for views with `wireProjection: "minimal"`.
 * Kept separate from `analyzeCutPlan` so it tree-shakes completely out of browser bundles.
 */
export function computeWireProjectedColumns(
  view: ViewDef<any, any>,
  privateColumns?: Readonly<Record<string, ReadonlySet<string>>>,
): Readonly<Record<string, readonly string[]>> | undefined {
  if (view.plan.wireProjection !== "minimal") return undefined;
  const stubs = {} as Record<string, Collection<any, string>>;
  const idToMeta = new Map<string, TableMeta<any, any>>();
  const collections: Array<Collection<any, string>> = [];
  for (const [key, tableDef] of Object.entries(view.tables)) {
    const meta = getTableMeta(tableDef as any);
    const id = `__ivm_proj__:${meta.name}`;
    const stub = createLocalCollection(meta, [], id);
    stubs[key] = stub;
    collections.push(stub);
    idToMeta.set(id, meta);
  }
  try {
    const builder = (view.query as any)(new Query(), stubs);
    const ir = (builder as { _getQuery?: () => any })._getQuery?.();
    if (!ir || !ir.select || ir.fnSelect || ir.fnWhere?.length) return undefined;
    const aliasMeta = new Map<string, TableMeta<any, any>>();
    const metaOfRef = (ref: any) => (ref?.collection?.id ? idToMeta.get(ref.collection.id) : undefined);
    if (ir.from?.type === "collectionRef") {
      const m = metaOfRef(ir.from);
      if (m) aliasMeta.set(ir.from.alias, m);
    }
    for (const j of ir.join ?? []) {
      if (j?.from?.type === "collectionRef") {
        const m = metaOfRef(j.from);
        if (m) aliasMeta.set(j.from.alias, m);
      }
    }
    const byTable = new Map<string, Set<string>>();
    const opaqueTables = new Set<string>();
    const addCol = (tableName: string, col: string) => {
      let set = byTable.get(tableName);
      if (!set) byTable.set(tableName, (set = new Set()));
      set.add(col);
    };
    const walkRefs = (node: unknown, map: ReadonlyMap<string, TableMeta<any, any>>) => {
      if (!node || typeof node !== "object") return;
      const obj = node as Record<string, any>;
      if (obj.type === "ref") {
        const alias = aliasOf(obj);
        const meta = alias ? map.get(alias) : undefined;
        if (!meta) return;
        const path: readonly string[] = obj.path ?? [];
        if (path.length < 2) opaqueTables.add(meta.name);
        else addCol(meta.name, String(path[path.length - 1]));
        return;
      }
      if (obj.type === "includesSubquery") {
        const childFrom = obj.query?.from;
        const childMeta = childFrom?.type === "collectionRef" ? metaOfRef(childFrom) : undefined;
        const childMap = new Map(map);
        if (childMeta && childFrom?.alias) {
          childMap.set(childFrom.alias, childMeta);
          addCol(childMeta.name, childMeta.keyColumn);
        }
        walkRefs(obj.correlationField, map);
        walkRefs(obj.childCorrelationField, childMap);
        if (obj.query?.fnSelect || obj.query?.fnWhere?.length || !obj.query?.select) {
          if (childMeta) opaqueTables.add(childMeta.name);
        } else {
          walkRefs(obj.query.select, childMap);
        }
        for (const w of obj.query?.where ?? []) walkRefs(unwrapWhere(w), childMap);
        for (const o of obj.query?.orderBy ?? []) walkRefs(o?.expression, childMap);
        return;
      }
      if (Array.isArray(obj)) {
        for (const item of obj) walkRefs(item, map);
        return;
      }
      if (obj.type === "func" || obj.type === "agg") {
        for (const arg of obj.args ?? []) walkRefs(arg, map);
        return;
      }
      for (const val of Object.values(obj)) walkRefs(val, map);
    };
    for (const meta of aliasMeta.values()) {
      if (meta.kind === "server") {
        addCol(meta.name, meta.keyColumn);
        if (meta.versionColumn) addCol(meta.name, meta.versionColumn);
      }
    }
    walkRefs(ir.select, aliasMeta);
    for (const w of ir.where ?? []) walkRefs(unwrapWhere(w), aliasMeta);
    for (const j of ir.join ?? []) walkRefs(j?.on, aliasMeta);
    for (const o of ir.orderBy ?? []) walkRefs(o?.expression, aliasMeta);
    for (const g of ir.groupBy ?? []) walkRefs(g, aliasMeta);
    for (const h of ir.having ?? []) walkRefs(h, aliasMeta);
    const out: Record<string, readonly string[]> = {};
    for (const [tableName, cols] of byTable) {
      if (!opaqueTables.has(tableName)) {
        const priv = privateColumns?.[tableName];
        out[tableName] = priv ? [...cols].filter((c) => !priv.has(c)) : [...cols];
      }
    }
    return out;
  } finally {
    for (const c of collections.reverse()) safeCleanupCollection(c);
  }
}

/**
 * Safely merges compiler-proven `projectedColumns` with mandatory runtime columns
 * (`keyColumn`, `versionColumn`, `where`, `join`, `orderBy`, `groupBy`, `having`,
 * `params`, and include correlation keys) so compiled plans NEVER drop a required
 * column at runtime.
 */
export function mergeCompiledProjectedColumns(
  view: ViewDef<any, any>,
  compiledColumns: Readonly<Record<string, readonly string[]>>,
  privateColumns?: Readonly<Record<string, ReadonlySet<string>>>,
): Readonly<Record<string, readonly string[]>> | undefined {
  if (!compiledColumns || Object.keys(compiledColumns).length === 0) return undefined;
  const stubs = {} as Record<string, Collection<any, string>>;
  const idToMeta = new Map<string, TableMeta<any, any>>();
  const collections: Array<Collection<any, string>> = [];
  for (const [key, tableDef] of Object.entries(view.tables)) {
    const meta = getTableMeta(tableDef as any);
    const id = `__ivm_cproj__:${meta.name}`;
    const stub = createLocalCollection(meta, [], id);
    stubs[key] = stub;
    collections.push(stub);
    idToMeta.set(id, meta);
  }
  try {
    const builder = (view.query as any)(new Query(), stubs);
    const ir = (builder as { _getQuery?: () => any })._getQuery?.();
    if (!ir || ir.fnWhere?.length) return undefined;
    const aliasMeta = new Map<string, TableMeta<any, any>>();
    const metaOfRef = (ref: any) => (ref?.collection?.id ? idToMeta.get(ref.collection.id) : undefined);
    if (ir.from?.type === "collectionRef") {
      const m = metaOfRef(ir.from);
      if (m) aliasMeta.set(ir.from.alias, m);
    }
    for (const j of ir.join ?? []) {
      if (j?.from?.type === "collectionRef") {
        const m = metaOfRef(j.from);
        if (m) aliasMeta.set(j.from.alias, m);
      }
    }

    const mandatory = new Map<string, Set<string>>();
    const addCol = (tableName: string, col: string) => {
      let set = mandatory.get(tableName);
      if (!set) mandatory.set(tableName, (set = new Set()));
      set.add(col);
    };

    const walkMandatoryRefs = (node: unknown, map: ReadonlyMap<string, TableMeta<any, any>>) => {
      if (!node || typeof node !== "object") return;
      const obj = node as Record<string, any>;
      if (obj.type === "ref") {
        const alias = aliasOf(obj);
        const meta = alias ? map.get(alias) : undefined;
        if (!meta || meta.kind !== "server") return;
        const p: readonly string[] = obj.path ?? [];
        if (p.length >= 2) addCol(meta.name, String(p[p.length - 1]));
        return;
      }
      if (obj.type === "includesSubquery") {
        const childFrom = obj.query?.from;
        const childMeta = childFrom?.type === "collectionRef" ? metaOfRef(childFrom) : undefined;
        const childMap = new Map(map);
        if (childMeta && childFrom?.alias) {
          childMap.set(childFrom.alias, childMeta);
          if (childMeta.kind === "server") {
            addCol(childMeta.name, childMeta.keyColumn);
            if (childMeta.versionColumn) addCol(childMeta.name, childMeta.versionColumn);
          }
        }
        walkMandatoryRefs(obj.correlationField, map);
        walkMandatoryRefs(obj.childCorrelationField, childMap);
        for (const w of obj.query?.where ?? []) walkMandatoryRefs(unwrapWhere(w), childMap);
        for (const o of obj.query?.orderBy ?? []) walkMandatoryRefs(o?.expression, childMap);
        return;
      }
      if (Array.isArray(obj)) {
        for (const item of obj) walkMandatoryRefs(item, map);
        return;
      }
      if (obj.type === "func" || obj.type === "agg") {
        for (const arg of obj.args ?? []) walkMandatoryRefs(arg, map);
        return;
      }
      for (const val of Object.values(obj)) walkMandatoryRefs(val, map);
    };

    for (const meta of aliasMeta.values()) {
      if (meta.kind === "server") {
        addCol(meta.name, meta.keyColumn);
        if (meta.versionColumn) addCol(meta.name, meta.versionColumn);
      }
    }
    for (const spec of view.plan.params) {
      const m = aliasMeta.get(spec.serverAlias);
      if (m && m.kind === "server") addCol(m.name, spec.serverColumn);
    }
    for (const w of ir.where ?? []) walkMandatoryRefs(unwrapWhere(w), aliasMeta);
    for (const j of ir.join ?? []) walkMandatoryRefs(j?.on, aliasMeta);
    for (const o of ir.orderBy ?? []) walkMandatoryRefs(o?.expression, aliasMeta);
    for (const g of ir.groupBy ?? []) walkMandatoryRefs(g, aliasMeta);
    for (const h of ir.having ?? []) walkMandatoryRefs(h, aliasMeta);
    if (ir.select) {
      // Only scan includes inside select for mandatory correlation keys
      const scanInc = (node: unknown) => {
        if (!node || typeof node !== "object") return;
        const obj = node as Record<string, any>;
        if (obj.type === "includesSubquery") {
          walkMandatoryRefs(obj, aliasMeta);
          return;
        }
        if (!("type" in obj)) {
          for (const val of Object.values(obj)) scanInc(val);
        }
      };
      scanInc(ir.select);
    }

    const out: Record<string, readonly string[]> = {};
    for (const [tableName, cols] of Object.entries(compiledColumns)) {
      if (!Array.isArray(cols) || cols.length === 0) continue;
      const priv = privateColumns?.[tableName];
      const merged = new Set<string>();
      for (const c of cols) {
        if (!priv?.has(c)) merged.add(c);
      }
      for (const req of mandatory.get(tableName) ?? []) {
        if (!priv?.has(req)) merged.add(req);
      }
      out[tableName] = [...merged].sort();
    }
    return Object.keys(out).length > 0 ? out : undefined;
  } finally {
    for (const c of collections.reverse()) safeCleanupCollection(c);
  }
}

/**
 * Applies safe compiler optimizations (`prunedIncludes`, `wireProjection`, `projectedColumns`)
 * onto a runtime `CutPlan` without mutating the original plan.
 */
export function applyCompiledPlanToCutPlan(
  plan: CutPlan,
  compiledView: CompiledViewPlan,
): CutPlan {
  const prunedIncSet =
    compiledView.prunedIncludes && compiledView.prunedIncludes.length > 0
      ? new Set(compiledView.prunedIncludes)
      : undefined;
  const serverIncludes = prunedIncSet
    ? plan.server.includes.filter((inc) => !prunedIncSet.has(inc.field))
    : plan.server.includes;
  return {
    ...plan,
    wireProjection: compiledView.wireProjection,
    ...(compiledView.projectedColumns ? { projectedColumns: compiledView.projectedColumns } : {}),
    server: {
      ...plan.server,
      includes: serverIncludes,
    },
  };
}

/** Pure runtime evaluator for compiler-verified IR pushdown predicates. */
export function evaluatePushdownPredicate(
  row: Readonly<Record<string, unknown>>,
  predicate: PushdownPredicateIr,
  params?: Params,
): boolean {
  switch (predicate.op) {
    case "and":
      return predicate.args.every((arg) => evaluatePushdownPredicate(row, arg, params));
    case "or":
      return predicate.args.some((arg) => evaluatePushdownPredicate(row, arg, params));
    case "isNull":
      return row[predicate.field] === null || row[predicate.field] === undefined;
    case "isNotNull":
      return row[predicate.field] !== null && row[predicate.field] !== undefined;
    case "inArray": {
      const val = row[predicate.field];
      const list =
        predicate.values ??
        (predicate.param && params ? resolveParamValues(params, predicate.param) : undefined);
      return Array.isArray(list) ? list.includes(val) : false;
    }
    case "eq":
    case "neq":
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      const left = row[predicate.field];
      const right =
        predicate.param !== undefined && params
          ? resolveParamValues(params, predicate.param)?.[0]
          : predicate.value;
      if (predicate.op === "eq") return left === right;
      if (predicate.op === "neq") return left !== right;
      if (typeof left === "number" && typeof right === "number") {
        if (predicate.op === "gt") return left > right;
        if (predicate.op === "gte") return left >= right;
        if (predicate.op === "lt") return left < right;
        return left <= right;
      }
      if (typeof left === "string" && typeof right === "string") {
        if (predicate.op === "gt") return left > right;
        if (predicate.op === "gte") return left >= right;
        if (predicate.op === "lt") return left < right;
        return left <= right;
      }
      return false;
    }
  }
}

function resolveParamValues(params: Params, paramName: string): readonly unknown[] | undefined {
  if (paramName in params) return params[paramName];
  for (const [k, v] of Object.entries(params)) {
    if (k.endsWith(`.${paramName}`)) return v;
  }
  return undefined;
}

export function evaluatePushdownPredicates(
  row: Readonly<Record<string, unknown>>,
  predicates: readonly PushdownPredicateIr[],
  params?: Params,
): boolean {
  for (const pred of predicates) {
    if (!evaluatePushdownPredicate(row, pred, params)) return false;
  }
  return true;
}

/**
 * Computes the minimal ordered ancestor chain of `plan.server.joins` required to
 * resolve every server alias referenced by `initialAliases` (supporting arbitrary
 * multi-hop chains `A -> B -> C` and diamond joins `(B, C) -> D`).
 */
function resolveAncestorJoins(
  plan: CutPlan,
  initialAliases: Iterable<string>,
  excludeAlias?: string,
): SideJoinSpec[] {
  const byAlias = new Map<string, SideJoinSpec>();
  for (const j of plan.server.joins) byAlias.set(j.alias, j);

  const needed = new Set<string>();
  const queue: string[] = [];
  const enqueue = (alias: string | undefined) => {
    if (!alias || alias === plan.rootAlias || alias === excludeAlias) return;
    if (!byAlias.has(alias) || needed.has(alias)) return;
    needed.add(alias);
    queue.push(alias);
  };
  for (const a of initialAliases) enqueue(a);
  while (queue.length > 0) {
    const spec = byAlias.get(queue.shift()!)!;
    for (const ref of collectRefs(spec.on)) enqueue(aliasOf(ref));
  }
  return plan.server.joins.filter((j) => needed.has(j.alias));
}

export function buildServerSideJoinQuery(
  plan: CutPlan,
  joinSpec: SideJoinSpec,
  rootLive: Collection<any, string>,
  serverRightCollection:
    | Collection<any, string>
    | ((tableName: string) => Collection<any, string> | undefined),
  params: Params = {},
  options?: { readonly paramCollections?: ReadonlyMap<string, Collection<any, string>> },
): BaseQueryBuilder<any> {
  const resolveTable =
    typeof serverRightCollection === "function"
      ? serverRightCollection
      : (name: string) => (name === joinSpec.table ? serverRightCollection : undefined);

  const rootRef = new IR.CollectionRef(rootLive as never, plan.rootAlias);
  const ancestorSpecs = resolveAncestorJoins(
    plan,
    collectRefs(joinSpec.on).map((r) => aliasOf(r) ?? ""),
    joinSpec.alias,
  );
  const chainSpecs = [...ancestorSpecs, joinSpec];

  const refList: Array<{ alias: string; ref: any }> = [{ alias: plan.rootAlias, ref: rootRef }];
  const joinClauses: Array<{ from: any; type: JoinType; on: unknown }> = [];
  const allowedAliases = new Set<string>([plan.rootAlias]);

  for (const spec of chainSpecs) {
    const coll = resolveTable(spec.table);
    if (!coll) continue;
    const rightRef = new IR.CollectionRef(coll as never, spec.alias);
    refList.push({ alias: spec.alias, ref: rightRef });
    allowedAliases.add(spec.alias);
    const bindings = bindingMapFor(refList);
    joinClauses.push({
      from: rightRef,
      type: spec.joinType,
      on: cloneExpr(spec.on, bindings),
    });
  }

  let paramIdx = 0;
  const where: unknown[] = [];
  for (const spec of plan.params) {
    if (!allowedAliases.has(spec.serverAlias) || spec.serverAlias === plan.rootAlias) continue;
    const paramColl = options?.paramCollections?.get(spec.key);
    const curBindings = bindingMapFor(refList);
    if (paramColl) {
      const pAlias = `__sp${paramIdx++}`;
      const pRef = new IR.CollectionRef(paramColl as never, pAlias);
      refList.push({ alias: pAlias, ref: pRef });
      joinClauses.push({
        from: pRef,
        type: "inner",
        on: new IR.Func("eq", [
          new IR.PropRef(
            [spec.serverAlias, spec.serverColumn],
            spec.serverAlias,
            curBindings.get(spec.serverAlias),
          ),
          new IR.PropRef([pAlias, "value"], pAlias, pRef.bindingId),
        ]),
      });
    } else {
      const values = params[spec.key] ?? [];
      where.push(
        paramWhereClause(
          spec.serverAlias,
          spec.serverColumn,
          values,
          curBindings.get(spec.serverAlias),
        ),
      );
    }
  }

  const bindings = bindingMapFor(refList);
  for (const expression of plan.server.where) {
    if (
      collectRefs(expression).every((ref) => {
        const alias = aliasOf(ref);
        return alias === undefined || allowedAliases.has(alias);
      })
    ) {
      where.push(cloneExpr(expression, bindings));
    }
  }

  const ir: Record<string, unknown> = {
    from: rootRef,
    join: joinClauses,
    fnSelect: (row: Record<string, any>) => ({
      __root: row[plan.rootAlias],
      __right: row[joinSpec.alias],
    }),
  };
  if (where.length) ir.where = where;
  return makeBuilder(ir);
}

export function buildServerIncludeQuery(
  plan: CutPlan,
  includeSpec: IncludeSpec,
  rootLive: Collection<any, string>,
  serverChildCollection:
    | Collection<any, string>
    | ((tableName: string) => Collection<any, string> | undefined),
  params: Params = {},
  options?: { readonly paramCollections?: ReadonlyMap<string, Collection<any, string>> },
): BaseQueryBuilder<any> {
  const resolveTable =
    typeof serverChildCollection === "function"
      ? serverChildCollection
      : (name: string) => (name === includeSpec.table ? serverChildCollection : undefined);

  const parentAlias = includeSpec.parentAlias || plan.rootAlias;
  const rootRef = new IR.CollectionRef(rootLive as never, plan.rootAlias);
  const refList: Array<{ alias: string; ref: any }> = [{ alias: plan.rootAlias, ref: rootRef }];
  const joinClauses: Array<{ from: any; type: JoinType; on: unknown }> = [];
  const allowedAliases = new Set<string>([plan.rootAlias]);

  if (parentAlias !== plan.rootAlias) {
    const ancestors = resolveAncestorJoins(plan, [parentAlias]);
    for (const spec of ancestors) {
      const coll = resolveTable(spec.table);
      if (!coll) continue;
      const sideRef = new IR.CollectionRef(coll as never, spec.alias);
      refList.push({ alias: spec.alias, ref: sideRef });
      allowedAliases.add(spec.alias);
      joinClauses.push({
        from: sideRef,
        type: spec.joinType,
        on: cloneExpr(spec.on, bindingMapFor(refList)),
      });
    }
  }

  const childColl = resolveTable(includeSpec.table);
  const childRef = new IR.CollectionRef(childColl as never, includeSpec.childAlias);
  refList.push({ alias: includeSpec.childAlias, ref: childRef });
  allowedAliases.add(includeSpec.childAlias);

  const bindings = bindingMapFor(refList);
  const parentProp = new IR.PropRef(
    [parentAlias, includeSpec.parentColumn],
    parentAlias,
    bindings.get(parentAlias),
  );
  const childProp = new IR.PropRef(
    [includeSpec.childAlias, includeSpec.childColumn],
    includeSpec.childAlias,
    bindings.get(includeSpec.childAlias),
  );
  joinClauses.push({
    from: childRef,
    type: "inner",
    on: new IR.Func("eq", [parentProp, childProp]),
  });

  const where = includeSpec.childWhere
    .filter((expression) =>
      collectRefs(expression).every((ref) => {
        const alias = aliasOf(ref);
        return alias === undefined || allowedAliases.has(alias);
      }),
    )
    .map((expression) => cloneExpr(expression, bindings));
  let paramIdx = 0;
  for (const spec of plan.params) {
    if (!allowedAliases.has(spec.serverAlias) || spec.serverAlias === plan.rootAlias) continue;
    const paramColl = options?.paramCollections?.get(spec.key);
    if (paramColl) {
      const pAlias = `__ip${paramIdx++}`;
      const pRef = new IR.CollectionRef(paramColl as never, pAlias);
      refList.push({ alias: pAlias, ref: pRef });
      joinClauses.push({
        from: pRef,
        type: "inner",
        on: new IR.Func("eq", [
          new IR.PropRef([spec.serverAlias, spec.serverColumn], spec.serverAlias, bindings.get(spec.serverAlias)),
          new IR.PropRef([pAlias, "value"], pAlias, pRef.bindingId),
        ]),
      });
    } else {
      const values = params[spec.key] ?? [];
      where.push(
        paramWhereClause(
          spec.serverAlias,
          spec.serverColumn,
          values,
          bindings.get(spec.serverAlias),
        ),
      );
    }
  }
  const orderBy = includeSpec.childOrderBy
    .filter((order) =>
      collectRefs(order.expression).every((ref) => {
        const alias = aliasOf(ref);
        return alias === undefined || allowedAliases.has(alias);
      }),
    )
    .map((order) => cloneOrderBy(order, bindings));

  const ir: Record<string, unknown> = {
    from: rootRef,
    join: joinClauses,
    fnSelect: (row: Record<string, any>) => ({
      __parent: row[plan.rootAlias],
      __child: row[includeSpec.childAlias],
    }),
  };
  if (where.length) ir.where = where;
  if (orderBy.length) ir.orderBy = orderBy;
  return makeBuilder(ir);
}

/**
 * Server-side aggregate pushdown builder: runs pure-server `groupBy`/aggregates
 * directly on the server's TanStack DB tables (with optional reactive local-param
 * collections) so only aggregated group rows cross the wire.
 */
export function buildServerAggregateQuery(
  view: ViewDef<any, any>,
  resolveServerCollection: (tableName: string) => Collection<any, string> | undefined,
  localParamCollections: ReadonlyMap<string, Collection<any, string>>,
  limitOverride?: number,
): BaseQueryBuilder<any> {
  const bound: Record<string, Collection<any, string>> = {};
  for (const [aliasKey, tableDef] of Object.entries(view.tables)) {
    const meta = getTableMeta(tableDef as any);
    if (meta.kind === "local") {
      const coll = localParamCollections.get(meta.name);
      if (coll) bound[aliasKey] = coll;
    } else {
      const coll = resolveServerCollection(meta.name);
      if (coll) bound[aliasKey] = coll;
    }
  }
  const builder = (view.query as any)(new Query(), bound) as BaseQueryBuilder<any>;
  if (limitOverride !== undefined) {
    try {
      const ir = (builder as unknown as { _getQuery?: () => any })._getQuery?.();
      if (ir) return makeBuilder({ ...ir, limit: limitOverride });
    } catch {
      /* ignore */
    }
  }
  return builder;
}
