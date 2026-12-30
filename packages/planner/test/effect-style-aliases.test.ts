import { describe, expect, it } from "vitest";
import { Schema } from "@doeixd/uivm-core";
import {
  Action,
  Fragment,
  Surface,
  View,
  createMemoryHarness,
  defineSurface,
  eq,
  isSurfaceDef,
  localSingleton,
  param,
  resolveTestSurface,
  service,
  table,
  type SurfaceClassBase,
} from "../src/index.js";
import { defineRoute, defineRouter, isLazySurface } from "../src/router.js";
import * as clientEntry from "../src/client-entry.js";
import * as serverEntry from "../src/server-entry.js";

interface IssueRow {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly status: "open" | "closed";
}

interface CommentRow {
  readonly id: string;
  readonly issueId: string;
  readonly body: string;
}

interface FilterState {
  readonly status: "all" | "open" | "closed";
  readonly query: string;
}

const issuesTable = table<IssueRow>("issues", {
  key: (r) => r.id,
});

const commentsTable = table<CommentRow>("comments", {
  key: (r) => r.id,
});

const filtersState = localSingleton<FilterState>("issue_filters", {
  status: "all",
  query: "",
});

const ApiService = service<{ readonly baseUrl: string; formatTitle(title: string): string }>(
  "ApiService",
);

