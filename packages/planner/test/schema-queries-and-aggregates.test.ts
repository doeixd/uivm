import { describe, expect, expectTypeOf, it } from "vitest";
import { createLiveValue, type LiveStream } from "@doeixd/uivm-core";
import { createCollection, localOnlyCollectionOptions } from "@tanstack/db";
import { createDb } from "../src/db.js";
import { hydrateClient } from "../src/hydrate.js";
import { createInMemoryTransport } from "../src/transport.js";
import { createServer } from "../src/server.js";
import { localSingleton, table } from "../src/query.js";
import {
  attachRelations,
  compileQuerySpec,
  mask,
  mountCursorWindow,
  mountQuerySpec,
  relCount,
  type ProjectionRow,
} from "../src/schema-queries.js";
import {
  compareRowsByCursor,
  createCursorWindow,
  decodeCursorToken,
  encodeCursorToken,
  sliceRowsByCursor,
  type CursorLiveChange,
  type CursorOrderClause,
} from "../src/pagination.js";

// ---------------------------------------------------------------------------
// Shared Pulse-like test schema
// ---------------------------------------------------------------------------

interface ProjectRow {
  id: string;
  name: string;
  color: string;
}

interface IssueRow {
  id: string;
  projectId: string;
  key: string;
  title: string;
  description: string;
  assignee: string | null;
  priority: number;
  status: "todo" | "in_progress" | "done";
  done: boolean;
  createdAt: number;
}

interface CommentRow {
  id: string;
  issueId: string;
  author: string;
  body: string;
  visibility: "public" | "internal";
  createdAt: number;
}

function makePulseSchema(options?: {
  readonly commentScope?: (ctx: { readonly session: unknown }) => (row: Readonly<CommentRow>) => boolean;
  readonly commentAuthorize?: (ctx: {
    readonly op: "insert" | "update" | "delete";
    readonly key: string;
    readonly row?: CommentRow;
    readonly session?: unknown;
  }) => boolean;
  readonly issueAuthorize?: (ctx: {
    readonly op: "insert" | "update" | "delete";
    readonly key: string;
    readonly row?: IssueRow;
    readonly session?: unknown;
  }) => boolean;
}) {
  let seq = 0;
  const projects = table<ProjectRow>("projects", { key: "id" });
  const issues = table<IssueRow>("issues", {
    key: "id",
    defaultId: () => `i-gen-${++seq}`,
    defaults: (partial) => ({
      key: `PUL-${seq}`,
      description: "",
      assignee: null,
      priority: 2,
      status: partial.done ? "done" : "todo",
      done: false,
      createdAt: 1_000 + seq,
    }),
    rules: {
      title: (v) => (typeof v === "string" && v.trim().length > 0 ? true : "Title is required"),
    },
    ...(options?.issueAuthorize ? { authorize: options.issueAuthorize } : {}),
  });
  const comments = table<CommentRow>("comments", {
    key: "id",
    defaultId: () => `c-gen-${++seq}`,
    defaults: {
      visibility: "public",
      createdAt: 2_000,
    },
    rules: {
      body: (v) => (typeof v === "string" && v.trim().length > 0 ? true : "Comment body is required"),
    },
    ...(options?.commentScope ? { scope: options.commentScope } : {}),
    ...(options?.commentAuthorize ? { authorize: options.commentAuthorize } : {}),
  });
  const filters = localSingleton("filters", { search: "", showDone: true });
  const nativeNotes = createCollection(
    localOnlyCollectionOptions<{ id: string; text: string }>({
      id: "nativeNotes",
      getKey: (r) => r.id,
      initialData: [{ id: "n-1", text: "external" }],
    }),
  );

  const baseDb = createDb({ projects, issues, comments, filters, nativeNotes });
  const db = attachRelations(baseDb, ({ one, many }) => ({
    projects: {
      issues: many("issues", { local: "id", foreign: "projectId" }),
    },
    issues: {
      project: one("projects", { local: "projectId", foreign: "id" }),
      comments: many("comments", { local: "id", foreign: "issueId" }),
    },
    comments: {
      issue: one("issues", { local: "issueId", foreign: "id" }),
    },
  }));

  return { db, projects, issues, comments, filters, nativeNotes };
}

// ===========================================================================
// 1. Relation graph validation, collision detection & type contracts
// ===========================================================================

describe("Schema relations, collision detection & type contracts", () => {
  it("validates targets, uniqueness on to-one, and detects helper collisions at schema construction", () => {
    const projects = table<ProjectRow>("projects", { key: "id" });
    const issues = table<IssueRow>("issues", { key: "id" });
    const baseDb = createDb({ projects, issues });

    // Unknown target table
    expect(() =>
      attachRelations(baseDb, ({ one }) => ({
        issues: {
          // @ts-expect-error unknown target table
          ghost: one("nonexistent", { local: "projectId", foreign: "id" }),
        },
      })),
    ).toThrow(/unknown target entity "nonexistent"/i);

    // Non-unique to-one foreign column rejected unless explicit { unique: true }
    expect(() =>
      attachRelations(baseDb, ({ one }) => ({
        projects: {
          // foreign "projectId" is not issues' keyColumn ("id")
          firstIssue: one("issues", { local: "id", foreign: "projectId" }),
        },
      })),
    ).toThrow(/primary key \("id"\)/i);

    // Explicit { unique: true } allows secondary unique key
    expect(() =>
      attachRelations(baseDb, ({ one }) => ({
        projects: {
          leadIssue: one("issues", { local: "id", foreign: "key", unique: true }),
        },
      })),
    ).not.toThrow();

    // Helper collision: two to-one relations capitalizing to the same `byProject` helper
    expect(() =>
      attachRelations(baseDb, ({ one }) => ({
        issues: {
          project: one("projects", { local: "projectId", foreign: "id" }),
          Project: one("projects", { local: "projectId", foreign: "id" }),
        },
      })),
    ).toThrow(/helper collision "byProject"/i);

    // Reserved QuerySpec method collision (`where` as relation name)
    expect(() =>
      attachRelations(baseDb, ({ many }) => ({
        projects: {
          where: many("issues", { local: "id", foreign: "projectId" }),
        },
      })),
    ).toThrow(/collides with reserved QuerySpec method "where"/i);

    // Reserved entity root helper collision (`id` -> `byId`)
    expect(() =>
      attachRelations(baseDb, ({ one }) => ({
        issues: {
          id: one("projects", { local: "projectId", foreign: "id" }),
        },
      })),
    ).toThrow(/collides with reserved query method "byId"/i);
  });

  it("enforces compile-time types for projections, relCount, mask, and capable-only client.a", () => {
    const { db } = makePulseSchema();

    const CommentCard = db.projection("comments", {
      id: true,
      issueId: true,
      author: true,
      body: true,
      createdAt: true,
    });
    const IssueSummary = db.projection("issues", {
      id: true,
      projectId: true,
      title: true,
      status: true,
      done: true,
    });
    const IssueCard = IssueSummary.extend({
      commentCount: relCount("comments"),
    });
    const IssueDetail = IssueSummary.extend({
      comments: {
        as: CommentCard,
        orderBy: [
          ["createdAt", "asc"],
          ["id", "asc"],
        ],
      },
    });

    // Runtime check for undeclared relation in relCount
    expect(() =>
      db.projection("issues", {
        id: true,
        // @ts-expect-error invalid relation name in relCount
        bad: relCount("doesNotExist"),
      }),
    ).toThrow(/undeclared relation "doesNotExist"/i);

    // Type-level projection row inference
    type CardRow = ProjectionRow<typeof IssueCard>;
    type DetailRow = ProjectionRow<typeof IssueDetail>;

    expectTypeOf<CardRow["commentCount"]>().toEqualTypeOf<number>();
    expectTypeOf<CardRow["title"]>().toEqualTypeOf<string>();
    expectTypeOf<DetailRow["comments"]>().toEqualTypeOf<
      LiveStream<ProjectionRow<typeof CommentCard>>
    >();

    // Mask narrows types cleanly
    const BadgeData = db.projection("issues", { status: true });
    const fullCard = {
      id: "i-1",
      projectId: "p-1",
      title: "Fix",
      status: "todo" as const,
      done: false,
      commentCount: 3,
    };
    const badge = mask(fullCard, BadgeData);
    expectTypeOf(badge).toEqualTypeOf<{ readonly status: "todo" | "in_progress" | "done" }>();
    expect(badge).toEqual({ status: "todo" });

    // Negative type check: cannot mask an object missing required field
    // @ts-expect-error missing `status` required by BadgeData
    mask({ id: "i-1" }, BadgeData);

    // Verify client.a excludes nativeCollection at type level
    type ActionsType = ReturnType<typeof db.createActions>;
    expectTypeOf<keyof ActionsType>().toEqualTypeOf<"projects" | "issues" | "comments" | "filters">();
  });
});

