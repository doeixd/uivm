import { describe, expect, it } from "vitest";
import { AsyncResult, isIvmConflictError, stringifyDeltaFrame } from "@doeixd/uivm-core";
import {
  BasicIndex,
  createLiveQueryCollection,
  type Collection,
} from "@tanstack/db";
import {
  analyzeApplication,
  buildCompiledPlanBundle,
  compileApplication,
  optimizeApplication,
  runUivmCli,
  type CompiledPlanBundle,
  type FieldDemand,
} from "../src/compiler.js";
import {
  cleanRow,
  createClient,
  createInMemoryTransport,
  createLocalCollection,
  createServer,
  createSqlitePersistence,
  dehydrateCut,
  defineView,
  eq,
  gt,
  hydrateClient,
  include,
  localSingleton,
  mergeCompiledProjectedColumns,
  safeCleanupCollection,
  selectColumnsForView,
  table,
  type SqliteSyncLike,
  type Table,
  type ViewDef,
} from "../src/index.js";

// ============================================================================
// Helpers for Differential Oracle Tests
// ============================================================================

function normalizeRow(raw: Record<string, any>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(raw).sort()) {
    if (key.startsWith("$")) continue;
    const val = raw[key];
    if (val && typeof val === "object") {
      if (
        typeof val.keys === "function" &&
        typeof val.get === "function" &&
        typeof val.subscribe === "function"
      ) {
        const children: unknown[] = [];
        for (const ck of val.keys()) {
          const ce = val.get(ck);
          if (ce && AsyncResult.isSuccess(ce)) {
            children.push(normalizeRow(ce.value as Record<string, any>));
          }
        }
        out[key] = children;
        continue;
      }
      if (typeof val.subscribeChanges === "function" && Array.isArray(val.toArray)) {
        out[key] = (val.toArray as Record<string, any>[]).map((r) => normalizeRow(cleanRow(r)));
        continue;
      }
    }
    out[key] = val;
  }
  return out;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ============================================================================
// Pass 1: Fixpoint Field Demand Propagation, Pruning & Conservative Widening
// ============================================================================

describe("Pass 1: Whole-App Fixpoint Field Demand Propagation & Projection Pruning", () => {
  it("propagates demands route -> surface -> derivedView -> view -> table, prunes heavy unused columns, and preserves mandatory columns", () => {
    const graph = analyzeApplication({
      entry: "src/app.ts",
      files: {
        "src/app.ts": `
          import { table, localSingleton, view, defineDerivedView, defineSurface, eq } from "@doeixd/uivm/client";
          import { defineRoute, defineRouter } from "@doeixd/uivm/router";

          export const issues = table("issues", {
            key: "id",
            versionColumn: "version",
            fields: {
              id: { type: "string", primaryKey: true },
              version: { type: "number" },
              projectId: { type: "string" },
              rank: { type: "number" },
              title: { type: "string" },
              status: { type: "string" },
              priority: { type: "number" },
              body: { type: "string" },
              internalNotes: { type: "string" },
            },
          });

          export const filters = localSingleton("filters", { search: "" });

          export const projectIssues = view("projectIssues", {
            from: { issues },
            params: { projectId: param.string() },
            query: (q, t, p) =>
              q.from({ issues: t.issues })
                .where(({ issues: i }) => eq(i.projectId, p.projectId))
                .orderBy(({ issues: i }) => i.rank),
          });

          export const searchedIssues = defineDerivedView({
            name: "searchedIssues",
            from: projectIssues,
            state: { filters },
            filter: (row, { filters: f }) => row.priority > 1 && row.title.includes(f.search),
          });

          export const IssuesPage = defineSurface(
            { views: { list: searchedIssues } },
            (req) => req.views.list.map((item) => item.title + ":" + item.status),
          );

          export const routes = [
            defineRoute({
              id: "issues",
              path: "/projects/:projectId/issues",
              views: [projectIssues],
              surface: IssuesPage,
            }),
          ];
          export const router = defineRouter({ routes });
        `,
      },
    });

    const result = optimizeApplication({ graph });
    const plan = result.report.views["projectIssues"]!;
    expect(plan).toBeDefined();
    expect(plan.widenedToStar).toBe(false);
    expect(plan.wireProjection).toBe("minimal");

    // Demanded (title, status, priority) UNION mandatory (id, version, projectId, rank)
    expect(plan.projectedColumns?.issues).toEqual([
      "id",
      "priority",
      "projectId",
      "rank",
      "status",
      "title",
      "version",
    ]);
    // Heavy unused columns MUST be pruned!
    expect(plan.prunedColumns?.issues).toEqual(["body", "internalNotes"]);
    expect(plan.prunedColumnCount).toBe(2);
    expect(plan.estimatedWireSavingsRatio).toBeGreaterThan(0.4);
    expect(result.diagnostics.filter((d) => d.code === "UIVM205")).toHaveLength(0);

    // SQL projections in bundle match
    expect(result.bundle.sqlProjections["projectIssues"]?.issues).toEqual(
      plan.projectedColumns?.issues,
    );
  });

  it("widens conservatively to '*' and emits UIVM205 naming the culprit consumer & sourceSpan on spread/dynamic/opaque reads", () => {
    const graph = analyzeApplication({
      entry: "src/opaque.ts",
      files: {
        "src/opaque.ts": `
          import { table, view, defineSurface } from "@doeixd/uivm/client";
          export const issues = table("issues", {
            fields: {
              id: { type: "string", primaryKey: true },
              title: { type: "string" },
              body: { type: "string" },
            },
          });
          export const allIssues = view("allIssues", {
            from: { issues },
            query: (q, t) => q.from({ issues: t.issues }),
          });
          export const LeakySurface = defineSurface(
            { views: { items: allIssues } },
            (req) => req.views.items.map((row) => ({ ...row })),
          );
        `,
      },
    });

    const res = optimizeApplication({ graph });
    const plan = res.report.views["allIssues"]!;
    expect(plan.widenedToStar).toBe(true);
    expect(plan.wireProjection).toBe("full");
    expect(plan.projectedColumns).toBeUndefined();

    const d205 = res.diagnostics.filter((d) => d.code === "UIVM205");
    expect(d205).toHaveLength(1);
    expect(d205[0]!.evidence.view).toBe("allIssues");
    expect(String(d205[0]!.evidence.culpritConsumer)).toContain("LeakySurface");
    expect(d205[0]!.sourceSpan.file).toBe("src/opaque.ts");
    expect(d205[0]!.sourceSpan.line).toBeGreaterThan(10);

    // External JSX opaque demand also triggers UIVM205 with exact external span
    const extDemand: FieldDemand = {
      consumerId: "jsx:IssueCard.tsx",
      consumerKind: "jsx",
      viewName: "allIssues",
      columns: "*",
      confidence: "proven",
      sourceSpan: { file: "src/IssueCard.tsx", line: 42, column: 9 },
      wideningReason: "JSX spread <Card {...issue} /> requires full row",
    };
    const resExt = optimizeApplication({
      graph: analyzeApplication({
        entry: "src/clean.ts",
        files: {
          "src/clean.ts": `
            import { table, view } from "@doeixd/uivm/client";
            export const issues = table("issues", {
              fields: { id: "string", title: "string", body: "string" },
            });
            export const allIssues = view("allIssues", {
              from: { issues },
              query: (q, t) => q.from({ issues: t.issues }),
            });
          `,
        },
      }),
      externalDemands: [extDemand],
    });
    const ext205 = resExt.diagnostics.find((d) => d.code === "UIVM205");
    expect(ext205).toBeDefined();
    expect(ext205!.evidence.culpritConsumer).toBe("jsx:IssueCard.tsx");
    expect(ext205!.sourceSpan).toEqual({ file: "src/IssueCard.tsx", line: 42, column: 9 });
  });

  it("runtime mergeCompiledProjectedColumns never drops mandatory key/version/where/orderBy columns", () => {
    const issuesTbl = table<{
      id: string;
      version: number;
      projectId: string;
      rank: number;
      title: string;
      body: string;
    }>("issues", { key: "id", versionColumn: "version" });

    const v = defineView({
      name: "projectIssues",
      tables: { issues: issuesTbl },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .where(({ issues }) => eq(issues.projectId, "p1"))
          .orderBy(({ issues }) => issues.rank),
    });

    // Even if compiled bundle only lists ["title"], runtime safety union keeps id, version, projectId, rank!
    const merged = mergeCompiledProjectedColumns(v, { issues: ["title"] });
    expect(merged?.issues).toEqual(["id", "projectId", "rank", "title", "version"]);
    expect(merged?.issues).not.toContain("body");
  });
});

// ============================================================================
// Pass 2: Dead include() Pruning & include() -> relCount Rewrite (UIVM206)
// ============================================================================

