import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createMemoryHarness,
  createMemoryUrlAdapter,
  defineSurface,
  defineUrlState,
  defineView,
  eq,
  hydrateClient,
  localSingleton,
  table,
  urlParam,
} from "@doeixd/uivm-planner";
import { defineRoute, defineRouter } from "@doeixd/uivm-planner/router";
import { activeKeyedListCount, flush, h, mount } from "../src/index.js";
import { mountRouterOutlet, routerLink } from "../src/router.js";

interface Project {
  id: string;
  name: string;
}

interface Issue {
  id: string;
  projectId: string;
  title: string;
}

let root: HTMLDivElement;
beforeEach(() => {
  document.body.innerHTML = "";
  root = document.createElement("div");
  document.body.appendChild(root);
});

describe("@doeixd/uivm/router — nested layouts, intent prefetch, live BFCache & SSR dehydrate", () => {
  it("keeps nested layouts mounted, prefetches on hover, serves Back/Forward from live BFCache with 0 extra subscribes, and dehydrates SSR in 1 call", async () => {
    const projects = table<Project>("projects", { key: "id" });
    const issues = table<Issue>("issues", { key: "id" });
    const route = localSingleton("route", {
      page: "overview",
      projectId: "p1",
      issueId: "",
    });

    const allProjects = defineView({
      name: "rAllProjects",
      tables: { projects },
      query: (q, t) =>
        q.from({ projects: t.projects }).select(({ projects: p }) => ({ id: p.id, name: p.name })),
    });

    const activeProject = defineView({
      name: "rActiveProject",
      tables: { projects, route },
      query: (q, t) =>
        q
          .from({ projects: t.projects })
          .innerJoin({ route: t.route }, ({ projects: p, route: r }) => eq(p.id, r.projectId))
          .select(({ projects: p }) => ({ id: p.id, name: p.name })),
    });

    const projectIssues = defineView({
      name: "rProjectIssues",
      tables: { issues, route },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .innerJoin({ route: t.route }, ({ issues: i, route: r }) => eq(i.projectId, r.projectId))
          .select(({ issues: i }) => ({ id: i.id, projectId: i.projectId, title: i.title }))
          .orderBy(({ issues: i }) => i.id),
    });

    const issueDetail = defineView({
      name: "rIssueDetail",
      tables: { issues, route },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .innerJoin({ route: t.route }, ({ issues: i, route: r }) => eq(i.id, r.issueId))
          .select(({ issues: i }) => ({ id: i.id, projectId: i.projectId, title: i.title })),
    });

    let layoutMountCount = 0;

    const OverviewSurface = defineSurface({ views: { projects: allProjects } }, (req) =>
      h.div([h.Class("overview")], [
        h.list(req.views.projects, {
          tag: "ul",
          render: (entry, id) =>
            h.li([h.DataKey(id)], [
              h.matchEntry(entry, { onSuccess: (p) => h.text(() => p().name) }),
            ]),
        }),
      ]),
    );

    const ProjectLayout = defineSurface(
      { views: { project: activeProject } },
      (req, props: { child: HTMLElement }) => {
        layoutMountCount++;
        return h.div([h.Class("project-layout")], [
          h.header([h.Class("layout-banner")], [
            h.matchOne(req.views.project, {
              onEmpty: () => h.span([], ["No project"]),
              onSuccess: (p) => h.span([h.Class("layout-name")], [h.text(() => p().name)]),
            }),
          ]),
          props.child,
        ]);
      },
    );

    const IssuesSurface = defineSurface({ views: { issues: projectIssues } }, (req) =>
      h.div([h.Class("issues-page")], [
        h.list(req.views.issues, {
          tag: "ul",
          render: (entry, id) =>
            h.li([h.Attr("data-issue", id)], [
              h.matchEntry(entry, { onSuccess: (i) => h.text(() => i().title) }),
            ]),
        }),
      ]),
    );

    const IssueDetailSurface = defineSurface({ views: { detail: issueDetail } }, (req) =>
      h.div([h.Class("detail-page")], [
        h.matchOne(req.views.detail, {
          onEmpty: () => h.span([], ["Missing"]),
          onSuccess: (i) => h.h1([h.Class("detail-title")], [h.text(() => i().title)]),
        }),
      ]),
    );

    // Strictly typed nested route tree
    const appRoutes = [
      defineRoute({
        id: "overview",
        path: "/",
        surface: OverviewSurface,
      }),
      defineRoute({
        id: "project",
        path: "/projects/:projectId",
        surface: ProjectLayout,
        children: [
          defineRoute({
            id: "issues",
            path: "issues",
            query: {
              filter: urlParam.enum(["all", "open"] as const, "all"),
            },
            surface: IssuesSurface,
          }),
          defineRoute({
            id: "issueDetail",
            path: "issues/:issueId",
            surface: IssueDetailSurface,
          }),
        ],
      }),
    ] as const;

    const routerDef = defineRouter({
      routes: appRoutes,
      routeTable: route,
      globalViews: [allProjects],
      cache: { parkMs: 20_000, maxParked: 8, prefetchTtlMs: 5_000, restoreScroll: false },
    });

    // Compile-time type safety assertions
    expect(routerDef.href("overview")).toBe("/");
    expect(routerDef.href("issues", { projectId: "p1" }, { filter: "open" })).toBe(
      "/projects/p1/issues?filter=open",
    );
    expect(routerDef.href("issueDetail", { projectId: "p1", issueId: "i1" })).toBe(
      "/projects/p1/issues/i1",
    );
    if (false as boolean) {
      // @ts-expect-error missing required `issueId` param
      routerDef.href("issueDetail", { projectId: "p1" });
      // @ts-expect-error unknown route id
      routerDef.href("nonexistent");
    }

    const harness = createMemoryHarness({
      views: [allProjects, activeProject, projectIssues, issueDetail],
      tables: [projects, issues],
      localTables: [route],
      initialData: {
        projects: [
          { id: "p1", name: "Core" },
          { id: "p2", name: "Sync" },
        ],
        issues: [
          { id: "i1", projectId: "p1", title: "First issue" },
          { id: "i2", projectId: "p1", title: "Second issue" },
          { id: "i3", projectId: "p2", title: "Other project" },
        ],
      },
    });

    // 1. One-line SSR dehydration for nested route `/projects/p1/issues/i1`
    const ssrSnap = routerDef.dehydrate(harness.server, "/projects/p1/issues/i1");
    expect(ssrSnap.tables.projects?.length).toBe(2);
    expect(ssrSnap.tables.issues?.map((r) => r.id)).toEqual(["i1"]);
    hydrateClient(harness.client, ssrSnap);

    // 2. Boot router on `/projects/p1/issues`
    const adapter = createMemoryUrlAdapter("/projects/p1/issues");
    const router = routerDef.createClientRouter(harness.client, { adapter });

    const outletEl = document.createElement("div");
    const detailLink = h.a(
      [...routerLink(router, "issueDetail", { projectId: "p1", issueId: "i1" })],
      ["Open i1"],
    );
    const mountHandle = mount(root, () => {
      mountRouterOutlet(outletEl, router);
      return h.div([], [detailLink, outletEl]);
    });
    await harness.flush();

    expect(layoutMountCount).toBe(1);
    expect(root.querySelector(".layout-name")?.textContent).toBe("Core");
    expect(root.querySelectorAll("[data-issue]").length).toBe(2);
    const subsAfterInitial = harness.server.stats().subscribeCount;

    // 3. Intent prefetch via mouseenter on <a href="/projects/p1/issues/i1">
    expect(detailLink.getAttribute("href")).toBe("/projects/p1/issues/i1");
    detailLink.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    await harness.flush();
    const subsAfterPrefetch = harness.server.stats().subscribeCount;
    expect(subsAfterPrefetch).toBe(subsAfterInitial + 1); // preloaded ONLY `issueDetail` (not layout again!)

    // 4. Click link -> adopts preloaded `issueDetail` with ZERO extra subscribes AND keeps ProjectLayout mounted!
    detailLink.click();
    flush();
    await harness.flush();
    expect(adapter.getUrl()).toBe("/projects/p1/issues/i1");
    expect(layoutMountCount).toBe(1); // Nested layout stayed mounted!
    expect(root.querySelector(".detail-title")?.textContent).toBe("First issue");
    expect(harness.server.stats().subscribeCount).toBe(subsAfterPrefetch); // 0 extra subscribes!

    // 5. While on detail page, server inserts a NEW issue `i9` into `p1`!
    // Because `IssuesSurface`'s cut is parked LIVE in BFCache, it stays up-to-date!
    harness.server.insert(issues, { id: "i9", projectId: "p1", title: "Live while parked!" });
    await harness.flush();

    // 6. Browser Back -> adopts warm parked `projectIssues` cut in 0ms with 0 extra subscribes AND already has `i9`!
    const subsBeforeBack = harness.server.stats().subscribeCount;
    router.back();
    flush();
    await harness.flush();

    expect(adapter.getUrl()).toBe("/projects/p1/issues");
    expect(layoutMountCount).toBe(1); // Layout STILL never remounted!
    expect(harness.server.stats().subscribeCount).toBe(subsBeforeBack); // 0 extra subscribes on Back!
    expect(root.querySelectorAll("[data-issue]").length).toBe(3);
    expect(root.querySelector('[data-issue="i9"]')?.textContent).toBe("Live while parked!");
    expect(router.isActive("project", { projectId: "p1" })).toBe(true);
    expect(router.isActive("project", { projectId: "p2" })).toBe(false);

    // 7. Cross-project navigation (`/projects/p1/issues` -> `/projects/p2/issues` -> Back)
    // Verifies pre-commit BFCache parking preserves `p1` cuts under `p1` params without sending setParams!
    router.navigate("issues", { projectId: "p2" });
    flush();
    await harness.flush();
    expect(layoutMountCount).toBe(2);
    expect(root.querySelector(".layout-name")?.textContent).toBe("Sync");
    expect(root.querySelectorAll("[data-issue]").length).toBe(1);

    const subsBeforeCrossBack = harness.server.stats().subscribeCount;
    router.back();
    flush();
    await harness.flush();
    expect(adapter.getUrl()).toBe("/projects/p1/issues");
    expect(harness.server.stats().subscribeCount).toBe(subsBeforeCrossBack); // 0 extra subscribes!
    expect(root.querySelector(".layout-name")?.textContent).toBe("Core");
    expect(root.querySelectorAll("[data-issue]").length).toBe(3);

    // 8. Clean teardown -> 0 leaked cuts, 0 leaked lists!
    mountHandle.unmount();
    router.dispose();
    await harness.dispose();
    expect(activeKeyedListCount()).toBe(0);
    expect(harness.server.stats().activeCuts).toBe(0);
  });

  it("executes nested route loaders in parallel (zero waterfall), deduplicates prefetches, and exposes reactive loaderData", async () => {
    const events: string[] = [];
    let releaseParent!: () => void;
    let releaseChild!: () => void;
    const parentGate = new Promise<void>((r) => (releaseParent = r));
    const childGate = new Promise<void>((r) => (releaseChild = r));

    const ParentLayout = defineSurface(
      {},
      (_req, props: { child: HTMLElement; loaderData: () => any }) =>
        h.div([h.Class("par")], [
          h.span([h.Class("par-data")], [
            h.matchEntry(props.loaderData, {
              onInitial: () => "loading-parent",
              onSuccess: (d) => h.text(() => String(d())),
            }),
          ]),
          props.child,
        ]),
    );

    const ChildLeaf = defineSurface(
      {},
      (_req, props: { loaderData: () => any }) =>
        h.span([h.Class("child-data")], [
          h.matchEntry(props.loaderData, {
            onInitial: () => "loading-child",
            onSuccess: (d) => h.text(() => String(d())),
          }),
        ]),
    );

    let parentCalls = 0;
    let childCalls = 0;
    const routes = [
      defineRoute({
        id: "home",
        path: "/",
        surface: defineSurface({}, () => h.div([], ["home"])),
      }),
      defineRoute({
        id: "org",
        path: "/orgs/:orgId",
        surface: ParentLayout,
        loader: async ({ params }) => {
          parentCalls++;
          events.push(`parent:start:${params.orgId}`);
          await parentGate;
          events.push(`parent:end:${params.orgId}`);
          return `org:${params.orgId}`;
        },
        children: [
          defineRoute({
            id: "item",
            path: "items/:itemId",
            surface: ChildLeaf,
            loader: async ({ params }) => {
              childCalls++;
              events.push(`child:start:${params.itemId}`);
              await childGate;
              events.push(`child:end:${params.itemId}`);
              return `item:${params.itemId}`;
            },
          }),
        ],
      }),
    ] as const;

    const routerDef = defineRouter({ routes });
    const harness = createMemoryHarness({ views: [], tables: [], localTables: [] });
    const adapter = createMemoryUrlAdapter("/");
    const router = routerDef.createClientRouter(harness.client, { adapter });

    const outletEl = document.createElement("div");
    const handle = mount(root, () => {
      mountRouterOutlet(outletEl, router);
      return outletEl;
    });

    // Prefetch `/orgs/acme/items/42` -> BOTH parent & child loaders start IMMEDIATELY in parallel!
    router.prefetchAll(["/orgs/acme/items/42"]);
    await Promise.resolve();
    expect(events).toEqual(["parent:start:acme", "child:start:42"]);

    // Navigate to `/orgs/acme/items/42` -> reuses the in-flight promises (ZERO duplicate calls!)
    router.navigate("item", { orgId: "acme", itemId: "42" });
    flush();
    expect(parentCalls).toBe(1);
    expect(childCalls).toBe(1);
    expect(root.querySelector(".par-data")?.textContent).toBe("loading-parent");
    expect(root.querySelector(".child-data")?.textContent).toBe("loading-child");

    // Child can resolve BEFORE parent (proving zero parent->child waterfall!)
    releaseChild();
    await new Promise((r) => setTimeout(r, 15));
    expect(root.querySelector(".child-data")?.textContent).toBe("item:42");
    expect(root.querySelector(".par-data")?.textContent).toBe("loading-parent");

    releaseParent();
    await new Promise((r) => setTimeout(r, 15));
    expect(root.querySelector(".par-data")?.textContent).toBe("org:acme");

    handle.unmount();
    router.dispose();
    await harness.dispose();
  });

  it("handles queryTables & foreign local params in deriveCutParamsForView, live hasForegroundCut in prefetchUrl, and defers speculative cancel for lazy surfaces", async () => {
    const items = table<{ id: string; projectId: string; status: string; orgId: string }>("items", {
      key: "id",
    });
    const route = localSingleton("rt_pref", { page: "home", projectId: "p1" });
    const filters = localSingleton("flt_pref", { status: "all" });
    const org = localSingleton("org_pref", { orgId: "org-1" });
    const filtersUrl = defineUrlState(filters, {
      query: { status: urlParam.string("all") },
    });

    const filteredItems = defineView({
      name: "rFilteredItems",
      tables: { items, route, filters, org },
      query: (q, t) =>
        q
          .from({ items: t.items })
          .innerJoin({ route: t.route }, ({ items: i, route: r }) => eq(i.projectId, r.projectId))
          .innerJoin({ filters: t.filters }, ({ items: i, filters: f }) => eq(i.status, f.status))
          .innerJoin({ org: t.org }, ({ items: i, org: o }) => eq(i.orgId, o.orgId))
          .select(({ items: i }) => ({ id: i.id, status: i.status, orgId: i.orgId })),
    });

    const ItemsSurface = defineSurface({ views: { items: filteredItems } }, (req) =>
      h.div([h.Class("items-view")], [
        h.list(req.views.items, {
          tag: "ul",
          render: (entry, id) =>
            h.li([h.Attr("data-item", id)], [
              h.matchEntry(entry, { onSuccess: (r) => h.text(() => r().id) }),
            ]),
        }),
      ]),
    );

    let resolveLazy!: (s: typeof ItemsSurface) => void;
    const LazyItems = () => new Promise<typeof ItemsSurface>((r) => (resolveLazy = r));

    const routes = [
      defineRoute({
        id: "home",
        path: "/",
        surface: defineSurface({}, () => h.div([h.Class("home")], ["Home"])),
        prefetch: () => [
          {
            view: filteredItems,
            params: { projectId: "p2", status: "open" },
          },
        ],
      }),
      defineRoute({
        id: "items",
        path: "/projects/:projectId/items",
        surface: LazyItems,
      }),
    ] as const;

    const routerDef = defineRouter({
      routes,
      routeTable: route,
      queryTables: [filtersUrl],
      cache: { parkMs: 0, maxParked: 4, prefetchTtlMs: 5_000, restoreScroll: false },
    });

    const harness = createMemoryHarness({
      views: [filteredItems],
      tables: [items],
      localTables: [route, filters, org],
      initialData: {
        items: [
          { id: "it-1", projectId: "p2", status: "open", orgId: "org-1" },
          { id: "it-2", projectId: "p2", status: "closed", orgId: "org-1" },
          { id: "it-3", projectId: "p2", status: "open", orgId: "org-2" },
        ],
      },
    });

    // SSR dehydrate consults queryTables (`status=open`)
    const snap = routerDef.dehydrate(harness.server, "/projects/p2/items?status=open");
    // org is foreign and not in URL, so SSR produces empty orgId unless passed via cutParams;
    // verify queryTable param was parsed (no crash, snapshot generated)
    expect(snap.tables).toBeDefined();

    // Client speculative prefetch on "/" preloads filteredItems for p2/open/org-1
    const adapter = createMemoryUrlAdapter("/");
    const router = routerDef.createClientRouter(harness.client, { adapter });
    const outletEl = document.createElement("div");
    const hnd = mount(root, () => {
      mountRouterOutlet(outletEl, router);
      return outletEl;
    });
    await harness.flush();

    const subsAfterSpec = harness.server.stats().subscribeCount;
    expect(subsAfterSpec).toBe(1);

    // Navigate to lazy destination -> speculative prefetch MUST stay alive until lazy surface resolves & adopts!
    router.navigateUrl("/projects/p2/items?status=open");
    flush();
    await harness.flush();
    expect(harness.server.stats().activeCuts).toBe(1);

    resolveLazy(ItemsSurface);
    for (let i = 0; i < 6; i++) await Promise.resolve();
    await harness.flush();

    expect(root.querySelector('[data-item="it-1"]')?.textContent).toBe("it-1");
    // Adopted warm speculative cut with 0 extra subscribes!
    expect(harness.server.stats().subscribeCount).toBe(subsAfterSpec);

    // Test prefetchUrl live hasForegroundCut + omitUnmatchedForeign with a lazy route
    let fgLive = false;
    const preloadedArgs: Array<{ view: any; params: any }> = [];
    // Delegate to the real runtime so private state stays on its original receiver.
    const fakeClient = new Proxy(harness.client, {
      get(target, key) {
        if (key === "hasForegroundCut") return () => fgLive;
        if (key === "preload") return (view: any, params: any, opts: any) => {
          preloadedArgs.push({ view, params });
          return target.preload(view, params, opts);
        };
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    let resolveLazy2!: (s: typeof ItemsSurface) => void;
    const LazyItems2 = () => new Promise<typeof ItemsSurface>((r) => (resolveLazy2 = r));
    const r2Def = defineRouter({
      routes: [
        defineRoute({ id: "home", path: "/", surface: defineSurface({}, () => h.div()) }),
        defineRoute({ id: "items", path: "/projects/:projectId/items", surface: LazyItems2 }),
      ] as const,
      routeTable: route,
      queryTables: [filtersUrl],
    });
    const r2 = r2Def.createClientRouter(fakeClient, { adapter: createMemoryUrlAdapter("/") });
    // Start prefetch while fgLive=false; flip fgLive=true BEFORE lazy chunk resolves!
    r2.prefetchUrl("/projects/p2/items?status=open");
    fgLive = true;
    resolveLazy2(ItemsSurface);
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(preloadedArgs).toHaveLength(0);

    // Now prefetch when fgLive=false (cached lazy surface) -> preloads & omits foreign orgId!
    fgLive = false;
    const cancelPref = r2.prefetchUrl("/projects/p2/items?status=open");
    expect(preloadedArgs).toHaveLength(1);
    expect(preloadedArgs[0]!.params).toEqual({
      "rt_pref.projectId": ["p2"],
      "flt_pref.status": ["open"],
    });
    cancelPref();

    hnd.unmount();
    r2.dispose();
    router.dispose();
    await harness.dispose();
  });

  it("supports Surface.Class constructors, same-instanceKey loaderKey/queryTable updates, and raw URL routerLink matching", async () => {
    const tabState = localSingleton("tab_state", { tab: "one" });
    const tabUrl = defineUrlState(tabState, {
      query: { tab: urlParam.string("one") },
    });

    // Callable Surface.Class-like constructor (typeof === "function" with resolve & render)
    function ClassLikeSurface() {}
    ClassLikeSurface.__ivmSurface = true;
    ClassLikeSurface.requires = {};
    ClassLikeSurface.resolve = () => ({ req: {}, dispose() {} });
    ClassLikeSurface.render = (_req: any, props: { loaderData: () => any }) =>
      h.div([h.Class("class-surface")], [
        h.matchEntry(props.loaderData, {
          onInitial: () => "loading",
          onSuccess: (v) => h.span([h.Class("loaded-val")], [h.text(() => String(v()))]),
        }),
      ]);

    const loaderCalls: string[] = [];
    const routes = [
      defineRoute({
        id: "board",
        path: "/board",
        query: { tab: urlParam.string("one") },
        surface: ClassLikeSurface as any,
        loader: async ({ query }) => {
          loaderCalls.push(query.tab);
          return `tab:${query.tab}`;
        },
      }),
    ] as const;

    const routerDef = defineRouter({
      routes,
      queryTables: [tabUrl],
      cache: { parkMs: 0, maxParked: 4, prefetchTtlMs: 5_000, restoreScroll: false },
    });

    const harness = createMemoryHarness({ views: [], tables: [], localTables: [tabState] });
    const adapter = createMemoryUrlAdapter("/board?tab=one");
    const router = routerDef.createClientRouter(harness.client, { adapter });

    const outletEl = document.createElement("div");
    let linkSlash!: HTMLAnchorElement;
    let linkTwo!: HTMLAnchorElement;
    let linkThree!: HTMLAnchorElement;

    const hnd = mount(root, () => {
      mountRouterOutlet(outletEl, router);
      linkSlash = h.a([...routerLink(router, "/board/")], ["Board"]) as HTMLAnchorElement;
      linkTwo = h.a([...routerLink(router, "/board?tab=two")], ["Two"]) as HTMLAnchorElement;
      linkThree = h.a([...routerLink(router, "/board?tab=three")], ["Three"]) as HTMLAnchorElement;
      return h.div([], [linkSlash, linkTwo, linkThree, outletEl]);
    });

    await new Promise((r) => setTimeout(r, 10));
    flush();
    expect(root.querySelector(".loaded-val")?.textContent).toBe("tab:one");
    expect(linkSlash.getAttribute("aria-current")).toBe("page");
    expect(linkTwo.getAttribute("aria-current")).toBeNull();

    // Same-instanceKey navigation changing query param -> rebinds loaderKey without remounting!
    router.navigate("board", undefined, { tab: "two" });
    flush();
    await new Promise((r) => setTimeout(r, 10));
    flush();
    expect(root.querySelector(".loaded-val")?.textContent).toBe("tab:two");
    expect(linkTwo.getAttribute("aria-current")).toBe("page");
    expect(linkThree.getAttribute("aria-current")).toBeNull();

    // Direct queryTable singleton mutation triggers syncQueryTableUrl -> starts loader & updates UI!
    harness.client.singleton(tabState).set({ tab: "three" });
    flush();
    await new Promise((r) => setTimeout(r, 10));
    flush();
    expect(root.querySelector(".loaded-val")?.textContent).toBe("tab:three");
    expect(linkThree.getAttribute("aria-current")).toBe("page");
    expect(loaderCalls).toEqual(["one", "two", "three"]);

    // Also verify raw URL matching when no outlet is mounted
    hnd.unmount();
    const standalone = mount(root, () =>
      h.div([], [
        h.a([h.Class("s-slash"), ...routerLink(router, "/board/")], ["Slash"]),
        h.a([h.Class("s-three"), ...routerLink(router, "/board?tab=three")], ["Three"]),
        h.a([h.Class("s-two"), ...routerLink(router, "/board?tab=two")], ["Two"]),
      ]),
    );
    expect(root.querySelector(".s-slash")?.getAttribute("aria-current")).toBe("page");
    expect(root.querySelector(".s-three")?.getAttribute("aria-current")).toBe("page");
    expect(root.querySelector(".s-two")?.getAttribute("aria-current")).toBeNull();

    standalone.unmount();
    router.dispose();
    await harness.dispose();
  });

  it("handles throwing/rejecting beforeEnter guards, blocks queryTables on guarded popstate, saves scroll on popstate, passes transitionOverride to beforeCommit, and evicts loaderCache past active layouts", async () => {
    const filters = localSingleton("flt_guard", { q: "init" });
    const filtersUrl = defineUrlState(filters, {
      query: { q: urlParam.string("init") },
    });

    const pageA = defineSurface({}, () => h.div([h.Class("page-a")], ["A"]));
    const pageB = defineSurface({}, () => h.div([h.Class("page-b")], ["B"]));

    let layoutLoaderCalls = 0;
    const childLoaderCalls: string[] = [];

    const routes = [
      defineRoute({
        id: "root",
        path: "/",
        surface: defineSurface({}, (_req, props: { child: HTMLElement }) =>
          h.div([h.Class("root-layout")], [props.child]),
        ),
        loader: async () => {
          layoutLoaderCalls++;
          return "layout";
        },
        children: [
          defineRoute({ id: "a", path: "a", surface: pageA }),
          defineRoute({ id: "b", path: "b", surface: pageB }),
          defineRoute({
            id: "item",
            path: "items/:id",
            surface: pageB,
            loader: async ({ params }) => {
              childLoaderCalls.push(params.id);
              return params.id;
            },
          }),
          defineRoute({
            id: "syncThrow",
            path: "sync-throw",
            surface: pageB,
            beforeEnter: () => {
              throw new Error("boom-sync");
            },
          }),
          defineRoute({
            id: "asyncReject",
            path: "async-reject",
            surface: pageB,
            beforeEnter: async () => {
              throw new Error("boom-async");
            },
          }),
        ],
      }),
    ] as const;

    const routerDef = defineRouter({
      routes,
      queryTables: [filtersUrl],
      cache: { parkMs: 0, maxParked: 2, prefetchTtlMs: 30, restoreScroll: true },
    });

    const harness = createMemoryHarness({ views: [], tables: [], localTables: [filters] });
    let activeHolds = 0;
    const origAcquire = harness.client.acquireForegroundHold.bind(harness.client);
    harness.client.acquireForegroundHold = (reason, prio) => {
      activeHolds++;
      const rel = origAcquire(reason, prio);
      let done = false;
      return () => {
        if (done) return;
        done = true;
        activeHolds--;
        rel();
      };
    };

    const adapter = createMemoryUrlAdapter("/a?q=init");
    const router = routerDef.createClientRouter(harness.client, { adapter });

    // Capture transitionOverride in onBeforeCommit
    const beforeCommits: Array<any> = [];
    router.onBeforeCommit((next) => beforeCommits.push(next));

    // Mock window.scrollY for Back/Forward scroll saving
    let mockScrollY = 120;
    const scrollSpy = vi.spyOn(window, "scrollY", "get").mockImplementation(() => mockScrollY);

    try {
      // 1. transitionOverride reaches onBeforeCommit
      router.navigate("b", undefined, undefined, { transition: { holdMs: 250 } });
      expect(beforeCommits.at(-1)?.transitionOverride?.holdMs).toBe(250);
      expect(adapter.getUrl()).toBe("/b");

      // 2. Scroll on /b to 480, go Back to /a, then Forward to /b -> /b's 480 was saved on popstate!
      mockScrollY = 480;
      router.back();
      expect(adapter.getUrl()).toBe("/a?q=init");
      expect(router.savedScrollY()).toBe(120);
      router.forward();
      expect(adapter.getUrl()).toBe("/b");
      expect(router.savedScrollY()).toBe(480);

      // 3. Throwing/rejecting beforeEnter releases nav hold and does not wedge router
      router.navigate("syncThrow");
      expect(adapter.getUrl()).toBe("/b");
      expect(activeHolds).toBe(0);

      router.navigate("asyncReject");
      await new Promise((r) => setTimeout(r, 10));
      expect(adapter.getUrl()).toBe("/b");
      expect(activeHolds).toBe(0);

      // 4. Blocker prevents queryTables from mutating on popstate!
      const unblock = router.block(() => true);
      expect(harness.client.singleton(filters).get().q).toBe("init");
      // Move to /b?q=changed while unblocked, then block Back to /a?q=init
      unblock();
      router.navigateUrl("/b?q=changed");
      expect(harness.client.singleton(filters).get().q).toBe("changed");
      const unblock2 = router.block(() => true);
      adapter.back();
      expect(adapter.getUrl()).toBe("/b?q=changed");
      expect(harness.client.singleton(filters).get().q).toBe("changed");
      unblock2();

      // 5. loaderCache LRU eviction past active layout + post-unmount expiry
      const rootLayerKey = router.current().chain[0]!.loaderKey;
      const unsubLayout = router.subscribeLoader(rootLayerKey, () => {});
      // Trigger 10 child loaders (maxEntries = max(8, maxParked*2) = 8)
      for (let i = 1; i <= 10; i++) {
        router.navigate("item", { id: String(i) });
      }
      await new Promise((r) => setTimeout(r, 5));
      // Oldest inactive child ("1") was evicted even though root layout had active listener!
      expect(router.getLoaderState("item:id=1")._tag).toBe("Initial");
      // Most recent child ("10") is cached
      expect(router.getLoaderState("item:id=10")._tag).toBe("Success");
      expect(layoutLoaderCalls).toBeGreaterThanOrEqual(1);

      // Post-unmount expiry: unsubscribe layout listener -> reschedules expiry (prefetchTtlMs = 30ms)
      unsubLayout();
      await new Promise((r) => setTimeout(r, 60));
      expect(router.getLoaderState(rootLayerKey)._tag).toBe("Initial");
    } finally {
      scrollSpy.mockRestore();
      router.dispose();
      await harness.dispose();
    }
  });
});
