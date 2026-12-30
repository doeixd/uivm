/**
 * Follow-up 6 §3: Unified Route Requirement Contracts (`routeFragment`, `route(path)`, `routeView`).
 *
 * - Literal `:param` type inference from `path` (`ExtractPathParams<Path>`)
 * - Fluent immutable builder (`.use`, `.views`, `.state`, `.actions`, `.surface` / `.withSurface`)
 * - Orthogonal requirement modifiers (`required`/`optional`, `eager`/`defer`/`preloadOnly`/`lazy`,
 *   `live`/`static`, `retain(ms)`) with definition-time rejection of contradictory combinations
 * - Alias conflict rejection across fragments & route declarations
 * - Staged fragment DAG resolution (concurrent independent fragments, dependent staging,
 *   cycle detection, superseded-work cancellation)
 * - Pre-header SSR `.required()` 404 resolution distinguishing pending vs empty vs failure vs denial
 * - Clean compilation to UIVM `RouteDef` + `Surface` (browser-free shared routes + `.withSurface(...)`)
 */
import {
  AsyncResult,
  Cause,
  Option,
  isIvmAuthError,
  type IvmAuthError,
} from "@doeixd/uivm-core";
import { isActionDef, type ActionDef } from "./action.js";
import type { ActionResult, IvmClient, MountedView, PreloadHandle, PreloadOptions } from "./client.js";
import {
  bindCommand,
  commandFromAction,
  createSubmissionTracker,
  getClientSubmissionTracker,
  isBoundCommand,
  isCommandDef,
  type AnyBoundCommand,
  type AnyCommandDef,
  type BoundCommand,
  type PendingSelectors,
  type SubmissionSelectors,
  type SubmissionTracker,
} from "./commands-and-tracking.js";
import { isDerivedView, unwrapViewDefs, type AnyViewDef, type DerivedViewDef } from "./derived.js";
import { dehydrateCut, type ConfirmedSnapshot } from "./hydrate.js";
import type { Params } from "./plan.js";
import { getTableMeta, type Table, type ViewDef } from "./query.js";
import {
  defineRouter,
  isRouteNotFound,
  isRouteRedirect,
  validateRouteTransitionPolicy,
  type ExtractPathParams,
  type HeadDescriptor,
  type RouteDef,
  type RouteGuardContext,
  type RouteNotFound,
  type RoutePrefetchSpec,
  type RouteRedirect,
  type RouteTransitionPolicy,
  type RouterConfig,
  type RouterDefinition,
} from "./router.js";
import type { IvmServer } from "./server.js";
import {
  defineSurface,
  type LocalStateSource,
  type ResolvedRequirements,
  type Surface,
  type ViewRowOf,
} from "./surface.js";
import type { UrlParamCodec } from "./url.js";

// ---------------------------------------------------------------------------
// Error class
// ---------------------------------------------------------------------------

export class RouteContractError extends Error {
  readonly code:
    | "CONTRADICTORY_MODIFIERS"
    | "INVALID_MODIFIER"
    | "ALIAS_CONFLICT"
    | "DEPENDENCY_CYCLE"
    | "FRAGMENT_ID_CONFLICT"
    | "ABORTED";

  constructor(
    code: RouteContractError["code"],
    message: string,
  ) {
    super(message);
    this.name = "RouteContractError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Orthogonal view requirement modifiers
// ---------------------------------------------------------------------------

export type RouteAvailability = "optional" | "required";
export type RouteScheduling = "eager" | "defer" | "preloadOnly" | "lazy";
export type RouteFreshness = "live" | "static";

export interface RouteViewModifiers<
  TAvailability extends RouteAvailability = RouteAvailability,
  TScheduling extends RouteScheduling = RouteScheduling,
  TFreshness extends RouteFreshness = RouteFreshness,
> {
  readonly availability: TAvailability;
  readonly scheduling: TScheduling;
  readonly freshness: TFreshness;
  readonly staleWhileRevalidate?: boolean;
  readonly retainMs?: number;
}

interface InternalModifierFlags {
  readonly availability: RouteAvailability;
  readonly availabilityExplicit: boolean;
  readonly scheduling: RouteScheduling;
  readonly schedulingExplicit: boolean;
  readonly freshness: RouteFreshness;
  readonly freshnessExplicit: boolean;
  readonly staleWhileRevalidate?: boolean;
  readonly retainMs?: number;
}

export const ROUTE_VIEW_REQ_BRAND: unique symbol = Symbol("uivm.routeViewRequirement");

/** Any view-like spec accepted by `routeView(...)` or `.views(...)` (ready for Wave 2 `db.q` specs too!). */
export type ViewSpecLike<Row = any> =
  | AnyViewDef<Row>
  | {
      readonly view: AnyViewDef<Row>;
      readonly params?: Readonly<Record<string, unknown>>;
    }
  | {
      toViewDef(): AnyViewDef<Row>;
      readonly params?: Readonly<Record<string, unknown>>;
    };

export type ViewOfSpec<T> = T extends AnyViewDef<any>
  ? T
  : T extends { readonly view: infer V }
    ? V
    : T extends { toViewDef(): infer V }
      ? V
      : AnyViewDef<any>;

export interface RouteViewRequirement<
  TView extends AnyViewDef<any> = AnyViewDef<any>,
  TMods extends RouteViewModifiers<any, any, any> = RouteViewModifiers<
    "optional",
    "eager",
    "live"
  >,
> {
  readonly [ROUTE_VIEW_REQ_BRAND]: true;
  readonly view: TView;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly modifiers: TMods;
  required(): RouteViewRequirement<
    TView,
    RouteViewModifiers<"required", TMods["scheduling"], TMods["freshness"]>
  >;
  optional(): RouteViewRequirement<
    TView,
    RouteViewModifiers<"optional", TMods["scheduling"], TMods["freshness"]>
  >;
  eager(): RouteViewRequirement<
    TView,
    RouteViewModifiers<TMods["availability"], "eager", TMods["freshness"]>
  >;
  defer(): RouteViewRequirement<
    TView,
    RouteViewModifiers<TMods["availability"], "defer", TMods["freshness"]>
  >;
  preloadOnly(): RouteViewRequirement<
    TView,
    RouteViewModifiers<TMods["availability"], "preloadOnly", TMods["freshness"]>
  >;
  lazy(): RouteViewRequirement<
    TView,
    RouteViewModifiers<TMods["availability"], "lazy", TMods["freshness"]>
  >;
  live(): RouteViewRequirement<
    TView,
    RouteViewModifiers<TMods["availability"], TMods["scheduling"], "live">
  >;
  static(opts?: { readonly staleWhileRevalidate?: boolean }): RouteViewRequirement<
    TView,
    RouteViewModifiers<TMods["availability"], TMods["scheduling"], "static">
  >;
  retain(ms: number): RouteViewRequirement<TView, TMods>;
  withParams(params: Readonly<Record<string, unknown>>): RouteViewRequirement<TView, TMods>;
}

export type RouteViewInput = RouteViewRequirement<any, any> | ViewSpecLike<any>;

export function isRouteViewRequirement(value: unknown): value is RouteViewRequirement<any, any> {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as Record<PropertyKey, unknown>)[ROUTE_VIEW_REQ_BRAND] === true
  );
}

function validateModifierCombination(flags: InternalModifierFlags, viewName: string): void {
  if (flags.availability === "required" && flags.scheduling === "preloadOnly") {
    throw new RouteContractError(
      "CONTRADICTORY_MODIFIERS",
      `View "${viewName}": contradictory modifiers required() and preloadOnly() cannot be combined (preloadOnly adds no page data and cannot gate 404).`,
    );
  }
  if (flags.availability === "required" && flags.scheduling === "defer") {
    throw new RouteContractError(
      "CONTRADICTORY_MODIFIERS",
      `View "${viewName}": contradictory modifiers required() and defer() cannot be combined (required data must resolve before SSR headers).`,
    );
  }
  if (flags.availability === "required" && flags.scheduling === "lazy") {
    throw new RouteContractError(
      "CONTRADICTORY_MODIFIERS",
      `View "${viewName}": contradictory modifiers required() and lazy() cannot be combined (lazy views do not resolve before SSR headers).`,
    );
  }
  if (flags.freshness === "static" && flags.retainMs !== undefined) {
    throw new RouteContractError(
      "CONTRADICTORY_MODIFIERS",
      `View "${viewName}": contradictory modifiers static() and retain(${flags.retainMs}) cannot be combined (static releases its subscription after snapshot).`,
    );
  }
  if (flags.retainMs !== undefined && (!Number.isFinite(flags.retainMs) || flags.retainMs <= 0)) {
    throw new RouteContractError(
      "INVALID_MODIFIER",
      `View "${viewName}": retain(ms) requires a finite positive number of milliseconds, got ${String(flags.retainMs)}.`,
    );
  }
}

function unwrapViewSpec(spec: ViewSpecLike<any>): {
  readonly view: AnyViewDef<any>;
  readonly params?: Readonly<Record<string, unknown>>;
} {
  if (spec && typeof spec === "object") {
    if ("toViewDef" in spec && typeof spec.toViewDef === "function") {
      return {
        view: spec.toViewDef(),
        ...(spec.params ? { params: { ...spec.params } } : {}),
      };
    }
    if ("view" in spec && spec.view && typeof spec.view === "object") {
      return {
        view: spec.view as AnyViewDef<any>,
        ...(spec.params ? { params: { ...spec.params } } : {}),
      };
    }
  }
  return { view: spec as AnyViewDef<any> };
}

function makeRouteViewRequirement<
  TView extends AnyViewDef<any>,
  TMods extends RouteViewModifiers<any, any, any>,
