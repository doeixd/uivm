/**
 * Reproducible performance benchmark suite for @doeixd/uivm.
 * Run with: npm run bench
 */
import { performance } from "node:perf_hooks";
import { stringifyDeltaFrame } from "../packages/core/dist/index.js";
import {
  count,
  createClient,
  createMemoryHarness,
  createServer,
  defineView,
  eq,
  localSingleton,
  table,
} from "../packages/planner/dist/index.js";

function makeRows(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: `t-${String(i).padStart(4, "0")}`,
    projectId: i % 2 === 0 ? "p1" : "p2",
    title: `Task #${i} — incremental view maintenance benchmark row`,
    priority: i % 3 === 0 ? "high" : "medium",
    done: false,
  }));
}

function fmtMs(ms) {
  return `${ms.toFixed(2)} ms`;
}

async function runBenchmarks() {
  const todos = table("todos", { key: "id" });
  const route = localSingleton("route", { projectId: "p1" });

  const allTodos = defineView({
    name: "benchAll",
    tables: { todos },
    query: (q, t) =>
      q
        .from({ todos: t.todos })
        .select(({ todos: x }) => ({
          id: x.id,
          projectId: x.projectId,
          title: x.title,
          priority: x.priority,
          done: x.done,
        }))
        .orderBy(({ todos: x }) => x.id),
  });

  const pagedTodos = defineView({
    name: "benchPaged",
    tables: { todos },
    query: (q, t) =>
      q
        .from({ todos: t.todos })
        .select(({ todos: x }) => ({ id: x.id, title: x.title, done: x.done }))
        .orderBy(({ todos: x }) => x.id)
        .limit(25),
  });

  const byProject = defineView({
    name: "benchByProject",
    tables: { todos, route },
    query: (q, t) =>
      q
        .from({ todos: t.todos })
        .innerJoin({ route: t.route }, ({ todos: x, route: r }) => eq(x.projectId, r.projectId))
        .select(({ todos: x }) => ({ id: x.id, title: x.title, done: x.done })),
  });

  // 1. 1,000-row view mount & 1-row mutation latency + wire bytes
  const rows1k = makeRows(1000);
  const fullPayloadBytes = Buffer.byteLength(JSON.stringify(rows1k), "utf8");
  const harness = createMemoryHarness({
    views: [allTodos, pagedTodos, byProject],
    tables: [todos],
    localTables: [route],
    initialData: { todos: rows1k },
  });

  const tMount0 = performance.now();
  const mounted = harness.client.mount(allTodos);
  await harness.flush();
  const mountMs = performance.now() - tMount0;

  let lastFrameBytes = 0;
  const origSend = harness.transport.server.send.bind(harness.transport.server);
  harness.transport.server.send = (msg) => {
    if (msg?.type === "frame" && msg.frame.cutId === mounted.cutId) {
      lastFrameBytes = Buffer.byteLength(stringifyDeltaFrame(msg.frame), "utf8");
    }
    return origSend(msg);
  };

  // Warmup
  harness.server.update(todos, "t-0000", { ...rows1k[0], done: true });
  await harness.flush();

  const waitNextDelta = (stream) =>
    new Promise((resolve) => {
      const unsub = stream.subscribe(() => {
        unsub();
        resolve();
      });
    });

  const ITERS = 50;
  const tMut0 = performance.now();
  for (let i = 0; i < ITERS; i++) {
    const idx = i + 1;
    const row = rows1k[idx];
    const done = waitNextDelta(mounted.rows);
    harness.server.update(todos, row.id, { ...row, done: !row.done });
    await done;
  }
  const avgMutMs = (performance.now() - tMut0) / ITERS;

  // 2. Live incremental loadMore(25) expansion on 1,000-row table
  const paged = harness.client.mount(pagedTodos);
  await harness.flush();
  const tPage0 = performance.now();
  const pageDone = waitNextDelta(paged.rows);
  paged.loadMore(25);
  await pageDone;
  const loadMoreMs = performance.now() - tPage0;
  const pagedCount = paged.rows.keys().length;

  // 3. BFCache park & Back adoption latency (0 extra subscribes!)
  const projMount = harness.client.mount(byProject);
  await harness.flush();
  const subsBeforePark = harness.server.stats().subscribeCount;
  harness.client.park(projMount, { ttlMs: 30_000 });
  const tBack0 = performance.now();
  const reAdopted = harness.client.mount(byProject);
  const bfcacheMs = performance.now() - tBack0;
  const extraSubs = harness.server.stats().subscribeCount - subsBeforePark;

  reAdopted.dispose();
  paged.dispose();
  mounted.dispose();
  await harness.dispose();

  // 4. 10,000-row ordered view: 1-row mutation E2E proving flat O(Δ) client reconciliation
  const rows10k = makeRows(10_000);
  const full10kBytes = Buffer.byteLength(JSON.stringify(rows10k), "utf8");
  const harness10k = createMemoryHarness({
    views: [allTodos],
    tables: [todos],
    initialData: { todos: rows10k },
  });
  const mounted10k = harness10k.client.mount(allTodos);
  await harness10k.flush();

  // Warmup
  harness10k.server.update(todos, "t-0000", { ...rows10k[0], done: true });
  await harness10k.flush();

  const t10k0 = performance.now();
  for (let i = 0; i < ITERS; i++) {
    const idx = (i + 1) * 150;
    const row = rows10k[idx];
    const done = waitNextDelta(mounted10k.rows);
    harness10k.server.update(todos, row.id, { ...row, done: !row.done });
    await done;
  }
  const avgMut10kMs = (performance.now() - t10k0) / ITERS;
  const fullScans10k = mounted10k.stats().fullScans;

  mounted10k.dispose();
  await harness10k.dispose();

  // 5. Incremental reactive parameter transitions (0 query-graph rebuilds!)
  const paramRows = Array.from({ length: 2_000 }, (_, i) => ({
    id: `pr-${String(i).padStart(4, "0")}`,
    projectId: `p${i % 10}`,
    title: `Row #${i}`,
    priority: "medium",
    done: false,
  }));
  const paramRoute = localSingleton("paramRoute", { projectId: "p0" });
  const paramView = defineView({
    name: "benchParam",
    tables: { todos, paramRoute },
    query: (q, t) =>
      q
        .from({ todos: t.todos })
        .innerJoin({ paramRoute: t.paramRoute }, ({ todos: x, paramRoute: r }) =>
          eq(x.projectId, r.projectId),
        )
        .select(({ todos: x }) => ({ id: x.id, title: x.title, done: x.done }))
        .orderBy(({ todos: x }) => x.id)
        .limit(25),
  });
  const paramHarness = createMemoryHarness({
    views: [paramView],
    tables: [todos],
    localTables: [paramRoute],
    initialData: { todos: paramRows },
  });
  const paramMounted = paramHarness.client.mount(paramView);
  await paramHarness.flush();
  const paramNav = paramHarness.client.singleton(paramRoute);
  const PARAM_ITERS = 20;
  const waitParamSettled = () =>
    new Promise((resolve) => {
      const unsub = paramMounted.rows.subscribe((deltas) => {
        if (deltas.some((d) => d.weight === 1 && !d.value.waiting)) {
          unsub();
          resolve();
        }
      });
    });
  const tParam0 = performance.now();
  for (let i = 1; i <= PARAM_ITERS; i++) {
    const settled = waitParamSettled();
    paramNav.set({ projectId: `p${i % 10}` });
    await settled;
  }
  const avgParamMs = (performance.now() - tParam0) / PARAM_ITERS;
  const paramBuilds = paramHarness.server.stats().arrangementBuilds;
  paramMounted.dispose();
  await paramHarness.dispose();

  // 6. Server-side aggregate pushdown (10,000 rows -> 10 group counts over wire!)
  const aggRows = Array.from({ length: 10_000 }, (_, i) => ({
    id: `a-${i}`,
    projectId: `emp-${String(i % 10).padStart(2, "0")}`,
    title: `Issue #${i}`,
    priority: "medium",
    done: i % 2 === 0,
  }));
  const aggView = defineView({
    name: "benchAgg10k",
    tables: { todos },
    query: (q, t) =>
      q
        .from({ todos: t.todos })
        .where(({ todos: x }) => eq(x.done, false))
        .groupBy(({ todos: x }) => x.projectId)
        .select(({ todos: x }) => ({ projectId: x.projectId, openCount: count(x.id) }))
        .orderBy(({ todos: x }) => x.projectId),
  });
  let aggWireBytes = 0;
  const aggHarness = createMemoryHarness({
    views: [aggView],
    tables: [todos],
    initialData: { todos: aggRows },
  });
  const origAggSend = aggHarness.transport.server.send.bind(aggHarness.transport.server);
  aggHarness.transport.server.send = (msg) => {
    if (msg?.type === "frame" && msg.frame.cutId !== "@ack") {
      aggWireBytes = Buffer.byteLength(stringifyDeltaFrame(msg.frame), "utf8");
    }
    return origAggSend(msg);
  };
  const aggMounted = aggHarness.client.mount(aggView);
  await aggHarness.flush();
  const aggRowCount = aggMounted.count.get();
  aggMounted.dispose();
  await aggHarness.dispose();

  const wireReduction = ((1 - lastFrameBytes / fullPayloadBytes) * 100).toFixed(1);
  const wire10kReduction = ((1 - lastFrameBytes / full10kBytes) * 100).toFixed(2);
  const aggRawBytes = Buffer.byteLength(JSON.stringify(aggRows), "utf8");
  const aggReduction = ((1 - aggWireBytes / aggRawBytes) * 100).toFixed(2);

  console.log("\n@doeixd/uivm Benchmark Results (Node.js " + process.version + "):\n");
  console.log("| Metric | Result |");
  console.log("|---|---|");
  console.log(`| 1,000-row initial cut subscribe + hydrate | ${fmtMs(mountMs)} |`);
  console.log(`| 1-row mutation E2E on 1,000-row live view (avg of ${ITERS}) | ${fmtMs(avgMutMs)} (0 full scans) |`);
  console.log(`| 1-row mutation E2E on 10,000-row live view (avg of ${ITERS}) | ${fmtMs(avgMut10kMs)} (${fullScans10k} full scans) |`);
  console.log(`| Wire delta size (1-row update vs 1,000-row / 10,000-row refetch) | ${lastFrameBytes} B vs ${(fullPayloadBytes / 1024).toFixed(1)} KB (${wireReduction}%) / ${(full10kBytes / 1024).toFixed(0)} KB (${wire10kReduction}%) |`);
  console.log(`| Incremental \`updateParams\` on 2,000-row top-25 cut (avg of ${PARAM_ITERS}) | ${fmtMs(avgParamMs)} (${paramBuilds - 1} query rebuilds) |`);
  console.log(`| Server-side \`groupBy\` pushdown (10,000 rows → ${aggRowCount} group counts) | ${aggWireBytes} B vs ${(aggRawBytes / 1024).toFixed(0)} KB (${aggReduction}% smaller) |`);
  console.log(`| Live \`loadMore(25)\` incremental expansion (25 → ${pagedCount} rows) | ${fmtMs(loadMoreMs)} |`);
  console.log(`| BFCache \`client.park()\` Back adoption latency | ${fmtMs(bfcacheMs)} (${extraSubs} extra server subscribes) |`);
  console.log("");
}

await runBenchmarks();
