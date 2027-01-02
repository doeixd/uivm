import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { installDriver, countSteps, stepPath, confirmedHit, firstFailure, clientOnlyHandler } from "./bench/driver.mjs";
import { resolve } from "node:path";
import { chromium } from "playwright";
import { startNodeServer } from "@doeixd/uivm/node";
import { createPulseRuntime } from "./src/server/runtime.ts";

const early = process.env.EARLY === "1";
// NO_SSR=1 COLD=1 MODES=bundle FIRST_INDEX=9 DWELL=0 DELAY=2000 CHECK_FIRST_MS=250
const noSsr = process.env.NO_SSR === "1";
const viaProject = process.env.VIA_PROJECT === "1";
const checkListMs = Number(process.env.CHECK_LIST_MS ?? 0);
if (!Number.isSafeInteger(checkListMs) || checkListMs < 0 || (checkListMs && !viaProject))
  throw Error("CHECK_LIST_MS requires VIA_PROJECT=1 and a nonnegative integer");
const listPath = "/projects/p-core/issues";
const entryPath = viaProject ? "/projects/p-core/settings" : listPath;
const rounds = Number(process.env.ROUNDS ?? 5);
const delay = Number(process.env.DELAY ?? 500);
const dwell = Number(process.env.DWELL ?? 120);
// MODES=prefix FIRST_INDEX=9 CHECK_FIRST_MS=250 DWELL=0 DELAY=2000
const firstIndex = Number(process.env.FIRST_INDEX ?? 0);
const checkFirstMs = Number(process.env.CHECK_FIRST_MS ?? 0);
if (!Number.isSafeInteger(firstIndex) || firstIndex < 0 || !Number.isSafeInteger(checkFirstMs) || checkFirstMs < 0)
  throw Error("Use nonnegative integers for FIRST_INDEX (zero-based) and CHECK_FIRST_MS (0 disables)");
// STEP_PATH=++++--++ RAPID=1 DWELL=0 DELAY=2000 STEP_WAIT=4500 CHECK_HITS=1
// '+' advances, '-' reverses. Explicit paths never bounce at a boundary.
const explicitPath = process.env.STEP_PATH ?? "";
const steps = explicitPath.length || Number(process.env.STEPS ?? 0);
// PACE_MS=200 STEPS=100 STEP_WAIT=2500 DWELL=0 DELAY=2000 MIN_HIT_RATE=.95
const paceMs = Number(process.env.PACE_MS ?? 0);
const minHitRate = Number(process.env.MIN_HIT_RATE ?? 0);
const cold = process.env.COLD === "1";
const rapid = paceMs > 0 || process.env.RAPID === "1";
if (!Number.isSafeInteger(paceMs) || paceMs < 0 || !(minHitRate >= 0 && minHitRate <= 1) || (!steps && (paceMs || minHitRate)))
  throw Error("Use nonnegative PACE_MS and MIN_HIT_RATE between 0 and 1 with STEPS or STEP_PATH");
const checkHits = process.env.CHECK_HITS ?? "0";
const hitMs = Number(process.env.HIT_MS ?? 500);
const stepWait = Number(process.env.STEP_WAIT ?? 0);
const modes = [...new Set((process.env.MODES ?? "off,reuse,warm,both").split(",").map(s => s.trim()))];
if (/[^+-]/.test(explicitPath)) throw Error("STEP_PATH accepts only + and -");
if (!["0", "1", "all"].includes(checkHits) || (checkHits !== "0" && !steps) || !Number.isSafeInteger(hitMs) || hitMs < 1)
  throw Error("Use CHECK_HITS=0, 1 or all with steps and a positive HIT_MS");
if (![rounds, delay, dwell, steps, stepWait].every(Number.isSafeInteger) || rounds < 1 || delay < 0 || delay > 2000 || dwell < 0 || steps < 0 || stepWait < 0)
  throw Error("Use positive ROUNDS, DELAY between 0 and 2000 and nonnegative DWELL (ms), STEP_WAIT (ms) and STEPS");
if (modes.some(mode => !["off", "reuse", "warm", "both", "observe", "auto", "prefix", "bundle"].includes(mode)))
  throw Error("MODES must be a comma-separated subset of off,reuse,warm,both,observe,auto,prefix,bundle");
const seed = process.env.STEP_SEED === undefined ? undefined : Number(process.env.STEP_SEED);
if (seed !== undefined && (explicitPath || !steps || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff))
  throw Error("Use STEP_SEED with STEPS and a 32-bit unsigned seed");
