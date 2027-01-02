// node --test bench/check-driver.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { installDriver, countSteps, stepPath, firstFailure, clientOnlyHandler } from "./driver.mjs";

test("client-only document drops SSR markers and leaves the API on the real handler", async () => {
  const shell = '<!--uivm-ssr--><script src="/entry.js"></script><div id="app" data-uivm-ssr="true"><!--uivm-ssr-html--></div>';
  const api = { tryHandle: req => req };
  const handler = clientOnlyHandler(api, "/issues", shell);
  const response = handler(new Request("https://pulse.test/issues"));
  assert.equal(await response.text(), '<script src="/entry.js"></script><div id="app"></div>');
  assert.equal(response.headers.get("cache-control"), "no-store");
  for (const req of [new Request("https://pulse.test/events"), new Request("https://pulse.test/control", { method: "POST" })])
    assert.equal(handler(req), req);
  assert.throws(() => clientOnlyHandler(api, "/issues", shell + "__UIVM_SSR__"));
  assert.throws(() => clientOnlyHandler(api, "/issues", shell + "<a data-open-issue>"));
});

test("first-click gate requires a confirmed issue and both editors within budget", () => {
  const hit = { state: "complete", source: "batch", confirmed: true };
  const first = { trace: { decision: hit }, edit: 40, comments: 50 };
  assert.equal(firstFailure(first, 50), undefined);
  assert.match(firstFailure(first, 49), /comments 50/);
  assert.match(firstFailure({ ...first, edit: 51 }, 50), /editor 51/);
  assert.match(firstFailure({ ...first, comments: undefined }, 50), /comments/);
  for (const decision of [{ ...hit, confirmed: false }, { ...hit, state: "empty" }]) {
    const miss = { ...first, trace: { decision, settled: hit } };
    assert.match(firstFailure(miss, 50), /expected a confirmed/);
    assert.equal(firstFailure(miss, 0), undefined);
  }
});

// Deterministic browser clock. The URL changes immediately but the old
// editable screen is held for holdMs. Only the third destination becomes live.
function fixture(holdMs = 0) {
  let now = 0, destination = 0, clicked = -Infinity, trace;
  const times = [];
  const frames = [];
  const location = { pathname: "/key0" };
  const held = () => now - clicked < holdMs;
  const screen = {
    querySelector: selector => selector === "[data-comment-input]" ? title :
      { textContent: "key" + (destination - Number(held())) },
  };
  const title = {
    closest: selector => selector === ".page" ? screen : null,
    checkVisibility: () => true,
    matches: () => false,
    get readOnly() { return !held() && destination < 3; },
  };
  const button = {
    ...title, readOnly: false,
    get dataset() { return { traceTarget: "key" + (destination + 1) }; },
    click() {
      times.push(now);
      clicked = now;
      location.pathname = "/key" + ++destination;
    },
  };
  const window = {
    pulseCuts: () => 1,
    pulseTrace() {
      trace = { decision: { state: "complete", freshness: "live" } };
      return { mark() {}, finish() {}, cancel() {} };
    },
    pulseLastTrace: () => trace,
  };
  runInNewContext("(" + installDriver + ")('both')", {
    window, location, history: {}, sessionStorage: { setItem() {} },
    performance: { now: () => now }, PerformanceObserver: { supportedEntryTypes: [] },
    document: { querySelector: selector => selector === "[data-detail-title]" ? title : button },
    requestAnimationFrame(fn) { frames.push(fn); },
    setTimeout(fn, ms) {
      const end = now + ms;
      while (now + 10 <= end) {
        now += 10;
        for (const frame of frames.splice(0)) frame();
      }
      now = end;
      fn();
    },
  });
  return { times, pace: steps => window.pace({ steps, path: stepPath(steps), paceMs: 200 }) };
}

test("unready editors cannot throttle inputs or inflate the hit rate", async () => {
  const { times, pace } = fixture();
  const rows = await pace(3);
  assert.deepEqual(times, [0, 200, 400]);
  assert.deepEqual(countSteps(rows), { hits: 1, scheduled: 3, cancelled: 2, dropped: 0, hitRate: 1/3 });
  assert.equal(rows[2].edit, 10);
  assert.equal(rows[2].comments, 10);
  assert.ok(!JSON.stringify(rows).includes("key"));
});

test("a complete live projection without membership proof is never a confirmed hit", () => {
  const row = confirmed => ({ trace: { decision: { state: "complete", freshness: "live", confirmed } } });
  assert.deepEqual(countSteps([row(false), row(true)]), {
    hits: 1, scheduled: 2, cancelled: 0, dropped: 0, hitRate: .5,
  });
});

test("stale controls are never clicked or counted as ready for the new route", async () => {
  const { times, pace } = fixture(260);
  const rows = await pace(5);
  assert.deepEqual(times, [0, 400, 800]);
  assert.equal(rows[1].dropped, "stale");
  assert.equal(rows[0].edit, undefined);
  assert.ok(rows[4].comments >= 260 && rows[4].comments < 276);
  assert.deepEqual(countSteps(rows), { hits: 1, scheduled: 5, cancelled: 2, dropped: 2, hitRate: .2 });
});

test("paired paths include reversals and seeded paths respect the list start", () => {
  assert.equal(stepPath(14), "++++++++++--++");
  const path = stepPath(100, 3);
  assert.equal(path.length, 100);
  assert.equal(path, stepPath(100, 3));
  assert.notEqual(path, stepPath(100, 4));
  let position = 0;
  for (const direction of path) {
    position += direction === "+" ? 1 : -1;
    assert.ok(position >= 0);
  }
});

test("the final editor has a bounded timeout", async () => {
  const rows = await fixture().pace(1);
  assert.equal(rows[0].cancelled, "timeout");
  assert.equal(countSteps(rows).hits, 0);
});
