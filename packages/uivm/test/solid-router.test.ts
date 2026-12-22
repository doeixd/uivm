import { createRoot, createSignal, flush } from "solid-js";
import { describe, expect, it } from "vitest";
import { createMemoryHarness } from "@doeixd/uivm/testing";
import {
  defineSurface,
  defineUrlState,
  defineView,
  eq,
  hydrateClient,
  localSingleton,
  table,
  urlParam,
} from "@doeixd/uivm/client";
import {
  createSolidRouterBridge,
  type SolidRouterInstanceLike,
} from "@doeixd/uivm/solid-router";

interface Project {
  id: string;
  name: string;
}

interface Issue {
  id: string;
  projectId: string;
  title: string;
}

describe("@doeixd/uivm/solid-router — @solidjs/router 2.x adapter", () => {
  it("wires route preload, reactive location/params sync, useView BFCache, and one-line SSR dehydrate", async () => {
    const projects = table<Project>("projects", { key: "id" });
    const issues = table<Issue>("issues", { key: "id" });
    const route = localSingleton("route", { projectId: "p1", issueId: "" });
    const filters = localSingleton("filters", { status: "all" as "all" | "open" });
    const filtersUrl = defineUrlState(filters, {
      query: { status: urlParam.enum(["all", "open"] as const, "all") },
    });

    const allProjects = defineView({
      name: "srAllProjects",
      tables: { projects },
      query: (q, t) =>
        q.from({ projects: t.projects }).select(({ projects: p }) => ({ id: p.id, name: p.name })),
    });

    const projectIssues = defineView({
      name: "srProjectIssues",
      tables: { issues, route },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .innerJoin({ route: t.route }, ({ issues: i, route: r }) => eq(i.projectId, r.projectId))
          .select(({ issues: i }) => ({ id: i.id, projectId: i.projectId, title: i.title }))
          .orderBy(({ issues: i }) => i.id),
    });

    const issueDetail = defineView({
      name: "srIssueDetail",
      tables: { issues, route },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .innerJoin({ route: t.route }, ({ issues: i, route: r }) => eq(i.id, r.issueId))
          .select(({ issues: i }) => ({ id: i.id, projectId: i.projectId, title: i.title })),
    });

    const DetailSurface = defineSurface({ views: { detail: issueDetail } }, () => null);

    const harness = createMemoryHarness({
      views: [allProjects, projectIssues, issueDetail],
      tables: [projects, issues],
      localTables: [route, filters],
      initialData: {
        projects: [
          { id: "p1", name: "Core" },
          { id: "p2", name: "Sync" },
        ],
        issues: [
          { id: "i1", projectId: "p1", title: "Alpha" },
          { id: "i2", projectId: "p1", title: "Beta" },
          { id: "i3", projectId: "p2", title: "Gamma" },
        ],
      },
    });

    let userPreloadCalled = 0;
    const bridge = createSolidRouterBridge(() => harness.client, {
      routeTable: route,
      queryTables: [filtersUrl],
      globalViews: [allProjects],
      parkMs: 20_000,
      maxParked: 8,
    });

    // 1. `bridge.route` preserves literal path types for @solidjs/router `Router.paths`!
    const issuesRoute = bridge.route({
      path: "/projects/:projectId/issues",
      views: [projectIssues],
      preload: () => {
        userPreloadCalled++;
      },
    });
    const detailRoute = bridge.route({
      path: "/projects/:projectId/issues/:issueId",
      surface: DetailSurface,
    });
    const _literalPathCheck: "/projects/:projectId/issues" = issuesRoute.path;
    expect(_literalPathCheck).toBe("/projects/:projectId/issues");

    // 2. One-line SSR dehydration from `@solidjs/router` 2.x `Router.match(url)`
    const mockSolidRouter: SolidRouterInstanceLike = {
      match(url: string) {
        if (url.startsWith("/projects/p1/issues/i1")) {
          return [{ params: { projectId: "p1", issueId: "i1" }, route: detailRoute }];
        }
        return [{ params: { projectId: "p1" }, route: issuesRoute }];
      },
    };
    const ssrSnap = await bridge.dehydrate(harness.server, mockSolidRouter, "/projects/p1/issues/i1");
    expect(ssrSnap.tables.projects?.length).toBe(2);
    expect(ssrSnap.tables.issues?.map((r) => r.id)).toEqual(["i1"]);
    hydrateClient(harness.client, ssrSnap);

    // 3. Reactive @solidjs/router location + params signals
    const [pathname, setPathname] = createSignal("/projects/p1/issues");
    const [search, setSearch] = createSignal("?status=open");
    const [projectId, setProjectId] = createSignal<string | undefined>("p1");
    const [issueId, setIssueId] = createSignal<string | undefined>(undefined);

    const reactiveLocation = {
      get pathname() {
        return pathname();
      },
      get search() {
        return search();
      },
    };
    const reactiveParams = {
      get projectId() {
        return projectId();
      },
      get issueId() {
        return issueId();
      },
    };

    // 4. Simulate @solidjs/router `intentPreload` BEFORE route mounts
    issuesRoute.preload?.({
      params: { projectId: "p1" },
      location: { pathname: "/projects/p1/issues", search: "?status=open" },
      intent: "preload",
    });
    expect(userPreloadCalled).toBe(1);
    await harness.flush();
    const subsAfterPreload = harness.server.stats().subscribeCount;
    expect(subsAfterPreload).toBe(1);

    // 5. Mount root layout (`bridge.sync`) + Issues route (`bridge.useView`) -> 0 extra subscribes!
    let issuesHandle!: ReturnType<typeof bridge.useView<{ id: string; projectId: string; title: string }>>;
    let disposeIssues!: () => void;
    const disposeRoot = createRoot((dispose) => {
      bridge.sync({ location: reactiveLocation, params: reactiveParams });
      expect(harness.client.singleton(route).get().projectId).toBe("p1");
      expect(harness.client.singleton(filters).get().status).toBe("open");

      createRoot((disposeChild) => {
        disposeIssues = disposeChild;
        issuesHandle = bridge.useView(projectIssues);
      });
      return dispose;
    });
    await harness.flush();
    await Promise.resolve();

    expect(harness.server.stats().subscribeCount).toBe(subsAfterPreload); // Adopted intentPreload!
    expect(issuesHandle.rows().map((r) => r.id)).toEqual(["i1", "i2"]);
    expect(issuesHandle.count()).toBe(2);

    // Calling preload again for an already-live cut opens ZERO duplicate subscribes!
    issuesRoute.preload?.({
      params: { projectId: "p1" },
      location: { pathname: "/projects/p1/issues", search: "" },
      intent: "preload",
    });
    await harness.flush();
    expect(harness.server.stats().subscribeCount).toBe(subsAfterPreload);

    // 6. Navigate to Detail route -> Issues unmounts & parks LIVE in BFCache!
    detailRoute.preload?.({
      params: { projectId: "p1", issueId: "i1" },
      location: { pathname: "/projects/p1/issues/i1", search: "" },
      intent: "preload",
    });
    await harness.flush();
    const subsAfterDetailPreload = harness.server.stats().subscribeCount;
    expect(subsAfterDetailPreload).toBe(subsAfterPreload + 1);

    disposeIssues(); // Parks `projectIssues` in BFCache!
    setPathname("/projects/p1/issues/i1");
    setSearch("");
    setIssueId("i1");
    flush();

    let disposeDetail!: () => void;
    let detailReq!: any;
    createRoot((disposeChild) => {
      disposeDetail = disposeChild;
      detailReq = bridge.useSurface(DetailSurface).req;
    });
    await harness.flush();
    expect(harness.server.stats().subscribeCount).toBe(subsAfterDetailPreload); // 0 extra subscribes!
    expect(detailReq.views.detail.one.get()?.value?.title).toBe("Alpha");
    expect(harness.client.singleton(filters).get().status).toBe("all");

    // 7. Server inserts `i9` into `p1` while Issues is parked in BFCache -> Back adopts LIVE cut with 0 subscribes!
    harness.server.insert(issues, { id: "i9", projectId: "p1", title: "Live while parked" });
    await harness.flush();

    const subsBeforeBack = harness.server.stats().subscribeCount;
    disposeDetail();
    setPathname("/projects/p1/issues");
    setIssueId(undefined);
    flush();

    let issuesHandle2!: ReturnType<typeof bridge.useView<{ id: string; projectId: string; title: string }>>;
    const disposeIssues2 = createRoot((dispose) => {
      issuesHandle2 = bridge.useView(projectIssues);
      return dispose;
    });
    await harness.flush();
    await Promise.resolve();

    expect(harness.server.stats().subscribeCount).toBe(subsBeforeBack); // 0 extra subscribes on Back!
    expect(issuesHandle2.rows().map((r) => r.id)).toEqual(["i1", "i2", "i9"]);
    expect(issuesHandle2.value()?.title).toBe("Alpha");

    disposeIssues2();
    disposeRoot();
    await harness.dispose();
    expect(harness.server.stats().activeCuts).toBe(0);
  });
});
