/**
 * Real SQLite (`node:sqlite`) + Drizzle-schema persistence example (#6).
 *
 * Demonstrates:
 *  1. Deriving typed `@doeixd/uivm` server tables from Drizzle table definitions
 *     via `tableFromDrizzle`.
 *  2. Translating TanStack DB `LoadSubsetOptions` (`drizzleLoadSubset`) into
 *     real parameterized SQLite queries.
 *  3. Persisting live mutations durably into SQLite and restarting `createServer`
 *     from disk/DB state so a fresh client receives all persisted rows + comments.
 *
 * Run with: npm run example:sqlite
 */
import { DatabaseSync } from "node:sqlite";
import { AsyncResult } from "@doeixd/uivm/core";
import { createClient, createInMemoryTransport, defineView, eq, include } from "@doeixd/uivm/client";
import { createServer, dehydrateCut } from "@doeixd/uivm/server";
import { drizzleLoadSubset, tableFromDrizzle } from "@doeixd/uivm/drizzle";
import { IR } from "@tanstack/db";

// 1. Drizzle-compatible table definitions (matches pgTable / sqliteTable shape)
const drizzleTodos = {
  [Symbol.for("drizzle:Name")]: "todos",
  id: { primary: true },
  title: { primary: false },
  done: { primary: false },
  $inferSelect: /** @type {{ id: string; title: string; done: boolean }} */ ({}),
  $inferInsert: /** @type {{ id: string; title: string; done?: boolean }} */ ({}),
};

const drizzleComments = {
  [Symbol.for("drizzle:Name")]: "comments",
  id: { primary: true },
  todoId: { primary: false },
  body: { primary: false },
  $inferSelect: /** @type {{ id: string; todoId: string; body: string }} */ ({}),
};

const todos = tableFromDrizzle(drizzleTodos);
const comments = tableFromDrizzle(drizzleComments);

