import type { FragmentDef } from "./fragment.js";
import type { TableMeta } from "./query.js";
import type { CutPlan } from "./plan.js";

type Fragment = FragmentDef<any, any>;

// Identity is local to a schema generation. Never serialize source columns, scopes,
// fragment objects or query IR into plans sent over the wire.
const parents = new WeakMap<Fragment, readonly Fragment[]>();
const selections = new WeakMap<object, Set<Fragment>>();
export const projections = new WeakMap<CutPlan, {
  root: TableMeta;
  fields: ReadonlyMap<string, string | undefined>;
  lineage: ReadonlySet<Fragment>;
  opaque: boolean;
  simpleTarget: boolean;
}>();

/** The scheduler and the consumer of a batch must agree that filtering
 * the confirmed root by one key preserves the logical query. */
export function batchIdentity(p: CutPlan) {
  if (p.server.limit || p.client.limit || p.serverAggregate || p.server.joins.length ||
      !projections.get(p)?.simpleTarget ||
      p.server.includes.some(c => c.parentAlias !== p.rootAlias || c.table === p.root) ||
      new Set(p.server.includes.map(c => c.table)).size !== p.server.includes.length) return;
  return p.params.find(s => s.serverColumn === p.rootKeyColumn && s.serverAlias === p.rootAlias);
}

export function recordParents(child: Fragment, bases: readonly Fragment[]) {
  parents.set(child, bases);
}
export function beginProjection(q: object) {
  selections.set(q, new Set());
}
export function noteSelection(q: object, fragment: Fragment) {
  selections.get(q)?.add(fragment);
}

function directRef(ref: any, alias: string): string | undefined {
  return ref?.type === "ref" && ref.path?.length === 2 && ref.path[0] === alias &&
    typeof ref.path[1] === "string" ? ref.path[1] : undefined;
}

export function analyzeProjection(q: object, plan: CutPlan, ir: any, root?: TableMeta) {
  if (!root || root.kind !== "server") return;
  const lineage = new Set<Fragment>();
  function visit(fragment: Fragment) {
    if (lineage.has(fragment) || fragment.table.__ivmTable !== root) return;
    lineage.add(fragment);
    for (const base of parents.get(fragment) ?? []) visit(base);
  }
  selections.get(q)?.forEach(visit);
  selections.delete(q);

  const fields = new Map<string, string | undefined>();
  for (const [key, ref] of Object.entries(ir.select ?? {})) {
    if (!key.startsWith("$")) fields.set(key, directRef(ref, plan.rootAlias));
  }
  // Only route equalities are locally provable. A stricter filter, offset, or
  // access through another join requires a fresh response from the server.
  function routeEquality(expr: any): boolean {
    if (expr?.type !== "func" || !Array.isArray(expr.args)) return false;
    if (expr.name === "and") return expr.args.every(routeEquality);
    if (expr.name !== "eq" || expr.args.length !== 2) return false;
    const [a,b] = expr.args;
    const rootColumn = directRef(a, plan.rootAlias) ?? directRef(b, plan.rootAlias);
    const param = directRef(a, "$params") ?? directRef(b, "$params");
    return !!rootColumn && !!param && plan.params.some(p =>
      p.column === param && p.serverAlias === plan.rootAlias && p.serverColumn === rootColumn);
  }
  const opaque = !!(ir.fnSelect || ir.fnWhere?.length || ir.groupBy?.length || ir.having?.length ||
    plan.serverAggregate || plan.server.joins.length || plan.client.joins.some(j => j.alias !== "$params"));
  const simpleTarget = !opaque && !ir.offset && ir.limit !== 0 && !plan.server.where.length &&
    plan.client.joins.every(j => j.joinType === "inner" && routeEquality(j.on)) &&
    plan.client.where.every(routeEquality);
  projections.set(plan, { root, fields, lineage, opaque, simpleTarget });
}
