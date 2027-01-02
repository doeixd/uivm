import { expect, it, vi } from "vitest";
import { resolveAuthorizedPrefix, type AuthorizedPrefix } from "../src/pipeline-entry.js";

type Issue = { id: number; project: string };
const page = Array.from({ length: 25 }, (_, id) => ({ id, project: "A" }));
const options: AuthorizedPrefix<Issue, number, Issue> = {
  page, equivalent: true, isCurrent: () => true,
  key: row => row.project === "A" ? row.id : undefined,
  compare: (a, b) => a.id - b.id,
  resolve: async keys => new Map(keys.map(id => [id, page[id]!])),
  matches: (a, b) => a.id === b.id && a.project === b.project,
  encode: (_, detail) => new TextEncoder().encode(JSON.stringify(detail)),
};

it("selects a single bounded prefix and cannot nominate a key outside it", async () => {
  const resolve = vi.fn(options.resolve);
  const result = await resolveAuthorizedPrefix({ ...options, resolve, selected: 13 });
  expect(resolve).toHaveBeenCalledExactlyOnceWith([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  if (result.status !== "complete") throw Error(result.status);
  expect([...result.parts.values()].map(part => JSON.parse(new TextDecoder().decode(part)))).toEqual(page.slice(0, 10));
  expect(await resolveAuthorizedPrefix({ ...options, page: [], resolve })).toMatchObject({ status: "complete", bytes: 0 });
  expect(resolve).toHaveBeenCalledTimes(1);
});

it("defers the tail at the encoded cap after prioritizing the selected issue", async () => {
  const encode = vi.fn(() => new TextEncoder().encode("☃"));
  const result = await resolveAuthorizedPrefix({ ...options, encode, first: 4, maxBytes: 5, selected: 2 });
  if (result.status !== "partial") throw Error(result.status);
  expect(result.bytes).toBe(3);
  expect([...result.parts.keys()]).toEqual([2]);
  expect([...result.missing.entries()]).toEqual([[0, "overflow"], [1, "overflow"], [3, "overflow"]]);
  expect(encode).toHaveBeenCalledTimes(2);
});

it("fails closed on invalid scope, order, changed filters, revision loss or batch rejection", async () => {
  const resolve = vi.fn(options.resolve);
  for (const invalid of [
    { page: [{ id: 1, project: "B" }] }, { page: [page[0]!, page[0]!] },
    { page: [...page].reverse() }, { equivalent: false }, { isCurrent: () => false },
  ]) {
    expect(await resolveAuthorizedPrefix({ ...options, resolve, ...invalid })).toEqual({ status: "fallback" });
  }
  expect(resolve).not.toHaveBeenCalled();
  let current = true;
  const result = await resolveAuthorizedPrefix({ ...options, isCurrent: () => current,
    resolve: keys => { current = false; return resolve(keys); } });
  expect(result).toEqual({ status: "fallback" });
  resolve.mockRejectedValueOnce(new Error("failed"));
  expect(await resolveAuthorizedPrefix({ ...options, resolve })).toEqual({ status: "fallback" });
});

it("isolates missing, cross-scope, mismatched and failed parts without exposing unrequested keys", async () => {
  const result = await resolveAuthorizedPrefix({
    ...options, first: 5,
    resolve: async () => new Map([[1, page[2]!], [2, { id: 2, project: "B" }],
      [3, page[3]!], [4, page[4]!], [9, page[9]!]]),
    encode: (id, row) => {
      if (id === 3) throw Error("bad part");
      return options.encode(id, row);
    },
  });
  if (result.status !== "partial") throw Error(result.status);
  expect([...result.parts.keys()]).toEqual([4]);
  expect([...result.missing.keys()]).toEqual([0, 1, 2, 3]);
});
