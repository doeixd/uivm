/**
 * Confirmed-only SSR snapshot helpers. Never serializes pending optimistic
 * overlays as authoritative state.
 */
import { IvmHydrationError } from "@doeixd/uivm-core";
import type { ViewDef } from "./query.js";
import type { Params } from "./plan.js";
import type { IvmServer } from "./server.js";
import type { IvmClient } from "./client.js";

export interface ConfirmedSnapshot {
  readonly watermark: string;
  readonly tables: Readonly<Record<string, ReadonlyArray<Record<string, unknown>>>>;
}

interface HydrationAccessLike {
  knownServerTables: ReadonlySet<string>;
  seed(watermark: bigint, tables: Record<string, readonly Record<string, unknown>[]>): void;
  snapshot(): {
    readonly watermark: bigint;
    readonly tables: Record<string, ReadonlyArray<Record<string, unknown>>>;
  };
}

const malformed = (message: string): IvmHydrationError =>
  new IvmHydrationError({ message: `Invalid hydration snapshot: ${message}` });

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

function validateSnapshot(snapshot: unknown): {
  watermark: bigint;
  tables: Record<string, ReadonlyArray<Record<string, unknown>>>;
} {
  if (!isObj(snapshot)) throw malformed("snapshot must be an object");
  const wm = snapshot.watermark;
  if (typeof wm !== "string" || !/^\d+$/.test(wm)) {
    throw malformed("watermark must be a non-negative decimal string");
  }
  const tablesRaw = snapshot.tables;
  if (!isObj(tablesRaw)) throw malformed("tables must be an object");
  const tables: Record<string, ReadonlyArray<Record<string, unknown>>> = {};
  for (const [name, rows] of Object.entries(tablesRaw)) {
    if (!Array.isArray(rows)) throw malformed(`table "${name}" must be an array of rows`);
    if (rows.some((row) => !isObj(row))) throw malformed(`table "${name}" contains a non-object row`);
    tables[name] = rows as ReadonlyArray<Record<string, unknown>>;
  }
  return { watermark: BigInt(wm), tables };
}

export function dehydrateCut(
  server: IvmServer,
  view?: ViewDef<any, any>,
  params?: Params,
  options?: { readonly session?: unknown },
): ConfirmedSnapshot {
  const provider = (server as unknown as {
    __ivmSnapshotTables?: (
      view?: ViewDef<any, any>,
      params?: Params,
      options?: { readonly session?: unknown },
    ) => Record<string, ReadonlyArray<Record<string, unknown>>>;
  }).__ivmSnapshotTables;
  const tables = provider ? provider(view, params, options) : {};
  return {
    watermark: server.stats().lsn.toString(),
    tables,
  };
}

export function dehydrateClient(client: IvmClient): ConfirmedSnapshot {
  const access = (client as unknown as { __ivmHydrationAccess?: HydrationAccessLike })
    .__ivmHydrationAccess;
  if (!access) {
    return { watermark: "0", tables: {} };
  }
  const snapshot = access.snapshot();
  const tables: Record<string, ReadonlyArray<Record<string, unknown>>> = {};
  for (const [name, rows] of Object.entries(snapshot.tables)) {
    tables[name] = rows.map((row) => ({ ...row }));
  }
  return {
    watermark: snapshot.watermark.toString(),
    tables,
  };
}

export function hydrateClient(client: IvmClient, snapshot: ConfirmedSnapshot): void {
  const validated = validateSnapshot(snapshot);
  const access = (client as unknown as { __ivmHydrationAccess?: HydrationAccessLike })
    .__ivmHydrationAccess;
  if (!access) {
    throw new IvmHydrationError({ message: "Client does not support hydration" });
  }
  const known: Record<string, readonly Record<string, unknown>[]> = {};
  for (const [name, rows] of Object.entries(validated.tables)) {
    if (!access.knownServerTables.has(name)) continue;
    known[name] = rows;
  }
  access.seed(validated.watermark, known);
}

export interface SsrPayload<TExtra = undefined> {
  readonly snapshot: ConfirmedSnapshot;
  readonly extra?: TExtra;
}

export interface HydrateFromWindowOptions {
  /** Global property name on `globalThis` / `window`. Defaults to `"__UIVM_SSR__"`. */
  readonly globalKey?: string;
  /** Delete `globalThis[globalKey]` after hydrating. Defaults to `true`. */
  readonly consume?: boolean;
}

/**
 * Reads (and by default consumes/deletes) `globalThis[globalKey]` written by SSR,
 * supporting both `{ snapshot, extra }` payloads and raw `ConfirmedSnapshot` objects,
 * hydrates `client`, and returns `{ snapshot, extra }`.
 */
export function hydrateFromWindow<TExtra = undefined>(
  client: IvmClient,
  options?: HydrateFromWindowOptions,
): SsrPayload<TExtra> | undefined {
  const globalKey = options?.globalKey ?? "__UIVM_SSR__";
  const g = globalThis as Record<string, unknown>;
  const raw = g[globalKey];
  if (raw === undefined || raw === null) return undefined;

  let snapshot: ConfirmedSnapshot;
  let extra: TExtra | undefined;

  if (isObj(raw) && "snapshot" in raw && isObj(raw.snapshot)) {
    snapshot = raw.snapshot as unknown as ConfirmedSnapshot;
    extra = raw.extra as TExtra | undefined;
  } else {
    snapshot = raw as unknown as ConfirmedSnapshot;
  }

  hydrateClient(client, snapshot);

  if (options?.consume !== false) {
    try {
      delete g[globalKey];
    } catch {
      g[globalKey] = undefined;
    }
  }

  return extra !== undefined ? { snapshot, extra } : { snapshot };
}
