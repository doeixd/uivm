import { AsyncResult } from "@doeixd/uivm-core";
import { canonicalParams } from "./canonical-params.js";
import type { ClientHydrationAccess } from "./client.js";
import type { CompositionClient } from "./projection-composition.js";
import { inferListDetail } from "./list-detail.js";
import type { Params } from "./plan.js";
import { batchIdentity, projections } from "./projection-metadata.js";
import type { ViewDef } from "./query.js";

type Mounts = ClientHydrationAccess["mounts"];
type Runtime = NonNullable<ReturnType<Mounts["get"]>>;
type View = ViewDef<any, any>;

const identity = (v: View) => v.plan.params.find(s =>
  s.serverColumn === v.plan.rootKeyColumn && s.serverAlias === v.plan.rootAlias);
const exactKey = (v: View, params: Params) => v.name + "\0" + canonicalParams(params);
const batchKey = (v: View, id: unknown) => v.name + "\0#" + typeof id + ":" + String(id);

/** Index request identity, never results. A cut can have multiple simultaneous
 * owners during transitions. Rows, phase and freshness stay on the runtime. */
export class CoverageIndex extends Map<string, Runtime> {
  readonly #groups = new Map<string, Set<Runtime>>();
  readonly previews = new Set<(view: string, paramsKey: string) => boolean>();

