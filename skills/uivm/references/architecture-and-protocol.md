# Architecture, Cut-Line Planner, Wire Protocol & Formal Invariants

## 1. Cut-Line Planner (`@doeixd/uivm/client` & `@doeixd/uivm/server`)

When you call `defineView(...)`, `analyzeCutPlan` inspects TanStack DB's query IR once at definition time and emits a JSON-serializable `CutPlan`:

```ts
import { planView, serializeView, type CutPlan, type Params } from "@doeixd/uivm/client";

const plan: CutPlan = planView(projectTodos);
const jsonSafe = serializeView(projectTodos); // safe for logging / DevTools / wire inspection
```

### How the Cut Line Splits a Query
Table ownership (`table()` = `"server"`, `localTable()` / `localSingleton()` = `"local"`) determines placement:

| Query Clause | Server Cut (`plan.server`) | Client Graph (`plan.client`) |
|---|---|---|
| `from({ alias: root })` | Root live query over server collection (`plan.root`, `plan.placement`) | Runs the original `view.query` over cut mirrors + local tables |
| `where(...)` conjuncts (split on `and`) | Conjuncts referencing only server aliases (`server.where`; root-only ones in `server.rootWhere`) | Conjuncts referencing any local alias (`client.where`) |
| `innerJoin` / `leftJoin` | Server-owned joined tables (`server.joins`) — side rows sent under `["__tables", alias, key]` | Local-owned joined tables (`client.joins`) — joined locally against mirrors |
| `eq(server.col, local.col)` in `on` or `where` | Extracted into `plan.params` (`key: "${localTable}.${localColumn}"`) and compiled into `inArray` filters on server root/join queries | Still evaluated locally so local edits reconcile immediately |
| `include(...)` subqueries | Server-owned child tables (`server.includes`) — correlated against `rootLive`, streamed under `[parentKey, field, childKey]` | Local-owned child tables (`client.includes`) |
| `orderBy(...)` + `limit(n)` | Pushed down when all `orderBy` refs belong to the root alias; server fetches `limit + overscan`. If `limit` is set with no `orderBy`, defaults to root PK ascending. | Full `orderBy` + `limit` always enforced on client result |

### Overscan
Pass `overscan` to `defineView({ name, tables, query, overscan: 10 })` when client-side local filters (e.g., an unpushed local search predicate) may hide some server-returned rows, to request additional candidates. This can reduce short pages but cannot guarantee enough matches.

### Subscription sharing

A base view can carry root rows, side joins and correlated children through one cut. Derived views can reuse base subscriptions, but distinct sources, parameters, or permission scopes can require multiple cuts. Count physical subscriptions separately from transport connections.

## 2. Wire Protocol (`@doeixd/uivm/core`)

Delta frame JSON codecs use Effect Schema to encode typed clocks and watermarks. Do not assume arbitrary application payloads or error class prototypes survive JSON serialization.

### Core Schemas & Codecs
```ts
import {
  PROTOCOL_VERSION,
  ClockSchema,
  KeyPathSchema,
  EntrySchema,
  DeltaSchema,
  DeltaFrameSchema,
  DeltaFrameWireCodec,
  DeltaFrameJsonCodec,
  encodeDeltaFrame,
  decodeDeltaFrame,
  stringifyDeltaFrame,
  parseDeltaFrame,
  clock,
  isNewerClock,
  pathKey,
  isPathPrefix,
  pathStartsWith,
  createLiveValue,
  setReactiveBridge,
  trackLiveValue,
  trackLiveStream,
  observeReactive,
  type Clock,
  type KeyPath,
  type Entry,
  type Delta,
  type WindowReadyMeta,
  type DeltaFrame,
  type LiveStream,
  type LiveValue,
  type ReactiveBridge,
} from "@doeixd/uivm/core";
```