describe("Pass 2: Dead include() Pruning & include() -> Pure-Server relCount Rewrite", () => {
  it("rewrites count-only include(comments) to relCount (UIVM206) and prunes dead include(attachments)", () => {
    const graph = analyzeApplication({
      entry: "src/app.ts",
      files: {
        "src/app.ts": `
          import { table, fragment, includeFragment, view, defineSurface, eq } from "@doeixd/uivm/client";

          export const issues = table("issues", {
            fields: { id: "string", title: "string", body: "string" },
          });
          export const comments = table("comments", {
            fields: { id: "string", issueId: "string", author: "string", body: "string" },
          });
          export const attachments = table("attachments", {
            fields: { id: "string", issueId: "string", url: "string", payload: "string" },
          });

          export const CommentFrag = fragment(comments, { id: true, issueId: true, author: true, body: true });
          export const AttachFrag = fragment(attachments, { id: true, issueId: true, url: true, payload: true });

          export const IssueListFrag = fragment(issues, {
            id: true,
            title: true,
            comments: includeFragment(CommentFrag, { on: (i, c) => eq(c.issueId, i.id), limit: 50 }),
            attachments: includeFragment(AttachFrag, { on: (i, a) => eq(a.issueId, i.id), limit: 20 }),
          });

          export const issuesListView = view("issuesList", {
            from: { issues, comments, attachments },
            query: (q, t) =>
              q.from({ issues: t.issues }).select(({ issues: i }) => IssueListFrag.select(q, i, t)),
          });

          export const IssuesListSurface = defineSurface(
            { views: { issues: issuesListView } },
            (req) => req.views.issues.map((item) => item.title + " (" + item.comments.keys().length + ")"),
          );
        `,
      },
    });

    const res = optimizeApplication({ graph });
    const plan = res.report.views["issuesList"]!;

    // `comments` -> relCount rewrite (UIVM206), `attachments` -> dead include pruned!
    expect(plan.prunedIncludes).toEqual(["attachments", "comments"]);
    expect(res.report.relCountRewrites).toHaveLength(1);
    const rw = res.report.relCountRewrites[0]!;
    expect(rw.viewName).toBe("issuesList");
    expect(rw.includeField).toBe("comments");
    expect(rw.childTable).toBe("comments");
    expect(rw.foreignKey).toBe("issueId");
    expect(rw.parentKey).toBe("id");
    expect(rw.synthesizedViewName).toBe("__uivm_relCount_issuesList_comments");
    expect(rw.prunedChildColumns).toEqual(expect.arrayContaining(["author", "body"]));

    const d206 = res.diagnostics.filter((d) => d.code === "UIVM206");
    expect(d206).toHaveLength(1);
    expect(d206[0]!.evidence.synthesizedViewName).toBe("__uivm_relCount_issuesList_comments");
  });

  it("applies prunedIncludes at runtime in createServer({ compiledPlans }) so pruned child rows never cross the wire", async () => {
    const issuesTbl = table<{ id: string; title: string }>("issues", { key: "id" });
    const commentsTbl = table<{ id: string; issueId: string; body: string }>("comments", { key: "id" });

    const issuesWithComments = defineView({
      name: "issuesWithComments",
      tables: { issues: issuesTbl, comments: commentsTbl },
      query: (q, t) =>
        q.from({ issues: t.issues }).select(({ issues }) => ({
          id: issues.id,
          title: issues.title,
          comments: include(
            q
              .from({ c: t.comments })
              .where(({ c }) => eq(c.issueId, issues.id))
              .select(({ c }) => ({ id: c.id, body: c.body })),
          ),
        })),
    });

    const bundle: CompiledPlanBundle = {
      protocolVersion: 1,
      graphFingerprint: "test-fp",
      bundleFingerprint: "test-bundle-fp",
      views: {
        issuesWithComments: {
          viewName: "issuesWithComments",
          planFingerprint: "p1",
          rootTable: "issues",
          wireProjection: "minimal",
          projectedColumns: { issues: ["id", "title"] },
          prunedIncludes: ["comments"],
        },
      },
      mergedCuts: [],
      relCountRewrites: [],
      pushdownRewrites: [],
      sqlProjections: { issuesWithComments: { issues: ["id", "title"] } },
      routeSsrPlans: {},
    };

    const frames: string[] = [];
    const transport = createInMemoryTransport();
    const origSend = transport.server.send.bind(transport.server);
    transport.server.send = (msg: any) => {
      if (msg?.type === "frame") frames.push(stringifyDeltaFrame(msg.frame));
      return origSend(msg);
    };

    const server = createServer({
      transport: transport.server,
      views: [issuesWithComments],
      tables: [issuesTbl, commentsTbl],
      initialData: {
        issues: [{ id: "i1", title: "Alpha" }],
        comments: [{ id: "c1", issueId: "i1", body: "HUGE_COMMENT_BODY_SHOULD_NOT_BE_SENT" }],
      },
      compiledPlans: bundle,
    });
    const client = createClient({
      transport: transport.client,
      views: [issuesWithComments],
      compiledPlans: bundle,
    });

    expect(server.stats().optimizedViews).toBe(1);
    const mounted = client.mount(issuesWithComments);
    await transport.idle();

    expect(mounted.values().map((r) => r.title)).toEqual(["Alpha"]);
    expect(frames.join("\n")).not.toContain("HUGE_COMMENT_BODY_SHOULD_NOT_BE_SENT");

    mounted.dispose();
    client.dispose();
    server.close();
  });
});

// ============================================================================
// Pass 3: Cross-View Cut Merging (MQO) — Static + Live Runtime 1-Subscription Proof
// ============================================================================

describe("Pass 3: Cross-View Cut Merging & Subsumption (MQO)", () => {
  it("merges compatible co-mounted route views into 1 physical cut and refuses incompatible limit/groupBy/scopeKey merges", () => {
    const graph = analyzeApplication({
      entry: "src/routes.ts",
      files: {
        "src/routes.ts": `
          import { table, view, defineSurface, eq, count } from "@doeixd/uivm/client";
          import { defineRoute, defineRouter } from "@doeixd/uivm/router";

          export const issues = table("issues", {
            fields: {
              id: "string",
              projectId: "string",
              title: "string",
              status: "string",
              priority: "number",
              body: "string",
            },
          });

          export const allProjectIssues = view("allProjectIssues", {
            from: { issues },
            params: { projectId: param.string() },
            query: (q, t, p) =>
              q.from({ issues: t.issues })
                .where(({ issues: i }) => eq(i.projectId, p.projectId))
                .orderBy(({ issues: i }) => i.id),
          });

          export const openProjectIssues = view("openProjectIssues", {
            from: { issues },
            params: { projectId: param.string() },
            query: (q, t, p) =>
              q.from({ issues: t.issues })
                .where(({ issues: i }) => eq(i.projectId, p.projectId) && eq(i.status, "open"))
                .orderBy(({ issues: i }) => i.id),
          });

          export const issueCounts = view("issueCounts", {
            from: { issues },
            params: { projectId: param.string() },
            query: (q, t, p) =>
              q.from({ issues: t.issues })
                .where(({ issues: i }) => eq(i.projectId, p.projectId))
                .groupBy(({ issues: i }) => i.status)
                .select(({ issues: i }) => ({ status: i.status, total: count(i.id) })),
          });

          export const adminScopedIssues = view("adminScopedIssues", {
            from: { issues },
            params: { projectId: param.string() },
            scopeKey: "admin",
            query: (q, t, p) =>
              q.from({ issues: t.issues })
                .where(({ issues: i }) => eq(i.projectId, p.projectId))
                .orderBy(({ issues: i }) => i.id),
          });

          export const BoardPage = defineSurface(
            { views: { all: allProjectIssues, open: openProjectIssues, counts: issueCounts, admin: adminScopedIssues } },
            (req) => [
              req.views.all.map((i) => i.title),
              req.views.open.map((i) => i.priority),
              req.views.counts.map((c) => c.total),
              req.views.admin.map((a) => a.title),
            ],
          );

          export const routes = [
            defineRoute({
              id: "board",
              path: "/projects/:projectId/board",
              views: [allProjectIssues, openProjectIssues, issueCounts, adminScopedIssues],
              surface: BoardPage,
            }),
          ];
          export const router = defineRouter({ routes });
        `,
      },
    });

    const res = optimizeApplication({ graph });
    expect(res.report.mergedCuts).toHaveLength(1);
    const mc = res.report.mergedCuts[0]!;
    expect(mc.physicalCutName).toBe("allProjectIssues");
    expect(mc.subsumedViews).toEqual(["openProjectIssues"]);
    expect(mc.savedSubscriptions).toBe(1);
    expect(mc.routeIds).toContain("board");
    // Union projected columns must include title (from allProjectIssues), priority & status (from openProjectIssues), plus mandatory id & projectId, while pruning body!
    expect(mc.unionProjectedColumns).not.toBe("*");
    if (mc.unionProjectedColumns !== "*") {
      expect(mc.unionProjectedColumns.issues).toEqual([
        "id",
        "priority",
        "projectId",
        "status",
        "title",
      ]);
      expect(mc.unionProjectedColumns.issues).not.toContain("body");
    }
    // Incompatible views MUST NOT be merged!
    expect(mc.logicalViews).not.toContain("issueCounts");
    expect(mc.logicalViews).not.toContain("adminScopedIssues");
    expect(res.bundle.views["openProjectIssues"]?.mergedInto).toBe("allProjectIssues");
    expect(res.bundle.routeSsrPlans["board"]?.mergedCuts).toEqual(["allProjectIssues"]);
  });

  it("mounts 2 logical views via 1 server subscription on createServer({ compiledPlans }) + createClient({ compiledPlans })", async () => {
    interface Issue {
      id: string;
      projectId: string;
      title: string;
      status: "open" | "closed";
      priority: number;
      body: string;
    }

    const issuesTbl = table<Issue>("issues", { key: "id" });
    const allView = defineView({
      name: "allIssues",
      tables: { issues: issuesTbl },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .select(({ issues }) => ({
            id: issues.id,
            title: issues.title,
            status: issues.status,
          }))
          .orderBy(({ issues }) => issues.id),
    });
    const openView = defineView({
      name: "openIssues",
      tables: { issues: issuesTbl },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .where(({ issues }) => eq(issues.status, "open"))
          .select(({ issues }) => ({
            id: issues.id,
            title: issues.title,
            priority: issues.priority,
          }))
          .orderBy(({ issues }) => issues.id),
    });

    const bundle: CompiledPlanBundle = {
      protocolVersion: 1,
      graphFingerprint: "g1",
      bundleFingerprint: "b1",
      views: {
        allIssues: {
          viewName: "allIssues",
          planFingerprint: "fp-all",
          rootTable: "issues",
          wireProjection: "minimal",
          projectedColumns: { issues: ["id", "priority", "status", "title"] },
        },
        openIssues: {
          viewName: "openIssues",
          planFingerprint: "fp-open",
          rootTable: "issues",
          wireProjection: "minimal",
          projectedColumns: { issues: ["id", "priority", "status", "title"] },
          mergedInto: "allIssues",
        },
      },
      mergedCuts: [
        {
          physicalCutName: "allIssues",
          rootTable: "issues",
          routeIds: ["board"],
          logicalViews: ["allIssues", "openIssues"],
          subsumedViews: ["openIssues"],
          unionProjectedColumns: { issues: ["id", "priority", "status", "title"] },
          clientRefinements: {
            openIssues: {
              columns: ["id", "priority", "title"],
              filterPredicate: { op: "eq", field: "status", value: "open" },
            },
          },
          savedSubscriptions: 1,
        },
      ],
      relCountRewrites: [],
      pushdownRewrites: [],
      sqlProjections: { allIssues: { issues: ["id", "priority", "status", "title"] } },
      routeSsrPlans: {},
    };

    const transport = createInMemoryTransport();
    const server = createServer({
      transport: transport.server,
      views: [allView, openView],
      tables: [issuesTbl],
      initialData: {
        issues: [
          { id: "1", projectId: "p1", title: "Bug A", status: "open", priority: 3, body: "BIG_BODY_1" },
          { id: "2", projectId: "p1", title: "Task B", status: "closed", priority: 1, body: "BIG_BODY_2" },
          { id: "3", projectId: "p1", title: "Bug C", status: "open", priority: 2, body: "BIG_BODY_3" },
        ],
      },
      compiledPlans: bundle,
    });

    const client = createClient({
      transport: transport.client,
      views: [allView, openView],
      compiledPlans: bundle,
    });

    // Mount subsumed view FIRST, then physical view -> STILL only 1 server subscription!
    const mOpen = client.mount(openView);
    const mAll = client.mount(allView);
    await transport.idle();

    expect(server.stats().subscribeCount).toBe(1);
    expect(server.stats().activeCuts).toBe(1);
    expect(mAll.values()).toEqual([
      { id: "1", title: "Bug A", status: "open" },
      { id: "2", title: "Task B", status: "closed" },
      { id: "3", title: "Bug C", status: "open" },
    ]);
    expect(mOpen.values()).toEqual([
      { id: "1", title: "Bug A", priority: 3 },
      { id: "3", title: "Bug C", priority: 2 },
    ]);

    // Live server mutation updates BOTH logical views incrementally over the 1 shared cut!
    server.update(issuesTbl, "2", {
      id: "2",
      projectId: "p1",
      title: "Task B Reopened",
      status: "open",
      priority: 5,
      body: "BIG_BODY_2_EDITED",
    });
    await transport.idle();

    expect(mOpen.values()).toEqual([
      { id: "1", title: "Bug A", priority: 3 },
      { id: "2", title: "Task B Reopened", priority: 5 },
      { id: "3", title: "Bug C", priority: 2 },
    ]);

    // Disposing mAll keeps physical cut alive for mOpen; disposing mOpen unsubscribes!
    mAll.dispose();
    await transport.idle();
    expect(server.stats().activeCuts).toBe(1);

    mOpen.dispose();
    await transport.idle();
    expect(server.stats().activeCuts).toBe(0);

    // Transparent fallback when physical view is NOT registered on client
    const t2 = createInMemoryTransport();
    const s2 = createServer({
      transport: t2.server,
      views: [openView],
      tables: [issuesTbl],
      initialData: {
        issues: [{ id: "1", projectId: "p1", title: "Fallback", status: "open", priority: 1, body: "x" }],
      },
      compiledPlans: bundle,
    });
    const c2 = createClient({
      transport: t2.client,
      views: [openView], // Note: allView is NOT registered!
      compiledPlans: bundle,
    });
    const mFallback = c2.mount(openView);
    await t2.idle();
    expect(mFallback.values()).toEqual([{ id: "1", title: "Fallback", priority: 1 }]);
    mFallback.dispose();
    c2.dispose();
    s2.close();

    client.dispose();
    server.close();
  });
});

