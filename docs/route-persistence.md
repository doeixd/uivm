# Incremental route persistence

Use `persistRouteDeltas` for route data that should survive disposal of a live query. A bounded in-memory cache supplies previews during navigation. The adapter persists confirmed rows so a new client can also reuse them.

```ts
import { indexedDBRouteStorage, persistRouteDeltas } from "@doeixd/uivm/persistence";

const cache = persistRouteDeltas(client, {
  adapter: indexedDBRouteStorage(),
  key: "tracker",
  scope: JSON.stringify([workspaceId, viewerId, role]),
  version: 1,
  views: ["projectIssues", "issueDetail"],
  maxEntries: 64,
  maxBytes: 10 * 1024 * 1024,
  ttlMs: 120_000,
  writeDelayMs: 250,
  onError: error => console.warn("Route cache unavailable", error),
});
```

Install the cache before mounting routes. Mount immediately to overlap the storage read with the network. A late cache hit can populate a still-loading view. A live response always wins. Await `cache.ready` before mounting only if the first render needs to include available previews.

A preview is scoped to one view and its exact parameters. The first server frame reconciles changed and removed records. After the initial capture, each mirror reports changed keys. A flush reads those keys from the confirmed base, skips pending writes, and commits row changes and route metadata atomically. Restoring a paginated query uses its declared first window. Set `includeWarm: true` to include warm and parked cuts. The entry limit counts queries, so choose bounded queries when their child records can be large.

Set `maxBytes` for JSON-compatible data to cap the sum of the UTF-8 JSON sizes of each `{ record, rows }` in one namespace. This excludes IndexedDB overhead and other tabs. The cache counts changed rows incrementally. It keeps whole queries, prioritizes foreground cuts at flush, and drops entries that no longer fit. Omit the option to skip byte accounting. The limit does not bound the initial adapter read.

IndexedDB upgrades the store on first use and removes up to 256 expired entries across namespaces on the first connection per adapter. A blocked upgrade reports an error. If another tab has reclaimed the baseline of a sleeping tab, a patch fails atomically so the next capture can write a complete replacement.

Only opt in to data safe for browser storage, including any hidden columns and nested rows. Use a different scope per identity and permission set. Increment the version for incompatible schemas. Use independent keys for concurrent writers. On sign-out, `await cache.clear()` and call `cache.dispose()` before switching identities. A client session reset also retires the binding and initiates asynchronous removal. Reinstall it for the new session.

If you leave a route before the write delay expires, the cache captures its confirmed changes before releasing the live query. For ordinary teardown, `await cache.flush()` before `cache.dispose()` if you need pending writes saved. The page-hide flush is best effort. Storage failures report through `onError` and leave the live connection usable.

Set `restore: false` to skip previews from previous sessions. The adapter still reads the namespace so expired entries and entries over the limit can be removed. A new binding in the same runtime waits for any reset already clearing its namespace.

## Sending fewer rows on reload

For public single-table lists, the server can confirm which cached rows still belong in the result. Start with the same allowlist on both peers. Keep the history instance alive for the lifetime of one server.

```ts
import { createRouteResumeServer } from "@doeixd/uivm/pipeline";
import { createServer } from "@doeixd/uivm/server";

const routeResume = createRouteResumeServer({
  views: ["projectIssues", "projectIssueIndex"],
  maxEntries: 64, maxRows: 1000, maxBytes: 2 * 1024 * 1024, ttlMs: 120_000,
});
const server = createServer({ ...serverOptions, routeResume });
```

Wrap the transport before client creation. Give the same binding to the route store before mounting. When using a bundle, place the resume wrapper next to the network so bundle handling sees the restored frame.

```ts
import { createRouteResumeClient } from "@doeixd/uivm/pipeline";
import { indexedDBRouteStorage, persistRouteDeltas } from "@doeixd/uivm/persistence";

const views = ["projectIssues", "projectIssueIndex"];
const resume = createRouteResumeClient({
  views,
  waitForRestoreMs: 100,
  onResume: (view, reused, received) => console.log(view, reused, received),
});
const client = db.createClient({ ...clientOptions, transport: resume.wrap(transport) });
const cache = persistRouteDeltas(client, {
  adapter: resume.storage(indexedDBRouteStorage()),
  key: "tracker", scope: JSON.stringify([workspaceId, viewerId, permissions, tabId]),
  version: 1, views,
});
```

The checkpoint is a SHA-256 digest computed from the exact keys and JSON projections in the committed snapshot. Sorting by key lets the database return rows in a different order. The client pins a private copy for the outstanding request. The optional wait (zero by default) gives a pending disk read a head start on eligible subscriptions only.

The server runs the current query as usual. For an exact history match, the first frame contains the current order, references to unchanged rows and full values for changed or inserted rows. Omitted rows disappear during normal snapshot reconciliation. Subsequent live deltas continue on the same subscription. This saves transfer bytes while still doing the initial query and fingerprinting work. Intermediate changes made while disconnected are not replayed individually.

Use this for unscoped dynamic queries with JSON root rows. Keep the authorization namespace current and clear the binding on session changes. The server stores row fingerprints under view, parameters and digest. It never uses a digest to grant access. Scoped reads, missing or expired history, incompatible frames and responses that would grow on the wire use full snapshots. Restarting the server loses the optimization until it registers another snapshot. A checkpoint derived after later edits may also miss if that exact state was never registered.

## Sharing identical rows between queries

When several queries contain many of the same rows, try a normalized adapter. Give it a dedicated IndexedDB database name.

```ts
import { normalizedIndexedDBRouteStorage } from "@doeixd/uivm/pipeline";
import { persistRouteDeltas } from "@doeixd/uivm/persistence";

const shared = persistRouteDeltas(client, {
  adapter: normalizedIndexedDBRouteStorage("tracker-shared-v1"),
  key: "tracker",
  version: 1,
  scope: JSON.stringify([workspaceId, viewerId, permissions, tabId]),
  views: ["allIssues", "myIssues"],
  maxBytes: 10 * 1024 * 1024,
});
```

Use plain JSON values. Two queries share a stored row only when namespace, table, key and the complete projected value match. Object property order can differ. Array order matters. If only one query changes, the other keeps its previous version. A single transaction updates query membership, reference counts, row values and metadata. Removing the last reference deletes the row. A missing reference or inconsistent count invalidates the read.

The byte budget counts each query in full. Measure overlap first. Storing references and comparing values costs extra work, especially for small rows or queries with different projections. The adapter supplies previews and still obtains a fresh authorized snapshot on reconnect.

Use `memoryRouteStorage()` for tests or session-local retention. Share that adapter instance across clients to simulate reloads. A custom `RouteStorage` implements `read`, `apply`, and `clear`. Apply each group of route replacements, patches, and drops in a single transaction. The existing synchronous `persistRouteData` API remains available for small Web Storage snapshots.
