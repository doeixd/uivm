# Transports, Security (RLS & Validation), Persistence & Observability

## 1. Transports

Every transport implements the minimal `Transport` interface:
```ts
interface Transport {
  send(message: ClientMessage | ServerMessage): void;
  onMessage(listener: (message: any) => void): () => void;
  readonly status?: "idle" | "connecting" | "open" | "reconnecting" | "closed" | "error";
  readonly lastWatermark?: bigint;
}
```
All wire transports default to `defaultSocketCodec`, which encodes/decodes `ServerMessage` `DeltaFrame`s via Effect `Schema` (`stringifyDeltaFrame` / `parseDeltaFrame` / `decodeDeltaFrame`) so `bigint` watermarks and `Ivm*Error` classes survive JSON intact.

### In-Memory Transport (Tests & Demos)
```ts
import { createInMemoryTransport } from "@doeixd/uivm/client"; // also on /server

const transport = createInMemoryTransport();
// Pass transport.server to createServer, transport.client to createClient.
// Delivers asynchronously via microtask mailboxes so optimistic states are observable.
await transport.idle(); // waits for both mailboxes + TanStack DB tx finalization to settle
```

### WebSocket Adapter (`createTransportFromSocket`)
```ts
import { createTransportFromSocket } from "@doeixd/uivm/client"; // also on /server

const transport = createTransportFromSocket(ws); // any SocketLike (browser WebSocket or ws)
// Exposes `transport.status` and `transport.lastWatermark`.
```

### Server-Sent Events + Control POST (`createSseTransportHandler` & `createSseTransport`)
Web Standard `Request -> Response` handler (works in Node, Deno, Bun, Cloudflare Workers, Next/Hono/SvelteKit routes) paired with a browser client:

```ts
// Server (@doeixd/uivm/server):
import { createServer, createSseTransportHandler } from "@doeixd/uivm/server";

const sse = createSseTransportHandler({
  maxQueueSize: 1000,         // per-connection & backlog cap (default: 1000; slow clients closed)
  maxBodyBytes: 1_048_576,    // control POST limit in bytes (default: 1 MiB -> HTTP 413)
  heartbeatMs: 30_000,        // `: heartbeat\n\n` keepalive (default: 30_000)
  cors: "https://app.example",// `true` -> "*", or explicit origin string (handles OPTIONS 204)
  onConnect: ({ lastWatermark }) => { /* optional resume hook */ },
});
const server = createServer({ transport: sse.serverTransport, views, tables });

// Route handler: `sse.handle(req)` dispatches GET (SSE), POST (control), OPTIONS (CORS), else 405.
// Or mount `sse.GET(req)` and `sse.POST(req)` separately.
// Call `sse.close()` on shutdown.

// Client (@doeixd/uivm/client):
import { createSseTransport } from "@doeixd/uivm/client";

const transport = createSseTransport({
  url: "/api/uivm/events",
  controlUrl: "/api/uivm/control", // defaults to `url`
  withCredentials: true,
  headers: { authorization: "Bearer ..." },
  reconnect: true,                 // exponential backoff (default: true)
  reconnectDelayMs: 500,           // initial delay (default: 500ms)
  maxReconnectDelayMs: 30_000,     // cap (default: 30s)
  reconnectOnVisible: true,        // auto-resync/reconnect after laptop sleep/tab hide (default: true in browser)
  staleAfterMs: 15_000,            // hidden threshold before visibility resync (default: 15_000)
  onError: (err, kind) => { /* kind: "sse" | "send" | "decode" */ },
});
// Automatically tracks `lastWatermark` (from `Last-Event-ID` & frames) and appends
// `?lastWatermark=<n>` on reconnect. Exposes `onStatusChange`, `reconnect()`, `close()`.
```

### Effect RPC Transport (`@doeixd/uivm/rpc`)
Optional subpath so core browser bundles never pay for `effect/rpc` unless opted in. Supports every Effect RPC protocol layer (`layerProtocolSocket`, `layerProtocolHttp`, `layerProtocolWorker`, `RpcTest.makeClient`) and serializer (`layerJson`, `layerNdjson`, `layerSchemaBinary`):

