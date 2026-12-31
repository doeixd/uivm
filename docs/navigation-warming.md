# Preparing the next screen

For component-owned priority and viewport tracking, see [component demand](component-demand.md).

Use `client.coverage(view, params)` to inspect a destination without retaining it. A projection can populate a header. A live batch can supply a complete thread. A storage preview can be stale. The exact subscription reconciles membership and removals when its first frame arrives. `editable` describes the available data. The server authorizes writes independently.

## Share and prioritize a request

When several live queries contain different fields of the same row, [combine confirmed projections](projection-composition.md) for a read-only preview and an optional smaller first frame.

```ts
const params = { projectId: "p-core", issueId: "solid-5798" };
const visible = client.demand(issueDetailView, params, { reason: "viewport" });
const hover = client.demand(issueDetailView, params, { reason: "hover" });
hover.promote("user-visible");
visible.release();
// The hover still owns its interest.
hover.release();
```

The scheduler merges equal requests and keeps each consumer's cancellation and deadline separate. Use `handle.status.subscribe` for passive monitoring. Awaiting `handle.done` during a foreground priority scope tells the scheduler the foreground depends on this job.

## Batch compatible background reads

```ts
const client = db.createClient({
  transport, views: [issueDetailView],
  scheduler: {
    background: {
      batch: { views: [issueDetailView], maxKeys: 24 },
      concurrency: 3, maxBytesPerSecond: 512 * 1024,
    },
    cache: { maxViews: 64, maxBytes: 8 * 1024 * 1024 },
  },
});
const jobs = ids.map(issueId => client.demand(issueDetailView, { projectId, issueId }));
```

Batching is opt-in per view. Queued eager reads may combine if they have the same background priority, view, and scope and differ only in a primary-key equality. Windows, aggregates, unsupported joins, and foreground requests stay separate. One physical request can carry multiple IDs. Promoting a job after grouping promotes the shared work. A released ID may still arrive if another consumer needs that batch.

## Discover the next layer

Install one binding in the app shell. Pass a scoped, unpaginated index and a matching detail definition created by `defineListDetail`. The binding infers the scope and primary key from query plans. Route declarations identify the sidebar destinations. Only supply IDs the current viewer may explore. Server-side authorization still applies to every query.

```ts
import { bindNavigationWarming } from "@doeixd/uivm/warming";

const warming = bindNavigationWarming(client, {
  routes: pulseRoutes,
  destinations: ["project", "issues"],
  navigation: siblingNavigation,
  sweep: {
    maxScopes: 3, maxRows: 400, batchSize: 24,
    pipeline: 3, targetBatchBytes: 48 * 1024,
    settleMs: 1500, ttlMs: 30 * 60_000,
  },
});
// Run on route or sidebar membership changes.
warming.update(router.current(), sidebarProjects.values().map(p => p.id));
// On app teardown
warming.dispose();
```

Pulse leaves the nearest three neighbors in each direction to its higher-priority list/detail policy. Once settled, the sweep walks outward from the active issue and waits for the current project before exploring another. A navigation change cancels the old sweep. Hidden tabs, data saver and foreground work can pause dispatch.

`pipeline` limits simultaneous idle requests. `targetBatchBytes` adjusts subsequent row counts from observed retained bytes per row. A single large thread or index can exceed that target. Use server query limits for strict response bounds. Inspect the Scheduler in DevTools for current priority, pause reasons, cache occupancy, and recent outcomes.

See [Pulse's working binding](../examples/fullstack-vite-plus/src/client/issue-warming.ts), [its list/detail policy](../examples/fullstack-vite-plus/src/shared/issue-navigation.ts), and [incremental storage](route-persistence.md).

## Tune speculative detail loading

Start in observation mode. Compare the proposed number of extra rows with the fixed policy in DevTools → Loading.

```ts
const warming = bindNavigationWarming(client, {
  routes, destinations, navigation,
  warm: "observe",
  sweep: {
    maxScopes: 3, maxRows: 160, batchSize: 16, pipeline: 2,
    maxBytes: 256 * 1024, targetBatchBytes: 32 * 1024,
    settleMs: 1500, ttlMs: 120_000,
  },
})
```

Call `warming.update(match, allowedScopes)` on route changes. Read `warming.inspect()` for a passive summary. Switch `warm` to `"auto"` to apply suggestions. Omit it to keep fixed ordering. In all modes the declared route family, allowed scopes, pipeline and row limit still apply. The estimated byte limit applies if supplied, even during observation.

- The policy tracks cold first-frame latency, warm visits, hover conversions, cost and adoption by distance within the session. Reusing one member credits that member once. Unused members are counted on cut disposal. Resetting the session clears observations.
- Automatic mode reduces lookahead after repeated waste or high cost. It waits at least five seconds between learned adjustments. With enough completed samples in both distance bands it can prioritize farther rows in the current project. The closest three neighbors and the current project still come first. Limited device memory or a slow connection can restrict the sweep to one batch. Hidden tabs and data saver pause new automatic sweeps.
- `maxBytes` reserves estimated detail payload bytes before dispatch, including in-flight batches. A response can exceed its estimate. Index reads and sidebar queries use the scheduler's separate limits. SSE measurements count UTF-8 event data before compression, excluding headers. Other transports use estimates. Use server windows for hard response limits.

Pulse keeps the fixed policy by default. In the example directory, set `MODES=both,observe,auto`, `STEPS=4`, `STEP_WAIT=8000` and `DELAY=2000` before running `npm run bench:navigation`. Repeat with `DELAY=0`. Use multiple rounds before comparing latency percentiles. Four steps in a fresh session exercise the cold-start policy and cannot demonstrate a learned improvement.
