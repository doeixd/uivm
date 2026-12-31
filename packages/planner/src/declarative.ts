/**
 * Declarative schema-first database builders (`defineDb`, `server`, `local`,
 * `singleton`, `persistent`) and composable retention policies (`retainLast`,
 * `expireAfter`).
 *
 * Every declaration lowers directly to standard UIVM `table` / `localTable` /
 * `localSingleton` descriptors (or passes native TanStack DB `Collection` /
 * `CollectionOptions` and `tableFromDrizzle` definitions straight through).
 */
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { Schema } from "@doeixd/uivm-core";
import {
  localSingleton,
  localTable,
  table,
  type LocalSingleton,
  type LocalSingletonOptions,
  type LocalTableOptions,
  type Table,
  type TableOptions,
  type TableSchemaInput,
} from "./query.js";

// ---------------------------------------------------------------------------
// Composable retention policies for UIVM-owned disposable local tables
// ---------------------------------------------------------------------------

export interface RetainLastPolicy {
  readonly __ivmPolicy: "retainLast";
  readonly count: number;
}

export interface ExpireAfterPolicy<Row extends object = any> {
  readonly __ivmPolicy: "expireAfter";
  readonly ttlMs: number | ((row: Readonly<Row>) => number | undefined);
}

export type LocalTablePolicy<Row extends object = any> =
  | RetainLastPolicy
  | ExpireAfterPolicy<Row>;

/** Retain at most the last `count` inserted rows (FIFO eviction; lowers to `maxRows`). */
export function retainLast(count: number): RetainLastPolicy {
  if (!Number.isFinite(count) || count < 1) {
    throw new RangeError(`retainLast(count): count must be a finite number >= 1 (received ${count})`);
  }
  return { __ivmPolicy: "retainLast", count: Math.floor(count) };
}

/** Auto-expire rows after `msOrFn` milliseconds (lowers to `ttlMs`). */
export function expireAfter<Row extends object = any>(
  msOrFn: number | ((row: Readonly<Row>) => number | undefined),
): ExpireAfterPolicy<Row> {
  if (typeof msOrFn === "number" && (!Number.isFinite(msOrFn) || msOrFn < 0)) {
    throw new RangeError(`expireAfter(ms): duration must be a finite number >= 0 (received ${msOrFn})`);
  }
  return { __ivmPolicy: "expireAfter", ttlMs: msOrFn };
}

function lowerPolicies<Row extends object>(
  policies: readonly LocalTablePolicy<Row>[] | undefined,
  explicitMaxRows: number | undefined,
  explicitTtlMs: number | ((row: Readonly<Row>) => number | undefined) | undefined,
): {
  readonly maxRows?: number;
  readonly ttlMs?: number | ((row: Readonly<Row>) => number | undefined);
} {
  let maxRows = explicitMaxRows;
  let ttlMs = explicitTtlMs;
  let seenRetain = explicitMaxRows !== undefined;
  let seenExpire = explicitTtlMs !== undefined;
  for (const p of policies ?? []) {
    if (p.__ivmPolicy === "retainLast") {
      if (seenRetain) {
        throw new Error("Duplicate or contradictory retention policy: retainLast / maxRows specified more than once.");
      }
      seenRetain = true;
      maxRows = p.count;
    } else if (p.__ivmPolicy === "expireAfter") {
      if (seenExpire) {
        throw new Error("Duplicate or contradictory expiration policy: expireAfter / ttlMs specified more than once.");
      }
      seenExpire = true;
      ttlMs = p.ttlMs;
    }
  }
  return {
    ...(maxRows !== undefined ? { maxRows } : {}),
    ...(ttlMs !== undefined ? { ttlMs } : {}),
  };
}

// ---------------------------------------------------------------------------
// Schema row / input inference helpers
// ---------------------------------------------------------------------------

type InferSchemaRow<S> =
  S extends Schema.Codec<infer Out, any, any, any>
    ? Out extends object
      ? Out
      : Record<string, any>
    : S extends StandardSchemaV1<any, infer Out>
      ? Out extends object
        ? Out
        : Record<string, any>
      : Record<string, any>;

type InferSchemaIn<S> =
  S extends Schema.Codec<any, infer In, any, any>
    ? In extends object
      ? In
      : Record<string, any>
    : S extends StandardSchemaV1<infer In, any>
      ? In extends object
        ? In
        : Record<string, any>
      : InferSchemaRow<S>;

// ---------------------------------------------------------------------------
// Anonymous declarative blueprints (resolved using object key in defineDb/createDb)
// ---------------------------------------------------------------------------

export interface ServerDeclOptions<Row extends object, InputRow extends object = Row>
  extends Omit<TableOptions<Row, InputRow>, "schema"> {
  /** Stable logical table name override (defaults to the property key in `defineDb` / `createDb`). */
  readonly name?: string;
}

