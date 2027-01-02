import { Query, type Collection } from "@tanstack/db";
import { createLocalCollection, safeCleanupCollection } from "../collections.js";
import { batchIdentity, projections } from "../projection-metadata.js";
import { getTableMeta, type ViewDef } from "../query.js";
import { computeWireProjectedColumns, type CutPlan, type ParamSpec } from "../plan.js";

type View = ViewDef<any, any>;

type BundleIndex<I extends View> = {
  readonly view: I;
  readonly maxRows: number;
  readonly maxBytes: number;
};

type OverflowPreview<V extends View> = {
  readonly view: V;
  readonly maxBytes: number;
};

export interface BundleDefinition<
  L extends View = View, D extends View = View, P extends View = View,
  I extends View = View, V extends View = View,
> {
  readonly parent?: P;
  readonly parentId?: ParamSpec;
  readonly index?: BundleIndex<I> & { readonly scope: ParamSpec };
  readonly overflowPreview?: OverflowPreview<V> & { readonly id: ParamSpec; readonly scope: ParamSpec };
  readonly sameWatermark?: boolean;
  readonly list: L;
  readonly detail: D;
  readonly first: number;
  readonly maxBytes: number;
  readonly scope: ParamSpec;
  readonly detailScope: ParamSpec;
  readonly id: ParamSpec;
}

// Compare projected columns and direction independently of the view's alias.
function stableOrder(plan: CutPlan, fields: ReadonlyMap<string, string | undefined>) {
  const order = plan.server.orderBy;
  const seen = new Set<string>();
  if (!order.length || order.length !== plan.client.orderBy.length ||
      plan.server.limit?.count !== plan.client.limit?.count) return;
  const terms = [];
  for (const { expression, compareOptions } of order) {
    const ref = expression as { type?: string; path?: string[] } | undefined;
    const column = ref?.path?.[1];
    if (ref?.type !== "ref" || ref.path?.length !== 2 || ref.path[0] !== plan.rootAlias ||
        !column || seen.has(column) || fields.get(column) !== column ||
        !["asc", "desc"].includes(compareOptions.direction) || compareOptions.nulls !== "first" ||
        Object.keys(compareOptions).some(key => key !== "nulls" && key !== "direction")) return;
    seen.add(column);
    terms.push({ column, direction: compareOptions.direction });
  }
  if (terms.at(-1)?.column === plan.rootKeyColumn) return terms;
}

// The cut retains a correlation and child order, but drops nested subqueries and
// child limits. Inspect the original selection once at definition time.
function directIncludes(view: View) {
  const includes = view.plan.server.includes;
  if (!includes.length) return true;
  const tables: Record<string, Collection<any, string>> = {};
  try {
    for (const [key, table] of Object.entries(view.tables)) {
      const meta = getTableMeta(table as Parameters<typeof getTableMeta>[0]);
      tables[key] = createLocalCollection(meta, [], "__bundle__:" + meta.name);
    }
    const builder = view.query(new Query(), tables);
    const ir = (builder as unknown as { _getQuery(): any })._getQuery();
    return includes.every(spec => {
      const child = ir.select?.[spec.field]?.query;
      return spec.kind === "server" && spec.parentColumn === view.plan.rootKeyColumn &&
        child?.from?.type === "collectionRef" && !child.join?.length && !child.groupBy?.length &&
        !child.having?.length && !child.fnWhere?.length && !child.fnSelect && !child.distinct &&
        child.limit == null && !child.offset &&
        Object.values(child.select ?? {}).every((field: any) => field?.type === "ref");
    });
  } finally {
    for (const table of Object.values(tables)) safeCleanupCollection(table);
  }
}

/**
 * Declare a server-owned prefix over existing views. The list binds one scope
 * column. The detail binds that column and the root primary key. An optional
 * parent supplies the list scope from its own primary key. The optional
 * sibling index follows the same order without the page limit. An overflow
 * preview can select direct detail fields at the same watermark. Param names
 * may differ between views. This checks query shape only, never authorization.
 */
export function defineBundle<
  L extends View, D extends View, P extends View = View, I extends View = View, V extends View = View,
