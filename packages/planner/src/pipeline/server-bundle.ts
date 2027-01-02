import { AsyncResult, stringifyDeltaFrame, type DeltaFrame } from "@doeixd/uivm-core";
import type { Params } from "../plan.js";
import type { BundleDefinition } from "./define-bundle.js";
import type { ClientMessage } from "../transport.js";

type Offer = NonNullable<Extract<ClientMessage, { type: "subscribe" }>["bundle"]>;

export function limitBundle(bundle: BundleDefinition, offer: Offer): BundleDefinition | undefined {
  const { first = bundle.first, maxBytes = bundle.maxBytes } = offer;
  if (!Number.isSafeInteger(first) || first < 1 || !Number.isSafeInteger(maxBytes) || maxBytes < 1) return;
  return { ...bundle, first: Math.min(first, bundle.first), maxBytes: Math.min(maxBytes, bundle.maxBytes) };
}

/** The initial snapshot of a shared arrangement may be in insertion order.
 * Reconstruct the declared order from visible root columns only. Unknown
 * order or membership means no speculative child. */
export function bundleParams(bundle: BundleDefinition, params: Params, frame: DeltaFrame): Params | undefined {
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
  return { [detailScope.key]: values, [id.key]: rows.slice(0, count).map(row => row[id.serverColumn]) };
}

/** A truncated first frame would invalidate every later live delta. Discard
 * the entire optional child instead, leaving normal reads available. */
export function boundedBundleFrame(frame: DeltaFrame, maxBytes: number) {
  if (frame.hasMore || new TextEncoder().encode(stringifyDeltaFrame(frame)).byteLength > maxBytes) {
    throw new RangeError("Incomplete bundle snapshot");
  }
  return frame;
}
