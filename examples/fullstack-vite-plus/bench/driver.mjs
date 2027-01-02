// Serve the unrendered Vite entry at the actual route. Bypass server rendering
// entirely so no SSR query can seed the server arrangements before the client.
export function clientOnlyHandler(api, path, shell) {
  if (!shell.includes("<!--uivm-ssr-html-->") || /__UIVM_SSR__|data-open-issue/.test(shell))
    throw Error("NO_SSR needs the unrendered Pulse index.html");
  const html = shell.replace(' data-uivm-ssr="true"', "").replace(/<!--uivm-ssr(?:-head|-html)?-->/g, "");
  return req => req.method === "GET" && new URL(req.url).pathname === path
    ? new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } })
    : api.tryHandle(req);
}

// Serialized by Playwright. Keep the clock, inputs and observations in the
// page so round trips to Node never throttle the scheduled input stream.
export function installDriver(mode) {
  sessionStorage.setItem("pulse:comparison", mode);
  const targets = new Map();
  const visible = node => node?.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const enabled = node => !node.readOnly && !node.matches(":disabled") && !node.closest("[inert]");
  const route = () => location.pathname.split("/").at(-1);
  const issue = screen => screen?.querySelector(".breadcrumb .issue-key")?.textContent.trim().toLowerCase();
  const load = window.loadMetrics = { longTasks: 0, longTaskMs: 0, layoutShiftSum: 0 };
  for (const type of ["longtask", "layout-shift"]) {
    if (!PerformanceObserver.supportedEntryTypes.includes(type)) continue;
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        if (type === "longtask") { load.longTasks++; load.longTaskMs += entry.duration; }
        else if (!entry.hadRecentInput) load.layoutShiftSum += entry.value;
      }
    }).observe({ type, buffered: true });
  }
  requestAnimationFrame(function list() {
    if (visible(document.querySelector("[data-open-issue]"))) load.listVisibleMs ??= Math.round(performance.now());
    if (window.pulseConfirmed?.()) load.listConfirmedMs ??= Math.round(performance.now());
    if (!window.sample && (!load.listVisibleMs || !load.listConfirmedMs)) requestAnimationFrame(list);
  });

  let active;
  function begin(result, target, title, interrupt, start = performance.now()) {
    if (!targets.has(target)) targets.set(target, targets.size + 1);
    result.target = targets.get(target); // Stable per run, with no exported issue IDs.
    const trace = window.pulseTrace(target);
    const { confirmed: live, state, freshness, display } = window.pulseLastTrace().decision;
    const confirmed = live ?? (display ? display.membership === "confirmed" : state === "complete" && freshness === "live");
    const elapsed = () => Math.round(performance.now() - start);
    const stop = reason => {
      if (reason) { result.cancelled = reason; trace.cancel(); }
      else trace.finish();
      result.trace = window.pulseLastTrace();
      active = undefined;
    };
    active = stop;
    requestAnimationFrame(function frame() {
      if (active !== stop) return;
      result.peakCuts = Math.max(result.peakCuts, window.pulseCuts());
      const ms = elapsed();
      const header = document.querySelector("[data-detail-title]");
      const screen = header?.closest(".page");
      // While the outlet holds the previous screen, URL alone is insufficient.
      if (route() === target && issue(screen) === target && visible(header) &&
          (title === undefined || header.value.trim() === title)) {
        if (result.header === undefined) { result.header = ms; trace.mark("visible"); }
        if (enabled(header) && result.edit === undefined) { result.edit = ms; trace.mark("editable"); }
        const input = screen.querySelector("[data-comment-input]");
        if (visible(input) && enabled(input)) result.comments ??= ms;
        if (result.edit !== undefined && result.comments !== undefined) return stop();
        if (interrupt && !confirmed) return stop("preview");
      }
      requestAnimationFrame(frame);
    });
  }
  // Record the history write separately from the next rendered frame.
  for (const method of ["pushState", "replaceState"]) {
    const write = history[method];
    history[method] = function (...args) {
      const value = write.apply(this, args);
      const result = window.sample;
      if (active && result?.target === targets.get(route())) result.historyMs ??= Math.round(performance.now() - result.start);
      return value;
    };
  }
  window.armClick = (el, interrupt) => {
    const title = el.dataset.openIssue ? el.textContent.trim() : undefined;
    const result = window.sample = { peakCuts: window.pulseCuts() };
    document.addEventListener("click", event => {
      const target = event.target.closest("[data-open-issue],[data-trace-target]") ?? el;
      result.start = performance.now();
      begin(result, target.dataset.openIssue ?? target.dataset.traceTarget, title, interrupt, result.start);
    }, { capture: true, once: true });
  };

  window.pace = async ({ steps, path, paceMs }) => {
    const results = [];
    const origin = performance.now();
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const arrow = direction => document.querySelector(direction === "+" ? "[data-next-issue]" : "[data-prev-issue]");
    for (let i = 0; i < steps; i++) {
      const start = origin + i * paceMs;
      while (performance.now() < start) await wait(start - performance.now());
      const direction = path[i];
      const result = { start, direction, lagMs: Math.round(performance.now() - start), peakCuts: window.pulseCuts() };
      results.push(result);
      // Never replay a burst of overdue clicks or use the held screen's arrows.
      const button = arrow(direction);
      if (result.lagMs >= paceMs) result.dropped = "late";
      else if (!visible(button)) result.dropped = "missing";
      else if (!enabled(button) || !button.dataset.traceTarget) result.dropped = "disabled";
      else if (issue(button.closest(".page")) !== route()) result.dropped = "stale";
      else {
        active?.("superseded");
        window.sample = result;
        begin(result, button.dataset.traceTarget, undefined, false, start);
        button.click();
      }
    }
    const deadline = performance.now() + 12000;
    while (active && performance.now() < deadline) await wait(16);
    active?.("timeout");
    return results;
  };
}

// Adjacent seeded walk, bounded at the list start. A fixed seed generates
// identical inputs for every mode, independent of the timing of misses.
export function stepPath(steps, seed) {
  if (seed === undefined) return "++++++++++--".repeat(Math.ceil(steps / 12)).slice(0, steps);
  let path = "", offset = 0;
  for (let i = 0; i < steps; i++) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    const forward = !offset || seed < 0x80000000;
    offset += forward ? 1 : -1;
    path += forward ? "+" : "-";
  }
  return path;
}

export function confirmedHit({ confirmed, display, state, freshness }) {
  if (confirmed !== undefined) return confirmed;
  return display ? display.membership === "confirmed" : state === "complete" && freshness === "live";
}

export function firstFailure({ trace, edit, comments }, limit) {
  if (!limit) return;
  const { decision } = trace;
  if (decision.state !== "complete" || !confirmedHit(decision))
    return `expected a confirmed first hit at click, got ${decision.state} (${decision.source})`;
  if (![edit, comments].every(ms => Number.isFinite(ms) && ms <= limit))
    return `first editor ${edit} ms, comments ${comments} ms (limit ${limit} ms)`;
}

export function countSteps(rows) {
  let hits = 0, dropped = 0, cancelled = 0;
  for (const row of rows) {
    if (row.dropped) dropped++;
    else if (row.cancelled) cancelled++;
    else if (confirmedHit(row.trace.decision)) hits++;
  }
  return { scheduled: rows.length, hits, dropped, cancelled, hitRate: hits / rows.length };
}