const path = explicitPath || (paceMs || seed !== undefined ? stepPath(steps, seed) : "");

async function measureClick(page, control, allowInterrupt = false) {
  await control.evaluate((el, interrupt) => window.armClick(el, interrupt), allowInterrupt);
  if (dwell) {
    await control.hover();
    await page.waitForTimeout(dwell);
  }
  await control.click();
  await page.waitForFunction(() => window.sample.trace !== undefined);
  return page.evaluate(() => window.sample);
}

async function retainedHeap(cdp) {
  // GC is deliberately outside all click-to-ready windows.
  try {
    await cdp.send("HeapProfiler.collectGarbage");
    return (await cdp.send("Runtime.getHeapUsage")).usedSize;
  } catch {
    return undefined;
  }
}

async function sample(browser, url, mode) {
  const page = await browser.newPage();
  let pageError;
  page.on("pageerror", error => { pageError ??= error; });
  try {
    page.setDefaultTimeout(12000);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Network.enable");
    let bytes = 0, apiRequests = 0, requestBodyBytes = 0;
    let controlPosts = 0, controlMessages = 0, largestBatch = 0;
    let navigation, firstControlMs, firstSseMs;
    cdp.on("Network.requestWillBeSent", ({ type, request, timestamp }) => {
      if (type === "Document") navigation ??= timestamp;
      if (type !== "Fetch" && type !== "XHR") return;
      apiRequests++;
      if (request.postData && new URL(request.url).pathname === "/api/uivm/control") {
        const messages = [JSON.parse(request.postData)].flat();
        firstControlMs ??= Math.round((timestamp - navigation) * 1000);
        controlPosts++;
        controlMessages += messages.length;
        largestBatch = Math.max(largestBatch, messages.length);
        if (process.env.TRACE_BATCHES === "1")
          console.log("POST", Date.now(), messages.map(m => [m.type, m.view, m.priority, m.bundle?.page?.view, m.bundle?.detail].filter(Boolean).join("/")).join(" "));
      }
      if (request.postData) requestBodyBytes += Buffer.byteLength(request.postData);
    });
    // Sample outside the click-to-ready window. Sampling every frame would
    // distort the measurement by running the inspector in the render path.
    let peakParkedBytes = 0;
    const sampleCache = async () => {
      const metrics = await page.evaluate(() => window.pulseMetrics());
      peakParkedBytes = Math.max(peakParkedBytes, metrics.parkedBytes);
      return metrics;
    };
    cdp.on("Network.eventSourceMessageReceived", e => {
      firstSseMs ??= Math.round((e.timestamp - navigation) * 1000);
      bytes += Buffer.byteLength(e.data);
    });
    await page.addInitScript(installDriver, mode);
    await page.goto(new URL(entryPath, url).href, { waitUntil: "domcontentloaded" });
    let listAtClick;
    if (viaProject) {
      await page.waitForFunction(() => window.pulseCuts);
      // Navigate after one delay, without polling for detail coverage.
      await page.waitForTimeout(delay + 300);
      // Use the browser clock and the same visible-frame check as direct
      // visits. Locator polling can add hundreds of ms after the rows paint.
      listAtClick = await page.locator(`a[href="${listPath}"]`).first().evaluate(link => {
        const state = window.pulseListState();
        window.loadMetrics.listIntentMs = Math.round(performance.now());
        link.click();
        return state;
      });
      await page.waitForFunction(() => window.loadMetrics.listVisibleMs !== undefined);
    }
    await page.waitForFunction(() => window.pulseCuts && document.querySelector("[data-open-issue]"));
    // Without SSR the rows already came from the server. Never wait for
    // detail coverage or a second list frame before testing the first click.
    if (!early && !noSsr && !viaProject) await page.waitForFunction(() => window.pulseConfirmed());
    await sampleCache();
    const initialBytes = bytes;
    const initialRequests = apiRequests;
    const issues = page.locator("[data-open-issue]:visible");
    const visibleCount = await issues.count();
    if (firstIndex >= visibleCount) throw Error(`FIRST_INDEX=${firstIndex} out of range for ${visibleCount} visible issues`);
    const first = await measureClick(page, issues.nth(firstIndex));
    // A rapid path must not silently gain a full API round trip of warming.
    if (!rapid || !steps) await page.waitForTimeout(delay + 300);
    first.sseBytes = bytes;
    first.afterListBytes = bytes - initialBytes;
    if (steps && stepWait) await page.waitForTimeout(stepWait);
    await sampleCache();
    const cutsBefore = await page.evaluate(() => window.pulseCuts());
    const repeat = paceMs ? await page.evaluate(options => window.pace(options), { paceMs, steps, path }) : [];
    const heapBefore = steps && !rapid ? await retainedHeap(cdp) : undefined;
    const arrows = [page.locator("[data-next-issue]"), page.locator("[data-prev-issue]")];
    for (let i = 0, direction = 0; !paceMs && i < steps; i++) {
      await page.locator("[data-issue-stepper]").waitFor();
      if (path) direction = path[i] === "+" ? 0 : 1;
      if (await arrows[direction].isDisabled()) {
        if (path) throw Error(`STEP_PATH reaches a disabled control at step ${i + 1} (${path[i]})`);
        direction = 1 - direction;
      }
      const step = await measureClick(page, arrows[direction], rapid && i + 1 < steps);
      step.trace.direction = direction === 0 ? "+" : "-";
      repeat.push(step);
      await sampleCache();
    }
    if (steps) await page.waitForTimeout(delay + 300);
    const resources = await sampleCache();
    resources.peakSampledParkedBytes = peakParkedBytes;
    resources.apiRequests = apiRequests;
    Object.assign(resources, { controlPosts, controlMessages, largestBatch });
    resources.requestsAfterList = apiRequests - initialRequests;
    resources.requestBodyBytes = requestBodyBytes;
    resources.sessionSseBytes = bytes;
    if (steps) resources.activeCutsDelta = resources.activeCuts - cutsBefore;
    if (steps && !rapid) {
      const heap = await retainedHeap(cdp);
      if (heap !== undefined && heapBefore !== undefined) {
        resources.retainedHeapBytes = heap;
        resources.heapDeltaBytes = heap - heapBefore;
      } else console.warn("Chromium heap measurement unavailable");
    }
    if (pageError) throw pageError;
    if (!bytes) throw Error("No SSE data recorded. Check the Chromium network instrumentation.");
    const load = await page.evaluate(() => {
      const nav = performance.getEntriesByType("navigation")[0];
      const result = { ttfbMs: Math.round(nav.responseStart), domContentLoadedMs: Math.round(nav.domContentLoadedEventEnd),
        ...window.loadMetrics };
      // A live page can still wait for its JS chunk behind delayed control
      // requests on HTTP/1.1. Separate browser queueing from response time.
      for (const entry of performance.getEntriesByType("resource")) {
        const match = /\/(IssuesPage|IssueDetailPage)-[^/]+\.js$/.exec(new URL(entry.name).pathname);
        if (!match) continue;
        const key = match[1] === "IssuesPage" ? "listChunk" : "detailChunk";
        result[key + "StartMs"] = Math.round(entry.startTime);
        result[key + "QueueMs"] = Math.round(entry.requestStart - entry.startTime);
        result[key + "EndMs"] = Math.round(entry.responseEnd);
      }
      return result;
    });
    [first, ...repeat].forEach((row, index) => { row.intentId = index + 1; });
    if (viaProject) {
      load.settingsToListMs = load.listVisibleMs - load.listIntentMs;
      console.log("Settings to list (ms)", load.settingsToListMs, listAtClick);
    }
    return { load: { ...load, firstControlMs, firstSseMs }, listAtClick, first, repeat, resources };
  } catch (error) {
    throw new Error(`Navigation sample failed (${mode}): ${(pageError ?? error).message}`, { cause: pageError ?? error });
  } finally {
    await page.close();
  }
}

