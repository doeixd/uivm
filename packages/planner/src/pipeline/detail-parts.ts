import type { IvmClient, MountedView } from "../client.js";
import type { AutoDetail, ResolvedDetail } from "../detail-runtime.js";
import { batchIdentity, projections } from "../projection-metadata.js";
import type { LocalSingleton, ViewDef } from "../query.js";
import type { ViewRowOf } from "../surface.js";

type View = ViewDef<any, any>;
type Route<V extends View> = V["tables"] extends { readonly $params: LocalSingleton<infer P> }
  ? P : Readonly<Record<string, unknown>>;
type Parts<Views extends Record<string, View>> = {
  readonly [K in keyof Views]: {
    readonly target: MountedView<ViewRowOf<Views[K]>>;
    readonly read: ResolvedDetail<AutoDetail<Views[K]>>;
  };
};

/**
 * Mount independent, authorized reads for one fixed route. The accessor
 * guards against stale replies, it does not retarget an existing group.
 * Dispose the group on navigation. No rows or revisions are merged.
 */
export function mountDetailParts<const Views extends Record<string, View>>(
  client: IvmClient,
  views: Views,
  params: () => Route<Views[keyof Views]> & Readonly<Record<string, unknown>>,
) {
  const entries = Object.entries(views);
  const first = entries[0]?.[1];
  if (!first) throw new TypeError("Expected at least one detail view");
  const root = projections.get(first.plan)?.root;
  const route: Record<string, unknown> = { ...params() };
  const fields = new Map(first.plan.params.map(p => [p.column, p.serverColumn]));
  if (fields.size !== first.plan.params.length || Object.keys(route).length !== fields.size ||
      [...fields.keys()].some(key => {
        const value = route[key];
        return typeof value !== "string" && !Number.isFinite(value);
      })) throw new TypeError("Expected one scalar value per detail parameter");

  // Fail before the first subscription, including when a later part is invalid.
  const names = new Set<string>();
  for (const [, view] of entries) {
    const { plan } = view;
    if (names.has(view.name) || !batchIdentity(plan) || projections.get(plan)?.root !== root ||
        plan.params.length !== fields.size || new Set(plan.params.map(p => p.column)).size !== fields.size ||
        plan.params.some(p => p.serverAlias !== plan.rootAlias || fields.get(p.column) !== p.serverColumn)) {
      throw new TypeError("Detail parts require distinct keyed views of the same table and scope");
    }
    names.add(view.name);
  }

  const releases: (() => void)[] = [];
  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const release of releases.reverse()) release();
    releases.length = 0;
  }
  function matches() {
    if (disposed) return false;
    const current: Record<string, unknown> = params();
    for (const key of fields.keys()) if (route[key] !== current[key]) return false;
    return true;
  }
  try {
    const parts = Object.fromEntries(entries.map(([name, view]) => {
      const target = client.mount(view, { params: route });
      releases.push(() => target.dispose());
      const read = client.resolveViewDetail(view, { target, params });
      releases.push(() => read.dispose());
      return [name, { target, read }];
    })) as Parts<Views>;
    return { parts, matches, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}
