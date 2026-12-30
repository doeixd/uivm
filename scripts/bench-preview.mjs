/**
 * Run after npm run build with node scripts/bench-preview.mjs.
 * Measures local lookup on a live list before any target reply. No DOM, wire
 * savings, or simulated network latency are included in the lookup timings.
 */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { createMemoryHarness, defineListDetail, eq, param, table, view } from "../packages/planner/dist/index.js";

const items = table("items", { key: "id" });
const list = view("summaries", {
  from: { items },
  query: (q, t) => q.from({ item: t.items })
    .select(({ item }) => ({ id: item.id, title: item.title })),
});
const detail = view("itemDetail", {
  from: { items }, params: { itemId: param.string() },
  query: (q, t, p) => q.from({ item: t.items }).where(({ item }) => eq(item.id, p.itemId))
    .select(({ item }) => ({ id: item.id, title: item.title, body: item.body })),
});
const relationship = defineListDetail({
  list, detail, params: item => ({ itemId: item.id }), preview: "auto", warm: false,
});

for (const count of [1000, 10000]) {
  const h = createMemoryHarness({
    views: [list, detail], tables: [items],
    initialData: { items: Array.from({ length: count }, (_, i) => ({
      id: String(i), title: "Item " + i, body: "Full body " + i,
    })) },
  });
  try {
    const source = h.client.mount(list);
    await h.flush();
    const samples = [];
    for (let i = 0; i < 55; i++) {
      const itemId = String((count - 1 - i * 137 + count * 10) % count);
      const params = { itemId };
      const target = h.client.mount(detail, { params });
      const start = performance.now();
      const result = h.client.resolveDetail(relationship, { target, params: () => params, source });
      const header = result.preview();
      const elapsed = performance.now() - start;
      if (i >= 5) samples.push(elapsed);
      assert.deepEqual(header, { id: itemId, title: "Item " + itemId });
      assert.equal(result.value(), undefined);
      await h.flush();
      assert.equal(result.value()?.body, "Full body " + itemId);
      result.dispose();
      target.dispose();
    }
    assert.equal(h.client.activeCuts(), 1);
    source.dispose();
    assert.equal(h.client.activeCuts(), 0);
    samples.sort((a, b) => a - b);
    const quantile = p => samples[Math.ceil(samples.length * p) - 1].toFixed(3);
    console.log(count, "rows, 50 fresh resolver + header reads, p50", quantile(.5), "ms, p95", quantile(.95), "ms");
  } finally {
    await h.dispose();
  }
}
