// npm run bench:reload — no SSR, no simulated clock, fresh browser storage per path.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { chromium } from "playwright";
import { startNodeServer } from "@doeixd/uivm/node";
import { clientOnlyHandler } from "./bench/driver.mjs";
import { SEED_COMMENTS, SEED_ISSUES } from "./src/db/solid-seed.ts";
import { createPulseRuntime } from "./src/server/runtime.ts";

const delay = 2000;
const issue = SEED_ISSUES.find(row => row.id === "solid-5798");
const comments = SEED_COMMENTS.filter(row => row.issueId === issue.id).map(row => row.id);
const listPath = `/projects/${issue.projectId}/issues`;
const detailPath = listPath + "/" + issue.id;
const staticDir = resolve("node_modules/.pulse-bench");
const shell = readFileSync(resolve(staticDir, "index.html"), "utf8");

// Wait for a committed record for this exact view, not just database creation.
// This runs only before reload and never adds time to the measured preview.
async function stored({ storage, view, resumeView, issueId }) {
  const matches = ({ record, rows }, name) => record.view === name &&
    rows.some(row => row.table === "issues" && row.value.id === issueId);
  const encoder = new TextEncoder();
  const bytes = entry => encoder.encode(JSON.stringify(entry)).length;
  function measure(entries, physical) {
    const target = entries.find(entry => matches(entry, view));
    if (!target || !entries.some(entry => matches(entry, resumeView))) return false;
    const logical = entries.flatMap(entry => entry.rows);
    // Compare UTF-8 row payloads on both sides. Reference keys, metadata
    // and IndexedDB engine overhead are outside this comparison.
    const payload = rows => rows.reduce((n, row) => n + bytes(row.value), 0);
    const logicalPayloadBytes = payload(logical);
    const physicalPayloadBytes = physical ? payload(physical) : logicalPayloadBytes;
    return {
      routeBytes: bytes(target),
      cacheBytes: entries.reduce((n, entry) => n + bytes(entry), 0),
      routes: entries.length,
      logicalRows: logical.length,
      physicalRows: physical?.length ?? logical.length,
      logicalPayloadBytes, physicalPayloadBytes,
      deduplicatedBytes: logicalPayloadBytes - physicalPayloadBytes,
    };
  }
  if (storage === "session") {
    const key = Object.keys(sessionStorage).find(key => key.startsWith("pulse:reload:"));
    return key && measure(JSON.parse(sessionStorage.getItem(key)));
  }
  const name = storage === "normalized" ? "pulse-route-data-v3" : "uivm-route-data";
  if (!(await indexedDB.databases()).some(db => db.name === name)) return false;
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    const tx = db.transaction(storage === "normalized" ? ["routes", "refs", "rows"] : ["routes", "rows"]);
    const routes = tx.objectStore("routes").getAll();
    const refs = storage === "normalized" && tx.objectStore("refs").getAll();
    const rows = tx.objectStore("rows").getAll();
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = () => reject(tx.error); });
    const entries = new Map(routes.result.map(({ route, record }) => [route, { record, rows: [] }]));
    if (!refs) {
      for (const { route, row } of rows.result) entries.get(route).rows.push(row);
      return measure([...entries.values()]);
    }
    // Each sample uses a fresh browser context with a single namespace.
    const values = new Map(rows.result.map(row => [row.id, row]));
    const counts = new Map();
    for (const { route, table, key, id } of refs.result) {
      if (!entries.has(route) || !values.has(id)) throw Error("Orphaned route reference");
      entries.get(route).rows.push({ table, key, value: values.get(id).value });
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    for (const { id, count } of rows.result) {
      if (counts.get(id) !== count) throw Error("Invalid shared row reference count");
    }
    return measure([...entries.values()], rows.result);
  } finally { db.close(); }
}

// Match each foreground control to its first SSE payload. Scope by document
// and stream because a reload can reuse cut IDs while the old stream drains.
async function observeFrames(page, view) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  const visits = [];
  let current;
  cdp.on("Network.requestWillBeSent", ({ requestId, type, request }) => {
    if (type === "Document") {
      current = {};
      visits.push(current);
    }
    if (!current) return;
    const path = new URL(request.url).pathname;
    if (type === "EventSource" && path === "/api/uivm/events") current.stream = requestId;
    if (current.cut || !request.postData || path !== "/api/uivm/control") return;
    const messages = [JSON.parse(request.postData)].flat();
    const subscription = messages.find(m => m.type === "subscribe" && m.view === view &&
      m.priority !== "background" && m.priority !== "idle" &&
      Object.values(m.params).some(values => values.length === 1 && values[0] === issue.projectId));
    if (subscription) current.cut = subscription.cutId;
  });
  cdp.on("Network.eventSourceMessageReceived", ({ requestId, data }) => {
    if (!current?.cut || current.bytes || current.stream !== requestId) return;
    const message = JSON.parse(data);
    if (message.type === "frame" && message.frame.cutId === current.cut) {
      // UTF-8 payload as delivered, before application decoding. Excludes
      // HTTP headers, SSE delimiters and other subscriptions on the stream.
      current.bytes = Buffer.byteLength(data);
    }
  });
  return () => {
    const [cold, reload] = visits;
    assert.ok(cold?.bytes && reload?.bytes, `Missing first-frame SSE data for ${view}`);
    return { coldFrameBytes: cold.bytes, reloadFrameBytes: reload.bytes };
  };
}

