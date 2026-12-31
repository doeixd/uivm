import { AsyncResult, type DeltaFrame } from "@doeixd/uivm-core";
import type { QueryCoverage } from "./coverage.js";
import { inferListDetail, type ListDetailDef } from "./list-detail.js";
import { projections } from "./projection-metadata.js";
import type { Mount } from "./projection-wire.js";
import type { ViewDef } from "./query.js";
import type { ClientMessage } from "./transport.js";

type View = ViewDef<any, any>;
type Row = Readonly<Record<string, unknown>>;
type Parts = NonNullable<NonNullable<Extract<ClientMessage, { type: "subscribe" }>["projectionReuse"]>["parts"]>;
// Preview rows use the target's output names. The wire carries physical
// columns before the client's select runs, even if both selects use aliases.
type Rule = { relation: ListDetailDef; columns: Map<string, string> };
type Grant = { epoch: string; names: string[]; token: string; keys: Set<string>; ref: WeakRef<Mount> };
type Offer = { source: WeakRef<Mount>; revision: string; fields: string[]; rule: Rule };
type Selection = { key: string; base: Row; offers: Offer[]; provenance: Record<string, { view: string; cutId: string }> };

/** Explicit public read contract. Source and target must share the same table definition. */
export interface ProjectionComposition {
  readonly target: View;
  readonly sources: readonly View[];
}

const maxParts = 8;
const maxFields = 64;
const safe = (f: string) => f !== "__proto__" && f !== "constructor" && f !== "prototype";
const scalar = (x: unknown) => x === null || typeof x === "string" || typeof x === "boolean" ||
  (typeof x === "number" && Number.isFinite(x));
const encoder = new TextEncoder();
const byteLength = (value: unknown) => encoder.encode(JSON.stringify(value)).length;

// Charge the request, the marker and an allowance for the source grants. A small
// local preview should not cost an extra packet or increase the first response.
function savesBytes(key: string, row: Row, parts: Parts, outputs?: Map<string, string>) {
  const fields = parts.flatMap(p => p.fields);
  // UTF-16 length is a lower bound for JSON string bytes. Avoid serializing
  // potentially very large strings a second time to estimate transfer costs.
  const saved = fields.reduce((n, f) => {
    const value = row[outputs?.get(f) ?? f];
    return n + (typeof value === "string" ? value.length : 0);
  }, 0);
  if (saved < 256) return false;
  const overhead = byteLength({ projectionReuse: { key, parts } }) +
    byteLength([key, "@compose", ...fields]) + parts.reduce((n, p) => n + byteLength(p.revision), 32);
  return saved > overhead;
}

/** Server and client derive the same allow-list independently. */
export class CompositionRules {
  readonly sources = new Map<View, Set<View>>();
  readonly targets = new Map<View, Map<View, Rule>>();
  readonly outputs = new Map<View, Map<string, string>>();

  constructor(definitions: readonly ProjectionComposition[]) {
    for (const { target, sources } of definitions) {
      if (sources.length > maxParts || this.targets.has(target)) throw new TypeError("Use one group of up to eight sources per target");
      const rules = new Map<View, Rule>();
      this.targets.set(target, rules);
      const b = projections.get(target.plan);
      if (!b?.simpleTarget || b.root.scope || b.root.customKey ||
          target.plan.server.includes.length || target.plan.client.includes.length ||
          target.plan.params.some(p => b.fields.get(p.serverColumn) !== p.serverColumn) ||
          [...b.fields].some(([name, column]) => !column || !safe(column) || !safe(name))) continue;
      const outputs = new Map<string, string>();
      for (const [name, column] of b.fields) outputs.set(column!, name);
      // One omitted column must have exactly one value to restore.
      if (outputs.size !== b.fields.size) continue;
      this.outputs.set(target, outputs);
      for (const source of sources) {
        const a = projections.get(source.plan);
        const relation = inferListDetail(source, target);
        if (!relation || !a || a.root !== b.root || a.opaque || source.plan.server.includes.length ||
            source.plan.client.includes.length || source === target) continue;
        // inferListDetail proves source lineage, including aliases. Never
        // infer compatibility from the output names alone.
        const columns = new Map(relation.projection.fields.map(f => [f, b.fields.get(f)!]));
        if (!columns.has(target.plan.rootKeyColumn) || columns.size > maxFields) continue;
        rules.set(source, { relation, columns });
        let targets = this.sources.get(source);
        if (!targets) this.sources.set(source, targets = new Set());
        targets.add(target);
      }
    }
  }

