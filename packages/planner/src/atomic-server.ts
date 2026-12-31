import { IvmConflictError, IvmAuthError, IvmNotFoundError, IvmValidationError } from "@doeixd/uivm-core";
import { addFields, type AtomicWire } from "./atomic.js";
import type { AtomicChange, AtomicReceipt, AtomicRow, AtomicSnapshotStore, AtomicStore } from "./atomic-store.js";
import type { BatchMutationOp } from "./transport.js";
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
    closed: () => boolean, publish: (changes: AtomicChange[]) => void,
    crud: readonly BatchMutationOp[] = [],
    authorizeCrud?: (meta: TableMeta, change: AtomicChange) => Promise<boolean>) {
  if (!store || !authority || !scope || wire?.authority !== authority ||
      typeof wire.operationId !== "string" || !/^\d{13}:[a-f0-9-]{36}$/.test(wire.operationId) ||
      !Array.isArray(wire.steps) || !wire.steps.length || wire.steps.length + crud.length > 128 ||
      (crud.length && (!store.supportsMixed || !authorizeCrud))) {
    throw invalid("@atomic", "", "Atomic operation unavailable or malformed");
  }
  const issued = Number(wire.operationId.slice(0, 13));
  const expires = issued + 300_000;
  const id = JSON.stringify([scope, wire.operationId]);
  let fingerprint = JSON.stringify(wire.steps.map(s => {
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
  if (crud.length) {
    const seen = new Set(wire.steps.map(s => JSON.stringify([s.table, s.key])));
    for (const item of crud) {
      if (!item || typeof item.table !== "string" || !metaFor(item.table) ||
          typeof item.key !== "string" || !item.key || item.key.length > 2048 ||
          !["insert", "update", "delete"].includes(item.op) ||
          (item.op === "delete" ? item.row !== undefined :
            !item.row || typeof item.row !== "object" || Array.isArray(item.row))) {
        throw invalid("@atomic", "", "Malformed CRUD step");
      }
      const token = JSON.stringify([item.table, item.key]);
      if (seen.has(token)) throw invalid(item.table, item.key, "Mixed edits require distinct rows");
      seen.add(token);
    }
    fingerprint = JSON.stringify([fingerprint, crud]);
  }
  if (fingerprint.length > 65536) throw invalid("@atomic", "", "Atomic payload too large");
  for (const step of wire.steps) {
    if (!metaFor(step.table)?.atomic) throw invalid("@atomic", "", "Unsupported atomic table");
  }
  function fail(kind: AtomicReceipt["rejection"], target?: AtomicReceipt["failedTarget"]) {
    const { table, key } = target ?? wire.steps[0]!;
    if (kind === "conflict") throw new IvmConflictError({ table, key, message: "Mixed batch version or insert conflict" });
    if (kind === "unauthorized") throw new IvmAuthError({ table, key, message: "Unauthorized atomic operation" });
    if (kind === "missing") throw new IvmNotFoundError({ table, key, message: "Missing atomic target" });
    if (kind) throw invalid(table, key, "Invalid atomic transition");
  }
  for (let attempt = 0; attempt < 16; attempt++) {
    if (issued > Date.now() + 30_000 || expires < Date.now()) throw invalid("@atomic", "", "Expired atomic operation");
    const snapshot = "snapshot" in store ? await store.snapshot(id, crud.length ? [...wire.steps, ...crud] : wire.steps) : store;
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
    let failedTarget: AtomicReceipt["failedTarget"];
    for (const { table, key, op, row: input, baseVersion } of crud) {
      if (rejection || op === "atomic") break;
      const meta = metaFor(table)!;
      const before = snapshot.read(table, key);
      const target = { table, key, op, ...(before && { before }) };
      let row: AtomicRow | undefined;
      if (!prior) {
        const version = meta.versionColumn;
        const current = version && before?.[version];
        if (op === "insert" ? !!before : !before) rejection = before ? "conflict" : "missing";
        else if (version && before && (current !== baseVersion || typeof current !== "number" ||
            !Number.isSafeInteger(current + 1))) rejection = "conflict";
        else if (op !== "delete") {
          try {
            const next = { ...before, ...input as AtomicRow };
            const revision = before ? Number(current) + 1 : 1;
            if (version) next[version] = revision;
            row = validate(table, meta, key, next);
            if (String(meta.getKey(row)) !== key || key === "undefined" || key === "null" ||
                (version && row[version] !== revision)) rejection = "invalid";
            protectAtomic(meta, key, row, before);
          } catch { rejection = "invalid"; }
        }
      }
      const change = { ...target, ...(row && { row }) };
      writes.push(change);
      if (!(await authorizeCrud!(meta, change))) rejection = "unauthorized";
      if (rejection) failedTarget = { table, key };
    }
    if (closed()) throw invalid("@atomic", "", "Closed authority");
    if (prior) {
      // A target may have been deleted by this very transaction. A failed
      // access check today cannot establish that the original write failed.
      if (rejection === "unauthorized" || rejection === "missing")
        throw new Error("Cannot verify atomic outcome with current access");
      fail(prior.rejection, prior.failedTarget);
      return "duplicate";
    }
    if (Date.now() > expires) throw invalid("@atomic", "", "Expired atomic operation");
    const result = snapshot.commit({ id, fingerprint, expires, ...(rejection ? { rejection } : {}), ...(failedTarget && { failedTarget }) }, writes);
    if ((typeof result === "string" ? result : await result) === "changed") continue;
    fail(rejection, failedTarget);
    publish(writes);
    return "applied";
  }
  throw invalid("@atomic", "", "Atomic contention limit exceeded");
}
