import { beforeEach, describe, expect, it, vi } from "vitest";
import { flush, h, mount } from "../src/index.js";
import {
  createManagedSkeleton,
  mountRouterOutlet,
  routerLink,
  routerOutlet,
  type LazySurfaceLike,
  type RouterLayerLike,
  type RouterLike,
  type RouterMatchLike,
  type RouteTransitionPolicyLike,
  type TransitionClock,
} from "../src/router.js";
import {
  createTraceRecorder,
  mountDevtools,
  type DevtoolsClientEvent,
  type DevtoolsClientLike,
  type DevtoolsInspectSnapshot,
} from "../src/devtools.js";
import type { SurfaceLike } from "../src/types.js";

// ---------------------------------------------------------------------------
// Deterministic Fake Monotonic Clock
// ---------------------------------------------------------------------------

interface ScheduledTimer {
  readonly id: number;
  readonly fireAt: number;
  readonly fn: () => void;
}

function createFakeClock(startMs = 0): TransitionClock & {
  advanceTo(targetMs: number): void;
  advanceBy(deltaMs: number): void;
  pendingCount(): number;
} {
  let currentMs = startMs;
  let nextId = 1;
  const timers = new Map<number, ScheduledTimer>();

  const advanceTo = (targetMs: number) => {
    if (targetMs < currentMs) {
      throw new Error(`FakeClock cannot move backwards (${targetMs} < ${currentMs})`);
    }
    while (true) {
      let earliest: ScheduledTimer | undefined;
      for (const t of timers.values()) {
        if (t.fireAt <= targetMs) {
          if (!earliest || t.fireAt < earliest.fireAt || (t.fireAt === earliest.fireAt && t.id < earliest.id)) {
            earliest = t;
          }
        }
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      currentMs = earliest.fireAt;
      earliest.fn();
    }
    currentMs = targetMs;
  };

  return {
    now: () => currentMs,
    setTimeout(fn, ms) {
      const id = nextId++;
      const delay = Number.isFinite(ms) && ms > 0 ? ms : 0;
      timers.set(id, { id, fireAt: currentMs + delay, fn });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id as number);
    },
    advanceTo,
    advanceBy: (deltaMs) => advanceTo(currentMs + deltaMs),
    pendingCount: () => timers.size,
  };
}

// ---------------------------------------------------------------------------
// Controlled Mock View / Surface / Router Harness (Zero Planner Dependency!)
// ---------------------------------------------------------------------------

interface MockViewController {
  readonly name: string;
  readonly view: { readonly name: string };
  readonly loading: {
    get(): boolean;
    subscribe(fn: () => void): () => void;
  };
  setLoading(next: boolean): void;
}

