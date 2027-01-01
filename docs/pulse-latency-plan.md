# Pulse under a two-second delay

**Proposed implementation plan.** The first milestone is to open a cold project, select any of its first ten issues, and edit it after one delayed response. Once the workspace is warm, moving through issues should feel the same with the delay on or off.

The [live-query roadmap](live-query-roadmap.md) owns the shared contracts and PR numbers. Pulse is the first integration and test fixture. Keep issue counts, resource limits and interaction choices in the demo. Keep planning, execution, persistence and correctness rules in UIVM.

## Starting point

- [Pulse's policy](../examples/fullstack-vite-plus/src/shared/issue-navigation.ts) already requests three neighbors on either side together. It then sweeps outward in up to three batches of 48 keys, targeting 48 KiB each. Secondary project indexes can overlap. The [scheduler](../packages/planner/src/scheduler.ts) lets warming proceed while a live batch supplies the current editor.
- [Read traces](read-tracing.md) and the [Chrome benchmark](../examples/fullstack-vite-plus/bench-navigation.mjs) measure edits, comments, interrupted steps, POSTs and bytes. Recent local warm runs reached 11–22 ms after 2.5 seconds of preparation. They do not establish cold-start or sustained navigation performance.
- [Pulse](../examples/fullstack-vite-plus/src/client/main.ts) restores selected session snapshots. UIVM already supports [incremental IndexedDB route storage](route-persistence.md), [projection reuse](projection-composition.md) and [atomic operations](atomic-mutations.md). Extend these implementations.

## Delivery order

| Priority | Work | Roadmap | Can start when |
| --- | --- | --- | --- |
| P0 | 1. Measure cold and sustained journeys | 10–11, 22 | Now |
| P0 | 2. Resolve route bundles on the server | 13, 17 | Start the contract now. Require exact-query comparison before enabling it |
| P0 | 3. Reserve capacity for warming | 12–13 | Start scheduler tests alongside the bundle contract |
| P0 | 4. Adapt lookahead to direction and speed | 12, 17 | Start trace replay now. Enable after 3 |
| P1 | 5. Render fields and relations progressively | 13, 18 | Start with existing safe previews. Gate streamed groups on revision support |
| P1 | 6. Restore and resume a workspace | 14–16 | Start adapter tests now. Resume needs 13 and durable checkpoints |
| P1 | 7. Keep writes responsive and recoverable | 19–21 | Start single-row tests now. Durable replay depends on 6 |
| P2 | 8. Polish transitions and mobile navigation | 17–18, 22 | After 4 and the preview path in 5 |

Separate the benchmark, server protocol, scheduler, storage and mutation changes so they can be reviewed and reverted independently. Run the journey gates throughout.

## 1. Capture the first wait and every subsequent wait

Start by reproducing the current warm path from `examples/fullstack-vite-plus` after building the workspace. This example uses Bash and installed Chrome.

```sh
CHANNEL=chrome MODES=both,auto DELAY=2000 DWELL=0 STEP_WAIT=2500 \
  STEP_PATH=++++--++-- RAPID=1 CHECK_HITS=all HIT_MS=250 \
  TRACE_BATCHES=1 REPORT_JSON=1 ROUNDS=2 npm run bench:navigation
```

This is a smoke test. Add a cold mode that starts timing before navigation, clears browser storage and server arrangements, and records document, SSR, connection, control, first row, target header, editor and comment readiness separately. Measure real document reload and in-app navigation separately. Count delayed exchanges along the critical path. Verify which exchanges actually serialize before changing them.

Add a paced input driver that sends a step every 200 ms without waiting for the previous editor. Record target key and coverage at intent time. Include misses and abandoned targets in the hit-rate denominator. Reject stale controls from the previous route. Add deterministic fake-clock traces for reversals, route changes, cancellation, hidden tabs, failed batches, eviction and session reset.

## 2. Resolve dependent reads in one exchange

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
2. Negotiate bundle support. The server evaluates the authorized page once, selects its first ten visible IDs in order, and resolves those details and comments in a bounded group. Start independent index, project and count work together. Apply child authorization and field masks independently. Never enumerate arbitrary loaders.
3. Return the list as soon as ready. Stream labeled results on the same connection with a shared revision or a proven consistent handoff, membership, completeness and per-part errors. Bound rows and encoded bytes. On overflow, defer the remainder and mark it missing. An incomplete relation cannot look empty.
4. Register reusable results in the coverage index. Join compatible live work and reconcile the selected issue through its exact subscription. Cancel obsolete interests independently. A stale generation, unsupported peer or failed part falls back to an ordinary authorized read for the affected data.

Compare every result with standalone authorized queries. Test empty projects, ties, changed filters, role changes, deletion between parts, partial failure and deep links. A directly requested issue outranks speculative first-page details.

## 3. Guarantee progress without delaying interaction

Prototype logical slots of 2 critical, 3 user-visible, 2 background and 1 idle. These are starting values for experiments. Charge physical work once, including shared batches. Allow borrowing unused slots, prioritize the actual destination, and preserve the six-neighbor wave through grouping or borrowing. Keep a bounded speculative lane available during ordinary slow reads when resources permit.

Respect server fairness, byte and memory ceilings, explicit holds, offline state, hidden tabs and Save-Data. Yield speculative dispatch under pressure. Preserve eligible in-flight work, promote joined demand, and resume on release or budget refill. Record the blocker, duration, in-flight work and next opportunity to dispatch in DevTools. Test that a continuous foreground backlog cannot starve an eligible batch or delay a critical request behind an idle queue.

## 4. Predict the next few steps

Extend [the existing directional policy](../packages/planner/src/list-detail-warming.ts). Estimate speed from recent intentional steps and latency from cold detail responses. Ignore cache hits when estimating network time. Start with ±3. After consecutive steps in one direction, try a forward range of `clamp(3, 16, ceil(stepsPerSecond * latencySeconds) + 2)`. At five steps per second and two seconds of latency this gives 12 ahead. Keep the nearest three on either side at user-visible priority and send additional keys as background work.

Recenter immediately on reversal. Decay to ±3 after 2.5 seconds without input. Use the current filtered order, skip covered keys and stop at project boundaries. Share intent signals across keyboard, stepper, hover and touch. Compare fixed, observation-only and automatic modes under identical budgets before changing defaults.

## 5. Show useful fields as they become available

Render the route, breadcrumb, stepper and compatible title, status, priority and assignee immediately. Reserve space for the description and comments. Give each missing section its own loading, error and retry state. Preserve focus, scroll and draft text during reconciliation. Enable editing only with the authority and revision required by that operation.

Start with direct fields from existing projections. Then add revision-tagged field groups and finally relation membership. Compare with exact reads through out-of-order replies, revoked access, stale storage and concurrent edits. Never combine incompatible revisions or expose another issue's comments.

## 6. Make refresh and reopen useful

Pilot the existing IndexedDB adapter on public Pulse views with a proposed 10 MiB cap and 24-hour maximum age. Read alongside connection setup. Scope entries by workspace, viewer, permissions and schema. Restore eligible data as a preview, let live data win, and clear or quarantine invalid data on logout or role change. Preserve session storage as a fallback.

Then normalize shared confirmed rows behind per-query manifests and commit changes, tombstones and revision checkpoints atomically. Negotiate resume with server reauthorization and gap-free replay. Fall back to a full snapshot on missing history or failed validation. Test quota exhaustion, two tabs, crashes, deletions, offline reload and late storage completion. Measure restore time and bytes separately.

## 7. Keep writes responsive when the user moves on

Apply field edits and temporary comments immediately. Keep pending state and failures owned by the client across route changes. Consolidate only unsent compatible same-row assignments with equivalent authorization, validation and version semantics. Preserve ordering for comments, increments, actions and transaction boundaries.

Stage multi-row optimistic effects together, reconcile receipts with causal frames, and roll back only the rejected intent. Preserve subsequent edits and offer retry with the original draft. Add the durable journal and idempotent replay after storage recovery is proven. Compare with serialized execution under retries, duplicate acknowledgments, conflicts, disconnects, and a role change mid-save.

## 8. Remove visible interruptions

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

Compare against fixed and disabled warming. Capture time to first usable screen, exact confirmation, POSTs, SSE bytes, peak retained memory, discarded work and layout shifts. Keep the [existing release criteria](live-query-roadmap.md#7-make-performance-a-release-criterion), including repeated runs and exact-result checks. A faster trace that exceeds the configured budget, weakens authorization or loses an edit fails. Roll out each feature behind an independent switch, starting with Pulse. Keep the previous path available until the new path passes three independent runs.
