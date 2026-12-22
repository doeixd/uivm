import { describe, expect, it } from "vitest";
import {
  AsyncResult,
  Cause,
  IvmAuthError,
  IvmValidationError,
  Option,
  clock,
  decodeDeltaFrame,
  encodeDeltaFrame,
  isIvmAuthError,
  isIvmValidationError,
  isNewerClock,
  isPathPrefix,
  liftInnerJoin,
  liftLeftJoin,
  mapEntry,
  matchesFilter,
  parseDeltaFrame,
  pathKey,
  pathStartsWith,
  stringifyDeltaFrame,
  type DeltaFrame,
  type Entry,
} from "../src/index.js";

const success = <A>(value: A, waiting = false): Entry<A> =>
  AsyncResult.success(value, { waiting }) as Entry<A>;
const failure = <A>(error: unknown, prev?: A, waiting = false): Entry<A> => {
  const previousSuccess =
    prev !== undefined
      ? Option.some(AsyncResult.success(prev, { waiting: false }))
      : Option.none();
  return AsyncResult.fail(error, { previousSuccess, waiting }) as Entry<A>;
};
const initial = <A>(waiting = false): Entry<A> =>
  AsyncResult.initial<A, unknown>(waiting) as Entry<A>;

describe("@doeixd/uivm-core AsyncResult lifts (FR-1, FR-8)", () => {
  it("matchesFilter evaluates Success and Failure.previousSuccess and keeps Initial", () => {
    expect(matchesFilter(success(5), (n) => n > 3)).toBe(true);
    expect(matchesFilter(success(2), (n) => n > 3)).toBe(false);
    expect(matchesFilter(failure("boom", 5), (n) => n > 3)).toBe(true);
    expect(matchesFilter(failure("boom"), (n: number) => n > 3)).toBe(false);
    expect(matchesFilter(failure("boom", 2), (n) => n > 3)).toBe(false);
    expect(matchesFilter(initial<number>(), (n) => n > 3)).toBe(true);
  });

  it("mapEntry delegates to AsyncResult.map preserving waiting & previousSuccess", () => {
    const s = mapEntry(success(2, true), (n) => n * 10);
    expect(AsyncResult.isSuccess(s) && s.value === 20 && s.waiting === true).toBe(true);
    const f = mapEntry(failure<number>("e", 2), (n) => n * 10) as AsyncResult.Failure<number, unknown>;
    expect(AsyncResult.isFailure(f)).toBe(true);
    expect(Option.isSome(f.previousSuccess)).toBe(true);
    expect(f.previousSuccess.value.value).toBe(20);
    expect(AsyncResult.isInitial(mapEntry(initial<number>(), (n) => n))).toBe(true);
  });

  it("liftInnerJoin follows the spec table", () => {
    // Initial ∩ any -> Initial(waiting: l || r)
    const i = liftInnerJoin(initial<number>(false), success("x", true));
    expect(AsyncResult.isInitial(i) && i.waiting).toBe(true);
    const i2 = liftInnerJoin(success("x", true), initial<number>(true));
    expect(AsyncResult.isInitial(i2) && i2.waiting).toBe(true);
    // Success(a) ∩ Initial -> Initial(waiting: true)
    const si = liftInnerJoin(success(1), initial<string>(false));
    expect(AsyncResult.isInitial(si) && si.waiting).toBe(true);
    // Success ∩ Success
    const ss = liftInnerJoin(success(1, true), success("x", false));
    expect(AsyncResult.isSuccess(ss)).toBe(true);
    if (AsyncResult.isSuccess(ss)) {
      expect(ss.value).toEqual([1, "x"]);
      expect(ss.waiting).toBe(true);
    }
    // Success ∩ Failure(prev Some) -> Failure(prev Some([a,b]), right cause)
    const sf = liftInnerJoin(success(1), failure<string>("bad", "prev")) as AsyncResult.Failure<
      readonly [number, string],
      unknown
    >;
    expect(AsyncResult.isFailure(sf)).toBe(true);
    expect(Option.isSome(sf.previousSuccess)).toBe(true);
    expect(sf.previousSuccess.value.value).toEqual([1, "prev"]);
    expect(Cause.findErrorOption(sf.cause)).toEqual(Option.some("bad"));
    // Success ∩ Failure(prev None) -> Failure(prev None)
    const sfn = liftInnerJoin(success(1), failure<string>("bad")) as AsyncResult.Failure<
      readonly [number, string],
      unknown
    >;
    expect(Option.isNone(sfn.previousSuccess)).toBe(true);
    // Left Failure propagates left cause and previous if joinable
    const fs = liftInnerJoin(failure<number>("left", 4), success("y")) as AsyncResult.Failure<
      readonly [number, string],
      unknown
    >;
    expect(Cause.findErrorOption(fs.cause)).toEqual(Option.some("left"));
    expect(Option.isSome(fs.previousSuccess)).toBe(true);
    expect(fs.previousSuccess.value.value).toEqual([4, "y"]);
    // Left Failure with no previous -> no previous
    const fn = liftInnerJoin(failure<number>("left"), success("y")) as AsyncResult.Failure<
      readonly [number, string],
      unknown
    >;
    expect(Option.isNone(fn.previousSuccess)).toBe(true);
  });

  it("liftLeftJoin follows the spec table", () => {
    const li = liftLeftJoin(initial<number>(true), success("x"));
    expect(AsyncResult.isInitial(li) && li.waiting).toBe(true);
    const li2 = liftLeftJoin(initial<number>(false), success("x", true));
    expect(AsyncResult.isInitial(li2) && li2.waiting).toBe(false);
    const si = liftLeftJoin(success(1), initial<string>(false));
    expect(AsyncResult.isSuccess(si)).toBe(true);
    if (AsyncResult.isSuccess(si)) {
      expect(si.waiting).toBe(true);
      expect(AsyncResult.isInitial(si.value[1])).toBe(true);
    }
    const sf = liftLeftJoin(success(1), failure<string>("bad", "prev"));
    expect(AsyncResult.isSuccess(sf)).toBe(true);
    if (AsyncResult.isSuccess(sf)) {
      expect(AsyncResult.isFailure(sf.value[1])).toBe(true);
      expect(sf.waiting).toBe(false);
    }
    const lf = liftLeftJoin(failure<number>("e", 2), success("x")) as AsyncResult.Failure<
      readonly [number, Entry<string, unknown>],
      unknown
    >;
    expect(AsyncResult.isFailure(lf)).toBe(true);
    expect(Option.isSome(lf.previousSuccess)).toBe(true);
    if (Option.isSome(lf.previousSuccess)) {
      expect(lf.previousSuccess.value.value[0]).toBe(2);
      expect(AsyncResult.isSuccess(lf.previousSuccess.value.value[1])).toBe(true);
    }
  });
});

