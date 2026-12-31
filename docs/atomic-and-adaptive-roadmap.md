# Atomic writes, automatic demand, and reusable reads

**Roadmap after v0.9.0.** See [RFC #3](https://github.com/doeixd/uivm/issues/3). The first implementation covers [atomic integers](atomic-mutations.md), [component demand](component-demand.md), [projection composition](projection-composition.md) and [adaptive sweeps](navigation-warming.md#tune-speculative-detail-loading). Those guides describe current support. The gates below also include longer-term targets, especially multi-authority recovery and default rollout.

| Order | Developer-visible outcome | Dependency |
| --- | --- | --- |
| 1. Atomic field mutations | Two people can increment the same counter without losing an accepted click | Negotiated operation support and a commit authority |
| 2. Automatic demand | Opening, hiding and leaving a screen changes its share of scheduled work | Shared ownership and reliable attribution of work |
| 3. Projection composition | A detail page can show fields from several confirmed reads and request a smaller first frame | Field provenance, compatible revisions and overlay isolation |
| 4. Adaptive warming | `warm: "auto"` chooses how much additional work to start within an app's limits | Demand outcomes, measured transfer costs and coverage |

Start the demand instrumentation and projection compatibility tests in parallel with the counter fixture. Keep the scheduler independent of the mutation protocol. Composition can ship before lifecycle integration if it passes its own correctness tests. Run adaptive decisions in observation mode until both read paths report trustworthy outcomes.

## Next implementation phases

[PRs 10–22 and the live-query design](live-query-roadmap.md) extend this roadmap with one coverage planner, continuous warming, shared persistent storage, resumable reads, progressive delivery, conditional and offline writes, navigation diagnostics and performance gates. Start with the [Pulse journey and delivery sequence](live-query-roadmap.md#delivery-sequence). The seven workstreams include dependencies, fallback behavior and acceptance tests.

## Implementation status on main

| Area | Available now | Rollout limit |
| --- | --- | --- |
| Atomic writes | Single-row additions and [mixed transactions](atomic-mutations.md#split-a-counter-into-two-rows), retry receipts, transition checks and recovery tests for SQLite | One live authority. Ordinary edits must use distinct rows. No offline replay. |
| Component demand | [Solid and h ownership](component-demand.md), priority changes, cancellation, shared visibility and exact foreground reuse | Opt in and supply a ref for viewport state. Overlapping critical scopes share priority until readiness or final release. |
| Composition | [Read-only previews, column aliases and first-frame complements](projection-composition.md) with measured offer costs | Public direct columns on one table with a shared confirmed snapshot. Exact subscriptions still establish membership. |
| Adaptive warming | [Observation and automatic policies](navigation-warming.md#tune-speculative-detail-loading), distance ranking, lookahead, measured batch sizes, byte reservations, cancellation and rate limits | Pulse keeps fixed ordering. The scheduler caps concurrency. Predicted bytes cannot enforce a strict response limit. |

The sections below describe the design and acceptance criteria. Keep the deferred guarantees separate from current API support.

## 1. Make increments reliable first

The existing ordered mutation path and recent acknowledgement cache in [server.ts](../packages/planner/src/server.ts) can coordinate one process. A retry after cache eviction or a restart needs a durable record of the original outcome. Existing `tx.batch` groups edits, but sending two replacements computed from the same old value can still lose a click.

```ts
const db = defineDb({
  counters: server<{ id: string, count: number }>({ key: "id" })
    .withAtomic({ count: atomic.integer({ min: 0, max: 1_000_000, maxStep: 10 }) }),
})

// Primitive behind client.db.counters.increment("global", "count")
const tx = client.tx.atomic(db.tables.counters, "global", {
  count: atomic.add(1),
})
await tx.settled
```

### PR 1 — A two-client counter and an in-memory authority

- Add the failing fixture with `createMultiClientTestApp`. Render the same view in Solid JSX and `h`. Type-test enabled numeric fields beside ordinary numeric fields, keys and version columns.
- Carry explicit operation permissions from the declaration through generated types. Negotiate `atomicAddV1` and a replay horizon. Unsupported peers fail before sending. Protect atomic-only fields against replacements from older clients, including batch updates.
- Give each user intent a stable operation ID independent of connection and transport sequence. Scope receipts by authenticated principal and tenant. Reject ID reuse with a different operation. Check permissions on replay and avoid disclosing a historical row.
- In the ordered server path, validate the current row, allowed step, safe integer arithmetic, final bounds and transition authorization. Update the version once per changed row. Emit canonical changes only after commit. Advertise the in-memory lifetime explicitly and reject retries whose outcome can no longer be proven.

**Gate.** From 5, two increments finish at 7, even after a lost response and retry. In a fresh run, 100 increments per client finish at 205. At 1 with a minimum of 0, two decrements yield one acceptance and one rejection. Verify invalid operations publish no changes.

### PR 2 — Optimism and settlement

Keep a confirmed source row and an ordered set of outstanding intents in [client.ts](../packages/planner/src/client.ts). Apply each intent once to the source and let queries recompute derived results. A missing base shows pending state. Never assume zero. Persist only confirmed rows in route and collection mirrors.

Use causal inclusion information on frames and recovery snapshots. An acknowledgement settles an operation's outcome, while frame inclusion determines whether its overlay still contributes to the display. A receipt must never replace a newer row. Show operation ID, pending, committed, rejected or uncertain outcome and retry eligibility in DevTools.

| Event | Confirmed | Unrepresented local edits | Display |
| --- | ---: | --- | ---: |
| Two local clicks | 5 | A +1, B +1 | 7 |
| A remote click arrives | 6 | A +1, B +1 | 8 |
| A is included in a frame | 7 | B +1 | 8 |
| A's acknowledgement repeats | 7 | B +1 | 8 |
| B is rejected | 7 | None | 7 |

**Gate.** Assert every visible value and pending count under both arrival orders, coalesced frames, retries, filtered-out rows, unmounts and resync. A timeout leaves an uncertain outcome until resolved. Replaying the same ID must never create a second click.

### PR 3 — Durable batches and Pulse

Extend the persistence contract in [drizzle.ts](../packages/planner/src/drizzle.ts) with an optional transactional commit. Claim the receipt, read authoritative state, validate all rows in deterministic order, write changes and finalize the receipt in one SQLite transaction. A duplicate returns the original outcome without replaying changes. Persist terminal business rejections consistently. Expose mixed CRUD and atomic batches only on adapters that commit both together.

Test a 15-minute estimate transfer between two Pulse issues. A rejected destination must leave both estimates unchanged. Keep comment counts derived from comments. Add crash injection before commit, after commit before broadcast and after broadcast before acknowledgement. Restart, exceed the fast cache, race two connections, delete and recreate a target, and test expiration. Compare randomized histories to a serialized reference.

**Release gate.** Publish a capability matrix for memory, SQLite and the actual Pulse Worker adapter. Do not assume D1 has the SQLite adapter's transaction semantics. Defer offline replay and multiple authorities until session scope, row incarnation, replay expiry, durable recovery and an outbox are tested. Measure contention, receipt storage and cleanup cost.

## 2. Propagate demand from the component to the scheduler

Build on [shared demand](navigation-warming.md), [Solid hooks](../packages/dom/src/solid.ts) and [the scheduler](../packages/planner/src/scheduler.ts). A mount already owns a live read. Give that owner a priority and lifetime instead of creating a second preload for the same query.

```tsx
// Opt in at the hook factory.
const { useView } = createSolidHooks(client, { demand: "auto" })
const issue = useView(issueDetail, { params: () => ({ id: props.id }) })
return <article ref={issue.observeVisibility}>...</article>
```

A data hook cannot infer which element represents it. Accept visibility from the router outlet or an explicit element ref backed by a shared IntersectionObserver. With no signal, treat a mounted screen as visible. SSR creates no observers. Hydration adopts the existing read.

| Signal | Owner behavior |
| --- | --- |
| Destination selected | Promote immediately to critical until the route's readiness condition or cancellation |
| Mounted and visible | Keep user-visible interest |
| Outside the viewport | Lower optional expansion and speculative work to background after a short grace period |
| Hidden tab | Suspend speculation and resume eligible work on return |
| Unmounted or params changed | Release only this owner's old interest and ignore late callbacks |
| Recently visited | Retain a confirmed cut under the configured TTL and cache limits |

**PR 4.** Add updatable owner priority to the existing scheduler. Highest active priority wins, then recompute on demotion or release. Transfer destination ownership to the mount without a gap. Keep required live subscriptions, mutation settlement and freshness independent of speculative scheduling. Clear leases and timers on session reset.

**PR 5.** Bind Solid cleanup, client accessor replacement, route cancellation, viewport and document visibility to the same ownership model. Provide the equivalent lifecycle binding for `h`. Expose owners and the winning priority reason in DevTools.

**Gate.** With a 2 s artificial delay, navigate A → B → A, hide the tab mid-request, cancel a hover while a second component remains visible, and switch clients. Assert one physical read per compatible request, no delay for a confirmed hit, no orphan observers or jobs, and no sibling subscriptions created by priority changes.

## 3. Compose confirmed projections in two stages

Today [coverage](../packages/planner/src/coverage.ts) finds exact reads, batch members and individual projections. [First-frame reuse](../packages/planner/src/projection-wire.ts) checks a single source and skips equal large strings. Extend the lookup and the wire path separately.

For issue 42, assume the following sources share the same authorized scope, row incarnation, authoritative revision and direct field mappings.

| Source | Fields contributed |
| --- | --- |
| Identity | id, title |
| Metadata | priority |
| Assignment | assignee |
| Missing from the requested detail | description |

**PR 6 — Read-only preview.** Index eligible confirmed sources by scope, table, typed primary key and comparable row version. Keep weak references to existing mirrors and update membership incrementally. Bound the number of candidates examined per key. Reuse [projection metadata](../packages/planner/src/projection-metadata.ts) for canonical column lineage. Expose covered fields, missing fields and per-field sources through passive coverage inspection. Make a partial preview explicit in types so missing fields cannot be mistaken for null.

- Start with direct scalar columns on one primary-key row. Exclude masked, computed, aggregated, joined and nested fields until their equivalence can be proven. Equal output names alone prove nothing.
- Require an authorized target preview contract, compatible parameters and a server-issued common row revision. Per-cut revisions and similar timestamps do not establish a shared row version. If the proof is unavailable, keep the existing exact read.
- Exclude stale storage, outstanding optimistic edits, rejected rows and ambiguous versions. Invalidate on source change, eviction, resync, deletion, role or session change. Conflicting values at the same revision invalidate the candidate set.
- Field coverage alone cannot establish existence, target membership, editability or list order. Request the exact subscription even when all fields are present. Keep the preview read-only until the target confirms it.

**PR 7 — Negotiated first-frame complement.** Offer a bounded list of source cut references, revisions and field masks. The server independently evaluates the authorized target, checks each baseline and sends only verified omissions when metadata costs less than the saved payload. In the example, the response may contain only description plus identity and protocol metadata. For small strings, a full row may cost less. This reduces wire bytes. SQL projection pruning needs separate proof and measurement.

Recheck every source when applying the frame. If a baseline disappeared, discard the incomplete frame and retry once without reuse. Publish the reconstructed result atomically. Old peers continue to use full frames.

**Gate.** Compare reconstructed rows to full target execution with randomized updates, mixed scopes, renamed fields, nulls, concurrent mutations, reordering and eviction between offer and reply. Require identical target results, zero cross-scope previews and no retry loop. Measure bytes including offers, CPU, memory and time to first usable detail.

## 4. Let the app bound adaptive warming

```ts
// Proposed route policy. The app still defines which destinations are eligible.
warm: "auto"
```

Start inside the current route hierarchy. Preserve direct navigation, explicit focus and stepper intent, then nearby ±3, visible items, the remaining project and other allowed projects. Adapt within those tiers. Never enumerate arbitrary loader parameters or issue writes. Existing explicit policies keep their behavior.

**PR 8 — Measure without dispatching.** Record bounded, session-local counters by route pattern, reason and distance bucket. Measure navigation frequency, hover-to-click conversion, cold latency, confirmed hits, partial hits, bytes transferred, retention and expiry without adoption. Attribute one physical batch once and track useful member count separately. A single adopted member can credit the entire batch in today's byte metric. Do not train on that number alone. Label estimated sizes and unknown values. Reset on session changes. Keep row contents and concrete URLs out of the model.

**PR 9 — Start with a deterministic policy.** Fall back to the static ordering until enough observations exist. Within an eligible tier, rank by estimated probability of use before expiry × avoidable cold latency divided by estimated incremental bytes. Count only attributable savings from a partial hit. Use decaying averages, minimum sample counts and a cooldown between policy changes. Reserve capacity for foreground work. Adjust one control at a time, starting with lookahead, then batch size and concurrency.

- Honor application limits for scopes, rows, concurrent jobs, speculative bytes per second, cache bytes, entry count and TTL. Account for in-flight reservations. Require a server window or response cap for a strict per-response bound.
- Treat connection and memory hints as optional. Fall back to observed latency, transfer sizes and retained bytes. Pause optional work under data saver, hidden tabs or foreground contention. On repeated waste or memory pressure, shrink lookahead before evicting useful confirmed data.
- In DevTools show why a candidate was chosen or skipped, the winning owner, estimated versus observed cost, and remaining budget. Provide a switch back to the fixed policy.

**Gate.** Replay identical navigation traces against disabled, fixed and automatic warming. Include fast stepping, abandoned hovers, long dwell, rapid project switches, slow and failing requests, memory pressure and session reset. Use a fake clock for scheduler invariants and [Pulse's browser benchmark](../examples/fullstack-vite-plus/bench-navigation.mjs) for interactions with 0 ms and 2 s delay. Record p50 and p95 time to visible and editable detail, cold foreground latency, extra requests, actual bytes, unused members, peak retained bytes and live subscriptions.

Keep automatic warming opt-in until repeatable runs show lower p95 navigation latency at equal speculative cost or fewer bytes at equal latency, with no foreground starvation or budget violations. Publish the baseline, variance and workload where the fixed policy wins.

## Rollout and ownership

Each PR includes focused tests, public type checks, DevTools diagnostics where applicable, docs and bundle-size checks. Run the full suite, demo suite and old-peer interoperability tests before enabling a capability in Pulse. Keep the existing route policy and full-frame path as independent fallbacks. If an atomic capability is unavailable, disable that operation and explain why.

**Next review checkpoint.** Compare a confirmed hit and a slow step using the same navigation trace. Verify that the proposed coverage planner agrees with full execution before enabling new reuse decisions. Keep the [Pulse baseline](navigation-warming.md#pulse-browser-comparison) available for comparison.
