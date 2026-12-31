import { resolve } from "node:path";
import { chromium } from "playwright";
import { startNodeServer } from "@doeixd/uivm/node";
import { createPulseRuntime } from "./src/server/runtime.ts";

const early = process.env.EARLY === "1";
const rounds = Number(process.env.ROUNDS ?? 5);
const delay = Number(process.env.DELAY ?? 500);
const dwell = Number(process.env.DWELL ?? 120);
const steps = Number(process.env.STEPS ?? 0);
const stepWait = Number(process.env.STEP_WAIT ?? 0);
const modes = [...new Set((process.env.MODES ?? "off,reuse,warm,both").split(",").map(s => s.trim()))];
if (![rounds, delay, dwell, steps, stepWait].every(Number.isSafeInteger) || rounds < 1 || delay < 0 || delay > 2000 || dwell < 0 || steps < 0 || stepWait < 0)
  throw Error("Use positive ROUNDS, DELAY between 0 and 2000 and nonnegative DWELL (ms), STEP_WAIT (ms) and STEPS");
if (modes.some(mode => !["off", "reuse", "warm", "both", "observe", "auto"].includes(mode)))
  throw Error("MODES must be a comma-separated subset of off,reuse,warm,both,observe,auto");

async function measureClick(page, control) {
  await control.evaluate(el => {
    const title = el.dataset.openIssue ? el.textContent.trim() : undefined;
    const previous = location.pathname;
    const result = window.sample = { peakCuts: window.pulseCuts() };
    let start, trace;
    // The preview may swap its controls for live ones during hover.
    document.addEventListener("click", event => {
      start = performance.now();
      const target = event.target.closest("[data-open-issue],[data-trace-target]") ?? el;
      trace = window.pulseTrace(target.dataset.openIssue ?? target.dataset.traceTarget);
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
        if (key === location.pathname.split("/").at(-1) && visible(header) &&
            (title === undefined || header.value.trim() === title)) {
          if (result.header === undefined) { result.header = ms; trace.mark("visible"); }
          if (editable(header) && result.edit === undefined) { result.edit = ms; trace.mark("editable"); }
          const input = screen.querySelector("[data-comment-input]");
          if (visible(input) && editable(input)) result.comments ??= ms;
        }
      }
      if (result.edit === undefined || result.comments === undefined) requestAnimationFrame(frame);
      else {
        trace.finish();
        result.trace = window.pulseLastTrace();
      }
    }
    frame();
  });
  if (dwell) {
    await control.hover();
    await page.waitForTimeout(dwell);
  }
  await control.click();
  await page.waitForFunction(() => window.sample.edit !== undefined && window.sample.comments !== undefined);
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
    cdp.on("Network.requestWillBeSent", ({ type, request }) => {
      if (type !== "Fetch" && type !== "XHR") return;
      apiRequests++;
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
    await page.waitForTimeout(delay + 300);
    first.sseBytes = bytes;
    first.afterListBytes = bytes - initialBytes;
    if (steps && stepWait) await page.waitForTimeout(stepWait);
    await sampleCache();
    const cutsBefore = await page.evaluate(() => window.pulseCuts());
    const repeat = [];
    const heapBefore = steps ? await retainedHeap(cdp) : undefined;
    const arrows = [page.locator("[data-next-issue]"), page.locator("[data-prev-issue]")];
    for (let i = 0, direction = 0; i < steps; i++) {
      await page.locator("[data-issue-stepper]").waitFor();
      if (await arrows[direction].isDisabled()) direction = 1 - direction;
      repeat.push(await measureClick(page, arrows[direction]));
      await sampleCache();
    }
    if (steps) await page.waitForTimeout(delay + 300);
    const resources = await sampleCache();
    resources.peakSampledParkedBytes = peakParkedBytes;
    resources.apiRequests = apiRequests;
    resources.requestsAfterList = apiRequests - initialRequests;
    resources.requestBodyBytes = requestBodyBytes;
    resources.sessionSseBytes = bytes;
    if (steps) {
      resources.activeCutsDelta = resources.activeCuts - cutsBefore;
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
    console.log({ rounds, delay, dwell, early, steps, stepWait, modes });
    for (let r = 0; r < rounds; r++) {
      for (let i = 0; i < modes.length; i++) {
        const mode = modes[(i + r) % modes.length];
        const result = await sample(browser, server.url, mode);
        samples[mode].push(result);
        console.log(mode, result.first, result.resources);
      }
    }
    if (process.env.REPORT_JSON === "1") console.log("RESULT " + JSON.stringify({ delay, steps, rounds, samples }));
    report("List to detail", runs => runs.map(r => r.first));
    if (steps) report("Stepper navigation", runs => runs.flatMap(r => r.repeat));
    report("Session resources after navigation", runs => runs.map(r => r.resources));
  } finally { await server.close(); }
} finally { await browser.close(); }