### Frame & Delta Shape
```ts
type Clock = { readonly serverLsn: bigint; readonly clientSeq: number };
type KeyPath = readonly [string, ...ReadonlyArray<string>]; // NonEmptyArray<string>

type Delta<A = unknown, E = unknown> = {
  readonly path: KeyPath;
  readonly value: Entry<A, E>; // AsyncResult<A, E>
  readonly weight: 1 | -1;     // +1 insert/upsert, -1 retract/delete
  readonly clock: Clock;
  readonly ackClientSeq?: number; // present on cutId === "@ack" frames
};

type DeltaFrame = {
  readonly cutId: string;        // view cutId OR "@ack" / "@action" / "@presence" / "@resync"
  readonly watermark: bigint;    // server LSN (serialized as decimal string in JSON)
  readonly deltas: ReadonlyArray<Delta>;
  readonly paramEpoch?: number;  // monotonic parameter epoch echoed by server
  readonly clientId?: string;
  readonly projectionRevision?: string; // opt-in source revision
  readonly protocolVersion?: number; // PROTOCOL_VERSION = 1
  readonly windowReady?: WindowReadyMeta;
  readonly capabilities?: readonly string[];
  readonly hasMore?: boolean;    // true when `.limit(K)` has additional rows on server
};
```

### KeyPath Conventions Inside `DeltaFrame`
- **`[rootKey]`** — root table row for the cut.
- **`["__tables", alias, rowKey]`** — server side-joined table row (ref-counted across parent joins on server).
- **`[parentKey, field, childKey]`** — correlated `include()` child row (ref-counted by parent key on client).
- **`cutId: "@ack"`, `path: [tableName, key]` (or `["@batch", ""]`)** — mutation acknowledgement carrying `ackClientSeq`, `weight: 1` + `AsyncResult.Success` on commit or `weight: -1` + `AsyncResult.Failure` on rejection.

### Optional projection reuse

On main after 0.7.0, import `createProjectionReuse` from `@doeixd/uivm/protocol`. Pass `projectionReuse: createProjectionReuse([navigation])` to both `createServer` and `db.createClient`. Register the same `defineListDetail` relationships on each side. Leave it off for short labels or frequently changing sources. Full responses remain the default.

1. The client offers `projectionReuse: {}` on a source subscription. A participating server issues a fresh `projectionRevision` on each source frame. No token means no reuse. A revision belongs to a single source cut, and a later server write can invalidate it even if that row did not change.
2. A matching confirmed source allows a target subscribe to carry `projectionReuse: { source, revision, key }`. Only direct, shared strings at least 256 UTF-16 code units long are candidates. The client sends no field values. It skips pending rows. The server validates the connection, client, cut, revision, server watermark and target snapshot. Scoped and compiled cuts use normal delivery. Peers or adapters that drop the optional offer fall back to full frames.
3. For an eligible first response the root delta uses `[key, "@reuse", revision, ...omittedFields]`. Only fields present and equal in both authorized wire rows can be omitted. Identity and route fields stay in the response. The client verifies the retained base, reconstructs the full row, then applies the frame including child deltas. A missing or changed base discards the frame and triggers a full subscription with a higher parameter epoch.
4. Subsequent target updates and ordered child streams follow normal delivery. The list can be disposed after the initial response. Count negotiation metadata and retries when comparing traffic. See the [JSON and binary tests](../../../packages/planner/test/projection-wire.test.ts).

### Client and server messages

Import `ClientMessageSchema`, `ServerMessageSchema`, `decodeClientMessage` and `decodeServerMessage` from `@doeixd/uivm/protocol`. Use the installed schemas for the full wire contract. These are the fields most likely to matter when debugging.

