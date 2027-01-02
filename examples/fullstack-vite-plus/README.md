# Pulse

Pulse is an issue tracker built with [UIVM](../../README.md), Solid 2, Vite+, Drizzle, and SQLite. Open the same project in two tabs, edit an issue, and watch the other tab update. The example shows how a live query drives a list, an editable detail page, and project counts.

[Open the live demo](https://uivm-pulse-demo.pages.dev) · [Browse issues](https://uivm-pulse-demo.pages.dev/projects/p-core/issues) · [Run locally](#run-locally) · [Find the code](#find-the-code)

## Try it in the browser

1. **Compare a cold and a cached visit.** Set **API Delay** to **2s**, choose **Clear Cache**, and open an issue. Watch which fields appear first. Press **j** or **k** to move between issues, then **u** to return to the list.
2. **Search the loaded rows.** Press **/** and type part of a title. The filter runs locally. If the issue is outside the loaded window, choose **Load all** to search the entire project.
3. **Inspect the connection.** Open the UIVM DevTools panel in the bottom corner to inspect live queries and scheduled work. In your browser’s Network tab, look for the `events` stream and `control` requests. Try the same navigation with **API Delay** set to **Off**.

The hosted demo uses a shared database. Use a local copy for the write experiments below.

### What loads while you read an issue

Open a middle issue and watch the Scheduler in DevTools. Up to three neighbors in each direction get user-visible priority together. After 350 ms, Pulse can use idle time to fetch other threads in order of distance while nearby reads are still in flight. It finishes the current project before following the sidebar to other projects. A filtered stepper follows the filter, while background discovery uses the full project index.

Pulse pipelines up to three idle requests, each carrying at most 48 issue IDs from one project. After the current project finishes, other project indexes can load together. Their details still follow sidebar order. It adjusts later batch sizes toward 48 KiB using measured bytes per row. Opening a warmed issue displays its fields and comments immediately. If a live batch already covers the editor, Pulse groups exact subscriptions for up to 120 ms. Cold reads and priority promotions skip that wait. Stepping through issues in the same project recenters the sweep and preserves in-flight work and its budget. Leaving detail or changing the ordered project scopes resets the pass. See the [two-second delay test](../../docs/navigation-warming.md). Completed batches stay available for up to 30 minutes, subject to cache eviction.

Tune [the batch and row limits](src/shared/issue-navigation.ts) and [the project limit](src/shared/routes.ts) to fit your data. Pulse allows 400 additional issues across up to three projects per pass. The scheduler pauses idle reads for hidden tabs, data saver, and foreground work. A row limit cannot bound the size of a single comment thread.

## Run locally

Use Node.js 24 or later and npm. Run the first four commands from the directory where you want to clone the repository. Pulse links to `../../packages/uivm`, so build the workspace before installing the example.

```sh
git clone --depth 1 https://github.com/doeixd/uivm.git
cd uivm
npm ci
npm run build

cd examples/fullstack-vite-plus
npm install
npm run dev
```

Open the address printed by Vite+, normally [localhost:5179](http://localhost:5179). The development server serves the browser app, server-rendered HTML, and the live API. No separate database service or global `vp` install is required.

On first run, [the SQLite adapter](src/db/sqlite.ts) creates `data/pulse.db` and seeds an empty database with projects, issues, and comments. Edits persist across restarts. To experiment without changing that file, set `PULSE_DB_PATH` to `:memory:` before starting the server.

### Try writes and recovery

| Experiment | Steps | What to observe |
| --- | --- | --- |
| Live updates | Open the same project in two tabs. Create a task in one and change its status. | The other tab receives the changes without a reload. |
| Atomic writes | Enter a new issue title and choose **Batch w/ Note**. Open the issue. | The issue and its first comment are created together. |
| Rejected writes | Switch to **Member** and try to delete the issue you just created. | The server rejects the delete. The UI rolls back the optimistic change and shows the error. |
| Offline replay | In **Settings**, choose **Go Offline**. Edit an issue, then return to Settings and reconnect. | Pending writes queue locally and replay in order when the connection returns. |

The role switcher is a demonstration control. Anyone using the demo can select **Admin**. Replace it with application-specific identity and authorization before using real data.

## Keyboard shortcuts

Press **?** for the in-app reference. Leave text fields before using navigation shortcuts.

| Keys | Action |
| --- | --- |
| `Ctrl K` or `⌘ K` | Open the command palette |
| `g o` / `g i` / `g s` | Go to overview, issues, or settings |
| `1` / `2` / `3` | Switch projects |
| `j` / `k` | Move to the next or previous issue. Hold to keep stepping. |
| `o` or `Enter` | Open the focused issue |
| `u` or `Esc` | Return from issue detail |
| `c` / `/` | Focus the new issue field or search |
| `x` / `s` | Toggle completion or cycle status |
| `t` | Switch theme |

## How it works

```mermaid
flowchart LR
  UI[Solid 2 UI] <--> Client[UIVM client]
  Local[Filters, drafts and pins] --> Client
  Client -->|HTTP POST /api/uivm/control| Server[UIVM server]
  Server -->|SSE /api/uivm/events| Client
  Server <--> DB[(SQLite or D1)]
```

The server sends an initial result and subsequent changes over Server-Sent Events (SSE). Browser-owned filters and drafts stay local. In development, the Node runtime also renders the first page and the browser hydrates it. The hosted demo serves the browser bundle from Cloudflare Pages and forwards API traffic to a Worker.

### What keeps navigation responsive?

- **Load the next screen early.** The [browser router](src/client/router-browser.ts) loads route code on demand and starts loading the detail module when the issue list opens, unless the browser requests reduced data usage.
- **Reload without a second wait.** The browser [mirrors confirmed public views](src/client/route-cache.ts) in IndexedDB for up to 24 hours (10 MiB per tab identity), with a smaller sessionStorage fallback. Set the delay to 2 s, open an issue, wait a second after comments appear and refresh in the same tab. The cached thread and stepper can render while live subscriptions revalidate. The first list window is restored even if you previously expanded it. Clear Cache invalidates the mirror.
- **Start with the current route.** [pulseHierarchy](src/shared/routes.ts) names the allowed sidebar destinations. The library infers the next index from the active list and detail plans. The [workspace policy](src/client/issue-warming.ts) reads their view parameters, shares unparameterized reads and skips queries that require an unknown issue ID. On the overview, once the sidebar supplies the project IDs, a single background wave requests shared comment counts and up to three project headers and first pages (25 issues each). Inside a project, its list or sibling index takes precedence. Other sidebar projects start at idle priority. These reads never gate route rendering. The browser can submit seven reads together while the server limits concurrent background execution per client.
- **Prepare data separately from code.** The [navigation policy](src/shared/issue-navigation.ts) uses hover, focus, and navigation direction to prioritize likely destinations. When a project has at most 12 issues and its list has been confirmed for 1.5 seconds, Pulse also preloads the matching issue details and comments, two at a time. On larger lists, rows that stay in the viewport for 500 ms get background detail requests. Scrolling releases offscreen requests, while hover, focus and clicks take priority. Pulse limits detail warming to two concurrent requests and 20 retained details on the list. The [issue list](src/client/surfaces/IssuesPage.ts) can prefetch more rows before expanding the visible window.
- **Step through issues.** Opening an issue preloads the three previous and three next details in filtered order, nearest first, at `user-visible` priority. Hovering or focusing an arrow requests its destination immediately and reuses any pending work. Clicks take critical priority.
- **Skip unused data.** The [list and sibling index](src/shared/views.ts) use `wireProjection: "minimal"` to omit issue descriptions. A comment count update matches its issue by stream key, so only that badge's row runs the mapper.
- **Reuse known values.** [Issue detail](src/client/surfaces/IssueDetailPage.ts) borrows confirmed title and property fields from a compatible list or sibling index while the full detail request runs. The skeleton, preview, and editable panel share five rows. The controls become editable when live data arrives.
- **Avoid work outside the viewport.** Loaded issue titles remain searchable while heavier row controls mount near the viewport. [Control batching](src/client/control-fetch.ts) combines compatible subscriptions and priority updates into fewer requests.

### Compare navigation policies in Chrome

Run `npm run bench:reload` with Chrome installed to compare cold loads and same-tab refreshes under a 2 s delay. It disables SSR and checks the issue list and an issue with comments, then repeats with normalized storage and with IndexedDB disabled. The benchmark also compares the first SSE payloads for the list and sibling index. With [conditional snapshots](../../docs/route-persistence.md#sending-fewer-rows-on-reload), the server confirms which rows to keep and sends values only for new or changed rows. A server restart or expired checkpoint can still require a full snapshot.

Set `VITE_NORMALIZED_ROUTES=true` to try sharing identical rows across queries in a regular build. The default adapter keeps separate rows because these first screens have little overlap.

From this example directory, run `npx playwright install chromium` once and then `npm run bench:navigation`. The [benchmark](bench-navigation.mjs) builds a separate production bundle, starts a loopback server with in-memory SQLite and rotates through four modes with a fresh browser context for each run. `off` disables both list/detail policies, `reuse` enables previews, `warm` enables intent-based preloading and `both` uses the normal Pulse policy. Route code prefetch remains enabled throughout.

By default each mode gets five runs, 500 ms of API delay and a 120 ms hover over the first issue after live list confirmation. Set `ROUNDS`, `DELAY` (0–2000 ms), `DWELL` (ms) or `CHANNEL` (e.g. `chrome`) in the environment to change those defaults. Set `EARLY=1` to allow clicks before live confirmation. A server-rendered row alone cannot supply a confirmed preview.

- `header`, `edit` and `comments` measure milliseconds from click to the first animation frame with the matching visible title, editable title and enabled comment input. `peakCuts` samples active client subscriptions through readiness.
- `sseBytes` counts decoded SSE message data from page load through one API delay plus 300 ms after readiness. `afterListBytes` starts just before the hover. Both include speculation and exclude HTTP framing, scripts and HTML.
- Set `STEPS=50` for 50 more clicks in the same tab, reversing at the end of the list. `DWELL` applies to each click. Set `STEP_WAIT=10000` to allow ten extra seconds for background work before the first step. Select policies with `MODES=off,both`. The initial click, subsequent stepper clicks and final session resources have separate tables. Each reports sample count and nearest-rank p50, p95 and p99. With five runs, both tail percentiles for the first click are the maximum.
- `sessionSseBytes` spans the entire run. Scheduler totals include promotions, evictions and estimated bytes reused or discarded. Repeated adoptions may count the same retained data more than once. The final snapshot reports active cuts, parked views and estimated parked bytes. Exceeding a configured cache limit fails the run.
- With steps enabled, Chrome measures JavaScript heap after garbage collection following the initial click and again after the last step. `heapDeltaBytes` includes retained caches and other page state. Compare several run lengths to check whether retention levels off.

## Find the code

| Start here | Follow the implementation |
| --- | --- |
| [Overview](src/client/surfaces/OverviewPage.ts) | Project cards, aggregate counts, and project creation |
| [Project layout](src/client/surfaces/ProjectLayout.ts) | Persistent header and nested Issues and Settings tabs |
| [Issue list](src/client/surfaces/IssuesPage.ts) | Pagination, search, progressive forms, and batched writes |
| [Issue detail](src/client/surfaces/IssueDetailPage.ts) | Editable fields, sibling navigation, and nested comments |
| [Settings](src/client/surfaces/SettingsPage.ts) | Project editing, offline controls, and roles |
| [App shell](src/client/App.ts) | Sidebar, mobile navigation, shortcuts, palette, and route transitions |
| [Schema](src/db/schema.ts) and [tables](src/shared/tables.ts) | Drizzle definitions, validation, defaults, pins, and drafts |
| [Views](src/shared/views.ts), [fragments](src/shared/fragments.ts), and [routes](src/shared/routes.ts) | Shared queries, nested data, URL parameters, and filters |
| [Browser entry](src/client/main.ts) and [server runtime](src/server/runtime.ts) | Client setup, hydration, API handlers, and persistence |
| [Actions](src/shared/actions.ts), [sessions](src/shared/demo-session.ts), and [latency](src/shared/latency.ts) | Per-client role and delay controls |
| [Compiler entry](src/uivm.app.ts) | Shared declarations for analysis without starting the app |

## Build and deployment

Run the following commands from `examples/fullstack-vite-plus`.

### Node with SQLite

Build the browser assets, then serve them with the [Node entry point](src/server/prod.ts).

```sh
npm run build
npx tsx@4 --conditions=browser src/server/prod.ts
```

Open [localhost:4173](http://localhost:4173). The `tsx` runner resolves the source tree’s `.js` imports to TypeScript files. The current `npm start` script runs plain Node and can fail with `ERR_MODULE_NOT_FOUND` for `src/server/runtime.js`. The browser build alone does not compile that server module.

### Open the first ten issues without a second delay

Pulse requests a [live detail group](../../docs/navigation-warming.md#start-a-detail-group-without-ssr) alongside the project page by default. The server selects up to ten IDs from the authorized page and streams their details and comments over the existing connection. This works in the static demo and with SSR disabled. The list still pays the configured delay. An early click, an active local filter or an oversized first frame can still need a cold read.

On project settings, the [shared bundle](src/shared/issue-bundle.ts) starts with the authorized project, then loads its first issue page and up to ten complete threads. The stepper also receives a live sibling index if its initial result fits within 500 rows and 128 KiB. All speculative snapshots share 256 KiB and must match the initial project watermark. When threads overflow, up to 24 KiB of that budget can deliver read-only issue bodies while comments load. Add `VIA_PROJECT=1 CHECK_LIST_MS=650` to the command below to start on Settings and check the time to visible issues after one delay.

If a live issue request fails, **Retry** loads the issue and its discussion in parallel. If just the discussion fails again, **Retry discussion** leaves your editor, text selection and draft in place. See [the recovery API](../../docs/navigation-warming.md#retry-a-discussion-without-reloading-the-issue).

Set `VITE_PULSE_BUNDLE=false` to disable this path. To test it against an empty HTML shell run `CHANNEL=chrome MODES=bundle NO_SSR=1 FIRST_INDEX=9 CHECK_FIRST_MS=250 COLD=1 DELAY=2000 DWELL=0 ROUNDS=3 npm run bench:navigation`.

### Compare the SSR-only experiment

Set `VITE_PULSE_PREFIX=true` when starting or building the SSR demo to request the first ten rendered issue details and comments alongside list confirmation. Pulse checks the rendered IDs against the hydrated project before starting the batch. The selected issue still opens its own live query. This experiment is off by default and requires a server-rendered issue list. The static demo has no SSR page to draw IDs from.

To test the tenth issue, run `CHANNEL=chrome MODES=prefix FIRST_INDEX=9 CHECK_FIRST_MS=250 COLD=1 DELAY=2000 DWELL=0 ROUNDS=3 npm run bench:navigation`. The [latency plan](../../docs/pulse-latency-plan.md#cold-ssr-page-experiment) explains the timing and limits.

### Cloudflare Pages, Workers, and D1

[Pages Functions](functions/api/%5B%5Bpath%5D%5D.ts) proxy `/api/*` to a [Worker](cloudflare/worker.ts). A Durable Object called `PulseRoom` coordinates live connections. D1 stores the shared records.

To deploy your own instance, configure the following before using Wrangler.

1. In [`cloudflare/wrangler.jsonc`](cloudflare/wrangler.jsonc), choose your own Worker name and D1 database name and ID. Keep the `DB` and `PULSE_ROOM` binding names expected by the Worker.
2. Deploy the Worker with `wrangler deploy --config cloudflare/wrangler.jsonc`. Set `API_ORIGIN` in the Pages function to your deployed Worker URL. The checked-in URL points to the public demo.
3. Leave `VITE_STATIC_DEMO` unset. For the public Pulse demo, set `VITE_ENABLE_DEVTOOLS=true` before running `npm run build`. Open the built app and check that the UIVM button opens the inspector. Vite can include DevTools in the main bundle because Pulse also imports the read tracer. Leave the flag unset for deployments that should hide the inspector.
4. Deploy from this directory with `wrangler pages deploy dist --project-name YOUR_PAGES_PROJECT`. This includes the adjacent `functions/` directory.
5. Open an issue and check that the event stream stays connected and control requests succeed. On the public demo, open the bottom-right DevTools launcher and verify the Queries tab shows live rows.

### Browser-only demo

Set `VITE_STATIC_DEMO=true` before `npm run build` to use the [in-memory runtime](src/client/static-demo.ts). Serve `dist/` with `npm run preview` or a static host that falls back to `index.html` for nested routes. This mode runs the query server inside the browser and requires no API Worker or database.

### Configuration

| Variable | When to set it | Effect |
| --- | --- | --- |
| `PULSE_DB_PATH` | Before starting Node or the dev server | Overrides the default `data/pulse.db` path. Use `:memory:` for a disposable database. |
| `PORT` | Before starting the standalone Node server | Overrides port `4173`. The development port is set in [Vite config](vite.config.ts). |
| `VITE_ENABLE_DEVTOOLS=true` | Before building the connected browser app | Includes the DevTools panel in the production build. Development enables it automatically. |
| `VITE_STATIC_DEMO=true` | Before building | Selects the browser-only demo instead of the connected client. |

## Tests and checks

```sh
npm test           # Run the demo test suites
npx tsc --noEmit   # Type-check the example
npm run check      # Run Vite+ checks
```

Run `npm run test:mobile` with Playwright Chromium installed, or set `CHANNEL=chrome` to use installed Chrome. It builds Pulse and checks touch navigation, project switching, focus, Back, rotation and narrow issue layouts against an in-memory server.

Start with the [full-stack tests](test/fullstack.test.ts) for user flows and [HTTP and SSE tests](test/integration.test.ts) for transport behavior. The [warming](test/background-warming.test.ts), [pagination](test/issues-pagination-ux.test.ts), and [navigation](test/issue4-acceptance.test.ts) suites cover loading states, cached navigation, and delayed responses. See [all demo tests](test/) for additional regression cases.