const todosWithComments = defineView({
  name: "todosWithComments",
  tables: { todos, comments },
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

// 2. Open a real SQLite database (in-memory here; pass a file path for on-disk persistence)
const sqlite = new DatabaseSync(":memory:");
sqlite.exec(`
  CREATE TABLE todos (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    done INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE comments (
    id TEXT PRIMARY KEY,
    todoId TEXT NOT NULL REFERENCES todos(id) ON DELETE CASCADE,
    body TEXT NOT NULL
  );
`);

const insertTodoSql = sqlite.prepare("INSERT INTO todos (id, title, done) VALUES (?, ?, ?)");
const updateTodoSql = sqlite.prepare("UPDATE todos SET title = ?, done = ? WHERE id = ?");
const deleteTodoSql = sqlite.prepare("DELETE FROM todos WHERE id = ?");
const insertCommentSql = sqlite.prepare("INSERT INTO comments (id, todoId, body) VALUES (?, ?, ?)");

// Seed SQLite directly
insertTodoSql.run("t1", "Back @doeixd/uivm with SQLite", 0);
insertTodoSql.run("t2", "Translate loadSubset to SQL", 1);
insertCommentSql.run("c1", "t1", "Persisted in node:sqlite!");

// 3. Demonstrate drizzleLoadSubset -> parameterized SQLite query
const ALLOWED_COLS = new Set(["id", "title", "done"]);
function queryTodosFromSqlite(loadSubsetOptions) {
  const plan = drizzleLoadSubset(loadSubsetOptions);
  const clauses = [];
  const bindings = [];
  for (const f of plan.filters) {
    const col = String(f.field.at(-1));
    if (!ALLOWED_COLS.has(col)) throw new Error(`Disallowed column ${col}`);
    if (f.operator === "eq") {
      clauses.push(`${col} = ?`);
      bindings.push(typeof f.value === "boolean" ? (f.value ? 1 : 0) : f.value);
    }
  }
  const whereSql = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const orderSql = plan.sorts.length
    ? `ORDER BY ${plan.sorts
        .map((s) => {
          const col = String(s.field.at(-1));
          if (!ALLOWED_COLS.has(col)) throw new Error(`Disallowed sort column ${col}`);
          return `${col} ${s.direction.toUpperCase()}`;
        })
        .join(", ")}`
    : "ORDER BY id ASC";
  const limitSql = plan.limit !== undefined ? `LIMIT ${Number(plan.limit)}` : "";
  const sql = `SELECT id, title, done FROM todos ${whereSql} ${orderSql} ${limitSql}`;
  return sqlite
    .prepare(sql)
    .all(...bindings)
    .map((r) => ({ id: r.id, title: r.title, done: Boolean(r.done) }));
}

const openRows = queryTodosFromSqlite({
  where: new IR.Func("eq", [new IR.PropRef(["todos", "done"], "todos"), new IR.Value(false)]),
  limit: 10,
});
console.log("[1] drizzleLoadSubset -> SQLite open todos:", openRows);

// Helper to hydrate server from SQLite and persist client mutations durably
function startSqliteBackedServer(serverTransport) {
  const initialTodos = queryTodosFromSqlite(undefined);
  const initialComments = sqlite
    .prepare("SELECT id, todoId, body FROM comments ORDER BY id ASC")
    .all()
    .map((r) => ({ id: r.id, todoId: r.todoId, body: r.body }));

  // Intercept client mutate messages to persist to SQLite atomically
  const persistedTransport = {
    send: (msg) => serverTransport.send(msg),
    onMessage: (listener) =>
      serverTransport.onMessage((msg) => {
        if (msg?.type === "mutate" && msg.table === "todos") {
          if (msg.op === "insert") {
            insertTodoSql.run(msg.row.id, msg.row.title, msg.row.done ? 1 : 0);
          } else if (msg.op === "update") {
            updateTodoSql.run(msg.row.title, msg.row.done ? 1 : 0, msg.key);
          } else if (msg.op === "delete") {
            deleteTodoSql.run(msg.key);
          }
        }
        listener(msg);
      }),
  };

  return createServer({
    transport: persistedTransport,
    views: [todosWithComments],
    tables: [todos, comments],
    initialData: { todos: initialTodos, comments: initialComments },
  });
}

// 4. First server session: client mutates optimistically and persists to SQLite
const transport1 = createInMemoryTransport();
const server1 = startSqliteBackedServer(transport1.server);
const client1 = createClient({ transport: transport1.client, views: [todosWithComments] });
const m1 = client1.mount(todosWithComments);
await transport1.idle();
console.log("[2] Initial live rows from SQLite:", m1.rows.keys());

const tx1 = client1.tx.update(todos, "t1", (r) => ({ ...r, done: true }));
const tx2 = client1.tx.insert(todos, { id: "t3", title: "Persisted across restart", done: false });
await Promise.all([tx1.when("settled"), tx2.when("settled")]);
await transport1.idle();

m1.dispose();
client1.dispose();
server1.close();

// 5. Second server session (fresh restart reading directly from SQLite!)
const transport2 = createInMemoryTransport();
const server2 = startSqliteBackedServer(transport2.server);
const ssrSnap = dehydrateCut(server2, todosWithComments);
console.log(
  "[3] After server restart, SQLite snapshot:",
  ssrSnap.tables.todos.map((t) => `${t.id}:${t.done ? "done" : "open"}`),
);

const client2 = createClient({ transport: transport2.client, views: [todosWithComments] });
const m2 = client2.mount(todosWithComments);
await transport2.idle();
const t1 = m2.rows.get("t1");
console.log(
  "[4] Fresh client verified persisted state:",
  m2.rows.keys(),
  "| t1.done =",
  AsyncResult.isSuccess(t1) && t1.value.done,
  "| t1.comments =",
  AsyncResult.isSuccess(t1) && t1.value.comments.keys(),
);

m2.dispose();
client2.dispose();
server2.close();
sqlite.close();
