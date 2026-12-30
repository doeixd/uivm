/**
 * Thin, optional Effect-inspired requirement & surface composition layer
 * (`service`, `mergeRequirements`, `defineSurface` / `withRequirements`).
 *
 * Components and screens declare what views, writable tables, local singletons,
 * and custom services they require. Requirements compose upward in TypeScript
 * and unlock one-call `resolve(client)`, `preload(client)`, and SSR
 * `dehydrate(server)` — while staying 100% opt-in and server-free for browsers.
 */
import type { ActionDef } from "./action.js";
import type { ActionResult, IvmClient, MountedView, SingletonHandle, ClientTx } from "./client.js";
import { bindTableHandle, type BoundDbEntry, type BoundTableHandle } from "./db.js";
import {
  isDerivedView,
  mountDerivedValue,
  mountDerivedView,
  unwrapDerivedValueViews,
  unwrapViewDefs,
  type AnyViewDef,
  type DerivedValueDef,
  type DerivedViewDef,
  type MountedDerivedValue,
  type MountedDerivedView,
} from "./derived.js";
import { dehydrateCut, type ConfirmedSnapshot } from "./hydrate.js";
import type { Params } from "./plan.js";
import { getTableMeta, isLocalSingleton, type LocalSingleton, type Table, type TableMeta, type TableOutput, type ViewDef } from "./query.js";
import { isNativeSource, type CollectionOfSource, type NativeSource } from "./sources.js";
import type { IvmServer } from "./server.js";

export const SERVICE_TAG_BRAND: unique symbol = Symbol("uivm.service") as never;

export interface ServiceTag<T> {
  readonly [SERVICE_TAG_BRAND]: true;
  readonly name: string;
  readonly defaultValue?: T;
  readonly __type?: T;
}

/**
 * Declares a lightweight typed service token (similar to an Effect `Context.Tag`
 * / `ServiceMap.Service`, with zero runtime overhead).
 */
export function service<T>(name = "Service", defaultValue?: T): ServiceTag<T> {
  return {
    [SERVICE_TAG_BRAND]: true,
    name,
    ...(defaultValue !== undefined ? { defaultValue } : {}),
  };
}

export type ServiceType<Tag> = Tag extends ServiceTag<infer T> ? T : never;

export type SingletonState<T> = T extends LocalSingleton<infer State> ? State : never;
export type ViewRowOf<V> = V extends DerivedViewDef<any, infer Out, any, any>
  ? Out
  : V extends ViewDef<any, infer Row>
    ? Row
    : never;

export type DerivedValueOutputOf<V> = V extends DerivedValueDef<infer Out, any, any> ? Out : never;

export type ActionInputOf<A> = A extends ActionDef<infer In, any> ? In : never;
export type ActionOutputOf<A> = A extends ActionDef<any, infer Out> ? Out : never;

export type LocalStateSource = LocalSingleton<any> | Table<any, "local", any> | NativeSource;

export interface RequirementsSpec<
  TViews extends Record<string, AnyViewDef<any>> = Record<string, never>,
  TWrites extends Record<string, Table<any, any, any>> = Record<string, never>,
  TState extends Record<string, LocalStateSource> = Record<string, never>,
  TServices extends Record<string, ServiceTag<any>> = Record<string, never>,
  TValues extends Record<string, DerivedValueDef<any, any, any>> = Record<string, never>,
  TActions extends Record<string, ActionDef<any, any>> = Record<string, never>,
  TCollections extends Record<string, NativeSource> = Record<string, never>,
> {
  readonly views?: TViews;
  readonly values?: TValues;
  readonly writes?: TWrites;
  /** Local reactive state: `localSingleton`, `localTable`, native `Collection`, or `CollectionOptions` (same binding rules as `client.db`). */
  readonly state?: TState;
  readonly services?: TServices;
  readonly actions?: TActions;
  /** Native TanStack DB `Collection` or `CollectionOptions` dependencies resolved via `client.resolveCollection`. */
  readonly collections?: TCollections;
}

type NonEmptyRecord<T> = [T] extends [undefined] ? {} : T;

