import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AsyncResult } from "@doeixd/uivm-core";
import {
  atomic, createMemoryHarness, defineDb, server, view,
  createClient,
  createD1Persistence,
  createInMemoryTransport,
  createServer,
  defineView,
  table,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type D1TableBinding,
} from "../src/index.js";
import { createD1Persistence as createD1PersistenceFromDrizzle } from "../src/drizzle.js";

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

function makeDrizzleTable(
  tableName: string,
  columns: Record<string, ReturnType<typeof makeDrizzleColumn>>,
) {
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

interface MockD1Statement extends D1PreparedStatementLike {
  readonly query: string;
  readonly params: readonly unknown[];
}

interface MockD1Handle {
  readonly d1: D1DatabaseLike;
  readonly sqlite: DatabaseSync;
  readonly batchSizes: number[];
  readonly executedQueries: string[];
  resetStats(): void;
}

/**
 * Faithful in-memory Cloudflare D1 mock backed by real `node:sqlite` (`DatabaseSync`).
 * Executes every generated SQL statement against real SQLite and wraps `batch(...)`
 * in an atomic SQLite transaction (`BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK`),
 * matching Cloudflare D1's real runtime semantics.
 */
function createMockD1(sqlite: DatabaseSync): MockD1Handle {
  const batchSizes: number[] = [];
  const executedQueries: string[] = [];

  const makeStatement = (query: string, params: readonly unknown[] = []): MockD1Statement => ({
    query,
    params,
    bind(...values: unknown[]): MockD1Statement {
      return makeStatement(query, values);
    },
    async all<T = Record<string, unknown>>() {
      executedQueries.push(query);
      const rows = sqlite.prepare(query).all(...(params as any[])) as unknown as T[];
      return { results: rows, success: true, meta: {} };
    },
    async run() {
      executedQueries.push(query);
      const info = sqlite.prepare(query).run(...(params as any[]));
      return { results: [], success: true, meta: info };
    },
  });

  const isSelectQuery = (sql: string): boolean => /^\s*(SELECT|PRAGMA|WITH)\b/i.test(sql);

  const d1: D1DatabaseLike = {
    prepare(query: string): D1PreparedStatementLike {
      return makeStatement(query);
    },
    async batch<T = unknown>(statements: readonly D1PreparedStatementLike[]) {
      batchSizes.push(statements.length);
      if (statements.length === 0) return [] as readonly T[];

      const results: unknown[] = [];
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        for (const raw of statements) {
          const stmt = raw as MockD1Statement;
          executedQueries.push(stmt.query);
          const compiled = sqlite.prepare(stmt.query);
          if (isSelectQuery(stmt.query)) {
            const rows = compiled.all(...(stmt.params as any[]));
            results.push({ results: rows, success: true, meta: {} });
          } else {
            const info = compiled.run(...(stmt.params as any[]));
            results.push({ results: [], success: true, meta: info });
          }
        }
        sqlite.exec("COMMIT");
      } catch (err) {
        try {
          sqlite.exec("ROLLBACK");
        } catch {
          /* ignore rollback failure */
        }
        throw err;
      }

      return results as readonly T[];
    },
    async exec(query: string) {
      executedQueries.push(query);
      sqlite.exec(query);
      return { count: 1, duration: 0 };
    },
  };

  return {
    d1,
    sqlite,
    batchSizes,
    executedQueries,
    resetStats() {
      batchSizes.length = 0;
      executedQueries.length = 0;
    },
  };
}

