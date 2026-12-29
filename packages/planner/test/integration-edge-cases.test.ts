import { DatabaseSync } from "node:sqlite";
import { createEffect, createRoot, createSignal } from "solid-js";
import { afterEach, describe, expect, it } from "vitest";
import {
  AsyncResult,
  IvmAuthError,
  Option,
  Schema,
  isIvmConflictError,
  setReactiveBridge,
  type DeltaFrame,
} from "@doeixd/uivm-core";
import {
  attachRelations,
  bindCommands,
  command,
  createClient,
  createCursorWindow,
  createDb,
  createInMemoryTransport,
  createMemoryUrlAdapter,
  createRouteStageRunner,
  createServer,
  createSqlitePersistence,
  createSubmissionTracker,
  createUivmHandler,
  defineCommands,
  defineDb,
  defineView,
  eq,
  localSingleton,
  mountQuerySpec,
  param,
  persistent,
  relCount,
  route,
  routeFragment,
  routeView,
  server as serverDecl,
  sliceRowsByCursor,
  table,
  view,
  type ClientMessage,
  type CursorOrderClause,
  type ServerMessage,
  type StorageLike,
  type Transport,
  type TransportStatus,
} from "../src/index.js";
import { createMultiClientTestApp } from "../src/multi-client-testing.js";
import { fromDrizzle } from "../src/drizzle-model.js";
import { createFilters, createForm } from "../src/drizzle-forms.js";

// Wire SolidJS reactive bridge so isolated reactive params (`() => signal()`) work in Node tests.
setReactiveBridge({
  readValue(source) {
    return source.get();
  },
  trackStream() {},
  observe(fn) {
    let disposeRoot: (() => void) | undefined;
    createRoot((dispose) => {
      disposeRoot = dispose;
      createEffect(
        () => {
          fn();
        },
        () => {},
      );
    });
    return () => disposeRoot?.();
  },
});

// ---------------------------------------------------------------------------
// Structural Drizzle table fixture helpers (zero drizzle-orm dependency)
// ---------------------------------------------------------------------------

interface MockColumnOptions<V = any, Primary extends boolean = false> {
  readonly name: string;
  readonly sqlType: "text" | "integer" | "real" | "blob";
  readonly dataType: "string" | "number" | "boolean" | "json" | "date" | "buffer";
  readonly columnType: string;
  readonly primary?: Primary;
  readonly notNull?: boolean;
  readonly isUnique?: boolean;
  readonly hasDefault?: boolean;
  readonly default?: unknown;
  readonly defaultFn?: () => V;
  readonly enumValues?: readonly string[];
}

function makeCol<V = any, Primary extends boolean = false>(opts: MockColumnOptions<V, Primary>) {
  return {
    name: opts.name,
    primary: (opts.primary ?? false) as Primary,
    notNull: opts.notNull ?? false,
    isUnique: opts.isUnique ?? false,
    hasDefault:
      opts.hasDefault ?? (opts.default !== undefined || typeof opts.defaultFn === "function"),
    ...(opts.default !== undefined ? { default: opts.default } : {}),
    ...(opts.defaultFn !== undefined ? { defaultFn: opts.defaultFn } : {}),
    ...(opts.enumValues !== undefined ? { enumValues: opts.enumValues } : {}),
    dataType: opts.dataType,
    columnType: opts.columnType,
    getSQLType: () => opts.sqlType,
    _: { isPrimaryKey: (opts.primary ?? false) as Primary },
  };
}

interface MockFkSpec {
  readonly columns: readonly { readonly name: string }[];
  readonly foreignTable: Record<PropertyKey, unknown>;
  readonly foreignColumns: readonly { readonly name: string }[];
}

function makeDrizzleTable<
  Row extends object,
  Insert extends object = Row,
  Cols extends Record<string, ReturnType<typeof makeCol<any, any>>> = Record<
    string,
    ReturnType<typeof makeCol<any, any>>
  >,
>(
  tableName: string,
  columns: Cols,
  extras?: { readonly foreignKeys?: readonly MockFkSpec[] },
) {
  const inlineFks = (extras?.foreignKeys ?? []).map((fk) => ({
    reference: () => ({
      name: `${tableName}_${fk.columns.map((c) => c.name).join("_")}_fk`,
      columns: fk.columns,
      foreignTable: fk.foreignTable,
      foreignColumns: fk.foreignColumns,
    }),
  }));

  return {
    [Symbol.for("drizzle:Name")]: tableName,
    [Symbol.for("drizzle:IsDrizzleTable")]: true,
    [Symbol.for("drizzle:Columns")]: columns,
    [Symbol.for("drizzle:SQLiteInlineForeignKeys")]: inlineFks,
    _: { name: tableName },
    $inferSelect: {} as Row,
    $inferInsert: {} as Insert,
    ...columns,
  };
}

function createMemoryStorage(): StorageLike & { readonly map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k)! : null),
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

const wait = (ms = 25) => new Promise((r) => setTimeout(r, ms));

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

// ===========================================================================
// 1. Drizzle -> fromDrizzle().configure() -> node:sqlite -> createServer ->
//    createUivmHandler -> quickCreate.handler -> live db.q (relCount) client
// ===========================================================================

