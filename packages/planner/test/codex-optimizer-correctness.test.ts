import { describe, expect, it } from "vitest";
import {
  analyzeApplication,
  diffGraphs,
  optimizeApplication,
} from "../src/compiler.js";

describe("Codex Reviewer 5 — Whole-App Query Optimizer & Compiler Correctness (P1-41..P1-48)", () => {
  // --------------------------------------------------------------------------
  // P1-41 — Predicate normalization preserves string/template/regex literals
  // --------------------------------------------------------------------------
  describe("P1-41: Predicate normalization does not collapse whitespace inside literals or rewrite non-identifiers", () => {
    it("does not merge views whose string or template literal predicates differ only in internal whitespace", () => {
      const graph = analyzeApplication({
        entry: "src/app.ts",
        files: {
          "src/app.ts": `
            import { table, view, defineSurface, eq } from "@doeixd/uivm/client";
            import { defineRoute, defineRouter } from "@doeixd/uivm/router";

            export const issues = table("issues", {
              fields: {
                id: "string",
                title: "string",
                status: "string",
              },
            });

            export const doubleSpaceIssues = view("doubleSpaceIssues", {
              from: { issues },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .where(({ issues: i }) => eq(i.title, "a  b"))
                  .orderBy(({ issues: i }) => i.id),
            });

            export const singleSpaceIssues = view("singleSpaceIssues", {
              from: { issues },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .where(({ issues: i }) => eq(i.title, "a b"))
                  .orderBy(({ issues: i }) => i.id),
            });

            export const tplDoubleSpace = view("tplDoubleSpace", {
              from: { issues },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .where(({ issues: i }) => eq(i.status, \`x  y\`))
                  .orderBy(({ issues: i }) => i.id),
            });

            export const tplSingleSpace = view("tplSingleSpace", {
              from: { issues },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .where(({ issues: i }) => eq(i.status, \`x y\`))
                  .orderBy(({ issues: i }) => i.id),
            });

            export const Page = defineSurface(
              {
                views: {
                  a: doubleSpaceIssues,
                  b: singleSpaceIssues,
                  c: tplDoubleSpace,
                  d: tplSingleSpace,
                },
              },
              (req) => [
                req.views.a.map((r) => r.title),
                req.views.b.map((r) => r.title),
                req.views.c.map((r) => r.status),
                req.views.d.map((r) => r.status),
              ],
            );

            export const routes = [
              defineRoute({
                id: "home",
                path: "/",
                views: [doubleSpaceIssues, singleSpaceIssues, tplDoubleSpace, tplSingleSpace],
                surface: Page,
              }),
            ];
            export const router = defineRouter({ routes });
          `,
        },
      });

      const res = optimizeApplication({ graph });
      expect(res.report.mergedCuts).toHaveLength(0);
      expect(res.bundle.views["doubleSpaceIssues"]?.mergedInto).toBeUndefined();
      expect(res.bundle.views["singleSpaceIssues"]?.mergedInto).toBeUndefined();
      expect(res.bundle.views["tplDoubleSpace"]?.mergedInto).toBeUndefined();
      expect(res.bundle.views["tplSingleSpace"]?.mergedInto).toBeUndefined();
    });

    it("does not substitute alias identifiers inside string literals or property names, while still merging formatting/comment-only differences", () => {
      const graph = analyzeApplication({
        entry: "src/app.ts",
        files: {
          "src/app.ts": `
            import { table, view, defineSurface, eq } from "@doeixd/uivm/client";
            import { defineRoute, defineRouter } from "@doeixd/uivm/router";

            export const issues = table("issues", {
              fields: {
                id: "string",
                title: "string",
                status: "string",
              },
            });

            // Literal contains alias text "i.title" vs "x.title" -> DISTINCT semantics!
            export const literalAliasI = view("literalAliasI", {
              from: { issues },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .where(({ issues: i }) => eq(i.title, "i.title"))
                  .orderBy(({ issues: i }) => i.id),
            });

            export const literalAliasX = view("literalAliasX", {
              from: { issues },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .where(({ issues: x }) => eq(x.title, "x.title"))
                  .orderBy(({ issues: x }) => x.id),
            });

            // Identical string literal "a  b" with different whitespace & comments OUTSIDE the literal -> CAN merge!
            export const formattedA = view("formattedA", {
              from: { issues },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .where(({ issues: i }) => eq(i.status, /* keep exact spacing */ "a  b"))
                  .orderBy(({ issues: i }) => i.id),
            });

            export const formattedB = view("formattedB", {
              from: { issues },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .where(({ issues: row }) => eq( row.status , "a  b" ))
                  .orderBy(({ issues: row }) => row.id),
            });

            export const Page = defineSurface(
              { views: { a: literalAliasI, b: literalAliasX, c: formattedA, d: formattedB } },
              (req) => [
                req.views.a.map((r) => r.title),
                req.views.b.map((r) => r.title),
                req.views.c.map((r) => r.status),
                req.views.d.map((r) => r.status),
              ],
            );

            export const routes = [
              defineRoute({
                id: "home",
                path: "/",
                views: [literalAliasI, literalAliasX, formattedA, formattedB],
                surface: Page,
              }),
            ];
            export const router = defineRouter({ routes });
          `,
        },
      });

      const res = optimizeApplication({ graph });
      // literalAliasI and literalAliasX MUST NOT merge
      expect(res.bundle.views["literalAliasI"]?.mergedInto).toBeUndefined();
      expect(res.bundle.views["literalAliasX"]?.mergedInto).toBeUndefined();
      // formattedA and formattedB SHOULD merge into 1 physical cut
      expect(res.report.mergedCuts).toHaveLength(1);
      expect(res.report.mergedCuts[0]!.logicalViews).toEqual(["formattedA", "formattedB"]);
    });
  });

  // --------------------------------------------------------------------------
  // P1-42 — Dynamic .limit(N) is distinct from absent & static limits
  // --------------------------------------------------------------------------
  describe("P1-42: Dynamic .limit(...) is never treated as unlimited", () => {
    it("distinguishes absent, static, and dynamic limits in metadata and disables subsumption when any view has a dynamic limit", () => {
      const graph = analyzeApplication({
        entry: "src/app.ts",
        files: {
          "src/app.ts": `
            import { table, view, defineDerivedView, defineSurface, eq } from "@doeixd/uivm/client";
            import { defineRoute, defineRouter } from "@doeixd/uivm/router";

            export const issues = table("issues", {
              fields: {
                id: "string",
                title: "string",
                status: "string",
              },
            });

            export const dynamicLimited = view("dynamicLimited", {
              from: { issues },
              params: { pageSize: param.number() },
              query: (q, t, p) =>
                q.from({ issues: t.issues })
                  .orderBy(({ issues: i }) => i.id)
                  .limit(p.pageSize),
            });

            export const dynamicLimitedOpen = view("dynamicLimitedOpen", {
              from: { issues },
              params: { pageSize: param.number() },
              query: (q, t, p) =>
                q.from({ issues: t.issues })
                  .where(({ issues: i }) => eq(i.status, "open"))
                  .orderBy(({ issues: i }) => i.id)
                  .limit(p.pageSize),
            });

            export const unlimitedSameParams = view("unlimitedSameParams", {
              from: { issues },
              params: { pageSize: param.number() },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .orderBy(({ issues: i }) => i.id),
            });

            export const staticLimited = view("staticLimited", {
              from: { issues },
              params: { pageSize: param.number() },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .orderBy(({ issues: i }) => i.id)
                  .limit(10),
            });

            export const filteredDynamic = defineDerivedView({
              name: "filteredDynamic",
              from: dynamicLimited,
              filter: (row) => row.status === "open",
            });

            export const Page = defineSurface(
              {
                views: {
                  dyn: dynamicLimited,
                  dynOpen: dynamicLimitedOpen,
                  unlim: unlimitedSameParams,
                  stat: staticLimited,
                },
              },
              (req) => [
                req.views.dyn.map((r) => r.title),
                req.views.dynOpen.map((r) => r.title),
                req.views.unlim.map((r) => r.title),
                req.views.stat.map((r) => r.title),
              ],
            );

            export const routes = [
              defineRoute({
                id: "home",
                path: "/",
                views: [dynamicLimited, dynamicLimitedOpen, unlimitedSameParams, staticLimited],
                surface: Page,
              }),
            ];
            export const router = defineRouter({ routes });
          `,
        },
      });

      const dynNode = graph.nodes.find((n) => n.name === "dynamicLimited");
      const unlimNode = graph.nodes.find((n) => n.name === "unlimitedSameParams");
      const statNode = graph.nodes.find((n) => n.name === "staticLimited");

      expect(dynNode?.metadata.limit).toBeUndefined();
      expect(dynNode?.metadata.limitKind).toBe("dynamic");
      expect(dynNode?.metadata.hasDynamicLimit).toBe(true);
      expect(dynNode?.metadata.dynamicLimitExpr).toBe("p.pageSize");

      expect(unlimNode?.metadata.limit).toBeUndefined();
      expect(unlimNode?.metadata.limitKind).toBe("none");
      expect(unlimNode?.metadata.hasDynamicLimit).toBeUndefined();

      expect(statNode?.metadata.limit).toBe(10);
      expect(statNode?.metadata.limitKind).toBe("static");
      expect(statNode?.metadata.hasDynamicLimit).toBeUndefined();

      // UIVM201 must still warn on client filter after dynamic .limit(...)
      expect(
        graph.diagnostics.some(
          (d) => d.code === "UIVM201" && d.evidence.parentView === "dynamicLimited",
        ),
      ).toBe(true);

      const res = optimizeApplication({ graph });
      // Neither dynamicLimited nor dynamicLimitedOpen may participate in any merged cut
      for (const mc of res.report.mergedCuts) {
        expect(mc.logicalViews).not.toContain("dynamicLimited");
        expect(mc.logicalViews).not.toContain("dynamicLimitedOpen");
      }
      expect(res.bundle.views["dynamicLimited"]?.mergedInto).toBeUndefined();
      expect(res.bundle.views["dynamicLimitedOpen"]?.mergedInto).toBeUndefined();
    });
  });

  // --------------------------------------------------------------------------
  // P1-43 — Incompatible limited orders are never merged
  // --------------------------------------------------------------------------
  describe("P1-43: Equivalent ordering is required whenever bounded by a limit", () => {
    it("refuses merging unordered .limit(10) with .orderBy(title).limit(10) or conflicting orders/directions", () => {
      const graph = analyzeApplication({
        entry: "src/app.ts",
        files: {
          "src/app.ts": `
            import { table, view, defineSurface } from "@doeixd/uivm/client";
            import { defineRoute, defineRouter } from "@doeixd/uivm/router";

            export const issues = table("issues", {
              fields: {
                id: "string",
                title: "string",
                createdAt: "number",
              },
            });

            export const unorderedTop10 = view("unorderedTop10", {
              from: { issues },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .limit(10),
            });

            export const byTitleAscTop10 = view("byTitleAscTop10", {
              from: { issues },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .orderBy(({ issues: i }) => i.title, "asc")
                  .limit(10),
            });

            export const byTitleDescTop10 = view("byTitleDescTop10", {
              from: { issues },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .orderBy(({ issues: i }) => i.title, "desc")
                  .limit(10),
            });

            export const byCreatedTop10 = view("byCreatedTop10", {
              from: { issues },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .orderBy(({ issues: i }) => i.createdAt)
                  .limit(10),
            });

            export const Page = defineSurface(
              {
                views: {
                  u: unorderedTop10,
                  ta: byTitleAscTop10,
                  td: byTitleDescTop10,
                  c: byCreatedTop10,
                },
              },
              (req) => [
                req.views.u.map((r) => r.title),
                req.views.ta.map((r) => r.title),
                req.views.td.map((r) => r.title),
                req.views.c.map((r) => r.createdAt),
              ],
            );

            export const routes = [
              defineRoute({
                id: "home",
                path: "/",
                views: [unorderedTop10, byTitleAscTop10, byTitleDescTop10, byCreatedTop10],
                surface: Page,
              }),
            ];
            export const router = defineRouter({ routes });
          `,
        },
      });

      const res = optimizeApplication({ graph });
      expect(res.report.mergedCuts).toHaveLength(0);
    });

    it("still merges limited views when effective ordering is identical (limit(20) subsumes limit(10))", () => {
      const graph = analyzeApplication({
        entry: "src/app.ts",
        files: {
          "src/app.ts": `
            import { table, view, defineSurface } from "@doeixd/uivm/client";
            import { defineRoute, defineRouter } from "@doeixd/uivm/router";

            export const issues = table("issues", {
              fields: { id: "string", title: "string" },
            });

            export const top20 = view("top20", {
              from: { issues },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .orderBy(({ issues: i }) => i.title)
                  .limit(20),
            });

            export const top10 = view("top10", {
              from: { issues },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .orderBy(({ issues: x }) => x.title)
                  .limit(10),
            });

            export const Page = defineSurface(
              { views: { a: top20, b: top10 } },
              (req) => [req.views.a.map((r) => r.title), req.views.b.map((r) => r.title)],
            );

            export const routes = [
              defineRoute({ id: "home", path: "/", views: [top20, top10], surface: Page }),
            ];
            export const router = defineRouter({ routes });
          `,
        },
      });

      const res = optimizeApplication({ graph });
      expect(res.report.mergedCuts).toHaveLength(1);
      expect(res.report.mergedCuts[0]!.physicalCutName).toBe("top20");
      expect(res.report.mergedCuts[0]!.subsumedViews).toEqual(["top10"]);
      expect(res.report.mergedCuts[0]!.maxLimit).toBe(20);
      expect(res.report.mergedCuts[0]!.clientRefinements["top10"]?.limit).toBe(10);
    });
  });

  // --------------------------------------------------------------------------
  // P1-44 — Projection changes produce distinct view & graph fingerprints
  // --------------------------------------------------------------------------
  describe("P1-44: Projection changes alter both view and graph fingerprints", () => {
    it("changes fingerprints when output alias maps to a different column or swapped columns, while staying stable across comment/line moves", () => {
      const makeSrc = (selectBody: string, prefixComment = "") => `
        ${prefixComment}
        import { table, view } from "@doeixd/uivm/client";

        export const issues = table("issues", {
          fields: { id: "string", title: "string", status: "string" },
        });

        export const listIssues = view("listIssues", {
          from: { issues },
          query: (q, t) =>
            q.from({ issues: t.issues })
              .select(({ issues }) => (${selectBody})),
        });
      `;

      const gTitle = analyzeApplication({
        entry: "src/app.ts",
        files: { "src/app.ts": makeSrc("{ id: issues.id, x: issues.title }") },
      });
      const gTitleShifted = analyzeApplication({
        entry: "src/app.ts",
        files: { "src/app.ts": makeSrc("{ id: issues.id, x: issues.title }", "\n// moved down\n\n") },
      });
      const gStatus = analyzeApplication({
        entry: "src/app.ts",
        files: { "src/app.ts": makeSrc("{ id: issues.id, x: issues.status }") },
      });
      const gSwap1 = analyzeApplication({
        entry: "src/app.ts",
        files: { "src/app.ts": makeSrc("{ id: issues.id, a: issues.title, b: issues.status }") },
      });
      const gSwap2 = analyzeApplication({
        entry: "src/app.ts",
        files: { "src/app.ts": makeSrc("{ id: issues.id, a: issues.status, b: issues.title }") },
      });

      const vTitle = gTitle.nodes.find((n) => n.name === "listIssues")!;
      const vTitleShifted = gTitleShifted.nodes.find((n) => n.name === "listIssues")!;
      const vStatus = gStatus.nodes.find((n) => n.name === "listIssues")!;
      const vSwap1 = gSwap1.nodes.find((n) => n.name === "listIssues")!;
      const vSwap2 = gSwap2.nodes.find((n) => n.name === "listIssues")!;

      // Whitespace/comment/line shift preserves fingerprint
      expect(vTitle.fingerprint).toBe(vTitleShifted.fingerprint);
      expect(gTitle.fingerprint).toBe(gTitleShifted.fingerprint);

      // Changing x: issues.title -> x: issues.status MUST change both view & graph fingerprint
      expect(vTitle.fingerprint).not.toBe(vStatus.fingerprint);
      expect(gTitle.fingerprint).not.toBe(gStatus.fingerprint);

      // Swapping a/b column bindings MUST change both view & graph fingerprint
      expect(vSwap1.fingerprint).not.toBe(vSwap2.fingerprint);
      expect(gSwap1.fingerprint).not.toBe(gSwap2.fingerprint);

      // diffGraphs must report the projection change
      const diff = diffGraphs(gTitle, gStatus);
      expect(diff.changedViews.map((v) => v.name)).toContain("listIssues");
    });
  });

  // --------------------------------------------------------------------------
  // P1-45 — Joins with different ON predicates / aliases stay distinct
  // --------------------------------------------------------------------------
  describe("P1-45: Join descriptors preserve canonical ON predicates and alias bindings", () => {
    it("distinguishes same-named columns on different joined sources", () => {
      const graph = analyzeApplication({
        entry: "app.ts",
        files: { "app.ts": `
          import { table, view, eq } from "@doeixd/uivm/client";
          import { defineRoute, defineRouter } from "@doeixd/uivm/router";
          const issues = table("issues", { fields: { id: "string", userId: "string" } });
          const users = table("users", { fields: { id: "string" } });
          ${["issues", "users"].map((source, i) => `
            export const v${i} = view("v${i}", {
              from: { issues, users },
              query: (q, t) => q.from({ issues: t.issues })
                .innerJoin({ users: t.users }, ({ issues, users }) => eq(issues.userId, users.id))
                .where(({ ${source}: x }) => eq(x.id, "a")),
            });
          `).join("")}
          export const routes = [defineRoute({ id: "home", path: "/", views: [v0, v1] })];
          export const router = defineRouter({ routes });
        ` },
      });
      const { report } = optimizeApplication({ graph });
      expect(report.totalViews).toBe(2);
      expect(report.mergedCuts).toHaveLength(0);
    });

    it("produces distinct join descriptors, distinct fingerprints, and refuses merging when join ON predicates or aliases differ", () => {
      const makeSingle = (joinLine: string) => `
        import { table, view, eq } from "@doeixd/uivm/client";

        export const issues = table("issues", {
          fields: { id: "string", authorId: "string", assigneeId: "string", title: "string" },
        });
        export const users = table("users", {
          fields: { id: "string", name: "string" },
        });

        export const issueUsers = view("issueUsers", {
          from: { issues, users },
          query: (q, t) =>
            q.from({ issues: t.issues })
              ${joinLine}
              .orderBy(({ issues: i }) => i.id),
        });
      `;

      const gAuthor = analyzeApplication({
        entry: "src/app.ts",
        files: {
          "src/app.ts": makeSingle(
            `.leftJoin({ author: t.users }, ({ issues: i, author: a }) => eq(i.authorId, a.id))`,
          ),
        },
      });
      const gAuthorRenamedLocal = analyzeApplication({
        entry: "src/app.ts",
        files: {
          "src/app.ts": makeSingle(
            `.leftJoin({ author: t.users }, ({ issues: x, author: y }) => eq(x.authorId, y.id))`,
          ),
        },
      });
      const gAssigneeOn = analyzeApplication({
        entry: "src/app.ts",
        files: {
          "src/app.ts": makeSingle(
            `.leftJoin({ author: t.users }, ({ issues: i, author: a }) => eq(i.assigneeId, a.id))`,
          ),
        },
      });
      const gDifferentAlias = analyzeApplication({
        entry: "src/app.ts",
        files: {
          "src/app.ts": makeSingle(
            `.leftJoin({ assignee: t.users }, ({ issues: i, assignee: a }) => eq(i.authorId, a.id))`,
          ),
        },
      });

      const nAuthor = gAuthor.nodes.find((n) => n.name === "issueUsers")!;
      const nAuthorRenamed = gAuthorRenamedLocal.nodes.find((n) => n.name === "issueUsers")!;
      const nAssigneeOn = gAssigneeOn.nodes.find((n) => n.name === "issueUsers")!;
      const nDiffAlias = gDifferentAlias.nodes.find((n) => n.name === "issueUsers")!;

      // Canonical join descriptors match across callback-local renames
      expect(nAuthor.metadata.joinDescriptors).toEqual(nAuthorRenamed.metadata.joinDescriptors);
      // Different ON predicate -> distinct descriptor & fingerprint
      expect(nAuthor.metadata.joinDescriptors).not.toEqual(nAssigneeOn.metadata.joinDescriptors);
      expect(nAuthor.fingerprint).not.toBe(nAssigneeOn.fingerprint);
      expect(gAuthor.fingerprint).not.toBe(gAssigneeOn.fingerprint);
      // Different alias binding -> distinct descriptor & fingerprint
      expect(nAuthor.metadata.joinDescriptors).not.toEqual(nDiffAlias.metadata.joinDescriptors);
      expect(nAuthor.fingerprint).not.toBe(nDiffAlias.fingerprint);

      // Co-mounted views with different join ON predicates must NEVER merge
      const coMounted = analyzeApplication({
        entry: "src/app.ts",
        files: {
          "src/app.ts": `
            import { table, view, defineSurface, eq } from "@doeixd/uivm/client";
            import { defineRoute, defineRouter } from "@doeixd/uivm/router";

            export const issues = table("issues", {
              fields: { id: "string", authorId: "string", assigneeId: "string", title: "string" },
            });
            export const users = table("users", {
              fields: { id: "string", name: "string" },
            });

            export const byAuthor = view("byAuthor", {
              from: { issues, users },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .leftJoin({ person: t.users }, ({ issues: i, person: u }) => eq(i.authorId, u.id))
                  .orderBy(({ issues: i }) => i.id),
            });

            export const byAssignee = view("byAssignee", {
              from: { issues, users },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .leftJoin({ person: t.users }, ({ issues: i, person: u }) => eq(i.assigneeId, u.id))
                  .orderBy(({ issues: i }) => i.id),
            });

            export const Page = defineSurface(
              { views: { a: byAuthor, b: byAssignee } },
              (req) => [req.views.a.map((r) => r.title), req.views.b.map((r) => r.title)],
            );

            export const routes = [
              defineRoute({ id: "home", path: "/", views: [byAuthor, byAssignee], surface: Page }),
            ];
            export const router = defineRouter({ routes });
          `,
        },
      });

      const res = optimizeApplication({ graph: coMounted });
      expect(res.report.mergedCuts).toHaveLength(0);
    });
  });

  // --------------------------------------------------------------------------
  // P1-46 — Merge compatibility compares includes
  // --------------------------------------------------------------------------
  describe("P1-46: Views requiring relation includes never merge into views omitting or altering them", () => {
    it("refuses merging a view with comments include into a view without that include (or with different include limit)", () => {
      const graph = analyzeApplication({
        entry: "src/app.ts",
        files: {
          "src/app.ts": `
            import { table, view, defineSurface, include, eq } from "@doeixd/uivm/client";
            import { defineRoute, defineRouter } from "@doeixd/uivm/router";

            export const issues = table("issues", {
              fields: { id: "string", title: "string", status: "string" },
            });
            export const comments = table("comments", {
              fields: { id: "string", issueId: "string", body: "string" },
            });

            export const plainIssues = view("plainIssues", {
              from: { issues },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .orderBy(({ issues: i }) => i.id),
            });

            export const issuesWithComments = view("issuesWithComments", {
              from: { issues, comments },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .orderBy(({ issues: i }) => i.id)
                  .select(({ issues: i }) => ({
                    id: i.id,
                    title: i.title,
                    comments: include({
                      on: (parent, child) => eq(child.issueId, parent.id),
                      limit: 5,
                    }),
                  })),
            });

            export const issuesWithMoreComments = view("issuesWithMoreComments", {
              from: { issues, comments },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .orderBy(({ issues: i }) => i.id)
                  .select(({ issues: i }) => ({
                    id: i.id,
                    title: i.title,
                    comments: include({
                      on: (parent, child) => eq(child.issueId, parent.id),
                      limit: 20,
                    }),
                  })),
            });

            export const Page = defineSurface(
              {
                views: {
                  plain: plainIssues,
                  withFive: issuesWithComments,
                  withTwenty: issuesWithMoreComments,
                },
              },
              (req) => [
                req.views.plain.map((r) => r.title),
                req.views.withFive.map((r) => [r.title, r.comments.map((c) => c.body)]),
                req.views.withTwenty.map((r) => [r.title, r.comments.map((c) => c.body)]),
              ],
            );

            export const routes = [
              defineRoute({
                id: "home",
                path: "/",
                views: [plainIssues, issuesWithComments, issuesWithMoreComments],
                surface: Page,
              }),
            ];
            export const router = defineRouter({ routes });
          `,
        },
      });

      const res = optimizeApplication({ graph });
      expect(res.report.mergedCuts).toHaveLength(0);
      expect(res.bundle.views["issuesWithComments"]?.mergedInto).toBeUndefined();
      expect(res.bundle.views["issuesWithMoreComments"]?.mergedInto).toBeUndefined();
    });
  });

  // --------------------------------------------------------------------------
  // P1-47 — Root table is recorded from .from(), not sorted table names
  // --------------------------------------------------------------------------
  describe("P1-47: Root table preserves original .from() table rather than alphabetical sort", () => {
    it("identifies tasks as rootTable even when joined table assignees sorts alphabetically before tasks", () => {
      const graph = analyzeApplication({
        entry: "src/app.ts",
        files: {
          "src/app.ts": `
            import { table, view, defineSurface, eq } from "@doeixd/uivm/client";
            import { defineRoute, defineRouter } from "@doeixd/uivm/router";

            export const assignees = table("assignees", {
              fields: { id: "string", name: "string" },
            });
            export const tasks = table("tasks", {
              fields: { id: "string", assigneeId: "string", title: "string" },
            });

            export const tasksWithAssignee = view("tasksWithAssignee", {
              from: { assignees, tasks },
              query: (q, t) =>
                q.from({ tasks: t.tasks })
                  .leftJoin({ assignees: t.assignees }, ({ tasks: tk, assignees: a }) =>
                    eq(tk.assigneeId, a.id),
                  )
                  .orderBy(({ tasks: tk }) => tk.id),
            });

            export const assigneesWithTasks = view("assigneesWithTasks", {
              from: { assignees, tasks },
              query: (q, t) =>
                q.from({ assignees: t.assignees })
                  .leftJoin({ tasks: t.tasks }, ({ assignees: a, tasks: tk }) =>
                    eq(tk.assigneeId, a.id),
                  )
                  .orderBy(({ assignees: a }) => a.id),
            });

            export const Page = defineSurface(
              { views: { a: tasksWithAssignee, b: assigneesWithTasks } },
              (req) => [req.views.a.map((r) => r.title), req.views.b.map((r) => r.name)],
            );

            export const routes = [
              defineRoute({
                id: "home",
                path: "/",
                views: [tasksWithAssignee, assigneesWithTasks],
                surface: Page,
              }),
            ];
            export const router = defineRouter({ routes });
          `,
        },
      });

      const tasksView = graph.nodes.find((n) => n.name === "tasksWithAssignee")!;
      const assigneesView = graph.nodes.find((n) => n.name === "assigneesWithTasks")!;

      expect(tasksView.metadata.rootTable).toBe("tasks");
      expect(assigneesView.metadata.rootTable).toBe("assignees");

      const res = optimizeApplication({ graph });
      expect(res.report.views["tasksWithAssignee"]?.rootTable).toBe("tasks");
      expect(res.report.views["assigneesWithTasks"]?.rootTable).toBe("assignees");
      expect(res.report.mergedCuts).toHaveLength(0);
    });
  });

  // --------------------------------------------------------------------------
  // P1-48 — Residual refinement predicates must be provably client-executable
  // --------------------------------------------------------------------------
  describe("P1-48: Subsumption falls back conservatively when extra predicates are not client-executable", () => {
    it("refuses subsumption for non-IR predicates, private-column predicates, omitted closed-projection columns, and aliased columns", () => {
      const graph = analyzeApplication({
        entry: "src/app.ts",
        files: {
          "src/app.ts": `
            import { table, view, defineSurface, eq, like, gt } from "@doeixd/uivm/client";
            import { defineRoute, defineRouter } from "@doeixd/uivm/router";

            export const issues = table("issues", {
              publish: {
                private: ["secretFlag"],
              },
              fields: {
                id: "string",
                title: "string",
                status: "string",
                priority: "number",
                severity: "number",
                secretFlag: { type: "boolean", private: true },
              },
            });

            // 1. Base unlimited view without closed select
            export const allIssues = view("allIssues", {
              from: { issues },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .orderBy(({ issues: i }) => i.id),
            });

            // 1a. Non-IR predicate (like) -> NOT client-executable -> must NOT merge
            export const searchIssues = view("searchIssues", {
              from: { issues },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .where(({ issues: i }) => like(i.title, "%urgent%"))
                  .orderBy(({ issues: i }) => i.id),
            });

            // 1b. Column-to-column comparison (non-IR) -> must NOT merge
            export const highPriorityVsSeverity = view("highPriorityVsSeverity", {
              from: { issues },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .where(({ issues: i }) => gt(i.priority, i.severity))
                  .orderBy(({ issues: i }) => i.id),
            });

            // 1c. Predicate over PRIVATE column -> stripped from wire -> must NOT merge
            export const secretIssues = view("secretIssues", {
              from: { issues },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .where(({ issues: i }) => eq(i.secretFlag, true))
                  .orderBy(({ issues: i }) => i.id),
            });

            // 1d. Valid IR predicate over visible column -> CAN safely merge!
            export const openIssues = view("openIssues", {
              from: { issues },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .where(({ issues: i }) => eq(i.status, "open"))
                  .orderBy(({ issues: i }) => i.id),
            });

            export const Page1 = defineSurface(
              {
                views: {
                  all: allIssues,
                  search: searchIssues,
                  cmp: highPriorityVsSeverity,
                  sec: secretIssues,
                  open: openIssues,
                },
              },
              (req) => [
                req.views.all.map((r) => r.title),
                req.views.search.map((r) => r.title),
                req.views.cmp.map((r) => r.title),
                req.views.sec.map((r) => r.title),
                req.views.open.map((r) => r.title),
              ],
            );

            export const routes = [
              defineRoute({
                id: "r1",
                path: "/r1",
                views: [allIssues, searchIssues, highPriorityVsSeverity, secretIssues, openIssues],
                surface: Page1,
              }),
            ];
            export const router = defineRouter({ routes });
          `,
        },
      });

      const res = optimizeApplication({ graph });
      expect(res.report.mergedCuts).toHaveLength(1);
      const mc = res.report.mergedCuts[0]!;
      expect(mc.physicalCutName).toBe("allIssues");
      expect(mc.subsumedViews).toEqual(["openIssues"]);
      expect(mc.clientRefinements["openIssues"]?.filterPredicate).toEqual({
        op: "eq",
        field: "status",
        value: "open",
      });

      // Unsafe residual predicates must remain separate cuts
      expect(res.bundle.views["searchIssues"]?.mergedInto).toBeUndefined();
      expect(res.bundle.views["highPriorityVsSeverity"]?.mergedInto).toBeUndefined();
      expect(res.bundle.views["secretIssues"]?.mergedInto).toBeUndefined();
    });

    it("refuses subsumption when physical view's closed .select() omits or aliases the residual predicate column", () => {
      const graph = analyzeApplication({
        entry: "src/app.ts",
        files: {
          "src/app.ts": `
            import { table, view, defineSurface, eq } from "@doeixd/uivm/client";
            import { defineRoute, defineRouter } from "@doeixd/uivm/router";

            export const issues = table("issues", {
              fields: { id: "string", title: "string", status: "string" },
            });

            // Closed projection omits \`status\`
            export const titlesOnly = view("titlesOnly", {
              from: { issues },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .select(({ issues: i }) => ({ id: i.id, title: i.title }))
                  .orderBy(({ issues: i }) => i.id),
            });

            export const openTitlesOnly = view("openTitlesOnly", {
              from: { issues },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .where(({ issues: i }) => eq(i.status, "open"))
                  .select(({ issues: i }) => ({ id: i.id, title: i.title }))
                  .orderBy(({ issues: i }) => i.id),
            });

            // Closed projection aliases \`status: i.title\` (wrong source column for residual eq(i.status, "open")!)
            export const aliasedStatus = view("aliasedStatus", {
              from: { issues },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .select(({ issues: i }) => ({ id: i.id, status: i.title }))
                  .orderBy(({ issues: i }) => i.id),
            });

            export const openAliasedStatus = view("openAliasedStatus", {
              from: { issues },
              query: (q, t) =>
                q.from({ issues: t.issues })
                  .where(({ issues: i }) => eq(i.status, "open"))
                  .select(({ issues: i }) => ({ id: i.id, status: i.title }))
                  .orderBy(({ issues: i }) => i.id),
            });

            export const Page = defineSurface(
              {
                views: {
                  t: titlesOnly,
                  ot: openTitlesOnly,
                  a: aliasedStatus,
                  oa: openAliasedStatus,
                },
              },
              (req) => [
                req.views.t.map((r) => r.title),
                req.views.ot.map((r) => r.title),
                req.views.a.map((r) => r.status),
                req.views.oa.map((r) => r.status),
              ],
            );

            export const routes = [
              defineRoute({
                id: "r2",
                path: "/r2",
                views: [titlesOnly, openTitlesOnly, aliasedStatus, openAliasedStatus],
                surface: Page,
              }),
            ];
            export const router = defineRouter({ routes });
          `,
        },
      });

      const res = optimizeApplication({ graph });
      expect(res.report.mergedCuts).toHaveLength(0);
      expect(res.bundle.views["openTitlesOnly"]?.mergedInto).toBeUndefined();
      expect(res.bundle.views["openAliasedStatus"]?.mergedInto).toBeUndefined();
    });
  });
});