// ===========================================================================
// 2. Lazy immutable QuerySpecs, deterministic keys, & zero-I/O guarantees
// ===========================================================================

describe("Lazy immutable QuerySpecs (db.q.*) and schema-derived CRUD (client.a.*)", () => {
  it("performs zero I/O at definition time, stays immutable, and generates deterministic keys", () => {
    const { db } = makePulseSchema();

    const IssueSummary = db.fragment("issues", {
      id: true,
      projectId: true,
      title: true,
      done: true,
    });
    const IssueCard = IssueSummary.extend({
      commentCount: relCount("comments"),
    });

    const base = db.q.issues.byProject("p-core");
    const open = base.where({ done: false }).as(IssueCard).orderBy("id", "asc").limit(50);
    const other = db.q.issues
      .byProject("p-growth")
      .where({ done: true })
      .as(IssueCard)
      .orderBy("id", "asc")
      .limit(50);

    // Immutability: base was untouched
    expect(base.ast.where).toEqual({ projectId: "p-core" });
    expect(base.ast.limit).toBeUndefined();
    expect(base.ast.orderBy).toEqual([]);

    // Same query shape with different param values -> IDENTICAL planKey, DIFFERENT subscriptionKey
    expect(open.planKey).toBe(other.planKey);
    expect(open.subscriptionKey).not.toBe(other.subscriptionKey);

    // Different authorization scopes -> isolated subscription keys
    expect(open.subscriptionKeyFor({ scope: "tenant:a" })).not.toBe(
      open.subscriptionKeyFor({ scope: "tenant:b" }),
    );

    // Contradictory modifiers & invalid bounds fail fast
    expect(() => base.preloadOnly().required()).toThrow(/preloadOnly\(\) cannot be combined with \.required\(\)/i);
    expect(() => base.limit(0)).toThrow(RangeError);
    expect(() => base.retain(-10)).toThrow(RangeError);
  });

  it("executes byProject, byId, where (incl. null), traversals, groupBy.count, static, retain, and client.a CRUD", async () => {
    const { db, projects, issues, comments } = makePulseSchema({
      issueAuthorize: ({ op, row }) => {
        if (op === "insert" && row?.title === "FORBIDDEN") return false;
        return true;
      },
    });

    const qAllProjects = db.q.projects.all().orderBy("id", "asc");
    const qOneIssue = db.q.issues.byId("i-2");
    const qUnassigned = db.q.issues.where({ projectId: "p-core", assignee: null }).orderBy("id", "asc");
    const qThread = db.q.issues.byId("i-1").comments().orderBy("createdAt", "asc");
    const qReverseParent = db.q.comments.byId("c-2").issue();
    const qStats = db.q.issues.groupBy("projectId").count().orderBy("projectId", "asc");
    const qStaticProjects = db.q.projects.all().orderBy("id", "asc").static();

    // Verify zero server subscribes occurred before mount!
    const allViews = [
      ...qAllProjects.toViewDefs(),
      ...qOneIssue.toViewDefs(),
      ...qUnassigned.toViewDefs(),
      ...qThread.toViewDefs(),
      ...qReverseParent.toViewDefs(),
      ...qStats.toViewDefs(),
      ...qStaticProjects.toViewDefs(),
    ];

    // Grouped count must push down as pure-server aggregate!
    expect(qStats.compile().rootView.plan.serverAggregate).toBe(true);

    const transport = createInMemoryTransport();
    const server = createServer({
      transport: transport.server,
      views: allViews,
      tables: db.tableList,
      initialData: {
        projects: [
          { id: "p-core", name: "Core", color: "#3b82f6" },
          { id: "p-growth", name: "Growth", color: "#10b981" },
        ],
        issues: [
          {
            id: "i-1",
            projectId: "p-core",
            key: "PUL-1",
            title: "First",
            description: "Desc 1",
            assignee: "alice",
            priority: 1,
            status: "todo",
            done: false,
            createdAt: 100,
          },
          {
            id: "i-2",
            projectId: "p-core",
            key: "PUL-2",
            title: "Second",
            description: "Desc 2",
            assignee: null,
            priority: 2,
            status: "in_progress",
            done: false,
            createdAt: 200,
          },
          {
            id: "i-3",
            projectId: "p-growth",
            key: "PUL-3",
            title: "Third",
            description: "Desc 3",
            assignee: null,
            priority: 3,
            status: "done",
            done: true,
            createdAt: 300,
          },
        ],
        comments: [
          { id: "c-2", issueId: "i-1", author: "bob", body: "Later", visibility: "public", createdAt: 20 },
          { id: "c-1", issueId: "i-1", author: "alice", body: "Earlier", visibility: "public", createdAt: 10 },
          { id: "c-3", issueId: "i-2", author: "carol", body: "On i-2", visibility: "public", createdAt: 15 },
        ],
      },
    });

    const client = db.createClient({
      transport: transport.client,
      views: allViews,
    });
    expect(server.stats().subscribeCount).toBe(0);

    // Mount all specs
    const mProjects = mountQuerySpec(client, qAllProjects);
    const mOne = mountQuerySpec(client, qOneIssue);
    const mUnassigned = mountQuerySpec(client, qUnassigned);
    const mThread = mountQuerySpec(client, qThread);
    const mReverse = mountQuerySpec(client, qReverseParent);
    const mStats = mountQuerySpec(client, qStats);
    await transport.idle();

    expect(mProjects.values().map((p) => p.id)).toEqual(["p-core", "p-growth"]);
    expect(mOne.first()?.title).toBe("Second");
    expect(mUnassigned.values().map((i) => i.id)).toEqual(["i-2"]);
    expect(mThread.values().map((c) => c.id)).toEqual(["c-1", "c-2"]);
    expect(mReverse.first()?.id).toBe("i-1");
    expect(mStats.values()).toEqual([
      { projectId: "p-core", count: 2 },
      { projectId: "p-growth", count: 1 },
    ]);

    // Static query snapshots and releases its remote subscription immediately once loaded
    const cutsBeforeStatic = client.activeCuts();
    const mStatic = mountQuerySpec(client, qStaticProjects);
    await transport.idle();
    expect(mStatic.values().map((p) => p.id)).toEqual(["p-core", "p-growth"]);
    expect(client.activeCuts()).toBe(cutsBeforeStatic);

    // Schema-derived client.a CRUD:
    // 1. Native collection excluded at runtime
    expect("nativeNotes" in client.a).toBe(false);
    // 2. Singleton exposes set/replace/update
    await client.a.filters.set({ search: "login" }).settled;
    expect(client.db.filters.get().search).toBe("login");

    // 3. Rules validation blocks invalid create before network write
    await expect(
      client.a.issues.create({ projectId: "p-core", title: "   " }).settled,
    ).rejects.toThrow(/Title is required/i);

    // 4. Server authorize blocks forbidden write
    await expect(
      client.a.issues.create({ projectId: "p-core", title: "FORBIDDEN" }).settled,
    ).rejects.toThrow(/Unauthorized|forbidden/i);

    // 5. Valid create applies defaults + defaultId and updates live groupBy.count!
    await client.a.issues.create({ projectId: "p-core", title: "Fix login" }).settled;
    await transport.idle();
    expect(mStats.values()).toEqual([
      { projectId: "p-core", count: 3 },
      { projectId: "p-growth", count: 1 },
    ]);

    // 6. Patch validates field rules and updates live view
    await expect(
      client.a.issues.patch({ id: "i-2", changes: { title: "" } }).settled,
    ).rejects.toThrow(/Title is required/i);

    await client.a.issues.patch({ id: "i-2", changes: { title: "Second Renamed" } }).settled;
    await transport.idle();
    expect(mOne.first()?.title).toBe("Second Renamed");

    // 7. Delete updates live view & groupBy.count
    await client.a.issues.delete({ id: "i-2" }).settled;
    await transport.idle();
    expect(mOne.first()).toBeUndefined();
    expect(mStats.values()).toEqual([
      { projectId: "p-core", count: 2 },
      { projectId: "p-growth", count: 1 },
    ]);

    // Cleanup
    mProjects.dispose();
    mOne.dispose();
    mUnassigned.dispose();
    mThread.dispose();
    mReverse.dispose();
    mStats.dispose();
    mStatic.dispose();
    client.dispose();
    server.close();
  });

  it("isolates simultaneous mounts sharing a planKey, supports .retain(ms) parking, nested to-one projections, and update()/positional patch()", async () => {
    const { db } = makePulseSchema();
    const ProjectCard = db.projection("projects", { id: true, name: true, color: true });
    const IssueWithProject = db.projection("issues", {
      id: true,
      title: true,
      project: { as: ProjectCard },
    });

    const coreSpec = db.q.issues.byProject("p-core").as(IssueWithProject).orderBy("id", "asc");
    const growthSpec = db.q.issues.byProject("p-growth").as(IssueWithProject).orderBy("id", "asc");
    const retainedProjects = db.q.projects.all().orderBy("id", "asc").retain(10_000);

    // Identical planKey registered ONCE on server!
    expect(coreSpec.planKey).toBe(growthSpec.planKey);
    const serverViews = [...coreSpec.toViewDefs(), ...retainedProjects.toViewDefs()];

    const transport = createInMemoryTransport();
    const server = createServer({
      transport: transport.server,
      views: serverViews,
      tables: db.tableList,
      initialData: {
        projects: [
          { id: "p-core", name: "Core", color: "#3b82f6" },
          { id: "p-growth", name: "Growth", color: "#10b981" },
        ],
        issues: [
          {
            id: "i-1",
            projectId: "p-core",
            key: "PUL-1",
            title: "Core Issue",
            description: "",
            assignee: null,
            priority: 1,
            status: "todo",
            done: false,
            createdAt: 100,
          },
          {
            id: "i-2",
            projectId: "p-growth",
            key: "PUL-2",
            title: "Growth Issue",
            description: "",
            assignee: null,
            priority: 2,
            status: "todo",
            done: false,
            createdAt: 200,
          },
        ],
        comments: [],
      },
    });
    const client = db.createClient({ transport: transport.client, views: serverViews });

    const mCore = mountQuerySpec(client, coreSpec);
    const mGrowth = mountQuerySpec(client, growthSpec);
    await transport.idle();

    // Mutating unrelated local singleton must NOT clobber isolated param mounts!
    await client.a.filters.set({ search: "unrelated" }).settled;
    await transport.idle();

    expect(mCore.values()).toEqual([
      { id: "i-1", title: "Core Issue", project: { id: "p-core", name: "Core", color: "#3b82f6" } },
    ]);
    expect(mGrowth.values()).toEqual([
      { id: "i-2", title: "Growth Issue", project: { id: "p-growth", name: "Growth", color: "#10b981" } },
    ]);

    // Positional patch and updater update()
    await client.a.issues.patch("i-1", { title: "Core Patched" }).settled;
    await client.a.issues.update("i-1", (prev) => ({ ...prev, title: `${prev.title}!` })).settled;
    await transport.idle();
    expect(mCore.first()?.title).toBe("Core Patched!");

    // .retain(ms) parks subscription on dispose and adopts warmly with 0 extra subscribes!
    const subsBefore = server.stats().subscribeCount;
    const mRet1 = mountQuerySpec(client, retainedProjects);
    await transport.idle();
    expect(server.stats().subscribeCount).toBe(subsBefore + 1);
    mRet1.dispose(); // parks instead of unsubscribing!

    const mRet2 = mountQuerySpec(client, retainedProjects);
    expect(server.stats().subscribeCount).toBe(subsBefore + 1); // 0 extra subscribes!
    expect(mRet2.values().map((p) => p.id)).toEqual(["p-core", "p-growth"]);

    mRet2.dispose();
    mCore.dispose();
    mGrowth.dispose();
    client.dispose();
    server.close();
  });
});