describe("1. Drizzle -> node:sqlite -> createUivmHandler -> quickCreate.handler -> live db.q (relCount) E2E", () => {
  const PRIORITIES = ["low", "medium", "high", "urgent"] as const;
  type Priority = (typeof PRIORITIES)[number];

  interface ProjectRow {
    id: string;
    name: string;
  }

  interface IssueRow {
    id: string;
    projectId: string;
    title: string;
    priority: Priority;
    assignee: string | null;
    done: boolean;
    internalSecret: string | null;
  }

  interface IssueInsert {
    id: string;
    projectId: string;
    title: string;
    priority?: Priority;
    assignee?: string | null;
    done?: boolean;
    internalSecret?: string | null;
  }

  interface CommentRow {
    id: string;
    issueId: string;
    author: string;
    body: string;
  }

  function buildDrizzleModel() {
    const projectsTable = makeDrizzleTable<ProjectRow>("projects", {
      id: makeCol<string, true>({
        name: "id",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        primary: true,
        notNull: true,
      }),
      name: makeCol<string>({
        name: "name",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        notNull: true,
      }),
    });

    const issuesTable = makeDrizzleTable<IssueRow, IssueInsert>(
      "issues",
      {
        id: makeCol<string, true>({
          name: "id",
          sqlType: "text",
          dataType: "string",
          columnType: "SQLiteText",
          primary: true,
          notNull: true,
        }),
        projectId: makeCol<string>({
          name: "project_id",
          sqlType: "text",
          dataType: "string",
          columnType: "SQLiteText",
          notNull: true,
        }),
        title: makeCol<string>({
          name: "title",
          sqlType: "text",
          dataType: "string",
          columnType: "SQLiteText",
          notNull: true,
        }),
        priority: makeCol<Priority>({
          name: "priority",
          sqlType: "text",
          dataType: "string",
          columnType: "SQLiteText",
          notNull: true,
          default: "medium",
          enumValues: PRIORITIES,
        }),
        assignee: makeCol<string | null>({
          name: "assignee",
          sqlType: "text",
          dataType: "string",
          columnType: "SQLiteText",
          notNull: false,
        }),
        done: makeCol<boolean>({
          name: "done",
          sqlType: "integer",
          dataType: "boolean",
          columnType: "SQLiteBoolean",
          notNull: true,
          default: false,
        }),
        internalSecret: makeCol<string | null>({
          name: "internal_secret",
          sqlType: "text",
          dataType: "string",
          columnType: "SQLiteText",
          notNull: false,
        }),
      },
      {
        foreignKeys: [
          {
            columns: [{ name: "project_id" }],
            foreignTable: projectsTable,
            foreignColumns: [{ name: "id" }],
          },
        ],
      },
    );

    const commentsTable = makeDrizzleTable<CommentRow>(
      "comments",
      {
        id: makeCol<string, true>({
          name: "id",
          sqlType: "text",
          dataType: "string",
          columnType: "SQLiteText",
          primary: true,
          notNull: true,
        }),
        issueId: makeCol<string>({
          name: "issue_id",
          sqlType: "text",
          dataType: "string",
          columnType: "SQLiteText",
          notNull: true,
        }),
        author: makeCol<string>({
          name: "author",
          sqlType: "text",
          dataType: "string",
          columnType: "SQLiteText",
          notNull: true,
        }),
        body: makeCol<string>({
          name: "body",
          sqlType: "text",
          dataType: "string",
          columnType: "SQLiteText",
          notNull: true,
        }),
      },
      {
        foreignKeys: [
          {
            columns: [{ name: "issue_id" }],
            foreignTable: issuesTable,
            foreignColumns: [{ name: "id" }],
          },
        ],
      },
    );

    let seq = 0;
    const model = fromDrizzle({
      projects: projectsTable,
      issues: issuesTable,
      comments: commentsTable,
    }).configure({
      entities: {
        projects: {
          publish: { read: ["id", "name"] },
        },
        issues: {
          defaultId: () => `iss-${++seq}`,
          fields: {
            title: { trim: true, minLength: 3, maxLength: 140 },
          },
          publish: {
            read: ["id", "projectId", "title", "priority", "assignee", "done"],
            create: ["title", "priority", "assignee", "done"],
            patch: ["title", "priority", "assignee", "done"],
            filter: ["priority", "done", "title"],
            sort: ["title", "priority"],
          },
        },
        comments: {
          publish: {
            read: ["id", "issueId", "author", "body"],
            create: ["issueId", "author", "body"],
          },
        },
      },
    });

    return { model, projectsTable, issuesTable, commentsTable };
  }

  it("rejects invalid priority, too-short trimmed title & private field injection, then persists valid FormData POST to SQLite and streams to live relCount client", async () => {
    const { model } = buildDrizzleModel();
    expect("internalSecret" in model.fields.issues).toBe(false);

    const sqliteDb = new DatabaseSync(":memory:");
    cleanups.push(() => sqliteDb.close());

    const persistence = createSqlitePersistence(sqliteDb, model.persistence.bindings, {
      autoMigrate: true,
    });
    persistence.seedIfEmpty({
      projects: [
        { id: "p-1", name: "Core" },
        { id: "p-2", name: "Sync" },
      ],
      issues: [
        {
          id: "iss-seed-1",
          projectId: "p-1",
          title: "Seeded issue",
          priority: "high",
          assignee: "alice",
          done: false,
          internalSecret: "top-secret-seed",
        },
      ],
      comments: [
        { id: "c-seed-1", issueId: "iss-seed-1", author: "bob", body: "First comment" },
      ],
    });

    const quickCreate = model.form("issues", {
      name: "issue",
      mode: "create",
      fields: { title: true, priority: true, assignee: true, done: true },
      context: ["projectId"],
    });

    const baseDb = createDb(model.tables);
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

    const IssueCard = db.projection("issues", {
      id: true,
      projectId: true,
      title: true,
      priority: true,
      assignee: true,
      done: true,
      commentCount: relCount("comments"),
    });

    const cardSpec = db.q.issues.byProject("p-1").as(IssueCard);
    const server = createServer({
      tables: db,
      views: cardSpec.toViewDefs(),
      persistence,
      initialData: persistence.loadInitial(),
    });
    cleanups.push(() => server.close());

    const capturedInputs: Array<Record<string, unknown>> = [];
    const handler = createUivmHandler({
      server,
      forms: {
        issue: quickCreate.handler({
          resolveContext: ({ context }) => ({
            projectId: context.projectId ?? "p-1",
          }),
          submit: async ({ input, context, server: srv }) => {
            capturedInputs.push({ ...input });
            const id = `iss-from-form-${capturedInputs.length}`;
            const row: IssueRow = {
              id,
              projectId: String(context.projectId),
              title: input.title,
              priority: input.priority ?? "medium",
              assignee: input.assignee ?? null,
              done: input.done ?? false,
              internalSecret: null,
            };
            await persistence.persist([{ table: "issues", op: "insert", key: row.id, row }]);
            srv.insert(model.tables.issues, row);
            return row;
          },
          redirectTo: (_res, fields) => `/projects/${String(fields.projectId ?? "p-1")}/issues`,
        }),
      },
    });
    cleanups.push(() => handler.close());

    // Connect live client and mount db.q.issues.byProject("p-1").as(IssueCard)
    const mem = createInMemoryTransport();
    const detach = server.attachTransport(mem.server);
    cleanups.push(() => detach());

    const client = db.createClient({
      transport: mem.client,
      views: cardSpec.toViewDefs(),
      persist: false,
    });
    cleanups.push(() => client.dispose());

    const mounted = mountQuerySpec(client, cardSpec);
    cleanups.push(() => mounted.dispose());
    await mem.idle();

    expect(mounted.values()).toHaveLength(1);
    expect(mounted.value("iss-seed-1")).toMatchObject({
      id: "iss-seed-1",
      title: "Seeded issue",
      priority: "high",
      assignee: "alice",
      done: false,
      commentCount: 1,
    });
    expect("internalSecret" in (mounted.value("iss-seed-1") as Record<string, unknown>)).toBe(
      false,
    );

    // (a) Invalid native FormData POST: bogus priority, too-short trimmed title, private field injection
    const badForm = new FormData();
    badForm.set("projectId", "p-1");
    badForm.set("title", "  ab  ");
    badForm.set("priority", "bogus");
    badForm.set("internalSecret", "HACKED_SECRET");

    const badRes = await handler.handle(
      new Request("http://localhost/api/uivm/form/issue", {
        method: "POST",
        body: badForm,
      }),
    );
    expect(badRes.status).toBe(400);
    const badJson = (await badRes.json()) as {
      ok: boolean;
      error: { _tag: string; issues?: Array<{ path?: string; message: string }> };
    };
    expect(badJson.ok).toBe(false);
    expect(badJson.error._tag).toBe("IvmValidationError");
    const issuePaths = (badJson.error.issues ?? []).map((i) => i.path);
    expect(issuePaths).toContain("title");
    expect(issuePaths).toContain("priority");
    expect(capturedInputs).toHaveLength(0);

    // Verify SQLite never received the rejected row or private secret
    const sqliteAfterBad = sqliteDb
      .prepare("SELECT * FROM issues")
      .all() as Array<Record<string, unknown>>;
    expect(sqliteAfterBad).toHaveLength(1);
    expect(sqliteAfterBad.some((r) => r.internal_secret === "HACKED_SECRET")).toBe(false);

    // (b) Valid native FormData POST: omitted priority -> defaults to "medium",
    //     trimmed title, omitted checkbox -> false, injected private field stripped!
    const okForm = new FormData();
    okForm.set("projectId", "p-1");
    okForm.set("title", "   Launch real SQLite sync   ");
    okForm.set("internalSecret", "ATTEMPTED_INJECTION");

    const okRes = await handler.handle(
      new Request("http://localhost/api/uivm/form/issue", {
        method: "POST",
        body: okForm,
      }),
    );
    expect(okRes.status).toBe(303);
    expect(okRes.headers.get("location")).toBe("/projects/p-1/issues");

    // Private field was NEVER forwarded into submit({ input })
    expect(capturedInputs).toHaveLength(1);
    expect("internalSecret" in capturedInputs[0]!).toBe(false);
    expect(capturedInputs[0]).toEqual({
      title: "Launch real SQLite sync",
      priority: "medium",
      done: false,
    });

    // Also verify URL-encoded native form POST with explicit blank nullable `assignee=` -> `null`
    const urlEncodedRes = await handler.handle(
      new Request("http://localhost/api/uivm/form/issue", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          projectId: "p-1",
          title: "   Nullable assignee check   ",
          assignee: "",
          internalSecret: "SECOND_ATTEMPT",
        }).toString(),
      }),
    );
    expect(urlEncodedRes.status).toBe(303);
    expect(capturedInputs).toHaveLength(2);
    expect("internalSecret" in capturedInputs[1]!).toBe(false);
    expect(capturedInputs[1]).toEqual({
      title: "Nullable assignee check",
      priority: "medium",
      assignee: null,
      done: false,
    });

    // Persisted cleanly to SQLite with defaults and NO injected internalSecret
    const persistedRow = sqliteDb
      .prepare("SELECT * FROM issues WHERE id = ?")
      .get("iss-from-form-1") as Record<string, unknown>;
    expect(persistedRow).toBeDefined();
    expect(persistedRow.project_id).toBe("p-1");
    expect(persistedRow.title).toBe("Launch real SQLite sync");
    expect(persistedRow.priority).toBe("medium");
    expect(persistedRow.assignee).toBeNull();
    expect(persistedRow.done).toBe(0);
    expect(persistedRow.internal_secret).toBeNull();

    // Live mounted IssueCard client immediately receives the new rows with commentCount === 0!
    await mem.idle();
    expect(mounted.values()).toHaveLength(3);
    expect(mounted.value("iss-from-form-1")).toEqual({
      id: "iss-from-form-1",
      projectId: "p-1",
      title: "Launch real SQLite sync",
      priority: "medium",
      assignee: null,
      done: false,
      commentCount: 0,
    });
    expect(mounted.value("iss-from-form-2")).toEqual({
      id: "iss-from-form-2",
      projectId: "p-1",
      title: "Nullable assignee check",
      priority: "medium",
      assignee: null,
      done: false,
      commentCount: 0,
    });

    // Also verify mounting the compiled DerivedViewDef directly via client.mount(view, { params })
    // respects isolated params (p-2 has 0 issues, p-1 has 3 issues)!
    const compiled = cardSpec.compile();
    const mountedDirectP1 = client.mount(compiled.view, { params: { p_projectId: "p-1" } });
    const mountedDirectP2 = client.mount(compiled.view, { params: { p_projectId: "p-2" } });
    cleanups.push(() => mountedDirectP1.dispose());
    cleanups.push(() => mountedDirectP2.dispose());
    await mem.idle();

    expect(mountedDirectP1.values().map((r) => r.id).sort()).toEqual([
      "iss-from-form-1",
      "iss-from-form-2",
      "iss-seed-1",
    ]);
    expect(mountedDirectP2.values()).toEqual([]);
  });
});

