import { resolve } from "node:path";
import { chromium } from "playwright";
import { startNodeServer } from "@doeixd/uivm/node";
import { createPulseRuntime } from "./src/server/runtime.ts";

const early = process.env.EARLY === "1";
const rounds = Number(process.env.ROUNDS ?? 5);
const delay = Number(process.env.DELAY ?? 500);
const dwell = Number(process.env.DWELL ?? 120);
if (![rounds, delay, dwell].every(Number.isSafeInteger) || rounds < 1 || delay < 0 || delay > 2000 || dwell < 0)
  throw Error("Use positive ROUNDS, DELAY between 0 and 2000 and nonnegative DWELL (ms)");

async function sample(browser, url, mode) {
  const page = await browser.newPage();
  let pageError;
  page.on("pageerror", error => { pageError ??= error; });
  try {
    page.setDefaultTimeout(12000);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Network.enable");
    let bytes = 0;
    cdp.on("Network.eventSourceMessageReceived", e => { bytes += Buffer.byteLength(e.data); });
    await page.addInitScript(mode => sessionStorage.setItem("pulse:comparison", mode), mode);
    await page.goto(new URL("/projects/p-core/issues", url).href, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => window.pulseCuts && document.querySelector("[data-open-issue]"));
    if (!early) await page.waitForFunction(() => window.pulseConfirmed());
    const link = page.locator("[data-open-issue]").first();
    await link.evaluate(link => {
      const title = link.textContent.trim();
      const issueId = link.dataset.openIssue;
      window.sample = { peakCuts: window.pulseCuts() };
      const result = window.sample;
      let start;
      document.addEventListener("click", event => {
        if (event.target.closest("[data-open-issue]")?.dataset.openIssue === issueId) start = performance.now();
      }, { capture: true, once: true });
      const visible = el => el?.checkVisibility({ opacityProperty: true, visibilityProperty: true });
      const editable = el => !el.readOnly && !el.matches(":disabled") && !el.closest("[inert]");
      function frame() {
        result.peakCuts = Math.max(result.peakCuts, window.pulseCuts());
        if (start !== undefined) {
          const ms = Math.round(performance.now() - start);
          const header = document.querySelector("[data-detail-title]");
          if (header?.value.trim() === title && visible(header)) {
            result.header ??= ms;
            if (editable(header)) result.edit ??= ms;
            const input = document.querySelector("[data-comment-input]");
            if (visible(input) && editable(input)) result.comments ??= ms;
          }
        }
        if (result.edit === undefined || result.comments === undefined) requestAnimationFrame(frame);
      }
      frame();
    });
    const initialBytes = bytes;
    if (dwell) {
      await link.hover();
      await page.waitForTimeout(dwell);
    }
    await link.click();
    await page.waitForFunction(() => window.sample.edit !== undefined && window.sample.comments !== undefined);
    await page.waitForTimeout(delay + 300);
    const result = await page.evaluate(() => window.sample);
    if (pageError) throw pageError;
    if (!bytes) throw Error("No SSE data recorded. Check the Chromium network instrumentation.");
    return { ...result, sseBytes: bytes, afterListBytes: bytes - initialBytes };
  } catch (error) {
    throw new Error(`Navigation sample failed (${mode}): ${(pageError ?? error).message}`, { cause: pageError ?? error });
  } finally {
    await page.close();
  }
}

const modes = ["off", "reuse", "warm", "both"];
const samples = Object.fromEntries(modes.map(m => [m, []]));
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
    console.log({ rounds, delay, dwell, early });
    for (let r = 0; r < rounds; r++) {
      for (let i = 0; i < modes.length; i++) {
        const mode = modes[(i + r) % modes.length];
        const result = await sample(browser, server.url, mode);
        samples[mode].push(result);
        console.log(mode, result);
      }
    }
    console.table(modes.map(mode => {
      const row = { mode };
      for (const key of Object.keys(samples[mode][0])) {
        const sorted = samples[mode].map(s => s[key]).sort((a,b) => a - b);
        for (const p of [50, 95]) row[key + "P" + p] = sorted[Math.ceil(rounds * p / 100) - 1];
      }
      return row;
    }));
  } finally { await server.close(); }
} finally { await browser.close(); }
