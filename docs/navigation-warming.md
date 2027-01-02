# Preparing the next screen

For component-owned priority and viewport tracking, see [component demand](component-demand.md).

Use `client.coverage(view, params)` to inspect a destination without retaining it. A projection can populate a header. A live batch can supply a complete thread. A storage preview can be stale. The exact subscription reconciles membership and removals when its first frame arrives. `editable` describes the available data. The server authorizes writes independently.

## Start a detail group without SSR

A cold browser does not know which issue IDs to preload. Give the server a scoped, ordered list and the corresponding keyed detail view. The server sends the list as usual and uses its authorized rows to start a live detail group. The browser can receive both frames after one outbound subscription, even if the document had no data.

```ts
// shared.ts
import { defineBundle } from "@doeixd/uivm/pipeline"

export const pageBundle = defineBundle({
  list: projectIssuesView,
  detail: issueDetailView,
  first: 10,
  maxBytes: 128 * 1024,
})
```

```ts
// server.ts
const server = createServer({
  tables: db,
  views: [projectIssuesView, issueDetailView],
  bundles: [pageBundle],
  initialData,
})
```

```ts
// browser.ts
import { createBundleClient } from "@doeixd/uivm/pipeline"

const pages = createBundleClient(pageBundle, {
  enabled: () => !hasLocalFilters(),
  selected: () => focusedIssueId(), // Optional string or number, or undefined.
  ttlMs: 120_000,
  timeoutMs: 10_000,
})
const browser = createBrowserClient(db, {
  views: [projectIssuesView, issueDetailView],
  wrapTransport: pages.wrap,
})
pages.bind(browser.client)
const list = browser.client.mount(projectIssuesView, { params: { projectId: "p-core" } })
```

Use one binding per client. For an existing transport pass `pages.wrap(transport)` to `db.createClient` and call `pages.bind(client)` before mounting. Put this wrapper outside any artificial delay stage. The [Pulse static example](../examples/fullstack-vite-plus/src/client/static-demo.ts) uses the same server and client code with an in-memory transport.

### Start one level earlier

A project settings page already reads the project by ID. To prepare the issue list and its first threads on that same request, add a parent to the shared definition. Register all three views on both ends and use this definition in place of `pageBundle`.

```ts
const projectBundle = defineBundle({
  parent: activeProjectView,
  list: projectIssuesView,
  detail: issueDetailView,
  first: 10,
  maxBytes: 128 * 1024,
})

const pages = createBundleClient(projectBundle, {
  fromParent: () => location.pathname.endsWith("/settings"),
})
```

The parent must select a single primary key by equality and project that key. The list must have a limit of 1–100 rows. Only a confirmed parent row matching the request starts the scoped page. Only confirmed page members can start the detail group. The page and group share one byte budget. Each query applies its own read policy. A direct list subscription still works when `fromParent` returns false.

Pass `pending: pages.pendingPage` to `bindNavigationWarming` to skip duplicate background reads during delivery. Start the parent subscription before scheduling sidebar work. A foreground list may interrupt pending work. After delivery, mounting the list with the same parameters adopts the parked page.

### Warm the sibling index alongside details

A stepper needs the ordered IDs beyond the current page. Add an independent index branch to the same declaration and register its view on the server and client.

```ts
const navigation = defineBundle({
  parent: activeProjectView,
  list: projectIssuesView,
  detail: issueDetailView,
  first: 10,
  index: { view: projectIssueIndexView, maxRows: 500, maxBytes: 128 * 1024 },
  maxBytes: 256 * 1024,
  sameWatermark: true,
})

const pages = createBundleClient(navigation, {
  onPart({ part, state, watermark }) {
    console.debug(part, state, watermark)
  },
})
```

The index must use the same table, scope column and stable ordering as the list. It has no query limit or includes. The server runs it under its own read policy after a nonempty authorized page. The index can include rows outside the page. Only page members can supply detail keys.

