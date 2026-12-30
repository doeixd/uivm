import type { LiveStream } from "@doeixd/uivm-core";
import type { FragmentDef, FragmentRow } from "./fragment.js";
import type { ViewDef, LocalSingleton } from "./query.js";
import { bindListDetail, type WarmPolicy } from "./list-detail-warming.js";
import type { ViewRowOf } from "./surface.js";
import { projections } from "./projection-metadata.js";

type AnyView = ViewDef<any, any>;
type Route<D extends AnyView> = D["tables"] extends { readonly $params: LocalSingleton<infer R> }
  ? R : Readonly<Record<string, unknown>>;
type Params = Readonly<Record<string, unknown>>;
type Common<L, D> = {
  readonly [K in keyof L & keyof D as L[K] extends LiveStream<any> ? never :
    L[K] extends D[K] ? K : never]: D[K];
};
type Shared<L, D> = Common<ViewRowOf<L>, ViewRowOf<D>>;
type Source = "list" | "detail";
type PreviewReason = "disabled" | "opaque-transform" | "missing-field" | "scope-mismatch" | "missing-identity";
export interface PreviewProjection<P> {
  readonly fields: readonly string[];
  readonly reason?: PreviewReason;
  /** Resolve from the target's primary-key equality, never the first route param. */
  key(params: Params): string | undefined;
  matches(row: unknown, params: Params, source?: Source): boolean;
  project(row: unknown, params: Params, source?: Source): P | undefined;
}

export interface ListDetailDef<L extends AnyView = AnyView, D extends AnyView = AnyView, P extends object = any> {
  readonly list: L;
  readonly detail: D;
  readonly params: (row: ViewRowOf<L>) => Route<D> & Params;
  readonly warm?: WarmPolicy | false;
  readonly projection: PreviewProjection<P>;
  /** @internal Carried by explicit declarations so automatic reads omit the warming engine. */
  readonly __bind?: typeof bindListDetail;
  readonly __resolvedDetail?: import("./detail-runtime.js").ResolvedDetail<this>;
}

export type PreviewOf<N> = N extends { readonly projection: PreviewProjection<infer P> } ? P : never;

interface BaseOptions<L extends AnyView, D extends AnyView> {
  readonly list: L;
  readonly detail: D;
  readonly params: (row: ViewRowOf<L>) => Route<D> & Params;
  readonly warm?: WarmPolicy | false;
}

export function defineListDetail<L extends AnyView, D extends AnyView, F extends FragmentDef<any, any>,
  const K extends keyof Shared<L, D> & keyof FragmentRow<F> & string>(
  options: BaseOptions<L, D> & { preview: { from: F; fields: readonly K[] } },
): ListDetailDef<L, D, Pick<Shared<L, D>, K>>;
export function defineListDetail<L extends AnyView, D extends AnyView>(
  options: BaseOptions<L, D> & { preview?: "auto" | false },
): ListDetailDef<L, D, Shared<L, D>>;
export function defineListDetail<L extends AnyView, D extends AnyView>(options: BaseOptions<L, D> & {
  preview?: "auto" | false | { from: FragmentDef<any, any>; fields: readonly string[] };
}): ListDetailDef<L, D> {
  return { ...buildProjection(options), __bind: bindListDetail };
}

