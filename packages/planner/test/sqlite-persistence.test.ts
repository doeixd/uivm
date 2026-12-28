import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { AsyncResult } from "@doeixd/uivm-core";
import {
  createClient,
  createInMemoryTransport,
  createServer,
  createSqlitePersistence,
  defineView,
  table,
  type SqliteTableBinding,
} from "../src/index.js";

/**
 * Helper matching the exact runtime structural shape of `drizzle-orm/sqlite-core`
 * `sqliteTable(...)` columns (zero runtime dependency on `drizzle-orm`).
 */
function makeDrizzleColumn(opts: {
  name: string;
  sqlType: "text" | "integer" | "real" | "blob";
  dataType: "string" | "number" | "boolean" | "json" | "buffer";
  columnType: string;
  primary?: boolean;
  notNull?: boolean;
}) {
  return {
    name: opts.name,
    primary: opts.primary ?? false,
    notNull: opts.notNull ?? false,
    dataType: opts.dataType,
    columnType: opts.columnType,
    getSQLType: () => opts.sqlType,
  };
}

function makeDrizzleTable(tableName: string, columns: Record<string, ReturnType<typeof makeDrizzleColumn>>) {
  return {
    [Symbol.for("drizzle:Name")]: tableName,
    [Symbol.for("drizzle:IsDrizzleTable")]: true,
    [Symbol.for("drizzle:Columns")]: columns,
    _: { name: tableName },
    $inferSelect: {},
    ...columns,
  };
}

const projectsDrizzleTable = makeDrizzleTable("projects", {
  id: makeDrizzleColumn({
    name: "id",
    sqlType: "text",
    dataType: "string",
    columnType: "SQLiteText",
    primary: true,
    notNull: true,
  }),
  slug: makeDrizzleColumn({
    name: "slug",
    sqlType: "text",
    dataType: "string",
    columnType: "SQLiteText",
    notNull: true,
  }),
  name: makeDrizzleColumn({
    name: "name",
    sqlType: "text",
    dataType: "string",
    columnType: "SQLiteText",
    notNull: true,
  }),
  createdAt: makeDrizzleColumn({
    name: "created_at",
    sqlType: "text",
    dataType: "string",
    columnType: "SQLiteText",
    notNull: true,
  }),
});

const issuesDrizzleTable = makeDrizzleTable("issues", {
  id: makeDrizzleColumn({
    name: "id",
    sqlType: "text",
    dataType: "string",
    columnType: "SQLiteText",
    primary: true,
    notNull: true,
  }),
  projectId: makeDrizzleColumn({
    name: "project_id",
    sqlType: "text",
    dataType: "string",
    columnType: "SQLiteText",
    notNull: true,
  }),
  title: makeDrizzleColumn({
    name: "title",
    sqlType: "text",
    dataType: "string",
    columnType: "SQLiteText",
    notNull: true,
  }),
  done: makeDrizzleColumn({
    name: "done",
    sqlType: "integer",
    dataType: "boolean",
    columnType: "SQLiteBoolean",
    notNull: true,
  }),
  priorityScore: makeDrizzleColumn({
    name: "priority_score",
    sqlType: "real",
    dataType: "number",
    columnType: "SQLiteReal",
    notNull: false,
  }),
  meta: makeDrizzleColumn({
    name: "meta",
    sqlType: "text",
    dataType: "json",
    columnType: "SQLiteTextJson",
    notNull: false,
  }),
  createdAt: makeDrizzleColumn({
    name: "created_at",
    sqlType: "text",
    dataType: "string",
    columnType: "SQLiteText",
    notNull: true,
  }),
});