The initial page, when speculative, is charged first. The server reserves the index allowance and dispatches details first using the remaining bytes. The index snapshot must fit in full within both limits (1–1,000 rows and a byte allowance below the total). These limits apply to initial delivery. They do not cap database work or future live updates. On overflow the stepper can still request the ordinary index. A foreground index request cancels its speculative counterpart without cancelling details.

With `sameWatermark: true`, each initial child frame must match the initial parent frame's server watermark. A mismatch skips that branch. Each accepted view continues to update independently. Equal watermarks do not establish a transactional snapshot across data sources. Omit this option to allow independently timed initial frames.

`onPart` reports a terminal outcome per offered cut, with no row data. Look for `adopted`, `invalid`, `failed`, `watermark-mismatch`, `cancelled` or `timeout`. A server that suppresses a frame, including an oversized or mismatched part, can appear as a timeout. Use `client.coverage` to check what remains live after adoption.

### Preview an issue when its discussion is too large

If one discussion would crowd out the rest of the page, a smaller keyed view can still deliver its title and description. [Pulse's body view](../examples/fullstack-vite-plus/src/shared/views.ts) selects direct fields with `wireProjection: "minimal"` and omits comments. Register it on both ends, then add it to the bundle.

```ts
const bundle = defineBundle({
  list: projectIssuesView,
  detail: issueDetailView,
  sameWatermark: true,
  overflowPreview: { view: issueBodyView, maxBytes: 24 * 1024 },
})

const bodyNavigation = defineListDetail({
  list: issueBodyView,
  detail: issueDetailView,
  params: row => ({ projectId: row.projectId, issueId: row.id }),
  preview: "auto",
  warm: false,
})

const target = client.mount(issueDetailView, { params })
const body = client.resolveDetail(bodyNavigation, { target, params: () => params })
// Read these inside the UI's reactive scope. Dispose both handles on teardown.
const description = () => body.field("description")
const discussion = () => body.field("comments")
```

When the full group fits, no preview query runs. The binding reports `unneeded` for the reserved preview. On overflow the server sets aside the preview allowance **within** the detail budget, packs complete threads into the remainder and requests only the skipped, authorized root IDs. The preview must use the same table, scope, primary key and initial watermark. It must select a direct subset of the detail's root fields with no includes. Its own read policy also applies.

Use one preview row for the entire read-only summary. An unavailable `comments` field means the discussion is unknown. Wait for the exact read before showing an empty state, enabling editing or posting a comment. If the preview also exceeds its budget, the ordinary detail read still works. See [Pulse's detail screen](../examples/fullstack-vite-plus/src/client/surfaces/IssueDetailPage.ts).

### Retry a discussion without reloading the issue

The retry boundary is a subscription. When issue text and discussion need independent retries, use two views scoped to the same project and issue. Have the discussion view project the issue key and include its comments. Mount both immediately so the discussion can start while the body loads.

```ts
import { mountDetailParts } from "@doeixd/uivm/pipeline"

const group = mountDetailParts(client, {
  body: issueBodyView,
  discussion: issueDiscussionView,
}, () => ({ projectId: props.projectId, issueId: props.issueId }))

const issue = group.parts.body.read
const discussion = group.parts.discussion.read

function readComments() {
  if (!group.matches() || !issue.value()) return { state: "hidden" } as const
  const coverage = discussion.coverage()
  if (coverage.reason === "target-failed") {
    return { state: "failed", retry: discussion.retry } as const
  }
  if (coverage.reason === "empty") return { state: "unavailable" } as const
  if (coverage.reason === "row-failed") return { state: "row-error" } as const
  const comments = discussion.value()?.comments
  if (!comments) return { state: "loading" } as const
  return { state: "ready", keys: comments.keys() } as const
}

// Dispose on route change or unmount.
onCleanup(group.dispose)
```

Register each view on both ends. Each must be a distinct primary-key lookup on the same table with matching parameter names and column bindings. Pass one string or finite number per parameter. The group validates every view before it starts the reads. If a mount throws during setup it releases the others. The accessor guards identity. It does not retarget the views on navigation. Dispose the old group and create one for the new route.

Each part exposes its mounted `target` and a guarded `read` resolver. Use `read.value()` for the part's confirmed data. These views can advance independently, so avoid combining their results for decisions requiring a single transaction snapshot.

Only a confirmed issue with an empty comments collection means there are no replies. `retry()` returns `true` when it starts a new read for the current target. It ignores repeated clicks during loading, disposed handles, changed route parameters and rejected writes. A new request epoch keeps earlier replies from replacing the retry. The [integration tests](../packages/planner/test/detail-runtime.test.ts) verify that the body stays mounted and the discussion can recover with zero or more comments.

Pulse normally uses a single exact view with nested comments. In that arrangement a failed subscription affects the entire issue. Pulse hides unconfirmed data, keeps the local draft and offers Retry or Back to Issues. The first Retry starts [separate body and discussion views](../examples/fullstack-vite-plus/src/shared/views.ts) in parallel. If the discussion fails again, Retry discussion refreshes only that part. The title editor keeps its focus and selection. The regular success path opens neither recovery view.

### Limits and fallback

- **Supported shape.** The list and detail select directly from the same table and expose the primary key and scope column. The list has one scope parameter. Project the sort columns and end the order with the unique primary key. The detail binds that scope plus its primary key and may include direct, unwindowed children. See the [Pulse views](../examples/fullstack-vite-plus/src/shared/views.ts).
- **Limits.** The default is ten detail rows and 128 KiB total for serialized initial child frames. The maximum detail count is 100. The lower of the client and server limits wins. The cap applies after executing the query and excludes subsequent live deltas.
- **Large threads.** When the first frame exceeds the cap, the server considers each issue and all of its comments together. It tries the selected issue first if it belongs to the authorized prefix, then the remaining issues in page order. It skips any thread that cannot fit and starts at most one narrower subscription under the original session. The server checks the replacement frame again. If nothing fits or the replacement outgrows the limit, normal reads still work. This can cost one retry and, if configured, one preview query without another browser request.
- **Ownership.** The parent and child are separate live reads on the same connection. The child runs under the parent's session and normal read scopes. Its first frame can be newer than the parent. Opening an issue still establishes an exact subscription. Inspect `client.coverage(issueDetailView, params)` to distinguish a confirmed batch hit from a preview.
- **Fallback.** A server without a matching registration ignores the offer. Unconfirmed offers time out. Changing parent parameters or leaving before delivery cancels pending work. Call `pages.cancelPending()` on an explicit cache clear. Confirmed groups live in the bounded parked cache until eviction, reset or expiry. A click before delivery can still take a cold read.

### Find remaining gaps

Pass the scope and ordered IDs after the page arrives. This reads current coverage for the configured prefix without requesting more data.

```ts
const { ready, empty, missing } = pages.inspect("p-core", list.rows.keys())
```

`ready` contains IDs with complete live exact or batch coverage. `empty` requires an exact live result confirming absence. `missing` includes previews, skipped threads and expired entries. Opening a skipped issue makes the normal exact request. Once it succeeds, the next inspection reflects its new coverage.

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
    maxScopes: 3, maxRows: 400, batchSize: 48,
    pipeline: 3, targetBatchBytes: 48 * 1024,
    settleMs: 350, ttlMs: 30 * 60_000,
  },
});
// Run on route or sidebar membership changes.
warming.update(router.current(), sidebarProjects.values().map(p => p.id));
// On app teardown
warming.dispose();
```

Pulse requests up to three neighbors on either side at user-visible priority. After a 350 ms settling period, the idle sweep can fill three slots with disjoint batches while those reads are pending. It walks outward and waits for the current project before exploring another. The remaining project indexes can share spare pipeline slots. When indexes arrive out of order, the earlier project still gets first use of the detail budget. Hidden tabs, data saver and foreground work can pause dispatch.

A confirmed live batch can supply a complete detail while its exact subscription connects. UIVM lets other warming continue during that confirmation, including on Back. A cold detail, a parameter change or a pending mutation still gets priority. Pulse sets `background.resumeDelayMs: 0` so the next eligible job can run as soon as the last foreground hold ends. The library default remains 150 ms. DevTools reports background work as paused only when all background and idle jobs are suspended and none are in flight.

Moving between details in the same ordered set of projects keeps the pass alive. The next slot uses the new center. Outstanding batches, retries and budget reservations survive the move. An adjacent read can join a compatible pending batch, while an opened detail still gets its own live subscription. Leaving detail, switching the active project or changing the ordered scopes resets the pass. During a cache-clear cooldown, route changes still update the scope. A session reset drops the old scope and preserves the remaining cooldown.

A failed sweep read starts a one-second backoff. Before retrying, the sweep walks the latest confirmed index from the current center. It skips removed keys, pending neighbors and confirmed details. A project index loaded during backoff also satisfies the sweep. Each failed key gets at most one retry per pass. The retry keeps its original row reservation and must still fit the current byte budget. Foreground navigation remains available during backoff.

Pulse groups idle SSE subscriptions for up to 80 ms. When a live batch already supplies an editable issue, Pulse can group that cut's exact subscription with other covered steps for up to 120 ms. This delays exact confirmation. Cold reads, previews, explicit promotions and writes skip both windows. Disconnect cleanup uses separate same-turn batches. Each POST holds at most 32 controls for one connection and client.

The navigation benchmark reports `controlPosts`, `controlMessages`, and `largestBatch` separately from request and SSE bytes. Set `TRACE_BATCHES=1` to print message types, views and priorities per POST. To cross the first three neighbors and compare a longer run, use `STEP_WAIT=20000 STEP_PATH=++++++++++++++++++++++++++++++------` with the command below.

To check the boundary, run this from `examples/fullstack-vite-plus` with Chrome installed (shell syntax shown for Bash).

```sh
CHANNEL=chrome MODES=both,auto DELAY=2000 DWELL=0 STEP_WAIT=2500 \
  STEP_PATH=++++--++-- RAPID=1 CHECK_HITS=all HIT_MS=250 ROUNDS=2 npm run bench:navigation
