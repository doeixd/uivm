# Increment a shared value without losing a click

If Alice and Bob both see 5 and send a replacement of 6, one click can be lost. With an atomic integer, each sends an addition. The server evaluates the additions against the current committed row. Two accepted clicks finish at 7.

## Declare exactly which fields can change this way

```ts
import { atomic, defineDb, server, view } from "@doeixd/uivm/client"

type Counter = { id: string; count: number; version: number }

export const db = defineDb({
  counters: server<Counter>({ key: "id", versionColumn: "version" })
    .withAtomic({ count: atomic.integer({ min: 0, max: 1_000_000, maxStep: 10 }) }),
})

export const counter = view("counter", {
  from: { counters: db.tables.counters },
  query: (q, t) => q.from({ c: t.counters })
    .select(({ c }) => ({ id: c.id, count: c.count })),
})
```

Seed a row with `{ id: "global", count: 5, version: 1 }`. Register the same schema and view on the client and server. Wait for a live subscription to negotiate `atomicAddV1` before enabling the buttons. A restored preview alone does not establish server support.

```ts
const tx = client.db.counters.increment("global", "count")
await tx.settled
```

The lower-level equivalent is `client.tx.atomic(db.tables.counters, "global", { count: atomic.add(1) })`. Use `decrement(key, "count", 2)` to subtract two. Helpers take positive magnitudes. The primitive takes a signed nonzero safe integer. Only explicitly declared fields can be incremented. Replacements that change those fields are rejected, including stale CRUD batches.

The [two-client test](../packages/solid-compiler/test/solid-compiler.test.ts) renders a compiled JSX button and a DOM helper button against the same counter. Each optimistic overlay rebases on incoming confirmed data. The live query supplies the current value. A receipt only describes the outcome of one operation.

## Move a quantity between two rows

```ts
await client.tx.batch(batch => {
  batch.atomic(db.tables.counters, "a", { count: atomic.add(-2) })
  batch.atomic(db.tables.counters, "b", { count: atomic.add(2) })
}).settled
```

All steps succeed together. A denied destination or a source below its minimum leaves both rows unchanged. A versioned row advances once per committed batch. See the [Pulse estimate transfer](../examples/fullstack-vite-plus/test/estimate-transfer.test.ts) for a SQLite example.

## Split a counter into two rows

Suppose the global counter holds five units. Move two into a new row in one transaction.

```ts
const split = client.tx.batch(batch => {
  batch.atomic(db.tables.counters, "global", { count: atomic.add(-2) })
  batch.insert(db.tables.counters, { id: "reserved", count: 2, version: 1 })
})
await split.settled
```

If `reserved` already exists, `global` stays at five. On success the live view shows three and two. If the acknowledgement is lost, retry the original transaction with `split.retry?.()` to reuse its receipt.

- Mixed batches wait for confirmation before displaying changes. Batches containing only additions keep their optimistic preview.
- Each ordinary insert, update or delete must target a distinct row, separate from every addition. Multiple additions can target the same row. Updates and deletes on versioned tables require the current version in the client mirror. A stale version rejects the entire batch.
- Use one server authority and at most 128 steps. Managed memory, synchronous SQLite and opt-in D1 advertise `atomicMixedV1`. Custom stores must implement all three operations transactionally and set `supportsMixed: true`. Include both `atomicAddV1` and `atomicMixedV1` if overriding the server capability list.
- Local tables, injected collections and offline queues cannot participate. A peer missing the capability rejects the request before sending any writes.

## Authorization, recovery and durability

For authenticated sessions configure `createServer({ ..., atomicScope: session => ... })` with a stable, server-derived identity covering both tenant and principal. Anonymous access shares an anonymous scope. Keep normal table authorization, validation and row visibility enabled. Use `authorizeAtomic({ table, key, before, after, session })` for additional transition checks such as who can decrease an estimate.