export interface LocalDeclOptions<Row extends object, InputRow extends object = Row>
  extends Omit<LocalTableOptions<Row, InputRow>, "schema" | "collection"> {
  /** Stable logical table name override (defaults to the property key in `defineDb` / `createDb`). */
  readonly name?: string;
  /** Composable retention/expiration policies (`retainLast(n)`, `expireAfter(msOrFn)`). */
  readonly policies?: readonly LocalTablePolicy<Row>[];
}

export interface SingletonDeclOptions extends LocalSingletonOptions {
  /** Stable logical name override (defaults to the property key in `defineDb` / `createDb`). */
  readonly name?: string;
}

export interface PersistentDeclOptions {
  /** Explicit storage key (distinct from row key). */
  readonly key: string;
  /** Explicit persistence scope (`"device"` shared on browser, or `"session"` cleared/namespaced on session reset). */
  readonly scope: "device" | "session";
  /** Opt in to multi-tab `BroadcastChannel` sync. */
  readonly broadcast?: boolean;
  /** Stable logical name override (defaults to the property key in `defineDb` / `createDb`). */
  readonly name?: string;
}

import type { AtomicColumns, AtomicEnabled } from "./atomic.js";
export { atomic, type AtomicInteger, type AtomicTx, type AtomicChanges, type AtomicAdd, type AtomicOperation } from "./atomic.js";

interface WithAtomic<Row extends object, InputRow extends object> {
  withAtomic<const A extends AtomicColumns<Row>>(fields: A & Record<Exclude<keyof A, keyof AtomicColumns<Row>>, never>):
    ServerTableDecl<Row, InputRow> & AtomicEnabled<keyof A & string>;
}

export interface ServerTableDecl<
  Row extends object = Record<string, any>,
  InputRow extends object = Row,
> {
  readonly __ivmDecl: "server";
  readonly name?: string;
  readonly schema?: TableSchemaInput<Row, InputRow>;
  readonly options?: ServerDeclOptions<Row, InputRow>;
  readonly __row?: Row;
  readonly __input?: InputRow;
}

export interface LocalTableDecl<
  Row extends object = Record<string, any>,
  InputRow extends object = Row,
> {
  readonly __ivmDecl: "local";
  readonly name?: string;
  readonly schema?: TableSchemaInput<Row, InputRow>;
  readonly options?: LocalDeclOptions<Row, InputRow>;
  readonly __row?: Row;
  readonly __input?: InputRow;
}

export interface SingletonDecl<State extends object = Record<string, any>> {
  readonly __ivmDecl: "singleton";
  readonly name?: string;
  readonly initial: State;
  readonly options?: SingletonDeclOptions;
  readonly __state?: State;
}

export interface PersistentDecl<State extends object = Record<string, any>> {
  readonly __ivmDecl: "persistent";
  readonly name?: string;
  readonly initial: State;
  readonly options: PersistentDeclOptions;
  readonly __state?: State;
}

export type AnyDbDecl =
  | ServerTableDecl<any, any>
  | LocalTableDecl<any, any>
  | SingletonDecl<any>
  | PersistentDecl<any>;

export type MaterializeDbDecl<T> =
  T extends ServerTableDecl<infer Row, infer InputRow>
    ? Table<Row, "server", InputRow> & (T extends AtomicEnabled ? AtomicEnabled<T["__atomicFields"]> : {})
    : T extends LocalTableDecl<infer Row, infer InputRow>
      ? Table<Row, "local", InputRow>
      : T extends SingletonDecl<infer State>
        ? LocalSingleton<State>
        : T extends PersistentDecl<infer State>
          ? LocalSingleton<State>
          : T;

function isSchemaLike(v: unknown): boolean {
  if (!v || (typeof v !== "object" && typeof v !== "function")) return false;
  return "~standard" in v || typeof (v as { ast?: unknown }).ast === "object";
}

/** Declares a server-owned table inside `defineDb` / `createDb` (name inferred from property key unless `options.name` is set). */
export function server<S extends TableSchemaInput<any, any>>(
  schema: S,
  options?: ServerDeclOptions<InferSchemaRow<S>, InferSchemaIn<S>>,
): ServerTableDecl<InferSchemaRow<S>, InferSchemaIn<S>> & WithAtomic<InferSchemaRow<S>, InferSchemaIn<S>>;
export function server<Row extends object, InputRow extends object = Row>(
  options?: ServerDeclOptions<Row, InputRow>,
): ServerTableDecl<Row, InputRow> & WithAtomic<Row, InputRow>;
export function server(schemaOrOpts?: any, maybeOpts?: any): ServerTableDecl<any, any> {
  const schema = isSchemaLike(schemaOrOpts);
  const options = schema ? maybeOpts : schemaOrOpts;
  const decl: ServerTableDecl<any, any> = {
    __ivmDecl: "server",
    ...(schema ? { schema: schemaOrOpts } : {}),
    options,
    ...(options?.name ? { name: options.name } : {}),
  };
  return Object.defineProperty(decl, "withAtomic", {
    value: (atomic: unknown) => ({ ...decl, options: { ...options, atomic } }),
  });
}