```

The first three forward steps exercise adjacent reads. The fourth reaches beyond that range. The reversals test reuse while exact subscriptions are still catching up. The gate requires confirmed coverage on every step. Both the issue editor and the comment input must be editable within 250 ms. To observe interruptions instead, set `STEP_WAIT=0 CHECK_HITS=0`. Rapid navigation can leave a preview before its detail arrives. Those interrupted reads do not count as confirmed hits.

In a local Chrome run with the two-second delay, both fixed and automatic warming confirmed all 20 steps per mode. Click-to-edit took 13–32 ms across the 40 steps. With no settling time in a separate fixed-mode run, nine previews were interrupted and the last issue took 1,079 ms to become editable. Timings depend on the machine and available coverage.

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
    maxBytes: 256 * 1024, maxBytesPerSecond: 64 * 1024,
    targetBatchBytes: 32 * 1024,
    settleMs: 1500, ttlMs: 120_000,
  },
})
```

Call `warming.update(match, allowedScopes)` on route changes. Read `warming.inspect()` for a passive summary. Call `warming.setMode("auto")` to apply suggestions or `warming.setMode("observe")` to return to fixed ordering and lookahead. Switching modes on an instrumented sweep preserves samples, existing requests and their byte reservations. Omit it to keep fixed ordering. In all modes the declared route family, allowed scopes, pipeline and row limit still apply. Both byte limits apply if supplied, even during observation.

