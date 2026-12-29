/**
 * Real SQLite (`node:sqlite`) + Drizzle-schema persistence showcase (`@doeixd/uivm` v0.3.3+).
 *
 * Demonstrates:
 *  1. Deriving typed `@doeixd/uivm` server tables and transactional SQLite persistence
 *     from Drizzle-shaped table metadata via `fromDrizzle(...).configure(...)` + `defineDb`.
 *  2. Unified `view()` definitions with nested `include(...)` AND a server-side `count(...)`
 *     aggregate view (`plan.serverAggregate === true`).
 *  3. Translating TanStack DB `LoadSubsetOptions` (`drizzleLoadSubset`) into real
 *     parameterized `node:sqlite` queries.
 *  4. Native `createServer({ persistence, initialData })` storing single & multi-table
 *     `tx.batch(...)` mutations transactionally in `node:sqlite` (zero transport monkey-patching).
 *  5. Durable restart across two `createServer` sessions verifying persisted todos,
 *     comments, and server-side aggregate counts.
 *
 * Run with: npm run example:sqlite
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { AsyncResult } from "@doeixd/uivm/core";
import { count, createInMemoryTransport, defineDb, eq, include, view } from "@doeixd/uivm/client";
import { createServer, dehydrateCut } from "@doeixd/uivm/server";
import { drizzleLoadSubset, fromDrizzle } from "@doeixd/uivm/drizzle";
import { IR } from "@tanstack/db";

// 1. Drizzle-compatible table definitions (matches `drizzle-orm/sqlite-core` shape)
const todoColumns = {
  id: { name: "id", primary: true, notNull: true, dataType: "string", columnType: "SQLiteText", getSQLType: () => "text" },
  title: { name: "title", primary: false, notNull: true, dataType: "string", columnType: "SQLiteText", getSQLType: () => "text" },
  done: { name: "done", primary: false, notNull: true, dataType: "boolean", columnType: "SQLiteBoolean", getSQLType: () => "integer" },
};

const commentColumns = {
  id: { name: "id", primary: true, notNull: true, dataType: "string", columnType: "SQLiteText", getSQLType: () => "text" },
  todoId: { name: "todo_id", primary: false, notNull: true, dataType: "string", columnType: "SQLiteText", getSQLType: () => "text" },
  body: { name: "body", primary: false, notNull: true, dataType: "string", columnType: "SQLiteText", getSQLType: () => "text" },
};

const drizzleTodos = {
  [Symbol.for("drizzle:Name")]: "todos",
  [Symbol.for("drizzle:IsDrizzleTable")]: true,
  [Symbol.for("drizzle:Columns")]: todoColumns,
  $inferSelect: /** @type {{ id: string; title: string; done: boolean }} */ ({}),
  $inferInsert: /** @type {{ id: string; title: string; done?: boolean }} */ ({}),
  ...todoColumns,
};

const drizzleComments = {
  [Symbol.for("drizzle:Name")]: "comments",
  [Symbol.for("drizzle:IsDrizzleTable")]: true,
  [Symbol.for("drizzle:Columns")]: commentColumns,
  $inferSelect: /** @type {{ id: string; todoId: string; body: string }} */ ({}),
  ...commentColumns,
};

// 2. Derive typed tables & transactional SQLite persistence from Drizzle metadata
const model = fromDrizzle({ todos: drizzleTodos, comments: drizzleComments }).configure({
  entities: {
    todos: {
      publish: {
        read: ["id", "title", "done"],
        create: ["id", "title", "done"],
        patch: ["title", "done"],
      },
    },
    comments: {
      publish: {
        read: ["id", "todoId", "body"],
        create: ["id", "todoId", "body"],
      },
    },
  },
});

const db = defineDb(model.tables);

// 3. Unified `view()` definitions: nested `include(...)` + pure-server `count(...)` aggregate
const todosWithComments = view("todosWithComments", {
  from: { todos: db.todos, comments: db.comments },
  query: (q, t) =>
    q
      .from({ todos: t.todos })
      .select(({ todos: todo }) => ({
        id: todo.id,
        title: todo.title,
        done: todo.done,
        comments: include(
          q
            .from({ comments: t.comments })
            .where(({ comments: c }) => eq(c.todoId, todo.id))
            .select(({ comments: c }) => ({ id: c.id, body: c.body }))
            .orderBy(({ comments: c }) => c.id),
        ),
      }))
      .orderBy(({ todos: todo }) => todo.id),
});

const todoCountsByStatus = view("todoCountsByStatus", {
  from: { todos: db.todos },
  query: (q, t) =>
    q
      .from({ todos: t.todos })
      .groupBy(({ todos: todo }) => todo.done)
      .select(({ todos: todo }) => ({
        done: todo.done,
        total: count(todo.id),
      }))
      .orderBy(({ todos: todo }) => todo.done),
});
assert.equal(todoCountsByStatus.plan.serverAggregate, true);

// 4. Open `node:sqlite`, auto-migrate tables, and seed initial rows transactionally
const sqlite = new DatabaseSync(":memory:");
const persistence = model.persistence.createSqlite(sqlite, { autoMigrate: true });

persistence.seedIfEmpty({
  todos: [
    { id: "t1", title: "Back @doeixd/uivm with SQLite", done: false },
    { id: "t2", title: "Translate loadSubset to SQL", done: true },
  ],
  comments: [
    { id: "c1", todoId: "t1", body: "Persisted in node:sqlite!" },
  ],
});