// ============================================================================
// Pass 4: Safe Derived-View Predicate Pushdown
// ============================================================================

describe("Pass 4: Safe Derived-View Predicate Pushdown", () => {
  it("pushes purely static/param IR predicates server-side while keeping interactive local-singleton filters client-side", () => {
    const graph = analyzeApplication({
      entry: "src/pushdown.ts",
      files: {
        "src/pushdown.ts": `
          import { table, localSingleton, view, defineDerivedView } from "@doeixd/uivm/client";
          export const issues = table("issues", {
            fields: { id: "string", title: "string", status: "string", priority: "number" },
          });
          export const filters = localSingleton("filters", { search: "" });

          export const rawIssuesA = view("rawIssuesA", {
            from: { issues },
            query: (q, t) => q.from({ issues: t.issues }),
          });
          export const rawIssuesB = view("rawIssuesB", {
            from: { issues },
            query: (q, t) => q.from({ issues: t.issues }),
          });

          export const highPriorityOpen = defineDerivedView({
            name: "highPriorityOpen",
            from: rawIssuesA,
            filter: (row) => row.status === "open" && row.priority >= 3,
          });

          export const interactiveSearch = defineDerivedView({
            name: "interactiveSearch",
            from: rawIssuesB,
            state: { filters },
            filter: (row, { filters: f }) => row.title.includes(f.search),
          });
        `,
      },
    });

    const res = optimizeApplication({ graph });
    const pushed = res.report.pushdownRewrites.find((p) => p.derivedViewName === "highPriorityOpen");
    const kept = res.report.pushdownRewrites.find((p) => p.derivedViewName === "interactiveSearch");

    expect(pushed?.status).toBe("pushed");
    expect(pushed?.predicates).toEqual([
      { op: "eq", field: "status", value: "open" },
      { op: "gte", field: "priority", value: 3 },
    ]);
    // Sole consumer -> also attached to parent server plan!
    expect(res.bundle.views["rawIssuesA"]?.pushdownPredicates).toEqual(pushed?.predicates);

    expect(kept?.status).toBe("kept-client");
    expect(kept?.referencedLocalState).toContain("filters");
    expect(kept?.reason).toContain("local state");
    expect(res.bundle.views["rawIssuesB"]?.pushdownPredicates).toBeUndefined();
  });
});

// ============================================================================
// Pass 5: PGO, compileApplication({ optimize }), SQLite selectColumnsForView & CLI
// ============================================================================