// ===========================================================================
// 3. THE 101-Issue Pulse Count Projection Test (`relCount("comments")`)
// ===========================================================================

describe("Pulse 101-issue count projection (relCount) + wire/SSR omission + RLS + oracle", () => {
  it("keeps 100 visible issues + counts 100% equivalent to oracle across RLS, edits (0 deltas!), reparent, optimistic & rollback, and omits child author/body on wire & SSR", async () => {
    let rejectNextCommentInsert = false;
    const { db, issues, comments } = makePulseSchema({
      // RLS scope on comments: guests only see "public" comments, admins see all!
      commentScope: ({ session }) => {
        const role = (session as { role?: string } | undefined)?.role ?? "guest";
        return role === "admin" ? () => true : (c) => c.visibility === "public";
      },
      commentAuthorize: ({ op }) => {
        if (op === "insert" && rejectNextCommentInsert) return false;
        return true;
      },
    });

    const CommentCard = db.projection("comments", {
      id: true,
      issueId: true,
      author: true,
      body: true,
      createdAt: true,
    });
    const IssueSummary = db.projection("issues", {
      id: true,
      projectId: true,
      key: true,
      title: true,
      priority: true,
      status: true,
      done: true,
      createdAt: true,
    });
    const IssueCard = IssueSummary.extend({
      commentCount: relCount("comments"),
    });
    const IssueDetail = IssueSummary.extend({
      description: true,
      assignee: true,
      comments: {
        as: CommentCard,
        orderBy: [
          ["createdAt", "asc"],
          ["id", "asc"],
        ],
      },
    });

    // Seed 101 visible issues in p-core (100 visible + 1 beyond limit!) + 5 in p-other
    // Include tied timestamps every 5 issues to exercise tie-breaking by `id` asc!
    const seedIssues: IssueRow[] = [];
    for (let idx = 1; idx <= 101; idx++) {
      const padded = String(idx).padStart(3, "0");
      seedIssues.push({
        id: `i-${padded}`,
        projectId: "p-core",
        key: `PUL-${idx}`,
        title: `Issue ${idx}`,
        description: `Secret long description ${idx}`,
        assignee: idx % 3 === 0 ? "alice" : null,
        priority: idx % 4,
        status: idx % 5 === 0 ? "done" : "todo",
        done: idx % 5 === 0,
        // Tied timestamps in groups of 5, descending order so i-001..i-100 rank first and i-101 ranks 101st
        createdAt: 10_000 - Math.floor((idx - 1) / 5) * 10,
      });
    }
    for (let idx = 1; idx <= 5; idx++) {
      seedIssues.push({
        id: `i-other-${idx}`,
        projectId: "p-other",
        key: `OTH-${idx}`,
        title: `Other ${idx}`,
        description: "",
        assignee: null,
        priority: 1,
        status: "todo",
        done: false,
        createdAt: 20_000,
      });
    }

    // Seed comments:
    // - i-001: 0 comments (zero-comment parent!)
    // - i-002: 2 public + 2 internal (RLS-hidden for guest -> guest sees 2!)
    // - i-003: 1 public
    // - i-004: 0 public + 3 internal (RLS-hidden -> guest sees 0!)
    // - i-101 (beyond Top-100 limit): 4 public
    // - i-010..i-020: 1 public each
    const seedComments: CommentRow[] = [
      { id: "c-2a", issueId: "i-002", author: "SECRET_AUTHOR_A", body: "SECRET_BODY_ALPHA", visibility: "public", createdAt: 10 },
      { id: "c-2b", issueId: "i-002", author: "SECRET_AUTHOR_B", body: "SECRET_BODY_BETA", visibility: "public", createdAt: 20 },
      { id: "c-2c", issueId: "i-002", author: "SECRET_INTERNAL_AUTHOR", body: "SECRET_INTERNAL_BODY", visibility: "internal", createdAt: 30 },
      { id: "c-2d", issueId: "i-002", author: "SECRET_INTERNAL_2", body: "SECRET_INTERNAL_BODY_2", visibility: "internal", createdAt: 40 },
      { id: "c-3a", issueId: "i-003", author: "SECRET_AUTHOR_C", body: "SECRET_BODY_GAMMA", visibility: "public", createdAt: 15 },
      { id: "c-4a", issueId: "i-004", author: "SECRET_INT_4A", body: "SECRET_INT_BODY_4A", visibility: "internal", createdAt: 10 },
      { id: "c-4b", issueId: "i-004", author: "SECRET_INT_4B", body: "SECRET_INT_BODY_4B", visibility: "internal", createdAt: 20 },
      { id: "c-4c", issueId: "i-004", author: "SECRET_INT_4C", body: "SECRET_INT_BODY_4C", visibility: "internal", createdAt: 30 },
      { id: "c-101a", issueId: "i-101", author: "SECRET_101", body: "SECRET_BODY_101_A", visibility: "public", createdAt: 1 },
      { id: "c-101b", issueId: "i-101", author: "SECRET_101", body: "SECRET_BODY_101_B", visibility: "public", createdAt: 2 },
      { id: "c-101c", issueId: "i-101", author: "SECRET_101", body: "SECRET_BODY_101_C", visibility: "public", createdAt: 3 },
      { id: "c-101d", issueId: "i-101", author: "SECRET_101", body: "SECRET_BODY_101_D", visibility: "public", createdAt: 4 },
    ];
    for (let idx = 10; idx <= 20; idx++) {
      seedComments.push({
        id: `c-0${idx}`,
        issueId: `i-0${idx}`,
        author: `SECRET_AUTHOR_${idx}`,
        body: `SECRET_BODY_${idx}`,
        visibility: "public",
        createdAt: idx,
      });
    }

    // Reference oracle state (mirrors authoritative server tables + guest RLS)
    const oracleIssues = new Map(seedIssues.map((r) => [r.id, { ...r }]));
    const oracleComments = new Map(seedComments.map((r) => [r.id, { ...r }]));
    const computeOracleList = () => {
      const visibleIssues = [...oracleIssues.values()]
        .filter((i) => i.projectId === "p-core")
        .sort((a, b) => (b.createdAt !== a.createdAt ? b.createdAt - a.createdAt : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .slice(0, 100);
      const countByIssue = new Map<string, number>();
      for (const c of oracleComments.values()) {
        if (c.visibility !== "public") continue;
        countByIssue.set(c.issueId, (countByIssue.get(c.issueId) ?? 0) + 1);
      }
      return visibleIssues.map((i) => ({
        id: i.id,
        projectId: i.projectId,
        key: i.key,
        title: i.title,
        priority: i.priority,
        status: i.status,
        done: i.done,
        createdAt: i.createdAt,
        commentCount: countByIssue.get(i.id) ?? 0,
      }));
    };

    const listSpec = db.q.issues
      .byProject("p-core")
      .as(IssueCard)
      .orderBy("createdAt", "desc")
      .orderBy("id", "asc")
      .limit(100);

    const detailSpec = db.q.issues.byId("i-002").as(IssueDetail);

    const compiledList = compileQuerySpec(listSpec);
    const compiledDetail = compileQuerySpec(detailSpec);

    // Assert planner lowered `relCount("comments")` strictly to a serverAggregate view!
    expect(compiledList.auxViews.length).toBe(1);
    expect(compiledList.auxViews[0]!.plan.serverAggregate).toBe(true);
    expect(compiledList.rootView.plan.server.includes.length).toBe(0);
    expect(compiledList.rootView.plan.server.limit?.count).toBe(100);

    // Capture ALL wire frames sent to the list-only client
    const listTransport = createInMemoryTransport();
    const listWireFrames: unknown[] = [];
    const origListSend = listTransport.server.send.bind(listTransport.server);
    listTransport.server.send = (msg: any) => {
      if (msg?.type === "frame" && msg.frame.cutId !== "@ack") {
        listWireFrames.push(msg.frame);
      }
      return origListSend(msg);
    };

    const server = createServer({
      transport: listTransport.server,
      views: [...compiledList.views, ...compiledDetail.views],
      tables: db.tableList,
      session: { role: "guest" },
      initialData: {
        projects: [{ id: "p-core", name: "Core", color: "#3b82f6" }],
        issues: seedIssues,
        comments: seedComments,
      },
    });

    // 1. Inspect list-only SSR snapshot: MUST contain ZERO comment author or body strings!
    const ssrSnap = compiledList.dehydrate(server, { session: { role: "guest" } });
    const ssrJson = JSON.stringify(ssrSnap);
    expect(ssrSnap.tables["comments"]).toBeUndefined();
    expect(ssrSnap.tables["issues"]?.length).toBe(100);
    expect(ssrJson).not.toContain("SECRET_AUTHOR");
    expect(ssrJson).not.toContain("SECRET_BODY");
    expect(ssrJson).not.toContain("SECRET_INTERNAL");

    // Verify SSR hydration boots immediately with exact counts & loading === false!
    const ssrTransport = createInMemoryTransport();
    const ssrClient = db.createClient({
      transport: ssrTransport.client,
      views: compiledList.views,
    });
    hydrateClient(ssrClient, ssrSnap);
    const ssrMounted = mountQuerySpec(ssrClient, listSpec);
    expect(ssrMounted.loading.get()).toBe(false);
    expect(ssrMounted.values()).toEqual(computeOracleList());
    ssrMounted.dispose();
    ssrClient.dispose();

    // 2. Mount cold list-only client: verify pending (loading=true) is distinct from ready zero!
    const listClient = db.createClient({
      transport: listTransport.client,
      views: compiledList.views,
    });
    const listMounted = mountQuerySpec(listClient, listSpec);
    expect(listMounted.loading.get()).toBe(true);

    let listDeltaCount = 0;
    const unsubListDeltas = listMounted.rows.subscribe((deltas) => {
      listDeltaCount += deltas.length;
    });

    await listTransport.idle();
    expect(listMounted.loading.get()).toBe(false);
    expect(listMounted.values()).toEqual(computeOracleList());

    // Zero-comment parents report 0 once ready; RLS-hidden comments excluded!
    expect(listMounted.value("i-001")?.commentCount).toBe(0);
    expect(listMounted.value("i-002")?.commentCount).toBe(2);
    expect(listMounted.value("i-004")?.commentCount).toBe(0); // 3 internal comments hidden by RLS!
    expect(listMounted.value("i-101")).toBeUndefined(); // 101st issue beyond limit(100)!

    const toJson = (v: unknown) =>
      JSON.stringify(v, (_k, val) => (typeof val === "bigint" ? val.toString() : val));

    // Verify ZERO comment author or body strings crossed the wire for list-only mount!
    const coldWireJson = toJson(listWireFrames);
    expect(coldWireJson).not.toContain("SECRET_AUTHOR");
    expect(coldWireJson).not.toContain("SECRET_BODY");
    expect(coldWireJson).not.toContain("SECRET_INTERNAL");

    // 3. Body-only & author-only edit on a comment -> ZERO list count deltas & ZERO frames!
    listWireFrames.length = 0;
    listDeltaCount = 0;
    const edited2a: CommentRow = {
      ...oracleComments.get("c-2a")!,
      author: "EDITED_SECRET_AUTHOR",
      body: "EDITED_SECRET_BODY_WITH_NEW_TEXT",
    };
    oracleComments.set("c-2a", edited2a);
    server.update(comments, "c-2a", edited2a);
    await listTransport.idle();
    expect(listDeltaCount).toBe(0);
    expect(listWireFrames.length).toBe(0);
    expect(listMounted.values()).toEqual(computeOracleList());

    // 4. Insert visible comment on zero-comment parent i-001 -> updates i-001 from 0 to 1
    const newC1: CommentRow = {
      id: "c-1a",
      issueId: "i-001",
      author: "SECRET_NEW_AUTHOR",
      body: "SECRET_NEW_BODY",
      visibility: "public",
      createdAt: 50,
    };
    oracleComments.set(newC1.id, newC1);
    server.insert(comments, newC1);
    await listTransport.idle();
    expect(listMounted.value("i-001")?.commentCount).toBe(1);
    expect(listMounted.values()).toEqual(computeOracleList());
    // Still zero comment body/author strings on wire!
    expect(toJson(listWireFrames)).not.toContain("SECRET_NEW_AUTHOR");
    expect(toJson(listWireFrames)).not.toContain("SECRET_NEW_BODY");

    // 5. Insert RLS-hidden internal comment on i-001 -> count remains 1 (0 change!)
    listDeltaCount = 0;
    const hiddenC1: CommentRow = {
      id: "c-1-hidden",
      issueId: "i-001",
      author: "admin",
      body: "internal note",
      visibility: "internal",
      createdAt: 55,
    };
    oracleComments.set(hiddenC1.id, hiddenC1);
    server.insert(comments, hiddenC1);
    await listTransport.idle();
    expect(listDeltaCount).toBe(0);
    expect(listMounted.value("i-001")?.commentCount).toBe(1);

    // 6. Reparent comment c-2b from i-002 -> i-003 -> updates BOTH groups!
    const moved2b: CommentRow = { ...oracleComments.get("c-2b")!, issueId: "i-003" };
    oracleComments.set("c-2b", moved2b);
    server.update(comments, "c-2b", moved2b);
    await listTransport.idle();
    expect(listMounted.value("i-002")?.commentCount).toBe(1);
    expect(listMounted.value("i-003")?.commentCount).toBe(2);
    expect(listMounted.values()).toEqual(computeOracleList());

    // 7. Delete last public comment on i-001 -> transitions back to 0!
    oracleComments.delete("c-1a");
    server.delete(comments, "c-1a");
    await listTransport.idle();
    expect(listMounted.value("i-001")?.commentCount).toBe(0);
    expect(listMounted.values()).toEqual(computeOracleList());

    // 8. Mount IssueDetail on a second transport attached to the same server:
    //    verify full thread works, count & detail agree at the same watermark,
    //    optimistic insert + confirm counts ONCE, and rejection rollback restores prior count!
    const detailTransport = createInMemoryTransport();
    server.attachTransport(detailTransport.server);
    const detailClient = db.createClient({
      transport: detailTransport.client,
      views: [...compiledList.views, ...compiledDetail.views],
    });
    const bothList = mountQuerySpec(detailClient, listSpec);
    const bothDetail = mountQuerySpec(detailClient, detailSpec);
    await detailTransport.idle();
    await listTransport.idle();

    expect(bothDetail.first()?.comments.values().map((c) => c.id)).toEqual(["c-2a"]);
    expect(bothList.value("i-002")?.commentCount).toBe(bothDetail.first()?.comments.keys().length);

    // 8a. Optimistic client insert + confirm -> counts ONCE on both list and detail!
    const optOk: CommentRow = {
      id: "c-opt-ok",
      issueId: "i-002",
      author: "alice",
      body: "Optimistic confirmed",
      visibility: "public",
      createdAt: 99,
    };
    oracleComments.set(optOk.id, optOk);
    const okTx = detailClient.a.comments.create(optOk);
    await okTx.settled;
    await detailTransport.idle();
    await listTransport.idle();

    expect(bothDetail.first()?.comments.keys().length).toBe(2);
    expect(bothList.value("i-002")?.commentCount).toBe(2);
    expect(listMounted.value("i-002")?.commentCount).toBe(2);
    expect(listMounted.values()).toEqual(computeOracleList());

    // 8b. Optimistic client insert + server rejection -> rollback restores prior count (2)!
    rejectNextCommentInsert = true;
    const optRejectTx = detailClient.a.comments.create({
      id: "c-opt-reject",
      issueId: "i-002",
      author: "mallory",
      body: "Should roll back",
      visibility: "public",
      createdAt: 100,
    });
    await expect(optRejectTx.settled).rejects.toThrow();
    rejectNextCommentInsert = false;
    await detailTransport.idle();
    await listTransport.idle();

    expect(bothDetail.first()?.comments.keys().length).toBe(2);
    expect(bothList.value("i-002")?.commentCount).toBe(2);
    expect(listMounted.value("i-002")?.commentCount).toBe(2);
    expect(listMounted.values()).toEqual(computeOracleList());

    // 9. Delete one Top-100 issue -> issue #101 promotes into Top-100 with its exact commentCount (4)!
    oracleIssues.delete("i-005");
    server.delete(issues, "i-005");
    await listTransport.idle();
    expect(listMounted.value("i-101")?.commentCount).toBe(4);
    expect(listMounted.values()).toEqual(computeOracleList());

    unsubListDeltas();
    bothDetail.dispose();
    bothList.dispose();
    detailClient.dispose();
    listMounted.dispose();
    listClient.dispose();
    server.close();
  });
});

// ===========================================================================
// 4. Component `mask()` reactive narrowing
// ===========================================================================

describe("mask() static & reactive projection narrowing", () => {
  it("strips undeclared/internal keys while preserving reactivity on reactive accessors", () => {
    const { db } = makePulseSchema();
    const BadgeData = db.projection("issues", { status: true });

    let current: IssueRow & { __ivm_internal: string } = {
      id: "i-1",
      projectId: "p-core",
      key: "PUL-1",
      title: "Sensitive title",
      description: "Hidden",
      assignee: "alice",
      priority: 1,
      status: "todo",
      done: false,
      createdAt: 100,
      __ivm_internal: "secret-join-key",
    };
    const listeners = new Set<(v: typeof current) => void>();
    const issueSignal = createLiveValue(
      () => current,
      (l) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
    );

    const maskedBadge = mask(issueSignal, BadgeData);

    const observed: Array<Record<string, unknown>> = [{ ...maskedBadge() }];
    const unsub = (maskedBadge as unknown as { subscribe: (fn: (v: Record<string, unknown>) => void) => () => void }).subscribe((next) => {
      observed.push({ ...next });
    });

    expect(observed).toEqual([{ status: "todo" }]);
    expect(Object.keys(maskedBadge())).toEqual(["status"]);
    expect("title" in maskedBadge()).toBe(false);
    expect("__ivm_internal" in maskedBadge()).toBe(false);

    // Update signal -> reactive subscriber fires with narrowed slice
    current = { ...current, status: "in_progress", title: "Changed title" };
    for (const l of listeners) l(current);

    expect(observed).toEqual([{ status: "todo" }, { status: "in_progress" }]);
    expect(Object.keys(maskedBadge())).toEqual(["status"]);
    expect("title" in maskedBadge()).toBe(false);

    // Also test plain zero-arg reactive accessor `() => current`
    const plainMasked = mask(() => current, BadgeData);
    expect(plainMasked()).toEqual({ status: "in_progress" });
    current = { ...current, status: "done" };
    expect(plainMasked()).toEqual({ status: "done" });
    expect(Object.keys(plainMasked())).toEqual(["status"]);

    unsub();
  });
});

// ===========================================================================
// 5. Bidirectional bounded cursor windows (Follow-up 6 §7)
// ===========================================================================

describe("Bidirectional bounded cursor windows (pagination.ts)", () => {
  interface FeedItem {
    id: string;
    createdAt: number | null;
    label: string;
  }

  it("enforces strict total order, explicit null handling, and cursor binding to filter+ordering+scope", async () => {
    const clausesFirst: readonly CursorOrderClause[] = [
      { column: "createdAt", direction: "desc", nulls: "first" },
      { column: "id", direction: "asc", nulls: "first" },
    ];
    const clausesLast: readonly CursorOrderClause[] = [
      { column: "createdAt", direction: "desc", nulls: "last" },
      { column: "id", direction: "asc", nulls: "last" },
    ];

    const data: FeedItem[] = [
      { id: "a", createdAt: 100, label: "A" },
      { id: "b", createdAt: 100, label: "B" },
      { id: "c", createdAt: null, label: "C" },
      { id: "d", createdAt: 200, label: "D" },
    ];

    const sortedNullsFirst = [...data].sort((x, y) => compareRowsByCursor(x, y, clausesFirst));
    expect(sortedNullsFirst.map((r) => r.id)).toEqual(["c", "d", "a", "b"]);

    const sortedNullsLast = [...data].sort((x, y) => compareRowsByCursor(x, y, clausesLast));
    expect(sortedNullsLast.map((r) => r.id)).toEqual(["d", "a", "b", "c"]);

    // Cursor token binding rejects mismatched filter / ordering / scope
    const winA = createCursorWindow<FeedItem>({
      paginate: { size: 2, cursor: ["createdAt", "id"], direction: "both", retainPages: 2 },
      orderBy: [
        ["createdAt", "desc"],
        ["id", "asc"],
      ],
      binding: { sourceId: "issues", filter: { projectId: "p-1" }, scope: "tenant:a" },
      fetchPage: (req) => sliceRowsByCursor(data, clausesFirst, req),
    });
    const winB = createCursorWindow<FeedItem>({
      paginate: { size: 2, cursor: ["createdAt", "id"], direction: "both", retainPages: 2 },
      orderBy: [
        ["createdAt", "desc"],
        ["id", "asc"],
      ],
      binding: { sourceId: "issues", filter: { projectId: "p-1" }, scope: "tenant:b" },
      fetchPage: (req) => sliceRowsByCursor(data, clausesFirst, req),
    });
    await winA.ready();
    await winB.ready();

    const encoded = encodeCursorToken(winA.endCursor()!);
    expect(() => decodeCursorToken(encoded, winA.bindingKey)).not.toThrow();
    expect(() => decodeCursorToken(encoded, winB.bindingKey)).toThrow(/binding mismatch/i);

    // Partial window is explicitly marked partial; once all rows fit it is no longer partial
    expect(winA.isPartial()).toBe(true);
    await winA.loadNext();
    expect(winA.hasNext()).toBe(false);
    expect(winA.hasPrevious()).toBe(false);
    expect(winA.isPartial()).toBe(false);

    winA.dispose();
    winB.dispose();
  });

  it("aborts obsolete loads, discards stale generations, and caps retained page subscriptions", async () => {
    const clauses: readonly CursorOrderClause[] = [
      { column: "createdAt", direction: "desc", nulls: "first" },
      { column: "id", direction: "asc", nulls: "first" },
    ];
    const dataset: FeedItem[] = Array.from({ length: 25 }, (_, i) => ({
      id: `item-${String(i).padStart(2, "0")}`,
      createdAt: 1_000 - i,
      label: `Item ${i}`,
    }));

    let pendingResolve: (() => void) | undefined;
    let abortedSignals = 0;
    let disposedPages = 0;
    let delayNext = false;

    const win = createCursorWindow<FeedItem>({
      paginate: { size: 5, cursor: ["createdAt", "id"], direction: "both", retainPages: 2 },
      orderBy: [
        ["createdAt", "desc"],
        ["id", "asc"],
      ],
      fetchPage: async (req) => {
        if (delayNext && req.direction === "next") {
          req.signal.addEventListener("abort", () => {
            abortedSignals++;
          });
          await new Promise<void>((resolve) => {
            pendingResolve = resolve;
          });
        }
        const sliced = sliceRowsByCursor(dataset, clauses, req);
        return {
          ...sliced,
          dispose: () => {
            disposedPages++;
          },
        };
      },
    });
    await win.ready();
    expect(win.retainedPages()).toBe(1);
    expect(win.values().map((r) => r.id)).toEqual([
      "item-00",
      "item-01",
      "item-02",
      "item-03",
      "item-04",
    ]);

    // Trigger slow loadNext, then refresh before it resolves -> must abort & discard stale response!
    delayNext = true;
    const staleNext = win.loadNext();
    expect(win.loadingNext()).toBe(true);
    delayNext = false;

    await win.refresh();
    pendingResolve?.();
    const staleApplied = await staleNext;

    expect(staleApplied).toBe(false);
    expect(abortedSignals).toBe(1);
    expect(win.retainedPages()).toBe(1);
    expect(win.values().map((r) => r.id)).toEqual([
      "item-00",
      "item-01",
      "item-02",
      "item-03",
      "item-04",
    ]);

    // Page forward past retainPages=2 -> evicts page 0, disposes page 0, flips hasPrevious=true!
    await win.loadNext(); // pages [0, 1]
    expect(win.retainedPages()).toBe(2);
    expect(win.hasPrevious()).toBe(false);

    const disposedBeforeEvict = disposedPages;
    await win.loadNext(); // pages [1, 2] -> page 0 evicted!
    expect(win.retainedPages()).toBe(2);
    expect(disposedPages).toBe(disposedBeforeEvict + 1);
    expect(win.hasPrevious()).toBe(true);
    expect(win.values().map((r) => r.id)).toEqual([
      "item-05",
      "item-06",
      "item-07",
      "item-08",
      "item-09",
      "item-10",
      "item-11",
      "item-12",
      "item-13",
      "item-14",
    ]);

    // Page backward -> reloads page 0, evicts page 2, flips hasPrevious=false and hasNext=true!
    await win.loadPrevious();
    expect(win.retainedPages()).toBe(2);
    expect(win.hasPrevious()).toBe(false);
    expect(win.hasNext()).toBe(true);
    expect(win.values().map((r) => r.id)).toEqual([
      "item-00",
      "item-01",
      "item-02",
      "item-03",
      "item-04",
      "item-05",
      "item-06",
      "item-07",
      "item-08",
      "item-09",
    ]);

    win.dispose();
  });

  it("matches sorted reference model under randomized inserts, deletes, moves, and bounded retainPages", async () => {
    const clauses: readonly CursorOrderClause[] = [
      { column: "createdAt", direction: "desc", nulls: "first" },
      { column: "id", direction: "asc", nulls: "first" },
    ];
    const RETAIN_PAGES = 3;
    const PAGE_SIZE = 6;

    // Seeded PRNG (mulberry32) for 100% deterministic differential testing
    let seed = 0xdeadbeef;
    const rand = () => {
      seed |= 0;
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const randInt = (max: number) => Math.floor(rand() * max);

    const refStore = new Map<string, FeedItem>();
    let idSeq = 0;
    for (let i = 0; i < 40; i++) {
      const id = `r-${String(++idSeq).padStart(3, "0")}`;
      refStore.set(id, {
        id,
        createdAt: 1_000 - Math.floor(i / 2) * 5, // deliberate timestamp ties!
        label: `Row ${idSeq}`,
      });
    }

    const changeListeners = new Set<(c: readonly CursorLiveChange<FeedItem>[]) => void>();
    const emitChange = (changes: readonly CursorLiveChange<FeedItem>[]) => {
      for (const l of changeListeners) l(changes);
    };

    const win = createCursorWindow<FeedItem>({
      paginate: {
        size: PAGE_SIZE,
        cursor: ["createdAt", "id"],
        direction: "both",
        retainPages: RETAIN_PAGES,
        mode: "live-head",
      },
      orderBy: [
        ["createdAt", "desc"],
        ["id", "asc"],
      ],
      fetchPage: (req) => sliceRowsByCursor([...refStore.values()], clauses, req),
      subscribeChanges: (l) => {
        changeListeners.add(l);
        return () => changeListeners.delete(l);
      },
    });
    await win.ready();

    const assertInvariants = (step: number) => {
      const visible = win.values();
      // 1. Bounded retained pages
      expect(win.retainedPages(), `step ${step}: retainedPages`).toBeLessThanOrEqual(RETAIN_PAGES);
      // 2. Zero duplicates
      const keySet = new Set(visible.map((r) => r.id));
      expect(keySet.size, `step ${step}: no duplicate keys`).toBe(visible.length);
      // 3. Strictly sorted in cursor order
      for (let i = 1; i < visible.length; i++) {
        expect(
          compareRowsByCursor(visible[i - 1]!, visible[i]!, clauses),
          `step ${step}: sorted at ${i}`,
        ).toBeLessThan(0);
      }
      // 4. Every visible row matches reference model and forms an exact contiguous slice
      const refSorted = [...refStore.values()].sort((a, b) =>
        compareRowsByCursor(a, b, clauses),
      );
      if (visible.length > 0) {
        const firstIdx = refSorted.findIndex((r) => r.id === visible[0]!.id);
        expect(firstIdx, `step ${step}: first row in reference`).toBeGreaterThanOrEqual(0);
        const expectedSlice = refSorted.slice(firstIdx, firstIdx + visible.length);
        expect(visible, `step ${step}: contiguous slice matches reference`).toEqual(expectedSlice);
      }
    };

    assertInvariants(0);

    for (let step = 1; step <= 80; step++) {
      const action = randInt(7);
      const allIds = [...refStore.keys()];

      if (action === 0 && win.hasNext()) {
        await win.loadNext();
      } else if (action === 1 && win.hasPrevious()) {
        await win.loadPrevious();
      } else if (action === 2 && step % 15 === 0) {
        await win.refresh();
      } else if (action === 3 || allIds.length < 15) {
        // Insert at head, boundary, inside window, or tail
        const id = `r-${String(++idSeq).padStart(3, "0")}`;
        const visible = win.values();
        let ts: number;
        const pick = randInt(4);
        if (pick === 0) {
          ts = 1_500 + step; // live head
        } else if (pick === 1 && visible.length > 0) {
          ts = (visible[0]!.createdAt ?? 1_000); // tied with leading boundary
        } else if (pick === 2 && visible.length > 0) {
          ts = (visible[visible.length - 1]!.createdAt ?? 1_000); // tied with trailing boundary
        } else {
          ts = 800 + randInt(250); // middle or tail
        }
        const row: FeedItem = { id, createdAt: ts, label: `Inserted ${step}` };
        refStore.set(id, row);
        emitChange([{ type: "upsert", key: id, row }]);
      } else if (action === 4 && allIds.length > 10) {
        // Delete a row (bias toward boundary rows!)
        const visible = win.values();
        const targetId =
          visible.length > 0 && rand() < 0.5
            ? visible[rand() < 0.5 ? 0 : visible.length - 1]!.id
            : allIds[randInt(allIds.length)]!;
        refStore.delete(targetId);
        emitChange([{ type: "delete", key: targetId }]);
      } else if (allIds.length > 0) {
        // Move a row by changing its sort key `createdAt` (into, within, or out of window!)
        const visible = win.values();
        const targetId =
          visible.length > 0 && rand() < 0.6
            ? visible[randInt(visible.length)]!.id
            : allIds[randInt(allIds.length)]!;
        const prev = refStore.get(targetId)!;
        const moved: FeedItem = {
          ...prev,
          createdAt: 750 + randInt(400),
          label: `Moved ${step}`,
        };
        refStore.set(targetId, moved);
        emitChange([{ type: "upsert", key: targetId, row: moved }]);
      }

      assertInvariants(step);
    }

    win.dispose();
  });

  it("mounts a paginated QuerySpec via mountCursorWindow end-to-end", async () => {
    const { db, issues } = makePulseSchema();
    const IssueSummary = db.projection("issues", {
      id: true,
      projectId: true,
      title: true,
      createdAt: true,
    });

    const timelineSpec = db.q.issues
      .byProject("p-core")
      .as(IssueSummary)
      .orderBy("createdAt", "desc")
      .orderBy("id", "desc")
      .paginate({ size: 4, cursor: ["createdAt", "id"], direction: "both" })
      .window({ retainPages: 2 });

    const seedIssues: IssueRow[] = Array.from({ length: 12 }, (_, i) => ({
      id: `i-${String(i + 1).padStart(2, "0")}`,
      projectId: "p-core",
      key: `PUL-${i + 1}`,
      title: `Timeline ${i + 1}`,
      description: "",
      assignee: null,
      priority: 1,
      status: "todo",
      done: false,
      createdAt: 100 + i * 10,
    }));

    const transport = createInMemoryTransport();
    const server = createServer({
      transport: transport.server,
      views: timelineSpec.toViewDefs(),
      tables: db.tableList,
      initialData: { issues: seedIssues },
    });
    const client = db.createClient({
      transport: transport.client,
      views: timelineSpec.toViewDefs(),
    });

    const feed = mountCursorWindow(client, timelineSpec);
    await transport.idle();
    await feed.refresh();

    expect(feed.values().map((r) => r.id)).toEqual(["i-12", "i-11", "i-10", "i-09"]);
    expect(feed.hasNext()).toBe(true);
    expect(feed.hasPrevious()).toBe(false);

    await feed.loadNext();
    expect(feed.values().map((r) => r.id)).toEqual([
      "i-12",
      "i-11",
      "i-10",
      "i-09",
      "i-08",
      "i-07",
      "i-06",
      "i-05",
    ]);

    await feed.loadNext();
    // retainPages=2 evicted page 0!
    expect(feed.retainedPages()).toBe(2);
    expect(feed.hasPrevious()).toBe(true);
    expect(feed.hasNext()).toBe(false);
    expect(feed.values().map((r) => r.id)).toEqual([
      "i-08",
      "i-07",
      "i-06",
      "i-05",
      "i-04",
      "i-03",
      "i-02",
      "i-01",
    ]);

    // Live server insert inside the visible window appears in sorted order without duplicates!
    server.insert(issues, {
      id: "i-mid",
      projectId: "p-core",
      key: "PUL-MID",
      title: "Mid insert",
      description: "",
      assignee: null,
      priority: 1,
      status: "todo",
      done: false,
      createdAt: 145,
    });
    await transport.idle();
    expect(feed.values().map((r) => r.id)).toEqual([
      "i-08",
      "i-07",
      "i-06",
      "i-mid",
      "i-05",
      "i-04",
      "i-03",
      "i-02",
      "i-01",
    ]);

    feed.dispose();
    client.dispose();
    server.close();
  });
});
