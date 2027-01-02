# UIVM export reference

This index follows the built workspace on main. The root import and its subpaths expose different sets of names. Search for a symbol, then check the heading and shared exports before importing it. Signatures are abbreviated. Use the installed declarations for full overloads and version availability. In particular, npm v0.6.0 predates `createSolidHooks` and client accessors.

## Entry points

| Import | Exports | Purpose |
| --- | ---: | --- |
| [@doeixd/uivm/core](#doeixduivmcore) | 62 | Delta frames, streams, async results, and domain errors |
| [@doeixd/uivm/client](#doeixduivmclient) | 554 | Schema and views, client state, writes, data coverage, and scheduling |
| [@doeixd/uivm/server](#doeixduivmserver) | 268 | Query execution, actions, HTTP handlers, and subscriptions |
| [@doeixd/uivm/node](#doeixduivmnode) | 11 | Node server and static file helpers |
| [@doeixd/uivm/dom](#doeixduivmdom) | 269 | Typed `h` elements, keyed lists, forms, templates, and hydration |
| [@doeixd/uivm/solid](#doeixduivmsolid) | 41 | Solid 2 providers, `useView`, `useSurface`, and forms |
| [@doeixd/uivm/solid-router](#doeixduivmsolid-router) | 31 | Solid Router integration and route contracts |
| [@doeixd/uivm/router](#doeixduivmrouter) | 133 | Nested routes, transitions, prefetching, and history |
| [@doeixd/uivm/ssr](#doeixduivmssr) | 21 | HTML and head rendering, streaming, and template injection |
| [@doeixd/uivm/vite](#doeixduivmvite) | 31 | Vite plugin, hot reload, and development server integration |
| [@doeixd/uivm/compiler](#doeixduivmcompiler) | 69 | Static analysis, query optimization, diagnostics, and CLI |
| [@doeixd/uivm/solid-compiler](#doeixduivmsolid-compiler) | 74 | Solid JSX compilation and field demand analysis |
| [@doeixd/uivm/drizzle](#doeixduivmdrizzle) | 133 | Drizzle tables, SQLite persistence, and `createD1Persistence` |
| [@doeixd/uivm/rpc](#doeixduivmrpc) | 12 | `IvmRpcGroup` and `createTransportFromRpcClient` |
| [@doeixd/uivm/devtools](#doeixduivmdevtools) | 48 | Element picker, live query inspection, and trace recording |
| [@doeixd/uivm/testing](#doeixduivmtesting) | 21 | In-memory harnesses, fixtures, and multi-client testing |
| [@doeixd/uivm/warming](#doeixduivmwarming) | 6 | Route-aware warming and scoped batches of detail queries |
| [@doeixd/uivm/persistence](#doeixduivmpersistence) | 18 | Collection mirrors, route snapshots, and incremental memory and IndexedDB adapters |
| [@doeixd/uivm/pipeline](#doeixduivmpipeline) | 47 | Route checkpoints, shared storage, live bundles, transport observers, latency simulation, and offline behavior |
| [@doeixd/uivm/protocol](#doeixduivmprotocol) | 60 | Packet types, message schemas, validation, and decoding |
| [@doeixd/uivm/codecs/binary](#doeixduivmcodecsbinary) | 4 | Binary packet encoding and stream decoding |
| [@doeixd/uivm/transports](#doeixduivmtransports) | 41 | SSE, WebSocket, and MessagePort clients |
| [@doeixd/uivm/transports/server](#doeixduivmtransportsserver) | 43 | Connection hub and server transport handlers |
| [@doeixd/uivm/effect/socket](#doeixduivmeffectsocket) | 7 | Effect socket client and server adapters |
| [@doeixd/uivm/effect/worker](#doeixduivmeffectworker) | 5 | Effect worker and runner adapters |
| [@doeixd/uivm/effect/rpc](#doeixduivmeffectrpc) | 15 | `UivmRpcGroupV2`, `fromEffectRpcClient`, and server bridge |
| [@doeixd/uivm/cloudflare](#doeixduivmcloudflare) | 7 | `createDurableObjectTransportHandler` |
| [@doeixd/uivm](#doeixduivm) | 932 | Combined core, planner, and DOM exports |

## `@doeixd/uivm/core`

Delta frames, streams, async results, and domain errors.

### Wire Protocol, Live Streams & Reactive Primitives

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createLiveValue` | **function** · `<T>(getRaw: () => T, subscribe: (listener: (value: T) => void) => () => v…, cacheKey?: object, granular?: boolean) => LiveValue<T>` | Creates a reactive `LiveValue<T>` cell supporting sync reads, `.subscribe()`, and automatic DOM signal tracking. |
| `observeReactive` | **function** · `(fn: () => void) => () => void` | Runs `fn` reactively if a DOM bridge with `observe` is active, otherwise invokes `fn()` once and returns a no-op disposer. |
| `setReactiveBridge` | **function** · `(bridge: ReactiveBridge \| undefined) => void` | Registers the framework reactive bridge (called by `@doeixd/uivm/dom` for Solid 2 auto-tracking). |
| `trackLiveStream` | **function** · `(source: StreamSubscribable) => void` | Tracks a `LiveStream` dependency if a DOM bridge is active. |
| `trackLiveValue` | **function** · `<T>(source: LiveSubscribable<T>, cacheKey?: object, granular?: boolean) => T` | Reads a `LiveSubscribable` reactively if a DOM bridge is active, otherwise calls `source.get()`. |
| `IvmAuthError` | **class** · `class extends IvmAuthError_base` | Tagged error thrown when read `scope` or write `authorize` rejects access. |
| `IvmConflictError` | **class** · `class extends IvmConflictError_base` | Tagged error thrown on duplicate insert keys or `versionColumn` optimistic-concurrency conflicts. |
| `IvmHydrationError` | **class** · `class extends IvmHydrationError_base` | Tagged error thrown by `hydrateClient` on malformed or mismatched SSR snapshots. |
| `IvmNotFoundError` | **class** · `class extends IvmNotFoundError_base` | Tagged error thrown when updating/deleting a missing row or resolving a missing required resource. |
| `IvmOfflineError` | **class** · `class extends IvmOfflineError_base` | Tagged error thrown when a non-idempotent action or online-only operation runs while offline. |
| `IvmValidationError` | **class** · `class extends IvmValidationError_base` | Tagged error thrown when `schema`, field `rules`, or `validate()` fails (carries structured `issues`). |
| `clock` | **const** · `(serverLsn?: bigint, clientSeq?: number) => Clock` | Constructs a `{ serverLsn, clientSeq }` causal vector `Clock`. |
| `ClockSchema` | **const** · `Schema.Struct<{ readonly serverLsn: Schema.BigIntFromString; readonly clientSeq: Schema.Number }>` | Effect `Schema` codec for `Clock`. |
| `decodeDeltaFrame` | **const** · `(wire: unknown) => DeltaFrame` | Decodes and validates a wire payload into a typed `DeltaFrame`. *(also in `/client`)* |
| `DeltaFrameJsonCodec` | **const** · `Schema.fromJsonString<Schema.toCodecJson<Schema.Struct<{ readonly cutId: Schema.String; readonly watermark: Schema.BigIntFromStri…` | Effect `Schema` JSON-string codec for encoding/decoding `DeltaFrame`s over string transports. |
| `DeltaFrameSchema` | **const** · `Schema.Struct<{ readonly cutId: Schema.String; readonly watermark: Schema.BigIntFromString; readonly deltas: Schema.$Array<Schema…` | Effect `Schema` validating and transforming `DeltaFrame` wire objects (including `bigint` watermarks). |
| `DeltaFrameWireCodec` | **const** · `Schema.toCodecJson<Schema.Struct<{ readonly cutId: Schema.String; readonly watermark: Schema.BigIntFromString; readonly deltas: S…` | Effect `Schema` JSON-object codec for encoding/decoding `DeltaFrame` wire objects. |
| `DeltaSchema` | **const** · `Schema.Struct<{ readonly path: Schema.NonEmptyArray<Schema.String>; readonly value: AsyncResult.Schema<Schema.Unknown, Schema.Uni…` | Effect `Schema` codec for `Delta`. |
| `encodeDeltaFrame` | **const** · `(frame: DeltaFrame) => unknown` | Encodes a `DeltaFrame` into its wire-serializable JSON object representation. |
| `EntrySchema` | **const** · `AsyncResult.Schema<Schema.Unknown, Schema.Union<readonly [typeof IvmAuthError, typeof IvmValidationError, typeof IvmNotFoundError…` | Effect `Schema` codec for `Entry`. |
| `isIvmAuthError` | **const** · `(error: unknown) => error is IvmAuthError` | Type guard returning `true` if a value is an `IvmAuthError`. |
| `isIvmConflictError` | **const** · `(error: unknown) => error is IvmConflictError` | Type guard returning `true` if a value is an `IvmConflictError`. |
| `isIvmHydrationError` | **const** · `(error: unknown) => error is IvmHydrationError` | Type guard returning `true` if a value is an `IvmHydrationError`. |
| `isIvmNotFoundError` | **const** · `(error: unknown) => error is IvmNotFoundError` | Type guard returning `true` if a value is an `IvmNotFoundError`. |
| `isIvmOfflineError` | **const** · `(error: unknown) => error is IvmOfflineError` | Type guard returning `true` if a value is an `IvmOfflineError`. |
| `isIvmValidationError` | **const** · `(error: unknown) => error is IvmValidationError` | Type guard returning `true` if a value is an `IvmValidationError`. |
| `isNewerClock` | **const** · `(a: Clock, b: Clock) => boolean` | Compares two `Clock` values and returns `true` when `a` causally supersedes `b`. |
| `isPathPrefix` | **const** · `(prefix: KeyPath, path: KeyPath) => boolean` | Returns `true` if `prefix` is a segment-wise prefix of `path`. |
| `IvmErrorSchema` | **const** · `Schema.Union<readonly [typeof IvmAuthError, typeof IvmValidationError, typeof IvmNotFoundError, typeof IvmConflictError, typeof I…` | Effect `Schema` codec for `IvmError`. |
| `KeyPathSchema` | **const** · `Schema.NonEmptyArray<Schema.String>` | Effect `Schema` codec for `KeyPath`. |
| `liftInnerJoin` | **const** · `<A, B, E1, E2>(left: Entry<A, E1>, right: Entry<B, E2>) => Entry<readonly [A, B], E1 \| E2>` | Lifts an inner join over two `AsyncResult` entries, propagating `Initial`, `Failure`, and `waiting`. |
| `liftLeftJoin` | **const** · `<A, B, E1, E2>(left: Entry<A, E1>, right: Entry<B, E2>) => Entry<readonly [A, Entry<B, E2>], E1 \| E2>` | Lifts a left join over two `AsyncResult` entries, preserving unmatched left rows cleanly. |
| `mapEntry` | **const** · `<A, B, E>(entry: Entry<A, E>, f: (a: A) => B) => Entry<B, E>` | Maps the `Success` value of an `Entry<A, E>` while preserving `Initial`, `Failure`, and `waiting` metadata. |
| `matchesFilter` | **const** · `<A, E>(entry: Entry<A, E>, predicate: (value: A) => boolean) => boolean` | Tests whether an `Entry<A, E>` satisfies a predicate (treating `Initial`/`Failure` conservatively). |
| `parseDeltaFrame` | **const** · `(json: string) => DeltaFrame` | Parses and validates a JSON string into a typed `DeltaFrame`. |
| `pathKey` | **const** · `(path: KeyPath) => string` | Serializes a `KeyPath` tuple into a deterministic canonical string key. |
| `pathStartsWith` | **const** · `(path: KeyPath, prefix: KeyPath) => boolean` | Returns `true` if `path` begins with `prefix`. |
| `PrioritySchema` | **const** · `Schema.Literals<readonly ["critical", "user-visible", "background", "idle"]>` | Effect `Schema` codec for `Priority`. |
| `PROTOCOL_VERSION` | **const** · `1` | Current wire protocol version constant (`1`) carried on `DeltaFrame` envelopes. |
| `stringifyDeltaFrame` | **const** · `(frame: DeltaFrame) => string` | Serializes a `DeltaFrame` to a JSON string (preserving `bigint` watermarks & tagged `Ivm*Error`s). |
| `ValidationIssueSchema` | **const** · `Schema.Struct<{ readonly path: Schema.optionalKey<Schema.String>; readonly message: Schema.String }>` | Effect `Schema` codec for `ValidationIssue`. |
| `WindowReadyMetaSchema` | **const** · `Schema.Struct<{ readonly requestId: Schema.Number; readonly appliedLimit: Schema.Number; readonly hasMore: Schema.Boolean; readon…` | Effect `Schema` codec for `WindowReadyMeta`. |
| `Clock` | **type** · `typeof ClockSchema.Type` | TypeScript type alias for `Clock` in Wire Protocol, Live Streams & Reactive Primitives. |
| `Delta` | **type** · `<A, E> = { path, value, weight, clock, ackClientSeq? }` | TypeScript type alias for `Delta` in Wire Protocol, Live Streams & Reactive Primitives. |
| `DeltaFrame` | **type** · `{ cutId, watermark, deltas, paramEpoch?, clientId?, protocolVersion?, … (+3) }` | Multiplexed wire frame carrying table deltas, watermarks, acks, capabilities, and window-ready metadata. |
| `Entry` | **type** · `<A, E> = AsyncResult.AsyncResult<A, E>` | TypeScript type alias for `Entry` in Wire Protocol, Live Streams & Reactive Primitives. |
| `IvmError` | **type** · `IvmAuthError \| IvmValidationError \| IvmNotFoundError \| IvmConflictError \| IvmOfflineError \| IvmHydrationError` | Typed error class/shape for wire protocol, live streams & reactive primitives. |
| `KeyPath` | **type** · `readonly [string, ...ReadonlyArray<string>]` | TypeScript type alias for `KeyPath` in Wire Protocol, Live Streams & Reactive Primitives. |
| `LiveStream` | **interface** · `<A, E> { path?, keys(), get(), entries(), values?(), value?(), … (+2) }` | TypeScript interface for `LiveStream` in Wire Protocol, Live Streams & Reactive Primitives. |
| `LiveSubscribable` | **interface** · `<T> { get(), subscribe() }` | TypeScript interface for `LiveSubscribable` in Wire Protocol, Live Streams & Reactive Primitives. |
| `LiveValue` | **interface** · `<T> extends LiveSubscribable<T> { () => T }` | TypeScript interface for `LiveValue` in Wire Protocol, Live Streams & Reactive Primitives. *(also in `/client`)* |
| `Priority` | **type** · `"critical" \| "user-visible" \| "background" \| "idle"` | TypeScript type alias for `Priority` in Wire Protocol, Live Streams & Reactive Primitives. *(also in `/client`, `/server`)* |
| `ReactiveBridge` | **interface** · `{ readValue(), trackStream(), observe?() }` | TypeScript interface for `ReactiveBridge` in Wire Protocol, Live Streams & Reactive Primitives. |
| `StreamSubscribable` | **interface** · `{ subscribe() }` | TypeScript interface for `StreamSubscribable` in Wire Protocol, Live Streams & Reactive Primitives. |
| `ValidationIssue` | **type** · `{ path?, message }` | TypeScript type alias for `ValidationIssue` in Wire Protocol, Live Streams & Reactive Primitives. |
| `WindowReadyMeta` | **type** · `{ requestId, appliedLimit, hasMore, exhausted?, rejected? }` | TypeScript type alias for `WindowReadyMeta` in Wire Protocol, Live Streams & Reactive Primitives. *(also in `/client`, `/server`)* |

### Effect Primitives Re-Exports

| Symbol | Kind / Signature | Description |
|---|---|---|
| `AsyncResult` | **namespace** · `namespace module` | Effect `AsyncResult` namespace (`Initial`, `Success`, `Failure`, guards & combinators) representing row epistemic state. |
| `Cause` | **namespace** · `namespace module` | Effect `Cause` namespace capturing structured failure causes on `AsyncResult.Failure`. |
| `Equal` | **namespace** · `namespace module` | Effect `Equal` structural equality helpers. |
| `Option` | **namespace** · `namespace module` | Effect `Option` namespace (`some`, `none`, guards & combinators). |
| `Schema` | **namespace** · `namespace` | Effect `Schema` namespace for runtime validation and wire serialization codecs. |

### Additional exports

| Symbol | Kind / Signature | Description |
|---|---|---|
| `hasReactiveBridge` | **Function** | Check whether a bridge is registered without subscribing. |

## `@doeixd/uivm/client`

Schema and view definitions, client state, writes, and preloading.

- Shared with [@doeixd/uivm/server](#doeixduivmserver) — `ActionAuthorizeContext`, `ActionHandlerContext`, `ActionImpl`, `ImplementActionOptions`
- Shared with [@doeixd/uivm/compiler](#doeixduivmcompiler) — `CompiledPlanBundle`, `CompiledViewPlan`, `MergedCutClientRefinement`, `MergedCutPlan`, `PushdownPredicateIr`, `RouteSsrPlan`
- Shared with [@doeixd/uivm/router](#doeixduivmrouter) — `AnyRouteContract`, `AnyRouteFragment`, `ContractRouter`, `ContractRouterConfig`, `FragmentStageResolutionResult`, `MountedRouteContract`, `ROUTE_CONTRACT_BRAND`, `ROUTE_FRAGMENT_BRAND`, `ROUTE_VIEW_REQ_BRAND`, `RequiredViewStatus`, `ResolvedPageViews`, `ResolvedRouteActions`, `RouteActionInput`, `RouteAvailability`, `RouteContract`, `RouteContractError`, `RouteContractResolveResult`, `RouteFragment`, `RouteFragmentConfig`, `RouteFragmentContext`, `RouteFreshness`, `RouteScheduling`, `RouteStageRunner`, `RouteSurfaceContext`, `RouteSurfaceRenderFn`, `RouteViewInput`, `RouteViewModifiers`, `RouteViewRequirement`, `ViewOfSpec`, `ViewSpecLike`, `classifyRequiredView`, `createRouteStageRunner`, `defineContractRouter`, `isRouteContract`, `isRouteFragment`, `isRouteViewRequirement`, `planFragmentDag`, `resolveRouteFragments`, `route`, `routeFragment`, `routeView`, `viewReq`
- Shared with [@doeixd/uivm/core](#doeixduivmcore) — `LiveValue`, `Priority`, `WindowReadyMeta`, `decodeDeltaFrame`

### Tables, Singletons & View Definitions

| Symbol | Kind / Signature | Description |
|---|---|---|
| `atomic` | **object** | Declare a safe integer with atomic.integer and submit a signed delta with atomic.add. |
| `AtomicInteger` | **interface** | Minimum, maximum, maximum step and atomic-only write policy. |
| `AtomicTx` | **type** | Transaction handle with a stable operation ID and retry(). |
| `AtomicChanges` | **type** | Addition operations restricted to enabled table fields. |
| `AtomicAdd` | **interface** | One signed, nonzero integer step. |
| `AtomicOperation` | **interface** | Inspected outcome, replay deadline and retry eligibility. |
| `applyTableDefaults` | **function** · `<Row>(tbl: Table<Row, any, any> \| TableMeta<Row, any>, partial: Record<string, unknown>, options?: ApplyTableDefaultsOptions) =>…` | Applies a table's declarative `defaults`, `defaultId`, and `versionColumn` onto a partial row object before validation. *(also in `/server`)* |
| `createId` | **function** · `() => string` | Generates a unique client-side ID suitable for optimistic inserts. Uses `globalThis.crypto.randomUUID()` when available, with a timestamp + random fallback. *(also in `/server`)* |
| `defineListDetail` | **Function** | Declare a typed source and target relationship, route parameters and optional warming. |
| `ListDetailDef` | **Type** | Shared list and detail view declaration. |
| `PreviewOf` | **Type** | Infer common fields or an explicitly narrowed projection. |
| `PreviewProjection` | **Type** | Compatibility, identity and projection checks for a source row. |
| `ResolvedDetail` | **Type** | Borrowed preview, authoritative value, readiness and field accessors. `retry()` restarts only a failed target read with matching parameters and returns whether it started. It never retries writes. |
| `DetailCoverage` | **Type** | Current projection state, fields, source, freshness and safe diagnostics. |
| `ResolveDetailOptions` | **Type** | Target mount, parameter reader and optional source mount. |
| `defineWarmPolicy` | **Function** | Preserve a reusable warming policy with literal types. |
| `evaluateWarmPolicy` | **Function** | Compute desired jobs and wake-up time without performing I/O. |
| `bindListDetail` | **Function** | Low-level scheduler binding. Prefer client.bindListDetail for client-owned handoff and cleanup. |
| `WarmPolicy` | **Type** | Intent, adjacency, window, retention and resource limits. |
| `WarmPolicyInput` | **Type** | Clock, order, focus, visibility and intent inputs. |
| `WarmRequest` | **Type** | Desired row, priority and contributing reasons. |
| `WarmDecision` | **Type** | Desired jobs, window expansion and next evaluation time. |
| `ListDetailRouter` | **Type** | Router methods used by navigation bindings. |
| `BindListDetailOptions` | **Type** | Source mount, display order, route, query and ownership options. |
| `ListDetailBinding` | **Type** | Intent, link, step, clear and disposal methods. |
| `defineView` | **function** · `<TTables, TParams, TQuery>(config: DefineViewConfig<TTables, TQuery, TParams…) => ViewDef<TTables & { readonly $params: LocalSing…` | Compiles a shared reactive relational view (`ViewDef`) via TanStack DB query builder with automatic cut-line splitting. *(also in `/server`)* |
| `fromCollection` | **function** · `<Row, TKey>(name: string, collection: Collection<Row, TKey>, options?: Omit<LocalTableOptions<Row>, "collection">) => Table<Row,…` | Wraps any external TanStack DB `Collection` (local, synced, Electric, PowerSync) as a UIVM table source. *(also in `/server`)* |
| `getSingletonMeta` | **function** · `<State>(singleton: LocalSingleton<State>) => SingletonMeta<State>` | Returns internal `SingletonMeta` (`key`, `initial`) for a `LocalSingleton`. *(also in `/server`)* |
| `getTableMeta` | **function** · `(tableDef: AnyTableSource \| TableMeta<any, any>) => TableMeta<any, any>` | Returns internal `TableMeta` (kind, key column, defaults, rules, scope, authorize) for a table source. *(also in `/server`)* |
| `isLocalSingleton` | **function** · `(value: unknown) => value is LocalSingleton<any>` | Runtime type guard checking whether a value is a valid `LocalSingleton`. *(also in `/server`)* |
| `localSingleton` | **function** · `<State>(name: string, initial: State, options?: LocalSingletonOptions) => LocalSingleton<State>` | Declares a browser-owned reactive singleton table (filters, route, drafts) without dummy row key boilerplate. *(also in `/server`)* |
| `validateTableRow` | **function** · `<Row, InputRow>(tableDef: Table<Row, any, InputRow> \| TableMeta<Row…, row: InputRow \| Partial<Row>) => TableValidationOutcome<Row>` | Runs a table's declared Standard Schema, per-field `rules`, and/or `validate` hook synchronously, merging all collected issues into a single outcome so client for… *(also in `/server`)* |
| `localAtom` | **const** · `typeof localSingleton` | Ergonomic alias for `localSingleton`. *(also in `/server`)* |
| `localTable` | **const** · `<Row extends object, InputRow extends object = Row>(name: string, options?: LocalTableOptions<Row, InputRow>) => Table<Row, "loca…` | Declares a browser-owned reactive local table (`persist`, `broadcast`, `maxRows`, `ttlMs`). *(also in `/server`)* |
| `param` | **const** · `{ string, number, boolean }` | Declarative parameter helpers for `defineView({ params: { ... } })`. Automatically binds `t.$params` to the `__uivm_route` local singleton. *(also in `/server`)* |
| `table` | **const** · `<Row extends object, InputRow extends object = Row>(name: string, options?: TableOptions<Row, InputRow>) => Table<Row, "server",…` | Declares a server-owned database-backed table (`key`, `defaults`, `schema`, `rules`, `validate`, `authorize`, `scope`, `versionColumn`). *(also in `/server`)* |
| `ApplyTableDefaultsOptions` | **interface** · `{ emptyAsUndefined? }` | Configuration options interface for `ApplyTableDefaults`. *(also in `/server`)* |
| `BoundCollections` | **type** · `<TTables> = { readonly [K in keyof TTables]: CollectionOfSource<TTables[K]> }` | TypeScript type alias for `BoundCollections` in Tables, Singletons & View Definitions. *(also in `/server`)* |
| `DefineViewConfig` | **interface** · `<TTables, TQuery, TParams> { name, tables, params?, query, overscan?, wireProjection? }` | Configuration descriptor for `DefineView`. *(also in `/server`)* |
| `FieldRule` | **type** · `<V, Row> = (value: V, row: Readonly<Row>) => true \| void \| string` | TypeScript type alias for `FieldRule` in Tables, Singletons & View Definitions. *(also in `/server`)* |
| `InferViewRow` | **type** · `<TBuilder> = QueryResult<TBuilder> extends ReadonlyArray<infer Row> ? NormalizeViewRow<Row> : NormalizeViewRow<QueryResult<TBuild…` | TypeScript type alias for `InferViewRow` in Tables, Singletons & View Definitions. *(also in `/server`)* |
| `InsertRowOf` | **type** · `<T> = T extends Table<infer R, any, infer I> ? Partial<R> \| Partial<I> : never` | TypeScript type alias for `InsertRowOf` in Tables, Singletons & View Definitions. *(also in `/server`)* |
| `LocalSingleton` | **interface** · `<State> extends Table<SingletonRow<State>, "loc… {}` | TypeScript interface for `LocalSingleton` in Tables, Singletons & View Definitions. *(also in `/server`)* |
| `LocalSingletonOptions` | **interface** · `{ key?, persist?, broadcast? }` | Declares a browser-owned singleton local table (e.g. route, active filter, form draft) without manual dummy `{ id: "active" }` key boilerplate. *(also in `/server`)* |
| `LocalTableOptions` | **interface** · `<Row, InputRow> extends TableOptions<Row, InputRow> { persist?, broadcast?, maxRows?, ttlMs?, collection? }` | Configuration options interface for `LocalTable`. *(also in `/server`)* |
| `NormalizeViewRow` | **type** · `<T> = T extends Collection<infer Child, any, any, any, any> ? LiveStream<NormalizeViewRow<Child>> : T extends ReadonlyArray<i…` | Maps TanStack DB's inferred query row type into the client-exposed row type. *(also in `/server`, `/testing`)* |
| `ParamFieldDef` | **interface** · `<T> { kind, defaultValue }` | Compiled/declared definition descriptor for `ParamField`. *(also in `/server`)* |
| `ParamValuesOf` | **type** · `<TParams> = { readonly [K in keyof TParams]: TParams[K] extends ParamFieldDef<infer V> ? V : unknown }` | TypeScript type alias for `ParamValuesOf` in Tables, Singletons & View Definitions. *(also in `/server`)* |
| `SingletonMeta` | **interface** · `<State> { key, initial }` | TypeScript interface for `SingletonMeta` in Tables, Singletons & View Definitions. *(also in `/server`)* |
| `SingletonRow` | **type** · `<State> = State & { readonly id: string }` | TypeScript type alias for `SingletonRow` in Tables, Singletons & View Definitions. *(also in `/server`)* |
| `Table` | **interface** · `<Row, Kind, InputRow> {}` | TypeScript interface for `Table` in Tables, Singletons & View Definitions. *(also in `/server`)* |
| `TableFieldRules` | **type** · `<Row> = { readonly [K in keyof Row]?: FieldRule<Row[K], Row> }` | TypeScript type alias for `TableFieldRules` in Tables, Singletons & View Definitions. *(also in `/server`)* |
| `TableInput` | **type** · `<T> = T extends Table<any, any, infer I> ? I : never` | TypeScript type alias for `TableInput` in Tables, Singletons & View Definitions. *(also in `/server`)* |
| `TableKind` | **type** · `"server" \| "local"` | TypeScript type alias for `TableKind` in Tables, Singletons & View Definitions. *(also in `/server`)* |
| `TableMeta` | **interface** · `<Row, InputRow> { kind, name, keyColumn, getKey, versionColumn?, defaultId?, … (+12) }` | TypeScript interface for `TableMeta` in Tables, Singletons & View Definitions. *(also in `/server`)* |
| `TableOptions` | **interface** · `<Row, InputRow> { key?, keyColumn?, versionColumn?, defaultId?, defaults?, rules?, … (+4) }` | Configuration options interface for `Table`. *(also in `/server`)* |
| `TableOutput` | **type** · `<T> = T extends Table<infer R, any, any> ? R : never` | TypeScript type alias for `TableOutput` in Tables, Singletons & View Definitions. *(also in `/server`)* |
| `TableSchemaInput` | **type** · `<Row, InputRow> = StandardSchemaV1<InputRow, Row> \| Schema.Codec<Row, InputRow, never, neve…` | TypeScript type alias for `TableSchemaInput` in Tables, Singletons & View Definitions. *(also in `/server`)* |
| `TableValidateResult` | **type** · `void \| boolean \| string \| readonly ValidationIssue[]` | Structured result type returned by `TableValidate`. *(also in `/server`)* |
| `TableValidationOutcome` | **type** · `<Row> = { ok, value, issues, … (+1) } \| { ok, issues, fieldErrors, … (+1) }` | TypeScript type alias for `TableValidationOutcome` in Tables, Singletons & View Definitions. *(also in `/server`)* |
| `ViewDef` | **interface** · `<TTables, Row> { name, tables, query, plan, overscan }` | Compiled/declared definition descriptor for `View`. *(also in `/server`)* |
| `ViewTablesWithParams` | **type** · `<TTables, TParams> = TParams extends Record<string, ParamFieldDef<any>> ? TTables & { readonly $params: LocalSingleton<ParamValue…` | TypeScript type alias for `ViewTablesWithParams` in Tables, Singletons & View Definitions. *(also in `/server`)* |

### Native TanStack DB Collections & Query Builders

| Symbol | Kind / Signature | Description |
|---|---|---|
| `collectionOptions` | **function** · `<T, TKey, TUtils>(options: CollectionConfig<InferSchemaOutput<T>, TK…) => CollectionOptions<InferSchemaOutput<T>, TKey, T… (+4 ov…` | TanStack DB helper declaring a typed reusable `CollectionOptions` descriptor. *(also in `/server`)* |
| `createCollection` | **function** · `<T, TKey, TUtils>(options: Omit<CollectionConfig<InferSchemaOutput<T…) => Collection<InferSchemaOutput<T>, TKey, TUtils,… (+7 ove…` | TanStack DB factory that instantiates a live `Collection` from options. |
| `include` | **function** · `<TContext>(query: QueryBuilder<TContext>) => IncludeWrapper<TContext>` | TanStack DB correlated child subquery operator lowered into a single multiplexed UIVM server cut. *(also in `/server`)* |
| `indexedDBCollectionOptions` | **function** · `<T, TKey>(config: IndexedDBCollectionConfig<InferSchemaOutp…) => CollectionConfig<InferSchemaOutput<T>, TKey, T,… (+1 overloads)` | TanStack DB IndexedDB-persisted collection options factory. *(also in `/server`)* |
| `isCollection` | **function** · `(value: unknown) => value is Collection<any, any, any>` | Type guard checking whether a value is a live TanStack DB `Collection`. *(also in `/server`)* |
| `isCollectionOptions` | **function** · `(value: unknown) => value is CollectionOptions<any, string \| number…` | Type guard checking whether a value is a TanStack DB `CollectionOptions` descriptor. *(also in `/server`)* |
| `localOnlyCollectionOptions` | **function** · `<T, TKey>(config: LocalOnlyCollectionConfig<InferSchemaOutp…) => LocalOnlyCollectionOptionsResult<InferSchemaOut… (+1 overloads)` | TanStack DB local-only in-memory collection options factory. *(also in `/server`)* |
| `localStorageCollectionOptions` | **function** · `<T, TKey>(config: LocalStorageCollectionConfig<InferSchemaO…) => CollectionConfig<InferSchemaOutput<T>, TKey, T,… (+1 overloads)` | TanStack DB `localStorage`-persisted collection options factory. *(also in `/server`)* |
| `materialize` | **function** · `<TContext>(query: QueryBuilder<TContext>) => MaterializeWrapper<GetInlineResult<TContext>, T…` | TanStack DB query operator materializing a subquery. *(also in `/server`)* |
| `toArray` | **function** · `<TContext>(query: QueryBuilder<TContext>) => ToArrayWrapper<GetInlineResult<TContext>>` | TanStack DB query operator collecting a nested subquery into an array. *(also in `/server`)* |
| `BasicIndex` | **class** · `class<TKey> extends BaseIndex<TKey> { add(), remove(), update(), build(), clear(), … (+8) }` | TanStack DB eager hash/B-tree index class for fast `where`/`join` lookups. *(also in `/server`)* |
| `DbClient` | **class** · `class · new (options?: DbClientOptions) { getDependency(), requireDependency(), activeTransaction, createTransaction(), preloadLi…` | TanStack DB `DbClient` container for resolving shared `CollectionOptions` instances. *(also in `/server`)* |
| `Query` | **const** · `InitialQueryBuilderConstructor` | TanStack DB query builder constructor. *(also in `/server`)* |
| `Collection` | **interface** · `<T, TKey, TUtils, TSchema, TInsertInput> extends CollectionImpl<T, TKey, TUtils,… { utils, singleResult? }` | TanStack DB reactive `Collection` type for local, synced, or external live collections. *(also in `/server`)* |
| `CollectionOptions` | **type** · `<T, TKey, TSchema, TUtils> = CollectionOptionsIdentity<T, TKey, TSchema, TUtils, DbClient>` | TanStack DB `CollectionOptions` descriptor used to lazily construct a `Collection`. *(also in `/server`)* |
| `InitialQueryBuilder` | **type** · `Pick<BaseQueryBuilder<Context>, 'from' \| 'unionAll'>` | TanStack DB initial query builder entry point exposing `.from(...)`. *(also in `/server`)* |
| `QueryBuilder` | **type** · `<TContext> = Omit<BaseQueryBuilder<TContext>, 'from' \| 'unionAll' \| '_getQuery'>` | TanStack DB fluent query builder type (`from`, `where`, `join`, `select`, `orderBy`, `limit`, `groupBy`). *(also in `/server`)* |
| `QueryResult` | **type** · `<T> = GetResult<ExtractContext<T>>` | TanStack DB query output row type helper. *(also in `/server`)* |

### TanStack DB Query Expression Operators

| Symbol | Kind / Signature | Description |
|---|---|---|
| `add` | **function** · `<T1, T2>(left: T1, right: T2) => WithAggregate<BinaryNumericReturnType, [T1, T2]>` | Arithmetic query expression operator (`a + b`). *(also in `/server`)* |
| `and` | **function** · `<T>(...args: T) => WithAggregate<BasicExpression<boolean>, T>` | Query expression operator: logical conjunction (`AND`). *(also in `/server`)* |
| `avg` | **function** · `<T>(arg: T) => Aggregate<number> (+2 overloads)` | Aggregate query operator computing arithmetic mean. *(also in `/server`)* |
| `caseWhen` | **function** · `<T>(...args: T & CaseWhenInputs<T>) => CaseWhenOutput<T>` | Conditional `CASE WHEN ... THEN ... ELSE ...` query expression operator. *(also in `/server`)* |
| `coalesce` | **function** · `<T>(...args: T) => CoalesceReturnType<T>` | Query expression operator returning the first non-nullish argument. *(also in `/server`)* |
| `concat` | **function** · `<T>(arg: ToArrayWrapper<T>) => ConcatToArrayWrapper<T> (+1 overloads)` | String concatenation query expression operator. *(also in `/server`)* |
| `count` | **function** · `(arg: ExpressionLike) => Aggregate<number>` | Aggregate query operator counting rows or non-null values (supports server-side `groupBy` pushdown). *(also in `/server`)* |
| `divide` | **function** · `<T1, T2>(left: T1, right: T2) => WithAggregate<DivideReturnType, [T1, T2]>` | Arithmetic query expression operator (`a / b`). *(also in `/server`)* |
| `eq` | **function** · `<L, R>(left: L & (true extends ContainsAggregate<[L, R…, right: R) => WithAggregate<BasicExpression<boolean>, [L, R]> (+3 overloa…` | Query expression operator: equality (`a = b`); also links server tables to local params across the cut line. *(also in `/server`)* |
| `gt` | **function** · `<L, R>(left: L & (true extends ContainsAggregate<[L, R…, right: R) => WithAggregate<BasicExpression<boolean>, [L, R]> (+3 overloa…` | Query expression operator: greater than (`a > b`). *(also in `/server`)* |
| `gte` | **function** · `<L, R>(left: L & (true extends ContainsAggregate<[L, R…, right: R) => WithAggregate<BasicExpression<boolean>, [L, R]> (+3 overloa…` | Query expression operator: greater than or equal (`a >= b`). *(also in `/server`)* |
| `ilike` | **function** · `<L, R>(left: L, right: R) => WithAggregate<BasicExpression<boolean>, [L, R]>` | Query expression operator: case-insensitive SQL `ILIKE` pattern match. *(also in `/server`)* |
| `inArray` | **function** · `<L, R>(left: L, right: R) => WithAggregate<BasicExpression<boolean>, [L, R]>` | Query expression operator: set membership (`IN (...)`). *(also in `/server`)* |
| `isNull` | **function** · `<T>(value: T) => WithAggregate<BasicExpression<boolean>, T>` | Query expression operator: null check (`IS NULL`). *(also in `/server`)* |
| `isUndefined` | **function** · `<T>(value: T) => WithAggregate<BasicExpression<boolean>, T>` | Query expression operator: undefined check. *(also in `/server`)* |
| `length` | **function** · `<T>(arg: T) => WithAggregate<NumericFunctionReturnType<T>, T>` | String/collection length query expression operator. *(also in `/server`)* |
| `like` | **function** · `<L, R>(left: L, right: R) => WithAggregate<BasicExpression<boolean>, [L, R]> (+1 overloads)` | Query expression operator: case-sensitive SQL `LIKE` pattern match. *(also in `/server`)* |
| `lower` | **function** · `<T>(arg: T) => WithAggregate<StringFunctionReturnType<T>, T>` | Lowercase string query expression operator. *(also in `/server`)* |
| `lt` | **function** · `<L, R>(left: L & (true extends ContainsAggregate<[L, R…, right: R) => WithAggregate<BasicExpression<boolean>, [L, R]> (+3 overloa…` | Query expression operator: less than (`a < b`). *(also in `/server`)* |
| `lte` | **function** · `<L, R>(left: L & (true extends ContainsAggregate<[L, R…, right: R) => WithAggregate<BasicExpression<boolean>, [L, R]> (+3 overloa…` | Query expression operator: less than or equal (`a <= b`). *(also in `/server`)* |
| `max` | **function** · `<T>(arg: T) => Aggregate<T> (+2 overloads)` | Aggregate query operator computing maximum value. *(also in `/server`)* |
| `min` | **function** · `<T>(arg: T) => Aggregate<T> (+2 overloads)` | Aggregate query operator computing minimum value. *(also in `/server`)* |
| `multiply` | **function** · `<T1, T2>(left: T1, right: T2) => WithAggregate<BinaryNumericReturnType, [T1, T2]>` | Arithmetic query expression operator (`a * b`). *(also in `/server`)* |
| `not` | **function** · `<T>(value: T) => WithAggregate<BasicExpression<boolean>, T>` | Query expression operator: logical negation (`NOT`). *(also in `/server`)* |
| `or` | **function** · `<T>(...args: T) => WithAggregate<BasicExpression<boolean>, T>` | Query expression operator: logical disjunction (`OR`). *(also in `/server`)* |
| `subtract` | **function** · `<T1, T2>(left: T1, right: T2) => WithAggregate<BinaryNumericReturnType, [T1, T2]>` | Arithmetic query expression operator (`a - b`). *(also in `/server`)* |
| `sum` | **function** · `<T>(arg: T) => Aggregate<number> (+2 overloads)` | Aggregate query operator summing numeric values (supports server-side `groupBy` pushdown). *(also in `/server`)* |
| `upper` | **function** · `<T>(arg: T) => WithAggregate<StringFunctionReturnType<T>, T>` | Uppercase string query expression operator. *(also in `/server`)* |

### Table & Collection Sources

| Symbol | Kind / Signature | Description |
|---|---|---|
| `assertNoDuplicateSourceIds` | **function** · `(entries: Iterable<readonly [string, AnyTableSource…, context?: string, options?: { readonly allowSharedUivmTables?: boolea…) =>…` | Validates that no two distinct sources share the same stable source ID. Multiple aliases pointing to the exact same source object (`===`) are allowed. |
| `decodeStreamKey` | **function** · `(encoded: string) => string \| number` | Decodes a serialized wire/stream key back to its native key value. |
| `encodeStreamKey` | **function** · `(key: string \| number) => string` | Reversible type-tagged key encoding for string-only boundaries (stream KeyPath, DOM slot maps). |
| `getSourceId` | **function** · `(source: AnyTableSource, alias?: string) => string` | Returns the unique canonical source ID string for a UIVM `Table`, `Collection`, or `CollectionOptions`. |
| `getSourceMeta` | **function** · `(source: AnyTableSource, alias?: string) => TableMeta<any, any>` | Produces static `TableMeta` for planning without ever starting sync, opening browser storage, or invoking a `CollectionOptions` factory. |
| `isComposableViewSource` | **function** · `(value: unknown) => value is ComposableViewSource` | Runtime type guard checking whether a value is a valid `ComposableViewSource`. |
| `isNativeCollection` | **function** · `(value: unknown) => value is AnyCollection` | Runtime type guard checking whether a value is a valid `NativeCollection`. |
| `isNativeCollectionOptions` | **function** · `(value: unknown) => value is AnyCollectionOptions` | Runtime type guard checking whether a value is a valid `NativeCollectionOptions`. |
| `isNativeSource` | **function** · `(value: unknown) => value is NativeSource` | Runtime type guard checking whether a value is a valid `NativeSource`. |
| `AnyCollection` | **type** · `Collection<any, any, any, any, any>` | TypeScript type alias for `AnyCollection` in Table & Collection Sources. |
| `AnyCollectionOptions` | **type** · `CollectionOptions<any, any, any, any>` | Configuration options interface for `AnyCollection`. |
| `AnyTableSource` | **type** · `Table<any, any, any> \| NativeSource \| ComposableViewSource` | TypeScript type alias for `AnyTableSource` in Table & Collection Sources. |
| `CollectionOfSource` | **type** · `<S> = S extends Collection<any, any, any, any, any> ? S : S extends CollectionOptions<infer T, infer TKey, infer TSchema, inf…` | Maps any UIVM `Table` or native TanStack DB `Collection` / `CollectionOptions` to its bound TanStack DB `Collection` type (preserving exact keys, schema input/out… |
| `ComposableViewSource` | **type** · `ViewDef<any, any> \| DerivedViewDef<any, any, any, any>` | TypeScript type alias for `ComposableViewSource` in Table & Collection Sources. |
| `KeyOfSource` | **type** · `<S> = S extends Collection<any, infer TKey, any, any, any> ? TKey : S extends CollectionOptions<any, infer TKey, any, any> ?…` | TypeScript type alias for `KeyOfSource` in Table & Collection Sources. |
| `NativeSource` | **type** · `AnyCollection \| AnyCollectionOptions` | TypeScript type alias for `NativeSource` in Table & Collection Sources. |
| `RowOfSource` | **type** · `<S> = S extends Collection<infer Row, any, any, any, any> ? Row : S extends CollectionOptions<infer Row, any, any, any> ? Row…` | TypeScript type alias for `RowOfSource` in Table & Collection Sources. |
| `SourceOwnership` | **type** · `"owned" \| "owned-dbclient" \| "injected-dbclient" \| "borrowed"` | TypeScript type alias for `SourceOwnership` in Table & Collection Sources. |

### Declarative Database Schema (`defineDb`)

| Symbol | Kind / Signature | Description |
|---|---|---|
| `expireAfter` | **function** · `<Row>(msOrFn: number \| ((row: Readonly<Row>) => number…) => ExpireAfterPolicy<Row>` | Auto-expire rows after `msOrFn` milliseconds (lowers to `ttlMs`). |
| `isDbDecl` | **function** · `(value: unknown) => value is AnyDbDecl` | Runtime type guard checking whether a value is a valid `DbDecl`. |
| `local` | **function** · `<S>(schema: S, options?: LocalDeclOptions<InferSchemaRow<S>, Infer…) => LocalTableDecl<InferSchemaRow<S>, InferSchemaIn… (+1 over…` | Declares a UIVM-owned local table inside `defineDb` / `createDb` (supports `policies: [retainLast(n), expireAfter(...)]`). |
| `materializeDbDecl` | **function** · `(propKey: string, decl: AnyDbDecl) => Table<any, any, any> \| LocalSingleton<any>` | Materializes an anonymous declaration using its object property key as the default logical name. |
| `persistent` | **function** · `<State>(initial: State, options: PersistentDeclOptions) => PersistentDecl<State>` | Declares a persisted reactive singleton with an explicit storage `key` and explicit `scope` (`"device"` or `"session"`). |
| `retainLast` | **function** · `(count: number) => RetainLastPolicy` | Retain at most the last `count` inserted rows (FIFO eviction; lowers to `maxRows`). |
| `server` | **function** · `<S>(schema: S, options?: ServerDeclOptions<InferSchemaRow<S>, Infe…) => ServerTableDecl<InferSchemaRow<S>, InferSchemaI… (+1 over…` | Declares a server-owned table inside `defineDb` / `createDb` (name inferred from property key unless `options.name` is set). |
| `singleton` | **function** · `<State>(initial: State, options?: SingletonDeclOptions) => SingletonDecl<State>` | Declares a browser-owned reactive singleton inside `defineDb` / `createDb` (name inferred from property key). |
| `AnyDbDecl` | **type** · `ServerTableDecl<any, any> \| LocalTableDecl<any, any> \| SingletonDecl<any> \| PersistentDecl<any>` | TypeScript type alias for `AnyDbDecl` in Declarative Database Schema (`defineDb`). |
| `ExpireAfterPolicy` | **interface** · `<Row> { ttlMs }` | TypeScript interface for `ExpireAfterPolicy` in Declarative Database Schema (`defineDb`). |
| `LocalDeclOptions` | **interface** · `<Row, InputRow> extends Omit<LocalTableOptions<Row, Inp… { name?, policies? }` | Configuration options interface for `LocalDecl`. |
| `LocalTableDecl` | **interface** · `<Row, InputRow> { name?, schema?, options? }` | TypeScript interface for `LocalTableDecl` in Declarative Database Schema (`defineDb`). |
| `LocalTablePolicy` | **type** · `<Row> = RetainLastPolicy \| ExpireAfterPolicy<Row>` | TypeScript type alias for `LocalTablePolicy` in Declarative Database Schema (`defineDb`). |
| `MaterializeDbDecl` | **type** · `<T> = T extends ServerTableDecl<infer Row, infer InputRow> ? Table<Row, "server", InputRow> : T extends LocalTableDecl<infer…` | TypeScript type alias for `MaterializeDbDecl` in Declarative Database Schema (`defineDb`). |
| `PersistentDecl` | **interface** · `<State> { name?, initial, options }` | TypeScript interface for `PersistentDecl` in Declarative Database Schema (`defineDb`). |
| `PersistentDeclOptions` | **interface** · `{ key, scope, broadcast?, name? }` | Configuration options interface for `PersistentDecl`. |
| `RetainLastPolicy` | **interface** · `{ count }` | TypeScript interface for `RetainLastPolicy` in Declarative Database Schema (`defineDb`). |
| `ServerDeclOptions` | **interface** · `<Row, InputRow> extends Omit<TableOptions<Row, InputRow… { name? }` | Configuration options interface for `ServerDecl`. |
| `ServerTableDecl` | **interface** · `<Row, InputRow> { name?, schema?, options? }` | TypeScript interface for `ServerTableDecl` in Declarative Database Schema (`defineDb`). |
| `SingletonDecl` | **interface** · `<State> { name?, initial, options? }` | TypeScript interface for `SingletonDecl` in Declarative Database Schema (`defineDb`). |
| `SingletonDeclOptions` | **interface** · `extends LocalSingletonOptions { name? }` | Configuration options interface for `SingletonDecl`. |

### Unified `view()` & `View` Namespace

| Symbol | Kind / Signature | Description |
|---|---|---|
| `view` | **function** · `<TFrom, TParams, TQuery>(name: string, config: RelationalViewConfig<TFrom, TQuery, TPara…) => ViewDef<TFrom & { readonly $params:…` | Unified `view(...)` entry point. *(also in `/server`)* |
| `View` | **const** · `{ make, define, derived, value }` | Effect-style view namespace (`View.make`, `View.define`, `View.derived`, `View.value`). *(also in `/server`)* |
| `BoundRefinementConfig` | **interface** · `<BaseRow, OutRow, TState> { from, state?, filter?, map? }` | Configuration descriptor for `BoundRefinement`. *(also in `/server`)* |
| `BoundRefinementCtx` | **type** · `<TState> = TState extends Record<string, BoundStateSource> ? { readonly [K in keyof TState]: BoundStateValue<TState[K]> } : Reado…` | Execution context passed to `BoundRefinement` callbacks. *(also in `/server`)* |
| `BoundStateSource` | **type** · `SingletonHandle<any> \| (() => any)` | TypeScript type alias for `BoundStateSource` in Unified `view()` & `View` Namespace. *(also in `/server`)* |
| `BoundStateValue` | **type** · `<S> = S extends SingletonHandle<infer State> ? Readonly<State> : S extends () => infer V ? V : never` | TypeScript type alias for `BoundStateValue` in Unified `view()` & `View` Namespace. *(also in `/server`)* |
| `LocalRefinementViewConfig` | **interface** · `<BaseRow, OutRow, TWith, TState> { from, with?, state?, filter?, map? }` | Configuration descriptor for `LocalRefinementView`. *(also in `/server`)* |
| `ParamRefs` | **type** · `<TParams> = TParams extends Record<string, ParamFieldDef<any>> ? { readonly [K in keyof TParams]: ParamValuesOf<TParams>[K] } : R…` | Typed parameter expression references passed as 3rd argument `p` to `view(..., { params, query })`. *(also in `/server`)* |
| `RelationalViewConfig` | **interface** · `<TFrom, TQuery, TParams> { from, params?, query, overscan?, wireProjection? }` | Configuration descriptor for `RelationalView`. *(also in `/server`)* |

### Relations, `db.q`, `db.projection`, `relCount` & `mask`

| Symbol | Kind / Signature | Description |
|---|---|---|
| `attachRelations` | **function** · `<TTables, TRels>(db: DbSchema<TTables>, builder?: (helpers: RelationHelpers<TTables>) => TR…) => RelationalDbSchema<TTables, TRel…` | Attaches a validated typed relation graph, lazy immutable `q` query namespace, `projection` / `fragment` builders (with `relCount`), and `createActions` to a `DbS… |
| `compileQuerySpec` | **function** · `<TSpec>(spec: TSpec) => CompiledQuerySpec<TSpec extends QuerySpecBase<a…` | Compiles a lazy `QuerySpec` into executable UIVM `ViewDef` + optional `DerivedViewDef` (for `relCount(...)` projections), normalized `Params`, and a confirmed SSR… |
| `createSchemaActions` | **function** · `<TTables>(db: Pick<DbSchema<TTables>, "tables">, client: IvmClient) => SchemaActions<TTables>` | Binds schema-defined actions (`db.actions(...)`) onto a live client instance (`client.a`). |
| `isNestedRelationProjection` | **function** · `(value: unknown) => value is NestedRelationProjection<any>` | Runtime type guard checking whether a value is a valid `NestedRelationProjection`. |
| `isProjection` | **function** · `(value: unknown) => value is ProjectionDef<any, any, any, any, any>` | Runtime type guard checking whether a value is a valid `Projection`. |
| `isQuerySpec` | **function** · `(value: unknown) => value is AnyQuerySpec` | Runtime type guard checking whether a value is a valid `QuerySpec`. |
| `isRelationDef` | **function** · `(value: unknown) => value is AnyRelationDef` | Runtime type guard checking whether a value is a valid `RelationDef`. |
| `isRelCountField` | **function** · `(value: unknown) => value is RelCountField` | Runtime type guard checking whether a value is a valid `RelCountField`. |
| `many` | **function** · `<TTarget, TLocal, TForeign>(target: TTarget, options: ManyRelationOptions<TLocal, TForeign>) => ManyRelationDef<TTarget, TLocal,…` | Declares a one-to-many relation in `db.relations(...)` for `db.q`, `include()`, and `relCount()`. |
| `mask` | **function** · `<TProj, TInput>(source: () => TInput, projection: TProj) => () => ProjectionRow<TProj> (+2 overloads)` | Narrows a static row object OR a reactive accessor `() => Row` to only the keys declared by `projection` (stripping internal join/order/hidden keys while preservi… |
| `mountCursorWindow` | **function** · `<TSpec>(client: IvmClient, spec: TSpec, options?: { readonly scope?: string }) => CursorWindow<TSpec extends QuerySpecBase<any, i…` | Mounts a paginated `QuerySpec` (`.paginate(...).window(...)`) as a bidirectional bounded `CursorWindow<Row>` backed by `client`. |
| `mountQuerySpec` | **function** · `<TSpec>(client: IvmClient, spec: TSpec) => MountedView<TSpec extends QuerySpecBase<any, in…` | Mounts a lazy `QuerySpec` directly against `client` (compiling on demand, binding isolated `$params` slots, composing any `relCount` auxiliary aggregate views via… |
| `one` | **function** · `<TTarget, TLocal, TForeign, TOptional>(target: TTarget, options: OneRelationOptions<TLocal, TForeign, TOpt…) => OneRelationDef<TT…` | Declares a belongs-to / one-to-one relation in `db.relations(...)` for `db.q` and projections. |
| `relCount` | **function** · `<TRel>(relation: TRel) => RelCountField<TRel>` | Declares a relationship count aggregate inside `db.projection(entity, { commentCount: relCount("comments") })`. |
| `PROJECTION_BRAND` | **const** · `unique symbol` | Internal unique symbol marker used for branding/identifying `projection brand`. |
| `QUERY_SPEC_BRAND` | **const** · `unique symbol` | Internal unique symbol marker used for branding/identifying `query spec brand`. |
| `REL_COUNT_BRAND` | **const** · `unique symbol` | Internal unique symbol marker used for branding/identifying `rel count brand`. |
| `RELATION_BRAND` | **const** · `unique symbol` | Internal unique symbol marker used for branding/identifying `relation brand`. |
| `AnyQuerySpec` | **type** · `QuerySpecBase<any, any, any, any, any>` | Declarative specification shape for `AnyQuery`. |
| `AnyRelationDef` | **type** · `OneRelationDef<any, any, any, any> \| ManyRelationDef<any, any, any>` | Compiled/declared definition descriptor for `AnyRelation`. |
| `CompiledQuerySpec` | **interface** · `<TRow> { spec, planKey, subscriptionKey, view, rootView, auxViews, … (+4) }` | Declarative specification shape for `CompiledQuery`. |
| `EntityCrudActions` | **interface** · `<Row, InputRow> { table, create(), patch(), patch(), update(), update(), … (+2) }` | TypeScript interface for `EntityCrudActions` in Relations, `db.q`, `db.projection`, `relCount` & `mask`. |
| `EntityQueryRoot` | **type** · `<TEntity, TTables, TRels> = { all(): QuerySpec<TEntity, RowOfSource<TTables[TEntity]>, "many", TTables, TRels>; byId(id: string):…` | TypeScript type alias for `EntityQueryRoot` in Relations, `db.q`, `db.projection`, `relCount` & `mask`. |
| `FieldTargetDescriptor` | **interface** · `<TEntity, TField> { entity, filter, field }` | TypeScript interface for `FieldTargetDescriptor` in Relations, `db.q`, `db.projection`, `relCount` & `mask`. |
| `GroupedQuerySpec` | **interface** · `<TEntity, TRow, TGroupCol, TTables, TRels> { count() }` | Declarative specification shape for `GroupedQuery`. |
| `ManyRelationDef` | **interface** · `<TTarget, TLocal, TForeign> { kind, target, local, foreign }` | Compiled/declared definition descriptor for `ManyRelation`. |
| `ManyRelationOptions` | **interface** · `<TLocal, TForeign> { local, foreign }` | Configuration options interface for `ManyRelation`. |
| `NestedRelationProjection` | **interface** · `<TProj> { as, orderBy?, limit? }` | TypeScript interface for `NestedRelationProjection` in Relations, `db.q`, `db.projection`, `relCount` & `mask`. |
| `OneRelationDef` | **interface** · `<TTarget, TLocal, TForeign, TOptional> { kind, target, local, foreign, optional, unique? }` | Compiled/declared definition descriptor for `OneRelation`. |
| `OneRelationOptions` | **interface** · `<TLocal, TForeign, TOptional> { local, foreign, optional?, unique? }` | Configuration options interface for `OneRelation`. |
| `ProjectionBaseRow` | **type** · `<P> = P extends ProjectionDef<any, infer Row, any, any> ? Row : P extends FragmentDef<infer Row, any> ? Row : never` | TypeScript type alias for `ProjectionBaseRow` in Relations, `db.q`, `db.projection`, `relCount` & `mask`. |
| `ProjectionDef` | **interface** · `<TEntity, Row, TShape, TRels, TTables> { entity, table, shape, keys, strict, extend(), … (+4) }` | Compiled/declared definition descriptor for `Projection`. |
| `ProjectionFieldValue` | **type** · `<Row, TEntityRels, K, V> = V extends RelCountField<any> ? number : V extends NestedRelationProjection<infer ChildProj> ? K extend…` | TypeScript type alias for `ProjectionFieldValue` in Relations, `db.q`, `db.projection`, `relCount` & `mask`. |
| `ProjectionOptions` | **interface** · `{ strict? }` | Configuration options interface for `Projection`. |
| `ProjectionRow` | **type** · `<P> = P extends ProjectionDef<infer TEntity, infer Row, infer TShape, infer TRels> ? { readonly [K in keyof TShape]: Projecti…` | TypeScript type alias for `ProjectionRow` in Relations, `db.q`, `db.projection`, `relCount` & `mask`. |
| `QueryAvailability` | **type** · `"optional" \| "required"` | TypeScript type alias for `QueryAvailability` in Relations, `db.q`, `db.projection`, `relCount` & `mask`. |
| `QueryCardinality` | **type** · `"many" \| "one"` | TypeScript type alias for `QueryCardinality` in Relations, `db.q`, `db.projection`, `relCount` & `mask`. |
| `QueryFreshness` | **type** · `"live" \| "static"` | TypeScript type alias for `QueryFreshness` in Relations, `db.q`, `db.projection`, `relCount` & `mask`. |
| `QueryScheduling` | **type** · `"eager" \| "defer" \| "preloadOnly" \| "lazy"` | TypeScript type alias for `QueryScheduling` in Relations, `db.q`, `db.projection`, `relCount` & `mask`. |
| `QuerySpec` | **type** · `<TEntity, TRow, TCardinality, TTables, TRels> = QuerySpecBase<TEntity, TRow, TCardinality, TTables, TRels> & TraversalMethods<TEn…` | Declarative specification shape for `Query`. |
| `QuerySpecAst` | **interface** · `{ entity, sourceId, cardinality, where, traversal?, projection?, … (+6) }` | TypeScript interface for `QuerySpecAst` in Relations, `db.q`, `db.projection`, `relCount` & `mask`. |
| `QuerySpecBase` | **interface** · `<TEntity, TRow, TCardinality, TTables, TRels> { entity, table, cardinality, meta, ast, planKey, … (+23) }` | TypeScript interface for `QuerySpecBase` in Relations, `db.q`, `db.projection`, `relCount` & `mask`. |
| `QuerySpecMeta` | **interface** · `{ availability, scheduling, freshness, retainMs?, pagination?, window? }` | TypeScript interface for `QuerySpecMeta` in Relations, `db.q`, `db.projection`, `relCount` & `mask`. |
| `RelationalDbExtension` | **interface** · `<TTables, TRels> { relationsMeta, schemaRevision, q, projection(), fragment(), createActions(), … (+1) }` | TypeScript interface for `RelationalDbExtension` in Relations, `db.q`, `db.projection`, `relCount` & `mask`. |
| `RelationalDbSchema` | **type** · `<TTables, TRels> = Omit<DbSchema<TTables>, "createClient"> & RelationalDbExtension<TTables, TRels> & Omit<TTables, keyof DbSchema…` | Effect `Schema` codec for `RelationalDb`. |
| `RelationDef` | **type** · `<TKind, TTarget, TLocal, TForeign, TOptional> = TKind extends "one" ? OneRelationDef<TTarget, TLocal, TForeign, TOptional> : Many…` | Compiled/declared definition descriptor for `Relation`. |
| `RelationHelpers` | **interface** · `<TTables> { one(), many() }` | TypeScript interface for `RelationHelpers` in Relations, `db.q`, `db.projection`, `relCount` & `mask`. |
| `RelationsMap` | **type** · `Readonly<Record<string, Readonly<Record<string, AnyRelationDef>>>>` | TypeScript type alias for `RelationsMap` in Relations, `db.q`, `db.projection`, `relCount` & `mask`. |
| `RelCountField` | **interface** · `<TRel> { relation }` | TypeScript interface for `RelCountField` in Relations, `db.q`, `db.projection`, `relCount` & `mask`. |
| `SchemaActionEntry` | **type** · `<T> = T extends NativeSource ? never : T extends ViewDef<any, any> \| DerivedViewDef<any, any, any, any> ? never : T extends L…` | TypeScript type alias for `SchemaActionEntry` in Relations, `db.q`, `db.projection`, `relCount` & `mask`. |
| `SchemaActions` | **type** · `<TTables> = { readonly [K in keyof TTables as SchemaActionEntry<TTables[K]> extends never ? never : K]: SchemaActionEntry<TTables…` | TypeScript type alias for `SchemaActions` in Relations, `db.q`, `db.projection`, `relCount` & `mask`. |
| `SchemaQueryNamespace` | **type** · `<TTables, TRels> = { readonly [K in keyof TTables & string]: EntityQueryRoot<K, TTables, TRels> }` | TypeScript type alias for `SchemaQueryNamespace` in Relations, `db.q`, `db.projection`, `relCount` & `mask`. |
| `SingletonActions` | **interface** · `<State> { table, set(), replace(), update() }` | TypeScript interface for `SingletonActions` in Relations, `db.q`, `db.projection`, `relCount` & `mask`. |
| `TraversalStep` | **interface** · `{ fromEntity, fromWhere, relation, kind, local, foreign }` | TypeScript interface for `TraversalStep` in Relations, `db.q`, `db.projection`, `relCount` & `mask`. |
| `ValidProjectionShape` | **type** · `<TTables, TEntity, TRels, TShape> = { readonly [K in keyof TShape]: TShape[K] extends RelCountField<infer R> ? R extends RelNames…` | TypeScript type alias for `ValidProjectionShape` in Relations, `db.q`, `db.projection`, `relCount` & `mask`. |
| `ValidRelationsMap` | **type** · `<TTables, TRels> = { readonly [Source in keyof TRels]: Source extends keyof TTables ? { readonly [RelName in keyof TRels[Source]]…` | Type-level validation ensuring source/target tables and local/foreign columns exist. |

### Bidirectional Cursor Pagination (`createCursorWindow`)

| Symbol | Kind / Signature | Description |
|---|---|---|
| `assertCursorBinding` | **function** · `(token: CursorToken, expectedBinding: string) => void` | Validates that a cursor token matches the active view's ordering and filter binding. |
| `compareCursorTuples` | **function** · `(a: readonly unknown[], b: readonly unknown[], clauses: readonly CursorOrderClause[]) => number` | Lexicographically compares two cursor sort-key tuples respecting per-column directions. |
| `compareRowsByCursor` | **function** · `<Row>(a: Readonly<Row>, b: Readonly<Row>, clauses: readonly CursorOrderClause[]) => number` | Compares two rows according to resolved cursor `orderBy` clauses. |
| `compareScalarValues` | **function** · `(a: unknown, b: unknown, direction?: SortDirection, nulls?: NullsOrder) => number` | Deterministic scalar comparison with explicit null placement (`nulls: "first" \\| "last"`). |
| `computeCursorBindingKey` | **function** · `(descriptor: CursorBindingDescriptor) => string` | Computes a deterministic binding fingerprint for a cursor query's sort and filter definition. |
| `createCursorWindow` | **function** · `<Row>(options: CursorWindowOptions<Row>) => CursorWindow<Row>` | Creates a bidirectional bounded cursor pagination window over a live `MountedView` or query. |
| `createCursorWindowFromStream` | **function** · `<Row>(stream: LiveStream<Row> & { values?: () => readon…, options: Omit<CursorWindowOptions<Row>, "fetchPage…) => CursorWindow<Ro…` | Wraps any reactive `LiveStream<Row>` (e.g. a `MountedView.rows`) as a bidirectional bounded `CursorWindow<Row>` with automatic live delta reconciliation. |
| `decodeCursorToken` | **function** · `(encoded: string, expectedBinding: string) => CursorToken` | Decodes an opaque base64url cursor token back into its structured tuple and binding key. |
| `encodeCursorToken` | **function** · `(token: CursorToken) => string` | Encodes a structured cursor tuple and binding key into an opaque base64url string. |
| `extractCursorValues` | **function** · `(row: Readonly<Record<string, unknown>>, clauses: readonly CursorOrderClause[]) => readonly unknown[]` | Extracts ordered cursor sort-key tuple values from a row. |
| `makeCursorToken` | **function** · `(binding: string, values: readonly unknown[]) => CursorToken` | Builds an opaque cursor token directly from a row and resolved order clauses. |
| `resolveCursorOrderClauses` | **function** · `<Row>(paginate: PaginateConfig<Row>, orderBy?: ReadonlyArray<readonly [string, SortDirec…) => readonly CursorOrderClause[]` | Normalizes cursor `orderBy` specs into deterministic clauses with tie-breaker primary key. |
| `sliceRowsByCursor` | **function** · `<Row>(allRows: readonly Row[], clauses: readonly CursorOrderClause[], request: { readonly direction: "initial" \| "next"…) => { re…` | Slices an ordered row array by cursor bounds (`before`/`after`/`first`/`last`). |
| `validatePaginateConfig` | **function** · `<Row>(config: PaginateConfig<Row>) => PaginateConfig<Row>` | Configuration descriptor for `validatePaginate`. |
| `CursorBindingDescriptor` | **interface** · `{ sourceId, filter?, orderBy, scope? }` | TypeScript interface for `CursorBindingDescriptor` in Bidirectional Cursor Pagination (`createCursorWindow`). |
| `CursorDirection` | **type** · `"forward" \| "backward" \| "both"` | TypeScript type alias for `CursorDirection` in Bidirectional Cursor Pagination (`createCursorWindow`). |
| `CursorLiveChange` | **type** · `<Row> = { type: "upsert", … } \| { type: "delete", … }` | TypeScript type alias for `CursorLiveChange` in Bidirectional Cursor Pagination (`createCursorWindow`). |
| `CursorOrderClause` | **interface** · `{ column, direction, nulls }` | TypeScript interface for `CursorOrderClause` in Bidirectional Cursor Pagination (`createCursorWindow`). |
| `CursorPageRequest` | **interface** · `{ direction, cursor?, limit, signal, generation }` | TypeScript interface for `CursorPageRequest` in Bidirectional Cursor Pagination (`createCursorWindow`). |
| `CursorPageResult` | **interface** · `<Row> { rows, hasMore, watermark?, dispose? }` | Structured result type returned by `CursorPage`. |
| `CursorToken` | **interface** · `{ binding, values }` | TypeScript interface for `CursorToken` in Bidirectional Cursor Pagination (`createCursorWindow`). |
| `CursorWindow` | **interface** · `<Row> { rows, values(), value(), count, hasNext, hasPrevious, … (+15) }` | TypeScript interface for `CursorWindow` in Bidirectional Cursor Pagination (`createCursorWindow`). |
| `CursorWindowMode` | **type** · `"live-head" \| "anchor"` | TypeScript type alias for `CursorWindowMode` in Bidirectional Cursor Pagination (`createCursorWindow`). |
| `CursorWindowOptions` | **interface** · `<Row> { paginate, orderBy?, getKey?, binding?, fetchPage, subscribeChanges?, … (+1) }` | Configuration options interface for `CursorWindow`. |
| `NullsOrder` | **type** · `"first" \| "last"` | TypeScript type alias for `NullsOrder` in Bidirectional Cursor Pagination (`createCursorWindow`). |
| `PaginateConfig` | **interface** · `<Row> { size, cursor, direction?, retainPages?, nulls?, mode? }` | Configuration descriptor for `Paginate`. |
| `SortDirection` | **type** · `"asc" \| "desc"` | TypeScript type alias for `SortDirection` in Bidirectional Cursor Pagination (`createCursorWindow`). |
| `WindowConfig` | **interface** · `{ retainPages?, mode? }` | Configuration descriptor for `Window`. |

### Actions, Commands & Submission Tracking

| Symbol | Kind / Signature | Description |
|---|---|---|
| `bindCommand` | **function** · `<Input, Output, BoundKeys>(client: IvmClient, def: CommandDef<Input, Output, BoundKeys>, tracker?: SubmissionTracker) => BoundCom…` | Binds a single `CommandDef` (or `ActionDef`) to a live `IvmClient` and `SubmissionTracker`. |
| `bindCommands` | **function** · `<T>(client: IvmClient, commands: T, tracker?: SubmissionTracker) => BoundCommandTree<T>` | Recursively binds a `CommandTree` (created via `defineCommands`) to a live `IvmClient` and `SubmissionTracker`. |
| `command` | **function** · `<Input, Output, TTables>(config: CustomCommandConfig<Input, Output, TTable…, tables?: TTables) => CommandDef<Input, Output, never>` | Defines a reusable custom command (composable with `.with(...)`, optional Standard/Effect Schema input validation, and automatic or explicit `affects`). |
| `commandFromAction` | **function** · `<Input, Output>(actionDef: ActionDef<Input, Output>, options?: { readonly affects?: (ctx: { readonly inp…) => CommandDef<Input, O…` | Wraps an existing UIVM server `ActionDef` as a composable `CommandDef`. |
| `createRowStatusSelectors` | **function** · `<Row>(tracker: SubmissionTracker, tableOrName: Table<Row, any, any> \| string, keyOrAccessor: string \| (() => string \| undefined))…` | Creates reactive per-row pending/error/submission selectors backed by a `SubmissionTracker`. |
| `createSubmissionTracker` | **function** · `(client: IvmClient, options?: SubmissionTrackerOptions) => SubmissionTracker` | Creates a fine-grained optimistic write and action submission tracker (`pending`, `submissions`). |
| `defineAction` | **function** · `<Input, Output>(config: DefineActionConfig<Input, Output>) => ActionDef<Input, Output>` | Declares a typed, browser-safe server action descriptor (name, optional Standard Schema / Effect Schema input & output validators, and idempotency flag). *(also in `/server`)* |
| `defineCommands` | **function** · `<TTables, TCustom>(db: Pick<DbSchema<TTables>, "tables">, builder?: (ctx: DefineCommandsBuilderContext<TTable…) => MergeCommandTr…` | Generates immutable CRUD commands for every writable table in `db`, optionally extended with composed/custom named commands — without mutating `db` or any global… |
| `getClientSubmissionTracker` | **function** · `(client: IvmClient) => SubmissionTracker \| undefined` | Retrieves the `SubmissionTracker` attached to an `IvmClient`. |
| `isActionDef` | **function** · `(value: unknown) => value is ActionDef<any, any>` | Runtime type guard checking whether a value is a valid `ActionDef`. *(also in `/server`)* |
| `isBoundCommand` | **function** · `(value: unknown) => value is AnyBoundCommand` | Runtime type guard checking whether a value is a valid `BoundCommand`. |
| `isCommandDef` | **function** · `(value: unknown) => value is AnyCommandDef` | Runtime type guard checking whether a value is a valid `CommandDef`. |
| `withCommands` | **function** · `<TDb, TCustom>(db: TDb, builder?: (ctx: DefineCommandsBuilderContext<Tables…) => TDb & { readonly commands: MergeCommandTrees<Db…` | Returns a new extended schema with typed `.commands` / `.actions` attached, preserving the original `db` completely untouched (no global mutation). |
| `Action` | **const** · `{ make, implement, is }` | Effect-style server action namespace (`Action.make`, `Action.implement`, `Action.is`). *(also in `/server`)* |
| `affectsTarget` | **const** · `AffectsTargetHelper` | Helper constructing typed `AffectedTarget` descriptors for `defineCommands` optimistic/pending attribution. |
| `COMMAND_DEF_BRAND` | **const** · `unique symbol` | Internal unique symbol marker used for branding/identifying `command def brand`. |
| `ActionDef` | **interface** · `<Input, Output> { name, input?, output?, idempotent }` | Compiled/declared definition descriptor for `Action`. *(also in `/server`)* |
| `ActionSchemaInput` | **type** · `<Out, In> = StandardSchemaV1<In, Out> \| Schema.Codec<Out, In, never, never>` | TypeScript type alias for `ActionSchemaInput` in Actions, Commands & Submission Tracking. *(also in `/server`)* |
| `AffectedTarget` | **type** · `{ kind: "field", … } \| { kind: "row", … } \| { kind: "table", … }` | TypeScript type alias for `AffectedTarget` in Actions, Commands & Submission Tracking. |
| `AffectsQueryHelper` | **type** · `<TTables> = { readonly [K in keyof TTables]: AffectsTableQueryHelper } & Record<string, AffectsTableQueryHelper>` | TypeScript type alias for `AffectsQueryHelper` in Actions, Commands & Submission Tracking. |
| `AffectsTableQueryHelper` | **interface** · `{ byId(), all() }` | TypeScript interface for `AffectsTableQueryHelper` in Actions, Commands & Submission Tracking. |
| `AffectsTargetHelper` | **interface** · `{ field(), row(), table() }` | TypeScript interface for `AffectsTargetHelper` in Actions, Commands & Submission Tracking. |
| `AnyBoundCommand` | **interface** · `{ def, name, bound, (...args: any[]) => SubmissionReceipt<any>, with() }` | TypeScript interface for `AnyBoundCommand` in Actions, Commands & Submission Tracking. |
| `AnyCommandDef` | **interface** · `{ name, bound, boundKeys, inputSchema?, (...args: any[]) => CommandInvocation<any>, with() }` | Compiled/declared definition descriptor for `AnyCommand`. |
| `BoundCommand` | **interface** · `<Input, Output, BoundKeys> { def, name, bound, (...args: CommandCallArgs<Input, BoundKeys>) => SubmissionReceipt<Output>, with() }` | TypeScript interface for `BoundCommand` in Actions, Commands & Submission Tracking. |
| `BoundCommandTree` | **type** · `<T> = { readonly [K in keyof T]: T[K] extends CommandDef<infer In, infer Out, infer BK> ? BoundCommand<In, Out, BK> : T[K] ex…` | TypeScript type alias for `BoundCommandTree` in Actions, Commands & Submission Tracking. |
| `CommandCallArgs` | **type** · `<Input, BoundKeys> = HasRequiredKeys<CommandRemainingInput<Input, BoundKeys>> extends true ? [input: CommandRemainingInput<Input,…` | TypeScript type alias for `CommandCallArgs` in Actions, Commands & Submission Tracking. |
| `CommandDef` | **interface** · `<Input, Output, BoundKeys> { name, bound, boundKeys, inputSchema?, (...args: CommandCallArgs<Input, BoundKeys>) => CommandInvocat…` | Compiled/declared definition descriptor for `Command`. |
| `CommandExecutionContext` | **interface** · `{ client, tx, tracker }` | Execution context passed to `CommandExecution` callbacks. |
| `CommandInvocation` | **interface** · `<Output> { command, input }` | TypeScript interface for `CommandInvocation` in Actions, Commands & Submission Tracking. |
| `CommandRemainingInput` | **type** · `<Input, BoundKeys> = Omit<Input, BoundKeys>` | TypeScript type alias for `CommandRemainingInput` in Actions, Commands & Submission Tracking. |
| `CommandRunResult` | **type** · `<Output> = CommandInvocation<Output> \| TxResult \| ActionResult<Output> \| Promise<Output> \| Output` | Structured result type returned by `CommandRun`. |
| `CommandTree` | **type** · `{ [key]: AnyCommandDef \| ActionD… }` | TypeScript type alias for `CommandTree` in Actions, Commands & Submission Tracking. |
| `CommandWithArg` | **type** · `<Input, BoundKeys> = Partial<CommandRemainingInput<Input, BoundKeys>> & ForbiddenKeys<BoundKeys>` | TypeScript type alias for `CommandWithArg` in Actions, Commands & Submission Tracking. |
| `CustomCommandConfig` | **interface** · `<Input, Output, TTables> { name?, input?, affects?, run }` | Configuration descriptor for `CustomCommand`. |
| `DbCrudCommands` | **type** · `<TTables> = { readonly [K in keyof TTables as TTables[K] extends Table<any, any, any> ? K : never]: TTables[K] extends Table<infe…` | TypeScript type alias for `DbCrudCommands` in Actions, Commands & Submission Tracking. |
| `DefineActionConfig` | **interface** · `<Input, Output> { name, input?, output?, idempotent? }` | Configuration descriptor for `DefineAction`. *(also in `/server`)* |
| `DefineCommandsBuilderContext` | **interface** · `<TTables> { a, command, action, q }` | Execution context passed to `DefineCommandsBuilder` callbacks. |
| `PendingSelectors` | **interface** · `{ any(), table(), row(), field(), action(), view() }` | TypeScript interface for `PendingSelectors` in Actions, Commands & Submission Tracking. |
| `RowStatusSelectors` | **interface** · `<Row> { pending(), error(), conflict() }` | TypeScript interface for `RowStatusSelectors` in Actions, Commands & Submission Tracking. |
| `SubmissionPhase` | **type** · `"applied" \| "queued" \| "sent" \| "persisted" \| "reconciled" \| "rejected" \| "conflicted"` | TypeScript type alias for `SubmissionPhase` in Actions, Commands & Submission Tracking. |
| `SubmissionReceipt` | **interface** · `<Output> { id, action, params?, targets, clientSeqs, sessionGeneration, … (+11) }` | TypeScript interface for `SubmissionReceipt` in Actions, Commands & Submission Tracking. |
| `SubmissionSelectors` | **interface** · `{ latest(), forField(), forRow(), all() }` | TypeScript interface for `SubmissionSelectors` in Actions, Commands & Submission Tracking. |
| `SubmissionTracker` | **interface** · `{ pending, submissions, sessionGeneration, track(), dispose() }` | TypeScript interface for `SubmissionTracker` in Actions, Commands & Submission Tracking. |
| `SubmissionTrackerOptions` | **interface** · `{ maxHistory? }` | Configuration options interface for `SubmissionTracker`. |
| `TableCrudCommands` | **type** · `<Row, InputRow> = { create, patch, update, delete }` | TypeScript type alias for `TableCrudCommands` in Actions, Commands & Submission Tracking. |
| `TrackSubmissionSpec` | **interface** · `{ action, params?, targets? }` | Declarative specification shape for `TrackSubmission`. |

### Composable Field Fragments (`fragment` / `Fragment`)

| Symbol | Kind / Signature | Description |
|---|---|---|
| `fragment` | **function** · `<Row, Spec>(tableDef: Table<Row, any, any>, spec: Spec) => FragmentDef<Row, Spec>` | Defines a co-located, composable, strictly typed data requirement over a `Table`. *(also in `/server`)* |
| `includeFragment` | **function** · `<ChildFrag, ParentRow>(childFragment: ChildFrag, options: IncludeFragmentOptions<ParentRow, Fragmen…) => IncludeFragmentDef<Child…` | Declares a correlated nested child fragment inside a parent `fragment(...)`. Compiles down to TanStack DB's native `include(q.from(...).where(...).select(...))`. *(also in `/server`)* |
| `isFragment` | **function** · `(value: unknown) => value is FragmentDef<any, any>` | Runtime type guard checking whether a value is a valid `Fragment`. *(also in `/server`)* |
| `isIncludeFragment` | **function** · `(value: unknown) => value is IncludeFragmentDef<any, any>` | Runtime type guard checking whether a value is a valid `IncludeFragment`. *(also in `/server`)* |
| `Fragment` | **const** · `{ make, include, is }` | Effect-style field fragment namespace (`Fragment.make`, `Fragment.include`, `Fragment.is`). *(also in `/server`)* |
| `FRAGMENT_BRAND` | **const** · `unique symbol` | Internal unique symbol marker used for branding/identifying `fragment brand`. *(also in `/server`)* |
| `INCLUDE_FRAGMENT_BRAND` | **const** · `unique symbol` | Internal unique symbol marker used for branding/identifying `include fragment brand`. *(also in `/server`)* |
| `FragmentBaseRow` | **type** · `<F> = F extends FragmentDef<infer Row, any> ? Row : never` | TypeScript type alias for `FragmentBaseRow` in Composable Field Fragments (`fragment` / `Fragment`). *(also in `/server`)* |
| `FragmentDef` | **interface** · `<Row, Spec> { table, spec, tables, select(), extend(), merge(), … (+1) }` | Compiled/declared definition descriptor for `Fragment`. *(also in `/server`)* |
| `FragmentRawRow` | **type** · `<F> = F extends FragmentDef<infer Row, infer Spec> ? { readonly [K in keyof Spec]: Spec[K] extends IncludeFragmentDef<infer C…` | Raw projected row shape (before `NormalizeViewRow` turns child `Collection`s into `LiveStream`s). *(also in `/server`)* |
| `FragmentRow` | **type** · `<F> = F extends FragmentDef<infer Row, infer Spec> ? { readonly [K in keyof Spec]: Spec[K] extends IncludeFragmentDef<infer C…` | Client-visible deeply-readonly row type exposed to templates consuming fragment `F`. *(also in `/server`)* |
| `FragmentSelectOutput` | **type** · `<Row, Spec, TRef> = { readonly [K in keyof Spec]: Spec[K] extends IncludeFragmentDef<infer ChildFrag, any> ? FragmentIncludeWrapp…` | Return type of `frag.select(q, rowRef, tables)` compatible with TanStack DB `ResultTypeFromSelect`. *(also in `/server`)* |
| `FragmentSpecOf` | **type** · `<F> = F extends FragmentDef<any, infer Spec> ? Spec : never` | TypeScript type alias for `FragmentSpecOf` in Composable Field Fragments (`fragment` / `Fragment`). *(also in `/server`)* |
| `IncludeFragmentDef` | **interface** · `<ChildFrag, ParentRow> { fragment, options }` | Compiled/declared definition descriptor for `IncludeFragment`. *(also in `/server`)* |
| `IncludeFragmentOptions` | **type** · `<ParentRow, ChildRow> = { on, where?, orderBy?, direction?, limit?, tableKey? }` | Configuration options interface for `IncludeFragment`. *(also in `/server`)* |
| `ValidFragmentSpec` | **type** · `<Row, Spec> = { readonly [K in keyof Spec]: K extends keyof Row ? true \| IncludeFragmentDef<any, Row> : IncludeFragmentDef<any, R…` | Validates that `true` selections only reference real columns on `Row`, while new keys hold `includeFragment(...)`. *(also in `/server`)* |

### Cut-Line Planner & Plan IR

| Symbol | Kind / Signature | Description |
|---|---|---|
| `analyzeCutPlan` | **function** · `(ir: any, stubIdToMeta: Map<string, TableMeta<any, any>>, overscan: number, wireProjection?: WireProjection) => CutPlan` | Analyzes a TanStack DB query IR into a `CutPlan` separating server-side and client-side stages. *(also in `/server`)* |
| `planView` | **function** · `(view: ViewDef<any, any>, _params?: Params) => CutPlan` | Compiles a `ViewDef` into its `CutPlan` (cached per view definition). *(also in `/server`)* |
| `serializeView` | **function** · `(view: ViewDef<any, any>) => unknown` | JSON-safe descriptor of a view (no functions or Collection instances). *(also in `/server`)* |
| `CutPlan` | **interface** · `{ root, rootAlias, rootKeyColumn, placement, overscan, wireProjection?, … (+5) }` | TypeScript interface for `CutPlan` in Cut-Line Planner & Plan IR. *(also in `/server`)* |
| `IncludeSpec` | **interface** · `{ field, table, kind, parentAlias, parentColumn, childAlias, … (+4) }` | Declarative specification shape for `Include`. *(also in `/server`)* |
| `JoinType` | **type** · `"inner" \| "left"` | TypeScript type alias for `JoinType` in Cut-Line Planner & Plan IR. *(also in `/server`)* |
| `OrderBySpec` | **interface** · `{ expression, compareOptions }` | Declarative specification shape for `OrderBy`. *(also in `/server`)* |
| `Params` | **type** · `Readonly<Record<string, readonly unknown[]>>` | TypeScript type alias for `Params` in Cut-Line Planner & Plan IR. *(also in `/server`)* |
| `ParamSpec` | **interface** · `{ key, table, column, serverAlias, serverColumn }` | Declarative specification shape for `Param`. *(also in `/server`)* |
| `SideJoinSpec` | **interface** · `{ alias, table, kind, joinType, on }` | Declarative specification shape for `SideJoin`. *(also in `/server`)* |
| `WireProjection` | **type** · `"full" \| "minimal"` | TypeScript type alias for `WireProjection` in Cut-Line Planner & Plan IR. *(also in `/server`)* |

### Collection Utilities & Sanitization

| Symbol | Kind / Signature | Description |
|---|---|---|
| `cleanRow` | **function** · `<T>(row: T) => T` | Fast shallow copy that omits TanStack DB's `$`-prefixed virtual props and dangerous prototype-pollution keys. *(also in `/server`)* |
| `createLocalCollection` | **function** · `<Row>(metaInput: TableMetaInput<Row>, initialData?: readonly Row[], id?: string) => Collection<Row, string>` | A client-owned local-only collection with eager BasicIndex indexing. *(also in `/server`)* |
| `createManualCollection` | **function** · `<Row>(metaInput: TableMetaInput<Row>, options: ManualCollectionOptions<Row>) => ManualCollection<Row>` | Creates an in-memory manually driven TanStack DB `Collection` for mirrors and tests. *(also in `/server`)* |
| `safeCleanupCollection` | **function** · `(collection: { cleanup(options?: { dependents?: boolea…) => void` | Safely disposes a TanStack DB `Collection` ignoring already-disposed states. *(also in `/server`)* |
| `CollectionChange` | **type** · `<Row> = { type, key, value } \| { type: "delete", … }` | TypeScript type alias for `CollectionChange` in Collection Utilities & Sanitization. *(also in `/server`)* |
| `ManualCollection` | **interface** · `<Row> { meta, collection, apply(), cleanup() }` | TypeScript interface for `ManualCollection` in Collection Utilities & Sanitization. *(also in `/server`)* |
| `ManualCollectionOptions` | **interface** · `<Row> { id, initialRows?, initialData?, withSchema?, onInsert?, onUpdate?, … (+1) }` | Configuration options interface for `ManualCollection`. *(also in `/server`)* |
| `ManualMutationHandler` | **type** · `(params: { transaction: { mutations: Array<any> } }) => Promise<void> \| void` | TypeScript type alias for `ManualMutationHandler` in Collection Utilities & Sanitization. *(also in `/server`)* |

### Transports & Wire Codecs

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createInMemoryTransport` | **function** · `() => InMemoryTransport` | Creates a paired `{ client, server, idle() }` in-memory async transport for tests and local demos. *(also in `/server`)* |
| `createSseTransport` | **function** · `(options: SseClientTransportOptions) => SseClientTransport` | Browser-side SSE + control POST transport matching `createSseTransportHandler`. Tracks `lastWatermark` automatically and appends `?lastWatermark=<n>` on reconnect. *(also in `/server`)* |
| `createTransportFromSocket` | **function** · `(socket: SocketLike, codec?: SocketCodec) => Transport` | WebSocket/SSE adapter seam: swap codec at the edge if needed. *(also in `/server`)* |
| `defaultSocketCodec` | **const** · `SocketCodec` | Default Effect `Schema` JSON codec used by WebSocket and SSE transports. *(also in `/server`)* |
| `BatchMutationOp` | **interface** · `{ table, op, key, row?, baseVersion?, baseClientSeq? }` | TypeScript interface for `BatchMutationOp` in Transports & Wire Codecs. *(also in `/server`)* |
| `ClientMessage` | **type** · `{ type: "subscribe", … } \| { type: "updateParams", … } \| { type: "setLimit", … } \| { type: "setPriority", … } \| { type: "unsubscr…` | Client -> server wire messages. *(also in `/server`)* |
| `EventSourceCtorLike` | **type** · `new (url: string, init?: { readonly withCredentials?: boolean }) => EventSourceLike` | Structural duck-typed interface matching `EventSourceCtor` without a hard runtime dependency. *(also in `/server`)* |
| `EventSourceLike` | **interface** · `{ addEventListener(), removeEventListener(), close(), readyState? }` | Structural duck-typed interface matching `EventSource` without a hard runtime dependency. *(also in `/server`)* |
| `InMemoryTransport` | **interface** · `{ client, server, idle() }` | TypeScript interface for `InMemoryTransport` in Transports & Wire Codecs. *(also in `/server`)* |
| `ServerMessage` | **type** · `{ type, frame }` | Server -> client wire messages. Cut frames and @ack frames share DeltaFrame. *(also in `/server`)* |
| `SocketCodec` | **interface** · `{ encode(), decode() }` | TypeScript interface for `SocketCodec` in Transports & Wire Codecs. *(also in `/server`)* |
| `SocketLike` | **interface** · `{ send(), addEventListener(), removeEventListener(), readyState? }` | Structural duck-typed interface matching `Socket` without a hard runtime dependency. *(also in `/server`)* |
| `SseClientTransport` | **interface** · `extends Transport { status, lastWatermark, onStatusChange(), reconnect(), close() }` | TypeScript interface for `SseClientTransport` in Transports & Wire Codecs. *(also in `/server`)* |
| `SseClientTransportOptions` | **interface** · `{ url, controlUrl?, fetch?, eventSourceCtor?, withCredentials?, headers?, … (+8) }` | Configuration options interface for `SseClientTransport`. *(also in `/server`)* |
| `Transport` | **interface** · `{ send(), onMessage(), status?, lastWatermark? }` | TypeScript interface for `Transport` in Transports & Wire Codecs. *(also in `/server`)* |
| `TransportStatus` | **type** · `"idle" \| "connecting" \| "open" \| "reconnecting" \| "closed" \| "error"` | TypeScript type alias for `TransportStatus` in Transports & Wire Codecs. *(also in `/server`)* |

### Priority-Aware Background Preload Scheduler

| Symbol | Kind / Signature | Description |
|---|---|---|
| `estimateFrameBytes` | **function** · `(frame: DeltaFrame) => number` | Estimates the serialized wire byte size of a `DeltaFrame` for scheduler bandwidth budgeting. |
| `isForegroundPriority` | **function** · `(priority: Priority) => boolean` | Runtime type guard checking whether a value is a valid `ForegroundPriority`. |
| `isScheduledPreloadOptions` | **function** · `(options: PreloadOptions \| undefined) => boolean` | Runtime type guard checking whether a value is a valid `ScheduledPreloadOptions`. |
| `maxPriority` | **function** · `(a: Priority, b: Priority) => Priority` | Returns the higher-urgency `Priority` of two priorities (`critical` > `user-visible` > `background` > `idle`). |
| `priorityRank` | **function** · `(priority: Priority) => number` | Returns the numeric urgency rank for a `Priority` level. |
| `PreloadScheduler` | **class** · `class · new (host: SchedulerHost, config?: ClientSchedulerConfig) { generation, parkedCount, isUnadoptedWarmCut(), recordServerCa…` | Exported class in Priority-Aware Background Preload Scheduler. |
| `WarmError` | **class** · `class extends Error · new (code: WarmError["code"], message: string) { code }` | Typed error class/shape for priority-aware background preload scheduler. |
| `defaultSchedulerClock` | **const** · `SchedulerClock` | Default monotonic wall-clock/timer implementation used by `PreloadScheduler`. |
| `SCHEDULED_WINDOWS_CAPABILITY` | **const** · `"scheduledWindowsV1"` | Negotiated capability token (`"scheduledWindowsV1"`) enabling chunked background window expansion. *(also in `/server`)* |
| `AdoptionOutcome` | **type** · `{ kind: "none", … } \| { kind: "promoted-queued", … } \| { kind: "adopted-runtime", … }` | TypeScript type alias for `AdoptionOutcome` in Priority-Aware Background Preload Scheduler. |
| `ClientSchedulerConfig` | **interface** · `{ clock?, background?, idle?, cache? }` | Configuration descriptor for `ClientScheduler`. |
| `DemandReason` | **type** | Why a consumer needs a view. Pass `reason` to `client.demand`, for example `"hover"`, `"route"`, `"adjacent"` or `"sweep"`. |
| `PreloadHandle` | **interface** · `{ id, status, pause(), resume(), promote(priority?), release(), cancel(reason?), done }` | Returned by `client.demand` and scheduled `client.preload`. Promote a consumer in place or release it while other consumers keep their interest. |
| `PreloadOptions` | **interface** · `{ demandReason?, ttlMs?, priority?, strategy?, chunkSize?, maxRows?, signal?, deadlineMs?, fallback? }` | Timing, scheduling, window expansion and cancellation options. |
| `PriorityScopeHandle` | **interface** · `{ id, priority, active, release() }` | Live handle returned by `PriorityScope` with reactive state and cleanup controls. |
| `ScheduledPreloadOptions` | **interface** · `extends PreloadOptions { priority?, strategy?, chunkSize?, maxRows?, signal?, deadlineMs?, … (+1) }` | Configuration options interface for `ScheduledPreload`. |
| `SchedulerClock` | **interface** · `{ now(), setTimeout(), clearTimeout(), requestIdleCallback?(), cancelIdleCallback?() }` | TypeScript interface for `SchedulerClock` in Priority-Aware Background Preload Scheduler. |
| `SchedulerCutRuntime` | **interface** · `{ cutId, view, remote, params(), getParamEpoch(), confirmedRowCount(), … (+4) }` | Host interface implemented by `ClientRuntime` so `PreloadScheduler` stays decoupled. |
| `SchedulerHost` | **interface** · `{ isOnline(), createWarmRuntime(), hasForegroundLease(), canonicalKey() }` | TypeScript interface for `SchedulerHost` in Priority-Aware Background Preload Scheduler. |
| `SchedulerInspectSnapshot` | **interface** · `{ activeHoldReasons, holdCount, inFlightCount, capabilities, jobs, metrics, … (+2) }` | Read-only diagnostic/inspection snapshot shape for `SchedulerInspect`. |
| `SchedulerJobSnapshot` | **interface** · `{ id, view, paramsRedacted, requestedPriority, effectivePriority, strategy, … (+7) }` | Read-only diagnostic/inspection snapshot shape for `SchedulerJob`. |
| `SchedulerTraceEntry` | **interface** · `{ timestamp, jobId, view, event, reason?, cutId?, … (+1) }` | TypeScript interface for `SchedulerTraceEntry` in Priority-Aware Background Preload Scheduler. |
| `QueryCoverage` | **interface** · `<Field extends string = string>` | Passive result of `client.coverage(view, params)`. Read `state`, `source`, `sourceView`, `cutId`, `fields`, `missing`, `freshness` and `editable`. Sources include exact cuts, batches, projections and hydration. Server authorization still governs writes. |
| `ViewCoverage` | **interface** · `{ confirmedRows, targetRows?, hasMore, complete, freshness, partial }` | Window progress for an already mounted view via `mounted.coverage()`. |
| `WarmReason` | **type** · `"manual" \| "foreground" \| "offline" \| "hidden" \| "budget" \| "backpressure" \| "capability"` | TypeScript type alias for `WarmReason` in Priority-Aware Background Preload Scheduler. |
| `WarmResult` | **type** · `{ state: "completed", … } \| { state: "promoted", … } \| { state: "cancelled", … } \| { state: "failed", … }` | Structured result type returned by `Warm`. |
| `WarmState` | **type** · `"queued" \| "running" \| "suspended" \| "completed" \| "promoted" \| "cancelled" \| "failed"` | TypeScript type alias for `WarmState` in Priority-Aware Background Preload Scheduler. |
| `WarmStatus` | **interface** · `{ state, reason?, loadedRows, targetRows?, chunks, bytes?, … (+2) }` | TypeScript interface for `WarmStatus` in Priority-Aware Background Preload Scheduler. |

### Client Runtime, Mounting, BFCache & Presence

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createClient` | **function** · `(config: ClientConfig) => IvmClient` | Instantiates an `IvmClient` runtime managing cuts, optimistic `tx`, local state, `preload` scheduler, BFCache `park`, and `presence`. |
| `clientHydration` | **const** · `WeakMap<IvmClient, ClientHydrationAccess>` | Helper namespace/utility for reading and applying confirmed SSR snapshots on the client. |
| `ActionResult` | **interface** · `<Output> { settled, then(), catch() }` | Structured result type returned by `Action`. |
| `BatchTxBuilder` | **interface** · `{ insert(), insert(), update(), update(), patch(), patch(), … (+3) }` | TypeScript interface for `BatchTxBuilder` in Client Runtime, Mounting, BFCache & Presence. |
| `ClientConfig` | **interface** · `{ transport, views, localData?, localTables?, dbClient?, collections?, … (+5) }` | Configuration descriptor for `Client`. |
| `ClientDevEvent` | **type** · `{ type: "cut:mount", … } \| { type: "cut:dispose", … } \| { type: "cut:params", … } \| { type: "cut:frame", … } \| { type: "mutation:…` | Structured observability/lifecycle event payload for client runtime, mounting, bfcache & presence. |
| `ClientHydrationAccess` | **interface** · `{ knownServerTables, seed(), snapshot() }` | TypeScript interface for `ClientHydrationAccess` in Client Runtime, Mounting, BFCache & Presence. |
| `ClientInspectSnapshot` | **interface** · `{ lastWatermark, status, activeCuts, derivedViews, pendingMutations, localTables, … (+3) }` | Read-only diagnostic/inspection snapshot shape for `ClientInspect`. |
| `ClientStatus` | **interface** · `{ online, queuedMutations, pendingMutations, activeCuts, watermark }` | TypeScript interface for `ClientStatus` in Client Runtime, Mounting, BFCache & Presence. |
| `ClientTx` | **interface** · `{ insert(), insert(), update(), update(), patch(), patch(), … (+4) }` | TypeScript interface for `ClientTx` in Client Runtime, Mounting, BFCache & Presence. |
| `IvmClient` | **interface** · `{ tx, mount, coverage, demand, preload, park, status, inspect, … }` | Use `coverage(view, params)` to inspect available data without subscribing. Use `demand(view, params, { priority, reason })` to request scheduled work and receive a `PreloadHandle`. |
| `MountedView` | **interface** · `<RowType> { cutId, view, rows, values(), value(), first(), … (+14) }` | TypeScript interface for `MountedView` in Client Runtime, Mounting, BFCache & Presence. |
| `MountStats` | **interface** · `{ active, entries, visible, nestedStreams, nestedEntries, mirrorRows, … (+2) }` | TypeScript interface for `MountStats` in Client Runtime, Mounting, BFCache & Presence. *(also in `/dom`)* |
| `MountViewOptions` | **interface** · `{ cutId?, params? }` | Configuration options interface for `MountView`. |
| `PresenceRoomHandle` | **interface** · `<TData> { room, peerId, peers, count, list(), others(), … (+3) }` | Live handle returned by `PresenceRoom` with reactive state and cleanup controls. |
| `ReactiveParamInput` | **type** · `Readonly<Record<string, unknown \| (() => unknown)>>` | TypeScript type alias for `ReactiveParamInput` in Client Runtime, Mounting, BFCache & Presence. |
| `ResetSessionOptions` | **interface** · `{ clearLocal?, storagePrefix? }` | Configuration options interface for `ResetSession`. |
| `SingletonHandle` | **interface** · `<State> { () => Readonly<State>, get(), set(), replace(), update(), subscribe(), … (+1) }` | Live handle returned by `Singleton` with reactive state and cleanup controls. |
| `TxResult` | **interface** · `{ tx, settled, when(), then(), catch() }` | Structured result type returned by `Tx`. |
| `WritableField` | **interface** · `<T> { get, set }` | TypeScript interface for `WritableField` in Client Runtime, Mounting, BFCache & Presence. *(also in `/dom`)* |

### Bound Database Handles (`createDb`)

| Symbol | Kind / Signature | Description |
|---|---|---|
| `bindTableHandle` | **function** · `<Row, InputRow>(client: IvmClient, tbl: Table<Row, any, InputRow>) => BoundTableHandle<Row, InputRow>` | Live handle returned by `bindTable` with reactive state and cleanup controls. |
| `createDb` | **function** · `<TInput>(rawEntries: TInput) => DbSchema<MaterializedDbTables<TInput>> & Omit<M…` | Creates a typed `DbSchema` from tables/singletons/collections with `.createClient(...)`, `.relations(...)`, and `.actions(...)`. |
| `defineDb` | **const** · `typeof createDb` | Declarative spelling of `createDb` — returns the exact same `DbSchema` object shape. |
| `BoundDb` | **type** · `<TTables, TOverrides> = { readonly [K in keyof TTables]: K extends keyof TOverrides ? TOverrides[K] extends AnyCollection ? TOver…` | TypeScript type alias for `BoundDb` in Bound Database Handles (`createDb`). |
| `BoundDbEntry` | **type** · `<T> = T extends NativeSource ? CollectionOfSource<T> : T extends LocalSingleton<infer State> ? SingletonHandle<State> : T ext…` | TypeScript type alias for `BoundDbEntry` in Bound Database Handles (`createDb`). |
| `BoundLocalTableHandle` | **interface** · `<Row, InputRow> extends BoundTableHandle<Row, InputRow> { stream }` | Live handle returned by `BoundLocalTable` with reactive state and cleanup controls. |
| `BoundTableHandle` | **interface** · `<Row, InputRow> { table, insert(), update(), patch(), upsert(), delete() }` | Live handle returned by `BoundTable` with reactive state and cleanup controls. |
| `DbCollectionOverrides` | **type** · `<TTables> = { readonly [K in keyof TTables as TTables[K] extends NativeSource ? K : never]?: Collection<RowOfSource<TTables[K]>,…` | Typed per-client collection override map for `db.createClient({ collections })`. |
| `DbCreateClientConfig` | **interface** · `<TTables, TOverrides> extends Omit<ClientConfig, "localTables… { localTables?, collections?, broadcast?, persist? }` | Configuration descriptor for `DbCreateClient`. |
| `DbInputEntry` | **type** · `AnyTableSource \| AnyDbDecl` | TypeScript type alias for `DbInputEntry` in Bound Database Handles (`createDb`). |
| `DbSchema` | **interface** · `<TTables> { tables, tableList, localTables, serverTables, bind(), relations(), … (+3) }` | Effect `Schema` codec for `Db`. |
| `MaterializedDbTables` | **type** · `<TInput> = { readonly [K in keyof TInput]: MaterializeDbDecl<TInput[K]> }` | TypeScript type alias for `MaterializedDbTables` in Bound Database Handles (`createDb`). |

### Client-Derived Views & Scalar Values

| Symbol | Kind / Signature | Description |
|---|---|---|
| `defineDerivedValue` | **function** · `<Out, TFrom, TState>(config: DerivedValueConfig<Out, TFrom, TState>) => DerivedValueDef<Out, TFrom, TState>` | Declares a client-side derived scalar value (e.g. a KPI sum, summary metric, or cross-view computation) backed by one or more views, native TanStack DB collection… |
| `defineDerivedView` | **function** · `<BaseRow, OutRow, TWith, TState>(config: DerivedViewConfig<BaseRow, OutRow, TWith,…) => DerivedViewDef<BaseRow, OutRow, TWith, TS…` | Declares a client-side derived view over a parent `ViewDef`, optional secondary `with` views or native TanStack DB collections, and `state` singletons (e.g. live… |
| `getClientDerivedSnapshots` | **function** · `(client: object) => readonly DerivedInspectSnapshot[]` | Internal inspector helper used by `ClientRuntime.inspect()` and `@doeixd/uivm/devtools`. |
| `isDerivedValue` | **function** · `(value: unknown) => value is DerivedValueDef<any, any, any>` | Runtime type guard checking whether a value is a valid `DerivedValue`. |
| `isDerivedView` | **function** · `(value: unknown) => value is DerivedViewDef<any, any, any, any>` | Runtime type guard checking whether a value is a valid `DerivedView`. |
| `mountDerivedValue` | **function** · `<Out>(client: IvmClient, def: DerivedValueDef<Out, any, any>, options?: { readonly reuse?: ReadonlyMap<string, Mo…) => MountedDer…` | Mounts a `DerivedValueDef` on `client`, reusing already-mounted views when provided (e.g. inside `defineSurface`) so shared cuts stay at |
| `mountDerivedView` | **function** · `<BaseRow, OutRow>(client: IvmClient, def: DerivedViewDef<BaseRow, OutRow, any, any>, options?: { readonly reuse?: ReadonlyMap<str…` | Mounts a `DerivedViewDef` on `client`, optionally reusing already-mounted `ViewDef` instances (e.g. inside `defineSurface`) so shared server cuts stay at |
| `unwrapDerivedValueViews` | **function** · `(def: DerivedValueDef<any, any, any>) => readonly ViewDef<any, any>[]` | Collects all underlying server/local `ViewDef`s referenced by a `DerivedValueDef`. |
| `unwrapViewDefs` | **function** · `(view: AnyViewDef<any>) => readonly ViewDef<any, any>[]` | Collects all underlying server/local `ViewDef`s referenced by a `ViewDef` or `DerivedViewDef`. |
| `AnyViewDef` | **type** · `<Row> = ViewDef<any, Row> \| DerivedViewDef<any, Row, any, any>` | Compiled/declared definition descriptor for `AnyView`. |
| `DerivedContext` | **type** · `<TWith, TState> = { readonly [K in keyof NonEmptyObj<TWith>]: readonly DerivedSourceRow<NonEmptyObj<TWith>[K]>[] } & { readonly […` | Execution context passed to `Derived` callbacks. |
| `DerivedInspectSnapshot` | **interface** · `{ name, kind, sources, visible?, sample? }` | Read-only diagnostic/inspection snapshot shape for `DerivedInspect`. |
| `DerivedSourceDef` | **type** · `AnyViewDef<any> \| NativeSource` | Compiled/declared definition descriptor for `DerivedSource`. |
| `DerivedValueConfig` | **interface** · `<Out, TFrom, TState> { name, from?, state?, compute, equals? }` | Configuration descriptor for `DerivedValue`. |
| `DerivedValueDef` | **interface** · `<Out, TFrom, TState> extends DerivedValueConfig<Out, TFrom,… {}` | Compiled/declared definition descriptor for `DerivedValue`. |
| `DerivedViewConfig` | **interface** · `<BaseRow, OutRow, TWith, TState> { name, from, with?, state?, filter?, map? }` | Configuration descriptor for `DerivedView`. |
| `DerivedViewDef` | **interface** · `<BaseRow, OutRow, TWith, TState> extends DerivedViewConfig<BaseRow, OutR… {}` | Compiled/declared definition descriptor for `DerivedView`. |
| `MountedDerivedValue` | **interface** · `<Out> extends LiveValue<Out> { name, dispose() }` | TypeScript interface for `MountedDerivedValue` in Client-Derived Views & Scalar Values. |
| `MountedDerivedView` | **interface** · `<OutRow, BaseRow> extends MountedView<OutRow> { parent }` | TypeScript interface for `MountedDerivedView` in Client-Derived Views & Scalar Values. |

### Surfaces & Upward Requirements (`defineSurface` / `Surface`)

| Symbol | Kind / Signature | Description |
|---|---|---|
| `defineSurface` | **function** · `<Spec, Props, Out>(requires: Spec, render: (req: ResolvedRequirements<Spec>, props:…) => Surface<Spec, Props, Out>` | Defines a typed UI surface / component with explicit upward-composable requirements (`views`, `values`, `writes`, `state`, `services`, `actions`). *(also in `/server`)* |
| `isSurfaceDef` | **function** · `(value: unknown) => value is Surface<any, any, any>` | Returns `true` for both plain `Surface` objects (`defineSurface`, `Surface.make(reqs, render)`) and class-tag `Surface` constructors (`Surface.Class(name, reqs)`,… *(also in `/server`)* |
| `mergeRequirements` | **function** · `<A, B>(a: A, b: B) => MergedSpec<A, B> (+2 overloads)` | Composes multiple `RequirementsSpec` objects upward into a single merged surface requirement spec. *(also in `/server`)* |
| `service` | **function** · `<T>(name?: string, defaultValue?: T) => ServiceTag<T>` | Declares a lightweight typed service token (similar to an Effect `Context.Tag` / `ServiceMap.Service`, with zero runtime overhead). *(also in `/server`)* |
| `SERVICE_TAG_BRAND` | **const** · `unique symbol` | Internal unique symbol marker used for branding/identifying `service tag brand`. *(also in `/server`)* |
| `Surface` | **const+type** · `{ make, Class, is }` | Effect-style surface namespace (`Surface.make`, `Surface.Class`, `Surface.is`) for upward-composable screen requirements. *(also in `/server`)* |
| `withRequirements` | **const** · `typeof defineSurface` | Ergonomic alias for `defineSurface`. *(also in `/server`)* |
| `ActionInputOf` | **type** · `<A> = A extends ActionDef<infer In, any> ? In : never` | TypeScript type alias for `ActionInputOf` in Surfaces & Upward Requirements (`defineSurface` / `Surface`). *(also in `/server`)* |
| `ActionOutputOf` | **type** · `<A> = A extends ActionDef<any, infer Out> ? Out : never` | TypeScript type alias for `ActionOutputOf` in Surfaces & Upward Requirements (`defineSurface` / `Surface`). *(also in `/server`)* |
| `DerivedValueOutputOf` | **type** · `<V> = V extends DerivedValueDef<infer Out, any, any> ? Out : never` | TypeScript type alias for `DerivedValueOutputOf` in Surfaces & Upward Requirements (`defineSurface` / `Surface`). *(also in `/server`)* |
| `LocalStateSource` | **type** · `LocalSingleton<any> \| Table<any, "local", any> \| NativeSource` | TypeScript type alias for `LocalStateSource` in Surfaces & Upward Requirements (`defineSurface` / `Surface`). *(also in `/server`)* |
| `MergedSpec` | **type** · `<A, B> = { views, values, writes, state, collections, services, … (+1) }` | Declarative specification shape for `Merged`. *(also in `/server`)* |
| `RequirementsSpec` | **interface** · `<TViews, TWrites, TState, TServices, TValues, TActions, TCollections> { views?, values?, writes?, state?, services?, actions?, ……` | Declarative specification shape for `Requirements`. *(also in `/server`)* |
| `ResolvedRequirements` | **interface** · `<Spec> { views, values, writes, state, collections, services, … (+2) }` | TypeScript interface for `ResolvedRequirements` in Surfaces & Upward Requirements (`defineSurface` / `Surface`). *(also in `/server`)* |
| `ResolvedSurface` | **type** · `<Spec> = ResolvedSurfaceHandle<Spec>` | TypeScript type alias for `ResolvedSurface` in Surfaces & Upward Requirements (`defineSurface` / `Surface`). *(also in `/server`)* |
| `ResolvedSurfaceHandle` | **interface** · `<Spec> { req, dispose() }` | Live handle returned by `ResolvedSurface` with reactive state and cleanup controls. *(also in `/server`)* |
| `ResolveSurfaceOptions` | **type** · `<Spec> = ServiceInputs<Spec>` | Configuration options interface for `ResolveSurface`. *(also in `/server`)* |
| `ServiceInputs` | **type** · `<Spec> = 0 extends 1 & Spec ? any : keyof NonEmptyRecord<Spec["services"]> extends never ? { readonly services?: Record<string,…` | TypeScript type alias for `ServiceInputs` in Surfaces & Upward Requirements (`defineSurface` / `Surface`). *(also in `/server`)* |
| `ServiceTag` | **interface** · `<T> { name, defaultValue? }` | TypeScript interface for `ServiceTag` in Surfaces & Upward Requirements (`defineSurface` / `Surface`). *(also in `/server`)* |
| `ServiceType` | **type** · `<Tag> = Tag extends ServiceTag<infer T> ? T : never` | TypeScript type alias for `ServiceType` in Surfaces & Upward Requirements (`defineSurface` / `Surface`). *(also in `/server`)* |
| `SingletonState` | **type** · `<T> = T extends LocalSingleton<infer State> ? State : never` | TypeScript type alias for `SingletonState` in Surfaces & Upward Requirements (`defineSurface` / `Surface`). *(also in `/server`)* |
| `SurfaceClassBase` | **type** · `<Spec, Props, Out> = (abstract new () => SurfaceClassInstance<Spec, Props, Out>) & Surface<Spec, Props, Out> & { readonly __ivmSu…` | TypeScript type alias for `SurfaceClassBase` in Surfaces & Upward Requirements (`defineSurface` / `Surface`). *(also in `/server`)* |
| `SurfaceClassInstance` | **interface** · `<Spec, Props, Out> { Request, render() }` | TypeScript interface for `SurfaceClassInstance` in Surfaces & Upward Requirements (`defineSurface` / `Surface`). *(also in `/server`)* |
| `SurfaceDef` | **type** · `<Spec, Out, Props> = Surface<Spec, Props, Out>` | Compiled/declared definition descriptor for `Surface`. *(also in `/server`)* |
| `SurfaceDisposeOptions` | **interface** · `{ parkMs?, maxParked? }` | Configuration options interface for `SurfaceDispose`. *(also in `/server`)* |
| `SurfaceRequest` | **type** · `<Spec> = ResolvedRequirements<Spec>` | TypeScript type alias for `SurfaceRequest` in Surfaces & Upward Requirements (`defineSurface` / `Surface`). *(also in `/server`)* |
| `ViewRowOf` | **type** · `<V> = V extends DerivedViewDef<any, infer Out, any, any> ? Out : V extends ViewDef<any, infer Row> ? Row : never` | TypeScript type alias for `ViewRowOf` in Surfaces & Upward Requirements (`defineSurface` / `Surface`). *(also in `/server`)* |

### Offline Queue & Multi-Tab Broadcast Sync

| Symbol | Kind / Signature | Description |
|---|---|---|
| `attachBroadcastSync` | **function** · `(client: IvmClient, options?: BroadcastLocalSyncOptions) => { readonly tabId: string; close(): void }` | Mirrors local TanStack DB tables (`localTable` / `localSingleton`) across browser tabs using `BroadcastChannel`, with automatic loop prevention. |
| `createBroadcastTabTransport` | **function** · `(options: BroadcastLeaderOptions \| BroadcastFollowe…) => BroadcastTabTransport` | Shares a single upstream transport across browser tabs via `BroadcastChannel`. |
| `createOfflineTransport` | **function** · `(base: StatusObservableTransport, options?: OfflineTransportOptions) => OfflineTransport` | Wraps any `Transport` with persistent FIFO offline mutation queueing, reconnect resubscription, and online/offline tracking. |
| `persistLocalTable` | **function** · `(client: IvmClient, table: Table<any, "local", any> \| string, options?: PersistLocalTableOptions) => LocalPersistenceHandle` | Hydrates a `localTable` or `localSingleton` synchronously from storage on startup and persists subsequent changes automatically (works seamlessly alongside `attac… |
| `ActionClientMessageLike` | **interface** · `{ type, clientSeq, clientId?, action, input, idempotent? }` | Structural duck-typed interface matching `ActionClientMessage` without a hard runtime dependency. |
| `BroadcastChannelCtorLike` | **type** · `new (name: string) => BroadcastChannelLike` | Structural duck-typed interface matching `BroadcastChannelCtor` without a hard runtime dependency. |
| `BroadcastChannelLike` | **interface** · `{ postMessage(), addEventListener(), removeEventListener(), close() }` | Structural duck-typed interface matching `BroadcastChannel` without a hard runtime dependency. |
| `BroadcastFollowerOptions` | **interface** · `{ role, channelName?, channelCtor?, tabId? }` | Configuration options interface for `BroadcastFollower`. |
| `BroadcastLeaderOptions` | **interface** · `{ role, upstream, channelName?, channelCtor?, tabId? }` | Configuration options interface for `BroadcastLeader`. |
| `BroadcastLocalSyncOptions` | **interface** · `{ channelName?, tables?, channelCtor?, tabId? }` | Configuration options interface for `BroadcastLocalSync`. |
| `BroadcastTabTransport` | **interface** · `extends Transport { role, tabId, close() }` | TypeScript interface for `BroadcastTabTransport` in Offline Queue & Multi-Tab Broadcast Sync. |
| `LocalPersistenceHandle` | **interface** · `{ close(), clear(), setPrefix() }` | Live handle returned by `LocalPersistence` with reactive state and cleanup controls. |
| `OfflineTransport` | **interface** · `extends Transport { status, lastWatermark, queuedCount(), queuedMutations(), flushQueue(), onQueueChange(), … (+3) }` | TypeScript interface for `OfflineTransport` in Offline Queue & Multi-Tab Broadcast Sync. |
| `OfflineTransportOptions` | **interface** · `{ storage?, storageKey?, resubscribeOnReconnect?, retryUnackedOnDrop?, maxQueueSize?, initialOnline?, … (+1) }` | Configuration options interface for `OfflineTransport`. |
| `PersistLocalTableOptions` | **interface** · `{ storage?, key?, storagePrefix? }` | Configuration options interface for `PersistLocalTable`. |
| `QueuedMutationMessage` | **type** · `Extract<ClientMessage, { type: "mutate"… \| ActionClientMessageLike` | TypeScript type alias for `QueuedMutationMessage` in Offline Queue & Multi-Tab Broadcast Sync. |
| `StorageLike` | **interface** · `{ getItem(), setItem(), removeItem?() }` | Structural duck-typed interface matching `Storage` without a hard runtime dependency. |

### Typed URL State Sync

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createBrowserUrlAdapter` | **function** · `() => UrlAdapter` | Creates a `UrlAdapter` backed by `window.location` and the browser History API. |
| `createMemoryUrlAdapter` | **function** · `(initialUrl?: string) => MemoryUrlAdapter` | Creates an in-memory `UrlAdapter` for deterministic tests and SSR. |
| `defineUrlState` | **function** · `<State>(table: LocalSingleton<State>, config: UrlStateConfig<State>) => UrlStateDef<State>` | Declares an isomorphic, strictly typed URL binding for a `localSingleton` table. *(also in `/server`)* |
| `syncUrlTable` | **function** · `<State>(client: IvmClient, urlState: UrlStateDef<State>, options?: SyncUrlTableOptions) => UrlTableSyncHandle<State>` | Bidirectionally synchronizes a `localSingleton` table with URL path params and/or query params (`defineUrlState`). |
| `urlParam` | **const** · `{ string, number, boolean, enum, array, schema }` | Built-in typed URL query parameter codecs (`string`, `number`, `boolean`, `enum`, `array`, `schema`). *(also in `/server`)* |
| `MemoryUrlAdapter` | **interface** · `extends UrlAdapter { history, index, back(), forward() }` | TypeScript interface for `MemoryUrlAdapter` in Typed URL State Sync. |
| `QueryCodecMap` | **type** · `<State> = { readonly [K in keyof State]?: UrlParamCodec<State[K]> }` | TypeScript type alias for `QueryCodecMap` in Typed URL State Sync. |
| `SyncUrlTableOptions` | **interface** · `{ adapter?, hydrateOnInit?, onUrlChange? }` | Configuration options interface for `SyncUrlTable`. |
| `UrlAdapter` | **interface** · `{ getUrl(), push(), replace(), subscribe() }` | TypeScript interface for `UrlAdapter` in Typed URL State Sync. |
| `UrlParamCodec` | **interface** · `<T> { key?, defaultValue, decode(), encode(), equals?() }` | TypeScript interface for `UrlParamCodec` in Typed URL State Sync. *(also in `/server`)* |
| `UrlParamOptions` | **interface** · `{ key? }` | Configuration options interface for `UrlParam`. |
| `UrlRoutePattern` | **interface** · `<State> { pattern, fixed?, when? }` | TypeScript interface for `UrlRoutePattern` in Typed URL State Sync. *(also in `/server`)* |
| `UrlStateConfig` | **interface** · `<State> { routes?, query?, history?, fieldHistory?, basePath? }` | Configuration descriptor for `UrlState`. *(also in `/server`)* |
| `UrlStateDef` | **interface** · `<State> { table, config, parse(), format() }` | Compiled/declared definition descriptor for `UrlState`. *(also in `/server`)* |
| `UrlTableSyncHandle` | **interface** · `<State> { singleton, href(), navigate(), syncFromUrl(), dispose() }` | Live handle returned by `UrlTableSync` with reactive state and cleanup controls. |

### Undo/Redo & Conflict Tracking

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createUndoHistory` | **function** · `(client: IvmClient, options?: UndoHistoryOptions) => UndoHistoryHandle` | Creates a bounded Undo/Redo stack + remote-edit conflict tracker over `IvmClient`. |
| `ConflictNotice` | **interface** · `{ table, key, baseRow, remoteRow }` | TypeScript interface for `ConflictNotice` in Undo/Redo & Conflict Tracking. |
| `UndoEntry` | **interface** · `{ label?, table, key, before, after, recordedAt }` | TypeScript interface for `UndoEntry` in Undo/Redo & Conflict Tracking. |
| `UndoHistoryHandle` | **interface** · `{ insert(), patch(), delete(), record(), undo(), redo(), … (+7) }` | Live handle returned by `UndoHistory` with reactive state and cleanup controls. |
| `UndoHistoryOptions` | **interface** · `{ maxDepth?, onConflict? }` | Configuration options interface for `UndoHistory`. |

### SSR Hydration & Client Dehydration

| Symbol | Kind / Signature | Description |
|---|---|---|
| `dehydrateClient` | **function** · `(client: IvmClient) => ConfirmedSnapshot` | Captures a confirmed-only `ConfirmedSnapshot` of active views from an `IvmClient`. *(also in `/server`)* |
| `hydrateClient` | **function** · `(client: IvmClient, snapshot: ConfirmedSnapshot) => void` | Validates and loads a confirmed SSR `ConfirmedSnapshot` into an `IvmClient` (throws `IvmHydrationError` on invalid input). *(also in `/server`)* |
| `hydrateFromWindow` | **function** · `<TExtra>(client: IvmClient, options?: HydrateFromWindowOptions) => SsrPayload<TExtra> \| undefined` | Reads (and by default consumes/deletes) `globalThis[globalKey]` written by SSR, supporting both `{ snapshot, extra }` payloads and raw `ConfirmedSnapshot` objects… *(also in `/server`)* |
| `ConfirmedSnapshot` | **interface** · `{ watermark, tables }` | Read-only diagnostic/inspection snapshot shape for `Confirmed`. *(also in `/server`)* |
| `HydrateFromWindowOptions` | **interface** · `{ globalKey?, consume? }` | Configuration options interface for `HydrateFromWindow`. *(also in `/server`)* |
| `SsrPayload` | **interface** · `<TExtra> { snapshot, extra? }` | TypeScript interface for `SsrPayload` in SSR Hydration & Client Dehydration. *(also in `/server`)* |

### One-Call Browser Bootstrap

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createBrowserClient` | **function** · `<TTables, TRouterDef, TSsrExtra>(db: DbSchema<TTables>, options?: CreateBrowserClientOptions<TRouterDef, TS…) => BrowserClientHan…` | Bootstraps a browser UIVM client in one call: 1. |
| `BoundDbClient` | **type** · `<TTables> = IvmClient & { readonly db: BoundDb<TTables> }` | TypeScript type alias for `BoundDbClient` in One-Call Browser Bootstrap. |
| `BrowserClientHandle` | **interface** · `<TTables, TRouterDef, TSsrExtra> { client, router, sse, offline, transport, ssr, … (+3) }` | Live handle returned by `BrowserClient` with reactive state and cleanup controls. |
| `BrowserClientRouter` | **type** · `<TRouterDef> = TRouterDef extends RouterDefinition<infer Routes> ? IvmRouter<Routes> : undefined` | TypeScript type alias for `BrowserClientRouter` in One-Call Browser Bootstrap. |
| `CreateBrowserClientOptions` | **interface** · `<TRouterDef, TSsrExtra> { basePath?, sse?, offline?, router?, views?, broadcast?, … (+5) }` | Configuration options interface for `CreateBrowserClient`. |

### Additional exports

| Symbol | Kind / Signature | Description |
|---|---|---|
| `WarmWindowOptions` | **Interface** | `interface WarmWindowOptions { readonly maxRows: number; readonly chunkSize?: number; readonly priority?: Priority; readonly signal?: AbortSignal; }` |
| `WindowPrefetchOptions` | **Interface** | `interface WindowPrefetchOptions { readonly priority?: Priority; }` |
| `compactObj` | **Function** | `function compactObj<T extends Record<string, unknown>>(o: T): T;` |
| `createExposedStream` | **Function** | `function createExposedStream<Row>(getKeys: () => readonly string[], getEntry: (k: string) => Entry<Row, unknown> \| undefined, isDisposed: () => boolean…` |
| `entriesEqual` | **Function** | `function entriesEqual<A, E>(a: Entry<A, E>, b: Entry<A, E>, valueEq?: (x: unknown, y: unknown) => boolean): boolean;` |
| `warmCompletion` | **Function** | `function warmCompletion(wait: () => Promise<WarmResult>): Promise<WarmResult>;` |

## `@doeixd/uivm/server`

Query execution, actions, HTTP handlers, and subscriptions.

- Shared with [@doeixd/uivm/client](#doeixduivmclient) — `Action`, `ActionDef`, `ActionInputOf`, `ActionOutputOf`, `ActionSchemaInput`, `ApplyTableDefaultsOptions`, `BasicIndex`, `BatchMutationOp`, `BoundCollections`, `BoundRefinementConfig`, `BoundRefinementCtx`, `BoundStateSource`, `BoundStateValue`, `ClientMessage`, `Collection`, `CollectionChange`, `CollectionOptions`, `ConfirmedSnapshot`, `CutPlan`, `DbClient`, `DefineActionConfig`, `DefineViewConfig`, `DerivedValueOutputOf`, `EventSourceCtorLike`, `EventSourceLike`, `FRAGMENT_BRAND`, `FieldRule`, `Fragment`, `FragmentBaseRow`, `FragmentDef`, `FragmentRawRow`, `FragmentRow`, `FragmentSelectOutput`, `FragmentSpecOf`, `HydrateFromWindowOptions`, `INCLUDE_FRAGMENT_BRAND`, `InMemoryTransport`, `IncludeFragmentDef`, `IncludeFragmentOptions`, `IncludeSpec`, `InferViewRow`, `InitialQueryBuilder`, `InsertRowOf`, `JoinType`, `LocalRefinementViewConfig`, `LocalSingleton`, `LocalSingletonOptions`, `LocalStateSource`, `LocalTableOptions`, `ManualCollection`, `ManualCollectionOptions`, `ManualMutationHandler`, `MergedSpec`, `NormalizeViewRow`, `OrderBySpec`, `ParamFieldDef`, `ParamRefs`, `ParamSpec`, `ParamValuesOf`, `Params`, `Query`, `QueryBuilder`, `QueryResult`, `RelationalViewConfig`, `RequirementsSpec`, `ResolveSurfaceOptions`, `ResolvedRequirements`, `ResolvedSurface`, `ResolvedSurfaceHandle`, `SCHEDULED_WINDOWS_CAPABILITY`, `SERVICE_TAG_BRAND`, `ServerMessage`, `ServiceInputs`, `ServiceTag`, `ServiceType`, `SideJoinSpec`, `SingletonMeta`, `SingletonRow`, `SingletonState`, `SocketCodec`, `SocketLike`, `SseClientTransport`, `SseClientTransportOptions`, `SsrPayload`, `Surface`, `SurfaceClassBase`, `SurfaceClassInstance`, `SurfaceDef`, `SurfaceDisposeOptions`, `SurfaceRequest`, `Table`, `TableFieldRules`, `TableInput`, `TableKind`, `TableMeta`, `TableOptions`, `TableOutput`, `TableSchemaInput`, `TableValidateResult`, `TableValidationOutcome`, `Transport`, `TransportStatus`, `UrlParamCodec`, `UrlRoutePattern`, `UrlStateConfig`, `UrlStateDef`, `ValidFragmentSpec`, `View`, `ViewDef`, `ViewRowOf`, `ViewTablesWithParams`, `WireProjection`, `add`, `analyzeCutPlan`, `and`, `applyTableDefaults`, `avg`, `caseWhen`, `cleanRow`, `coalesce`, `collectionOptions`, `concat`, `count`, `createId`, `createInMemoryTransport`, `createLocalCollection`, `createManualCollection`, `createSseTransport`, `createTransportFromSocket`, `defaultSocketCodec`, `defineAction`, `defineSurface`, `defineUrlState`, `defineView`, `dehydrateClient`, `divide`, `eq`, `fragment`, `fromCollection`, `getSingletonMeta`, `getTableMeta`, `gt`, `gte`, `hydrateClient`, `hydrateFromWindow`, `ilike`, `inArray`, `include`, `includeFragment`, `indexedDBCollectionOptions`, `isActionDef`, `isCollection`, `isCollectionOptions`, `isFragment`, `isIncludeFragment`, `isLocalSingleton`, `isNull`, `isSurfaceDef`, `isUndefined`, `length`, `like`, `localAtom`, `localOnlyCollectionOptions`, `localSingleton`, `localStorageCollectionOptions`, `localTable`, `lower`, `lt`, `lte`, `materialize`, `max`, `mergeRequirements`, `min`, `multiply`, `not`, `or`, `param`, `planView`, `safeCleanupCollection`, `serializeView`, `service`, `subtract`, `sum`, `table`, `toArray`, `upper`, `urlParam`, `validateTableRow`, `view`, `withRequirements`
- Shared with [@doeixd/uivm/core](#doeixduivmcore) — `Priority`, `WindowReadyMeta`
- Shared with [@doeixd/uivm/compiler](#doeixduivmcompiler) — `CompiledPlanBundle`, `CompiledViewPlan`, `MergedCutClientRefinement`, `MergedCutPlan`, `PushdownPredicateIr`, `RelCountRewrite`, `RouteSsrPlan`

### Server Actions & Forms

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createFormHandler` | **function** · `(server: IvmServer, options: FormHandlerOptions) => FormHandler` | Creates a Web-standard Request/Response HTTP form handler backed by an `IvmServer`. |
| `implementAction` | **function** · `<Input, Output>(def: ActionDef<Input, Output>, options: ImplementActionOptions<Input, Output>) => ActionImpl<Input, Output>` | Pure descriptor helper pairing an `ActionDef` with its server `handler` and optional `authorize` gate. Passed to `createServer({ actions: [...] })`. |
| `safeRedirectUrl` | **function** · `(raw: string \| null \| undefined, fallback?: string) => string` | Sanitizes a redirect URL against open-redirect and XSS injection vectors: rejects protocol-relative URLs (`//...`, `/\...`, `\...`), control characters, and non-h… |
| `ActionAuthorizeContext` | **interface** · `<Input> { input, session }` | Execution context passed to `ActionAuthorize` callbacks. *(also in `/client`)* |
| `ActionHandlerContext` | **interface** · `<Input> { input, server, session }` | Execution context passed to `ActionHandler` callbacks. *(also in `/client`)* |
| `ActionImpl` | **interface** · `<Input, Output> { def, authorize?, handler }` | TypeScript interface for `ActionImpl` in Server Actions & Forms. *(also in `/client`)* |
| `FormFields` | **type** · `Readonly<Record<string, string \| readonly string[]>>` | TypeScript type alias for `FormFields` in Server Actions & Forms. |
| `FormHandler` | **interface** · `{ basePath, matches(), handle() }` | TypeScript interface for `FormHandler` in Server Actions & Forms. |
| `FormHandlerEntry` | **interface** · `<Row> { table?, action?, parse?, redirectTo?, onError?, trim?, … (+1) }` | TypeScript interface for `FormHandlerEntry` in Server Actions & Forms. |
| `FormHandlerOptions` | **interface** · `{ basePath?, getSession?, trim?, emptyAsUndefined?, forms }` | Configuration options interface for `FormHandler`. |
| `ImplementActionOptions` | **interface** · `<Input, Output> { authorize?, handler }` | Configuration options interface for `ImplementAction`. *(also in `/client`)* |

### Server Transports & SSE Handler

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createSseTransportHandler` | **function** · `(options?: SseTransportHandlerOptions) => SseTransportHandler` | Creates a Web Standard `Request -> Response` SSE + control-POST server transport handler with resume & backpressure. |
| `SseTransportHandler` | **interface** · `{ serverTransport, GET(), POST(), handle(), close() }` | TypeScript interface for `SseTransportHandler` in Server Transports & SSE Handler. |
| `SseTransportHandlerOptions` | **interface** · `{ maxQueueSize?, maxHistoryFrames?, maxBodyBytes?, heartbeatMs?, codec?, cors?, … (+1) }` | Configuration options interface for `SseTransportHandler`. |

### Server Runtime (`createServer`)

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createServer` | **function** · `(config: ServerConfig) => IvmServer` | Instantiates an Edge-safe `IvmServer` runtime managing shared cuts, RLS, mutations, `scheduler`, `compiledPlans`, persistence, and pubsub. |
| `serverTablesSnapshot` | **function** · `(server: IvmServer, view?: ViewDef<any, any>, params?: Params, options?: { readonly session?: unknown }) => Record<string, Readon…` | Read-only diagnostic/inspection snapshot shape for `serverTables`. |
| `IvmServer` | **interface** · `{ insert(), insert(), update(), update(), delete(), stats(), … (+3) }` | TypeScript interface for `IvmServer` in Server Runtime (`createServer`). |
| `ServerConfig` | **interface** · `{ transport?, views, tables, initialData?, collections?, session?, … (+13) }` | Configuration descriptor for `Server`. |
| `ServerDevEvent` | **type** · `{ type: "cut:subscribe", … } \| { type: "cut:updateParams", … } \| { type: "cut:unsubscribe", … } \| { type: "frame:send", … } \| { t…` | Structured observability/lifecycle event payload for server runtime (`createserver`). |
| `ServerInspectSnapshot` | **interface** · `{ lsn, subscribeCount, frameCount, activeCuts, tables, scheduler? }` | Read-only diagnostic/inspection snapshot shape for `ServerInspect`. |
| `ServerMutationOptions` | **interface** · `{ session? }` | Configuration options interface for `ServerMutation`. |
| `ServerSchedulerConfig` | **interface** · `{ maxBackgroundQueries?, maxBackgroundQueriesPerClient?, maxBackgroundBytesPerSecond?, advertisedCapabilities? }` | Configuration descriptor for `ServerScheduler`. |

### Unified HTTP Handler & Node Middleware

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createUivmHandler` | **function** · `(options: UivmHandlerOptions) => UivmHandler` | Composes SSE (`/events`, `/control`), progressive forms (`/form/*`), SSR dehydration JSON (`/ssr`), CORS preflight (`OPTIONS`), custom HTTP routes, and optional H… |
| `toNodeHandler` | **function** · `(handler: UivmHandler \| ((req: Request) => Response…, options?: ToNodeHandlerOptions) => NodeMiddleware` | Adapts a `UivmHandler` (or any Web Standard `(Request) => Response \\| null`) to a Node.js `(req, res, next?)` request listener / Connect / Vite middleware with ZER… *(also in `/node`)* |
| `NodeIncomingMessageLike` | **interface** · `{ method?, url?, headers, socket?, on(), off?(), … (+1) }` | Structural duck-typed interface matching `NodeIncomingMessage` without a hard runtime dependency. *(also in `/node`)* |
| `NodeMiddleware` | **type** · `(req: NodeIncomingMessageLike, res: NodeServerResponseLike, next?: (err?: unknown) => void) => void` | TypeScript type alias for `NodeMiddleware` in Unified HTTP Handler & Node Middleware. *(also in `/node`)* |
| `NodeServerResponseLike` | **interface** · `{ statusCode, writableEnded?, destroyed?, setHeader(), writeHead?(), flushHeaders?(), … (+6) }` | Structural duck-typed interface matching `NodeServerResponse` without a hard runtime dependency. *(also in `/node`)* |
| `ToNodeHandlerOptions` | **interface** · `{ maxBodyBytes?, trustProxy?, onError? }` | Configuration options interface for `ToNodeHandler`. *(also in `/node`)* |
| `UivmCustomRoute` | **interface** · `{ method?, path, handle }` | TypeScript interface for `UivmCustomRoute` in Unified HTTP Handler & Node Middleware. |
| `UivmHandler` | **interface** · `{ basePath, server, sse, forms?, matches(), handle(), … (+2) }` | TypeScript interface for `UivmHandler` in Unified HTTP Handler & Node Middleware. |
| `UivmHandlerOptions` | **interface** · `{ server, sse?, basePath?, router?, forms?, ssr?, … (+3) }` | Configuration options interface for `UivmHandler`. |
| `UivmMatchRequestLike` | **interface** · `{ url?, method?, headers? }` | Structural duck-typed interface matching `UivmMatchRequest` without a hard runtime dependency. |

### Multi-Node Pub/Sub Bridges

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createMemoryPubSub` | **function** · `() => IvmPubSubBridge` | Zero-dependency in-process pub/sub hub connecting multiple `IvmServer` instances (useful for worker fan-out, multi-server integration tests, and local clusters). |
| `createPostgresPubSub` | **function** · `(client: PostgresPubSubClientLike, options?: { readonly channel?: string }) => IvmPubSubBridge` | Structural Postgres `LISTEN / NOTIFY` pub/sub bridge (compatible with `pg` `Client`). |
| `createRedisPubSub` | **function** · `(pubClient: RedisPublisherLike, subClient: RedisSubscriberLike, options?: { readonly channel?: string }) => IvmPubSubBridge` | Structural Redis Pub/Sub bridge (compatible with both `ioredis` and `node-redis`). |
| `IvmPubSubBridge` | **interface** · `{ publish(), subscribe(), close?() }` | TypeScript interface for `IvmPubSubBridge` in Multi-Node Pub/Sub Bridges. |
| `IvmPubSubEvent` | **interface** · `{ nodeId, ops }` | Structured observability/lifecycle event payload for multi-node pub/sub bridges. |
| `PostgresPubSubClientLike` | **interface** · `{ query(), on(), off?(), removeListener?() }` | Structural duck-typed interface matching `PostgresPubSubClient` without a hard runtime dependency. |
| `PubSubMutationOp` | **interface** · `{ table, op, key, row? }` | Multi-instance server fan-out bridges for horizontal scaling (`createServer({ pubsub })`). |
| `RedisPublisherLike` | **interface** · `{ publish() }` | Structural duck-typed interface matching `RedisPublisher` without a hard runtime dependency. |
| `RedisSubscriberLike` | **interface** · `{ subscribe(), unsubscribe?(), on?(), off?() }` | Structural duck-typed interface matching `RedisSubscriber` without a hard runtime dependency. |

### SSR Dehydration

| Symbol | Kind / Signature | Description |
|---|---|---|
| `dehydrateCut` | **function** · `(server: IvmServer, view?: ViewDef<any, any>, params?: Params, options?: { readonly session?: unknown }) => ConfirmedSnapshot` | Produces a confirmed-only, RLS-scoped SSR `ConfirmedSnapshot` for a server view and parameter set. |

### Additional exports

| Symbol | Kind / Signature | Description |
|---|---|---|
| `ClientToServerMessage` | **TypeAlias** | Alias for ClientMessage. |
| `ControlContext` | **Interface** | `interface ControlContext { readonly request: Request; readonly messages: readonly ClientMessage[]; readonly connId: string \| undefined; readonly sessio…` |
| `ControlMiddleware` | **TypeAlias** | `type ControlMiddleware = (ctx: ControlContext, next: ControlNext) => Response \| Promise<Response>;` |
| `ControlNext` | **TypeAlias** | `type ControlNext = () => Response \| Promise<Response>;` |
| `CorsConfig` | **TypeAlias** | `type CorsConfig = boolean \| string \| CorsOptions;` |
| `CorsOptions` | **Interface** | `interface CorsOptions { readonly origin: string \| readonly string[] \| ((origin: string \| null, req: Request) => string \| boolean \| null \| undefined); r…` |
| `ReactiveParamRelation` | **interface** · `{ manual, keys }` | TypeScript interface for `ReactiveParamRelation` in Cut-Line Planner & Plan IR. *(also in `/server`)* |
| `RouteKind` | **TypeAlias** | `type RouteKind = "form" \| "ssr" \| "ssr-html";` |
| `RouteMiddleware` | **TypeAlias** | `type RouteMiddleware = (ctx: RouteMiddlewareContext, next: RouteMiddlewareNext) => Response \| Promise<Response>;` |
| `RouteMiddlewareContext` | **Interface** | `interface RouteMiddlewareContext { readonly request: Request; readonly kind: RouteKind; readonly pathname: string; readonly session: unknown; }` |
| `RouteMiddlewareNext` | **TypeAlias** | `type RouteMiddlewareNext = () => Response \| Promise<Response>;` |
| `ServerTransportRouting` | **Interface** | Optional internal server-side connection routing hooks implemented by multi-client transports (e.g. SSE). |
| `applyCompiledPlanToCutPlan` | **function** · `(plan: CutPlan, compiledView: CompiledViewPlan) => CutPlan` | Applies safe compiler optimizations (`prunedIncludes`, `wireProjection`, `projectedColumns`) onto a runtime `CutPlan` without mutating the original plan. *(also in `/server`)* |
| `buildServerAggregateQuery` | **function** · `(view: ViewDef<any, any>, resolveServerCollection: (tableName: string) => Collection<any, st…, localParamCollections: ReadonlyMap…` | Server-side aggregate pushdown builder: runs pure-server `groupBy`/aggregates directly on the server's TanStack DB tables (with optional reactive local-param coll… *(also in `/server`)* |
| `buildServerIncludeQuery` | **function** · `(plan: CutPlan, includeSpec: IncludeSpec, rootLive: Collection<any, string>, serverChildCollection: Collection<any, string> \| ((t…` | Builds a server-side correlated `include()` child live query from a `CutPlan`. *(also in `/server`)* |
| `buildServerRootQuery` | **function** · `(plan: CutPlan, serverRootCollection: Collection<any, string>, params?: Params, options?: { readonly rootFilter?: (row: Record<st…` | Builds the server-side root live query (with RLS `scope`, `where`, `orderBy`, `limit`, `groupBy`) from a `CutPlan`. *(also in `/server`)* |
| `buildServerSideJoinQuery` | **function** · `(plan: CutPlan, joinSpec: SideJoinSpec, rootLive: Collection<any, string>, serverRightCollection: Collection<any, string> \| ((tab…` | Builds a server-side side-join live query for a `CutPlan`. *(also in `/server`)* |
| `computeWireProjectedColumns` | **function** · `(view: ViewDef<any, any>, privateColumns?: Readonly<Record<string, ReadonlySet<strin…) => Readonly<Record<string, readonly string…` | Server-only column-pruning analyzer for views with `wireProjection: "minimal"`. *(also in `/server`)* |
| `createReactiveParamRelation` | **function** · `(id: string, initialValues?: readonly unknown[]) => ReactiveParamRelation` | Creates the internal reactive TanStack DB relation feeding cut parameters into server/client queries. *(also in `/server`)* |
| `evaluatePushdownPredicate` | **function** · `(row: Readonly<Record<string, unknown>>, predicate: PushdownPredicateIr, params?: Params) => boolean` | Pure runtime evaluator for compiler-verified IR pushdown predicates. *(also in `/server`)* |
| `evaluatePushdownPredicates` | **function** · `(row: Readonly<Record<string, unknown>>, predicates: readonly PushdownPredicateIr[], params?: Params) => boolean` | Evaluates compiled `PushdownPredicateIr` filters against a row in pure JS. *(also in `/server`)* |
| `mergeCompiledProjectedColumns` | **function** · `(view: ViewDef<any, any>, compiledColumns: Readonly<Record<string, readonly string[]…, privateColumns?: Readonly<Record<string, R…` | Safely merges compiler-proven `projectedColumns` with mandatory runtime columns (`keyColumn`, `versionColumn`, `where`, `join`, `orderBy`, `groupBy`, `having`, `p… *(also in `/server`)* |
| `paramValueKey` | **function** · `(value: unknown) => string` | Serializes a parameter value into a deterministic lookup key. *(also in `/server`)* |
| `resolveCorsHeaders` | **Function** | `function resolveCorsHeaders(cors: CorsConfig \| undefined, request: Request, defaultMethods: string): Record<string, string>;` |
| `serverInsertAsync` | **Function** | Routes progressive form / HTTP inserts through the server's single serialized |
| `syncReactiveParamRelation` | **function** · `(rel: ReactiveParamRelation, nextValues: readonly unknown[]) => boolean` | Incrementally updates a reactive parameter relation in place without rebuilding the live query. *(also in `/server`)* |
| `validateActionSchema` | **function** · `<T>(schema: ActionSchemaInput<T, any> \| StandardSchem…, value: unknown, label: string) => Promise<T>` | Validates `value` against a Standard Schema v1 (or Effect Schema) and throws a structured `IvmValidationError` (with `issues`) on failure. *(also in `/server`)* |

## `@doeixd/uivm/node`

Node server and static file helpers.

- Shared with [@doeixd/uivm/server](#doeixduivmserver) — `NodeIncomingMessageLike`, `NodeMiddleware`, `NodeServerResponseLike`, `ToNodeHandlerOptions`, `toNodeHandler`

### Production Node Server & Static Assets

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createStaticHandler` | **function** · `(dir: string, options?: StaticHandlerOptions) => StaticHandler` | Creates a safe, zero-dependency static file handler for Node.js `http.Server`. |
| `startNodeServer` | **function** · `<TExtra>(options: StartNodeServerOptions<TExtra>) => Promise<NodeServerHandle>` | Starts a production Node.js HTTP server serving optional static assets (`staticDir`), optional SSR via `ssr` (sharing the exact `{ handler, ssr, getExtra }` contr… |
| `NodeServerHandle` | **interface** · `{ server, port, host, url, close() }` | Live handle returned by `NodeServer` with reactive state and cleanup controls. |
| `StartNodeServerOptions` | **interface** · `<TExtra> { handler, ssr?, getExtra?, getSession?, templateHtml?, streamSsr?, … (+7) }` | Configuration options interface for `StartNodeServer`. |
| `StaticHandler` | **interface** · `{ rootDir, serve() }` | TypeScript interface for `StaticHandler` in Production Node Server & Static Assets. |
| `StaticHandlerOptions` | **interface** · `{ mimeTypes?, immutablePrefix?, cacheControl?, dotfiles?, serveIndex? }` | Configuration options interface for `StaticHandler`. |


## `@doeixd/uivm/dom`

Typed `h` elements, keyed lists, forms, templates, and hydration.

- Shared with [@doeixd/uivm/client](#doeixduivmclient) — `MountStats`, `WritableField`
- Shared with [@doeixd/uivm/ssr](#doeixduivmssr) — `mergeHeadDescriptors`, `renderHeadToHtml`

### DOM Builder, Props & Control-Flow Types

| Symbol | Kind / Signature | Description |
|---|---|---|
| `bindViewDemand` | **function** | Bind an existing mounted view to visibility. Use observeVisibility as an element ref. |
| `ATTR_BRAND` | **const** · `unique symbol` | Internal unique symbol marker used for branding/identifying `attr brand`. |
| `AriaDataProps` | **type** · `{ readonly [K in 'aria-${string}']?: MaybeAccessor<string \| number \| boolean \| null \| undefined> } & { readonly [K in '…` | Typed HTML/SVG element props or attribute type helper for `AriaDataProps`. |
| `AriaRole` | **type** · `"alert" \| "alertdialog" \| "application" \| "article" \| "banner" \| "button" \| "cell" \| "checkbox" \| "columnheader" \| "combobox" \| "…` | TypeScript type alias for `AriaRole` in DOM Builder, Props & Control-Flow Types. |
| `AttrDescriptor` | **interface** · `{ kind, name?, value }` | TypeScript interface for `AttrDescriptor` in DOM Builder, Props & Control-Flow Types. |
| `AttrInput` | **type** · `AttrDescriptor \| false \| null \| undefined \| ReadonlyArray<AttrInput>` | TypeScript type alias for `AttrInput` in DOM Builder, Props & Control-Flow Types. |
| `AttrsInput` | **type** · `AttrInput \| ReadonlyArray<AttrInput>` | TypeScript type alias for `AttrsInput` in DOM Builder, Props & Control-Flow Types. |
| `BaseEventProps` | **interface** · `<El> { onClick?, onDoubleClick?, onContextMenu?, onMouseDown?, onMouseUp?, onMouseEnter?, … (+50) }` | Typed HTML/SVG element props or attribute type helper for `BaseEventProps`. |
| `BaseStreamOrView` | **type** · `<A, E> = LiveStream<A, E> \| { rows } \| { stream } \| CollectionLike<A, any>` | TypeScript type alias for `BaseStreamOrView` in DOM Builder, Props & Control-Flow Types. |
| `BindInputOptions` | **interface** · `{ debounceMs?, flushOnBlur? }` | Configuration options interface for `BindInput`. |
| `ButtonType` | **type** · `"button" \| "submit" \| "reset"` | TypeScript type alias for `ButtonType` in DOM Builder, Props & Control-Flow Types. |
| `CheckboxInputProps` | **type** · `(InputCommonProps & { readonly type: "c… \| (InputCommonProps & { readonly type: "c…` | Typed HTML/SVG element props or attribute type helper for `CheckboxInputProps`. |
| `ClassValue` | **type** · `string \| false \| null \| undefined \| (() => ClassValue) \| ReadonlyArray<ClassValue> \| Readonly<Record<string, MaybeAccessor<b…` | TypeScript type alias for `ClassValue` in DOM Builder, Props & Control-Flow Types. |
| `CollectionLike` | **interface** · `<A, TKey> { id?, status?, singleResult?, config?, get(), has?(), … (+6) }` | Structural duck-type for any resolved TanStack DB `Collection` so `@doeixd/uivm/dom` can render native collections directly without adding a hard runtime dependen… |
| `DialogOptions` | **interface** · `{ open, onClose, target?, initialFocus?, backdropClass?, dialogClass?, … (+6) }` | Configuration options interface for `Dialog`. |
| `DomChild` | **type** · `DomPrimitive \| (() => DomChild) \| ReadonlyArray<DomChild>` | TypeScript type alias for `DomChild` in DOM Builder, Props & Control-Flow Types. |
| `DomChildren` | **type** · `DomChild` | TypeScript type alias for `DomChildren` in DOM Builder, Props & Control-Flow Types. |
| `DomPrimitive` | **type** · `Node \| string \| number \| boolean \| null \| undefined` | TypeScript type alias for `DomPrimitive` in DOM Builder, Props & Control-Flow Types. |
| `DynamicInputProps` | **type** · `InputCommonProps & { readonly type: MaybeAccessor<InputType>; readonly bind?: never; readonly value?: MaybeAccessor<str…` | Typed HTML/SVG element props or attribute type helper for `DynamicInputProps`. |
| `DynamicPrefixedHelpers` | **type** · `{ readonly [K in 'Aria${Capitalize<string>}']: (value: MaybeAccessor<string \| number \| boolean \| null \| undefined>) =>…` | TypeScript type alias for `DynamicPrefixedHelpers` in DOM Builder, Props & Control-Flow Types. |
| `ElementForTag` | **type** · `<TTag> = TTag extends keyof HTMLElementTagNameMap ? HTMLElementTagNameMap[TTag] : TTag extends keyof SVGElementTagNameMap ? SVGE…` | TypeScript type alias for `ElementForTag` in DOM Builder, Props & Control-Flow Types. |
| `ElementProps` | **type** · `<TTag> = TTag extends "input" ? InputElementProps : TTag extends "select" ? SelectElementProps : TTag extends "textarea" ? Texta…` | Typed HTML/SVG element props or attribute type helper for `ElementProps`. |
| `EnterKeyHint` | **type** · `"enter" \| "done" \| "go" \| "next" \| "previous" \| "search" \| "send" \| (string & {})` | TypeScript type alias for `EnterKeyHint` in DOM Builder, Props & Control-Flow Types. |
| `ErrorBoundaryContext` | **interface** · `{ error, reset }` | Execution context passed to `ErrorBoundary` callbacks. |
| `EventProps` | **interface** · `<El> extends BaseEventProps<El> { onInput?, onChange? }` | Typed HTML/SVG element props or attribute type helper for `EventProps`. |
| `ForArrayKeyedOptions` | **interface** · `<T> { keyed, render, fallback? }` | Configuration options interface for `ForArrayKeyed`. |
| `ForArrayKeyedTemplateDirectOptions` | **interface** · `<T> { keyed, template, mapProps?, fallback? }` | Configuration options interface for `ForArrayKeyedTemplateDirect`. |
| `ForArrayKeyedTemplateMappedOptions` | **interface** · `<T, P> { keyed, template, mapProps, fallback? }` | Configuration options interface for `ForArrayKeyedTemplateMapped`. |
| `ForArrayKeyedTemplateOptions` | **type** · `<T, P> = ForArrayKeyedTemplateDirectOptions<T> \| ForArrayKeyedTemplateMappedOptions<T, P>` | Configuration options interface for `ForArrayKeyedTemplate`. |
| `ForArrayPositionalOptions` | **interface** · `<T> { keyed, render, fallback? }` | Configuration options interface for `ForArrayPositional`. |
| `ForArrayPositionalTemplateDirectOptions` | **interface** · `<T> { keyed, template, mapProps?, fallback? }` | Configuration options interface for `ForArrayPositionalTemplateDirect`. |
| `ForArrayPositionalTemplateMappedOptions` | **interface** · `<T, P> { keyed, template, mapProps, fallback? }` | Configuration options interface for `ForArrayPositionalTemplateMapped`. |
| `ForArrayPositionalTemplateOptions` | **type** · `<T, P> = ForArrayPositionalTemplateDirectOptions… \| ForArrayPositionalTemplateMappedOptions…` | Configuration options interface for `ForArrayPositionalTemplate`. |
| `ForArrayTemplateOptions` | **type** · `<T, P> = ForArrayKeyedTemplateOptions<T, P> \| ForArrayPositionalTemplateOptions<T, P> \| ForArrayValueTemplateOptions<T, P>` | Configuration options interface for `ForArrayTemplate`. |
| `ForArrayValueOptions` | **interface** · `<T> { keyed?, render, fallback? }` | Configuration options interface for `ForArrayValue`. |
| `ForArrayValueTemplateDirectOptions` | **interface** · `<T> { keyed?, template, mapProps?, fallback? }` | Configuration options interface for `ForArrayValueTemplateDirect`. |
| `ForArrayValueTemplateMappedOptions` | **interface** · `<T, P> { keyed?, template, mapProps, fallback? }` | Configuration options interface for `ForArrayValueTemplateMapped`. |
| `ForArrayValueTemplateOptions` | **type** · `<T, P> = ForArrayValueTemplateDirectOptions<T> \| ForArrayValueTemplateMappedOptions<T, P>` | Configuration options interface for `ForArrayValueTemplate`. |
| `ForLiveOptions` | **interface** · `<A, E, TKey, TTag, TItemTag> { tag?, itemTag?, attrs?, itemAttrs?, loading?, empty?, … (+4) }` | Configuration options interface for `ForLive`. |
| `ForLiveTemplateDirectOptions` | **interface** · `<A, E, TTag> { tag?, attrs?, loading?, empty?, onInitial?, onFailure?, … (+3) }` | Configuration options interface for `ForLiveTemplateDirect`. |
| `ForLiveTemplateMappedOptions` | **interface** · `<A, P, E, TKey, TTag> { tag?, attrs?, loading?, empty?, onInitial?, onFailure?, … (+3) }` | Configuration options interface for `ForLiveTemplateMapped`. |
| `ForLiveTemplateOptions` | **type** · `<A, P, E, TKey, TTag> = ForLiveTemplateDirectOptions<A, E, TTag> \| ForLiveTemplateMappedOptions<A, P, E, T…` | Configuration options interface for `ForLiveTemplate`. |
| `FormMethod` | **type** · `"get" \| "post" \| "dialog" \| (string & {})` | TypeScript type alias for `FormMethod` in DOM Builder, Props & Control-Flow Types. |
| `GlobalElementProps` | **interface** · `<El> { nodeType?, class?, style?, id?, title?, role?, … (+22) }` | Typed HTML/SVG element props or attribute type helper for `GlobalElementProps`. |
| `HtmlElementSpecificPropsMap` | **interface** · `{ a, area, audio, base, blockquote, button, … (+33) }` | TypeScript interface for `HtmlElementSpecificPropsMap` in DOM Builder, Props & Control-Flow Types. |
| `HtmlTagBuilders` | **type** · `{ readonly [K in keyof HTMLElementTagNameMap]: TagBuilder<HTMLElementTagNameMap[K], K> }` | TypeScript type alias for `HtmlTagBuilders` in DOM Builder, Props & Control-Flow Types. |
| `InputAttributeProps` | **interface** · `{ name?, placeholder?, disabled?, readonly?, readOnly?, required?, … (+20) }` | Typed HTML/SVG element props or attribute type helper for `InputAttributeProps`. |
| `InputCommonProps` | **type** · `GlobalElementProps<HTMLInputElement> & BaseEventProps<HTMLInputElement> & AriaDataProps & InputAttributeProps` | Typed HTML/SVG element props or attribute type helper for `InputCommonProps`. |
| `InputElementProps` | **type** · `CheckboxInputProps \| TextInputProps \| DynamicInputProps` | Typed HTML/SVG element props or attribute type helper for `InputElementProps`. |
| `InputMode` | **type** · `"none" \| "text" \| "decimal" \| "numeric" \| "tel" \| "search" \| "email" \| "url" \| (string & {})` | TypeScript type alias for `InputMode` in DOM Builder, Props & Control-Flow Types. |
| `InputTagBuilder` | **type** · `{ () => HTMLInputElement, (attrs: AttrsInput) => HTMLInputElement, (props: CheckboxInputProps) => HTMLInputElement, (props: TextI…` | TypeScript type alias for `InputTagBuilder` in DOM Builder, Props & Control-Flow Types. |
| `InputType` | **type** · `NonBooleanInputType \| "checkbox" \| "radio" \| (string & {})` | TypeScript type alias for `InputType` in DOM Builder, Props & Control-Flow Types. |
| `KeyedListOptions` | **interface** · `<A, E, TTag> { tag?, attrs?, render, loading?, empty?, disposeStream? }` | Configuration options interface for `KeyedList`. |
| `KnownAttrHelpers` | **interface** · `{ Class(), Class(), Style(), Key(), Ref(), Value(), … (+61) }` | TypeScript interface for `KnownAttrHelpers` in DOM Builder, Props & Control-Flow Types. |
| `LinkTarget` | **type** · `"_self" \| "_blank" \| "_parent" \| "_top" \| (string & {})` | TypeScript type alias for `LinkTarget` in DOM Builder, Props & Control-Flow Types. |
| `LiveValueLike` | **interface** · `<T> { get(), subscribe() }` | Structural duck-typed interface matching `LiveValue` without a hard runtime dependency. |
| `MatchEntryOptions` | **interface** · `<A, E> { onSuccess, onInitial?, onFailure? }` | Configuration options interface for `MatchEntry`. |
| `MatchErrorHandlers` | **interface** · `{ IvmAuthError?, IvmValidationError?, IvmNotFoundError?, IvmConflictError?, IvmOfflineError?, IvmHydrationError?, … (+1) }` | TypeScript interface for `MatchErrorHandlers` in DOM Builder, Props & Control-Flow Types. |
| `MatchOneOptions` | **interface** · `<A, E> extends MatchEntryOptions<A, E> { key?, onEmpty? }` | Configuration options interface for `MatchOne`. |
| `MatchTagHandlers` | **type** · `<U> = { readonly [K in U["_tag"]]: (value: Accessor<Extract<U, { readonly _tag: K }>>) => DomChild }` | TypeScript type alias for `MatchTagHandlers` in DOM Builder, Props & Control-Flow Types. |
| `MatchTagHandlersWithWildcard` | **type** · `<U> = Partial<MatchTagHandlers<U>> & { readonly _: (value: Accessor<U>) => DomChild }` | TypeScript type alias for `MatchTagHandlersWithWildcard` in DOM Builder, Props & Control-Flow Types. |
| `MaybeAccessor` | **type** · `<T> = T \| (() => T)` | TypeScript type alias for `MaybeAccessor` in DOM Builder, Props & Control-Flow Types. |
| `NonBooleanInputType` | **type** · `"button" \| "color" \| "date" \| "datetime-local" \| "email" \| "file" \| "hidden" \| "image" \| "month" \| "number" \| "password" \| "range…` | TypeScript type alias for `NonBooleanInputType` in DOM Builder, Props & Control-Flow Types. |
| `PopoverMode` | **type** · `"auto" \| "manual" \| boolean \| (string & {})` | TypeScript type alias for `PopoverMode` in DOM Builder, Props & Control-Flow Types. |
| `ReactiveStream` | **interface** · `<A, E> { keys, count, rows, get() }` | TypeScript interface for `ReactiveStream` in DOM Builder, Props & Control-Flow Types. |
| `RepeatOptions` | **interface** · `{ count, from?, render, fallback? }` | Configuration options interface for `Repeat`. |
| `RowLens` | **interface** · `<A, E> { () => A \| undefined, value, entry, exists, loading, dispose() }` | Reactive single-row lens over any resolved TanStack DB `Collection`, `MountedView`, or `LiveStream` (`row(source, keyOrAccessor)`). |
| `SelectAttributeProps` | **interface** · `{ name?, disabled?, required?, multiple?, size?, autocomplete?, … (+2) }` | Typed HTML/SVG element props or attribute type helper for `SelectAttributeProps`. |
| `SelectBaseProps` | **type** · `GlobalElementProps<HTMLSelectElement> & BaseEventProps<HTMLSelectElement> & AriaDataProps & SelectAttributeProps` | Typed HTML/SVG element props or attribute type helper for `SelectBaseProps`. |
| `SelectBoundProps` | **type** · `<V> = SelectBaseProps & { readonly bind: WritableField<V>; readonly value?: never; readonly onChange?: never; readonly onInpu…` | Typed HTML/SVG element props or attribute type helper for `SelectBoundProps`. |
| `SelectElementProps` | **type** · `<V> = SelectBoundProps<V> \| SelectUnboundProps` | Typed HTML/SVG element props or attribute type helper for `SelectElementProps`. |
| `SelectTagBuilder` | **type** · `{ () => HTMLSelectElement, (attrs: AttrsInput) => HTMLSelectElement, (attrs: AttrsInput, ...children: readonly DomChild[]) => HTM…` | TypeScript type alias for `SelectTagBuilder` in DOM Builder, Props & Control-Flow Types. |
| `SelectUnboundProps` | **type** · `SelectBaseProps & { readonly bind?: never; readonly value?: MaybeAccessor<string \| number \| null \| undefined>; readonly…` | Typed HTML/SVG element props or attribute type helper for `SelectUnboundProps`. |
| `ShowKeyedOptions` | **interface** · `<T> { when, keyed, render, fallback? }` | Configuration options interface for `ShowKeyed`. |
| `ShowRetainedOptions` | **interface** · `<T> { when, keyed?, render, fallback? }` | Configuration options interface for `ShowRetained`. |
| `StandardTagBuilder` | **type** · `<El, TTag> = { () => El, (attrs: AttrsInput) => El, (attrs: AttrsInput, ...children: readonly DomChild[]) => El, (props: ElementP…` | TypeScript type alias for `StandardTagBuilder` in DOM Builder, Props & Control-Flow Types. |
| `StreamOrView` | **type** · `<A, E> = BaseStreamOrView<A, E> \| (() => BaseStreamOrView<A, E>)` | TypeScript type alias for `StreamOrView` in DOM Builder, Props & Control-Flow Types. |
| `StyleObject` | **type** · `Partial<Omit<CSSStyleDeclaration, "length" \| "parentRule" \| "getPropertyPriority" \| "getPropertyValue" \| "item" \| "remo…` | TypeScript type alias for `StyleObject` in DOM Builder, Props & Control-Flow Types. |
| `SvgOnlyTagName` | **type** · `Exclude<keyof SVGElementTagNameMap, keyof HTMLElementTagNameMap>` | TypeScript type alias for `SvgOnlyTagName` in DOM Builder, Props & Control-Flow Types. |
| `SvgPresentationProps` | **interface** · `{ viewBox?, preserveAspectRatio?, xmlns?, width?, height?, d?, … (+69) }` | Typed HTML/SVG element props or attribute type helper for `SvgPresentationProps`. |
| `SvgTagBuilders` | **type** · `{ readonly [K in SvgOnlyTagName]: TagBuilder<SVGElementTagNameMap[K], K> }` | TypeScript type alias for `SvgTagBuilders` in DOM Builder, Props & Control-Flow Types. |
| `SwitchMatchBranch` | **interface** · `<T> { when, render }` | TypeScript interface for `SwitchMatchBranch` in DOM Builder, Props & Control-Flow Types. |
| `TagAttrsInput` | **type** · `<TTag> = AttrsInput \| ElementProps<TTag>` | TypeScript type alias for `TagAttrsInput` in DOM Builder, Props & Control-Flow Types. |
| `TagBuilder` | **type** · `<El, TTag> = TTag extends "input" ? InputTagBuilder : TTag extends "select" ? SelectTagBuilder : TTag extends VoidHtmlTagName ? V…` | TypeScript type alias for `TagBuilder` in DOM Builder, Props & Control-Flow Types. |
| `TargetedEvent` | **type** · `<E, El> = Omit<E, "currentTarget"> & { readonly currentTarget: El }` | Structured observability/lifecycle event payload for dom builder, props & control-flow types. |
| `TextareaAttributeProps` | **interface** · `{ name?, placeholder?, disabled?, readonly?, readOnly?, required?, … (+10) }` | Typed HTML/SVG element props or attribute type helper for `TextareaAttributeProps`. |
| `TextareaBaseProps` | **type** · `GlobalElementProps<HTMLTextAreaElement> & BaseEventProps<HTMLTextAreaElement> & AriaDataProps & TextareaAttributeProps` | Typed HTML/SVG element props or attribute type helper for `TextareaBaseProps`. |
| `TextareaElementProps` | **type** · `(TextareaBaseProps & { readonly bind: W… \| (TextareaBaseProps & { readonly bind?:…` | Typed HTML/SVG element props or attribute type helper for `TextareaElementProps`. |
| `TextInputProps` | **type** · `(InputCommonProps & { readonly type?: N… \| (InputCommonProps & { readonly type?: N…` | Typed HTML/SVG element props or attribute type helper for `TextInputProps`. |
| `Truthy` | **type** · `<T> = Exclude<NonNullable<T>, false \| "" \| 0>` | TypeScript type alias for `Truthy` in DOM Builder, Props & Control-Flow Types. |
| `VoidHtmlTagName` | **type** · `"area" \| "base" \| "br" \| "col" \| "embed" \| "hr" \| "img" \| "input" \| "link" \| "meta" \| "param" \| "source" \| "track" \| "wbr"` | TypeScript type alias for `VoidHtmlTagName` in DOM Builder, Props & Control-Flow Types. |
| `VoidTagBuilder` | **type** · `<El, TTag> = { () => El, (attrs: AttrsInput) => El, (props: ElementProps<TTag>) => El }` | TypeScript type alias for `VoidTagBuilder` in DOM Builder, Props & Control-Flow Types. |

### Core `h` Proxy, Control Flow, `row()` Lens & Mounting

| Symbol | Kind / Signature | Description |
|---|---|---|
| `effect` | **function** · `(fn: () => void \| (() => void)) => () => void` | Runs an auto-tracked reactive side effect over UIVM values (`SingletonHandle`, `LiveValue`, `LiveStream`, `client.status`, `router.current`) and SolidJS 2.0 signa… |
| `hydrate` | **function** · `(container: Element \| string, root: Node \| (() => Node)) => MountHandle` | Hydrates a server-rendered container: activates the hydration cursor so `CompiledTemplate`s and `h.for` lists adopt existing SSR DOM nodes in-place (`hydratedEl =… |
| `mount` | **function** · `(container: Element \| string, root: Node \| (() => Node), options?: MountOptions) => MountHandle` | Mounts a DOM node or factory into a container under a SolidJS 2.0 root owner and returns a disposable `MountHandle`. |
| `mountChildAtAnchor` | **function** · `(anchor: Comment, read: () => DomChild, hydrationRange?: TemplateHydrationRange) => void` | Template Engine v2 helper mounting a reactive `DomChild` slot at a comment anchor node. |
| `mountShowAtAnchor` | **function** · `<T>(anchor: Comment, condition: Accessor<T \| null \| undefined \| false \| "…, render: (value: any) => DomChild, fallback?: () => Do…` | Template Engine v2 helper mounting a conditional `slot.show(...)` structural region at a comment anchor. |
| `mountSurface` | **function** · `<Req, Props>(container: Element \| string, surface: SurfaceLike<Req, Props>, client: unknown, options?: { readonly props?: Props;…` | Resolves a `Surface`'s declared requirements (`views`, `writes`, `state`, `services`), mounts its rendered DOM into `container`, and disposes (or parks in BFCache… |
| `mountTemplateForAnchor` | **function** · `(anchor: Comment, sourceFn: () => any, opts: TemplateForAnchorOptions, props: any, hydrationRange?: TemplateHydrationRange) => vo…` | Template Engine v2 helper mounting a keyed/live `slot.for(...)` list region at a comment anchor. |
| `normalizeAttrsInput` | **function** · `(tag: string, input: TagAttrsInput<any> \| Record<string, unkno…) => AttrDescriptor[]` | Normalizes either a descriptor `AttrsInput` or a typed plain props object into an ordered list of `AttrDescriptor`s, enforcing single-owner conflict detection acr… |
| `onCleanup` | **function** · `(fn: () => void) => void` | Registers a cleanup callback on the active Solid owner (no-op if called outside an owner). |
| `row` | **function** · `<A, TKey>(collection: CollectionLike<A, TKey>, keyOrAccessor: TKey \| undefined \| Accessor<TKey \| undefi…) => RowLens<A, unknown>…` | Reactive single-row lens over any resolved TanStack DB `Collection`, `MountedView`, or `LiveStream`. |
| `runDomEffect` | **function** · `<T>(compute: () => T, apply: (next: T) => void \| (() => void)) => void` | Internal helper: uses `createRenderEffect` during Node SSR (since Solid 2.0 server skips `createEffect` apply) and `createEffect` in the browser. |
| `serializeTemplateForSsr` | **function** · `(source: unknown, opts: TemplateForAnchorOptions, props: any) => string` | Template Engine v2 SSR helper serializing a `slot.for(...)` structural region to HTML string. |
| `useStream` | **function** · `<A, E>(source: StreamOrView<A, E>) => ReactiveStream<A, E>` | Bridges any UIVM `MountedView` or `LiveStream` (including nested `include()` child streams) into reactive `keys`, `count`, `rows`, and `get(key)` readers that aut… |
| `useValue` | **function** · `<T>(source: LiveValueLike<T>) => Accessor<T>` | Bridges any UIVM `LiveValue<T>` (`SingletonHandle<State>`, `mounted.count`, `mounted.one`) into a fine-grained reactive SolidJS 2.0 accessor. |
| `activeKeyedListCount` | **const** · `() => number` | Global count of mounted keyed lists (for leak checks in tests). |
| `h` | **const** · `Html` | Strictly typed SolidJS 2.0 HTML/SVG tag builder proxy supporting props-object + variadic children, descriptor arrays, control flow (`h.for`, `h.show`, `h.switch`, `h.matchTag`), and form/filter helpers. |
| `hasAccessor` | **const** · `(value: unknown) => boolean` | Returns `true` if an attribute/value input contains a reactive accessor function. |
| `hasHMethod` | **const** · `(k: string) => boolean` | Returns `true` if a property name is a built-in helper method on the `h` proxy. |
| `isAttrDescriptor` | **const** · `(value: unknown) => value is AttrDescriptor` | Type guard checking whether a value is a branded `AttrDescriptor`. |
| `isPropsObject` | **const** · `(v: unknown) => v is Record<string, unknown>` | Type guard checking whether a first-position tag argument is a plain HTML props object. |
| `isShowTruthy` | **const** · `<T>(v: T \| null \| undefined \| false \| "") => v is NonNullable<T>` | Tests `h.show` truthiness (admits `0`; rejects only `null`, `undefined`, `false`, and `""`). |
| `Html` | **type** · `BaseHtml` | TypeScript type alias for `Html` in Core `h` Proxy, Control Flow, `row()` Lens & Mounting. |
| `MountHandle` | **interface** · `{ container, root, unmount(), stats() }` | Live handle returned by `Mount` with reactive state and cleanup controls. |
| `MountOptions` | **interface** · `{ replace? }` | Configuration options interface for `Mount`. |
| `SurfaceDisposeOptionsLike` | **interface** · `{ parkMs?, maxParked? }` | Structural duck-typed interface matching `SurfaceDisposeOptions` without a hard runtime dependency. |
| `SurfaceLike` | **interface** · `<Req, Props> { resolve(), render() }` | Structural duck-typed interface matching `Surface` without a hard runtime dependency. |
| `SurfaceMountHandle` | **interface** · `<Req> extends MountHandle { req, unmount() }` | Live handle returned by `SurfaceMount` with reactive state and cleanup controls. |
| `TemplateForAnchorOptions` | **interface** · `{ render, mapProps?, empty?, loading?, keyed?, disposeStream? }` | Configuration options interface for `TemplateForAnchor`. |
| `TemplateHydrationRange` | **interface** · `{ start, end }` | TypeScript interface for `TemplateHydrationRange` in Core `h` Proxy, Control Flow, `row()` Lens & Mounting. |

### Lifecycle, Head, Dialogs & Hotkeys

| Symbol | Kind / Signature | Description |
|---|---|---|
| `bindHotkeys` | **function** · `(bindings: HotkeyMap, options?: BindHotkeysOptions) => () => void` | Registers global/scoped keyboard shortcuts and 2-key chords (SSR-safe, auto-cleaned on Solid owner disposal). |
| `withHotkeysGate` | **function** · `<T>(gate: () => boolean, fn: () => T) => T` | Scopes `bindHotkeys` calls inside `fn` behind a reactive active-gate predicate (used by `routerOutlet` to keep offscreen staged surfaces inactive until committed). |
| `createDialog` | **function** · `(options: DialogOptions) => Node` | Renders an accessible portal modal dialog (`role="dialog"`, focus trap, LIFO Escape stack, focus restoration). |
| `useHead` | **function** · `(input: HeadDescriptor \| (() => HeadDescriptor)) => () => void` | Registers document `<head>` metadata (`<title>`, `<meta>`, `<link>`) isomorphically. |
| `BindHotkeysOptions` | **interface** · `{ target?, allowInInputs?, preventDefault?, allowRepeat?, repeatIntervalMs?, chordTimeoutMs?, … (+2) }` | Configuration options interface for `BindHotkeys`. |
| `HeadDescriptor` | **interface** · `{ title?, titleTemplate?, meta?, links? }` | TypeScript interface for `HeadDescriptor` in Lifecycle, Head, Dialogs & Hotkeys. *(also in `/router`, `/ssr`)* |
| `HeadLinkTag` | **interface** · `{ rel, href, type? }` | TypeScript interface for `HeadLinkTag` in Lifecycle, Head, Dialogs & Hotkeys. *(also in `/router`, `/ssr`)* |
| `HeadMetaTag` | **interface** · `{ name?, property?, httpEquiv?, content }` | TypeScript interface for `HeadMetaTag` in Lifecycle, Head, Dialogs & Hotkeys. *(also in `/router`, `/ssr`)* |
| `HotkeyBinding` | **interface** · `{ handler, allowInInputs?, preventDefault?, allowRepeat?, repeatIntervalMs? }` | TypeScript interface for `HotkeyBinding` in Lifecycle, Head, Dialogs & Hotkeys. |
| `HotkeyHandler` | **type** · `(event: KeyboardEvent) => void` | TypeScript type alias for `HotkeyHandler` in Lifecycle, Head, Dialogs & Hotkeys. |
| `HotkeyMap` | **type** · `Readonly<Record<string, HotkeyHandler \| HotkeyBinding \| undefined>>` | TypeScript type alias for `HotkeyMap` in Lifecycle, Head, Dialogs & Hotkeys. |

### Draft Forms, Transaction State & Surface Outlets

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createDraft` | **function** · `<State>(singleton: DraftSingletonLike<State>, options?: DraftOptions<State>) => DraftHandle<State>` | Turns any UIVM `SingletonHandle<State>` into a type-safe, schema-validated staged form draft (`draft()`, `draft.field("title")`, `draft.select("priority")`, `draf… |
| `createSurfaceOutlet` | **function** · `<Route>(container: Element, route: Accessor<Route>, resolveSurface: (current: Route) => { readonly surface: S…, client: unknown,…` | Zero-flicker surface outlet: mounts the next `Surface` into an off-DOM staging container first so hydrated/preloaded rows are rendered before atomically swapping… |
| `createTxState` | **function** · `(options?: TxStateOptions) => TxState` | Reactive SolidJS 2.0 tracker for `@doeixd/uivm` transactions (`TxResult`). |
| `BoundWriteHandleLike` | **interface** · `<Row, T> { table, insert(), patch() }` | Structural duck-typed interface matching `BoundWriteHandle` without a hard runtime dependency. |
| `ConflictDetails` | **interface** · `{ message, table?, key?, expectedVersion?, actualVersion?, currentRow? }` | TypeScript interface for `ConflictDetails` in Draft Forms, Transaction State & Surface Outlets. |
| `DraftHandle` | **interface** · `<State> { () => Readonly<State>, get(), set(), reset(), isDirty(), dirtyFields(), … (+11) }` | Live handle returned by `Draft` with reactive state and cleanup controls. |
| `DraftOptions` | **interface** · `<State> extends TxStateOptions { initial? }` | Configuration options interface for `Draft`. |
| `DraftSingletonLike` | **interface** · `<State> { () => Readonly<State>, get(), set(), replace?() }` | Structural duck-typed interface matching `DraftSingleton` without a hard runtime dependency. |
| `DraftTableLike` | **interface** · `<Row> {}` | Structural duck-typed interface matching `DraftTable` without a hard runtime dependency. |
| `SurfaceOutletHandle` | **interface** · `{ isTransitioning, dispose() }` | Live handle returned by `SurfaceOutlet` with reactive state and cleanup controls. |
| `SurfaceOutletOptions` | **interface** · `<Route> { resetScroll?, services?, key? }` | Configuration options interface for `SurfaceOutlet`. |
| `TxFieldOptions` | **interface** · `<TValue> { trim?, parse?, on?, debounceMs?, label?, ariaInvalid? }` | Configuration options interface for `TxField`. |
| `TxState` | **interface** · `{ pending, pendingCount, status, error, errorMessage, fieldErrors, … (+9) }` | TypeScript interface for `TxState` in Draft Forms, Transaction State & Surface Outlets. |
| `TxStateOptions` | **interface** · `{ onSuccess?, onError? }` | Configuration options interface for `TxState`. |

### SolidJS 2.0 Scheduler & Reactivity Helpers

| Symbol | Kind / Signature | Description |
|---|---|---|
| `flush` | **function** · `() => void (+1 overloads)` | Synchronously flushes pending SolidJS 2.0 split-phase reactive effects (essential before sync DOM assertions in tests). |
| `untrack` | **function** · `<T>(fn: () => T, strictReadLabel?: string \| false) => T` | Reads SolidJS 2.0 signals without establishing a reactive dependency in the current computation. |

### Template Engine v2 Runtime & Hydration Primitives

| Symbol | Kind / Signature | Description |
|---|---|---|
| `_$insert` | **function** · `(parent: Node, accessor: DomChild \| (() => DomChild), marker?: Node \| null) => Node` | Template Engine v2 runtime helper: mounts and updates a dynamic child or control-flow region at a comment anchor marker. |
| `_$spread` | **function** · `(el: Element, input: Record<string, unknown> \| (() => Record<s…) => void` | Template Engine v2 runtime helper: applies static or reactive spread props onto an element. |
| `_$ssr` | **function** · `(chunks: readonly string[], ...vals: unknown[]) => SsrHtmlNode` | Template Engine v2 SSR fast-path helper: builds a tagged `SsrHtmlNode` string chunk directly without constructing DOM nodes. |
| `adoptTemplateRoot` | **function** · `(expectedTag: string, templateName?: string) => Element \| null` | Adopts the next matching SSR DOM root element from the active `HydrationCursor` during hydration. |
| `createHtmlTemplate` | **function** · `(html: string, options?: HtmlTemplateOptions, initSkeleton?: (root: Node, doc: Document) => void) => HtmlTemplateFactory` | Compiles an HTML string into a per-document cached `<template>.innerHTML` clone factory (`HtmlTemplateFactory`). |
| `delegateEvent` | **function** · `(el: Element, eventName: string, handler: EventHandler) => () => void` | Structured observability/lifecycle event payload for template engine v2 runtime & hydration primitives. |
| `walkTemplateNodes` | **function** · `(root: Node, ops: readonly number[], slotCount?: number) => Node[]` | Walks a cloned template root with flat walker bytecode (`WALK_*`) to capture dynamic DOM nodes in one pass. |
| `withHydrationCursor` | **function** · `<T>(container: Element, fn: (cursor: HydrationCursor) => T, start?: Node \| null, endBoundary?: Node \| null) => T` | Executes a callback with an active `HydrationCursor` scoped to a container for zero-flash DOM adoption. |
| `_$delegateEvent` | **const** · `typeof delegateEvent` | Template Engine v2 runtime helper: attaches a delegated event handler on the document/detached root for common bubbling events. |
| `_$escape` | **const** · `(s: string) => string` | Template Engine v2 SSR helper: HTML-escapes text content. |
| `_$escapeAttr` | **const** · `(s: string) => string` | Template Engine v2 SSR helper: HTML-escapes attribute values. |
| `_$hydrateAdopt` | **const** · `typeof adoptTemplateRoot` | Template Engine v2 hydration helper: adopts the next existing SSR DOM root element at the active `HydrationCursor`. |
| `_$setAttr` | **const** · `typeof applyAttrValue` | Template Engine v2 runtime helper: applies or removes an HTML/SVG attribute on an element. |
| `_$setClass` | **const** · `(el: Element, v: unknown) => void` | Template Engine v2 runtime helper: applies a normalized `ClassValue` string/map/array to an element. |
| `_$setProp` | **const** · `typeof applyPropValue` | Template Engine v2 runtime helper: sets a DOM property guarded by `el[name] !== next`. |
| `_$setStyle` | **const** · `(el: Element, v: StyleObject \| string \| null \| undefined, prev?: Set<string>) => Set<string>` | Template Engine v2 runtime helper: diffs and applies inline style / CSS variable updates on an element. |
| `_$setText` | **const** · `(n: Text, v: unknown) => void` | Template Engine v2 runtime helper: updates a `Text` node's `data` in place when the value changes. |
| `_$template` | **const** · `typeof createHtmlTemplate` | Template Engine v2 runtime helper: parses & caches a `<template>.innerHTML` DOM skeleton per `(html, document, generation)`. |
| `_$walk` | **const** · `typeof walkTemplateNodes` | Template Engine v2 runtime helper: executes a flat bytecode walk (`WALK_FIRST`/`WALK_NEXT`/`WALK_PARENT`/`WALK_CAPTURE`) to capture dynamic slot nodes in one pass. |
| `createSsrHtmlChunk` | **const** · `(html: string) => SsrHtmlNode` | Wraps a pre-escaped HTML string in a branded `SsrHtmlNode` chunk for Template Engine v2 SSR fast-path. |
| `escapeHtmlAttr` | **const** · `(s: string) => string` | HTML-escapes an attribute value string for Template Engine v2 SSR. |
| `escapeHtmlText` | **const** · `(s: string) => string` | HTML-escapes a text node string for Template Engine v2 SSR. |
| `getHydrationCursor` | **const** · `() => HydrationCursor \| undefined` | Returns the active `HydrationCursor` during `hydrate()`, or `undefined` outside hydration. |
| `getTemplateGeneration` | **const** · `() => number` | Returns the current global Template Engine v2 cache generation number. |
| `invalidateTemplateCache` | **const** · `() => number` | Bumps the Template Engine v2 cache generation so subsequent renders re-parse templates (useful for HMR/tests). |
| `isSsrHtmlChunk` | **const** · `(v: unknown) => v is SsrHtmlNode` | Type guard checking whether a value is a branded Template Engine v2 `SsrHtmlNode`. |
| `SSR_TEMPLATE_BRAND` | **const** · `unique symbol` | Internal unique symbol marker used for branding/identifying `ssr template brand`. |
| `WALK_CAPTURE` | **const** · `3` | Template walker opcode (`3`): push current node into the captured slots array. *(also in `/solid-compiler`)* |
| `WALK_FIRST` | **const** · `0` | Template walker opcode (`0`): move cursor to `node.firstChild`. *(also in `/solid-compiler`)* |
| `WALK_NEXT` | **const** · `1` | Template walker opcode (`1`): move cursor to `node.nextSibling`. *(also in `/solid-compiler`)* |
| `WALK_PARENT` | **const** · `2` | Template walker opcode (`2`): move cursor to `node.parentNode`. *(also in `/solid-compiler`)* |
| `HtmlTemplateFactory` | **interface** · `{ (doc?: Document) => Node, html, options? }` | TypeScript interface for `HtmlTemplateFactory` in Template Engine v2 Runtime & Hydration Primitives. |
| `HtmlTemplateOptions` | **interface** · `{ svg?, wrapper? }` | Configuration options interface for `HtmlTemplate`. |
| `HtmlTemplateWrapper` | **type** · `"table" \| "tbody" \| "tr" \| "colgroup" \| "select"` | TypeScript type alias for `HtmlTemplateWrapper` in Template Engine v2 Runtime & Hydration Primitives. |
| `HydrationCursor` | **interface** · `{ container, parent, next, endBoundary, adoptedAny, mismatched }` | TypeScript interface for `HydrationCursor` in Template Engine v2 Runtime & Hydration Primitives. |
| `SsrHtmlNode` | **interface** · `{ nodeType, parentNode, childNodes, html, toHtml() }` | TypeScript interface for `SsrHtmlNode` in Template Engine v2 Runtime & Hydration Primitives. |

### Headless Form/Filter Renderers & `createAsyncView`

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createAsyncView` | **function** · `<RowType, E>(mountedView: AsyncMountedViewLike<RowType, E>, options: CreateAsyncViewOptions<"list">) => AsyncViewAccessor<readonl…` | Wraps an already-mounted UIVM view (`MountedView`-like) in a Solid 2.0 async accessor sharing the exact same subscription (zero extra mounts/cuts). |
| `defineControls` | **function** · `<R>(registry: R) => Readonly<R>` | Returns a frozen, typed control registry for `h.field` / `h.formFor`. |
| `renderField` | **function** · `<V>(field: FormFieldHandleLike<V>, options?: FieldRenderOptions) => HTMLDivElement` | Headless DOM renderer for a single `HeadlessField` (exposed as `h.field`). |
| `renderFilterBar` | **function** · `(filters: HeadlessFiltersLike, o?: FilterBarOptions) => HTMLDivElement` | Headless DOM renderer for a `HeadlessFilters` toolbar (exposed as `h.filterBar`). |
| `renderFormFor` | **function** · `(form: HeadlessFormLike, options?: FormForOptions) => HTMLFormElement` | Headless DOM renderer for a `HeadlessForm` (exposed as `h.formFor`). |
| `renderResetFilters` | **function** · `(filters: HeadlessFiltersLike, labelOrOptions?: string \| ResetFiltersOptions) => HTMLButtonElement` | Headless DOM renderer for a filter reset button (exposed as `h.resetFilters`). |
| `renderSearch` | **function** · `(field: FilterFieldHandleLike<string>, o?: SearchFieldOptions) => HTMLDivElement` | Headless DOM renderer for a debounced search filter input (exposed as `h.search`). |
| `renderSelectField` | **function** · `<V>(field: FilterFieldHandleLike<V>, o?: SelectFieldOptions) => HTMLDivElement` | Headless DOM renderer for a select filter/form field (exposed as `h.selectField`). |
| `renderSubmit` | **function** · `(form: HeadlessFormLike, labelOrOptions?: string \| SubmitButtonOptions) => HTMLButtonElement` | Headless DOM renderer for a form submit button with pending state (exposed as `h.submit`). |
| `AsyncMountedViewLike` | **interface** · `<RowType, E> { rows?, one?, loading?, values?(), first?(), dispose?() }` | Structural contract matching any `MountedView<RowType>` without importing `@doeixd/uivm-planner`. |
| `AsyncViewAccessor` | **interface** · `<T> { () => T, ready(), loading(), error() }` | TypeScript interface for `AsyncViewAccessor` in Headless Form/Filter Renderers & `createAsyncView`. |
| `ControlRenderer` | **type** · `<V> = (field: FormFieldHandleLike<V>, context: FieldControlRenderContext) => DomChild` | TypeScript type alias for `ControlRenderer` in Headless Form/Filter Renderers & `createAsyncView`. |
| `ControlsRegistry` | **interface** · `{ string?, text?, textarea?, number?, boolean?, checkbox?, … (+5) }` | TypeScript interface for `ControlsRegistry` in Headless Form/Filter Renderers & `createAsyncView`. |
| `CreateAsyncViewOptions` | **interface** · `<Mode> { mode?, suspend? }` | Configuration options interface for `CreateAsyncView`. |
| `FieldControlKindLike` | **type** · `"text" \| "string" \| "textarea" \| "number" \| "boolean" \| "checkbox" \| "enum" \| "select" \| "date" \| "relation" \| (string & {})` | Structural duck-typed interface matching `FieldControlKind` without a hard runtime dependency. |
| `FieldControlRenderContext` | **interface** · `{ id, errorId, name, attrs }` | Execution context passed to `FieldControlRender` callbacks. |
| `FieldRenderOptions` | **interface** · `{ controls?, class?, controlClass?, hideLabel? }` | Configuration options interface for `FieldRender`. |
| `FilterBarOptions` | **interface** · `{ class?, resetLabel?, showReset?, hideLabels?, role?, ariaLabel? }` | Configuration options interface for `FilterBar`. |
| `FilterFieldHandleLike` | **interface** · `<V> { name, label, urlKey?, placeholder?, allValue?, options, … (+3) }` | Structural duck-typed interface matching `FilterFieldHandle` without a hard runtime dependency. |
| `FormFieldHandleLike` | **interface** · `<V> { id, errorId, name, label, description?, placeholder?, … (+13) }` | Structural duck-typed interface matching `FormFieldHandle` without a hard runtime dependency. |
| `FormFieldOptionLike` | **interface** · `<V> { value, label }` | Structural duck-typed interface matching `FormFieldOption` without a hard runtime dependency. |
| `FormForOptions` | **interface** · `{ submitLabel?, pendingLabel?, controls?, class?, fieldClass?, submitClass?, … (+2) }` | Configuration options interface for `FormFor`. |
| `HeadlessFiltersLike` | **interface** · `{ def?, state?, isDefault?, fields, reset() }` | Structural duck-typed interface matching `HeadlessFilters` without a hard runtime dependency. |
| `HeadlessFormLike` | **interface** · `{ id, fields, pending, error, errors?, dirty?, … (+2) }` | Structural duck-typed interface matching `HeadlessForm` without a hard runtime dependency. |
| `HiddenContextInputLike` | **interface** · `{ type?, name, value }` | Structural duck-typed interface matching `HiddenContextInput` without a hard runtime dependency. |
| `ReactiveReadable` | **type** · `<T> = LiveValueLike<T> \| (() => T)` | TypeScript type alias for `ReactiveReadable` in Headless Form/Filter Renderers & `createAsyncView`. |
| `ResetFiltersOptions` | **interface** · `{ label?, class?, disableWhenDefault? }` | Configuration options interface for `ResetFilters`. |
| `SearchFieldOptions` | **interface** · `{ id?, label?, placeholder?, class?, inputClass?, hideLabel? }` | Configuration options interface for `SearchField`. |
| `SelectFieldOptions` | **interface** · `{ id?, label?, class?, selectClass?, hideLabel? }` | Configuration options interface for `SelectField`. |
| `SubmitButtonOptions` | **interface** · `{ label?, pendingLabel?, class?, disabled? }` | Configuration options interface for `SubmitButton`. |

### Components (`Component`), Templates (`Template`) & Passive Tracing

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createDevtoolsRecorder` | **function** · `(options?: DevtoolsRecorderOptions) => DevtoolsRecorder` | Creates a bounded, private-by-default DevTools recorder that tracks bindings, structural parent->child edges, compute/write counters, and field dependency sets wi… |
| `createTemplate` | **function** · `<P, R>(definition: TemplateDefinition<P>) => CompiledTemplate<P, R> (+1 overloads)` | Compiles a Template Engine v2 definition (`(t, slot) => ...`) into a hoisted `<template>` clone + linear walker + SSR string fast-path factory. |
| `defineComponent` | **function** · `<P, B, R>(body: ComponentBody<P, B, R>) => DefinedComponent<P, B, R> (+1 overloads)` | Defines a reusable higher-order DOM component with strictly lexical builder injection (zero mutable process-wide renderer global). |
| `trackFieldReads` | **function** · `<T>(accessor: () => T, onFieldRead?: (fieldPath: string) => void) => () => T` | Wraps a row/value accessor so field-level reads (`issue().title`, `issue().comments.keys().length`) are passively observed inside the single existing compute pass… |
| `withDevtools` | **function** · `<B>(baseBuilder: B, recorder: DevtoolsRecorderLike, options?: DevtoolsBuilderOptions) => B` | Decorates an `h` builder with passive single-pass WeakMap DOM attribution and field-read tracing. |
| `Component` | **const** · `ComponentNamespace` | Effect-style DOM component namespace (`Component.make`, `Component.Class`, `Component.is`) with lexical builder injection. |
| `Template` | **const** · `{ make, is, invalidate }` | Effect-style Template Engine v2 namespace (`Template.make`, `Template.is`, `Template.invalidate`). |
| `CompiledTemplate` | **interface** · `<P, R> { (props: P) => R, isTemplate, slotCount, templateName?, html, walkOps, … (+1) }` | TypeScript interface for `CompiledTemplate` in Components (`Component`), Templates (`Template`) & Passive Tracing. |
| `ComponentBody` | **type** · `<P, B, R> = (builder: B, props: P) => R` | TypeScript type alias for `ComponentBody` in Components (`Component`), Templates (`Template`) & Passive Tracing. |
| `ComponentClassBase` | **type** · `<P, B, R> = (abstract new () => ComponentClassInstance<P, B, R>) & { readonly __ivmComponent: true; readonly componentName: strin…` | TypeScript type alias for `ComponentClassBase` in Components (`Component`), Templates (`Template`) & Passive Tracing. |
| `ComponentClassInstance` | **interface** · `<P, B, R> { Props, render() }` | TypeScript interface for `ComponentClassInstance` in Components (`Component`), Templates (`Template`) & Passive Tracing. |
| `ComponentNamespace` | **interface** · `{ make(), make(), make(), Class(), is() }` | TypeScript interface for `ComponentNamespace` in Components (`Component`), Templates (`Template`) & Passive Tracing. |
| `DefinedComponent` | **interface** · `<P, B, R> { (...args: PropsArgs<P>) => R, componentName?, with(), with() }` | TypeScript interface for `DefinedComponent` in Components (`Component`), Templates (`Template`) & Passive Tracing. |
| `DevtoolsBuilderOptions` | **interface** · `{ componentName?, definitionId?, sourceSpan?, idPrefix? }` | Configuration options interface for `DevtoolsBuilder`. |
| `DevtoolsRecorder` | **interface** · `extends DevtoolsRecorderLike { bindings, edges, events, activeOwners, getBindingsByComponent(), getBindingsByOwner(), … (+4) }` | TypeScript interface for `DevtoolsRecorder` in Components (`Component`), Templates (`Template`) & Passive Tracing. |
| `DevtoolsRecorderLike` | **interface** · `{ recordBinding(), recordEdge(), recordCompute?(), recordDomWrite?(), disposeOwner() }` | Structural duck-typed interface matching `DevtoolsRecorder` without a hard runtime dependency. |
| `DevtoolsRecorderOptions` | **interface** · `{ maxEvents? }` | Configuration options interface for `DevtoolsRecorder`. |
| `DevtoolsTraceEvent` | **interface** · `{ type, bindingId, ownerId, componentName?, kind?, parentBindingId?, … (+4) }` | Structured observability/lifecycle event payload for components (`component`), templates (`template`) & passive tracing. |
| `StructuralEdge` | **interface** · `{ parentBindingId, childBindingId }` | TypeScript interface for `StructuralEdge` in Components (`Component`), Templates (`Template`) & Passive Tracing. |
| `TemplateAttrsInput` | **type** · `<P, El> = TemplateAttrValue<P, El>` | TypeScript type alias for `TemplateAttrsInput` in Components (`Component`), Templates (`Template`) & Passive Tracing. |
| `TemplateAttrSlot` | **interface** · `<P, El> { name?, accessor?, handler?, refCallback? }` | TypeScript interface for `TemplateAttrSlot` in Components (`Component`), Templates (`Template`) & Passive Tracing. |
| `TemplateAttrValue` | **type** · `<P, El> = TemplateAttrSlot<P, El> \| AttrDescriptor \| TemplateStaticProps \| false \| null \| undefined \| readonly TemplateAttrValue<…` | TypeScript type alias for `TemplateAttrValue` in Components (`Component`), Templates (`Template`) & Passive Tracing. |
| `TemplateBuilder` | **type** · `<P> = { readonly [K in keyof HTMLElementTagNameMap]: TemplateTagBuilder<P, HTMLElementTagNameMap[K]> } & { readonly [K in Svg…` | TypeScript type alias for `TemplateBuilder` in Components (`Component`), Templates (`Template`) & Passive Tracing. |
| `TemplateChild` | **type** · `<P> = TemplateElementNode<P> \| TemplateTextSlot<P> \| TemplateStructuralSlot<P> \| string \| number \| bigint \| boolean \| null \| unde…` | TypeScript type alias for `TemplateChild` in Components (`Component`), Templates (`Template`) & Passive Tracing. |
| `TemplateChildSlot` | **interface** · `<P> { accessor }` | TypeScript interface for `TemplateChildSlot` in Components (`Component`), Templates (`Template`) & Passive Tracing. |
| `TemplateDefinition` | **type** · `<P> = (t: TemplateBuilder<P>, slot: TemplateSlots<P>) => TemplateElementNode<P>` | TypeScript type alias for `TemplateDefinition` in Components (`Component`), Templates (`Template`) & Passive Tracing. |
| `TemplateElementNode` | **interface** · `<P> { tag }` | TypeScript interface for `TemplateElementNode` in Components (`Component`), Templates (`Template`) & Passive Tracing. |
| `TemplateForItem` | **type** · `<S> = S extends CollectionLike<infer Item, any> ? Item : S extends BaseStreamOrView<infer Item, any> ? Item : S extends reado…` | TypeScript type alias for `TemplateForItem` in Components (`Component`), Templates (`Template`) & Passive Tracing. |
| `TemplateForKey` | **type** · `<S, K> = S extends CollectionLike<any, infer TKey> ? TKey : S extends BaseStreamOrView<any, any> ? string : [K] extends [false]…` | TypeScript type alias for `TemplateForKey` in Components (`Component`), Templates (`Template`) & Passive Tracing. |
| `TemplateForRenderItem` | **type** · `<S, K> = S extends CollectionLike<infer Item, any> \| BaseStreamOrView<infer Item, any> ? Accessor<Item> : [K] extends [false] ?…` | TypeScript type alias for `TemplateForRenderItem` in Components (`Component`), Templates (`Template`) & Passive Tracing. |
| `TemplateForSlot` | **interface** · `<P, Item> { source, options }` | TypeScript interface for `TemplateForSlot` in Components (`Component`), Templates (`Template`) & Passive Tracing. |
| `TemplateForSlotOptions` | **interface** · `<Item, P> { render, mapProps?, empty?, loading?, keyed?, disposeStream? }` | Configuration options interface for `TemplateForSlot`. |
| `TemplateShowSlot` | **interface** · `<P, V> { when, render, fallback? }` | TypeScript interface for `TemplateShowSlot` in Components (`Component`), Templates (`Template`) & Passive Tracing. |
| `TemplateSlot` | **type** · `<P> = TemplateTextSlot<P> \| TemplateAttrSlot<P, any> \| TemplateStructuralSlot<P>` | TypeScript type alias for `TemplateSlot` in Components (`Component`), Templates (`Template`) & Passive Tracing. |
| `TemplateSlots` | **interface** · `<P> { text(), attr(), class(), style(), prop(), on(), … (+6) }` | TypeScript interface for `TemplateSlots` in Components (`Component`), Templates (`Template`) & Passive Tracing. |
| `TemplateStaticProps` | **type** · `{ class?, style?, attrs?, [key]: unknown }` | Typed HTML/SVG element props or attribute type helper for `TemplateStaticProps`. |
| `TemplateStructuralSlot` | **type** · `<P> = TemplateChildSlot<P> \| TemplateShowSlot<P, any> \| TemplateForSlot<P, any>` | TypeScript type alias for `TemplateStructuralSlot` in Components (`Component`), Templates (`Template`) & Passive Tracing. |
| `TemplateTagBuilder` | **type** · `<P, El> = { () => TemplateElementNode<P>, (attrs: TemplateAttrsInput<P, El>, ...children: readonly TemplateChild<P>[]) => Templat…` | TypeScript type alias for `TemplateTagBuilder` in Components (`Component`), Templates (`Template`) & Passive Tracing. |
| `TemplateTextSlot` | **interface** · `<P> { accessor }` | TypeScript interface for `TemplateTextSlot` in Components (`Component`), Templates (`Template`) & Passive Tracing. |

### WeakMap DOM Attribution

| Symbol | Kind / Signature | Description |
|---|---|---|
| `getDirectNodeAttribution` | **function** · `(node: Node \| null \| undefined) => DomBindingAttribution \| undefined` | Returns the direct attribution attached to `node`, without walking ancestors. |
| `getNodeAttribution` | **function** · `(node: Node \| null \| undefined) => DomBindingAttribution \| undefined` | Walks up the `parentNode` chain from `node` to find the nearest attributed `DomBindingAttribution` (linking any DOM node back to its component/binding). |
| `DomBindingAttribution` | **interface** · `{ componentName, bindingId, kind, tag?, attrName?, ownerId, … (+7) }` | TypeScript interface for `DomBindingAttribution` in WeakMap DOM Attribution. |
| `DomBindingKind` | **type** · `"element" \| "text" \| "attr" \| "prop" \| "class" \| "style" \| "child" \| "list" \| "branch" \| "component"` | Zero-dependency shared WeakMap store for DOM node attribution. |
| `SourceSpan` | **interface** · `{ file?, line?, column? }` | TypeScript interface for `SourceSpan` in WeakMap DOM Attribution. *(also in `/compiler`)* |

### Additional exports

| Symbol | Kind / Signature | Description |
|---|---|---|
| `_$prepareHydrate` | **Function** | `function _$prepareHydrate(root: Element): Element;` |
| `_$ssrChild` | **Variable** | `_$ssrChild: typeof serializeSsrChild` |
| `beginSsrHeadCapture` | **function** · `() => void` | Begins collecting `useHead` descriptors during a Node SSR render pass. *(also in `/dom`)* |
| `endSsrHeadCapture` | **function** · `() => HeadDescriptor[]` | Ends the active SSR head capture pass, restores previous state, and returns collected descriptors. *(also in `/dom`)* |
| `isSafeRowKey` | **Variable** | `isSafeRowKey: (k: string) => boolean` |
| `registerUnownedDisposer` | **Variable** | `registerUnownedDisposer: (node: Node, dispose: () => void) => void` |
| `serializeSsrChild` | **Function** | `function serializeSsrChild(c: unknown): string;` |

## `@doeixd/uivm/solid`

Solid 2 providers, `useView`, `useSurface`, and forms.

### Router-Free SolidJS 2.0 JSX Adapter

| Symbol | Kind / Signature | Description |
|---|---|---|
| `adaptMountedView` | **function** · `<Row>(mounted: SolidMountedViewLike<Row>, options?: { readonly ownsMounted?: boolean; readonl…) => SolidViewHandle<Row>` | Wraps an already-mounted `MountedView` into a reactive `SolidViewHandle<Row>` backed by the incremental keyed cell store (without re-mounting). |
| `createSolidForm` | **function** · `<TForm>(headlessForm: TForm, options?: CreateSolidFormOptions<any>) => SolidFormHandle<{ readonly [K in keyof TForm["f… (+1 overl…` | Adapts a `HeadlessForm` (from `createForm(...)`) OR directly instantiates a `ModelFormDef` into a Solid 2 JSX-native form handle with spreadable `form.props()`, `… |
| `ensureSolidReactiveBridge` | **function** · `() => void` | Installs a lightweight Solid 2 reactive bridge on `@doeixd/uivm-core` if no bridge is active yet (preserves `@doeixd/uivm/dom`'s bridge if already loaded). |
| `UivmProvider` | **function** · `<TClient>(props: UivmProviderProps<TClient>) => Element` | Provides a UIVM `client` to descendants via Solid 2 context. |
| `useClient` | **function** · `<TClient>(explicitClient?: TClient) => TClient` | Retrieves the UIVM client from the enclosing `<UivmProvider>` (or returns an explicit override client if supplied). Throws an actionable error if neither is present. |
| `useSurface` | **function** · `<TParams>(contractOrSurface: DataSurfaceLike \| DataRouteContractLike, options?: UseSurfaceOptions<TParams>) => SolidSurfaceHandle…` | Resolves a **data-only** `Surface` or `RouteContract` via `client` without EVER invoking any `h` renderer (`surface.render` / `contract.surface` is never called!). |
| `useDetail` | **Function** | Read a typed projection from a shared Solid mount or borrowed route target. |
| `ProgressiveViewHandle` | **Type** | Solid view with automatic preview, coverage and field reads. |
| `useView` | **function** · `<V>(viewOrSpec: V, options?: UseViewOptions) => SolidViewHandle<SolidViewRowOf<V>> (+1 overloads)` | Router-free Solid 2 reactive view hook. |
| `UivmClientContext` | **const** · `Context<SolidUivmClientLike \| null>` | Execution context passed to `UivmClient` callbacks. |
| `CreateSolidFormOptions` | **interface** · `<TResult> { createForm?, id?, context?, initial?, draft?, submit?, … (+4) }` | Configuration options interface for `CreateSolidForm`. |
| `DataRouteContractLike` | **interface** · `{ path, routeId?, toSurface(), resolveContract?() }` | Structural duck-typed interface matching `DataRouteContract` without a hard runtime dependency. |
| `DataSurfaceLike` | **interface** · `<Spec> { requires?, resolve() }` | Structural duck-typed interface matching `DataSurface` without a hard runtime dependency. |
| `SolidFormContextHandle` | **interface** · `{ name, value, props }` | Live handle returned by `SolidFormContext` with reactive state and cleanup controls. |
| `SolidFormFieldHandle` | **interface** · `<V> { id, errorId, name, label, description?, placeholder?, … (+13) }` | Live handle returned by `SolidFormField` with reactive state and cleanup controls. |
| `SolidFormFieldHandleInput` | **interface** · `<V> { id, errorId, name, label, description?, placeholder?, … (+13) }` | TypeScript interface for `SolidFormFieldHandleInput` in Router-Free SolidJS 2.0 JSX Adapter. |
| `SolidFormFieldProps` | **interface** · `{ id, name, type?, value?, checked?, required, … (+14) }` | Typed HTML/SVG element props or attribute type helper for `SolidFormFieldProps`. |
| `SolidFormHandle` | **interface** · `<TFields, TContext> { id, props, context, fields, submitting, pending, … (+9) }` | Live handle returned by `SolidForm` with reactive state and cleanup controls. |
| `SolidFormOptionLike` | **interface** · `<V> { value, label }` | Structural duck-typed interface matching `SolidFormOption` without a hard runtime dependency. |
| `SolidFormRootProps` | **interface** · `{ id?, action, method, noValidate, onSubmit }` | Typed HTML/SVG element props or attribute type helper for `SolidFormRootProps`. |
| `SolidHeadlessFormLike` | **interface** · `{ id, def?, fields, pending, error, errors?, … (+9) }` | Structural duck-typed interface matching `SolidHeadlessForm` without a hard runtime dependency. |
| `SolidHiddenContextInput` | **interface** · `{ type, name, value }` | TypeScript interface for `SolidHiddenContextInput` in Router-Free SolidJS 2.0 JSX Adapter. |
| `SolidKeyedRowHandle` | **interface** · `<Row> { value, entry, waiting, error }` | Live handle returned by `SolidKeyedRow` with reactive state and cleanup controls. |
| `SolidModelFormDefLike` | **interface** · `<TRow, TFieldKey, TContextKey> { entity, name, mode, actionUrl, fieldNames, context, … (+4) }` | Structural duck-typed interface matching `SolidModelFormDef` without a hard runtime dependency. |
| `SolidModelFormFieldMetaLike` | **interface** · `{ name, kind, label, description?, placeholder?, control, … (+6) }` | Structural duck-typed interface matching `SolidModelFormFieldMeta` without a hard runtime dependency. |
| `SolidMountedViewLike` | **interface** · `<Row> { cutId?, view?, rows, one, count, loading?, … (+4) }` | Structural duck-typed interface matching `SolidMountedView` without a hard runtime dependency. |
| `SolidReadableLike` | **type** · `<T> = (() => T) \| { get(), subscribe() }` | Structural duck-typed interface matching `SolidReadable` without a hard runtime dependency. |
| `SolidSurfaceHandle` | **interface** · `<TViews, TValues, TWrites, TState, TCollections, TActions, TParams> { views, values, writes, state, collections, services, … (+6)…` | Live handle returned by `SolidSurface` with reactive state and cleanup controls. |
| `SolidUivmClientLike` | **interface** · `{ mount(), park?(), singleton?(), action?(), pending?, submissions?, … (+3) }` | Structural duck-typed interface matching `SolidUivmClient` without a hard runtime dependency. |
| `SolidViewDisposeOptions` | **interface** · `{ parkMs?, maxParked? }` | Configuration options interface for `SolidViewDispose`. |
| `SolidViewHandle` | **interface** · `<Row> { successKeys, allKeys, row(), rows, entries, one, … (+10) }` | Live handle returned by `SolidView` with reactive state and cleanup controls. |
| `SolidViewRowOf` | **type** · `<T> = T extends { readonly __row?: infer R } ? R : T extends { readonly view: { readonly __row?: infer R } } ? R : T extends…` | TypeScript type alias for `SolidViewRowOf` in Router-Free SolidJS 2.0 JSX Adapter. |
| `SolidViewSpecLike` | **type** · `<Row> = string \| { name, plan? } \| { view, params? } \| { toViewDef(), params? }` | Structural duck-typed interface matching `SolidViewSpec` without a hard runtime dependency. |
| `SolidViewStats` | **interface** · `{ retainedCells, fullScans }` | TypeScript interface for `SolidViewStats` in Router-Free SolidJS 2.0 JSX Adapter. |
| `UivmProviderProps` | **interface** · `<TClient> { client, owned?, children? }` | Typed HTML/SVG element props or attribute type helper for `UivmProviderProps`. |
| `UseSurfaceOptions` | **interface** · `<TParams> { client?, params?, services?, actions?, tracker?, parkMs?, … (+1) }` | Configuration options interface for `UseSurface`. |
| `UseViewOptions` | **interface** · `{ client?, params?, parkMs?, maxParked?, keepPreviousData? }` | Configuration options interface for `UseView`. |

### Additional exports

| Symbol | Kind / Signature | Description |
|---|---|---|
| `SolidClientSource` | **TypeAlias** | A fixed client or a Solid accessor returning the current client. |
| `SolidHooks` | **Interface** | Bound hooks. A reactive client makes useSurface return an accessor. |
| `createSolidHooks` | **Function** | Since v0.7.0, bind useClient, useView and useSurface to a client or accessor. See the [Solid guide](dom-and-devtools.md). |
| `resetSolidFormIdScope` | **Variable** | `resetSolidFormIdScope: () => void` |

## `@doeixd/uivm/solid-router`

Solid Router integration and route contracts.

### Solid Router Bridge (`createSolidRouterBridge`)

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createSolidRouterBridge` | **function** · `<RouteTableState>(clientOrGetter: IvmClient \| (() => IvmClient \| undefined)…, config?: SolidRouterBridgeConfig<RouteTableState>)…` | Creates a unified `@solidjs/router` 2.x <-> `@doeixd/uivm` bridge. |
| `SolidRouterBridge` | **interface** · `<RouteTableState> { route(), route(), preload(), sync(), useView(), useSurface(), … (+1) }` | TypeScript interface for `SolidRouterBridge` in Solid Router Bridge (`createSolidRouterBridge`). |
| `SolidRouterBridgeConfig` | **interface** · `<RouteTableState> { routeTable?, toRouteState?, queryTables?, globalViews?, parkMs?, maxParked?, … (+1) }` | Configuration descriptor for `SolidRouterBridge`. |

### Solid Router Hooks & Route Contract Adapter

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createContractRouteConfig` | **function** · `<Path, TComponent, TExtra>(contract: SolidRouterContractLike<Path>, component: TComponent, options?: TExtra) => ContractRouteConf…` | Lowers a UIVM `RouteContract` + Solid JSX `component` into a `@solidjs/router` 2.x route config object consumable directly by `withUivmRoute` / `bridge.route`. |
| `decodeContractQuery` | **function** · `(queryCodecs: Readonly<Record<string, ContractQueryCode…, searchOrUrl: string \| undefined) => Record<string, unknown>` | Decodes a URL search string (or full URL) using a `RouteContract`'s `.query(...)` codec map, safely falling back to each codec's `defaultValue` when a param is mi… |
| `syncSolidRouterState` | **function** · `<RouteTableState>(client: SolidBridgeClientLike, source: SolidRouterReactiveSource, options: SyncSolidRouterOptions<RouteTableSta…` | Call once inside your `@solidjs/router` 2.x root layout. |
| `useIvmSurface` | **function** · `<Req>(client: SolidBridgeClientLike, surface: SurfaceLike<Req, any>, options?: { readonly services?: Record<string, unkn…) => { r…` | Resolves a `@doeixd/uivm` `Surface` inside a SolidJS 2.0 / `@solidjs/router` 2.x component and automatically parks its views into live BFCache on `onCleanup`. |
| `useIvmView` | **function** · `<Row>(client: SolidBridgeClientLike, view: any, options?: UseIvmViewOptions) => SolidIvmViewHandle<Row>` | Mounts a `@doeixd/uivm` view inside any SolidJS 2.0 / `@solidjs/router` 2.x component. |
| `ContractQueryCodecLike` | **interface** · `<T> { key?, defaultValue, decode(), encode?() }` | Structural duck-typed interface matching `ContractQueryCodec` without a hard runtime dependency. |
| `ContractRouteConfigOptions` | **interface** · `{ preload?, info?, views?, surface?, cutParams?, children?, … (+1) }` | Configuration options interface for `ContractRouteConfig`. |
| `ContractRouteConfigResult` | **type** · `<Path, TComponent, TExtra> = Omit<TExtra, "views" \| "surface" \| "cutParams" \| "info"> & { readonly path: Path; readonly component…` | Structured result type returned by `ContractRouteConfig`. |
| `SolidIvmViewHandle` | **interface** · `<Row> extends SolidViewHandle<Row> { rows, entries, one, value, count, waiting, … (+10) }` | Live handle returned by `SolidIvmView` with reactive state and cleanup controls. |
| `SolidRouterContractLike` | **interface** · `<Path> { path, routeId?, toRouteDef?(), toSurface?() }` | Structural duck-typed interface matching `SolidRouterContract` without a hard runtime dependency. |
| `SolidRouterReactiveSource` | **interface** · `{ location, params?, matches? }` | TypeScript interface for `SolidRouterReactiveSource` in Solid Router Hooks & Route Contract Adapter. |
| `SyncSolidRouterOptions` | **interface** · `<RouteTableState> { routeTable?, toRouteState?, queryTables? }` | Configuration options interface for `SyncSolidRouter`. |
| `UseIvmViewOptions` | **interface** · `{ parkMs?, maxParked?, params?, keepPreviousData? }` | Configuration options interface for `UseIvmView`. |

### Solid Router Preload & SSR Dehydration

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createSolidRoutePreload` | **function** · `<RouteTableState>(clientOrGetter: IvmClient \| (() => IvmClient \| undefined)…, target: SolidPreloadTarget, options?: SolidPreloadO…` | Preloads every view in `target` **in parallel** on `client`, automatically skipping any `(view, params)` cut that is already live on `client` (zero duplicate subs… |
| `dehydrateSolidRouter` | **function** · `<RouteTableState>(server: IvmServer, routerOrMatches: SolidRouterInstanceLike \| readonly SolidR…, urlOrPath: string, options?: So…` | One-line isomorphic SSR dehydration for `@solidjs/router` 2.x! |
| `deriveSolidCutParams` | **function** · `<RouteTableState>(view: ViewDef<any, any>, ctx: { readonly params: Readonly<Record<string…, options?: SolidCutParamOptions<RouteT…` | Derives `@doeixd/uivm` cut params for a `ViewDef` directly from `@solidjs/router` 2.x's `{ params, location }` and optional `routeTable` / `toRouteState` mapper. |
| `extractSolidRouteViews` | **function** · `(target: SolidPreloadTarget \| undefined) => ViewDef<any, any>[]` | Extracts a deduplicated list of `ViewDef`s from a ViewDef, Surface, or array of either. |
| `withUivmRoute` | **function** · `<RouteObj, RouteTableState>(routeConfig: RouteObj & { readonly views?: readonly Vi…, bridgeContext?: { readonly client?: IvmClien…` | Enriches a `@solidjs/router` 2.x route config object with. |
| `UIVM_SOLID_ROUTE_INFO_KEY` | **const** · `"uivmViews"` | Symbol/property key attaching UIVM route metadata (`views`, `surface`, `contract`) onto `@solidjs/router` route configs. |
| `SolidCutParamOptions` | **interface** · `<RouteTableState> { routeTable?, toRouteState?, cutParams? }` | Configuration options interface for `SolidCutParam`. |
| `SolidDehydrateOptions` | **interface** · `<RouteTableState> extends SolidCutParamOptions<RouteTable… { globalViews?, session? }` | Configuration options interface for `SolidDehydrate`. |
| `SolidPreloadOptions` | **interface** · `<RouteTableState> extends SolidCutParamOptions<RouteTable… { ttlMs? }` | Configuration options interface for `SolidPreload`. |
| `SolidPreloadTarget` | **type** · `ViewDef<any, any> \| Surface<any, any, any> \| readonly (ViewDef<any, any> \| Surface<a…` | TypeScript type alias for `SolidPreloadTarget` in Solid Router Preload & SSR Dehydration. |
| `SolidRouteMatchLike` | **interface** · `{ params?, path?, route? }` | Structural duck-typed interface matching `SolidRouteMatch` without a hard runtime dependency. |
| `SolidRouterInstanceLike` | **interface** · `{ match() }` | Structural duck-typed interface matching `SolidRouterInstance` without a hard runtime dependency. |
| `SolidRouterIntent` | **type** · `"initial" \| "navigate" \| "native" \| "preload"` | TypeScript type alias for `SolidRouterIntent` in Solid Router Preload & SSR Dehydration. |
| `SolidRouterLocationLike` | **interface** · `{ pathname, search, hash?, query? }` | Structural duck-typed interface matching `SolidRouterLocation` without a hard runtime dependency. |
| `SolidRouterPreloadArgs` | **interface** · `<TParams> { params, location, intent }` | TypeScript interface for `SolidRouterPreloadArgs` in Solid Router Preload & SSR Dehydration. |


## `@doeixd/uivm/warming`

Bind one policy in the browser app shell. Pass only authorized scope IDs and dispose the binding with its owner. A navigation binding already owns its detail sweep.

| Symbol | Kind / Signature | Description |
|---|---|---|
| `AdaptiveMode` | **type** | Observe proposed adjustments or apply them with auto. |
| `AdaptiveSnapshot` | **type** | Session counters, distance buckets, decision reason and estimated sweep budget. |
| `bindNavigationWarming` | **function** · `(client, policy) => { update, clear, dispose, inspect }` | Call `update(router.current(), availableScopeIds)` when the route or available scopes change. Infer shared and scoped reads from route declarations without running speculative loaders. |
| `NavigationPolicy` | **interface** · `<Routes>` | The route tree, allowed `destinations`, a `defineListDetail` declaration as `navigation`, a `sweep` budget and optional route `ttlMs`. |
| `bindDetailSweep` | **function** · `(client, definition, options, warm?) => { update, clear, dispose, inspect }` | For standalone use, call `update(scopeId, activeKey, availableScopeIds)`. Read outward through a mounted unpaginated index, then visit additional scopes. Requires string keys, a single scope and primary-key details with at most direct includes. |
| `DetailSweepOptions` | **interface** · `{ maxScopes, maxRows, batchSize, settleMs, ttlMs, pipeline?, targetBatchBytes? }` | Bound scopes and extra detail keys per pass. `pipeline` controls concurrent batches. `targetBatchBytes` guides batch sizing using observed bytes per row and cannot guarantee a hard byte limit. |

## `@doeixd/uivm/persistence`

- Shared with [@doeixd/uivm/router](#doeixduivmrouter) — `captureRouteData`, `restoreRouteData`, `persistRouteData`, `RouteDataEntry`, `RouteDataCacheOptions`
- Shared with [@doeixd/uivm/client](#doeixduivmclient) — `StorageLike`

| Symbol | Kind / Signature | Description |
|---|---|---|
| `withCollectionMirror` | **function** · `(factory, options) => factory` | Decorate a TanStack DB collection factory to restore and save confirmed rows. |
| `MirrorOptions` | **interface** | Storage adapter, key, expiry, restore flag, size and write delay shared with route caching. |
| `persistRouteDeltas` | **function** · `(client, options) => { ready, flush, clear, dispose }` | Restore exact route previews asynchronously, then persist confirmed changes by key. Mount immediately to overlap reads with the network. Await `flush()` before disposal to finish pending writes. |
| `RouteDeltaOptions` | **interface** | Required `adapter`, `key`, `scope`, `version` and allowlisted `views`. Configure `maxEntries`, `ttlMs`, `writeDelayMs`, `restore`, `includeWarm` and `onError` as needed. |
| `memoryRouteStorage` | **function** · `() => RouteStorage` | Create an isolated in-memory adapter. Share the instance across clients to simulate a reload in tests. |
| `indexedDBRouteStorage` | **function** · `(name?) => RouteStorage` | Open a browser database lazily. Apply each group of row changes and metadata in a transaction. |
| `RouteStorage` | **interface** · `{ read(namespace), apply(namespace, changes), clear(namespace) }` | Async adapter contract. Apply grouped changes atomically within one schema and authorization namespace. |
| `RouteStorageChange` | **type** | A route replacement, incremental patch with keyed `puts` and `deletes`, or a drop of the entire route. |
| `StoredRoute` | **interface** · `{ record, rows }` | One route returned by `RouteStorage.read`. |
| `RouteRecord` | **interface** · `{ view, paramsKey, tables, hasMore, savedAt, expiresAt }` | Metadata identifying the exact parameter window, its tables and its expiry. |
| `RouteRowKey` | **interface** · `{ table, key }` | Identifies a row within a stored route. |
| `RouteRow` | **interface** · `{ table, key, value }` | A confirmed table row stored independently of other rows. |

## `@doeixd/uivm/router`

Nested routes, transitions, prefetching, and history.

- Shared with [@doeixd/uivm/dom](#doeixduivmdom) — `HeadDescriptor`, `HeadLinkTag`, `HeadMetaTag`

### Confirmed route data

| Symbol | Kind / Signature | Description |
|---|---|---|
| `persistRouteData` | **function** · `(client, options) => { flush, clear, dispose }` | Restore matching public data before mounting, then mirror confirmed frames through a [storage adapter](routing-bfcache-url.md#restoring-data-after-a-reload). |
| `RouteDataCacheOptions` | **interface** | Storage key, adapter, permitted view names, warm data, restore flag, expiry, size limit and write delay. |
| `captureRouteData` | **function** · `(client, { views, includeWarm? }) => RouteDataEntry[]` | Capture live server projections and initial pagination windows for selected views. |
| `restoreRouteData` | **function** · `(client, entries) => () => void` | Seed future mounts by view and parameters until their first real frame. Returns a cleanup function. |
| `RouteDataEntry` | **interface** | View name, canonical parameters, confirmed mirror tables and pagination flag. |

### Unified Route Contracts & Staged Fragments

| Symbol | Kind / Signature | Description |
|---|---|---|
| `classifyRequiredView` | **function** · `<Row>(mounted: MountedView<Row>, meta?: { readonly alias?: string }) => RequiredViewStatus<Row>` | Classifies a live `MountedView` after authoritative readiness, clearly distinguishing `pending` vs `empty` (404) vs `denied` (403) vs `failure` (500). *(also in `/client`)* |
| `createRouteStageRunner` | **function** · `() => RouteStageRunner` | Creates an abortable cancellation controller for staged route fragment resolutions. *(also in `/client`)* |
| `defineContractRouter` | **function** · `<TRoutes>(config: ContractRouterConfig<TRoutes>) => ContractRouter<TRoutes>` | Compiles an array of `RouteContract`s into a `ContractRouter` with SSR `.resolve()`, client `.mount()`, and `.withSurfaces()`. *(also in `/client`)* |
| `isRouteContract` | **function** · `(value: unknown) => value is AnyRouteContract` | Runtime type guard checking whether a value is a valid `RouteContract`. *(also in `/client`)* |
| `isRouteFragment` | **function** · `(value: unknown) => value is AnyRouteFragment` | Runtime type guard checking whether a value is a valid `RouteFragment`. *(also in `/client`)* |
| `isRouteViewRequirement` | **function** · `(value: unknown) => value is RouteViewRequirement<any, any>` | Runtime type guard checking whether a value is a valid `RouteViewRequirement`. *(also in `/client`)* |
| `planFragmentDag` | **function** · `(roots: readonly AnyRouteFragment[]) => { readonly ordered: readonly AnyRouteFragment[]…` | Validates and topologically orders a list of fragments (including transitive `dependsOn` dependencies), throwing `RouteContractError("DEPENDENCY_CYCLE")` on any c… *(also in `/client`)* |
| `resolveRouteFragments` | **function** · `(fragments: readonly AnyRouteFragment[], input: { readonly params: Readonly<Record<string…) => Promise<FragmentStageResolutionRes…` | Executes a DAG of `RouteFragment`s with maximum concurrency. *(also in `/client`)* |
| `route` | **function** · `<Path>(path: Path) => RouteContract<Path, Path, ExtractPathParams<Pat…` | Starts a fluent, immutable, browser-safe route requirement contract with compile-time literal `:param` inference from `path`. *(also in `/client`)* |
| `routeFragment` | **function** · `<TViews>(viewsFn: (ctx: RouteFragmentContext<Readonly<Recor…) => RouteFragment<TViews, Record<never, never>, Rec… (+1 overloads)` | Declares a composable, staged route requirement fragment. *(also in `/client`)* |
| `routeView` | **function** · `<TSpec>(spec: TSpec, params?: Readonly<Record<string, unknown>>) => RouteViewRequirement<ViewOfSpec<TSpec>, RouteVi…` | Wraps a `ViewDef` / `DerivedViewDef` / query spec into an immutable, modifier-chainable `RouteViewRequirement`. *(also in `/client`)* |
| `RouteContractError` | **class** · `class extends Error · new (code: RouteContractError["code"], message: string) { code }` | Typed error class/shape for unified route contracts & staged fragments. *(also in `/client`)* |
| `ROUTE_CONTRACT_BRAND` | **const** · `unique symbol` | Internal unique symbol marker used for branding/identifying `route contract brand`. *(also in `/client`)* |
| `ROUTE_FRAGMENT_BRAND` | **const** · `unique symbol` | Internal unique symbol marker used for branding/identifying `route fragment brand`. *(also in `/client`)* |
| `ROUTE_VIEW_REQ_BRAND` | **const** · `unique symbol` | Internal unique symbol marker used for branding/identifying `route view req brand`. *(also in `/client`)* |
| `viewReq` | **const** · `typeof routeView` | Ergonomic alias for `routeView`. *(also in `/client`)* |
| `AnyRouteContract` | **type** · `RouteContract<any, any, any, any, any, any, any, any>` | TypeScript type alias for `AnyRouteContract` in Unified Route Contracts & Staged Fragments. *(also in `/client`)* |
| `AnyRouteFragment` | **type** · `RouteFragment<any, any, any, any>` | TypeScript type alias for `AnyRouteFragment` in Unified Route Contracts & Staged Fragments. *(also in `/client`)* |
| `ContractRouter` | **interface** · `<TRoutes> { routes, routerDef, matchContract(), resolve(), mount(), withSurfaces() }` | TypeScript interface for `ContractRouter` in Unified Route Contracts & Staged Fragments. *(also in `/client`)* |
| `ContractRouterConfig` | **interface** · `<TRoutes> extends Omit<RouterConfig<any, any>, "r… { routes }` | Configuration descriptor for `ContractRouter`. *(also in `/client`)* |
| `FragmentStageResolutionResult` | **interface** · `{ depsById, resolved, views, state, actions, stages }` | Structured result type returned by `FragmentStageResolution`. *(also in `/client`)* |
| `MountedRouteContract` | **interface** · `<TParams, TViews, TState, TActions, TResolved, Out> { ctx, rendered?, preloaded, staticViews, deferredViews, lazyViews, … (+2) }` | TypeScript interface for `MountedRouteContract` in Unified Route Contracts & Staged Fragments. *(also in `/client`)* |
| `RequiredViewStatus` | **type** · `<T> = { status: "pending", … } \| { status: "ready", … } \| { status: "empty", … } \| { status: "denied", … } \| { status: "failure",…` | TypeScript type alias for `RequiredViewStatus` in Unified Route Contracts & Staged Fragments. *(also in `/client`)* |
| `ResolvedPageViews` | **type** · `<TViews> = { readonly [K in keyof TViews as TViews[K] extends RouteViewRequirement<any, infer M> ? M["scheduling"] extends "prelo…` | TypeScript type alias for `ResolvedPageViews` in Unified Route Contracts & Staged Fragments. *(also in `/client`)* |
| `ResolvedRouteActions` | **type** · `<TActions> = { readonly [K in keyof TActions]: TActions[K] extends AnyBoundCommand ? TActions[K] : TActions[K] extends CommandDef…` | TypeScript type alias for `ResolvedRouteActions` in Unified Route Contracts & Staged Fragments. *(also in `/client`)* |
| `RouteActionInput` | **type** · `AnyCommandDef \| AnyBoundCommand \| ActionDef<any, any>` | TypeScript type alias for `RouteActionInput` in Unified Route Contracts & Staged Fragments. *(also in `/client`)* |
| `RouteAvailability` | **type** · `"optional" \| "required"` | TypeScript type alias for `RouteAvailability` in Unified Route Contracts & Staged Fragments. *(also in `/client`)* |
| `RouteContract` | **interface** · `<Id, Path, TParams, TViews, TState, TActions, TResolved, Out> { routeId, path, hasSurface, id(), query(), use(), … (+15) }` | TypeScript interface for `RouteContract` in Unified Route Contracts & Staged Fragments. *(also in `/client`)* |
| `RouteContractResolveResult` | **type** · `<TParams, TResolved> = { kind: "ok", … } \| { kind: "notFound", … } \| { kind: "denied", … } \| { kind: "error", … } \| { kind: "redi…` | Structured result type returned by `RouteContractResolve`. *(also in `/client`)* |
| `RouteFragment` | **interface** · `<TViews, TState, TActions, TResolved> { id, dependsOn, resolve?, views?, state?, actions? }` | TypeScript interface for `RouteFragment` in Unified Route Contracts & Staged Fragments. *(also in `/client`)* |
| `RouteFragmentConfig` | **interface** · `<TViews, TState, TActions, TResolved> { id?, dependsOn?, resolve?, views?, state?, actions? }` | Configuration descriptor for `RouteFragment`. *(also in `/client`)* |
| `RouteFragmentContext` | **interface** · `<TParams, TResolved> { params, query, deps, resolved, signal }` | Execution context passed to `RouteFragment` callbacks. *(also in `/client`)* |
| `RouteFreshness` | **type** · `"live" \| "static"` | TypeScript type alias for `RouteFreshness` in Unified Route Contracts & Staged Fragments. *(also in `/client`)* |
| `RouteScheduling` | **type** · `"eager" \| "defer" \| "preloadOnly" \| "lazy"` | TypeScript type alias for `RouteScheduling` in Unified Route Contracts & Staged Fragments. *(also in `/client`)* |
| `RouteStageRunner` | **interface** · `{ run(), cancel(), activeRunId }` | Stateful cancellation controller for route resolutions: starting a new run immediately aborts any in-flight prior run and guarantees stale completions return `{ s… *(also in `/client`)* |
| `RouteSurfaceContext` | **interface** · `<TParams, TViews, TState, TActions, TResolved> { params, query, views, state, actions, pending, … (+3) }` | Execution context passed to `RouteSurface` callbacks. *(also in `/client`)* |
| `RouteSurfaceRenderFn` | **type** · `<TParams, TViews, TState, TActions, TResolved, Out> = (ctx: RouteSurfaceContext<TParams, TViews, TState, TActions, TResolved>) =>…` | TypeScript type alias for `RouteSurfaceRenderFn` in Unified Route Contracts & Staged Fragments. *(also in `/client`)* |
| `RouteViewInput` | **type** · `RouteViewRequirement<any, any> \| ViewSpecLike<any>` | TypeScript type alias for `RouteViewInput` in Unified Route Contracts & Staged Fragments. *(also in `/client`)* |
| `RouteViewModifiers` | **interface** · `<TAvailability, TScheduling, TFreshness> { availability, scheduling, freshness, staleWhileRevalidate?, retainMs? }` | TypeScript interface for `RouteViewModifiers` in Unified Route Contracts & Staged Fragments. *(also in `/client`)* |
| `RouteViewRequirement` | **interface** · `<TView, TMods> { view, params?, modifiers, required(), optional(), eager(), … (+7) }` | TypeScript interface for `RouteViewRequirement` in Unified Route Contracts & Staged Fragments. *(also in `/client`)* |
| `ViewOfSpec` | **type** · `<T> = T extends AnyViewDef<any> ? T : T extends { readonly view: infer V } ? V : T extends { toViewDef(): infer V } ? V : Any…` | Declarative specification shape for `ViewOf`. *(also in `/client`)* |
| `ViewSpecLike` | **type** · `<Row> = AnyViewDef<Row> \| { view, params? } \| { toViewDef(), params? }` | Any view-like spec accepted by `routeView(...)` or `.views(...)` (ready for Wave 2 `db.q` specs too!). *(also in `/client`)* |

### Progressive Transition Coordinator & Timing Policy

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createManagedSkeletonTimer` | **function** · `(minimumSkeletonMs: number, clock?: TransitionClock) => ManagedSkeletonTimer` | Creates a managed region placeholder timer that. |
| `createTransitionCoordinator` | **function** · `(options?: TransitionCoordinatorOptions) => TransitionCoordinator` | Creates a framework-neutral progressive navigation transition state machine (hold budget, delayed indicator, `waitFor`, supersession, DevTools history). |
| `resolveTransitionPolicy` | **function** · `(layers?: TransitionPolicyLayers) => ResolvedTransitionPolicy` | Resolves layered transition policy in exact precedence order: `override` -> `route` -> `parent` (nearest first) -> `outlet` -> `legacy` -> `default`. |
| `resolveWaitForKeys` | **function** · `(waitFor: readonly TransitionWaitTarget[] \| undefin…, declaredKeys: readonly string[]) => readonly string[]` | Resolve and validate a route's `waitFor` references against declared route requirements (views and loader keys). |
| `defaultTransitionClock` | **const** · `TransitionClock` | Default monotonic wall-clock/timer implementation used by `createTransitionCoordinator`. |
| `AttemptHandle` | **interface** · `{ navigationId, generation, startedAt, deadlineAt, markReady(), markDeferredReady(), … (+8) }` | Live handle returned by `Attempt` with reactive state and cleanup controls. |
| `FallbackRevealInfo` | **interface** · `{ kind, codeReady }` | TypeScript interface for `FallbackRevealInfo` in Progressive Transition Coordinator & Timing Policy. |
| `ManagedSkeletonState` | **interface** · `{ visible, holdingMinimum, displayedAt?, remainingMs }` | TypeScript interface for `ManagedSkeletonState` in Progressive Transition Coordinator & Timing Policy. |
| `ManagedSkeletonTimer` | **interface** · `{ state, show(), complete(), bypass(), reset(), dispose() }` | TypeScript interface for `ManagedSkeletonTimer` in Progressive Transition Coordinator & Timing Policy. |
| `RedirectContinuationInput` | **type** · `Omit<StartTransitionAttemptInput, "to" \| "from"> & { readonly from?: string }` | TypeScript type alias for `RedirectContinuationInput` in Progressive Transition Coordinator & Timing Policy. |
| `ResolvedTransitionPolicy` | **interface** · `{ holdMs, indicatorDelayMs?, minimumIndicatorMs, minimumSkeletonMs, waitFor?, fallback?, … (+4) }` | TypeScript interface for `ResolvedTransitionPolicy` in Progressive Transition Coordinator & Timing Policy. |
| `StartTransitionAttemptInput` | **interface** · `{ from?, to?, hasPreviousScreen, isSsr?, policy?, policySource?, … (+16) }` | TypeScript interface for `StartTransitionAttemptInput` in Progressive Transition Coordinator & Timing Policy. |
| `TransitionClock` | **interface** · `{ now(), setTimeout(), clearTimeout() }` | TypeScript interface for `TransitionClock` in Progressive Transition Coordinator & Timing Policy. |
| `TransitionCoordinator` | **interface** · `{ snapshot, startAttempt(), getHistory(), getGeneration(), dispose() }` | TypeScript interface for `TransitionCoordinator` in Progressive Transition Coordinator & Timing Policy. |
| `TransitionCoordinatorOptions` | **interface** · `{ clock?, maxHistory?, onTrace? }` | Configuration options interface for `TransitionCoordinator`. |
| `TransitionHistoryEntry` | **interface** · `{ navigationId, generation, from?, to?, displayedRoute?, requestedRoute?, … (+27) }` | TypeScript interface for `TransitionHistoryEntry` in Progressive Transition Coordinator & Timing Policy. |
| `TransitionOutcome` | **type** · `"active" \| "committed" \| "superseded" \| "cancelled" \| "error" \| "redirected" \| "denied"` | TypeScript type alias for `TransitionOutcome` in Progressive Transition Coordinator & Timing Policy. |
| `TransitionPhase` | **type** · `"idle" \| "holding" \| "fallback" \| "committed"` | TypeScript type alias for `TransitionPhase` in Progressive Transition Coordinator & Timing Policy. |
| `TransitionPolicy` | **interface** · `{ holdMs?, indicatorDelayMs?, minimumIndicatorMs?, minimumSkeletonMs?, waitFor?, fallback?, … (+1) }` | TypeScript interface for `TransitionPolicy` in Progressive Transition Coordinator & Timing Policy. |
| `TransitionPolicyFieldSources` | **interface** · `{ holdMs, indicatorDelayMs, minimumIndicatorMs, minimumSkeletonMs, waitFor, fallback, … (+1) }` | TypeScript interface for `TransitionPolicyFieldSources` in Progressive Transition Coordinator & Timing Policy. |
| `TransitionPolicyInput` | **interface** · `extends TransitionPolicy { transitionHoldMs?, loadingFallback? }` | TypeScript interface for `TransitionPolicyInput` in Progressive Transition Coordinator & Timing Policy. |
| `TransitionPolicyLayers` | **interface** · `{ override?, route?, parent?, outlet?, legacy?, dev?, … (+1) }` | TypeScript interface for `TransitionPolicyLayers` in Progressive Transition Coordinator & Timing Policy. |
| `TransitionPolicySource` | **type** · `"override" \| "route" \| "parent" \| "outlet" \| "legacy" \| "default"` | TypeScript type alias for `TransitionPolicySource` in Progressive Transition Coordinator & Timing Policy. |
| `TransitionSnapshot` | **interface** · `{ navigationId, from?, to?, phase, indicatorVisible, pendingRequired, … (+7) }` | Read-only diagnostic/inspection snapshot shape for `Transition`. |
| `TransitionWaitTarget` | **type** · `string \| { name }` | TypeScript type alias for `TransitionWaitTarget` in Progressive Transition Coordinator & Timing Policy. |

### DOM Router Outlet, `routerLink`, Navigation Blockers & Managed Skeletons

| Symbol | Kind / Signature | Description |
|---|---|---|
| `blockNavigation` | **function** · `(router: RouterLike & { block?(guard: (ctx: any) =…, shouldBlock: () => boolean, options?: BlockNavigationOptions) => () => void` | Registers an unsaved-changes navigation blocker on `router` and automatically unregisters it via `onCleanup` when called inside a SolidJS owner (such as a `Surfac… |
| `createManagedSkeleton` | **function** · `(minimumSkeletonMs: number, clock?: TransitionClock) => ManagedSkeletonHandle` | Creates an opt-in managed region placeholder controller for `minimumSkeletonMs`. |
| `mountRouterOutlet` | **function** · `(container: Element, router: RouterLike, options?: RouterOutletOptions) => RouterOutletHandle` | Mounts a nested `@doeixd/uivm/router` outlet into `container`. |
| `routerLink` | **function** · `<R, Id>(router: R, id: Id, ...args: LinkParamsArgs<NonNullable<R["__routes"]>…) => readonly AttrDescriptor[] (+1 overloads)` | Returns type-safe `@doeixd/uivm/dom` attribute descriptors for an `<a href>` link. |
| `routerOutlet` | **function** · `(router: RouterLike, options?: DeclarativeRouterOutletOptions) => DeclarativeRouterOutletHandle` | Declarative companion to `mountRouterOutlet`: builds the outlet container, mounts the nested router outlet into it, auto-disposes on owner cleanup, and returns `{… |
| `BlockNavigationOptions` | **interface** · `{ confirm? }` | Configuration options interface for `BlockNavigation`. |
| `DeclarativeRouterOutletHandle` | **interface** · `extends RouterOutletHandle { el }` | Live handle returned by `DeclarativeRouterOutlet` with reactive state and cleanup controls. |
| `DeclarativeRouterOutletOptions` | **interface** · `extends RouterOutletOptions { attrs? }` | Configuration options interface for `DeclarativeRouterOutlet`. |
| `DomManagedSkeletonState` | **interface** · `{ visible, holdingMinimum, displayedAt?, remainingMs }` | TypeScript interface for `DomManagedSkeletonState` in DOM Router Outlet, `routerLink`, Navigation Blockers & Managed Skeletons. |
| `LazySurfaceLike` | **type** · `<Req, Props> = () => Promise<SurfaceLike<Req, Props> \| { readonly default: SurfaceLike<Req, Props> }>` | Structural duck-typed interface matching `LazySurface` without a hard runtime dependency. |
| `ManagedSkeletonHandle` | **interface** · `{ state, visible, show(), complete(), bypass(), reset(), … (+1) }` | Live handle returned by `ManagedSkeleton` with reactive state and cleanup controls. |
| `RouterErrorFallbackContext` | **interface** · `{ error, reset, routeId, params }` | Execution context passed to `RouterErrorFallback` callbacks. |
| `RouterLayerLike` | **interface** · `{ id, instanceKey, loaderKey?, route, params, query }` | Structural duck-typed interface matching `RouterLayer` without a hard runtime dependency. |
| `RouterLike` | **interface** · `{ client, cache, current(), params?(), query?(), block?(), … (+10) }` | Structural duck-typed interface matching `Router` without a hard runtime dependency. |
| `RouterLinkOptions` | **interface** · `{ prefetch?, history?, scroll?, activeClass?, activeIds? }` | Configuration options interface for `RouterLink`. |
| `RouterMatchLike` | **interface** · `{ id, url, pathname, notFound?, chain, transitionOverride? }` | Structural duck-typed interface matching `RouterMatch` without a hard runtime dependency. |
| `RouterOutletHandle` | **interface** · `{ isTransitioning, transition, getTransitionHistory(), match, dispose() }` | Live handle returned by `RouterOutlet` with reactive state and cleanup controls. |
| `RouterOutletOptions` | **interface** · `{ services?, parkMs?, transition?, transitionHoldMs?, loadingFallback?, errorFallback?, … (+1) }` | Configuration options interface for `RouterOutlet`. |
| `RouterTransitionOptions` | **interface** · `{ holdMs?, indicatorDelayMs?, minimumIndicatorMs?, minimumSkeletonMs?, indicator?, fallback?, … (+2) }` | Configuration options interface for `RouterTransition`. |

### Nested Router Definitions, Guards & Loaders

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createRouter` | **function** · `<Routes, RouteTableState>(client: IvmClient, config: RouterConfig<Routes, RouteTableState>, options?: { readonly adapter?: UrlAda…` | Convenience helper to define + immediately bind a client router in one call. |
| `defineRoute` | **function** · `<Id, Path, TQuery, TChildren, TData>(def: RouteDef<Id, Path, TQuery, TChildren, TDa…) => RouteDef<Id, Path, TQuery, TChildren, TD…` | Declares a strictly typed route (or nested layout route with `children`). |
| `defineRouter` | **function** · `<Routes, RouteTableState>(config: RouterConfig<Routes, RouteTableState>) => RouterDefinition<Routes>` | Declares an isomorphic, strictly typed nested router definition shared by BOTH the SSR server (`routerDef.dehydrate(server, req.url)`) and the browser (`routerDef… |
| `getCachedLazySurface` | **function** · `(lazy: LazySurface<any>) => Surface<any, any, any> \| undefined` | Synchronously returns the cached `Surface` for a previously resolved `LazySurface` factory, or `undefined` if not yet resolved. |
| `isLazySurface` | **function** · `(v: unknown) => v is LazySurface<any>` | Returns true when `v` is a `LazySurface` factory function (excluding class-tag `Surface` constructors). |
| `isRouteNotFound` | **function** · `(v: unknown) => v is RouteNotFound` | Runtime type guard checking whether a value is a valid `RouteNotFound`. |
| `isRouteRedirect` | **function** · `(v: unknown) => v is RouteRedirect` | Runtime type guard checking whether a value is a valid `RouteRedirect`. |
| `notFound` | **function** · `(message?: string) => RouteNotFound` | Returns a typed `RouteNotFound` (`404`) sentinel from `beforeEnter` route guards. |
| `redirect` | **function** · `(to: string, opts?: { readonly status?: 301 \| 302 \| 303 \| 307…) => RouteRedirect` | Returns a typed `RouteRedirect` (`301`/`302`/`303`/`307`/`308`) sentinel from `beforeEnter` route guards. |
| `resolveLazySurface` | **function** · `(lazy: LazySurface<any>) => Promise<Surface<any, any, any>>` | Resolves and caches a `LazySurface` factory (deduplicating concurrent in-flight calls and evicting failed attempts so retries re-invoke the factory). |
| `validateRouteTransitionPolicy` | **function** · `(policy: RouteTransitionPolicy \| undefined, routeId: string) => void` | Validates a `RouteTransitionPolicy` at definition time, rejecting negative/invalid configurations. |
| `ExtractPathParams` | **type** · `<Path> = [PathParamNames<Path>] extends [never] ? Record<never, never> : { readonly [K in PathParamNames<Path>]: string }` | TypeScript type alias for `ExtractPathParams` in Nested Router Definitions, Guards & Loaders. |
| `HrefArgs` | **type** · `<Routes, Id> = keyof RouteParamsOf<Routes, Id> extends never ? [params?: RouteParamsOf<Routes, Id>, query?: Partial<RouteQueryOf<…` | TypeScript type alias for `HrefArgs` in Nested Router Definitions, Guards & Loaders. |
| `IvmRouter` | **interface** · `<Routes> { client, cache, current, params, query, head, … (+21) }` | TypeScript interface for `IvmRouter` in Nested Router Definitions, Guards & Loaders. |
| `LazySurface` | **type** · `<TProps> = () => Promise<Surface<any, any, TProps> \| { readonly default: Surface<any, any, TProps> }>` | Lazy surface factory for code-split route components (supports both direct `Surface` promises and ESM `{ default: Surface }` dynamic imports). |
| `MatchedRouteLayer` | **interface** · `{ id, route, fullPath, instanceKey, loaderKey, params, … (+1) }` | TypeScript interface for `MatchedRouteLayer` in Nested Router Definitions, Guards & Loaders. |
| `NavigateArgs` | **type** · `<Routes, Id> = keyof RouteParamsOf<Routes, Id> extends never ? [params?: RouteParamsOf<Routes, Id>, query?: Partial<RouteQueryOf<…` | TypeScript type alias for `NavigateArgs` in Nested Router Definitions, Guards & Loaders. |
| `NavigationBlockerContext` | **interface** · `{ from, to, action }` | Execution context passed to `NavigationBlocker` callbacks. |
| `QueryOutputOf` | **type** · `<Q> = Q extends Record<string, UrlParamCodec<any> \| undefined> ? { readonly [K in keyof Q]: Q[K] extends UrlParamCodec<infer…` | TypeScript type alias for `QueryOutputOf` in Nested Router Definitions, Guards & Loaders. |
| `RouteDef` | **interface** · `<Id, Path, TQuery, TChildren, TData> { id, path, query?, surface?, errorSurface?, views?, … (+8) }` | Compiled/declared definition descriptor for `Route`. |
| `RouteGuardContext` | **interface** · `<TParams, TQuery> { params, query, url, pathname, session?, client?, … (+1) }` | Execution context passed to `RouteGuard` callbacks. |
| `RouteIdOf` | **type** · `<Routes> = keyof RouteRegistry<Routes> & string` | TypeScript type alias for `RouteIdOf` in Nested Router Definitions, Guards & Loaders. |
| `RouteLoaderContext` | **interface** · `<TParams, TQuery> { params, query, url, pathname, signal, client? }` | Execution context passed to `RouteLoader` callbacks. |
| `RouteMatch` | **interface** · `<Id, TParams, TQuery> { id, url, pathname, params, query, notFound?, … (+1) }` | TypeScript interface for `RouteMatch` in Nested Router Definitions, Guards & Loaders. |
| `RouteNotFound` | **interface** · `{ status, message? }` | TypeScript interface for `RouteNotFound` in Nested Router Definitions, Guards & Loaders. |
| `RouteParamsOf` | **type** · `<Routes, Id> = RouteRegistry<Routes>[Id] extends { readonly params: infer P } ? P : Record<never, never>` | TypeScript type alias for `RouteParamsOf` in Nested Router Definitions, Guards & Loaders. |
| `RoutePrefetchContext` | **interface** · `<TParams, TQuery> { params, query, url, pathname, client, views, … (+2) }` | Execution context passed to `RoutePrefetch` callbacks. |
| `RoutePrefetchSpec` | **interface** · `{ view, params?, priority?, strategy?, chunkSize?, maxRows?, … (+3) }` | Declarative specification shape for `RoutePrefetch`. |
| `RouteQueryOf` | **type** · `<Routes, Id> = RouteRegistry<Routes>[Id] extends { readonly query: infer Q } ? Q : Record<never, never>` | TypeScript type alias for `RouteQueryOf` in Nested Router Definitions, Guards & Loaders. |
| `RouterCacheOptions` | **interface** · `{ parkMs?, maxParked?, prefetchTtlMs?, restoreScroll? }` | Configuration options interface for `RouterCache`. |
| `RouterConfig` | **interface** · `<Routes, RouteTableState> { routes, routeTable?, defaultParams?, toRouteTable?, queryTables?, globalViews?, … (+4) }` | Configuration descriptor for `Router`. |
| `RouterDefinition` | **interface** · `<Routes> { config, routeTable, views, match(), href(), dehydrate(), … (+4) }` | Pure isomorphic route definition + SSR dehydration helper (usable on the server WITHOUT instantiating an `IvmClient`!). |
| `RouteRedirect` | **interface** · `{ to, status, replace? }` | TypeScript interface for `RouteRedirect` in Nested Router Definitions, Guards & Loaders. |
| `RouteRegistry` | **type** · `<Routes> = FlattenRouteList<Routes>` | TypeScript type alias for `RouteRegistry` in Nested Router Definitions, Guards & Loaders. |
| `RouteResolveResult` | **type** · `<Id> = { kind: "ok", … } \| { kind: "redirect", … } \| { kind: "notFound", … }` | Structured result type returned by `RouteResolve`. |
| `RouterNavigationOptions` | **interface** · `{ history?, scroll? }` | Configuration options interface for `RouterNavigation`. |
| `RouteSurfaceBinding` | **type** · `Surface<any, any, any> \| LazySurface<any> \| { surface?, errorSurface?, loader? }` | Binding accepted by `routerDef.withSurfaces(...)` for each route ID: an eager `Surface`, a `LazySurface` factory, or a descriptor attaching `surface`, `errorSurfa… |
| `RouteTransitionPolicy` | **interface** · `{ holdMs?, indicatorDelayMs?, minimumIndicatorMs?, minimumSkeletonMs?, waitFor?, fallback? }` | TypeScript interface for `RouteTransitionPolicy` in Nested Router Definitions, Guards & Loaders. |
| `WithSurfacesOverrides` | **interface** · `<Routes> extends Partial<Pick<RouterConfig<Route… {}` | Client-side router overrides accepted by `routerDef.withSurfaces(surfaces, overrides)`. |


## `@doeixd/uivm/ssr`

HTML and head rendering, streaming, and template injection.

- Shared with [@doeixd/uivm/dom](#doeixduivmdom) — `HeadDescriptor`, `HeadLinkTag`, `HeadMetaTag`

### Isomorphic Document Head SSR

| Symbol | Kind / Signature | Description |
|---|---|---|
| `mergeHeadDescriptors` | **function** · `(descriptors: readonly HeadDescriptor[]) => HeadDescriptor` | Merges a list of `HeadDescriptor`s in mount order (outer -> inner). *(also in `/dom`)* |
| `renderHeadToHtml` | **function** · `(head: HeadDescriptor) => string` | Renders a `HeadDescriptor` to strictly XSS-escaped HTML (`<title>`, `<meta>`, `<link>`). *(also in `/dom`)* |

### One-Call SSR Renderer (`createSsrRenderer`)

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createSsrRenderer` | **function** · `<TClient, TRouter, TExtra>(options: CreateSsrRendererOptions<TClient, TRouter…) => SsrRenderer<TExtra>` | Creates a reusable, isolated per-request SSR renderer that orchestrates `router.resolve()`, confirmed snapshot hydration, `<head>` merging, XSS-safe hydration scr… |
| `CreateSsrRendererOptions` | **interface** · `<TClient, TRouter, TExtra> { db, router, renderApp, views?, onClient?, globalKey?, … (+2) }` | Configuration options interface for `CreateSsrRenderer`. |
| `SsrRenderer` | **interface** · `<TExtra> { render(), injectTemplate(), toResponse() }` | TypeScript interface for `SsrRenderer` in One-Call SSR Renderer (`createSsrRenderer`). |
| `SsrRenderResult` | **type** · `<TExtra> = { kind: "redirect", … } \| { kind, status, html, … (+5) }` | Structured result type returned by `SsrRender`. |
| `SsrTemplateMarkers` | **interface** · `{ head?, html?, script? }` | TypeScript interface for `SsrTemplateMarkers` in One-Call SSR Renderer (`createSsrRenderer`). |

### Low-Level HTML & Streaming SSR Primitives

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createSsrDocument` | **function** · `() => SsrDocument` | Creates an isolated, zero-dependency in-memory SSR DOM document. |
| `renderToHtml` | **function** · `(renderFn: () => Node, options?: RenderToHtmlOptions) => string` | Renders any `@doeixd/uivm/dom` tree (`h.*`, `CompiledTemplate`, `mountSurface`, `mountRouterOutlet`) to a strictly XSS-escaped HTML string on the server with ZERO… |
| `renderToHtmlStream` | **function** · `(renderFn: () => Node \| Promise<Node>, shell: HtmlStreamShell, options?: RenderStreamOptions) => ReadableStream<Uint8Array>` | Streams a full HTML document over a Web Standard `ReadableStream<Uint8Array>`: flushes the `<head>` shell immediately, renders & streams the `@doeixd/uivm` app HT… |
| `renderToHtmlWithHead` | **function** · `(root: () => Node, options?: RenderToHtmlOptions) => RenderToHtmlWithHeadResult` | Renders a `@doeixd/uivm/dom` tree to HTML while collecting all `useHead` calls, merging them in mount order, and returning `{ html, head, headHtml }`. |
| `HtmlStreamShell` | **interface** · `{ before, after }` | TypeScript interface for `HtmlStreamShell` in Low-Level HTML & Streaming SSR Primitives. |
| `RenderStreamOptions` | **interface** · `extends RenderToHtmlOptions { onHead? }` | Configuration options interface for `RenderStream`. |
| `RenderToHtmlOptions` | **interface** · `{ theme?, hydrationMarkers? }` | Configuration options interface for `RenderToHtml`. |
| `RenderToHtmlWithHeadResult` | **interface** · `{ html, head, headHtml }` | Structured result type returned by `RenderToHtmlWithHead`. |
| `SsrDocument` | **interface** · `{ head, body, documentElement, createElement(), createElementNS(), createTextNode(), … (+3) }` | TypeScript interface for `SsrDocument` in Low-Level HTML & Streaming SSR Primitives. |

### Additional exports

| Symbol | Kind / Signature | Description |
|---|---|---|
| `escapeAttr` | **const** · `(s: string) => string` | HTML-escapes a string for safe inclusion inside double-quoted HTML attributes. *(also in `/ssr`)* |
| `escapeHtml` | **const** · `(s: string) => string` | HTML-escapes text content (`&`, `<`, `>`, `"`, `'`) to prevent XSS during SSR. *(also in `/ssr`)* |

## `@doeixd/uivm/vite`

Vite plugin, hot reload, and development server integration.

### Vite Plugin & Generational HMR Runtime Manager

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createDevRuntimeManager` | **function** · `(options: DevRuntimeManagerOptions) => DevRuntimeManager` | Generational dev-runtime lifecycle manager shared across HTTP middleware, SSR HTML transformation, HMR invalidation, and dev-server shutdown. |
| `uivmVitePlugin` | **function** · `(options?: UivmVitePluginOptions) => UivmVitePlugin` | Vite plugin configuring SolidJS 2.0 resolve conditions / Solid plugin composition, reactive graph dedupe, generational dev-server HMR runtime + live SSR HTML tran… |
| `UIVM_VIRTUAL_MODULE_NAMES` | **const** · `readonly ["schema", "validators", "forms", "db", "collections", "queries", "actions", "routes", "plans", "devtools"]` | Tuple of all 10 built-in `virtual:uivm/*` module names (`schema`, `validators`, `forms`, `db`, `collections`, `queries`, `actions`, `routes`, `plans`, `devtools`). |
| `DevRuntimeLease` | **interface** · `{ generation, entry, middleware, release() }` | TypeScript interface for `DevRuntimeLease` in Vite Plugin & Generational HMR Runtime Manager. |
| `DevRuntimeManager` | **interface** · `{ generation, closed, activeGeneration, currentEntry, activeLeases(), load(), … (+4) }` | TypeScript interface for `DevRuntimeManager` in Vite Plugin & Generational HMR Runtime Manager. |
| `DevRuntimeManagerOptions` | **interface** · `{ entry, exportName?, drainTimeoutMs?, loadModule? }` | Configuration options interface for `DevRuntimeManager`. |
| `UivmDevServerEntry` | **interface** · `{ handler, ssr?, getSession?, getExtra?, dispose? }` | TypeScript interface for `UivmDevServerEntry` in Vite Plugin & Generational HMR Runtime Manager. |
| `UivmVirtualModuleName` | **type** · `(typeof UIVM_VIRTUAL_MODULE_NAMES)[number]` | TypeScript type alias for `UivmVirtualModuleName` in Vite Plugin & Generational HMR Runtime Manager. |
| `UivmVirtualModuleProvider` | **type** · `string \| (() => string \| Promise<string>)` | TypeScript type alias for `UivmVirtualModuleProvider` in Vite Plugin & Generational HMR Runtime Manager. |
| `UivmViteCompilerOptions` | **interface** · `{ types?, plans?, projections?, splitSurfaces?, dom? }` | Configuration options interface for `UivmViteCompiler`. |
| `UivmViteDevtoolsOptions` | **interface** · `{ host?, capture?, solid? }` | Configuration options interface for `UivmViteDevtools`. |
| `UivmViteOptimizerOptions` | **type** · `Omit<OptimizeApplicationOptions, "graph"> & { /** Optional in-memory project file map for diskless/virtual 'virtual:uiv…` | Configuration options interface for `UivmViteOptimizer`. |
| `UivmVitePlugin` | **interface** · `{ name, devRuntime?, config(), configResolved?(), resolveId?(), load?(), … (+5) }` | TypeScript interface for `UivmVitePlugin` in Vite Plugin & Generational HMR Runtime Manager. |
| `UivmVitePluginOptions` | **interface** · `{ devServer?, solid?, aotTemplates?, optimizer?, solidCompiler?, app?, … (+7) }` | Configuration options interface for `UivmVitePlugin`. |
| `UivmViteSolidCompilerOptions` | **interface** · `{ generate?, runtimeImport?, solidImport?, uivmPasses?, sourceMap?, knownViews?, … (+2) }` | Configuration options interface for `UivmViteSolidCompiler`. |
| `ViteConfigEnvLike` | **interface** · `{ command?, mode?, isSsrBuild? }` | Structural duck-typed interface matching `ViteConfigEnv` without a hard runtime dependency. |
| `ViteDevServerLike` | **interface** · `{ middlewares, httpServer?, config?, moduleGraph?, environments?, ssrLoadModule(), … (+1) }` | Structural duck-typed interface matching `ViteDevServer` without a hard runtime dependency. |
| `ViteEnvironmentLike` | **interface** · `{ name?, moduleGraph? }` | Structural duck-typed interface matching `ViteEnvironment` without a hard runtime dependency. |
| `ViteHmrContextLike` | **interface** · `{ file, timestamp?, modules?, server? }` | Structural duck-typed interface matching `ViteHmrContext` without a hard runtime dependency. |
| `ViteHotUpdateContextLike` | **interface** · `{ file, timestamp?, modules?, server?, environment? }` | Structural duck-typed interface matching `ViteHotUpdateContext` without a hard runtime dependency. |
| `ViteIndexHtmlTransformContextLike` | **interface** · `{ path?, filename?, originalUrl?, server?, req? }` | Structural duck-typed interface matching `ViteIndexHtmlTransformContext` without a hard runtime dependency. |
| `ViteModuleGraphLike` | **interface** · `{ getModuleById?(), getModulesByFile?(), idToModuleMap?, fileToModulesMap?, invalidateModule?() }` | Structural duck-typed interface matching `ViteModuleGraph` without a hard runtime dependency. |
| `ViteModuleNodeLike` | **interface** · `{ id?, file?, url?, importers?, importedModules? }` | Structural duck-typed interface matching `ViteModuleNode` without a hard runtime dependency. |
| `VitePluginMetaLike` | **interface** · `{ name? }` | Structural duck-typed interface matching `VitePluginMeta` without a hard runtime dependency. |
| `ViteResolveConfigLike` | **interface** · `{ conditions?, dedupe? }` | Structural duck-typed interface matching `ViteResolveConfig` without a hard runtime dependency. |
| `ViteResolvedConfigLike` | **interface** · `{ command?, mode?, root?, plugins?, build?, resolve? }` | Structural duck-typed interface matching `ViteResolvedConfig` without a hard runtime dependency. |
| `ViteResolveIdOptionsLike` | **interface** · `{ ssr?, isEntry? }` | Structural duck-typed interface matching `ViteResolveIdOptions` without a hard runtime dependency. |
| `ViteTransformOptionsLike` | **interface** · `{ ssr? }` | Structural duck-typed interface matching `ViteTransformOptions` without a hard runtime dependency. |
| `ViteTransformResultLike` | **interface** · `{ code, map? }` | Structural duck-typed interface matching `ViteTransformResult` without a hard runtime dependency. |
| `ViteUserConfigLike` | **interface** · `{ resolve? }` | Structural duck-typed interface matching `ViteUserConfig` without a hard runtime dependency. |

### Additional exports

| Symbol | Kind / Signature | Description |
|---|---|---|
| `VitePluginHookContextLike` | **Interface** | `interface VitePluginHookContextLike { addWatchFile?(id: string): void; warn?(warning: string \| { readonly message: string; readonly id?: string; readon…` |

## `@doeixd/uivm/compiler`

Static analysis, query optimization, diagnostics, and CLI.

- Shared with [@doeixd/uivm/dom](#doeixduivmdom) — `SourceSpan`

### Whole-App Query Optimizer

| Symbol | Kind / Signature | Description |
|---|---|---|
| `buildCompiledPlanBundle` | **function** · `(graph: ApplicationGraph, report: OptimizationReport) => CompiledPlanBundle` | Produces a deterministic, JSON-serializable, fingerprinted `CompiledPlanBundle` ready for `virtual:uivm/plans` and runtime adoption by `createServer({ compiledPla… |
| `optimizeApplication` | **function** · `(options: OptimizeApplicationOptions) => OptimizeApplicationResult` | Runs the 5-pass whole-app query optimizer (UI→SQL `FieldDemand` pruning, `include()`→`relCount`, cut merging, safe pushdown, PGO) over an `ApplicationGraph`. |
| `stripClientCompiledPlanBundle` | **function** · `(bundle: CompiledPlanBundle, graph: ApplicationGraph) => CompiledPlanBundle` | Strips all server-private columns and SQL projections from a `CompiledPlanBundle` when emitting `virtual:uivm/plans` for `target: "client"`. |
| `OPTIMIZER_PROTOCOL_VERSION` | **const** · `1` | Current compiled optimization plan protocol version (`1`). |
| `CompiledPlanBundle` | **interface** · `{ protocolVersion, graphFingerprint, bundleFingerprint, views, mergedCuts, relCountRewrites, … (+4) }` | TypeScript interface for `CompiledPlanBundle` in Whole-App Query Optimizer. *(also in `/client`, `/server`)* |
| `CompiledViewPlan` | **interface** · `{ viewName, planFingerprint, rootTable?, wireProjection, projectedColumns?, mandatoryColumns?, … (+8) }` | TypeScript interface for `CompiledViewPlan` in Whole-App Query Optimizer. *(also in `/client`, `/server`)* |
| `FieldDemand` | **interface** · `{ consumerId, consumerKind, viewName, tableName?, columns, includeFields?, … (+4) }` | TypeScript interface for `FieldDemand` in Whole-App Query Optimizer. |
| `FieldDemandConsumerKind` | **type** · `"surface" \| "component" \| "template" \| "jsx" \| "derivedView" \| "derivedValue" \| "route"` | TypeScript type alias for `FieldDemandConsumerKind` in Whole-App Query Optimizer. |
| `FieldDemandInclude` | **interface** · `{ field, columns }` | TypeScript interface for `FieldDemandInclude` in Whole-App Query Optimizer. |
| `MergedCutClientRefinement` | **interface** · `{ columns, extraWhere?, filterPredicate?, limit? }` | TypeScript interface for `MergedCutClientRefinement` in Whole-App Query Optimizer. *(also in `/client`, `/server`)* |
| `MergedCutPlan` | **interface** · `{ physicalCutName, rootTable, routeIds, logicalViews, subsumedViews, unionProjectedColumns, … (+3) }` | TypeScript interface for `MergedCutPlan` in Whole-App Query Optimizer. *(also in `/client`, `/server`)* |
| `OptimizationReport` | **interface** · `{ protocolVersion, graphFingerprint, totalViews, minimalProjectionViews, widenedViews, totalPrunedColumns, … (+12) }` | TypeScript interface for `OptimizationReport` in Whole-App Query Optimizer. |
| `OptimizeApplicationOptions` | **interface** · `{ graph, externalDemands?, trace?, enableProjectionPruning?, enableCutMerging?, enableRelCountRewrite?, … (+2) }` | Configuration options interface for `OptimizeApplication`. |
| `OptimizeApplicationResult` | **interface** · `{ graph, bundle, report, diagnostics, explainOptimizedView() }` | Structured result type returned by `OptimizeApplication`. |
| `OptimizedViewExplanation` | **interface** · `{ protocolVersion, viewName, viewId, kind, before, after, … (+6) }` | TypeScript interface for `OptimizedViewExplanation` in Whole-App Query Optimizer. |
| `OptimizedViewPlan` | **interface** · `extends CompiledViewPlan { viewId, kind, sqlProjectedColumns?, widenedToStar, wideningCulprits, demands, … (+4) }` | TypeScript interface for `OptimizedViewPlan` in Whole-App Query Optimizer. |
| `PgoRecommendation` | **interface** · `{ kind, viewName, message, suggestedOverscan?, suggestedLimit?, hotColumns?, … (+1) }` | TypeScript interface for `PgoRecommendation` in Whole-App Query Optimizer. |
| `PushdownPredicateIr` | **type** · `{ op, field, value?, … (+1) } \| { op: "inArray", … } \| { op, field } \| { op, args }` | TypeScript type alias for `PushdownPredicateIr` in Whole-App Query Optimizer. *(also in `/client`, `/server`)* |
| `PushdownPredicateOp` | **type** · `"eq" \| "neq" \| "gt" \| "gte" \| "lt" \| "lte" \| "and" \| "or" \| "inArray" \| "isNull" \| "isNotNull"` | TypeScript type alias for `PushdownPredicateOp` in Whole-App Query Optimizer. |
| `PushdownRewrite` | **interface** · `{ derivedViewName, parentViewName, status, reason, sourceExpression?, predicates?, … (+3) }` | TypeScript interface for `PushdownRewrite` in Whole-App Query Optimizer. |
| `RelCountRewrite` | **interface** · `{ viewName, includeField, childTable, foreignKey, parentKey, synthesizedViewName, … (+2) }` | TypeScript interface for `RelCountRewrite` in Whole-App Query Optimizer. *(also in `/server`)* |
| `RouteSsrPlan` | **interface** · `{ routeId, fullPath, criticalViews, deferredViews, mergedCuts }` | TypeScript interface for `RouteSsrPlan` in Whole-App Query Optimizer. *(also in `/client`, `/server`)* |
| `WideningCulprit` | **interface** · `{ consumerId, reason, sourceSpan? }` | TypeScript interface for `WideningCulprit` in Whole-App Query Optimizer. |

### Static Application Analyzer, Diagnostics & CLI

| Symbol | Kind / Signature | Description |
|---|---|---|
| `analyzeApplication` | **function** · `(options: AnalyzeApplicationOptions) => ApplicationGraph` | Statically analyzes a UIVM application entry (`uivm.app.ts` or in-memory files) into an `ApplicationGraph` and diagnostics without booting runtime code. |
| `compileApplication` | **function** · `(graph: ApplicationGraph, options: CompileApplicationOptions) => CompiledApplication` | Emits deterministic `virtual:uivm/*` modules (`schema`, `forms`, `queries`, `routes`, `plans`) for `client` or `server` targets. |
| `diffGraphs` | **function** · `(before: ApplicationGraph, after: ApplicationGraph) => GraphDiff` | Computes structural diffs between two `ApplicationGraph`s (placement shifts, expanded projections, breaking fingerprint changes). |
| `explainRoute` | **function** · `(graph: ApplicationGraph, routeId: string) => RouteExplanation` | Produces a structured `RouteExplanation` detailing layout chain, direct/inherited views, and candidate unused views. |
| `explainView` | **function** · `(graph: ApplicationGraph, viewName: string) => ViewExplanation` | Produces a structured `ViewExplanation` detailing ordered server/client/DOM execution stages, tables, params, and consumers. |
| `profileTrace` | **function** · `(raw: unknown) => TraceProfileReport` | Analyzes an exported redacted `TraceEvent` v1 JSON bundle into latency, byte, row, and retained-binding metrics per definition. |
| `runUivmCli` | **function** · `(argv: readonly string[], options?: UivmCliOptions) => UivmCliResult` | Executes the headless `uivm` CLI programmatically (`inspect`, `explain`, `routes`, `schema`, `generate`, `check`, `analyze`, `profile`). |
| `COMPILER_PROTOCOL_VERSION` | **const** · `1` | Current static compiler graph & explanation protocol version (`1`). |
| `AnalyzeApplicationOptions` | **interface** · `{ entry, rootDir?, files?, tsconfig?, diagnostics?, suppressions?, … (+2) }` | Configuration options interface for `AnalyzeApplication`. |
| `ApplicationEdge` | **interface** · `{ id, kind, from, to, provenance, label?, … (+1) }` | TypeScript interface for `ApplicationEdge` in Static Application Analyzer, Diagnostics & CLI. |
| `ApplicationEdgeKind` | **type** · `"reads" \| "writes" \| "joins" \| "includes" \| "route-owns" \| "renders" \| "prefetches" \| "imports"` | TypeScript type alias for `ApplicationEdgeKind` in Static Application Analyzer, Diagnostics & CLI. |
| `ApplicationGraph` | **interface** · `{ version, entry, rootDir, fingerprint, modules, nodes, … (+2) }` | TypeScript interface for `ApplicationGraph` in Static Application Analyzer, Diagnostics & CLI. |
| `ApplicationModule` | **interface** · `{ id, filePath, fingerprint, role, imports, exports, … (+1) }` | TypeScript interface for `ApplicationModule` in Static Application Analyzer, Diagnostics & CLI. |
| `ApplicationNode` | **interface** · `{ id, fingerprint, kind, name, exportName?, moduleId, … (+3) }` | TypeScript interface for `ApplicationNode` in Static Application Analyzer, Diagnostics & CLI. |
| `ApplicationNodeKind` | **type** · `"table" \| "localTable" \| "localSingleton" \| "collection" \| "db" \| "fragment" \| "view" \| "derivedView" \| "derivedValue" \| "surface…` | TypeScript type alias for `ApplicationNodeKind` in Static Application Analyzer, Diagnostics & CLI. |
| `BreakingFingerprintChange` | **interface** · `{ nodeId, kind, name, beforeFingerprint, afterFingerprint, reasons }` | TypeScript interface for `BreakingFingerprintChange` in Static Application Analyzer, Diagnostics & CLI. |
| `CompileApplicationOptions` | **interface** · `{ target, optimize? }` | Configuration options interface for `CompileApplication`. |
| `CompiledApplication` | **interface** · `{ version, target, graphFingerprint, fingerprint, modules, files, … (+1) }` | TypeScript interface for `CompiledApplication` in Static Application Analyzer, Diagnostics & CLI. |
| `CompiledVirtualModule` | **interface** · `{ virtualId, code, dts, fingerprint }` | TypeScript interface for `CompiledVirtualModule` in Static Application Analyzer, Diagnostics & CLI. |
| `CompilerDiagnostic` | **interface** · `{ code, severity, confidence, message, evidence, sourceSpan, … (+4) }` | TypeScript interface for `CompilerDiagnostic` in Static Application Analyzer, Diagnostics & CLI. |
| `DiagnosticCode` | **type** · `"UIVM101" \| "UIVM102" \| "UIVM103" \| "UIVM201" \| "UIVM202" \| "UIVM203" \| "UIVM204" \| "UIVM205" \| "UIVM206" \| "UIVM301" \| "UIVM302"` | TypeScript type alias for `DiagnosticCode` in Static Application Analyzer, Diagnostics & CLI. |
| `DiagnosticConfidence` | **type** · `"proven" \| "inferred" \| "advisory"` | TypeScript type alias for `DiagnosticConfidence` in Static Application Analyzer, Diagnostics & CLI. |
| `DiagnosticSeverity` | **type** · `"off" \| "info" \| "warn" \| "error"` | TypeScript type alias for `DiagnosticSeverity` in Static Application Analyzer, Diagnostics & CLI. |
| `EdgeProvenance` | **type** · `"declared" \| "inferred" \| "observed"` | TypeScript type alias for `EdgeProvenance` in Static Application Analyzer, Diagnostics & CLI. |
| `EmittedDiagnosticSeverity` | **type** · `"info" \| "warn" \| "error"` | TypeScript type alias for `EmittedDiagnosticSeverity` in Static Application Analyzer, Diagnostics & CLI. |
| `ExecutionStage` | **interface** · `{ order, stage, placement, detail, fields?, limit?, … (+4) }` | TypeScript interface for `ExecutionStage` in Static Application Analyzer, Diagnostics & CLI. |
| `ExecutionStageKind` | **type** · `"server-predicate" \| "server-join" \| "server-aggregate" \| "server-order-limit" \| "server-include" \| "client-join" \| "client-filte…` | TypeScript type alias for `ExecutionStageKind` in Static Application Analyzer, Diagnostics & CLI. |
| `FieldMetadata` | **interface** · `{ name, type?, nullable?, primaryKey?, enumValues?, references?, … (+5) }` | TypeScript interface for `FieldMetadata` in Static Application Analyzer, Diagnostics & CLI. |
| `GraphDiff` | **interface** · `{ version, beforeFingerprint, afterFingerprint, changed, addedViews, removedViews, … (+7) }` | TypeScript interface for `GraphDiff` in Static Application Analyzer, Diagnostics & CLI. |
| `IncludeMetadata` | **interface** · `{ field, fragment?, targetTable?, on?, orderBy?, limit?, … (+2) }` | TypeScript interface for `IncludeMetadata` in Static Application Analyzer, Diagnostics & CLI. |
| `InlineSuppression` | **interface** · `{ code, file?, line?, reason }` | TypeScript interface for `InlineSuppression` in Static Application Analyzer, Diagnostics & CLI. |
| `ModuleImportRef` | **interface** · `{ specifier, resolvedModuleId?, isTypeOnly, isServerOnly, bindings, sourceSpan }` | TypeScript interface for `ModuleImportRef` in Static Application Analyzer, Diagnostics & CLI. |
| `NodeMetadata` | **interface** · `{ limit?, orderBy?, groupBy?, aggregates?, where?, params?, … (+55) }` | TypeScript interface for `NodeMetadata` in Static Application Analyzer, Diagnostics & CLI. |
| `PlacementShift` | **interface** · `{ nodeId, name, from, to }` | TypeScript interface for `PlacementShift` in Static Application Analyzer, Diagnostics & CLI. |
| `ProjectionChange` | **interface** · `{ nodeId, name, addedFields, removedFields, addedIncludes, removedIncludes }` | TypeScript interface for `ProjectionChange` in Static Application Analyzer, Diagnostics & CLI. |
| `PublishMetadata` | **interface** · `{ read?, write?, create?, patch?, private?, readOnly? }` | TypeScript interface for `PublishMetadata` in Static Application Analyzer, Diagnostics & CLI. |
| `RouteExplanation` | **interface** · `{ version, routeId, fullPath, sourceSpan, layoutChain, params, … (+7) }` | TypeScript interface for `RouteExplanation` in Static Application Analyzer, Diagnostics & CLI. |
| `TraceEventLike` | **interface** · `{ version?, generation?, seq?, origin?, traceId?, eventId?, … (+9) }` | Structural duck-typed interface matching `TraceEvent` without a hard runtime dependency. |
| `TraceProfileReport` | **interface** · `{ version, totalEvents, malformedEvents, gapDetected, droppedCount, sequenceGaps, … (+6) }` | TypeScript interface for `TraceProfileReport` in Static Application Analyzer, Diagnostics & CLI. |
| `TraceSequenceGap` | **interface** · `{ origin, generation, expectedSeq, actualSeq, missing }` | TypeScript interface for `TraceSequenceGap` in Static Application Analyzer, Diagnostics & CLI. |
| `UivmCliOptions` | **interface** · `{ cwd?, files?, entry?, diagnostics?, expectedFingerprints? }` | Configuration options interface for `UivmCli`. |
| `UivmCliResult` | **interface** · `{ exitCode, stdout, stderr }` | Structured result type returned by `UivmCli`. |
| `ViewExplanation` | **interface** · `{ version, viewId, name, kind, fingerprint, placement, … (+10) }` | TypeScript interface for `ViewExplanation` in Static Application Analyzer, Diagnostics & CLI. |
| `VirtualModuleName` | **type** · `"schema" \| "forms" \| "queries" \| "routes" \| "plans"` | TypeScript type alias for `VirtualModuleName` in Static Application Analyzer, Diagnostics & CLI. |

### Additional exports

| Symbol | Kind / Signature | Description |
|---|---|---|
| `JoinMetadata` | **Interface** | `interface JoinMetadata { readonly kind: "innerJoin" \| "leftJoin"; readonly table: string; readonly alias: string; readonly on?: string; }` |

## `@doeixd/uivm/solid-compiler`

Solid JSX compilation and field demand analysis.

- Shared with [@doeixd/uivm/dom](#doeixduivmdom) — `WALK_CAPTURE`, `WALK_FIRST`, `WALK_NEXT`, `WALK_PARENT`

### Closed-Loop Whole-App Solid Pipeline (`compileSolidApp`)

| Symbol | Kind / Signature | Description |
|---|---|---|
| `buildKnownViewsFromGraph` | **function** · `(graph: ApplicationGraph) => Record<string, readonly string[]>` | Derives `knownViews` (`viewName -> allowed field names`) from an `ApplicationGraph` so `compileSolidModule` can emit `UIVM401` unknown-field diagnostics automatic… |
| `compileSolidApp` | **function** · `(options: CompileSolidAppOptions) => CompileSolidAppResult` | Closed-loop whole-app Solid + UIVM compilation pipeline: extracts `FieldDemand[]`, analyzes `ApplicationGraph`, runs `optimizeApplication`, and compiles UI modules with `UIVM401`–`UIVM403` diagnostics. |
| `CompileSolidAppOptions` | **interface** · `{ entry, rootDir?, files, analyzeOptions?, optimizerOptions?, compileOptions?, … (+1) }` | Configuration options interface for `CompileSolidApp`. |
| `CompileSolidAppResult` | **interface** · `{ graph, fieldDemands, optimization, knownViews, compiledModules, uiDiagnostics }` | Structured result type returned by `CompileSolidApp`. |

### Compiler IR & HTML/SVG/Event Metadata Tables

| Symbol | Kind / Signature | Description |
|---|---|---|
| `BOOLEAN_HTML_ATTRS` | **const** · `ReadonlySet<string>` | Set of standard HTML boolean attributes (e.g. `disabled`, `hidden`, `required`). |
| `BOOLEAN_PROPS` | **const** · `ReadonlySet<string>` | Set of DOM boolean properties mapped directly onto element properties. |
| `CONTROL_FLOW_TAGS` | **const** · `ReadonlySet<string>` | Recognized Solid control-flow JSX tags (`For`, `Show`, `Switch`, `Match`, `Index`, `Dynamic`, `Portal`, `ErrorBoundary`, `Suspense`, `Loading`, `Errored`). |
| `DELEGATED_EVENTS` | **const** · `ReadonlySet<string>` | Set of bubbling DOM events eligible for document-level event delegation. |
| `DOM_PROP_MAP` | **const** · `Readonly<Record<string, string>>` | Map of JSX attribute names to native DOM property names. |
| `MATHML_TAGS` | **const** · `ReadonlySet<string>` | Set of MathML element tag names. |
| `NON_BUBBLING_EVENTS` | **const** · `ReadonlySet<string>` | Set of non-bubbling DOM events always bound directly via `addEventListener`. |
| `SPECIAL_JSX_ATTR_NAMES` | **const** · `Readonly<Record<string, string>>` | Set of special JSX attribute names (`ref`, `key`, `classList`, `style`, `innerHTML`, `textContent`, etc.). |
| `SVG_CASE_SENSITIVE_ATTRS` | **const** · `ReadonlySet<string>` | Set of case-sensitive SVG attribute names preserved verbatim during lowering. |
| `SVG_TAGS` | **const** · `ReadonlySet<string>` | Set of SVG tag names requiring the `http://www.w3.org/2000/svg` namespace. |
| `TAG_TO_TABLE_WRAPPER` | **const** · `Readonly<Record<string, TableWrapperKind>>` | Map of context-sensitive HTML tags (`tr`, `td`, `th`, `tbody`, `option`, etc.) to safe `<template>` wrapper tags. |
| `VOID_ELEMENTS` | **const** · `ReadonlySet<string>` | Set of HTML void elements (`input`, `br`, `hr`, `img`, `meta`, `link`, etc.) that cannot have children. |
| `ComponentCallIR` | **interface** · `{ kind, callee, props, children, span }` | Compiler intermediate representation node for `ComponentCall`. |
| `ComponentPropIR` | **interface** · `{ name, expression, reactive, isSpread?, span }` | Compiler intermediate representation node for `ComponentProp`. |
| `ControlFlowIR` | **interface** · `{ kind, control, props, children, span }` | Compiler intermediate representation node for `ControlFlow`. |
| `ControlFlowKind` | **type** · `"For" \| "Show" \| "Switch" \| "Match" \| "Portal" \| "Loading" \| "Errored" \| "Fragment"` | TypeScript type alias for `ControlFlowKind` in Compiler IR & HTML/SVG/Event Metadata Tables. |
| `ElementNamespace` | **type** · `"html" \| "svg" \| "mathml"` | TypeScript type alias for `ElementNamespace` in Compiler IR & HTML/SVG/Event Metadata Tables. |
| `ExpressionIR` | **interface** · `{ kind, code, reactive, span }` | Compiler intermediate representation node for `Expression`. |
| `TableWrapperKind` | **type** · `"table" \| "tbody" \| "tr" \| "colgroup" \| "select"` | TypeScript type alias for `TableWrapperKind` in Compiler IR & HTML/SVG/Event Metadata Tables. |
| `TemplateAttributeIR` | **type** · `{ kind: "static-attr", … } \| { kind: "dynamic-attr", … } \| { kind: "prop", … } \| { kind: "class", … } \| { kind: "style", … } \| {…` | Compiler intermediate representation node for `TemplateAttribute`. |
| `TemplateElementIR` | **interface** · `{ kind, tag, namespace, isCustomElement, isVoid, tableWrapper?, … (+3) }` | Compiler intermediate representation node for `TemplateElement`. |
| `TextIR` | **interface** · `{ kind, value, span }` | Compiler intermediate representation node for `Text`. |
| `UiDiagnostic` | **interface** · `{ code, severity, message, sourceSpan, suggestedAction, evidence }` | TypeScript interface for `UiDiagnostic` in Compiler IR & HTML/SVG/Event Metadata Tables. |
| `UiDiagnosticCode` | **type** · `"UIVM401" \| "UIVM402" \| "UIVM403"` | TypeScript type alias for `UiDiagnosticCode` in Compiler IR & HTML/SVG/Event Metadata Tables. |
| `UiNodeIR` | **type** · `TemplateElementIR \| ControlFlowIR \| ComponentCallIR \| TextIR \| ExpressionIR` | Compiler intermediate representation node for `UiNode`. |
| `UivmBindingIR` | **interface** · `{ variableName, kind, viewName, surfaceName?, sourceBinding?, scopeNodeStart, … (+2) }` | Compiler intermediate representation node for `UivmBinding`. |
| `UivmBindingKind` | **type** · `"useView" \| "useSurface" \| "mount" \| "defineSurface" \| "defineComponent" \| "rowCell" \| "rowItem"` | TypeScript type alias for `UivmBindingKind` in Compiler IR & HTML/SVG/Event Metadata Tables. |

### UIVM Lowering Passes & Diagnostics (`UIVM401`–`UIVM403`)

| Symbol | Kind / Signature | Description |
|---|---|---|
| `collectUivmDiagnostics` | **function** · `(parsed: ParsedSource, analysis: ModuleDemandAnalysis, options?: CollectUiDiagnosticsOptions) => readonly UiDiagnostic[]` | Emits Solid-UIVM static UI diagnostics (`UIVM401` unknown field, `UIVM402` non-keyed rows loop, `UIVM403` eager read). |
| `findHoistableHSubtrees` | **function** · `(parsed: ParsedSource) => readonly HoistableHCall[]` | Finds all top-level (non-nested within another hoistable `h.*`) hoistable `h.*` static subtrees in a parsed module. |
| `findIncrementalKeyedListLowerings` | **function** · `(parsed: ParsedSource, demandAnalysis: ModuleDemandAnalysis) => KeyedListLoweringReport` | Find all `<For each={list.rows()}>{(item) => ...}</For>` elements backed by a UIVM `useView` handle and prepare safe incremental keyed lowering edits. |
| `tryLowerHCallToIR` | **function** · `(parsed: ParsedSource, call: ts.CallExpression, parentNs?: ElementNamespace) => TemplateElementIR \| null` | Attempts to convert an `h.<tag>(attrs?, ...children)` CallExpression into a pure `TemplateElementIR` subtree. |
| `CollectUiDiagnosticsOptions` | **interface** · `{ knownViews? }` | Configuration options interface for `CollectUiDiagnostics`. |
| `HoistableHCall` | **interface** · `{ call, ir }` | TypeScript interface for `HoistableHCall` in UIVM Lowering Passes & Diagnostics (`UIVM401`–`UIVM403`). |
| `KeyedListLoweringEdit` | **interface** · `{ forNode, listExprText, itemParamName, indexParamName?, callbackNode, rewrittenForSource }` | TypeScript interface for `KeyedListLoweringEdit` in UIVM Lowering Passes & Diagnostics (`UIVM401`–`UIVM403`). |
| `KeyedListLoweringReport` | **interface** · `{ lowered, skipped }` | TypeScript interface for `KeyedListLoweringReport` in UIVM Lowering Passes & Diagnostics (`UIVM401`–`UIVM403`). |

### Solid 2 Module Codegen & Source Maps

| Symbol | Kind / Signature | Description |
|---|---|---|
| `compileSolidModule` | **function** · `(code: string, options: CompileSolidModuleOptions) => CompileSolidModuleResult` | Compiles a `.tsx`/`.jsx` (or AOT `.ts`) module to SolidJS 2.0 DOM/SSR/hydration code with `<template>` hoisting, keyed list lowering, and source maps. |
| `encodeVlq` | **function** · `(value: number) => string` | Encodes a signed integer into a Base64 VLQ segment for SourceMap v3 mappings. |
| `isReactiveExpression` | **function** · `(expr: ts.Expression) => boolean` | Classifies whether a JSX expression may read reactive signals, component props, or UIVM accessors and therefore requires effect/getter wrapping in Solid 2.0. |
| `CompileSolidModuleMetadata` | **interface** · `{ templatesHoisted, listsLowered, listsSkipped, hSubtreesHoisted }` | TypeScript interface for `CompileSolidModuleMetadata` in Solid 2 Module Codegen & Source Maps. |
| `CompileSolidModuleOptions` | **interface** · `{ filename, generate?, dev?, runtimeImport?, solidImport?, uivmPasses?, … (+6) }` | Configuration options interface for `CompileSolidModule`. |
| `CompileSolidModuleResult` | **interface** · `{ code, skipped, map, diagnostics, fieldDemands, metadata }` | Structured result type returned by `CompileSolidModule`. |
| `CompileTarget` | **type** · `"dom" \| "ssr" \| "hydrate"` | TypeScript type alias for `CompileTarget` in Solid 2 Module Codegen & Source Maps. |
| `SourceMapV3` | **interface** · `{ version, file, sources, sourcesContent?, names, mappings }` | TypeScript interface for `SourceMapV3` in Solid 2 Module Codegen & Source Maps. |

### TypeScript Parser Adapter & Source Spans

| Symbol | Kind / Signature | Description |
|---|---|---|
| `computeLineStarts` | **function** · `(code: string) => number[]` | Computes byte offsets of every line start in a source string for fast span mapping. |
| `createTypeScriptParserAdapter` | **function** · `() => ParserAdapter` | Creates a `ParserAdapter` backed by the TypeScript compiler AST parser. |
| `inferScriptKind` | **function** · `(filename: string) => ts.ScriptKind` | Infers a TypeScript `ScriptKind` (`TS`, `TSX`, `JS`, `JSX`) from a filename extension. |
| `offsetToLineCol` | **function** · `(lineStarts: readonly number[], offset: number, codeLength: number) => { readonly line: number; readonly column: numbe…` | Converts a character offset into 1-based `{ line, column }` coordinates using precomputed line starts. |
| `defaultParserAdapter` | **const** · `ParserAdapter` | Default TypeScript AST `ParserAdapter` used by `@doeixd/uivm/solid-compiler`. |
| `ParsedSource` | **interface** · `{ filename, code, scriptKind, sourceFile, lineStarts, positionToLineCol(), … (+2) }` | TypeScript interface for `ParsedSource` in TypeScript Parser Adapter & Source Spans. |
| `ParserAdapter` | **interface** · `{ name, parse() }` | TypeScript interface for `ParserAdapter` in TypeScript Parser Adapter & Source Spans. |
| `SpanInfo` | **interface** · `extends SourceSpan { start, end, endLine, endColumn }` | TypeScript interface for `SpanInfo` in TypeScript Parser Adapter & Source Spans. |

### Static Field-Demand Extraction

| Symbol | Kind / Signature | Description |
|---|---|---|
| `discoverSymbolMapsInFile` | **function** · `(parsed: ParsedSource) => { readonly viewNames: Record<string, string>; r…` | Discovers declared `view()`/`defineView()` and `defineSurface()` identifier-to-name mappings in a parsed file. |
| `extractFieldDemands` | **function** · `(code: string, filename: string, options?: ExtractFieldDemandsOptions) => readonly FieldDemand[]` | Extract UIVM `FieldDemand[]` from a single `.tsx`, `.jsx`, `.ts`, or `.js` file. |
| `extractModuleBindingsAndDemands` | **function** · `(parsed: ParsedSource, options?: ExtractFieldDemandsOptions) => ModuleDemandAnalysis` | Extracts UIVM reactive bindings, row field-read sites, and `FieldDemand[]` from a parsed UI module. |
| `extractProjectFieldDemands` | **function** · `(files: Readonly<Record<string, string>>, options?: { readonly parser?: ParserAdapter }) => readonly FieldDemand[]` | Extract UIVM `FieldDemand[]` across an entire project's file map, resolving cross-file `view(...)` / `defineView(...)` / `defineSurface(...)` symbol names automat… |
| `ExtractFieldDemandsOptions` | **interface** · `{ parser?, viewNameMap?, surfaceViewMap? }` | Configuration options interface for `ExtractFieldDemands`. |
| `ModuleDemandAnalysis` | **interface** · `{ demands, bindings, viewHandleNames, rowReads, viewCallSites }` | TypeScript interface for `ModuleDemandAnalysis` in Static Field-Demand Extraction. |
| `RowFieldReadSite` | **interface** · `{ viewName, field, span }` | TypeScript interface for `RowFieldReadSite` in Static Field-Demand Extraction. |
| `ViewReactiveReadSite` | **interface** · `{ variableName, viewName, method, node, span }` | TypeScript interface for `ViewReactiveReadSite` in Static Field-Demand Extraction. |

### Additional exports

| Symbol | Kind / Signature | Description |
|---|---|---|
| `DiscoveredFileSymbols` | **Interface** | `interface DiscoveredFileSymbols { readonly viewNames: Record<string, string>; readonly surfaceViews: Record<string, Record<string, string>>; readonly v…` |
| `HTML_TAGS` | **Variable** | `HTML_TAGS: ReadonlySet<string>` |
| `NATIVE_CAPTURE_EVENTS` | **Variable** | `NATIVE_CAPTURE_EVENTS: ReadonlySet<string>` |
| `ResolvedFileSymbolMaps` | **Interface** | `interface ResolvedFileSymbolMaps { readonly viewNameMap: Record<string, string>; readonly surfaceViewMap: Record<string, Record<string, string>>; reado…` |
| `ResolvedProjectSymbolMaps` | **Interface** | `interface ResolvedProjectSymbolMaps { readonly byFile: ReadonlyMap<string, ResolvedFileSymbolMaps>; readonly knownRelations: Readonly<Record<string, Re…` |
| `buildKnownRelationsFromGraph` | **Function** | Derives `knownRelations` (`viewName -> declared include field names`) from an |
| `resolveProjectSymbolMaps` | **Function** | `function resolveProjectSymbolMaps(parsedFiles: readonly ParsedSource[], extraKnownRelations?: Readonly<Record<string, readonly string[] \| ReadonlySet<s…` |

## `@doeixd/uivm/drizzle`

Drizzle tables, SQLite persistence, and `createD1Persistence`.

### Drizzle & SQLite Persistence & Subset Translation

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createDrizzlePersistence` | **function** · `(db: DrizzleDbLike, bindings: Readonly<Record<string, DrizzleTableBindi…, options: DrizzlePersistenceOptions) => ServerPersistenc…` | Creates a drop-in, zero-boilerplate transactional Drizzle ORM persistence adapter for `createServer({ persistence })`. |
| `createSqlitePersistence` | **function** · `(db: SqliteSyncLike, bindings: Readonly<Record<string, SqliteTableBindin…, options?: CreateSqlitePersistenceOptions) => SqlitePer…` | Creates a zero-boilerplate, zero-dependency synchronous SQLite persistence adapter for `createServer({ persistence, initialData })`. |
| `drizzleLoadSubset` | **function** · `(options: LoadSubsetOptions \| undefined) => DrizzleLoadSubsetPlan` | Map TanStack DB loadSubset options into Drizzle-friendly filters/sorts/limit. |
| `drizzleOrderBy` | **function** · `(orderBy: Parameters<typeof parseOrderByExpression>…) => Array<ParsedOrderBy>` | Convert a TanStack DB ORDER BY expression into simple sort specs. |
| `drizzleWhereAst` | **function** · `(expression: Parameters<typeof parseWhereExpression>[0]) => DrizzleWhereAst \| unknown \| null` | Convert a TanStack DB WHERE expression into a Drizzle-friendly operator AST. |
| `selectColumnsForView` | **function** · `(compiledPlans: CompiledPlanBundle \| undefined, viewName: string, tableName: string) => readonly string[] \| undefined` | Resolves the minimal SQL `SELECT` column list for `(viewName, tableName)` from a build-time `CompiledPlanBundle`. |
| `tableFromDrizzle` | **function** · `<TTable>(pgTable: TTable, options?: DrizzleTableOptions<TTable["$inferSelect"…) => Table<TTable["$inferSelect"], "server", TTable…` | Derive a typed `@doeixd/uivm-planner` server table descriptor from a Drizzle table object (e.g. `pgTable(...)`). `pgTable` itself is not imported at runtime. |
| `CreateSqlitePersistenceOptions` | **interface** · `{ autoMigrate?, wal? }` | Configuration options interface for `CreateSqlitePersistence`. |
| `DrizzleDbLike` | **interface** · `{ select(), insert(), update(), delete(), transaction?() }` | Structural duck-typed interface matching `DrizzleDb` without a hard runtime dependency. |
| `DrizzleLoadSubsetPlan` | **interface** · `{ filters, sorts, limit? }` | TypeScript interface for `DrizzleLoadSubsetPlan` in Drizzle & SQLite Persistence & Subset Translation. |
| `DrizzlePersistenceOptions` | **interface** · `{ eq, inArray?, and? }` | Configuration options interface for `DrizzlePersistence`. |
| `DrizzleTableBinding` | **interface** · `<Row> { table, keyColumn?, toDbRow?, fromDbRow? }` | TypeScript interface for `DrizzleTableBinding` in Drizzle & SQLite Persistence & Subset Translation. |
| `DrizzleTableOptions` | **interface** · `<Row, InputRow> extends TableOptions<Row, InputRow> { name? }` | Configuration options interface for `DrizzleTable`. |
| `DrizzleWhereAst` | **interface** · `{ op, args }` | TypeScript interface for `DrizzleWhereAst` in Drizzle & SQLite Persistence & Subset Translation. |
| `PersistenceMutationOp` | **interface** · `{ table, op, key, row? }` | TypeScript interface for `PersistenceMutationOp` in Drizzle & SQLite Persistence & Subset Translation. |
| `ServerPersistenceAdapter` | **interface** · `{ persist(), loadInitial?(), loadSubset?() }` | Pluggable persistence contract consumed by `createServer({ persistence })`. |
| `SqliteColumnSpec` | **interface** · `{ prop, name?, sqlType?, primary?, notNull?, isBoolean?, … (+1) }` | Declarative specification shape for `SqliteColumn`. |
| `SqlitePersistenceAdapter` | **interface** · `extends ServerPersistenceAdapter { loadInitial(), ensureTables(), seedIfEmpty() }` | TypeScript interface for `SqlitePersistenceAdapter` in Drizzle & SQLite Persistence & Subset Translation. |
| `SqliteStatementLike` | **interface** · `{ run(), all(), get?() }` | Structural duck-typed interface matching `SqliteStatement` without a hard runtime dependency. |
| `SqliteSyncLike` | **interface** · `{ exec(), prepare() }` | Structural synchronous SQLite database interface satisfied by Node 22+ `node:sqlite` (`DatabaseSync`), `better-sqlite3`, and `bun:sqlite`. |
| `SqliteTableBinding` | **interface** · `<Row> { table?, tableName?, keyColumn?, columns?, toDbRow?, fromDbRow? }` | TypeScript interface for `SqliteTableBinding` in Drizzle & SQLite Persistence & Subset Translation. |
| `SubsetLoadRequest` | **interface** · `{ table, params, limit?, columns? }` | TypeScript interface for `SubsetLoadRequest` in Drizzle & SQLite Persistence & Subset Translation. |

### TanStack DB Expression & Subset Helpers

| Symbol | Kind / Signature | Description |
|---|---|---|
| `parseLoadSubsetOptions` | **function** · `(options: { where?: BasicExpression<boolean>; order…) => { filters: Array<SimpleComparison>; sorts: Arra…` | Convenience function to get all LoadSubsetOptions in a pre-parsed format. Good starting point for simple use cases. |
| `parseOrderByExpression` | **function** · `(orderBy: OrderBy \| undefined \| null) => Array<ParsedOrderBy>` | Parses an ORDER BY expression into a simple array of sort specifications. |
| `parseWhereExpression` | **function** · `<T>(expr: BasicExpression<boolean> \| undefined \| nu…, options: ParseWhereOptions<T>) => T \| null` | Parses a WHERE expression into a custom format using provided handlers. |
| `LoadSubsetOptions` | **type** · `{ refetch?, where?, orderBy?, limit?, cursor?, offset?, … (+2) }` | Immutable request data. From submission onward, callers and adapters must not mutate these options, their expression trees, comparison options, or constant payloa… |
| `ParsedOrderBy` | **interface** · `{ field, direction, nulls, stringSort?, locale?, localeOptions?, … (+1) }` | Result of parsing an ORDER BY expression |
| `SimpleComparison` | **interface** · `{ field, operator, value? }` | Represents a simple comparison operation |

### Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts)

| Symbol | Kind / Signature | Description |
|---|---|---|
| `collectionFromDrizzle` | **function** · `<TTable, Key>(drizzleTable: TTable, options?: CollectionFromDrizzleOptions<DrizzleSelec…) => CollectionOptions<DrizzleSelectOf<TT…` | Derives a lazy, SSR-safe TanStack DB `CollectionOptions` descriptor directly from a Drizzle table object with zero module-level I/O or storage access. |
| `compileDrizzleArtifacts` | **function** · `(configured: ConfiguredDrizzleModel<any, any>, options?: CompileDrizzleArtifactsOptions) => CompiledDrizzleArtifacts` | Deterministically emits `{ server, shared, browser }` TypeScript source artifacts from a configured Drizzle model. |
| `fromDrizzle` | **function** · `<TSchema>(schemaMap: TSchema, options?: FromDrizzleOptions<TSchema>) => DrizzleModel<TSchema>` | Pure structural Drizzle schema normalizer. |
| `CollectionFromDrizzleOptions` | **interface** · `<Row, Key> { id?, key?, source? }` | Configuration options interface for `CollectionFromDrizzle`. |
| `ColumnKind` | **type** · `"string" \| "number" \| "boolean" \| "enum" \| "date" \| "json" \| "unknown"` | TypeScript type alias for `ColumnKind` in Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts). |
| `CompiledArtifactManifest` | **interface** · `{ entities, publishedColumns, privateColumnsOmitted }` | TypeScript interface for `CompiledArtifactManifest` in Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts). |
| `CompiledDrizzleArtifacts` | **interface** · `{ server, shared, browser, manifest }` | TypeScript interface for `CompiledDrizzleArtifacts` in Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts). |
| `CompileDrizzleArtifactsOptions` | **interface** · `{ banner? }` | Configuration options interface for `CompileDrizzleArtifacts`. |
| `ConfiguredCollectionsMap` | **type** · `<TSchema> = { readonly [E in keyof TSchema]: CollectionOptions<DrizzleSelectOf<TSchema[E]>, InferDrizzleKeyType<TSchema[E]> exten…` | TypeScript type alias for `ConfiguredCollectionsMap` in Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts). |
| `ConfiguredDrizzleModel` | **interface** · `<TSchema, TConfig> { model, tables, collections, fields, schemas, relations, … (+5) }` | TypeScript interface for `ConfiguredDrizzleModel` in Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts). |
| `ConfiguredEntityPhantom` | **interface** · `<Row, Insert, Key, Create, Patch, Relations> { row, insert, key, create, patch, relations }` | TypeScript interface for `ConfiguredEntityPhantom` in Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts). |
| `ConfiguredEntityRuntime` | **interface** · `{ normalized, publishSets, publishedFields, fieldConfigs, getKey, validateFieldValue }` | TypeScript interface for `ConfiguredEntityRuntime` in Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts). |
| `ConfiguredEntityTable` | **interface** · `<Row, Insert, Key, Create, Patch, Relations> extends Table<Row, "server", Insert> {}` | TypeScript interface for `ConfiguredEntityTable` in Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts). |
| `ConfiguredFieldsMap` | **type** · `<TSchema, TConfig> = { readonly [E in keyof TSchema]: { readonly [K in Extract<AllPublishedKeysOf<TConfig, E>, keyof DrizzleSelec…` | TypeScript type alias for `ConfiguredFieldsMap` in Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts). |
| `ConfiguredPersistenceBindings` | **type** · `<TSchema> = { readonly [E in keyof TSchema]: SqliteTableBinding<DrizzleSelectOf<TSchema[E]>> }` | TypeScript type alias for `ConfiguredPersistenceBindings` in Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts). |
| `ConfiguredSchemasMap` | **type** · `<TSchema, TConfig> = { readonly [E in keyof TSchema]: EntitySchemas<EntitySelectType<TSchema, TConfig, E>, EntityInsertPublicType…` | TypeScript type alias for `ConfiguredSchemasMap` in Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts). |
| `ConfiguredTablesMap` | **type** · `<TSchema, TConfig> = { readonly [E in keyof TSchema]: ConfiguredEntityTable<DrizzleSelectOf<TSchema[E]>, DrizzleInsertOf<TSchema[…` | TypeScript type alias for `ConfiguredTablesMap` in Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts). |
| `ConfigureModelInput` | **interface** · `<TSchema> { entities }` | TypeScript interface for `ConfigureModelInput` in Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts). |
| `CreateOf` | **type** · `<T> = T extends ConfiguredEntityTable<any, any, any, infer C, any, any> ? C : Partial<InsertOf<T>>` | Extract the public `publish.create` input type from a configured Drizzle entity table. |
| `DefaultProvenance` | **type** · `"none" \| "literal" \| "sql" \| "fn"` | TypeScript type alias for `DefaultProvenance` in Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts). |
| `DrizzleInsertOf` | **type** · `<T> = T extends { readonly $inferInsert: infer I } ? I extends object ? I : DrizzleSelectOf<T> : DrizzleSelectOf<T>` | TypeScript type alias for `DrizzleInsertOf` in Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts). |
| `DrizzleModel` | **interface** · `<TSchema> { entities, relations, configure() }` | TypeScript interface for `DrizzleModel` in Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts). |
| `DrizzleSchemaMap` | **type** · `Readonly<Record<string, DrizzleTableLike<any, any>>>` | TypeScript type alias for `DrizzleSchemaMap` in Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts). |
| `DrizzleSelectOf` | **type** · `<T> = T extends { readonly $inferSelect: infer R } ? R extends object ? R : Record<string, any> : Record<string, any>` | TypeScript type alias for `DrizzleSelectOf` in Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts). |
| `DrizzleTableLike` | **interface** · `<Row, Insert> { $inferSelect, $inferInsert?, [key]: any }` | Structural duck-typed interface matching `DrizzleTable` without a hard runtime dependency. |
| `EntityConfigureOptions` | **interface** · `<Row, Insert, TPublish> { tableName?, defaultId?, defaults?, fields?, publish?, rules?, … (+4) }` | Configuration options interface for `EntityConfigure`. |
| `EntityPublishPolicy` | **interface** · `<K> { read?, create?, patch?, filter?, sort? }` | TypeScript interface for `EntityPublishPolicy` in Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts). |
| `EntitySchemas` | **interface** · `<TSelect, TInsert, TCreate, TPatch> { select, insert, create, patch, update }` | TypeScript interface for `EntitySchemas` in Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts). |
| `FieldConstraintConfig` | **interface** · `<V> { trim?, minLength?, maxLength?, min?, max?, pattern?, … (+8) }` | Configuration descriptor for `FieldConstraint`. |
| `FieldControlKind` | **type** · `"text" \| "textarea" \| "number" \| "checkbox" \| "select" \| "date" \| "json" \| "custom"` | TypeScript type alias for `FieldControlKind` in Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts). |
| `FieldOf` | **type** · `<T, K> = RowOf<T>[K]` | Extract the exact field type `K` from a table or Drizzle schema object. |
| `FieldValidationResult` | **type** · `<T> = { ok, value, issues, … (+1) } \| { ok, issues, fieldErrors, … (+1) }` | Structured result type returned by `FieldValidation`. |
| `FromDrizzleOptions` | **interface** · `<TSchema> { keys? }` | Configuration options interface for `FromDrizzle`. |
| `InsertOf` | **type** · `<T> = T extends ConfiguredEntityTable<any, infer I, any, any, any, any> ? I : T extends Table<any, any, infer I> ? I : T exte…` | Extract the SQL insert type from a configured Drizzle table, UIVM `Table`, or Drizzle table. |
| `KeyOf` | **type** · `<T> = T extends ConfiguredEntityTable<any, any, infer K, any, any, any> ? K : T extends Collection<any, infer K, any, any, an…` | Extract the primary key type (preserving numeric vs string identity) from a table or collection. |
| `ModelSchema` | **interface** · `<Out, In> extends StandardSchemaV1<In, Out> { fields, effectSchema?, validate() }` | Effect `Schema` codec for `Model`. |
| `NormalizedColumnModel` | **interface** · `{ key, columnName, kind, sqlType, dataType, columnType, … (+13) }` | TypeScript interface for `NormalizedColumnModel` in Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts). |
| `NormalizedEntityModel` | **interface** · `{ id, tableName, columns, columnsByKey, columnsByName, primaryKeys, … (+6) }` | TypeScript interface for `NormalizedEntityModel` in Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts). |
| `NormalizedForeignKey` | **interface** · `{ name?, fromEntity, fromColumns, fromColumnNames, toEntity?, toTableName, … (+3) }` | TypeScript interface for `NormalizedForeignKey` in Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts). |
| `NormalizedRelation` | **interface** · `{ name, cardinality, direction, fromEntity, fromColumn, toEntity, … (+2) }` | TypeScript interface for `NormalizedRelation` in Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts). |
| `PatchOf` | **type** · `<T> = T extends ConfiguredEntityTable<any, any, any, any, infer P, any> ? P : Partial<RowOf<T>>` | Extract the public `publish.patch` input type from a configured Drizzle entity table. |
| `PublishedFieldMeta` | **interface** · `<V> { key, columnName, kind, nullable, required, hasDefault, … (+7) }` | TypeScript interface for `PublishedFieldMeta` in Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts). |
| `RelationsOf` | **type** · `<T> = T extends ConfiguredEntityTable<any, any, any, any, any, infer Rel> ? Rel : Readonly<Record<string, NormalizedRelation>>` | Extract the normalized relations map type from a configured Drizzle entity table. |
| `ReversibleKeyCodec` | **interface** · `<Row, Key> { encode, decode }` | TypeScript interface for `ReversibleKeyCodec` in Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts). |
| `RowOf` | **type** · `<T> = T extends ConfiguredEntityTable<infer R, any, any, any, any, any> ? R : T extends Table<infer R, any, any> ? R : T exte…` | Extract the row type from a configured Drizzle table, UIVM `Table`, Drizzle table, or view. |
| `TypedSqlitePersistenceAdapter` | **interface** · `<TSchema> extends Omit<SqlitePersistenceAdapter,… { loadInitial() }` | TypeScript interface for `TypedSqlitePersistenceAdapter` in Schema-First Derivation (`fromDrizzle`, `defineResource`, Artifacts). |
| `ViewOf` | **type** · `<V> = V extends DerivedViewDef<any, infer Out, any, any> ? Out : V extends ViewDef<any, infer Row> ? Row : never` | Extract the output row type from a `ViewDef` or `DerivedViewDef`. |

### Headless Forms, Filters & Grid Columns

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createFilters` | **function** · `<TDef>(def: TDef, options?: CreateFiltersOptions<FilterOf<TDef>>) => HeadlessFilters<TDef>` | Creates a reactive headless filter controller with URL codec sync from a Drizzle `ModelFiltersDef`. |
| `createForm` | **function** · `<TDef, TResult>(def: TDef, options?: CreateFormOptions<TDef, TResult>) => HeadlessForm<TDef, TResult>` | Instantiates a reactive headless form controller from a static `ModelFormDef`. |
| `defineModelFilters` | **function** · `<TRow, TFilterField, TConfig>(model: ConfiguredDrizzleModel<any, any>, entity: string, config: TConfig) => ModelFiltersDef<TRow,…` | Declares a typed `ModelFiltersDef` over a derived Drizzle entity's filterable fields. |
| `defineModelForm` | **function** · `<TRow, TAllowedField, TFields, TContext, TMode>(model: ConfiguredDrizzleModel<any, any>, entity: string, config: ModelFormConfig<…` | Declares a typed `ModelFormDef` over a derived Drizzle entity's publishable create/patch fields. |
| `defineModelGrid` | **function** · `<TRow, TReadField>(model: ConfiguredDrizzleModel<any, any>, entity: string, config: ModelGridConfig<TRow, TReadField>) => ModelGr…` | Declares a typed `ModelGridDef` over a derived Drizzle entity's readable columns. |
| `defineResource` | **function** · `<Row, TCreate, TEdit>(tableOrModel: unknown, config: ResourceConfig<Row, TCreate, TEdit>) => ResourceDef<Row, TCreate, TEdit>` | Composes headless list (grid + filters), create form, edit form, and detail contracts for an entity without auto-publishing routes or destructive endpoints. |
| `toTanStackColumns` | **function** · `<Row>(grid: ModelGridDef<Row>) => readonly TanStackColumnDefLike<Row>[]` | Adapts a headless `ModelGridDef` into TanStack Table v8-compatible column definitions with zero `@tanstack/react-table` runtime dependency. |
| `resource` | **const** · `typeof defineResource` | Ergonomic alias for `defineResource`. |
| `CreateFiltersOptions` | **interface** · `<TState> { initial?, singleton?, syncUrl?, urlAdapter?, history? }` | Configuration options interface for `CreateFilters`. |
| `CreateFormOptions` | **interface** · `<TDef, TResult> { id?, context?, initial?, draft?, submit?, onSuccess?, … (+1) }` | Configuration options interface for `CreateForm`. |
| `DraftOf` | **type** · `<F> = F extends ModelFormDef<infer TRow, infer TFieldKey, any, any> ? { [K in TFieldKey]: TRow[K] } : never` | TypeScript type alias for `DraftOf` in Headless Forms, Filters & Grid Columns. |
| `DraftStoreLike` | **interface** · `<T> { get(), set(), subscribe?() }` | Structural duck-typed interface matching `DraftStore` without a hard runtime dependency. |
| `ErrorsOf` | **type** · `<F> = F extends ModelFormDef<any, infer TFieldKey, any, any> ? Partial<Record<TFieldKey \| "_form", string>> : never` | TypeScript type alias for `ErrorsOf` in Headless Forms, Filters & Grid Columns. |
| `FieldFilterConfig` | **interface** · `{ all?, allLabel?, urlKey?, label?, defaultValue?, optionLabels? }` | Configuration descriptor for `FieldFilter`. |
| `FilterFieldHandle` | **interface** · `<V> { name, label, urlKey, allValue?, options, value, … (+2) }` | Live handle returned by `FilterField` with reactive state and cleanup controls. |
| `FilterOf` | **type** · `<F> = F extends ModelFiltersDef<any, infer TState> ? TState : never` | TypeScript type alias for `FilterOf` in Headless Forms, Filters & Grid Columns. |
| `FilterStateFromConfig` | **type** · `<TRow, TConfig> = { -readonly [K in keyof TConfig & string]: K extends "search" ? string : K extends keyof TRow ? FilterFieldValu…` | Configuration descriptor for `FilterStateFrom`. |
| `FormFieldHandle` | **interface** · `<V> { id, errorId, name, label, description?, placeholder?, … (+13) }` | Live handle returned by `FormField` with reactive state and cleanup controls. |
| `FormFieldKeysOfSpec` | **type** · `<TSpec> = TSpec extends readonly (infer K extends string)[] ? K : TSpec extends Record<string, any> ? { [K in keyof TSpec & strin…` | Declarative specification shape for `FormFieldKeysOf`. |
| `FormFieldOption` | **interface** · `<V> { value, label }` | TypeScript interface for `FormFieldOption` in Headless Forms, Filters & Grid Columns. |
| `FormSubmitContext` | **interface** · `<TDef> { input, context, revision }` | Execution context passed to `FormSubmit` callbacks. |
| `FormSubmitResult` | **type** · `<TDef, TResult> = { ok, value, input, … (+1) } \| { ok, skipped?, reason?, … (+3) }` | Structured result type returned by `FormSubmit`. |
| `GridColumnConfig` | **interface** · `<V, Row> { label?, editable?, sortable?, control?, optionLabels?, render? }` | Configuration descriptor for `GridColumn`. |
| `GridSelectionHandle` | **interface** · `{ scope, selectedKeys, isSelected(), toggle(), select(), clear() }` | Live handle returned by `GridSelection` with reactive state and cleanup controls. |
| `HeadlessFilters` | **type** · `<TDef> = { readonly def: TDef; readonly state: LiveValue<Readonly<FilterOf<TDef>>>; readonly isDefault: LiveValue<boolean>; read…` | TypeScript type alias for `HeadlessFilters` in Headless Forms, Filters & Grid Columns. |
| `HeadlessForm` | **interface** · `<TDef, TResult> { id, def, fields, pending, error, errors, … (+10) }` | TypeScript interface for `HeadlessForm` in Headless Forms, Filters & Grid Columns. |
| `HiddenContextInput` | **interface** · `{ type, name, value }` | TypeScript interface for `HiddenContextInput` in Headless Forms, Filters & Grid Columns. |
| `InputOf` | **type** · `<F> = F extends ModelFormDef<infer TRow, infer TFieldKey, any, infer TMode> ? TMode extends "edit" ? Partial<Pick<TRow, TFiel…` | TypeScript type alias for `InputOf` in Headless Forms, Filters & Grid Columns. |
| `ModelFiltersConfig` | **type** · `<TFilterField> = { readonly search?: SearchFilterConfig<TFilterField> } & { readonly [K in TFilterField]?: true \| FieldFilterConf…` | Configuration descriptor for `ModelFilters`. |
| `ModelFiltersDef` | **interface** · `<TRow, TState> { entity, fieldNames, fields, defaults, urlQuery, parseUrl(), … (+2) }` | Compiled/declared definition descriptor for `ModelFilters`. |
| `ModelFormConfig` | **interface** · `<TAllowedField, TFields, TContext, TMode> { name, mode, fields, context?, reset?, actionUrl? }` | Configuration descriptor for `ModelForm`. |
| `ModelFormDef` | **interface** · `<TRow, TFieldKey, TContextKey, TMode> { entity, name, mode, actionUrl, fieldNames, context, … (+7) }` | Compiled/declared definition descriptor for `ModelForm`. |
| `ModelFormFieldOverride` | **interface** · `{ label?, description?, placeholder?, control?, rows?, step?, … (+5) }` | TypeScript interface for `ModelFormFieldOverride` in Headless Forms, Filters & Grid Columns. |
| `ModelFormFieldsSpec` | **type** · `<K> = readonly K[] \| { readonly [P in K]?: true \| ModelFormF…` | Declarative specification shape for `ModelFormFields`. |
| `ModelFormHandlerOptions` | **interface** · `<TInput, TContext, TResult> { resolveContext?, authorize?, submit, redirectTo?, onError? }` | Configuration options interface for `ModelFormHandler`. |
| `ModelGridColumnDef` | **interface** · `<Row, K> { key, label, kind, editable, sortable, control, … (+3) }` | Compiled/declared definition descriptor for `ModelGridColumn`. |
| `ModelGridConfig` | **interface** · `<TRow, TReadField> { columns, hiddenDeps?, selectable?, pagination? }` | Configuration descriptor for `ModelGrid`. |
| `ModelGridDef` | **interface** · `<Row> { entity, keyColumn, getKey, columns, requiredProjection, editableFields, … (+6) }` | Compiled/declared definition descriptor for `ModelGrid`. |
| `ResolvedFilterFieldMeta` | **interface** · `{ name, kind, label, placeholder?, urlKey, defaultValue, … (+4) }` | TypeScript interface for `ResolvedFilterFieldMeta` in Headless Forms, Filters & Grid Columns. |
| `ResolvedFormFieldMeta` | **interface** · `<V> { name, columnName, kind, label, description?, placeholder?, … (+12) }` | TypeScript interface for `ResolvedFormFieldMeta` in Headless Forms, Filters & Grid Columns. |
| `ResourceConfig` | **interface** · `<Row, TCreate, TEdit> { entity?, list?, create?, edit?, detail?, policies? }` | Configuration descriptor for `Resource`. |
| `ResourceDef` | **interface** · `<Row, TCreate, TEdit> { entity, table, list?, create?, edit?, detail?, … (+4) }` | Compiled/declared definition descriptor for `Resource`. |
| `ResourceDetailConfig` | **interface** · `{ as?, fields? }` | Configuration descriptor for `ResourceDetail`. |
| `ResourceListConfig` | **interface** · `<Row> { grid?, filters? }` | Configuration descriptor for `ResourceList`. |
| `ResourcePolicies` | **interface** · `{ allowDelete?, requireContext? }` | TypeScript interface for `ResourcePolicies` in Headless Forms, Filters & Grid Columns. |
| `SearchFilterConfig` | **interface** · `<TFilterField> { fields, urlKey?, label?, placeholder?, defaultValue? }` | Configuration descriptor for `SearchFilter`. |
| `TanStackColumnDefLike` | **interface** · `<Row> { id, accessorKey, accessorFn, header, enableSorting, meta }` | Structural TanStack Table v8 `ColumnDef`-compatible descriptor (zero runtime dependency on `@tanstack/react-table`). |

### Additional exports

| Symbol | Kind / Signature | Description |
|---|---|---|
| `CreateD1PersistenceOptions` | **Interface** | `interface CreateD1PersistenceOptions { readonly atomic?: boolean; readonly seedBatchSize?: number; readonly seedVersion?: number; readonly seedKey?: string; }` |
| `D1ColumnSpec` | **TypeAlias** | `type D1ColumnSpec = SqliteColumnSpec;` |
| `D1DatabaseLike` | **Interface** | `interface D1DatabaseLike { prepare(query: string): D1PreparedStatementLike; batch<T = unknown>(statements: readonly D1PreparedStatementLike[]): Promise…` |
| `D1PersistenceAdapter` | **Interface** | `interface D1PersistenceAdapter extends ServerPersistenceAdapter { migrate(): Promise<void>; seedIfEmpty(data: Readonly<Record<string, readonly Record<s…` |
| `D1PreparedStatementLike` | **Interface** | `interface D1PreparedStatementLike { bind(...values: unknown[]): D1PreparedStatementLike; all<T = Record<string, unknown>>(): Promise<{ readonly results…` |
| `D1ResultLike` | **Interface** | `interface D1ResultLike<T = Record<string, unknown>> { readonly results?: readonly T[]; readonly success?: boolean; readonly error?: string; }` |
| `D1TableBinding` | **TypeAlias** | `type D1TableBinding<Row extends Record<string, unknown> = Record<string, unknown>> = SqliteTableBinding<Row>;` |
| `ServerPersistOp` | **TypeAlias** | `type ServerPersistOp = PersistenceMutationOp;` |
| `SqliteColumnReferenceSpec` | **Interface** | `interface SqliteColumnReferenceSpec { readonly table: string; readonly column: string; readonly onDelete?: SqliteForeignKeyAction; readonly onUpdate?: …` |
| `SqliteForeignKeyAction` | **TypeAlias** | `type SqliteForeignKeyAction = "cascade" \| "restrict" \| "no action" \| "set null" \| "set default";` |
| `createD1Persistence` | **Function** | Persist writes and load subsets using Cloudflare D1. For atomic integer operations set `atomic: true`, await `migrate()`, then pass the whole adapter to the server. |

## `@doeixd/uivm/rpc`

`IvmRpcGroup` and `createTransportFromRpcClient`.

### Effect RPC Transport Adapter

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createRpcServerBridge` | **function** · `() => RpcServerBridge` | Bridges an `IvmServer` to Effect RPC handlers (`IvmRpcGroup`). |
| `createTransportFromRpcClient` | **function** · `(rpcClient: IvmRpcClient, options?: { readonly onError?: (error: unknown) =>…) => RpcClientTransport` | Wraps any Effect `RpcClient<IvmRpcs>` (backed by WebSocket, HTTP/NDJSON, Web Worker, or `RpcTest.makeClient`) as a standard `@doeixd/uivm` `Transport`. |
| `IvmRpcGroup` | **const** · `RpcGroup.RpcGroup<Rpc.Rpc<"uivm.subscribe", Schema.Struct<{ cutId: Schema.String; view: Schema.String; params: Schema.$Record<Sch…` | Shared typed Effect `RpcGroup` for `@doeixd/uivm` cut streams & mutations. |
| `MutateBatchRpc` | **const** · `Rpc.Rpc<"uivm.mutateBatch", Schema.Struct<{ clientSeq: Schema.Number; clientId: Schema.optionalKey<Schema.String>; ops: Schema.$A…` | Effect RPC definition (`"uivm.mutateBatch"`) for atomic multi-op mutations. |
| `MutateRpc` | **const** · `Rpc.Rpc<"uivm.mutate", Schema.Struct<{ clientSeq: Schema.Number; clientId: Schema.optionalKey<Schema.String>; table: Schema.Strin…` | Effect RPC definition (`"uivm.mutate"`) for single-row mutations. |
| `SubscribeRpc` | **const** · `Rpc.Rpc<"uivm.subscribe", Schema.Struct<{ cutId: Schema.String; view: Schema.String; params: Schema.$Record<Schema.String, Schema…` | Effect RPC streaming definition (`"uivm.subscribe"`) for live `DeltaFrame` streams. |
| `UnsubscribeRpc` | **const** · `Rpc.Rpc<"uivm.unsubscribe", Schema.Struct<{ cutId: Schema.String }>, Schema.Void, Schema.Never, never, never>` | Effect RPC definition (`"uivm.unsubscribe"`) for closing a server cut. |
| `UpdateParamsRpc` | **const** · `Rpc.Rpc<"uivm.updateParams", Schema.Struct<{ cutId: Schema.String; params: Schema.$Record<Schema.String, Schema.$Array<Schema.Unk…` | Effect RPC definition (`"uivm.updateParams"`) for incremental cut parameter updates. |
| `IvmRpcClient` | **type** · `RpcClient.RpcClient<IvmRpcs, any>` | TypeScript type alias for `IvmRpcClient` in Effect RPC Transport Adapter. |
| `IvmRpcs` | **type** · `RpcGroup.Rpcs<typeof IvmRpcGroup>` | TypeScript type alias for `IvmRpcs` in Effect RPC Transport Adapter. |
| `RpcClientTransport` | **interface** · `extends Transport { status, lastWatermark, close() }` | TypeScript interface for `RpcClientTransport` in Effect RPC Transport Adapter. |
| `RpcServerBridge` | **interface** · `{ serverTransport, handlersLayer, dispose() }` | TypeScript interface for `RpcServerBridge` in Effect RPC Transport Adapter. |


## `@doeixd/uivm/devtools`

Element picker, live query inspection, and trace recording.

### Floating DevTools Overlay & Scheduler/Navigation Lane Types

| Symbol | Kind / Signature | Description |
|---|---|---|
| `ReadDecision` | **type** | Result of `planRead`, including displayable fields, missing membership and relations, editor readiness and the exact read still needed. |
| `createReadTracer` | **function** | Track a single destination at a time with bounded session-local history and explicit visible and editable marks. |
| `planRead` | **function** | Recommend an acquisition strategy from passive coverage without dispatching a request. |
| `mountDevtools` | **function** · `(client: DevtoolsClientLike, options?: MountDevtoolsOptions) => DevtoolsHandle` | Mounts the zero-dep floating DevTools overlay (Views, State, Activity, Scheduler & Navigation lanes, Element Picker, Trace Profiler). |
| `DevtoolsClientEvent` | **interface** · `{ type, cutId?, view?, params?, watermark?, deltaCount?, … (+9) }` | Structured observability/lifecycle event payload for floating devtools overlay & scheduler/navigation lane types. |
| `DevtoolsClientLike` | **interface** · `{ inspect(), subscribeEvents?(), status? }` | Structural duck-typed interface matching `DevtoolsClient` without a hard runtime dependency. |
| `DevtoolsCutSnapshot` | **interface** · `{ cutId, view, params, watermark, plan, stats, … (+1) }` | Read-only diagnostic/inspection snapshot shape for `DevtoolsCut`. |
| `DevtoolsDerivedSnapshot` | **interface** · `{ name, kind, sources, visible?, sample? }` | Read-only diagnostic/inspection snapshot shape for `DevtoolsDerived`. |
| `DevtoolsHandle` | **interface** · `{ recorder, refresh(), setOpen(), isOpen(), setTheme(), getTheme(), … (+3) }` | Live handle returned by `Devtools` with reactive state and cleanup controls. |
| `DevtoolsInspectSnapshot` | **interface** · `{ lastWatermark, status?, activeCuts, derivedViews?, pendingMutations, localTables, … (+4) }` | Read-only diagnostic/inspection snapshot shape for `DevtoolsInspect`. |
| `DevtoolsLocalTableDetail` | **interface** · `{ name, sourceId?, ownership?, readiness?, execution?, rows, … (+4) }` | TypeScript interface for `DevtoolsLocalTableDetail` in Floating DevTools Overlay & Scheduler/Navigation Lane Types. |
| `DevtoolsNavigationRecord` | **interface** · `{ navigationId, from?, to?, displayedRoute?, requestedRoute?, phase, … (+19) }` | TypeScript interface for `DevtoolsNavigationRecord` in Floating DevTools Overlay & Scheduler/Navigation Lane Types. |
| `DevtoolsOutletLike` | **interface** · `{ transition?, getTransitionHistory?() }` | Structural duck-typed interface matching `DevtoolsOutlet` without a hard runtime dependency. |
| `DevtoolsSchedulerJobSnapshot` | **interface** · `{ id, view, priority?, requestedPriority?, effectivePriority, state?, … (+16) }` | Read-only diagnostic/inspection snapshot shape for `DevtoolsSchedulerJob`. |
| `DevtoolsSchedulerSnapshot` | **interface** · `{ jobs, activeHolds?, activeHoldReasons?, holdCount?, inFlightCount?, metrics?, … (+1) }` | Read-only diagnostic/inspection snapshot shape for `DevtoolsScheduler`. |
| `DevtoolsStatusSnapshot` | **interface** · `{ online, queuedMutations, pendingMutations, activeCuts, watermark }` | Read-only diagnostic/inspection snapshot shape for `DevtoolsStatus`. |
| `MountDevtoolsOptions` | **interface** · `{ target?, initiallyOpen?, maxEvents?, position?, theme?, recorder?, … (+1) }` | Configuration options interface for `MountDevtools`. |

### Passive `TraceEvent` v1 Protocol, Redaction, Attribution & Explainer

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createTraceRecorder` | **function** · `(client: Pick<DevtoolsClientLike, "subscribeEvents…, options?: TraceRecorderOptions) => TraceRecorder` | Creates a bounded count+byte ring-buffer `TraceEvent` v1 recorder with profiling and private-by-default redaction. |
| `createViteDevtoolsAdapter` | **function** · `(client: DevtoolsClientLike, externalRecorder?: TraceRecorder) => ViteDevtoolsAdapter` | Creates a read-only host adapter exposing snapshot, cursor streaming, DOM inspection, explainer, and redacted trace export for Vite DevTools / CLI. |
| `explainClientState` | **function** · `(snapshot: DevtoolsInspectSnapshot, events: readonly TraceEvent[], query: ExplainQuery) => ExplainResult` | Answers structured causal queries (`row-disappeared`, `why-not-updated`, `why-refetched`) from client snapshots and trace events. |
| `inspectDomNode` | **function** · `(node: Node \| null \| undefined) => DomAttributionChain \| undefined` | Walks ancestors of a DOM node through the WeakMap attribution registry to return its full `DomAttributionChain`. |
| `isSensitiveTraceKey` | **function** · `(key: string) => boolean` | Runtime type guard checking whether a value is a valid `SensitiveTraceKey`. |
| `redactTraceValue` | **function** · `(value: unknown, options?: RedactOptions) => unknown` | Recursively sanitizes values before display, copy, or export: strips sensitive keys, truncates long strings, breaks cycles, handles binary views / Maps / Sets / E… |
| `registerDomAttribution` | **function** · `(node: Node, meta: DomAttributionMeta) => void` | Associates passive `DomAttributionMeta` with a DOM node in a `WeakMap` (zero strong node references) for Element Picker inspection. |
| `DomAttributionChain` | **interface** · `{ target, nearest, chain, resolved }` | TypeScript interface for `DomAttributionChain` in Passive `TraceEvent` v1 Protocol, Redaction, Attribution & Explainer. |
| `DomAttributionEntry` | **interface** · `{ tagName, meta }` | TypeScript interface for `DomAttributionEntry` in Passive `TraceEvent` v1 Protocol, Redaction, Attribution & Explainer. |
| `DomAttributionMeta` | **interface** · `{ kind?, label?, binding?, component?, surface?, view?, … (+9) }` | TypeScript interface for `DomAttributionMeta` in Passive `TraceEvent` v1 Protocol, Redaction, Attribution & Explainer. |
| `DomSourceSpan` | **interface** · `{ file, line?, column? }` | TypeScript interface for `DomSourceSpan` in Passive `TraceEvent` v1 Protocol, Redaction, Attribution & Explainer. |
| `ExplainConfidence` | **type** · `"observed" \| "inferred" \| "unknown"` | TypeScript type alias for `ExplainConfidence` in Passive `TraceEvent` v1 Protocol, Redaction, Attribution & Explainer. |
| `ExplainQuery` | **type** · `{ kind: "row-disappeared", … } \| { kind: "why-not-updated", … } \| { kind: "why-refetched", … }` | TypeScript type alias for `ExplainQuery` in Passive `TraceEvent` v1 Protocol, Redaction, Attribution & Explainer. |
| `ExplainResult` | **interface** · `{ query, summary, confidence, causes, steps, unknownReasons }` | Structured result type returned by `Explain`. |
| `ExplainStep` | **interface** · `{ stage, confidence, detail, eventId?, traceId? }` | TypeScript interface for `ExplainStep` in Passive `TraceEvent` v1 Protocol, Redaction, Attribution & Explainer. |
| `RedactedTraceExport` | **interface** · `{ version, exportedAt, generation, summary, events }` | TypeScript interface for `RedactedTraceExport` in Passive `TraceEvent` v1 Protocol, Redaction, Attribution & Explainer. |
| `RedactOptions` | **interface** · `{ maxStringLength?, maxDepth?, maxArrayLength? }` | Configuration options interface for `Redact`. |
| `TraceBatch` | **interface** · `{ events, nextCursor, gap, droppedCount }` | TypeScript interface for `TraceBatch` in Passive `TraceEvent` v1 Protocol, Redaction, Attribution & Explainer. |
| `TraceCursor` | **interface** · `{ generation, seq }` | TypeScript interface for `TraceCursor` in Passive `TraceEvent` v1 Protocol, Redaction, Attribution & Explainer. |
| `TraceEvent` | **interface** · `{ version, generation, seq, origin, traceId, eventId, … (+10) }` | Structured observability/lifecycle event payload for passive `traceevent` v1 protocol, redaction, attribution & explainer. |
| `TraceEventInput` | **interface** · `{ origin?, traceId?, eventId?, parentIds?, definitionId, instanceId?, … (+7) }` | TypeScript interface for `TraceEventInput` in Passive `TraceEvent` v1 Protocol, Redaction, Attribution & Explainer. |
| `TraceEventKind` | **type** · `"write" \| "send" \| "commit" \| "ack" \| "delta" \| "reconcile" \| "derive" \| "bind" \| "dispose" \| "reject" \| "hydrate" \| "preload" \|…` | TypeScript type alias for `TraceEventKind` in Passive `TraceEvent` v1 Protocol, Redaction, Attribution & Explainer. |
| `TraceEventOrigin` | **type** · `"browser" \| "server"` | TypeScript type alias for `TraceEventOrigin` in Passive `TraceEvent` v1 Protocol, Redaction, Attribution & Explainer. |
| `TraceProfileSummary` | **interface** · `{ active, startedAt?, stoppedAt?, elapsedMs, totalEvents, writes, … (+11) }` | TypeScript interface for `TraceProfileSummary` in Passive `TraceEvent` v1 Protocol, Redaction, Attribution & Explainer. |
| `TraceRecorder` | **interface** · `{ version, cursor(), getEventsSince(), subscribeFrom(), record(), startProfiling(), … (+7) }` | TypeScript interface for `TraceRecorder` in Passive `TraceEvent` v1 Protocol, Redaction, Attribution & Explainer. |
| `TraceRecorderOptions` | **interface** · `{ maxEvents?, maxBytes?, generation?, now? }` | Configuration options interface for `TraceRecorder`. |
| `TraceRecorderStats` | **interface** · `{ count, bytes, droppedCount, maxEvents, maxBytes, generation, … (+1) }` | TypeScript interface for `TraceRecorderStats` in Passive `TraceEvent` v1 Protocol, Redaction, Attribution & Explainer. |
| `ViteDevtoolsAdapter` | **interface** · `{ version, snapshot(), subscribeFrom(), inspectNode(), explain(), startProfiling(), … (+3) }` | TypeScript interface for `ViteDevtoolsAdapter` in Passive `TraceEvent` v1 Protocol, Redaction, Attribution & Explainer. |
| `ViteDevtoolsSnapshot` | **interface** · `{ version, generation, cursor, capabilities, snapshot, profile }` | Read-only diagnostic/inspection snapshot shape for `ViteDevtools`. |

### Additional exports

| Symbol | Kind / Signature | Description |
|---|---|---|
| `DevtoolsPendingWrite` | **Interface** | `interface DevtoolsPendingWrite { readonly clientSeq: number; readonly kind?: "mutation" \| "action"; readonly table?: string; readonly op?: string; read…` |
| `DevtoolsPlanHalf` | **Interface** | `interface DevtoolsPlanHalf { readonly where?: readonly unknown[]; readonly rootWhere?: readonly unknown[]; readonly joins: readonly unknown[]; readonly…` |

## `@doeixd/uivm/testing`

In-memory harnesses, fixtures, and multi-client testing.

- Shared with [@doeixd/uivm/client](#doeixduivmclient) — `NormalizeViewRow`

### In-Memory Test Harness & Surface Test Helpers

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createMemoryHarness` | **function** · `(options: MemoryHarnessOptions) => MemoryHarness` | Spins up a deterministic in-memory server, client, and async transport harness with `flush()` and `dispose()` for tests. |
| `createTestApp` | **function** · `(options: TestAppOptions) => TestApp` | Boots an in-memory server + `createOfflineTransport` + client for deterministic app-level tests, including offline toggling and clean-teardown assertions. |
| `fixture` | **function** · `<TView>(view: TView, row: ViewRow<TView>) => ViewRow<TView>` | Constructs a type-checked row fixture matching a `ViewDef`'s inferred row shape. |
| `resolveTestSurface` | **function** · `<Spec, Props, Out>(surface: Surface<Spec, Props, Out>, options: ResolveTestSurfaceOptions<Spec, Props, Ou…) => Promise<ResolvedTe…` | Boots a full in-memory test app (`server` + `offline` transport + `client`), resolves a `Surface`'s declared requirements (and optionally runs `mountFn`), and ver… |
| `mountTestSurface` | **const** · `typeof resolveTestSurface` | Ergonomic alias for `resolveTestSurface` (pass `mountFn` to attach a DOM renderer). |
| `MemoryHarness` | **interface** · `{ transport, server, client, flush(), dispose() }` | TypeScript interface for `MemoryHarness` in In-Memory Test Harness & Surface Test Helpers. |
| `MemoryHarnessOptions` | **interface** · `{ views, tables, initialData?, localData?, localTables?, server?, … (+1) }` | Configuration options interface for `MemoryHarness`. |
| `ResolvedTestSurface` | **interface** · `<Spec, Out> extends TestApp { req, rendered?, dispose(), unmount() }` | TypeScript interface for `ResolvedTestSurface` in In-Memory Test Harness & Surface Test Helpers. |
| `ResolveTestSurfaceOptions` | **type** · `<Spec, Props, Out> = Omit<TestAppOptions, "views" \| "tables"> & { /** Table array or 'DbSchema' ('createDb(...)'). Auto-inferred…` | Configuration options interface for `ResolveTestSurface`. |
| `TableListInput` | **type** · `readonly AnyTableSource[] \| { tableList, localTables? }` | TypeScript type alias for `TableListInput` in In-Memory Test Harness & Surface Test Helpers. |
| `TestApp` | **interface** · `{ harness, transport, offline, server, client, setOnline(), … (+2) }` | TypeScript interface for `TestApp` in In-Memory Test Harness & Surface Test Helpers. |
| `TestAppOptions` | **interface** · `extends MemoryHarnessOptions { offline? }` | Configuration options interface for `TestApp`. |
| `TestDisposeOptions` | **interface** · `{ assertClean? }` | Configuration options interface for `TestDispose`. |
| `ViewRow` | **type** · `<TView> = TView extends ViewDef<any, infer Row> ? Row : never` | TypeScript type alias for `ViewRow` in In-Memory Test Harness & Surface Test Helpers. |

### Multi-Client Network & Conflict Test Harness

| Symbol | Kind / Signature | Description |
|---|---|---|
| `createMultiClientTestApp` | **function** · `<TTables, TCommands>(options: MultiClientTestAppOptions<TTables, TComma…) => MultiClientTestApp<TTables, TCommands>` | Multi-client deterministic test harness: one shared `IvmServer` with isolated per-client `InMemoryTransport` + `OfflineTransport` + mutation delay gate + `Submiss… |
| `ClientNetworkController` | **interface** · `{ online, disconnect(), reconnect(), delayMutations(), releaseMutations(), delayedCount(), … (+1) }` | TypeScript interface for `ClientNetworkController` in Multi-Client Network & Conflict Test Harness. |
| `MultiClientHandle` | **interface** · `<TTables, TCommands> { name, client, db, tracker, pending, submissions, … (+8) }` | Live handle returned by `MultiClient` with reactive state and cleanup controls. |
| `MultiClientInstanceOptions` | **interface** · `{ localData?, offline?, tracker? }` | Configuration options interface for `MultiClientInstance`. |
| `MultiClientTestApp` | **interface** · `<TTables, TCommands> { db, server, commands, client(), seed(), settle(), … (+1) }` | TypeScript interface for `MultiClientTestApp` in Multi-Client Network & Conflict Test Harness. |
| `MultiClientTestAppOptions` | **interface** · `<TTables, TCommands> { db, views, commands?, initialData?, localData?, server?, … (+3) }` | Configuration options interface for `MultiClientTestApp`. |


## `@doeixd/uivm/pipeline`

Transport observers, latency simulation, and offline behavior.

- Shared with [@doeixd/uivm/server](#doeixduivmserver) — `ControlContext`, `ControlMiddleware`, `ControlNext`, `RouteKind`, `RouteMiddleware`, `RouteMiddlewareContext`, `RouteMiddlewareNext`

| Symbol | Kind / Signature | Description |
|---|---|---|
| `BundleDefinition` | **Interface** | Registered views, parameter mapping, sibling index and initial delivery limits. |
| `mountDetailParts` | **function** | Start named, independently retryable keyed views for one route. Call `group.parts.discussion.read.retry()` on failure and `group.dispose()` on teardown. |
| `BundlePartEvent` | **Interface** | Terminal status of one offered page, index or detail cut. Includes a watermark when a frame was observed. |
| `defineBundle` | **function** | Validate one ordered list and one keyed detail view. Optional `parent` requires a primary-key lookup and a list limit of 1–100. Optional `index: { view, maxRows, maxBytes }` adds a complete sibling index in the same order. `sameWatermark: true` checks initial frames only. With it, `overflowPreview: { view, maxBytes }` can supply read-only root fields for skipped threads using a separate minimal projection. Register all views and the bundle on the server. |
| `createBundleClient` | **function** | Wrap the transport before creating the client and bind the client before mounting. Use `fromParent` to restrict project-triggered pages and `pending: pages.pendingPage` in navigation warming. Page, detail and index snapshots share the byte budget. `onPart` observes terminal outcomes for each offered cut. |
| `AuthorizedPrefix` | **Interface** | Server-owned ordered page, scope and revision guard, independent child authorization, matching and encoding callbacks. |
| `resolveAuthorizedPrefix` | **function** | Select up to ten authorized members by default, with a 128 KiB encoded-part budget. Returns partial results or a safe fallback. |
| `IntentBase` | **Interface** | Authoritative value and numeric version for one entity. |
| `PendingIntent` | **Interface** | Edit paired with a unique operation ID. |
| `IntentWrite` | **Interface** | Pending edit plus entity key and expected version at dispatch. |
| `IntentSnapshot` | **Interface** | Confirmed base, optimistic value, pending edits and rejected drafts. |
| `IntentQueue` | **Interface** | Confirm, watch, enqueue, retry, dismiss or evict keyed edits. |
| `createIntentQueue` | **function** | Serialize edits per key above route lifetime. Requires a pure reducer and a versioned write adapter that reconciles uncertain delivery. |
| `DelayControlOptions` | **Interface** | `interface DelayControlOptions { readonly lane?: string \| ((ctx: ControlContext) => string \| undefined); readonly bypass?: (message: ClientMessage, ctx:…` |
| `DelayTransportCapabilities` | **Interface** | `interface DelayTransportCapabilities { dropPending(reason?: unknown): number; setOfflineReplay(enabled: boolean): void; setConnected(connected: boolean…` |
| `DelayTransportOptions` | **Interface** | `interface DelayTransportOptions { readonly lane?: string \| ((message: ClientMessage \| ServerMessage) => string \| undefined); readonly bypass?: (message…` |
| `LatencyClock` | **Interface** | Zero-dependency bounded, keyed arrival-deadline FIFO latency scheduler. |
| `LatencyController` | **Interface** | `interface LatencyController { get(lane?: string): number; set(ms: number, lane?: string): number; schedule<T>(task: () => T \| Promise<T>, options?: Lat…` |
| `LatencyOptions` | **Interface** | `interface LatencyOptions { readonly defaultDelayMs?: number; readonly maxDelayMs?: number; readonly maxPendingPerLane?: number; readonly maxPendingTota…` |
| `LatencyOverflowError` | **Class** | `class LatencyOverflowError extends Error { readonly reason: LatencyOverflowReason; readonly lane: string; constructor(reason: LatencyOverflowReason, la…` |
| `LatencyOverflowReason` | **TypeAlias** | `type LatencyOverflowReason = "lane" \| "total" \| "closed";` |
| `LatencyScheduleOptions` | **Interface** | `interface LatencyScheduleOptions { readonly lane?: string; readonly signal?: AbortSignal; readonly bypass?: boolean; }` |
| `OfflineStageOptions` | **Interface** | `interface OfflineStageOptions extends OfflineTransportOptions { readonly closeInner?: boolean; }` |
| `OfflineStageTransport` | **TypeAlias** | `type OfflineStageTransport<T extends Transport> = Omit<T, keyof OfflineTransport> & OfflineTransport;` |
| `TransportObservation` | **TypeAlias** | `type TransportObservation = { readonly direction: "send"; readonly message: ClientMessage \| ServerMessage; readonly connId?: string; } \| { readonly dir…` |
| `TransportObserver` | **TypeAlias** | `type TransportObserver = ((event: TransportObservation) => void) \| { readonly onSend?: (message: ClientMessage \| ServerMessage, meta?: { readonly connI…` |
| `TransportStage` | **TypeAlias** | `type TransportStage<In extends Transport = Transport, Out extends Transport = In> = (transport: In) => Out;` |
| `WrapTransportContext` | **Interface** | `interface WrapTransportContext { emitInbound(message: any): void; isClosed(): boolean; }` |
| `WrapTransportHooks` | **Interface** | `interface WrapTransportHooks<TExtra extends object = Record<never, never>> { readonly send?: (message: ClientMessage \| ServerMessage, forward: (message…` |
| `WrappedTransport` | **TypeAlias** | `type WrappedTransport<TInner extends Transport, TExtra extends object = Record<never, never>> = Omit<TInner, keyof TExtra \| "close"> & TExtra & { close…` |
| `createLatency` | **Function** | Control simulated transport latency. |
| `delayControl` | **Function** | `ControlMiddleware` adapter scheduling decoded SSE control POST requests through a |
| `delayTransport` | **Function** | Client-to-server send delay stage backed by a `LatencyController`. |
| `observeTransport` | **Function** | Observe traffic through a transport wrapper. |
| `createRouteResumeClient` | **function** | Pair `wrap(transport)` with `storage(adapter)` on one client. Offer exact cached rows for eligible subscriptions. Clear on session changes. |
| `createRouteResumeServer` | **function** | Pass to `createServer({ routeResume })` to compare authorized root snapshots with bounded checkpoint history. |
| `normalizedIndexedDBRouteStorage` | **function** · `(name?: string) => RouteStorage` | Store identical JSON projections once per namespace, with atomic query membership and reference counts. Use a dedicated database name. |
| `offline` | **Function** | Add offline queuing to a transport pipeline. |
| `pipeTransport` | **Function** | Compose transport middleware in order. |
| `wrapTransport` | **Function** | Capability-preserving transport decorator. |

## `@doeixd/uivm/protocol`

Packet types, message schemas, validation, and decoding.

- Shared with [@doeixd/uivm/client](#doeixduivmclient) — `BatchMutationOp`, `ClientMessage`, `ServerMessage`

| Symbol | Kind / Signature | Description |
|---|---|---|
| `ProjectionComposition` | **interface** | One target detail and its allowed source views. |
| `AcceptedConnection` | **Interface** | Authenticated peer metadata passed when accepting a server connection. |
| `ActionMessageSchema` | **Variable** | `ActionMessageSchema: Schema.Struct<{ readonly type: Schema.Literal<"action">; readonly clientSeq: Schema.Finite; readonly clientId: Schema.optionalKey<…` |
| `BaseVersionSchema` | **Variable** | `BaseVersionSchema: Schema.Union<readonly [Schema.String, Schema.Finite]>` |
| `BatchMutationOpSchema` | **Variable** | `BatchMutationOpSchema: Schema.Struct<{ readonly table: Schema.NonEmptyString; readonly op: Schema.Literals<readonly ["insert", "update", "delete"]>; re…` |
| `ClientHelloPacket` | **Interface** | `interface ClientHelloPacket { readonly kind: "hello"; readonly version: 1; readonly resumeToken?: string; readonly cursor?: ResumeCursor; }` |
| `ClientHelloPacketSchema` | **Variable** | `ClientHelloPacketSchema: Schema.Struct<{ readonly kind: Schema.Literal<"hello">; readonly version: Schema.Literal<1>; readonly resumeToken: Schema.opti…` |
| `ClientMessagePacket` | **Interface** | `interface ClientMessagePacket { readonly kind: "message"; readonly message: ClientMessage; }` |
| `ClientMessagePacketSchema` | **Variable** | `ClientMessagePacketSchema: Schema.Struct<{ readonly kind: Schema.Literal<"message">; readonly message: Schema.Union<readonly [Schema.Struct<{ readonly …` |
| `ClientMessageSchema` | **Variable** | Canonical Effect Schema covering all 10 ClientMessage variants. |
| `ClientPacket` | **TypeAlias** | Client -> server wire packet envelope. |
| `ClientPacketSchema` | **Variable** | `ClientPacketSchema: Schema.Union<readonly [Schema.Struct<{ readonly kind: Schema.Literal<"hello">; readonly version: Schema.Literal<1>; readonly resume…` |
| `ConnectionOptions` | **Interface** | Shared server-side connection hub tuning and backpressure limits. |
| `ManagedTransport` | **Interface** | Lifecycle-managed client transport with status observation, explicit reconnect, and close. |
| `MutateBatchMessageSchema` | **Variable** | `MutateBatchMessageSchema: Schema.Struct<{ readonly type: Schema.Literal<"mutateBatch">; readonly clientSeq: Schema.Finite; readonly clientId: Schema.op…` |
| `MutateMessageSchema` | **Variable** | `MutateMessageSchema: Schema.Struct<{ readonly type: Schema.Literal<"mutate">; readonly clientSeq: Schema.Finite; readonly clientId: Schema.optionalKey<…` |
| `MutationOpSchema` | **Variable** | `MutationOpSchema: Schema.Literals<readonly ["insert", "update", "delete"]>` |
| `NdjsonPacketDecoderOptions` | **Interface** | `interface NdjsonPacketDecoderOptions { readonly maxFrameBytes?: number; readonly codec?: PacketCodec<string>; }` |
| `PacketCodec` | **Interface** | Stateless single-packet wire codec (JSON string or binary Uint8Array). |
| `PacketDecoder` | **Interface** | Incremental streaming frame decoder for chunked byte transports (TCP / Unix / WebTransport). |
| `ParamsSchema` | **Variable** | Portable wire contract for all dynamic (Schema.Unknown) positions, including |
| `PresenceMessageSchema` | **Variable** | `PresenceMessageSchema: Schema.Struct<{ readonly type: Schema.Literal<"presence">; readonly room: Schema.NonEmptyString; readonly peerId: Schema.NonEmpt…` |
| `PresenceOpSchema` | **Variable** | `PresenceOpSchema: Schema.Literals<readonly ["join", "update", "leave"]>` |
| `ResumeCursor` | **Interface** | Delivery cursor identifying the last applied replayable server frame in a server generation. |
| `ResumeCursorSchema` | **Variable** | `ResumeCursorSchema: Schema.Struct<{ readonly generation: Schema.NonEmptyString; readonly sequence: Schema.Finite; }>` |
| `ResyncMessageSchema` | **Variable** | `ResyncMessageSchema: Schema.Struct<{ readonly type: Schema.Literal<"resync">; readonly lastWatermark: Schema.String; }>` |
| `ServerMessagePacket` | **Interface** | `interface ServerMessagePacket { readonly kind: "message"; readonly sequence?: number; readonly message: ServerMessage; }` |
| `ServerMessagePacketSchema` | **Variable** | `ServerMessagePacketSchema: Schema.Struct<{ readonly kind: Schema.Literal<"message">; readonly sequence: Schema.optionalKey<Schema.Finite>; readonly mes…` |
| `ServerMessageSchema` | **Variable** | Canonical Effect Schema for ServerMessage reusing DeltaFrameSchema from |
| `ServerPacket` | **TypeAlias** | Server -> client wire packet envelope. |
| `ServerPacketSchema` | **Variable** | `ServerPacketSchema: Schema.Union<readonly [Schema.Struct<{ readonly kind: Schema.Literal<"ready">; readonly version: Schema.Literal<1>; readonly resume…` |
| `ServerReadyPacket` | **Interface** | `interface ServerReadyPacket { readonly kind: "ready"; readonly version: 1; readonly resumeToken: string; readonly resumed: boolean; readonly generation…` |
| `ServerReadyPacketSchema` | **Variable** | `ServerReadyPacketSchema: Schema.Struct<{ readonly kind: Schema.Literal<"ready">; readonly version: Schema.Literal<1>; readonly resumeToken: Schema.NonE…` |
| `SetLimitMessageSchema` | **Variable** | `SetLimitMessageSchema: Schema.Struct<{ readonly type: Schema.Literal<"setLimit">; readonly cutId: Schema.NonEmptyString; readonly limit: Schema.Finite;…` |
| `SetPriorityMessageSchema` | **Variable** | `SetPriorityMessageSchema: Schema.Struct<{ readonly type: Schema.Literal<"setPriority">; readonly cutId: Schema.NonEmptyString; readonly paramEpoch: Sch…` |
| `StructuredPacketCodec` | **Interface** | Plain-object codec for structured-clone transports (MessagePort / SharedWorker / Worker). |
| `SubscribeMessageSchema` | **Variable** | `SubscribeMessageSchema: Schema.Struct<{ readonly type: Schema.Literal<"subscribe">; readonly cutId: Schema.NonEmptyString; readonly view: Schema.NonEmp…` |
| `SubscribeWindowSchema` | **Variable** | `SubscribeWindowSchema: Schema.Struct<{ readonly requestId: Schema.Finite; readonly limit: Schema.Finite; }>` |
| `UnsubscribeMessageSchema` | **Variable** | `UnsubscribeMessageSchema: Schema.Struct<{ readonly type: Schema.Literal<"unsubscribe">; readonly cutId: Schema.NonEmptyString; readonly clientId: Schem…` |
| `UpdateParamsMessageSchema` | **Variable** | `UpdateParamsMessageSchema: Schema.Struct<{ readonly type: Schema.Literal<"updateParams">; readonly cutId: Schema.NonEmptyString; readonly params: Schem…` |
| `WireData` | **TypeAlias** | Wire payload representation supported by standard network packet codecs. |
| `WirePacket` | **TypeAlias** | Bidirectional protocol wire packet union. |
| `WirePacketSchema` | **Variable** | `WirePacketSchema: Schema.Union<readonly [Schema.Struct<{ readonly kind: Schema.Literal<"hello">; readonly version: Schema.Literal<1>; readonly resumeTo…` |
| `createProjectionReuse` | **Function** | Register matching list/detail declarations for optional first-frame field reuse on client and server. |
| `ProjectionReuse` | **Type** | Shared configuration for negotiated projection reuse. Each client maintains independent state. |
| `createJsonPacketCodec` | **Function** | JSON string packet codec reusing `stringifyDeltaFrame` / `parseDeltaFrame` / `decodeDeltaFrame` |
| `createNdjsonPacketDecoder` | **Function** | Incremental UTF-8 newline-delimited JSON decoder for chunked byte streams (TCP/Unix/WebTransport). |
| `createStructuredPacketCodec` | **Function** | Plain-object wire codec for structured-clone transports (`MessagePort` / `SharedWorker`). |
| `decodeClientMessage` | **Variable** | Decodes and validates an untrusted value into a ClientMessage. |
| `decodeServerMessage` | **Variable** | Decodes and validates a wire-encoded value into a ServerMessage (hydrating BigInt & AsyncResult). |
| `isClientHelloPacket` | **Variable** | `isClientHelloPacket: (packet: WirePacket) => packet is ClientHelloPacket` |
| `isClientMessagePacket` | **Variable** | `isClientMessagePacket: (packet: WirePacket) => packet is ClientMessagePacket` |
| `isClientPacket` | **Variable** | `isClientPacket: (packet: WirePacket) => packet is ClientPacket` |
| `isServerMessagePacket` | **Variable** | `isServerMessagePacket: (packet: WirePacket) => packet is ServerMessagePacket` |
| `isServerPacket` | **Variable** | `isServerPacket: (packet: WirePacket) => packet is ServerPacket` |
| `isServerReadyPacket` | **Variable** | `isServerReadyPacket: (packet: WirePacket) => packet is ServerReadyPacket` |
| `isValidClientMessage` | **Variable** | Runtime type guard validating all 10 ClientMessage variants. |

## `@doeixd/uivm/codecs/binary`

Binary packet encoding and stream decoding.

| Symbol | Kind / Signature | Description |
|---|---|---|
| `BinaryCodecOptions` | **Interface** | `interface BinaryCodecOptions { readonly maxFrameSize?: number; }` |
| `binaryStreamLimit` | **Function** | Negotiate the effective stream limit when a caller supplies a binary codec. |
| `createBinaryCodec` | **Function** | Encode and decode binary packets. |
| `createBinaryStreamDecoder` | **Function** | Decode binary packets across chunk boundaries. |

## `@doeixd/uivm/transports`

SSE, WebSocket, and MessagePort clients.

- Shared with [@doeixd/uivm/client](#doeixduivmclient) — `EventSourceCtorLike`, `EventSourceLike`, `SseClientTransport`, `SseClientTransportOptions`, `createSseTransport`
- Shared with [@doeixd/uivm/protocol](#doeixduivmprotocol) — `ClientHelloPacket`, `ClientMessagePacket`, `ClientPacket`, `ManagedTransport`, `NdjsonPacketDecoderOptions`, `PacketCodec`, `PacketDecoder`, `ResumeCursor`, `ServerMessagePacket`, `ServerPacket`, `ServerReadyPacket`, `StructuredPacketCodec`, `WireData`, `WirePacket`, `createJsonPacketCodec`, `createNdjsonPacketDecoder`, `createStructuredPacketCodec`, `isClientHelloPacket`, `isClientMessagePacket`, `isClientPacket`, `isServerMessagePacket`, `isServerPacket`, `isServerReadyPacket`
- Shared with [@doeixd/uivm/codecs/binary](#doeixduivmcodecsbinary) — `BinaryCodecOptions`, `createBinaryCodec`, `createBinaryStreamDecoder`

| Symbol | Kind / Signature | Description |
|---|---|---|
| `MessagePortCodec` | **TypeAlias** | `type MessagePortCodec = PacketCodec<any> \| StructuredPacketCodec;` |
| `MessagePortControlSignal` | **Interface** | Transport-level MessagePort control envelope (outside `WirePacket`). |
| `MessagePortLike` | **Interface** | Minimal MessagePort-compatible interface working with browser `MessagePort`, |
| `MessagePortTransportOptions` | **Interface** | `interface MessagePortTransportOptions { readonly codec?: MessagePortCodec; readonly closePort?: boolean; readonly heartbeatMs?: number; readonly onErro…` |
| `WebSocketCtorLike` | **TypeAlias** | `type WebSocketCtorLike = new (url: string, protocols?: string \| string[]) => WebSocketLike;` |
| `WebSocketLike` | **Interface** | Minimal WebSocket client interface compatible with browsers, Node 22+, Bun, Deno, and test mocks. |
| `WebSocketTransportOptions` | **Interface** | `interface WebSocketTransportOptions { readonly url: string; readonly codec?: PacketCodec<any>; readonly autoReconnect?: boolean; readonly reconnectDela…` |
| `createWebSocketTransport` | **Function** | Connect a browser client to a WebSocket handler. |
| `fromMessagePort` | **Function** | Connect a client through a MessagePort. |
| `isMessagePortControlSignal` | **Variable** | `isMessagePortControlSignal: (value: unknown) => value is MessagePortControlSignal` |

## `@doeixd/uivm/transports/server`

Connection hub and server transport handlers.

- Shared with [@doeixd/uivm/server](#doeixduivmserver) — `SseTransportHandler`, `SseTransportHandlerOptions`, `createSseTransportHandler`
- Shared with [@doeixd/uivm/protocol](#doeixduivmprotocol) — `AcceptedConnection`, `ClientHelloPacket`, `ClientMessagePacket`, `ClientPacket`, `ConnectionOptions`, `NdjsonPacketDecoderOptions`, `PacketCodec`, `PacketDecoder`, `ResumeCursor`, `ServerMessagePacket`, `ServerPacket`, `ServerReadyPacket`, `StructuredPacketCodec`, `WireData`, `WirePacket`, `createJsonPacketCodec`, `createNdjsonPacketDecoder`, `createStructuredPacketCodec`
- Shared with [@doeixd/uivm/codecs/binary](#doeixduivmcodecsbinary) — `BinaryCodecOptions`, `createBinaryCodec`, `createBinaryStreamDecoder`

| Symbol | Kind / Signature | Description |
|---|---|---|
| `AttachPeerOptions` | **Interface** | `interface AttachPeerOptions { readonly prebound?: { readonly connId?: string; readonly resumeToken?: string; }; }` |
| `AttachedPeerHandle` | **Interface** | Per-socket control handle returned by `hub.attachPeer(...)`. |
| `ConnectionHub` | **Interface** | `interface ConnectionHub<S = unknown> { readonly serverTransport: Transport; readonly generation: string; attachPeer(peer: ConnectionPeer, accepted: Acc…` |
| `ConnectionPeer` | **Interface** | Physical peer endpoint bridged into `createConnectionHub`. |
| `DurableObjectAttachment` | **Interface** | Minimal serializable metadata stored via `socket.serializeAttachment(...)` across hibernation. |
| `DurableObjectServerLike` | **Interface** | Minimal UIVM server interface (`IvmServer` satisfies this directly). |
| `DurableObjectStateLike` | **Interface** | Minimal Cloudflare `DurableObjectState` subset needed for Hibernatable WebSockets. |
| `DurableObjectTransportHandler` | **Interface** | `interface DurableObjectTransportHandler<S = unknown> { readonly serverTransport: Transport; readonly generation: string; accept(socket: HibernatableWeb…` |
| `DurableObjectTransportHandlerOptions` | **Interface** | `interface DurableObjectTransportHandlerOptions<S = unknown> { readonly state: DurableObjectStateLike; readonly server?: DurableObjectServerLike; readon…` |
| `HibernatableWebSocketLike` | **Interface** | Minimal Cloudflare Hibernatable WebSocket interface (no `@cloudflare/workers-types` required). |
| `MessagePortTransportHandler` | **Interface** | `interface MessagePortTransportHandler<S = unknown> { readonly serverTransport: Transport; readonly generation: string; accept(port: MessagePortLike, ac…` |
| `MessagePortTransportHandlerOptions` | **Interface** | `interface MessagePortTransportHandlerOptions extends ConnectionOptions { readonly codec?: MessagePortCodec; readonly closePorts?: boolean; readonly onE…` |
| `ServerWebSocketLike` | **Interface** | Minimal server-side WebSocket interface compatible with Node `ws`, Bun, Deno, |
| `WebSocketTransportHandler` | **Interface** | `interface WebSocketTransportHandler<S = unknown> { readonly serverTransport: Transport; readonly generation: string; accept(socket: ServerWebSocketLike…` |
| `WebSocketTransportHandlerOptions` | **Interface** | `interface WebSocketTransportHandlerOptions extends ConnectionOptions { readonly codec?: PacketCodec<any>; readonly onError?: (error: unknown, ctx: { re…` |
| `createConnectionHub` | **Function** | Manage sessions and dispatch messages across connected clients. |
| `createDurableObjectTransportHandler` | **Function** | Serve a Durable Object WebSocket transport. |
| `createMessagePortTransportHandler` | **Function** | Serve a MessagePort connection. |
| `createWebSocketTransportHandler` | **Function** | Accept WebSocket connections and route messages to a server. |

## `@doeixd/uivm/effect/socket`

Effect socket client and server adapters.

| Symbol | Kind / Signature | Description |
|---|---|---|
| `EffectSocketFraming` | **TypeAlias** | `type EffectSocketFraming = "message" \| "ndjson" \| "binary";` |
| `EffectSocketServer` | **TypeAlias** | Adapts an Effect v4 `SocketServer.SocketServer` into a multi-client UIVM |
| `EffectSocketServerHandle` | **Interface** | `interface EffectSocketServerHandle { readonly serverTransport: Transport; readonly run: Effect.Effect<never, SocketServer.SocketServerError>; readonly …` |
| `EffectSocketServerOptions` | **Interface** | `interface EffectSocketServerOptions<S = unknown> extends ConnectionOptions { readonly authenticate: (socket: Socket.Socket) => Effect.Effect<AcceptedCo…` |
| `EffectSocketTransportOptions` | **Interface** | `interface EffectSocketTransportOptions { readonly framing?: EffectSocketFraming; readonly codec?: PacketCodec<any>; readonly maxFrameSize?: number; rea…` |
| `fromEffectSocket` | **Function** | Adapts an Effect v4 `Socket.Socket` into a scoped `@doeixd/uivm` `ManagedTransport`. |
| `fromEffectSocketServer` | **Function** | `function fromEffectSocketServer<S = unknown>(server: EffectSocketServer, options: EffectSocketServerOptions<S>): Effect.Effect<EffectSocketServerHandle…` |

## `@doeixd/uivm/effect/worker`

Effect worker and runner adapters.

| Symbol | Kind / Signature | Description |
|---|---|---|
| `EffectWorkerRunnerHandle` | **Interface** | `interface EffectWorkerRunnerHandle { readonly serverTransport: Transport; readonly run: Effect.Effect<void, WorkerError>; readonly close: () => void; }` |
| `EffectWorkerRunnerOptions` | **Interface** | `interface EffectWorkerRunnerOptions<S = unknown> extends ConnectionOptions { readonly sessionForPort: (portId: number) => AcceptedConnection<S>; readon…` |
| `EffectWorkerTransportOptions` | **Interface** | `interface EffectWorkerTransportOptions { readonly codec?: StructuredPacketCodec; readonly maxQueueSize?: number; readonly onError?: (err: unknown) => v…` |
| `fromEffectWorker` | **Function** | Adapts an Effect v4 `Worker.Worker` into a scoped `@doeixd/uivm` `ManagedTransport`. |
| `fromEffectWorkerRunner` | **Function** | Adapts an Effect v4 `WorkerRunner.WorkerRunner` into a multi-port UIVM server |

## `@doeixd/uivm/effect/rpc`

`UivmRpcGroupV2`, `fromEffectRpcClient`, and server bridge.

| Symbol | Kind / Signature | Description |
|---|---|---|
| `EffectRpcClientOptions` | **Interface** | `interface EffectRpcClientOptions { readonly maxQueueSize?: number; readonly headers?: Readonly<Record<string, string>>; readonly onError?: (err: unknow…` |
| `OpenRpc` | **Variable** | Opens or resumes a logical UIVM connection stream, emitting `ready` + `ServerPacket` frames. |
| `ProtocolErrorSchema` | **Variable** | Typed protocol error returned by `uivm.v2.open` and `uivm.v2.send`. |
| `SendRpc` | **Variable** | Sends any of the 10 `ClientMessage` variants for the connection identified by `connectionToken`. |
| `UivmProtocolError` | **TypeAlias** | `type UivmProtocolError = Schema.Schema.Type<typeof ProtocolErrorSchema>;` |
| `UivmRpcClientV2` | **TypeAlias** | `type UivmRpcClientV2 = RpcClient.RpcClient<UivmRpcsV2, any>;` |
| `UivmRpcGroupV2` | **Variable** | Versioned Effect v4 RPC v2 group for `@doeixd/uivm`. |
| `UivmRpcServerBridge` | **Interface** | `interface UivmRpcServerBridge { readonly serverTransport: Transport; readonly handlersLayer: Layer.Layer<Rpc.ToHandler<UivmRpcsV2>>; readonly close: ()…` |
| `UivmRpcServerBridgeOptions` | **Interface** | `interface UivmRpcServerBridgeOptions<S = unknown> extends ConnectionOptions { readonly resolveSession?: (headers?: Readonly<Record<string, string>>) =>…` |
| `UivmRpcsV2` | **TypeAlias** | `type UivmRpcsV2 = RpcGroup.Rpcs<typeof UivmRpcGroupV2>;` |
| `createUivmRpcGroup` | **Function** | Factory returning the canonical `UivmRpcGroupV2` contract. |
| `createUivmRpcServerBridge` | **Function** | Creates a multi-client Effect RPC v2 server bridge backed by `createConnectionHub`. |
| `fromEffectRpcClient` | **Function** | Wraps an already-constructed `UivmRpcClientV2` (e.g. from `RpcTest.makeClient(UivmRpcGroupV2)` |
| `fromEffectRpcProtocol` | **Function** | Builds a scoped `@doeixd/uivm` `ManagedTransport` from the ambient Effect v4 |
| `makeProtocolError` | **Variable** | `makeProtocolError: (code: string, message: string) => UivmProtocolError` |

## `@doeixd/uivm/cloudflare`

`createDurableObjectTransportHandler`.

- Shared with [@doeixd/uivm/transports/server](#doeixduivmtransportsserver) — `DurableObjectAttachment`, `DurableObjectServerLike`, `DurableObjectStateLike`, `DurableObjectTransportHandler`, `DurableObjectTransportHandlerOptions`, `HibernatableWebSocketLike`, `createDurableObjectTransportHandler`


## `@doeixd/uivm`

Combined core, planner, and DOM exports.

- Shared with [@doeixd/uivm/client](#doeixduivmclient) — `atomic`, `AtomicInteger`, `AtomicTx`, `AtomicChanges`, `AtomicAdd`, `AtomicOperation`, `DemandReason`, `QueryCoverage`

- Shared with [@doeixd/uivm/dom](#doeixduivmdom) — `ATTR_BRAND`, `AttrDescriptor`, `AttrInput`, `AttrsInput`, `BindHotkeysOptions`, `BindInputOptions`, `BoundWriteHandleLike`, `ClassValue`, `ConflictDetails`, `DialogOptions`, `DomChild`, `DomChildren`, `DomPrimitive`, `DraftHandle`, `DraftOptions`, `DynamicPrefixedHelpers`, `ErrorBoundaryContext`, `HeadDescriptor`, `HeadLinkTag`, `HeadMetaTag`, `HotkeyBinding`, `HotkeyHandler`, `HotkeyMap`, `Html`, `HtmlTagBuilders`, `InputType`, `KeyedListOptions`, `KnownAttrHelpers`, `LiveValueLike`, `MatchEntryOptions`, `MatchErrorHandlers`, `MatchOneOptions`, `MaybeAccessor`, `MountHandle`, `ReactiveStream`, `StreamOrView`, `StyleObject`, `SurfaceLike`, `SurfaceMountHandle`, `SvgOnlyTagName`, `SvgTagBuilders`, `TagBuilder`, `TxFieldOptions`, `TxState`, `TxStateOptions`, `activeKeyedListCount`, `bindHotkeys`, `createDialog`, `createDraft`, `createTxState`, `effect`, `flush`, `h`, `isAttrDescriptor`, `mount`, `mountSurface`, `onCleanup`, `untrack`, `useHead`, `useStream`, `useValue`
- Shared with [@doeixd/uivm/ssr](#doeixduivmssr) — `mergeHeadDescriptors`, `renderHeadToHtml`
- Shared with [@doeixd/uivm/core](#doeixduivmcore) — `AsyncResult`, `Cause`, `Clock`, `ClockSchema`, `Delta`, `DeltaFrame`, `DeltaFrameJsonCodec`, `DeltaFrameSchema`, `DeltaFrameWireCodec`, `DeltaSchema`, `Entry`, `EntrySchema`, `Equal`, `IvmAuthError`, `IvmConflictError`, `IvmError`, `IvmErrorSchema`, `IvmHydrationError`, `IvmNotFoundError`, `IvmOfflineError`, `IvmValidationError`, `KeyPath`, `KeyPathSchema`, `LiveStream`, `LiveSubscribable`, `LiveValue`, `Option`, `PROTOCOL_VERSION`, `Priority`, `PrioritySchema`, `ReactiveBridge`, `Schema`, `StreamSubscribable`, `ValidationIssue`, `ValidationIssueSchema`, `WindowReadyMeta`, `WindowReadyMetaSchema`, `clock`, `createLiveValue`, `decodeDeltaFrame`, `encodeDeltaFrame`, `hasReactiveBridge`, `isIvmAuthError`, `isIvmConflictError`, `isIvmHydrationError`, `isIvmNotFoundError`, `isIvmOfflineError`, `isIvmValidationError`, `isNewerClock`, `isPathPrefix`, `liftInnerJoin`, `liftLeftJoin`, `mapEntry`, `matchesFilter`, `observeReactive`, `parseDeltaFrame`, `pathKey`, `pathStartsWith`, `setReactiveBridge`, `stringifyDeltaFrame`, `trackLiveStream`, `trackLiveValue`
- Shared with [@doeixd/uivm/compiler](#doeixduivmcompiler) — `CompiledPlanBundle`, `CompiledViewPlan`, `FieldDemand`, `FieldDemandConsumerKind`, `FieldDemandInclude`, `MergedCutClientRefinement`, `MergedCutPlan`, `OptimizationReport`, `OptimizeApplicationOptions`, `OptimizeApplicationResult`, `OptimizedViewExplanation`, `OptimizedViewPlan`, `PgoRecommendation`, `PushdownPredicateIr`, `PushdownPredicateOp`, `PushdownRewrite`, `RelCountRewrite`, `RouteSsrPlan`, `WideningCulprit`
- Shared with [@doeixd/uivm/client](#doeixduivmclient) — `defineListDetail`, `ListDetailDef`, `PreviewOf`, `PreviewProjection`, `ResolvedDetail`, `DetailCoverage`, `ResolveDetailOptions`, `defineWarmPolicy`, `evaluateWarmPolicy`, `bindListDetail`, `WarmPolicy`, `WarmPolicyInput`, `WarmRequest`, `WarmDecision`, `ListDetailRouter`, `BindListDetailOptions`, `ListDetailBinding`, `Action`, `ActionClientMessageLike`, `ActionDef`, `ActionInputOf`, `ActionOutputOf`, `ActionResult`, `ActionSchemaInput`, `AdoptionOutcome`, `AffectedTarget`, `AffectsQueryHelper`, `AffectsTableQueryHelper`, `AffectsTargetHelper`, `AnyBoundCommand`, `AnyCollection`, `AnyCollectionOptions`, `AnyCommandDef`, `AnyDbDecl`, `AnyQuerySpec`, `AnyRelationDef`, `AnyTableSource`, `AnyViewDef`, `ApplyTableDefaultsOptions`, `BasicIndex`, `BatchMutationOp`, `BatchTxBuilder`, `BoundCollections`, `BoundCommand`, `BoundCommandTree`, `BoundDb`, `BoundDbClient`, `BoundDbEntry`, `BoundLocalTableHandle`, `BoundRefinementConfig`, `BoundRefinementCtx`, `BoundStateSource`, `BoundStateValue`, `BoundTableHandle`, `BroadcastChannelCtorLike`, `BroadcastChannelLike`, `BroadcastFollowerOptions`, `BroadcastLeaderOptions`, `BroadcastLocalSyncOptions`, `BroadcastTabTransport`, `BrowserClientHandle`, `BrowserClientRouter`, `COMMAND_DEF_BRAND`, `ClientConfig`, `ClientDevEvent`, `ClientHydrationAccess`, `ClientInspectSnapshot`, `ClientMessage`, `ClientSchedulerConfig`, `ClientStatus`, `ClientTx`, `Collection`, `CollectionChange`, `CollectionOfSource`, `CollectionOptions`, `CommandCallArgs`, `CommandDef`, `CommandExecutionContext`, `CommandInvocation`, `CommandRemainingInput`, `CommandRunResult`, `CommandTree`, `CommandWithArg`, `CompiledQuerySpec`, `ComposableViewSource`, `ConfirmedSnapshot`, `ConflictNotice`, `CreateBrowserClientOptions`, `CursorBindingDescriptor`, `CursorDirection`, `CursorLiveChange`, `CursorOrderClause`, `CursorPageRequest`, `CursorPageResult`, `CursorToken`, `CursorWindow`, `CursorWindowMode`, `CursorWindowOptions`, `CustomCommandConfig`, `CutPlan`, `DbClient`, `DbCollectionOverrides`, `DbCreateClientConfig`, `DbCrudCommands`, `DbInputEntry`, `DbSchema`, `DefineActionConfig`, `DefineCommandsBuilderContext`, `DefineViewConfig`, `DerivedContext`, `DerivedInspectSnapshot`, `DerivedSourceDef`, `DerivedValueConfig`, `DerivedValueDef`, `DerivedValueOutputOf`, `DerivedViewConfig`, `DerivedViewDef`, `EntityCrudActions`, `EntityQueryRoot`, `EventSourceCtorLike`, `EventSourceLike`, `ExpireAfterPolicy`, `FRAGMENT_BRAND`, `FieldRule`, `FieldTargetDescriptor`, `Fragment`, `FragmentBaseRow`, `FragmentDef`, `FragmentRawRow`, `FragmentRow`, `FragmentSelectOutput`, `FragmentSpecOf`, `GroupedQuerySpec`, `HydrateFromWindowOptions`, `INCLUDE_FRAGMENT_BRAND`, `InMemoryTransport`, `IncludeFragmentDef`, `IncludeFragmentOptions`, `IncludeSpec`, `InferViewRow`, `InitialQueryBuilder`, `InsertRowOf`, `IvmClient`, `JoinType`, `KeyOfSource`, `LocalDeclOptions`, `LocalPersistenceHandle`, `LocalRefinementViewConfig`, `LocalSingleton`, `LocalSingletonOptions`, `LocalStateSource`, `LocalTableDecl`, `LocalTableOptions`, `LocalTablePolicy`, `ManualCollection`, `ManualCollectionOptions`, `ManualMutationHandler`, `ManyRelationDef`, `ManyRelationOptions`, `MaterializeDbDecl`, `MaterializedDbTables`, `MemoryUrlAdapter`, `MergedSpec`, `MountStats`, `MountViewOptions`, `MountedDerivedValue`, `MountedDerivedView`, `MountedView`, `NativeSource`, `NestedRelationProjection`, `NormalizeViewRow`, `NullsOrder`, `OfflineTransport`, `OfflineTransportOptions`, `OneRelationDef`, `OneRelationOptions`, `OrderBySpec`, `PROJECTION_BRAND`, `PaginateConfig`, `ParamFieldDef`, `ParamRefs`, `ParamSpec`, `ParamValuesOf`, `Params`, `PendingSelectors`, `PersistLocalTableOptions`, `PersistentDecl`, `PersistentDeclOptions`, `PreloadHandle`, `PreloadOptions`, `PreloadScheduler`, `PresenceRoomHandle`, `PriorityScopeHandle`, `ProjectionBaseRow`, `ProjectionDef`, `ProjectionFieldValue`, `ProjectionOptions`, `ProjectionRow`, `QUERY_SPEC_BRAND`, `Query`, `QueryAvailability`, `QueryBuilder`, `QueryCardinality`, `QueryCodecMap`, `QueryFreshness`, `QueryResult`, `QueryScheduling`, `QuerySpec`, `QuerySpecAst`, `QuerySpecBase`, `QuerySpecMeta`, `QueuedMutationMessage`, `RELATION_BRAND`, `REL_COUNT_BRAND`, `ReactiveParamInput`, `RelCountField`, `RelationDef`, `RelationHelpers`, `RelationalDbExtension`, `RelationalDbSchema`, `RelationalViewConfig`, `RelationsMap`, `RequirementsSpec`, `ResetSessionOptions`, `ResolveSurfaceOptions`, `ResolvedRequirements`, `ResolvedSurface`, `ResolvedSurfaceHandle`, `RetainLastPolicy`, `RowOfSource`, `RowStatusSelectors`, `SCHEDULED_WINDOWS_CAPABILITY`, `SERVICE_TAG_BRAND`, `ScheduledPreloadOptions`, `SchedulerClock`, `SchedulerCutRuntime`, `SchedulerHost`, `SchedulerInspectSnapshot`, `SchedulerJobSnapshot`, `SchedulerTraceEntry`, `SchemaActionEntry`, `SchemaActions`, `SchemaQueryNamespace`, `ServerDeclOptions`, `ServerMessage`, `ServerTableDecl`, `ServiceInputs`, `ServiceTag`, `ServiceType`, `SideJoinSpec`, `SingletonActions`, `SingletonDecl`, `SingletonDeclOptions`, `SingletonHandle`, `SingletonMeta`, `SingletonRow`, `SingletonState`, `SocketCodec`, `SocketLike`, `SortDirection`, `SourceOwnership`, `SseClientTransport`, `SseClientTransportOptions`, `SsrPayload`, `StorageLike`, `SubmissionPhase`, `SubmissionReceipt`, `SubmissionSelectors`, `SubmissionTracker`, `SubmissionTrackerOptions`, `Surface`, `SurfaceClassBase`, `SurfaceClassInstance`, `SurfaceDef`, `SurfaceDisposeOptions`, `SurfaceRequest`, `SyncUrlTableOptions`, `Table`, `TableCrudCommands`, `TableFieldRules`, `TableInput`, `TableKind`, `TableMeta`, `TableOptions`, `TableOutput`, `TableSchemaInput`, `TableValidateResult`, `TableValidationOutcome`, `TrackSubmissionSpec`, `Transport`, `TransportStatus`, `TraversalStep`, `TxResult`, `UndoEntry`, `UndoHistoryHandle`, `UndoHistoryOptions`, `UrlAdapter`, `UrlParamCodec`, `UrlParamOptions`, `UrlRoutePattern`, `UrlStateConfig`, `UrlStateDef`, `UrlTableSyncHandle`, `ValidFragmentSpec`, `ValidProjectionShape`, `ValidRelationsMap`, `View`, `ViewCoverage`, `ViewDef`, `ViewRowOf`, `ViewTablesWithParams`, `WarmError`, `WarmReason`, `WarmResult`, `WarmState`, `WarmStatus`, `WarmWindowOptions`, `WindowConfig`, `WindowPrefetchOptions`, `WireProjection`, `WritableField`, `add`, `affectsTarget`, `analyzeCutPlan`, `and`, `applyTableDefaults`, `assertCursorBinding`, `assertNoDuplicateSourceIds`, `attachBroadcastSync`, `attachRelations`, `avg`, `bindCommand`, `bindCommands`, `bindTableHandle`, `caseWhen`, `cleanRow`, `clientHydration`, `coalesce`, `collectionOptions`, `command`, `commandFromAction`, `compactObj`, `compareCursorTuples`, `compareRowsByCursor`, `compareScalarValues`, `compileQuerySpec`, `computeCursorBindingKey`, `concat`, `count`, `createBroadcastTabTransport`, `createBrowserClient`, `createBrowserUrlAdapter`, `createClient`, `createCollection`, `createCursorWindow`, `createCursorWindowFromStream`, `createDb`, `createExposedStream`, `createId`, `createInMemoryTransport`, `createLocalCollection`, `createManualCollection`, `createMemoryUrlAdapter`, `createOfflineTransport`, `createRowStatusSelectors`, `createSchemaActions`, `createSseTransport`, `createSubmissionTracker`, `createTransportFromSocket`, `createUndoHistory`, `decodeCursorToken`, `decodeStreamKey`, `defaultSchedulerClock`, `defaultSocketCodec`, `defineAction`, `defineCommands`, `defineDb`, `defineDerivedValue`, `defineDerivedView`, `defineSurface`, `defineUrlState`, `defineView`, `dehydrateClient`, `divide`, `encodeCursorToken`, `encodeStreamKey`, `entriesEqual`, `eq`, `estimateFrameBytes`, `expireAfter`, `extractCursorValues`, `fragment`, `fromCollection`, `getClientDerivedSnapshots`, `getClientSubmissionTracker`, `getSingletonMeta`, `getSourceId`, `getSourceMeta`, `getTableMeta`, `gt`, `gte`, `hydrateClient`, `hydrateFromWindow`, `ilike`, `inArray`, `include`, `includeFragment`, `indexedDBCollectionOptions`, `isActionDef`, `isBoundCommand`, `isCollection`, `isCollectionOptions`, `isCommandDef`, `isComposableViewSource`, `isDbDecl`, `isDerivedValue`, `isDerivedView`, `isForegroundPriority`, `isFragment`, `isIncludeFragment`, `isLocalSingleton`, `isNativeCollection`, `isNativeCollectionOptions`, `isNativeSource`, `isNestedRelationProjection`, `isNull`, `isProjection`, `isQuerySpec`, `isRelCountField`, `isRelationDef`, `isScheduledPreloadOptions`, `isSurfaceDef`, `isUndefined`, `length`, `like`, `local`, `localAtom`, `localOnlyCollectionOptions`, `localSingleton`, `localStorageCollectionOptions`, `localTable`, `lower`, `lt`, `lte`, `makeCursorToken`, `many`, `mask`, `materialize`, `materializeDbDecl`, `max`, `maxPriority`, `mergeRequirements`, `min`, `mountCursorWindow`, `mountDerivedValue`, `mountDerivedView`, `mountQuerySpec`, `multiply`, `not`, `one`, `or`, `param`, `persistLocalTable`, `persistent`, `planView`, `priorityRank`, `relCount`, `resolveCursorOrderClauses`, `retainLast`, `safeCleanupCollection`, `serializeView`, `server`, `service`, `singleton`, `sliceRowsByCursor`, `subtract`, `sum`, `syncUrlTable`, `table`, `toArray`, `unwrapDerivedValueViews`, `unwrapViewDefs`, `upper`, `urlParam`, `validatePaginateConfig`, `validateTableRow`, `view`, `warmCompletion`, `withCommands`, `withRequirements`
- Shared with [@doeixd/uivm/router](#doeixduivmrouter) — `AnyRouteContract`, `AnyRouteFragment`, `AttemptHandle`, `ContractRouter`, `ContractRouterConfig`, `FallbackRevealInfo`, `FragmentStageResolutionResult`, `ManagedSkeletonState`, `ManagedSkeletonTimer`, `MountedRouteContract`, `ROUTE_CONTRACT_BRAND`, `ROUTE_FRAGMENT_BRAND`, `ROUTE_VIEW_REQ_BRAND`, `RedirectContinuationInput`, `RequiredViewStatus`, `ResolvedPageViews`, `ResolvedRouteActions`, `ResolvedTransitionPolicy`, `RouteActionInput`, `RouteAvailability`, `RouteContract`, `RouteContractError`, `RouteContractResolveResult`, `RouteFragment`, `RouteFragmentConfig`, `RouteFragmentContext`, `RouteFreshness`, `RouteScheduling`, `RouteStageRunner`, `RouteSurfaceContext`, `RouteSurfaceRenderFn`, `RouteViewInput`, `RouteViewModifiers`, `RouteViewRequirement`, `StartTransitionAttemptInput`, `TransitionClock`, `TransitionCoordinator`, `TransitionCoordinatorOptions`, `TransitionHistoryEntry`, `TransitionOutcome`, `TransitionPhase`, `TransitionPolicy`, `TransitionPolicyFieldSources`, `TransitionPolicyInput`, `TransitionPolicyLayers`, `TransitionPolicySource`, `TransitionSnapshot`, `TransitionWaitTarget`, `ViewOfSpec`, `ViewSpecLike`, `classifyRequiredView`, `createManagedSkeletonTimer`, `createRouteStageRunner`, `createTransitionCoordinator`, `defaultTransitionClock`, `defineContractRouter`, `isRouteContract`, `isRouteFragment`, `isRouteViewRequirement`, `planFragmentDag`, `resolveRouteFragments`, `resolveTransitionPolicy`, `resolveWaitForKeys`, `route`, `routeFragment`, `routeView`, `viewReq`
- Shared with [@doeixd/uivm/server](#doeixduivmserver) — `ActionAuthorizeContext`, `ActionHandlerContext`, `ActionImpl`, `ClientToServerMessage`, `ControlContext`, `ControlMiddleware`, `ControlNext`, `CorsConfig`, `CorsOptions`, `FormFields`, `FormHandler`, `FormHandlerEntry`, `FormHandlerOptions`, `ImplementActionOptions`, `IvmPubSubBridge`, `IvmPubSubEvent`, `IvmServer`, `NodeIncomingMessageLike`, `NodeMiddleware`, `NodeServerResponseLike`, `PostgresPubSubClientLike`, `PubSubMutationOp`, `ReactiveParamRelation`, `RedisPublisherLike`, `RedisSubscriberLike`, `RouteKind`, `RouteMiddleware`, `RouteMiddlewareContext`, `RouteMiddlewareNext`, `ServerConfig`, `ServerDevEvent`, `ServerInspectSnapshot`, `ServerMutationOptions`, `ServerSchedulerConfig`, `ServerTransportRouting`, `SseTransportHandler`, `SseTransportHandlerOptions`, `ToNodeHandlerOptions`, `UivmCustomRoute`, `UivmHandler`, `UivmHandlerOptions`, `UivmMatchRequestLike`, `applyCompiledPlanToCutPlan`, `buildServerAggregateQuery`, `buildServerIncludeQuery`, `buildServerRootQuery`, `buildServerSideJoinQuery`, `computeWireProjectedColumns`, `createFormHandler`, `createMemoryPubSub`, `createPostgresPubSub`, `createReactiveParamRelation`, `createRedisPubSub`, `createServer`, `createSseTransportHandler`, `createUivmHandler`, `dehydrateCut`, `evaluatePushdownPredicate`, `evaluatePushdownPredicates`, `implementAction`, `mergeCompiledProjectedColumns`, `paramValueKey`, `resolveCorsHeaders`, `safeRedirectUrl`, `serverInsertAsync`, `serverTablesSnapshot`, `syncReactiveParamRelation`, `toNodeHandler`, `validateActionSchema`
- Shared with [@doeixd/uivm/testing](#doeixduivmtesting) — `ClientNetworkController`, `MemoryHarness`, `MemoryHarnessOptions`, `MultiClientHandle`, `MultiClientInstanceOptions`, `MultiClientTestApp`, `MultiClientTestAppOptions`, `ResolveTestSurfaceOptions`, `ResolvedTestSurface`, `TableListInput`, `TestApp`, `TestAppOptions`, `TestDisposeOptions`, `ViewRow`, `createMemoryHarness`, `createMultiClientTestApp`, `createTestApp`, `fixture`, `mountTestSurface`, `resolveTestSurface`
- Shared with [@doeixd/uivm/drizzle](#doeixduivmdrizzle) — `CollectionFromDrizzleOptions`, `ColumnKind`, `CompileDrizzleArtifactsOptions`, `CompiledArtifactManifest`, `CompiledDrizzleArtifacts`, `ConfigureModelInput`, `ConfiguredCollectionsMap`, `ConfiguredDrizzleModel`, `ConfiguredEntityPhantom`, `ConfiguredEntityRuntime`, `ConfiguredEntityTable`, `ConfiguredFieldsMap`, `ConfiguredPersistenceBindings`, `ConfiguredSchemasMap`, `ConfiguredTablesMap`, `CreateD1PersistenceOptions`, `CreateFiltersOptions`, `CreateFormOptions`, `CreateOf`, `CreateSqlitePersistenceOptions`, `D1ColumnSpec`, `D1DatabaseLike`, `D1PersistenceAdapter`, `D1PreparedStatementLike`, `D1ResultLike`, `D1TableBinding`, `DefaultProvenance`, `DraftOf`, `DraftStoreLike`, `DrizzleDbLike`, `DrizzleInsertOf`, `DrizzleLoadSubsetPlan`, `DrizzleModel`, `DrizzlePersistenceOptions`, `DrizzleSchemaMap`, `DrizzleSelectOf`, `DrizzleTableBinding`, `DrizzleTableLike`, `DrizzleTableOptions`, `DrizzleWhereAst`, `EntityConfigureOptions`, `EntityPublishPolicy`, `EntitySchemas`, `ErrorsOf`, `FieldConstraintConfig`, `FieldControlKind`, `FieldFilterConfig`, `FieldOf`, `FieldValidationResult`, `FilterFieldHandle`, `FilterOf`, `FilterStateFromConfig`, `FormFieldHandle`, `FormFieldKeysOfSpec`, `FormFieldOption`, `FormSubmitContext`, `FormSubmitResult`, `FromDrizzleOptions`, `GridColumnConfig`, `GridSelectionHandle`, `HeadlessFilters`, `HeadlessForm`, `HiddenContextInput`, `InputOf`, `InsertOf`, `KeyOf`, `LoadSubsetOptions`, `ModelFiltersConfig`, `ModelFiltersDef`, `ModelFormConfig`, `ModelFormDef`, `ModelFormFieldOverride`, `ModelFormFieldsSpec`, `ModelFormHandlerOptions`, `ModelGridColumnDef`, `ModelGridConfig`, `ModelGridDef`, `ModelSchema`, `NormalizedColumnModel`, `NormalizedEntityModel`, `NormalizedForeignKey`, `NormalizedRelation`, `ParsedOrderBy`, `PatchOf`, `PersistenceMutationOp`, `PublishedFieldMeta`, `RelationsOf`, `ResolvedFilterFieldMeta`, `ResolvedFormFieldMeta`, `ResourceConfig`, `ResourceDef`, `ResourceDetailConfig`, `ResourceListConfig`, `ResourcePolicies`, `ReversibleKeyCodec`, `RowOf`, `SearchFilterConfig`, `ServerPersistOp`, `ServerPersistenceAdapter`, `SimpleComparison`, `SqliteColumnReferenceSpec`, `SqliteColumnSpec`, `SqliteForeignKeyAction`, `SqlitePersistenceAdapter`, `SqliteStatementLike`, `SqliteSyncLike`, `SqliteTableBinding`, `SubsetLoadRequest`, `TanStackColumnDefLike`, `TypedSqlitePersistenceAdapter`, `ViewOf`, `collectionFromDrizzle`, `compileDrizzleArtifacts`, `createD1Persistence`, `createDrizzlePersistence`, `createFilters`, `createForm`, `createSqlitePersistence`, `defineModelFilters`, `defineModelForm`, `defineModelGrid`, `defineResource`, `drizzleLoadSubset`, `drizzleOrderBy`, `drizzleWhereAst`, `fromDrizzle`, `parseLoadSubsetOptions`, `parseOrderByExpression`, `parseWhereExpression`, `resource`, `selectColumnsForView`, `tableFromDrizzle`, `toTanStackColumns`

### Umbrella-Specific Aliases

| Symbol | Kind / Signature | Description |
|---|---|---|
| `DomMountStats` | **interface** · `{ lists, slots }` | Umbrella alias for `@doeixd/uivm/dom`'s `MountStats` (`{ lists, slots }`) to avoid collision with planner `MountStats`. |
