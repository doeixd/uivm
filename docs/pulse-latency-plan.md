# Pulse under a two-second delay

**Proposed implementation plan.** The first user-facing milestone is to open a cold project, select any of its first ten issues, and edit it after one delayed response. Once the workspace is warm, moving through issues should feel the same with the delay on or off.

The [live-query roadmap](live-query-roadmap.md) owns the shared contracts and PR numbers. Pulse is the first integration and test fixture. Keep issue counts, resource limits and interaction choices in the demo. Keep planning, execution, persistence and correctness rules in UIVM.

## Starting point

- [Pulse's policy](../examples/fullstack-vite-plus/src/shared/issue-navigation.ts) already requests three neighbors on either side together. It then sweeps outward in up to three batches of 48 keys, targeting 48 KiB each. Secondary project indexes can overlap. The [scheduler](../packages/planner/src/scheduler.ts) lets warming proceed while a live batch supplies the current editor.
- [Read traces](read-tracing.md) and the [Chrome benchmark](../examples/fullstack-vite-plus/bench-navigation.mjs) measure edits, comments, interrupted steps, POSTs and bytes. Recent local warm runs reached 11–22 ms after 2.5 seconds of preparation. They do not establish cold-start or sustained navigation performance.
- [Pulse](../examples/fullstack-vite-plus/src/client/main.ts) restores selected session snapshots. UIVM already supports [incremental IndexedDB route storage](route-persistence.md), [projection reuse](projection-composition.md) and [atomic operations](atomic-mutations.md). Extend these implementations.

## Architecture and ownership

Use one execution path for a click, a component mount, a preload and a restored route. Give each consumer its own lease. Keep the identity of the shared work separate from who wants it.

| Layer | Owns | Output to the next layer |
| --- | --- | --- |
| Demand graph | Screen dependencies, route scope, ordered keys, consumer lifetime and urgency | Typed requests with explicit bounds and cancellation |
| Coverage planner | Authorization generation, query identity, membership, field lineage, revisions and freshness | Safe preview, editable operations, gaps and a proposed acquisition |
| Scheduler | Shared work, priority inheritance, physical limits, server admission and fairness | Adopt, join, expand, group or subscribe with a reason |
| Incremental runtime | Ordered frames, confirmed rows, optimistic intents and keyed UI updates | Visible changes and new coverage evidence |

For example, opening issue 42 might find its title and status in a live list, its description in an expired snapshot and its comments in a pending batch. Show the compatible list fields. Discard the expired description. Join the batch if it covers the same detail and relations. Fetch the remaining gaps, using an exact read when the peer cannot send a safe subset. Keep editing gated until the required operation has authoritative coverage. Record why each decision was made.

## Delivery order

These are Pulse milestones. The numbers in the third column refer to work in the [shared roadmap](live-query-roadmap.md). Split the early single-row work out of PR 19 and the explicit graph contract out of PR 17. Leave general compiler inference until after the explicit plan passes.

| Phase | Priority and deliverable | Shared PRs | Dependency and exit test |
| --- | --- | --- | --- |
| 1 | P0 · Replay and measurement | 10, 11, 22 | Start here. A failing trace identifies each wait and the final target |
| 2A | P0 · Shared read decisions | 11, 13 | After 1. Shadow decisions match authorized exact reads |
| 2B | P0 · Scheduling and prediction | 12, 13, 17 | Replay after 1. Integrate with 2A before enabling prediction |
| 2C | P0 · Optimistic queues | 19 | After 1. Late frames and rejections preserve subsequent edits |
| 3 | P0 · Server dependency graph | 13, 17 | After 2A and 2B. First ten eligible details arrive in one delayed exchange |
| 4A | P1 · Progressive UI | 18 | Preview work can start after 2A. Streamed groups need 3 and the revision contract from 4B |
| 4B | P1 · Durable restore and resume | 14–16 | Adapter tests can start in phase 1. Resume needs 2A and transactional checkpoints |
| 4C | P1 · Workspace synchronization experiment | 13, 15–17 | Measure after 3. Durable reuse depends on 4B |
| 4D | P1 · Atomic display and durable writes | 19–21 | Atomic display needs 2C. Durable replay also needs 4B |
| 5 | P2 · Inference, diagnostics and mobile polish | 17, 18, 22 | After explicit graph parity and preview tests |

Run 2A–2C in parallel against the same recorded journeys. Agree on request identity, generation, revision and intent IDs first. Start phase 4 work independently where the prerequisites above allow. Keep browser measurements and DevTools reasons in every phase.

## Phase 1. Establish a reproducible baseline

Start by reproducing the current warm path from `examples/fullstack-vite-plus` after building the workspace. This example uses Bash and installed Chrome.

```sh
CHANNEL=chrome MODES=both,auto DELAY=2000 DWELL=0 STEP_WAIT=2500 \
  STEP_PATH=++++--++-- RAPID=1 CHECK_HITS=all HIT_MS=250 \
  TRACE_BATCHES=1 REPORT_JSON=1 ROUNDS=2 npm run bench:navigation
```

**First PR.** Extend the [benchmark](../examples/fullstack-vite-plus/bench-navigation.mjs) and [read traces](read-tracing.md) without changing dispatch. Record a monotonic intent ID, target key, coverage at intent, decision, wait reason, physical request ID, issue header, editable title, editable comment input and live confirmation. Record route commits and paints separately. Include the commit, fixture, limits, random seed and browser version in the report. Redact data and user identifiers in exported traces.

Track a cold document load from navigation start, including SSR and connection setup. Separately track an in-app project open on an established connection with no coverage for that project. Reset storage and shared server arrangements between cold runs. Draw the critical path from actual message dependencies. A control POST carrying several subscriptions can still trigger sequential work.

| Scenario | Procedure | What should fail the test |
| --- | --- | --- |
| Immediate navigation | Dwell 0, 250, 1,000 and 2,500 ms on the list and independently before stepping | A hidden wait, wrong target, or an unconfirmed preview counted as editable |
| Sustained stepping | Schedule inputs every 200 ms, independent of editor readiness. Include forward, reverse and seeded random jumps | Skipped inputs, lost neighbors or slower foreground reads hidden by averaging |
| Workspace | Stay on one issue for 20 s, then switch projects. Repeat with a small budget | Missing authorized members without a stop reason, duplicate transfers or scope leakage |
| Interrupted work | Hide and resume, change roles, reorder or delete rows, evict a donor, disconnect mid-batch | A stale frame takes ownership, a hold leaks or a retry exceeds its budget |
| Mutation and reload | Edit, navigate, reload with a pending write, reconnect and replay | Lost edits, duplicate comments or a late snapshot overwriting live state |
| Mobile | Test constrained bandwidth, CPU throttling, touch cancellation, Save-Data and reduced motion | Scroll interception, unbounded speculative work or input stalls |

Use 0 and 2,000 ms fixed-delay controls. Separately add seeded ±500 ms jitter, 2% transient failures and reordered **independent** responses. Preserve causal ordering within a stream. First reproduce failures under a fake clock, then run the browser. Pair runs with identical input traces and budgets. Compare disabled, fixed, observe and automatic policies with projection reuse held constant. The existing smoke command does not cover this matrix.

## Phase 2A. Share one coverage decision

Build on [coverage.ts](../packages/planner/src/coverage.ts) and the observational planner. Index active, parked, warming and confirmed batch reads alongside projection donors, SSR hydration, session snapshots and IndexedDB manifests. Use a bounded candidate search. Return separate answers to five questions.

1. Which fields and memberships may be displayed now?
2. Which operations are safe to enable, and at which revision?
3. Which fields, relations or ordered ranges remain unknown?
4. Which compatible requests already own those gaps?
5. Which smallest supported request will finish the read?

Check scope, authorization generation, schema, canonical parameters, order, cursor, limits, field lineage and revisions before acquiring and again before applying. An empty confirmed relationship differs from a missing one. A storage preview cannot authorize a write. Two projections cannot supply a consistent snapshot without a common revision proof. Separate cached display from ongoing live ownership. A batch seed may still require one exact subscription to receive updates.

Run observation mode first. Compare each candidate against the authorized exact result in an isolated test harness, including reordered replies, overlays, cancellation, invalidation and eviction between planning and dispatch. Enable exact adoption, then pending joins, then range expansion and grouping independently. On lost proof, fall back once to the exact path. Never issue shadow network reads in production.

## Phase 2B. Protect progress and predict demand

### Coordinate client and server admission

Prototype two critical, three user-visible, two background and one idle slot as **logical** allocations. Pulse currently allows six concurrent adjacent details. Its [server](../examples/fullstack-vite-plus/src/server/runtime.ts) limits background execution to two queries per client and eight globally. Preserve those ceilings during the first experiment.

- Allow unused slots to be borrowed. Reserve capacity for the destination. Promote shared requests to their highest active priority and demote on release. Charge a physical batch once even when multiple components own it.
- Account separately for CPU work, outstanding transport requests, bytes per second and retained memory. A request waiting on the artificial delay uses an outstanding request slot. It should release compute capacity. Bound both queues.
- Under ordinary foreground load, advance the oldest eligible speculative batch at the next available background grant. Under server pressure, respect backoff and record the next wake-up. Offline, hidden, Save-Data, explicit holds and exhausted budgets remain valid reasons to stop.
- Trace queued, admitted, delayed, executing and confirmed timestamps. Test a continuous input backlog, a second competing client, an in-flight promotion and a cancelled priority owner. Require foreground progress and bounded background waits when capacity exists.

### Preserve the six neighbors before predicting farther

The [current policy](../examples/fullstack-vite-plus/src/shared/issue-navigation.ts) caps detail leases at six. [Candidate selection](../packages/planner/src/list-detail-warming.ts) considers predictions before ordinary neighbors. Simply increasing the prediction distance can crowd out the opposite direction.

Reserve up to three keys on either side in the current filtered order. Keep these user-visible and immediately promote a direct destination. Send additional predictions to the existing scoped sweep as **background batch members**. Skip covered keys, retain compatible in-flight work and charge the same row and byte budgets. Never allocate 16 extra individual subscriptions.

After consecutive steps, try a forward range of `clamp(3, 16, ceil(stepsPerSecond * coldLatencySeconds) + 2)`. At five steps per second and two seconds of latency this gives 12 ahead, including the three nearest, so only nine are extra. Exclude cache hits from cold latency. Recenter on reversal, decay to ±3 after 2.5 seconds without input and stop at project boundaries. Replay keyboard, stepper and touch traces. Check that a fast reversal can immediately use all three previous neighbors even when every lease is occupied.

## Phase 2C. Keep writes responsive

Maintain a per-entity queue above route lifetime. Render the confirmed base plus ordered pending intents. Apply field edits and temporary comments immediately. Attach operation IDs, expected versions and acknowledgments so a late frame cannot erase a newer edit. Navigation never waits for a save.

Replay this example with the first request blocked for two seconds. Set status to in progress at 0 ms, priority to high at 200 ms, assignee at 400 ms and status to done at 600 ms. Reject the first change after navigating away. The later status and unrelated edits must survive. Report the failure on the affected entity and retain the draft.

Only consolidate unsent assignments with equivalent preconditions, authorization, validation, side effects and acknowledgment semantics. Preserve ordering for increments, inserts, actions and transaction boundaries. Compare the final state and visible failures with serialized execution. Keep consolidation disabled until this comparison passes.

## Phase 3. Execute a server-resolved dependency graph

The navigation bundle is the first bounded graph. Each node names an existing view, typed parameter sources, ordering, delivery priority and a limit. Edges bind an authorized parent output to a child parameter. Share a node only when the coverage planner proves identical semantics. Releasing a branch removes its interest. The last release cancels unneeded work.

```text
projectId ─┬─ project header
           ├─ sibling index
           ├─ comment counts
           └─ ordered page ── first 10 issue IDs ── details with comments
```

Pulse's [project page and index](../examples/fullstack-vite-plus/src/shared/views.ts) order by creation time. Establish a stable ID tie-breaker in both paths before selecting a prefix. The visible list also has browser-owned filters. For the first slice use the unfiltered server page. With local filters, send only a proven equivalent predicate or fall back to explicit authorized keys once known. Never claim the first ten server rows are the first ten filtered rows.

Start with a single scoped list and primary-key detail. The proposed declaration belongs on the existing list/detail definition.

```ts
// Design sketch. Keep the ordinary view definitions and exact-read fallback.
bundle: {
  index: projectIssueIndexView,
  initial: { from: projectIssuesView, first: 10 },
  detail: issueDetailView,
  maxBytes: 128 * 1024,
}
```

1. Compile an explicit mapping from the ordered parent keys to the child scope and ID parameters. Reject ambiguous keys, unsupported filters, unstable ordering, cycles and side effects. Add inference from route declarations only after it matches explicit plans.
2. Negotiate bundle support. The server evaluates the authorized page once, selects its first ten eligible IDs in order, and resolves those details and comments in a bounded group. Start independent index, project and count work together. Apply child authorization and field masks independently. Never enumerate arbitrary loaders.
3. Return the list as soon as ready. Stream labeled results on the same connection with a shared revision or a proven consistent handoff, membership, completeness and per-part errors. Bound rows and encoded bytes. On overflow, defer the remainder and mark it missing. An incomplete relation cannot look empty.
4. Register reusable results in the coverage index. Join compatible live work and reconcile the selected issue through its exact subscription. Cancel obsolete interests independently. A stale generation, unsupported peer or failed part falls back to an ordinary authorized read for the affected data.

Compare every result with standalone authorized queries. Test empty projects, ties, changed filters, role changes, deletion between parts, partial failure and deep links. A directly requested issue outranks speculative first-page details.

For the launch fixture, verify the first ten eligible issues actually fit the proposed 128 KiB cap. For oversize fixtures, require partial delivery with explicit gaps, prioritized completion of the selected issue and no false hit. An old peer follows the existing list/detail path without a separate capability round trip.

## Phase 4A. Show useful fields as they become available

Render the route, breadcrumb, stepper and compatible title, status, priority and assignee immediately. Reserve space for the description and comments. Give each missing section its own loading, error and retry state. Preserve focus, scroll and draft text during reconciliation. Enable editing only with the authority and revision required by that operation.

Start with direct fields from existing projections. Then add revision-tagged field groups and finally relation membership. Compare with exact reads through out-of-order replies, revoked access, stale storage and concurrent edits. Never combine incompatible revisions or expose another issue's comments.

Add two delivery choices. Use **snapshot** for invariant-sensitive groups such as both sides of a transfer. Publish only a consistent revision. Use **progressive** for explicitly independent sections such as issue text and discussion. Each group reports its own revision and completeness. Distinguish unknown, confirmed empty, confirmed value and failure. Track stale, optimistic and refreshing flags separately so a refresh can keep a usable value visible. A late child response must match the current parent identity and generation.

## Phase 4B. Make refresh and reopen useful

Pilot the existing IndexedDB adapter on public Pulse views with a proposed 10 MiB cap and 24-hour maximum age. Read alongside connection setup. Scope entries by workspace, viewer, permissions and schema. Restore eligible data as a preview, let live data win, and clear or quarantine invalid data on logout or role change. Preserve session storage as a fallback.

Then normalize shared confirmed rows behind per-query manifests and commit changes, tombstones and revision checkpoints atomically. Negotiate resume with server reauthorization and gap-free replay. Fall back to a full snapshot on missing history or failed validation. Test quota exhaustion, two tabs, crashes, deletions, offline reload and late storage completion. Measure restore time and bytes separately.

## Phase 4C. Evaluate workspace synchronization

Measure the encoded size of a complete authorized snapshot, its retained heap, initial processing time and steady-state change rate. A previous extended navigation trace transferred roughly 450 KB of SSE payload. That is a session measurement, not the size of a complete workspace.

| Candidate strategy | When to try it | Stop or downgrade when |
| --- | --- | --- |
| Full authorized sync | Measured small scope, initially test ceilings of 5,000 rows including children and 4 MiB encoded | Any cap, excessive apply time, or missing permission or revision proof |
| Index plus hot details | Compact index with costly relations | Index or retained memory budget exceeded |
| Bounded demand | Large, uncertain or high-churn scope | Narrow windows and use authorized server aggregates under pressure |

Run behind an experimental switch with the same coverage index and scheduler. Admit only bounded scopes with validated membership and deletion tracking. Stream small chunks, yield to input and enforce limits during transfer. Do not replace a partial scope with a complete marker. On downgrade, keep foreground reads alive and release unused interests. On access loss, invalidate affected memory and persisted data immediately. Require a fresh comparison against demand-only execution before adopting a default.

## Phase 4D. Make multi-row writes recoverable

Stage multi-row optimistic effects together, reconcile receipts with causal frames, and roll back only the rejected intent. Preserve subsequent edits and offer retry with the original draft. Add the durable journal and idempotent replay after storage recovery is proven. Compare with serialized execution under retries, duplicate acknowledgments, conflicts, disconnects, and a role change mid-save.

## Phase 5. Infer safe defaults and remove visible interruptions

Start compiler inference in report-only mode. Explain which route, scoped equality mapping, ordering and bounds justify each proposed edge. Reject ambiguous mappings and dynamic or side-effecting loaders. Compare the generated plan with the explicit graph on the same trace. Preserve explicit overrides and expose the chosen graph, candidate rejections, resource holds and recovery path in DevTools.

Compare Pulse's current 50 ms indicator delay with 150 ms while measuring the existing 150 ms route hold separately. Avoid stacking both delays. Skip indicators for ready screens, keep controls usable while remaining sections load, and honor reduced motion. Test touch intent and optional horizontal swipe navigation without intercepting vertical scroll, text selection, editors, drawer gestures or native browser Back. Retain visible controls and keyboard navigation. Extend [the mobile checks](../examples/fullstack-vite-plus/check-mobile.mjs) and verify on physical iOS and Android devices before enabling gestures by default.

## Release gates

These are proposed targets for the seeded Pulse fixture. Run at 0 and 2,000 ms delay. Use p95 for timings and report both successes and misses.

| Journey | Target |
| --- | --- |
| Confirmed issue or Back | Under 50 ms to the correct editable title and comment input |
| Cold detail with a compatible list preview | Under 50 ms to the correct visible header |
| Cold in-app project open | Under 2.5 s to the page and first ten eligible details, one delayed exchange |
| Eligible cached reload | Under 100 ms from client bootstrap to meaningful preview. Report full reload time too |
| Optimistic write | Under 50 ms to visible feedback, no navigation block |
| Five steps per second after warm-up | At least 95% confirmed hits across 100 steps including reversals |
| Uninterrupted, unconstrained workspace warming | All 361 authorized details and their comments live within 15 s from first detail intent |
| Scheduler correctness | Zero duplicate compatible in-flight reads, zero unexplained pauses, no foreground starvation |

### Count costs and failures consistently

- A confirmed hit requires compatible live coverage at the scheduled intent. Divide by all scheduled steps including misses and abandoned targets. Report cancelled and dropped inputs separately. Run the 95% gate after a fixed 2.5 s preparation on a path with ten forward steps and two reversals per cycle. Also publish zero-dwell and random-jump results separately.
- Prove workspace completion against an independent authorized query for IDs, fields and comment membership, including empty threads. Counting subscriptions or summing row counts cannot prove coverage. For constrained runs require an explicit stop reason instead of the 15 s target.
- Record POSTs, logical messages, encoded request and SSE bytes, unused speculative bytes at expiry, peak retained heap, active subscriptions, query rebuilds, sibling notifications, long tasks and layout shifts. A batch seed followed by one required exact live subscription is a handoff. Two interchangeable acquisitions for the same gap are duplicates.
- On a pinned runner, compare foreground p95 against fixed policy at equal cost. Investigate regressions above 5% across paired runs. Require no unrelated row notifications for isolated edits, no unnecessary query rebuilds and no growth in retained owners after repeated navigation, expiry and disposal. Repeat beyond the cache limit and inspect heap after collection. Fail if the configured byte or view caps are exceeded.
- Promote a strategy only if it improves mixed-hit latency at equal cost or reduces transfer at equal latency. Report cases where the fixed policy wins. Keep the under-16 ms controlled DOM timing goal separate from the under-50 ms browser interaction target.

Compare against fixed and disabled warming. Capture time to first usable screen, exact confirmation, POSTs, SSE bytes, peak retained memory, discarded work and layout shifts. Keep the [existing release criteria](live-query-roadmap.md#7-make-performance-a-release-criterion), including repeated runs and exact-result checks. A faster trace that exceeds the configured budget, weakens authorization or loses an edit fails. Roll out each feature behind an independent switch, starting with Pulse. Keep the previous path available until the new path passes three independent runs.