| Client message | Semantics |
| --- | --- |
| `subscribe` | Requires `cutId`, `view`, and `params` (arrays of values keyed by parameter name). Optional `window` contains `requestId` and `limit`. Optional metadata includes `paramEpoch`, `planFingerprint`, `priority`, and `clientId`. |
| `updateParams` | Change `params` for a cut. May carry `paramEpoch` and `limit`. |
| `setLimit` / `setPriority` | Adjust window size or priority. Window requests can include a request ID. |
| `unsubscribe` | Release the named cut. |
| `presence` | Supply `room`, `peerId`, and `op` (join, update, leave), plus optional data. |
| `resync` | Supply `lastWatermark` as a string. |
| `mutate` / `mutateBatch` | Send a client sequence and a single operation or an array of operations. Operations can include `baseVersion` and `baseClientSeq`. |
| `action` | Send `clientSeq`, action name, and optional input. Mark an action idempotent only when replay is safe. |

The server message is `{ type: "frame", frame: DeltaFrame }`. Packet transports wrap messages in envelopes for connection setup and routing. Keep dynamic values portable across codecs by encoding application dates, bigints, and binary values explicitly. The schema handles typed fields such as the watermark.

---

## 3. Epistemic State (`AsyncResult<A, E>`) & Relational Lifts

Every exposed row in `LiveStream<A, E>` is an Effect `AsyncResult<A, E>` (re-exported from `effect/reactivity` via `@doeixd/uivm/core`):

| State | Meaning in `@doeixd/uivm` |
|---|---|
| `Initial` (`waiting: boolean`) | Row key exists but has not resolved yet (e.g., pending initial load). |
| `Success` (`value: A`, `waiting: false`) | Confirmed row matching server watermark and local state. |
| `Success` (`value: A`, `waiting: true`) | Either an optimistic local mutation is in flight (`$hasPendingWrites`), or a parameterized cut transition is awaiting the server's new `paramEpoch` frame (old rows remain mounted with `waiting: true` instead of flashing empty). |
| `Failure` (`cause: Cause<E>`, `previousSuccess: Option<Success<A, E>>`, `waiting: false`) | A mutation on this key was rejected by the server (e.g. `IvmAuthError` or `IvmValidationError`); the optimistic overlay rolled back, and `previousSuccess` retains the last confirmed row so UIs can show inline error banners without losing context. |

### Relational Lift Functions (`@doeixd/uivm/core`)
- `mapEntry(entry, f)` — lifts unary mapping (`AsyncResult.map`).
- `matchesFilter(entry, predicate)` — keeps `Initial` entries mounted (`true`); otherwise evaluates `predicate` against current `Success` or `Failure.previousSuccess` (`AsyncResult.value`).
- `liftInnerJoin(left, right)` — algebraic inner join over two `Entry` values: propagates `waiting = left.waiting || right.waiting`, yields `Initial` if either is `Initial`, and preserves `previousSuccess` pairs when either side is `Failure`.
- `liftLeftJoin(left, right)` — keeps `right` as an `Entry<B, E2>` inside `[A, Entry<B, E2>]` so templates can inspect optional relation loading/error state independently.

---

## 4. Typed Domain Errors (`@doeixd/uivm/core`)

All six domain errors are Effect `Schema.TaggedError` classes with `{ message: string, table?: string, key?: string }`, included in `IvmErrorSchema` so `_tag`, `table`, `key`, and `message` survive JSON/RPC serialization:

| Class | Guard | When Raised |
|---|---|---|
| `IvmAuthError` | `isIvmAuthError` | Table, action, or server `authorize` returns `false` (runs before validation & mutation). |
| `IvmValidationError` | `isIvmValidationError` | Standard Schema v1 `schema`, field `rules`, or `validate` predicate fails, or key mismatch / malformed payload (carries optional `issues?: readonly ValidationIssue[]`). |
| `IvmNotFoundError` | `isIvmNotFoundError` | Unknown table, or `update`/`delete` targeting a missing key. |
| `IvmConflictError` | `isIvmConflictError` | `insert` with a duplicate primary key, OR `versionColumn` optimistic concurrency version mismatch (carries `expectedVersion`, `actualVersion`, and RLS-filtered `currentRow`). |
| `IvmOfflineError` | `isIvmOfflineError` | Non-idempotent `client.action()` called while offline, or transport offline/disconnected errors. |
| `IvmHydrationError` | `isIvmHydrationError` | Malformed `ConfirmedSnapshot` passed to `hydrateClient`. |