  // A nonce is still unique to a cut. An additional authority + watermark
  // proves a common confirmed snapshot for server-managed unscoped rows.
  stamp(source: View, authority: string, allowed: (target: View) => boolean) {
    const names = [...(this.sources.get(source) ?? [])].filter(allowed).map(v => v.name);
    if (names.length) return (lsn: bigint, nonce: string) =>
      JSON.stringify(["compose1", authority, String(lsn), nonce, names]);
  }

  compress(target: View, key: string, parts: Parts, frame: DeltaFrame,
    resolve: (source: string, revision: string) => { view: View; row: Row } | undefined): DeltaFrame {
    const rules = this.targets.get(target);
    const root = frame.deltas[0];
    if (!rules || !Array.isArray(parts) || !parts.length || parts.length > maxParts || !root ||
        root.path.length !== 1 || root.path[0] !== key || root.weight !== 1 ||
        !AsyncResult.isSuccess(root.value) || root.value.waiting || !root.value.value ||
        typeof root.value.value !== "object") return frame;
    const row: Record<string, unknown> = { ...root.value.value };
    const omitted = new Set<string>();
    for (const part of parts) {
      if (!part || typeof part.source !== "string" || typeof part.revision !== "string" ||
          !Array.isArray(part.fields) || !part.fields.length || part.fields.length > maxFields) return frame;
      const base = resolve(part.source, part.revision);
      const rule = base && rules.get(base.view);
      if (!base || !rule || !part.revision.startsWith('["compose1",')) return frame;
      for (const field of part.fields) {
        const output = this.outputs.get(target)?.get(field);
        if (output === undefined || !rule.columns.has(output) || omitted.has(field) || isIdentity(target, field) ||
            !Object.hasOwn(row, field) || !Object.hasOwn(base.row, field) ||
            !scalar(row[field]) || !Object.is(row[field], base.row[field])) return frame;
        omitted.add(field);
      }
    }
    if (!savesBytes(key, row, parts)) return frame;
    for (const field of omitted) delete row[field];
    const deltas = frame.deltas.slice();
    deltas[0] = { ...root, path: [key, "@compose", ...omitted], value: AsyncResult.success(row) };
    return { ...frame, deltas };
  }
}

function isIdentity(target: View, field: string) {
  return target.plan.rootKeyColumn === field || target.plan.params.some(p => p.serverColumn === field);
}

function read(source: Mount, rule: Rule, key: string, params: Row) {
  if (source.detailPhase() !== "confirmed" || source.coverage().freshness !== "live" ||
      source.hasOverlay() || source.hasRejections()) return;
  const entry = source.detailEntry(key);
  return entry && AsyncResult.isSuccess(entry) && !entry.waiting
    ? rule.relation.projection.project(entry.value, params) : undefined;
}

export class CompositionClient {
  private index = new Map<View, Map<string, Set<WeakRef<Mount>>>>();
  private grants = new WeakMap<Mount, Grant>();
  private pending = new WeakMap<Mount, Selection>();
  private latest?: { authority: string; watermark: bigint; epoch: string };
  constructor(readonly rules: CompositionRules) {}

  confirmed(mount: Mount, frame: DeltaFrame) {
    if (!this.rules.sources.has(mount.view)) return;
    const token = frame.projectionRevision;
    if (!token?.startsWith('["compose1",')) return this.forget(mount);
    let decoded;
    try { decoded = JSON.parse(token); } catch { return this.forget(mount); }
    const [, authority, lsn, nonce, names] = decoded;
    if (!authority || !nonce || lsn !== String(frame.watermark) || !Array.isArray(names)) return this.forget(mount);
    let index = this.index.get(mount.view);
    if (!index) this.index.set(mount.view, index = new Map());
    const previous = this.grants.get(mount);
    const keys = previous?.keys ?? new Set<string>();
    const ref = previous?.ref ?? new WeakRef(mount);
    const epoch = authority + ":" + lsn;
    if (!this.latest || this.latest.authority !== authority || this.latest.watermark < frame.watermark) {
      this.latest = { authority, watermark: frame.watermark, epoch };
    }
    this.grants.set(mount, { epoch, names, token, keys, ref });
    // Only index changed root identities. Values always come from live mirrors.
    for (const { path } of frame.deltas) {
      if (path.length !== 1) continue;
      const key = path[0]!;
      let group = index.get(key);
      if (mount.detailEntry(key)) {
        if (!group) index.set(key, group = new Set());
        group.add(ref);
        keys.add(key);
      } else {
        group?.delete(ref);
        if (!group?.size) index.delete(key);
        keys.delete(key);
      }
    }
  }