function buildProjection<L extends AnyView, D extends AnyView>(options: BaseOptions<L, D> & {
  preview?: "auto" | false | { from: FragmentDef<any, any>; fields: readonly string[] };
}, allowAliases = false): ListDetailDef<L, D> {
  const { list, detail, params, warm, preview } = options;
  const a = projections.get(list.plan);
  const b = projections.get(detail.plan);
  const explicit = typeof preview === "object" ? preview : undefined;
  // Only ordinary Partial<D> reads can add target names absent from L. Named
  // relationships promise the statically known intersection of both row types.
  const aliases = new Map<string, string>();
  if (allowAliases && a && b) {
    for (const [target, column] of b.fields) {
      if (!column || a.fields.has(target)) continue;
      const source = outputOf(a.fields, column);
      if (source) aliases.set(target, source);
    }
  }
  const fields = Object.freeze(explicit ? [...new Set(explicit.fields)] :
    [...(a?.fields.keys() ?? []), ...aliases.keys()].filter(f => b?.fields.has(f) &&
      !detail.plan.server.includes.some(i => i.field === f) &&
      !detail.plan.client.includes.some(i => i.field === f)));
  const identity = detail.plan.params.find(p => p.serverColumn === detail.plan.rootKeyColumn &&
    p.serverAlias === detail.plan.rootAlias);
  const constraints = detail.plan.params.map(p => ({
    param: p,
    list: outputOf(a?.fields, p.serverColumn),
    detail: outputOf(b?.fields, p.serverColumn),
  }));

  function blocked(): PreviewReason | undefined {
    if (preview === false) return "disabled";
    if (!a || !b || a.opaque || b.opaque) return "opaque-transform";
    if (a.root !== b.root || b.root.scope || !b.simpleTarget) return "scope-mismatch";
    if (!identity || b.root.customKey || constraints.some(c => !c.list || !c.detail)) return "missing-identity";
    if (!fields.length) return "missing-field";
    if (explicit && (explicit.from.table.__ivmTable !== b.root ||
      fields.some(f => explicit.from.spec[f] !== true || b.fields.get(f) !== f))) return "missing-field";
    if (fields.some(f => !b.fields.get(f) || a.fields.get(aliases.get(f) ?? f) !== b.fields.get(f))) return "opaque-transform";
    // Plain selects can prove compatibility by identical column identity alone.
    // When both use fragments, require a shared ancestor as well.
    if (a.lineage.size && b.lineage.size && ![...a.lineage].some(f => b.lineage.has(f))) return "opaque-transform";
    return undefined;
  }
  const reason = blocked();
  function parameter(route: Params, param: typeof constraints[number]["param"]) {
    const value = Object.hasOwn(route, param.column) ? route[param.column] :
      Object.hasOwn(route, param.key) ? route[param.key] : undefined;
    return Array.isArray(value) ? value.length === 1 ? value[0] : undefined : value;
  }
  function key(route: Params) {
    const id = identity && parameter(route, identity);
    return typeof id === "string" || typeof id === "number" ? String(id) : undefined;
  }
  function matches(row: unknown, route: Params, source: Source = "detail"): row is Params {
    return !!row && typeof row === "object" && key(route) !== undefined &&
      constraints.every(c => {
        const field = c[source];
        const expected = parameter(route, c.param);
        return !!field && Object.hasOwn(row, field) &&
          expected !== undefined && (row as Params)[field] === expected;
      });
  }
  // Preserve referential stability on repeated reads without retaining source rows.
  const masks = new WeakMap<object, Params>();
  const listFields = fields.map(f => aliases.get(f) ?? f);
  return {
    list, detail, params, warm,
    projection: {
      fields, reason, key, matches,
      project(row, route, source = "list") {
        if ((source === "list" && reason) || !fields.length || !matches(row, route, source)) return;
        const previous = masks.get(row);
        const inputs = source === "list" ? listFields : fields;
        if (previous && inputs.every((f, i) => Object.hasOwn(row, f) && Object.is(row[f], previous[fields[i]!]))) return previous;
        const result: Record<string, unknown> = {};
        for (let i = 0; i < fields.length; i++) {
          const field = fields[i]!, input = inputs[i]!;
          if (!Object.hasOwn(row, input) || row[input] === undefined || field === "__proto__") return;
          result[field] = row[input];
        }
        masks.set(row, Object.freeze(result));
        return result;
      },
    },
  };
}

function outputOf(fields: ReadonlyMap<string, string | undefined> | undefined, column: string) {
  if (fields) for (const [name, origin] of fields) if (origin === column) return name;
}

// Only instantiated for opt-in automatic reads. Never retain view definitions
// across HMR generations or build a second store of rows.
const inferred = new WeakMap<AnyView, WeakMap<AnyView, ListDetailDef | null>>();
export function inferListDetail(list: AnyView, detail: AnyView): ListDetailDef | undefined {
  let targets = inferred.get(list);
  if (!targets) inferred.set(list, targets = new WeakMap());
  const known = targets.get(detail);
  if (known !== undefined) return known ?? undefined;
  const fields = projections.get(list.plan)?.fields;
  const def = buildProjection({
    list, detail, preview: "auto",
    params: row => Object.fromEntries(detail.plan.params.map(p =>
      [p.column, row[outputOf(fields, p.serverColumn)!]])),
  }, true);
  const result = def.projection.reason ? null : def;
  targets.set(detail, result);
  return result ?? undefined;
}