type ResolvedViews<T> = {
  readonly [K in keyof NonEmptyRecord<T>]: NonEmptyRecord<T>[K] extends DerivedViewDef<
    infer BaseRow,
    infer OutRow,
    any,
    any
  >
    ? MountedDerivedView<OutRow, BaseRow>
    : MountedView<ViewRowOf<NonEmptyRecord<T>[K]>>;
};

type ResolvedValues<T> = {
  readonly [K in keyof NonEmptyRecord<T>]: MountedDerivedValue<DerivedValueOutputOf<NonEmptyRecord<T>[K]>>;
};

type ResolvedWrites<T> = {
  readonly [K in keyof NonEmptyRecord<T>]: BoundTableHandle<TableOutput<NonEmptyRecord<T>[K]>>;
};

type ResolvedState<T> = {
  readonly [K in keyof NonEmptyRecord<T>]: BoundDbEntry<NonEmptyRecord<T>[K]>;
};

type ResolvedServices<T> = {
  readonly [K in keyof NonEmptyRecord<T>]: ServiceType<NonEmptyRecord<T>[K]>;
};

type ResolvedActions<T> = {
  readonly [K in keyof NonEmptyRecord<T>]: (
    input: ActionInputOf<NonEmptyRecord<T>[K]>,
  ) => ActionResult<ActionOutputOf<NonEmptyRecord<T>[K]>>;
};

type ResolvedCollections<T> = {
  readonly [K in keyof NonEmptyRecord<T>]: CollectionOfSource<NonEmptyRecord<T>[K]>;
};

export interface ResolvedRequirements<Spec extends RequirementsSpec<any, any, any, any, any, any, any>> {
  readonly views: ResolvedViews<Spec["views"]>;
  readonly values: ResolvedValues<Spec["values"]>;
  readonly writes: ResolvedWrites<Spec["writes"]>;
  readonly state: ResolvedState<Spec["state"]>;
  readonly collections: ResolvedCollections<Spec["collections"]>;
  readonly services: ResolvedServices<Spec["services"]>;
  readonly actions: ResolvedActions<Spec["actions"]>;
  readonly tx: ClientTx;
}

export type ServiceInputs<Spec extends RequirementsSpec<any, any, any, any, any, any, any>> =
  0 extends 1 & Spec
    ? any
    : keyof NonEmptyRecord<Spec["services"]> extends never
      ? { readonly services?: Record<string, never> }
      : { readonly services: ResolvedServices<Spec["services"]> };

type MergeField<A, B, K extends keyof RequirementsSpec<any, any, any, any, any, any, any>> =
  NonEmptyRecord<A extends Record<K, infer V> ? V : {}> &
  NonEmptyRecord<B extends Record<K, infer V> ? V : {}>;

export type MergedSpec<A, B> = {
  readonly views: MergeField<A, B, "views">;
  readonly values: MergeField<A, B, "values">;
  readonly writes: MergeField<A, B, "writes">;
  readonly state: MergeField<A, B, "state">;
  readonly collections: MergeField<A, B, "collections">;
  readonly services: MergeField<A, B, "services">;
  readonly actions: MergeField<A, B, "actions">;
};

export function mergeRequirements<
  A extends RequirementsSpec<any, any, any, any, any, any, any>,
  B extends RequirementsSpec<any, any, any, any, any, any, any>,
>(a: A, b: B): MergedSpec<A, B>;
export function mergeRequirements<
  A extends RequirementsSpec<any, any, any, any, any, any, any>,
  B extends RequirementsSpec<any, any, any, any, any, any, any>,
  C extends RequirementsSpec<any, any, any, any, any, any, any>,
>(a: A, b: B, c: C): MergedSpec<MergedSpec<A, B>, C>;
export function mergeRequirements<
  A extends RequirementsSpec<any, any, any, any, any, any, any>,
  B extends RequirementsSpec<any, any, any, any, any, any, any>,
  C extends RequirementsSpec<any, any, any, any, any, any, any>,
  D extends RequirementsSpec<any, any, any, any, any, any, any>,
