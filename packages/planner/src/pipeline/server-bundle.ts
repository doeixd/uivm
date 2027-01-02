import { AsyncResult, stringifyDeltaFrame, type DeltaFrame } from "@doeixd/uivm-core";
import type { Params } from "../plan.js";
import type { BundleDefinition } from "./define-bundle.js";
import type { ClientMessage } from "../transport.js";
import type { ViewDef } from "../query.js";

type Offer = NonNullable<Extract<ClientMessage, { type: "subscribe" }>["bundle"]>;

const validId = (id: unknown) => typeof id === "string" && /^bundle:[\w-]{1,128}$/.test(id);

/** A caller can select a registered edge or chain, never provide a query graph. */
export function matchBundle(
  bundles: readonly BundleDefinition[], views: ReadonlyMap<string, ViewDef<any, any>>,
  view: ViewDef<any, any>, cutId: string, offer: Offer,
): BundleDefinition | undefined {
  if (!validId(offer.cutId) || offer.cutId === cutId || typeof offer.detail !== "string" ||
      Object.keys(offer).some(key => !["cutId", "detail", "first", "maxBytes", "page", "selected"].includes(key))) return;
  const { page, selected } = offer;
  if (selected !== undefined && typeof selected !== "string" && !Number.isFinite(selected)) return;
  if (page !== undefined && (!page || !validId(page.cutId) || page.cutId === cutId ||
      page.cutId === offer.cutId || typeof page.view !== "string" ||
      Object.keys(page).some(key => key !== "cutId" && key !== "view"))) return;
  const bundle = bundles.find(b =>
    b.detail === views.get(offer.detail) &&
    (page ? b.parent === view && b.parentId && b.list === views.get(page.view) : b.list === view));
  if (!bundle) return;
  const { first = bundle.first, maxBytes = bundle.maxBytes } = offer;
  if (!Number.isSafeInteger(first) || first < 1 || !Number.isSafeInteger(maxBytes) || maxBytes < 1) return;
  return { ...bundle, first: Math.min(first, bundle.first), maxBytes: Math.min(maxBytes, bundle.maxBytes) };
}

/** Reserve all cut IDs together. Cancelling the tail must not remove the
 * page. A new reservation can reuse an ID immediately after cancellation. */
export function reserveBundle(
  owners: Map<string, () => void>, root: string, child: string, page: string | undefined,
  busy: (key: string) => boolean,
) {
  if (owners.has(child) || busy(child) || (page && (owners.has(page) || busy(page)))) return;
  function cancelChild() {
    if (owners.get(child) === cancelChild) owners.delete(child);
  }
  function release() {
    if (owners.get(root) !== release) return;
    owners.delete(root);
    if (page) {
      owners.delete(page);
      cancelChild();
    } else owners.delete(child);
  }
  owners.set(root, release);
  if (page) owners.set(page, release);
  owners.set(child, page ? cancelChild : release);
  return {
    release,
    take() {
      if (owners.get(root) !== release) return;
      const detail = !page || owners.get(child) === cancelChild;
      release();
      return { detail };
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
  constructor(readonly members: readonly unknown[]) {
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

export function boundedBundleFrame(frame: DeltaFrame, maxBytes: number, candidates?: readonly unknown[]) {
  if (frame.hasMore) throw new RangeError("Incomplete bundle snapshot");
  if (encodedSize(frame) <= maxBytes) return frame;
  if (!candidates || candidates.length < 2) throw new BundleOverflow([]);

  // Direct includes are keyed [root, field, child]. Charge the common JSON
  // envelope once, then one comma between nonempty arrays of deltas.
  const envelope = encodedSize({ ...frame, deltas: [] });
  if (envelope >= maxBytes) throw new BundleOverflow([]);
  const groups = new Map<string, DeltaFrame["deltas"][number][]>();
  const roots = new Set<string>();
  for (const delta of frame.deltas) {
    const key = delta.path[0];
    if (key === undefined || delta.weight !== 1 || !AsyncResult.isSuccess(delta.value) ||
        delta.value.waiting || (delta.path.length !== 1 && delta.path.length !== 3)) {
      throw new RangeError("Incomplete bundle member");
    }
    if (delta.path.length === 1) roots.add(key);
    const group = groups.get(key);
    if (group) group.push(delta);
    else groups.set(key, [delta]);
  }
  let available = maxBytes - envelope;
  const members: unknown[] = [];
  for (const id of candidates) {
    const deltas = groups.get(String(id));
    if (!deltas || !roots.has(String(id))) continue;
    const bytes = encodedSize({ ...frame, deltas }) - envelope + (members.length ? 1 : 0);
    if (bytes > available) continue;
    members.push(id);
    available -= bytes;
  }
  throw new BundleOverflow(members);
}