>(
  view: TView,
  params: Readonly<Record<string, unknown>> | undefined,
  flags: InternalModifierFlags,
): RouteViewRequirement<TView, TMods> {
  const viewName = (view as { name?: string }).name ?? "view";
  validateModifierCombination(flags, viewName);

  const modifiers: RouteViewModifiers<any, any, any> = Object.freeze({
    availability: flags.availability,
    scheduling: flags.scheduling,
    freshness: flags.freshness,
    ...(flags.staleWhileRevalidate !== undefined
      ? { staleWhileRevalidate: flags.staleWhileRevalidate }
      : {}),
    ...(flags.retainMs !== undefined ? { retainMs: flags.retainMs } : {}),
  });

  const nextWith = (patch: Partial<InternalModifierFlags>, nextParams = params): any => {
    // Reject contradictory explicit overrides on the same axis (e.g. defer().preloadOnly())
    if (
      patch.scheduling !== undefined &&
      flags.schedulingExplicit &&
      patch.scheduling !== flags.scheduling
    ) {
      throw new RouteContractError(
        "CONTRADICTORY_MODIFIERS",
        `View "${viewName}": contradictory scheduling modifiers ${flags.scheduling}() and ${patch.scheduling}() cannot be combined.`,
      );
    }
    if (
      patch.freshness !== undefined &&
      flags.freshnessExplicit &&
      patch.freshness !== flags.freshness
    ) {
      throw new RouteContractError(
        "CONTRADICTORY_MODIFIERS",
        `View "${viewName}": contradictory freshness modifiers ${flags.freshness}() and ${patch.freshness}() cannot be combined.`,
      );
    }
    if (
      patch.availability !== undefined &&
      flags.availabilityExplicit &&
      patch.availability !== flags.availability
    ) {
      throw new RouteContractError(
        "CONTRADICTORY_MODIFIERS",
        `View "${viewName}": contradictory availability modifiers ${flags.availability}() and ${patch.availability}() cannot be combined.`,
      );
    }
    return makeRouteViewRequirement(view, nextParams, { ...flags, ...patch });
  };

  return Object.freeze({
    [ROUTE_VIEW_REQ_BRAND]: true as const,
    view,
    ...(params ? { params: Object.freeze({ ...params }) } : {}),
    modifiers: modifiers as TMods,
    required: () => nextWith({ availability: "required", availabilityExplicit: true }),
    optional: () => nextWith({ availability: "optional", availabilityExplicit: true }),
    eager: () => nextWith({ scheduling: "eager", schedulingExplicit: true }),
    defer: () => nextWith({ scheduling: "defer", schedulingExplicit: true }),
    preloadOnly: () => nextWith({ scheduling: "preloadOnly", schedulingExplicit: true }),
    lazy: () => nextWith({ scheduling: "lazy", schedulingExplicit: true }),
    live: () => nextWith({ freshness: "live", freshnessExplicit: true }),
    static: (opts?: { readonly staleWhileRevalidate?: boolean }) =>
      nextWith({
        freshness: "static",
        freshnessExplicit: true,
        ...(opts?.staleWhileRevalidate !== undefined
          ? { staleWhileRevalidate: opts.staleWhileRevalidate }
          : {}),
      }),
    retain: (ms: number) => nextWith({ retainMs: ms }),
    withParams: (nextParams: Readonly<Record<string, unknown>>) =>
      nextWith({}, { ...(params ?? {}), ...nextParams }),
  }) as RouteViewRequirement<TView, TMods>;
}

/**
 * Wraps a `ViewDef` / `DerivedViewDef` / query spec into an immutable,
 * modifier-chainable `RouteViewRequirement`.
 */
export function routeView<TSpec extends ViewSpecLike<any>>(
  spec: TSpec,
  params?: Readonly<Record<string, unknown>>,
): RouteViewRequirement<ViewOfSpec<TSpec>, RouteViewModifiers<"optional", "eager", "live">> {
  if (isRouteViewRequirement(spec)) {
    return (params ? spec.withParams(params) : spec) as unknown as RouteViewRequirement<
      ViewOfSpec<TSpec>,
      RouteViewModifiers<"optional", "eager", "live">
    >;
  }
  const unwrapped = unwrapViewSpec(spec);
  const mergedParams =
    unwrapped.params || params ? { ...(unwrapped.params ?? {}), ...(params ?? {}) } : undefined;
  return makeRouteViewRequirement(unwrapped.view as ViewOfSpec<TSpec>, mergedParams, {
    availability: "optional",
    availabilityExplicit: false,
    scheduling: "eager",
    schedulingExplicit: false,
    freshness: "live",
    freshnessExplicit: false,
  });
}

/** Ergonomic alias for `routeView`. */
export const viewReq = routeView;

function normalizeRouteViewInput(input: RouteViewInput): RouteViewRequirement<any, any> {
  if (isRouteViewRequirement(input)) return input;
  return routeView(input);
}

// ---------------------------------------------------------------------------
// Required view readiness classification (pending / ready / empty / denied / failure)
// ---------------------------------------------------------------------------

export type RequiredViewStatus<T = unknown> =
  | { readonly status: "pending" }
  | { readonly status: "ready"; readonly value: T }
  | { readonly status: "empty"; readonly alias?: string; readonly view?: string }
  | {
      readonly status: "denied";
      readonly error: IvmAuthError;
      readonly alias?: string;
      readonly view?: string;
    }
  | {
      readonly status: "failure";
      readonly error: unknown;
      readonly alias?: string;
      readonly view?: string;
    };

function extractCauseError(cause: Cause.Cause<unknown>): unknown {
  const found = Cause.findErrorOption(cause);
  if (Option.isSome(found)) return found.value;
  return new Error(Cause.pretty(cause as any));
}

/**
 * Classifies a live `MountedView` after authoritative readiness, clearly
 * distinguishing `pending` vs `empty` (404) vs `denied` (403) vs `failure` (500).
 */
export function classifyRequiredView<Row>(
  mounted: MountedView<Row>,
  meta?: { readonly alias?: string },
): RequiredViewStatus<Row> {
  const viewName = mounted.view?.name;
  if (mounted.loading()) {
    return { status: "pending" };
  }
  const firstEntry = mounted.one();
  if (firstEntry) {
    if (AsyncResult.isFailure(firstEntry)) {
      const error = extractCauseError(firstEntry.cause as Cause.Cause<unknown>);
      if (isIvmAuthError(error)) {
        return {
          status: "denied",
          error,
          ...(meta?.alias ? { alias: meta.alias } : {}),
          ...(viewName ? { view: viewName } : {}),
        };
      }
      return {
        status: "failure",
        error,
        ...(meta?.alias ? { alias: meta.alias } : {}),
        ...(viewName ? { view: viewName } : {}),
      };
    }
    if (AsyncResult.isSuccess(firstEntry)) {
      return { status: "ready", value: firstEntry.value };
    }
    if (AsyncResult.isInitial(firstEntry)) {
      return { status: "pending" };
    }
  }
  const vals = mounted.values();
  if (vals.length > 0) {
    return { status: "ready", value: vals[0]! };
  }
  return {
    status: "empty",
    ...(meta?.alias ? { alias: meta.alias } : {}),
    ...(viewName ? { view: viewName } : {}),
  };
}

// ---------------------------------------------------------------------------
// Route fragments & staged DAG resolution
// ---------------------------------------------------------------------------

export const ROUTE_FRAGMENT_BRAND: unique symbol = Symbol("uivm.routeFragment");

let fragmentIdCounter = 0;

export type RouteActionInput = AnyCommandDef | AnyBoundCommand | ActionDef<any, any>;

export interface RouteFragmentContext<
  TParams = Readonly<Record<string, string>>,
  TResolved = Readonly<Record<string, unknown>>,
> {
  readonly params: TParams;
  readonly query: Readonly<Record<string, unknown>>;
  readonly deps: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly resolved: TResolved;
  readonly signal: AbortSignal;
}

export interface RouteFragmentConfig<
  TViews extends Record<string, RouteViewInput> = Record<never, never>,
  TState extends Record<string, LocalStateSource> = Record<never, never>,
  TActions extends Record<string, RouteActionInput> = Record<never, never>,
  TResolved extends Record<string, unknown> = Record<never, never>,
> {
  readonly id?: string;
  readonly dependsOn?: readonly AnyRouteFragment[];
  readonly resolve?: (
    ctx: RouteFragmentContext<Readonly<Record<string, string>>, Readonly<Record<string, unknown>>>,
  ) => TResolved | Promise<TResolved>;
  readonly views?:
    | TViews
    | ((
        ctx: RouteFragmentContext<Readonly<Record<string, string>>, Readonly<Record<string, unknown>>>,
      ) => TViews);
  readonly state?: TState;
  readonly actions?:
    | TActions
    | ((
        ctx: RouteFragmentContext<Readonly<Record<string, string>>, Readonly<Record<string, unknown>>>,
      ) => TActions);
}

export interface RouteFragment<
  TViews extends Record<string, RouteViewInput> = Record<never, never>,
  TState extends Record<string, LocalStateSource> = Record<never, never>,
  TActions extends Record<string, RouteActionInput> = Record<never, never>,
  TResolved extends Record<string, unknown> = Record<never, never>,
> {
  readonly [ROUTE_FRAGMENT_BRAND]: true;
  readonly id: string;
  readonly dependsOn: readonly AnyRouteFragment[];
  readonly resolve?: RouteFragmentConfig<TViews, TState, TActions, TResolved>["resolve"];
  readonly views?: RouteFragmentConfig<TViews, TState, TActions, TResolved>["views"];
  readonly state?: TState;
  readonly actions?: RouteFragmentConfig<TViews, TState, TActions, TResolved>["actions"];
  readonly __views?: TViews;
  readonly __state?: TState;
  readonly __actions?: TActions;
  readonly __resolved?: TResolved;
}

export type AnyRouteFragment = RouteFragment<any, any, any, any>;

export function isRouteFragment(value: unknown): value is AnyRouteFragment {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as Record<PropertyKey, unknown>)[ROUTE_FRAGMENT_BRAND] === true
  );
}

/**
 * Declares a composable, staged route requirement fragment.
 * Supports either a shorthand view callback `routeFragment(({ params }) => ({ ... }))`
 * or a full descriptor `{ id?, dependsOn?, resolve?, views?, state?, actions? }`.
 */