| Authority | Replay protection |
| --- | --- |
| Managed memory | Within the current server lifetime, up to 65,536 unexpired receipts. A full store rejects new work. |
| Synchronous SQLite | The transaction compares the rows read during validation and commits data and receipts together. The same database retains its identity across restarts. |
| Cloudflare D1 with `atomic: true` | A guarded D1 batch commits every change and the receipt together. The database retains its identity across Worker restarts. |
| Default D1, injected collections, or an adapter without transactional atomic support | Do not enable these controls. There is no automatic replacement-write fallback. |

The replay window is five minutes from creation, subject to server clock checks. Keep clocks synchronized. If an acknowledgement is missing after 30 seconds, the outcome is uncertain. Check `client.inspect().atomicOperations` or DevTools → State. If the operation is retryable, use `tx.retry()` on the original atomic handle. It keeps the operation ID. Calling `increment` again creates a new intent. Avoid retries across authority or session changes. After expiry, reconcile from live data. Offline replay and independent writing authorities are outside this guarantee.

A retry checks current access before returning a receipt. For example, if the first request deleted a row and the authorization rule needs its contents, the server can no longer prove access. The operation stays `uncertain` and the client must reconcile with the live view. Reissuing the write with a new ID could apply it twice.

A receipt can arrive while its data frame is still in transit. The server keeps connection-specific cut IDs separately from durable receipts for the replay window, including the allowed clock skew. A retry can then preserve the pending display until those frames arrive. The server caps this history at 65,536 entries and requests a resync when an evicted entry might be needed. The [atomic tests](../packages/planner/test/atomic.test.ts) cover delayed frames, turnover of the acknowledgement cache and SQLite restarts before commit, between commit and publication, and after publication.

## Use Cloudflare D1 with Drizzle

Declare the enabled field on the shared table. Other numeric fields, including the version, remain ordinary columns.

```ts
import { atomic, defineDb } from "@doeixd/uivm/client"
import { tableFromDrizzle } from "@doeixd/uivm/drizzle"
import { estimatesTable } from "./schema"

export const db = defineDb({
  estimates: tableFromDrizzle(estimatesTable, {
    versionColumn: "version",
    atomic: { minutes: atomic.integer({ min: 0, maxStep: 15 }) },
  }),
})
```

On the Worker, enable durable receipts and await migration before creating the server. Pass the adapter itself so the server can discover its atomic capability.

```ts
import { createD1Persistence } from "@doeixd/uivm/drizzle"
import { createServer } from "@doeixd/uivm/server"

const persistence = createD1Persistence(env.DB, { estimates: estimatesTable }, { atomic: true })
await persistence.migrate()
const server = createServer({
  transport, views, tables: db, persistence,
  initialData: await persistence.loadInitial(),
  atomicScope: session => scopeForAuthenticatedUser(session),
})
```

Keep one live server authority for each dataset. An accepted operation normally takes two D1 batches. The first reads the receipt and distinct targets. The second checks every original column, writes only changed columns, verifies all final rows and records the outcome. A concurrent change restarts validation and authorization. If D1 loses the response, a receipt probe can identify this specific attempt. A trigger that changes a validated target rolls the batch back.

Migration creates three internal tables for database identity, receipts and transaction checks. The guard table stays empty. The database binding must support transactional batches. Use small transfers that fit your D1 statement and parameter limits. See the [adapter tests](../packages/planner/test/d1-persistence.test.ts) and the [typed Pulse transfer fixture](../examples/fullstack-vite-plus/test/estimate-transfer.test.ts).

## Measure the tradeoff

Run `npm run bench:atomic` to compare SQLite increments and an append-only table with a live sum. Both start with one row and verify the final total. The script reports settlement latency, encoded message bytes, business rows, receipt JSON bytes and simulated expiry cleanup time. An append-only history is useful if each event matters. An atomic field bounds business rows but requires temporary receipts and extra message metadata.
