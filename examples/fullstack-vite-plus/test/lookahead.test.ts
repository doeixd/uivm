import { expect, it } from "vitest";
import { createLookahead } from "../src/client/lookahead.js";

it("predicts nine extra filtered keys at five steps/sec, reverses and expires", () => {
  let now = 0;
  const p = createLookahead(() => now);
  const ids = Array.from({ length: 60 }, (_, i) => "i" + (i * 2));
  const read = (i: number) => p.predict("p", ids[i]!, 2000);
  p.step("p", ids, 20, 1);
  expect(read(21)).toEqual([]);
  now += 200;
  p.step("p", ids, 21, 1);
  expect(read(22)).toEqual(ids.slice(26, 35));
  expect(p.predict("other", ids[22]!, 2000)).toEqual([]);
  expect(read(21)).toEqual([]);
  now += 200;
  p.step("p", ids, 22, -1);
  expect(read(21)).toEqual([]);
  now += 50;
  p.step("p", ids, 21, -1);
  expect(read(20)).toEqual(ids.slice(4, 17).reverse());
  now += 2500;
  expect(read(20)).toEqual([]);
});

it("never wraps, crosses scopes, or carries a prediction across cache reset", () => {
  let now = 0;
  const p = createLookahead(() => now);
  const ids = [..."abcdefgh"];
  p.step("p", ids, 0, 1);
  now += 100;
  p.step("q", ids, 1, 1);
  expect(p.predict("q", "c", 2000)).toEqual([]);
  now += 100;
  p.step("q", ids, 2, 1);
  expect(p.predict("q", "d", 2000)).toEqual(["h"]);
  p.reset();
  expect(p.predict("q", "d", 2000)).toEqual([]);
});
