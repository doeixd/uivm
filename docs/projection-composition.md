# Combining confirmed projections

A detail route may already have a title from one query, a priority from another and an assignee from a third. Use `createProjectionReuse` to declare which live queries may supply a **read-only** preview of that detail. Always mount the exact detail to validate membership, receive missing fields and follow later changes.

## Declare a group on the server and client

All four views in this example query the same public `issues` table. The three source views select `{ id, title }`, `{ id, priority }` and `{ id, assignee }`. The target selects those fields plus `description` and filters by primary key.

```ts
import { createProjectionReuse } from "@doeixd/uivm/protocol"
import { identity, metadata, assignment, issueDetail } from "./issues"

export const projectionReuse = createProjectionReuse([], {
  compose: [{
    target: issueDetail,
    sources: [identity, metadata, assignment],
  }],
})
```

Pass `projectionReuse` to both `createServer` and `createClient`. The first argument still accepts existing single list/detail relationships. Use distinct source and target views. The server grants composition only for registered public targets in the same server process. A peer without support sends the full result.

## Read a preview

```ts
const params = { id: "42" }
const coverage = client.coverage(issueDetail, params)

if (coverage.source === "composition") {
  console.log(coverage.preview)
  // { id: "42", title: "Fix login", priority: "high", assignee: null }
  console.log(coverage.missing) // ["description"]
  console.log(coverage.fieldSources?.priority) // { view: "metadata", cutId: ... }
}

const live = client.mount(issueDetail, { params })
// Dispose the mount when its owner leaves the route.
```

Coverage is a passive snapshot. It starts no reads and retains no queries. Read it again when the source changes. A composed preview is a frozen `Readonly<Partial<Row>>`. Missing properties differ from explicit nulls. Even a preview with every field is partial and noneditable until the exact read confirms the target. Use `fieldSources` to inspect which view and cut contributed a field.

## Eligibility and cost

- Only confirmed, online sources with compatible primary keys, route values and direct scalar column mappings qualify. A server-issued authority identifier and shared commit watermark prove a common snapshot. The cut revision identifies the exact source frame. A change to another source can therefore conservatively disable reuse.
- The target must select its primary key and route columns by their original names. Keep targets flat and free of computed columns, joins, includes, custom keys and extra predicates. Incompatible fragment lineage, renamed fields with different origins, scoped reads and injected external collections cannot supply the proof.
- Pending writes, rejections, hydration and storage previews cannot supply a baseline. A conflicting field or mixed snapshot prevents composition. A group accepts at most eight source views. Lookup checks at most 32 candidate mounts per key and at most 64 direct fields per source.
- Small rows still get a local preview. The wire path estimates the cost of source references, field masks, grants and the response marker. It offers a complement only when shared string bytes exceed that estimate. The server still executes the exact authorized query, checks each source and compares every omitted field with the actual target row.
- The client reconstructs the first response atomically. A changed or evicted source while the response is in flight triggers one full resubscription. Later changes follow the usual live delta path. This optimization does not change SQL projection, query membership, ordering or write permissions.

See the [executable comparison tests](../packages/planner/test/projection-composition.test.ts) for JSON and binary round trips, full-response fallbacks, mixed revisions, eviction and repeated updates.
