import { IvmAuthError, IvmNotFoundError, IvmValidationError } from "@doeixd/uivm-core";
import { addFields, type AtomicWire } from "./atomic.js";
import type { AtomicChange, AtomicReceipt, AtomicRow, AtomicSnapshotStore, AtomicStore } from "./atomic-store.js";
import type { TableMeta } from "./query.js";

function invalid(table: string, key: string, message: string) {
  return new IvmValidationError({ table, key, message });
}

export function protectAtomic(meta: TableMeta, key: string, row: AtomicRow, before?: AtomicRow) {
  if (!meta.atomic) return;
  for (const [field, rule] of Object.entries(meta.atomic)) {
    const n = row[field];
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < rule.min || n > rule.max ||
        (before && n !== before[field])) {
      throw invalid(meta.name, key, "Invalid or replaced atomic-only field: " + field);
    }
  }
}

export async function runAtomic(wire: AtomicWire, authority: string | undefined, scope: string | undefined,
    store: AtomicStore | AtomicSnapshotStore | undefined, metaFor: (table: string) => TableMeta | undefined,
    validate: (table: string, meta: TableMeta, key: string, row: AtomicRow) => AtomicRow,
    authorize: (meta: TableMeta, key: string, before: AtomicRow, after: AtomicRow) => Promise<boolean>,
    closed: () => boolean, publish: (changes: AtomicChange[]) => void) {
  if (!store || !authority || !scope || wire?.authority !== authority ||
      typeof wire.operationId !== "string" || !/^\d{13}:[a-f0-9-]{36}$/.test(wire.operationId) ||
      !Array.isArray(wire.steps) || !wire.steps.length || wire.steps.length > 128) {
    throw invalid("@atomic", "", "Atomic operation unavailable or malformed");
  }
  const issued = Number(wire.operationId.slice(0, 13));
  const expires = issued + 300_000;
  const id = JSON.stringify([scope, wire.operationId]);
  const fingerprint = JSON.stringify(wire.steps.map(s => {
    if (!s || typeof s.table !== "string" || typeof s.key !== "string" || !s.key ||
        s.table.length > 512 || s.key.length > 2048 || !s.changes || typeof s.changes !== "object" ||
        Array.isArray(s.changes) || Object.keys(s.changes).length > 64 ||
        Object.keys(s).some(k => !["table", "key", "changes"].includes(k))) {
      throw invalid("@atomic", "", "Malformed atomic step");
    }
    const fields = Object.keys(s.changes).sort().map(k => {
      const op = s.changes[k];
      if (k.length > 256 || !op || Object.keys(op).length !== 1 || !Number.isSafeInteger(op.add) || !op.add) {
        throw invalid(s.table, s.key, "Malformed atomic addition");
      }
      return [k, op.add];
    });
    return [s.table, s.key, fields];
  }));
  if (fingerprint.length > 65536) throw invalid("@atomic", "", "Atomic payload too large");
  for (const step of wire.steps) {
    if (!metaFor(step.table)?.atomic) throw invalid("@atomic", "", "Unsupported atomic table");
  }
  function fail(kind: AtomicReceipt["rejection"]) {
    const { table, key } = wire.steps[0]!;
    if (kind === "unauthorized") throw new IvmAuthError({ table, key, message: "Unauthorized atomic operation" });
    if (kind === "missing") throw new IvmNotFoundError({ table, key, message: "Missing atomic target" });
    if (kind) throw invalid(table, key, "Invalid atomic transition");
  }
  for (let attempt = 0; attempt < 16; attempt++) {
    if (issued > Date.now() + 30_000 || expires < Date.now()) throw invalid("@atomic", "", "Expired atomic operation");
    const snapshot = "snapshot" in store ? await store.snapshot(id, wire.steps) : store;
    const prior = snapshot.lookup(id);
    if (prior && prior.fingerprint !== fingerprint) throw invalid("@atomic", "", "Operation ID payload mismatch");
    const staged = new Map<string, AtomicChange>();
    let rejection: AtomicReceipt["rejection"];
    for (const { table, key, changes } of wire.steps) {
      const meta = metaFor(table)!;
      const token = JSON.stringify([table, key]);
      const existing = staged.get(token);
      const before = existing ? existing.before : snapshot.read(table, key);
      if (!before) {
        staged.set(token, { table, key });
        rejection = "missing";
        break;
      }
      if (prior) {
        // Reauthorize access to every original target without evaluating the
        // operation against today's values (which may now exceed its limits).
        staged.set(token, { table, key, before });
        continue;
      }
      const next = addFields(existing?.row ?? before, changes, meta.atomic);
      staged.set(token, { table, key, before, ...(next ? { row: next } : {}) });
      if (!next) { rejection = "invalid"; break; }
    }
    const writes = [...staged.values()];
    for (const change of writes) {
      const { table, key, before, row } = change;
      if (!before) continue;
      const meta = metaFor(table)!;
      if (row && meta.versionColumn) {
        const version = before[meta.versionColumn];
        if (typeof version !== "number" || !Number.isSafeInteger(version + 1)) rejection = "invalid";
        else row[meta.versionColumn] = version + 1;
      }
      if (!prior && !rejection && row) {
        try {
          const validated = validate(table, meta, key, { ...row });
          if (String(meta.getKey(validated)) !== key || Object.keys(meta.atomic!).some(k => validated[k] !== row[k]) ||
              (meta.versionColumn && validated[meta.versionColumn] !== row[meta.versionColumn])) rejection = "invalid";
          else Object.assign(row, validated);
        } catch { rejection = "invalid"; }
      }
      if (!(await authorize(meta, key, before, row ?? before))) {
        rejection = "unauthorized";
        break;
      }
    }
    if (closed()) throw invalid("@atomic", "", "Closed authority");
    if (prior) {
      if (rejection === "unauthorized" || rejection === "missing") fail(rejection);
      fail(prior.rejection);
      return "duplicate";
    }
    if (Date.now() > expires) throw invalid("@atomic", "", "Expired atomic operation");
    const result = snapshot.commit({ id, fingerprint, expires, ...(rejection ? { rejection } : {}) }, writes);
    if ((typeof result === "string" ? result : await result) === "changed") continue;
    fail(rejection);
    publish(writes);
    return "applied";
  }
  throw invalid("@atomic", "", "Atomic contention limit exceeded");
}