/** Declares a UIVM-owned local table inside `defineDb` / `createDb` (supports `policies: [retainLast(n), expireAfter(...)]`). */
export function local<S extends TableSchemaInput<any, any>>(
  schema: S,
  options?: LocalDeclOptions<InferSchemaRow<S>, InferSchemaIn<S>>,
): LocalTableDecl<InferSchemaRow<S>, InferSchemaIn<S>>;
export function local<Row extends object, InputRow extends object = Row>(
  options?: LocalDeclOptions<Row, InputRow>,
): LocalTableDecl<Row, InputRow>;
export function local(schemaOrOpts?: any, maybeOpts?: any): LocalTableDecl<any, any> {
  const opts: LocalDeclOptions<any, any> | undefined = isSchemaLike(schemaOrOpts)
    ? maybeOpts
    : schemaOrOpts;
  // Validate policies eagerly at declaration time
  if (opts?.policies) {
    lowerPolicies(opts.policies, opts.maxRows, opts.ttlMs);
  }
  if (isSchemaLike(schemaOrOpts)) {
    return {
      __ivmDecl: "local",
      schema: schemaOrOpts,
      options: opts,
      ...(opts?.name ? { name: opts.name } : {}),
    };
  }
  return {
    __ivmDecl: "local",
    options: opts,
    ...(opts?.name ? { name: opts.name } : {}),
  };
}

/** Declares a browser-owned reactive singleton inside `defineDb` / `createDb` (name inferred from property key). */
export function singleton<State extends object>(
  initial: State,
  options?: SingletonDeclOptions,
): SingletonDecl<State> {
  return {
    __ivmDecl: "singleton",
    initial: { ...initial },
    ...(options ? { options } : {}),
    ...(options?.name ? { name: options.name } : {}),
  };
}

/**
 * Declares a persisted reactive singleton with an explicit storage `key` and
 * explicit `scope` (`"device"` or `"session"`).
 */
export function persistent<State extends object>(
  initial: State,
  options: PersistentDeclOptions,
): PersistentDecl<State> {
  if (!options?.key || typeof options.key !== "string") {
    throw new TypeError("persistent(initial, options): explicit non-empty storage `key` is required.");
  }
  if (options.scope !== "device" && options.scope !== "session") {
    throw new TypeError('persistent(initial, options): explicit `scope` ("device" | "session") is required.');
  }
  return {
    __ivmDecl: "persistent",
    initial: { ...initial },
    options,
    ...(options.name ? { name: options.name } : {}),
  };
}

export function isDbDecl(value: unknown): value is AnyDbDecl {
  return (
    value !== null &&
    typeof value === "object" &&
    "__ivmDecl" in value &&
    ((value as AnyDbDecl).__ivmDecl === "server" ||
      (value as AnyDbDecl).__ivmDecl === "local" ||
      (value as AnyDbDecl).__ivmDecl === "singleton" ||
      (value as AnyDbDecl).__ivmDecl === "persistent")
  );
}

/** Materializes an anonymous declaration using its object property key as the default logical name. */
export function materializeDbDecl(propKey: string, decl: AnyDbDecl): Table<any, any, any> | LocalSingleton<any> {
  const logicalName = decl.name ?? propKey;
  if (decl.__ivmDecl === "server") {
    const { name: _n, ...rest } = decl.options ?? {};
    return table(logicalName, {
      ...rest,
      ...(decl.schema ? { schema: decl.schema } : {}),
    });
  }
  if (decl.__ivmDecl === "local") {
    const { name: _n, policies, maxRows, ttlMs, ...rest } = decl.options ?? {};
    const lowered = lowerPolicies(policies, maxRows, ttlMs);
    return localTable(logicalName, {
      ...rest,
      ...(decl.schema ? { schema: decl.schema } : {}),
      ...lowered,
    });
  }
  if (decl.__ivmDecl === "singleton") {
    const { name: _n, ...rest } = decl.options ?? {};
    return localSingleton(logicalName, decl.initial, rest);
  }
  // persistent
  const { name: _n, key: storageKey, scope, broadcast } = decl.options;
  const s = localSingleton(logicalName, decl.initial, {
    persist: storageKey,
    ...(broadcast !== undefined ? { broadcast } : {}),
  });
  Object.defineProperty(s.__ivmTable, "persistScope", {
    value: scope,
    enumerable: true,
    configurable: true,
  });
  return s;
}
