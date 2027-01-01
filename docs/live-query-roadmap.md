# Plan the cheapest safe path to a live screen

**Proposed follow-up to [atomic writes, automatic demand and reusable reads](atomic-and-adaptive-roadmap.md).** The API sketches, protocol names and targets below are design proposals. The linked guides describe working features.

A developer should be able to ask for an issue once and let UIVM decide which data to show, which work to share, and which bytes still need to cross the network. The same decisions should be visible in DevTools and reproducible under test.

**First checkpoint on main.** [Passive read decisions and navigation traces](read-tracing.md) cover the initial observation work in PRs 10 and 11. The [Pulse traces](read-tracing.md#one-confirmed-hit-and-one-slow-step) compare a confirmed hit and a pending preload. The planner reports recommendations only. PR 12 now keeps detail warming continuous across sibling navigation. Compatible adjacent requests can share an in-flight batch. General planner-driven grouping, window expansion and cross-layer timing remain proposed.

## Start with a failing journey

On Pulse, open issue 42, hover Next, step to 43, step back, refresh, then change workspace. Run with a two-second API delay. Use a fixture that also deletes a comment, reorders two issues and revokes access while a response is in flight.

| Moment | Expected behavior |
| --- | --- |
| 42 opens | Show permitted fields immediately. Reuse a confirmed detail or promote a compatible request. Reserve foreground capacity for missing work. |
| Hover Next | Raise 43's existing interest. Keep nearby 39–41 and 44–45 eligible. |
| 43 opens | Move the center of the range. Keep useful work on 42 and 44. Add 46 without restarting the project sweep. |
| Back to 42 | Adopt the retained live result with no artificial delay. Apply the comment removal even if the route was parked. |
| Refresh | Restore an eligible local preview while the network confirms the route. Resume from a valid checkpoint or replace it with a fresh snapshot. |
| Workspace or access changes | Fence old callbacks before the next render. Clear prior previews, leases and learned history. Recheck access on the server. |

The [initial Pulse comparison](navigation-warming.md#pulse-browser-comparison) found a 31 ms median and 1,798 ms slowest editable step with fixed warming at 2 s delay. Four steps per session are too few to explain the tail. Instrument the journey before changing the default policy.

## Delivery sequence

Use the [Pulse latency plan](pulse-latency-plan.md) for the two-second delay scenarios, parallel workstreams, and rollout criteria. The PR numbers below identify shared contracts. Pulse sequences smaller portions of them by user journey.

After the baseline, develop read decisions (11–13), scheduling (12–13) and the single-row queue from 19 in parallel. Use the explicit dependency graph from 17 to test one bounded route bundle before compiler inference. Keep full workspace synchronization experimental until it beats bounded demand at the same resource limits. Durable writes still require the storage and recovery work in 14–16.

Continue the [first nine PRs](atomic-and-adaptive-roadmap.md). Each row is a reviewable change with a fallback. Work in the same phase can run in parallel once its dependencies are available.

| Phase | PR | Deliverable | Depends on | Exit test |
| --- | --- | --- | --- | --- |
| 1 | 10 | Navigation traces and a deterministic replay harness | Existing scheduler events | Explain every wait in the journey and reproduce it with a fake clock |
| 1 | 11 | Shared coverage decision in observation mode | Existing coverage index | Compare decisions to exact execution with no extra subscriptions |
| 1 | 12 | Continuous project warming and ownership handoff | 10, exact lookup from 11 | Step forward and back without requesting an already covered member |
| 1 | 13 | Execute safe adoption, expansion and grouping | 10–12 | Match the exact oracle through eviction, failure and reordered replies |
| 2 | 14 | Transactional storage adapter contract and quota accounting | Can start alongside 10 | Pass the same fault suite in memory and IndexedDB |
| 2 | 15 | Shared confirmed rows, manifests and tab coordination | 11, 14 | Restore overlapping routes without leaking fields |
| 2 | 16 | Revision-based resume and snapshot fallback | 13, 15 | Resume through removals and log truncation with identical results |
| 3 | 17 | Route-derived locality and compiler diagnostics | 12, 13 | Match explicit Pulse ordering and stop at scope limits |
| 3 | 18 | Progressive delivery for direct fields, then relations | 13, revision contract from 16 | No mixed revisions, even with mid-stream changes |
| 4 | 19 | Conditional writes and same-row mutation planning | Can start alongside 10 | Match serialized execution under concurrent edits |
| 4 | 20 | Transaction-wide optimistic display | 19, causal frame tracking | Never display half a transfer |
| 4 | 21 | Durable intent journal, transactional outbox and recovery | 14, 16, 19, 20 | Pass process crash, replay, failover and row recreation tests |
| Continuous | 22 | Performance and correctness gates | Start with 10 | Compare each change against fixed and disabled behavior |

**First merge boundary.** Land 10 and the read-only portion of 11 together. Publish one trace explaining a slow step and one showing a confirmed hit. Develop 14 and the pure transition evaluator in 19 independently. Keep scheduling changes behind a switch until the oracle and the trace agree.

## 1. One coverage decision for every consumer

Keep `client.coverage(view, params)` passive. Extract a pure planner around [the existing mount index](../packages/planner/src/coverage.ts). Mounts, demand, preloads and route loaders should pass it the same normalized request. One executor owns acquisition and release. Inspection calls the planner without acquiring a lease, updating recency or training the policy.

```ts
// Proposed internal result. Preview and acquisition are independent.
type ReadDecision<Row> = {
  preview?: Readonly<Partial<Row>>
  acquisition: "adopt" | "join" | "expand" | "group" | "subscribe"
  missing: readonly string[]
  reason: string
  generation: number
}
```

Build a request identity from the authority and authorization generation, schema and plan identity, typed canonical parameters, field lineage, ordering, cursor and window. Track consumer priority and deadline separately. A higher priority should promote compatible work. It should never change what a query means.

| Candidate | Required proof | Safe action |
| --- | --- | --- |
| Mounted, parked or warming exact read | Same identity, valid generation, compatible freshness and window | Adopt a confirmed cut or join its pending handle |
| Member of a live batch | Same scope and primary-key semantics, confirmed membership and complete requested relations | Borrow the member and retain its source until release |
| Overlapping ordered window | Same filter, stable total order including key tie-breaker, cursor and revision, known contiguous coverage | Slice a covered range or request the missing suffix using supported expansion |
| Several projections | Approved mapping, direct columns and common revision under the [composition rules](projection-composition.md) | Return a partial preview and offer verified fields on the exact subscription |
| Relationship or aggregate | Identical parent binding, child predicate, order, limit, null rules, grouping and complete input at one revision | Initially reuse identical materializations only. A page of children cannot prove a count or absence. |
| Stored result | Matching storage namespace, permission policy, unexpired manifest and intact rows | Read-only preview while the server validates the checkpoint |
| Unknown, stale or conflicting proof | No usable guarantee | Issue the ordinary exact request |

Index by query shape and scoped typed key. Bound candidate enumeration, initially eight per key. Maintain reverse links so changes invalidate only affected candidates. Recheck generation and source revisions when acquiring and applying. A disappearing donor triggers one full-frame retry. A confirmed empty result differs from an absent or incomplete result.

Prefer an exact live hit. Otherwise compare estimated time to usable detail, additional wire bytes and retained memory within the caller's deadline and budget. Prefer the simpler exact path on ties or unknown costs. Never wait an extra grouping interval on foreground work. Combine only already queued, compatible requests supported by the peer. A speculative owner cannot cancel a foreground owner's read.

**Correctness oracle.** Replay the same ordered data changes through a fresh exact query and the chosen plan. Compare ordered keys, values, missing versus null, relation membership, aggregates, errors and readiness at every confirmed revision. Randomize insertions before a cursor, duplicate sort keys, shared owners, policy changes, stale replies and disposal. Fail the run on one unauthorized preview or duplicate compatible physical read.

## 2. Persist confirmed data once and resume safely

Extend [incremental route persistence](route-persistence.md) and [RouteStorage](../packages/planner/src/route-storage.ts). Keep `persistRouteDeltas` and existing exact-route adapters working. A client factory convenience option should install the same binding, with one disposal path.

```ts
// Proposed opt-in. The app decides which data is safe to display locally.
const client = db.createClient({
  transport, views,
  storage: {
    adapter: indexedDBRouteStorage(),
    namespace: "pulse",
    scope: viewerScope,
    schemaVersion: 3,
    views: [projectIssues, issueDetail],
    maxBytes: 50 * 1024 * 1024,
    maxEntries: 100,
    ttlMs: 7 * 24 * 60 * 60 * 1000,
    restore: "preview",
  },
})
```

- **Namespace.** Partition by app, authority, tenant, principal, permission generation and schema. Restore only after the application establishes the current scope. Sensitive views may require online confirmation before any display. A storage key is never authorization.
- **Rows.** Key confirmed fragments by table, typed key, incarnation, revision and approved column lineage. Share only proven compatible fragments. Retain exact-route records for computed or otherwise unshareable outputs. Exclude optimistic overlays, rejected writes and secrets.
- **Manifest.** Keep ordered references, the permitted field mask, child membership, cursor boundaries, completeness, expiry and opaque checkpoint per query. Reconstruct only fields explicitly allowed by that manifest. Write row changes, tombstones, reference counts and checkpoint in one transaction.
- **Retention.** Count encoded row and manifest bytes once. Evict expired entries first, then least recently used unpinned manifests and unreferenced rows. If a write still exceeds quota, skip persistence and keep the live view usable. Never discard pending user intents to make space for previews.
- **Tabs and upgrades.** Serialize commits with a namespace generation and compare-and-swap. Broadcast invalidations after commit. Ignore stale writers after logout. Run explicit migrations transactionally or drop incompatible caches. Keep an offline journal separately recoverable during upgrades.

Use memory as the reference adapter and IndexedDB for browser transactions. Keep session/local Web Storage for small exact snapshots. Add a SQLite adapter for environments with a transactional driver. Each adapter declares capabilities. Disable shared writes or resume when the driver cannot atomically advance a checkpoint.

**Proposed `resumeV1` handshake.** Load local data concurrently with connection setup. Offer the last complete checkpoint for the exact plan. The server reauthorizes the target and validates the authority epoch, plan, parameters, retained change history and permissions. It must be able to reproduce membership changes, removals, ordering and aggregates. Replay through a fixed revision, then attach live updates without a gap. Apply the catch-up atomically. Advance the stored checkpoint only after durable commit. If history is missing or a gap appears, discard the checkpoint and request one full replacement. An old peer starts with a full snapshot. A late storage read never overwrites live data.

**Gate.** Force a crash between each storage operation, switch roles during restore, race two tabs, exhaust quota and compact the server log. Compare reload with a fresh query. On a valid checkpoint, an unchanged route transfers no row payload and one changed row transfers only the necessary changes and metadata.

## 3. Keep warming progress as the user moves

[Navigation warming](navigation-warming.md) now derives candidate scopes from route definitions. Within a binding, [the sweep](../packages/planner/src/detail-sweep.ts) keeps reservations, retries and pending work when the active key changes within the same ordered scopes. Compatible adjacent leases share a physical batch and its byte charge. Critical navigation still establishes an exact subscription. Failed reads now recheck the current index, order and coverage after backoff. The next step is to infer more of the policy from route and index declarations.

```ts
// Proposed route shorthand, compiled into the existing warming binding.
locality: {
  index: projectIssueIndex,
  detail: issueDetail,
  order: "view",
  adjacent: 3,
  expand: "outward",
  retainMs: 30 * 60_000,
  maxScopes: 3,
  maxRows: 400,
}
```

1. Infer an edge when a declared parent list supplies the scoped key for a child route's equality parameter. Require a unique mapping, a bounded source and an authorized index. Reject ambiguous keys, cycles, arbitrary loader calls and side-effecting routes. Emit a diagnostic with the missing mapping. Explicit configuration overrides inference.
2. Keep the navigation destination critical. Promote focus, touch and stepper hover immediately, then prioritize neighbors within ±3, visible items, the rest of the project and finally other permitted projects. Preserve a foreground slot. Rank adaptively only within an eligible tier.
3. Maintain queued, in-flight, confirmed, cooling-down and expired membership. Recenter by updating the difference between old and new ranges. Preserve shared batch reservations and count each physical transfer once. Release only interests that left the eligible set. Resume from confirmed coverage after interruption.
4. On reorder, recompute distance using the new index. On removal or access loss, invalidate affected members immediately. On hidden tabs or data saver, suspend optional dispatch. On return, recheck scope, TTL and budget before resuming. Bound failed retries with backoff and leave direct navigation available.

**Gate.** Hold the user on a 361-issue fixture with sufficient capacity and verify outward progression to every eligible issue. Repeat with a small budget and assert an explicit stop reason. Move the center on every response, abandon hovers, reverse direction, interrupt the network, and shrink the index mid-batch. The same key must not be rescheduled while a valid lease or confirmed result covers it.

## 4. Deliver a logical query progressively

```ts
// Proposed view option. Names refer to selected outputs.
delivery: {
  immediate: ["id", "title", "status", "assignee"],
  visible: ["description", "labels"],
  deferred: ["comments", "history"],
}
```

Start with direct scalar fields on a primary-key detail. Validate groups at build time. Require keys and all fields needed for membership, ordering and the initial render in the first group. Reject duplicates and unknown outputs. Keep unclassified outputs immediate. Add relations after proving parent and child consistency. The compiler may suggest groups from component demand, but may defer fields automatically only when access is explicitly guarded.

- **Server.** Negotiate `progressiveViewV1`. Authorize the full target and produce a manifest with generation, snapshot revision, group IDs and required fields. Send the immediate group first. Promote visible work when the owner appears and schedule deferred work within budget. Bound snapshot lifetime and queued deltas. Fall back to full delivery where a consistent snapshot is unavailable.
- **Client.** Expose a typed partial accessor and per-group status. Preserve existing `row.value()` and `ready()` semantics for complete rows. Pending, null, empty and failed are distinct. Keep a prior complete revision separate while assembling the next. Editing requires confirmed membership and every field and precondition needed by the action.
- **Races.** Buffer newer deltas behind the snapshot barrier. Drop obsolete generations, deduplicate chunks and handle out-of-order groups. A deletion or permission loss invalidates the preview immediately. On overflow or missing revision, discard incomplete groups and restart once with the full path. An optional group error keeps a valid header visible and offers retry.
- **SSR and hydration.** Serialize the same manifest and only permitted groups. Adopt matching groups on hydration and request the complement. Never persist incomplete data as a complete route.

**Gate.** Delay comments by 2 s and render a confirmed header without waiting for them. Change the title, delete a child and change permissions between groups. Assert one coherent revision per published result, correct loading/error states, no duplicate subscription after hydration and parity with full delivery.

## 5. Expand the mutation model in safe increments

Build on [atomic integer writes and mixed batches](atomic-mutations.md). Preserve the current distinct-row rule until both endpoints and the store negotiate support. Keep arithmetic, replacement and set membership separate in the type system.

```ts
// Proposed API. The version column belongs to the server.
await client.tx.batch(tx => {
  tx.change(issues, id, {
    if: { version: expectedVersion, status: "open" },
    set: { status: "closed" },
    change: { completedSteps: atomic.add(1), labels: atomic.remove("blocked") },
  })
  tx.insert(activity, { id: eventId, issueId: id, action: "closed" })
})
```

**PR 19.** Start with guarded replacement and integer addition on disjoint fields. Require explicit schema declarations for each operation. Reserve keys, versions and incarnation tokens. Reject a field assigned twice, insert/delete mixed with an edit on the same row, unsupported operators and ambiguous action order. Add set membership later only for declared unique scalar sets with defined equality, ordering and absent-member behavior.

Normalize one immutable intent per user action. Read all targets in deterministic key order under one authority. Check incarnation, version and predicates against the same pre-state, derive final rows, authorize transitions and validate cross-row constraints. Increment each changed version once. Commit all changes and the scoped receipt together. On a concurrent change, recompute from a new snapshot or return a typed conflict. Never silently turn a conditional edit into an unconditional replacement.

**PR 20.** Stage one overlay per transaction across the affected confirmed mirrors. Publish in one reactive batch only if every base and transition is known. Otherwise show pending state for the whole transaction. Rebase later intents in order after a rejection. Use per-cut causal inclusion to remove represented effects without double application. Buffer related frames until the commit boundary. A missing acknowledgement leaves the outcome uncertain. Retry the same ID within its valid horizon.

**PR 21.** Persist intent, fingerprint, scope, row incarnations, dependencies and server-issued replay deadline before promising offline durability. Never auto-replay past the receipt horizon or under changed identity. Flag those entries for reconciliation. Serialize dependent edits, allow unrelated keys to advance and elect one fenced sender across tabs. Keep the current five-minute replay limit until durable receipts support longer windows.

Write the receipt, business changes and outbox record in one database transaction. Publish committed records in order with stable IDs. Consumers deduplicate, detect gaps and request replay or resync. Require a shared transactional authority or a fenced single writer per partition. Reject cross-authority batches until a separate coordination protocol exists. Do not promise exactly-once network delivery.

**Gate.** Inject crashes before and after journal persistence, receipt claim, commit, publish, acknowledgement and cleanup. Race two tabs and two servers, restart an old leader, reconnect after expiry, delete and recreate the same key and revoke permissions. Compare settled rows and all visible intermediate states to a serialized reference. No old intent may affect a new incarnation.

## 6. Explain why a screen waited

Add a bounded, opt-in trace spanning router intent, owner, logical request, physical cut, transport, persistence, confirmation and DOM commit. Reuse existing scheduler and DevTools events. Link parent IDs across layers and measure durations on each side with local monotonic clocks. Never subtract unrelated server and client timestamps.

```text
Illustrative trace for a slow step
   0 ms   Destination selected, existing batch promoted
  12 ms   Header visible from approved projection
  14 ms   Waiting for the batch's membership confirmation
1760 ms   Frame received, two fields reused
1781 ms   Editor enabled
```

Show the critical path and parallel tasks separately. Selecting an interval should reveal the chosen plan, rejected alternatives and reasons, losing and winning owners, revision compatibility, queue delay, server time when available, bytes, cache age and remaining budget. Link a plan graph from source tables through cuts, fields and row cells to the owning component. Distinguish observed bytes from estimates and unknown costs. Do not claim a request was avoided unless a comparable baseline exists.

Use route patterns, reason codes and session-local opaque IDs. Omit row values, literal parameters, URLs and credentials. Drop expired traces, reset on identity change and avoid inspection-driven subscriptions. With tracing disabled, skip serialization and per-frame plan construction.

## 7. Make performance a release criterion

Use the same seeded data, route sequence and limits for disabled detail warming, fixed policy with observation and automatic policy. Keep sidebar warming and projection reuse constant. Record cold and warm runs separately. Compare first visible content, editable state and complete details independently.

| Scenario | Proposed acceptance criterion | Measurement |
| --- | --- | --- |
| Confirmed navigation | p95 under 16 ms in the controlled fixture | Intent to committed target DOM, with paint time reported separately |
| Already warm issue, 0 and 2 s delay | p95 under 50 ms, no delay-dependent wait | Click to enabled editor for a confirmed compatible hit |
| Rapid stepping | Improve mixed-hit p95 at equal cost or reduce bytes at equal latency | Report every step, including misses and abandoned work |
| Refresh with eligible storage | Preview appears before the delayed response | Assert order with a blocked response, measure storage and paint separately |
| Single-row mutation | Zero unrelated row notifications for an edit that preserves order and membership | Instrument keyed cells and list scans |
| Repeated navigation | Bounded cache and no surviving owners after teardown | After warmup repeat 100 cycles, check live cuts, listeners, timers and post-GC heap trend |
| Compatible simultaneous reads | One physical subscription | Count wire subscribes, adoptions, expansions and retries separately |
| Session switch | Zero reuse of old-scope data | Deliver late frames, observer callbacks and storage reads after reset |

**On each PR**, run fake-clock invariants, seeded differential tests, public type checks, old-peer fallbacks and bundle budgets. Block on correctness, duplicate work and resource-limit violations. Include slow mounts, rapid stepping, long dwell, abandoned hovers, hidden tabs, failed requests, interruption, constrained memory and session reset.

**Nightly**, run [the Pulse Chromium benchmark](../examples/fullstack-vite-plus/bench-navigation.mjs) on a pinned runner with 0 and 2 s delay. Rotate mode order, collect at least 100 steps per condition across independent sessions and include long sessions that exceed the learning threshold. Archive raw samples, environment, commit, seed, p50/p95, run-to-run spread, foreground misses, request and payload totals, expired and unclaimed members, peak retained bytes and subscriptions. Separate sampled cache estimates from heap measurements. Treat predictions as admission estimates unless the server enforces an actual response limit.

**Before changing defaults**, reproduce the improvement on three independent runs. Publish where fixed wins, require no foreground starvation and retain independent switches for adoption, storage restore, resume, progressive delivery and automatic warming. A protocol mismatch always takes the compatible full path. Unsupported mutation semantics fail before dispatch.

## Decisions to revisit with evidence

- **Retention.** Use explicit per-app budgets initially. Choose defaults only after measuring useful adoption, eviction and memory on small and large workspaces.
- **Revision history.** Start with exact-query checkpoints. Compare incremental replay cost against snapshot replacement before supporting broader resume proofs.
- **Adaptive concurrency.** Keep the configured pipeline ceiling fixed while evaluating lookahead. Change one control per experiment and require evidence that foreground latency is preserved.
- **Inference.** Ship diagnostics and explicit overrides first. Promote a compiler recommendation to a default only when its behavior matches the explicit plan under the same trace.