describe("createSqlitePersistence (node:sqlite)", () => {
  const openDbs: DatabaseSync[] = [];
  const tempDirs: string[] = [];

  const openMemoryDb = (): DatabaseSync => {
    const db = new DatabaseSync(":memory:");
    openDbs.push(db);
    return db;
  };

  afterEach(() => {
    while (openDbs.length > 0) {
      try {
        openDbs.pop()!.close();
      } catch {
        /* ignore */
      }
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("supports autoMigrate, explicit ensureTables(), and wal pragmas", () => {
    // 1. autoMigrate: false -> tables not created until ensureTables()
    const memDb = openMemoryDb();
    const manual = createSqlitePersistence(memDb, {
      projects: projectsDrizzleTable,
      issues: issuesDrizzleTable,
    });
    const beforeTables = memDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all();
    expect(beforeTables).toEqual([]);

    manual.ensureTables();
    const afterTables = memDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((r) => r.name);
    expect(afterTables).toEqual(["issues", "projects"]);

    // Verify inferred column SQLite affinities & NOT NULL constraints via PRAGMA table_info
    const issueCols = memDb.prepare("PRAGMA table_info('issues')").all();
    const byName = new Map(issueCols.map((c) => [String(c.name), c]));
    expect(byName.get("id")).toMatchObject({ type: "TEXT", pk: 1, notnull: 1 });
    expect(byName.get("project_id")).toMatchObject({ type: "TEXT", notnull: 1 });
    expect(byName.get("done")).toMatchObject({ type: "INTEGER", notnull: 1 });
    expect(byName.get("priority_score")).toMatchObject({ type: "REAL", notnull: 0 });
    expect(byName.get("meta")).toMatchObject({ type: "TEXT", notnull: 0 });

    // 2. autoMigrate: true + wal: true on a file-backed DB sets WAL & foreign_keys = ON
    const dir = mkdtempSync(join(tmpdir(), "uivm-sqlite-wal-"));
    tempDirs.push(dir);
    const fileDb = new DatabaseSync(join(dir, "test.db"));
    openDbs.push(fileDb);

    createSqlitePersistence(
      fileDb,
      { projects: projectsDrizzleTable },
      { autoMigrate: true, wal: true },
    );

    const journalMode = fileDb.prepare("PRAGMA journal_mode").get() as Record<string, unknown>;
    const foreignKeys = fileDb.prepare("PRAGMA foreign_keys").get() as Record<string, unknown>;
    expect(String(journalMode.journal_mode).toLowerCase()).toBe("wal");
    expect(Number(foreignKeys.foreign_keys)).toBe(1);

    const tablesCreated = fileDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'projects'")
      .all();
    expect(tablesCreated).toHaveLength(1);
  });

  it("seedIfEmpty() is idempotent and does not duplicate or overwrite existing rows", () => {
    const db = openMemoryDb();
    const persistence = createSqlitePersistence(
      db,
      { projects: projectsDrizzleTable, issues: issuesDrizzleTable },
      { autoMigrate: true },
    );

    const seed = {
      projects: [
        { id: "p1", slug: "core", name: "Core", createdAt: "2026-01-01T00:00:00Z" },
        // Duplicate key in same seed array is ignored via INSERT OR IGNORE
        { id: "p1", slug: "dup", name: "Duplicate", createdAt: "2026-01-01T00:00:00Z" },
      ],
      issues: [
        {
          id: "i1",
          projectId: "p1",
          title: "First issue",
          done: false,
          priorityScore: 1.5,
          meta: { labels: ["bug"] },
          createdAt: "2026-01-02T00:00:00Z",
        },
      ],
    };

    expect(persistence.seedIfEmpty(seed)).toBe(true);
    expect(persistence.loadInitial().projects).toHaveLength(1);
    expect(persistence.loadInitial().projects?.[0]).toMatchObject({ id: "p1", name: "Core" });

    // Mutate existing row, then call seedIfEmpty again
    persistence.persist([
      {
        table: "projects",
        op: "update",
        key: "p1",
        row: { id: "p1", slug: "core", name: "Core Renamed", createdAt: "2026-01-01T00:00:00Z" },
      },
    ]);

    expect(persistence.seedIfEmpty(seed)).toBe(false);
    const loaded = persistence.loadInitial();
    expect(loaded.projects).toHaveLength(1);
    expect(loaded.projects?.[0]).toMatchObject({ id: "p1", name: "Core Renamed" });
    expect(loaded.issues).toHaveLength(1);
  });

  it("handles single insert, update, delete with camelCase <-> snake_case mapping", () => {
    const db = openMemoryDb();
    const persistence = createSqlitePersistence(
      db,
      { projects: projectsDrizzleTable },
      { autoMigrate: true },
    );

    persistence.persist([
      {
        table: "projects",
        op: "insert",
        key: "p-1",
        row: { id: "p-1", slug: "alpha", name: "Alpha", createdAt: "2026-03-01T00:00:00Z" },
      },
    ]);

    // Verify snake_case column in raw SQLite
    const rawRow = db.prepare('SELECT id, slug, name, created_at FROM "projects" WHERE id = ?').get("p-1");
    expect(rawRow).toMatchObject({
      id: "p-1",
      slug: "alpha",
      name: "Alpha",
      created_at: "2026-03-01T00:00:00Z",
    });

    // Update via ON CONFLICT("id") DO UPDATE
    persistence.persist([
      {
        table: "projects",
        op: "update",
        key: "p-1",
        row: { id: "p-1", slug: "alpha-v2", name: "Alpha v2", createdAt: "2026-03-02T00:00:00Z" },
      },
    ]);

    expect(persistence.loadInitial().projects).toEqual([
      { id: "p-1", slug: "alpha-v2", name: "Alpha v2", createdAt: "2026-03-02T00:00:00Z" },
    ]);

    // Delete
    persistence.persist([{ table: "projects", op: "delete", key: "p-1" }]);
    expect(persistence.loadInitial().projects).toEqual([]);
  });

  it("round-trips booleans, JSON values, custom toDbRow/fromDbRow, and strips prototype-pollution keys", () => {
    const db = openMemoryDb();
    const customTable = makeDrizzleTable("items", {
      id: makeDrizzleColumn({
        name: "id",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        primary: true,
        notNull: true,
      }),
      active: makeDrizzleColumn({
        name: "active",
        sqlType: "integer",
        dataType: "boolean",
        columnType: "SQLiteBoolean",
        notNull: true,
      }),
      payload: makeDrizzleColumn({
        name: "payload",
        sqlType: "text",
        dataType: "json",
        columnType: "SQLiteTextJson",
        notNull: false,
      }),
      tagsCsv: makeDrizzleColumn({
        name: "tags_csv",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        notNull: true,
      }),
    });

    interface ItemRow extends Record<string, unknown> {
      id: string;
      active: boolean;
      payload: unknown;
      tags: string[];
    }

    const binding: SqliteTableBinding<ItemRow> = {
      table: customTable,
      toDbRow: (row) => ({
        ...row,
        tagsCsv: Array.isArray(row.tags) ? row.tags.join(",") : "",
      }),
      fromDbRow: (dbRow) => {
        const csv = String(dbRow.tagsCsv ?? "");
        const result: Record<string, unknown> = {
          id: dbRow.id,
          active: dbRow.active,
          payload: dbRow.payload,
          tags: csv ? csv.split(",") : [],
        };
        // Simulate dirty property from external mapper; adapter must strip it
        Object.defineProperty(result, "__proto__", { value: { polluted: true }, enumerable: true });
        return result as ItemRow;
      },
    };

    const persistence = createSqlitePersistence(db, { items: binding }, { autoMigrate: true });

    const dirtyInput: Record<string, unknown> = {
      id: "item-1",
      active: true,
      payload: { nested: [1, "two", { ok: false }], count: 42 },
      tags: ["urgent", "backend"],
    };
    Object.defineProperty(dirtyInput, "__proto__", { value: { pwn: true }, enumerable: true });
    dirtyInput["constructor"] = "evil";

    persistence.persist([
      { table: "items", op: "insert", key: "item-1", row: dirtyInput },
      {
        table: "items",
        op: "insert",
        key: "item-2",
        row: { id: "item-2", active: false, payload: null, tags: [] },
      },
    ]);

    // Check raw SQLite storage format (1/0 for boolean, JSON text for payload)
    const raw1 = db.prepare('SELECT active, payload, tags_csv FROM "items" WHERE id = ?').get("item-1");
    expect(raw1?.active).toBe(1);
    expect(typeof raw1?.payload).toBe("string");
    expect(raw1?.tags_csv).toBe("urgent,backend");

    const loaded = persistence.loadInitial().items ?? [];
    expect(loaded).toEqual([
      {
        id: "item-1",
        active: true,
        payload: { nested: [1, "two", { ok: false }], count: 42 },
        tags: ["urgent", "backend"],
      },
      {
        id: "item-2",
        active: false,
        payload: null,
        tags: [],
      },
    ]);
    expect(Object.prototype.hasOwnProperty.call(loaded[0], "__proto__")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(loaded[0], "constructor")).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("supports explicit { tableName, columns } specs without Drizzle", () => {
    const db = openMemoryDb();
    const persistence = createSqlitePersistence(
      db,
      {
        notes: {
          tableName: "user_notes",
          columns: [
            { prop: "noteId", name: "note_id", sqlType: "TEXT", primary: true, notNull: true },
            { prop: "pinned", sqlType: "INTEGER", notNull: true, isBoolean: true },
            { prop: "extra", sqlType: "TEXT", isJson: true },
          ],
        },
      },
      { autoMigrate: true },
    );

    persistence.persist([
      {
        table: "notes",
        op: "insert",
        key: "n1",
        row: { noteId: "n1", pinned: true, extra: { color: "yellow" } },
      },
    ]);

    expect(persistence.loadInitial().notes).toEqual([
      { noteId: "n1", pinned: true, extra: { color: "yellow" } },
    ]);
  });

  it("rolls back atomic multi-op persist(ops) completely on SQLite constraint failure", () => {
    const db = openMemoryDb();
    const persistence = createSqlitePersistence(
      db,
      { projects: projectsDrizzleTable },
      { autoMigrate: true },
    );
    // Add a UNIQUE constraint on slug to trigger constraint violation on 2nd op
    db.exec('CREATE UNIQUE INDEX "idx_projects_slug" ON "projects" ("slug")');

    persistence.persist([
      {
        table: "projects",
        op: "insert",
        key: "p-existing",
        row: { id: "p-existing", slug: "taken-slug", name: "Existing", createdAt: "2026-01-01" },
      },
    ]);

    // Multi-op batch: 1st op is valid, 2nd op violates UNIQUE(slug) -> BOTH must roll back!
    expect(() =>
      persistence.persist([
        {
          table: "projects",
          op: "insert",
          key: "p-should-rollback",
          row: { id: "p-should-rollback", slug: "fresh-slug", name: "Should Rollback", createdAt: "2026-01-02" },
        },
        {
          table: "projects",
          op: "insert",
          key: "p-conflict",
          row: { id: "p-conflict", slug: "taken-slug", name: "Conflict", createdAt: "2026-01-03" },
        },
      ]),
    ).toThrow();

    // Verify p-should-rollback was NOT committed
    const remaining = persistence.loadInitial().projects ?? [];
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.id).toBe("p-existing");

    // Also test NOT NULL constraint rollback in a multi-op batch
    expect(() =>
      persistence.persist([
        {
          table: "projects",
          op: "insert",
          key: "p-rollback-2",
          row: { id: "p-rollback-2", slug: "fresh-2", name: "Rollback 2", createdAt: "2026-01-04" },
        },
        {
          table: "projects",
          op: "insert",
          key: "p-null-fail",
          row: { id: "p-null-fail", slug: null as unknown as string, name: "Bad", createdAt: "2026-01-05" },
        },
      ]),
    ).toThrow();

    expect((persistence.loadInitial().projects ?? []).map((p) => p.id)).toEqual(["p-existing"]);
  });

  it("loadSubset supports single '=', multi-value IN, compound AND, camelCase/snake_case, and LIMIT", () => {
    const db = openMemoryDb();
    const persistence = createSqlitePersistence(
      db,
      { issues: issuesDrizzleTable },
      { autoMigrate: true },
    );

    persistence.seedIfEmpty({
      issues: [
        { id: "i1", projectId: "p1", title: "A", done: true, priorityScore: 1, meta: null, createdAt: "2026-01-01" },
        { id: "i2", projectId: "p1", title: "B", done: false, priorityScore: 2, meta: null, createdAt: "2026-01-02" },
        { id: "i3", projectId: "p2", title: "C", done: false, priorityScore: 3, meta: null, createdAt: "2026-01-03" },
        { id: "i4", projectId: "p3", title: "D", done: true, priorityScore: 4, meta: null, createdAt: "2026-01-04" },
      ],
    });

    // Single value by JS prop name (camelCase -> project_id)
    const byJsProp = persistence.loadSubset!({ table: "issues", params: { projectId: ["p1"] } });
    expect((byJsProp as Record<string, unknown>[]).map((r) => r.id).sort()).toEqual(["i1", "i2"]);

    // Single value by SQL column name (snake_case)
    const bySqlCol = persistence.loadSubset!({ table: "issues", params: { project_id: ["p2"] } });
    expect((bySqlCol as Record<string, unknown>[]).map((r) => r.id)).toEqual(["i3"]);

    // Multi-value IN (including qualified param key `issues.projectId`)
    const byIn = persistence.loadSubset!({
      table: "issues",
      params: { "issues.projectId": ["p1", "p3"] },
    });
    expect((byIn as Record<string, unknown>[]).map((r) => r.id).sort()).toEqual(["i1", "i2", "i4"]);

    // Compound AND with boolean binding conversion (true -> 1)
    const compound = persistence.loadSubset!({
      table: "issues",
      params: { projectId: ["p1", "p3"], done: [true] },
    });
    expect((compound as Record<string, unknown>[]).map((r) => r.id).sort()).toEqual(["i1", "i4"]);

    // LIMIT ?
    const limited = persistence.loadSubset!({
      table: "issues",
      params: { projectId: ["p1", "p2", "p3"] },
      limit: 2,
    });
    expect(limited as Record<string, unknown>[]).toHaveLength(2);

    // Injection attempt in value & param key is safely parameterized / ignored
    const injectedVal = persistence.loadSubset!({
      table: "issues",
      params: { projectId: ["p1' OR '1'='1"] },
    });
    expect(injectedVal).toEqual([]);

    const injectedKey = persistence.loadSubset!({
      table: "issues",
      params: { "1=1; DROP TABLE issues; --": ["x"] },
    });
    expect(injectedKey as Record<string, unknown>[]).toHaveLength(4);
  });

  it("integrates end-to-end with createServer({ persistence, initialData }) and survives server restart", async () => {
    interface Issue {
      id: string;
      projectId: string;
      title: string;
      done: boolean;
      priorityScore: number | null;
      meta: Record<string, unknown> | null;
      createdAt: string;
    }

    const db = openMemoryDb();
    const persistence = createSqlitePersistence(
      db,
      { issues: issuesDrizzleTable },
      { autoMigrate: true, wal: true },
    );
    persistence.seedIfEmpty({
      issues: [
        {
          id: "i-seed",
          projectId: "p-core",
          title: "Seeded from SQLite",
          done: false,
          priorityScore: 5,
          meta: { source: "seed" },
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
    });

    const issues = table<Issue>("issues", { key: "id" });
    const allIssues = defineView({
      name: "sqliteAllIssues",
      tables: { issues },
      query: (q, t) =>
        q.from({ issues: t.issues }).select(({ issues: x }) => ({
          id: x.id,
          projectId: x.projectId,
          title: x.title,
          done: x.done,
          meta: x.meta,
        })),
    });

    const wire1 = createInMemoryTransport();
    const server1 = createServer({
      transport: wire1.server,
      views: [allIssues],
      tables: [issues],
      persistence,
      initialData: persistence.loadInitial(),
    });
    const client1 = createClient({ transport: wire1.client, views: [allIssues] });
    const mounted1 = client1.mount(allIssues);
    await wire1.idle();

    // Hydrated from SQLite
    const seededRow = mounted1.rows.get("i-seed")!;
    expect(AsyncResult.isSuccess(seededRow) && seededRow.value).toMatchObject({
      id: "i-seed",
      title: "Seeded from SQLite",
      done: false,
      meta: { source: "seed" },
    });

    // Insert + update in an atomic client batch
    const batch = client1.tx.batch((tx) => {
      tx.insert(issues, {
        id: "i-new",
        projectId: "p-core",
        title: "Persisted via batch",
        done: true,
        priorityScore: 9.5,
        meta: { tags: ["sqlite", "uivm"] },
        createdAt: "2026-02-01T00:00:00Z",
      });
      tx.update(issues, "i-seed", (prev) => ({
        ...prev,
        title: "Seeded & Updated",
        done: true,
        meta: { source: "updated" },
      }));
    });
    await wire1.idle();
    await batch.settled;
    await wire1.idle();

    // Constraint failure in batch rolls back BOTH SQLite and server memory
    const badBatch = client1.tx.batch((tx) => {
      tx.insert(issues, {
        id: "i-rolled-back",
        projectId: "p-core",
        title: "Must roll back",
        done: false,
        priorityScore: 1,
        meta: null,
        createdAt: "2026-02-02T00:00:00Z",
      });
      tx.insert(issues, {
        id: "i-null-title",
        projectId: "p-core",
        title: null as unknown as string,
        done: false,
        priorityScore: 1,
        meta: null,
        createdAt: "2026-02-02T00:00:00Z",
      });
    });
    badBatch.settled.catch(() => {});
    await wire1.idle();

    expect(server1.inspect().tables.issues).toBe(2);
    expect(persistence.loadInitial().issues).toHaveLength(2);

    mounted1.dispose();
    client1.dispose();
    server1.close();

    // Restart a brand-new server against the same SQLite DB
    const wire2 = createInMemoryTransport();
    const server2 = createServer({
      transport: wire2.server,
      views: [allIssues],
      tables: [issues],
      persistence,
      initialData: persistence.loadInitial(),
    });
    const client2 = createClient({ transport: wire2.client, views: [allIssues] });
    const mounted2 = client2.mount(allIssues);
    await wire2.idle();

    expect(mounted2.rows.values()).toHaveLength(2);
    const persistedNew = mounted2.rows.get("i-new")!;
    const persistedSeed = mounted2.rows.get("i-seed")!;
    expect(AsyncResult.isSuccess(persistedNew) && persistedNew.value).toMatchObject({
      id: "i-new",
      title: "Persisted via batch",
      done: true,
      meta: { tags: ["sqlite", "uivm"] },
    });
    expect(AsyncResult.isSuccess(persistedSeed) && persistedSeed.value).toMatchObject({
      id: "i-seed",
      title: "Seeded & Updated",
      done: true,
      meta: { source: "updated" },
    });

    mounted2.dispose();
    client2.dispose();
    server2.close();
  });

  it("rejects SQL identifier injection and invalid specs with TypeError", () => {
    const db = openMemoryDb();

    // Malicious SQL table name via Drizzle Symbol
    const badTable = makeDrizzleTable("users; DROP TABLE x", {
      id: makeDrizzleColumn({
        name: "id",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        primary: true,
      }),
    });
    expect(() => createSqlitePersistence(db, { users: badTable })).toThrow(TypeError);

    // Malicious SQL table name via manual tableName
    expect(() =>
      createSqlitePersistence(db, {
        users: {
          tableName: 'users"x',
          columns: [{ prop: "id", primary: true }],
        },
      }),
    ).toThrow(TypeError);

    // Malicious SQL table name via binding key fallback
    expect(() =>
      createSqlitePersistence(db, {
        "users; DROP TABLE x": {
          columns: [{ prop: "id", primary: true }],
        },
      }),
    ).toThrow(TypeError);

    // Malicious SQL column name via Drizzle column
    const badColTable = makeDrizzleTable("users", {
      id: makeDrizzleColumn({
        name: "id",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        primary: true,
      }),
      evil: makeDrizzleColumn({
        name: 'col"name',
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
      }),
    });
    expect(() => createSqlitePersistence(db, { users: badColTable })).toThrow(TypeError);

    // Malicious SQL column name via explicit SqliteColumnSpec
    expect(() =>
      createSqlitePersistence(db, {
        users: {
          tableName: "users",
          columns: [
            { prop: "id", primary: true },
            { prop: "bad", name: "a; DROP TABLE users" },
          ],
        },
      }),
    ).toThrow(TypeError);

    // Prototype pollution prop name in explicit SqliteColumnSpec
    expect(() =>
      createSqlitePersistence(db, {
        users: {
          tableName: "users",
          columns: [
            { prop: "id", primary: true },
            { prop: "__proto__", name: "proto" },
          ],
        },
      }),
    ).toThrow(TypeError);

    // Invalid LIMIT value
    const valid = createSqlitePersistence(db, { projects: projectsDrizzleTable }, { autoMigrate: true });
    expect(() => valid.loadSubset!({ table: "projects", params: {}, limit: -1 })).toThrow(TypeError);
    expect(() => valid.loadSubset!({ table: "projects", params: {}, limit: Number.NaN })).toThrow(TypeError);
  });
});
