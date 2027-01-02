import { Query, type Collection } from "@tanstack/db";
import { createLocalCollection, safeCleanupCollection } from "../collections.js";
import { batchIdentity, projections } from "../projection-metadata.js";
import { getTableMeta, type ViewDef } from "../query.js";
import type { ParamSpec } from "../plan.js";

type View = ViewDef<any, any>;

export interface BundleDefinition<L extends View = View, D extends View = View> {
  readonly list: L;
  readonly detail: D;
  readonly first: number;
  readonly maxBytes: number;
  readonly scope: ParamSpec;
  readonly detailScope: ParamSpec;
  readonly id: ParamSpec;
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
 * column. The detail binds that column and the root primary key. Param names
 * may differ between views. This checks query shape only, never authorization.
 */
export function defineBundle<L extends View, D extends View>(options: {
  readonly list: L;
  readonly detail: D;
  readonly first?: number;
  readonly maxBytes?: number;
}): BundleDefinition<L, D> {
  const { list, detail, first = 10, maxBytes = 128 * 1024 } = options;
  if (!Number.isSafeInteger(first) || first < 1 || first > 100 ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError("Invalid bundle budget");

  const parent = list.plan;
  const child = detail.plan;
  const source = projections.get(parent);
  const target = projections.get(child);
  if (!source?.simpleTarget || !target?.simpleTarget || source.root !== target.root ||
      source.root.customKey || list.name === detail.name || parent.server.includes.length ||
      parent.client.includes.length || child.client.includes.length) {
    throw new TypeError("Bundle requires simple, distinct server views of the same table");
  }

  const scope = parent.params[0];
  const id = batchIdentity(child);
  const detailScope = child.params.find(spec => spec !== id);
  if (parent.params.length !== 1 || !scope || scope.serverAlias !== parent.rootAlias ||
      scope.serverColumn === parent.rootKeyColumn || child.params.length !== 2 || !id ||
      !detailScope || detailScope.key === id.key || detailScope.serverAlias !== child.rootAlias ||
      detailScope.serverColumn !== scope.serverColumn) {
    throw new TypeError("Bundle requires a shared scope and a separate detail primary key parameter");
  }
  for (const projection of [source, target]) {
    for (const column of [scope.serverColumn, parent.rootKeyColumn]) {
      if (projection.fields.get(column) !== column) {
        throw new TypeError("Bundle views must project their scope and primary key directly");
      }
    }
  }

  const order = parent.server.orderBy;
  const seen = new Set<string>();
  if (!order.length || order.length !== parent.client.orderBy.length ||
      parent.server.limit?.count !== parent.client.limit?.count ||
      !order.every(({ expression, compareOptions }, index) => {
        const ref = expression as { type?: string; path?: string[] } | undefined;
        const column = ref?.path?.[1];
        if (ref?.type !== "ref" || ref.path?.length !== 2 || ref.path[0] !== parent.rootAlias ||
            !column || seen.has(column) || source.fields.get(column) !== column ||
            !["asc", "desc"].includes(compareOptions.direction) || compareOptions.nulls !== "first" ||
            Object.keys(compareOptions).some(key => key !== "nulls" && key !== "direction")) return false;
        seen.add(column);
        return (index === order.length - 1) === (column === parent.rootKeyColumn);
      })) {
    throw new TypeError("Bundle list requires explicit root ordering ending in the unique primary key");
  }
  if (!directIncludes(detail)) {
    throw new TypeError("Bundle detail supports only direct, unwindowed primary key includes");
  }

  return Object.freeze({ list, detail, first, maxBytes, scope, detailScope, id });
}