// ===========================================================================
// 2. Isolated reactive client.mount(view, { params }) under out-of-order
//    delayed frames & unrelated local singleton writes
// ===========================================================================

describe("2. Isolated reactive client.mount(view, { params }) under out-of-order frames & global singleton writes", () => {
  interface IssueRow {
    id: string;
    projectId: string;
    title: string;
  }

  function createDelayableEpochTransport(base: Transport) {
    const heldByEpoch = new Map<number, ServerMessage[]>();
    const holdEpochs = new Set<number>();
    const listeners = new Set<(msg: ServerMessage) => void>();

    const unsub = base.onMessage((msg: ServerMessage) => {
      if (msg?.type === "frame" && !msg.frame.cutId.startsWith("@")) {
        const epoch = msg.frame.paramEpoch ?? 0;
        if (holdEpochs.has(epoch)) {
          let list = heldByEpoch.get(epoch);
          if (!list) heldByEpoch.set(epoch, (list = []));
          list.push(msg);
          return;
        }
      }
      for (const l of [...listeners]) l(msg);
    });

    const wrapped: Transport = {
      send: (m: ClientMessage | ServerMessage) => base.send(m),
      onMessage: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      get status(): TransportStatus | undefined {
        return base.status;
      },
      get lastWatermark() {
        return base.lastWatermark;
      },
    };

    return {
      transport: wrapped,
      holdEpoch(epoch: number) {
        holdEpochs.add(epoch);
      },
      releaseEpoch(epoch: number) {
        holdEpochs.delete(epoch);
        const list = heldByEpoch.get(epoch) ?? [];
        heldByEpoch.delete(epoch);
        for (const msg of list) {
          for (const l of [...listeners]) l(msg);
        }
      },
      heldCount(epoch: number) {
        return heldByEpoch.get(epoch)?.length ?? 0;
      },
      close() {
        unsub();
      },
    };
  }

  it("discards stale out-of-order p-1 (paramEpoch 1) frame arriving AFTER p-2 (paramEpoch 2) frame", async () => {
    const issues = table<IssueRow>("issues", { key: "id" });
    const projectIssues = view("projectIssues", {
      from: { issues },
      params: { projectId: param.string("p-0") },
      query: (q, t, p) =>
        q
          .from({ issues: t.issues })
          .where(({ issues: row }) => eq(row.projectId, p.projectId))
          .select(({ issues: row }) => ({
            id: row.id,
            projectId: row.projectId,
            title: row.title,
          })),
    });

    const mem = createInMemoryTransport();
    const delay = createDelayableEpochTransport(mem.client);
    cleanups.push(() => delay.close());

    const server = createServer({
      transport: mem.server,
      tables: [issues],
      views: [projectIssues],
      initialData: {
        issues: [
          { id: "i-p0", projectId: "p-0", title: "Zero" },
          { id: "i-p1-a", projectId: "p-1", title: "P1 Alpha" },
          { id: "i-p1-b", projectId: "p-1", title: "P1 Beta" },
          { id: "i-p2-a", projectId: "p-2", title: "P2 Gamma" },
        ],
      },
    });
    cleanups.push(() => server.close());

    const client = createClient({
      transport: delay.transport,
      views: [projectIssues],
    });
    cleanups.push(() => client.dispose());

    // Start at p-0 (paramEpoch 0)
    const [activeProject, setActiveProject] = createSignal("p-0");
    const mounted = client.mount(projectIssues, {
      params: { projectId: () => activeProject() },
    });
    cleanups.push(() => mounted.dispose());
    await mem.idle();
    expect(mounted.values().map((r) => r.id)).toEqual(["i-p0"]);

    // Hold paramEpoch 1 (p-1) in flight while letting paramEpoch 2 (p-2) pass through!
    delay.holdEpoch(1);

    // Switch to p-1 -> sends updateParams with paramEpoch 1
    setActiveProject("p-1");
    await mem.idle();
    expect(delay.heldCount(1)).toBeGreaterThanOrEqual(1);

    // Switch to p-2 -> sends updateParams with paramEpoch 2 (NOT held!)
    setActiveProject("p-2");
    await mem.idle();

    // p-2 (epoch 2) arrived and settled!
    expect(mounted.values().map((r) => r.id)).toEqual(["i-p2-a"]);

    // Now deliver the delayed STALE p-1 (epoch 1) frame AFTER p-2!
    delay.releaseEpoch(1);
    await mem.idle();

    // Stale p-1 frame MUST be discarded and NEVER overwrite p-2 rows!
    expect(mounted.values().map((r) => r.id)).toEqual(["i-p2-a"]);
    expect(mounted.params()).toEqual({ "__uivm_route.projectId": ["p-2"] });
  });

  it("isolates two concurrent mounts (p-1 and p-2) from mutations to global __uivm_route and filters singletons", async () => {
    const issues = table<IssueRow>("issues", { key: "id" });
    const filters = localSingleton("filters", { search: "", status: "all" });
    const routeTable = localSingleton("__uivm_route", { projectId: "p-global" });

    const projectIssues = view("projectIssues", {
      from: { issues },
      params: { projectId: param.string("p-global") },
      query: (q, t, p) =>
        q
          .from({ issues: t.issues })
          .where(({ issues: row }) => eq(row.projectId, p.projectId))
          .select(({ issues: row }) => ({
            id: row.id,
            projectId: row.projectId,
            title: row.title,
          })),
    });

    const mem = createInMemoryTransport();
    const server = createServer({
      transport: mem.server,
      tables: [issues],
      views: [projectIssues],
      initialData: {
        issues: [
          { id: "i-1", projectId: "p-1", title: "Issue P1" },
          { id: "i-2", projectId: "p-2", title: "Issue P2" },
          { id: "i-99", projectId: "p-999", title: "Issue P999" },
        ],
      },
    });
    cleanups.push(() => server.close());

    const paramEvents: Array<{ cutId: string; params: Record<string, readonly unknown[]> }> = [];
    const client = createClient({
      transport: mem.client,
      views: [projectIssues],
      localTables: [filters, routeTable],
      onEvent(ev) {
        if (ev.type === "cut:params") {
          paramEvents.push({ cutId: ev.cutId, params: ev.params });
        }
      },
    });
    cleanups.push(() => client.dispose());

    const mountP1 = client.mount(projectIssues, { params: { projectId: "p-1" } });
    const mountP2 = client.mount(projectIssues, { params: { projectId: "p-2" } });
    cleanups.push(() => mountP1.dispose());
    cleanups.push(() => mountP2.dispose());
    await mem.idle();

    expect(mountP1.values().map((r) => r.id)).toEqual(["i-1"]);
    expect(mountP2.values().map((r) => r.id)).toEqual(["i-2"]);
    paramEvents.length = 0;

    // Mutate BOTH global __uivm_route and global filters!
    client.singleton(routeTable).set({ projectId: "p-999" });
    client.singleton(filters).set({ search: "unrelated", status: "done" });
    await mem.idle();

    // Neither isolated mount changes its params, rows, or emits cut:params!
    expect(paramEvents).toHaveLength(0);
    expect(mountP1.params()).toEqual({ "__uivm_route.projectId": ["p-1"] });
    expect(mountP2.params()).toEqual({ "__uivm_route.projectId": ["p-2"] });
    expect(mountP1.values().map((r) => r.id)).toEqual(["i-1"]);
    expect(mountP2.values().map((r) => r.id)).toEqual(["i-2"]);
  });
});

// ===========================================================================
// 3. relCount("comments") hard edge cases
// ===========================================================================

