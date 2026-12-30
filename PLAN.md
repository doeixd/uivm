# Specification & Implementation Blueprint: UI View Maintenance (`@doeixd/uivm`)

> **Historical design document.** The examples, version numbers and constraints below describe the original design. For current behavior, use the [project README](README.md), [agent skill](skills/uivm/SKILL.md) and [public exports](skills/uivm/references/api-reference.md).

This document records the **original v0.3 blueprint** for `@doeixd/uivm` (**UI View Maintenance** — modular workspace packages `@doeixd/uivm-core`, `@doeixd/uivm-planner`, `@doeixd/uivm-dom`, plus umbrella `@doeixd/uivm`): a single-graph Incremental View Maintenance (IVM) runtime where the server and browser run the same relational queries and a fine-grained **SolidJS 2.0** DOM graph is the terminal `V` operator.

It is written to be **strictly unambiguous** for any implementing agent: follow the exact dependency choices, file manifest, verified API signatures, type-safety contracts, performance notes, and guardrails below.

---

## 0. Hard Architectural Rules & Guardrails

### Dependency Ownership Table (Non-Negotiable)

| Concern | Owned By | Exact Primitives to Use |
|---|---|---|
| **IVM engine, queries, joins, nested relations, indexing, optimistic tx** | `@tanstack/db` (`1.0.0-rc.1.10`) | `Query`, `BaseQueryBuilder`, `IR` (`CollectionRef`, `PropRef`, `Value`, `Func`, `IncludesSubquery`, `collectPropRefs`), `createCollection`, `createLiveQueryCollection`, `localOnlyCollectionOptions`, `BasicIndex`, `autoIndex: "eager"`, `include`, `toArray`, `materialize`, `eq`/`and`/`or`/`not`/`inArray`/etc., `walkExpression`, `deepEquals`, virtual `$hasPendingWrites` |
| **Epistemic state, wire codecs, errors, structural equality** | `effect` (`4.1.7`) | `AsyncResult` (`effect/reactivity`: `initial`, `success`, `failure`, `fail`, `map`, `match`, `builder`, `value`, `waiting`, `waitingFrom`, `failureWithPrevious`, `Schema`), `Schema` (`Struct`, `Array`, `NonEmptyArray`, `BigIntFromString`, `Literals`, `Unknown`, `Defect`, `optionalKey`, `toCodecJson`, `fromJsonString`, `encodeSync`, `decodeUnknownSync`), `Cause`, `Option`, `Equal` |
| **Fine-grained DOM reactivity & cascading scope disposal** | `solid-js` (`^2.0.6` — **SolidJS 2.0**, core package only, zero JSX compiler, **no `@solidjs/web` needed**) | `createRoot`, `createSignal`, `createMemo`, `createEffect` (**2.0 split-phase `(compute, apply)`**), `flush`, `onCleanup`, `untrack`, `getOwner`, `runWithOwner` |

> **Bundle-size design call:** We intentionally depend **only** on `solid-js` (core reactivity ~3–4 KB gz) and **not** `@solidjs/web`. Because our `h` proxy constructs real DOM nodes directly and binds reactive closures with Solid 2.0's split-phase `createEffect`, skipping `@solidjs/web` eliminates hydration, event-delegation, and template-cloning dead code from client bundles.

### DO NOTs (Common Mistakes to Avoid)
1. **DO NOT** keep `snabbdom` or `foldkit` in `package.json` or any `packages/*/package.json`. Remove both and install `solid-js` (`^2.0.6`).
2. **DO NOT** write Solid 1.x code with Solid 2.0! Specifically:
   - `batch()` is **REMOVED** in Solid 2.0 — writes are automatically microtask-batched! Call **`flush()`** ONLY when synchronous DOM settlement is explicitly required (e.g., immediately after an optimistic click or in unit tests).
   - `createEffect` is **SPLIT-PHASE `(compute, apply)`** in Solid 2.0:
     ```ts
     createEffect(
       () => computeTrackedValue(), // tracking phase ONLY (no DOM mutations!)
       (nextValue) => {             // apply phase (DOM mutations + optional cleanup return)
         el.className = nextValue;
         return () => { /* cleanup */ };
       },
     );
     ```
     **NEVER** mutate the DOM inside the compute function, and **NEVER** use the old 1.x single-argument `createEffect(() => { el.className = x(); })` shape!
   - **Nested `createRoot(...)` IS OWNED BY ITS PARENT BY DEFAULT** in Solid 2.0! Disposing a parent root automatically disposes every nested key root and nested `h.keyedList` root.
   - **Top-level reactive reads warn in dev:** Inside `render(entry, key)` or component functions, NEVER read `entry()` at the top level unless explicitly wrapped in `untrack(...)` — read it inside reactive attr/child closures, `createMemo`, or `h.matchEntry`.
   - **Writes inside owned scope throw in dev (`REACTIVE_WRITE_IN_OWNED_SCOPE`):** NEVER call a signal setter inside a `createMemo`, an effect's `compute` phase, or a `render` body. Seed signals with `createSignal(initialValue)` and update them only from external stream listeners / event handlers / effect `apply` functions.
   - **Verify installed exports first:** Immediately after `npm install solid-js`, check `node_modules/solid-js/types/index.d.ts` and `node_modules/solid-js/CHEATSHEET.md` to confirm exact 2.0.6 export signatures before writing code.
3. **DO NOT** let Vitest load `solid-js`'s Node server build! Look at `solid-js@2.0.6`'s `package.json` exports: `"node"` appears *before* `"browser"` and maps to `./dist/server.dev.js`! In `vitest.config.ts`, configure `resolve: { conditions: ["browser", "development"] }` **and** verify in a quick smoke assertion that `createEffect` actually runs in `happy-dom` (if Vitest still matches `"node"` first, alias `"solid-js"` in `vitest.config.ts` to `solid-js/dist/solid.dev.js`).
4. **DO NOT** write a custom JS expression/query evaluator (delete `packages/planner/src/evaluate.ts`) or duplicate query AST/compiler (delete `packages/planner/src/compile.ts`). Both server and client MUST execute inside `@tanstack/db`.
5. **DO NOT** write a custom JSON/BigInt/Error wire serializer in `@ivm/core`. Use `Schema.fromJsonString(Schema.toCodecJson(DeltaFrameSchema))` with `Schema.BigIntFromString` and `AsyncResult.Schema({ success: Schema.Unknown, error: Schema.Defect() })`.
   - **Gotcha (`effect@4.1.7`):** `Schema.BigInt` encodes to native `bigint` (breaks JSON!). You **MUST** use `Schema.BigIntFromString` + `Schema.toCodecJson(...)`.
   - **Gotcha (`effect@4.1.7`):** Use `Schema.Defect()` (not `Schema.Unknown`) for `error` in `AsyncResult.Schema` so `Error` instances round-trip as real `Error` instances while plain string/object errors also round-trip cleanly.
