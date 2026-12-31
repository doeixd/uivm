// Run after npm run build. Compares two complete SQLite paths with the same live total.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { stringifyDeltaFrame } from "@doeixd/uivm/core";
import { atomic, defineDb, server, sum, view } from "@doeixd/uivm/client";
import { createMemoryHarness } from "@doeixd/uivm/testing";
import { createSqlitePersistence } from "@doeixd/uivm/drizzle";

const iterations = Number(process.env.CLICKS ?? 200);
assert.ok(Number.isSafeInteger(iterations) && iterations > 0);
async function measure(relative, concurrency) {
  const sqlite = new DatabaseSync(":memory:");
  const persistence = createSqlitePersistence(sqlite, {
    counts: { columns: [{ prop: "id", primary: true }, { prop: "groupId" }, { prop: "amount", sqlType: "INTEGER" }] },
  }, { autoMigrate: true });
  persistence.seedIfEmpty({ counts: [{ id: "global", groupId: "global", amount: 0 }] });
  const base = server({ key: "id" });
  const db = defineDb({ counts: relative ? base.withAtomic({ amount: atomic.integer() }) : base });
  const { counts } = db.tables;
  const total = view("total", {
    from: { counts },
    query: (q, t) => relative
      ? q.from({ c: t.counts }).select(({ c }) => ({ id: c.id, amount: c.amount }))
      : q.from({ c: t.counts }).groupBy(({ c }) => c.groupId)
        .select(({ c }) => ({ id: c.groupId, amount: sum(c.amount) })),
  });
  const h = createMemoryHarness({ tables: db, views: [total], initialData: persistence.loadInitial(), server: { persistence } });
  try {
    const page = h.client.mount(total);
    await h.flush();
    let bytes = 0;
    const timings = [];
    for (const endpoint of [h.transport.client, h.transport.server]) {
      const send = endpoint.send.bind(endpoint);
      endpoint.send = msg => {
        const data = msg.type === "frame" ? '{"type":"frame","frame":' + stringifyDeltaFrame(msg.frame) + '}' : JSON.stringify(msg);
        bytes += Buffer.byteLength(data);
        return send(msg);
      };
    }
    async function click(i) {
      const started = performance.now();
      const tx = relative ? h.client.tx.atomic(counts, "global", { amount: atomic.add(1) })
        : h.client.tx.insert(counts, { id: String(i), groupId: "global", amount: 1 });
      await tx.settled;
      timings.push(performance.now() - started);
    }
    for (let start = 0; start < iterations; start += concurrency) {
      await Promise.all(Array.from({ length: Math.min(concurrency, iterations - start) }, (_, i) => click(start + i)));
    }
    await h.flush();
    assert.equal(page.first().amount, iterations);
    timings.sort((a, b) => a - b);
    const quantile = p => Number(timings[Math.ceil(p * timings.length) - 1].toFixed(2));
    const receiptBytes = relative ? sqlite.prepare("SELECT sum(length(CAST(receipt AS BLOB))) AS bytes FROM __uivm_atomic_v1").get().bytes : 0;
    const start = performance.now();
    if (relative) sqlite.prepare("DELETE FROM __uivm_atomic_v1 WHERE expires < ?").run(Date.now() + 301_000);
    return {
      path: relative ? "atomic" : "append + sum", concurrency, p50ms: quantile(.5), p95ms: quantile(.95),
      jsonBytesPerClick: Math.round(bytes / iterations), receiptBytes,
      expiryMs: relative ? Number((performance.now() - start).toFixed(3)) : undefined,
      rows: sqlite.prepare("SELECT count(*) AS n FROM counts").get().n,
    };
  } finally {
    await h.dispose();
    sqlite.close();
  }
}
const results = [];
for (const concurrency of [1, 8]) for (const relative of [false, true]) results.push(await measure(relative, concurrency));
console.table(results);
