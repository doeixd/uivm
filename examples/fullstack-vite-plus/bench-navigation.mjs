import { resolve } from "node:path";
import { chromium } from "playwright";
import { startNodeServer } from "@doeixd/uivm/node";
import { createPulseRuntime } from "./src/server/runtime.ts";

const early = process.env.EARLY === "1";
const rounds = Number(process.env.ROUNDS ?? 5);
const delay = Number(process.env.DELAY ?? 500);
const dwell = Number(process.env.DWELL ?? 120);
// STEP_PATH=++++--++ RAPID=1 DWELL=0 DELAY=2000 STEP_WAIT=4500 CHECK_HITS=1
// '+' advances, '-' reverses. Explicit paths never bounce at a boundary.
const path = process.env.STEP_PATH ?? "";
const steps = path.length || Number(process.env.STEPS ?? 0);
const rapid = process.env.RAPID === "1";
const checkHits = process.env.CHECK_HITS ?? "0";
const hitMs = Number(process.env.HIT_MS ?? 500);
const stepWait = Number(process.env.STEP_WAIT ?? 0);
const modes = [...new Set((process.env.MODES ?? "off,reuse,warm,both").split(",").map(s => s.trim()))];
if (/[^+-]/.test(path)) throw Error("STEP_PATH accepts only + and -");
if (!["0", "1", "all"].includes(checkHits) || (checkHits !== "0" && !steps) || !Number.isSafeInteger(hitMs) || hitMs < 1)
  throw Error("Use CHECK_HITS=0, 1 or all with steps and a positive HIT_MS");
if (![rounds, delay, dwell, steps, stepWait].every(Number.isSafeInteger) || rounds < 1 || delay < 0 || delay > 2000 || dwell < 0 || steps < 0 || stepWait < 0)
  throw Error("Use positive ROUNDS, DELAY between 0 and 2000 and nonnegative DWELL (ms), STEP_WAIT (ms) and STEPS");
if (modes.some(mode => !["off", "reuse", "warm", "both", "observe", "auto"].includes(mode)))
  throw Error("MODES must be a comma-separated subset of off,reuse,warm,both,observe,auto");

