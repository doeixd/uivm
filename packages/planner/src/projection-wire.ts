import { AsyncResult, type DeltaFrame, type Entry } from "@doeixd/uivm-core";
import type { ListDetailDef } from "./list-detail.js";
import { projections } from "./projection-metadata.js";
import { CompositionClient, CompositionRules, type ProjectionComposition } from "./projection-composition.js";
import type { ViewDef } from "./query.js";

type View = ViewDef<any, any>;
type Relationship = ListDetailDef<View, View, any>;
type Row = Readonly<Record<string, unknown>>;
export interface Mount {
  readonly view: View;
  readonly cutId: string;
  params(): Row;
  detailPhase(): string;
  detailEntry(key: string): Entry<any> | undefined;
  hasOverlay(): unknown;
  hasRejections(): boolean;
  coverage(): { readonly freshness: string };
}
interface Rule {
  readonly def: Relationship;
  readonly fields: readonly string[];
}
interface Pending {
  source: WeakRef<Mount>;
  revision: string;
  key: string;
  rule: Rule;
  base: Row;
}

/** A codec opt-in shared by matching clients and servers. State is per client. */
export interface ProjectionReuse {
  readonly composition?: CompositionRules;
  createClient(): ProjectionClient;
  isSource(view: View): boolean;
  compress(source: View, target: View, key: string, revision: string, baseline: Row, frame: DeltaFrame): DeltaFrame;
}

// Limit v1 to large direct strings. For ASCII the string length is a lower
// bound on encoded bytes. Small rows cost more to negotiate than to send.
const isLarge = (value: unknown): value is string => typeof value === "string" && value.length >= 256;

function read(source: Mount, rule: Rule, key: string, params: Row): Row | undefined {
  if (source.detailPhase() !== "confirmed") return;
  const entry = source.detailEntry(key);
  if (!entry || !AsyncResult.isSuccess(entry) || entry.waiting) return;
  return rule.def.projection.project(entry.value, params);
}

class ProjectionClient {
  private sources = new Map<View, Map<Mount, string>>();
  private pending = new WeakMap<Mount, Pending>();
  readonly composition?: CompositionClient;
  constructor(private readonly rules: readonly Rule[], composition?: CompositionRules) {
    if (composition) this.composition = new CompositionClient(composition);
  }

  request(target: Mount) {
    if (this.composition?.rules.sources.has(target.view) || this.rules.some(r => r.def.list === target.view)) return {};
    if (this.composition?.rules.targets.has(target.view)) return this.composition.request(target);
    for (const rule of this.rules) {
      if (rule.def.detail !== target.view) continue;
      const sources = this.sources.get(rule.def.list);
      if (!sources) continue;
      const params = target.params();
      const key = rule.def.projection.key(params);
      if (key === undefined) continue;
      for (const [source, revision] of sources) {
        const base = read(source, rule, key, params);
        if (!base || !rule.fields.some(f => isLarge(base[f]))) continue;
        this.pending.set(target, { source: new WeakRef(source), revision, key, rule, base });
        return { source: source.cutId, revision, key };
      }
    }
  }

  confirmed(mount: Mount, frame: DeltaFrame) {
    this.composition?.confirmed(mount, frame);
    if (!this.rules.some(r => r.def.list === mount.view)) return;
    const revision = frame.projectionRevision;
    if (!revision) {
      this.sources.get(mount.view)?.delete(mount);
      return;
    }
    let group = this.sources.get(mount.view);
    if (!group) this.sources.set(mount.view, group = new Map());
    group.set(mount, revision);
  }