>(a: A, b: B, c: C, d: D): MergedSpec<MergedSpec<MergedSpec<A, B>, C>, D>;
export function mergeRequirements(
  ...specs: readonly RequirementsSpec<any, any, any, any, any, any, any>[]
): RequirementsSpec<any, any, any, any, any, any, any> {
  const views: Record<string, AnyViewDef<any>> = {};
  const values: Record<string, DerivedValueDef<any, any, any>> = {};
  const writes: Record<string, Table<any, any, any>> = {};
  const state: Record<string, LocalStateSource> = {};
  const collections: Record<string, NativeSource> = {};
  const services: Record<string, ServiceTag<any>> = {};
  const actions: Record<string, ActionDef<any, any>> = {};
  for (const spec of specs) {
    if (!spec) continue;
    if (spec.views) Object.assign(views, spec.views);
    if (spec.values) Object.assign(values, spec.values);
    if (spec.writes) Object.assign(writes, spec.writes);
    if (spec.state) Object.assign(state, spec.state);
    if (spec.collections) Object.assign(collections, spec.collections);
    if (spec.services) Object.assign(services, spec.services);
    if (spec.actions) Object.assign(actions, spec.actions);
  }
  return { views, values, writes, state, collections, services, actions };
}

export interface SurfaceDisposeOptions {
  /** Park mounted views into `client.park()` BFCache for this many ms instead of unsubscribing immediately. */
  readonly parkMs?: number;
  /** Maximum warm parked cuts to retain in LRU cache. */
  readonly maxParked?: number;
}

export interface ResolvedSurfaceHandle<Spec extends RequirementsSpec<any, any, any, any, any, any, any>> {
  readonly req: ResolvedRequirements<Spec>;
  dispose(options?: SurfaceDisposeOptions): void;
}

export interface Surface<
  Spec extends RequirementsSpec<any, any, any, any, any, any, any>,
  Props = void,
  Out = unknown,
> {
  readonly __ivmSurface: true;
  readonly surfaceName?: string;
  readonly requires: Spec;
  /** Pure render function — accepts any superset `req` (trivial to test with mocks or compose into parent surfaces). */
  render(req: ResolvedRequirements<Spec>, props: Props): Out;
  /** Mounts all declared views, binds declared writes & local singletons, and validates services. */
  resolve(
    client: IvmClient,
    options?: ServiceInputs<Spec>,
  ): ResolvedSurfaceHandle<Spec>;
  /** Preloads every view declared in `requires.views` & `requires.values` (e.g. on link hover / router intent). */
  preload(
    client: IvmClient,
    options?: {
      readonly params?: Partial<Record<keyof NonEmptyRecord<Spec["views"]>, Params>>;
      readonly ttlMs?: number;
    },
  ): () => void;
  /** SSR-dehydrates every view declared in `requires.views` & `requires.values` into one merged `ConfirmedSnapshot`. */
  dehydrate(
    server: IvmServer,
    params?: Partial<Record<keyof NonEmptyRecord<Spec["views"]>, Params>>,
    options?: { readonly session?: unknown },
  ): ConfirmedSnapshot;
}

export type SurfaceDef<
  Spec extends RequirementsSpec<any, any, any, any, any, any, any> = RequirementsSpec<
    any,
    any,
    any,
    any,
    any,
    any,
    any
  >,
  Out = unknown,
  Props = void,
> = Surface<Spec, Props, Out>;

export type SurfaceRequest<Spec extends RequirementsSpec<any, any, any, any, any, any, any>> =
  ResolvedRequirements<Spec>;

export type ResolvedSurface<Spec extends RequirementsSpec<any, any, any, any, any, any, any>> =
  ResolvedSurfaceHandle<Spec>;

export type ResolveSurfaceOptions<
  Spec extends RequirementsSpec<any, any, any, any, any, any, any>,
> = ServiceInputs<Spec> & {
  /** Optional route/layer-scoped params pinning parameterized views to this surface instance. */
  readonly params?: Readonly<Record<string, unknown>>;
};

export interface SurfaceClassInstance<
  Spec extends RequirementsSpec<any, any, any, any, any, any, any>,
  Props = any,
  Out = unknown,
