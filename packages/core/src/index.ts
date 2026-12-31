/**
 * @doeixd/uivm-core — wire protocol, Effect AsyncResult lifting, and small helpers.
 *
 * Everything serializable is defined through Effect Schema so BigInt clocks
 * and Failure errors round-trip safely over JSON.
 */
import { Cause, Equal, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";

export { AsyncResult, Cause, Equal, Option, Schema };

// ---------------------------------------------------------------------------
// Typed domain errors (PLAN §2, §3.4 / FR-11)
// ---------------------------------------------------------------------------

const ErrorFields = {
  message: Schema.String,
  table: Schema.optionalKey(Schema.String),
  key: Schema.optionalKey(Schema.String),
} as const;

export const ValidationIssueSchema = Schema.Struct({
  path: Schema.optionalKey(Schema.String),
  message: Schema.String,
});
export type ValidationIssue = {
  readonly path?: string;
  readonly message: string;
};

export class IvmAuthError extends Schema.TaggedError<IvmAuthError>()(
  "IvmAuthError",
  ErrorFields,
) {}
export class IvmValidationError extends Schema.TaggedError<IvmValidationError>()(
  "IvmValidationError",
  {
    ...ErrorFields,
    issues: Schema.optionalKey(Schema.Array(ValidationIssueSchema)),
  },
) {}
export class IvmNotFoundError extends Schema.TaggedError<IvmNotFoundError>()(
  "IvmNotFoundError",
  ErrorFields,
) {}
export class IvmConflictError extends Schema.TaggedError<IvmConflictError>()(
  "IvmConflictError",
  {
    ...ErrorFields,
    expectedVersion: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
    actualVersion: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
    currentRow: Schema.optionalKey(Schema.Unknown),
  },
) {}
export class IvmOfflineError extends Schema.TaggedError<IvmOfflineError>()(
  "IvmOfflineError",
  ErrorFields,
) {}
export class IvmHydrationError extends Schema.TaggedError<IvmHydrationError>()(
  "IvmHydrationError",
  ErrorFields,
) {}

const isTaggedError = (tag: string, error: unknown): boolean => {
  if (error === null || typeof error !== "object") return false;
  const candidate = error as { _tag?: unknown; name?: unknown };
  return candidate._tag === tag || candidate.name === tag;
};

export const isIvmAuthError = (error: unknown): error is IvmAuthError =>
  isTaggedError("IvmAuthError", error);
export const isIvmValidationError = (error: unknown): error is IvmValidationError =>
  isTaggedError("IvmValidationError", error);
export const isIvmNotFoundError = (error: unknown): error is IvmNotFoundError =>
  isTaggedError("IvmNotFoundError", error);
export const isIvmConflictError = (error: unknown): error is IvmConflictError =>
  isTaggedError("IvmConflictError", error);
export const isIvmOfflineError = (error: unknown): error is IvmOfflineError =>
  isTaggedError("IvmOfflineError", error);
export const isIvmHydrationError = (error: unknown): error is IvmHydrationError =>
  isTaggedError("IvmHydrationError", error);

export const IvmErrorSchema = Schema.Union([
  IvmAuthError,
  IvmValidationError,
  IvmNotFoundError,
  IvmConflictError,
  IvmOfflineError,
  IvmHydrationError,
  Schema.Defect(),
]);
export type IvmError =
  | IvmAuthError
  | IvmValidationError
  | IvmNotFoundError
  | IvmConflictError
  | IvmOfflineError
  | IvmHydrationError;

// ---------------------------------------------------------------------------
// Wire protocol schema (PLAN §2)
// ---------------------------------------------------------------------------

// Allow renderer-only bundles to omit unused wire schema construction.
export const ClockSchema = /* @__PURE__ */ Schema.Struct({
  serverLsn: Schema.BigIntFromString,
  clientSeq: Schema.Number,
});
export type Clock = typeof ClockSchema.Type;

export const KeyPathSchema = Schema.NonEmptyArray(Schema.String);
export type KeyPath = readonly [string, ...ReadonlyArray<string>];

export type Entry<A, E = unknown> = AsyncResult.AsyncResult<A, E>;

export const EntrySchema = /* @__PURE__ */ AsyncResult.Schema({
  success: Schema.Unknown,
  error: IvmErrorSchema,
});

export const DeltaSchema = /* @__PURE__ */ Schema.Struct({
  path: KeyPathSchema,
  value: EntrySchema,
  weight: /* @__PURE__ */ Schema.Literals([1, -1]),
  clock: ClockSchema,
  ackClientSeq: /* @__PURE__ */ Schema.optionalKey(Schema.Number),
});

export type Delta<A = unknown, E = unknown> = {
  readonly path: KeyPath;
  readonly value: Entry<A, E>;
  readonly weight: 1 | -1;
  readonly clock: Clock;
  readonly ackClientSeq?: number;
};

export const PROTOCOL_VERSION = 1 as const;

export const PrioritySchema = /* @__PURE__ */ Schema.Literals([
  "critical",
  "user-visible",
  "background",
  "idle",
]);
export type Priority = "critical" | "user-visible" | "background" | "idle";

export const WindowReadyMetaSchema = /* @__PURE__ */ Schema.Struct({
  requestId: Schema.Number,
  appliedLimit: Schema.Number,
  hasMore: Schema.Boolean,
  exhausted: /* @__PURE__ */ Schema.optionalKey(Schema.Boolean),
  rejected: /* @__PURE__ */ Schema.optionalKey(Schema.Boolean),
});

export type WindowReadyMeta = {
  readonly requestId: number;
  readonly appliedLimit: number;
  readonly hasMore: boolean;
  readonly exhausted?: boolean;
  readonly rejected?: boolean;
};

export const DeltaFrameSchema = /* @__PURE__ */ Schema.Struct({
  cutId: Schema.String,
  watermark: Schema.BigIntFromString,
  deltas: /* @__PURE__ */ Schema.Array(DeltaSchema),
  paramEpoch: /* @__PURE__ */ Schema.optionalKey(Schema.Number),
  clientId: /* @__PURE__ */ Schema.optionalKey(Schema.String),
  protocolVersion: /* @__PURE__ */ Schema.optionalKey(Schema.Number),
  hasMore: /* @__PURE__ */ Schema.optionalKey(Schema.Boolean),
  windowReady: /* @__PURE__ */ Schema.optionalKey(WindowReadyMetaSchema),
  capabilities: /* @__PURE__ */ Schema.optionalKey(/* @__PURE__ */ Schema.Array(Schema.String)),
  projectionRevision: /* @__PURE__ */ Schema.optionalKey(Schema.String),
  atomicOperationId: /* @__PURE__ */ Schema.optionalKey(Schema.String),
});

export type DeltaFrame = {
  readonly cutId: string;
  readonly watermark: bigint;
  readonly deltas: ReadonlyArray<Delta>;
  readonly paramEpoch?: number;
  readonly clientId?: string;
  readonly protocolVersion?: number;
  readonly hasMore?: boolean;
  readonly windowReady?: WindowReadyMeta;
  readonly capabilities?: readonly string[];
  /** Server-issued revision for the confirmed contents of one source cut. */
  readonly projectionRevision?: string;
  /** An authoritative change represented by this cut's data frame. */
  readonly atomicOperationId?: string;
};

export const DeltaFrameWireCodec = /* @__PURE__ */ Schema.toCodecJson(DeltaFrameSchema);
export const DeltaFrameJsonCodec = /* @__PURE__ */ Schema.fromJsonString(DeltaFrameWireCodec);

export const encodeDeltaFrame = (frame: DeltaFrame): unknown =>
  Schema.encodeSync(DeltaFrameWireCodec)(frame as any);

export const decodeDeltaFrame = (wire: unknown): DeltaFrame =>
  Schema.decodeUnknownSync(DeltaFrameWireCodec)(wire) as DeltaFrame;

export const stringifyDeltaFrame = (frame: DeltaFrame): string =>
  Schema.encodeSync(DeltaFrameJsonCodec)(frame as any);

export const parseDeltaFrame = (json: string): DeltaFrame =>
  Schema.decodeUnknownSync(DeltaFrameJsonCodec)(json) as DeltaFrame;

// ---------------------------------------------------------------------------
// LiveStream interface (consumed by h.keyedList)
// ---------------------------------------------------------------------------

export interface LiveStream<A = unknown, E = unknown> {
  readonly path?: KeyPath;
  /** Compare on notification to skip key snapshots when only row values changed. */
  readonly orderVersion?: () => number;
  keys(): readonly string[];
  get(key: string): Entry<A, E> | undefined;
  entries(): ReadonlyMap<string, Entry<A, E>>;
  /** Auto-tracked unwrapped `Success` row values in stream order. */
  values?(): readonly A[];
  /** Auto-tracked unwrapped `Success` row value for `key` (or `undefined`). */
  value?(key: string): A | undefined;
  subscribe(listener: (deltas: ReadonlyArray<Delta<A, E>>) => void): () => void;
  dispose?(): void;
}

// ---------------------------------------------------------------------------
// Zero-dependency reactive tracking seam (plugged in by `@doeixd/uivm/dom`)
// ---------------------------------------------------------------------------

export interface LiveSubscribable<T = unknown> {
  get(): T;
  subscribe(listener: (value: T) => void): () => void;
}

export interface StreamSubscribable {
  subscribe(listener: (...args: any[]) => void): () => void;
}

export interface ReactiveBridge {
  readValue<T>(source: LiveSubscribable<T>, cacheKey?: object, granular?: boolean): T;
  trackStream(source: StreamSubscribable): void;
  /** Optional reactive effect runner (wired by `@doeixd/uivm/dom`) for tracking Solid signals/accessors in planner APIs. */
  observe?(fn: () => void): () => void;
}

export interface LiveValue<T> extends LiveSubscribable<T> {
  /** Read the current value (automatically reactive inside `@doeixd/uivm/dom`). */
  (): T;
}

let activeReactiveBridge: ReactiveBridge | undefined;

/** Check for a registered bridge without creating a temporary reactive subscription. */
export function hasReactiveBridge(): boolean {
  return activeReactiveBridge !== undefined;
}

/** Registers the DOM reactivity bridge (called once by `@doeixd/uivm/dom`). */
export function setReactiveBridge(bridge: ReactiveBridge | undefined): void {
  activeReactiveBridge = bridge;
}

/** Reads a `LiveSubscribable` reactively if a DOM bridge is active, otherwise calls `source.get()`. */
export function trackLiveValue<T>(
  source: LiveSubscribable<T>,
  cacheKey?: object,
  granular = false,
): T {
  return activeReactiveBridge
    ? activeReactiveBridge.readValue(source, cacheKey, granular)
    : source.get();
}

/** Tracks a `LiveStream` dependency if a DOM bridge is active. */
export function trackLiveStream(source: StreamSubscribable): void {
  activeReactiveBridge?.trackStream(source);
}

/** Runs `fn` reactively if a DOM bridge with `observe` is active, otherwise invokes `fn()` once and returns a no-op disposer. */
export function observeReactive(fn: () => void): () => void {
  if (activeReactiveBridge?.observe) {
    return activeReactiveBridge.observe(fn);
  }
  fn();
  return () => {};
}

/** Builds a callable, auto-tracked `LiveValue<T>` backed by `getRaw` + `subscribe`. */
export function createLiveValue<T>(
  getRaw: () => T,
  subscribe: (listener: (value: T) => void) => () => void,
  cacheKey?: object,
  granular = false,
): LiveValue<T> {
  const raw: LiveSubscribable<T> = { get: getRaw, subscribe };
  const read = (): T => trackLiveValue(raw, cacheKey ?? fn, granular);
  const fn = Object.assign(read, { get: read, subscribe }) as LiveValue<T>;
  return fn;
}

// ---------------------------------------------------------------------------
// Clock & path helpers
// ---------------------------------------------------------------------------

export const clock = (serverLsn: bigint = 0n, clientSeq: number = 0): Clock => ({
  serverLsn,
  clientSeq,
});

export const isNewerClock = (a: Clock, b: Clock): boolean =>
  a.serverLsn !== b.serverLsn ? a.serverLsn > b.serverLsn : a.clientSeq > b.clientSeq;

export const pathKey = (path: KeyPath): string => JSON.stringify(path);

export const isPathPrefix = (prefix: KeyPath, path: KeyPath): boolean =>
  prefix.length <= path.length && prefix.every((p, i) => path[i] === p);

export const pathStartsWith = (path: KeyPath, prefix: KeyPath): boolean =>
  isPathPrefix(prefix, path);

// ---------------------------------------------------------------------------
// AsyncResult lifts & filters (§2, FR-1, FR-8)
// ---------------------------------------------------------------------------

/** Lift a unary map through AsyncResult. Delegates to AsyncResult.map. */
export const mapEntry = <A, B, E>(
  entry: Entry<A, E>,
  f: (a: A) => B,
): Entry<B, E> => AsyncResult.map(entry, f);

/**
 * FR-8: Initial entries stay mounted. Otherwise evaluate the predicate against
 * the current or previous success value (AsyncResult.value returns the previous
 * success for a Failure).
 */
export const matchesFilter = <A, E>(
  entry: Entry<A, E>,
  predicate: (value: A) => boolean,
): boolean => {
  if (AsyncResult.isInitial(entry)) return true;
  return Option.match(AsyncResult.value(entry), {
    onNone: () => false,
    onSome: predicate,
  });
};

const previousValueOf = <A, E>(entry: Entry<A, E>): Option.Option<A> => {
  if (AsyncResult.isSuccess(entry)) return Option.some(entry.value);
  if (AsyncResult.isFailure(entry)) {
    return Option.map(entry.previousSuccess, (s) => s.value);
  }
  return Option.none();
};

const previousSuccessOf = <A, E>(
  entry: Entry<A, E>,
): Option.Option<AsyncResult.Success<A, E>> => {
  if (AsyncResult.isSuccess(entry)) return Option.some(entry);
  if (AsyncResult.isFailure(entry)) return entry.previousSuccess;
  return Option.none();
};

/**
 * Entry ∩ Entry inner join lift, following the PLAN §2 table exactly.
 */
export const liftInnerJoin = <A, B, E1, E2>(
  left: Entry<A, E1>,
  right: Entry<B, E2>,
): Entry<readonly [A, B], E1 | E2> => {
  const waiting = left.waiting || right.waiting;
  if (AsyncResult.isInitial(left)) return AsyncResult.initial(waiting);
  if (AsyncResult.isSuccess(left)) {
    const a = left.value;
    if (AsyncResult.isInitial(right)) return AsyncResult.initial(true);
    if (AsyncResult.isSuccess(right)) {
      return AsyncResult.success([a, right.value] as const, { waiting });
    }
    const previousSuccess = Option.map(right.previousSuccess, (s) =>
      AsyncResult.success([a, s.value] as const, { waiting: s.waiting }),
    );
    return AsyncResult.failure(right.cause as Cause.Cause<E1 | E2>, {
      previousSuccess,
      waiting,
    });
  }
  // Left is a Failure: propagate its cause and join any previous success.
  const previousSuccess = Option.flatMap(previousSuccessOf(left), (ls) =>
    Option.map(previousValueOf(right), (b) =>
      AsyncResult.success([ls.value, b] as const, { waiting: ls.waiting }),
    ),
  );
  return AsyncResult.failure(left.cause as Cause.Cause<E1 | E2>, {
    previousSuccess,
    waiting,
  });
};

/**
 * Entry ⟕ Entry left join lift. Right stays an Entry inside the pair so
 * templates can render waiting/failure state for the optional relation.
 */
export const liftLeftJoin = <A, B, E1, E2>(
  left: Entry<A, E1>,
  right: Entry<B, E2>,
): Entry<readonly [A, Entry<B, E2>], E1 | E2> => {
  if (AsyncResult.isInitial(left)) return AsyncResult.initial(left.waiting);
  if (AsyncResult.isSuccess(left)) {
    const waiting = left.waiting || right.waiting;
    if (AsyncResult.isInitial(right)) {
      return AsyncResult.success([left.value, right] as const, { waiting: true });
    }
    return AsyncResult.success([left.value, right] as const, { waiting });
  }
  const previousSuccess = Option.map(previousSuccessOf(left), (ls) =>
    AsyncResult.success([ls.value, right] as const, { waiting: ls.waiting }),
  );
  return AsyncResult.failure(left.cause as Cause.Cause<E1 | E2>, {
    previousSuccess,
    waiting: left.waiting,
  });
};