  private select(target: View, params: Row): Selection | undefined {
    const rules = this.rules.targets.get(target);
    if (!rules) return;
    let remaining = 32;
    const base: Record<string, unknown> = {};
    const provenance: Selection["provenance"] = {};
    const offers: Offer[] = [];
    const key = rules.values().next().value?.relation.projection.key(params);
    if (key === undefined) return;
    for (const [view, rule] of rules) {
      for (const ref of this.index.get(view)?.get(key) ?? []) {
        if (--remaining < 0) return;
        const source = ref.deref();
        if (!source) continue;
        const grant = this.grants.get(source);
        if (!grant?.names.includes(target.name)) continue;
        const row = read(source, rule, key, params);
        if (!row) continue;
        if (grant.epoch !== this.latest?.epoch) return;
        const fields: string[] = [];
        for (const [f, column] of rule.columns) {
          if (!scalar(row[f])) continue;
          if (Object.hasOwn(base, f)) {
            if (!Object.is(row[f], base[f])) return;
            continue;
          }
          base[f] = row[f];
          provenance[f] = Object.freeze({ view: view.name, cutId: source.cutId });
          if (!isIdentity(target, column)) fields.push(column);
        }
        if (fields.length) offers.push({ source: ref, revision: grant.token, fields, rule });
      }
    }
    if (offers.length && offers.length <= maxParts) return { key, base: Object.freeze(base), offers, provenance };
  }

  preview(target: View, params: Row): QueryCoverage | null | undefined {
    if (!this.rules.targets.has(target)) return;
    const result = this.select(target, params);
    // Null prevents generic list inference from bypassing an explicit contract.
    if (!result) return null;
    return {
      source: "composition", state: "partial", freshness: "live", editable: false,
      fields: Object.keys(result.base), preview: result.base, fieldSources: Object.freeze(result.provenance),
      missing: [...projections.get(target.plan)!.fields.keys()].filter(f => !Object.hasOwn(result.base, f)),
    };
  }

  request(target: Mount) {
    const selection = this.select(target.view, target.params());
    if (!selection) return;
    const outputs = this.rules.outputs.get(target.view);
    let parts = selection.offers.map(({ source, revision, fields }) => ({ source: source.deref()!.cutId, revision, fields }));
    if (!savesBytes(selection.key, selection.base, parts, outputs)) {
      // Metadata for small donors can outweigh a medium-sized column. Try
      // one bounded subset, without narrowing the passive preview. Only
      // retained donors become dependencies of the in-flight response.
      if (parts.length < 2) return;
      const useful = parts.map(p => savesBytes(selection.key, selection.base, [p], outputs));
      parts = parts.filter((_, i) => useful[i]);
      if (!parts.length || !savesBytes(selection.key, selection.base, parts, outputs)) return;
      selection.offers = selection.offers.filter((_, i) => useful[i]);
    }
    this.pending.set(target, selection);
    return { key: selection.key, parts };
  }

  restore(target: Mount, frame: DeltaFrame): DeltaFrame | null {
    const selection = this.pending.get(target);
    this.pending.delete(target);
    const marker = frame.deltas[0];
    if (marker?.path[1] !== "@compose") return frame;
    if (!selection || marker.path[0] !== selection.key || marker.weight !== 1 || this.latest?.watermark !== frame.watermark ||
        !AsyncResult.isSuccess(marker.value) || marker.value.waiting || !marker.value.value ||
        typeof marker.value.value !== "object") return null;
    const row: Record<string, unknown> = { ...marker.value.value };
    const omitted = new Set(marker.path.slice(2));
    const params = target.params();
    if (!omitted.size || omitted.size !== marker.path.length - 2) return null;
    for (const { source, revision, fields, rule } of selection.offers) {
      const mount = source.deref();
      if (!mount || this.grants.get(mount)?.token !== revision || this.grants.get(mount)?.epoch !== this.latest.epoch ||
          !rule.relation.projection.matches(row, params, "detail")) return null;
      const current = read(mount, rule, selection.key, params);
      if (!current) return null;
      for (const column of fields) {
        const output = this.rules.outputs.get(target.view)?.get(column);
        if (output === undefined || !omitted.delete(column) || Object.hasOwn(row, column) ||
            !Object.is(current[output], selection.base[output])) return null;
        row[column] = current[output];
      }
    }
    if (omitted.size) return null;
    const deltas = frame.deltas.slice();
    deltas[0] = { ...marker, path: [selection.key], value: AsyncResult.success(row) };
    return { ...frame, deltas };
  }

  forget(mount: Mount) {
    const index = this.index.get(mount.view);
    const grant = this.grants.get(mount);
    if (index && grant) for (const key of grant.keys) {
      const group = index.get(key);
      group?.delete(grant.ref);
      if (!group?.size) index.delete(key);
    }
    this.grants.delete(mount);
    this.pending.delete(mount);
  }

  clear() {
    this.latest = undefined;
    this.index.clear();
    this.grants = new WeakMap();
    this.pending = new WeakMap();
  }
}