describe("Effect-style companion namespaces & Surface class-tag aliases", () => {
  describe("Entry-point exports", () => {
    it("exports Surface, View, Action, Fragment from index, client-entry, and server-entry", () => {
      expect(Surface).toBeDefined();
      expect(View).toBeDefined();
      expect(Action).toBeDefined();
      expect(Fragment).toBeDefined();

      expect(clientEntry.Surface).toBe(Surface);
      expect(clientEntry.View).toBe(View);
      expect(clientEntry.Action).toBe(Action);
      expect(clientEntry.Fragment).toBe(Fragment);

      expect(serverEntry.Surface).toBe(Surface);
      expect(serverEntry.View).toBe(View);
      expect(serverEntry.Action).toBe(Action);
      expect(serverEntry.Fragment).toBe(Fragment);
    });
  });

  describe("Surface companion namespace & class-tag factory", () => {
    const allIssues = View.make("allIssues", {
      from: { issues: issuesTable },
      query: (q, { issues }) =>
        q.from({ issues }).select(({ issues }) => ({
          id: issues.id,
          projectId: issues.projectId,
          title: issues.title,
          status: issues.status,
        })),
    });

    const openIssueCount = View.value({
      name: "openIssueCount",
      from: { issues: allIssues },
      compute: ({ issues }) => issues.filter((i) => i.status === "open").length,
    });

    it("supports Surface.make (2-arg functional & 3-arg named) and Surface.is", () => {
      const plainDefine = defineSurface({ views: { issues: allIssues } }, (req) =>
        req.views.issues.values(),
      );
      const anonSurface = Surface.make({ views: { issues: allIssues } }, (req) =>
        req.views.issues.values(),
      );
      const namedSurface = Surface.make(
        "NamedIssuesSurface",
        { views: { issues: allIssues } },
        (req) => req.views.issues.values().length,
      );

      expect(plainDefine.__ivmSurface).toBe(true);
      expect(anonSurface.__ivmSurface).toBe(true);
      expect(anonSurface.surfaceName).toBeUndefined();
      expect(namedSurface.__ivmSurface).toBe(true);
      expect(namedSurface.surfaceName).toBe("NamedIssuesSurface");

      expect(Surface.is(plainDefine)).toBe(true);
      expect(Surface.is(anonSurface)).toBe(true);
      expect(Surface.is(namedSurface)).toBe(true);
      expect(isSurfaceDef(namedSurface)).toBe(true);

      expect(Surface.is(null)).toBe(false);
      expect(Surface.is(undefined)).toBe(false);
      expect(Surface.is({})).toBe(false);
      expect(Surface.is(() => Promise.resolve(namedSurface))).toBe(false);
    });

    it("supports class-tag Surface.make(name, requires) & Surface.Class(name, requires) with full inference, routerDef.withSurfaces, and resolveTestSurface", async () => {
      const apiImpl = {
        baseUrl: "https://api.example.test",
        formatTitle: (title: string) => `[${title}]`,
      };

      const toggleAction = Action.make({
        name: "toggleIssueTitle",
        input: Schema.Struct({ id: Schema.String }),
        output: Schema.Struct({ ok: Schema.Boolean }),
      });

      class IssuesPage extends Surface.make("IssuesPage", {
        views: { issues: allIssues },
        writes: { issues: issuesTable },
        state: { filters: filtersState },
        values: { openCount: openIssueCount },
        services: { api: ApiService },
        actions: { toggle: toggleAction },
      }) {
        private readonly prefix = "Issues:";

        render(req: typeof this.Request) {
          // Compile-time & runtime verification of inferred req fields:
          const rows = req.views.issues.values();
          const openCount: number = req.values.openCount();
          const filterStatus: FilterState["status"] = req.state.filters.get().status;
          const formatted = rows.map((r) => req.services.api.formatTitle(r.title));
          return {
            header: `${this.prefix} ${rows.length} (open=${openCount}, filter=${filterStatus})`,
            baseUrl: req.services.api.baseUrl,
            titles: formatted,
            hasWriteHandle: typeof req.writes.issues.insert === "function",
            hasAction: typeof req.actions.toggle === "function",
          };
        }
      }

      const ClassBase: SurfaceClassBase<
        { readonly views: { readonly issues: typeof allIssues } }
      > = Surface.Class("IssuesClassPage", {
        views: { issues: allIssues },
      });

      class IssuesClassPage extends ClassBase {
        render(req: typeof this.Request, props?: { readonly tag: string }) {
          return `${props?.tag ?? "none"}:${req.views.issues.values().length}`;
        }
      }

      // Brand & metadata checks
      expect(IssuesPage.__ivmSurface).toBe(true);
      expect(IssuesPage.surfaceName).toBe("IssuesPage");
      expect(Surface.is(IssuesPage)).toBe(true);
      expect(isSurfaceDef(IssuesPage)).toBe(true);
      expect(isLazySurface(IssuesPage)).toBe(false);

      expect(IssuesClassPage.__ivmSurface).toBe(true);
      expect(IssuesClassPage.surfaceName).toBe("IssuesClassPage");
      expect(Surface.is(IssuesClassPage)).toBe(true);
      expect(isLazySurface(IssuesClassPage)).toBe(false);

      // 1. Pass class-tag Surface directly to routerDef.withSurfaces({ issues: IssuesPage })
      const baseRouter = defineRouter({
        routes: [
          defineRoute({ id: "home", path: "/" }),
          defineRoute({ id: "issues", path: "/issues" }),
        ],
      });
      const boundRouter = baseRouter.withSurfaces({
        issues: IssuesPage,
      });

      expect(boundRouter.views.map((v) => v.name)).toContain("allIssues");
      const matched = boundRouter.match("/issues");
      expect(matched.id).toBe("issues");
      expect(matched.chain[0]!.route.surface).toBe(IssuesPage);

      // 2. Pass class-tag Surface directly to resolveTestSurface + verify mountFn rendering & clean teardown
      let mountedResult: any;
      const testSurf = await resolveTestSurface(IssuesPage, {
        initialData: {
          issues: [
            { id: "i1", projectId: "p1", title: "Alpha", status: "open" },
            { id: "i2", projectId: "p1", title: "Beta", status: "closed" },
          ],
        },
        services: { api: apiImpl },
        mountFn: (render) => {
          mountedResult = render();
        },
      });

      expect(testSurf.req.views.issues.values()).toHaveLength(2);
      expect(testSurf.req.values.openCount()).toBe(1);
      expect(testSurf.req.state.filters.get().status).toBe("all");
      expect(testSurf.req.services.api.baseUrl).toBe("https://api.example.test");

      // Re-render after initial flush completes to verify hydrated values
      const rendered = IssuesPage.render(testSurf.req) as {
        header: string;
        baseUrl: string;
        titles: string[];
        hasWriteHandle: boolean;
        hasAction: boolean;
      };
      expect(mountedResult).toBeDefined();
      expect(rendered.header).toBe("Issues: 2 (open=1, filter=all)");
      expect(rendered.baseUrl).toBe("https://api.example.test");
      expect(rendered.titles).toEqual(["[Alpha]", "[Beta]"]);
      expect(rendered.hasWriteHandle).toBe(true);
      expect(rendered.hasAction).toBe(true);

      // Verify router SSR dehydrate works with class-tag Surface
      const ssrSnap = boundRouter.dehydrate(testSurf.server, "/issues");
      expect(ssrSnap.tables.issues).toHaveLength(2);

      // Verify static dehydrate & preload on class-tag Surface
      const directSnap = IssuesPage.dehydrate(testSurf.server);
      expect(directSnap.tables.issues).toHaveLength(2);
      const cancelPreload = IssuesPage.preload(testSurf.client);
      cancelPreload();

      // Verify write + local state update flows through req and re-renders cleanly
      testSurf.req.state.filters.set({ status: "open", query: "" });
      const afterFilter = IssuesPage.render(testSurf.req) as { header: string };
      expect(afterFilter.header).toBe("Issues: 2 (open=1, filter=open)");

      // Verify Surface.Class subclass with optional props
      const classResolved = IssuesClassPage.resolve(testSurf.client);
      await testSurf.flush();
      expect(IssuesClassPage.render(classResolved.req, { tag: "v2" })).toBe("v2:2");
      classResolved.dispose();

      // Clean teardown assertion (0 leaked cuts on client & server)
      await testSurf.dispose({ assertClean: true });
    });
  });

  describe("View companion namespace", () => {
    it("supports View.make (relational, parameterized, derived), View.define, View.derived, and View.value", async () => {
      // Relational view via View.make
      const relationalView = View.make("v_relational", {
        from: { issues: issuesTable },
        query: (q, { issues }) =>
          q.from({ issues }).select(({ issues }) => ({
            id: issues.id,
            projectId: issues.projectId,
            title: issues.title,
            status: issues.status,
          })),
      });

      // Parameterized view via View.make
      const byProjectView = View.make("v_byProject", {
        from: { issues: issuesTable },
        params: { projectId: param.string() },
        query: (q, { issues }, p) =>
          q
            .from({ issues })
            .where(({ issues }) => eq(issues.projectId, p.projectId))
            .select(({ issues }) => ({
              id: issues.id,
              projectId: issues.projectId,
              title: issues.title,
              status: issues.status,
            })),
      });

      // Low-level defineView via View.define
      const lowLevelView = View.define({
        name: "v_lowLevel",
        tables: { issues: issuesTable },
        query: (q, { issues }) =>
          q.from({ issues }).select(({ issues }) => ({
            id: issues.id,
            title: issues.title,
          })),
      });

      // Shared local refinement via View.make
      const filteredViaMake = View.make("v_filteredMake", {
        from: relationalView,
        state: { filters: filtersState },
        filter: (row, { filters }) =>
          filters.status === "all" ? true : row.status === filters.status,
        map: (row) => ({ id: row.id, label: row.title.toUpperCase() }),
      });

      // Explicit defineDerivedView via View.derived
      const filteredViaDerived = View.derived({
        name: "v_filteredDerived",
        from: relationalView,
        filter: (row) => row.status === "open",
      });

      // Scalar derived value via View.value
      const openSummary = View.value({
        name: "v_openSummary",
        from: { issues: relationalView },
        state: { filters: filtersState },
        compute: ({ issues, filters }) => ({
          total: issues.length,
          open: issues.filter((r) => r.status === "open").length,
          activeFilter: filters.status,
        }),
      });

      const harness = createMemoryHarness({
        views: [relationalView, byProjectView, lowLevelView],
        tables: [issuesTable, filtersState],
        localTables: [filtersState],
        initialData: {
          issues: [
            { id: "i1", projectId: "p1", title: "First", status: "open" },
            { id: "i2", projectId: "p1", title: "Second", status: "closed" },
            { id: "i3", projectId: "p2", title: "Third", status: "open" },
          ],
        },
      });

      const mRel = harness.client.mount(relationalView);
      const mParam = harness.client.mount(byProjectView, { params: { projectId: "p1" } });
      const mLow = harness.client.mount(lowLevelView);
      await harness.flush();

      expect(mRel.values()).toHaveLength(3);
      expect(mParam.values().map((r) => r.id)).toEqual(["i1", "i2"]);
      expect(mLow.values()).toHaveLength(3);

      // Verify independent parameterized mount for p2
      const mParamP2 = harness.client.mount(byProjectView, { params: { projectId: "p2" } });
      await harness.flush();
      expect(mParamP2.values().map((r) => r.id)).toEqual(["i3"]);

      // Mount derived views & values via a Surface
      const summarySurface = Surface.make(
        {
          views: {
            filteredMake: filteredViaMake,
            filteredDerived: filteredViaDerived,
          },
          values: { summary: openSummary },
          state: { filters: filtersState },
        },
        (req) => ({
          labels: req.views.filteredMake.values().map((r) => r.label),
          openIds: req.views.filteredDerived.values().map((r) => r.id),
          summary: req.values.summary(),
        }),
      );

      const resolved = summarySurface.resolve(harness.client);
      await harness.flush();

      expect(summarySurface.render(resolved.req)).toEqual({
        labels: ["FIRST", "SECOND", "THIRD"],
        openIds: ["i1", "i3"],
        summary: { total: 3, open: 2, activeFilter: "all" },
      });

      // Local state mutation updates View.make derived view & View.value with 0 server round-trips
      resolved.req.state.filters.set({ status: "closed", query: "" });
      expect(summarySurface.render(resolved.req)).toEqual({
        labels: ["SECOND"],
        openIds: ["i1", "i3"],
        summary: { total: 3, open: 2, activeFilter: "closed" },
      });

      // Bound refinement via View.make({ from: mountedView, ... })
      const boundRefined = View.make({
        from: mRel,
        filter: (row) => row.projectId === "p1",
      });
      expect(boundRefined.values().map((r) => r.id)).toEqual(["i1", "i2"]);

      boundRefined.dispose();
      resolved.dispose();
      mRel.dispose();
      mParam.dispose();
      mParamP2.dispose();
      mLow.dispose();
      await harness.dispose();
    });
  });

  describe("Action companion namespace", () => {
    it("supports Action.make, Action.implement, and Action.is end-to-end against createMemoryHarness", async () => {
      const archiveIssue = Action.make({
        name: "archiveIssue",
        input: Schema.Struct({ id: Schema.String, reason: Schema.String }),
        output: Schema.Struct({ archivedId: Schema.String, count: Schema.Number }),
        idempotent: true,
      });

      expect(Action.is(archiveIssue)).toBe(true);
      expect(Action.is({ name: "fake" })).toBe(false);
      expect(Action.is(null)).toBe(false);
      expect(archiveIssue.idempotent).toBe(true);

      const archiveCalls: Array<{ id: string; reason: string }> = [];
      const archiveImpl = Action.implement(archiveIssue, {
        authorize: ({ input }) => input.reason.length > 0,
        handler: async ({ input, server }) => {
          archiveCalls.push(input);
          server.update(issuesTable, input.id, {
            id: input.id,
            projectId: "p1",
            title: "Bug",
            status: "closed" as const,
          });
          return { archivedId: input.id, count: archiveCalls.length };
        },
      });

      const allIssues = View.make("action_issues", {
        from: { issues: issuesTable },
        query: (q, { issues }) =>
          q.from({ issues }).select(({ issues }) => ({
            id: issues.id,
            title: issues.title,
            status: issues.status,
          })),
      });

      const harness = createMemoryHarness({
        views: [allIssues],
        tables: [issuesTable],
        initialData: {
          issues: [{ id: "i1", projectId: "p1", title: "Bug", status: "open" }],
        },
        server: {
          actions: [archiveImpl],
        },
      });

      const mounted = harness.client.mount(allIssues);
      await harness.flush();
      expect(mounted.value("i1")?.status).toBe("open");

      const res = await harness.client.action(archiveIssue, {
        id: "i1",
        reason: "duplicate",
      });
      await harness.flush();

      expect(res).toEqual({ archivedId: "i1", count: 1 });
      expect(archiveCalls).toEqual([{ id: "i1", reason: "duplicate" }]);
      expect(mounted.value("i1")?.status).toBe("closed");

      mounted.dispose();
      await harness.dispose();
    });
  });

  describe("Fragment companion namespace", () => {
    it("supports Fragment.make, Fragment.include, and Fragment.is end-to-end", async () => {
      const CommentFragment = Fragment.make(commentsTable, {
        id: true,
        body: true,
      });

      const IssueCardFragment = Fragment.make(issuesTable, {
        id: true,
        title: true,
        comments: Fragment.include(CommentFragment, {
          on: (issue, comment) => eq(comment.issueId, issue.id),
          orderBy: (comment) => comment.id,
        }),
      });

      expect(Fragment.is(CommentFragment)).toBe(true);
      expect(Fragment.is(IssueCardFragment)).toBe(true);
      expect(Fragment.is({})).toBe(false);

      const issuesWithComments = View.make("frag_issues_with_comments", {
        from: IssueCardFragment.tables,
        query: (q, t) =>
          q
            .from({ issues: t.issues })
            .select(({ issues }) => IssueCardFragment.select(q, issues, t)),
      });

      const harness = createMemoryHarness({
        views: [issuesWithComments],
        tables: [issuesTable, commentsTable],
        initialData: {
          issues: [{ id: "i1", projectId: "p1", title: "Ship aliases", status: "open" }],
          comments: [
            { id: "c1", issueId: "i1", body: "Looks great" },
            { id: "c2", issueId: "i1", body: "Ship it" },
          ],
        },
      });

      const mounted = harness.client.mount(issuesWithComments);
      await harness.flush();

      const row = mounted.value("i1");
      expect(row).toBeDefined();
      expect(row!.title).toBe("Ship aliases");

      const commentBodies = row!.comments
        .keys()
        .map((k) => {
          const e = row!.comments.get(k);
          return e && e._tag === "Success" ? e.value.body : undefined;
        })
        .filter(Boolean);
      expect(commentBodies).toEqual(["Looks great", "Ship it"]);

      const masked = IssueCardFragment.mask(row!, { strict: true });
      expect(Object.keys(masked).sort()).toEqual(["comments", "id", "title"]);

      mounted.dispose();
      await harness.dispose();
    });
  });
});