  // Restore before mirror reconciliation. A miss rejects the entire frame,
  // including its child deltas. The caller resubscribes with a higher epoch.
  restore(target: Mount, frame: DeltaFrame): DeltaFrame | null {
    const hint = this.pending.get(target);
    this.pending.delete(target);
    // CutSession emits the root before any included children. Do not walk a
    // whole thread to detect an ordinary full response.
    const marker = frame.deltas[0];
    if (this.composition?.rules.targets.has(target.view)) return this.composition.restore(target, frame);
    if (!marker || marker.path.length < 4 || marker.path[1] !== "@reuse") return frame;
    const source = hint?.source.deref();
    if (!hint || !source || this.sources.get(source.view)?.get(source) !== hint.revision ||
        marker.path[0] !== hint.key || marker.path[2] !== hint.revision ||
        marker.weight !== 1 || !AsyncResult.isSuccess(marker.value) || marker.value.waiting ||
        !marker.value.value || typeof marker.value.value !== "object") return null;
    const params = target.params();
    const current = read(source, hint.rule, hint.key, params);
    if (!current || hint.rule.def.projection.key(params) !== hint.key) return null;
    const row: Record<string, unknown> = { ...marker.value.value };
    for (const field of marker.path.slice(3)) {
      if (!hint.rule.fields.includes(field) || Object.hasOwn(row, field) ||
          !isLarge(current[field]) || current[field] !== hint.base[field]) return null;
      row[field] = current[field];
    }
    if (!hint.rule.def.projection.matches(row, params, "detail")) return null;
    const deltas = frame.deltas.slice();
    deltas[0] = { ...marker, path: [hint.key], value: AsyncResult.success(row) };
    return { ...frame, deltas };
  }

  forget(mount: Mount) {
    this.composition?.forget(mount);
    this.sources.get(mount.view)?.delete(mount);
    this.pending.delete(mount);
  }
  clear() {
    this.composition?.clear();
    this.sources.clear();
    this.pending = new WeakMap();
  }
}

/** Negotiate only explicitly registered, proven list/detail relationships. */
export function createProjectionReuse(definitions: readonly Relationship[], options?: {
  readonly compose?: readonly ProjectionComposition[];
}): ProjectionReuse {
  const rules: Rule[] = [];
  for (const def of definitions) {
    if (def.projection.reason) continue;
    const a = projections.get(def.list.plan);
    const b = projections.get(def.detail.plan);
    if (!a || !b || a.root !== b.root || !b.simpleTarget || b.root.scope) continue;
    // Reconstruction checks identity on the raw wire row before applying the
    // query. Aliased route fields remain eligible for local display only.
    if (def.detail.plan.params.some(p => b.fields.get(p.serverColumn) !== p.serverColumn)) continue;
    const fields = def.projection.fields.filter(f =>
      f !== "__proto__" && f !== "constructor" && f !== "prototype" &&
      f !== def.detail.plan.rootKeyColumn && !def.detail.plan.params.some(p => p.serverColumn === f) &&
      a.fields.get(f) === f && b.fields.get(f) === f);
    if (fields.length) rules.push({ def, fields });
  }
  const composition = options?.compose?.length ? new CompositionRules(options.compose) : undefined;
  return {
    composition,
    createClient: () => new ProjectionClient(rules, composition),
    isSource: view => composition?.sources.has(view) || rules.some(r => r.def.list === view),
    compress(source, target, key, revision, baseline, frame) {
      const rule = rules.find(r => r.def.list === source && r.def.detail === target);
      if (!rule) return frame;
      const root = frame.deltas[0];
      if (!root || root.path.length !== 1 || root.path[0] !== key || root.weight !== 1 || !AsyncResult.isSuccess(root.value) ||
          root.value.waiting || !root.value.value || typeof root.value.value !== "object") return frame;
      const row: Record<string, unknown> = { ...root.value.value };
      const omitted = rule.fields.filter(f => Object.hasOwn(row, f) && Object.hasOwn(baseline, f) &&
        isLarge(row[f]) && row[f] === baseline[f]);
      if (!omitted.length) return frame;
      for (const field of omitted) delete row[field];
      const deltas = frame.deltas.slice();
      deltas[0] = { ...root, path: [key, "@reuse", revision, ...omitted], value: AsyncResult.success(row) };
      return { ...frame, deltas };
    },
  };
}
