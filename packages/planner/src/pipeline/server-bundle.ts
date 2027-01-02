import { AsyncResult, stringifyDeltaFrame, type DeltaFrame } from "@doeixd/uivm-core";
import type { Params } from "../plan.js";
import type { BundleDefinition } from "./define-bundle.js";
import type { ClientMessage } from "../transport.js";
import type { ViewDef } from "../query.js";

type Offer = NonNullable<Extract<ClientMessage, { type: "subscribe" }>["bundle"]>;

const validId = (id: unknown) => typeof id === "string" && /^bundle:[\w-]{1,128}$/.test(id);
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;

type Preview = NonNullable<BundleDefinition["overflowPreview"]> & {
  readonly cutId: string;
  readonly scopeValue: unknown;
};

export interface BundleBranch {
  readonly maxBytes: number;
  readonly watermark?: bigint;
  readonly part:
    | { kind: "detail"; memberKey?: string; preview?: Preview }
    | { kind: "preview"; preview: Preview }
    | { kind: "index"; maxRows: number }
    | { kind: "page"; bundle: BundleDefinition; childId?: string; indexId?: string; previewId?: string;
        selected?: string | number };
}

/** A caller can select a registered edge or chain, never provide a query graph. */
export function matchBundle(
  bundles: readonly BundleDefinition[], views: ReadonlyMap<string, ViewDef<any, any>>,
  view: ViewDef<any, any>, cutId: string, offer: Offer,
): BundleDefinition | undefined {
  if (!validId(offer.cutId) || offer.cutId === cutId || typeof offer.detail !== "string" ||
      Object.keys(offer).some(key =>
        !["cutId", "detail", "first", "maxBytes", "page", "selected", "index", "sameWatermark", "overflowPreview"].includes(key))) return;
  const { page, selected, index, sameWatermark, overflowPreview } = offer;
  if (sameWatermark !== undefined && typeof sameWatermark !== "boolean") return;
  if (index !== undefined && (!index || !validId(index.cutId) || index.cutId === cutId ||
      index.cutId === offer.cutId || index.cutId === page?.cutId || typeof index.view !== "string" ||
      !positive(index.maxRows) || !positive(index.maxBytes) ||
      Object.keys(index).some(key => !["cutId", "view", "maxRows", "maxBytes"].includes(key)))) return;
  if (selected !== undefined && typeof selected !== "string" && !Number.isFinite(selected)) return;
  if (overflowPreview !== undefined && (!overflowPreview || !validId(overflowPreview.cutId) ||
      [cutId, offer.cutId, index?.cutId, page?.cutId].includes(overflowPreview.cutId) ||
      typeof overflowPreview.view !== "string" || !positive(overflowPreview.maxBytes) ||
      Object.keys(overflowPreview).some(key => !["cutId", "view", "maxBytes"].includes(key)))) return;
  if (page !== undefined && (!page || !validId(page.cutId) || page.cutId === cutId ||
      page.cutId === offer.cutId || typeof page.view !== "string" ||
      Object.keys(page).some(key => key !== "cutId" && key !== "view"))) return;
  const bundle = bundles.find(b =>
    b.detail === views.get(offer.detail) &&
    (page ? b.parent === view && b.parentId && b.list === views.get(page.view) : b.list === view));
  if (!bundle) return;
  const { first = bundle.first, maxBytes = bundle.maxBytes } = offer;
  if (!positive(first) || !positive(maxBytes)) return;
  const { index: registered, overflowPreview: preview, ...base } = bundle;
  return {
    ...base, first: Math.min(first, bundle.first), maxBytes: Math.min(maxBytes, bundle.maxBytes),
    sameWatermark: !!(sameWatermark || bundle.sameWatermark),
    ...(preview && overflowPreview && bundle.sameWatermark && views.get(overflowPreview.view) === preview.view && {
      overflowPreview: { ...preview, maxBytes: Math.min(preview.maxBytes, overflowPreview.maxBytes) },
    }),
    ...(index && registered && views.get(index.view) === registered.view && {
      index: {
        ...registered,
        maxRows: Math.min(index.maxRows, registered.maxRows),
        maxBytes: Math.min(index.maxBytes, registered.maxBytes),
      },
    }),
  };
}

/** Reserve all cut IDs together. Cancelling the tail must not remove the
 * page. A new reservation can reuse an ID immediately after cancellation. */
