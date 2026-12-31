import { expect, it } from "vitest";
import { atomic, defineDb, server, view } from "../src/index.js";
import { createMultiClientTestApp } from "../src/multi-client-testing.js";

type Row = { id: string; count: number; version: number };
type Edit = readonly [key: number, delta: number];
const db = defineDb({
  counters: server<Row>({ key: "id", versionColumn: "version" })
    .withAtomic({ count: atomic.integer({ min: 0, max: 8, maxStep: 3 }) }),
});
const { counters } = db.tables;
const all = view("modelCounters", {
  from: { counters },
  query: (q, t) => q.from({ c: t.counters }).select(({ c }) => ({ id: c.id, count: c.count, version: c.version })),
});

// Independent serialized reference. Each intent either changes all affected
// rows together or leaves both the amounts and versions exactly as they were.
function commit(rows: Row[], edits: readonly Edit[]) {
  const staged = rows.map(row => ({ ...row }));
  const touched = new Set<number>();
  for (const [key, delta] of edits) {
    const row = staged[key]!;
    row.count += delta;
    if (Math.abs(delta) > 3 || row.count < 0 || row.count > 8) return false;
    touched.add(key);
  }
  for (const key of touched) staged[key]!.version++;
  rows.splice(0, rows.length, ...staged);
  return true;
}

it.each([0xa701, 0x5eed])("matches a serialized counter ledger through competing deliveries and retries (seed %i)", async seed => {
  let state = seed;
  const random = (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * limit);
  };
  const rows = [0, 4, 8].map((count, i) => ({ id: String(i), count, version: 1 }));
  const app = createMultiClientTestApp({
    db, views: [all], initialData: { counters: structuredClone(rows) },
  });
  try {
    const writers = ["a", "b", "c"].map(name => app.client(name));
    const views = writers.map(w => w.client.mount(all));
    await app.settle();
    function submit(owner: number, edits: readonly Edit[]) {
      const tx = writers[owner]!.client.tx;
      const [key, delta] = edits[0]!;
      const intent = edits.length === 1
        ? tx.atomic(counters, String(key), { count: atomic.add(delta) })
        : tx.batch(batch => {
            for (const [id, amount] of edits) batch.atomic(counters, String(id), { count: atomic.add(amount) });
          });
      const outcome = intent.settled.then(() => true, () => false);
      return { owner, edits, intent, outcome };
    }
    const history: Array<ReturnType<typeof submit> & { applied: boolean }> = [];
    function generate(): Edit[] {
      const key = random(3);
      const amount = 1 + random(4);
      if (random(2)) return [[key, random(2) ? amount : -amount]];
      return [[key, -amount], [(key + 1 + random(2)) % 3, amount]];
    }
    async function deliver(op: ReturnType<typeof submit>) {
      const applied = commit(rows, op.edits);
      history.push({ ...op, applied });
      expect(await op.outcome, JSON.stringify([history.length, op.edits])).toBe(applied);
    }
    async function replay(op: (typeof history)[number]) {
      const retry = op.intent.retry!();
      expect(retry.operationId).toBe(op.intent.operationId);
      expect(await retry.settled.then(() => true, () => false)).toBe(op.applied);
    }
    function compare(skip?: number) {
      for (let i = 0; i < views.length; i++) {
        if (i === skip) continue;
        const label = `client ${i}, after ${history.length} intents`;
        expect(rows.map(r => views[i]!.rows.value(r.id)), label).toEqual(rows);
        expect(writers[i]!.client.pendingMutations(), label).toBe(0);
      }
    }

    // A lower-bound rejection, then a transfer rejected at its destination.
    // Even after both become valid, resubmitting those IDs must still reject.
    await deliver(submit(0, [[0, -1]]));
    await deliver(submit(1, [[1, -1], [2, 1]]));
    await deliver(submit(2, [[2, -2], [0, 2]]));
    for (const op of history) await replay(op);
    compare();

    for (let round = 0; round < 32; round++) {
      const slow = random(3);
      const fast = (slow + 1 + random(2)) % 3;
      const gate = writers[slow]!.network;
      gate.delayMutations();
      const held = submit(slow, generate());
      if (random(3) === 0) expect(held.intent.retry!().operationId).toBe(held.intent.operationId);
      await deliver(submit(fast, generate()));
      compare(slow); // Only the delayed writer can still be showing an overlay.
      gate.releaseMutations();
      await deliver(held);
      await replay(history[random(history.length)]!);
      compare();
    }
    await app.settle();
    compare();
    expect(history.some(op => op.applied && op.edits.length > 1)).toBe(true);
    expect(history.some(op => !op.applied && op.edits.length > 1)).toBe(true);
  } finally { await app.dispose(); }
});
