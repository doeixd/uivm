/** Adapters must compare every read row and write the canonical rows and receipt
 * in the same transaction. "changed" retries authorization on a fresh snapshot. */
export type AtomicRow = Record<string, unknown>;
export interface AtomicChange {
  readonly table: string;
  readonly key: string;
  readonly op?: "insert" | "update" | "delete";
  readonly before?: AtomicRow;
  readonly row?: AtomicRow;
}
export interface AtomicReceipt {
  readonly id: string;
  readonly fingerprint: string;
  readonly expires: number;
  readonly failedTarget?: { table: string; key: string };
  readonly rejection?: "conflict" | "missing" | "invalid" | "unauthorized";
}
export interface AtomicStore {
  readonly supportsMixed?: boolean;
  readonly authority: string;
  read(table: string, key: string): AtomicRow | undefined;
  lookup(id: string): AtomicReceipt | undefined;
  commit(receipt: AtomicReceipt, changes: readonly AtomicChange[]): "changed" | "applied" | Promise<"changed" | "applied">;
}

/** Remote stores read the receipt and all targets in one round trip. A fresh
 * snapshot is required for every retry, including reauthorization. */
export interface AtomicSnapshotStore {
  readonly supportsMixed?: boolean;
  readonly authority: string;
  snapshot(id: string, targets: readonly { table: string; key: string }[]): Promise<AtomicStore>;
}

export function memoryAtomicStore(read: AtomicStore["read"]): AtomicStore {
  const receipts = new Map<string, AtomicReceipt>();
  return {
    supportsMixed: true,
    authority: "memory:" + crypto.randomUUID(),
    read,
    lookup: id => receipts.get(id),
    commit(receipt, changes) {
      if (receipts.has(receipt.id) ||
          changes.some(c => JSON.stringify(c.before) !== JSON.stringify(read(c.table, c.key)))) return "changed";
      // Sweep periodically instead of scanning the replay window on each click.
      if (receipts.size % 256 === 0) {
        const now = Date.now();
        for (const [k, r] of receipts) if (r.expires < now) receipts.delete(k);
      }
      if (receipts.size >= 65536) throw new Error("Atomic replay capacity reached");
      receipts.set(receipt.id, receipt);
      return "applied";
    },
  };
}