  #index(r: Runtime, params: Params, add: boolean) {
    const link = (key: string) => {
      let group = this.#groups.get(key);
      if (add) {
        if (!group) this.#groups.set(key, group = new Set());
        group.add(r);
      } else if (group?.delete(r) && !group.size) this.#groups.delete(key);
    };
    link(exactKey(r.view, params));
    link("\0" + r.plan.root);
    const id = identity(r.view);
    const keys = id && params[id.key];
    if (keys && keys.length > 1 && projections.get(r.plan)?.simpleTarget &&
        !r.plan.server.limit && !r.plan.client.limit) {
      for (const k of keys) link(batchKey(r.view, k));
    }
  }
  override set(key: string, r: Runtime): this {
    if (this.has(key)) this.delete(key);
    this.#index(r, r.params(), true);
    return super.set(key, r);
  }
  override delete(key: string) {
    const r = this.get(key);
    if (r) this.#index(r, r.params(), false);
    return super.delete(key);
  }
  override clear() {
    this.#groups.clear();
    super.clear();
  }
  reindex(r: Runtime, next: Params) {
    if (this.get(r.cutId) !== r) return;
    this.#index(r, r.params(), false);
    this.#index(r, next, true);
  }
  exact(v: View, params: Params): Iterable<Runtime> { return this.#groups.get(exactKey(v, params)) ?? []; }
  batches(v: View, key: unknown): Iterable<Runtime> { return this.#groups.get(batchKey(v, key)) ?? []; }
  related(v: View): Iterable<Runtime> { return identity(v) && this.#groups.get("\0" + v.plan.root) || []; }
}

/** A passive snapshot for one logical request. Editable describes whether a
 * confirmed row can back an editor. The server still authorizes every write. */
export interface QueryCoverage<Field extends string = string, Row = Record<string, unknown>> {
  readonly state: "absent" | "loading" | "partial" | "complete" | "empty" | "failed";
  readonly source: "none" | "exact" | "batch" | "projection" | "hydration" | "composition";
  /** An exact read may be waiting while a different source supplies a preview. */
  readonly pendingCutId?: string;
  readonly preview?: Readonly<Partial<Row>>;
  readonly fieldSources?: Readonly<Partial<Record<Field, { readonly view: string; readonly cutId: string }>>>;
  readonly sourceView?: string;
  readonly cutId?: string;
  readonly fields: readonly Field[];
  readonly missing: readonly Field[];
  readonly freshness: "live" | "warming" | "stale";
  readonly editable: boolean;
}

// Allow only a primary-key subset of the same logical query. In particular
// matching a key in a different tenant, window or plan cannot imply coverage.
export function batch(mounts: CoverageIndex, view: View, params: Params):
    { source: Runtime; row: Record<string, unknown> } | undefined {
  const p = view.plan;
  const id = batchIdentity(p);
  if (!id || p.params.some(s => params[s.key]?.length !== 1)) return;
  const key = params[id.key]![0];
  if (typeof key !== "string" && typeof key !== "number") return;
  for (const source of mounts.batches(view, key)) {
    if (source.view !== view || source.detailPhase() !== "confirmed" ||
        source.detailPhysical() !== source || source.hasMore.get() || source.hasOverlay() || source.hasRejections()) continue;
    const actual = source.params();
    if (!p.params.every(s => s === id || (actual[s.key]?.length === 1 && actual[s.key]![0] === params[s.key]![0]))) continue;
    // The local parameter singleton can expose only the first key of an
    // IN request. All confirmed keys are present in the wire mirror.
    const mirror = source.rootMirror.collection;
    const visible = mirror.get(String(key));
    if (!visible || visible.$hasPendingWrites) continue;
    const row = mirror.base.get(String(key));
    if (row && p.params.every(s => row[s.serverColumn] === params[s.key]![0]) &&
        p.server.includes.every(child => source.includeMirrors.has(child.table) &&
          row[child.parentColumn] !== undefined)) return { source, row };
  }
}

export function liveBatch(mounts: CoverageIndex, view: View, params: Params) {
  const hit = batch(mounts, view, params);
  return hit?.source.coverage().freshness === "live" ? hit : undefined;
}

/** Only copy the requested confirmed thread. The new exact subscription
 * remains responsible for reconciliation, freshness and subsequent writes. */
export function seedBatch(mounts: CoverageIndex, target: Runtime) {
  if (!target.loading.get() || target.detailPhysical() !== target) return;
  const hit = liveBatch(mounts, target.view, target.params());
  if (!hit) return;
  const { row, source } = hit;
  const tables = new Map([[target.plan.root, [row]]]);
  for (const child of target.plan.server.includes) {
    const mirror = source.includeMirrors.get(child.table);
    if (!mirror || row[child.parentColumn] === undefined) return;
    const children = [];
    for (const r of mirror.collection.base.values()) {
      if (r[child.childColumn] === row[child.parentColumn]) children.push(r);
    }
    tables.set(child.table, children);
  }
  target.seedFromHydration(tables);
  return source.cutId;
}

export function queryCoverage(mounts: CoverageIndex, view: View | undefined, params: Params, composition?: CompositionClient): QueryCoverage {
  let pending: Runtime | undefined;
  const declared = view ? [...(projections.get(view.plan)?.fields.keys() ?? [])] : [];
  const report = (state: QueryCoverage["state"], source: QueryCoverage["source"], runtime?: Runtime,
    fields: readonly string[] = []): QueryCoverage => {
    const freshness = runtime?.coverage().freshness ?? "stale";
    return {
      ...(pending && source !== "exact" && { pendingCutId: pending.cutId }),
      state, source, sourceView: runtime?.view.name, cutId: runtime?.cutId,
      fields, missing: state === "empty" ? [] : declared.filter(f => !fields.includes(f)),
      freshness, editable: state === "complete" && freshness === "live",
    };
  };
  if (!view) return report("absent", "none");
  for (const r of mounts.exact(view, params)) {
    if (r.view !== view) continue;
    const phase = r.detailPhase();
    if (phase === "failed") return report("failed", "exact", r);
    if (phase !== "confirmed") {
      if (!pending || r.detailHydrated()) pending = r;
      continue;
    }
    const entry = r.one.get();
    if (r.hasOverlay()) return report("partial", "exact", r, declared);
    if (r.hasRejections()) return report("failed", "exact", r);
    if (!entry) {
      const id = batchIdentity(r.plan);
      if (id && (params[id.key]?.length ?? 0) > 1 && r.rootMirror.collection.base.size) {
        return report(r.coverage().complete ? "complete" : "partial", "exact", r, declared);
      }
      return report("empty", "exact", r);
    }
    if (!AsyncResult.isSuccess(entry)) return report("failed", "exact", r);
    return report(entry.waiting || !r.coverage().complete ? "partial" : "complete", "exact", r, Object.keys(entry.value));
  }
  const hit = batch(mounts, view, params);
  if (hit) return report("complete", "batch", hit.source, declared);
  const composed = composition?.preview(view, params);
  if (composed) return pending ? { ...composed, pendingCutId: pending.cutId } : composed;
  const seed = pending?.detailHydrated() && pending.one.get();
  if (seed && AsyncResult.isSuccess(seed)) return report("partial", "hydration", pending, Object.keys(seed.value));
  for (const r of composed === null ? [] : mounts.related(view)) {
    if (r.view === view || r.plan.root !== view.plan.root || r.detailPhase() !== "confirmed") continue;
    const projection = inferListDetail(r.view, view)?.projection;
    const id = projection?.key(params);
    if (id === undefined || !projection) continue;
    const entry = r.detailEntry(id);
    if (entry && AsyncResult.isSuccess(entry) && !entry.waiting && projection.project(entry.value, params)) {
      return report("partial", "projection", r, projection.fields);
    }
  }
  if (mounts.previews.size) {
    const key = canonicalParams(params);
    for (const has of mounts.previews) if (has(view.name, key)) {
      return { ...report("partial", "hydration", undefined, declared), sourceView: view.name };
    }
  }
  return pending ? report("loading", "exact", pending) : report("absent", "none");
}