describe("Pass 5: PGO from TraceEvent v1, compileApplication, SQLite projection & CLI", () => {
  const sampleFiles = {
    "src/uivm.app.ts": `
      import { table, localSingleton, view, defineDerivedView, defineSurface, eq } from "@doeixd/uivm/client";
      import { defineRoute, defineRouter } from "@doeixd/uivm/router";

      export const issues = table("issues", {
        fields: {
          id: { type: "string", primaryKey: true },
          title: { type: "string" },
          status: { type: "string" },
          body: { type: "string" },
          secretToken: { type: "string", private: true },
          viewCount: { type: "number" },
        },
        publish: {
          read: ["id", "title", "status", "body", "viewCount"],
          private: ["secretToken"],
        },
      });

      export const filters = localSingleton("filters", { q: "" });

      export const topIssues = view("topIssues", {
        from: { issues },
        query: (q, t) =>
          q.from({ issues: t.issues })
            .orderBy(({ issues: i }) => i.id)
            .limit(25),
      });

      export const unusedPrefetch = view("unusedPrefetch", {
        from: { issues },
        query: (q, t) => q.from({ issues: t.issues }),
      });

      export const filteredTop = defineDerivedView({
        name: "filteredTop",
        from: topIssues,
        state: { filters },
        filter: (row, { filters: f }) => row.title.includes(f.q),
      });

      export const IssuesPage = defineSurface(
        { views: { list: filteredTop } },
        (req) => req.views.list.map((r) => r.title + r.status),
      );

      export const routes = [
        defineRoute({
          id: "home",
          path: "/",
          views: [topIssues, unusedPrefetch],
          surface: IssuesPage,
        }),
      ];
      export const router = defineRouter({ routes });
    `,
  };

  const syntheticTrace = {
    version: 1,
    events: [
      // Unused prefetched cut -> UIVM302
      { version: 1, kind: "prefetch", definitionId: "view:unusedPrefetch", bytes: 2048 },
      { version: 1, kind: "delta", definitionId: "view:unusedPrefetch", rowsIn: 50, rowsOut: 50, bytes: 2048 },
      { version: 1, kind: "dispose", definitionId: "view:unusedPrefetch" },
      // Active cut with frequent loadMore + high-churn viewCount deltas
      { version: 1, kind: "bind", definitionId: "view:topIssues" },
      { version: 1, kind: "render", definitionId: "view:topIssues", rowsOut: 25 },
      { version: 1, kind: "loadMore", definitionId: "view:topIssues" },
      { version: 1, kind: "loadMore", definitionId: "view:topIssues" },
      { version: 1, kind: "delta", definitionId: "view:topIssues", bytes: 900, fields: ["viewCount"] },
      { version: 1, kind: "delta", definitionId: "view:topIssues", bytes: 920, fields: ["viewCount"] },
      { version: 1, kind: "delta", definitionId: "view:topIssues", bytes: 910, fields: ["viewCount"] },
      { version: 1, kind: "delta", definitionId: "view:topIssues", bytes: 930, fields: ["viewCount"] },
      { version: 1, kind: "delta", definitionId: "view:topIssues", bytes: 905, fields: ["viewCount"] },
      // Low selectivity derived filter -> overscan recommendation
      { version: 1, kind: "derive", definitionId: "derivedView:filteredTop", rowsIn: 100, rowsOut: 10 },
    ],
  };

  it("emits UIVM302 for unused cuts, recommends overscan/limit tuning & hot-column splits, and strips private fields on client target", () => {
    const graph = analyzeApplication({ entry: "src/uivm.app.ts", files: sampleFiles });
    const opt = optimizeApplication({ graph, trace: syntheticTrace });

    const d302 = opt.diagnostics.filter((d) => d.code === "UIVM302");
    expect(d302).toHaveLength(1);
    expect(d302[0]!.evidence.view).toBe("unusedPrefetch");

    expect(opt.report.pgoRecommendations.some((r) => r.kind === "unused-cut" && r.viewName === "unusedPrefetch")).toBe(true);
    expect(opt.report.pgoRecommendations.some((r) => r.kind === "limit-tuning" && r.viewName === "topIssues")).toBe(true);
    expect(opt.report.pgoRecommendations.some((r) => r.kind === "overscan-tuning" && r.viewName === "topIssues")).toBe(true);
    expect(opt.report.pgoRecommendations.some((r) => r.kind === "hot-column-split" && r.hotColumns?.includes("viewCount"))).toBe(true);
    expect(opt.bundle.views["topIssues"]?.recommendedOverscan).toBeGreaterThan(0);

    // compileApplication({ optimize: true }) strips private fields & SQL projections on client target
    const clientComp = compileApplication(graph, { target: "client", optimize: { trace: syntheticTrace } });
    const serverComp = compileApplication(graph, { target: "server", optimize: { trace: syntheticTrace } });

    expect(clientComp.modules.plans.code).toContain("export const compiledPlans =");
    expect(clientComp.modules.plans.code).not.toContain("secretToken");
    expect(serverComp.modules.plans.code).toContain("export const compiledPlans =");
    expect(serverComp.modules.plans.code).toContain("sqlProjections");
    expect(serverComp.optimization?.bundle.bundleFingerprint).toBe(opt.bundle.bundleFingerprint);

    // Rebuilding bundle is 100% deterministic
    expect(buildCompiledPlanBundle(graph, opt.report).bundleFingerprint).toBe(
      opt.bundle.bundleFingerprint,
    );
  });

  it("supports selectColumnsForView() + SQLite loadSubset SELECT column projection", () => {
    const graph = analyzeApplication({ entry: "src/uivm.app.ts", files: sampleFiles });
    const opt = optimizeApplication({ graph });
    const cols = selectColumnsForView(opt.bundle, "topIssues", "issues");
    expect(cols).toEqual(["id", "status", "title"]);

    const executedSql: string[] = [];
    const fakeDb: SqliteSyncLike = {
      exec() {},
      prepare(sql: string) {
        executedSql.push(sql);
        return {
          run() {},
          all() {
            return [{ id: "1", status: "open", title: "Hello" }];
          },
        };
      },
    };
    const persistence = createSqlitePersistence(fakeDb, {
      issues: {
        tableName: "issues",
        columns: [
          { prop: "id", primary: true },
          { prop: "title" },
          { prop: "status" },
          { prop: "body" },
          { prop: "secretToken" },
        ],
      },
    });

    const rows = persistence.loadSubset!({
      table: "issues",
      params: { status: ["open"] },
      columns: cols,
    }) as Record<string, unknown>[];

    expect(rows).toEqual([{ id: "1", status: "open", title: "Hello" }]);
    expect(executedSql[0]).toBe('SELECT "id", "status", "title" FROM "issues" WHERE "status" = ?');
    expect(executedSql[0]).not.toContain("body");
    expect(executedSql[0]).not.toContain("secretToken");
  });

  it("supports CLI `uivm optimize --entry --trace --json` and `uivm explain <view> --optimized --json`", () => {
    const filesWithTrace = {
      ...sampleFiles,
      "trace.json": JSON.stringify(syntheticTrace),
    };

    const optCliJson = runUivmCli(
      ["optimize", "--entry", "src/uivm.app.ts", "--trace", "trace.json", "--json"],
      { files: filesWithTrace },
    );
    expect(optCliJson.exitCode).toBe(0);
    const parsedOpt = JSON.parse(optCliJson.stdout);
    expect(parsedOpt.report.minimalProjectionViews).toBeGreaterThanOrEqual(1);
    expect(parsedOpt.diagnostics.some((d: { code: string }) => d.code === "UIVM302")).toBe(true);

    const optCliText = runUivmCli(
      ["optimize", "--entry", "src/uivm.app.ts", "--trace", "trace.json"],
      { files: filesWithTrace },
    );
    expect(optCliText.exitCode).toBe(0);
    expect(optCliText.stdout).toContain("UIVM Whole-App Query Optimizer");
    expect(optCliText.stdout).toContain("UIVM302");

    const expCliJson = runUivmCli(
      ["explain", "topIssues", "--entry", "src/uivm.app.ts", "--optimized", "--json"],
      { files: filesWithTrace },
    );
    expect(expCliJson.exitCode).toBe(0);
    const parsedExp = JSON.parse(expCliJson.stdout);
    expect(parsedExp.viewName).toBe("topIssues");
    expect(parsedExp.after.wireProjection).toBe("minimal");
    expect(parsedExp.after.prunedColumns.issues).toEqual(expect.arrayContaining(["body"]));

    const expCliText = runUivmCli(
      ["explain", "topIssues", "--entry", "src/uivm.app.ts", "--optimized"],
      { files: filesWithTrace },
    );
    expect(expCliText.exitCode).toBe(0);
    expect(expCliText.stdout).toContain("Optimized View: topIssues");
    expect(expCliText.stdout).toContain("wireProjection=minimal");
  });
});

// ============================================================================
// MANDATORY Differential Semantic-Equivalence Oracle Test (90 randomized ops)
// ============================================================================

