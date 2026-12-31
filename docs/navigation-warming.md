# Preparing the next screen

For proposed lifecycle integration, projection composition and adaptive policies, see the [roadmap after v0.9.0](atomic-and-adaptive-roadmap.md).

Use `client.coverage(view, params)` to inspect a destination without retaining it. A projection can populate a header. A live batch can supply a complete thread. A storage preview can be stale. The exact subscription reconciles membership and removals when its first frame arrives. `editable` describes the available data. The server authorizes writes independently.

## Share and prioritize a request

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