> {
  /** Convenience type carrier for `render(req: typeof this.Request)` — never accessed at runtime. */
  readonly Request: ResolvedRequirements<Spec>;
  render(req: ResolvedRequirements<Spec>, props: Props): Out;
}

export type SurfaceClassBase<
  Spec extends RequirementsSpec<any, any, any, any, any, any, any>,
  Props = any,
  Out = unknown,
> = (abstract new () => SurfaceClassInstance<Spec, Props, Out>) &
  Surface<Spec, Props, Out> & {
    readonly __ivmSurface: true;
    readonly surfaceName: string;
    readonly requires: Spec;
    render(req: ResolvedRequirements<Spec>, props?: Props): Out;
  };

/**
 * Returns `true` for both plain `Surface` objects (`defineSurface`, `Surface.make(reqs, render)`)
 * and class-tag `Surface` constructors (`Surface.Class(name, reqs)`, `Surface.make(name, reqs)`).
 */
export function isSurfaceDef(value: unknown): value is Surface<any, any, any> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    (value as { __ivmSurface?: unknown }).__ivmSurface === true
  );
}

function createSurface<
  const Spec extends RequirementsSpec<any, any, any, any, any, any, any>,
  Props = void,
  Out = unknown,
>(
  requires: Spec,
  render: (req: ResolvedRequirements<Spec>, props: Props) => Out,
  surfaceName?: string,
): Surface<Spec, Props, Out> {
  return {
    __ivmSurface: true,
    ...(surfaceName !== undefined ? { surfaceName } : {}),
    requires,
    render,
    resolve(client, options) {
      // Validate required services FIRST so a missing service never leaks mounted views/cuts.
      const services: Record<string, unknown> = {};
      const provided = (options as { services?: Record<string, unknown> } | undefined)?.services ?? {};
      for (const [alias, tag] of Object.entries(requires.services ?? {}) as Array<
        [string, ServiceTag<any>]
      >) {
        if (alias in provided && provided[alias] !== undefined) {
          services[alias] = provided[alias];
        } else if (tag.defaultValue !== undefined) {
          services[alias] = tag.defaultValue;
        } else {
          throw new Error(
            `Missing required service "${alias}" (${tag.name}) when resolving surface`,
          );
        }
      }

      const mountedViews: Record<string, MountedView<any>> = {};
      const mountedValues: Record<string, MountedDerivedValue<any>> = {};
      const mountedList: MountedView<any>[] = [];
      const derivedList: MountedDerivedView<any, any>[] = [];
      const derivedValuesList: MountedDerivedValue<any>[] = [];

      // Deduplicate identical ViewDef references if two keys share the same view name (or derived views share parents).
      // Wrap `rows` with a no-op `dispose` so `h.list(req.views.x)` unsubscribes on DOM unmount
      // without prematurely killing the `Surface`-owned MountedView (enabling BFCache parking!).
      const pinnedParams = (options as { params?: Readonly<Record<string, unknown>> } | undefined)?.params;
      const byViewName = new Map<string, MountedView<any>>();
      const acquireBase = (v: ViewDef<any, any>): MountedView<any> => {
        let mounted = byViewName.get(v.name);
        if (!mounted) {
          let scoped: Record<string, unknown> | undefined;
          if (pinnedParams && v.plan.params.length > 0) {
            for (const spec of v.plan.params) {
              if (spec.key in pinnedParams && pinnedParams[spec.key] !== undefined && pinnedParams[spec.key] !== "") {
                (scoped ??= {})[spec.key] = pinnedParams[spec.key];
              } else if (
                spec.column in pinnedParams &&
                pinnedParams[spec.column] !== undefined &&
                pinnedParams[spec.column] !== ""
              ) {
                (scoped ??= {})[spec.column] = pinnedParams[spec.column];
              }
            }
          }
          mounted = scoped ? client.mount(v, { params: scoped }) : client.mount(v);
          byViewName.set(v.name, mounted);
          mountedList.push(mounted);
        }
        return mounted;
      };
      const noop = () => {};
      const def = (value: unknown): PropertyDescriptor => ({ value, enumerable: true, configurable: true, writable: true });
      const bindNoop = <T extends object>(o: T, keys: string, extra?: PropertyDescriptorMap): T => {
        const d: PropertyDescriptorMap = { dispose: def(noop), ...extra };
        for (const k of keys.split(",")) if (typeof (o as any)[k] === "function") d[k] = def((o as any)[k].bind(o));
        return Object.create(o, d);
      };
      const wrapNoopDispose = <M extends MountedView<any>>(m: M): M =>
        bindNoop(m, "loadMore,prefetchMore,updateParams,windowLimit,coverage,values,value,first,params,stats", {
          rows: def(bindNoop(m.rows, "keys,get,entries,values,value,subscribe,orderVersion")),
        });
      try {
        const entries = Object.entries(requires.views ?? {}) as Array<[string, AnyViewDef<any>]>;
        // Mount underlying base ViewDefs first so derived views & values reuse shared server cuts cleanly.
        for (const [alias, viewDef] of entries) {
          if (!isDerivedView(viewDef)) {
            mountedViews[alias] = wrapNoopDispose(acquireBase(viewDef));
          }
        }
        for (const [alias, viewDef] of entries) {
          if (isDerivedView(viewDef)) {
            for (const base of unwrapViewDefs(viewDef)) acquireBase(base);
            const derived = mountDerivedView(client, viewDef, {
              reuse: byViewName,
              owned: false,
            });
            derivedList.push(derived);
            mountedViews[alias] = wrapNoopDispose(derived);
          }
        }
        for (const [alias, valDef] of Object.entries(requires.values ?? {}) as Array<
          [string, DerivedValueDef<any, any, any>]
        >) {
          for (const base of unwrapDerivedValueViews(valDef)) acquireBase(base);
          const derivedVal = mountDerivedValue(client, valDef, {
            reuse: byViewName,
            owned: false,
          });
          derivedValuesList.push(derivedVal);
          mountedValues[alias] = derivedVal;
        }
      } catch (error) {
        for (const dv of derivedValuesList) dv.dispose();
        for (const d of derivedList) d.dispose();
        for (const mounted of mountedList) mounted.dispose();
        throw error;
      }

      const writes: Record<string, BoundTableHandle<any>> = {};
      for (const [alias, tbl] of Object.entries(requires.writes ?? {}) as Array<
        [string, Table<any, any, any>]
      >) {
        writes[alias] = bindTableHandle(client, tbl);
      }

      const state: Record<string, unknown> = {};
      for (const [alias, localDef] of Object.entries(requires.state ?? {}) as Array<
        [string, LocalStateSource]
      >) {
        if (isNativeSource(localDef)) {
          state[alias] = client.resolveCollection(localDef, alias);
        } else if (isLocalSingleton(localDef)) {
          state[alias] = client.singleton(localDef);
        } else {
          state[alias] = bindTableHandle(client, localDef);
        }
      }

      const collections: Record<string, unknown> = {};
      for (const [alias, source] of Object.entries(requires.collections ?? {}) as Array<
        [string, NativeSource]
      >) {
        collections[alias] = client.resolveCollection(source, alias);
      }

      const actions: Record<string, (input: any) => ActionResult<any>> = {};
      for (const [alias, actionDef] of Object.entries(requires.actions ?? {}) as Array<
        [string, ActionDef<any, any>]
      >) {
        actions[alias] = (input: any) => client.action(actionDef, input);
      }

      const req = {
        views: mountedViews,
        values: mountedValues,
        writes,
        state,
        collections,
        services,
        actions,
        tx: client.tx,
      } as ResolvedRequirements<Spec>;

      let disposed = false;
      return {
        req,
        dispose(disposeOpts) {
          if (disposed) return;
          disposed = true;
          for (const dv of derivedValuesList) dv.dispose();
          for (const d of derivedList) d.dispose();
          const parkMs = disposeOpts?.parkMs ?? 0;
          for (const mounted of mountedList) {
            if (parkMs > 0 && typeof client.park === "function") {
              client.park(mounted, {
                ttlMs: parkMs,
                ...(disposeOpts?.maxParked !== undefined ? { maxParked: disposeOpts.maxParked } : {}),
              });
            } else {
              mounted.dispose();
            }
          }
        },
      };
    },

    preload(client, options) {
      const cancels: Array<() => void> = [];
      const seen = new Set<string>();
      const add = (base: ViewDef<any, any>, p?: Params) => {
        if (seen.has(base.name)) return;
        seen.add(base.name);
        cancels.push(
          client.preload(base, p, options?.ttlMs !== undefined ? { ttlMs: options.ttlMs } : undefined),
        );
      };
      for (const [alias, viewDef] of Object.entries(requires.views ?? {}) as Array<[string, AnyViewDef<any>]>) {
        const vp = (options?.params as Record<string, Params> | undefined)?.[alias];
        for (const base of unwrapViewDefs(viewDef)) {
          add(base, base === (isDerivedView(viewDef) ? viewDef.from : viewDef) ? vp : undefined);
        }
      }
      for (const valDef of Object.values(requires.values ?? {}) as DerivedValueDef<any, any, any>[]) {
        for (const base of unwrapDerivedValueViews(valDef)) add(base);
      }
      return () => {
        for (const cancel of cancels) cancel();
      };
    },

    dehydrate(server, params, options) {
      const mergedTables: Record<string, Map<string, Record<string, unknown>>> = {};
      const tableMetas = new Map<string, TableMeta>();
      let watermark = server.stats().lsn;
      const seen = new Set<string>();
      const dehydrateBase = (base: ViewDef<any, any>, viewParams?: Params) => {
        if (seen.has(base.name)) return;
        seen.add(base.name);
        for (const tbl of Object.values(base.tables ?? {}) as Array<Table<any, any, any>>) {
          try {
            const meta = getTableMeta(tbl);
            tableMetas.set(meta.name, meta);
          } catch {
            /* ignore */
          }
        }
        const snap = dehydrateCut(server, base, viewParams, options);
        const snapWm = BigInt(snap.watermark);
        if (snapWm > watermark) watermark = snapWm;
        for (const [tableName, rows] of Object.entries(snap.tables)) {
          let map = mergedTables[tableName];
          if (!map) mergedTables[tableName] = map = new Map();
          const meta = tableMetas.get(tableName);
          for (const row of rows) {
            let key: string;
            try {
              key = meta ? String(meta.getKey(row)) : String(row.__ivmAggKey ?? row.id ?? JSON.stringify(row));
            } catch {
              key = String(row.__ivmAggKey ?? row.id ?? JSON.stringify(row));
            }
            map.set(key, row);
          }
        }
      };
      for (const [alias, viewDef] of Object.entries(requires.views ?? {}) as Array<
        [string, AnyViewDef<any>]
      >) {
        const viewParams = (params as Record<string, Params> | undefined)?.[alias];
        for (const base of unwrapViewDefs(viewDef)) {
          dehydrateBase(
            base,
            base === (isDerivedView(viewDef) ? viewDef.from : viewDef) ? viewParams : undefined,
          );
        }
      }
      for (const valDef of Object.values(requires.values ?? {}) as DerivedValueDef<any, any, any>[]) {
        for (const base of unwrapDerivedValueViews(valDef)) {
          dehydrateBase(base);
        }
      }
      const tables: Record<string, ReadonlyArray<Record<string, unknown>>> = {};
      for (const [tableName, map] of Object.entries(mergedTables)) {
        tables[tableName] = [...map.values()];
      }
      return { watermark: watermark.toString(), tables };
    },
  };
}