describe("Differential Semantic-Equivalence Oracle (Optimized vs Unoptimized Local Oracle)", () => {
  it("90 randomized mixed mutations (insert/update/patch/delete/param-switch/RLS/version-conflict) stay 100% equivalent with dramatically smaller wire bytes", async () => {
    interface FullIssue {
      id: string;
      version: number;
      tenantId: string;
      projectId: string;
      rank: number;
      title: string;
      status: "open" | "closed";
      priority: number;
      body: string;
      internalNotes: string;
    }

    const activeSession = { tenantId: "t1" };

    const issuesTbl = table<FullIssue>("issues", {
      key: "id",
      versionColumn: "version",
      scope: ({ session }) => {
        const s = session as { tenantId?: string } | undefined;
        return (row) => !s?.tenantId || row.tenantId === s.tenantId;
      },
    });
    const projectFilter = localSingleton("projectFilter", { projectId: "p1" });

    // Logical View A: all visible project issues (only displays id, title, status, rank, version)
    const projectIssuesView = defineView({
      name: "projectIssues",
      tables: { issues: issuesTbl, pf: projectFilter },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .join({ pf: t.pf }, ({ issues, pf }) => eq(issues.projectId, pf.projectId), "inner")
          .select(({ issues }) => ({
            id: issues.id,
            version: issues.version,
            title: issues.title,
            status: issues.status,
            rank: issues.rank,
          }))
          .orderBy(({ issues }) => issues.rank),
    });

    // Logical View B: open high-priority project issues (co-mounted on same route -> merged into projectIssues!)
    const urgentOpenView = defineView({
      name: "urgentOpenIssues",
      tables: { issues: issuesTbl, pf: projectFilter },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .join({ pf: t.pf }, ({ issues, pf }) => eq(issues.projectId, pf.projectId), "inner")
          .where(({ issues }) => eq(issues.status, "open"))
          .where(({ issues }) => gt(issues.priority, 2))
          .select(({ issues }) => ({
            id: issues.id,
            title: issues.title,
            priority: issues.priority,
            rank: issues.rank,
          }))
          .orderBy(({ issues }) => issues.rank),
    });

    // Standalone pushed-predicate view (status === "open")
    const pushedOpenView = defineView({
      name: "pushedOpenIssues",
      tables: { issues: issuesTbl, pf: projectFilter },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .join({ pf: t.pf }, ({ issues, pf }) => eq(issues.projectId, pf.projectId), "inner")
          .where(({ issues }) => eq(issues.status, "open"))
          .select(({ issues }) => ({
            id: issues.id,
            title: issues.title,
            rank: issues.rank,
          }))
          .orderBy(({ issues }) => issues.rank),
    });

    const heavyBody = "B".repeat(2048);
    const heavyNotes = "N".repeat(1024);

    const initialIssues: FullIssue[] = Array.from({ length: 18 }, (_, i) => ({
      id: `iss-${i + 1}`,
      version: 1,
      tenantId: i % 6 === 0 ? "t2" : "t1", // RLS-filtered rows mixed in!
      projectId: i % 3 === 0 ? "p2" : "p1",
      rank: (i + 1) * 10,
      title: `Issue #${i + 1}`,
      status: i % 2 === 0 ? "open" : "closed",
      priority: (i % 5) + 1,
      body: `${heavyBody}-${i}`,
      internalNotes: `${heavyNotes}-${i}`,
    }));

    // Build CompiledPlanBundle combining:
    //  - minimal projection (pruning 3KB/row body + internalNotes, keeping mandatory id/version/tenantId/projectId/rank/status/priority/title)
    //  - merged cut (urgentOpenIssues -> projectIssues: 1 server subscription!)
    //  - predicate pushdown (pushedOpenIssues: eq(status, "open"))
    const compiledPlans: CompiledPlanBundle = {
      protocolVersion: 1,
      graphFingerprint: "oracle-graph-fp",
      bundleFingerprint: "oracle-bundle-fp",
      views: {
        projectIssues: {
          viewName: "projectIssues",
          planFingerprint: "fp-projectIssues",
          rootTable: "issues",
          wireProjection: "minimal",
          projectedColumns: {
            issues: ["id", "priority", "projectId", "rank", "status", "tenantId", "title", "version"],
          },
        },
        urgentOpenIssues: {
          viewName: "urgentOpenIssues",
          planFingerprint: "fp-urgentOpen",
          rootTable: "issues",
          wireProjection: "minimal",
          projectedColumns: {
            issues: ["id", "priority", "projectId", "rank", "status", "tenantId", "title"],
          },
          mergedInto: "projectIssues",
        },
        pushedOpenIssues: {
          viewName: "pushedOpenIssues",
          planFingerprint: "fp-pushedOpen",
          rootTable: "issues",
          wireProjection: "minimal",
          projectedColumns: {
            issues: ["id", "projectId", "rank", "status", "tenantId", "title"],
          },
          pushdownPredicates: [{ op: "eq", field: "status", value: "open" }],
        },
      },
      mergedCuts: [
        {
          physicalCutName: "projectIssues",
          rootTable: "issues",
          routeIds: ["board"],
          logicalViews: ["projectIssues", "urgentOpenIssues"],
          subsumedViews: ["urgentOpenIssues"],
          unionProjectedColumns: {
            issues: ["id", "priority", "projectId", "rank", "status", "tenantId", "title", "version"],
          },
          clientRefinements: {
            urgentOpenIssues: {
              columns: ["id", "priority", "rank", "title"],
            },
          },
          savedSubscriptions: 1,
        },
      ],
      relCountRewrites: [],
      pushdownRewrites: [
        {
          derivedViewName: "pushedOpenIssues",
          parentViewName: "pushedOpenIssues",
          status: "pushed",
          reason: "Static status === 'open' pushed server-side",
          predicates: [{ op: "eq", field: "status", value: "open" }],
          referencedColumns: ["status"],
          referencedLocalState: [],
          referencedParams: [],
        },
      ],
      sqlProjections: {
        projectIssues: {
          issues: ["id", "priority", "projectId", "rank", "status", "tenantId", "title", "version"],
        },
        pushedOpenIssues: {
          issues: ["id", "projectId", "rank", "status", "tenantId", "title"],
        },
      },
      routeSsrPlans: {},
    };

    // 1. Direct Local TanStack DB Oracle (ground truth with exact RLS tenant filter)
    const oracleIssues = createLocalCollection(
      (issuesTbl as any).__ivmTable,
      initialIssues.filter((r) => r.tenantId === activeSession.tenantId),
      "oracle:opt:issues",
    );
    const oraclePf = createLocalCollection(
      (projectFilter as any).__ivmTable,
      [{ id: "singleton", projectId: "p1" }],
      "oracle:opt:pf",
    );
    const makeOracleLive = (v: ViewDef<any, any>, tag: string) => {
      const live = createLiveQueryCollection({
        id: `oracle:opt:live:${tag}`,
        query: (q: any) => (v.query as any)(q, { issues: oracleIssues, pf: oraclePf }),
        autoIndex: "eager",
        defaultIndexType: BasicIndex,
      } as any) as unknown as Collection<any, string> & { startSyncImmediate(): void };
      live.startSyncImmediate();
      return live;
    };
    const oracleA = makeOracleLive(projectIssuesView, "A");
    const oracleB = makeOracleLive(urgentOpenView, "B");
    const oracleC = makeOracleLive(pushedOpenView, "C");

    // 2. Unoptimized distributed runtime (wire byte baseline)
    let unoptWireBytes = 0;
    const unoptTransport = createInMemoryTransport();
    const unoptOrigSend = unoptTransport.server.send.bind(unoptTransport.server);
    unoptTransport.server.send = (msg: any) => {
      if (msg?.type === "frame") unoptWireBytes += stringifyDeltaFrame(msg.frame).length;
      return unoptOrigSend(msg);
    };
    const unoptServer = createServer({
      transport: unoptTransport.server,
      views: [projectIssuesView, urgentOpenView, pushedOpenView],
      tables: [issuesTbl],
      initialData: { issues: initialIssues },
      session: activeSession,
    });
    const unoptClient = createClient({
      transport: unoptTransport.client,
      views: [projectIssuesView, urgentOpenView, pushedOpenView],
      localTables: [projectFilter],
    });
    const unoptA = unoptClient.mount(projectIssuesView);
    const unoptB = unoptClient.mount(urgentOpenView);
    const unoptC = unoptClient.mount(pushedOpenView);

    // 3. Optimized distributed runtime (`compiledPlans`)
    let optWireBytes = 0;
    const optFrames: string[] = [];
    const optTransport = createInMemoryTransport();
    const optOrigSend = optTransport.server.send.bind(optTransport.server);
    optTransport.server.send = (msg: any) => {
      if (msg?.type === "frame") {
        const s = stringifyDeltaFrame(msg.frame);
        optWireBytes += s.length;
        optFrames.push(s);
      }
      return optOrigSend(msg);
    };
    const optServer = createServer({
      transport: optTransport.server,
      views: [projectIssuesView, urgentOpenView, pushedOpenView],
      tables: [issuesTbl],
      initialData: { issues: initialIssues },
      session: activeSession,
      compiledPlans,
    });
    const optClient = createClient({
      transport: optTransport.client,
      views: [projectIssuesView, urgentOpenView, pushedOpenView],
      localTables: [projectFilter],
      compiledPlans,
    });
    const optA = optClient.mount(projectIssuesView);
    const optB = optClient.mount(urgentOpenView);
    const optC = optClient.mount(pushedOpenView);

    await Promise.all([unoptTransport.idle(), optTransport.idle()]);

    // Verify merged cut + optimization stats immediately!
    expect(optServer.stats().optimizedViews).toBe(3);
    expect(unoptServer.stats().optimizedViews).toBe(0);
    // 3 logical views -> 2 server subscriptions on optimized (A+B merged into 1, plus C) vs 3 on unoptimized!
    expect(optServer.stats().subscribeCount).toBe(2);
    expect(unoptServer.stats().subscribeCount).toBe(3);

    const readRows = (mounted: ReturnType<typeof optClient.mount>) => {
      const out: Record<string, unknown>[] = [];
      for (const k of mounted.rows.keys()) {
        const e = mounted.rows.get(k);
        if (e && AsyncResult.isSuccess(e)) out.push(normalizeRow(e.value as Record<string, any>));
      }
      return out;
    };
    const readOracle = (live: Collection<any, string>) =>
      (live.toArray as Record<string, any>[]).map((r) => normalizeRow(cleanRow(r)));

    const assertAllEquivalent = (stepLabel: string) => {
      const expA = readOracle(oracleA);
      const expB = readOracle(oracleB);
      const expC = readOracle(oracleC);
      expect(readRows(optA), `[${stepLabel}] optA === oracleA`).toEqual(expA);
      expect(readRows(optB), `[${stepLabel}] optB === oracleB`).toEqual(expB);
      expect(readRows(optC), `[${stepLabel}] optC === oracleC`).toEqual(expC);
      expect(readRows(unoptA), `[${stepLabel}] unoptA === oracleA`).toEqual(expA);
      expect(readRows(unoptB), `[${stepLabel}] unoptB === oracleB`).toEqual(expB);
      expect(readRows(unoptC), `[${stepLabel}] unoptC === oracleC`).toEqual(expC);
    };

    assertAllEquivalent("initial");

    // Track authoritative server rows for randomized mutations
    const state = new Map<string, FullIssue>(initialIssues.map((r) => [r.id, { ...r }]));
    const rand = mulberry32(20260501);
    let nextId = initialIssues.length + 1;

    const syncOracleRow = (row: FullIssue | undefined, key: string) => {
      const visible = row && row.tenantId === activeSession.tenantId;
      if (visible) {
        if (oracleIssues.has(key)) {
          oracleIssues.update(key, (draft: any) => {
            Object.assign(draft, cleanRow(row));
          });
        } else {
          oracleIssues.insert(cleanRow(row) as any);
        }
      } else if (oracleIssues.has(key)) {
        oracleIssues.delete(key);
      }
    };

    const STEPS = 90;
    for (let step = 1; step <= STEPS; step++) {
      const roll = rand();
      const keys = [...state.keys()];

      if (roll < 0.22 || keys.length < 4) {
        // INSERT (mix of visible t1 & RLS-hidden t2, p1 & p2)
        const id = `iss-${nextId++}`;
        const row: FullIssue = {
          id,
          version: 1,
          tenantId: rand() < 0.2 ? "t2" : "t1",
          projectId: rand() < 0.45 ? "p2" : "p1",
          rank: Math.floor(rand() * 500),
          title: `Inserted #${step}`,
          status: rand() < 0.55 ? "open" : "closed",
          priority: Math.floor(rand() * 5) + 1,
          body: `${heavyBody}-ins-${step}`,
          internalNotes: `${heavyNotes}-ins-${step}`,
        };
        state.set(id, row);
        syncOracleRow(row, id);
        unoptServer.insert(issuesTbl, row);
        optServer.insert(issuesTbl, row);
      } else if (roll < 0.52) {
        // UPDATE (server-side, changing rank/status/priority/projectId/RLS tenantId)
        const key = keys[Math.floor(rand() * keys.length)]!;
        const prev = state.get(key)!;
        const next: FullIssue = {
          ...prev,
          version: prev.version + 1,
          tenantId: rand() < 0.15 ? (prev.tenantId === "t1" ? "t2" : "t1") : prev.tenantId,
          projectId: rand() < 0.25 ? (prev.projectId === "p1" ? "p2" : "p1") : prev.projectId,
          rank: Math.floor(rand() * 500),
          title: `Updated #${step}`,
          status: rand() < 0.5 ? "open" : "closed",
          priority: Math.floor(rand() * 5) + 1,
          body: `${heavyBody}-upd-${step}`,
          internalNotes: `${heavyNotes}-upd-${step}`,
        };
        state.set(key, next);
        syncOracleRow(next, key);
        unoptServer.update(issuesTbl, key, next);
        optServer.update(issuesTbl, key, next);
      } else if (roll < 0.72) {
        // PATCH via server (partial field change, e.g. toggling status or editing body/title)
        const key = keys[Math.floor(rand() * keys.length)]!;
        const prev = state.get(key)!;
        const next: FullIssue = {
          ...prev,
          version: prev.version + 1,
          status: prev.status === "open" ? "closed" : "open",
          priority: ((prev.priority) % 5) + 1,
          body: `${heavyBody}-patch-${step}`,
        };
        state.set(key, next);
        syncOracleRow(next, key);
        unoptServer.update(issuesTbl, key, next);
        optServer.update(issuesTbl, key, next);
      } else if (roll < 0.85) {
        // DELETE
        const key = keys[Math.floor(rand() * keys.length)]!;
        state.delete(key);
        syncOracleRow(undefined, key);
        unoptServer.delete(issuesTbl, key);
        optServer.delete(issuesTbl, key);
      } else {
        // PARAM SWITCH (`projectId` toggle between p1 and p2)
        const curProj = (oraclePf.get("singleton") as any)?.projectId ?? "p1";
        const nextProj = curProj === "p1" ? "p2" : "p1";
        oraclePf.update("singleton", (d: any) => {
          d.projectId = nextProj;
        });
        unoptClient.tx.patch(projectFilter, "singleton", { projectId: nextProj });
        optClient.tx.patch(projectFilter, "singleton", { projectId: nextProj });
      }

      await Promise.all([unoptTransport.idle(), optTransport.idle()]);
      assertAllEquivalent(`step-${step}`);
    }

    // Verify error-behavior equivalence: stale versionColumn update rejected identically with IvmConflictError!
    const visibleKey = [...state.values()].find(
      (r) => r.tenantId === "t1" && r.projectId === ((oraclePf.get("singleton") as any)?.projectId ?? "p1"),
    )?.id;
    if (visibleKey) {
      const targetRow = state.get(visibleKey)!;
      // Bump version on both servers behind client's back, then send a client update with stale version!
      const bumped: FullIssue = { ...targetRow, version: targetRow.version + 1, title: "Server Won" };
      // Send direct stale mutation through transport to both servers and verify identical conflict rejection
      const staleRow: FullIssue = { ...targetRow, title: "Stale Client Edit" };
      const sendStale = (client: ReturnType<typeof createClient>) =>
        client.tx.update(issuesTbl, visibleKey, () => staleRow).settled.catch((e) => e);

      // Update on server right before client mutation settles -> force version mismatch via raw client mutation
      unoptServer.update(issuesTbl, visibleKey, bumped);
      optServer.update(issuesTbl, visibleKey, bumped);
      // Do NOT await idle yet so client mirrors still hold old version -> guaranteed IvmConflictError on both!
      const [unoptErr, optErr] = await Promise.all([
        sendStale(unoptClient),
        sendStale(optClient),
        unoptTransport.idle(),
        optTransport.idle(),
      ]);
      expect(isIvmConflictError(unoptErr)).toBe(true);
      expect(isIvmConflictError(optErr)).toBe(true);
      state.set(visibleKey, bumped);
      syncOracleRow(bumped, visibleKey);
      await Promise.all([unoptTransport.idle(), optTransport.idle()]);

      // Both optimized and unoptimized clients must identically surface Failure with previousSuccess === Server Won!
      const optEntry = optA.rows.get(visibleKey);
      const unoptEntry = unoptA.rows.get(visibleKey);
      expect(optEntry && AsyncResult.isFailure(optEntry)).toBe(true);
      expect(unoptEntry && AsyncResult.isFailure(unoptEntry)).toBe(true);
      if (optEntry && AsyncResult.isFailure(optEntry) && unoptEntry && AsyncResult.isFailure(unoptEntry)) {
        const optPrev = optEntry.previousSuccess as { _tag: string; value?: { value: unknown } };
        const unoptPrev = unoptEntry.previousSuccess as { _tag: string; value?: { value: unknown } };
        expect(optPrev._tag).toBe("Some");
        expect(unoptPrev._tag).toBe("Some");
        expect(optPrev.value?.value).toEqual(unoptPrev.value?.value);
      }
      // Reconciled non-rejected rows and merged/pushed views remain 100% equivalent to oracle!
      expect(readRows(optB)).toEqual(readOracle(oracleB));
      expect(readRows(optC)).toEqual(readOracle(oracleC));
      expect(readRows(optA)).toEqual(readRows(unoptA));
    }

    // Verify SSR dehydrateCut equivalence under compiledPlans!
    const activeParams = optA.params();
    const optSnap = dehydrateCut(optServer, projectIssuesView, activeParams, { session: activeSession });
    const tHyd = createInMemoryTransport();
    const cHyd = createClient({
      transport: tHyd.client,
      views: [projectIssuesView],
      localTables: [projectFilter],
      localData: { projectFilter: [{ id: "singleton", projectId: (oraclePf.get("singleton") as any).projectId }] },
      compiledPlans,
    });
    hydrateClient(cHyd, optSnap);
    const mHyd = cHyd.mount(projectIssuesView);
    expect(readRows(mHyd)).toEqual(readOracle(oracleA));
    // Verify pruned heavy fields are NOT present in SSR dehydrated snapshot!
    expect(JSON.stringify(optSnap)).not.toContain(heavyBody);
    expect(JSON.stringify(optSnap)).not.toContain(heavyNotes);
    mHyd.dispose();
    cHyd.dispose();

    // Verify DRAMATIC wire byte savings (> 75% reduction, 0 heavy body/notes bytes in any cut DeltaFrame!)
    const cutDeltaFrames = optFrames.filter((f) => !f.includes('"cutId":"@ack"'));
    expect(cutDeltaFrames.length).toBeGreaterThan(0);
    expect(cutDeltaFrames.join("\n")).not.toContain(heavyBody);
    expect(cutDeltaFrames.join("\n")).not.toContain(heavyNotes);
    const wireReductionRatio = 1 - optWireBytes / unoptWireBytes;
    expect(optWireBytes).toBeLessThan(unoptWireBytes * 0.25);
    expect(wireReductionRatio).toBeGreaterThan(0.75);

    // Cleanup
    optA.dispose();
    optB.dispose();
    optC.dispose();
    optClient.dispose();
    optServer.close();
    unoptA.dispose();
    unoptB.dispose();
    unoptC.dispose();
    unoptClient.dispose();
    unoptServer.close();
    safeCleanupCollection(oracleA as any);
    safeCleanupCollection(oracleB as any);
    safeCleanupCollection(oracleC as any);
    safeCleanupCollection(oracleIssues as any);
    safeCleanupCollection(oraclePf as any);
  });
});