describe("createD1Persistence (Cloudflare D1 over node:sqlite mock)", () => {
  const openDbs: DatabaseSync[] = [];

  const openMockD1 = (): MockD1Handle => {
    const sqlite = new DatabaseSync(":memory:");
    openDbs.push(sqlite);
    return createMockD1(sqlite);
  };

  afterEach(() => {
    while (openDbs.length > 0) {
      try {
        openDbs.pop()!.close();
      } catch {
        /* ignore */
      }
    }
  });

  it("re-exports identically from drizzle and root index entrypoints", () => {
    expect(createD1Persistence).toBe(createD1PersistenceFromDrizzle);
  });

  describe("durable atomic operations", () => {
    const db = defineDb({
      counts: server<{ id: string; n: number; note: string | null; version: number }>({
        key: "id", versionColumn: "version",
      }).withAtomic({ n: atomic.integer({ min: 0 }) }),
    });
    const { counts } = db.tables;
    const counters = view("counters", {
      from: { counts },
      query: (q, t) => q.from({ c: t.counts }).select(({ c }) => ({ id: c.id, n: c.n })),
    });
    const binding = { counts: { tableName: "counter_rows", columns: [
      { prop: "id", primary: true }, { prop: "n", name: "value", sqlType: "INTEGER" as const },
      { prop: "note" }, { prop: "version", sqlType: "INTEGER" as const },
    ] } };
    async function start(mock: MockD1Handle, check = (_n: number) => true) {
      const persistence = createD1Persistence(mock.d1, binding, { atomic: true });
      expect(() => persistence.atomic).toThrow(/migrate/);
      await persistence.migrate();
      await persistence.seedIfEmpty({ counts: ["a", "b"].map(id => ({ id, n: 5, note: null, version: 1 })) });
      const h = createMemoryHarness({
        tables: db, views: [counters], initialData: await persistence.loadInitial(),
        server: { persistence, authorizeAtomic: ({ before }) => check(Number(before.n)) },
      });
      const page = h.client.mount(counters);
      await h.flush();
      return { ...h, page, persistence };
    }

    it("guards inserts and deletes in the same D1 batch as additions", async () => {
      const mock = openMockD1();
      const h = await start(mock);
      try {
        mock.resetStats();
        await h.client.tx.batch(b => {
          b.atomic(counts, "a", { n: atomic.add(-2) });
          b.insert(counts, { id: "c", n: 2, note: "moved" });
          b.delete(counts, "b");
        }).settled;
        expect(mock.batchSizes).toHaveLength(2);
        expect(mock.sqlite.prepare("SELECT id,value FROM counter_rows ORDER BY id").all())
          .toEqual([{ id: "a", value: 3 }, { id: "c", value: 2 }]);
      } finally { await h.dispose(); mock.sqlite.close(); }
    });

    it("uses one snapshot and one guarded commit, then deduplicates across restarts", async () => {
      const mock = openMockD1();
      expect(createD1Persistence(mock.d1, binding).atomic).toBeUndefined();
      const h = await start(mock);
      const sent = vi.spyOn(h.transport.client, "send");
      mock.resetStats();
      try {
        await h.client.tx.batch(b => {
          b.atomic(counts, "a", { n: atomic.add(-2) });
          b.atomic(counts, "b", { n: atomic.add(2) });
        }).settled;
        expect(mock.batchSizes).toHaveLength(2);
        expect(h.page.rows.value("a")?.n).toBe(3);
        expect(h.page.rows.value("b")?.n).toBe(7);
      } finally { await h.dispose(); }
      const next = await start(mock);
      try {
        expect(next.persistence.atomic!.authority).toBe(h.persistence.atomic!.authority);
        const request = sent.mock.calls.find(([m]) => m.type === "mutateBatch")![0];
        const replies = vi.spyOn(next.transport.server, "send");
        next.transport.client.send(request);
        await next.flush();
        expect(replies.mock.calls[0]?.[0]).toMatchObject({ frame: { deltas: [{ value: { value: { outcome: "duplicate" } } }] } });
        expect((await next.persistence.loadInitial()).counts).toMatchObject([
          { id: "a", n: 3, version: 2 }, { id: "b", n: 7, version: 2 },
        ]);
      } finally { await next.dispose(); }
    });

    it.each([true, false])("rechecks a concurrent edit and its authorization (allowed %s)", async allowed => {
      const mock = openMockD1();
      const seen: number[] = [];
      const h = await start(mock, n => {
        seen.push(n);
        if (seen.length === 1) mock.sqlite.exec("UPDATE counter_rows SET value = 9 WHERE id = 'a'");
        return n === 5 || allowed;
      });
      try {
        const tx = h.client.tx.atomic(counts, "a", { n: atomic.add(1) });
        if (allowed) await tx.settled;
        else await expect(tx.settled).rejects.toThrow();
        expect(seen).toEqual([5, 9]);
        expect((await h.persistence.loadInitial()).counts?.[0]).toMatchObject({ n: allowed ? 10 : 9 });
      } finally { await h.dispose(); }
    });

    it("rolls back a triggering write, its sibling and its receipt", async () => {
      const mock = openMockD1();
      const h = await start(mock);
      try {
        mock.sqlite.exec("CREATE TRIGGER change_b AFTER UPDATE ON counter_rows WHEN NEW.id='b' BEGIN UPDATE counter_rows SET value=0 WHERE id='a'; END");
        await expect(h.client.tx.batch(b => {
          b.atomic(counts, "a", { n: atomic.add(-1) });
          b.atomic(counts, "b", { n: atomic.add(1) });
        }).settled).rejects.toThrow();
        await h.flush();
        expect(mock.sqlite.prepare("SELECT count(*) AS n FROM __uivm_atomic_v1").get()?.n).toBe(0);
        expect((await h.persistence.loadInitial()).counts?.map(r => r.n)).toEqual([5, 5]);
        expect(h.page.rows.value("a")?.n).toBe(5);
      } finally { await h.dispose(); }
    });

    it("recovers a lost D1 response without losing the live update or applying it twice", async () => {
      const mock = openMockD1();
      const h = await start(mock);
      const batch = mock.d1.batch.bind(mock.d1);
      let dropped = false;
      mock.d1.batch = async <T>(statements: readonly D1PreparedStatementLike[]) => {
        const result = await batch<T>(statements);
        if (!dropped && statements.some(s => (s as MockD1Statement).query.startsWith("INSERT INTO __uivm_atomic_v1"))) {
          dropped = true;
          throw new Error("Lost response after commit");
        }
        return result;
      };
      try {
        const tx = h.client.tx.atomic(counts, "a", { n: atomic.add(1) });
        await tx.settled;
        expect(dropped).toBe(true);
        expect(h.page.rows.value("a")?.n).toBe(6);
        await tx.retry().settled;
        expect(h.page.rows.value("a")?.n).toBe(6);
        expect((await h.persistence.loadInitial()).counts?.[0]).toMatchObject({ n: 6, version: 2 });
      } finally { await h.dispose(); }
    });
  });

  it("migrate() creates all tables in a single db.batch() call and is idempotent", async () => {
    const mock = openMockD1();
    const persistence = createD1Persistence(mock.d1, {
      projects: projectsDrizzleTable,
      issues: issuesDrizzleTable,
    });

    // No tables created eagerly on construction
    const before = mock.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all();
    expect(before).toEqual([]);

    await persistence.migrate();
    expect(mock.batchSizes).toEqual([2]);

    const after = mock.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((r) => r.name);
    expect(after).toEqual(["issues", "projects"]);

    // Verify inferred column SQLite affinities & constraints
    const issueCols = mock.sqlite.prepare("PRAGMA table_info('issues')").all();
    const byName = new Map(issueCols.map((c) => [String(c.name), c]));
    expect(byName.get("id")).toMatchObject({ type: "TEXT", pk: 1, notnull: 1 });
    expect(byName.get("project_id")).toMatchObject({ type: "TEXT", notnull: 1 });
    expect(byName.get("done")).toMatchObject({ type: "INTEGER", notnull: 1 });
    expect(byName.get("priority_score")).toMatchObject({ type: "REAL", notnull: 0 });
    expect(byName.get("meta")).toMatchObject({ type: "TEXT", notnull: 0 });

    // Idempotent second migrate()
    await persistence.migrate();
    expect(mock.batchSizes).toEqual([2, 2]);
  });

  it("handles empty bindings safely without calling db.batch([])", async () => {
    const mock = openMockD1();
    const persistence = createD1Persistence(mock.d1, {});

    await persistence.migrate();
    expect(await persistence.seedIfEmpty({ anything: [{ id: "1" }] })).toBe(false);
    expect(await persistence.loadInitial()).toEqual({});
    await persistence.persist([{ table: "anything", op: "insert", key: "1", row: { id: "1" } }]);
    expect(mock.batchSizes).toEqual([]);
  });

  it("seedIfEmpty() chunks >100 rows across db.batch() calls and is idempotent", async () => {
    const mock = openMockD1();
    const persistence = createD1Persistence(mock.d1, {
      projects: projectsDrizzleTable,
      issues: issuesDrizzleTable,
    });
    await persistence.migrate();
    mock.resetStats();

    // 2 projects + 361 issues = 363 seed rows (mirrors SolidJS 361 issues workload!)
    const projects = [
      { id: "p-solid", slug: "solid", name: "SolidJS", createdAt: "2026-01-01T00:00:00Z" },
      { id: "p-router", slug: "router", name: "Solid Router", createdAt: "2026-01-01T00:00:00Z" },
    ];
    const issues = Array.from({ length: 361 }, (_, idx) => ({
      id: `issue-${idx + 1}`,
      projectId: idx % 2 === 0 ? "p-solid" : "p-router",
      title: `Issue #${idx + 1}`,
      done: idx % 3 === 0,
      priorityScore: idx * 0.5,
      meta: { labels: idx % 2 === 0 ? ["bug"] : ["enhancement"], index: idx },
      createdAt: "2026-01-02T00:00:00Z",
    }));

    const seeded = await persistence.seedIfEmpty({ projects, issues });
    expect(seeded).toBe(true);

    // 1st batch: seed metadata ensure + check + existence check (`SELECT 1 FROM ... LIMIT 1` for 2 bound tables)
    // 2nd batch: mark seed `in_progress`
    // Next 8 batches: 363 inserts chunked at 50 -> [50, 50, 50, 50, 50, 50, 50, 13]
    // Final batch: mark seed `complete`
    expect(mock.batchSizes).toEqual([4, 1, 50, 50, 50, 50, 50, 50, 50, 13, 1]);
    expect(mock.executedQueries.slice(2, 4)).toEqual([
      'SELECT 1 FROM "projects" LIMIT 1',
      'SELECT 1 FROM "issues" LIMIT 1',
    ]);

    // Verify loadInitial fetches all 363 rows in a single batch round-trip!
    mock.resetStats();
    const loaded = await persistence.loadInitial();
    expect(mock.batchSizes).toEqual([2]);
    expect(loaded.projects).toHaveLength(2);
    expect(loaded.issues).toHaveLength(361);
    expect(loaded.issues?.[0]).toEqual({
      id: "issue-1",
      projectId: "p-solid",
      title: "Issue #1",
      done: true,
      priorityScore: 0,
      meta: { labels: ["bug"], index: 0 },
      createdAt: "2026-01-02T00:00:00Z",
    });
    expect(loaded.issues?.[360]).toEqual({
      id: "issue-361",
      projectId: "p-solid",
      title: "Issue #361",
      done: true,
      priorityScore: 180,
      meta: { labels: ["bug"], index: 360 },
      createdAt: "2026-01-02T00:00:00Z",
    });

    // Mutate a row and call seedIfEmpty again -> must return false and do zero inserts
    await persistence.persist([
      {
        table: "projects",
        op: "update",
        key: "p-solid",
        row: { id: "p-solid", name: "SolidJS Renamed" },
      },
    ]);
    mock.resetStats();

    const seededAgain = await persistence.seedIfEmpty({ projects, issues });
    expect(seededAgain).toBe(false);
    expect(mock.batchSizes).toEqual([4]); // Only the seed meta + existence check batch!

    const afterReseed = await persistence.loadInitial();
    expect(afterReseed.projects?.find((p) => p.id === "p-solid")).toMatchObject({ name: "SolidJS Renamed", slug: "solid" });
  });

  it("seedIfEmpty() supports custom seedBatchSize, INSERT OR IGNORE duplicates, and all-tables-empty check", async () => {
    const mock = openMockD1();
    const persistence = createD1Persistence(
      mock.d1,
      { projects: projectsDrizzleTable, issues: issuesDrizzleTable },
      { seedBatchSize: 25 },
    );
    await persistence.migrate();
    mock.resetStats();

    // Empty data -> returns false without writing
    expect(await persistence.seedIfEmpty({ projects: [], issues: [] })).toBe(false);
    expect(mock.batchSizes).toEqual([4]);

    // Seed 60 rows (including 1 duplicate key) with chunk size 25 -> [4, 1, 25, 25, 11, 1]
    mock.resetStats();
    const rows = Array.from({ length: 60 }, (_, i) => ({
      id: `p-${i}`,
      slug: `slug-${i}`,
      name: `Project ${i}`,
      createdAt: "2026-01-01",
    }));
    rows.push({ id: "p-0", slug: "dup", name: "Duplicate", createdAt: "2026-01-01" });

    expect(await persistence.seedIfEmpty({ projects: rows })).toBe(true);
    expect(mock.batchSizes).toEqual([4, 1, 25, 25, 11, 1]);

    const loaded = await persistence.loadInitial();
    expect(loaded.projects).toHaveLength(60);
    expect(loaded.projects?.find((p) => p.id === "p-0")?.name).toBe("Project 0");
    expect(loaded.issues).toEqual([]);

    // Even though `issues` is still empty, `projects` is populated -> seedIfEmpty returns false
    mock.resetStats();
    const reseeded = await persistence.seedIfEmpty({
      issues: [
        {
          id: "i-late",
          projectId: "p-0",
          title: "Should not be seeded",
          done: false,
          priorityScore: 1,
          meta: null,
          createdAt: "2026-01-01",
        },
      ],
    });
    expect(reseeded).toBe(false);
    expect(mock.batchSizes).toEqual([4]);
    expect((await persistence.loadInitial()).issues).toEqual([]);
  });

  it("persist() handles insert, update, delete, booleans, JSON, custom row mappers, and prototype-pollution sanitization", async () => {
    const mock = openMockD1();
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

    const binding: D1TableBinding<ItemRow> = {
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
        Object.defineProperty(result, "__proto__", { value: { polluted: true }, enumerable: true });
        return result as ItemRow;
      },
    };

    const persistence = createD1Persistence(mock.d1, { items: binding });
    await persistence.migrate();
    mock.resetStats();

    // Empty ops -> no batch call
    await persistence.persist([]);
    expect(mock.batchSizes).toEqual([]);

    const dirtyInput: Record<string, unknown> = {
      id: "item-1",
      active: true,
      payload: { nested: [1, "two", { ok: false }], count: 42 },
      tags: ["edge", "d1"],
    };
    Object.defineProperty(dirtyInput, "__proto__", { value: { pwn: true }, enumerable: true });
    dirtyInput["constructor"] = "evil";

    // Insert 2 rows in 1 batch
    await persistence.persist([
      { table: "items", op: "insert", key: "item-1", row: dirtyInput },
      {
        table: "items",
        op: "insert",
        key: "item-2",
        row: { id: "item-2", active: false, payload: null, tags: [] },
      },
    ]);
    expect(mock.batchSizes).toEqual([2]);

    // Check raw SQLite storage format (boolean -> 1/0, JSON -> serialized text, camelCase -> snake_case)
    const raw1 = mock.sqlite
      .prepare('SELECT active, payload, tags_csv FROM "items" WHERE id = ?')
      .get("item-1");
    expect(raw1?.active).toBe(1);
    expect(typeof raw1?.payload).toBe("string");
    expect(raw1?.tags_csv).toBe("edge,d1");

    const loaded = (await persistence.loadInitial()).items ?? [];
    expect(loaded).toEqual([
      {
        id: "item-1",
        active: true,
        payload: { nested: [1, "two", { ok: false }], count: 42 },
        tags: ["edge", "d1"],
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

    // Update + delete in 1 atomic batch
    await persistence.persist([
      {
        table: "items",
        op: "update",
        key: "item-1",
        row: { id: "item-1", active: false, payload: { updated: true }, tags: ["updated"] },
      },
      { table: "items", op: "delete", key: "item-2" },
    ]);

    expect((await persistence.loadInitial()).items).toEqual([
      { id: "item-1", active: false, payload: { updated: true }, tags: ["updated"] },
    ]);
  });

  it("persist() rolls back atomic db.batch() completely on constraint failure", async () => {
    const mock = openMockD1();
    const persistence = createD1Persistence(mock.d1, { projects: projectsDrizzleTable });
    await persistence.migrate();
    mock.sqlite.exec('CREATE UNIQUE INDEX "idx_d1_projects_slug" ON "projects" ("slug")');

    await persistence.persist([
      {
        table: "projects",
        op: "insert",
        key: "p-existing",
        row: { id: "p-existing", slug: "taken", name: "Existing", createdAt: "2026-01-01" },
      },
    ]);

    // Multi-op batch: 1st op valid, 2nd violates UNIQUE(slug) -> entire batch rolls back!
    await expect(
      persistence.persist([
        {
          table: "projects",
          op: "insert",
          key: "p-should-rollback",
          row: {
            id: "p-should-rollback",
            slug: "fresh-slug",
            name: "Should Rollback",
            createdAt: "2026-01-02",
          },
        },
        {
          table: "projects",
          op: "insert",
          key: "p-conflict",
          row: { id: "p-conflict", slug: "taken", name: "Conflict", createdAt: "2026-01-03" },
        },
      ]),
    ).rejects.toThrow();

    expect((await persistence.loadInitial()).projects?.map((p) => p.id)).toEqual(["p-existing"]);

    // NOT NULL constraint violation also rolls back atomically
    await expect(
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
          row: {
            id: "p-null-fail",
            slug: null as unknown as string,
            name: "Bad",
            createdAt: "2026-01-05",
          },
        },
      ]),
    ).rejects.toThrow();

    expect((await persistence.loadInitial()).projects?.map((p) => p.id)).toEqual(["p-existing"]);
  });

  it("throws when D1 returns { success: false, error } in a batch result", async () => {
    const failingD1: D1DatabaseLike = {
      prepare() {
        const stmt: D1PreparedStatementLike = {
          bind() {
            return stmt;
          },
          async all() {
            return { results: [] };
          },
          async run() {
            return {};
          },
        };
        return stmt;
      },
      async batch() {
        return [{ success: false, error: "D1_ERROR: disk full" }];
      },
    };

    const persistence = createD1Persistence(failingD1, { projects: projectsDrizzleTable });
    await expect(persistence.migrate()).rejects.toThrow("D1_ERROR: disk full");
  });

  it("supports explicit { tableName, columns } specs and loadSubset() filtering/projection", async () => {
    const mock = openMockD1();
    const persistence = createD1Persistence(mock.d1, {
      issues: issuesDrizzleTable,
      notes: {
        tableName: "user_notes",
        columns: [
          { prop: "noteId", name: "note_id", sqlType: "TEXT", primary: true, notNull: true },
          { prop: "pinned", sqlType: "INTEGER", notNull: true, isBoolean: true },
          { prop: "extra", sqlType: "TEXT", isJson: true },
        ],
      },
    });
    await persistence.migrate();

    await persistence.seedIfEmpty({
      notes: [{ noteId: "n1", pinned: true, extra: { color: "amber" } }],
      issues: [
        { id: "i1", projectId: "p1", title: "A", done: true, priorityScore: 1, meta: null, createdAt: "2026-01-01" },
        { id: "i2", projectId: "p1", title: "B", done: false, priorityScore: 2, meta: null, createdAt: "2026-01-02" },
        { id: "i3", projectId: "p2", title: "C", done: false, priorityScore: 3, meta: null, createdAt: "2026-01-03" },
        { id: "i4", projectId: "p3", title: "D", done: true, priorityScore: 4, meta: null, createdAt: "2026-01-04" },
      ],
    });

    expect((await persistence.loadInitial()).notes).toEqual([
      { noteId: "n1", pinned: true, extra: { color: "amber" } },
    ]);

    const compound = await persistence.loadSubset({
      table: "issues",
      params: { "issues.projectId": ["p1", "p3"], done: [true] },
      columns: ["title", "done"],
      limit: 5,
    });
    expect(compound.map((r) => r.id).sort()).toEqual(["i1", "i4"]);
    expect(compound.find((r) => r.id === "i1")).toEqual({ id: "i1", title: "A", done: true });

    // SQL injection attempt is safely parameterized
    const injected = await persistence.loadSubset({
      table: "issues",
      params: { projectId: ["p1' OR '1'='1"] },
    });
    expect(injected).toEqual([]);
  });

  it("integrates end-to-end with createServer({ persistence, initialData }) and survives restart", async () => {
    interface Issue {
      id: string;
      projectId: string;
      title: string;
      done: boolean;
      priorityScore: number | null;
      meta: Record<string, unknown> | null;
      createdAt: string;
    }

    const mock = openMockD1();
    const persistence = createD1Persistence(mock.d1, { issues: issuesDrizzleTable });
    await persistence.migrate();
    await persistence.seedIfEmpty({
      issues: [
        {
          id: "i-seed",
          projectId: "p-core",
          title: "Seeded from D1",
          done: false,
          priorityScore: 5,
          meta: { source: "d1-seed" },
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
    });

    const issues = table<Issue>("issues", { key: "id" });
    const allIssues = defineView({
      name: "d1AllIssues",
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
      initialData: await persistence.loadInitial(),
    });
    const client1 = createClient({ transport: wire1.client, views: [allIssues] });
    const mounted1 = client1.mount(allIssues);
    await wire1.idle();

    const seededRow = mounted1.rows.get("i-seed")!;
    expect(AsyncResult.isSuccess(seededRow) && seededRow.value).toMatchObject({
      id: "i-seed",
      title: "Seeded from D1",
      done: false,
      meta: { source: "d1-seed" },
    });

    // Atomic client batch: insert + update
    const batch = client1.tx.batch((tx) => {
      tx.insert(issues, {
        id: "i-new",
        projectId: "p-core",
        title: "Persisted via D1 batch",
        done: true,
        priorityScore: 9.5,
        meta: { tags: ["d1", "uivm"] },
        createdAt: "2026-02-01T00:00:00Z",
      });
      tx.update(issues, "i-seed", (prev) => ({
        ...prev,
        title: "Seeded & Updated in D1",
        done: true,
        meta: { source: "d1-updated" },
      }));
    });
    await wire1.idle();
    await batch.settled;
    await wire1.idle();

    // Failing batch rolls back BOTH D1 and server memory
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
    expect((await persistence.loadInitial()).issues).toHaveLength(2);

    mounted1.dispose();
    client1.dispose();
    server1.close();

    // Restart brand-new server against the same D1 DB and verify full state
    const wire2 = createInMemoryTransport();
    const server2 = createServer({
      transport: wire2.server,
      views: [allIssues],
      tables: [issues],
      persistence,
      initialData: await persistence.loadInitial(),
    });
    const client2 = createClient({ transport: wire2.client, views: [allIssues] });
    const mounted2 = client2.mount(allIssues);
    await wire2.idle();

    expect(mounted2.rows.values()).toHaveLength(2);
    const persistedNew = mounted2.rows.get("i-new")!;
    const persistedSeed = mounted2.rows.get("i-seed")!;
    expect(AsyncResult.isSuccess(persistedNew) && persistedNew.value).toMatchObject({
      id: "i-new",
      title: "Persisted via D1 batch",
      done: true,
      meta: { tags: ["d1", "uivm"] },
    });
    expect(AsyncResult.isSuccess(persistedSeed) && persistedSeed.value).toMatchObject({
      id: "i-seed",
      title: "Seeded & Updated in D1",
      done: true,
      meta: { source: "d1-updated" },
    });

    // Delete via client tx and verify removal persists in D1
    const delTx = client2.tx.delete(issues, "i-seed");
    await wire2.idle();
    await delTx.settled;
    await wire2.idle();
    expect((await persistence.loadInitial()).issues?.map((r) => r.id)).toEqual(["i-new"]);

    mounted2.dispose();
    client2.dispose();
    server2.close();
  });

  it("rejects SQL identifier injection and invalid seedBatchSize options with TypeError", () => {
    const mock = openMockD1();

    const badTable = makeDrizzleTable("users; DROP TABLE x", {
      id: makeDrizzleColumn({
        name: "id",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        primary: true,
      }),
    });
    expect(() => createD1Persistence(mock.d1, { users: badTable })).toThrow(TypeError);
    expect(() =>
      createD1Persistence(mock.d1, { projects: projectsDrizzleTable }, { seedBatchSize: 0 }),
    ).toThrow(TypeError);
    expect(() =>
      createD1Persistence(mock.d1, { projects: projectsDrizzleTable }, { seedBatchSize: -10 }),
    ).toThrow(TypeError);
    expect(() =>
      createD1Persistence(mock.d1, { projects: projectsDrizzleTable }, { seedBatchSize: 1.5 }),
    ).toThrow(TypeError);
    expect(() =>
      createD1Persistence(mock.d1, { projects: projectsDrizzleTable }, { seedBatchSize: Number.NaN }),
    ).toThrow(TypeError);
  });

  it("structurally accepts official @cloudflare/workers-types D1Database shape without casts", () => {
    // Structural twin of @cloudflare/workers-types v4 D1Database / D1PreparedStatement / D1Result
    interface WorkersD1Result<T = Record<string, unknown>> {
      results: T[];
      success: true;
      meta: Record<string, unknown>;
    }
    interface WorkersD1PreparedStatement {
      bind(...values: unknown[]): WorkersD1PreparedStatement;
      all<T = Record<string, unknown>>(): Promise<WorkersD1Result<T>>;
      run<T = Record<string, unknown>>(): Promise<WorkersD1Result<T>>;
    }
    interface WorkersD1Database {
      prepare(query: string): WorkersD1PreparedStatement;
      batch<T = unknown>(statements: WorkersD1PreparedStatement[]): Promise<WorkersD1Result<T>[]>;
      exec(query: string): Promise<{ count: number; duration: number }>;
    }

    const mock = openMockD1();
    const workersDb = mock.d1 as unknown as WorkersD1Database;
    // Must typecheck cleanly with zero casts!
    const adapter = createD1Persistence(workersDb, { projects: projectsDrizzleTable });
    expect(typeof adapter.migrate).toBe("function");
    expect(typeof adapter.seedIfEmpty).toBe("function");
    expect(typeof adapter.loadInitial).toBe("function");
    expect(typeof adapter.persist).toBe("function");
  });
});
