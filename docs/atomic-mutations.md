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

All steps succeed together. A denied destination or a source below its minimum leaves both rows unchanged. A versioned row advances once per committed batch. Keep atomic steps separate from CRUD batches in this release. See the [Pulse estimate transfer](../examples/fullstack-vite-plus/test/estimate-transfer.test.ts) for a SQLite example.

## Authorization, recovery and durability

For authenticated sessions configure `createServer({ ..., atomicScope: session => ... })` with a stable, server-derived identity covering both tenant and principal. Anonymous access shares an anonymous scope. Keep normal table authorization, validation and row visibility enabled. Use `authorizeAtomic({ table, key, before, after, session })` for additional transition checks such as who can decrease an estimate.

| Authority | Replay protection |
| --- | --- |
| Managed memory | Within the current server lifetime, up to 65,536 unexpired receipts. A full store rejects new work. |
| Synchronous SQLite | The transaction compares the rows read during validation and commits data and receipts together. The same database retains its identity across restarts. |
| D1, injected collections, or an adapter without transactional atomic support | Do not enable these controls. There is no automatic replacement-write fallback. |

The replay window is five minutes from creation, subject to server clock checks. Keep clocks synchronized. If an acknowledgement is missing after 30 seconds, the outcome is uncertain. Check `client.inspect().atomicOperations` or DevTools → State. If the operation is retryable, use `tx.retry()` on the original atomic handle. It keeps the operation ID. Calling `increment` again creates a new intent. Avoid retries across authority or session changes. After expiry, reconcile from live data. Offline replay and independent writing authorities are outside this guarantee.

## Measure the tradeoff

Run `npm run bench:atomic` to compare SQLite increments and an append-only table with a live sum. Both start with one row and verify the final total. The script reports settlement latency, encoded message bytes, business rows, receipt JSON bytes and simulated expiry cleanup time. An append-only history is useful if each event matters. An atomic field bounds business rows but requires temporary receipts and extra message metadata.