function createMockView(name: string, initialLoading: boolean): MockViewController {
  let loading = initialLoading;
  const listeners = new Set<() => void>();
  return {
    name,
    view: { name },
    loading: {
      get: () => loading,
      subscribe(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    },
    setLoading(next: boolean) {
      if (loading === next) return;
      loading = next;
      for (const l of [...listeners]) l();
    },
  };
}

interface MockSurfaceStats {
  resolveCount: number;
  disposeCount: number;
}

function createMockSurface(
  label: string,
  viewsFactory: () => Record<string, MockViewController>,
  renderBody?: (views: Record<string, MockViewController>) => Node,
): { surface: SurfaceLike<any, any>; stats: MockSurfaceStats } {
  const stats: MockSurfaceStats = { resolveCount: 0, disposeCount: 0 };
  const surface: SurfaceLike<any, any> = {
    resolve() {
      stats.resolveCount++;
      const views = viewsFactory();
      let disposed = false;
      return {
        req: { views },
        dispose() {
          if (disposed) return;
          disposed = true;
          stats.disposeCount++;
        },
      };
    },
    render(req: { views: Record<string, MockViewController> }) {
      if (renderBody) return renderBody(req.views);
      const anyLoading = Object.values(req.views).some((v) => v.loading.get());
      return h.div([h.Class(`page-${label}`), h.Attr("data-route", label)], [
        h.h1([], [label]),
        anyLoading ? h.span([h.Class("data-skeleton")], [`${label}-skeleton`]) : h.span([h.Class("data-ready")], [`${label}-ready`]),
      ]);
    },
  };
  return { surface, stats };
}

interface PriorityScopeTracker {
  readonly acquired: Array<{ id: number; priority: string; at: number }>;
  readonly released: Array<{ id: number; at: number }>;
  activeCount(): number;
  readonly client: {
    enterPriorityScope(priority: string): { release(): void };
  };
}

function createPriorityTracker(clock: TransitionClock): PriorityScopeTracker {
  let seq = 0;
  let active = 0;
  const acquired: Array<{ id: number; priority: string; at: number }> = [];
  const released: Array<{ id: number; at: number }> = [];
  return {
    acquired,
    released,
    activeCount: () => active,
    client: {
      enterPriorityScope(priority: string) {
        const id = ++seq;
        active++;
        acquired.push({ id, priority, at: clock.now() });
        let done = false;
        return {
          release() {
            if (done) return;
            done = true;
            active--;
            released.push({ id, at: clock.now() });
          },
        };
      },
    },
  };
}

interface MockRouteEntry {
  readonly id: string;
  readonly pathname: string;
  readonly surface: SurfaceLike<any, any> | LazySurfaceLike<any, any>;
  readonly transition?: RouteTransitionPolicyLike;
  readonly parent?: {
    readonly id: string;
    readonly surface: SurfaceLike<any, any>;
    readonly transition?: RouteTransitionPolicyLike;
  };
}

function createMockRouter(
  routes: Record<string, MockRouteEntry>,
  initialId: string,
  client: unknown = {},
): RouterLike & {
  navigate(id: string, transitionOverride?: RouteTransitionPolicyLike): void;
} {
  const buildMatch = (id: string, transitionOverride?: RouteTransitionPolicyLike): RouterMatchLike => {
    const entry = routes[id]!;
    const chain: RouterLayerLike[] = [];
    if (entry.parent) {
      chain.push({
        id: entry.parent.id,
        instanceKey: `parent:${entry.parent.id}`,
        route: {
          surface: entry.parent.surface,
          ...(entry.parent.transition ? { transition: entry.parent.transition } : {}),
        },
        params: {},
        query: {},
      });
    }
    chain.push({
      id: entry.id,
      instanceKey: `route:${entry.id}`,
      route: {
        surface: entry.surface,
        ...(entry.transition ? { transition: entry.transition } : {}),
      },
      params: {},
      query: {},
    });
    return {
      id: entry.id,
      url: entry.pathname,
      pathname: entry.pathname,
      chain,
      ...(transitionOverride ? { transitionOverride } : {}),
    };
  };

  let cur = buildMatch(initialId);
  const subs = new Set<(m: RouterMatchLike) => void>();
  const beforeSubs = new Set<(m: RouterMatchLike) => void>();

  const navigate = (id: string, transitionOverride?: RouteTransitionPolicyLike) => {
    const next = buildMatch(id, transitionOverride);
    for (const l of [...beforeSubs]) l(next);
    cur = next;
    for (const l of [...subs]) l(cur);
  };

  return {
    client,
    cache: { parkMs: 0, maxParked: 4, restoreScroll: false },
    current: () => cur,
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    onBeforeCommit(fn) {
      beforeSubs.add(fn);
      return () => beforeSubs.delete(fn);
    },
    href(id: string) {
      return routes[id]?.pathname ?? "/";
    },
    navigateUrl(url: string) {
      const found = Object.values(routes).find((r) => r.pathname === url);
      if (found) navigate(found.id);
    },
    isActive(id: string) {
      return cur.chain.some((l) => l.id === id);
    },
    prefetchUrl: () => () => {},
    savedScrollY: () => undefined,
    navigate,
  };
}

let root: HTMLDivElement;
beforeEach(() => {
  document.body.innerHTML = "";
  root = document.createElement("div");
  document.body.appendChild(root);
});

// ---------------------------------------------------------------------------
// 1. Fake-Clock routerOutlet Progressive Transition Tests
// ---------------------------------------------------------------------------

describe("routerOutlet progressive transitions (RFC #4 Follow-up 1 §§2–6)", () => {
  it("warm hit at 0 ms commits in the same turn with 0 indicator, 0 skeleton, and 0 timers", () => {
    const clock = createFakeClock(0);
    const tracker = createPriorityTracker(clock);
    const pageA = createMockSurface("A", () => ({ a: createMockView("a", false) }));
    const pageB = createMockSurface("B", () => ({ b: createMockView("b", false) }));
    const router = createMockRouter(
      {
        a: { id: "a", pathname: "/a", surface: pageA.surface },
        b: { id: "b", pathname: "/b", surface: pageB.surface },
      },
      "a",
      tracker.client,
    );

    let indicatorRenders = 0;
    let outlet!: ReturnType<typeof routerOutlet>;
    const hnd = mount(root, () => {
      outlet = routerOutlet(router, {
        transition: {
          holdMs: 150,
          indicatorDelayMs: 50,
          minimumIndicatorMs: 100,
          clock,
          indicator: () => {
            indicatorRenders++;
            return h.div([h.Class("progress-bar")], ["loading..."]);
          },
          fallback: () => h.div([h.Class("code-skeleton")], ["code-skeleton"]),
        },
      });
      return outlet.el;
    });

    expect(outlet.el.querySelector('[data-route="A"]')).toBeTruthy();

    router.navigate("b");
    expect(outlet.el.querySelector('[data-route="B"]')).toBeTruthy();
    expect(outlet.el.querySelector(".progress-bar")).toBeNull();
    expect(outlet.el.querySelector(".code-skeleton")).toBeNull();
    expect(outlet.transition().phase).toBe("committed");
    expect(outlet.transition().indicatorVisible).toBe(false);
    expect(indicatorRenders).toBe(0);
    expect(clock.pendingCount()).toBe(0);
    expect(tracker.acquired.length).toBe(0);
    expect(outlet.el.getAttribute("aria-busy")).toBeNull();

    const hist = outlet.getTransitionHistory();
    expect(hist[hist.length - 1]!.warmHit).toBe(true);
    expect(hist[hist.length - 1]!.timeToUsableMs).toBe(0);

    hnd.unmount();
  });

  it("ready at 35 ms swaps at 35 ms with indicator never becoming visible", () => {
    const clock = createFakeClock(0);
    const tracker = createPriorityTracker(clock);
    const viewB = createMockView("b", true);
    const pageA = createMockSurface("A", () => ({ a: createMockView("a", false) }));
    const pageB = createMockSurface("B", () => ({ b: viewB }));
    const router = createMockRouter(
      {
        a: { id: "a", pathname: "/a", surface: pageA.surface },
        b: { id: "b", pathname: "/b", surface: pageB.surface },
      },
      "a",
      tracker.client,
    );

    let indicatorRenders = 0;
    let outlet!: ReturnType<typeof routerOutlet>;
    const hnd = mount(root, () => {
      outlet = routerOutlet(router, {
        transition: {
          holdMs: 150,
          indicatorDelayMs: 50,
          minimumIndicatorMs: 100,
          clock,
          indicator: () => {
            indicatorRenders++;
            return h.div([h.Class("progress-bar")], ["bar"]);
          },
        },
      });
      return outlet.el;
    });

    router.navigate("b");
    expect(outlet.el.querySelector('[data-route="A"]')).toBeTruthy();
    expect(outlet.transition().phase).toBe("holding");
    expect(outlet.transition().indicatorVisible).toBe(false);
    expect(tracker.activeCount()).toBe(1);
    expect(outlet.el.getAttribute("aria-busy")).toBe("true");

    clock.advanceTo(35);
    expect(outlet.transition().holdRemainingMs).toBe(115);
    viewB.setLoading(false);

    expect(outlet.el.querySelector('[data-route="B"]')).toBeTruthy();
    expect(outlet.transition().phase).toBe("committed");
    expect(outlet.transition().indicatorVisible).toBe(false);
    expect(indicatorRenders).toBe(0);
    expect(tracker.activeCount()).toBe(0);
    expect(tracker.released[0]!.at).toBe(35);
    expect(outlet.el.getAttribute("aria-busy")).toBeNull();
    expect(clock.pendingCount()).toBe(0);

    hnd.unmount();
  });

  it("ready at 90 ms shows indicator at 50 ms, swaps & releases priority at 90 ms, and hides decorative indicator at 150 ms", () => {
    const clock = createFakeClock(0);
    const tracker = createPriorityTracker(clock);
    const viewB = createMockView("b", true);
    const pageA = createMockSurface("A", () => ({ a: createMockView("a", false) }));
    const pageB = createMockSurface("B", () => ({ b: viewB }));
    const router = createMockRouter(
      {
        a: { id: "a", pathname: "/a", surface: pageA.surface },
        b: { id: "b", pathname: "/b", surface: pageB.surface },
      },
      "a",
      tracker.client,
    );

    let outlet!: ReturnType<typeof routerOutlet>;
    const hnd = mount(root, () => {
      outlet = routerOutlet(router, {
        transition: {
          holdMs: 150,
          indicatorDelayMs: 50,
          minimumIndicatorMs: 100,
          clock,
          indicator: () => h.div([h.Class("progress-bar")], ["bar"]),
        },
      });
      return outlet.el;
    });

    router.navigate("b");

    // 49 ms: still holding A, indicator NOT yet visible
    clock.advanceTo(49);
    expect(outlet.el.querySelector('[data-route="A"]')).toBeTruthy();
    expect(outlet.transition().phase).toBe("holding");
    expect(outlet.transition().indicatorVisible).toBe(false);
    expect(outlet.transition().holdRemainingMs).toBe(101);
    expect(outlet.el.querySelector(".progress-bar")).toBeNull();

    // 50 ms: indicator appears while still holding A
    clock.advanceTo(50);
    expect(outlet.el.querySelector('[data-route="A"]')).toBeTruthy();
    expect(outlet.transition().phase).toBe("holding");
    expect(outlet.transition().indicatorVisible).toBe(true);
    expect(outlet.el.querySelector(".progress-bar")).toBeTruthy();

    // 90 ms: data ready -> swaps immediately, releases priority lease immediately, indicator stays decoratively!
    clock.advanceTo(90);
    viewB.setLoading(false);
    expect(outlet.el.querySelector('[data-route="B"]')).toBeTruthy();
    expect(outlet.transition().phase).toBe("committed");
    expect(outlet.transition().committedAt).toBe(90);
    expect(outlet.el.getAttribute("aria-busy")).toBeNull();
    expect(tracker.activeCount()).toBe(0);
    expect(tracker.released[0]!.at).toBe(90);
    expect(outlet.transition().indicatorVisible).toBe(true);
    expect(outlet.el.querySelector(".progress-bar")).toBeTruthy();

    // 149 ms: decorative indicator still visible
    clock.advanceTo(149);
    expect(outlet.transition().indicatorVisible).toBe(true);

    // 150 ms: decorative indicator finishes cleanly
    clock.advanceTo(150);
    expect(outlet.transition().indicatorVisible).toBe(false);
    expect(outlet.el.querySelector(".progress-bar")).toBeNull();
    expect(clock.pendingCount()).toBe(0);

    hnd.unmount();
  });

  it("exact 150 ms tie prefers readiness over fallback (in both callback orders) and reveals fallback at 150/151 ms when still pending", () => {
    // Subcase 1: Deadline timer fires BEFORE data-ready timer scheduled at exact 150 ms -> readiness wins!
    {
      const clock = createFakeClock(0);
      const viewB = createMockView("b", true);
      const pageA = createMockSurface("A", () => ({ a: createMockView("a", false) }));
      const pageB = createMockSurface("B", () => ({ b: viewB }));
      const router = createMockRouter(
        {
          a: { id: "a", pathname: "/a", surface: pageA.surface },
          b: { id: "b", pathname: "/b", surface: pageB.surface },
        },
        "a",
      );

      let outlet!: ReturnType<typeof routerOutlet>;
      const hnd = mount(root, () => {
        outlet = routerOutlet(router, {
          transition: { holdMs: 150, indicatorDelayMs: 50, clock },
        });
        return outlet.el;
      });

      router.navigate("b");
      // Schedule readiness callback AFTER navigate so its timer id > deadline timer id at exact 150ms!
      clock.setTimeout(() => viewB.setLoading(false), 150);

      clock.advanceTo(149);
      expect(outlet.transition().phase).toBe("holding");
      expect(outlet.transition().holdRemainingMs).toBe(1);
      expect(outlet.el.querySelector('[data-route="A"]')).toBeTruthy();

      clock.advanceTo(150);
      expect(outlet.transition().phase).toBe("committed");
      expect(outlet.el.querySelector('[data-route="B"]')).toBeTruthy();
      const entry = outlet.getTransitionHistory().at(-1)!;
      expect(entry.fallbackRevealed).toBe(false);
      expect(entry.timeToUsableMs).toBe(150);
      expect(clock.pendingCount()).toBe(0);
      hnd.unmount();
    }

    // Subcase 2: Still pending at 150 & 151 ms -> reveals fallback shell with aria-busy & active priority lease until 240 ms!
    {
      const clock = createFakeClock(0);
      const tracker = createPriorityTracker(clock);
      const viewB = createMockView("b", true);
      const pageA = createMockSurface("A", () => ({ a: createMockView("a", false) }));
      const pageB = createMockSurface("B", () => ({ b: viewB }));
      const router = createMockRouter(
        {
          a: { id: "a", pathname: "/a", surface: pageA.surface },
          b: { id: "b", pathname: "/b", surface: pageB.surface },
        },
        "a",
        tracker.client,
      );

      let outlet!: ReturnType<typeof routerOutlet>;
      const hnd = mount(root, () => {
        outlet = routerOutlet(router, {
          transition: { holdMs: 150, indicatorDelayMs: 50, clock },
        });
        return outlet.el;
      });

      router.navigate("b");
      clock.advanceTo(149);
      expect(outlet.transition().phase).toBe("holding");
      expect(outlet.el.querySelector('[data-route="A"]')).toBeTruthy();

      clock.advanceTo(151);
      expect(outlet.transition().phase).toBe("fallback");
      expect(outlet.el.querySelector('[data-route="B"]')).toBeTruthy();
      expect(outlet.el.getAttribute("aria-busy")).toBe("true");
      expect(tracker.activeCount()).toBe(1); // foreground priority stays active during fallback!
      expect(outlet.transition().indicatorVisible).toBe(true);

      clock.advanceTo(240);
      viewB.setLoading(false);
      expect(outlet.transition().phase).toBe("committed");
      expect(outlet.el.getAttribute("aria-busy")).toBeNull();
      expect(tracker.activeCount()).toBe(0);
      expect(tracker.released[0]!.at).toBe(240);
      expect(outlet.transition().indicatorVisible).toBe(false);
      expect(pageB.stats.resolveCount).toBe(1); // never resubscribed!
      expect(clock.pendingCount()).toBe(0);
      hnd.unmount();
    }
  });

  it("cold lazy code + data share ONE 150 ms budget with zero second hold (both code@110 and code@220)", async () => {
    // Case A: code resolves at 110 ms, data at 240 ms -> 40 ms remaining hold, shell at 150 ms, ready at 240 ms
    {
      const clock = createFakeClock(0);
      const viewB = createMockView("b", true);
      const pageA = createMockSurface("A", () => ({ a: createMockView("a", false) }));
      const pageB = createMockSurface("B", () => ({ b: viewB }));
      let resolveLazy!: (s: SurfaceLike<any, any>) => void;
      const lazyB: LazySurfaceLike = () => new Promise((r) => (resolveLazy = r));

      const router = createMockRouter(
        {
          a: { id: "a", pathname: "/a", surface: pageA.surface },
          b: { id: "b", pathname: "/b", surface: lazyB },
        },
        "a",
      );

      let outlet!: ReturnType<typeof routerOutlet>;
      const hnd = mount(root, () => {
        outlet = routerOutlet(router, {
          transition: {
            holdMs: 150,
            indicatorDelayMs: 50,
            clock,
            fallback: () => h.div([h.Class("eager-code-fallback")], ["code-loading"]),
          },
        });
        return outlet.el;
      });

      router.navigate("b");
      clock.advanceTo(110);
      expect(outlet.el.querySelector('[data-route="A"]')).toBeTruthy();

      resolveLazy(pageB.surface);
      for (let i = 0; i < 6; i++) await Promise.resolve();

      // Still holding A with 40 ms remaining (single shared 150 ms budget, NO reset to 110 + 150!)
      expect(outlet.el.querySelector('[data-route="A"]')).toBeTruthy();
      expect(outlet.transition().phase).toBe("holding");
      expect(outlet.transition().holdRemainingMs).toBe(40);

      clock.advanceTo(149);
      expect(outlet.el.querySelector('[data-route="A"]')).toBeTruthy();

      clock.advanceTo(150);
      expect(outlet.transition().phase).toBe("fallback");
      expect(outlet.el.querySelector('[data-route="B"]')).toBeTruthy();
      expect(outlet.el.querySelector(".eager-code-fallback")).toBeNull();

      clock.advanceTo(240);
      viewB.setLoading(false);
      expect(outlet.transition().phase).toBe("committed");
      expect(pageB.stats.resolveCount).toBe(1);
      hnd.unmount();
    }

    // Case B: code resolves at 220 ms (after 150 ms eager fallback), data at 300 ms -> NO second hold!
    {
      const clock = createFakeClock(0);
      const viewC = createMockView("c", true);
      const pageA = createMockSurface("A", () => ({ a: createMockView("a", false) }));
      const pageC = createMockSurface("C", () => ({ c: viewC }));
      let resolveLazy!: (s: SurfaceLike<any, any>) => void;
      const lazyC: LazySurfaceLike = () => new Promise((r) => (resolveLazy = r));

      const router = createMockRouter(
        {
          a: { id: "a", pathname: "/a", surface: pageA.surface },
          c: { id: "c", pathname: "/c", surface: lazyC },
        },
        "a",
      );

      let outlet!: ReturnType<typeof routerOutlet>;
      const hnd = mount(root, () => {
        outlet = routerOutlet(router, {
          transition: {
            holdMs: 150,
            clock,
            fallback: () => h.div([h.Class("eager-code-fallback")], ["code-loading"]),
          },
        });
        return outlet.el;
      });

      router.navigate("c");
      clock.advanceTo(150);
      expect(outlet.transition().phase).toBe("fallback");
      expect(outlet.el.querySelector(".eager-code-fallback")).toBeTruthy();

      clock.advanceTo(220);
      resolveLazy(pageC.surface);
      for (let i = 0; i < 6; i++) await Promise.resolve();

      // Immediately replaces eager fallback with destination shell (NO second hold!)
      expect(outlet.el.querySelector(".eager-code-fallback")).toBeNull();
      expect(outlet.el.querySelector('[data-route="C"]')).toBeTruthy();
      expect(outlet.transition().phase).toBe("fallback");

      clock.advanceTo(300);
      viewC.setLoading(false);
      expect(outlet.transition().phase).toBe("committed");
      expect(clock.pendingCount()).toBe(0);
      hnd.unmount();
    }
  });

  it("waitFor selects required blockers without waiting on deferred views, supports waitFor: [] & explicit holdMs: 0 override, and skips hold on first visit/SSR", () => {
    const clock = createFakeClock(0);
    const tracker = createPriorityTracker(clock);
    const viewA = createMockView("issueHeader", true);
    const viewB = createMockView("issueComments", true);
    const viewC = createMockView("settingsData", true);

    const pageHome = createMockSurface("Home", () => ({ h: createMockView("home", false) }));
    const pageDetail = createMockSurface("Detail", () => ({ issueHeader: viewA, issueComments: viewB }));
    const pageInstant = createMockSurface("Instant", () => ({ settingsData: viewC }));

    const router = createMockRouter(
      {
        home: { id: "home", pathname: "/", surface: pageHome.surface },
        detail: {
          id: "detail",
          pathname: "/detail",
          surface: pageDetail.surface,
          transition: { waitFor: [viewA] },
        },
        instant: {
          id: "instant",
          pathname: "/instant",
          surface: pageInstant.surface,
          transition: { waitFor: [] },
        },
      },
      "home",
      tracker.client,
    );

    let outlet!: ReturnType<typeof routerOutlet>;
    const hnd = mount(root, () => {
      outlet = routerOutlet(router, {
        transition: { holdMs: 150, indicatorDelayMs: 50, clock },
      });
      return outlet.el;
    });

    router.navigate("detail");
    expect(outlet.transition().pendingRequired).toEqual(["issueHeader"]);
    expect(outlet.transition().pendingDeferred).toEqual(["issueComments"]);

    clock.advanceTo(60);
    expect(outlet.transition().indicatorVisible).toBe(true);
    // Required viewA settles while deferred viewB is still loading!
    viewA.setLoading(false);

    expect(outlet.el.querySelector('[data-route="Detail"]')).toBeTruthy();
    expect(outlet.transition().phase).toBe("committed");
    expect(outlet.transition().indicatorVisible).toBe(false); // deferred viewB does NOT prolong indicator!
    expect(outlet.transition().pendingRequired).toEqual([]);
    expect(outlet.transition().pendingDeferred).toEqual(["issueComments"]);
    expect(tracker.activeCount()).toBe(0); // priority released on required readiness!

    // Deferred viewB resolves later passively without reopening transition
    clock.advanceTo(500);
    viewB.setLoading(false);
    expect(outlet.transition().phase).toBe("committed");
    expect(outlet.transition().pendingDeferred).toEqual([]);

    // waitFor: [] commits immediately at 0 ms even when settingsData is still loading!
    router.navigate("instant");
    expect(outlet.el.querySelector('[data-route="Instant"]')).toBeTruthy();
    expect(outlet.transition().phase).toBe("committed");
    expect(clock.pendingCount()).toBe(0);

    hnd.unmount();

    // First visit with no prior screen skips hold immediately
    const clock2 = createFakeClock(0);
    const coldFirst = createMockView("coldFirst", true);
    const firstSurf = createMockSurface("First", () => ({ coldFirst }));
    const r2 = createMockRouter({ first: { id: "first", pathname: "/", surface: firstSurf.surface } }, "first");
    let outlet2!: ReturnType<typeof routerOutlet>;
    const hnd2 = mount(root, () => {
      outlet2 = routerOutlet(r2, { transition: { holdMs: 150, clock: clock2 } });
      return outlet2.el;
    });
    expect(outlet2.el.querySelector('[data-route="First"]')).toBeTruthy();
    expect(outlet2.transition().phase).toBe("fallback");
    expect(clock2.pendingCount()).toBe(0);
    hnd2.unmount();
  });

  it("A -> B -> C supersession cancels B's timers & staged owners once, retains A while C holds, with 0 stale commits and 0 leaked timers", () => {
    const clock = createFakeClock(0);
    const tracker = createPriorityTracker(clock);
    const viewB = createMockView("b", true);
    const viewC = createMockView("c", true);
    const pageA = createMockSurface("A", () => ({ a: createMockView("a", false) }));
    const pageB = createMockSurface("B", () => ({ b: viewB }));
    const pageC = createMockSurface("C", () => ({ c: viewC }));

    const router = createMockRouter(
      {
        a: { id: "a", pathname: "/a", surface: pageA.surface },
        b: { id: "b", pathname: "/b", surface: pageB.surface },
        c: { id: "c", pathname: "/c", surface: pageC.surface },
      },
      "a",
      tracker.client,
    );

    let outlet!: ReturnType<typeof routerOutlet>;
    const hnd = mount(root, () => {
      outlet = routerOutlet(router, {
        transition: { holdMs: 150, indicatorDelayMs: 50, clock },
      });
      return outlet.el;
    });

    // A -> B (holds A)
    router.navigate("b");
    expect(outlet.el.querySelector('[data-route="A"]')).toBeTruthy();
    expect(pageB.stats.resolveCount).toBe(1);
    expect(pageB.stats.disposeCount).toBe(0);

    // At 40 ms: supersede B with C!
    clock.advanceTo(40);
    router.navigate("c");

    // B's staged surface was disposed ONCE; A is STILL displayed while C holds!
    expect(pageB.stats.disposeCount).toBe(1);
    expect(outlet.el.querySelector('[data-route="A"]')).toBeTruthy();
    expect(outlet.transition().from).toBe("a");
    expect(outlet.transition().to).toBe("c");
    expect(outlet.transition().phase).toBe("holding");
    expect(tracker.activeCount()).toBe(1); // B's lease released, C's lease active

    // Late resolution of B must be completely ignored!
    clock.advanceTo(60);
    viewB.setLoading(false);
    expect(outlet.el.querySelector('[data-route="A"]')).toBeTruthy();
    expect(outlet.el.querySelector('[data-route="B"]')).toBeNull();
    expect(pageB.stats.disposeCount).toBe(1);

    // C settles at 100 ms -> commits C cleanly with 0 leaked timers!
    clock.advanceTo(100);
    viewC.setLoading(false);
    expect(outlet.el.querySelector('[data-route="C"]')).toBeTruthy();
    expect(outlet.transition().phase).toBe("committed");
    expect(tracker.activeCount()).toBe(0);
    expect(clock.pendingCount()).toBe(0);

    const hist = outlet.getTransitionHistory();
    const bHist = hist.find((e) => e.to === "b");
    expect(bHist?.outcome).toBe("superseded");
    expect(bHist?.supersessionReason).toBe("superseded");

    hnd.unmount();
  });

  it("toggles aria-busy, keeps aria-current='page' on displayed routerLink & sets data-uivm-pending='true' on requested link, and warns on conflicting legacy aliases", () => {
    const clock = createFakeClock(0);
    const viewB = createMockView("b", true);
    const pageA = createMockSurface("A", () => ({ a: createMockView("a", false) }));
    const pageB = createMockSurface("B", () => ({ b: viewB }));
    const router = createMockRouter(
      {
        a: { id: "a", pathname: "/a", surface: pageA.surface },
        b: { id: "b", pathname: "/b", surface: pageB.surface },
      },
      "a",
    );

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let outletEl!: HTMLDivElement;
      let linkA!: HTMLAnchorElement;
      let linkB!: HTMLAnchorElement;

      const hnd = mount(root, () => {
        outletEl = h.div([h.Class("outlet")]) as HTMLDivElement;
        mountRouterOutlet(outletEl, router, {
          transitionHoldMs: 50, // legacy alias conflicts with transition.holdMs: 150!
          transition: { holdMs: 150, clock },
        });
        linkA = h.a([...routerLink(router, "a")], ["Go A"]) as HTMLAnchorElement;
        linkB = h.a([...routerLink(router, "b")], ["Go B"]) as HTMLAnchorElement;
        return h.div([], [linkA, linkB, outletEl]);
      });

      // Dev conflict warning emitted and transition.holdMs (150) wins over legacy transitionHoldMs (50)
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]![0]).toContain("Conflicting routerOutlet hold options");

      // Initially on A
      expect(linkA.getAttribute("aria-current")).toBe("page");
      expect(linkA.getAttribute("data-uivm-pending")).toBeNull();
      expect(linkB.getAttribute("aria-current")).toBeNull();
      expect(outletEl.getAttribute("aria-busy")).toBeNull();

      // Navigate A -> B (holds A up to 150ms, NOT 50ms)
      router.navigate("b");
      clock.advanceTo(80);
      expect(outletEl.getAttribute("aria-busy")).toBe("true");
      expect(outletEl.querySelector('[data-route="A"]')).toBeTruthy();
      expect(linkA.getAttribute("aria-current")).toBe("page");
      expect(linkB.getAttribute("aria-current")).toBeNull();
      expect(linkB.getAttribute("data-uivm-pending")).toBe("true");

      // Commit B at 100 ms
      clock.advanceTo(100);
      viewB.setLoading(false);
      expect(outletEl.getAttribute("aria-busy")).toBeNull();
      expect(outletEl.querySelector('[data-route="B"]')).toBeTruthy();
      expect(linkA.getAttribute("aria-current")).toBeNull();
      expect(linkB.getAttribute("aria-current")).toBe("page");
      expect(linkB.getAttribute("data-uivm-pending")).toBeNull();

      hnd.unmount();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("createManagedSkeleton starts timing only on show(), avoids stacking, and bypasses immediately on error/redirect", () => {
    const clock = createFakeClock(0);
    const skel = createManagedSkeleton(100, clock);

    // Completing before show() never shows or delays
    let hiddenCalls = 0;
    expect(skel.complete(() => hiddenCalls++)).toBe(true);
    expect(skel.visible()).toBe(false);
    expect(hiddenCalls).toBe(1);
    expect(clock.pendingCount()).toBe(0);

    // Show at t=100, complete at t=140 -> stays visible until t=200
    clock.advanceTo(100);
    skel.show();
    expect(skel.visible()).toBe(true);
    // Repeated show() at t=130 does NOT restart timer
    clock.advanceTo(130);
    skel.show();
    expect(skel.state().displayedAt).toBe(100);

    clock.advanceTo(140);
    expect(skel.complete(() => hiddenCalls++)).toBe(false);
    expect(skel.visible()).toBe(true);
    expect(skel.state().holdingMinimum).toBe(true);
    expect(skel.state().remainingMs).toBe(60);

    clock.advanceTo(199);
    expect(skel.visible()).toBe(true);
    clock.advanceTo(200);
    expect(skel.visible()).toBe(false);
    expect(hiddenCalls).toBe(2);
    expect(clock.pendingCount()).toBe(0);

    // Error bypass cancels minimum timer immediately without calling onHide
    clock.advanceTo(300);
    skel.show();
    clock.advanceTo(320);
    expect(skel.complete(() => hiddenCalls++)).toBe(false);
    expect(clock.pendingCount()).toBe(1);
    skel.bypass("error");
    expect(skel.visible()).toBe(false);
    expect(clock.pendingCount()).toBe(0);
    clock.advanceTo(500);
    expect(hiddenCalls).toBe(2);

    skel.dispose();
  });

  it("restores focus to committed h1 (adding tabindex=-1) across eager beforeCommit, hold-expiry fallback, and immediate fallback swaps", () => {
    // Case 1: holdMs === 0 with cold data (onBeforeCommit unmounts A before swapStagedIntoDom(false) -> completeAttempt)
    {
      const clock = createFakeClock(0);
      const viewB = createMockView("b", true);
      const pageA = createMockSurface(
        "A",
        () => ({ a: createMockView("a", false) }),
        () => h.div([h.Attr("data-route", "A")], [h.button([h.Class("btn-a")], ["Click A"])]),
      );
      const pageB = createMockSurface("B", () => ({ b: viewB }));
      const router = createMockRouter(
        {
          a: { id: "a", pathname: "/a", surface: pageA.surface },
          b: { id: "b", pathname: "/b", surface: pageB.surface },
        },
        "a",
      );

      let outlet!: ReturnType<typeof routerOutlet>;
      const hnd = mount(root, () => {
        outlet = routerOutlet(router, { transition: { holdMs: 0, clock } });
        return outlet.el;
      });

      const btnA = outlet.el.querySelector(".btn-a") as HTMLButtonElement;
      btnA.focus();
      expect(document.activeElement).toBe(btnA);

      router.navigate("b");
      expect(outlet.transition().phase).toBe("fallback");

      viewB.setLoading(false);
      expect(outlet.transition().phase).toBe("committed");
      const h1 = outlet.el.querySelector("h1")!;
      expect(h1.getAttribute("tabindex")).toBe("-1");
      expect(document.activeElement).toBe(h1);
      hnd.unmount();
    }

    // Case 2: holdMs > 0 with lazy code -> expires into eager fallback -> code resolves -> data settles
    {
      const clock = createFakeClock(0);
      const viewB = createMockView("b", true);
      const pageA = createMockSurface(
        "A",
        () => ({ a: createMockView("a", false) }),
        () => h.div([h.Attr("data-route", "A")], [h.button([h.Class("btn-a")], ["Click A"])]),
      );
      const pageB = createMockSurface("B", () => ({ b: viewB }));
      let resolveLazy!: (s: SurfaceLike<any, any>) => void;
      const lazyB: LazySurfaceLike = () => new Promise((r) => (resolveLazy = r));

      const router = createMockRouter(
        {
          a: { id: "a", pathname: "/a", surface: pageA.surface },
          b: { id: "b", pathname: "/b", surface: lazyB },
        },
        "a",
      );

      let outlet!: ReturnType<typeof routerOutlet>;
      const hnd = mount(root, () => {
        outlet = routerOutlet(router, {
          transition: {
            holdMs: 100,
            clock,
            fallback: () => h.div([h.Class("lazy-fb")], ["loading"]),
          },
        });
        return outlet.el;
      });

      const btnA = outlet.el.querySelector(".btn-a") as HTMLButtonElement;
      btnA.focus();
      router.navigate("b");
      clock.advanceTo(100);
      expect(outlet.transition().phase).toBe("fallback");

      resolveLazy(pageB.surface);
      return Promise.resolve()
        .then(() => Promise.resolve())
        .then(() => Promise.resolve())
        .then(() => {
          viewB.setLoading(false);
          const h1 = outlet.el.querySelector("h1")!;
          expect(h1.getAttribute("tabindex")).toBe("-1");
          expect(document.activeElement).toBe(h1);
          hnd.unmount();
        });
    }
  });

  it("cleans up staged layers, timers, aria-busy, and priority lease when stageResolvedTail throws (sync and async lazy)", async () => {
    const clock = createFakeClock(0);
    const tracker = createPriorityTracker(clock);
    const parentSurf = createMockSurface("Parent", () => ({ p: createMockView("p", false) }), () =>
      h.div([h.Class("par")], []),
    );
    const throwingSurf: SurfaceLike<any, any> = {
      resolve() {
        throw new Error("boom-resolve");
      },
      render() {
        return h.div();
      },
    };
    let resolveLazy!: (s: SurfaceLike<any, any>) => void;
    const lazyBad: LazySurfaceLike = () => new Promise((r) => (resolveLazy = r));

    const router = createMockRouter(
      {
        a: { id: "a", pathname: "/a", surface: createMockSurface("A", () => ({})).surface },
        syncBad: {
          id: "syncBad",
          pathname: "/sync-bad",
          surface: throwingSurf,
          parent: { id: "par", surface: parentSurf.surface },
        },
        lazyBad: {
          id: "lazyBad",
          pathname: "/lazy-bad",
          surface: lazyBad,
        },
      },
      "a",
      tracker.client,
    );

    let outlet!: ReturnType<typeof routerOutlet>;
    const hnd = mount(root, () => {
      outlet = routerOutlet(router, {
        transition: { holdMs: 150, indicatorDelayMs: 50, clock },
      });
      return outlet.el;
    });

    // 1. Sync throw on 2nd layer disposes 1st staged layer & settles attempt as "error" without halting reactivity
    router.navigate("syncBad");
    expect(parentSurf.stats.resolveCount).toBe(1);
    expect(parentSurf.stats.disposeCount).toBe(1);
    expect(outlet.el.getAttribute("aria-busy")).toBeNull();
    expect(tracker.activeCount()).toBe(0);
    expect(outlet.transition().phase).toBe("idle");
    expect(outlet.getTransitionHistory().at(-1)?.outcome).toBe("error");
    expect(outlet.getTransitionHistory().at(-1)?.errorMessage).toBe("boom-resolve");

    // 2. Async lazy surface resolving to a throwing surface settles cleanly as "error" with 0 leaked timers/leases
    router.navigate("lazyBad");
    expect(tracker.activeCount()).toBe(1);
    expect(outlet.el.getAttribute("aria-busy")).toBe("true");
    resolveLazy(throwingSurf);
    for (let i = 0; i < 6; i++) await Promise.resolve();

    expect(tracker.activeCount()).toBe(0);
    expect(outlet.el.getAttribute("aria-busy")).toBeNull();
    expect(clock.pendingCount()).toBe(0);
    expect(outlet.transition().phase).toBe("idle");
    expect(outlet.isTransitioning()).toBe(false);
    expect(outlet.getTransitionHistory().at(-1)?.outcome).toBe("error");

    hnd.unmount();
  });

  it("inherits parent route waitFor in classifyLayerDeps, avoids holding blank childOutlet after fallback, and resets displayBridge on dispose", () => {
    const clock = createFakeClock(0);
    const reqView = createMockView("reqV", true);
    const defView = createMockView("defV", true);
    const coldC = createMockView("coldC", true);

    const layoutSurf: SurfaceLike<any, any> = {
      resolve: () => ({ req: {}, dispose() {} }),
      render: (_req, props: { child: HTMLElement }) => h.div([h.Class("shared-layout")], [props.child]),
    };
    const pageA = createMockSurface("A", () => ({ a: createMockView("a", false) }));
    const pageB = createMockSurface("B", () => ({ reqV: reqView, defV: defView }));
    const pageC = createMockSurface("C", () => ({ coldC }));
    const lazyNever: LazySurfaceLike = () => new Promise(() => {});

    const parent = {
      id: "layout",
      surface: layoutSurf,
      transition: { waitFor: [reqView] },
    };

    const router = createMockRouter(
      {
        a: { id: "a", pathname: "/a", surface: pageA.surface, parent },
        b: { id: "b", pathname: "/b", surface: pageB.surface, parent },
        lazy: { id: "lazy", pathname: "/lazy", surface: lazyNever, parent },
        c: {
          id: "c",
          pathname: "/c",
          surface: pageC.surface,
          parent,
          transition: { waitFor: [coldC] },
        },
      },
      "a",
    );

    let outletEl!: HTMLDivElement;
    let outletHandle!: ReturnType<typeof mountRouterOutlet>;
    let linkA!: HTMLAnchorElement;
    let linkC!: HTMLAnchorElement;

    const hnd = mount(root, () => {
      outletEl = h.div([h.Class("outlet")]) as HTMLDivElement;
      outletHandle = mountRouterOutlet(outletEl, router, {
        transition: { holdMs: 150, clock, fallback: () => h.div([h.Class("fb")], ["fb"]) },
      });
      linkA = h.a([...routerLink(router, "a")], ["A"]) as HTMLAnchorElement;
      linkC = h.a([...routerLink(router, "c")], ["C"]) as HTMLAnchorElement;
      return h.div([], [linkA, linkC, outletEl]);
    });

    // 1. Child B has no route waitFor -> inherits parent layout's waitFor: [reqView]!
    router.navigate("b");
    expect(outletHandle.transition().pendingRequired).toEqual(["reqV"]);
    expect(outletHandle.transition().pendingDeferred).toEqual(["defV"]);
    reqView.setLoading(false);
    expect(outletHandle.transition().phase).toBe("committed");
    expect(outletEl.querySelector('[data-route="B"]')).toBeTruthy();

    // 2. Navigate to lazy child -> hold expires into fallback (unmounting B, leaving mountedLayers = [layout])
    router.navigate("lazy");
    clock.advanceTo(150);
    expect(outletHandle.transition().phase).toBe("fallback");

    // Supersede with cold child C -> mountedLayers.length (1) === keepCount (1) -> does NOT hold blank childOutlet!
    router.navigate("c");
    expect(outletHandle.transition().phase).toBe("fallback");
    expect(outletEl.querySelector('[data-route="C"]')).toBeTruthy();

    // 3. Navigate back to A, then start holding C, then dispose outlet -> displayBridge resets!
    router.navigate("a");
    coldC.setLoading(true);
    router.navigate("c");
    expect(outletHandle.transition().phase).toBe("holding");
    expect(linkC.getAttribute("data-uivm-pending")).toBe("true");
    expect(linkA.getAttribute("aria-current")).toBe("page");

    outletHandle.dispose();
    flush();
    expect(linkC.getAttribute("data-uivm-pending")).toBeNull();
    expect(linkC.getAttribute("aria-current")).toBe("page");

    hnd.unmount();
  });

  it("shares 1 router.subscribe listener across many routerLink instances and cleans it up on unmount", () => {
    const pageA = createMockSurface("A", () => ({}));
    const pageB = createMockSurface("B", () => ({}));
    const router = createMockRouter(
      {
        a: { id: "a", pathname: "/a", surface: pageA.surface },
        b: { id: "b", pathname: "/b", surface: pageB.surface },
      },
      "a",
    );
    let subCalls = 0;
    let activeSubs = 0;
    const origSub = router.subscribe.bind(router);
    router.subscribe = (fn) => {
      subCalls++;
      activeSubs++;
      const u = origSub(fn);
      return () => {
        activeSubs--;
        u();
      };
    };

    const hnd = mount(root, () =>
      h.nav(
        [],
        Array.from({ length: 40 }, (_, i) =>
          h.a([...routerLink(router, i % 2 === 0 ? "a" : "b")], [`L${i}`]),
        ),
      ),
    );
    expect(subCalls).toBe(1);
    expect(activeSubs).toBe(1);
    expect(root.querySelectorAll('a[aria-current="page"]').length).toBe(20);

    router.navigate("b");
    expect(root.querySelectorAll('a[aria-current="page"]').length).toBe(20);
    expect(root.querySelectorAll("a")[0]!.getAttribute("aria-current")).toBeNull();
    expect(root.querySelectorAll("a")[1]!.getAttribute("aria-current")).toBe("page");

    hnd.unmount();
    expect(activeSubs).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 2. DevTools Scheduler Panel + Navigation Lane + TraceEvent v1 Redaction
// ---------------------------------------------------------------------------

describe("DevTools Scheduler panel, Navigation lane & TraceEvent v1 preload/transition redaction", () => {
  it("explains committed waits, follows dependencies to their coverage source, and ignores truncated timings", () => {
    const makeCut = (view: string, cutId: string) => ({
      view, cutId, watermark: 0n, params: { token: ["private-token"] },
      plan: { root: "issues", placement: "server", params: [], server: { joins: [], includes: [] }, client: { joins: [], includes: [] } },
      stats: { active: true, visible: 1, nestedStreams: 0, nestedEntries: 0, mirrorRows: 1 },
    });
    const detail = { ...makeCut("detail", "issue-1"), freshness: "warming" };
    const coverage = vi.fn((view: string) => ({
      state: "partial", source: "projection", fields: ["title"], missing: ["comments"], freshness: "live",
      sourceView: "list", cutId: "list-1", editable: false,
    }));
    const dt = mountDevtools({
      coverage,
      inspect: () => ({
        lastWatermark: 0n, pendingMutations: [], localTables: {}, preloadCount: 0,
        activeCuts: [detail, makeCut("list", "list-1")],
        navigationHistory: [
          { navigationId: 1, phase: "committed", warmHit: true, timeToUsableMs: 0 },
          { navigationId: 2, phase: "holding", outcome: "superseded", warmHit: false, timeToUsableMs: 9000 },
          { navigationId: 3, from: "list", displayedRoute: "detail", to: "detail", phase: "committed", warmHit: false,
            timeToShellMs: 100, timeToUsableMs: 2010, requiredKeys: ["detail"], deferredKeys: ["loader:project"] },
          { navigationId: 4, phase: "holding", outcome: "active", holdReason: "code-pending" },
        ],
        scheduler: {
          jobs: [{ id: "j", view: "list", effectivePriority: "idle", demandReason: "sweep", state: "suspended", reason: "hidden" }],
          cache: { parkedViews: 2, maxViews: 8, estimatedBytes: 1024, maxBytes: 1048576 },
          metrics: { promotions: 1, evictions: 2 },
          trace: [
            { jobId: "a", timestamp: 30, event: "queued", view: "list" },
            { jobId: "b", timestamp: 40, event: "failed", view: "detail" },
            { jobId: "a", timestamp: 80, event: "completed", view: "list", cutId: "list-1" },
          ],
        },
      }),
    }, { target: root, initiallyOpen: true });
    const click = (selector: string) => root.querySelector<HTMLElement>(selector)!.click();
    const button = (text: string) => [...root.querySelectorAll("button")].find(b => b.textContent === text)!;
    try {
      expect(root.textContent).toContain("Validating");
      click('[data-uivm-devtools-tab="scheduler"]');
      const summary = root.querySelector("[data-uivm-navigation-summary]")!.textContent;
      expect(summary).toContain("No initial wait1 / 2");
      expect(summary).toContain("Ready p952010 ms");
      expect(summary).toContain("Waited for detail");
      expect(root.textContent).toContain("Waiting for route code");
      expect(root.textContent).toContain("Background work paused");
      expect(root.textContent).toContain("Trigger · sweep");
      expect(root.textContent).toContain("Tab hidden");
      expect(root.textContent).toContain("2 / 8 views · 1.0KB / 1.0MB");
      expect(root.textContent).toContain("1 promotion · 2 evictions");
      expect(root.textContent).toContain("Completed · 50 ms");
      expect(root.textContent).not.toContain("Failed · 40 ms");
      click('[data-uivm-nav-entry="3"] .uvdt-ch');
      expect(root.textContent).toContain("list → detail");
      expect(root.textContent).toContain("Shell to ready · 1910 ms");
      expect(button("Inspect loader:project")).toBeUndefined();
      expect(coverage).not.toHaveBeenCalled();
      button("Inspect detail").click();
      click('[data-uivm-cut="issue-1"] .uvdt-ch');
      expect(coverage).toHaveBeenCalledExactlyOnceWith("detail", detail.params);
      expect(root.textContent).toContain("Projection · list");
      expect(root.textContent).toContain("Missingcomments");
      expect(root.textContent).not.toContain("private-token");
      button("Inspect source").click();
      expect(root.querySelector('[data-uivm-cut="list-1"] .u-ex')).toBeTruthy();
    } finally { dt.unmount(); }
  });

  it("renders Scheduler table & Navigation lane passively with redacted params and triggers 0 speculative queries", () => {
    const preloadSpy = vi.fn();
    const mountSpy = vi.fn();
    const listeners = new Set<(ev: DevtoolsClientEvent) => void>();

    const snap: DevtoolsInspectSnapshot = {
      lastWatermark: 12n,
      status: { online: true, queuedMutations: 0, pendingMutations: 0, activeCuts: 2, watermark: 12n },
      activeCuts: [],
      pendingMutations: [],
      localTables: {},
      preloadCount: 1,
      listDetails: {
        resolvers: [
          { view: "issueDetail", coverage: {
            state: "preview", fields: ["title", "assignee"], source: "projectIssues", freshness: "live",
          } },
          { view: "privateDetail", coverage: { state: "validating", fields: [], reason: "scope-mismatch" } },
        ],
        bindings: [
          { leases: [{ jobId: "job-1", priority: "user-visible", reasons: ["focus", "adjacent"] }] },
          { leases: [], blocked: "save-data" },
        ],
      },
      scheduler: {
        activeHolds: ["navigation", "mutation"],
        jobs: [
          {
            id: "job-1",
            view: "issueDetail",
            priority: "critical",
            effectivePriority: "critical",
            state: "active",
            confirmedRows: 1,
            targetRows: 1,
            chunks: 1,
            bytes: 512,
            inFlight: false,
            explanation: "Current navigation",
            params: { issueId: "iss-secret-42", token: "Bearer top-secret-token" },
          },
          {
            id: "job-2",
            view: "nextProjectIssues",
            priority: "background",
            effectivePriority: "background",
            state: "suspended",
            reason: "foreground",
            confirmedRows: 50,
            targetRows: 100,
            chunks: 2,
            bytes: 4096,
            inFlight: false,
            hasMore: true,
            explanation: "Foreground detail + pending write",
            paramsRedacted: true,
          },
        ],
        metrics: {
          prefetchedBytesUsed: 4096,
          unusedBytesEvicted: 512,
          activeCuts: 2,
          parkedCuts: 1,
        },
      },
    };

    const client: DevtoolsClientLike & { preload: () => void; mount: () => void } = {
      inspect: () => snap,
      subscribeEvents: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      preload: preloadSpy,
      mount: mountSpy,
    };

    const mockOutlet = {
      getTransitionHistory: () => [
        {
          navigationId: 1,
          from: "projects",
          to: "issues",
          displayedRoute: "projects",
          requestedRoute: "issues",
          phase: "holding",
          outcome: "superseded",
          policySource: "route",
          holdMs: 150,
          holdRemainingMs: 110,
          requiredKeys: ["projectIssues"],
          deferredKeys: ["commentCounts"],
          indicatorShown: false,
          fallbackRevealed: false,
          supersessionReason: "superseded",
          params: { projectId: "p-private-1", password: "hunter2-password" },
        },
        {
          navigationId: 2,
          from: "projects",
          to: "issueDetail",
          displayedRoute: "issueDetail",
          requestedRoute: "issueDetail",
          phase: "committed",
          outcome: "committed",
          policySource: "outlet",
          holdMs: 150,
          timeToShellMs: 150,
          timeToUsableMs: 240,
          requiredKeys: ["issueDetail"],
          deferredKeys: ["comments"],
          indicatorShown: true,
          fallbackRevealed: true,
          cacheAdopted: true,
        },
      ],
    };

    const dt = mountDevtools(client, { target: root, initiallyOpen: true, outlet: mockOutlet });
    const schedTab = root.querySelector('[data-uivm-devtools-tab="scheduler"]') as HTMLButtonElement;
    expect(schedTab).toBeTruthy();
    expect(schedTab.textContent).toContain("Loading");
    schedTab.click();

    const preloadingList = root.querySelector('[data-uivm-devtools-preloading="true"]');
    expect(preloadingList).toBeTruthy();
    expect(root.querySelector("table")).toBeNull();
    const text = root.textContent ?? "";

    // Preloading cards content
    expect(text).toContain("issueDetail");
    expect(text).toContain("nextProjectIssues");
    expect(text).toContain("50 of 100 rows");
    expect(text).toContain("Paused");
    expect(text).toContain("Active");
    expect(text).toContain("Background work paused · navigation, mutation");
    expect(text).toContain("4.0KB");
    expect(text).toContain("512B");

    // A hold gates new work. A dispatched batch can still be progressing.
    const background = snap.scheduler!.jobs![1]!;
    Object.assign(background, { inFlight: true });
    dt.refresh();
    expect(root.textContent).toContain("Background work active");
    Object.assign(background, { effectivePriority: "critical" });
    dt.refresh();
    expect(root.textContent).toContain("Background work idle");

    const detail = root.querySelector("[data-uivm-devtools-list-detail]")?.textContent;
    expect(detail).toContain("projectIssues → issueDetail");
    expect(detail).toContain("title, assignee");
    expect(detail).toContain("scope-mismatch");
    expect(detail).toContain("Warming blocked · save-data");
    expect(detail).toContain("1 warming lease");
    expect(detail).toContain("issueDetail · User-visible · focus, adjacent");

    // Navigation lane content
    const navLane = root.querySelector('[data-uivm-devtools-nav-lane="true"]');
    expect(navLane).toBeTruthy();
    expect(navLane!.textContent).toContain("projects → issues");
    expect(navLane!.textContent).toContain("Replaced (superseded)");
    expect(navLane!.textContent).toContain("Shell in 150 ms");
    expect(navLane!.textContent).toContain("Ready in 240 ms");
    expect(navLane!.textContent).toContain("Wait budget 150 ms");
    expect(navLane!.textContent).toContain("Loading indicator");
    expect(navLane!.textContent).toContain("Fallback shown");

    // Expanding nav entry reveals full required/deferred dependency lists
    (navLane!.querySelector('[data-uivm-nav-entry="2"] .uvdt-ch') as HTMLElement).click();
    const expandedNav = root.querySelector('[data-uivm-devtools-nav-lane="true"]')!;
    expect(expandedNav.textContent).toContain("issueDetail");
    expect(expandedNav.textContent).toContain("comments");

    // Param redaction: NO raw param values or secrets ever leak into the panel!
    expect(text).toContain("[redacted]");
    expect(text).not.toContain("top-secret-token");
    expect(text).not.toContain("iss-secret-42");
    expect(text).not.toContain("p-private-1");
    expect(text).not.toContain("hunter2-password");

    // Strictly passive: zero speculative queries / preloads / mounts triggered!
    expect(preloadSpy).not.toHaveBeenCalled();
    expect(mountSpy).not.toHaveBeenCalled();

    dt.unmount();
  });

  it("overlays live transition countdown and pendingRequired onto matching navigation history record", () => {
    let remainingMs = 82;
    let pendingRequired: string[] = ["issueDetails", "projectHeader"];
    const mockOutlet = {
      getTransitionHistory: () => [
        {
          navigationId: 5,
          from: "/projects",
          to: "/issues/42",
          displayedRoute: "/projects",
          requestedRoute: "/issues/42",
          phase: "holding",
          outcome: "holding",
          holdMs: 150,
          holdRemainingMs: 150,
          requiredKeys: ["issueDetails", "projectHeader"],
          pendingRequired: ["issueDetails", "projectHeader"],
          pendingDeferred: ["comments"],
        },
      ],
      transition: () => ({
        navigationId: 5,
        from: "/projects",
        to: "/issues/42",
        phase: "holding",
        indicatorVisible: true,
        pendingRequired,
        pendingDeferred: ["comments"],
        holdRemainingMs: remainingMs,
      }),
    };

    const client: DevtoolsClientLike = {
      inspect: () => ({
        lastWatermark: 1n,
        activeCuts: [],
        pendingMutations: [],
        localTables: {},
        preloadCount: 0,
      }),
    };

    const dt = mountDevtools(client, { target: root, initiallyOpen: true, outlet: mockOutlet });
    (root.querySelector('[data-uivm-devtools-tab="scheduler"]') as HTMLButtonElement).click();

    const navEntry = root.querySelector('[data-uivm-nav-entry="5"]') as HTMLElement;
    expect(navEntry.textContent).toContain("Waiting for issueDetails, projectHeader · 82 ms remaining");
    expect(navEntry.textContent).toContain("Wait budget 150 ms");

    // Live countdown ticks down & one blocker resolves -> refresh overlays updated live state!
    remainingMs = 34;
    pendingRequired = ["issueDetails"];
    dt.refresh();
    const updatedEntry = root.querySelector('[data-uivm-nav-entry="5"]') as HTMLElement;
    expect(updatedEntry.textContent).toContain("Waiting for issueDetails · 34 ms remaining");
    expect(updatedEntry.textContent).not.toContain("150 ms remaining");

    dt.unmount();
  });

  it("correlates preload lifecycle stages & transition events in TraceEvent v1 with strict redaction", () => {
    const listeners = new Set<(ev: DevtoolsClientEvent) => void>();
    const client: DevtoolsClientLike = {
      inspect: () => ({
        lastWatermark: 0n,
        activeCuts: [],
        pendingMutations: [],
        localTables: {},
        preloadCount: 0,
      }),
      subscribeEvents: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };
    const emit = (ev: Record<string, unknown>) => {
      for (const l of [...listeners]) l(ev as unknown as DevtoolsClientEvent);
    };

    const recorder = createTraceRecorder(client);

    for (const stage of ["queued", "dispatched", "confirmed", "suspended", "resumed", "promoted"] as const) {
      emit({
        type: `preload:${stage}`,
        jobId: "job-7",
        view: "projectIssues",
        confirmedRows: stage === "confirmed" ? 50 : undefined,
        params: { projectId: "p-secret", token: "Bearer secret-jwt-123" },
        password: "secret-password",
      });
    }

    emit({
      type: "transition:holding",
      navigationId: 9,
      to: "issueDetail",
      params: { issueId: "iss-99", apiKey: "sk-live-secret" },
    });
    emit({
      type: "transition:committed",
      navigationId: 9,
      to: "issueDetail",
      durationMs: 90,
    });

    const exported = recorder.exportRedactedTrace();
    const preloadEvs = exported.events.filter((e) => e.kind === "preload");
    const transEvs = exported.events.filter((e) => e.kind === "transition");

    expect(preloadEvs.map((e) => e.meta?.stage)).toEqual([
      "queued",
      "dispatched",
      "confirmed",
      "suspended",
      "resumed",
      "promoted",
    ]);
    // Causal chain: shared traceId & chained parentIds across preload lifecycle!
    const preloadTraceId = preloadEvs[0]!.traceId;
    for (let i = 1; i < preloadEvs.length; i++) {
      expect(preloadEvs[i]!.traceId).toBe(preloadTraceId);
      expect(preloadEvs[i]!.parentIds).toEqual([preloadEvs[i - 1]!.eventId]);
    }
    expect(preloadEvs[2]!.origin).toBe("server");
    expect(preloadEvs[2]!.rowsOut).toBe(50);

    // Transition causal chain
    expect(transEvs.length).toBe(2);
    expect(transEvs[1]!.traceId).toBe(transEvs[0]!.traceId);
    expect(transEvs[1]!.parentIds).toEqual([transEvs[0]!.eventId]);

    // Strict redaction on serialized TraceEvent v1 bundle
    const serialized = JSON.stringify(exported);
    expect(serialized).not.toContain("secret-jwt-123");
    expect(serialized).not.toContain("secret-password");
    expect(serialized).not.toContain("sk-live-secret");
    expect(serialized).not.toContain("p-secret");
    expect(serialized).not.toContain("iss-99");
    expect(serialized).toContain("[REDACTED]");

    recorder.dispose();
  });
});