Branch exhaustively in templates with `h.matchError(cause, { IvmAuthError, ... })` or programmatically with `Cause.findErrorOption(cause)` / `AsyncResult.builder(entry())`.

---

## 5. Confirmed-Only SSR Hydration & Link Preloading

### SSR Dehydration & Hydration
```ts
import { dehydrateCut } from "@doeixd/uivm/server";
import {
  hydrateClient,
  hydrateFromWindow,
  dehydrateClient,
  type ConfirmedSnapshot,
} from "@doeixd/uivm/client";

// Server (pass `{ session }` for RLS-scoped SSR snapshots):
const snapshot: ConfirmedSnapshot = dehydrateCut(
  server,
  projectTodos,
  { "route.projectId": ["p1"] },
  { session: req.session },
);

// Client (before or after client.mount — seeds mirrors synchronously, zero Initial flash):
hydrateClient(client, snapshot);

// Or when using `createSsrRenderer` (`@doeixd/uivm/ssr`), read & consume `window.__UIVM_SSR__` in 1 call:
const payload = hydrateFromWindow<{ theme: string }>(client); // { snapshot, extra? } | undefined

// Client-side confirmed-only snapshot (never includes pending optimistic writes):
const confirmedOnly = dehydrateClient(client);
```
- `dehydrateCut(server, view?, params?, options?)` runs the cut's root query (with `scope` applied BEFORE `limit`), side joins, and `include()` queries against confirmed server state, returning `{ watermark: string, tables: Record<string, Row[]> }`.
- `hydrateClient` validates `watermark` (non-negative decimal string) and `tables` strictly, throwing `IvmHydrationError` on malformed input, and ignores unknown server table names.
- `hydrateFromWindow(client, { globalKey?, consume? })` reads `globalThis[globalKey]` (default `"__UIVM_SSR__"`), supports both `{ snapshot, extra }` payloads and raw `ConfirmedSnapshot` objects, calls `hydrateClient`, and deletes `globalThis[globalKey]` by default (`consume: true`).
- `dehydrateClient` reads TanStack DB's confirmed `collection.base` rows so unconfirmed optimistic writes are never promoted to authoritative hydration state.
- For full HTML rendering, `<head>` merging, template injection, and streaming responses, see `createSsrRenderer` in [transports-security-persistence.md](transports-security-persistence.md).

### Intent Preloading (`client.preload`)
```ts
// On link hover / pointerdown:
const cancel = client.preload(projectTodos, { "route.projectId": ["p2"] }, { ttlMs: 5_000 });

// Later on navigation — if params match before TTL expires, adopts the warm cut
// with 0 ms latency and 1 total server subscription:
const mounted = client.mount(projectTodos);
```
Calling `preload` again for the same `(view, canonicalParams)` refreshes the TTL timer without opening a second cut. If unadopted when `ttlMs` elapses (or when `cancel()` is called), the preloaded cut is disposed and unsubscribed automatically.

---

## 6. Concurrency models and runtime checks

The repository’s `specs/` directory models selected invariants. Verify the behavior of the actual runtime separately.

- **Parameter changes.** A mounted cut uses `paramEpoch` to reject stale responses. A Solid hook can rebind to a different mount. Use `keepPreviousData` only when retaining results across parameter changes is appropriate.
- **Replay.** The server keeps up to 512 recent acknowledgements in memory. The key includes scope generation, target, client ID and sequence. A matching retry can reuse a cached acknowledgement. Eviction, a different connection scope or a restart can prevent a match. Use durable application-level idempotency for operations that must survive those boundaries.
- **Atomic writes.** The server queues incoming mutations. Test concurrent changes during asynchronous authorization and persistence failures. Check that a rejected batch leaves all affected tables consistent.
