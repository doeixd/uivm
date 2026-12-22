import { beforeEach, describe, expect, it } from "vitest";
import {
  createMemoryHarness,
  createMemoryUrlAdapter,
  defineSurface,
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
});
