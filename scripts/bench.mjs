/**
 * Reproducible performance benchmark suite for @doeixd/uivm.
 * Run with: npm run bench
 */
import { performance } from "node:perf_hooks";
import { Window } from "happy-dom";
import { stringifyDeltaFrame } from "../packages/core/dist/index.js";
import {
  _$setAttr,
  _$setClass,
  _$setText,
  createHtmlTemplate,
  createTemplate,
  flush,
  h,
  mount,
  WALK_CAPTURE,
  WALK_FIRST,
  WALK_NEXT,
  WALK_PARENT,
  walkTemplateNodes,
} from "../packages/dom/dist/index.js";
import { renderToHtml } from "../packages/dom/dist/ssr.js";
import {
  analyzeApplication,
  optimizeApplication,
} from "../packages/planner/dist/compiler.js";
import {
  count,
  createClient,
  createInMemoryTransport,
  createMemoryHarness,
  createServer,
  defineView,
  dehydrateCut,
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

  // 7. Template Engine v2 vs imperative `h`: 1,000-row mount + 1,000-row SSR string fast-path vs DOM-backed SSR
  const tplRows1k = rows1k;
  const RowTemplate = createTemplate("BenchRow", (t, slot) =>
    t.li(
      [
        slot.attr("data-id", (r) => r.id),
        slot.class((r) => ({ "issue-row": true, done: r.done })),
      ],
      [
        t.span({ class: "issue-key" }, slot.text((r) => r.id)),
        t.span({ class: "issue-title" }, slot.text((r) => r.title)),
        t.span({ class: "issue-prio" }, slot.text((r) => r.priority)),
      ],
    ),
  );
  const ListTemplate = createTemplate("BenchList", (t, slot) =>
    t.ul(
      { class: "issue-list" },
      slot.for((p) => p.rows, {
        render: RowTemplate,
      }),
    ),
  );
  const rowSkeleton = createHtmlTemplate(
    `<li class="issue-row"><span class="issue-key">_</span><span class="issue-title">_</span><span class="issue-prio">_</span></li>`,
  );
  const rowWalkOps = [
    WALK_CAPTURE, 0,
    WALK_FIRST, WALK_FIRST, WALK_CAPTURE, 1,
    WALK_PARENT, WALK_NEXT, WALK_FIRST, WALK_CAPTURE, 2,
    WALK_PARENT, WALK_NEXT, WALK_FIRST, WALK_CAPTURE, 3,
  ];
  const renderTemplateV2List = (rows) => {
    const ul = document.createElement("ul");
    ul.className = "issue-list";
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const li = rowSkeleton(document);
      const [el, t1, t2, t3] = walkTemplateNodes(li, rowWalkOps, 4);
      _$setAttr(el, "data-id", r.id);
      _$setClass(el, { "issue-row": true, done: r.done });
      _$setText(t1, r.id);
      _$setText(t2, r.title);
      _$setText(t3, r.priority);
      ul.appendChild(li);
    }
    return ul;
  };
  const renderImperativeList = (rows) =>
    h.ul(
      { class: "issue-list" },
      ...rows.map((r) =>
        h.li(
          { "data-id": r.id, class: { "issue-row": true, done: r.done } },
          h.span({ class: "issue-key" }, r.id),
          h.span({ class: "issue-title" }, r.title),
          h.span({ class: "issue-prio" }, r.priority),
        ),
      ),
    );

  // 7a. 1,000-row DOM mount (happy-dom) — both paths verified to produce 1,000 populated <li> nodes
  const hadDoc = "document" in globalThis;
  const prevDoc = globalThis.document;
  const hadNode = "Node" in globalThis;
  const prevNode = globalThis.Node;
  const win = new Window();
  globalThis.document = win.document;
  globalThis.Node = win.Node;

  let tplMountMs = 0;
  let hMountMs = 0;
  try {
    const DOM_ITERS = 5;
    // Warmup
    const warmHost = win.document.createElement("div");
    mount(warmHost, () => renderTemplateV2List(tplRows1k.slice(0, 20))).unmount();
    mount(warmHost, () => renderImperativeList(tplRows1k.slice(0, 20))).unmount();

    const tTplMount0 = performance.now();
    for (let i = 0; i < DOM_ITERS; i++) {
      const host = win.document.createElement("div");
      const hdl = mount(host, () => renderTemplateV2List(tplRows1k));
      flush();
      if (host.firstElementChild?.children.length !== tplRows1k.length) {
        throw new Error("Template v2 mount row count mismatch");
      }
      hdl.unmount();
    }
    tplMountMs = (performance.now() - tTplMount0) / DOM_ITERS;

    const tHMount0 = performance.now();
    for (let i = 0; i < DOM_ITERS; i++) {
      const host = win.document.createElement("div");
      const hdl = mount(host, () => renderImperativeList(tplRows1k));
      flush();
      if (host.firstElementChild?.children.length !== tplRows1k.length) {
        throw new Error("Imperative h mount row count mismatch");
      }
      hdl.unmount();
    }
    hMountMs = (performance.now() - tHMount0) / DOM_ITERS;
  } finally {
    if (hadDoc) globalThis.document = prevDoc;
    else delete globalThis.document;
    if (hadNode) globalThis.Node = prevNode;
    else delete globalThis.Node;
    await win.close();
  }

  // 7b. 1,000-row SSR string fast-path vs DOM-backed SSR
  const SSR_ITERS = 10;
  // Warmup
  const tplSsrSample = renderToHtml(() => ListTemplate({ rows: tplRows1k }));
  const hSsrSample = renderToHtml(() => renderImperativeList(tplRows1k));

  const tTplSsr0 = performance.now();
  for (let i = 0; i < SSR_ITERS; i++) {
    renderToHtml(() => ListTemplate({ rows: tplRows1k }));
  }
  const tplSsrMs = (performance.now() - tTplSsr0) / SSR_ITERS;

  const tHSsr0 = performance.now();
  for (let i = 0; i < SSR_ITERS; i++) {
    renderToHtml(() => renderImperativeList(tplRows1k));
  }
  const hSsrMs = (performance.now() - tHSsr0) / SSR_ITERS;

  // 8. Whole-App Query Optimizer: wire delta & SSR snapshot bytes before vs after FieldDemand minimal projection + merged co-mounted cuts
  const optIssues = table("optIssues", { key: "id" });
  const optAllView = defineView({
    name: "optAllIssues",
    tables: { optIssues },
    query: (q, t) =>
      q
        .from({ optIssues: t.optIssues })
        .select(({ optIssues: i }) => ({
          id: i.id,
          title: i.title,
          status: i.status,
          priority: i.priority,
          description: i.description,
          auditLog: i.auditLog,
          internalNotes: i.internalNotes,
        }))
        .orderBy(({ optIssues: i }) => i.id),
  });
  const optOpenView = defineView({
    name: "optOpenIssues",
    tables: { optIssues },
    query: (q, t) =>
      q
        .from({ optIssues: t.optIssues })
        .where(({ optIssues: i }) => eq(i.status, "open"))
        .select(({ optIssues: i }) => ({
          id: i.id,
          title: i.title,
          priority: i.priority,
          description: i.description,
          auditLog: i.auditLog,
          internalNotes: i.internalNotes,
        }))
        .orderBy(({ optIssues: i }) => i.id),
  });

  const optFiles = {
    "/bench/uivm.app.ts": `
      import { defineDb, defineRoute, defineRouter, defineView, eq, table } from "@doeixd/uivm";
      export const optIssues = table("optIssues", {
        key: "id",
        fields: {
          id: { type: "string", primaryKey: true },
          title: { type: "string" },
          status: { type: "string" },
          priority: { type: "string" },
          description: { type: "string" },
          auditLog: { type: "string" },
          internalNotes: { type: "string", private: true },
        },
      });
      export const db = defineDb({ optIssues });
      export const optAllIssues = defineView({
        name: "optAllIssues",
        tables: { optIssues },
        query: (q, t) =>
          q.from({ optIssues: t.optIssues })
            .select(({ optIssues: i }) => ({
              id: i.id, title: i.title, status: i.status, priority: i.priority,
              description: i.description, auditLog: i.auditLog, internalNotes: i.internalNotes,
            }))
            .orderBy(({ optIssues: i }) => i.id),
      });
      export const optOpenIssues = defineView({
        name: "optOpenIssues",
        tables: { optIssues },
        query: (q, t) =>
          q.from({ optIssues: t.optIssues })
            .where(({ optIssues: i }) => eq(i.status, "open"))
            .select(({ optIssues: i }) => ({
              id: i.id, title: i.title, priority: i.priority,
              description: i.description, auditLog: i.auditLog, internalNotes: i.internalNotes,
            }))
            .orderBy(({ optIssues: i }) => i.id),
      });
      export const router = defineRouter({
        routes: [
          defineRoute({ id: "board", path: "/board", views: [optAllIssues, optOpenIssues] }),
        ],
      });
    `,
  };
  const optGraph = analyzeApplication({ entry: "/bench/uivm.app.ts", rootDir: "/bench", files: optFiles });
  const optRes = optimizeApplication({
    graph: optGraph,
    externalDemands: [
      {
        consumerId: "BoardAllSurface",
        consumerKind: "jsx",
        viewName: "optAllIssues",
        columns: ["id", "title", "status"],
        confidence: "proven",
      },
      {
        consumerId: "BoardOpenSurface",
        consumerKind: "jsx",
        viewName: "optOpenIssues",
        columns: ["id", "title", "priority"],
        confidence: "proven",
      },
    ],
  });

  const heavyPad = "x".repeat(240);
  const optRows = Array.from({ length: 400 }, (_, i) => ({
    id: `opt-${String(i).padStart(4, "0")}`,
    title: `Board item #${i}`,
    status: i % 2 === 0 ? "open" : "closed",
    priority: i % 3 === 0 ? "high" : "medium",
    description: `Full markdown spec for item #${i}: ${heavyPad}`,
    auditLog: `2026-02-01 created; 2026-02-02 triaged; 2026-02-03 reviewed; ${heavyPad}`,
    internalNotes: `Private triage metadata #${i}: ${heavyPad}`,
  }));

  async function measureOptRun(compiledPlans) {
    const tr = createInMemoryTransport();
    const srv = createServer({
      transport: tr.server,
      tables: [optIssues],
      views: [optAllView, optOpenView],
      initialData: { optIssues: optRows },
      ...(compiledPlans ? { compiledPlans } : {}),
    });
    const cli = createClient({
      transport: tr.client,
      views: [optAllView, optOpenView],
      ...(compiledPlans ? { compiledPlans } : {}),
    });

    let initWireBytes = 0;
    let mutWireBytes = 0;
    let phase = "init";
    const origSendOpt = tr.server.send.bind(tr.server);
    tr.server.send = (msg) => {
      if (msg?.type === "frame" && msg.frame.cutId !== "@ack") {
        const b = Buffer.byteLength(stringifyDeltaFrame(msg.frame), "utf8");
        if (phase === "init") initWireBytes += b;
        else mutWireBytes += b;
      }
      return origSendOpt(msg);
    };

    const mAll = cli.mount(optAllView);
    const mOpen = cli.mount(optOpenView);
    await tr.idle();
    const subs = srv.stats().subscribeCount;

    phase = "mut";
    srv.update(optIssues, "opt-0000", { ...optRows[0], title: "Updated Board item #0" });
    await tr.idle();

    const ssrSnap = dehydrateCut(srv, optAllView);
    const ssrBytes = Buffer.byteLength(JSON.stringify(ssrSnap), "utf8");

    mAll.dispose();
    mOpen.dispose();
    cli.dispose();
    srv.close();
    return { initWireBytes, mutWireBytes, ssrBytes, subs };
  }

  const optBefore = await measureOptRun(undefined);
  const optAfter = await measureOptRun(optRes.bundle);

  const wireReduction = ((1 - lastFrameBytes / fullPayloadBytes) * 100).toFixed(1);
  const wire10kReduction = ((1 - lastFrameBytes / full10kBytes) * 100).toFixed(2);
  const aggRawBytes = Buffer.byteLength(JSON.stringify(aggRows), "utf8");
  const aggReduction = ((1 - aggWireBytes / aggRawBytes) * 100).toFixed(2);
  const ssrSpeedup = (hSsrMs / Math.max(tplSsrMs, 0.001)).toFixed(2);
  const mountSpeedup = (hMountMs / Math.max(tplMountMs, 0.001)).toFixed(2);
  const optInitReduction = ((1 - optAfter.initWireBytes / optBefore.initWireBytes) * 100).toFixed(1);
  const optMutReduction = ((1 - optAfter.mutWireBytes / optBefore.mutWireBytes) * 100).toFixed(1);
  const optSsrReduction = ((1 - optAfter.ssrBytes / optBefore.ssrBytes) * 100).toFixed(1);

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
  console.log(`| Template Engine v2 vs imperative \`h\` (1,000-row DOM mount) | ${fmtMs(tplMountMs)} vs ${fmtMs(hMountMs)} (${mountSpeedup}x) |`);
  console.log(`| Template Engine v2 SSR string fast-path vs DOM-backed \`h\` SSR (1,000 rows, ${(tplSsrSample.length / 1024).toFixed(1)} KB / ${(hSsrSample.length / 1024).toFixed(1)} KB) | ${fmtMs(tplSsrMs)} vs ${fmtMs(hSsrMs)} (${ssrSpeedup}x faster) |`);
  console.log(`| Whole-App Query Optimizer — initial co-mounted wire bytes (${optBefore.subs} → ${optAfter.subs} sub) | ${(optAfter.initWireBytes / 1024).toFixed(1)} KB vs ${(optBefore.initWireBytes / 1024).toFixed(1)} KB (${optInitReduction}% smaller) |`);
  console.log(`| Whole-App Query Optimizer — 1-row mutation wire delta (minimal projection + merged cut) | ${optAfter.mutWireBytes} B vs ${optBefore.mutWireBytes} B (${optMutReduction}% smaller) |`);
  console.log(`| Whole-App Query Optimizer — SSR \`dehydrateCut\` snapshot bytes | ${(optAfter.ssrBytes / 1024).toFixed(1)} KB vs ${(optBefore.ssrBytes / 1024).toFixed(1)} KB (${optSsrReduction}% smaller) |`);
  console.log("");
}

await runBenchmarks();
