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

function validateSnapshot(snapshot: unknown): {
  watermark: bigint;
  tables: Record<string, ReadonlyArray<Record<string, unknown>>>;
} {
  if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    throw malformed("snapshot must be an object");
  }
  const candidate = snapshot as Record<string, unknown>;
  const watermarkText = candidate.watermark;
  if (typeof watermarkText !== "string" || !/^\d+$/.test(watermarkText)) {
    throw malformed("watermark must be a non-negative decimal string");
  }
  let watermark: bigint;
  try {
    watermark = BigInt(watermarkText);
  } catch {
    throw malformed("watermark is not a valid bigint");
  }
  const tablesRaw = candidate.tables;
  if (tablesRaw === null || typeof tablesRaw !== "object" || Array.isArray(tablesRaw)) {
    throw malformed("tables must be an object");
  }
  const tables: Record<string, ReadonlyArray<Record<string, unknown>>> = {};
  for (const [name, rows] of Object.entries(tablesRaw as Record<string, unknown>)) {
    if (!Array.isArray(rows)) throw malformed(`table "${name}" must be an array of rows`);
    for (const row of rows) {
      if (row === null || typeof row !== "object" || Array.isArray(row)) {
        throw malformed(`table "${name}" contains a non-object row`);
      }
    }
    tables[name] = rows as ReadonlyArray<Record<string, unknown>>;
  }
  return { watermark, tables };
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
