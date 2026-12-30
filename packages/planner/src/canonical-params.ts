import type { Params } from "./plan.js";

type AnyRow = Record<string, unknown>;

export function canonicalParams(params: Params): string {
  let firstKey: string | undefined;
  let count = 0;
  for (const k in params) {
    if (++count > 1) break;
    firstKey = k;
  }
  if (!count) return "{}";
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.some((x) => x && typeof x === "object") ? v.map(norm) : v;
    if (v && typeof v === "object") {
      const out: AnyRow = {};
      for (const k of Object.keys(v as AnyRow).sort()) out[k] = norm((v as AnyRow)[k]);
      return out;
    }
    return v;
  };
  if (count === 1) {
    const s = JSON.stringify(norm(params[firstKey!]));
    return s === undefined ? "{}" : `{${JSON.stringify(firstKey!)}:${s}}`;
  }
  return JSON.stringify(norm(params));
}