async function measureClick(page, control, allowInterrupt = false) {
  await control.evaluate((el, interrupt) => {
    const title = el.dataset.openIssue ? el.textContent.trim() : undefined;
    const previous = location.pathname;
    const result = window.sample = { peakCuts: window.pulseCuts() };
    let start, trace, targetId, confirmed;
    // The preview may swap its controls for live ones during hover.
    document.addEventListener("click", event => {
      start = performance.now();
      const target = event.target.closest("[data-open-issue],[data-trace-target]") ?? el;
      targetId = target.dataset.openIssue ?? target.dataset.traceTarget;
      trace = window.pulseTrace(targetId);
      // A live batch can supply the editor while an exact read is pending.
      const { state, freshness } = window.pulseLastTrace().decision;
      confirmed = state === "complete" && freshness === "live";
    }, { capture: true, once: true });
    const visible = node => node?.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    const editable = node => !node.readOnly && !node.matches(":disabled") && !node.closest("[inert]");
    function frame() {
      result.peakCuts = Math.max(result.peakCuts, window.pulseCuts());
      if (start !== undefined && location.pathname !== previous) {
        const ms = Math.round(performance.now() - start);
        const header = document.querySelector("[data-detail-title]");
        const screen = header?.closest(".page");
        // During a hold the URL already names the next issue. Count only its
        // own controls, never the previous issue's still-editable editor.
        const key = screen?.querySelector(".breadcrumb .issue-key")?.textContent.trim().toLowerCase();
        if (key === targetId && key === location.pathname.split("/").at(-1) && visible(header) &&
            (title === undefined || header.value.trim() === title)) {
          if (result.header === undefined) { result.header = ms; trace.mark("visible"); }
          if (editable(header) && result.edit === undefined) { result.edit = ms; trace.mark("editable"); }
          const input = screen.querySelector("[data-comment-input]");
          if (visible(input) && editable(input)) result.comments ??= ms;
        }
      }
      // Rapid paths move on from an unconfirmed preview without waiting for its
      // delayed frame. Still measure every confirmed hit and the final step.
      if (result.edit !== undefined && result.comments !== undefined) trace.finish();
      else if (interrupt && !confirmed && result.header !== undefined) trace.cancel();
      else return requestAnimationFrame(frame);
      result.trace = window.pulseLastTrace();
    }
    frame();
  }, allowInterrupt);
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
    cdp.on("Network.requestWillBeSent", ({ type, request }) => {
      if (type !== "Fetch" && type !== "XHR") return;
      apiRequests++;
      if (request.postData && new URL(request.url).pathname === "/api/uivm/control") {
        const messages = [JSON.parse(request.postData)].flat();
        controlPosts++;
        controlMessages += messages.length;
        largestBatch = Math.max(largestBatch, messages.length);
        if (process.env.TRACE_BATCHES === "1")
          console.log("POST", Date.now(), messages.map(m => [m.type, m.view, m.priority].filter(Boolean).join("/")).join(" "));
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
    cdp.on("Network.eventSourceMessageReceived", e => { bytes += Buffer.byteLength(e.data); });
    await page.addInitScript(mode => sessionStorage.setItem("pulse:comparison", mode), mode);
    await page.goto(new URL("/projects/p-core/issues", url).href, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => window.pulseCuts && document.querySelector("[data-open-issue]"));
    if (!early) await page.waitForFunction(() => window.pulseConfirmed());
    await sampleCache();
    const initialBytes = bytes;
    const initialRequests = apiRequests;
    const first = await measureClick(page, page.locator("[data-open-issue]").first());
    // A rapid path must not silently gain a full API round trip of warming.
    if (!rapid || !steps) await page.waitForTimeout(delay + 300);
    first.sseBytes = bytes;
    first.afterListBytes = bytes - initialBytes;
    if (steps && stepWait) await page.waitForTimeout(stepWait);
    await sampleCache();
    const cutsBefore = await page.evaluate(() => window.pulseCuts());
    const repeat = [];
    const heapBefore = steps && !rapid ? await retainedHeap(cdp) : undefined;
    const arrows = [page.locator("[data-next-issue]"), page.locator("[data-prev-issue]")];
    for (let i = 0, direction = 0; i < steps; i++) {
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
    return { first, repeat, resources };
  } catch (error) {
    throw new Error(`Navigation sample failed (${mode}): ${(pageError ?? error).message}`, { cause: pageError ?? error });
  } finally {
    await page.close();
  }
}

const samples = Object.fromEntries(modes.map(m => [m, []]));
const failures = [];
function summarizeSteps(mode, round, repeat) {
  let hits = 0;
  const rows = repeat.map(({ trace, header, edit, comments }, index) => {
    const { action, source, state, freshness } = trace.decision;
    const hit = state === "complete" && freshness === "live";
    const label = `${mode} round ${round} step ${index + 1}`;
    if (hit) {
      hits++;
      if (checkHits !== "0" && !(edit <= hitMs && comments <= hitMs))
        failures.push(`${label} confirmed ${source} editor ${edit} ms, comments ${comments} ms (limit ${hitMs} ms)`);
    } else if (checkHits === "all") failures.push(`${label} expected a confirmed hit, got ${action} (${source})`);
    return { step: index + 1, direction: trace.direction, action, source, observed: trace.observed,
      visibleMs: header, frameMs: trace.ms.frame === undefined ? undefined : Math.round(trace.ms.frame),
      editableMs: edit, commentsMs: comments, outcome: trace.outcome };
  });
  if (checkHits === "1" && !hits) failures.push(`${mode} round ${round} had no confirmed steps`);
  console.log(`${mode} round ${round} confirmed ${hits}/${repeat.length} steps`);
  console.table(rows);
}
function report(title, observations) {
  console.log(title);
  console.table(modes.flatMap(mode => {
    const rows = observations(samples[mode]);
    const keys = new Set(rows.flatMap(row => Object.keys(row)));
    return [...keys].filter(metric => metric !== "trace").map(metric => {
      const sorted = rows.map(row => row[metric]).filter(Number.isFinite).sort((a, b) => a - b);
      const percentile = p => sorted[Math.ceil(sorted.length * p / 100) - 1];
      return { mode, metric, n: sorted.length, p50: percentile(50), p95: percentile(95), p99: percentile(99) };
    });
  }));
}
const browser = await chromium.launch({ channel: process.env.CHANNEL || undefined });
try {
  const runtime = createPulseRuntime({ dbPath: ":memory:", initialDelayMs: delay });
  const server = await startNodeServer({
    host: "127.0.0.1", port: 0, staticDir: resolve("node_modules/.pulse-bench"),
    handler: runtime.handler, ssr: runtime.ssr,
    getExtra: () => ({ role: runtime.getRole(), apiDelayMs: runtime.getDelayMs() }),
    onClose: () => runtime.close(),
  });
  try {
    const config = { rounds, delay, dwell, early, steps, stepWait, modes, path, rapid, checkHits, hitMs };
    console.log(config);
    for (let r = 0; r < rounds; r++) {
      for (let i = 0; i < modes.length; i++) {
        const mode = modes[(i + r) % modes.length];
        const result = await sample(browser, server.url, mode);
        samples[mode].push(result);
        console.log(mode, result.first, result.resources);
        if (steps) summarizeSteps(mode, r + 1, result.repeat);
      }
    }
    if (process.env.REPORT_JSON === "1") console.log("RESULT " + JSON.stringify({ ...config, samples, failures }));
    report("List to detail", runs => runs.map(r => r.first));
    if (steps) report("Stepper navigation", runs => runs.flatMap(r => r.repeat));
    report("Session resources after navigation", runs => runs.map(r => r.resources));
    if (failures.length) throw Error(failures.join("\n"));
  } finally { await server.close(); }
} finally { await browser.close(); }
