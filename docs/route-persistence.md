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