```ts
import {
  IvmRpcGroup,
  createRpcServerBridge,
  createTransportFromRpcClient,
} from "@doeixd/uivm/rpc";
import { createServer } from "@doeixd/uivm/server";
import { createClient } from "@doeixd/uivm/client";

// Server:
const bridge = createRpcServerBridge();
const server = createServer({ transport: bridge.serverTransport, views, tables });
// Provide `bridge.handlersLayer` to `RpcServer.layer(IvmRpcGroup)` or `RpcTest.makeClient(IvmRpcGroup)`.
// RPC names in IvmRpcGroup: "uivm.subscribe" (stream), "uivm.updateParams", "uivm.unsubscribe",
// "uivm.mutate", "uivm.mutateBatch".

// Client:
const transport = createTransportFromRpcClient(rpcClient, { onError: console.error });
const client = createClient({ transport, views });
// Call `await transport.close()` on shutdown to interrupt active cut fibers.
```

---

## 2. Offline Queue & Multi-Tab Sync (`@doeixd/uivm/client`)

### Offline Mutation Queue (`createOfflineTransport`)
Wraps any `Transport` (especially `createSseTransport` or WebSocket) to buffer mutations offline and replay them in strict FIFO order on reconnect:

```ts
import { createOfflineTransport } from "@doeixd/uivm/client";

const offline = createOfflineTransport(baseTransport, {
  storage: window.localStorage,        // optional StorageLike persistence
  storageKey: "uivm:offline-queue",    // default
  resubscribeOnReconnect: true,        // re-sends active `subscribe` cuts on reconnect
  retryUnackedOnDrop: true,            // moves in-flight unacked mutations to front on drop
  maxQueueSize: 500,                   // default: 500
  autoDetectOnline: true,              // default true in browser when initialOnline omitted (auto-hooks window online/offline!)
  initialOnline: navigator.onLine,     // optional explicit starting state
});

// Offline action safety: non-idempotent `defineAction` calls reject immediately with `IvmOfflineError`
// when offline (never queued); actions marked `{ idempotent: true }` queue FIFO and replay on reconnect!

offline.queuedCount();
offline.queuedMutations();
offline.flushQueue();
const unsubQ = offline.onQueueChange((count) => console.log("queued:", count));
const unsubS = offline.onStatusChange((status) => console.log("status:", status));
// Note: `client.status()` (`online`, `queuedMutations`, `pendingMutations`, `activeCuts`, `watermark`)
// automatically wires to `offline.onStatusChange` & `offline.onQueueChange` with zero manual glue!
```
- **Guaranteed FIFO + Idempotency:** `createOfflineTransport` never bypasses a non-empty queue, and `createServer` caches the last 512 `@ack` frames by `clientSeq` so replaying an already-committed mutation after a dropped ack returns the cached ack without throwing `IvmConflictError`.

### Multi-Tab Local Sync (`attachBroadcastSync` & Declarative `broadcast` / `persist` Traits)
Mark local tables/singletons declaratively with `persist: true | "<key>"` and/or `broadcast: true`, and `db.createClient({ persist, broadcast })` wires and tears them down automatically on `client.dispose()`. Or attach manually:
```ts
import { attachBroadcastSync } from "@doeixd/uivm/client";

const sync = attachBroadcastSync(client, {
  channelName: "uivm:local", // default
  // Optional subset; when omitted, automatically syncs local tables marked `broadcast: true`
  // (falling back to all local tables only if none declared `broadcast: true`).
  tables: [theme],
});
sync.close();
```

### Multi-Tab Shared Upstream Connection (`createBroadcastTabTransport`)
Eliminates duplicate SSE/WebSocket connections across browser tabs by multiplexing follower tabs through one leader tab:
```ts
import { createBroadcastTabTransport } from "@doeixd/uivm/client";

// Leader tab (owns the real upstream SSE/WS transport):
const leaderTransport = createBroadcastTabTransport({
  role: "leader",
  upstream: sseTransport,
  channelName: "uivm:transport",
});

// Follower tab (0 extra server connections; leader namespaces cutIds & clientSeqs):
const followerTransport = createBroadcastTabTransport({
  role: "follower",
  channelName: "uivm:transport",
});
// On follower tab close, `followerTransport.close()` sends a `bye` packet so the leader
// unsubscribes all of that follower's upstream cuts cleanly.
```

---

## 3. Security: RLS `scope`, `authorize`, Validation & Backpressure

### Read-Side Row-Level Security (`scope`)
Configure per-table (`table("todos", { scope })`) and/or server-wide (`createServer({ session, scope })`):