- The policy tracks cold first-frame latency, warm visits, hover conversions, cost and adoption by distance within the session. Reusing one member credits that member once. Unused members are counted on cut disposal. Resetting the session clears observations.
- Automatic mode reduces lookahead after repeated waste or high cost. It waits at least five seconds between learned adjustments. With enough completed samples in both distance bands it can prioritize farther rows in the current project. The closest three neighbors and the current project still come first. Limited device memory or a slow connection can restrict the sweep to one batch. Hidden tabs and data saver pause new automatic sweeps.
- `maxBytes` reserves estimated detail payload bytes before dispatch, including in-flight batches. A response can exceed its estimate. Index reads and sidebar queries use the scheduler's separate limits. Use server windows for hard response limits.
- `maxBytesPerSecond` reserves up to a second of estimated detail traffic at once. Unused capacity refills over time. In-flight work keeps its reservation, and an oversized response delays the next batch. Changing routes preserves the debit for cancelled requests. Set the rate above the largest expected single-row cost or the sweep will stop when even one row cannot fit. Use the client scheduler's `background.maxBytesPerSecond` to also throttle other speculative reads.
- In `warming.inspect()`, `payloadBytes` counts measured UTF-8 SSE event data before compression, excluding headers. `estimatedBytes` counts transfers without SSE measurements using scheduler byte estimates or the original reservation. Both totals are session-local. `spent` and `reserved` describe only the current pass.