export function routeFragment<TViews extends Record<string, RouteViewInput>>(
  viewsFn: (
    ctx: RouteFragmentContext<Readonly<Record<string, string>>, Readonly<Record<string, unknown>>>,
  ) => TViews,
): RouteFragment<TViews, Record<never, never>, Record<never, never>, Record<never, never>>;
export function routeFragment<
  TViews extends Record<string, RouteViewInput> = Record<never, never>,
  TState extends Record<string, LocalStateSource> = Record<never, never>,
  TActions extends Record<string, RouteActionInput> = Record<never, never>,
  TResolved extends Record<string, unknown> = Record<never, never>,
>(
  config: RouteFragmentConfig<TViews, TState, TActions, TResolved>,
): RouteFragment<TViews, TState, TActions, TResolved>;
export function routeFragment(
  configOrFn:
    | ((ctx: RouteFragmentContext<any, any>) => Record<string, RouteViewInput>)
    | RouteFragmentConfig<any, any, any, any>,
): AnyRouteFragment {
  if (typeof configOrFn === "function") {
    const id = `frag_${++fragmentIdCounter}`;
    return Object.freeze({
      [ROUTE_FRAGMENT_BRAND]: true as const,
      id,
      dependsOn: Object.freeze([]),
      views: configOrFn,
    });
  }
  const id = configOrFn.id ?? `frag_${++fragmentIdCounter}`;
  const dependsOn = Object.freeze([...(configOrFn.dependsOn ?? [])]);
  const frag: AnyRouteFragment = Object.freeze({
    [ROUTE_FRAGMENT_BRAND]: true as const,
    id,
    dependsOn,
    ...(configOrFn.resolve ? { resolve: configOrFn.resolve } : {}),
    ...(configOrFn.views ? { views: configOrFn.views } : {}),
    ...(configOrFn.state ? { state: Object.freeze({ ...configOrFn.state }) } : {}),
    ...(configOrFn.actions ? { actions: configOrFn.actions } : {}),
  });
  // Validate self-cycle or immediate cycle in `dependsOn`
  planFragmentDag([frag]);
  return frag;
}

/**
 * Validates and topologically orders a list of fragments (including transitive
 * `dependsOn` dependencies), throwing `RouteContractError("DEPENDENCY_CYCLE")`
 * on any cycle and deduplicating shared diamond DAG references.
 */
export function planFragmentDag(
  roots: readonly AnyRouteFragment[],
): {
  readonly ordered: readonly AnyRouteFragment[];
  readonly stages: readonly (readonly AnyRouteFragment[])[];
} {
  const byId = new Map<string, AnyRouteFragment>();
  const state = new Map<AnyRouteFragment, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=visited
  const stack: string[] = [];
  const ordered: AnyRouteFragment[] = [];

  const visit = (frag: AnyRouteFragment) => {
    const existingById = byId.get(frag.id);
    if (existingById && existingById !== frag) {
      throw new RouteContractError(
        "FRAGMENT_ID_CONFLICT",
        `Duplicate route fragment id "${frag.id}" refers to two distinct fragment instances.`,
      );
    }
    byId.set(frag.id, frag);

    const s = state.get(frag) ?? 0;
    if (s === 2) return;
    if (s === 1) {
      const cycleStart = stack.indexOf(frag.id);
      const cyclePath = [...stack.slice(cycleStart), frag.id].join(" -> ");
      throw new RouteContractError(
        "DEPENDENCY_CYCLE",
        `Route fragment dependency cycle detected: ${cyclePath}`,
      );
    }

    state.set(frag, 1);
    stack.push(frag.id);
    for (const dep of frag.dependsOn) {
      visit(dep);
    }
    stack.pop();
    state.set(frag, 2);
    ordered.push(frag);
  };

  for (const root of roots) {
    visit(root);
  }

  // Group into parallel topological stages (wavefront depth) for inspection/diagnostics
  const depthMap = new Map<AnyRouteFragment, number>();
  const stages: AnyRouteFragment[][] = [];
  for (const frag of ordered) {
    let depth = 0;
    for (const dep of frag.dependsOn) {
      depth = Math.max(depth, (depthMap.get(dep) ?? 0) + 1);
    }
    depthMap.set(frag, depth);
    while (stages.length <= depth) stages.push([]);
    stages[depth]!.push(frag);
  }

  return { ordered, stages };
}

export interface FragmentStageResolutionResult {
  readonly depsById: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly resolved: Readonly<Record<string, unknown>>;
  readonly views: Readonly<Record<string, RouteViewRequirement<any, any>>>;
  readonly state: Readonly<Record<string, LocalStateSource>>;
  readonly actions: Readonly<Record<string, RouteActionInput>>;
  readonly stages: readonly (readonly string[])[];
}

function mergeNoAliasConflict<TOut, TIn = TOut>(
  kind: "view" | "action" | "state",
  target: Record<string, TOut>,
  owners: Map<string, string>,
  incoming: Readonly<Record<string, TIn>>,
  ownerName: string,
  normalize?: (value: TIn) => TOut,
): void {
  for (const [alias, rawVal] of Object.entries(incoming)) {
    if (alias in target) {
      const prevOwner = owners.get(alias) ?? "unknown";
      throw new RouteContractError(
        "ALIAS_CONFLICT",
        `Conflicting ${kind} alias "${alias}" declared by "${ownerName}" (already declared by "${prevOwner}").`,
      );
    }
    target[alias] = normalize ? normalize(rawVal) : (rawVal as unknown as TOut);
    owners.set(alias, ownerName);
  }
}

/**
 * Executes a DAG of `RouteFragment`s with maximum concurrency:
 * - Independent fragments start concurrently without blocking each other.
 * - Dependent fragments wait ONLY for their declared `dependsOn` parents.
 * - Rejects cycles, aborts superseded work via `AbortSignal`, and rejects alias conflicts.
 */
export async function resolveRouteFragments(
  fragments: readonly AnyRouteFragment[],
  input: {
    readonly params: Readonly<Record<string, string>>;
    readonly query?: Readonly<Record<string, unknown>>;
    readonly signal?: AbortSignal;
  },
): Promise<FragmentStageResolutionResult> {
  const { ordered, stages } = planFragmentDag(fragments);
  const signal = input.signal ?? new AbortController().signal;
  const query = input.query ?? {};

  const checkAborted = () => {
    if (signal.aborted) {
      throw new RouteContractError("ABORTED", "Route fragment resolution was cancelled");
    }
  };

  checkAborted();

  // Launch each fragment as soon as its exact dependencies settle (true DAG concurrency!)
  const promiseByFrag = new Map<AnyRouteFragment, Promise<Readonly<Record<string, unknown>>>>();

  const runFragment = (frag: AnyRouteFragment): Promise<Readonly<Record<string, unknown>>> => {
    const existing = promiseByFrag.get(frag);
    if (existing) return existing;

    const depEntries = frag.dependsOn.map((dep) => [dep.id, runFragment(dep)] as const);

    const p = (async () => {
      const depResults = await Promise.all(
        depEntries.map(async ([depId, depPromise]) => [depId, await depPromise] as const),
      );
      checkAborted();
      const deps: Record<string, Readonly<Record<string, unknown>>> = {};
      const flatResolved: Record<string, unknown> = {};
      for (const [depId, val] of depResults) {
        deps[depId] = val;
        Object.assign(flatResolved, val);
      }
      if (!frag.resolve) return Object.freeze({});
      const out = await frag.resolve({
        params: input.params,
        query,
        deps: Object.freeze(deps),
        resolved: Object.freeze(flatResolved),
        signal,
      });
      checkAborted();
      return Object.freeze({ ...(out ?? {}) });
    })();

    promiseByFrag.set(frag, p);
    return p;
  };

  // Trigger all nodes so independent roots run concurrently
  for (const frag of ordered) {
    runFragment(frag);
  }

  const depsById: Record<string, Readonly<Record<string, unknown>>> = {};
  const mergedResolved: Record<string, unknown> = {};
  await Promise.all(
    ordered.map(async (frag) => {
      const out = await promiseByFrag.get(frag)!;
      depsById[frag.id] = out;
    }),
  );
  checkAborted();

  for (const frag of ordered) {
    Object.assign(mergedResolved, depsById[frag.id]);
  }

  const views: Record<string, RouteViewRequirement<any, any>> = {};
  const viewOwners = new Map<string, string>();
  const state: Record<string, LocalStateSource> = {};
  const stateOwners = new Map<string, string>();
  const actions: Record<string, RouteActionInput> = {};
  const actionOwners = new Map<string, string>();

  for (const frag of ordered) {
    const localDeps: Record<string, Readonly<Record<string, unknown>>> = {};
    const localResolved: Record<string, unknown> = {};
    for (const dep of frag.dependsOn) {
      const val = depsById[dep.id] ?? {};
      localDeps[dep.id] = val;
      Object.assign(localResolved, val);
    }
    Object.assign(localResolved, depsById[frag.id]);

    const ctx: RouteFragmentContext = {
      params: input.params,
      query,
      deps: Object.freeze(localDeps),
      resolved: Object.freeze(localResolved),
      signal,
    };

    if (frag.views) {
      const rawViews = typeof frag.views === "function" ? frag.views(ctx) : frag.views;
      mergeNoAliasConflict("view", views, viewOwners, rawViews, frag.id, normalizeRouteViewInput);
    }
    if (frag.state) {
      mergeNoAliasConflict("state", state, stateOwners, frag.state, frag.id);
    }
    if (frag.actions) {
      const rawActions = typeof frag.actions === "function" ? frag.actions(ctx) : frag.actions;
      mergeNoAliasConflict("action", actions, actionOwners, rawActions, frag.id);
    }
  }

  return {
    depsById: Object.freeze(depsById),
    resolved: Object.freeze(mergedResolved),
    views: Object.freeze(views),
    state: Object.freeze(state),
    actions: Object.freeze(actions),
    stages: stages.map((wave) => wave.map((f) => f.id)),
  };
}