describe("3. relCount('comments') hard edge cases", () => {
  interface ProjectRow {
    id: string;
    name: string;
  }
  interface IssueRow {
    id: string;
    projectId: string;
    title: string;
  }
  interface CommentRow {
    id: string;
    issueId: string;
    author: string;
    body: string;
  }

  function buildRelCountFixture(options?: {
    readonly commentAuthorize?: (ctx: {
      readonly op: "insert" | "update" | "delete";
      readonly key: string;
      readonly row?: CommentRow;
    }) => boolean;
  }) {
    const projects = table<ProjectRow>("projects", { key: "id" });
    const issues = table<IssueRow>("issues", { key: "id" });
    const comments = table<CommentRow>("comments", {
      key: "id",
      ...(options?.commentAuthorize ? { authorize: options.commentAuthorize } : {}),
    });

    const db = attachRelations(createDb({ projects, issues, comments }), ({ one, many }) => ({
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

    const IssueCard = db.projection("issues", {
      id: true,
      projectId: true,
      title: true,
      commentCount: relCount("comments"),
    });

    const p1Cards = db.q.issues.byProject("p-1").as(IssueCard);
    const p2Cards = db.q.issues.byProject("p-2").as(IssueCard);
    const i1Comments = db.q.issues.byId("i-1").comments();

    const allViews = [
      ...p1Cards.toViewDefs(),
      ...p2Cards.toViewDefs(),
      ...i1Comments.toViewDefs(),
    ];
    // Deduplicate by view name
    const uniqueViews = [...new Map(allViews.map((v) => [v.name, v])).values()];

    return { db, projects, issues, comments, IssueCard, p1Cards, p2Cards, i1Comments, uniqueViews };
  }

  it("handles deleting a parent issue with comments, auth-rejected optimistic comment insert rollback, reparenting across cuts, and 0 deltas on body edits", async () => {
    let allowCommentInsert = true;
    const { db, issues, comments, p1Cards, p2Cards, i1Comments, uniqueViews } =
      buildRelCountFixture({
        commentAuthorize: ({ op }) => (op === "insert" ? allowCommentInsert : true),
      });

    const mem = createInMemoryTransport();
    const server = createServer({
      transport: mem.server,
      tables: db,
      views: uniqueViews,
      initialData: {
        projects: [
          { id: "p-1", name: "Alpha" },
          { id: "p-2", name: "Beta" },
        ],
        issues: [
          { id: "i-1", projectId: "p-1", title: "Keep me" },
          { id: "i-2", projectId: "p-1", title: "Delete me with comments" },
          { id: "i-3", projectId: "p-2", title: "Outside cut target" },
        ],
        comments: [
          { id: "c-1", issueId: "i-1", author: "alice", body: "Initial 1" },
          { id: "c-2", issueId: "i-1", author: "bob", body: "Initial 2" },
          { id: "c-3", issueId: "i-2", author: "alice", body: "On doomed issue A" },
          { id: "c-4", issueId: "i-2", author: "bob", body: "On doomed issue B" },
        ],
      },
    });
    cleanups.push(() => server.close());

    const client = db.createClient({
      transport: mem.client,
      views: uniqueViews,
      persist: false,
    });
    cleanups.push(() => client.dispose());

    const mountedP1 = mountQuerySpec(client, p1Cards);
    const mountedP2 = mountQuerySpec(client, p2Cards);
    const mountedComments = mountQuerySpec(client, i1Comments);
    cleanups.push(() => mountedP1.dispose());
    cleanups.push(() => mountedP2.dispose());
    cleanups.push(() => mountedComments.dispose());
    await mem.idle();

    expect(mountedP1.value("i-1")?.commentCount).toBe(2);
    expect(mountedP1.value("i-2")?.commentCount).toBe(2);
    expect(mountedP2.value("i-3")?.commentCount).toBe(0);

    // 1. Delete parent issue i-2 that still has 2 comments -> clean removal, zero crash!
    server.delete(issues, "i-2");
    await mem.idle();
    expect(mountedP1.value("i-2")).toBeUndefined();
    expect(mountedP1.values().map((r) => r.id)).toEqual(["i-1"]);
    expect(mountedP1.value("i-1")?.commentCount).toBe(2);

    // 2. Optimistic comment insert -> server authorize rejects -> exact previous count (no double-decrement!)
    allowCommentInsert = false;
    const rejectedTx = client.a.comments.create({
      id: "c-rejected",
      issueId: "i-1",
      author: "mallory",
      body: "Should be denied",
    });
    // Optimistically present in detail comments mirror before server responds
    expect(mountedComments.values().some((c) => c.id === "c-rejected")).toBe(true);
    await expect(rejectedTx.settled).rejects.toThrow(/Unauthorized/i);
    await mem.idle();

    // Rolled back cleanly in comments view AND commentCount stayed at exact 2 (never 1 or 3!)
    expect(mountedComments.values().some((c) => c.id === "c-rejected")).toBe(false);
    expect(mountedP1.value("i-1")?.commentCount).toBe(2);
    allowCommentInsert = true;

    // 3. Comment body update -> ZERO list count deltas emitted on IssueCard stream!
    let cardDeltaBatches = 0;
    const unsubDeltas = mountedP1.rows.subscribe((deltas) => {
      if (deltas.length > 0) cardDeltaBatches++;
    });
    cleanups.push(unsubDeltas);

    server.update(comments, "c-1", {
      id: "c-1",
      issueId: "i-1",
      author: "alice",
      body: "Edited body text only",
    });
    await mem.idle();
    expect(cardDeltaBatches).toBe(0);
    expect(mountedP1.value("i-1")?.commentCount).toBe(2);

    // 4. Reparent comment c-2 from i-1 (p-1) to i-3 (p-2, outside p-1 cut) -> i-1 decrements to 1, i-3 increments to 1!
    server.update(comments, "c-2", {
      id: "c-2",
      issueId: "i-3",
      author: "bob",
      body: "Moved to p-2",
    });
    await mem.idle();
    expect(mountedP1.value("i-1")?.commentCount).toBe(1);
    expect(mountedP2.value("i-3")?.commentCount).toBe(1);
  });

  it("converges two concurrent clients inserting comments on the same issue to the exact same relCount", async () => {
    const { db, p1Cards, uniqueViews } = buildRelCountFixture();

    const server = createServer({
      tables: db,
      views: uniqueViews,
      initialData: {
        projects: [{ id: "p-1", name: "Alpha" }],
        issues: [{ id: "i-1", projectId: "p-1", title: "Concurrent target" }],
        comments: [{ id: "c-0", issueId: "i-1", author: "seed", body: "Start" }],
      },
    });
    cleanups.push(() => server.close());

    const memA = createInMemoryTransport();
    const memB = createInMemoryTransport();
    const detachA = server.attachTransport(memA.server);
    const detachB = server.attachTransport(memB.server);
    cleanups.push(() => detachA());
    cleanups.push(() => detachB());

    const clientA = db.createClient({ transport: memA.client, views: uniqueViews, persist: false });
    const clientB = db.createClient({ transport: memB.client, views: uniqueViews, persist: false });
    cleanups.push(() => clientA.dispose());
    cleanups.push(() => clientB.dispose());

    const mountA = mountQuerySpec(clientA, p1Cards);
    const mountB = mountQuerySpec(clientB, p1Cards);
    cleanups.push(() => mountA.dispose());
    cleanups.push(() => mountB.dispose());
    await Promise.all([memA.idle(), memB.idle()]);

    expect(mountA.value("i-1")?.commentCount).toBe(1);
    expect(mountB.value("i-1")?.commentCount).toBe(1);

    // Concurrent inserts from both clients simultaneously
    const txA1 = clientA.a.comments.create({
      id: "c-a1",
      issueId: "i-1",
      author: "alice",
      body: "From A #1",
    });
    const txB1 = clientB.a.comments.create({
      id: "c-b1",
      issueId: "i-1",
      author: "bob",
      body: "From B #1",
    });
    const txA2 = clientA.a.comments.create({
      id: "c-a2",
      issueId: "i-1",
      author: "alice",
      body: "From A #2",
    });
    const txB2 = clientB.a.comments.create({
      id: "c-b2",
      issueId: "i-1",
      author: "bob",
      body: "From B #2",
    });

    await Promise.all([txA1.settled, txB1.settled, txA2.settled, txB2.settled]);
    await Promise.all([memA.idle(), memB.idle()]);

    expect(mountA.value("i-1")?.commentCount).toBe(5);
    expect(mountB.value("i-1")?.commentCount).toBe(5);
  });
});

// ===========================================================================
// 4. Composed commands .with(...) + SubmissionTracker + versionColumn
//    conflicts + resetSession
// ===========================================================================

describe("4. Composed commands .with(...) + SubmissionTracker + versionColumn conflicts + resetSession", () => {
  interface IssueRow {
    id: string;
    projectId: string;
    title: string;
    done: boolean;
    version: number;
  }
  interface CommentRow {
    id: string;
    issueId: string;
    body: string;
  }

  it("clears BOTH tables' pending flags and captures error when composed tx.batch across 2 tables is rejected (and raw tx.batch never leaks pending)", async () => {
    let allowCommentInsert = false;
    const issues = table<IssueRow>("issues", {
      key: "id",
      versionColumn: "version",
      defaults: { done: false, version: 1 },
    });
    const comments = table<CommentRow>("comments", {
      key: "id",
      authorize: ({ op }) => (op === "insert" ? allowCommentInsert : true),
    });

    const db = createDb({ issues, comments });
    const allIssues = defineView("allIssues", { issues }, (q, t) => q.from({ issues: t.issues }));
    const allComments = defineView("allComments", { comments }, (q, t) =>
      q.from({ comments: t.comments }),
    );

    const commands = defineCommands(db, ({ command: defCmd }) => ({
      closeWithNote: defCmd({
        name: "issues.closeWithNote",
        input: Schema.Struct({
          issueId: Schema.String,
          commentId: Schema.String,
          body: Schema.String,
        }),
        affects: ({ input, target }) => [
          target.row(issues, input.issueId, ["done"]),
          target.row(comments, input.commentId),
        ],
        run: (input, { tx }) =>
          tx.batch((b) => {
            b.patch(issues, input.issueId, { done: true });
            b.insert(comments, { id: input.commentId, issueId: input.issueId, body: input.body });
          }),
      }),
    }));

    const app = createMultiClientTestApp({
      db,
      views: [allIssues, allComments],
      commands,
      initialData: {
        issues: [{ id: "i-1", projectId: "p-1", title: "Batch target", done: false, version: 1 }],
        comments: [],
      },
    });
    cleanups.push(() => app.dispose());

    const alice = app.client("alice");
    const mIssues = alice.client.mount(allIssues);
    const mComments = alice.client.mount(allComments);
    cleanups.push(() => mIssues.dispose());
    cleanups.push(() => mComments.dispose());
    await app.settle();

    // Hold outbound mutation so we can observe BOTH tables pending synchronously
    alice.network.delayMutations();
    const closeIssue1 = alice.commands.closeWithNote.with({ issueId: "i-1" });
    const receipt = closeIssue1({ commentId: "c-fail", body: "Closing note" });

    expect(alice.pending.any()).toBe(true);
    expect(alice.pending.table(issues)).toBe(true);
    expect(alice.pending.table(comments)).toBe(true);
    expect(alice.pending.field(issues, "i-1", "done")).toBe(true);
    expect(alice.pending.row(comments, "c-fail")).toBe(true);

    // Release -> server rejects comments insert -> entire batch rolls back!
    alice.network.releaseMutations();
    await expect(receipt.settled).rejects.toThrow(/Unauthorized/i);
    await app.settle();

    // BOTH tables' pending flags return to false, error captured, zero leaked memberships
    expect(alice.pending.any()).toBe(false);
    expect(alice.pending.table(issues)).toBe(false);
    expect(alice.pending.table(comments)).toBe(false);
    expect(alice.pending.field(issues, "i-1", "done")).toBe(false);
    expect(alice.pending.row(comments, "c-fail")).toBe(false);
    expect(receipt.phase()).toBe("rejected");
    expect(receipt.error()).toBeDefined();
    // Epistemic Failure preserves rolled-back committed row in previousSuccess (`done: false`)
    const rejectedEntry = mIssues.rows.get("i-1");
    expect(rejectedEntry && AsyncResult.isFailure(rejectedEntry)).toBe(true);
    if (rejectedEntry && AsyncResult.isFailure(rejectedEntry)) {
      expect(Option.isSome(rejectedEntry.previousSuccess)).toBe(true);
      if (Option.isSome(rejectedEntry.previousSuccess)) {
        expect(rejectedEntry.previousSuccess.value.value.done).toBe(false);
      }
    }
    expect(mComments.values()).toEqual([]);

    // Also verify raw untracked client.tx.batch settles cleanly without leaking pending!
    allowCommentInsert = true;
    const rawBatchTx = alice.client.tx.batch((b) => {
      b.patch(issues, "i-1", { done: true });
      b.insert(comments, { id: "c-ok", issueId: "i-1", body: "Succeeded" });
    });
    await rawBatchTx.settled;
    await app.settle();
    expect(alice.pending.any()).toBe(false);
    expect(alice.pending.table(issues)).toBe(false);
    expect(alice.pending.table(comments)).toBe(false);

    // Also verify raw untracked client.tx.batch that FAILS settles cleanly without leaking pending!
    allowCommentInsert = false;
    const rawFailedBatchTx = alice.client.tx.batch((b) => {
      b.patch(issues, "i-1", { done: false });
      b.insert(comments, { id: "c-fail-raw", issueId: "i-1", body: "Denied raw" });
    });
    await expect(rawFailedBatchTx.settled).rejects.toThrow(/Unauthorized/i);
    await app.settle();
    expect(alice.pending.any()).toBe(false);
    expect(alice.pending.table(issues)).toBe(false);
    expect(alice.pending.table(comments)).toBe(false);
  });

  it("keeps offline composed command phase='queued' (not 'persisted'), then surfaces versionColumn conflict(field) and preserves server value on reconnect", async () => {
    const issues = table<IssueRow>("issues", {
      key: "id",
      versionColumn: "version",
      defaults: { done: false, version: 1 },
    });
    const db = createDb({ issues });
    const allIssues = defineView("allIssues", { issues }, (q, t) => q.from({ issues: t.issues }));

    const commands = defineCommands(db, ({ a, command: defCmd }) => ({
      rename: defCmd({
        name: "issues.rename",
        input: Schema.Struct({ id: Schema.String, title: Schema.String }),
        run: ({ id, title }) => a.issues.patch({ id, changes: { title } }),
      }),
    }));

    const app = createMultiClientTestApp({
      db,
      views: [allIssues],
      commands,
      initialData: {
        issues: [{ id: "i-1", projectId: "p-1", title: "Original", done: false, version: 1 }],
      },
    });
    cleanups.push(() => app.dispose());

    const alice = app.client("alice");
    const bob = app.client("bob");
    const mAlice = alice.client.mount(allIssues);
    const mBob = bob.client.mount(allIssues);
    cleanups.push(() => mAlice.dispose());
    cleanups.push(() => mBob.dispose());
    await app.settle();

    // Alice disconnects offline and invokes a bound .with({ id: "i-1" }) composed command
    alice.network.disconnect();
    const renameIssue1 = alice.commands.rename.with({ id: "i-1" });
    const aliceReceipt = renameIssue1({ title: "Alice Offline Edit" });

    let persistedResolvedWhileOffline = false;
    void aliceReceipt.persisted.then(
      () => {
        persistedResolvedWhileOffline = true;
      },
      () => {},
    );
    await wait(30);

    // Phase MUST be "queued" (NOT "persisted"!), and persisted MUST NOT resolve while offline!
    expect(aliceReceipt.phase()).toBe("queued");
    expect(persistedResolvedWhileOffline).toBe(false);
    expect(alice.pending.field(issues, "i-1", "title")).toBe(true);
    expect(alice.network.queuedCount()).toBe(1);

    // While Alice is offline, Bob commits a competing edit on the server (version 1 -> 2)
    const bobReceipt = bob.commands.rename({ id: "i-1", title: "Bob Authoritative Title" });
    await bobReceipt.settled;
    await app.settle();
    expect(mBob.value("i-1")?.title).toBe("Bob Authoritative Title");
    expect(mBob.value("i-1")?.version).toBe(2);

    // Alice reconnects -> queued mutation replays with stale baseVersion: 1 -> IvmConflictError!
    alice.network.reconnect();
    await expect(aliceReceipt.settled).rejects.toSatisfy((err: unknown) => isIvmConflictError(err));
    await app.settle();

    expect(aliceReceipt.phase()).toBe("conflicted");
    expect(isIvmConflictError(aliceReceipt.conflict())).toBe(true);
    const rowStatus = alice.row(issues, "i-1");
    expect(isIvmConflictError(rowStatus.conflict("title"))).toBe(true);
    expect(rowStatus.pending("title")).toBe(false);
    expect(alice.pending.any()).toBe(false);
    // Committed server value preserved on Alice's conflicted entry (previousSuccess) & Bob's view!
    const conflictedEntry = mAlice.rows.get("i-1");
    expect(conflictedEntry && AsyncResult.isFailure(conflictedEntry)).toBe(true);
    if (conflictedEntry && AsyncResult.isFailure(conflictedEntry)) {
      expect(Option.isSome(conflictedEntry.previousSuccess)).toBe(true);
      if (Option.isSome(conflictedEntry.previousSuccess)) {
        expect(conflictedEntry.previousSuccess.value.value.title).toBe("Bob Authoritative Title");
        expect(conflictedEntry.previousSuccess.value.value.version).toBe(2);
      }
    }
    expect(mBob.value("i-1")?.title).toBe("Bob Authoritative Title");
    expect(mBob.value("i-1")?.version).toBe(2);
  });

  it("client.resetSession({ clearLocal: true }) preserves 'device' persistent singletons, resets 'session' singletons, evicts parked cuts, and clears stale diagnostics", async () => {
    const db = defineDb({
      issues: serverDecl<IssueRow>({ key: "id", defaults: { done: false, version: 1 } }),
      theme: persistent({ mode: "light" as "light" | "dark" }, { key: "app:theme", scope: "device" }),
      draftFilter: persistent({ query: "" }, { key: "app:draft-filter", scope: "session" }),
    });

    const allIssues = defineView("allIssues", { issues: db.issues }, (q, t) =>
      q.from({ issues: t.issues }),
    );
    const storage = createMemoryStorage();

    const mem = createInMemoryTransport();
    const server = createServer({
      transport: mem.server,
      tables: db,
      views: [allIssues],
      initialData: {
        issues: [{ id: "i-1", projectId: "p-1", title: "Secret A", done: false, version: 1 }],
      },
    });
    cleanups.push(() => server.close());

    const client = db.createClient({
      transport: mem.client,
      views: [allIssues],
      persist: storage,
    });
    cleanups.push(() => client.dispose());

    const tracker = createSubmissionTracker(client);
    const commands = bindCommands(
      client,
      defineCommands(db, ({ command: defCmd }) => ({
        failingCmd: defCmd({
          name: "issues.failing",
          affects: ({ target }) => [target.field(db.issues, "i-1", "title")],
          run: () => Promise.reject(new Error("Stale diagnostic error")),
        }),
      })),
      tracker,
    );

    // 1. Write to both "device" and "session" persistent singletons
    client.db.theme.set({ mode: "dark" });
    client.db.draftFilter.set({ query: "user-a-secret-search" });
    await mem.idle();
    expect(client.db.theme().mode).toBe("dark");
    expect(client.db.draftFilter().query).toBe("user-a-secret-search");
    expect(storage.map.has("app:theme")).toBe(true);
    expect(storage.map.has("app:draft-filter")).toBe(true);

    // 2. Mount and park a cut in BFCache
    const parkedView = client.mount(allIssues);
    await mem.idle();
    client.park(parkedView, { ttlMs: 30_000 });
    expect(client.inspect().preloadCount).toBe(1);
    expect(server.stats().activeCuts).toBe(1);

    // 3. Create both a stale rejected diagnostic AND an active in-flight submission
    const failedReceipt = commands.failingCmd({});
    await expect(failedReceipt.settled).rejects.toThrow("Stale diagnostic error");
    expect(tracker.submissions.forField(db.issues, "i-1", "title")?.error()).toBeDefined();

    let resolveHanging!: () => void;
    const hangingReceipt = tracker.track(
      { action: "slow.op", targets: [{ kind: "table", table: "issues" }] },
      () => new Promise<void>((r) => { resolveHanging = r; }),
    );
    expect(tracker.pending.any()).toBe(true);
    expect(tracker.pending.table(db.issues)).toBe(true);

    // 4. Execute resetSession({ clearLocal: true })!
    client.resetSession({ clearLocal: true });
    await mem.idle();

    // "device" singleton SURVIVES in memory AND storage!
    expect(client.db.theme().mode).toBe("dark");
    expect(storage.map.has("app:theme")).toBe(true);

    // "session" singleton RESETS to initial defaults and storage cleared!
    expect(client.db.draftFilter().query).toBe("");
    expect(storage.map.has("app:draft-filter")).toBe(false);

    // Parked BFCache cut evicted on both client & server!
    expect(client.inspect().preloadCount).toBe(0);
    expect(server.stats().activeCuts).toBe(0);

    // Stale diagnostics & active pending flags cleared cleanly!
    expect(tracker.pending.any()).toBe(false);
    expect(tracker.pending.table(db.issues)).toBe(false);
    expect(tracker.submissions.forField(db.issues, "i-1", "title")).toBeUndefined();
    expect(tracker.submissions.all()).toEqual([]);

    // Even if the hanging promise from prior session resolves late, it cannot pollute new session!
    resolveHanging();
    await hangingReceipt.settled;
    expect(tracker.pending.any()).toBe(false);
    expect(tracker.submissions.all()).toEqual([]);
  });
});

// ===========================================================================
// 5. Route contracts (route(path) + routeFragment) edge cases
// ===========================================================================

describe("5. Route contracts (route(path) + routeFragment) edge cases", () => {
  interface ProjectRow {
    id: string;
    name: string;
    tenantId: string;
  }

  it("rapid navigation A -> B -> C cancels slow fragment A so it never resolves into C", async () => {
    const abortedFor: string[] = [];
    const committed: string[] = [];

    const makeDeferred = <T,>() => {
      let resolve!: (v: T) => void;
      const promise = new Promise<T>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };

    const gateA = makeDeferred<string>();
    const gateB = makeDeferred<string>();
    const gateC = makeDeferred<string>();
    const gates: Record<string, ReturnType<typeof makeDeferred<string>>> = {
      A: gateA,
      B: gateB,
      C: gateC,
    };

    const projectFrag = routeFragment({
      id: "projectMeta",
      resolve: async ({ params, signal }) => {
        const key = params.projectId!;
        signal.addEventListener("abort", () => abortedFor.push(key), { once: true });
        const label = await gates[key]!.promise;
        return { label };
      },
    });

    const projectRoute = route("/projects/:projectId").use(projectFrag);
    const runner = createRouteStageRunner();

    // Start rapid navigation A -> B -> C (yield one microtask so each async resolver starts in flight)
    const runA = runner.run((signal) =>
      projectRoute.resolveContract({ params: { projectId: "A" }, signal }),
    );
    await Promise.resolve();
    const runB = runner.run((signal) =>
      projectRoute.resolveContract({ params: { projectId: "B" }, signal }),
    );
    await Promise.resolve();
    const runC = runner.run((signal) =>
      projectRoute.resolveContract({ params: { projectId: "C" }, signal }),
    );
    await Promise.resolve();

    // A and B are immediately aborted when superseded!
    expect(abortedFor).toEqual(["A", "B"]);

    // Resolve C first, then slow B and slow A finish AFTER C!
    gateC.resolve("Project C");
    const resC = await runC;
    expect(resC.superseded).toBe(false);
    if (!resC.superseded) {
      committed.push(String(resC.value.resolved.label));
    }

    gateB.resolve("Project B (stale)");
    gateA.resolve("Project A (very slow stale)");
    const [resA, resB] = await Promise.all([runA, runB]);

    expect(resA.superseded).toBe(true);
    expect(resB.superseded).toBe(true);
    expect(committed).toEqual(["Project C"]);
  });

  it(".required() SSR resolution distinguishes missing row (404) vs IvmAuthError (403) vs present row (200) before headers, and dehydrates relCount derived views", async () => {
    interface IssueRow {
      id: string;
      projectId: string;
      title: string;
    }
    interface CommentRow {
      id: string;
      issueId: string;
      body: string;
    }

    const projects = table<ProjectRow>("projects", {
      key: "id",
      scope: ({ session }) => {
        const s = session as { user?: string; tenantId?: string } | undefined;
        if (!s || !s.user) {
          throw new IvmAuthError({
            message: "Authentication required to read projects",
            table: "projects",
          });
        }
        return (row) => {
          if (row.tenantId !== s.tenantId) {
            throw new IvmAuthError({
              message: `Forbidden access to project ${row.id}`,
              table: "projects",
              key: row.id,
            });
          }
          return true;
        };
      },
    });
    const issues = table<IssueRow>("issues", { key: "id" });
    const comments = table<CommentRow>("comments", { key: "id" });

    const db = attachRelations(createDb({ projects, issues, comments }), ({ one, many }) => ({
      issues: {
        project: one("projects", { local: "projectId", foreign: "id" }),
        comments: many("comments", { local: "id", foreign: "issueId" }),
      },
    }));

    const projectById = view("projectById", {
      from: { projects },
      params: { projectId: param.string("") },
      query: (q, t, p) =>
        q
          .from({ projects: t.projects })
          .where(({ projects: row }) => eq(row.id, p.projectId))
          .select(({ projects: row }) => ({
            id: row.id,
            name: row.name,
            tenantId: row.tenantId,
          })),
    });

    const IssueCard = db.projection("issues", {
      id: true,
      title: true,
      commentCount: relCount("comments"),
    });
    const cardCompiled = db.q.issues.byProject("p-ok").as(IssueCard).compile();

    const server = createServer({
      tables: db,
      views: [projectById, ...cardCompiled.views],
      initialData: {
        projects: [
          { id: "p-ok", name: "Acme Core", tenantId: "tenant-1" },
          { id: "p-other", name: "Rival Corp", tenantId: "tenant-2" },
        ],
        issues: [{ id: "i-1", projectId: "p-ok", title: "Hello SSR" }],
        comments: [{ id: "c-1", issueId: "i-1", body: "SSR comment" }],
      },
    });
    cleanups.push(() => server.close());

    const projectRoute = route("/projects/:projectId").views(({ params }) => ({
      project: routeView(projectById, { projectId: params.projectId }).required(),
      cards: routeView(cardCompiled.view, { p_projectId: params.projectId }),
    }));

    // 1. Missing row -> 404 (notFound)
    const notFoundRes = await projectRoute.resolve(server, "/projects/p-does-not-exist", {
      session: { user: "alice", tenantId: "tenant-1" },
    });
    expect(notFoundRes.kind).toBe("notFound");
    expect(notFoundRes.status).toBe(404);

    // 2. Unauthenticated or cross-tenant IvmAuthError -> 403 (denied)
    const unauthRes = await projectRoute.resolve(server, "/projects/p-ok", {
      session: undefined,
    });
    expect(unauthRes.kind).toBe("denied");
    expect(unauthRes.status).toBe(403);
    if (unauthRes.kind === "denied") {
      expect(unauthRes.error).toBeInstanceOf(IvmAuthError);
    }

    const forbiddenRes = await projectRoute.resolve(server, "/projects/p-other", {
      session: { user: "alice", tenantId: "tenant-1" },
    });
    expect(forbiddenRes.kind).toBe("denied");
    expect(forbiddenRes.status).toBe(403);

    // 3. Present authorized row -> 200 (ok) AND snapshot includes both root & relCount aggregate tables!
    const okRes = await projectRoute.resolve(server, "/projects/p-ok", {
      session: { user: "alice", tenantId: "tenant-1" },
    });
    expect(okRes.kind).toBe("ok");
    expect(okRes.status).toBe(200);
    if (okRes.kind === "ok") {
      expect(okRes.outcomes.project?.status).toBe("ready");
      expect(okRes.snapshot.tables.projects).toHaveLength(1);
      expect(okRes.snapshot.tables.issues).toHaveLength(1);
      const aggKeys = Object.keys(okRes.snapshot.tables).filter((k) => k.startsWith("__agg:"));
      expect(aggKeys.length).toBe(1);
      expect(okRes.snapshot.tables[aggKeys[0]!]!).toEqual([
        expect.objectContaining({ key: "i-1", total: 1 }),
      ]);
    }

    // 4. Live route.mount(client, "/projects/p-ok") forwards params into DerivedViewDef (relCount) cleanly!
    const mem = createInMemoryTransport();
    const openServer = createServer({
      transport: mem.server,
      tables: db,
      views: [projectById, ...cardCompiled.views],
      session: { user: "alice", tenantId: "tenant-1" },
      initialData: {
        projects: [
          { id: "p-ok", name: "Acme Core", tenantId: "tenant-1" },
          { id: "p-empty", name: "Empty Project", tenantId: "tenant-1" },
        ],
        issues: [{ id: "i-1", projectId: "p-ok", title: "Hello SSR" }],
        comments: [{ id: "c-1", issueId: "i-1", body: "SSR comment" }],
      },
    });
    cleanups.push(() => openServer.close());
    const liveClient = db.createClient({
      transport: mem.client,
      views: [projectById, ...cardCompiled.views],
      persist: false,
    });
    cleanups.push(() => liveClient.dispose());

    const mountedOk = await projectRoute.mount(liveClient, "/projects/p-ok");
    const mountedEmpty = await projectRoute.mount(liveClient, "/projects/p-empty");
    cleanups.push(() => mountedOk.dispose());
    cleanups.push(() => mountedEmpty.dispose());
    await mem.idle();

    expect(mountedOk.ctx.views.cards.values()).toEqual([
      { id: "i-1", title: "Hello SSR", commentCount: 1 },
    ]);
    expect(mountedEmpty.ctx.views.cards.values()).toEqual([]);
  });
});

// ===========================================================================
// 6. Drizzle createForm, createFilters, and createCursorWindow edge cases
// ===========================================================================

describe("6. Drizzle createForm, createFilters & createCursorWindow edge cases", () => {
  const SCOPES = ["all", "open", "closed"] as const;
  type Scope = (typeof SCOPES)[number];

  interface TaskRow {
    id: string;
    projectId: string;
    title: string;
    points: number;
    done: boolean;
    archived: boolean;
    note: string;
    assignee: string | null;
    scope: Scope;
  }

  function buildTaskModel() {
    const tasksTable = makeDrizzleTable<TaskRow>("tasks", {
      id: makeCol<string, true>({
        name: "id",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        primary: true,
        notNull: true,
      }),
      projectId: makeCol<string>({
        name: "project_id",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        notNull: true,
      }),
      title: makeCol<string>({
        name: "title",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        notNull: true,
      }),
      points: makeCol<number>({
        name: "points",
        sqlType: "integer",
        dataType: "number",
        columnType: "SQLiteInteger",
        notNull: true,
        default: 0,
      }),
      done: makeCol<boolean>({
        name: "done",
        sqlType: "integer",
        dataType: "boolean",
        columnType: "SQLiteBoolean",
        notNull: true,
        default: false,
      }),
      archived: makeCol<boolean>({
        name: "archived",
        sqlType: "integer",
        dataType: "boolean",
        columnType: "SQLiteBoolean",
        notNull: true,
        default: false,
      }),
      note: makeCol<string>({
        name: "note",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        notNull: true,
        default: "",
      }),
      assignee: makeCol<string | null>({
        name: "assignee",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        notNull: false,
      }),
      scope: makeCol<Scope>({
        name: "scope",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        notNull: true,
        default: "open",
        enumValues: SCOPES,
      }),
    });

    return fromDrizzle({ tasks: tasksTable }).configure({
      entities: {
        tasks: {
          fields: {
            title: { trim: true, minLength: 1 },
            points: { min: 0, max: 100 },
          },
          publish: {
            read: ["id", "projectId", "title", "points", "done", "archived", "note", "assignee", "scope"],
            create: ["title", "points", "done", "note", "assignee", "scope"],
            patch: ["title", "points", "done", "archived", "note", "assignee", "scope"],
            filter: ["scope", "done", "title"],
            sort: ["points", "title"],
          },
        },
      },
    });
  }

  it("preserves exact falsy values (0, false, '') vs null vs undefined, and never clears unrendered boolean columns on edit", () => {
    const model = buildTaskModel();

    const createDef = model.form("tasks", {
      name: "createTask",
      mode: "create",
      fields: {
        title: true,
        points: true,
        done: true,
        note: true,
        assignee: true,
      },
    });

    const createRes = createDef.validate({
      title: "Zero-point task",
      points: 0,
      done: false,
      note: "",
      assignee: null,
    });
    expect(createRes.ok).toBe(true);
    if (createRes.ok) {
      expect(createRes.value).toEqual({
        title: "Zero-point task",
        points: 0,
        done: false,
        note: "",
        assignee: null,
      });
      expect(Object.is(createRes.value.points, 0)).toBe(true);
      expect(createRes.value.done).toBe(false);
      expect(createRes.value.note).toBe("");
      expect(createRes.value.assignee).toBeNull();
    }

    // Native string "0", "false", "" -> exact falsy types + nullable empty -> null
    const nativeCreateRes = createDef.validate(
      {
        title: "Native falsy",
        points: "0",
        done: "false",
        note: "",
        assignee: "",
      },
      { nativeForm: true },
    );
    expect(nativeCreateRes.ok).toBe(true);
    if (nativeCreateRes.ok) {
      expect(nativeCreateRes.value.points).toBe(0);
      expect(nativeCreateRes.value.done).toBe(false);
      expect(nativeCreateRes.value.note).toBe("");
      expect(nativeCreateRes.value.assignee).toBeNull();
    }

    // Edit-mode form renders ONLY `title`, `points`, `done`, `note`, `assignee` — NOT `archived`!
    const editDef = model.form("tasks", {
      name: "editTask",
      mode: "edit",
      fields: {
        title: true,
        points: true,
        done: true,
        note: true,
        assignee: true,
      },
    });

    // (a) JS edit with `undefined` omitted, `0`/`false`/`""`/`null` preserved, and `archived` absent!
    const jsEdit = editDef.validate({
      title: undefined,
      points: 0,
      done: false,
      note: "",
      assignee: null,
    });
    expect(jsEdit.ok).toBe(true);
    if (jsEdit.ok) {
      expect("title" in jsEdit.value).toBe(false);
      expect("archived" in jsEdit.value).toBe(false);
      expect(jsEdit.value).toEqual({
        points: 0,
        done: false,
        note: "",
        assignee: null,
      });
    }

    // (b) Native edit POST with rendered checkbox `done` unchecked (absent from POST),
    //     while unrendered boolean column `archived` MUST NOT be cleared!
    const nativeEdit = editDef.validate(
      {
        title: "Keep archived true",
      },
      { nativeForm: true },
    );
    expect(nativeEdit.ok).toBe(true);
    if (nativeEdit.ok) {
      expect(nativeEdit.value.title).toBe("Keep archived true");
      expect(nativeEdit.value.done).toBe(false); // rendered unchecked checkbox -> false
      expect("archived" in nativeEdit.value).toBe(false); // unrendered boolean MUST NOT appear!
    }
  });

  it("isolates two concurrent createForm instances across slow async submission and context/draft switching", async () => {
    const model = buildTaskModel();
    const formDef = model.form("tasks", {
      name: "quickTask",
      mode: "create",
      fields: { title: true, points: true },
      context: ["projectId"],
      reset: { title: "" },
    });

    let ctxA = "p-1";
    let ctxB = "p-2";
    let releaseA!: () => void;
    const submissions: Array<{ form: string; input: unknown; context: unknown }> = [];

    const formA = createForm(formDef, {
      context: { projectId: () => ctxA },
      submit: async ({ input, context }) => {
        await new Promise<void>((r) => {
          releaseA = r;
        });
        submissions.push({ form: "A", input, context });
        return "A-ok";
      },
    });
    const formB = createForm(formDef, {
      context: { projectId: () => ctxB },
      submit: async ({ input, context }) => {
        submissions.push({ form: "B", input, context });
        return "B-ok";
      },
    });
    cleanups.push(() => formA.dispose());
    cleanups.push(() => formB.dispose());

    expect(formA.id).not.toBe(formB.id);
    expect(formA.fields.title.id).not.toBe(formB.fields.title.id);

    formA.fields.title.set("Task for P1");
    formA.fields.points.set(5);
    formB.fields.title.set("Draft for P2");
    formB.fields.points.set(13);

    // Start slow submission on Form A
    const subAPromise = formA.submit();
    expect(formA.pending()).toBe(true);
    expect(formB.pending()).toBe(false);

    // While Form A is in flight, mutate Form B's context AND draft AND submit Form B!
    ctxB = "p-3";
    formB.fields.title.set("Task for P3");
    const resB = await formB.submit();
    expect(resB.ok).toBe(true);
    // Form B reset its title to "" while keeping points=13 (partial reset), unaffected by A!
    expect(formB.fields.title.value()).toBe("");
    expect(formB.fields.points.value()).toBe(13);

    // Now switch Form A's context mid-flight and start typing a new draft in Form A!
    ctxA = "p-4";
    formA.fields.title.set("New draft for P4");

    // Complete Form A's slow submission
    releaseA();
    const resA = await subAPromise;
    expect(resA.ok).toBe(true);

    // Form A's slow completion captured original context p-1 & input, AND MUST NOT clobber its newer P4 draft!
    expect(submissions).toEqual([
      { form: "B", input: { title: "Task for P3", points: 13 }, context: { projectId: "p-3" } },
      { form: "A", input: { title: "Task for P1", points: 5 }, context: { projectId: "p-1" } },
    ]);
    expect(formA.fields.title.value()).toBe("New draft for P4");
    expect(formB.fields.title.value()).toBe("");
  });

  it("round-trips a filter whose enum literally contains 'all' using collision-free sentinel without clobbering the real 'all' member", () => {
    const model = buildTaskModel();
    const filterDef = model.filters("tasks", {
      scope: { all: true },
    });

    // Collision-free sentinel MUST NOT be "all" because "all" is a real enum member!
    expect(filterDef.fields.scope!.allValue).toBe("__all__");
    expect(filterDef.defaults.scope).toBe("__all__");

    const urlAdapter = createMemoryUrlAdapter("/tasks");
    const filters = createFilters(filterDef, { syncUrl: true, urlAdapter });
    cleanups.push(() => filters.dispose());

    const rows: Pick<TaskRow, "id" | "scope">[] = [
      { id: "t-1", scope: "all" },
      { id: "t-2", scope: "open" },
      { id: "t-3", scope: "closed" },
    ];

    // Default ("__all__") matches all 3 rows and omits query param from URL
    expect(filters.scope.value()).toBe("__all__");
    expect(filters.filterRows(rows as TaskRow[]).map((r) => r.id)).toEqual(["t-1", "t-2", "t-3"]);
    expect(urlAdapter.getUrl()).toBe("/tasks");

    // Selecting the literal enum member "all" writes ?scope=all and matches ONLY scope === "all"!
    filters.scope.set("all");
    expect(urlAdapter.getUrl()).toBe("/tasks?scope=all");
    expect(filters.filterRows(rows as TaskRow[]).map((r) => r.id)).toEqual(["t-1"]);

    // Round-trip via parseUrl preserves real "all" vs default "__all__"
    expect(filterDef.parseUrl("/tasks?scope=all").scope).toBe("all");
    expect(filterDef.parseUrl("/tasks").scope).toBe("__all__");

    // Reset returns to "__all__" and strips ?scope
    filters.reset();
    expect(filters.scope.value()).toBe("__all__");
    expect(urlAdapter.getUrl()).toBe("/tasks");
  });

  it("handles bidirectional createCursorWindow edge cases: empty, single-page, identical createdAt + null tie-breakers, and boundary anchor deletion", async () => {
    interface EventRow {
      id: string;
      createdAt: number | null;
    }

    const clausesNullsFirst: readonly CursorOrderClause[] = [
      { column: "createdAt", direction: "desc", nulls: "first" },
      { column: "id", direction: "asc", nulls: "first" },
    ];
    const clausesNullsLast: readonly CursorOrderClause[] = [
      { column: "createdAt", direction: "desc", nulls: "last" },
      { column: "id", direction: "asc", nulls: "last" },
    ];

    // 1. Empty collection
    const emptyWin = createCursorWindow<EventRow>({
      paginate: { size: 3, cursor: ["createdAt", "id"], nulls: "first" },
      orderBy: clausesNullsFirst,
      fetchPage: (req) => sliceRowsByCursor<EventRow>([], clausesNullsFirst, req),
    });
    cleanups.push(() => emptyWin.dispose());
    await emptyWin.ready();
    expect(emptyWin.values()).toEqual([]);
    expect(emptyWin.hasNext()).toBe(false);
    expect(emptyWin.hasPrevious()).toBe(false);
    expect(emptyWin.isPartial()).toBe(false);
    expect(emptyWin.startCursor()).toBeUndefined();
    expect(emptyWin.endCursor()).toBeUndefined();
    expect(await emptyWin.loadNext()).toBe(false);
    expect(await emptyWin.loadPrevious()).toBe(false);

    // 2. Single-page collection
    const singleRows: EventRow[] = [
      { id: "e-1", createdAt: 100 },
      { id: "e-2", createdAt: 100 },
    ];
    const singleWin = createCursorWindow<EventRow>({
      paginate: { size: 5, cursor: ["createdAt", "id"], nulls: "first" },
      orderBy: clausesNullsFirst,
      fetchPage: (req) => sliceRowsByCursor(singleRows, clausesNullsFirst, req),
    });
    cleanups.push(() => singleWin.dispose());
    await singleWin.ready();
    expect(singleWin.values().map((r) => r.id)).toEqual(["e-1", "e-2"]);
    expect(singleWin.hasNext()).toBe(false);
    expect(singleWin.hasPrevious()).toBe(false);
    expect(singleWin.isPartial()).toBe(false);

    // 3. Tie-breaking on identical createdAt + null values (nulls: "first" vs "last")
    let backing: EventRow[] = [
      { id: "n-b", createdAt: null },
      { id: "n-a", createdAt: null },
      { id: "t-c", createdAt: 500 },
      { id: "t-a", createdAt: 500 },
      { id: "t-b", createdAt: 500 },
      { id: "old-1", createdAt: 100 },
    ];

    const nfWin = createCursorWindow<EventRow>({
      paginate: { size: 2, cursor: ["createdAt", "id"], nulls: "first", retainPages: 2 },
      orderBy: clausesNullsFirst,
      fetchPage: (req) => sliceRowsByCursor(backing, clausesNullsFirst, req),
    });
    cleanups.push(() => nfWin.dispose());
    await nfWin.ready();
    // nulls first: [n-a, n-b]
    expect(nfWin.values().map((r) => r.id)).toEqual(["n-a", "n-b"]);
    expect(nfWin.hasNext()).toBe(true);
    expect(nfWin.hasPrevious()).toBe(false);

    const nlWin = createCursorWindow<EventRow>({
      paginate: { size: 2, cursor: ["createdAt", "id"], nulls: "last" },
      orderBy: clausesNullsLast,
      fetchPage: (req) => sliceRowsByCursor(backing, clausesNullsLast, req),
    });
    cleanups.push(() => nlWin.dispose());
    await nlWin.ready();
    // nulls last + createdAt desc + id asc: [t-a, t-b]
    expect(nlWin.values().map((r) => r.id)).toEqual(["t-a", "t-b"]);

    // 4. Boundary delete of the cursor anchor row (and deleting an ENTIRE retained page!)
    //    Page 1 of nfWin is [n-a, n-b]. Delete tail anchor n-b from backing & live window!
    backing = backing.filter((r) => r.id !== "n-b");
    nfWin.applyChanges([{ type: "delete", key: "n-b" }]);
    expect(nfWin.values().map((r) => r.id)).toEqual(["n-a"]);

    // Also delete n-a so retained page becomes completely empty — anchor tuple MUST survive!
    backing = backing.filter((r) => r.id !== "n-a");
    nfWin.applyChanges([{ type: "delete", key: "n-a" }]);
    expect(nfWin.values()).toEqual([]);
    expect(nfWin.endCursor()).toBeDefined();

    // loadNext() advances smoothly into the 500-tie group [t-a, t-b] with zero skips or duplicates!
    expect(await nfWin.loadNext()).toBe(true);
    expect(nfWin.values().map((r) => r.id)).toEqual(["t-a", "t-b"]);
    expect(nfWin.hasNext()).toBe(true);

    // Load next page -> [t-c, old-1]; with retainPages: 2, page 0 (empty) was evicted so hasPrevious may flip
    expect(await nfWin.loadNext()).toBe(true);
    expect(nfWin.values().map((r) => r.id)).toEqual(["t-a", "t-b", "t-c", "old-1"]);
    expect(nfWin.hasNext()).toBe(false);

    // 5. Boundary delete of the LEADING (head) anchor row when hasPrevious === true -> loadPrevious() still works!
    let headBacking: EventRow[] = [
      { id: "r-1", createdAt: 400 },
      { id: "r-2", createdAt: 300 },
      { id: "r-3", createdAt: 200 },
      { id: "r-4", createdAt: 100 },
    ];
    const headWin = createCursorWindow<EventRow>({
      paginate: { size: 2, cursor: ["createdAt", "id"], nulls: "first", retainPages: 1 },
      orderBy: clausesNullsFirst,
      fetchPage: (req) => sliceRowsByCursor(headBacking, clausesNullsFirst, req),
    });
    cleanups.push(() => headWin.dispose());
    await headWin.ready();
    expect(headWin.values().map((r) => r.id)).toEqual(["r-1", "r-2"]);

    // Advance to page 2 -> retainPages: 1 evicts page 1, so hasPrevious === true and head anchor is r-3
    expect(await headWin.loadNext()).toBe(true);
    expect(headWin.values().map((r) => r.id)).toEqual(["r-3", "r-4"]);
    expect(headWin.hasPrevious()).toBe(true);

    // Delete head anchor r-3 -> loadPrevious() must still fetch [r-1, r-2] without skips/duplicates!
    headBacking = headBacking.filter((r) => r.id !== "r-3");
    headWin.applyChanges([{ type: "delete", key: "r-3" }]);
    expect(headWin.values().map((r) => r.id)).toEqual(["r-4"]);

    expect(await headWin.loadPrevious()).toBe(true);
    expect(headWin.values().map((r) => r.id)).toEqual(["r-1", "r-2"]);
    expect(headWin.hasPrevious()).toBe(false);
  });
});
