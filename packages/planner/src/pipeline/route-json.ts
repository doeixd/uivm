// Compare whole projections. A changed field, a missing field or a different
// child order needs a separate version. Never merge columns across queries.
export function canonical(row: Record<string, unknown>) {
  function normalize(value: unknown): unknown {
    if (value === null || typeof value === "string" || typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value))) return value;
    if (Array.isArray(value)) return Array.from(value, normalize);
    if (typeof value !== "object" ||
        (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null))
      throw new TypeError("Expected JSON route data");
    return Object.fromEntries(Object.keys(value).sort().map(key =>
      [key, normalize((value as Record<string, unknown>)[key])]));
  }
  return JSON.stringify(normalize(row));
}