// 5. Demonstrate `drizzleLoadSubset` -> parameterized `node:sqlite` query
const ALLOWED_COLS = new Set(["id", "title", "done"]);
function queryTodosFromSqlite(loadSubsetOptions) {
  const plan = drizzleLoadSubset(loadSubsetOptions);
  const clauses = [];
  const bindings = [];
  for (const f of plan.filters) {
    const col = String(f.field.at(-1));
    if (!ALLOWED_COLS.has(col)) throw new Error(`Disallowed column ${col}`);
    if (f.operator === "eq") {
      clauses.push(`"${col}" = ?`);
      bindings.push(typeof f.value === "boolean" ? (f.value ? 1 : 0) : f.value);
    }
  }
  const whereSql = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const orderSql = plan.sorts.length
    ? `ORDER BY ${plan.sorts
        .map((s) => {
          const col = String(s.field.at(-1));
          if (!ALLOWED_COLS.has(col)) throw new Error(`Disallowed sort column ${col}`);
          return `"${col}" ${s.direction.toUpperCase()}`;
        })
        .join(", ")}`
    : 'ORDER BY "id" ASC';
  const limitSql = plan.limit !== undefined ? "LIMIT ?" : "";
  if (plan.limit !== undefined) bindings.push(Number(plan.limit));
  const sql = `SELECT "id", "title", "done" FROM "todos" ${whereSql} ${orderSql} ${limitSql}`;
  return sqlite
    .prepare(sql)
    .all(...bindings)
    .map((r) => ({ id: r.id, title: r.title, done: Boolean(r.done) }));
}

const openRows = queryTodosFromSqlite({
  where: new IR.Func("eq", [new IR.PropRef(["todos", "done"], "todos"), new IR.Value(false)]),
  limit: 10,
});
assert.deepEqual(
  openRows.map((r) => r.id),
  ["t1"],
);
console.log("[1] drizzleLoadSubset -> SQLite open todos:", openRows);

// Native `createServer({ persistence, initialData })` — zero transport monkey-patching!
function startSqliteBackedServer(serverTransport) {
  return createServer({
    transport: serverTransport,
    views: [todosWithComments, todoCountsByStatus],
    tables: db,
    persistence,
    initialData: persistence.loadInitial(),
  });
}

// 6. Session 1: live queries + atomic multi-table `tx.batch(...)` persisted to SQLite
const transport1 = createInMemoryTransport();
const server1 = startSqliteBackedServer(transport1.server);
const client1 = db.createClient({
  transport: transport1.client,
  views: [todosWithComments, todoCountsByStatus],
  persist: false,
});

const mTodos1 = client1.mount(todosWithComments);
const mCounts1 = client1.mount(todoCountsByStatus);
await transport1.idle();
console.log(
  "[2] Session 1 initial state:",
  `todos=${JSON.stringify(mTodos1.rows.keys())},`,
  `counts=${JSON.stringify(mCounts1.values())}`,
);

// Atomic multi-table batch executes in one SQLite `BEGIN IMMEDIATE` / `COMMIT` transaction
const batchTx = client1.tx.batch((tx) => {
  tx.patch(db.todos, "t1", { done: true });
  tx.insert(db.todos, { id: "t3", title: "Persisted across restart", done: false });
  tx.insert(db.comments, { id: "c2", todoId: "t3", body: "Committed atomically via tx.batch!" });
});
await batchTx.when("settled");
await transport1.idle();

assert.deepEqual(mTodos1.rows.keys(), ["t1", "t2", "t3"]);
assert.deepEqual(mCounts1.values(), [
  { done: false, total: 1 },
  { done: true, total: 2 },
]);
console.log(
  "[3] Session 1 after transactional tx.batch:",
  `todos=${JSON.stringify(mTodos1.rows.keys())},`,
  `counts=${JSON.stringify(mCounts1.values())}`,
);

mCounts1.dispose();
mTodos1.dispose();
client1.dispose();
server1.close();

// 7. Session 2: fresh server restart hydrating directly from `node:sqlite`
const transport2 = createInMemoryTransport();
const server2 = startSqliteBackedServer(transport2.server);

const todosSnap = dehydrateCut(server2, todosWithComments);
const countsSnap = dehydrateCut(server2, todoCountsByStatus);
console.log(
  "[4] After restart, SQLite snapshots:",
  `todos=${JSON.stringify(todosSnap.tables.todos.map((t) => `${t.id}:${t.done ? "done" : "open"}`))},`,
  `aggRows=${countsSnap.tables["__agg:todoCountsByStatus"].length}`,
);

const client2 = db.createClient({
  transport: transport2.client,
  views: [todosWithComments, todoCountsByStatus],
  persist: false,
});
const mTodos2 = client2.mount(todosWithComments);
const mCounts2 = client2.mount(todoCountsByStatus);
await transport2.idle();

const t1 = mTodos2.rows.get("t1");
const t3 = mTodos2.rows.get("t3");
assert.equal(AsyncResult.isSuccess(t1) && t1.value.done, true);
assert.deepEqual(AsyncResult.isSuccess(t1) ? t1.value.comments.keys() : [], ["c1"]);
assert.deepEqual(AsyncResult.isSuccess(t3) ? t3.value.comments.keys() : [], ["c2"]);
assert.deepEqual(mCounts2.values(), [
  { done: false, total: 1 },
  { done: true, total: 2 },
]);

console.log(
  "[5] Fresh client verified durable state:",
  `todos=${JSON.stringify(mTodos2.rows.keys())},`,
  `t1.done=${t1.value.done},`,
  `t1.comments=${JSON.stringify(t1.value.comments.keys())},`,
  `t3.comments=${JSON.stringify(t3.value.comments.keys())},`,
  `counts=${JSON.stringify(mCounts2.values())}`,
);

mCounts2.dispose();
mTodos2.dispose();
client2.dispose();
server2.close();
sqlite.close();
