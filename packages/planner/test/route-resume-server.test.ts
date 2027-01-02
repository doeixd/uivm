// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { AsyncResult, clock, parseDeltaFrame, stringifyDeltaFrame, type DeltaFrame } from "@doeixd/uivm-core";
import { checkpoint, RESUME_MARKER, type CheckpointRow } from "../src/pipeline/route-resume.js";
import { createRouteResumeServer } from "../src/pipeline/route-resume-server.js";

const row = (key: string, text = "stable".repeat(70)): CheckpointRow => ({ key, value: { id: key, text } });
const digest = (...rows: CheckpointRow[]) => checkpoint(rows).digest;
const frame = (...rows: CheckpointRow[]): DeltaFrame => ({
  cutId: "page", watermark: 13n, paramEpoch: 4, hasMore: true, capabilities: ["example"],
  deltas: rows.map(({ key, value }) => ({
    path: [key], value: AsyncResult.success(value), weight: 1, clock: clock(13n),
  })),
});
const options = { views: ["page", "other"] };
const a = row("a"), b = row("b"), c = row("c");
function indices(result: DeltaFrame, offer: string) {
  const first = result.deltas[0]!;
  expect(first.path).toEqual([RESUME_MARKER, offer]);
  expect(first.weight).toBe(1);
  expect(first.clock).toEqual(clock(13n));
  if (!AsyncResult.isSuccess(first.value)) throw Error("Missing checkpoint marker");
  return first.value.value;
}
afterEach(() => { vi.restoreAllMocks(); });

describe("server route checkpoint compression", () => {
  it("indexes sorted historical rows in current frame order and sends only changed or new rows", () => {
    const { compress } = createRouteResumeServer(options);
    const hidden = row("removed", "no longer authorized");
    const base = frame(hidden, c, a, b);
    const offer = digest(hidden, c, a, b);
    expect(compress("page", "p", "", base)).toBe(base);
    const changed = row("b", "edited"), inserted = row("z", "new");
    const next = frame(c, changed, a, inserted);
    const compressed = compress("page", "p", offer, next);
    const wire = stringifyDeltaFrame(compressed);
    expect(wire.length).toBeLessThan(stringifyDeltaFrame(next).length);
    expect(wire).not.toContain("removed");
    expect(wire).not.toContain("no longer authorized");
    expect(indices(parseDeltaFrame(wire), offer)).toEqual([2, -1, 0, -1]);
    expect(compressed.deltas.slice(1)).toEqual([next.deltas[1], next.deltas[3]]);
    expect({ ...compressed, deltas: [] }).toEqual({ ...next, deltas: [] });
    expect(next.deltas).toHaveLength(4);
    const current = digest(c, changed, a, inserted);
    expect(indices(compress("page", "p", current, next), current)).toEqual([2, 1, 0, 3]);
  });

  it("scopes history by view and parameters and registers a valid cache miss for next time", () => {
    const { compress } = createRouteResumeServer(options);
    const value = frame(a);
    const offer = digest(a);
    compress("page", "one", "", value);
    expect(compress("page", "two", offer, value)).toBe(value);
    expect(compress("other", "one", offer, value)).toBe(value);
    expect(indices(compress("page", "two", offer, value), offer)).toEqual([0]);
    expect(compress("private", "one", "", value)).toBe(value);
    expect(compress("private", "one", offer, value)).toBe(value);
  });

  it("never matches a different key by value alone or sends a larger conditional response", () => {
    const { compress } = createRouteResumeServer(options);
    compress("page", "p", "", frame(a));
    const rekeyed = frame({ ...a, key: "other" });
    expect(compress("page", "p", digest(a), rekeyed)).toBe(rekeyed);
    const tiny = { key: "a", value: { id: "a" } };
    const small = frame(tiny);
    compress("page", "p", "", small);
    expect(compress("page", "p", digest(tiny), small)).toBe(small);
  });

  it("ignores malformed offers without poisoning the bounded history", () => {
    const { compress } = createRouteResumeServer({ ...options, maxEntries: 1 });
    compress("page", "p", "", frame(a));
    const other = frame(b);
    for (const bad of ["a", "A".repeat(64), "g".repeat(64), "0".repeat(65)]) {
      expect(compress("page", "p", bad, other)).toBe(other);
    }
    expect(indices(compress("page", "p", digest(a), frame(a)), digest(a))).toEqual([0]);
  });

  it("falls back atomically for partial, ambiguous or non-JSON input and preserves the previous snapshot", () => {
    const { compress } = createRouteResumeServer({ ...options, maxEntries: 1 });
    compress("page", "p", "", frame(a));
    const base = frame(a, b);
    const other = base.deltas[1]!;
    const invalid: DeltaFrame[] = [
      frame(), frame(a, a), frame(a, { key: "z", value: { n: 1n } }),
      ...[
        { ...other, path: ["a", "comments", "n"] as const },
        { ...other, weight: -1 as const },
        { ...other, ackClientSeq: 7 },
        { ...other, clock: clock(12n) },
        { ...other, value: AsyncResult.success(b.value, { waiting: true }) },
        { ...other, value: AsyncResult.initial(true) },
        { ...other, value: AsyncResult.fail(Error("denied")) },
      ].map(delta => ({ ...base, deltas: [base.deltas[0]!, delta] })),
    ];
    for (const next of invalid) expect(compress("page", "p", digest(a), next)).toBe(next);
    expect(indices(compress("page", "p", digest(a), frame(a)), digest(a))).toEqual([0]);
  });

  it("expires old snapshots and evicts the least recently used history", () => {
    const time = vi.spyOn(Date, "now").mockReturnValue(1000);
    const { compress } = createRouteResumeServer({ ...options, ttlMs: 100, maxEntries: 2 });
    compress("page", "p", "", frame(a));
    compress("page", "p", "", frame(b));
    expect(indices(compress("page", "p", digest(a), frame(a)), digest(a))).toEqual([0]);
    compress("page", "p", "", frame(c));
    const older = frame(b);
    expect(compress("page", "p", digest(b), older)).toBe(older);
    time.mockReturnValue(1100);
    expect(compress("page", "p", digest(b), older)).toBe(older);
    expect(indices(compress("page", "p", digest(b), older), digest(b))).toEqual([0]);
  });

  it("bounds rows, UTF-8 frame bytes and the aggregate retained history", () => {
    const { compress } = createRouteResumeServer({ ...options, maxRows: 1, maxBytes: 1000 });
    const multi = frame(a, b);
    const large = row("large", "💡".repeat(300));
    const huge = frame(large);
    for (const [value, offer] of [[multi, digest(a, b)], [huge, digest(large)]] as const) {
      expect(compress("page", "p", "", value)).toBe(value);
      expect(compress("page", "p", offer, value)).toBe(value);
    }
    const value = frame(a);
    const params = "x".repeat(450);
    compress("page", params, "", value);
    expect(indices(compress("page", params, digest(a), value), digest(a))).toEqual([0]);
    compress("page", params + "2", "", value);
    expect(compress("page", params, digest(a), value)).toBe(value);
  });

  it("rejects invalid limits", () => {
    for (const field of ["maxEntries", "maxRows", "maxBytes", "ttlMs"]) {
      for (const n of [0, -1, NaN, Infinity, 1.5]) {
        expect(() => createRouteResumeServer({ ...options, [field]: n })).toThrow(RangeError);
      }
    }
  });
});
