/**
 * Modern Node HTTP server exposing `@doeixd/uivm` v0.3.3+ over:
 *   - GET  /api/uivm/events     (Server-Sent Events DeltaFrame stream + heartbeats)
 *   - POST /api/uivm/control    (subscribe / updateParams / mutate)
 *   - POST /api/uivm/form/todo  (progressive-enhancement HTML form & JSON POST)
 *
 * Uses `createUivmHandler` + `startNodeServer` — zero manual Node `req`/`res`
 * Web Stream boilerplate, with built-in CORS and graceful `SIGINT`/`SIGTERM` shutdown.
 *
 * Run with: node examples/sse-server/server.mjs
 */
import { createId, defineDb, server as serverTable, view } from "@doeixd/uivm/client";
import { createServer, createUivmHandler } from "@doeixd/uivm/server";
import { startNodeServer } from "@doeixd/uivm/node";

// 1. Declarative schema with client/server defaults & validation
const db = defineDb({
  todos: serverTable({
    key: "id",
    defaultId: createId,
    defaults: { done: false },
    validate: (row) => typeof row.title === "string" && row.title.trim().length > 0,
  }),
});

// 2. Unified relational view
const allTodos = view("allTodos", {
  from: { todos: db.todos },
  query: (q, t) =>
    q
      .from({ todos: t.todos })
      .select(({ todos: todo }) => ({
        id: todo.id,
        title: todo.title,
        done: todo.done,
      }))
      .orderBy(({ todos: todo }) => todo.id),
});

// 3. Boot UIVM server + unified Web Standard handler
const ivmServer = createServer({
  views: [allTodos],
  tables: db,
  initialData: {
    todos: [
      { id: "t1", title: "Stream DeltaFrames over SSE", done: false },
      { id: "t2", title: "Resume from Last-Event-ID watermark", done: false },
    ],
  },
});

const handler = createUivmHandler({
  server: ivmServer,
  sse: { maxQueueSize: 1000, heartbeatMs: 15_000 },
  cors: true,
  forms: {
    todo: { table: db.todos },
  },
});

// 4. Start production Node HTTP server with built-in graceful SIGINT/SIGTERM shutdown
const port = Number(process.env.PORT ?? 3456);
const { url } = await startNodeServer({
  handler,
  port,
  onClose: () => {
    ivmServer.close();
  },
});

console.log(`@doeixd/uivm SSE server listening on ${url}`);
console.log(`  GET  ${url}/api/uivm/events     (SSE DeltaFrame stream)`);
console.log(`  POST ${url}/api/uivm/control    (subscribe / updateParams / mutate)`);
console.log(`  POST ${url}/api/uivm/form/todo  (progressive-enhancement form / JSON POST)`);