export function reserveBundle(
  owners: Map<string, () => void>, root: string, child: string | undefined,
  page: string | undefined, index: string | undefined, preview: string | undefined,
  busy: (key: string) => boolean,
) {
  if (page && (owners.has(page) || busy(page))) return;
  function reserve(key: string | undefined) {
    if (!key || owners.has(key) || busy(key)) return;
    const owned = () => owners.get(key) === cancel;
    const cancel = () => { if (owned()) owners.delete(key); };
    owners.set(key, cancel);
    return { owned, cancel };
  }
  const detailSlot = reserve(child);
  const indexSlot = reserve(index);
  const previewSlot = (!child || detailSlot) ? reserve(preview) : undefined;
  if (!page && !detailSlot && !indexSlot && !previewSlot) return;
  function beforeSibling(key: string | undefined, start: () => void) {
    const hold = reserve(key);
    try {
      start();
      return hold?.owned();
    } finally {
      hold?.cancel();
    }
  }
  function release() {
    if (owners.get(root) !== release) return;
    owners.delete(root);
    if (page) owners.delete(page);
    detailSlot?.cancel();
    indexSlot?.cancel();
    previewSlot?.cancel();
  }
  owners.set(root, release);
  if (page) owners.set(page, release);
  return {
    release,
    hasPreview: () => previewSlot?.owned() === true,
    take() {
      if (owners.get(root) !== release) return;
      const detail = detailSlot?.owned();
      const hasIndex = indexSlot?.owned();
      const hasPreview = previewSlot?.owned();
      release();
      return {
        detail, index: hasIndex, preview: hasPreview,
        // A subscription can synchronously notify observers. Keep the sibling
        // cancellable across those callbacks, including unsubscribe + ID reuse.
        beforeIndex: (start: () => void) => beforeSibling(hasIndex ? index : undefined, start),
        beforePreview: (start: () => void) => beforeSibling(hasPreview ? preview : undefined, start),
      };
    },
  };
}

/** Authorize the transition from one parent row, never from route params alone. */
export function pageParams(bundle: BundleDefinition, params: Params, frame: DeltaFrame): Params | undefined {
  const id = bundle.parentId;
  if (!id || frame.hasMore || frame.deltas.length !== 1 || Object.keys(params).length !== 1) return;
  const values = params[id.key];
  if (values?.length !== 1 || !(typeof values[0] === "string" || Number.isFinite(values[0]))) return;
  const delta = frame.deltas[0]!;
  if (delta.weight !== 1 || delta.path.length !== 1 || delta.path[0] !== String(values[0]) ||
      !AsyncResult.isSuccess(delta.value) || delta.value.waiting ||
      (delta.value.value as Record<string, unknown>)?.[id.serverColumn] !== values[0]) return;
  return { [bundle.scope.key]: [values[0]] };
}

/** The initial snapshot of a shared arrangement may be in insertion order.
 * Reconstruct the declared order from visible root columns only. Unknown
 * order or membership means no speculative child. */
export function bundleParams(bundle: BundleDefinition, params: Params, frame: DeltaFrame, selected?: string | number): Params | undefined {
  const { scope, detailScope, id, list, first } = bundle;
  const values = params[scope.key];
  if (values?.length !== 1 || Object.keys(params).length !== 1 ||
      !(typeof values[0] === "string" || Number.isFinite(values[0]))) return;
  const order = list.plan.server.orderBy.map(({ expression, compareOptions }) => ({
    column: (expression as { path: string[] }).path[1]!,
    direction: compareOptions.direction === "desc" ? -1 : 1,
  }));
  const rows: Record<string, string | number>[] = [];
  const keys = new Set<string>();
  for (const delta of frame.deltas) {
    if (delta.weight !== 1 || delta.path.length !== 1 ||
        !AsyncResult.isSuccess(delta.value) || delta.value.waiting) return;
    const row = delta.value.value as Record<string, string | number>;
    const key = row[id.serverColumn];
    if (row[scope.serverColumn] !== values[0] || String(key) !== delta.path[0] || keys.has(String(key))) return;
    for (const { column } of order) {
      const value = row[column];
      if (!(typeof value === "string" || Number.isFinite(value)) ||
          (rows.length && typeof rows[0]![column] !== typeof value)) return;
    }
    keys.add(String(key));
    rows.push(row);
  }
  if (!rows.length) return;
  rows.sort((a, b) => {
    for (const { column, direction } of order) {
      if (a[column] !== b[column]) return a[column]! < b[column]! ? -direction : direction;
    }
    return 0;
  });
  const count = Math.min(first, list.plan.client.limit?.count ?? first);
  const members = rows.slice(0, count).map(row => row[id.serverColumn]!);
  // Intent may change packing order, never expand authorized membership.
  const at = selected === undefined ? -1 : members.indexOf(selected);
  if (at > 0) members.unshift(...members.splice(at, 1));
  return { [detailScope.key]: values, [id.key]: members };
}