6. **DO NOT** forget `autoIndex: "eager"` and `defaultIndexType: BasicIndex` on every TanStack DB collection (server tables, client mirrors, local tables). Without them, TanStack DB falls back to O(N) scans and logs stderr warnings.
7. **DO NOT** use `[name: string]: any` on the `h` proxy or `as any` on `client.tx` / `mounted.rows` / `h.keyedList`. All public APIs MUST have full end-to-end TypeScript inference (see §2, §3, §4).
8. **DO NOT** re-invoke `render(entry, key)` on updates inside `h.keyedList`. `render` is called **once** when a key enters; subsequent deltas call `slot.setEntry(() => nextEntry)` (plus `flush()` if synchronous settlement is requested, or letting Solid 2.0's microtask batch settle).
9. **DO NOT** walk the DOM with `querySelectorAll("*")` to dispose nested lists. Register `onCleanup(() => listMount.dispose())` on the active Solid owner — Solid 2.0's parent-owned `createRoot` tree handles cascading disposal automatically.
10. **DO NOT** use `JSON.stringify(a) === JSON.stringify(b)` for row equality. Use `deepEquals` from `@tanstack/db` for plain objects and `Equal.equals` from `effect` for `AsyncResult`.
11. **DO NOT** call `preload()` or `loadSubset()` inside TanStack DB's `onInsert` / `onUpdate` / `onDelete` handlers (deadlocks the sync commit queue). Only await the `@ack` promise.
12. **DO NOT** set `gcTime: 0` on live queries expecting immediate GC (in TanStack DB, `gcTime: 0` disables GC). Always call `.cleanup()` explicitly in `dispose()`.
13. **DO NOT** use star imports from `effect` (`import * as Effect from "effect"`) or mix server/client code in a single entry without subpath exports — keep all packages tree-shakeable (`"sideEffects": false`).
14. **DO NOT** replace TanStack DB tables with Solid 2.0 `createOptimisticStore` or stack `createOptimisticStore` on top of TanStack DB mirrors. TanStack DB owns all relational IVM (`join`, `where`, `orderBy`, `include`, indexing) and optimistic transactions (`$hasPendingWrites` + rollback to `AsyncResult.Failure(previousSuccess)`). Reserve Solid 2.0 `createProjection` / `createOptimisticStore` strictly for pure UI-only, non-relational state (e.g., O(1) hover/selection flags or transient widget state that never joins against tables).

---

## 1. Repository, Bundle Size & Packaging Configuration

### Root `package.json`
- **Remove** `"foldkit"` and `"snabbdom"` from `dependencies`.
- **Add** `"solid-js": "^2.0.6"` to `dependencies`.
- **Keep** `"@tanstack/db": "1.0.0-rc.1.10"` and `"effect": "4.1.7"`.

### Workspace `package.json` Hygiene (Bundle Size & Tree-Shaking)
Add `"sideEffects": false` to `packages/core/package.json`, `packages/planner/package.json`, and `packages/dom/package.json`.

In `packages/planner/package.json`, add **subpath exports** so browser bundles never ship server `CutSession` code and server bundles never ship client mirror code:
```json
{
  "name": "@ivm/planner",
  "sideEffects": false,
  "exports": {
    ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" },
    "./client": { "types": "./dist/client-entry.d.ts", "import": "./dist/client-entry.js" },
    "./server": { "types": "./dist/server-entry.d.ts", "import": "./dist/server-entry.js" },
    "./testing": { "types": "./dist/testing.d.ts", "import": "./dist/testing.js" }
  }
}
```
- `packages/planner/src/client-entry.ts` exports `query.js`, `plan.js`, `collections.js`, `transport.js`, `client.js`, `hydrate.js` (no `server.js`).
- `packages/planner/src/server-entry.ts` exports `query.js`, `plan.js`, `collections.js`, `transport.js`, `server.js`, `hydrate.js` (no `client.js`).
- `packages/planner/src/testing.ts` exports `createMemoryHarness`, `fixture` (zero production bundle cost).
- `packages/planner/src/index.ts` re-exports everything for tests and full-stack convenience.

In `packages/dom/package.json`:
- Replace `"snabbdom"` with `"solid-js": "^2.0.6"`.
- Set `"sideEffects": false`.

### `vitest.config.ts` (SolidJS 2.0 Browser Build Resolution)
> **CRITICAL:** In `solid-js@2.0.6`, the `"node"` export condition points to `dist/server.dev.js` and is listed *before* `"browser"`. Verify during Milestone 3 that `solid-js` resolves to `dist/solid.dev.js` under Vitest!
```ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    conditions: ["browser", "development"],
    // If Vitest's Node runner still prefers the "node" export condition over "browser",
    // add an explicit alias to "solid-js/dist/solid.dev.js" here.
  },
  test: {
    environment: "happy-dom",
    include: ["packages/*/test/**/*.test.ts"],
  },
});
```

### Target File Manifest

| File | Action | Purpose |
|---|---|---|
| `packages/core/src/index.ts` | **Rewrite (slim)** | `effect/Schema` wire protocol (`Clock`, `KeyPath`, `Entry`, `Delta`, `DeltaFrame`, JSON codec), `LiveStream<A, E>`, clock/path helpers, `matchesFilter`, `liftInnerJoin`, `liftLeftJoin`, named re-exports from `effect` & `effect/reactivity`. |
| `packages/core/test/core.test.ts` | **Update** | Tests for `AsyncResult` lifts (FR-1, FR-8), `Schema` JSON round-trip (BigInt, `Error` instances, plain errors, `Initial`, `Success`, `Failure` + `previousSuccess`), clock/path helpers. |
| `packages/planner/src/evaluate.ts` | **DELETE** | Replaced entirely by native `@tanstack/db` live queries. |
| `packages/planner/src/compile.ts` | **DELETE** | Replaced by `collections.ts` + `new BaseQueryBuilder(ir)`. |
| `packages/planner/src/query.ts` | **Rewrite (slim)** | Strongly-typed `table<Row>()`, `localTable<Row>()`, `getTableMeta()`, `defineView()` using TanStack DB's native `Query` builder, `InferViewRow<TBuilder>` type extractor, and re-exports of TanStack DB query operators (`eq`, `gt`, `gte`, `lt`, `lte`, `and`, `or`, `not`, `inArray`, `like`, `ilike`, `isNull`, `isUndefined`, `coalesce`, `caseWhen`, `include`, `toArray`, `materialize`, `count`, `sum`, `avg`, `min`, `max`). |
| `packages/planner/src/plan.ts` | **Rewrite** | Inspects TanStack DB `QueryIR` (`qb._getQuery()`) to produce a serializable `CutPlan` and builds server `BaseQueryBuilder` queries (`buildServerRootQuery`, `buildServerSideJoinQuery`, `buildServerIncludeQuery`). |
| `packages/planner/src/collections.ts` | **Create (small)** | `createManualCollection`, `createLocalCollection` (both with `autoIndex: "eager"`, `defaultIndexType: BasicIndex`), `cleanRow` (strips `$*` virtual props). |
| `packages/planner/src/transport.ts` | **Keep & tighten** | `ClientMessage`, `ServerMessage`, `Transport`, `createInMemoryTransport`, `createTransportFromSocket` (default codec uses `@ivm/core`'s `stringifyDeltaFrame` / `parseDeltaFrame`). |
| `packages/planner/src/server.ts` | **Refactor** | `createServer` + `CutSession` using `plan.ts`, `deepEquals`, single-watermark `DeltaFrame` multiplexing, typed `server.insert`/`update`/`delete`, and `@ack` frames. |
| `packages/planner/src/client.ts` | **Refactor** | `createClient` + `MountRuntime` running native `@tanstack/db` live queries over `rootMirror` + `sideMirrors` + `includeMirrors` + `localCollections`, stable `CollectionLiveStream` for `include()`, typed `ClientTx`, FR-6 param-waiting, FR-9/10/11 optimistic + rollback via `$hasPendingWrites`. |
| `packages/planner/src/client-entry.ts` | **Create** | Client-only barrel export (tree-shakes `server.ts` out of browser bundles). |
| `packages/planner/src/server-entry.ts` | **Create** | Server-only barrel export (tree-shakes `client.ts` out of server bundles). |
| `packages/planner/src/hydrate.ts` | **Create (small)** | Confirmed-only SSR snapshot helpers (`dehydrateCut` / `dehydrateClient` / `hydrateClient`) — never serializes pending optimistic overlays as authoritative state. |
| `packages/planner/src/testing.ts` | **Create (small)** | `@ivm/planner/testing`: `createMemoryHarness({ views, tables, initialData, localData })` and typed `fixture(view, row)` helper. |
| `packages/planner/src/index.ts` | **Update** | Full barrel re-exporting all planner modules. |
| `packages/planner/test/basic.test.ts` | **Update** | Uses native TanStack DB query builder + zero `as any` casts on `mounted.rows` and `client.tx`; verifies 0 TanStack DB index warnings. |
| `packages/dom/src/types.ts` | **Create** | Full strict TypeScript definitions for the `h` proxy API (`TagBuilder<El>`, `HTMLElementTagNameMap`/`SVGElementTagNameMap`, typed attributes/props/ARIA/Data/events, `MaybeAccessor<T>`, `ClassValue`, `StyleValue`, `KeyedListOptions<A, E, TTag>`, `MatchEntryOptions`). |
| `packages/dom/src/index.ts` | **Rewrite** | SolidJS 2.0-backed Foldkit-style `h` proxy (real DOM nodes, split-phase `createEffect` reactive bindings, cached tag/attr factories), `h.keyedList` (per-key `createRoot` + `createSignal`, fast-path `syncOrder`, parent-owned `onCleanup` disposal), `h.matchEntry` (tag-memoized `AsyncResult` branching), `mount`, `flush`, `activeKeyedListCount`. |
| `packages/dom/test/dom.test.ts` | **Update** | Tests typed `h` proxy (static + reactive attrs/props/class/style/aria/data/events), `h.matchEntry`, `h.keyedList` (0 post-mount `render` calls, Solid 2.0 microtask batching + `flush()`, ordering, automatic parent-owned cascading disposal). |
| `packages/dom/test/integration.test.ts` | **Update** | End-to-end NFR-1..NFR-4 tests with zero `as any` casts on user template/tx code. |

---

## 2. Package 1: `@ivm/core` Exact Design

### Verified Wire Protocol Schema (`effect@4.1.7`)
**Empirically verified** against `effect@4.1.7`:

```ts
import { Cause, Equal, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";

export const ClockSchema = Schema.Struct({
  serverLsn: Schema.BigIntFromString,
  clientSeq: Schema.Number,
});
export type Clock = typeof ClockSchema.Type;

export const KeyPathSchema = Schema.NonEmptyArray(Schema.String);
export type KeyPath = readonly [string, ...ReadonlyArray<string>];

export type Entry<A, E = unknown> = AsyncResult.AsyncResult<A, E>;

export const EntrySchema = AsyncResult.Schema({
  success: Schema.Unknown,
  error: Schema.Defect(),
});

export const DeltaSchema = Schema.Struct({
  path: KeyPathSchema,
  value: EntrySchema,
  weight: Schema.Literals([1, -1]),
  clock: ClockSchema,
  ackClientSeq: Schema.optionalKey(Schema.Number),
});

export type Delta<A = unknown, E = unknown> = {
  readonly path: KeyPath;
  readonly value: Entry<A, E>;
  readonly weight: 1 | -1;
  readonly clock: Clock;
  readonly ackClientSeq?: number;
};

export const DeltaFrameSchema = Schema.Struct({
  cutId: Schema.String,
  watermark: Schema.BigIntFromString,
  deltas: Schema.Array(DeltaSchema),
});

export type DeltaFrame = {
  readonly cutId: string;
  readonly watermark: bigint;
  readonly deltas: ReadonlyArray<Delta>;
};

export const DeltaFrameWireCodec = Schema.toCodecJson(DeltaFrameSchema);
export const DeltaFrameJsonCodec = Schema.fromJsonString(DeltaFrameWireCodec);

export const encodeDeltaFrame = (frame: DeltaFrame): unknown =>
  Schema.encodeSync(DeltaFrameWireCodec)(frame as any);

export const decodeDeltaFrame = (wire: unknown): DeltaFrame =>
  Schema.decodeUnknownSync(DeltaFrameWireCodec)(wire) as DeltaFrame;

export const stringifyDeltaFrame = (frame: DeltaFrame): string =>
  Schema.encodeSync(DeltaFrameJsonCodec)(frame as any);

export const parseDeltaFrame = (json: string): DeltaFrame =>
  Schema.decodeUnknownSync(DeltaFrameJsonCodec)(json) as DeltaFrame;
```

### `LiveStream` Interface
```ts
export interface LiveStream<A = unknown, E = unknown> {
  readonly path?: KeyPath;
  keys(): readonly string[];
  get(key: string): Entry<A, E> | undefined;
  entries(): ReadonlyMap<string, Entry<A, E>>;
  subscribe(listener: (deltas: ReadonlyArray<Delta<A, E>>) => void): () => void;
  dispose?(): void;
}
```

### Algebraic Lift Rules (§4 / FR-1 / FR-8)

| Left input | Right input | `liftInnerJoin(left, right)` | `liftLeftJoin(left, right)` |
|---|---|---|---|
| `Initial` | Any | `Initial (waiting: l.waiting \|\| r.waiting)` | `Initial (waiting: l.waiting)` |
| `Success(a)` | `Initial` | `Initial (waiting: true)` | `Success([a, Initial]) (waiting: true)` |
| `Success(a)` | `Success(b)` | `Success([a, b]) (waiting: l.waiting \|\| r.waiting)` | `Success([a, Success(b)]) (waiting: l.waiting \|\| r.waiting)` |
| `Success(a)` | `Failure(prev: Some(b))` | `Failure(right.cause, prev: Some([a, b]), waiting: l.waiting \|\| r.waiting)` | `Success([a, Failure(prev: Some(b))]) (waiting: l.waiting \|\| r.waiting)` |
| `Success(a)` | `Failure(prev: None)` | `Failure(right.cause, prev: None, waiting: l.waiting \|\| r.waiting)` | `Success([a, Failure(prev: None)]) (waiting: l.waiting \|\| r.waiting)` |
| `Failure(cause, prev)` | Any | `Failure(left.cause, prev: join(prev(left), val(right)), waiting: l.waiting \|\| r.waiting)` | `Failure(left.cause, prev: map(prev(left), l => [l, right]), waiting: l.waiting)` |

- **`mapEntry`**: delegate directly to `AsyncResult.map` (re-export `export const mapEntry = AsyncResult.map` or typed wrapper preserving 2-arg call `mapEntry(entry, f)` via `AsyncResult.map(entry, f)`).
- **`matchesFilter(entry, predicate)`** (FR-8):
  - `AsyncResult.isInitial(entry)` → `true` (keep pending rows mounted).
  - Otherwise `Option.match(AsyncResult.value(entry), { onNone: () => false, onSome: predicate })`.
- **Helpers to keep:** `clock(serverLsn = 0n, clientSeq = 0)`, `isNewerClock(a, b)`, `pathKey(path)`, `isPathPrefix(prefix, path)`, `pathStartsWith(path, prefix)`.
- **Typed Domain Errors (`Data.TaggedError` / `Schema.TaggedError`):** Export narrow, structured error classes so server denials/failures survive the wire codec cleanly and templates can exhaustively branch with `AsyncResult.builder(entry()).onErrorTag(...)`:
  - `IvmAuthError` (server `authorize` gate returned `false`)
  - `IvmValidationError` (Standard Schema or `validate` predicate rejected row)
  - `IvmNotFoundError` (update/delete on missing row)
  - `IvmConflictError` (duplicate key or server revision conflict)
  - `IvmOfflineError` (transport unavailable)
  - `IvmHydrationError` (malformed SSR snapshot)
  - Plus type guards (`isIvmAuthError`, `isIvmValidationError`, …).
- **Named re-exports:** `AsyncResult`, `Cause`, `Equal`, `Option`, `Schema`.
- **Remove:** `ReconciliationStore`, custom `serializeError`/`deserializeError`/`serializeEntry`/`deserializeEntry`.

---

## 3. Package 2: `@ivm/planner` Exact Design (TypeScript DX + Performance)

### 3.1 Strongly Typed Table Descriptors & `defineView` (`packages/planner/src/query.ts`)

```ts
import type { Collection, InferResultType, InitialQueryBuilder, QueryBuilder } from "@tanstack/db";
import type { LiveStream } from "@ivm/core";

export type TableKind = "server" | "local";

export interface TableMeta<Row extends object = any, InputRow extends object = Row> {
  readonly kind: TableKind;
  readonly name: string;
  readonly keyColumn: string;
  readonly getKey: (row: Row) => string;
  /** Optional Standard Schema v1 validator (Effect `Schema.toStandardSchemaV1`, Zod, Valibot, ArkType) forwarded natively to TanStack DB and run on server writes. */
  readonly schema?: StandardSchemaV1<InputRow, Row>;
  /** Optional lightweight sync predicate (returns `false` or throws -> `IvmValidationError`). */
  readonly validate?: (row: Row) => void | boolean;
  /** Optional per-table server write gate; returning `false` short-circuits BEFORE validation/mutation with `IvmAuthError`. */
  readonly authorize?: (ctx: {
    readonly op: "insert" | "update" | "delete";
    readonly key: string;
    readonly row?: Row;
    readonly session?: unknown;
  }) => boolean | Promise<boolean>;
}

export interface TableOptions<Row extends object, InputRow extends object = Row> {
  readonly key?: (keyof Row & string) | ((row: Row) => string | number);
  readonly keyColumn?: keyof Row & string;
  readonly schema?: StandardSchemaV1<InputRow, Row>;
  readonly validate?: (row: Row) => void | boolean;
  readonly authorize?: TableMeta<Row, InputRow>["authorize"];
}

export interface Table<
  Row extends object = Record<string, any>,
  Kind extends TableKind = TableKind,
  InputRow extends object = Row,
> {
  readonly __ivmTable: TableMeta<Row, InputRow>;
  readonly __kind?: Kind;
  readonly __row?: Row;
  readonly __input?: InputRow;
}

export type TableOutput<T> = T extends Table<infer R, any, any> ? R : never;
export type TableInput<T> = T extends Table<any, any, infer I> ? I : never;

export const table = <Row extends object, InputRow extends object = Row>(
  name: string,
  options?: TableOptions<Row, InputRow>,
): Table<Row, "server", InputRow> => ...;
export const localTable = <Row extends object, InputRow extends object = Row>(
  name: string,
  options?: TableOptions<Row, InputRow>,
): Table<Row, "local", InputRow> => ...;
```

**End-to-End Row Type Inference (deeply `Readonly` + nested `include()` → `LiveStream`!):**
```ts
export type BoundCollections<TTables extends Record<string, Table<any, any, any>>> = {
  readonly [K in keyof TTables]: Collection<
    TTables[K] extends Table<infer R, any, any> ? R : Record<string, any>,
    string
  >;
};

/**
 * Maps TanStack DB's inferred query row type into the client-exposed row type:
 * - Strips `$*` virtual properties (if present in type)
 * - Deeply `Readonly<...>` so templates cannot mutate rows directly (all writes go through `tx.*`)
 *   and unselected columns are a compile-time error
 * - Replaces any nested `Collection<ChildRow, ...>` produced by `include(...)`
 *   with `LiveStream<NormalizeViewRow<ChildRow>>`
 */
export type NormalizeViewRow<T> = T extends Collection<infer Child, any, any, any, any>
  ? LiveStream<NormalizeViewRow<Child>>
  : T extends ReadonlyArray<infer U>
    ? ReadonlyArray<NormalizeViewRow<U>>
    : T extends object
      ? { readonly [K in keyof T as K extends `$${string}` ? never : K]: NormalizeViewRow<T[K]> }
      : T;

export type InferViewRow<TBuilder extends QueryBuilder<any>> =
  InferResultType<TBuilder> extends ReadonlyArray<infer Row>
    ? NormalizeViewRow<Row>
    : NormalizeViewRow<InferResultType<TBuilder>>;
```
> **TypeScript DX note:** Verify `InferResultType` in `node_modules/@tanstack/db/dist/esm/query/builder/types.d.ts` (it may expect `Context` rather than `QueryBuilder<Context>` — check `GetResult<ExtractContext<TBuilder>>` vs `InferResultType<ExtractContext<TBuilder>>` during Milestone 2!). The goal is that `const mounted = client.mount(todosView)` infers the **exact** row shape including `comments: LiveStream<{ id: string; body: string }>` with **zero** manual type parameters or `as any` casts!

**`defineView` signature (supports positional & object forms):**
```ts
export interface ViewDef<
  TTables extends Record<string, Table<any, any>> = Record<string, Table<any, any>>,
  Row = any,
> {
  readonly name: string;
  readonly tables: TTables;
  readonly query: (q: InitialQueryBuilder, t: BoundCollections<TTables>) => QueryBuilder<any>;
  readonly plan: CutPlan;
  readonly overscan: number;
  readonly __row?: Row;
}
```
- At `defineView` time, create temporary stub `localOnlyCollectionOptions` collections with `id = "__ivm_stub__:" + meta.name`, run `query(new Query(), stubs)`, call `(qb as any)._getQuery()` to obtain `IR.QueryIR`, clean up all stubs in a `finally` block, and compute `plan = analyzeCutPlan(...)`.
- **Re-export TanStack DB query helpers** directly from `@ivm/planner` (`eq`, `gt`, `gte`, `lt`, `lte`, `and`, `or`, `not`, `inArray`, `like`, `ilike`, `isNull`, `isUndefined`, `coalesce`, `caseWhen`, `include`, `toArray`, `materialize`, `count`, `sum`, `avg`, `min`, `max`).

### 3.2 Cut-Line Planner & Server Query Builder (`packages/planner/src/plan.ts`)

1. **`analyzeCutPlan(ir, stubIdToMeta, overscan)`:**
   - Root `ir.from` (`IR.CollectionRef`): resolve `rootMeta` via `stubIdToMeta`. Record `rootAlias = ir.from.alias`.
   - Partition `ir.join ?? []`:
     - `kind === "server"` → `serverJoins`.
     - `kind === "local"` → `clientJoins`; extract `eq(serverProp, localProp)` pairs (recursing into `Func("and", args)`) as `paramSpecs: ParamSpec[]`.
   - Partition `ir.where ?? []`:
     - Split top-level `Func("and", args)` into conjuncts; inspect `IR.collectPropRefs(expr)`.
     - Clauses referencing only server aliases → `serverWhere` (further tag `rootOnly` if every ref uses `rootAlias`).
     - Clauses referencing any local alias → `clientWhere` (and extract `eq(serverProp, localProp)` pairs as `paramSpecs`).
   - Partition `ir.select` `IncludesSubquery` entries (`node?.type === "includesSubquery"`):
     - Resolve `childMeta` from `(inc.query.from as IR.CollectionRef).collection.id`.
     - Extract `parentColumn` from `inc.correlationField.path`, `childColumn` from `inc.childCorrelationField.path`, `childAlias`, `childWhere`, `childOrderBy`.
     - Record in `serverIncludes` (`kind === "server"`) or `clientIncludes` (`kind === "local"`).
   - Top-K pushdown (FR-7):
     - `rootOrderable = (ir.orderBy ?? []).every(o => IR.collectPropRefs(o.expression).every(r => (r.sourceAlias ?? r.path[0]) === rootAlias))`.
     - If `rootOrderable`: push `serverOrderBy` and `serverLimit = ir.limit != null ? { count: ir.limit, overscan } : undefined`.
     - **Guard:** If `serverLimit` is set and `serverOrderBy` is empty, add default ascending `orderBy` on `rootMeta.keyColumn` so TanStack DB does not throw `LimitOffsetRequireOrderByError`.

2. **Server Query Builders (using verified `new BaseQueryBuilder(ir)`):**
   - `buildServerRootQuery(plan, serverRootCollection, params)`
   - `buildServerSideJoinQuery(plan, joinSpec, rootLive, serverRightCollection)`
   - `buildServerIncludeQuery(plan, incSpec, rootLive, serverChildCollection)`
   - All live queries call `.startSyncImmediate()`.

3. **`serializeView(view)`:** JSON-safe descriptor of `{ name, placement, root, params, server, client }` with zero functions or collection instances.

### 3.3 Collections Helper (`packages/planner/src/collections.ts`)
- **`createManualCollection(meta, options)`**: `createCollection({ id, getKey: meta.getKey, startSync: true, autoIndex: "eager", defaultIndexType: BasicIndex, sync, onInsert?, onUpdate?, onDelete? })`.
- **`createLocalCollection(meta, initialData)`**: `createCollection(localOnlyCollectionOptions({ id, getKey: meta.getKey, autoIndex: "eager", defaultIndexType: BasicIndex, initialData: [...initialData] }))` + `startSyncImmediate?.()`.
  - **Local-only tables & persistence path:** Every `localTable(...)` (e.g., `route`, `formDrafts`, UI filters) runs synchronously in TanStack DB via `localOnlyCollectionOptions`, so it joins directly with server mirrors and drives FR-6 cut parameters. Because `@tanstack/db` also ships `localStorageCollectionOptions` and `indexedDBCollectionOptions`, persistent local tables can be added later via a simple `storage?: "memory" | "localStorage" | "indexedDB"` option on `localTable` without changing any query or view code.
- **`cleanRow(row)`**: fast shallow copy omitting `$`-prefixed virtual keys.

> **Performance note (Critical Spot #1 — Indexing):** `autoIndex: "eager"` + `defaultIndexType: BasicIndex` turns every join, `include()` correlation, and `orderBy().limit()` into O(log N) / O(1) indexed lookups instead of O(N) full-table scans, AND eliminates all `[TanStack DB]` stderr warnings.

### 3.4 Server Runtime (`packages/planner/src/server.ts`)
- Typed `IvmServer`:
  ```ts
  export interface IvmServer {
    insert<Row extends object>(table: Table<Row, "server">, row: Row): void;
    insert(table: string, row: Record<string, unknown>): void;
    update<Row extends object>(table: Table<Row, "server">, key: string, row: Row): void;
    update(table: string, key: string, row: Record<string, unknown>): void;
    delete(table: Table<any, "server"> | string, key: string): void;
    stats(): { subscribeCount: number; activeCuts: number; lsn: bigint; frameCount: number };
    close(): void;
  }
  ```
- **`CutSession`**:
  - Builds `rootLive`, `sideLives`, and `includeLives` using `plan.ts`.
  - Uses **`deepEquals`** from `@tanstack/db` for row diffing (**Performance Critical Spot #2:** never `JSON.stringify` in hot paths!).
  - Coalesces all root (`[key]`), side (`["__tables", alias, key]`), and nested (`[parentKey, field, childKey]`) deltas from a single mutation or `updateParams` call into **one atomic `DeltaFrame`** stamped with `watermark = lsn` (**Performance Critical Spot #3:** single wire frame per logical transaction).
  - On `updateParams`: builds new live queries silently (`emit = false`), diffs old vs new maps with `deepEquals`, cleans up old live queries, and emits 1 atomic `DeltaFrame`.

- **Server Mutation Lifecycle (strict order):**
  1. `authorize` gate (if defined on table): returning `false` short-circuits immediately with `IvmAuthError` (never mutates table).
  2. Standard Schema (`meta.schema`) / `meta.validate` check: failure rejects with `IvmValidationError`.
  3. Existence / duplicate check: missing key on update/delete → `IvmNotFoundError`; duplicate key on insert → `IvmConflictError`.
  4. Apply to server collection, increment `lsn += 1n`, flush all active `CutSession`s, and send `@ack` `DeltaFrame`.
- **Per-Connection Backpressure (`maxQueueSize`):** Server transport/connection wrapper should enforce a bounded outbound queue (`maxQueueSize`, default `1000`) so a slow or stalled subscriber is closed cleanly rather than growing server memory unbounded.

### 3.5 Client Runtime (`packages/planner/src/client.ts`) — ZERO `evaluate.ts`!

- **First-Class Escape Hatches (never hide TanStack DB):**
  - `mounted.result` exposes the real TanStack DB live query `Collection`.
  - `client.localTable(t)` exposes the real TanStack DB local `Collection`.
  - `ClientConfig` may accept pre-existing native TanStack DB collections (`nativeCollections?: Record<string, Collection>`) so external sync engines (Electric, PowerSync, Query) plug directly into views alongside cut mirrors!

1. **Typed `ClientTx` & `IvmClient` (Zero `as any` in user code):**
   ```ts
   export interface ClientTx {
     insert<Row extends object>(table: Table<Row, any>, row: Row): TxResult;
     insert(table: string, row: Record<string, unknown>): TxResult;
     update<Row extends object>(table: Table<Row, any>, key: string, fn: (row: Readonly<Row>) => Row): TxResult;
     update(table: string, key: string, fn: (row: Record<string, any>) => Record<string, any>): TxResult;
     delete(table: Table<any, any> | string, key: string): TxResult;
   }

   export interface IvmClient {
     readonly tx: ClientTx;
     mount<TTables extends Record<string, Table<any, any>>, Row>(
       view: ViewDef<TTables, Row>,
       options?: { cutId?: string },
     ): MountedView<Row>;
     mount<Row = unknown>(viewName: string, options?: { cutId?: string }): MountedView<Row>;
     /** Warm a server cut ahead of navigation (e.g. on link hover/intent). Adopted by `mount()` with 0ms latency, or auto-disposed after `ttlMs` (default 5000ms). */
     preload<TTables extends Record<string, Table<any, any>>, Row>(
       view: ViewDef<TTables, Row> | string,
       params?: Params,
       options?: { ttlMs?: number },
     ): () => void;
     localTable<Row extends object = Record<string, any>>(table: Table<Row, "local"> | string): Collection<Row, string> | undefined;
     activeCuts(): number;
     pendingMutations(): number;
     dispose(): void;
   }
   ```

2. **Mirrors + Native Client Live Query (`this.result`):**
   - Create `rootMirror`, `sideMirrors`, and `includeMirrors` (with ref-counted `childRefs: Map<string, Set<string>>` per nested mirror). All use `autoIndex: "eager"` + `defaultIndexType: BasicIndex`.
   - Bind `view.tables` to mirrors (server) and `client.localCollection` (local), then create `this.result = createLiveQueryCollection({ id, query: (q) => view.query(q, bound), getKey })` + `this.result.startSyncImmediate()`.
   - **Stable `CollectionLiveStream` wrapper (FR-3):** Cache one `CollectionLiveStream` per `(parentKey, field)` wrapping the live child `Collection` returned by TanStack DB's `include()`. Reuse the same handle across in-place parent updates; dispose all handles for `parentKey` when `parentKey` exits `this.result`.
   - **Driving `mounted.rows` from `this.result`:**
     - Subscribe via `this.result.subscribeChanges(() => this.syncFromResult(), { includeInitialState: true })`.
     - **FR-6 guard:** While `this.awaitingParamFrame === true`, do NOT retract currently exposed rows; keep them visible with `waiting: true` until the new cut's first `DeltaFrame` arrives.
     - For each row in `this.result.toArray`: read `row.$hasPendingWrites === true`, strip `$*` virtual props, swap any child `Collection` field for its stable `CollectionLiveStream`, and wrap into `AsyncResult.failure(cause, { previousSuccess: Option.some(AsyncResult.success(value, { waiting: false })), waiting: false })` (if rejected and `!pending`) or `AsyncResult.success(value, { waiting: pending || this.paramWaiting })`.
     - **Fast diffing (Performance Critical Spot #4):** Compare scalar fields via `deepEquals` + `_tag` + `waiting` + `rejectionCause` reference equality. Emit `+1` deltas **only for keys that actually changed** — 0 deltas emitted for untouched siblings!
   - **Incoming `DeltaFrame` handling (`handleFrame`):**
     - Partition `rootOps`, `sideOps`, `includeOps` (updating `childRefs`).
     - Always pass `{ type: "delete", key }` for retracts even when hidden by an optimistic delete so TanStack DB commits the confirmed removal.
     - Apply mirror batches synchronously; if `wasAwaitingParam`, clear `awaitingParamFrame`/`paramWaiting` and run `syncFromResult()`.
   - **`attemptTx` error safety:** Wrap `collection.insert`/`update`/`delete` in `try/catch` returning a rejected `TxResult` (with a noop `.catch(() => {})` internally) so missing-key deletes reject cleanly via `tx.when("settled")` without throwing synchronously or triggering unhandled rejections.

### 3.6 Pluggable Transport Seam (`effect/socket`, `effect/rpc`, WebSocket, Solid 2.0 `live`/`broadcast`)
- Core `@ivm/planner` stays lightweight and transport-agnostic behind the minimal `Transport` interface (`send`, `onMessage`), keeping `effect/rpc` and `@solidjs/web` out of the core browser bundle until opted into:
  - **Built-in (core):** `createInMemoryTransport()` (deterministic unit tests) and `createTransportFromSocket(ws)` (plain WebSocket/SSE using `@ivm/core`'s `stringifyDeltaFrame` / `parseDeltaFrame`).
- **Transport Connection Status & Resume:** Transports may expose observable `status: "idle" | "connecting" | "open" | "reconnecting" | "closed" | "error"` and `lastWatermark` (enabling `Last-Event-ID` / watermark resume on reconnect). Framework-agnostic Web Standard `Request → Response` SSE + Control POST handlers (`createSseTransportHandler`) plug straight into the same `Transport` interface with 30s heartbeats and bounded `maxQueueSize`.
- **Effect 4.1+ Pluggable Transports (`effect/socket` & `effect/rpc` — already in `effect`, zero extra npm deps!):**
  - **`effect/socket` (`Socket`):** Bidirectional framed transport with end-to-end backpressure, automatic reconnection via `Effect.retry(Schedule.exponential(...))`, and buffered writes across reconnects.
  - **`effect/rpc` (`RpcGroup`, `RpcSchema.Stream`, `RpcClient`, `RpcServer`, `RpcSerialization`):** Define the cut-line protocol as a typed `RpcGroup` using our exact `DeltaFrameSchema` (`subscribe` returning `RpcSchema.Stream({ success: DeltaFrameSchema })`, `updateParams`, `mutate` returning `DeltaFrameSchema`), unlocking every Effect RPC protocol layer automatically:
    - **WebSocket** (`RpcClient.layerProtocolSocket` — built-in `pingInterval`/`pingTimeout` heartbeats, `retryTransientErrors`, `ConnectionHooks`)
    - **HTTP streaming** (`RpcClient.layerProtocolHttp` + NDJSON)
    - **Web Worker / SharedWorker** (`RpcClient.layerProtocolWorker`)
    - **In-memory testing** (`RpcTest.makeClient`)
    - **Wire serialization (`RpcSerialization`):** JSON, framed NDJSON, JSON-RPC 2.0, or compact binary **`SchemaBinary`** — all powered directly by `DeltaFrameSchema`.
    - **Auth / Session context (FR-4):** `RpcMiddleware` attaches verified session/tenant context to server `CutSession`s automatically.
- **Optional Solid 2.0 full-stack transport (`@solidjs/web/server-functions` — separate entrypoint, out of core bundle):**
  - Wrap `CutSession`'s `DeltaFrame` stream in Solid 2.0's **`live()`** (per-user/private cuts with built-in reconnect + backoff) or **`broadcast()`** (shared/public/room cuts where many clients share **1 single server `CutSession`** for identical `(view, params)` — emitting the current materialized snapshot `DeltaFrame` to late joiners before tailing incremental deltas). Mutations travel over a companion server function or WebSocket channel.

### 3.7 Optional Drizzle ORM Integration Seam (Out of Core Bundle)
There is no official `@tanstack/drizzle` package, and Drizzle is a request/response SQL builder rather than a live push stream — but bridging Drizzle into `@ivm/planner` takes ~50 lines using primitives `@tanstack/db` already ships:
- **Schema & type inference (`tableFromDrizzle(pgTable)`):** Derive `table<typeof pgTable.$inferSelect>(name, { key: pkCol })` directly from Drizzle table definitions (optionally wiring Standard Schema validators from `drizzle-zod` / `drizzle-valibot` / `drizzle-arktype`).
- **Query translation (`QueryIR` / `loadSubset` → Drizzle SQL):** Use `@tanstack/db`'s built-in `parseWhereExpression`, `parseOrderByExpression`, and `parseLoadSubsetOptions` to map `eq`, `gt`, `gte`, `lt`, `lte`, `in`, `and`, `or`, `not`, `orderBy`, and `limit` directly into Drizzle `db.select().from(tbl).where(...).orderBy(...).limit(...)` for initial server cut hydration and Drizzle `db.insert` / `db.update` / `db.delete` for persisting mutations.
- **Live delta propagation:** Pair Drizzle persistence with either (a) `@ivm/planner`'s server `CutSession` broadcasting committed mutations (or fed by Postgres WAL / `LISTEN`), or (b) `@tanstack/electric-db-collection` (ElectricSQL) for read-path Postgres WAL sync alongside Drizzle writes.
- Keep any Drizzle helper in an optional subpath/package so core `@ivm/planner` has zero dependency on `drizzle-orm`.

### 3.8 Router Integration & Cut Preloading
`@ivm/planner` stays router-agnostic by modeling router state (`pathname`, route `params`, URL `search`) as an ordinary `localTable`:
- **Same route, changing params (`/projects/p1` → `/projects/p2`):** Updating the `route` `localTable` updates the parameterized cut in place (`waiting: true` → atomic `DeltaFrame` swap → stale keys + nested lists disposed) without remounting the view or re-subscribing.
- **Different route (`/projects/p1` → `/users/u9`):** Mounting a view inside a route's Solid 2.0 owner and pairing it with `onCleanup(() => mounted.dispose())` automatically unsubscribes the old cut and returns client arrangements to `0` (NFR-1) on route exit.
- **Hover / intent link preloading (`client.preload`):**
  - `client.preload(view, params?, { ttlMs = 5_000 })` opens a warm `MountRuntime` cached by `(view.name, canonicalParams)` and schedules a `setTimeout` cleanup after `ttlMs` (returning a manual cancel function).
  - When `client.mount(view)` is called and its computed `currentParams` match a warm preloaded cut, `mount()` **adopts** that `MountRuntime` and clears its TTL timer (0 ms latency, **1** total server subscription — never opening a duplicate cut!).
  - **CRITICAL (NFR-1 / test hygiene):** `client.dispose()` MUST clear all preload timers and dispose all unadopted preloaded cuts so no timers or server cuts leak.
- **Plugging in a router (zero core dependency):**
  - **External router (`@solidjs/router` 2 or `@tanstack/router`):** Mirror `{ pathname, ...params, ...search }` into the `route` `localTable` via one Solid 2.0 split-phase `createEffect`, wire route `preload` hooks to `client.preload(...)`, and tie route unmount to `onCleanup(() => mounted.dispose())`.
  - **Zero-router History API mode:** Sync `route` `localTable` bidirectionally with `history.pushState` / `popstate` so navigation is just `client.tx.update(route, "current", ...)`.

### 3.9 Confirmed-Only SSR Hydration (`packages/planner/src/hydrate.ts`)
Inspired by `@doeixd/tanstackstart-db`'s strict confirmed-state hydration contract:
- **`ConfirmedSnapshot`:** `{ readonly watermark: string; readonly tables: Readonly<Record<string, ReadonlyArray<Record<string, unknown>>>> }` (plain JSON-serializable, `watermark` as decimal string).
- **`dehydrateCut(server, view, params)` / `dehydrateClient(client)`:** Captures **confirmed rows only** (NEVER serializes in-flight optimistic overlays as authoritative SSR state!). Unknown collections on hydrate are skipped for forward compatibility.
- **`hydrateClient(client, snapshot)`:** Seeds client mirror collections synchronously before first paint (eliminating `Initial` loading flashes on SSR), records `lastWatermark = BigInt(snapshot.watermark)`, and throws `IvmHydrationError` on malformed snapshots.

### 3.10 First-Class Testing Helpers (`@ivm/planner/testing`)
- **`createMemoryHarness({ views, tables, initialData?, localData?, localTables? })`:** Wires `createInMemoryTransport` + `createServer` + `createClient` + `flush()` + `dispose()` in one call so tests stay concise and leak-free.
- **`fixture(view, row)`:** Zero-cost identity helper that type-checks a mock row against `NormalizeViewRow` for isolated `@ivm/dom` template tests.

---

## 4. Package 3: `@ivm/dom` Exact Design (SolidJS 2.0 + Strictly Typed `h` Proxy)

### 4.1 Strictly Typed `h` Proxy API (`packages/dom/src/types.ts`)

> **TypeScript DX Goal:** Zero `[name: string]: any`, full autocomplete on HTML/SVG tags, exact `HTMLElementTagNameMap[Tag]` return types, exact `Event` subtypes on `On*` handlers, reactive `MaybeAccessor<T>` on every attribute/prop/child, and full generic inference through `h.keyedList` and `h.matchEntry`.

```ts
import type { Accessor } from "solid-js";
import type { Entry, LiveStream } from "@ivm/core";

export declare const ATTR_BRAND: unique symbol;

export type MaybeAccessor<T> = T | (() => T);

export type ClassValue =
  | string
  | false
  | null
  | undefined
  | ReadonlyArray<ClassValue>
  | Readonly<Record<string, boolean | null | undefined>>;

export type StyleObject = Partial<
  Omit<CSSStyleDeclaration, "length" | "parentRule" | "getPropertyPriority" | "getPropertyValue" | "item" | "removeProperty" | "setProperty">
> & {
  readonly [customProp: `--${string}`]: string | number | null | undefined;
};

export interface AttrDescriptor {
  readonly [ATTR_BRAND]: true;
  readonly kind: "class" | "attr" | "prop" | "event" | "key" | "style";
  readonly name?: string;
  readonly value: unknown;
}

export type AttrInput = AttrDescriptor | false | null | undefined;
export type AttrsInput = AttrInput | ReadonlyArray<AttrInput>;

export type DomPrimitive = Node | string | number | boolean | null | undefined;
export type DomChild = DomPrimitive | (() => DomChild) | ReadonlyArray<DomChild>;
export type DomChildren = DomChild;

export type TagBuilder<El extends Element> = {
  (): El;
  (attrs: AttrsInput): El;
  (children: DomChildren): El;
  (attrs: AttrsInput, children: DomChildren): El;
};

export type HtmlTagBuilders = {
  readonly [K in keyof HTMLElementTagNameMap]: TagBuilder<HTMLElementTagNameMap[K]>;
};

export type SvgOnlyTagName = Exclude<keyof SVGElementTagNameMap, keyof HTMLElementTagNameMap>;
export type SvgTagBuilders = {
  readonly [K in SvgOnlyTagName]: TagBuilder<SVGElementTagNameMap[K]>;
};
```

**Typed Attribute, Property, ARIA, Data, & Event Helpers:**
```ts
export type InputType =
  | "button" | "checkbox" | "color" | "date" | "datetime-local" | "email" | "file"
  | "hidden" | "image" | "month" | "number" | "password" | "radio" | "range"
  | "reset" | "search" | "submit" | "tel" | "text" | "time" | "url" | "week"
  | (string & {});

export interface KnownAttrHelpers {
  // Classes, styles, keys
  Class(value: MaybeAccessor<ClassValue>): AttrDescriptor;
  Class(...values: ReadonlyArray<MaybeAccessor<ClassValue>>): AttrDescriptor;
  Style(value: MaybeAccessor<StyleObject | null | undefined>): AttrDescriptor;
  Key(value: string | number): AttrDescriptor;

  // DOM properties (checked against current value before writing to preserve input selection!)
  Value(value: MaybeAccessor<string | number | null | undefined>): AttrDescriptor;
  Checked(value: MaybeAccessor<boolean>): AttrDescriptor;
  Selected(value: MaybeAccessor<boolean>): AttrDescriptor;
  Indeterminate(value: MaybeAccessor<boolean>): AttrDescriptor;
  Disabled(value: MaybeAccessor<boolean>): AttrDescriptor;
  Readonly(value: MaybeAccessor<boolean>): AttrDescriptor;

  // Common typed HTML attributes
  Type(value: MaybeAccessor<InputType>): AttrDescriptor;
  Id(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Name(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Title(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Placeholder(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Href(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Src(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Alt(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Role(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Rel(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Target(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  HtmlFor(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  For(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Lang(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Dir(value: MaybeAccessor<"ltr" | "rtl" | "auto" | null | undefined>): AttrDescriptor;
  Action(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Method(value: MaybeAccessor<"get" | "post" | "dialog" | (string & {}) | null | undefined>): AttrDescriptor;
  Autocomplete(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Tabindex(value: MaybeAccessor<number | null | undefined>): AttrDescriptor;
  Colspan(value: MaybeAccessor<number | null | undefined>): AttrDescriptor;
  Rowspan(value: MaybeAccessor<number | null | undefined>): AttrDescriptor;
  Rows(value: MaybeAccessor<number | null | undefined>): AttrDescriptor;
  Cols(value: MaybeAccessor<number | null | undefined>): AttrDescriptor;
  Min(value: MaybeAccessor<string | number | null | undefined>): AttrDescriptor;
  Max(value: MaybeAccessor<string | number | null | undefined>): AttrDescriptor;
  Step(value: MaybeAccessor<string | number | null | undefined>): AttrDescriptor;
  Width(value: MaybeAccessor<string | number | null | undefined>): AttrDescriptor;
  Height(value: MaybeAccessor<string | number | null | undefined>): AttrDescriptor;
  Required(value: MaybeAccessor<boolean>): AttrDescriptor;
  Hidden(value: MaybeAccessor<boolean>): AttrDescriptor;
  Multiple(value: MaybeAccessor<boolean>): AttrDescriptor;
  Autofocus(value: MaybeAccessor<boolean>): AttrDescriptor;
  Novalidate(value: MaybeAccessor<boolean>): AttrDescriptor;
  Contenteditable(value: MaybeAccessor<boolean | "plaintext-only" | null | undefined>): AttrDescriptor;
  Attr(name: string, value: MaybeAccessor<string | number | boolean | null | undefined>): AttrDescriptor;

  // Strongly-typed DOM events (NEVER treated as reactive accessors!)
  OnClick(handler: (event: MouseEvent) => void): AttrDescriptor;
  OnDoubleClick(handler: (event: MouseEvent) => void): AttrDescriptor;
  OnMouseDown(handler: (event: MouseEvent) => void): AttrDescriptor;
  OnMouseUp(handler: (event: MouseEvent) => void): AttrDescriptor;
  OnMouseEnter(handler: (event: MouseEvent) => void): AttrDescriptor;
  OnMouseLeave(handler: (event: MouseEvent) => void): AttrDescriptor;
  OnMouseOver(handler: (event: MouseEvent) => void): AttrDescriptor;
  OnMouseOut(handler: (event: MouseEvent) => void): AttrDescriptor;
  OnMouseMove(handler: (event: MouseEvent) => void): AttrDescriptor;
  OnPointerDown(handler: (event: PointerEvent) => void): AttrDescriptor;
  OnPointerUp(handler: (event: PointerEvent) => void): AttrDescriptor;
  OnPointerMove(handler: (event: PointerEvent) => void): AttrDescriptor;
  OnKeyDown(handler: (event: KeyboardEvent) => void): AttrDescriptor;
  OnKeyUp(handler: (event: KeyboardEvent) => void): AttrDescriptor;
  OnFocus(handler: (event: FocusEvent) => void): AttrDescriptor;
  OnBlur(handler: (event: FocusEvent) => void): AttrDescriptor;
  OnFocusIn(handler: (event: FocusEvent) => void): AttrDescriptor;
  OnFocusOut(handler: (event: FocusEvent) => void): AttrDescriptor;
  OnSubmit(handler: (event: SubmitEvent) => void): AttrDescriptor;
  OnInput(handler: (value: string, event: Event) => void): AttrDescriptor;
  /** Generic defaults to `string | boolean` if unannotated, or narrows cleanly to `boolean` (checkbox) or `string` (text/select)! */
  OnChange<V extends string | boolean = string | boolean>(
    handler: (value: V, event: Event) => void,
  ): AttrDescriptor;
}

export type DynamicPrefixedHelpers = {
  readonly [K in `Aria${Capitalize<string>}`]: (
    value: MaybeAccessor<string | number | boolean | null | undefined>,
  ) => AttrDescriptor;
} & {
  readonly [K in `Data${Capitalize<string>}`]: (
    value: MaybeAccessor<string | number | boolean | null | undefined>,
  ) => AttrDescriptor;
};

export interface KeyedListOptions<
  A,
  E = unknown,
  TTag extends keyof HTMLElementTagNameMap = "div",
> {
  readonly tag?: TTag;
  readonly attrs?: AttrsInput;
  /** Called ONCE per mounted key. Read `entry()` inside reactive closures or `h.matchEntry`. */
  readonly render: (entry: Accessor<Entry<A, E>>, key: string) => DomChild;
}

export interface MatchEntryOptions<A, E> {
  /** Called ONCE when entry enters `Success`; `value` updates reactively without remounting! */
  readonly onSuccess: (value: Accessor<A>, entry: Accessor<Entry<A, E>>) => DomChild;
  readonly onInitial?: (entry: Accessor<Entry<A, E>>) => DomChild;
  readonly onFailure?: (cause: Accessor<Cause.Cause<E>>, entry: Accessor<Entry<A, E>>) => DomChild;
}

export type Html = HtmlTagBuilders &
  SvgTagBuilders &
  KnownAttrHelpers &
  DynamicPrefixedHelpers & {
    keyedList<A, E = unknown, TTag extends keyof HTMLElementTagNameMap = "div">(
      stream: LiveStream<A, E>,
      options: KeyedListOptions<A, E, TTag>,
    ): HTMLElementTagNameMap[TTag];
    matchEntry<A, E>(entry: Accessor<Entry<A, E>>, options: MatchEntryOptions<A, E>): Node;
    when<T>(condition: Accessor<T | false | null | undefined>, render: (value: Accessor<T>) => DomChild, fallback?: () => DomChild): Node;
    text(value: MaybeAccessor<string | number | bigint | null | undefined>): Text;
  };
```

> **TypeScript DX note on `DynamicPrefixedHelpers`:** Remember in TS that a mapped template-literal index signature (`[K in \`Aria${Capitalize<string>}\`]`) works cleanly in TypeScript 5.9 alongside explicit properties without widening `h.div` or `h.OnClick` to `any`! Verify `tsc -b` accepts `h.AriaLabel("row")`, `h.DataTodoId("t1")`, `h.div([h.Class("a")], ["hi"])`, and rejects `h.Checked("not-a-bool")` and `h.OnClick((e: number) => {})`!

### 4.2 SolidJS 2.0 Fine-Grained DOM Binding Mechanics (`packages/dom/src/index.ts`)

1. **Static vs. Reactive Fast Path (Performance Critical Spot #5):**
   - For any attribute/prop/class/style descriptor:
     - If `typeof value !== "function"`: apply **directly once** (zero Solid `createEffect` allocation!).
     - If `typeof value === "function"`: bind via Solid 2.0 **split-phase `createEffect`**:
       ```ts
       createEffect(
         () => value(),
         (next) => { applyToElement(el, next); },
       );
       ```
     - **Solid 2.0 auto-dedup benefit:** Because `createEffect(compute, apply)` compares `compute()` results with `Object.is` (or custom equality), `() => (entry().waiting ? "saving…" : "saved")` will **not** even run the DOM `apply` phase when `title` changes!
   - **Multiple `h.Class` descriptors on one element:** Never let a second `h.Class` wipe out the first! Collect all `class` descriptors for an element; if any is reactive, run **one** split-phase `createEffect` computing the merged class string (`classTokensToString(...)`), writing `el.className = next` only when the string changes.
   - **DOM properties (`value`, `checked`, …):** Guard `if ((el as any)[prop] !== next) (el as any)[prop] = next` so controlled inputs preserve caret/selection position.
   - **Events (`On*`):** Attach `el.addEventListener(eventName, wrapped)` and register `onCleanup(() => el.removeEventListener(eventName, wrapped))` (when an active owner exists).
   - **Reactive text / child bindings:**
     - `h.text(() => ...)`: creates a single `document.createTextNode("")` and binds a split `createEffect(() => formatText(fn()), (next) => { node.data = next; })` — zero wrapper elements, zero comment markers, 1 direct `Text.data` write!
     - General reactive child function `() => DomChild` inside an element's children: if the initial return is a string/number/null/undefined and stays primitive, optimize to a single `Text` node; otherwise anchor with a `Comment` node and swap child `Node[]` inside a child `createRoot` (disposing the previous branch's `createRoot` on branch change!).
   - **Tag & Helper Caching (Performance Critical Spot #6):** Cache generated tag builders and capitalized attribute helpers on the proxy target so `h.div` / `h.Class` / `h.DataKey` do zero per-call Proxy allocation after first access.

2. **`h.matchEntry(entry, { onSuccess, onInitial, onFailure })` (Solid 2.0 + `AsyncResult` Superpower):**
   - Tracks **`const tag = createMemo(() => entry()._tag)`** (only changes on `"Initial" ↔ "Success" ↔ "Failure"`, NEVER on `Success → Success` updates like toggling `done` or `waiting`!).
   - Uses a `Comment` anchor + split `createEffect(() => tag(), (nextTag) => { ... })` that creates a child `createRoot` for the active branch and returns its `dispose` cleanup from `apply`!
   - Inside `"Success"` branch: passes a fine-grained `value: Accessor<A>` (`() => (entry() as AsyncResult.Success<A, E>).value`) so:
     - `onSuccess` runs **ONCE** when the row enters `Success`.
     - Nested `h.keyedList(untrack(() => value().comments), ...)` mounts **ONCE**, never re-subscribes on parent updates, and **automatically disposes** if the row ever transitions to `Failure` or is removed!
     - Inside `onSuccess`, `() => value().title` and `() => entry().waiting` trigger zero top-level read warnings and patch only their exact DOM nodes!

3. **`h.keyedList` Exact SolidJS 2.0 Lifecycle:**
   - **Container:** `const el = document.createElement(options.tag ?? "div")` + `applyAttrs(el, options.attrs)`.
   - **Slot creation (`createSlot(key, initialEntry)`):**
     ```ts
     let setEntry!: Setter<Entry<A, E>>;
     let nodes: Node[] = [];
     const dispose = createRoot((d) => {
       const [entry, setter] = createSignal<Entry<A, E>>(initialEntry, { equals: false });
       setEntry = setter;
       nodes = normalizeDomNodes(options.render(entry, key));
       return d;
     });
     slots.set(key, { key, setEntry, dispose, nodes });
     ```
     > **Solid 2.0 Ownership Guarantee:** Because `createSlot` runs inside the `keyedList`'s active owner (or via `runWithOwner(listOwner, () => createRoot(...))` when called asynchronously from `onDeltas`!!), **CRITICAL:** store `const listOwner = getOwner()` when `KeyedListMount` is constructed, and wrap dynamic `createSlot` calls inside `onDeltas` with `runWithOwner(this.owner, () => ...)`! That way even dynamically inserted rows are owned by the `keyedList`'s Solid 2.0 owner tree!
   - **Delta handling (`onDeltas(deltas)`):**
     - Coalesce deltas per key (last weight wins).
     - Track `let structureChanged = false`.
     - For each `[key, op]`:
       - `weight === 1` + existing slot: call **`slot.setEntry(() => op.entry)`** (0 `render` calls, 0 node allocations!).
       - `weight === 1` + new slot: `structureChanged = true`; call `createSlot(key, op.entry)`.
       - `weight === -1` + existing slot: `structureChanged = true`; `removeSlot(key)` (`slots.delete(key)`, `slot.dispose()`, remove `slot.nodes`).
     - **Microtask vs. Immediate Flush (Solid 2.0):**
       - Solid 2.0 batches all `setEntry(...)` calls automatically!
       - Call **`flush()`** at the end of `onDeltas` so DOM updates from IVM delta batches (including optimistic click handlers!) are immediately observable in the same tick without waiting for a microtask (matching FR-9 / NFR-3 synchronous optimistic UI expectations and making tests clean without scattered `flush()` calls).
     - **Fast-path `syncOrder()` (Performance Critical Spot #7):**
       - Only run the linear `insertBefore` cursor reconciliation when `structureChanged === true` OR key order actually changed (`!sameKeyOrder(this.lastOrder, nextKeys)`). In-place updates to 1 row in a 50-row list skip DOM order traversal completely (**O(1)** instead of O(N))!
   - **Automatic Cascading Disposal (FR-14 / NFR-1):**
     - When `KeyedListMount` is created inside an active owner, call **`onCleanup(() => this.dispose())`**.
     - `this.dispose()` is idempotent: unsubscribes from `stream`, deletes from `activeLists`, disposes every slot (calling `slot.dispose()`, which synchronously runs `onCleanup` on all nested `keyedList`s inside that row and removes their DOM nodes), clears `slots`, and calls `stream.dispose?.()`.

4. **`mount(container, root)`:**
   - Accepts `root: Node | (() => Node)`.
   - Wraps execution in `createRoot((dispose) => ...)`, calls `flush()` after mounting so initial reactive bindings are committed synchronously before `mount()` returns, appends the root node to `container`, and returns `MountHandle` (`container`, `root`, `unmount()`, `stats()`).
   - `handle.unmount()` calls `dispose()` (cascading cleanup to all owned `keyedList`s and effects), falls back to disposing any unowned `WeakMap`-registered root list if an eager `Node` was passed directly, and removes the root node from `container`.
   - Re-export `flush` from `solid-js` for advanced users/tests.

---

## 5. Acceptance Criteria & Verification Matrix

Every milestone MUST pass `npm run typecheck && npm test` with **zero TypeScript errors, zero Solid 2.0 dev warnings, and zero TanStack DB stderr warnings**.

### Functional Requirements Checklist
- **FR-1:** Row entries are `AsyncResult<A, E>`; `mapEntry` delegates to `AsyncResult.map`.
- **FR-2:** Nested `include()` projections stream on `[parentKey, field, childKey]` inside the same `DeltaFrame` and `watermark`.
- **FR-3:** `row.comments` is a stable `LiveStream` reference across parent row updates.
- **FR-4:** Server tables pin left of cut.
- **FR-5:** `localTable` collections pin right of cut and execute locally.
- **FR-6:** Parameterized cut (`innerJoin` / `where` equating server col to local col) keeps previous rows visible with `waiting: true` until the new cut watermark arrives, then retracts stale keys.
- **FR-7:** Root `orderBy` + `limit` executes on the server cut (at most `k + overscan` rows in `rootMirror`).
- **FR-8:** `matchesFilter` keeps `Failure` rows whose `previousSuccess` matches the predicate and keeps `Initial` rows.
- **FR-9:** Local `tx.*` commits synchronously; server `tx.*` commits optimistically with `waiting: true`.
- **FR-10:** `@ack` (`weight: +1`) confirms server row and transitions to `waiting: false`.
- **FR-11:** Server rejection (`weight: -1`) rolls back mirror and emits `Failure(cause, { previousSuccess: Some(confirmed), waiting: false })`.
- **FR-12:** Strictly typed `h` proxy builds real DOM elements with static and reactive attributes, props, classes, styles, aria/data attributes, and typed events.
- **FR-13:** `h.keyedList` invokes `render(entry, key)` **once per key on mount**; deltas update only fine-grained Solid 2.0 reactive bindings for that key.
- **FR-14:** Retracting a parent key or unmounting disposes all nested `keyedList` scopes and arrangements automatically via Solid 2.0's parent-owned `createRoot` + `onCleanup`.

### Non-Functional Requirements Checklist
- **NFR-1 (Bounded memory):** 50 root rows × 10 comments (51 keyed lists, 550 slots) → `handle.unmount()` + `mounted.dispose()` OR filtering to 0 rows brings `activeKeyedListCount()`, `handle.stats()`, `mounted.stats().entries`, `nestedStreams`, `nestedEntries`, `mirrorRows`, and `resultRows` to `0`.
- **NFR-2 (Single socket multiplex):** 50 root rows with nested `comments` opens `server.stats().subscribeCount === 1`.
- **NFR-3 (Fine-grained zero-sibling work):** After mounting 50 rows, toggling `done` on `t07` calls `render` **0 additional times** across all 50 rows (neither `t07` nor the other 49 rows re-run `render`), while DOM on `t07` updates synchronously to `.done` + `"saving…"` on optimistic write and `"saved"` after confirmation, and sibling DOM nodes remain untouched.
- **NFR-4 (Dependency, Bundle & Type Safety Hygiene):**
  - `snabbdom` and `foldkit` removed; `solid-js@^2.0.6` installed (no `@solidjs/web`).
  - `evaluate.ts` and `compile.ts` deleted.
  - `"sideEffects": false` on all 3 packages + `@ivm/planner/client` and `@ivm/planner/server` subpath exports.
  - Zero `[TanStack DB]` missing-index warnings and zero Solid 2.0 dev warnings in `vitest run` output.
  - Zero `as any` casts in `packages/planner/test/basic.test.ts`, `packages/dom/test/dom.test.ts`, and `packages/dom/test/integration.test.ts` for normal `tx.*`, `mounted.rows`, `h.*`, and `h.keyedList` usage.
  - `tsc -b` exits 0 with zero errors.

---

## 6. Step-by-Step Execution Order

Execute strictly in this order, running `npm run typecheck && npm test` after each milestone:

### Milestone 1 — `@ivm/core` (Effect Schema + `AsyncResult`)
1. Add `"sideEffects": false` to `packages/core/package.json`.
2. Rewrite `packages/core/src/index.ts` per §2 (`Schema.BigIntFromString`, `AsyncResult.Schema({ success: Schema.Unknown, error: Schema.Defect() })`, `Schema.fromJsonString(Schema.toCodecJson(DeltaFrameSchema))`, typed tagged errors `IvmAuthError` / `IvmValidationError` / `IvmNotFoundError` / `IvmConflictError` / `IvmOfflineError` / `IvmHydrationError`, `matchesFilter`, `liftInnerJoin`, `liftLeftJoin`, `mapEntry` delegating to `AsyncResult.map`).
3. Update `packages/core/test/core.test.ts` to verify all §2/§4 contracts (including `BigInt`, `Error` instances, plain string errors, `Initial`, `Success`, `Failure` + `previousSuccess`).
4. Run `npm run typecheck && npx vitest run packages/core/test/core.test.ts`.

### Milestone 2 — `@ivm/planner` (Native `@tanstack/db` + `QueryIR` Cut-Line Planner + Full Type Inference)
1. Delete `packages/planner/src/evaluate.ts` and `packages/planner/src/compile.ts`.
2. Update `packages/planner/package.json` with `"sideEffects": false` and `./client`, `./server` subpath exports.
3. Create `packages/planner/src/collections.ts` (`createManualCollection`, `createLocalCollection`, `cleanRow` — all with `autoIndex: "eager"`, `defaultIndexType: BasicIndex`).
4. Rewrite `packages/planner/src/query.ts` (`table`, `localTable`, `getTableMeta`, `defineView` with `InferViewRow<TBuilder>` + `NormalizeViewRow<T>`, TanStack DB operator re-exports).
5. Rewrite `packages/planner/src/plan.ts` (`analyzeCutPlan`, `planView`, `serializeView`, `buildServerRootQuery`, `buildServerSideJoinQuery`, `buildServerIncludeQuery` using `BaseQueryBuilder` + `IR`).
6. Update `packages/planner/src/transport.ts` default socket codec to use `@ivm/core`'s `stringifyDeltaFrame` / `parseDeltaFrame`.
7. Refactor `packages/planner/src/server.ts` and `packages/planner/src/client.ts` per §3.4, §3.5, and §3.8 (`deepEquals`, `this.result` + `include()` mirrors + stable `CollectionLiveStream`, typed `ClientTx`, `IvmClient.mount`, `IvmClient.preload` adoption + TTL cleanup, FR-6 param-waiting).
8. Create `packages/planner/src/hydrate.ts` (§3.9), `packages/planner/src/testing.ts` (§3.10), `packages/planner/src/client-entry.ts`, and `packages/planner/src/server-entry.ts`, and update `packages/planner/src/index.ts`.
9. Update `packages/planner/test/basic.test.ts` (using `createMemoryHarness`, native TanStack DB query syntax, `authorize` / `IvmAuthError` + `dehydrate`/`hydrate` + `preload` tests, zero `as any` casts on `tx.*`/`mounted.rows`).
10. Run `npm run typecheck && npx vitest run packages/planner/test/basic.test.ts` — verify **0 failures and 0 TanStack DB stderr warnings**.

### Milestone 3 — `@ivm/dom` (SolidJS 2.0 + Strictly Typed `h` Proxy)
1. Update root `package.json` and `packages/dom/package.json`: remove `snabbdom` and `foldkit`, add `"solid-js": "^2.0.6"`, add `"sideEffects": false`, and run `npm install`.
2. Inspect `node_modules/solid-js/types/index.d.ts` and `node_modules/solid-js/CHEATSHEET.md` to confirm exact 2.0.6 exports (`createRoot`, `createSignal`, `createMemo`, `createEffect`, `flush`, `onCleanup`, `untrack`, `getOwner`, `runWithOwner`).
3. Update `vitest.config.ts` so `solid-js` resolves its browser build (`dist/solid.dev.js`) in `happy-dom` tests.
4. Create `packages/dom/src/types.ts` per §4.1 (full typed `Html` proxy, `TagBuilder<El>`, `KnownAttrHelpers`, `DynamicPrefixedHelpers`, `KeyedListOptions<A, E, TTag>`, `MatchEntryOptions<A, E>`).
5. Rewrite `packages/dom/src/index.ts` per §4.2 (real DOM elements, cached proxy builders, static fast-path + Solid 2.0 split-phase `createEffect`, `h.matchEntry`, `h.keyedList` with `runWithOwner` + `createRoot` + `createSignal` + `flush()` + fast-path `syncOrder` + `onCleanup` cascading disposal, `mount`, `activeKeyedListCount`).
6. Update `packages/dom/test/dom.test.ts` and `packages/dom/test/integration.test.ts` to verify **FR-1..FR-14** and **NFR-1..NFR-4** (including negative type-safety checks if desired via `@ts-expect-error`, 0 post-mount `render` calls on `t07` toggle, 0 Solid 2.0 dev warnings, and 0 TanStack DB warnings).
7. Run final full check: `npm run typecheck && npm test` — all test files pass, 0 warnings, 0 errors.