/**
 * Defines a typed UI surface / component with explicit upward-composable
 * requirements (`views`, `values`, `writes`, `state`, `services`, `actions`).
 */
export function defineSurface<
  const Spec extends RequirementsSpec<any, any, any, any, any, any, any>,
  Props = void,
  Out = unknown,
>(
  requires: Spec,
  render: (req: ResolvedRequirements<Spec>, props: Props) => Out,
): Surface<Spec, Props, Out> {
  return createSurface(requires, render);
}

/** Ergonomic alias for `defineSurface`. */
export const withRequirements = defineSurface;

function surfaceClass<
  const Spec extends RequirementsSpec<any, any, any, any, any, any, any>,
  Props = any,
  Out = unknown,
>(
  name: string,
  requires: Spec,
): SurfaceClassBase<Spec, Props, Out> {
  const baseSurface = createSurface<Spec, Props, Out>(
    requires,
    () => {
      throw new TypeError(
        `Surface class "${name}" must be subclassed with an instance render(req) method`,
      );
    },
    name,
  );

  abstract class SurfaceBase {
    static readonly __ivmSurface = true as const;
    static readonly surfaceName: string = name;
    static readonly requires: Spec = requires;
    declare readonly Request: ResolvedRequirements<Spec>;

    static resolve(
      client: IvmClient,
      options?: ServiceInputs<Spec>,
    ): ResolvedSurfaceHandle<Spec> {
      return baseSurface.resolve(client, options);
    }

    static preload(
      client: IvmClient,
      options?: {
        readonly params?: Partial<Record<keyof NonEmptyRecord<Spec["views"]>, Params>>;
        readonly ttlMs?: number;
      },
    ): () => void {
      return baseSurface.preload(client, options);
    }

    static dehydrate(
      server: IvmServer,
      params?: Partial<Record<keyof NonEmptyRecord<Spec["views"]>, Params>>,
      options?: { readonly session?: unknown },
    ): ConfirmedSnapshot {
      return baseSurface.dehydrate(server, params, options);
    }

    static render(
      this: unknown,
      req: ResolvedRequirements<Spec>,
      props?: Props,
    ): Out {
      if (typeof this !== "function") {
        throw new TypeError(
          `Surface "${name}".render() must be called on the Surface class constructor`,
        );
      }
      const instance = new (this as new () => SurfaceClassInstance<Spec, Props, Out>)();
      if (typeof instance.render !== "function") {
        throw new TypeError(
          `Surface class "${name}" must implement an instance render(req) method`,
        );
      }
      return instance.render(req, props as Props);
    }

    abstract render(req: ResolvedRequirements<Spec>, props: Props): Out;
  }

  return SurfaceBase as unknown as SurfaceClassBase<Spec, Props, Out>;
}

