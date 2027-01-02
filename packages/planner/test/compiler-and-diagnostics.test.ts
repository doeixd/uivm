import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  COMPILER_PROTOCOL_VERSION,
  analyzeApplication,
  compileApplication,
  diffGraphs,
  explainRoute,
  explainView,
  profileTrace,
  runUivmCli,
} from "../src/compiler.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const PULSE_ROOT = path.join(REPO_ROOT, "examples/fullstack-vite-plus");

describe("UIVM static analyzer on real Pulse fixture", () => {
  it("analyzes real Pulse shared routes/views/fragments/tables from disk without booting the app", () => {
    const graph = analyzeApplication({
      entry: "src/shared/routes.ts",
      rootDir: PULSE_ROOT,
    });

    expect(graph.version).toBe(COMPILER_PROTOCOL_VERSION);
    expect(graph.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(graph.modules.map((m) => m.id)).toEqual(
      expect.arrayContaining([
        "src/db/schema.ts",
        "src/shared/fragments.ts",
        "src/shared/routes.ts",
        "src/shared/tables.ts",
        "src/shared/views.ts",
      ]),
    );

    const byKind = (kind: string) => graph.nodes.filter((n) => n.kind === kind).map((n) => n.name);

    // Server tables derived from Drizzle schema
    expect(byKind("table")).toEqual(expect.arrayContaining(["comments", "issues", "projects"]));
    const issuesNode = graph.nodes.find((n) => n.kind === "table" && n.name === "issues");
    expect(issuesNode?.metadata.fields?.map((f) => f.name)).toEqual(
      expect.arrayContaining(["id", "projectId", "key", "title", "status", "priority", "done"]),
    );
    const statusField = issuesNode?.metadata.fields?.find((f) => f.name === "status");
    expect(statusField?.enumValues).toEqual(["backlog", "in_progress", "done"]);

    // Local tables & singletons & collections
    expect(byKind("localTable")).toContain("toasts");
    const toastsNode = graph.nodes.find((n) => n.kind === "localTable" && n.name === "toasts");
    expect(toastsNode?.metadata.maxRows).toBe(3);
    expect(toastsNode?.metadata.ttlMs).toBeDefined();
    expect(byKind("localSingleton")).toEqual(
      expect.arrayContaining(["filters", "theme", "runtime", "ui", "projectModal", "issueDraft", "commentDraft"]),
    );
    expect(byKind("collection")).toContain("pulse:pins");
    expect(byKind("db")).toContain("pulseDb");

    // Fragments (including extended fragment inheriting fields + include)
    expect(byKind("fragment")).toEqual(
      expect.arrayContaining([
        "CommentItemFragment",
        "IssueDetailFragment",
        "IssueRowFragment",
        "ProjectCardFragment",
      ]),
    );
    const detailFrag = graph.nodes.find((n) => n.kind === "fragment" && n.name === "IssueDetailFragment");
    expect(detailFrag?.metadata.selectedFields).toEqual(
      expect.arrayContaining(["id", "title", "description", "status", "priority"]),
    );
    expect(detailFrag?.metadata.includes?.[0]?.field).toBe("comments");
    expect(detailFrag?.metadata.includes?.[0]?.projectedFields).toEqual(
      expect.arrayContaining(["author", "body", "createdAt", "id", "issueId"]),
    );

    const discussion = graph.nodes.find(n => n.kind === "fragment" && n.name === "IssueDiscussionFragment");
    expect(discussion?.metadata.selectedFields).toEqual(["id", "projectId"]);
    const comments = detailFrag!.metadata.includes![0]!;
    expect(discussion?.metadata.includes).toMatchObject([{
      field: "comments", on: comments.on, orderBy: comments.orderBy, projectedFields: comments.projectedFields,
    }]);

    // Views, derived views & derived values
    expect(byKind("view")).toEqual(
      expect.arrayContaining([
        "activeProject",
        "allProjects",
        "issueCommentCounts",
        "issueDetail",
        "pinnedIssues",
        "projectIssues",
        "projectStats",
      ]),
    );
    expect(byKind("derivedView")).toEqual(
      expect.arrayContaining(["filteredIssues", "overviewProjects"]),
    );
    expect(byKind("derivedValue")).toContain("totalIssues");

    // Routes & source spans
    expect(byKind("route")).toEqual(
      expect.arrayContaining(["issueDetail", "issues", "overview", "project", "projectIndex", "settings"]),
    );
    const projectIssues = graph.nodes.find((n) => n.name === "projectIssues");
    expect(projectIssues?.sourceSpan.file).toBe("src/shared/views.ts");
    expect(projectIssues?.sourceSpan.line).toBeGreaterThan(50);
    expect(projectIssues?.metadata.limit).toBe(25);

    // UIVM201 must automatically fire for filteredIssues after projectIssues.limit(25)
    const uivm201 = graph.diagnostics.filter((d) => d.code === "UIVM201");
    expect(uivm201.length).toBe(1);
    expect(uivm201[0]!.evidence.derivedView).toBe("filteredIssues");
    expect(uivm201[0]!.evidence.parentView).toBe("projectIssues");
    expect(uivm201[0]!.evidence.limit).toBe(25);
    expect(uivm201[0]!.message).toContain("limit(25)");
    expect(uivm201[0]!.message).toContain("26");

    // Bounded toasts table must NOT trigger UIVM204
    expect(graph.diagnostics.filter((d) => d.code === "UIVM204")).toHaveLength(0);
    // Valid Pulse shared code must NOT trigger UIVM101 or UIVM103
    expect(graph.diagnostics.filter((d) => d.code === "UIVM101")).toHaveLength(0);
    expect(graph.diagnostics.filter((d) => d.code === "UIVM103")).toHaveLength(0);
  });

  it("explains real Pulse views and routes with ordered pipeline stages and layout chains", () => {
    const graph = analyzeApplication({
      entry: "src/shared/routes.ts",
      rootDir: PULSE_ROOT,
    });

    const filteredExp = explainView(graph, "filteredIssues");
    expect(filteredExp.placement).toBe("hybrid");
    expect(filteredExp.parentViews).toContain("projectIssues");
    expect(filteredExp.stages.map((s) => s.stage)).toEqual([
      "server-predicate",
      "server-order-limit",
      "client-filter",
      "client-map",
      "dom-list",
    ]);
    expect(filteredExp.stages.find((s) => s.stage === "server-order-limit")?.limit).toBe(25);
    expect(filteredExp.parameterSources).toEqual([
      expect.objectContaining({
        param: "projectId",
        suppliedBy: expect.arrayContaining(["route:project (/projects/:projectId)"]),
      }),
    ]);
    expect(filteredExp.diagnostics.some((d) => d.code === "UIVM201")).toBe(true);

    const countsExp = explainView(graph, "issueCommentCounts");
    expect(countsExp.placement).toBe("server");
    expect(countsExp.stages.some((s) => s.stage === "server-aggregate")).toBe(true);

    const routeExp = explainRoute(graph, "issueDetail");
    expect(routeExp.fullPath).toBe("/projects/:projectId/issues/:issueId");
    expect(routeExp.layoutChain.map((l) => l.routeId)).toEqual(["project", "issueDetail"]);
    expect(routeExp.params).toEqual(["issueId", "projectId"]);
    expect(routeExp.viewsOwned).toEqual(
      expect.arrayContaining(["activeProject", "allProjects", "issueDetail", "projectIssueIndex"]),
    );
  });
});

describe("Structured Diagnostics (UIVM101–UIVM301), suppressions & severity overrides", () => {
  it("UIVM101: detects missing projected field, invalid relationship key, unknown ref, unprojected consumer read, and incompatible codec", () => {
    const graph = analyzeApplication({
      entry: "src/app.ts",
      files: {
        "src/app.ts": `
          import { table, fragment, includeFragment, view, eq } from "@doeixd/uivm/client";

          export const issues = table("issues", {
            fields: {
              id: { type: "string", primaryKey: true },
              title: { type: "string" },
              done: { type: "boolean", codec: "date" },
            },
          });

          export const comments = table("comments", {
            fields: {
              id: { type: "string", primaryKey: true },
              issueId: { type: "string" },
              body: { type: "string" },
            },
          });

          export const CommentFrag = fragment(comments, {
            id: true,
            body: true,
          });

          export const BadIssueFrag = fragment(issues, {
            id: true,
            nonExistentCol: true,
            comments: includeFragment(CommentFrag, {
              on: (issue, comment) => eq(comment.wrongFk, issue.id),
            }),
          });

          export const leanIssuesView = view("leanIssues", {
            from: { issues },
            query: (q, t) =>
              q.from({ issues: t.issues }).select(({ issues: i }) => ({ id: i.id })),
          });

          export const brokenDerived = view("brokenDerived", {
            from: leanIssuesView,
            filter: (row) => row.title.includes("bug"),
          });

          export const ghostView = view("ghostView", {
            from: { missingTable },
            query: (q, t) => q.from({ missingTable: t.missingTable }),
          });
        `,
      },
    });

    const d101 = graph.diagnostics.filter((d) => d.code === "UIVM101");
    expect(d101.length).toBeGreaterThanOrEqual(5);
    expect(d101.some((d) => d.evidence.field === "nonExistentCol" && d.evidence.context === "fragment")).toBe(true);
    expect(d101.some((d) => d.evidence.field === "wrongFk" && d.evidence.context === "relation")).toBe(true);
    expect(d101.some((d) => d.evidence.field === "title" && d.evidence.context === "consumer")).toBe(true);
    expect(d101.some((d) => d.evidence.missingReference === "missingTable")).toBe(true);
    expect(d101.some((d) => d.evidence.codec === "date" && d.evidence.columnType === "boolean")).toBe(true);
    for (const d of d101) {
      expect(d.severity).toBe("error");
      expect(d.confidence).toBe("proven");
      expect(d.suggestedAction.length).toBeGreaterThan(5);
    }
  });

  it("UIVM102: detects form writing unpublished/read-only field, omitting required context, and incomplete enum options", () => {
    const graph = analyzeApplication({
      entry: "src/forms.ts",
      files: {
        "src/forms.ts": `
          import { table, defineForm } from "@doeixd/uivm/client";

          export const priorities = ["low", "medium", "high", "urgent"] as const;

          export const issues = table("issues", {
            fields: {
              id: { type: "string", primaryKey: true, readOnly: true },
              title: { type: "string" },
              priority: { type: "string", enum: priorities },
              internalAudit: { type: "string", private: true },
            },
            publish: {
              read: ["id", "title", "priority"],
              create: ["title", "priority"],
            },
            requiredContext: ["projectId"],
          });

          export const createIssueForm = defineForm("createIssue", {
            table: issues,
            fields: {
              title: {},
              internalAudit: {},
              id: {},
              priority: { options: ["low", "medium", "high"] },
            },
          });
        `,
      },
    });

    const d102 = graph.diagnostics.filter((d) => d.code === "UIVM102");
    expect(d102.some((d) => d.evidence.field === "internalAudit" && d.evidence.reason === "private")).toBe(true);
    expect(d102.some((d) => d.evidence.field === "id" && d.evidence.reason === "readOnly")).toBe(true);
    expect(d102.some((d) => d.evidence.missingContext === "projectId")).toBe(true);
    expect(
      d102.some(
        (d) =>
          d.evidence.field === "priority" &&
          Array.isArray(d.evidence.missingValues) &&
          (d.evidence.missingValues as string[]).includes("urgent"),
      ),
    ).toBe(true);
  });

  it("UIVM103: detects multi-hop client -> shared -> server import chain and SSR browser global capture, ignoring type-only imports", () => {
    const graph = analyzeApplication({
      entry: ["src/client/page.ts", "src/shared/ssrSafeCheck.ts"],
      files: {
        "src/client/page.ts": `
          import { helper } from "../shared/bridge.js";
          import type { ServerOnlyType } from "../server/db.js";
          export const render = () => helper();
          export type Unused = ServerOnlyType;
        `,
        "src/shared/bridge.ts": `
          import { openDb } from "../server/db.js";
          export const helper = () => openDb();
        `,
        "src/server/db.ts": `
          import { DatabaseSync } from "node:sqlite";
          export type ServerOnlyType = { ok: boolean };
          export const openDb = () => new DatabaseSync(":memory:");
        `,
        "src/shared/ssrSafeCheck.ts": `
          export const initialTheme = window.localStorage.getItem("theme");
        `,
      },
    });

    const d103 = graph.diagnostics.filter((d) => d.code === "UIVM103");
    const chainDiag = d103.find((d) => Array.isArray(d.evidence.importChain));
    expect(chainDiag).toBeDefined();
    expect(chainDiag!.evidence.importChain).toEqual([
      "src/client/page.ts",
      "src/shared/bridge.ts",
      "src/server/db.ts",
      "node:sqlite",
    ]);
    expect(chainDiag!.message).toContain(
      "src/client/page.ts -> src/shared/bridge.ts -> src/server/db.ts -> node:sqlite",
    );

    const globalDiag = d103.find((d) => d.evidence.browserGlobal === "window");
    expect(globalDiag).toBeDefined();
    expect(globalDiag!.sourceSpan.file).toBe("src/shared/ssrSafeCheck.ts");
  });

  it("UIVM201: detects local filter after server .limit(N), plus inline uivm-ignore suppression and severity overrides", () => {
    const baseFiles = {
      "src/views.ts": `
        import { table, localSingleton, view, defineDerivedView } from "@doeixd/uivm/client";
        export const issues = table("issues", { fields: { id: "string", title: "string" } });
        export const filters = localSingleton("filters", { search: "" });
        export const topIssues = view("topIssues", {
          from: { issues },
          query: (q, t) => q.from({ issues: t.issues }).orderBy(({ issues: i }) => i.id).limit(50),
        });
        export const searchedIssues = defineDerivedView({
          name: "searchedIssues",
          from: topIssues,
          state: { filters },
          filter: (row, { filters: f }) => row.title.includes(f.search),
        });
      `,
    };

    const gWarn = analyzeApplication({ entry: "src/views.ts", files: baseFiles });
    const d201 = gWarn.diagnostics.find((d) => d.code === "UIVM201");
    expect(d201).toBeDefined();
    expect(d201!.severity).toBe("warn");
    expect(d201!.suppressed).toBeUndefined();

    // Per-code severity override: error
    const gErr = analyzeApplication({
      entry: "src/views.ts",
      files: baseFiles,
      diagnostics: { UIVM201: "error" },
    });
    expect(gErr.diagnostics.find((d) => d.code === "UIVM201")?.severity).toBe("error");

    // Per-code severity override: off
    const gOff = analyzeApplication({
      entry: "src/views.ts",
      files: baseFiles,
      diagnostics: { UIVM201: "off" },
    });
    expect(gOff.diagnostics.filter((d) => d.code === "UIVM201")).toHaveLength(0);

    // Inline `// uivm-ignore UIVM201: <reason>` suppression
    const gSuppressed = analyzeApplication({
      entry: "src/views.ts",
      files: {
        "src/views.ts": baseFiles["src/views.ts"].replace(
          "export const searchedIssues =",
          "// uivm-ignore UIVM201: UI explicitly labeled Filter loaded 50 issues\n        export const searchedIssues =",
        ),
      },
    });
    const sup = gSuppressed.diagnostics.find((d) => d.code === "UIVM201");
    expect(sup?.suppressed).toBe(true);
    expect(sup?.suppressionReason).toContain("Filter loaded 50 issues");
  });

  it("UIVM202: detects nested includeFragment projecting child columns when consumers only read .keys().length", () => {
    const graph = analyzeApplication({
      entry: "src/client/IssuesList.ts",
      files: {
        "src/shared/model.ts": `
          import { table, fragment, includeFragment, view, eq } from "@doeixd/uivm/client";
          export const issues = table("issues", { fields: { id: "string", title: "string" } });
          export const comments = table("comments", { fields: { id: "string", issueId: "string", body: "string", author: "string" } });
          export const CommentFrag = fragment(comments, { id: true, issueId: true, body: true, author: true });
          export const IssueWithCommentsFrag = fragment(issues, {
            id: true,
            title: true,
            comments: includeFragment(CommentFrag, {
              on: (issue, c) => eq(c.issueId, issue.id),
              limit: 50,
            }),
          });
          export const issuesView = view("issuesWithComments", {
            from: { issues, comments },
            query: (q, t) => q.from({ issues: t.issues }).select(({ issues: i }) => IssueWithCommentsFrag.select(q, i, t)),
          });
        `,
        "src/client/IssuesList.ts": `
          import { defineSurface } from "@doeixd/uivm/client";
          import { issuesView } from "../shared/model.js";
          export const IssuesList = defineSurface(
            { views: { issues: issuesView } },
            (req) => req.views.issues.map((item) => item.comments.keys().length),
          );
        `,
      },
    });

    const d202 = graph.diagnostics.filter((d) => d.code === "UIVM202");
    expect(d202.length).toBeGreaterThanOrEqual(1);
    expect(d202[0]!.evidence.includeField).toBe("comments");
    expect(d202[0]!.evidence.projectedFields).toEqual(expect.arrayContaining(["author", "body"]));
    expect(d202[0]!.evidence.nonKeyFieldReads).toBe(0);
    expect(d202[0]!.relatedSites?.length).toBeGreaterThan(0);
  });

  it("UIVM203: detects candidate unused route view (Settings declaring projectIssuesView), duplicate subscriptions, and unbounded include", () => {
    const graph = analyzeApplication({
      entry: "src/client/router.ts",
      files: {
        "src/shared/views.ts": `
          import { table, fragment, includeFragment, view, eq } from "@doeixd/uivm/client";
          export const projects = table("projects", { fields: { id: "string", name: "string" } });
          export const issues = table("issues", { fields: { id: "string", projectId: "string", title: "string" } });
          export const comments = table("comments", { fields: { id: "string", issueId: "string", body: "string" } });
          export const CommentFrag = fragment(comments, { id: true, body: true });
          export const IssueFrag = fragment(issues, {
            id: true,
            title: true,
            comments: includeFragment(CommentFrag, { on: (i, c) => eq(c.issueId, i.id) }),
          });
          export const activeProjectView = view("activeProject", {
            from: { projects },
            query: (q, t) => q.from({ projects: t.projects }).select(({ projects: p }) => ({ id: p.id, name: p.name })),
          });
          export const projectIssuesView = view("projectIssues", {
            from: { issues },
            query: (q, t) => q.from({ issues: t.issues }).orderBy(({ issues: i }) => i.id).limit(100),
          });
          export const duplicateIssuesView = view("duplicateIssues", {
            from: { issues },
            query: (q, t) => q.from({ issues: t.issues }).orderBy(({ issues: i }) => i.id).limit(100),
          });
        `,
        "src/client/SettingsPage.ts": `
          import { defineSurface } from "@doeixd/uivm/client";
          import { activeProjectView } from "../shared/views.js";
          export const SettingsPage = defineSurface(
            { views: { project: activeProjectView } },
            (req) => req.views.project,
          );
        `,
        "src/client/router.ts": `
          import { defineRoute, defineRouter } from "@doeixd/uivm/router";
          import { activeProjectView, projectIssuesView, duplicateIssuesView, IssueFrag } from "../shared/views.js";
          import { SettingsPage } from "./SettingsPage.js";
          export const routes = [
            defineRoute({
              id: "settings",
              path: "/projects/:projectId/settings",
              views: [activeProjectView, projectIssuesView],
            }),
          ];
          export const routerDef = defineRouter({ routes });
          export const clientRouter = routerDef.withSurfaces({ settings: SettingsPage });
          export const keep = [duplicateIssuesView, IssueFrag];
        `,
      },
    });

    const d203 = graph.diagnostics.filter((d) => d.code === "UIVM203");
    expect(
      d203.some(
        (d) =>
          d.evidence.kind === "unused-route-view" &&
          d.evidence.routeId === "settings" &&
          d.evidence.view === "projectIssues",
      ),
    ).toBe(true);
    expect(
      d203.some(
        (d) =>
          d.evidence.kind === "duplicate-subscription" &&
          d.evidence.view === "duplicateIssues",
      ),
    ).toBe(true);
    expect(
      d203.some(
        (d) =>
          d.evidence.kind === "unbounded-include" &&
          d.evidence.includeField === "comments",
      ),
    ).toBe(true);

    const settingsRoute = explainRoute(graph, "settings");
    expect(settingsRoute.candidateUnusedViews).toContain("projectIssues");
  });

  it("UIVM204: detects colliding persist storage keys and unbounded append-only localTable", () => {
    const graph = analyzeApplication({
      entry: "src/local.ts",
      files: {
        "src/local.ts": `
          import { localSingleton, localTable } from "@doeixd/uivm/client";
          export const draftA = localSingleton("draftA", { text: "" }, { persist: "app:draft" });
          export const draftB = localSingleton("draftB", { text: "" }, { persist: "app:draft" });
          export const unboundedLogs = localTable("unboundedLogs", { key: "id" });
          export const boundedToasts = localTable("boundedToasts", { key: "id", maxRows: 5 });
        `,
      },
    });

    const d204 = graph.diagnostics.filter((d) => d.code === "UIVM204");
    expect(
      d204.some(
        (d) =>
          d.evidence.kind === "persist-key-collision" &&
          d.evidence.storageKey === "app:draft" &&
          d.severity === "error",
      ),
    ).toBe(true);
    expect(
      d204.some(
        (d) =>
          d.evidence.kind === "unbounded-local-table" &&
          d.evidence.localTable === "unboundedLogs" &&
          d.severity === "warn",
      ),
    ).toBe(true);
    expect(d204.some((d) => d.evidence.localTable === "boundedToasts")).toBe(false);
  });

  it("UIVM301: detects hydration/plan fingerprint mismatch and uncleaned client.mount resource pattern", () => {
    const graph = analyzeApplication({
      entry: "src/client/boot.ts",
      expectedFingerprints: {
        activeIssues: "stale-fingerprint-0000",
      },
      files: {
        "src/client/boot.ts": `
          import { table, view } from "@doeixd/uivm/client";
          export const issues = table("issues", { fields: { id: "string" } });
          export const activeIssues = view("activeIssues", {
            from: { issues },
            query: (q, t) => q.from({ issues: t.issues }),
          });
          export function leakyBoot(client: any) {
            client.mount(activeIssues);
            const cleaned = client.mount(activeIssues);
            cleaned.dispose();
            hydrate(client, { planFingerprint: "deadbeef00000000" });
          }
        `,
      },
    });

    const d301 = graph.diagnostics.filter((d) => d.code === "UIVM301");
    expect(
      d301.some(
        (d) =>
          d.evidence.kind === "fingerprint-mismatch" &&
          d.evidence.name === "activeIssues" &&
          d.severity === "error",
      ),
    ).toBe(true);
    expect(
      d301.some(
        (d) =>
          d.evidence.kind === "hydration-fingerprint-mismatch" &&
          d.evidence.expectedFingerprint === "deadbeef00000000",
      ),
    ).toBe(true);
    const uncleaned = d301.filter((d) => d.evidence.kind === "uncleaned-resource");
    expect(uncleaned).toHaveLength(1);
    expect(uncleaned[0]!.evidence.callee).toBe("client.mount");
  });

  it("records opaque nodes with reasons and optional user descriptors for dynamic factories", () => {
    const graph = analyzeApplication({
      entry: "src/dynamic.ts",
      descriptors: {
        dynamicBoardView: { kind: "view", note: "runtime-generated" },
      },
      files: {
        "src/dynamic.ts": `
          export const dynamicBoardView = createDynamicView(getRuntimeName());
        `,
      },
    });

    const opaque = graph.nodes.find((n) => n.kind === "opaque" && n.name === "dynamicBoardView");
    expect(opaque).toBeDefined();
    expect(opaque!.metadata.opaqueReason).toContain("createDynamicView");
    expect(opaque!.metadata.descriptor).toEqual({ kind: "view", note: "runtime-generated" });
  });
});

describe("diffGraphs (PR plan diff)", () => {
  it("detects placement shift (server -> client), expanded projections, added/removed views, new diagnostics, and breaking fingerprint changes", () => {
    const before = analyzeApplication({
      entry: "src/views.ts",
      files: {
        "src/views.ts": `
          import { table, view } from "@doeixd/uivm/client";
          export const issues = table("issues", {
            fields: { id: "string", title: "string", description: "string" },
          });
          export const issueList = view("issueList", {
            from: { issues },
            query: (q, t) =>
              q.from({ issues: t.issues })
                .select(({ issues: i }) => ({ id: i.id, title: i.title }))
                .limit(50),
          });
          export const legacyView = view("legacyView", {
            from: { issues },
            query: (q, t) => q.from({ issues: t.issues }),
          });
        `,
      },
    });

    const after = analyzeApplication({
      entry: "src/views.ts",
      files: {
        "src/views.ts": `
          import { table, localTable, localSingleton, view } from "@doeixd/uivm/client";
          export const issues = table("issues", {
            fields: { id: "string", title: "string", description: "string" },
          });
          export const localIssues = localTable("localIssues", { key: "id" });
          export const filters = localSingleton("filters", { q: "" });
          export const issueList = view("issueList", {
            from: { localIssues },
            query: (q, t) =>
              q.from({ localIssues: t.localIssues })
                .select(({ localIssues: i }) => ({ id: i.id, title: i.title, description: i.description }))
                .limit(100),
          });
          export const addedView = view("addedView", {
            from: { issues },
            query: (q, t) => q.from({ issues: t.issues }),
          });
        `,
      },
    });

    const diff = diffGraphs(before, after);
    expect(diff.changed).toBe(true);
    expect(diff.addedViews).toEqual(["addedView"]);
    expect(diff.removedViews).toEqual(["legacyView"]);
    expect(diff.placementShifts).toEqual([
      expect.objectContaining({
        name: "issueList",
        from: "server",
        to: "client",
      }),
    ]);
    expect(diff.expandedProjections).toEqual([
      expect.objectContaining({
        name: "issueList",
        addedFields: ["description"],
      }),
    ]);
    expect(diff.breakingChanges.some((b) => b.name === "issueList")).toBe(true);
    expect(diff.newDiagnostics.some((d) => d.code === "UIVM204")).toBe(true);
  });
});

describe("compileApplication (deterministic target compilation & client allowlisting)", () => {
  it("emits byte-for-byte identical output across reversed inputs and strictly strips private columns & server imports from client output", () => {
    const fileA = `
      import { table, defineForm, view } from "@doeixd/uivm/client";
      export const users = table("users", {
        fields: {
          id: { type: "string", primaryKey: true },
          displayName: { type: "string" },
          passwordHash: { type: "string", private: true },
          internalSecret: { type: "string" },
        },
        publish: {
          read: ["id", "displayName"],
          create: ["displayName"],
          private: ["passwordHash", "internalSecret"],
        },
      });
      export const userProfileView = view("userProfile", {
        from: { users },
        query: (q, t) =>
          q.from({ users: t.users }).select(({ users: u }) => ({
            id: u.id,
            displayName: u.displayName,
            passwordHash: u.passwordHash,
          })),
      });
      export const updateUserForm = defineForm("updateUser", {
        table: users,
        fields: ["displayName", "passwordHash"],
      });
    `;
    const fileB = `
      import { defineRoute } from "@doeixd/uivm/router";
      import { userProfileView } from "./a.js";
      export const routes = [
        defineRoute({ id: "profile", path: "/profile", views: [userProfileView] }),
      ];
    `;
    const fileServer = `
      import { DatabaseSync } from "node:sqlite";
      export const sqliteMarker = DatabaseSync;
    `;

    const g1 = analyzeApplication({
      entry: ["src/a.ts", "src/b.ts", "src/server/db.ts"],
      files: {
        "src/a.ts": fileA,
        "src/b.ts": fileB,
        "src/server/db.ts": fileServer,
      },
    });

    const g2 = analyzeApplication({
      entry: ["src/server/db.ts", "src/b.ts", "src/a.ts"],
      files: {
        "src/server/db.ts": fileServer,
        "src/b.ts": fileB,
        "src/a.ts": fileA,
      },
    });

    const client1 = compileApplication(g1, { target: "client" });
    const client2 = compileApplication(g2, { target: "client" });
    const server1 = compileApplication(g1, { target: "server" });

    // Byte-for-byte determinism regardless of input ordering
    expect(g1.fingerprint).toBe(g2.fingerprint);
    expect(client1.fingerprint).toBe(client2.fingerprint);
    expect(client1.files).toEqual(client2.files);

    // Virtual module set
    expect(Object.keys(client1.files)).toEqual([
      "virtual:uivm/forms",
      "virtual:uivm/plans",
      "virtual:uivm/queries",
      "virtual:uivm/routes",
      "virtual:uivm/schema",
    ]);

    // Client target MUST NEVER leak private columns or server-only modules
    const allClientOutput = Object.values(client1.files).join("\n");
    expect(allClientOutput).toContain("displayName");
    expect(allClientOutput).not.toContain("passwordHash");
    expect(allClientOutput).not.toContain("internalSecret");
    expect(allClientOutput).not.toContain("node:sqlite");
    expect(allClientOutput).not.toContain("sqliteMarker");

    // Server target retains private columns for server runtime & validation
    expect(server1.modules.schema.code).toContain("passwordHash");
    expect(server1.modules.queries.code).toContain("passwordHash");
  });
});

describe("Headless CLI (`runUivmCli`)", () => {
  const cleanFiles = {
    "src/uivm.app.ts": `
      import { table, view } from "@doeixd/uivm/client";
      import { defineRoute } from "@doeixd/uivm/router";
      export const projects = table("projects", {
        fields: { id: { type: "string", primaryKey: true }, name: { type: "string" } },
      });
      export const allProjectsView = view("allProjects", {
        from: { projects },
        query: (q, t) =>
          q.from({ projects: t.projects })
            .select(({ projects: p }) => ({ id: p.id, name: p.name }))
            .orderBy(({ projects: p }) => p.id),
      });
      export const routes = [
        defineRoute({ id: "home", path: "/", views: [allProjectsView] }),
      ];
    `,
  };

  it("supports inspect --json, explain --json, routes, schema, analyze --json, and check --strict", () => {
    const inspectRes = runUivmCli(["inspect", "--json"], { files: cleanFiles });
    expect(inspectRes.exitCode).toBe(0);
    const inspected = JSON.parse(inspectRes.stdout);
    expect(inspected.version).toBe(1);
    expect(inspected.nodes.some((n: { name: string }) => n.name === "allProjects")).toBe(true);

    const explainRes = runUivmCli(["explain", "allProjects", "--json"], { files: cleanFiles });
    expect(explainRes.exitCode).toBe(0);
    const explained = JSON.parse(explainRes.stdout);
    expect(explained.name).toBe("allProjects");
    expect(explained.stages.some((s: { stage: string }) => s.stage === "server-order-limit")).toBe(true);

    const routesRes = runUivmCli(["routes"], { files: cleanFiles });
    expect(routesRes.exitCode).toBe(0);
    expect(routesRes.stdout).toContain("home (/)");

    const schemaRes = runUivmCli(["schema"], { files: cleanFiles });
    expect(schemaRes.exitCode).toBe(0);
    expect(schemaRes.stdout).toContain("[table] projects");

    const analyzeRes = runUivmCli(["analyze", "--json"], { files: cleanFiles });
    expect(analyzeRes.exitCode).toBe(0);
    const analyzed = JSON.parse(analyzeRes.stdout);
    expect(analyzed.views).toHaveLength(1);
    expect(analyzed.routes).toHaveLength(1);

    // Clean app passes check --strict
    const okCheck = runUivmCli(["check", "--strict"], { files: cleanFiles });
    expect(okCheck.exitCode).toBe(0);

    // Error app fails check --strict with exitCode 1
    const brokenFiles = {
      "src/uivm.app.ts": `
        import { localSingleton } from "@doeixd/uivm/client";
        export const a = localSingleton("a", { x: 1 }, { persist: "dup:key" });
        export const b = localSingleton("b", { x: 2 }, { persist: "dup:key" });
      `,
    };
    const failCheck = runUivmCli(["check", "--strict"], { files: brokenFiles });
    expect(failCheck.exitCode).toBe(1);
    expect(failCheck.stderr).toContain("UIVM204");
  });

  it("supports generate --check (passing when up-to-date, failing with exitCode 1 on drift)", () => {
    const graph = analyzeApplication({ entry: "src/uivm.app.ts", files: cleanFiles });
    const compiledClient = compileApplication(graph, { target: "client" });

    // Self-check without --out passes on clean app
    const selfCheck = runUivmCli(["generate", "--check"], { files: cleanFiles });
    expect(selfCheck.exitCode).toBe(0);

    // Exact match against --out passes
    const upToDateFiles: Record<string, string> = {
      ...cleanFiles,
      "gen/client/forms.ts": compiledClient.modules.forms.code,
      "gen/client/plans.ts": compiledClient.modules.plans.code,
      "gen/client/queries.ts": compiledClient.modules.queries.code,
      "gen/client/routes.ts": compiledClient.modules.routes.code,
      "gen/client/schema.ts": compiledClient.modules.schema.code,
    };
    const matchRes = runUivmCli(["generate", "--check", "--target", "client", "--out", "gen"], {
      files: upToDateFiles,
    });
    expect(matchRes.exitCode).toBe(0);

    // Drifted file fails with exitCode 1
    const driftedRes = runUivmCli(["generate", "--check", "--target", "client", "--out", "gen"], {
      files: {
        ...upToDateFiles,
        "gen/client/schema.ts": "// stale file\n",
      },
    });
    expect(driftedRes.exitCode).toBe(1);
    expect(driftedRes.stderr).toContain("gen/client/schema.ts");
  });

  it("supports profile --trace <file> and profileTrace()", () => {
    const tracePayload = {
      version: 1,
      events: [
        { version: 1, kind: "bind", definitionId: "view:projectIssues", durationMs: 1.5 },
        {
          version: 1,
          kind: "delta",
          definitionId: "view:projectIssues",
          rowsIn: 100,
          rowsOut: 100,
          bytes: 4096,
          durationMs: 4.2,
        },
        {
          version: 1,
          kind: "derive",
          definitionId: "derivedView:filteredIssues",
          rowsIn: 100,
          rowsOut: 12,
          durationMs: 0.8,
        },
        { version: 1, kind: "bind", definitionId: "derivedView:filteredIssues", durationMs: 0.4 },
        { version: 1, kind: "dispose", definitionId: "derivedView:filteredIssues", durationMs: 0.2 },
      ],
    };

    const direct = profileTrace(tracePayload);
    expect(direct.totalEvents).toBe(5);
    expect(direct.totalBytes).toBe(4096);
    expect(direct.definitions["view:projectIssues"]?.retainedBinds).toBe(1);
    expect(direct.definitions["derivedView:filteredIssues"]?.retainedBinds).toBe(0);

    const cliRes = runUivmCli(["profile", "--trace", "pulse.redacted.json", "--json"], {
      files: {
        "pulse.redacted.json": JSON.stringify(tracePayload),
      },
    });
    expect(cliRes.exitCode).toBe(0);
    const parsed = JSON.parse(cliRes.stdout);
    expect(parsed.totalEvents).toBe(5);
    expect(parsed.totalBytes).toBe(4096);
    expect(parsed.byKind.delta).toBe(1);
  });
});

describe("Hardening: cycles, re-exports, syntax/missing files, suppressions, diff, trace & CLI edge cases", () => {
  it("handles circular module imports, circular re-exports, cyclic fragments, and cyclic derivedViews without hanging or crashing", () => {
    const graph = analyzeApplication({
      entry: "src/a.ts",
      files: {
        "src/a.ts": `
          export * from "./b.js";
          import { viewB, FragB } from "./b.js";
          import { table, fragment, defineDerivedView } from "@doeixd/uivm/client";
          export const items = table("items", { fields: { id: "string", title: "string" } });
          export const FragA = FragB.extend({ title: true });
          export const viewA = defineDerivedView({
            name: "viewA",
            from: viewB,
            filter: (row) => Boolean(row.id),
          });
        `,
        "src/b.ts": `
          export * from "./a.js";
          import { viewA, FragA } from "./a.js";
          import { defineDerivedView } from "@doeixd/uivm/client";
          export const FragB = FragA.extend({ id: true });
          export const viewB = defineDerivedView({
            name: "viewB",
            from: viewA,
            filter: (row) => Boolean(row.title),
          });
        `,
      },
    });

    expect(graph.modules.map((m) => m.id)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(graph.nodes.some((n) => n.name === "viewA")).toBe(true);
    expect(graph.nodes.some((n) => n.name === "viewB")).toBe(true);

    // explainView and compileApplication must also terminate cleanly on cyclic derived views
    const exp = explainView(graph, "viewA");
    expect(exp.name).toBe("viewA");
    const compiled = compileApplication(graph, { target: "client" });
    expect(compiled.modules.queries.code).toContain("viewA");
  });

  it("resolves export * from, export { x as y } from, local export aliases, aliased imports, type-only re-exports, and Windows backslash paths", () => {
    const graph = analyzeApplication({
      entry: "src\\client\\views.ts",
      files: {
        "src\\server\\secret.ts": `
          import { DatabaseSync } from "node:sqlite";
          export type DbHandle = typeof DatabaseSync;
          export const open = () => new DatabaseSync(":memory:");
        `,
        "src\\shared\\tables.ts": `
          import { table } from "@doeixd/uivm/client";
          const rawPriorities = ["low", "high", "urgent"] as const;
          export { rawPriorities as priorities };
          const rawIssues = table("issues", {
            fields: {
              id: { type: "string", primaryKey: true },
              title: { type: "string" },
              priority: { type: "string", enum: rawPriorities },
            },
          });
          export const comments = table("comments", {
            fields: { id: "string", issueId: "string", body: "string" },
          });
          export { rawIssues as issuesTable };
        `,
        "src\\shared\\barrel.ts": `
          export * from "./tables.js";
          export { issuesTable as publicIssues, priorities as priorityLevels } from "./tables.js";
          export { type DbHandle } from "../server/secret.js";
        `,
        "src\\client\\views.ts": `
          import { view, defineForm } from "@doeixd/uivm/client";
          import { publicIssues as myIssues, comments, priorityLevels } from "../shared/barrel.js";

          export const allIssues = view("allIssues", {
            from: { issues: myIssues, comments },
            query: (q, t) =>
              q.from({ issues: t.issues }).select(({ issues: i }) => ({
                id: i.id,
                title: i.title,
                priority: i.priority,
              })),
          });

          export const issueForm = defineForm("createIssue", {
            table: myIssues,
            fields: {
              title: {},
              priority: { options: priorityLevels },
            },
          });
        `,
      },
    });

    // Zero false-positive UIVM101 (all re-exported/aliased tables & const arrays resolved!)
    expect(graph.diagnostics.filter((d) => d.code === "UIVM101")).toHaveLength(0);
    // Zero false-positive UIVM102 (enum options resolved across re-export chain!)
    expect(graph.diagnostics.filter((d) => d.code === "UIVM102")).toHaveLength(0);
    // Zero false-positive UIVM103 (type-only re-export from server/secret.ts ignored!)
    expect(graph.diagnostics.filter((d) => d.code === "UIVM103")).toHaveLength(0);

    const viewNode = graph.nodes.find((n) => n.kind === "view" && n.name === "allIssues");
    expect(viewNode?.metadata.tables).toEqual(["comments", "issues"]);
  });

  it("emits clean structured diagnostics for missing entry files and syntax-error files without crashing (and allows valid regex literals)", () => {
    // 1. Missing entry file in memory mode
    const missingMem = analyzeApplication({
      entry: "src/nonexistent.ts",
      files: {},
    });
    expect(missingMem.modules).toHaveLength(0);
    const missingDiag = missingMem.diagnostics.find(
      (d) => d.code === "UIVM101" && d.evidence.kind === "missing-entry",
    );
    expect(missingDiag).toBeDefined();
    expect(missingDiag!.severity).toBe("error");
    expect(missingDiag!.message).toContain("src/nonexistent.ts");

    // CLI check fails cleanly with exitCode 1 on missing entry
    const missingCli = runUivmCli(["check", "--entry", "src/nonexistent.ts"], { files: {} });
    expect(missingCli.exitCode).toBe(1);
    expect(missingCli.stderr).toContain("UIVM101");

    // 2. Missing entry file on disk
    const missingDisk = analyzeApplication({
      entry: "definitely-does-not-exist-12345.ts",
      rootDir: PULSE_ROOT,
    });
    expect(
      missingDisk.diagnostics.some((d) => d.code === "UIVM101" && d.evidence.kind === "missing-entry"),
    ).toBe(true);

    // 3. Syntax errors: unterminated string, unterminated block comment, unbalanced brace
    const badString = analyzeApplication({
      entry: "src/bad-string.ts",
      files: {
        "src/bad-string.ts": `export const title = "unterminated string\nexport const ok = 1;`,
      },
    });
    expect(
      badString.diagnostics.some(
        (d) =>
          d.code === "UIVM101" &&
          d.evidence.kind === "syntax-error" &&
          String(d.evidence.reason).includes("Unterminated string"),
      ),
    ).toBe(true);

    const badBlock = analyzeApplication({
      entry: "src/bad-comment.ts",
      files: {
        "src/bad-comment.ts": `/* never closed comment\nexport const x = 1;`,
      },
    });
    expect(
      badBlock.diagnostics.some(
        (d) =>
          d.code === "UIVM101" &&
          d.evidence.kind === "syntax-error" &&
          String(d.evidence.reason).includes("Unterminated block comment"),
      ),
    ).toBe(true);

    const badBrace = analyzeApplication({
      entry: "src/bad-brace.ts",
      files: {
        "src/bad-brace.ts": `export const broken = view("broken", { from: { issues: 1 }`,
      },
    });
    expect(
      badBrace.diagnostics.some(
        (d) =>
          d.code === "UIVM101" &&
          d.evidence.kind === "syntax-error" &&
          String(d.evidence.reason).includes("Unclosed delimiter"),
      ),
    ).toBe(true);

    // 4. Valid TS file with regex literals containing quotes, slashes & braces must NOT trigger syntax errors
    const regexValid = analyzeApplication({
      entry: "src/regex.ts",
      files: {
        "src/regex.ts": `
          import { table } from "@doeixd/uivm/client";
          export const urlPattern = /^https?:\\/\\/"?[^\\s{}]+$/;
          export const items = table("items", { fields: { id: "string" } });
        `,
      },
    });
    expect(regexValid.diagnostics.filter((d) => d.evidence.kind === "syntax-error")).toHaveLength(0);
    expect(regexValid.nodes.some((n) => n.name === "items")).toBe(true);
  });

  it("scopes inline // uivm-ignore UIVM201 strictly to its targeted line and rule without silencing adjacent lines or other rules", () => {
    const graph = analyzeApplication({
      entry: "src/scoped.ts",
      files: {
        "src/scoped.ts": [
          `import { table, localTable, view, defineDerivedView } from "@doeixd/uivm/client";`,
          `export const issues = table("issues", { fields: { id: "string", title: "string" } });`,
          `export const limited = view("limited", {`,
          `  from: { issues },`,
          `  query: (q, t) => q.from({ issues: t.issues }).orderBy(({ issues: i }) => i.id).limit(20),`,
          `});`,
          `// uivm-ignore UIVM201: intentionally filtering loaded 20 rows`,
          `export const firstDerived = defineDerivedView({ name: "firstDerived", from: limited, filter: (r) => Boolean(r.id) });`,
          `export const secondDerived = defineDerivedView({ name: "secondDerived", from: limited, filter: (r) => Boolean(r.title) });`,
          `// uivm-ignore UIVM201: wrong rule code must not suppress UIVM204`,
          `export const unboundedLogs = localTable("unboundedLogs", { key: "id" });`,
        ].join("\n"),
      },
    });

    const d201 = graph.diagnostics.filter((d) => d.code === "UIVM201");
    expect(d201).toHaveLength(2);
    const first = d201.find((d) => d.evidence.derivedView === "firstDerived");
    const second = d201.find((d) => d.evidence.derivedView === "secondDerived");
    expect(first?.suppressed).toBe(true);
    expect(first?.suppressionReason).toContain("intentionally filtering");
    // Adjacent line immediately following firstDerived MUST NOT be silenced!
    expect(second?.suppressed).toBeUndefined();

    // UIVM204 on line 11 MUST NOT be silenced by UIVM201 comment on line 10!
    const d204 = graph.diagnostics.find((d) => d.code === "UIVM204");
    expect(d204).toBeDefined();
    expect(d204?.suppressed).toBeUndefined();
  });

  it("handles unknown explainView/explainRoute names, line-move invariance in diffGraphs, and strict client stripping of publish.private fields", () => {
    const filesV1 = {
      "src/app.ts": `
        import { table, defineForm, view, defineDerivedView } from "@doeixd/uivm/client";
        export const accounts = table("accounts", {
          fields: {
            id: { type: "string", primaryKey: true },
            email: { type: "string" },
            role: { type: "string", enum: ["member", "admin"] },
          },
          publish: {
            read: ["id", "email"],
            private: ["secretToken", "role"],
          },
        });
        export const accountList = view("accountList", {
          from: { accounts },
          query: (q, t) =>
            q.from({ accounts: t.accounts }).select(({ accounts: a }) => ({
              id: a.id,
              email: a.email,
              secretToken: a.secretToken,
            })),
        });
        export const activeAccounts = defineDerivedView({
          name: "activeAccounts",
          from: accountList,
          filter: (row) => Boolean(row.email),
        });
        export const accountForm = defineForm("editAccount", {
          table: accounts,
          fields: {
            email: {},
            secretToken: {},
            role: { options: ["member", "admin"] },
          },
        });
      `,
    };

    const g1 = analyzeApplication({ entry: "src/app.ts", files: filesV1 });

    // Unknown explainView / explainRoute throw descriptive errors
    expect(() => explainView(g1, "doesNotExist")).toThrow(/Unknown view "doesNotExist".*accountList/);
    expect(() => explainRoute(g1, "missingRoute")).toThrow(/Unknown route "missingRoute"/);

    // Moving lines (comments & blank lines) preserves fingerprints and diffGraphs reports unchanged
    const g1Shifted = analyzeApplication({
      entry: "src/app.ts",
      files: {
        "src/app.ts": `\n\n// shifted down\n${filesV1["src/app.ts"]}`,
      },
    });
    expect(diffGraphs(g1, g1Shifted).changed).toBe(false);

    // Client target strips `secretToken` (declared ONLY in publish.private) and `role` (including from form enumOptions!)
    const clientOut = compileApplication(g1, { target: "client" });
    const serverOut = compileApplication(g1, { target: "server" });
    const allClient = Object.values(clientOut.files).join("\n");
    expect(allClient).toContain("email");
    expect(allClient).not.toContain("secretToken");
    expect(allClient).not.toContain('"role"');
    // Server target keeps them
    expect(serverOut.modules.forms.code).toContain("secretToken");
    expect(serverOut.modules.forms.code).toContain('"role"');
    expect(serverOut.modules.queries.code).toContain("secretToken");
  });

  it("profiles empty traces, gap-detected traces, malformed events, and large traces (20k events) cleanly", () => {
    // 1. Empty & null inputs
    const emptyArr = profileTrace([]);
    expect(emptyArr.totalEvents).toBe(0);
    expect(emptyArr.malformedEvents).toBe(0);
    expect(emptyArr.gapDetected).toBe(false);
    expect(emptyArr.durationMs.p50).toBe(0);
    expect(emptyArr.durationMs.p95).toBe(0);
    expect(profileTrace(null).totalEvents).toBe(0);
    expect(profileTrace({ events: [] }).totalEvents).toBe(0);

    // 2. Gap-detected trace (explicit summary.droppedCount + implicit seq jump) + malformed events
    const mixedReport = profileTrace({
      version: 1,
      summary: { droppedCount: 2 },
      events: [
        null,
        "bad-entry",
        { bad: true },
        { kind: "", durationMs: 1 },
        {
          version: 1,
          origin: "browser",
          generation: 1,
          seq: 1,
          kind: "delta",
          definitionId: "view:issues",
          bytes: 512,
          rowsIn: 10,
          rowsOut: 10,
          durationMs: 2.5,
        },
        {
          version: 1,
          origin: "browser",
          generation: 1,
          seq: 6, // missing seq 2,3,4,5 (4 events!)
          kind: "delta",
          definitionId: "view:issues",
          bytes: Number.NaN,
          rowsIn: -5,
          rowsOut: Number.POSITIVE_INFINITY,
          durationMs: Number.NaN,
        },
      ],
    });
    expect(mixedReport.totalEvents).toBe(2);
    expect(mixedReport.malformedEvents).toBe(4);
    expect(mixedReport.gapDetected).toBe(true);
    expect(mixedReport.droppedCount).toBe(4);
    expect(mixedReport.sequenceGaps).toEqual([
      { origin: "browser", generation: 1, expectedSeq: 2, actualSeq: 6, missing: 4 },
    ]);
    expect(mixedReport.totalBytes).toBe(512);
    expect(mixedReport.totalRowsIn).toBe(10);
    expect(mixedReport.totalRowsOut).toBe(10);
    expect(mixedReport.durationMs.total).toBe(2.5);

    // Explicit gap flag without seq numbers
    const explicitGap = profileTrace({ gap: true, droppedCount: 5, events: [] });
    expect(explicitGap.gapDetected).toBe(true);
    expect(explicitGap.droppedCount).toBe(5);

    // 3. Large trace (20,000 events)
    const largeEvents = Array.from({ length: 20_000 }, (_, idx) => ({
      version: 1,
      origin: "browser" as const,
      generation: 1,
      seq: idx + 1,
      kind: idx % 2 === 0 ? "delta" : "derive",
      definitionId: "view:big",
      bytes: 10,
      durationMs: (idx % 100) + 1,
    }));
    const largeReport = profileTrace({ events: largeEvents });
    expect(largeReport.totalEvents).toBe(20_000);
    expect(largeReport.totalBytes).toBe(200_000);
    expect(largeReport.gapDetected).toBe(false);
    expect(largeReport.durationMs.p50).toBe(50);
    expect(largeReport.durationMs.p95).toBe(95);
    expect(largeReport.durationMs.max).toBe(100);
  });

  it("handles runUivmCli error exit codes, missing args, --strict vs non-strict warnings, and help/unknown commands", () => {
    const warnOnlyFiles = {
      "src/uivm.app.ts": `
        import { localTable } from "@doeixd/uivm/client";
        export const logs = localTable("logs", { key: "id" });
      `,
    };

    // Help
    const helpRes = runUivmCli(["--help"]);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("Usage: uivm");

    // Unknown command
    const unknownRes = runUivmCli(["totally-unknown"]);
    expect(unknownRes.exitCode).toBe(1);
    expect(unknownRes.stderr).toContain("Unknown command");

    // Explain missing arg & unknown view
    expect(runUivmCli(["explain"], { files: warnOnlyFiles }).exitCode).toBe(1);
    const badExplain = runUivmCli(["explain", "ghostView"], { files: warnOnlyFiles });
    expect(badExplain.exitCode).toBe(1);
    expect(badExplain.stderr).toContain("Unknown view");

    // Check without --strict passes on warnings; check --strict fails on warnings; check --json returns structured JSON
    expect(runUivmCli(["check"], { files: warnOnlyFiles }).exitCode).toBe(0);
    expect(runUivmCli(["check", "--strict"], { files: warnOnlyFiles }).exitCode).toBe(1);
    const checkJson = runUivmCli(["check", "--strict", "--json"], { files: warnOnlyFiles });
    expect(checkJson.exitCode).toBe(1);
    const parsedCheck = JSON.parse(checkJson.stdout);
    expect(parsedCheck.ok).toBe(false);
    expect(parsedCheck.warningCount).toBe(1);

    // Invalid --target on generate
    const badTarget = runUivmCli(["generate", "--target", "mobile"], { files: warnOnlyFiles });
    expect(badTarget.exitCode).toBe(1);
    expect(badTarget.stderr).toContain('Invalid --target "mobile"');

    // Profile missing --trace, missing file, and invalid JSON
    expect(runUivmCli(["profile"]).exitCode).toBe(1);
    expect(runUivmCli(["profile", "--trace", "missing.json"], { files: {} }).exitCode).toBe(1);
    const badJson = runUivmCli(["profile", "--trace", "bad.json"], {
      files: { "bad.json": "{ not valid json" },
    });
    expect(badJson.exitCode).toBe(1);
    expect(badJson.stderr).toContain("Invalid JSON");
  });
});