Pulse keeps the fixed policy by default. In the example directory, set `MODES=both,observe,auto`, `STEPS=4`, `STEP_WAIT=8000` and `DELAY=2000` before running `npm run bench:navigation`. Repeat with `DELAY=0`. Use multiple rounds before comparing latency percentiles. Four steps in a fresh session exercise the cold-start policy and cannot demonstrate a learned improvement.

### Pulse browser comparison

This local Chrome run used a confirmed project list, 120 ms hover dwell, two fresh sessions per mode and four consecutive steps per session. The comparison holds preview reuse and sidebar warming constant. `reuse` disables detail warming, `observe` runs fixed warming with telemetry, and `auto` enables adaptation. Run in `examples/fullstack-vite-plus` with Chrome installed.

```powershell
$env:CHANNEL = "chrome"
$env:MODES = "reuse,observe,auto"
$env:ROUNDS = "2"
$env:STEPS = "4"
$env:STEP_WAIT = "1800"
$env:REPORT_JSON = "1"
foreach ($delay in 0, 2000) {
  $env:DELAY = "$delay"
  npm run bench:navigation
}
```

Times are p50 / p95 milliseconds, using nearest rank. With only two first clicks and eight steps per condition, p95 is the slowest observation. Other columns give the range across sessions. Tests were running on the same machine, so small timing differences may be noise.

| Delay | Mode | First editable | Step visible | Step editable | SSE bytes | Fetch/XHR | Peak parked bytes | End cuts | Unclaimed |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | reuse | 58 / 69 | 17 / 24 | 34 / 49 | 166272 | 12 | 24804 | 15 | — |
| 0 | observe | 61 / 82 | 25 / 33 | 25 / 33 | 545474–567368 | 40–41 | 360278–362040 | 34 | 356 |
| 0 | auto | 60 / 74 | 21 / 34 | 21 / 34 | 545511–567406 | 40–41 | 360305–362066 | 34 | 356 |
| 2000 | reuse | 3931 / 3982 | 19 / 30 | 2048 / 2077 | 295608–295624 | 13 | 24796–24800 | 15 | — |
| 2000 | observe | 1876 / 1945 | 20 / 31 | 31 / 1798 | 300959–300981 | 31–32 | 25357–25363 | 17 | 0 |
| 2000 | auto | 1910 / 1917 | 25 / 33 | 33 / 1781 | 300937 | 32 | 25351 | 17 | 0 |

SSE bytes count event data received by Chrome across the session. Fetch/XHR counts include foreground requests. Parked bytes are the scheduler's estimated cache size sampled at navigation boundaries. Unclaimed members are still available from sweep batches at the end of the session. They may be used later. No tracked members expired unused during these short runs.

At 2 s delay, fixed warming delivered a 31 ms median to editable detail on a step, but its slowest step still took 1,798 ms. At zero delay, the run without detail warming used under a third of the SSE bytes and showed the header sooner. Keep the fixed policy as Pulse's default. These samples do not establish a repeatable automatic-policy win at equal cost.