```ts
const todos = table<Todo>("todos", {
  key: "id",
  scope: ({ session }) => {
    const tenantId = (session as { tenantId?: string } | undefined)?.tenantId;
    return (row) => row.tenantId === tenantId;
  },
});

const server = createServer({
  transport,
  views: [projectTodos],
  tables: [todos],
  session: { tenantId: "acme", role: "member" },
  // Optional server-wide scope applied in addition to table scopes:
  scope: ({ table, session }) => (row) => row.tenantId === (session as any)?.tenantId,
});
```
- **Applied BEFORE `limit`:** Root cuts inject `scope` as a `rootFilter` (`fnWhere`) inside the root live query before `orderBy`/`limit`, preventing cross-tenant page starvation.
- **Applies everywhere:** Enforced on root rows, side joins, nested `include()` children, AND `dehydrateCut(server, view, params, { session })` SSR snapshots.

### Write Authorization (`authorize`) & Validation (`schema` / `validate`)
Execution order on every mutation:
1. **`authorize`** (table `authorize` AND server `config.authorize`) — short-circuits *before* validation or state access with `IvmAuthError`.
   - Client wire mutations support `boolean | Promise<boolean>`.
   - Direct synchronous `server.insert/update/delete` only allows synchronous `authorize` (throwing if a Promise is returned).
2. **`cleanRow`** — strips `$*` virtual keys and prototype-pollution keys (`__proto__`, `constructor`, `prototype`); `sanitizeParams` does the same for cut params.
3. **Standard Schema v1 `schema`** (e.g. Effect `Schema.toStandardSchemaV1(...)`, Zod, Valibot, ArkType) — runs synchronously; issues map to `IvmValidationError`.
4. **`validate(row)`** — optional sync validator (`false`, non-empty `string`, `ValidationIssue[]`, or throw → `IvmValidationError` with structured field `issues`).
5. **Key integrity & existence checks** — duplicate insert → `IvmConflictError`; missing update/delete → `IvmNotFoundError`; validated key mismatch → `IvmValidationError`.

### Session Switch & Logout Hygiene (`client.resetSession`)
Evicts all warm BFCache cuts, clears hydration/mirror caches, optionally wipes or re-prefixes persisted local tables (`persistLocalTable` `storagePrefix`), and resubscribes active cuts under the new session:
```ts
client.resetSession({
  clearLocal: { keep: [theme] },    // wipe user-scoped local tables, keep theme preference
  storagePrefix: `uivm:${userId}:`, // isolate future localStorage keys per account
});
```

### Progressively Enhanced Server Form Handler (`createFormHandler` on `@doeixd/uivm/server`)
Pair `draft.formAttrs("/api/uivm/form/issue", onSubmit)` with `createFormHandler(server, { forms })` so `<form method="post">` works even with JS disabled (`303 See Other` PRG redirect with `safeRedirectUrl` open-redirect protection, or JSON for `Accept: application/json`), reusing your table `schema`/`validate`/`authorize` or `ActionImpl` handlers directly:
```ts
import { createFormHandler } from "@doeixd/uivm/server";

const forms = createFormHandler(server, {
  basePath: "/api/uivm/form",
  getSession: (req) => readSession(req),
  forms: {
    issue: { table: issues, parse: (fields) => ({ ... }), redirectTo: "/issues" },
    invite: inviteActionImpl,
  },
});
// In your Web Standard Request router: if (forms.matches(req)) return forms.handle(req);
```

### App-Level Testing Helpers (`@doeixd/uivm/testing`)
Use `createTestApp(options)` or `resolveTestSurface(surface, options)` (`mountTestSurface` alias) to spin up an in-memory server + offline transport + client + surface in one call, toggle `setOnline(false)`, and automatically assert zero leaked cuts on `dispose({ assertClean: true })`.

### Server Backpressure
`createServer({ maxQueueSize: 1000, ... })` caps the server's outbound frame queue (default `1000`). If a slow transport overflows `maxQueueSize`, the server clears the queue and closes cleanly.

---

## 4. Persistence & Drizzle ORM (`@doeixd/uivm/drizzle`)

Zero runtime dependency on `drizzle-orm` — uses structural typing against `$inferSelect`, `$inferInsert`, `Symbol.for("drizzle:Name")`, and column `.primary === true`:

```ts
import {
  tableFromDrizzle,
  drizzleWhereAst,
  drizzleOrderBy,
  drizzleLoadSubset,
} from "@doeixd/uivm/drizzle";

// Infers Row ($inferSelect), InputRow ($inferInsert), table name, and primary key:
const todos = tableFromDrizzle(pgTodos, {
  // Optional overrides: name, keyColumn, schema, validate, authorize, scope
});

// Translate TanStack DB query expressions / loadSubset options into Drizzle-friendly ASTs:
const whereAst = drizzleWhereAst(expr);       // { op, args }
const sorts = drizzleOrderBy(orderByExpr);    // ParsedOrderBy[]
const plan = drizzleLoadSubset(loadOptions);  // { filters, sorts, limit? }
```
To persist server mutations automatically inside real SQL transactions, pass `createDrizzlePersistence(db, bindings, { eq })` to `createServer({ persistence })`:

```ts
import { createDrizzlePersistence } from "@doeixd/uivm/drizzle";
import { createServer, createPostgresPubSub } from "@doeixd/uivm/server";
import { eq, inArray, and } from "drizzle-orm";

const persistence = createDrizzlePersistence(db, { todos: pgTodos }, { eq, inArray, and });

const server = createServer({
  transport,
  views: [projectTodos],
  tables: [todos],
  persistence,                       // runs tx.batch inside db.transaction(), rolls back memory on SQL errors
  subsetIdleTtlMs: 60_000,           // lazy `loadSubset` on subscribe + idle RAM eviction when activeCuts === 0
  pubsub: createPostgresPubSub(pg),  // or createRedisPubSub(pub, sub) / createMemoryPubSub()
});
```

### Live Pagination, Ephemeral Presence, Auth Refresh & Undo/Redo
- **Incremental top-K pagination:** `mounted.loadMore(25)` sends `setLimit` and expands a `.limit(K)` server cut in place (emitting only `+1` deltas for newly revealed rows without retracting existing rows).
- **Ephemeral Presence:** `const room = client.presence("issue:i1", { user: "Ada" })` (`peers()`, `set(partial)`, `subscribe(fn)`, `leave()`) multiplexes live presence over the existing transport without touching SQL or bumping LSN.
- **Auth refresh & sleeping-client `@resync`:** Pass `onAuthExpired: async (status) => ({ Authorization: "Bearer ..." })` to `createSseTransport`; pass `maxHistoryFrames` to `createSseTransportHandler` so clients reconnecting past retention automatically receive `@resync` and re-subscribe cleanly.
- **Undo/Redo & remote conflict detection:** `createUndoHistory(client, { maxDepth, onConflict })` exposes reversible `insert`/`patch`/`delete`/`undo`/`redo` plus `trackEditing(table, key, baseRow, checkCurrentRow)`.
- **Effect Schema v4:** Raw callable Effect v4 `Schema.Struct(...)` schemas can be passed directly to `table(..., { schema })` / `tableFromDrizzle(..., { schema })` and validated synchronously on the client via `validateTableRow(table, candidate)` (emitting structured `ValidationIssue[]` on `IvmValidationError.issues`).

---

## 5. Testing (`@doeixd/uivm/testing`) & Observability

### Zero-Production-Cost Test Harness
```ts
import { createMemoryHarness, fixture, type ViewRow } from "@doeixd/uivm/testing";

const h = createMemoryHarness({
  views: [projectTodos],
  tables: [todos, comments],
  initialData: { todos: [{ id: "t1", projectId: "p1", title: "Test", done: false }] },
  localData: { route: [{ id: "active", projectId: "p1" }] },
  server: { session: { tenantId: "acme" } }, // optional extra ServerConfig
  client: { onEvent: (e) => events.push(e) }, // optional extra ClientConfig
});

const mounted = h.client.mount(projectTodos);
await h.flush(); // drains transport + settles optimistic txs

const typedRow: ViewRow<typeof projectTodos> = fixture(projectTodos, { ... });

await h.dispose(); // cleanly disposes client, server, and drains transport
```

### Observability (`onEvent`, `subscribeEvents`, `inspect()`)
- **Client:** Pass `onEvent: (event: ClientDevEvent) => void` to `createClient`, or attach dynamically via `client.subscribeEvents(listener)`. Event types: `"cut:mount"`, `"cut:dispose"`, `"cut:params"`, `"cut:frame"`, `"mutation:send"`, `"mutation:ack"`.
- **Client snapshot:** `client.inspect()` returns `{ lastWatermark, activeCuts, pendingMutations, localTables, preloadCount }`.
- **Server:** Pass `onEvent: (event: ServerDevEvent) => void` to `createServer`. Event types: `"cut:subscribe"`, `"cut:updateParams"`, `"cut:unsubscribe"`, `"frame:send"`, `"mutation"`.
- **Server snapshot:** `server.inspect()` returns `{ lsn, subscribeCount, frameCount, activeCuts, tables }`; `server.stats()` returns `{ subscribeCount, activeCuts, lsn, frameCount }`.
