/**
 * Minimal Node HTTP server exposing a `@doeixd/uivm/server` cut over
 * Web Standard Server-Sent Events (GET /events) + control POST (POST /control).
 *
 * Run with: node examples/sse-server/server.mjs
 */
import http from "node:http";
import { createServer, createSseTransportHandler, defineView, table } from "@doeixd/uivm/server";

const todos = table("todos", { key: "id" });

const allTodos = defineView({
  name: "allTodos",
  tables: { todos },
  query: (q, t) =>
    q
      .from({ todos: t.todos })
      .select(({ todos: todo }) => ({ id: todo.id, title: todo.title, done: todo.done }))
      .orderBy(({ todos: todo }) => todo.id),
});

const sse = createSseTransportHandler({ maxQueueSize: 1000, heartbeatMs: 15_000, cors: true });
const ivmServer = createServer({
  transport: sse.serverTransport,
  views: [allTodos],
  tables: [todos],
  initialData: {
    todos: [
      { id: "t1", title: "Stream DeltaFrames over SSE", done: false },
      { id: "t2", title: "Resume from Last-Event-ID watermark", done: false },
    ],
  },
});

const port = Number(process.env.PORT ?? 3456);
const httpServer = http.createServer(async (req, res) => {
  const url = `http://localhost:${port}${req.url ?? "/"}`;
  const chunks = [];
  if (req.method === "POST") {
    for await (const chunk of req) chunks.push(chunk);
  }
  const webReq = new Request(url, {
    method: req.method,
    headers: req.headers,
    ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
  });

  const webRes = await sse.handle(webReq);
  res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
  if (!webRes.body) {
    res.end();
    return;
  }
  const reader = webRes.body.getReader();
  req.on("close", () => void reader.cancel());
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    res.write(value);
  }
  res.end();
});

httpServer.listen(port, () => {
  console.log(`@doeixd/uivm SSE server listening on http://localhost:${port}`);
  console.log(`  GET  http://localhost:${port}/events   (SSE DeltaFrame stream)`);
  console.log(`  POST http://localhost:${port}/control  (subscribe / updateParams / mutate)`);
});

process.on("SIGINT", () => {
  ivmServer.close();
  sse.close();
  httpServer.close();
});
