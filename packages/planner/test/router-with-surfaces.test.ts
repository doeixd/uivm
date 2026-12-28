import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createMemoryHarness,
  createMemoryUrlAdapter,
  defineDerivedValue,
  defineSurface,
  defineUrlState,
  defineView,
  eq,
  localSingleton,
  table,
  urlParam,
} from "@doeixd/uivm-planner";
import {
  defineRoute,
  defineRouter,
  getCachedLazySurface,
  redirect,
  resolveLazySurface,
  type LazySurface,
} from "@doeixd/uivm-planner/router";
import { activeKeyedListCount, flush, h, mount } from "@doeixd/uivm-dom";
import { mountRouterOutlet, routerLink, routerOutlet } from "@doeixd/uivm-dom/router";

interface Project {
  id: string;
  name: string;
}

interface Issue {
  id: string;
  projectId: string;
  title: string;
}

interface Comment {
  id: string;
  issueId: string;
  body: string;
}

let root: HTMLDivElement;

beforeEach(() => {
  document.body.innerHTML = "";
  root = document.createElement("div");
  document.body.appendChild(root);
});

describe("routerDef.withSurfaces(...) — single-definition router & lazy surfaces", () => {
  it("recursively clones nested layouts + leaf routes without mutating original routerDef, recomputes views (including requires.views & requires.values), and preserves match/href/dehydrate/resolve/createClientRouter", async () => {
    const projects = table<Project>("projects", { key: "id" });
    const issues = table<Issue>("issues", { key: "id" });
    const comments = table<Comment>("comments", { key: "id" });
    const route = localSingleton("wsRoute", {
      page: "overview",
      projectId: "p1",
      issueId: "",
    });
    const filters = localSingleton("wsFilters", { search: "" });
    const filtersUrl = defineUrlState(filters, {
      query: {
        search: urlParam.string(""),
      },
    });

    const allProjects = defineView({
      name: "wsAllProjects",
      tables: { projects },
      query: (q, t) =>
        q.from({ projects: t.projects }).select(({ projects: p }) => ({ id: p.id, name: p.name })),
    });

    const activeProject = defineView({
      name: "wsActiveProject",
      tables: { projects, route },
      query: (q, t) =>
        q
          .from({ projects: t.projects })
          .innerJoin({ route: t.route }, ({ projects: p, route: r }) => eq(p.id, r.projectId))
          .select(({ projects: p }) => ({ id: p.id, name: p.name })),
    });

    const projectIssues = defineView({
      name: "wsProjectIssues",
      tables: { issues, route },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .innerJoin({ route: t.route }, ({ issues: i, route: r }) => eq(i.projectId, r.projectId))
          .select(({ issues: i }) => ({ id: i.id, projectId: i.projectId, title: i.title }))
          .orderBy(({ issues: i }) => i.id),
    });

    const issueDetail = defineView({
      name: "wsIssueDetail",
      tables: { issues, route },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .innerJoin({ route: t.route }, ({ issues: i, route: r }) => eq(i.id, r.issueId))
          .select(({ issues: i }) => ({ id: i.id, projectId: i.projectId, title: i.title })),
    });

    const issueComments = defineView({
      name: "wsIssueComments",
      tables: { comments, route },
      query: (q, t) =>
        q
          .from({ comments: t.comments })
          .innerJoin({ route: t.route }, ({ comments: c, route: r }) => eq(c.issueId, r.issueId))
          .select(({ comments: c }) => ({ id: c.id, issueId: c.issueId, body: c.body })),
    });

    const commentCount = defineDerivedValue({
      name: "wsCommentCount",
      from: { comments: issueComments },
      compute: ({ comments: rows }) => rows.length,
    });

    // 1. Pure shared route definition (ZERO DOM/Surface imports!)
    const sharedRoutes = [
      defineRoute({
        id: "overview",
        path: "/",
        views: [allProjects],
        head: { title: "Overview" },
      }),
      defineRoute({
        id: "adminRedirect",
        path: "/admin",
        beforeEnter: () => redirect("/projects/p1/issues"),
      }),
      defineRoute({
        id: "project",
        path: "/projects/:projectId",
        children: [
          defineRoute({
            id: "issues",
            path: "issues",
            query: {
              filter: urlParam.enum(["all", "open"] as const, "all"),
            },
          }),
          defineRoute({
            id: "issueDetail",
            path: "issues/:issueId",
            head: ({ params }) => ({ title: `Issue ${params.issueId}` }),
          }),
        ],
      }),
    ] as const;

    const sharedRouterDef = defineRouter({
      routes: sharedRoutes,
      routeTable: route,
      globalViews: [allProjects],
    });

    // Base router only knows about `allProjects`
    expect(sharedRouterDef.views.map((v) => v.name)).toEqual(["wsAllProjects"]);

    // 2. Client-side surfaces declared separately and bound via `withSurfaces`
    let layoutMountCount = 0;

    const OverviewSurface = defineSurface({ views: { projects: allProjects } }, (req) =>
      h.div([h.Class("ws-overview")], [
        h.span([h.Class("ws-overview-count")], [h.text(() => String(req.views.projects.count()))]),
      ]),
    );

    const ProjectLayout = defineSurface(
      { views: { project: activeProject } },
      (req, props: { child: HTMLElement }) => {
        layoutMountCount++;
        return h.div([h.Class("ws-layout")], [
          h.matchOne(req.views.project, {
            onEmpty: () => h.span([h.Class("ws-layout-name")], ["None"]),
            onSuccess: (p) => h.span([h.Class("ws-layout-name")], [h.text(() => p().name)]),
          }),
          props.child,
        ]);
      },
    );

    const IssuesSurface = defineSurface(
      { views: { issues: projectIssues } },
      (req, props: { loaderData?: () => any }) =>
        h.div([h.Class("ws-issues")], [
          h.span([h.Class("ws-issues-count")], [h.text(() => String(req.views.issues.count()))]),
          props.loaderData
            ? h.span([h.Class("ws-issues-loader")], [
                h.matchEntry(props.loaderData, {
                  onInitial: () => "loading",
                  onSuccess: (v) => h.text(() => String(v())),
                }),
              ])
            : h.span([], []),
        ]),
    );

    const IssueDetailSurface = defineSurface(
      {
        views: { detail: issueDetail },
        values: { commentCount },
      },
      (req) =>
        h.div([h.Class("ws-detail")], [
          h.matchOne(req.views.detail, {
            onEmpty: () => h.span([], ["Missing"]),
            onSuccess: (i) => h.h1([h.Class("ws-detail-title")], [h.text(() => i().title)]),
          }),
          h.span([h.Class("ws-comment-count")], [h.text(() => String(req.values.commentCount()))]),
        ]),
    );

    const NotFoundSurface = defineSurface({}, () =>
      h.div([h.Class("ws-404")], ["Custom 404"]),
    );

    const clientRouterDef = sharedRouterDef.withSurfaces(
      {
        overview: OverviewSurface,
        project: ProjectLayout,
        issues: {
          surface: IssuesSurface,
          loader: async ({ params }) => `loaded:${params.projectId}`,
        },
        issueDetail: IssueDetailSurface,
      },
      {
        queryTables: [filtersUrl],
        cache: { parkMs: 15_000, maxParked: 6, prefetchTtlMs: 4_000, restoreScroll: false },
        notFoundSurface: NotFoundSurface,
      },
    );

    // Compile-time type checks (invalid route IDs rejected at compile time)
    if (false as boolean) {
      sharedRouterDef.withSurfaces({
        // @ts-expect-error invalid route id must be rejected at compile time
        nonExistentRoute: OverviewSurface,
      });
      // @ts-expect-error missing required `issueId` param on returned RouterDefinition
      clientRouterDef.href("issueDetail", { projectId: "p1" });
      // @ts-expect-error unknown route id on returned RouterDefinition
      clientRouterDef.href("bogus");
    }

    // Verify original `sharedRouterDef` and nested `sharedRoutes` are 100% unmutated!
    expect(sharedRouterDef.config.routes[0].surface).toBeUndefined();
    expect(sharedRouterDef.config.routes[2].surface).toBeUndefined();
    expect(sharedRouterDef.config.routes[2].children?.[0].surface).toBeUndefined();
    expect(sharedRouterDef.config.routes[2].children?.[0].loader).toBeUndefined();
    expect(sharedRouterDef.config.routes[2].children?.[1].surface).toBeUndefined();
    expect(sharedRouterDef.config.notFoundSurface).toBeUndefined();
    expect(sharedRouterDef.config.queryTables).toBeUndefined();
    expect(sharedRouterDef.views.map((v) => v.name)).toEqual(["wsAllProjects"]);

    // Verify `clientRouterDef` preserves `routeTable` identity and recomputes `views`
    // (including surface `requires.views` AND derived `requires.values`!)
    expect(clientRouterDef.routeTable).toBe(sharedRouterDef.routeTable);
    expect(clientRouterDef.views.map((v) => v.name).sort()).toEqual([
      "wsActiveProject",
      "wsAllProjects",
      "wsIssueComments",
      "wsIssueDetail",
      "wsProjectIssues",
    ]);

    // Verify `href` and `match` work identically on both definitions
    expect(clientRouterDef.href("overview")).toBe("/");
    expect(clientRouterDef.href("issues", { projectId: "p1" }, { filter: "open" })).toBe(
      "/projects/p1/issues?filter=open",
    );
    expect(clientRouterDef.href("issueDetail", { projectId: "p1", issueId: "i1" })).toBe(
      "/projects/p1/issues/i1",
    );
    expect(clientRouterDef.match("/projects/p1/issues/i1").id).toBe("issueDetail");
    expect(clientRouterDef.match("/unknown/path").notFound).toBe(true);

    // Verify `dehydrate`, `resolve`, and `createClientRouter` on `clientRouterDef`
    const harness = createMemoryHarness({
      views: clientRouterDef.views,
      tables: [projects, issues, comments],
      localTables: [route, filters],
      initialData: {
        projects: [{ id: "p1", name: "Core" }],
        issues: [
          { id: "i1", projectId: "p1", title: "Ship withSurfaces" },
          { id: "i2", projectId: "p1", title: "Lazy chunks" },
        ],
        comments: [
          { id: "c1", issueId: "i1", body: "Looks great" },
          { id: "c2", issueId: "i1", body: "Zero boilerplate" },
        ],
      },
    });

    const snap = clientRouterDef.dehydrate(harness.server, "/projects/p1/issues/i1");
    expect(snap.tables.projects?.length).toBe(1);
    expect(snap.tables.issues?.map((r) => r.id)).toEqual(["i1"]);
    expect(snap.tables.comments?.length).toBe(2);

    const resolvedOk = await clientRouterDef.resolve(harness.server, "/projects/p1/issues/i1");
    expect(resolvedOk.kind).toBe("ok");
    if (resolvedOk.kind === "ok") {
      expect(resolvedOk.head.title).toBe("Issue i1");
      expect(resolvedOk.snapshot.tables.comments?.length).toBe(2);
    }

    const resolvedRedir = await clientRouterDef.resolve(harness.server, "/admin");
    expect(resolvedRedir).toEqual({
      kind: "redirect",
      status: 302,
      location: "/projects/p1/issues",
    });

    const resolved404 = await clientRouterDef.resolve(harness.server, "/missing");
    expect(resolved404.kind).toBe("notFound");

    const adapter = createMemoryUrlAdapter("/projects/p1/issues?search=bug");
    const router = clientRouterDef.createClientRouter(harness.client, { adapter });
    expect(router.cache.parkMs).toBe(15_000);
    expect(harness.client.singleton(filters).get().search).toBe("bug");

    const handle = mount(root, () => routerOutlet(router).el);
    await harness.flush();
    await new Promise((r) => setTimeout(r, 10));
    flush();

    expect(layoutMountCount).toBe(1);
    expect(root.querySelector(".ws-layout-name")?.textContent).toBe("Core");
    expect(root.querySelector(".ws-issues-count")?.textContent).toBe("2");
    expect(root.querySelector(".ws-issues-loader")?.textContent).toBe("loaded:p1");

    // Navigate to sibling child -> layout stays mounted and detail renders views + derived values
    router.navigate("issueDetail", { projectId: "p1", issueId: "i1" });
    flush();
    await harness.flush();
    expect(layoutMountCount).toBe(1);
    expect(root.querySelector(".ws-detail-title")?.textContent).toBe("Ship withSurfaces");
    expect(root.querySelector(".ws-comment-count")?.textContent).toBe("2");

    // Navigate to unmatched path -> custom `notFoundSurface` from overrides renders!
    router.navigateUrl("/does-not-exist");
    flush();
    expect(root.querySelector(".ws-404")?.textContent).toBe("Custom 404");

    handle.unmount();
    router.dispose();
    await harness.dispose();
    expect(activeKeyedListCount()).toBe(0);
    expect(harness.server.stats().activeCuts).toBe(0);
  });

  it("supports lazy surfaces (direct & { default }), loadingFallback, synchronous cache hits, prefetch pre-warming, and stale navigation cancellation with zero SolidJS 2.0 warnings", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const items = table<{ id: string; title: string }>("lazyItems", { key: "id" });
      const itemsView = defineView({
        name: "lazyItemsView",
        tables: { items },
        query: (q, t) =>
          q.from({ items: t.items }).select(({ items: it }) => ({ id: it.id, title: it.title })),
      });

      const HomeSurface = defineSurface({}, () => h.div([h.Class("home")], ["Home"]));
      const LazyDirectSurface = defineSurface({}, () =>
        h.div([h.Class("lazy-direct")], ["Direct Lazy Page"]),
      );
      const LazyDefaultSurface = defineSurface({ views: { items: itemsView } }, (req) =>
        h.div([h.Class("lazy-default")], [
          h.span([h.Class("lazy-default-count")], [h.text(() => String(req.views.items.count()))]),
        ]),
      );
      const SlowStaleSurface = defineSurface({}, () =>
        h.div([h.Class("lazy-stale")], ["Should Never Mount"]),
      );

      let directCalls = 0;
      let releaseDirect!: () => void;
      const directGate = new Promise<void>((r) => (releaseDirect = r));
      const lazyDirect: LazySurface = async () => {
        directCalls++;
        await directGate;
        return LazyDirectSurface;
      };

      let defaultCalls = 0;
      let releaseDefault!: () => void;
      const defaultGate = new Promise<void>((r) => (releaseDefault = r));
      const lazyDefault: LazySurface = async () => {
        defaultCalls++;
        await defaultGate;
        return { default: LazyDefaultSurface };
      };

      let staleCalls = 0;
      let releaseStale!: () => void;
      const staleGate = new Promise<void>((r) => (releaseStale = r));
      const lazyStale: LazySurface = async () => {
        staleCalls++;
        await staleGate;
        return SlowStaleSurface;
      };

      const baseRouterDef = defineRouter({
        routes: [
          defineRoute({ id: "home", path: "/" }),
          defineRoute({ id: "direct", path: "/direct" }),
          defineRoute({ id: "esm", path: "/esm" }),
          defineRoute({ id: "stale", path: "/stale" }),
        ] as const,
      });

      const clientRouterDef = baseRouterDef.withSurfaces({
        home: HomeSurface,
        direct: lazyDirect,
        esm: lazyDefault,
        stale: lazyStale,
      });

      const harness = createMemoryHarness({
        views: [itemsView],
        tables: [items],
        initialData: {
          lazyItems: [
            { id: "a", title: "One" },
            { id: "b", title: "Two" },
          ],
        },
      });
      const adapter = createMemoryUrlAdapter("/");
      const router = clientRouterDef.createClientRouter(harness.client, { adapter });

      let outletRef!: ReturnType<typeof routerOutlet>;
      const mountHandle = mount(root, () => {
        const esmLink = h.a([...routerLink(router, "esm")], ["Open ESM"]);
        outletRef = routerOutlet(router, {
          loadingFallback: () => h.div([h.Class("lazy-loading")], ["Loading chunk..."]),
        });
        return h.div([], [esmLink, outletRef.el]);
      });

      expect(root.querySelector(".home")?.textContent).toBe("Home");
      expect(getCachedLazySurface(lazyDirect)).toBeUndefined();

      // 1. Navigate to uncached lazy route -> renders loadingFallback while pending
      router.navigate("direct");
      flush();
      expect(directCalls).toBe(1);
      expect(root.querySelector(".lazy-loading")?.textContent).toBe("Loading chunk...");
      expect(root.querySelector(".lazy-direct")).toBeNull();
      expect(outletRef.isTransitioning()).toBe(true);

      // Resolve lazy chunk -> mounts resolved surface and caches it
      releaseDirect();
      await new Promise((r) => setTimeout(r, 15));
      expect(root.querySelector(".lazy-loading")).toBeNull();
      expect(root.querySelector(".lazy-direct")?.textContent).toBe("Direct Lazy Page");
      expect(outletRef.isTransitioning()).toBe(false);
      expect(getCachedLazySurface(lazyDirect)).toBe(LazyDirectSurface);

      // 2. Navigate away and back to `/direct` -> synchronous cached mount (ZERO loading flash, 0 extra calls!)
      router.navigate("home");
      flush();
      expect(root.querySelector(".home")?.textContent).toBe("Home");

      router.navigate("direct");
      flush();
      expect(directCalls).toBe(1);
      expect(root.querySelector(".lazy-loading")).toBeNull();
      expect(root.querySelector(".lazy-direct")?.textContent).toBe("Direct Lazy Page");

      // 3. Prefetch `/esm` via `router.prefetch("esm")` -> starts lazy factory immediately in parallel
      //    and pre-warms its views once resolved!
      const subsBeforePrefetch = harness.server.stats().subscribeCount;
      router.prefetch("esm");
      expect(defaultCalls).toBe(1);

      // Navigate while prefetch is STILL in-flight -> deduplicates against in-flight promise (still 1 call!)
      router.navigate("esm");
      flush();
      expect(defaultCalls).toBe(1);
      expect(root.querySelector(".lazy-loading")?.textContent).toBe("Loading chunk...");

      // Resolve `{ default: LazyDefaultSurface }` -> unwraps default export and mounts!
      releaseDefault();
      await new Promise((r) => setTimeout(r, 15));
      await harness.flush();
      expect(root.querySelector(".lazy-default-count")?.textContent).toBe("2");
      expect(harness.server.stats().subscribeCount).toBeGreaterThanOrEqual(subsBeforePrefetch + 1);
      expect(getCachedLazySurface(lazyDefault)).toBe(LazyDefaultSurface);

      // 4. Stale navigation cancellation: start `/stale`, navigate to `/home` BEFORE it resolves
      router.navigate("stale");
      flush();
      expect(staleCalls).toBe(1);
      expect(root.querySelector(".lazy-loading")?.textContent).toBe("Loading chunk...");

      router.navigate("home");
      flush();
      expect(root.querySelector(".lazy-loading")).toBeNull();
      expect(root.querySelector(".home")?.textContent).toBe("Home");

      // Now resolve the old `/stale` promise -> MUST NOT overwrite `/home`!
      releaseStale();
      await new Promise((r) => setTimeout(r, 15));
      expect(root.querySelector(".home")?.textContent).toBe("Home");
      expect(root.querySelector(".lazy-stale")).toBeNull();

      // Calling `resolveLazySurface` directly on an already-cached factory returns immediately without re-invoking
      const resolvedAgain = await resolveLazySurface(lazyStale);
      expect(resolvedAgain).toBe(SlowStaleSurface);
      expect(staleCalls).toBe(1);

      mountHandle.unmount();
      router.dispose();
      await harness.dispose();
      expect(activeKeyedListCount()).toBe(0);
      expect(harness.server.stats().activeCuts).toBe(0);

      // Zero SolidJS 2.0 reactivity warnings!
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("holds previous screen during transitionHoldMs for lazy surfaces and falls back to loadingFallback if hold expires", async () => {
    const HomeSurface = defineSurface({}, () => h.div([h.Class("hold-home")], ["Home"]));
    const FastLazySurface = defineSurface({}, () => h.div([h.Class("hold-fast")], ["Fast Lazy"]));
    const SlowLazySurface = defineSurface({}, () => h.div([h.Class("hold-slow")], ["Slow Lazy"]));

    let releaseFast!: () => void;
    const fastGate = new Promise<void>((r) => (releaseFast = r));
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => (releaseSlow = r));

    const routerDef = defineRouter({
      routes: [
        defineRoute({ id: "home", path: "/" }),
        defineRoute({ id: "fast", path: "/fast" }),
        defineRoute({ id: "slow", path: "/slow" }),
      ] as const,
    }).withSurfaces({
      home: HomeSurface,
      fast: async () => {
        await fastGate;
        return FastLazySurface;
      },
      slow: async () => {
        await slowGate;
        return SlowLazySurface;
      },
    });

    const harness = createMemoryHarness({ views: [], tables: [] });
    const adapter = createMemoryUrlAdapter("/");
    const router = routerDef.createClientRouter(harness.client, { adapter });

    let outletRef!: ReturnType<typeof routerOutlet>;
    const handle = mount(root, () => {
      outletRef = routerOutlet(router, {
        transitionHoldMs: 60,
        loadingFallback: () => h.div([h.Class("hold-loading")], ["Loading..."]),
      });
      return outletRef.el;
    });

    expect(root.querySelector(".hold-home")?.textContent).toBe("Home");

    // 1. Lazy chunk resolves BEFORE transitionHoldMs -> previous screen stays visible, zero loading flash!
    router.navigate("fast");
    flush();
    expect(root.querySelector(".hold-home")?.textContent).toBe("Home");
    expect(root.querySelector(".hold-loading")).toBeNull();
    expect(outletRef.isTransitioning()).toBe(true);

    releaseFast();
    await new Promise((r) => setTimeout(r, 15));
    expect(root.querySelector(".hold-fast")?.textContent).toBe("Fast Lazy");
    expect(root.querySelector(".hold-loading")).toBeNull();
    expect(outletRef.isTransitioning()).toBe(false);

    // 2. Lazy chunk takes LONGER than transitionHoldMs -> holds previous screen until timeout, then shows loadingFallback
    router.navigate("slow");
    flush();
    expect(root.querySelector(".hold-fast")?.textContent).toBe("Fast Lazy");
    expect(root.querySelector(".hold-loading")).toBeNull();

    await new Promise((r) => setTimeout(r, 85));
    expect(root.querySelector(".hold-fast")).toBeNull();
    expect(root.querySelector(".hold-loading")?.textContent).toBe("Loading...");

    releaseSlow();
    await new Promise((r) => setTimeout(r, 15));
    expect(root.querySelector(".hold-loading")).toBeNull();
    expect(root.querySelector(".hold-slow")?.textContent).toBe("Slow Lazy");
    expect(outletRef.isTransitioning()).toBe(false);

    handle.unmount();
    router.dispose();
    await harness.dispose();
  });

  it("routes lazy surface rejections cleanly through route errorSurface (with reset retry recovery) and options.errorFallback", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const HomeSurface = defineSurface({}, () => h.div([h.Class("err-home")], ["Home"]));
      const RecoveredSurface = defineSurface({}, () =>
        h.div([h.Class("err-recovered")], ["Recovered Lazy Page"]),
      );
      const RouteErrorSurface = defineSurface(
        {},
        (_req, props: { error: unknown; reset: () => void; routeId: string }) =>
          h.div([h.Class("lazy-err-surface")], [
            h.span(
              [h.Class("lazy-err-msg")],
              [`${props.routeId}:${props.error instanceof Error ? props.error.message : String(props.error)}`],
            ),
            h.button([h.Class("lazy-retry-btn"), h.OnClick(() => props.reset())], ["Retry"]),
          ]),
      );

      let flakyAttempts = 0;
      let shouldFail = true;
      const flakyLazy: LazySurface = async () => {
        flakyAttempts++;
        if (shouldFail) throw new Error("Chunk load failed");
        return RecoveredSurface;
      };

      const alwaysFailsLazy: LazySurface = async () => {
        throw new Error("Fallback chunk error");
      };

      const routerDef = defineRouter({
        routes: [
          defineRoute({ id: "home", path: "/" }),
          defineRoute({ id: "flaky", path: "/flaky" }),
          defineRoute({ id: "fallbackErr", path: "/fallback-err" }),
        ] as const,
      }).withSurfaces({
        home: HomeSurface,
        flaky: {
          surface: flakyLazy,
          errorSurface: RouteErrorSurface,
        },
        fallbackErr: alwaysFailsLazy,
      });

      const harness = createMemoryHarness({ views: [], tables: [] });
      const adapter = createMemoryUrlAdapter("/");
      const router = routerDef.createClientRouter(harness.client, { adapter });

      const outletEl = document.createElement("div");
      const handle = mount(root, () => {
        mountRouterOutlet(outletEl, router, {
          loadingFallback: () => h.div([h.Class("err-loading")], ["Loading..."]),
          errorFallback: ({ error, routeId }) =>
            h.div(
              [h.Class("lazy-outlet-fallback")],
              [`${routeId}:${error instanceof Error ? error.message : String(error)}`],
            ),
        });
        return outletEl;
      });

      // Prefetching a failing lazy route must NOT produce an unhandled rejection,
      // and must NOT cache the failure so real navigation retries cleanly!
      router.prefetch("flaky");
      await new Promise((r) => setTimeout(r, 15));
      expect(flakyAttempts).toBe(1);
      expect(getCachedLazySurface(flakyLazy)).toBeUndefined();

      // 1. Navigate to `/flaky` -> rejects and mounts `route.errorSurface`
      router.navigate("flaky");
      flush();
      await new Promise((r) => setTimeout(r, 15));
      expect(flakyAttempts).toBe(2);
      expect(root.querySelector(".lazy-err-msg")?.textContent).toBe("flaky:Chunk load failed");

      // Fix transient failure and click Retry (`reset()`) -> re-invokes lazy factory & mounts recovered surface!
      shouldFail = false;
      (root.querySelector(".lazy-retry-btn") as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 15));
      expect(flakyAttempts).toBe(3);
      expect(root.querySelector(".lazy-err-surface")).toBeNull();
      expect(root.querySelector(".err-recovered")?.textContent).toBe("Recovered Lazy Page");

      // 2. Navigate to `/fallback-err` (no route `errorSurface`) -> handled by `options.errorFallback`
      router.navigate("fallbackErr");
      flush();
      await new Promise((r) => setTimeout(r, 15));
      expect(root.querySelector(".lazy-outlet-fallback")?.textContent).toBe(
        "fallbackErr:Fallback chunk error",
      );

      handle.unmount();
      router.dispose();
      await harness.dispose();
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });
});