/**
 * Stateful cancellation controller for route resolutions: starting a new run
 * immediately aborts any in-flight prior run and guarantees stale completions
 * return `{ superseded: true }` without leaking stale state.
 */
export interface RouteStageRunner {
  run<T>(
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<{ readonly superseded: true } | { readonly superseded: false; readonly value: T }>;
  cancel(): void;
  readonly activeRunId: number;
}

export function createRouteStageRunner(): RouteStageRunner {
  let runId = 0;
  let activeController: AbortController | undefined;

  return {
    get activeRunId() {
      return runId;
    },
    cancel() {
      runId += 1;
      activeController?.abort();
      activeController = undefined;
    },
    async run<T>(fn: (signal: AbortSignal) => Promise<T>) {
      const myRun = ++runId;
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      try {
        const value = await fn(controller.signal);
        if (myRun !== runId || controller.signal.aborted) {
          return { superseded: true as const };
        }
        return { superseded: false as const, value };
      } catch (err) {
        if (myRun !== runId || controller.signal.aborted) {
          return { superseded: true as const };
        }
        throw err;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Path matching & cut param helpers
// ---------------------------------------------------------------------------

function normalizePath(raw: string): string {
  const collapsed = raw.replace(/\/+/g, "/").replace(/\/$/, "");
  return collapsed.length === 0 ? "/" : collapsed.startsWith("/") ? collapsed : `/${collapsed}`;
}

function compilePathPattern(path: string): {
  readonly paramNames: readonly string[];
  readonly regex: RegExp;
} {
  const clean = normalizePath(path);
  if (clean === "/") return { paramNames: [], regex: /^\/$/ };
  const parts = clean.slice(1).split("/");
  const paramNames: string[] = [];
  const regexParts: string[] = [];
  for (const part of parts) {
    if (part.startsWith(":") && part.length > 1) {
      paramNames.push(part.slice(1));
      regexParts.push("([^/]+)");
    } else {
      regexParts.push(part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    }
  }
  return { paramNames, regex: new RegExp(`^/${regexParts.join("/")}$`) };
}

function matchPath(
  pathPattern: string,
  urlOrPath: string,
  queryCodecs?: Readonly<Record<string, UrlParamCodec<any>>>,
): {
  readonly matched: boolean;
  readonly pathname: string;
  readonly url: string;
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, unknown>>;
} {
  const parsed = new URL(urlOrPath, "http://uivm.local");
  const pathname = normalizePath(parsed.pathname);
  const { paramNames, regex } = compilePathPattern(pathPattern);
  const m = regex.exec(pathname);
  const params: Record<string, string> = {};
  if (m) {
    for (let i = 0; i < paramNames.length; i++) {
      const val = m[i + 1];
      if (val !== undefined) {
        try {
          params[paramNames[i]!] = decodeURIComponent(val);
        } catch {
          params[paramNames[i]!] = val;
        }
      }
    }
  }
  const query: Record<string, unknown> = {};
  if (queryCodecs) {
    for (const [field, codec] of Object.entries(queryCodecs)) {
      const key = codec.key ?? field;
      const allVals = parsed.searchParams.getAll(key);
      query[field] = codec.decode(allVals.length > 0 ? allVals[0]! : null, allVals);
    }
  }
  const qs = parsed.searchParams.toString();
  return {
    matched: Boolean(m),
    pathname,
    url: `${pathname}${qs ? `?${qs}` : ""}`,
    params: Object.freeze(params),
    query: Object.freeze(query),
  };
}

function buildCutParamsForView(
  view: ViewDef<any, any>,
  explicitParams: Readonly<Record<string, unknown>> | undefined,
  routeParams: Readonly<Record<string, string>>,
  routeQuery: Readonly<Record<string, unknown>>,
): Params {
  const out: Record<string, readonly unknown[]> = {};
  for (const spec of view.plan.params) {
    let val: unknown;
    if (explicitParams && spec.key in explicitParams) {
      val = explicitParams[spec.key];
    } else if (explicitParams && spec.column in explicitParams) {
      val = explicitParams[spec.column];
    } else if (spec.column in routeParams) {
      val = routeParams[spec.column];
    } else if (spec.column in routeQuery) {
      val = routeQuery[spec.column];
    }
    if (Array.isArray(val)) {
      out[spec.key] = val;
    } else {
      out[spec.key] = val !== undefined && val !== null && val !== "" ? [val] : [];
    }
  }
  return out;
}

function buildMountParamsForView(
  view: ViewDef<any, any>,
  explicitParams: Readonly<Record<string, unknown>> | undefined,
  routeParams: Readonly<Record<string, string>>,
  routeQuery: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> | undefined {
  if (view.plan.params.length === 0 && !explicitParams) return undefined;
  const out: Record<string, unknown> = {};
  for (const spec of view.plan.params) {
    if (explicitParams && spec.key in explicitParams) {
      out[spec.key] = explicitParams[spec.key];
    } else if (explicitParams && spec.column in explicitParams) {
      out[spec.key] = explicitParams[spec.column];
    } else if (spec.column in routeParams) {
      out[spec.key] = routeParams[spec.column];
    } else if (spec.column in routeQuery) {
      out[spec.key] = routeQuery[spec.column];
    }
  }
  if (explicitParams) {
    for (const [k, v] of Object.entries(explicitParams)) {
      if (!(k in out)) out[k] = v;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

// ---------------------------------------------------------------------------
// Fluent Immutable `route(path)` Contract Builder
// ---------------------------------------------------------------------------

type CleanIntersection<A, B> = {
  readonly [K in keyof A | keyof B]: K extends keyof B
    ? B[K]
    : K extends keyof A
      ? A[K]
      : never;
};

type PageDataViewEntry<T> = T extends RouteViewRequirement<infer V, any>
  ? MountedView<ViewRowOf<V>>
  : T extends ViewSpecLike<any>
    ? MountedView<ViewRowOf<ViewOfSpec<T>>>
    : MountedView<any>;

export type ResolvedPageViews<TViews extends Record<string, RouteViewInput>> = {
  readonly [K in keyof TViews as TViews[K] extends RouteViewRequirement<any, infer M>
    ? M["scheduling"] extends "preloadOnly"
      ? never
      : K
    : K]: PageDataViewEntry<TViews[K]>;
};

export type ResolvedRouteActions<TActions extends Record<string, RouteActionInput>> = {
  readonly [K in keyof TActions]: TActions[K] extends AnyBoundCommand
    ? TActions[K]
    : TActions[K] extends import("./commands-and-tracking.js").CommandDef<
          infer In extends Record<string, any>,
          infer Out,
          infer BK extends string
        >
      ? BoundCommand<In, Out, BK & keyof In>
      : TActions[K] extends AnyCommandDef
        ? AnyBoundCommand
        : TActions[K] extends ActionDef<infer In, infer Out>
          ? (input: In) => ActionResult<Out>
          : never;
};

export interface RouteSurfaceContext<
  TParams,
  TViews extends Record<string, RouteViewInput>,
  TState extends Record<string, LocalStateSource>,
  TActions extends Record<string, RouteActionInput>,
  TResolved extends Record<string, unknown>,
> {
  readonly params: TParams;
  readonly query: Readonly<Record<string, unknown>>;
  readonly views: ResolvedPageViews<TViews>;
  readonly state: ResolvedRequirements<{ readonly state: TState }>["state"];
  readonly actions: ResolvedRouteActions<TActions>;
  readonly pending: PendingSelectors;
  readonly submissions: SubmissionSelectors;
  readonly resolved: TResolved;
  /** Manually mount a `lazy()` view on demand. */
  mountLazy<K extends keyof TViews & string>(alias: K): MountedView<any>;
}

export type RouteSurfaceRenderFn<
  TParams,
  TViews extends Record<string, RouteViewInput>,
  TState extends Record<string, LocalStateSource>,
  TActions extends Record<string, RouteActionInput>,
  TResolved extends Record<string, unknown>,
  Out = unknown,
> = (ctx: RouteSurfaceContext<TParams, TViews, TState, TActions, TResolved>) => Out;

export type RouteContractResolveResult<
  TParams = Readonly<Record<string, string>>,
  TResolved = Readonly<Record<string, unknown>>,
> =
  | {
      readonly kind: "ok";
      readonly status: 200;
      readonly params: TParams;
      readonly query: Readonly<Record<string, unknown>>;
      readonly resolved: TResolved;
      readonly snapshot: ConfirmedSnapshot;
      readonly outcomes: Readonly<Record<string, RequiredViewStatus<any>>>;
      readonly deferredViews: readonly string[];
      readonly preloadViews: readonly string[];
      readonly lazyViews: readonly string[];
      readonly stages: readonly (readonly string[])[];
      readonly head: HeadDescriptor;
    }
  | {
      readonly kind: "notFound";
      readonly status: 404;
      readonly params: TParams;
      readonly missingAlias?: string;
      readonly missingView?: string;
      readonly message?: string;
      readonly outcomes: Readonly<Record<string, RequiredViewStatus<any>>>;
    }
  | {
      readonly kind: "denied";
      readonly status: 403;
      readonly params: TParams;
      readonly alias?: string;
      readonly error: IvmAuthError;
      readonly outcomes: Readonly<Record<string, RequiredViewStatus<any>>>;
    }
  | {
      readonly kind: "error";
      readonly status: 500;
      readonly params: TParams;
      readonly alias?: string;
      readonly error: unknown;
      readonly outcomes: Readonly<Record<string, RequiredViewStatus<any>>>;
    }
  | {
      readonly kind: "redirect";
      readonly status: 301 | 302 | 303 | 307 | 308;
      readonly location: string;
    };

export interface MountedRouteContract<
  TParams,
  TViews extends Record<string, RouteViewInput>,
  TState extends Record<string, LocalStateSource>,
  TActions extends Record<string, RouteActionInput>,
  TResolved extends Record<string, unknown>,
  Out = unknown,
> {
  readonly ctx: RouteSurfaceContext<TParams, TViews, TState, TActions, TResolved>;
  readonly rendered?: Out;
  readonly preloaded: readonly string[];
  readonly staticViews: readonly string[];
  readonly deferredViews: readonly string[];
  readonly lazyViews: readonly string[];
  readonly stages: readonly (readonly string[])[];
  dispose(): void;
}

export const ROUTE_CONTRACT_BRAND: unique symbol = Symbol("uivm.routeContract");

interface RouteContractInternal {
  readonly id: string;
  readonly path: string;
  readonly queryCodecs?: Readonly<Record<string, UrlParamCodec<any>>>;
  readonly fragments: readonly AnyRouteFragment[];
  readonly ownViews: readonly (
    | {
        readonly owner: string;
        readonly source:
          | Record<string, RouteViewInput>
          | ((ctx: RouteFragmentContext<any, any>) => Record<string, RouteViewInput>);
      }
  )[];
  readonly ownState: Readonly<Record<string, LocalStateSource>>;
  readonly ownActions: readonly (
    | {
        readonly owner: string;
        readonly source:
          | Record<string, RouteActionInput>
          | ((ctx: RouteFragmentContext<any, any>) => Record<string, RouteActionInput>);
      }
  )[];
  readonly beforeEnter?: RouteDef["beforeEnter"];
  readonly head?: RouteDef["head"];
  readonly transition?: RouteTransitionPolicy;
  readonly prefetchFn?: (ctx: {
    readonly params: Readonly<Record<string, string>>;
    readonly query: Readonly<Record<string, unknown>>;
    readonly views: Readonly<Record<string, MountedView<any>>>;
    readonly resolved: Readonly<Record<string, unknown>>;
    readonly client: IvmClient;
    readonly recent: readonly string[];
    readonly signal: AbortSignal;
  }) => readonly RoutePrefetchSpec[] | void;
  readonly children: readonly AnyRouteContract[];
  readonly renderFn?: RouteSurfaceRenderFn<any, any, any, any, any, any>;
}

export interface RouteContract<
  Id extends string = string,
  Path extends string = string,
  TParams = ExtractPathParams<Path>,
  TViews extends Record<string, RouteViewInput> = Record<never, never>,
  TState extends Record<string, LocalStateSource> = Record<never, never>,
  TActions extends Record<string, RouteActionInput> = Record<never, never>,
  TResolved extends Record<string, unknown> = Record<never, never>,
  Out = unknown,
> {
  readonly [ROUTE_CONTRACT_BRAND]: true;
  readonly routeId: Id;
  readonly path: Path;
  readonly hasSurface: boolean;

  id<const NextId extends string>(
    id: NextId,
  ): RouteContract<NextId, Path, TParams, TViews, TState, TActions, TResolved, Out>;

  query<const TQuery extends Record<string, UrlParamCodec<any>>>(
    codecs: TQuery,
  ): RouteContract<Id, Path, TParams, TViews, TState, TActions, TResolved, Out>;

  use<
    FViews extends Record<string, RouteViewInput>,
    FState extends Record<string, LocalStateSource>,
    FActions extends Record<string, RouteActionInput>,
    FResolved extends Record<string, unknown>,
  >(
    fragment: RouteFragment<FViews, FState, FActions, FResolved>,
  ): RouteContract<
    Id,
    Path,
    TParams,
    CleanIntersection<TViews, FViews>,
    CleanIntersection<TState, FState>,
    CleanIntersection<TActions, FActions>,
    CleanIntersection<TResolved, FResolved>,
    Out
  >;

  views<const NextViews extends Record<string, RouteViewInput>>(
    viewsOrFn:
      | NextViews
      | ((ctx: {
          readonly params: TParams;
          readonly query: Readonly<Record<string, unknown>>;
          readonly resolved: TResolved;
          readonly deps: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
          readonly signal: AbortSignal;
        }) => NextViews),
  ): RouteContract<
    Id,
    Path,
    TParams,
    CleanIntersection<TViews, NextViews>,
    TState,
    TActions,
    TResolved,
    Out
  >;

  state<const NextState extends Record<string, LocalStateSource>>(
    stateMap: NextState,
  ): RouteContract<
    Id,
    Path,
    TParams,
    TViews,
    CleanIntersection<TState, NextState>,
    TActions,
    TResolved,
    Out
  >;

  actions<const NextActions extends Record<string, RouteActionInput>>(
    actionsOrFn:
      | NextActions
      | ((ctx: {
          readonly params: TParams;
          readonly query: Readonly<Record<string, unknown>>;
          readonly resolved: TResolved;
          readonly deps: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
          readonly signal: AbortSignal;
        }) => NextActions),
  ): RouteContract<
    Id,
    Path,
    TParams,
    TViews,
    TState,
    CleanIntersection<TActions, NextActions>,
    TResolved,
    Out
  >;

  beforeEnter(
    guard: (
      ctx: RouteGuardContext<TParams & Readonly<Record<string, string>>, Readonly<Record<string, unknown>>>,
    ) =>
      | void
      | boolean
      | RouteRedirect
      | RouteNotFound
      | Promise<void | boolean | RouteRedirect | RouteNotFound>,
  ): RouteContract<Id, Path, TParams, TViews, TState, TActions, TResolved, Out>;

  head(
    head:
      | HeadDescriptor
      | ((ctx: {
          readonly params: TParams;
          readonly query: Readonly<Record<string, unknown>>;
        }) => HeadDescriptor),
  ): RouteContract<Id, Path, TParams, TViews, TState, TActions, TResolved, Out>;

  /** Declare progressive transition hold/indicator/waitFor policy for this route. */
  transition(
    policy: RouteTransitionPolicy,
  ): RouteContract<Id, Path, TParams, TViews, TState, TActions, TResolved, Out>;

  /**
   * Declare speculative background prefetches evaluated ONLY on the client after
   * foreground guards pass. Excluded from SSR `dehydrate`, required views, and loaders.
   */
  prefetch(
    fn: (ctx: {
      readonly params: TParams;
      readonly query: Readonly<Record<string, unknown>>;
      readonly views: ResolvedPageViews<TViews>;
      readonly resolved: TResolved;
      readonly client: IvmClient;
      readonly recent: readonly string[];
      readonly signal: AbortSignal;
    }) => readonly RoutePrefetchSpec[] | void,
  ): RouteContract<Id, Path, TParams, TViews, TState, TActions, TResolved, Out>;

  children(
    children: readonly AnyRouteContract[],
  ): RouteContract<Id, Path, TParams, TViews, TState, TActions, TResolved, Out>;

  /** Attach a render surface (returns a new immutable contract; original stays browser-free). */
  surface<NextOut>(
    renderFn: RouteSurfaceRenderFn<TParams, TViews, TState, TActions, TResolved, NextOut>,
  ): RouteContract<Id, Path, TParams, TViews, TState, TActions, TResolved, NextOut>;

  /** Explicit shared/client split alias for `.surface(...)`. */
  withSurface<NextOut>(
    renderFn: RouteSurfaceRenderFn<TParams, TViews, TState, TActions, TResolved, NextOut>,
  ): RouteContract<Id, Path, TParams, TViews, TState, TActions, TResolved, NextOut>;

  /** Resolve all fragments & own views/actions/state for concrete `params` (with DAG staging & abort support). */
  resolveContract(input: {
    readonly params: TParams;
    readonly query?: Readonly<Record<string, unknown>>;
    readonly signal?: AbortSignal;
  }): Promise<FragmentStageResolutionResult>;

  /**
   * Authoritative SSR resolution: matches `urlOrPath`, runs staged fragments,
   * verifies `.required()` views BEFORE SSR headers (distinguishing empty 404 vs
   * denied 403 vs failure 500), and dehydrates eager/static views into a `ConfirmedSnapshot`.
   */
  resolve(
    server: IvmServer,
    urlOrPath: string,
    options?: { readonly session?: unknown; readonly signal?: AbortSignal },
  ): Promise<RouteContractResolveResult<TParams, TResolved>>;

  /**
   * Mounts this route contract against a live `IvmClient` (respecting `eager`,
   * `defer`, `preloadOnly`, `lazy`, `static`, and `retain(ms)`!).
   */
  mount(
    client: IvmClient,
    urlOrParams: string | TParams,
    options?: { readonly tracker?: SubmissionTracker; readonly signal?: AbortSignal },
  ): Promise<MountedRouteContract<TParams, TViews, TState, TActions, TResolved, Out>>;

  /** Compiles to a UIVM `Surface` (excluding `preloadOnly` views from `requires.views`). */
  toSurface(): Surface<any, any, Out>;

  /** Compiles to a UIVM `RouteDef` ready for `defineRouter({ routes: [...] })`. */
  toRouteDef(): RouteDef<Id, Path, any, any, any>;
}

export type AnyRouteContract = RouteContract<any, any, any, any, any, any, any, any>;

export function isRouteContract(value: unknown): value is AnyRouteContract {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as Record<PropertyKey, unknown>)[ROUTE_CONTRACT_BRAND] === true
  );
}

function dryRunValidateContract(internal: RouteContractInternal): {
  readonly staticViewDefs: readonly ViewDef<any, any>[];
} {
  // 1. Validate fragment DAG & cycles immediately
  const { ordered } = planFragmentDag(internal.fragments);

  // Build safe dummy params from the route path (e.g. `{ projectId: "__param_projectId__" }`)
  const { paramNames } = compilePathPattern(internal.path);
  const dummyParams: Record<string, string> = {};
  for (const name of paramNames) dummyParams[name] = `__param_${name}__`;
  const dummyCtx: RouteFragmentContext = {
    params: Object.freeze(dummyParams),
    query: Object.freeze({}),
    deps: Object.freeze({}),
    resolved: Object.freeze({}),
    signal: new AbortController().signal,
  };

  const viewOwners = new Map<string, string>();
  const viewsSeen: Record<string, RouteViewRequirement<any, any>> = {};
  const stateOwners = new Map<string, string>();
  const stateSeen: Record<string, LocalStateSource> = {};
  const actionOwners = new Map<string, string>();
  const actionsSeen: Record<string, RouteActionInput> = {};

  let anyDynamicViewsSkipped = false;
  const tryEval = <T>(fn: () => T): T | undefined => {
    try {
      return fn();
    } catch (err) {
      // ALWAYS propagate RouteContractError (contradictory modifiers, alias conflict, cycle!)
      if (err instanceof RouteContractError) throw err;
      // Ignore runtime errors caused by missing async `resolved` / `deps` during static dry-run
      anyDynamicViewsSkipped = true;
      return undefined;
    }
  };

  for (const frag of ordered) {
    if (frag.views) {
      const evaluated =
        typeof frag.views === "function" ? tryEval(() => (frag.views as Function)(dummyCtx)) : frag.views;
      if (evaluated) {
        mergeNoAliasConflict(
          "view",
          viewsSeen,
          viewOwners,
          evaluated,
          frag.id,
          normalizeRouteViewInput,
        );
      }
    }
    if (frag.state) {
      mergeNoAliasConflict("state", stateSeen, stateOwners, frag.state, frag.id);
    }
    if (frag.actions) {
      const evaluated =
        typeof frag.actions === "function"
          ? tryEval(() => (frag.actions as Function)(dummyCtx))
          : frag.actions;
      if (evaluated) {
        mergeNoAliasConflict("action", actionsSeen, actionOwners, evaluated, frag.id);
      }
    }
  }

  for (const own of internal.ownViews) {
    const evaluated =
      typeof own.source === "function" ? tryEval(() => (own.source as Function)(dummyCtx)) : own.source;
    if (evaluated) {
      mergeNoAliasConflict(
        "view",
        viewsSeen,
        viewOwners,
        evaluated,
        own.owner,
        normalizeRouteViewInput,
      );
    }
  }

  mergeNoAliasConflict("state", stateSeen, stateOwners, internal.ownState, internal.id);

  for (const own of internal.ownActions) {
    const evaluated =
      typeof own.source === "function" ? tryEval(() => (own.source as Function)(dummyCtx)) : own.source;
    if (evaluated) {
      mergeNoAliasConflict("action", actionsSeen, actionOwners, evaluated, own.owner);
    }
  }

  if (internal.transition) {
    try {
      validateRouteTransitionPolicy(internal.transition, internal.id);
    } catch (err) {
      throw new RouteContractError(
        "INVALID_MODIFIER",
        err instanceof Error ? err.message : String(err),
      );
    }
    if (!anyDynamicViewsSkipped && internal.transition.waitFor) {
      for (const ref of internal.transition.waitFor) {
        if (typeof ref === "string" && !(ref in viewsSeen)) {
          throw new RouteContractError(
            "INVALID_MODIFIER",
            `Route "${internal.id}": transition.waitFor references unknown view alias "${ref}".`,
          );
        }
      }
    }
  }

  const seenViewNames = new Set<string>();
  const staticViewDefs: ViewDef<any, any>[] = [];
  for (const req of Object.values(viewsSeen)) {
    if (req.modifiers.scheduling === "lazy") continue;
    for (const base of unwrapViewDefs(req.view)) {
      if (!seenViewNames.has(base.name)) {
        seenViewNames.add(base.name);
        staticViewDefs.push(base);
      }
    }
  }

  return { staticViewDefs };
}

function makeRouteContract(internal: RouteContractInternal): AnyRouteContract {
  const { staticViewDefs } = dryRunValidateContract(internal);

  const resolveContract = async (input: {
    readonly params: Readonly<Record<string, string>>;
    readonly query?: Readonly<Record<string, unknown>>;
    readonly signal?: AbortSignal;
  }): Promise<FragmentStageResolutionResult> => {
    const signal = input.signal ?? new AbortController().signal;
    const query = input.query ?? {};
    const fragResult = await resolveRouteFragments(internal.fragments, {
      params: input.params,
      query,
      signal,
    });

    const views: Record<string, RouteViewRequirement<any, any>> = { ...fragResult.views };
    const viewOwners = new Map<string, string>();
    for (const alias of Object.keys(fragResult.views)) viewOwners.set(alias, "fragment");

    const state: Record<string, LocalStateSource> = { ...fragResult.state };
    const stateOwners = new Map<string, string>();
    for (const alias of Object.keys(fragResult.state)) stateOwners.set(alias, "fragment");

    const actions: Record<string, RouteActionInput> = { ...fragResult.actions };
    const actionOwners = new Map<string, string>();
    for (const alias of Object.keys(fragResult.actions)) actionOwners.set(alias, "fragment");

    const ctx: RouteFragmentContext = {
      params: input.params,
      query,
      deps: fragResult.depsById,
      resolved: fragResult.resolved,
      signal,
    };

    for (const own of internal.ownViews) {
      const evaluated = typeof own.source === "function" ? own.source(ctx) : own.source;
      mergeNoAliasConflict("view", views, viewOwners, evaluated, own.owner, normalizeRouteViewInput);
    }
    mergeNoAliasConflict("state", state, stateOwners, internal.ownState, internal.id);
    for (const own of internal.ownActions) {
      const evaluated = typeof own.source === "function" ? own.source(ctx) : own.source;
      mergeNoAliasConflict("action", actions, actionOwners, evaluated, own.owner);
    }

    return {
      depsById: fragResult.depsById,
      resolved: fragResult.resolved,
      views: Object.freeze(views),
      state: Object.freeze(state),
      actions: Object.freeze(actions),
      stages: fragResult.stages,
    };
  };

  const resolveOnServer = async (
    server: IvmServer,
    urlOrPath: string,
    options?: { readonly session?: unknown; readonly signal?: AbortSignal },
  ): Promise<RouteContractResolveResult<any, any>> => {
    const signal = options?.signal ?? new AbortController().signal;
    const matched = matchPath(internal.path, urlOrPath, internal.queryCodecs);
    if (!matched.matched) {
      return {
        kind: "notFound",
        status: 404,
        params: matched.params,
        message: `Path "${matched.pathname}" did not match route "${internal.path}"`,
        outcomes: {},
      };
    }

    if (internal.beforeEnter) {
      const guardRes = await internal.beforeEnter({
        params: matched.params as any,
        query: matched.query as any,
        url: matched.url,
        pathname: matched.pathname,
        ...(options?.session !== undefined ? { session: options.session } : {}),
        signal,
      });
      if (isRouteRedirect(guardRes)) {
        return {
          kind: "redirect",
          status: guardRes.status,
          location: guardRes.to,
        };
      }
      if (isRouteNotFound(guardRes) || guardRes === false) {
        return {
          kind: "notFound",
          status: 404,
          params: matched.params,
          ...(isRouteNotFound(guardRes) && guardRes.message ? { message: guardRes.message } : {}),
          outcomes: {},
        };
      }
    }

    const resolvedContract = await resolveContract({
      params: matched.params,
      query: matched.query,
      signal,
    });

    const outcomes: Record<string, RequiredViewStatus<any>> = {};
    const deferredViews: string[] = [];
    const preloadViews: string[] = [];
    const lazyViews: string[] = [];

    const mergedTables: Record<string, Map<string, Record<string, unknown>>> = {};
    let maxWm = server.stats().lsn;
    const seenDehydrated = new Set<string>();

    for (const [alias, req] of Object.entries(resolvedContract.views)) {
      const sched = req.modifiers.scheduling;
      if (sched === "lazy") {
        lazyViews.push(alias);
        continue;
      }
      if (sched === "preloadOnly") {
        preloadViews.push(alias);
        continue;
      }
      if (sched === "defer") {
        deferredViews.push(alias);
        continue;
      }

      // Eager view (live or static): dehydrate authoritatively on server!
      const baseViews = unwrapViewDefs(req.view);
      const primaryView = baseViews[0];
      if (!primaryView) continue;

      try {
        const cutParams = buildCutParamsForView(
          primaryView,
          req.params,
          matched.params,
          matched.query,
        );
        const dedupeKey = `${primaryView.name}\0${JSON.stringify(cutParams)}`;
        const snap = dehydrateCut(
          server,
          primaryView,
          cutParams,
          options?.session !== undefined ? { session: options.session } : undefined,
        );

        const rootTableName = primaryView.plan.root;
        const rootRows = primaryView.plan.serverAggregate
          ? snap.tables[`__agg:${primaryView.name}`] ?? []
          : snap.tables[rootTableName] ?? [];

        if (rootRows.length === 0) {
          outcomes[alias] = {
            status: "empty",
            alias,
            view: primaryView.name,
          };
          if (req.modifiers.availability === "required") {
            return {
              kind: "notFound",
              status: 404,
              params: matched.params,
              missingAlias: alias,
              missingView: primaryView.name,
              message: `Required view "${alias}" (${primaryView.name}) returned no matching row`,
              outcomes,
            };
          }
        } else {
          outcomes[alias] = {
            status: "ready",
            value: rootRows[0],
          };
        }

        if (!seenDehydrated.has(dedupeKey)) {
          seenDehydrated.add(dedupeKey);
          const wm = BigInt(snap.watermark);
          if (wm > maxWm) maxWm = wm;
          for (const [tblName, rows] of Object.entries(snap.tables)) {
            let bucket = mergedTables[tblName];
            if (!bucket) mergedTables[tblName] = bucket = new Map();
            for (const row of rows) {
              bucket.set(String(row.id ?? row.__ivmAggKey ?? JSON.stringify(row)), row);
            }
          }
        }

        // Dehydrate any auxiliary views of a DerivedViewDef (e.g. relCount server aggregates)
        for (const auxView of baseViews.slice(1)) {
          const auxParams = buildCutParamsForView(
            auxView,
            req.params,
            matched.params,
            matched.query,
          );
          const auxDedupeKey = `${auxView.name}\0${JSON.stringify(auxParams)}`;
          if (seenDehydrated.has(auxDedupeKey)) continue;
          seenDehydrated.add(auxDedupeKey);
          const auxSnap = dehydrateCut(
            server,
            auxView,
            auxParams,
            options?.session !== undefined ? { session: options.session } : undefined,
          );
          const auxWm = BigInt(auxSnap.watermark);
          if (auxWm > maxWm) maxWm = auxWm;
          for (const [tblName, rows] of Object.entries(auxSnap.tables)) {
            let bucket = mergedTables[tblName];
            if (!bucket) mergedTables[tblName] = bucket = new Map();
            for (const row of rows) {
              bucket.set(String(row.id ?? row.__ivmAggKey ?? JSON.stringify(row)), row);
            }
          }
        }
      } catch (err) {
        if (isIvmAuthError(err)) {
          outcomes[alias] = { status: "denied", alias, view: primaryView.name, error: err };
          if (req.modifiers.availability === "required") {
            return {
              kind: "denied",
              status: 403,
              params: matched.params,
              alias,
              error: err,
              outcomes,
            };
          }
        } else {
          outcomes[alias] = { status: "failure", alias, view: primaryView.name, error: err };
          if (req.modifiers.availability === "required") {
            return {
              kind: "error",
              status: 500,
              params: matched.params,
              alias,
              error: err,
              outcomes,
            };
          }
        }
      }
    }

    const tables: Record<string, ReadonlyArray<Record<string, unknown>>> = {};
    for (const [tblName, map] of Object.entries(mergedTables)) {
      tables[tblName] = [...map.values()];
    }

    const head: HeadDescriptor =
      typeof internal.head === "function"
        ? internal.head({ params: matched.params, query: matched.query })
        : (internal.head ?? {});

    return {
      kind: "ok",
      status: 200,
      params: matched.params,
      query: matched.query,
      resolved: resolvedContract.resolved,
      snapshot: { watermark: maxWm.toString(), tables },
      outcomes,
      deferredViews,
      preloadViews,
      lazyViews,
      stages: resolvedContract.stages,
      head,
    };
  };

  const mountOnClient = async (
    client: IvmClient,
    urlOrParams: string | Readonly<Record<string, string>>,
    options?: { readonly tracker?: SubmissionTracker; readonly signal?: AbortSignal },
  ): Promise<MountedRouteContract<any, any, any, any, any, any>> => {
    const signal = options?.signal ?? new AbortController().signal;
    const matched =
      typeof urlOrParams === "string"
        ? matchPath(internal.path, urlOrParams, internal.queryCodecs)
        : {
            matched: true,
            pathname: internal.path,
            url: internal.path,
            params: Object.freeze({ ...urlOrParams }),
            query: Object.freeze({}),
          };

    const resolvedContract = await resolveContract({
      params: matched.params,
      query: matched.query,
      signal,
    });

    const tracker =
      options?.tracker ?? getClientSubmissionTracker(client) ?? createSubmissionTracker(client);

    const mountedViews: Record<string, MountedView<any>> = {};
    const ownedMounts: Array<{
      readonly mounted: MountedView<any>;
      readonly retainMs?: number;
      readonly isStatic: boolean;
    }> = [];
    const preloadCancels: Array<() => void> = [];
    const staticUnsubs: Array<() => void> = [];

    const preloaded: string[] = [];
    const staticViews: string[] = [];
    const deferredViews: string[] = [];
    const lazyViews: string[] = [];
    const lazySpecs = new Map<string, RouteViewRequirement<any, any>>();

    // Deduplicate compatible `(viewName, canonicalParams)` mounts within the same route!
    const mountedCache = new Map<string, MountedView<any>>();

    const acquireMounted = (
      req: RouteViewRequirement<any, any>,
    ): MountedView<any> => {
      const baseViews = unwrapViewDefs(req.view);
      const primary = baseViews[0]!;
      const mountParams = buildMountParamsForView(
        primary,
        req.params,
        matched.params,
        matched.query,
      );
      const cacheKey = `${primary.name}\0${JSON.stringify(mountParams ?? {})}`;
      const existing = mountedCache.get(cacheKey);
      if (existing) return existing;

      const mounted = isDerivedView(req.view)
        ? client.mount(req.view as DerivedViewDef<any, any, any, any>, mountParams ? { params: mountParams } : undefined)
        : client.mount(primary, mountParams ? { params: mountParams } : undefined);

      mountedCache.set(cacheKey, mounted);
      const isStatic = req.modifiers.freshness === "static";
      ownedMounts.push({
        mounted,
        ...(req.modifiers.retainMs !== undefined ? { retainMs: req.modifiers.retainMs } : {}),
        isStatic,
      });

      if (isStatic) {
        // Once initial readiness completes (`loading() === false`), release live subscription!
        if (!mounted.loading()) {
          mounted.dispose();
        } else {
          const unsub = mounted.loading.subscribe((isLoading) => {
            if (!isLoading) {
              unsub();
              mounted.dispose();
            }
          });
          staticUnsubs.push(unsub);
        }
      }

      return mounted;
    };

    try {
      for (const [alias, req] of Object.entries(resolvedContract.views)) {
        const sched = req.modifiers.scheduling;
        if (sched === "lazy") {
          lazyViews.push(alias);
          lazySpecs.set(alias, req);
          continue;
        }
        if (sched === "preloadOnly") {
          preloaded.push(alias);
          const primary = unwrapViewDefs(req.view)[0];
          if (primary) {
            const cutParams = buildCutParamsForView(
              primary,
              req.params,
              matched.params,
              matched.query,
            );
            preloadCancels.push(client.preload(primary, cutParams));
          }
          // Preload-only adds NO page-data property on `ctx.views`!
          continue;
        }
        if (sched === "defer") {
          deferredViews.push(alias);
        }
        if (req.modifiers.freshness === "static") {
          staticViews.push(alias);
        }
        mountedViews[alias] = acquireMounted(req);
      }
    } catch (err) {
      for (const u of staticUnsubs) u();
      for (const c of preloadCancels) c();
      for (const m of ownedMounts) m.mounted.dispose();
      throw err;
    }

    // Bind local state using existing UIVM client helpers
    const surfaceState: Record<string, unknown> = {};
    if (Object.keys(resolvedContract.state).length > 0) {
      const tempSurface = defineSurface({ state: resolvedContract.state }, () => undefined);
      const resolvedState = tempSurface.resolve(client);
      Object.assign(surfaceState, resolvedState.req.state);
      // Local singletons/tables don't own server cuts, dispose handle cleanly
      resolvedState.dispose();
    }

    // Bind route actions with captured params (immutable command definitions!)
    const boundActions: Record<string, unknown> = {};
    for (const [alias, actionDef] of Object.entries(resolvedContract.actions)) {
      if (isBoundCommand(actionDef)) {
        boundActions[alias] = actionDef;
      } else if (isCommandDef(actionDef)) {
        boundActions[alias] = bindCommand(client, actionDef, tracker);
      } else if (isActionDef(actionDef)) {
        boundActions[alias] = bindCommand(client, commandFromAction(actionDef), tracker);
      }
    }

    const mountLazy = (alias: string): MountedView<any> => {
      if (alias in mountedViews) return mountedViews[alias]!;
      const req = lazySpecs.get(alias);
      if (!req) {
        throw new Error(`Unknown lazy view alias "${alias}" on route "${internal.id}"`);
      }
      const mounted = acquireMounted(req);
      mountedViews[alias] = mounted;
      return mounted;
    };

    const ctx: RouteSurfaceContext<any, any, any, any, any> = {
      params: matched.params,
      query: matched.query,
      views: mountedViews,
      state: surfaceState,
      actions: boundActions as any,
      pending: tracker.pending,
      submissions: tracker.submissions,
      resolved: resolvedContract.resolved,
      mountLazy,
    };

    const rendered = internal.renderFn ? internal.renderFn(ctx) : undefined;

    // Launch optional route `.prefetch(...)` entries strictly as speculative leases
    // (never fail mount, cancelled cleanly on route leave / dispose!)
    const prefetchController = new AbortController();
    const speculativeCancels: Array<() => void> = [];
    if (internal.prefetchFn && !signal.aborted) {
      try {
        const specs = internal.prefetchFn({
          params: matched.params,
          query: matched.query,
          views: mountedViews,
          resolved: resolvedContract.resolved,
          client,
          recent: [],
          signal: prefetchController.signal,
        });
        if (Array.isArray(specs)) {
          for (const spec of specs.slice(0, 16)) {
            if (!spec || !spec.view) continue;
            try {
              const opts: PreloadOptions = {
                priority: spec.priority ?? "background",
                ...(spec.strategy !== undefined ? { strategy: spec.strategy } : {}),
                ...(spec.chunkSize !== undefined ? { chunkSize: spec.chunkSize } : {}),
                ...(spec.maxRows !== undefined ? { maxRows: spec.maxRows } : {}),
                ...(spec.ttlMs !== undefined ? { ttlMs: spec.ttlMs } : {}),
                ...(spec.deadlineMs !== undefined ? { deadlineMs: spec.deadlineMs } : {}),
                ...(spec.fallback !== undefined ? { fallback: spec.fallback } : {}),
                signal: prefetchController.signal,
              };
              const res = client.preload(spec.view, spec.params, opts);
              if (typeof res === "function") {
                speculativeCancels.push(() => res());
                const maybeHandle = res as PreloadHandle;
                if (maybeHandle.done && typeof maybeHandle.done.then === "function") {
                  maybeHandle.done.catch(() => {});
                }
              }
            } catch {
              /* speculation failure must never fail route mount */
            }
          }
        }
      } catch {
        /* speculation failure must never fail route mount */
      }
    }

    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      prefetchController.abort();
      for (const c of speculativeCancels) {
        try {
          c();
        } catch {
          /* ignore */
        }
      }
      for (const u of staticUnsubs) u();
      for (const c of preloadCancels) c();
      for (const item of ownedMounts) {
        if (item.isStatic) {
          item.mounted.dispose();
        } else if (item.retainMs !== undefined && item.retainMs > 0) {
          client.park(item.mounted, { ttlMs: item.retainMs });
        } else {
          item.mounted.dispose();
        }
      }
    };

    return {
      ctx,
      ...(rendered !== undefined ? { rendered } : {}),
      preloaded,
      staticViews,
      deferredViews,
      lazyViews,
      stages: resolvedContract.stages,
      dispose,
    };
  };

  const toSurface = (): Surface<any, any, any> => {
    const viewMap: Record<string, AnyViewDef<any>> = {};
    const { ordered } = planFragmentDag(internal.fragments);
    const { paramNames } = compilePathPattern(internal.path);
    const dummyParams: Record<string, string> = {};
    for (const name of paramNames) dummyParams[name] = `__param_${name}__`;
    const dummyCtx: RouteFragmentContext = {
      params: Object.freeze(dummyParams),
      query: Object.freeze({}),
      deps: Object.freeze({}),
      resolved: Object.freeze({}),
      signal: new AbortController().signal,
    };

    const addFromMap = (raw: Record<string, RouteViewInput> | undefined) => {
      if (!raw) return;
      for (const [alias, input] of Object.entries(raw)) {
        const req = normalizeRouteViewInput(input);
        if (req.modifiers.scheduling === "preloadOnly" || req.modifiers.scheduling === "lazy") {
          continue;
        }
        viewMap[alias] = req.view;
      }
    };

    const safeEval = (source: unknown): Record<string, RouteViewInput> | undefined => {
      if (!source) return undefined;
      if (typeof source !== "function") return source as Record<string, RouteViewInput>;
      try {
        return (source as Function)(dummyCtx);
      } catch {
        return undefined;
      }
    };

    for (const frag of ordered) addFromMap(safeEval(frag.views));
    for (const own of internal.ownViews) addFromMap(safeEval(own.source));

    const stateMap: Record<string, LocalStateSource> = {};
    for (const frag of ordered) {
      if (frag.state) Object.assign(stateMap, frag.state);
    }
    Object.assign(stateMap, internal.ownState);

    return defineSurface(
      {
        views: viewMap,
        state: stateMap,
      },
      (req, props: any) => {
        if (!internal.renderFn) return undefined;
        return internal.renderFn({
          params: (props?.params ?? {}) as any,
          query: (props?.query ?? {}) as any,
          views: req.views as any,
          state: req.state as any,
          actions: (props?.actions ?? {}) as any,
          pending: props?.pending,
          submissions: props?.submissions,
          resolved: (props?.resolved ?? {}) as any,
          mountLazy: () => {
            throw new Error("mountLazy requires mounting via route.mount(client, url)");
          },
        });
      },
    );
  };

  const toRouteDef = (): RouteDef<any, any, any, any, any> => {
    const surfaceObj = internal.renderFn ? toSurface() : undefined;
    const childDefs =
      internal.children.length > 0 ? internal.children.map((c) => c.toRouteDef()) : undefined;

    return {
      id: internal.id,
      path: internal.path,
      ...(internal.queryCodecs ? { query: internal.queryCodecs } : {}),
      ...(surfaceObj ? { surface: surfaceObj } : {}),
      ...(staticViewDefs.length > 0 ? { views: staticViewDefs } : {}),
      ...(internal.transition ? { transition: internal.transition } : {}),
      ...(internal.prefetchFn
        ? {
            prefetch: (ctx: any) =>
              internal.prefetchFn!({
                params: ctx.params,
                query: ctx.query,
                views: ctx.views,
                resolved: {},
                client: ctx.client,
                recent: ctx.recent,
                signal: ctx.signal,
              }),
          }
        : {}),
      ...(internal.beforeEnter ? { beforeEnter: internal.beforeEnter } : {}),
      ...(internal.head ? { head: internal.head } : {}),
      ...(childDefs ? { children: childDefs } : {}),
    };
  };

  const contract: AnyRouteContract = Object.freeze({
    [ROUTE_CONTRACT_BRAND]: true as const,
    routeId: internal.id,
    path: internal.path,
    hasSurface: Boolean(internal.renderFn),

    id: (nextId: string) => makeRouteContract({ ...internal, id: nextId }),

    query: (codecs: Readonly<Record<string, UrlParamCodec<any>>>) =>
      makeRouteContract({
        ...internal,
        queryCodecs: { ...(internal.queryCodecs ?? {}), ...codecs },
      }),

    use: (fragment: AnyRouteFragment) =>
      makeRouteContract({
        ...internal,
        fragments: [...internal.fragments, fragment],
      }),

    views: (viewsOrFn: any) =>
      makeRouteContract({
        ...internal,
        ownViews: [
          ...internal.ownViews,
          { owner: `${internal.id}.views`, source: viewsOrFn },
        ],
      }),

    state: (stateMap: Record<string, LocalStateSource>) => {
      const nextState: Record<string, LocalStateSource> = { ...internal.ownState };
      const owners = new Map<string, string>();
      for (const k of Object.keys(internal.ownState)) owners.set(k, `${internal.id}.state`);
      mergeNoAliasConflict("state", nextState, owners, stateMap, `${internal.id}.state`);
      return makeRouteContract({
        ...internal,
        ownState: Object.freeze(nextState),
      });
    },

    actions: (actionsOrFn: any) =>
      makeRouteContract({
        ...internal,
        ownActions: [
          ...internal.ownActions,
          { owner: `${internal.id}.actions`, source: actionsOrFn },
        ],
      }),

    beforeEnter: (guard: any) =>
      makeRouteContract({
        ...internal,
        beforeEnter: guard,
      }),

    head: (head: any) =>
      makeRouteContract({
        ...internal,
        head,
      }),

    transition: (policy: RouteTransitionPolicy) =>
      makeRouteContract({
        ...internal,
        transition: policy,
      }),

    prefetch: (fn: any) =>
      makeRouteContract({
        ...internal,
        prefetchFn: fn,
      }),

    children: (children: readonly AnyRouteContract[]) =>
      makeRouteContract({
        ...internal,
        children: [...internal.children, ...children],
      }),

    surface: (renderFn: any) =>
      makeRouteContract({
        ...internal,
        renderFn,
      }),

    withSurface: (renderFn: any) =>
      makeRouteContract({
        ...internal,
        renderFn,
      }),

    resolveContract,
    resolve: resolveOnServer,
    mount: mountOnClient,
    toSurface,
    toRouteDef,
  });

  return contract;
}

/**
 * Starts a fluent, immutable, browser-safe route requirement contract with
 * compile-time literal `:param` inference from `path`.
 */
export function route<const Path extends string>(
  path: Path,
): RouteContract<
  Path,
  Path,
  ExtractPathParams<Path>,
  Record<never, never>,
  Record<never, never>,
  Record<never, never>,
  Record<never, never>,
  unknown
> {
  return makeRouteContract({
    id: path,
    path,
    fragments: [],
    ownViews: [],
    ownState: Object.freeze({}),
    ownActions: [],
    children: [],
  }) as RouteContract<
    Path,
    Path,
    ExtractPathParams<Path>,
    Record<never, never>,
    Record<never, never>,
    Record<never, never>,
    Record<never, never>,
    unknown
  >;
}

// ---------------------------------------------------------------------------
// Contract Router compilation helper (`defineContractRouter`)
// ---------------------------------------------------------------------------

export interface ContractRouterConfig<
  TRoutes extends readonly AnyRouteContract[],
> extends Omit<RouterConfig<any, any>, "routes"> {
  readonly routes: TRoutes;
}

export interface ContractRouter<TRoutes extends readonly AnyRouteContract[]> {
  readonly routes: TRoutes;
  readonly routerDef: RouterDefinition<any>;
  matchContract(urlOrPath: string): AnyRouteContract | undefined;
  /**
   * Resolves `urlOrPath` against the matching `RouteContract` on `server`,
   * running staged fragments and authoritative `.required()` checks BEFORE SSR headers!
   */
  resolve(
    server: IvmServer,
    urlOrPath: string,
    options?: { readonly session?: unknown; readonly signal?: AbortSignal },
  ): Promise<RouteContractResolveResult<any, any>>;
  /**
   * Mounts ONLY the matched route's requirements on `client` (e.g., Settings
   * acquires zero issue-list subscriptions!).
   */
  mount(
    client: IvmClient,
    urlOrPath: string,
    options?: { readonly tracker?: SubmissionTracker; readonly signal?: AbortSignal },
  ): Promise<MountedRouteContract<any, any, any, any, any, any>>;
  /** Returns a new `ContractRouter` with render surfaces attached (shared routes stay browser-free). */
  withSurfaces(
    surfaces: Readonly<Record<string, RouteSurfaceRenderFn<any, any, any, any, any, any>>>,
  ): ContractRouter<TRoutes>;
}

export function defineContractRouter<const TRoutes extends readonly AnyRouteContract[]>(
  config: ContractRouterConfig<TRoutes>,
): ContractRouter<TRoutes> {
  const { routes, ...rest } = config;
  const routeDefs = routes.map((r) => r.toRouteDef());
  const routerDef = defineRouter({
    ...rest,
    routes: routeDefs,
  });

  const byId = new Map<string, AnyRouteContract>();
  for (const r of routes) byId.set(r.routeId, r);

  const matchContract = (urlOrPath: string): AnyRouteContract | undefined => {
    for (const r of routes) {
      if (matchPath(r.path, urlOrPath).matched) return r;
    }
    return undefined;
  };

  return {
    routes,
    routerDef,
    matchContract,
    async resolve(server, urlOrPath, options) {
      const matched = matchContract(urlOrPath);
      if (!matched) {
        return {
          kind: "notFound",
          status: 404,
          params: {},
          message: `No route matched "${urlOrPath}"`,
          outcomes: {},
        };
      }
      return matched.resolve(server, urlOrPath, options);
    },
    async mount(client, urlOrPath, options) {
      const matched = matchContract(urlOrPath);
      if (!matched) {
        throw new Error(`No route matched "${urlOrPath}"`);
      }
      return matched.mount(client, urlOrPath, options);
    },
    withSurfaces(surfaces) {
      const nextRoutes = routes.map((r) => {
        const fn = surfaces[r.routeId];
        return fn ? r.withSurface(fn) : r;
      }) as unknown as TRoutes;
      return defineContractRouter({
        ...rest,
        routes: nextRoutes,
      });
    },
  };
}