describe("@doeixd/uivm-core Schema wire codec", () => {
  it("round-trips frames with BigInt clocks, Error instances, plain errors and all entry states", () => {
    const frame: DeltaFrame = {
      cutId: "cut-1",
      watermark: 12345678901234567890n,
      deltas: [
        { path: ["t1"], value: success({ id: "t1", n: 1 }, true), weight: 1, clock: clock(7n, 0) },
        {
          path: ["t1", "comments", "c1"],
          value: failure(new Error("rejected"), { id: "c1" }),
          weight: -1,
          clock: clock(8n, 3),
          ackClientSeq: 3,
        },
        { path: ["t2"], value: AsyncResult.initial(true), weight: 1, clock: clock(0n, 1) },
        {
          path: ["t3"],
          value: AsyncResult.fail("plain string failure", { waiting: true }),
          weight: 1,
          clock: clock(9n, 0),
        },
      ],
    };
    const json = stringifyDeltaFrame(frame);
    const back = parseDeltaFrame(json);
    expect(back.cutId).toBe("cut-1");
    expect(back.watermark).toBe(12345678901234567890n);
    expect(back.deltas[0]!.path).toEqual(["t1"]);
    expect(back.deltas[0]!.value.waiting).toBe(true);
    expect(back.deltas[0]!.clock.serverLsn).toBe(7n);
    expect(back.deltas[1]!.ackClientSeq).toBe(3);
    const f = back.deltas[1]!.value as AsyncResult.Failure<any, unknown>;
    expect(AsyncResult.isFailure(f)).toBe(true);
    expect(Option.isSome(f.previousSuccess)).toBe(true);
    expect(f.previousSuccess.value.value).toEqual({ id: "c1" });
    const found = Cause.findErrorOption(f.cause);
    expect(Option.isSome(found)).toBe(true);
    if (Option.isSome(found)) expect(found.value).toBeInstanceOf(Error);
    expect(AsyncResult.isInitial(back.deltas[2]!.value)).toBe(true);
    const plain = back.deltas[3]!.value as AsyncResult.Failure<any, unknown>;
    expect(AsyncResult.isFailure(plain)).toBe(true);
    expect(Cause.findErrorOption(plain.cause)).toEqual(Option.some("plain string failure"));

    const encoded = encodeDeltaFrame(frame);
    expect(typeof (encoded as { watermark: unknown }).watermark).toBe("string");
    expect(decodeDeltaFrame(encoded).watermark).toBe(frame.watermark);
    expect(decodeDeltaFrame(JSON.parse(JSON.stringify(encoded))).deltas.length).toBe(4);
  });

  it("preserves tagged IvmErrors (_tag, table, key, message) across JSON wire round-trips", () => {
    const frame: DeltaFrame = {
      cutId: "@ack",
      watermark: 12n,
      deltas: [
        {
          path: ["todos", "t1"],
          value: AsyncResult.fail(
            new IvmAuthError({ message: "Denied", table: "todos", key: "t1" }),
            {
              previousSuccess: Option.some(AsyncResult.success({ id: "t1", title: "Old" })),
              waiting: false,
            },
          ),
          weight: -1,
          clock: clock(12n, 0),
          ackClientSeq: 4,
        },
        {
          path: ["todos", "t2"],
          value: AsyncResult.fail(
            new IvmValidationError({ message: "Empty title", table: "todos", key: "t2" }),
            { waiting: false },
          ),
          weight: -1,
          clock: clock(12n, 0),
          ackClientSeq: 5,
        },
      ],
    };

    const back = parseDeltaFrame(stringifyDeltaFrame(frame));
    const d0 = back.deltas[0]!.value;
    expect(AsyncResult.isFailure(d0)).toBe(true);
    if (AsyncResult.isFailure(d0)) {
      const errOpt = Cause.findErrorOption(d0.cause);
      expect(Option.isSome(errOpt)).toBe(true);
      if (Option.isSome(errOpt)) {
        expect(errOpt.value).toBeInstanceOf(IvmAuthError);
        expect(isIvmAuthError(errOpt.value)).toBe(true);
        expect(errOpt.value._tag).toBe("IvmAuthError");
        expect(errOpt.value.table).toBe("todos");
        expect(errOpt.value.key).toBe("t1");
        expect(errOpt.value.message).toBe("Denied");
      }
      const rendered = AsyncResult.builder(d0 as Entry<unknown, IvmAuthError>)
        .onErrorTag("IvmAuthError", (e) => `auth:${e.table}:${e.key}`)
        .orElse(() => "other");
      expect(rendered).toBe("auth:todos:t1");
    }

    const d1 = back.deltas[1]!.value;
    expect(AsyncResult.isFailure(d1)).toBe(true);
    if (AsyncResult.isFailure(d1)) {
      const errOpt = Cause.findErrorOption(d1.cause);
      expect(Option.isSome(errOpt) && isIvmValidationError(errOpt.value)).toBe(true);
    }
  });

  it("key path and clock helpers", () => {
    expect(pathKey(["a", "b"])).toBe('["a","b"]');
    expect(isPathPrefix(["a"], ["a", "b"])).toBe(true);
    expect(isPathPrefix(["a", "b"], ["a"])).toBe(false);
    expect(pathStartsWith(["a", "b"], ["a"])).toBe(true);
    expect(isNewerClock(clock(2n, 0), clock(1n, 99))).toBe(true);
    expect(isNewerClock(clock(1n, 2), clock(1n, 1))).toBe(true);
    expect(isNewerClock(clock(1n, 1), clock(1n, 1))).toBe(false);
  });
});