function surfaceMake<
  const Spec extends RequirementsSpec<any, any, any, any, any, any, any>,
  Props = void,
  Out = unknown,
>(
  requires: Spec,
  render: (req: ResolvedRequirements<Spec>, props: Props) => Out,
): Surface<Spec, Props, Out>;
function surfaceMake<
  const Spec extends RequirementsSpec<any, any, any, any, any, any, any>,
  Props = void,
  Out = unknown,
>(
  name: string,
  requires: Spec,
  render: (req: ResolvedRequirements<Spec>, props: Props) => Out,
): Surface<Spec, Props, Out> & { readonly surfaceName: string };
function surfaceMake<
  const Spec extends RequirementsSpec<any, any, any, any, any, any, any>,
  Props = any,
  Out = unknown,
>(
  name: string,
  requires: Spec,
): SurfaceClassBase<Spec, Props, Out>;
function surfaceMake(
  nameOrRequires: string | RequirementsSpec<any, any, any, any, any, any, any>,
  requiresOrRender:
    | RequirementsSpec<any, any, any, any, any, any, any>
    | ((req: any, props: any) => any),
  maybeRender?: (req: any, props: any) => any,
): any {
  if (typeof nameOrRequires === "string") {
    const name = nameOrRequires;
    const requires = requiresOrRender as RequirementsSpec<any, any, any, any, any, any, any>;
    if (typeof maybeRender === "function") {
      return createSurface(requires, maybeRender, name);
    }
    return surfaceClass(name, requires);
  }
  return createSurface(
    nameOrRequires,
    requiresOrRender as (req: any, props: any) => any,
  );
}

/**
 * Effect-style companion namespace for `Surface`:
 * - `Surface.make(requires, render)`: functional surface (alias for `defineSurface`)
 * - `Surface.make(name, requires, render)`: named functional surface (`surfaceName: name`)
 * - `Surface.make(name, requires)` / `Surface.Class(name, requires)`: Effect-style class-tag surface base
 * - `Surface.is(value)`: type guard for both plain and class-tag surfaces
 */
export const Surface = {
  make: surfaceMake,
  Class: surfaceClass,
  is: isSurfaceDef,
} as const;