// ============================================================================
// TLA-ts Formal Verification Regressions (Findings 1-4)
// ============================================================================

describe("TLA-ts Formal Verification Regressions (CompiledPlanEquivalence.tla.ts)", () => {
  it("Finding 1: keeps private scopeFields/authorizeFields in sqlProjections while excluding them from wire projectedColumns, DeltaFrames, client bundles, and SSR dehydrateCut", async () => {
    const graph = analyzeApplication({
      entry: "src/private-scope.ts",
      files: {
        "src/private-scope.ts": `
          import { table, view, defineSurface } from "@doeixd/uivm/client";

          export const issues = table("issues", {
            key: "id",
            versionColumn: "version",
            fields: {
              id: { type: "string", primaryKey: true },
              version: { type: "number" },
              title: { type: "string" },
              status: { type: "string" },
              body: { type: "string" },
              secretTenantTag: { type: "string", private: true },
            },
            publish: {
              read: ["id", "version", "title", "status", "body"],
              private: ["secretTenantTag"],
            },
            scope: ({ session }) => (row) => row.secretTenantTag === session.tenantTag,
            authorize: ({ row, session }) => !row || row.secretTenantTag === session.tenantTag,
          });

          export const tenantIssues = view("tenantIssues", {
            from: { issues },
            query: (q, t) => q.from({ issues: t.issues }),
          });

          export const widenedIssues = view("widenedIssues", {
            from: { issues },
            query: (q, t) => q.from({ issues: t.issues }),
          });

          export const MinimalSurface = defineSurface(
            { views: { items: tenantIssues } },
            (req) => req.views.items.map((row) => row.title + ":" + row.status),
          );

          export const WidenedSurface = defineSurface(
            { views: { items: widenedIssues } },
            (req) => req.views.items.map((row) => ({ ...row })),
          );
        `,
      },
    });

    const opt = optimizeApplication({ graph });
    const minimalPlan = opt.bundle.views["tenantIssues"]!;
    const widenedPlan = opt.bundle.views["widenedIssues"]!;

    // 1. SQL projection MUST include `secretTenantTag` so SQLite/Drizzle loads it for server-side scope/authorize!
    expect(opt.bundle.sqlProjections["tenantIssues"]?.issues).toContain("secretTenantTag");
    expect(selectColumnsForView(opt.bundle, "tenantIssues", "issues")).toContain("secretTenantTag");

    // 2. Wire projectedColumns & mandatoryColumns MUST EXCLUDE `secretTenantTag`!
    expect(minimalPlan.wireProjection).toBe("minimal");
    expect(minimalPlan.projectedColumns?.issues).not.toContain("secretTenantTag");
    expect(minimalPlan.mandatoryColumns?.issues).not.toContain("secretTenantTag");
    expect(minimalPlan.projectedColumns?.issues).toEqual(
      expect.arrayContaining(["id", "status", "title", "version"]),
    );

    // 3. Server bundle carries privateColumns metadata; client compiled bundle strips private column names completely!
    expect(opt.bundle.privateColumns?.issues).toEqual(["secretTenantTag"]);
    expect(widenedPlan.wireProjection).toBe("full");
    const clientComp = compileApplication(graph, { target: "client", optimize: true });
    expect(clientComp.modules.plans.code).not.toContain("secretTenantTag");

    // 4. Runtime verification: wire DeltaFrames & SSR dehydrateCut MUST NEVER emit `secretTenantTag`
    //    (both for minimal-projection views AND widened full-projection views), while RLS scope still works!
    interface ScopedIssue {
      id: string;
      version: number;
      title: string;
      status: string;
      body: string;
      secretTenantTag: string;
    }

    const session = { tenantTag: "SECRET_TENANT_ALPHA" };
    const issuesTbl = table<ScopedIssue>("issues", {
      key: "id",
      versionColumn: "version",
      scope: ({ session: s }) => {
        const tag = (s as { tenantTag?: string } | undefined)?.tenantTag;
        return (row) => !tag || row.secretTenantTag === tag;
      },
      authorize: ({ row, session: s }) => {
        const tag = (s as { tenantTag?: string } | undefined)?.tenantTag;
        return !row || !tag || row.secretTenantTag === tag;
      },
    });

    const tenantIssuesView = defineView({
      name: "tenantIssues",
      tables: { issues: issuesTbl },
      query: (q, t) => q.from({ issues: t.issues }),
    });
    const widenedIssuesView = defineView({
      name: "widenedIssues",
      tables: { issues: issuesTbl },
      query: (q, t) => q.from({ issues: t.issues }),
    });

    const frames: string[] = [];
    const transport = createInMemoryTransport();
    const origSend = transport.server.send.bind(transport.server);
    transport.server.send = (msg: any) => {
      if (msg?.type === "frame") frames.push(stringifyDeltaFrame(msg.frame));
      return origSend(msg);
    };

    const server = createServer({
      transport: transport.server,
      views: [tenantIssuesView, widenedIssuesView],
      tables: [issuesTbl],
      initialData: {
        issues: [
          {
            id: "i1",
            version: 1,
            title: "Alpha Visible",
            status: "open",
            body: "Alpha Body",
            secretTenantTag: "SECRET_TENANT_ALPHA",
          },
          {
            id: "i2",
            version: 1,
            title: "Beta Hidden",
            status: "open",
            body: "Beta Body",
            secretTenantTag: "SECRET_TENANT_BETA",
          },
        ],
      },
      session,
      compiledPlans: opt.bundle,
    });
    const client = createClient({
      transport: transport.client,
      views: [tenantIssuesView, widenedIssuesView],
      compiledPlans: opt.bundle,
    });

    const mMin = client.mount(tenantIssuesView);
    const mWide = client.mount(widenedIssuesView);
    await transport.idle();

    // RLS scope worked: only i1 visible, i2 filtered out
    expect(mMin.values().map((r) => r.id)).toEqual(["i1"]);
    expect(mWide.values().map((r) => r.id)).toEqual(["i1"]);
    // Private column absent from client rows & every wire DeltaFrame (even widened full view!)
    expect("secretTenantTag" in (mMin.values()[0] as Record<string, unknown>)).toBe(false);
    expect("secretTenantTag" in (mWide.values()[0] as Record<string, unknown>)).toBe(false);
    expect(frames.join("\n")).not.toContain("secretTenantTag");
    expect(frames.join("\n")).not.toContain("SECRET_TENANT_ALPHA");
    expect(frames.join("\n")).not.toContain("SECRET_TENANT_BETA");

    // SSR dehydrateCut (both view-scoped minimal, view-scoped widened, and whole-server) MUST keep visible rows & strip private column!
    const snapMin = dehydrateCut(server, tenantIssuesView, {}, { session });
    const snapWide = dehydrateCut(server, widenedIssuesView, {}, { session });
    const snapAll = dehydrateCut(server, undefined, undefined, { session });

    expect(snapMin.tables.issues).toHaveLength(1);
    expect(snapMin.tables.issues![0]!.id).toBe("i1");
    expect(snapWide.tables.issues).toHaveLength(1);
    expect(snapWide.tables.issues![0]!.id).toBe("i1");
    expect(snapAll.tables.issues).toHaveLength(1);
    expect(snapAll.tables.issues![0]!.id).toBe("i1");

    for (const snap of [snapMin, snapWide, snapAll]) {
      const serialized = JSON.stringify(snap);
      expect(serialized).not.toContain("secretTenantTag");
      expect(serialized).not.toContain("SECRET_TENANT_ALPHA");
      expect(serialized).not.toContain("SECRET_TENANT_BETA");
    }

    mMin.dispose();
    mWide.dispose();
    client.dispose();
    server.close();
  });

  it("Finding 2: falls back cleanly to dynamic subscribe on planFingerprint mismatch or invalid compiledPlans with 0 refCount theft on CutA", async () => {
    interface Issue {
      id: string;
      title: string;
      status: "open" | "closed";
      priority: number;
    }

    const issuesTbl = table<Issue>("issues", { key: "id" });
    const allView = defineView({
      name: "allIssues",
      tables: { issues: issuesTbl },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .select(({ issues }) => ({ id: issues.id, title: issues.title, status: issues.status }))
          .orderBy(({ issues }) => issues.id),
    });
    const openView = defineView({
      name: "openIssues",
      tables: { issues: issuesTbl },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .where(({ issues }) => eq(issues.status, "open"))
          .select(({ issues }) => ({ id: issues.id, title: issues.title, priority: issues.priority }))
          .orderBy(({ issues }) => issues.id),
    });

    const serverBundle: CompiledPlanBundle = {
      protocolVersion: 1,
      graphFingerprint: "g-server-v2",
      bundleFingerprint: "b-server-v2",
      views: {
        allIssues: {
          viewName: "allIssues",
          planFingerprint: "fp-all-SERVER-V2",
          rootTable: "issues",
          wireProjection: "minimal",
          projectedColumns: { issues: ["id", "priority", "status", "title"] },
        },
        openIssues: {
          viewName: "openIssues",
          planFingerprint: "fp-open-SERVER-V2",
          rootTable: "issues",
          wireProjection: "minimal",
          projectedColumns: { issues: ["id", "priority", "status", "title"] },
          mergedInto: "allIssues",
        },
      },
      mergedCuts: [
        {
          physicalCutName: "allIssues",
          rootTable: "issues",
          routeIds: ["board"],
          logicalViews: ["allIssues", "openIssues"],
          subsumedViews: ["openIssues"],
          unionProjectedColumns: { issues: ["id", "priority", "status", "title"] },
          clientRefinements: { openIssues: { columns: ["id", "priority", "title"] } },
          savedSubscriptions: 1,
        },
      ],
      relCountRewrites: [],
      pushdownRewrites: [],
      sqlProjections: {},
      routeSsrPlans: {},
    };

    const staleClientBundle: CompiledPlanBundle = {
      ...serverBundle,
      graphFingerprint: "g-client-v1",
      bundleFingerprint: "b-client-v1",
      views: {
        allIssues: {
          ...serverBundle.views.allIssues!,
          planFingerprint: "fp-all-CLIENT-STALE-V1",
        },
        openIssues: {
          ...serverBundle.views.openIssues!,
          planFingerprint: "fp-open-CLIENT-STALE-V1",
        },
      },
    };

    const seed: Issue[] = [
      { id: "1", title: "Alpha", status: "open", priority: 3 },
      { id: "2", title: "Beta", status: "closed", priority: 1 },
    ];

    // Part A: Sequential mount (CutA mounted first -> @planFallback received -> ViewB falls back dynamically with 0 refCount theft!)
    const t1 = createInMemoryTransport();
    const s1 = createServer({
      transport: t1.server,
      views: [allView, openView],
      tables: [issuesTbl],
      initialData: { issues: seed },
      compiledPlans: serverBundle,
    });
    const c1 = createClient({
      transport: t1.client,
      views: [allView, openView],
      compiledPlans: staleClientBundle,
    });

    const mAll1 = c1.mount(allView);
    await t1.idle();
    expect(s1.stats().activeCuts).toBe(1);
    expect(mAll1.values().map((r) => r.id)).toEqual(["1", "2"]);

    // Now mount ViewB after CutA's fingerprint was rejected -> dynamic fallback, NO refCount theft on CutA!
    const mOpen1 = c1.mount(openView);
    await t1.idle();
    expect(s1.stats().activeCuts).toBe(2);
    expect(mOpen1.values()).toEqual([{ id: "1", title: "Alpha", priority: 3 }]);

    // Disposing mOpen1 MUST NOT decrement CutA's refCount or kill mAll1!
    mOpen1.dispose();
    await t1.idle();
    expect(s1.stats().activeCuts).toBe(1);

    // Live mutation still reaches mAll1!
    s1.insert(issuesTbl, { id: "3", title: "Gamma", status: "open", priority: 5 });
    await t1.idle();
    expect(mAll1.values().map((r) => r.id)).toEqual(["1", "2", "3"]);

    mAll1.dispose();
    await t1.idle();
    expect(s1.stats().activeCuts).toBe(0);
    c1.dispose();
    s1.close();

    // Part B: Simultaneous co-mount before @planFallback arrives -> ViewB detaches cleanly without breaking ViewA!
    const t2 = createInMemoryTransport();
    const s2 = createServer({
      transport: t2.server,
      views: [allView, openView],
      tables: [issuesTbl],
      initialData: { issues: seed },
      compiledPlans: serverBundle,
    });
    const c2 = createClient({
      transport: t2.client,
      views: [allView, openView],
      compiledPlans: staleClientBundle,
    });

    const mAll2 = c2.mount(allView);
    const mOpen2 = c2.mount(openView);
    await t2.idle();

    expect(s2.stats().activeCuts).toBe(2);
    expect(mAll2.values().map((r) => r.id)).toEqual(["1", "2"]);
    expect(mOpen2.values()).toEqual([{ id: "1", title: "Alpha", priority: 3 }]);

    mOpen2.dispose();
    await t2.idle();
    expect(s2.stats().activeCuts).toBe(1);

    s2.insert(issuesTbl, { id: "4", title: "Delta", status: "closed", priority: 2 });
    await t2.idle();
    expect(mAll2.values().map((r) => r.id)).toEqual(["1", "2", "4"]);

    mAll2.dispose();
    await t2.idle();
    expect(s2.stats().activeCuts).toBe(0);
    c2.dispose();
    s2.close();

    // Part C: Server with corrupt compiledPlans (mismatched viewName / missing rootTable) falls back transparently!
    const corruptBundle: CompiledPlanBundle = {
      protocolVersion: 1,
      graphFingerprint: "g-corrupt",
      bundleFingerprint: "b-corrupt",
      views: {
        allIssues: {
          viewName: "WRONG_VIEW_NAME",
          planFingerprint: "fp-corrupt",
          rootTable: "nonexistent_table",
          wireProjection: "minimal",
          projectedColumns: { issues: ["id"] },
        },
      },
      mergedCuts: [],
      relCountRewrites: [],
      pushdownRewrites: [],
      sqlProjections: {},
      routeSsrPlans: {},
    };
    const t3 = createInMemoryTransport();
    const s3 = createServer({
      transport: t3.server,
      views: [allView],
      tables: [issuesTbl],
      initialData: { issues: seed },
      compiledPlans: corruptBundle,
    });
    expect(s3.stats().optimizedViews).toBe(0);
    const c3 = createClient({
      transport: t3.client,
      views: [allView],
      compiledPlans: corruptBundle,
    });
    const mCorrupt = c3.mount(allView);
    await t3.idle();
    expect(mCorrupt.values()).toEqual([
      { id: "1", title: "Alpha", status: "open" },
      { id: "2", title: "Beta", status: "closed" },
    ]);
    mCorrupt.dispose();
    c3.dispose();
    s3.close();
  });

  it("Finding 3: mountedA.updateParams(...) while ViewB is co-mounted on shared CutA detaches ViewA cleanly without disturbing ViewB", async () => {
    interface ProjectIssue {
      id: string;
      projectId: string;
      title: string;
      status: "open" | "closed";
    }

    const issuesTbl = table<ProjectIssue>("issues", { key: "id" });
    const projectFilter = localSingleton("projectFilter", { projectId: "p1" });

    const allProjectIssues = defineView({
      name: "allProjectIssues",
      tables: { issues: issuesTbl, pf: projectFilter },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .join({ pf: t.pf }, ({ issues, pf }) => eq(issues.projectId, pf.projectId), "inner")
          .select(({ issues }) => ({
            id: issues.id,
            projectId: issues.projectId,
            title: issues.title,
            status: issues.status,
          }))
          .orderBy(({ issues }) => issues.id),
    });

    const openProjectIssues = defineView({
      name: "openProjectIssues",
      tables: { issues: issuesTbl, pf: projectFilter },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .join({ pf: t.pf }, ({ issues, pf }) => eq(issues.projectId, pf.projectId), "inner")
          .where(({ issues }) => eq(issues.status, "open"))
          .select(({ issues }) => ({
            id: issues.id,
            projectId: issues.projectId,
            title: issues.title,
          }))
          .orderBy(({ issues }) => issues.id),
    });

    const bundle: CompiledPlanBundle = {
      protocolVersion: 1,
      graphFingerprint: "g-params",
      bundleFingerprint: "b-params",
      views: {
        allProjectIssues: {
          viewName: "allProjectIssues",
          planFingerprint: "fp-all-proj",
          rootTable: "issues",
          wireProjection: "minimal",
          projectedColumns: { issues: ["id", "projectId", "status", "title"] },
        },
        openProjectIssues: {
          viewName: "openProjectIssues",
          planFingerprint: "fp-open-proj",
          rootTable: "issues",
          wireProjection: "minimal",
          projectedColumns: { issues: ["id", "projectId", "status", "title"] },
          mergedInto: "allProjectIssues",
        },
      },
      mergedCuts: [
        {
          physicalCutName: "allProjectIssues",
          rootTable: "issues",
          routeIds: ["project"],
          logicalViews: ["allProjectIssues", "openProjectIssues"],
          subsumedViews: ["openProjectIssues"],
          unionProjectedColumns: { issues: ["id", "projectId", "status", "title"] },
          clientRefinements: { openProjectIssues: { columns: ["id", "projectId", "title"] } },
          savedSubscriptions: 1,
        },
      ],
      relCountRewrites: [],
      pushdownRewrites: [],
      sqlProjections: {},
      routeSsrPlans: {},
    };

    const transport = createInMemoryTransport();
    const server = createServer({
      transport: transport.server,
      views: [allProjectIssues, openProjectIssues],
      tables: [issuesTbl],
      initialData: {
        issues: [
          { id: "1", projectId: "p1", title: "P1 Open", status: "open" },
          { id: "2", projectId: "p1", title: "P1 Closed", status: "closed" },
          { id: "3", projectId: "p2", title: "P2 Open", status: "open" },
          { id: "4", projectId: "p2", title: "P2 Closed", status: "closed" },
        ],
      },
      compiledPlans: bundle,
    });

    const client = createClient({
      transport: transport.client,
      views: [allProjectIssues, openProjectIssues],
      localTables: [projectFilter],
      compiledPlans: bundle,
    });

    const mountedA = client.mount(allProjectIssues);
    const mountedB = client.mount(openProjectIssues);
    await transport.idle();

    expect(server.stats().subscribeCount).toBe(1);
    expect(server.stats().activeCuts).toBe(1);
    expect(mountedA.values().map((r) => r.id)).toEqual(["1", "2"]);
    expect(mountedB.values().map((r) => r.id)).toEqual(["1"]);

    // Attach listeners to mountedA BEFORE calling updateParams to prove rewiring across delegate switch!
    let deltaNotifications = 0;
    const observedCounts: number[] = [];
    const unsubRows = mountedA.rows.subscribe(() => {
      deltaNotifications++;
    });
    const unsubCount = mountedA.count.subscribe((c) => observedCounts.push(c));

    // Switch mountedA to p2 while mountedB stays co-mounted on shared CutA (p1)!
    mountedA.updateParams({ "projectFilter.projectId": ["p2"] });
    await transport.idle();

    expect(server.stats().activeCuts).toBe(2);
    expect(mountedA.values().map((r) => r.id)).toEqual(["3", "4"]);
    expect(mountedA.params()).toEqual({ "projectFilter.projectId": ["p2"] });
    expect(deltaNotifications).toBeGreaterThan(0);
    // ViewB remains 100% undisturbed on p1!
    expect(mountedB.values().map((r) => r.id)).toEqual(["1"]);

    // Live mutations on BOTH p1 and p2 route independently to ViewB and ViewA!
    server.insert(issuesTbl, { id: "5", projectId: "p1", title: "P1 New Open", status: "open" });
    server.insert(issuesTbl, { id: "6", projectId: "p2", title: "P2 New Closed", status: "closed" });
    await transport.idle();

    expect(mountedA.values().map((r) => r.id)).toEqual(["3", "4", "6"]);
    expect(mountedB.values().map((r) => r.id)).toEqual(["1", "5"]);
    expect(observedCounts).toContain(3);

    // Subsequent updateParams on detached mountedA also works!
    mountedA.updateParams({ "projectFilter.projectId": ["p1"] });
    await transport.idle();
    expect(mountedA.values().map((r) => r.id)).toEqual(["1", "2", "5"]);

    unsubRows();
    unsubCount();
    mountedA.dispose();
    await transport.idle();
    expect(server.stats().activeCuts).toBe(1);
    expect(mountedB.values().map((r) => r.id)).toEqual(["1", "5"]);

    mountedB.dispose();
    await transport.idle();
    expect(server.stats().activeCuts).toBe(0);

    client.dispose();
    server.close();
  });

  it("Finding 4: client.park(mountedA, { ttlMs: 20 }) while ViewB is co-mounted keeps CutA alive past TTL until ViewB.dispose()", async () => {
    interface Issue {
      id: string;
      title: string;
      status: "open" | "closed";
    }

    const issuesTbl = table<Issue>("issues", { key: "id" });
    const allView = defineView({
      name: "allIssues",
      tables: { issues: issuesTbl },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .select(({ issues }) => ({ id: issues.id, title: issues.title, status: issues.status }))
          .orderBy(({ issues }) => issues.id),
    });
    const openView = defineView({
      name: "openIssues",
      tables: { issues: issuesTbl },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .where(({ issues }) => eq(issues.status, "open"))
          .select(({ issues }) => ({ id: issues.id, title: issues.title }))
          .orderBy(({ issues }) => issues.id),
    });

    const bundle: CompiledPlanBundle = {
      protocolVersion: 1,
      graphFingerprint: "g-park",
      bundleFingerprint: "b-park",
      views: {
        allIssues: {
          viewName: "allIssues",
          planFingerprint: "fp-park-all",
          rootTable: "issues",
          wireProjection: "minimal",
          projectedColumns: { issues: ["id", "status", "title"] },
        },
        openIssues: {
          viewName: "openIssues",
          planFingerprint: "fp-park-open",
          rootTable: "issues",
          wireProjection: "minimal",
          projectedColumns: { issues: ["id", "status", "title"] },
          mergedInto: "allIssues",
        },
      },
      mergedCuts: [
        {
          physicalCutName: "allIssues",
          rootTable: "issues",
          routeIds: ["board"],
          logicalViews: ["allIssues", "openIssues"],
          subsumedViews: ["openIssues"],
          unionProjectedColumns: { issues: ["id", "status", "title"] },
          clientRefinements: { openIssues: { columns: ["id", "title"] } },
          savedSubscriptions: 1,
        },
      ],
      relCountRewrites: [],
      pushdownRewrites: [],
      sqlProjections: {},
      routeSsrPlans: {},
    };

    const transport = createInMemoryTransport();
    const server = createServer({
      transport: transport.server,
      views: [allView, openView],
      tables: [issuesTbl],
      initialData: {
        issues: [
          { id: "1", title: "Initial Open", status: "open" },
          { id: "2", title: "Initial Closed", status: "closed" },
        ],
      },
      compiledPlans: bundle,
    });
    const client = createClient({
      transport: transport.client,
      views: [allView, openView],
      compiledPlans: bundle,
    });

    const mountedA = client.mount(allView);
    const mountedB = client.mount(openView);
    await transport.idle();

    expect(server.stats().subscribeCount).toBe(1);
    expect(server.stats().activeCuts).toBe(1);
    expect(mountedB.values()).toEqual([{ id: "1", title: "Initial Open" }]);

    // Park mountedA with short 20ms TTL while mountedB still holds CutA!
    client.park(mountedA, { ttlMs: 20 });
    // Double-dispose after park MUST be a safe no-op (must NOT decrement refCount again!)
    mountedA.dispose();

    // Wait 50ms (> 20ms TTL) -> CutA MUST STILL BE ALIVE and NOT evicted!
    await new Promise((r) => setTimeout(r, 50));
    await transport.idle();
    expect(server.stats().activeCuts).toBe(1);
    expect(client.inspect().preloadCount).toBe(0);

    // Live server insert MUST still reach mountedB!
    server.insert(issuesTbl, { id: "3", title: "After TTL Open", status: "open" });
    await transport.idle();
    expect(mountedB.values()).toEqual([
      { id: "1", title: "Initial Open" },
      { id: "3", title: "After TTL Open" },
    ]);

    // Disposing mountedB now brings refCount to 0 and tears down CutA cleanly!
    mountedB.dispose();
    await transport.idle();
    expect(server.stats().activeCuts).toBe(0);

    // When refCount reaches 0 on park, CutA IS parked and can be adopted with 0 extra subscribes!
    const mountedA2 = client.mount(allView);
    await transport.idle();
    const subsBeforePark = server.stats().subscribeCount;
    client.park(mountedA2, { ttlMs: 500 });
    expect(client.inspect().preloadCount).toBe(1);
    expect(server.stats().activeCuts).toBe(1);

    const mountedA3 = client.mount(allView);
    await transport.idle();
    expect(server.stats().subscribeCount).toBe(subsBeforePark);
    expect(mountedA3.values().map((r) => r.id)).toEqual(["1", "2", "3"]);

    mountedA3.dispose();
    await transport.idle();
    expect(server.stats().activeCuts).toBe(0);

    client.dispose();
    server.close();
  });
});
