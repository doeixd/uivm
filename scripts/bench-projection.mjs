// Run after npm run build, with node --expose-gc scripts/bench-projection.mjs.
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { stringifyDeltaFrame } from "@doeixd/uivm/core";
import { defineDb, eq, param, server, view } from "@doeixd/uivm/client";
import { createMemoryHarness } from "@doeixd/uivm/testing";
import { createProjectionReuse } from "@doeixd/uivm/protocol";

const visits = Number(process.env.VISITS ?? 64);
assert.ok(Number.isSafeInteger(visits) && visits >= 8);
const db = defineDb({ issues: server({ key: "id" }) });
const { issues } = db.tables;
const sources = ["title", "priority", "assignee"].map(field => view("by_" + field, {
  from: { issues },
  query: (q, t) => q.from({ i: t.issues }).select(({ i }) => ({ id: i.id, [field]: i[field] })),
}));
const target = view("detail", {
  from: { issues }, params: { id: param.string() },
  query: (q, t, p) => q.from({ i: t.issues }).where(({ i }) => eq(i.id, p.id))
    .select(({ i }) => ({ id: i.id, headline: i.title, priority: i.priority, assignee: i.assignee, body: i.description })),
});
const reuse = createProjectionReuse([], { compose: [{ sources, target }] });

async function measure(size, compose) {
  const rows = Array.from({ length: visits }, (_, i) => ({
    id: String(i), title: "x".repeat(size) + i, priority: "high", assignee: i % 2 ? "Kim" : null, description: "Body " + i,
  }));
  const options = compose ? { projectionReuse: reuse } : {};
  const h = createMemoryHarness({
    views: [...sources, target], tables: db, initialData: { issues: rows }, server: options, client: options,
  });
  let bytes = 0, offers = 0, complements = 0;
  try {
    for (const endpoint of [h.transport.client, h.transport.server]) {
      const send = endpoint.send.bind(endpoint);
      endpoint.send = msg => {
        if (msg.type === "frame" && msg.frame.deltas[0]?.path[1] === "@compose") complements++;
        if (msg.type === "subscribe" && msg.projectionReuse?.parts) offers++;
        const data = msg.type === "frame" ? '{"type":"frame","frame":' + stringifyDeltaFrame(msg.frame) + '}' : JSON.stringify(msg);
        bytes += Buffer.byteLength(data);
        return send(msg);
      };
    }
    global.gc?.();
    const heap = process.memoryUsage().heapUsed;
    for (const v of sources) h.client.mount(v);
    await h.flush();
    global.gc?.();
    const retained = process.memoryUsage().heapUsed - heap;
    const setupBytes = bytes;
    const timings = [];
    const start = process.cpuUsage();
    for (const { id, title, priority, assignee, description } of rows) {
      const now = performance.now();
      const page = h.client.mount(target, { params: { id } });
      // Drain the in-memory transport without adding the two timer ticks in flush().
      await setImmediate();
      const row = page.first();
      timings.push(performance.now() - now);
      assert.deepEqual({ ...row }, { id, headline: title, priority, assignee, body: description });
      page.dispose();
      await setImmediate();
    }
    const cpu = process.cpuUsage(start);
    assert.equal(offers, complements);
    assert.equal(complements, compose && size >= 640 ? visits : 0);
    timings.sort((a, b) => a - b);
    const percentile = p => +timings[Math.ceil(p * visits) - 1].toFixed(3);
    return { size, compose, visits, offers, setupBytes, detailBytes: bytes - setupBytes, totalBytes: bytes,
      p50ms: percentile(.5), p95ms: percentile(.95), cpuMs: (cpu.user + cpu.system) / 1000,
      donorHeapKiB: global.gc ? Math.round(retained / 1024) : undefined };
  } finally { await h.dispose(); }
}

const results = [];
for (const size of [32, 640, 4096]) for (const compose of [false, true]) results.push(await measure(size, compose));
console.table(results);