/** Internal signal to discard the original cut before registering a narrower
 * one. Never filter a baseline in place while retaining unfiltered deltas. */
export class BundleOverflow extends RangeError {
  constructor(readonly members: readonly unknown[], readonly skipped: readonly unknown[] = [], readonly allowance = 0) {
    super("Bundle exceeds first-frame budget");
  }
}

const encoder = new TextEncoder();
const encodedSize = (frame: DeltaFrame) => encoder.encode(stringifyDeltaFrame(frame)).byteLength;

export function remainingBundleBytes(frame: DeltaFrame, maxBytes: number) {
  const remaining = maxBytes - encodedSize(frame);
  if (remaining < 0) throw new BundleOverflow([]);
  return remaining;
}

/** Only the initial handoff is budgeted. Never deliver a partial index as the
 * baseline for a full live query. Watermark equality is an admission check. */
export function checkBundleFrame(frame: DeltaFrame, branch: BundleBranch, params: Params, previewActive = false) {
  const { watermark, part, maxBytes } = branch;
  if (watermark !== undefined && frame.watermark !== watermark) {
    throw new RangeError("Bundle watermark changed");
  }
  if (part.kind === "page") return remainingBundleBytes(frame, maxBytes);
  if (part.kind === "preview") {
    const { id, scope, scopeValue } = part.preview;
    const expected = new Set(params[id.key]);
    if (watermark === undefined || !frame.deltas.length || frame.deltas.some(d => {
      if (d.path.length !== 1 || d.weight !== 1 || !AsyncResult.isSuccess(d.value) || d.value.waiting) return true;
      const row = d.value.value as Record<string, unknown>;
      return row[scope.serverColumn] !== scopeValue || String(row[id.serverColumn]) !== d.path[0] ||
        !expected.delete(row[id.serverColumn]);
    })) throw new RangeError("Invalid bundle preview");
  }
  if (part.kind === "index" && (frame.deltas.length > part.maxRows ||
      frame.deltas.some(d => d.path.length !== 1 || d.weight !== 1 ||
        !AsyncResult.isSuccess(d.value) || d.value.waiting))) {
    throw new RangeError("Invalid bundle index");
  }
  boundedBundleFrame(frame, maxBytes, part.kind === "detail" && part.memberKey ? params[part.memberKey] : undefined,
    part.kind === "detail" && previewActive && watermark !== undefined ? part.preview : undefined);
  return 0;
}

export function boundedBundleFrame(frame: DeltaFrame, maxBytes: number, candidates?: readonly unknown[], preview?: Preview) {
  if (frame.hasMore) throw new RangeError("Incomplete bundle snapshot");
  if (encodedSize(frame) <= maxBytes) return frame;
  if (!candidates || (!preview && candidates.length < 2)) throw new BundleOverflow([]);

  // Direct includes are keyed [root, field, child]. Charge the common JSON
  // envelope once, then one comma between nonempty arrays of deltas.
  const envelope = encodedSize({ ...frame, deltas: [] });
  const groups = new Map<string, DeltaFrame["deltas"][number][]>();
  const roots = new Map<string, Record<string, unknown>>();
  for (const delta of frame.deltas) {
    const key = delta.path[0];
    if (key === undefined || delta.weight !== 1 || !AsyncResult.isSuccess(delta.value) ||
        delta.value.waiting || (delta.path.length !== 1 && delta.path.length !== 3)) {
      throw new RangeError("Incomplete bundle member");
    }
    if (delta.path.length === 1) roots.set(key, delta.value.value as Record<string, unknown>);
    const group = groups.get(key);
    if (group) group.push(delta);
    else groups.set(key, [delta]);
  }
  const allowance = preview ? Math.min(maxBytes, preview.maxBytes) : 0;
  let available = maxBytes - envelope - allowance;
  const members: unknown[] = [];
  const skipped: unknown[] = [];
  for (const id of candidates) {
    const deltas = groups.get(String(id));
    const root = roots.get(String(id));
    if (!deltas || !root) continue;
    const bytes = encodedSize({ ...frame, deltas }) - envelope + (members.length ? 1 : 0);
    if (bytes > available) {
      if (preview && root[preview.id.serverColumn] === id &&
          root[preview.scope.serverColumn] === preview.scopeValue) skipped.push(id);
      continue;
    }
    members.push(id);
    available -= bytes;
  }
  throw new BundleOverflow(members, skipped, allowance);
}
