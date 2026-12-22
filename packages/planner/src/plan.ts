import { BaseQueryBuilder, IR, type Collection } from "@tanstack/db";
import type { TableKind, TableMeta, ViewDef } from "./query.js";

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

export interface CutPlan {
  readonly root: string;
  readonly rootAlias: string;
  readonly rootKeyColumn: string;
  readonly placement: TableKind;
  readonly overscan: number;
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

  const extractParams = (expression: unknown) => {
    if (expression === null || typeof expression !== "object") return;
    const expr = expression as Record<string, any>;
    if (expr.type === "func" && expr.name === "and" && Array.isArray(expr.args)) {
      for (const arg of expr.args) extractParams(arg);
      return;
    }
    if (expr.type === "func" && expr.name === "eq" && Array.isArray(expr.args) && expr.args.length === 2) {
      const left = expr.args[0] as IrRef;
      const right = expr.args[1] as IrRef;
      if (left?.type !== "ref" || right?.type !== "ref") return;
      const leftAlias = aliasOf(left);
      const rightAlias = aliasOf(right);
      const leftMeta = leftAlias ? aliasMeta.get(leftAlias) : undefined;
      const rightMeta = rightAlias ? aliasMeta.get(rightAlias) : undefined;
      if (!leftMeta || !rightMeta) return;
      const leftCol = columnOf(left);
      const rightCol = columnOf(right);
      if (!leftAlias || !rightAlias || !leftCol || !rightCol) return;
      if (leftMeta.kind === "server" && rightMeta.kind === "local") {
        addParam({
          key: `${rightMeta.name}.${rightCol}`,
          table: rightMeta.name,
          column: rightCol,
          serverAlias: leftAlias,
          serverColumn: leftCol,
        });
      } else if (leftMeta.kind === "local" && rightMeta.kind === "server") {
        addParam({
          key: `${leftMeta.name}.${leftCol}`,
          table: leftMeta.name,
          column: leftCol,
          serverAlias: rightAlias,
          serverColumn: rightCol,
        });
      }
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

  const isParamClause = (expression: unknown): boolean => {
    if (expression === null || typeof expression !== "object") return false;
    const expr = expression as Record<string, any>;
    if (expr.type === "func" && expr.name === "eq" && Array.isArray(expr.args) && expr.args.length === 2) {
      const left = expr.args[0] as IrRef;
      const right = expr.args[1] as IrRef;
      if (left?.type !== "ref" || right?.type !== "ref") return false;
      const lKind = aliasMeta.get(aliasOf(left) ?? "")?.kind;
      const rKind = aliasMeta.get(aliasOf(right) ?? "")?.kind;
      return (lKind === "server" && rKind === "local") || (lKind === "local" && rKind === "server");
    }
    return false;
  };
  const hasUnpushedClientFilter = clientWhere.some((expr) => !isParamClause(expr));

  let serverOrderBy: OrderBySpec[] = [];
  let serverLimit: { count: number; overscan: number } | undefined;
  if (rootOrderable) {
    serverOrderBy = [...orderBy];
    if (ir.limit != null && !hasUnpushedClientFilter) {
      serverLimit = { count: ir.limit, overscan };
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

export function buildServerRootQuery(
  plan: CutPlan,
  serverRootCollection: Collection<any, string>,
  params: Params = {},
  options?: { readonly rootFilter?: (row: Record<string, unknown>) => boolean },
): BaseQueryBuilder<any> {
  const rootRef = new IR.CollectionRef(serverRootCollection as never, plan.rootAlias);
  const bindings = bindingMapFor([{ alias: plan.rootAlias, ref: rootRef }]);
  const where: unknown[] = [];

  for (const expression of plan.server.rootWhere) {
    where.push(cloneExpr(expression, bindings));
  }

  for (const spec of plan.params) {
    if (spec.serverAlias !== plan.rootAlias) continue;
    const rawValues = params[spec.key];
    const values = Array.isArray(rawValues) ? rawValues : [];
    where.push(
      paramWhereClause(
        plan.rootAlias,
        spec.serverColumn,
        values,
        bindings.get(plan.rootAlias),
      ),
    );
  }

  const orderBy = plan.server.orderBy.map((order) => cloneOrderBy(order, bindings));
  const limit = plan.server.limit
    ? plan.server.limit.count + plan.server.limit.overscan
    : undefined;

  const ir: Record<string, unknown> = { from: rootRef };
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

export function buildServerSideJoinQuery(
  plan: CutPlan,
  joinSpec: SideJoinSpec,
  rootLive: Collection<any, string>,
  serverRightCollection: Collection<any, string>,
  params: Params = {},
): BaseQueryBuilder<any> {
  const rootRef = new IR.CollectionRef(rootLive as never, plan.rootAlias);
  const rightRef = new IR.CollectionRef(serverRightCollection as never, joinSpec.alias);
  const bindings = bindingMapFor([
    { alias: plan.rootAlias, ref: rootRef },
    { alias: joinSpec.alias, ref: rightRef },
  ]);
  const on = cloneExpr(joinSpec.on, bindings);
  const allowedAliases = new Set([plan.rootAlias, joinSpec.alias]);
  const where: unknown[] = plan.server.where
    .filter((expression) =>
      collectRefs(expression).every((ref) => {
        const alias = aliasOf(ref);
        return alias === undefined || allowedAliases.has(alias);
      }),
    )
    .map((expression) => cloneExpr(expression, bindings));

  for (const spec of plan.params) {
    if (spec.serverAlias !== joinSpec.alias) continue;
    const values = params[spec.key] ?? [];
    where.push(
      paramWhereClause(
        joinSpec.alias,
        spec.serverColumn,
        values,
        bindings.get(joinSpec.alias),
      ),
    );
  }

  const ir: Record<string, unknown> = {
    from: rootRef,
    join: [{ from: rightRef, type: joinSpec.joinType, on }],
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
  serverChildCollection: Collection<any, string>,
): BaseQueryBuilder<any> {
  const parentAlias = includeSpec.parentAlias || plan.rootAlias;
  const rootRef = new IR.CollectionRef(rootLive as never, parentAlias);
  const childRef = new IR.CollectionRef(serverChildCollection as never, includeSpec.childAlias);
  const bindings = bindingMapFor([
    { alias: parentAlias, ref: rootRef },
    { alias: includeSpec.childAlias, ref: childRef },
  ]);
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
  const correlation = new IR.Func("eq", [parentProp, childProp]);
  const allowedAliases = new Set([parentAlias, includeSpec.childAlias]);
  const where = includeSpec.childWhere
    .filter((expression) =>
      collectRefs(expression).every((ref) => {
        const alias = aliasOf(ref);
        return alias === undefined || allowedAliases.has(alias);
      }),
    )
    .map((expression) => cloneExpr(expression, bindings));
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
    join: [{ from: childRef, type: "inner", on: correlation }],
    fnSelect: (row: Record<string, any>) => ({
      __parent: row[parentAlias],
      __child: row[includeSpec.childAlias],
    }),
  };
  if (where.length) ir.where = where;
  if (orderBy.length) ir.orderBy = orderBy;
  return makeBuilder(ir);
}