const samples = Object.fromEntries(modes.map(m => [m, []]));
const failures = [];
function summarizeSteps(mode, round, repeat) {
  const counts = countSteps(repeat);
  const { hits, hitRate, dropped } = counts;
  if (hitRate < minHitRate) failures.push(mode + " round " + round + " hit rate " + hitRate + " below " + minHitRate);
  if (dropped || repeat.some(row => row.cancelled === "timeout")) failures.push(mode + " round " + round + " dropped or timed out inputs");
  const rows = repeat.map(({ trace, header, edit, comments, direction, dropped, cancelled }, index) => {
    if (dropped) return { step: index + 1, direction, dropped };
    const { action, source } = trace.decision;
    const hit = confirmedHit(trace.decision);
    const label = `${mode} round ${round} step ${index + 1}`;
    if (hit) {
      if (cancelled && checkHits === "all") failures.push(label + " cancelled");
      if (checkHits !== "0" && !(edit <= hitMs && comments <= hitMs))
        failures.push(`${label} confirmed ${source} editor ${edit} ms, comments ${comments} ms (limit ${hitMs} ms)`);
    } else if (checkHits === "all") failures.push(`${label} expected a confirmed hit, got ${action} (${source})`);
    return { step: index + 1, direction: direction ?? trace.direction, cancelled, action, source, observed: trace.observed,
      visibleMs: header, frameMs: trace.ms.frame === undefined ? undefined : Math.round(trace.ms.frame),
      editableMs: edit, commentsMs: comments, outcome: trace.outcome };
  });
  if (checkHits === "1" && !hits) failures.push(`${mode} round ${round} had no confirmed steps`);
  console.log(`${mode} round ${round} confirmed ${hits}/${repeat.length} steps`);
  console.table(rows);
  return counts;
}
function report(title, observations) {
  console.log(title);
  console.table(modes.flatMap(mode => {
    const rows = observations(samples[mode]);
    const keys = new Set(rows.flatMap(row => Object.keys(row)));
    return [...keys].filter(metric => rows.some(row => Number.isFinite(row[metric]))).map(metric => {
      const sorted = rows.map(row => row[metric]).filter(Number.isFinite).sort((a, b) => a - b);
      const percentile = p => sorted[Math.ceil(sorted.length * p / 100) - 1];
      return { mode, metric, n: sorted.length, p50: percentile(50), p95: percentile(95), p99: percentile(99) };
    });
  }));
}
async function startServer() {
  const staticDir = resolve("node_modules/.pulse-bench");
  const shell = noSsr ? readFileSync(resolve(staticDir, "index.html"), "utf8") : undefined;
  const runtime = createPulseRuntime({ dbPath: ":memory:", initialDelayMs: delay });
  return startNodeServer({
    host: "127.0.0.1", port: 0, staticDir,
    handler: noSsr ? clientOnlyHandler(runtime.handler, entryPath, shell) : runtime.handler,
    ssr: noSsr ? undefined : runtime.ssr,
    getExtra: () => ({ role: runtime.getRole(), apiDelayMs: runtime.getDelayMs() }),
    onClose: () => runtime.close(),
  });
}
const browser = await chromium.launch({ channel: process.env.CHANNEL || undefined });
try {
  const shared = cold ? undefined : await startServer();
  try {
    let commit;
    try { commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(); } catch { commit = "unknown"; }
    const config = { commit, browser: browser.version(), fixture: "p-core", cold, noSsr, viaProject, paceMs, seed, minHitRate,
      rounds, delay, dwell, early, firstIndex, checkFirstMs, checkListMs, steps, stepWait, modes, path, rapid, checkHits, hitMs };
    console.log(config);
    for (let r = 0; r < rounds; r++) {
      for (let i = 0; i < modes.length; i++) {
        const mode = modes[(i + r) % modes.length];
        const server = shared ?? await startServer();
        let result;
        try { result = await sample(browser, server.url, mode); }
        finally { if (cold) await server.close(); }
        samples[mode].push(result);
        if (checkListMs && !(result.load.settingsToListMs <= checkListMs))
          failures.push(`${mode} round ${r + 1} list took ${result.load.settingsToListMs} ms (limit ${checkListMs} ms)`);
        console.log(mode, result.first, result.resources);
        const failure = firstFailure(result.first, checkFirstMs);
        if (failure) failures.push(`${mode} round ${r + 1} FIRST_INDEX=${firstIndex} ${failure}`);
        if (steps) result.counts = summarizeSteps(mode, r + 1, result.repeat);
      }
    }
    if (process.env.REPORT_JSON === "1") console.log("RESULT " + JSON.stringify({ ...config, samples, failures }));
    report("Document load and session performance", runs => runs.map(r => r.load));
    report("List to detail", runs => runs.map(r => r.first));
    if (steps) report("Stepper navigation", runs => runs.flatMap(r => r.repeat));
    report("Session resources after navigation", runs => runs.map(r => r.resources));
    if (failures.length) throw Error(failures.join("\n"));
  } finally { await shared?.close(); }
} finally { await browser.close(); }