>(options: {
  readonly parent?: P;
  readonly index?: BundleIndex<I>;
  readonly overflowPreview?: OverflowPreview<V>;
  readonly sameWatermark?: boolean;
  readonly list: L;
  readonly detail: D;
  readonly first?: number;
  readonly maxBytes?: number;
}): BundleDefinition<L, D, P, I, V> {
  const { parent, list, detail, first = 10, maxBytes = 128 * 1024 } = options;
  if (!Number.isSafeInteger(first) || first < 1 || first > 100 ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError("Invalid bundle budget");
  if (options.sameWatermark !== undefined && typeof options.sameWatermark !== "boolean") {
    throw new TypeError("sameWatermark must be a boolean");
  }

  const page = list.plan;
  const child = detail.plan;
  const source = projections.get(page);
  const target = projections.get(child);
  if (!source?.simpleTarget || !target?.simpleTarget || source.root !== target.root ||
      source.root.customKey || list.name === detail.name || page.server.includes.length ||
      page.client.includes.length || child.client.includes.length) {
    throw new TypeError("Bundle requires simple, distinct server views of the same table");
  }

  const scope = page.params[0];
  const id = batchIdentity(child);
  const detailScope = child.params.find(spec => spec !== id);
  if (page.params.length !== 1 || !scope || scope.serverAlias !== page.rootAlias ||
      scope.serverColumn === page.rootKeyColumn || child.params.length !== 2 || !id ||
      !detailScope || detailScope.key === id.key || detailScope.serverAlias !== child.rootAlias ||
      detailScope.serverColumn !== scope.serverColumn) {
    throw new TypeError("Bundle requires a shared scope and a separate detail primary key parameter");
  }
  for (const projection of [source, target]) {
    for (const column of [scope.serverColumn, page.rootKeyColumn]) {
      if (projection.fields.get(column) !== column) {
        throw new TypeError("Bundle views must project their scope and primary key directly");
      }
    }
  }

  const order = stableOrder(page, source.fields);
  if (!order) {
    throw new TypeError("Bundle list requires explicit root ordering ending in the unique primary key");
  }
  if (!directIncludes(detail)) {
    throw new TypeError("Bundle detail supports only direct, unwindowed primary key includes");
  }

  let index;
  if (options.index !== undefined) {
    const { view, maxRows, maxBytes: bytes } = options.index;
    if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > 1000 ||
        !Number.isSafeInteger(bytes) || bytes < 1 || bytes >= maxBytes) {
      throw new RangeError("Bundle index requires 1–1000 rows and a positive byte budget below the bundle total");
    }
    const plan = view.plan;
    const projection = projections.get(plan);
    const binding = plan.params[0];
    if (!projection?.simpleTarget || projection.root !== source.root ||
        [list.name, detail.name, parent?.name].includes(view.name) ||
        plan.server.includes.length || plan.client.includes.length || plan.server.limit || plan.client.limit ||
        plan.params.length !== 1 || !binding || binding.serverAlias !== plan.rootAlias ||
        binding.serverColumn !== scope.serverColumn || projection.fields.get(binding.serverColumn) !== binding.serverColumn) {
      throw new TypeError("Bundle index must be a distinct, unbounded view of the same table and scope");
    }
    const terms = stableOrder(plan, projection.fields);
    if (!terms || terms.length !== order.length || terms.some(({ column, direction }, i) =>
      column !== order[i]!.column || direction !== order[i]!.direction)) {
      throw new TypeError("Bundle index must match list ordering including the primary key");
    }
    index = Object.freeze({ view, scope: binding, maxRows, maxBytes: bytes });
  }

  let overflowPreview;
  if (options.overflowPreview !== undefined) {
    const { view, maxBytes: bytes } = options.overflowPreview;
    if (!options.sameWatermark) throw new TypeError("An overflow preview requires sameWatermark");
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes >= maxBytes - (index?.maxBytes ?? 0)) {
      throw new RangeError("Overflow preview budget must be positive and leave space after the index");
    }
    const plan = view.plan;
    const projection = projections.get(plan);
    const key = batchIdentity(plan);
    const binding = plan.params.find(param => param !== key);
    if (!projection || projection.root !== target.root ||
        [list.name, detail.name, parent?.name, index?.view.name].includes(view.name) ||
        plan.server.includes.length || plan.client.includes.length ||
        !key || plan.params.length !== 2 || !binding || binding.key === key.key ||
        binding.serverAlias !== plan.rootAlias || binding.serverColumn !== scope.serverColumn ||
        projection.fields.get(key.serverColumn) !== key.serverColumn ||
        projection.fields.get(binding.serverColumn) !== binding.serverColumn) {
      throw new TypeError("Overflow preview requires a distinct, simple view keyed by the detail ID and scope");
    }
    for (const [field, column] of projection.fields) {
      if (!column || target.fields.get(field) !== column) {
        throw new TypeError("Overflow preview fields must be a direct subset of the detail projection");
      }
    }
    // Minimal wire plans may still pull unselected columns used in ordering.
    // Only the service's mandatory row version may accompany the selected fields.
    const columns = computeWireProjectedColumns(view)?.[plan.root];
    const selected = new Set(projection.fields.values());
    if (!columns || columns.some(column => column !== projection.root.versionColumn && !selected.has(column))) {
      throw new TypeError("Overflow preview requires minimal wire projection of the selected fields");
    }
    overflowPreview = Object.freeze({ view, maxBytes: bytes, id: key, scope: binding });
  }
  const definition = {
    list, detail, first, maxBytes, scope, detailScope, id,
    ...(index && { index }),
    ...(overflowPreview && { overflowPreview }),
    ...(options.sameWatermark && { sameWatermark: true }),
  };
  if (parent === undefined) return Object.freeze(definition);

  const count = page.server.limit?.count;
  if (count === undefined || !Number.isSafeInteger(count) || count < 1 || count > 100) {
    throw new RangeError("A parent bundle requires a bounded list page of 1 to 100 rows");
  }
  const plan = parent.plan;
  const projection = projections.get(plan);
  const parentId = batchIdentity(plan);
  if (!parentId || plan.params.length !== 1 || !projection || projection.root.customKey ||
      plan.server.includes.length || plan.client.includes.length ||
      projection.fields.get(plan.rootKeyColumn) !== plan.rootKeyColumn) {
    throw new TypeError("Bundle parent must select and project one primary key by parameter equality");
  }
  if (parent.name === list.name || parent.name === detail.name || plan.root === page.root) {
    throw new TypeError("Bundle parent must have a distinct table and view name");
  }
  return Object.freeze({ ...definition, parent, parentId });
}