async function sample(browser, url, storage, detail) {
  const page = await browser.newPage();
  const view = detail ? "issueDetail" : "projectIssues";
  const resumeView = detail ? "projectIssueIndex" : "projectIssues";
  let error;
  page.on("pageerror", e => { error ??= e; });
  try {
    page.setDefaultTimeout(12000);
    const transfer = await observeFrames(page, resumeView);
    await page.addInitScript(({ storage, detail, issue, comments }) => {
      sessionStorage.setItem("pulse:comparison", "bundle");
      if (storage === "normalized") sessionStorage.setItem("pulse:normalized", "true");
      if (storage === "session") Object.defineProperty(window, "indexedDB", { value: undefined });
      const visible = node => node?.checkVisibility({ opacityProperty: true, visibilityProperty: true });
      requestAnimationFrame(function check() {
        const title = document.querySelector("[data-detail-title]");
        const link = document.querySelector(`[data-open-issue="${issue.id}"]`);
        const ready = detail
          ? visible(title) && title.value === issue.title &&
            document.querySelector(".breadcrumb .issue-key")?.textContent.trim() === issue.key &&
            document.querySelector("textarea.detail-description")?.value === issue.description &&
            comments.every(id => visible(document.querySelector(`[data-comment-id="${id}"]`)))
          : visible(link) && link.textContent.trim() === issue.title;
        if (ready) window.previewMs = Math.round(performance.now());
        else requestAnimationFrame(check);
      });
    }, { storage, detail, issue, comments });

    const confirmed = () => page.waitForFunction(({ detail, id }) => {
      if (!detail) return window.pulseConfirmed?.();
      if (!window.pulseTrace) return false;
      const check = window.pulseTrace(id);
      const { state, source, freshness } = window.pulseLastTrace().decision;
      check.cancel();
      return source === "exact" && state === "complete" && freshness === "live";
    }, { detail, id: issue.id }, { polling: 150 });
    const paint = async () => (await page.waitForFunction(() => window.previewMs)).jsonValue();
    await page.goto(new URL(detail ? detailPath : listPath, url).href, { waitUntil: "domcontentloaded" });
    const coldMs = await paint();
    assert.ok(coldMs >= delay, "Cold load did not encounter the configured delay");
    await confirmed();
    // Evaluate each async transaction to completion. A Promise alone is
    // truthy even when the backing store still has no matching record.
    const deadline = Date.now() + 12_000;
    let snapshot;
    while (!(snapshot = await page.evaluate(stored, { storage, view, resumeView, issueId: issue.id }))) {
      assert.ok(Date.now() < deadline, "Route data was never committed");
      await page.waitForTimeout(100);
    }
    await page.reload({ waitUntil: "domcontentloaded" });
    const reloadMs = await paint();
    const timings = await page.evaluate(() => {
      const nav = performance.getEntriesByType("navigation")[0];
      return {
        requestStartMs: Math.round(nav.requestStart),
        documentMs: Math.round(nav.responseStart),
        previewAfterResponseMs: Math.round(window.previewMs - nav.responseStart),
        domContentLoadedMs: Math.round(nav.domContentLoadedEventEnd),
        sessionSnapshot: Object.keys(sessionStorage).some(key => key.startsWith("pulse:reload:")),
      };
    });
    console.log({ storage, view, coldMs, reloadMs, ...timings, ...snapshot });
    assert.ok(snapshot.cacheBytes <= (storage === "session" ? 2 : 10) * 1024 * 1024);
    assert.equal(timings.sessionSnapshot, storage === "session", "Unexpected storage fallback");
    // Waiting for a control socket can consume most of the artificial delay
    // even when the preview beats the live frame by a few milliseconds.
    assert.ok(timings.requestStartMs < delay / 2, "Reload queued behind delayed control requests");
    assert.ok(reloadMs < delay, `Reload waited for the server (${reloadMs} ms)`);
    await confirmed();
    const resumed = await page.waitForFunction(name => window.pulseResumes().find(r => r.view === name),
      resumeView, { timeout: 4000 });
    const { reused, received } = await resumed.jsonValue();
    const { coldFrameBytes, reloadFrameBytes } = transfer();
    console.log({ storage, resumeView, reused, received, coldFrameBytes, reloadFrameBytes });
    assert.ok(reused > 0, `No confirmed rows reused for ${resumeView}`);
    assert.ok(reloadFrameBytes < coldFrameBytes, `No first-frame payload reduction for ${resumeView}`);
    if (error) throw error;
  } catch (cause) {
    throw Error(`${storage} ${view} reload failed`, { cause: error ?? cause });
  } finally {
    await page.close();
  }
}

const browser = await chromium.launch({ channel: process.env.CHANNEL || "chrome" });
try {
  const runtime = createPulseRuntime({ dbPath: ":memory:", initialDelayMs: delay });
  const list = clientOnlyHandler(runtime.handler, listPath, shell);
  const detail = clientOnlyHandler(runtime.handler, detailPath, shell);
  const server = await startNodeServer({
    host: "127.0.0.1", port: 0, staticDir,
    handler: req => new URL(req.url).pathname === detailPath ? detail(req) : list(req),
    onClose: () => runtime.close(),
  });
  try {
    for (const storage of ["indexedDB", "normalized", "session"]) {
      for (const detail of [false, true]) await sample(browser, server.url, storage, detail);
    }
  } finally { await server.close(); }
} finally { await browser.close(); }
