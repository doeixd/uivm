/**
 * Thin, optional Effect-inspired requirement & surface composition layer
 * (`service`, `mergeRequirements`, `defineSurface` / `withRequirements`).
 *
 * Components and screens declare what views, writable tables, local singletons,
 * and custom services they require. Requirements compose upward in TypeScript
 * and unlock one-call `resolve(client)`, `preload(client)`, and SSR
 * `dehydrate(server)` — while staying 100% opt-in and server-free for browsers.
 */
import type { IvmClient, MountedView, SingletonHandle, ClientTx } from "./client.js";
import type { BoundTableHandle } from "./db.js";
import { dehydrateCut, type ConfirmedSnapshot } from "./hydrate.js";
import type { Params } from "./plan.js";
import { getTableMeta, type LocalSingleton, type Table, type TableMeta, type TableOutput, type ViewDef } from "./query.js";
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
export type ViewRowOf<V> = V extends ViewDef<any, infer Row> ? Row : never;

export interface RequirementsSpec<
  TViews extends Record<string, ViewDef<any, any>> = Record<string, never>,
  TWrites extends Record<string, Table<any, any, any>> = Record<string, never>,
  TState extends Record<string, LocalSingleton<any>> = Record<string, never>,
  TServices extends Record<string, ServiceTag<any>> = Record<string, never>,
> {
  readonly views?: TViews;
  readonly writes?: TWrites;
  readonly state?: TState;
  readonly services?: TServices;
}

type NonEmptyRecord<T> = [T] extends [undefined] ? {} : T;

type ResolvedViews<T> = {
  readonly [K in keyof NonEmptyRecord<T>]: MountedView<ViewRowOf<NonEmptyRecord<T>[K]>>;
};

type ResolvedWrites<T> = {
  readonly [K in keyof NonEmptyRecord<T>]: BoundTableHandle<TableOutput<NonEmptyRecord<T>[K]>>;
};

type ResolvedState<T> = {
  readonly [K in keyof NonEmptyRecord<T>]: SingletonHandle<SingletonState<NonEmptyRecord<T>[K]>>;
};

type ResolvedServices<T> = {
  readonly [K in keyof NonEmptyRecord<T>]: ServiceType<NonEmptyRecord<T>[K]>;
};

export interface ResolvedRequirements<Spec extends RequirementsSpec<any, any, any, any>> {
  readonly views: ResolvedViews<Spec["views"]>;
  readonly writes: ResolvedWrites<Spec["writes"]>;
  readonly state: ResolvedState<Spec["state"]>;
  readonly services: ResolvedServices<Spec["services"]>;
  readonly tx: ClientTx;
}

export type ServiceInputs<Spec extends RequirementsSpec<any, any, any, any>> =
  keyof NonEmptyRecord<Spec["services"]> extends never
    ? { readonly services?: Record<string, never> }
    : { readonly services: ResolvedServices<Spec["services"]> };

type MergeField<A, B, K extends keyof RequirementsSpec<any, any, any, any>> =
  NonEmptyRecord<A extends Record<K, infer V> ? V : {}> &
  NonEmptyRecord<B extends Record<K, infer V> ? V : {}>;

export type MergedSpec<A, B> = {
  readonly views: MergeField<A, B, "views">;
  readonly writes: MergeField<A, B, "writes">;
  readonly state: MergeField<A, B, "state">;
  readonly services: MergeField<A, B, "services">;
};

export function mergeRequirements<
  A extends RequirementsSpec<any, any, any, any>,
  B extends RequirementsSpec<any, any, any, any>,
>(a: A, b: B): MergedSpec<A, B>;
export function mergeRequirements<
  A extends RequirementsSpec<any, any, any, any>,
  B extends RequirementsSpec<any, any, any, any>,
  C extends RequirementsSpec<any, any, any, any>,
>(a: A, b: B, c: C): MergedSpec<MergedSpec<A, B>, C>;
export function mergeRequirements<
  A extends RequirementsSpec<any, any, any, any>,
  B extends RequirementsSpec<any, any, any, any>,
  C extends RequirementsSpec<any, any, any, any>,
  D extends RequirementsSpec<any, any, any, any>,
>(a: A, b: B, c: C, d: D): MergedSpec<MergedSpec<MergedSpec<A, B>, C>, D>;
export function mergeRequirements(
  ...specs: readonly RequirementsSpec<any, any, any, any>[]
): RequirementsSpec<any, any, any, any> {
  const views: Record<string, ViewDef<any, any>> = {};
  const writes: Record<string, Table<any, any, any>> = {};
  const state: Record<string, LocalSingleton<any>> = {};
  const services: Record<string, ServiceTag<any>> = {};
  for (const spec of specs) {
    if (!spec) continue;
    if (spec.views) Object.assign(views, spec.views);
    if (spec.writes) Object.assign(writes, spec.writes);
    if (spec.state) Object.assign(state, spec.state);
    if (spec.services) Object.assign(services, spec.services);
  }
  return { views, writes, state, services };
}

export interface SurfaceDisposeOptions {
  /** Park mounted views into `client.park()` BFCache for this many ms instead of unsubscribing immediately. */
  readonly parkMs?: number;
  /** Maximum warm parked cuts to retain in LRU cache. */
  readonly maxParked?: number;
}

export interface ResolvedSurfaceHandle<Spec extends RequirementsSpec<any, any, any, any>> {
  readonly req: ResolvedRequirements<Spec>;
  dispose(options?: SurfaceDisposeOptions): void;
}

export interface Surface<
  Spec extends RequirementsSpec<any, any, any, any>,
  Props = void,
  Out = unknown,
> {
  readonly requires: Spec;
  /** Pure render function — accepts any superset `req` (trivial to test with mocks or compose into parent surfaces). */
  render(req: ResolvedRequirements<Spec>, props: Props): Out;
  /** Mounts all declared views, binds declared writes & local singletons, and validates services. */
  resolve(
    client: IvmClient,
    options?: ServiceInputs<Spec>,
  ): ResolvedSurfaceHandle<Spec>;
  /** Preloads every view declared in `requires.views` (e.g. on link hover / router intent). */
  preload(
    client: IvmClient,
    options?: {
      readonly params?: Partial<Record<keyof NonEmptyRecord<Spec["views"]>, Params>>;
      readonly ttlMs?: number;
    },
  ): () => void;
  /** SSR-dehydrates every view declared in `requires.views` into one merged `ConfirmedSnapshot`. */
  dehydrate(
    server: IvmServer,
    params?: Partial<Record<keyof NonEmptyRecord<Spec["views"]>, Params>>,
    options?: { readonly session?: unknown },
  ): ConfirmedSnapshot;
}

/**
 * Defines a typed UI surface / component with explicit upward-composable
 * requirements (`views`, `writes`, `state`, `services`).
 */
export function defineSurface<
  const Spec extends RequirementsSpec<any, any, any, any>,
  Props = void,
  Out = unknown,
>(
  requires: Spec,
  render: (req: ResolvedRequirements<Spec>, props: Props) => Out,
): Surface<Spec, Props, Out> {
  return {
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
      const mountedList: MountedView<any>[] = [];

      // Deduplicate identical ViewDef references if two keys share the same view name.
      // Wrap `rows` with a no-op `dispose` so `h.list(req.views.x)` unsubscribes on DOM unmount
      // without prematurely killing the `Surface`-owned MountedView (enabling BFCache parking!).
      const byViewName = new Map<string, MountedView<any>>();
      try {
        for (const [alias, viewDef] of Object.entries(requires.views ?? {}) as Array<
          [string, ViewDef<any, any>]
        >) {
          let mounted = byViewName.get(viewDef.name);
          if (!mounted) {
            mounted = client.mount(viewDef);
            byViewName.set(viewDef.name, mounted);
            mountedList.push(mounted);
          }
          const ownedMounted = mounted;
          const surfaceOwnedRows = {
            keys: () => ownedMounted.rows.keys(),
            get: (k: string) => ownedMounted.rows.get(k),
            entries: () => ownedMounted.rows.entries(),
            subscribe: (l: any) => ownedMounted.rows.subscribe(l),
            dispose() {},
          };
          mountedViews[alias] = {
            ...ownedMounted,
            get watermark() {
              return ownedMounted.watermark;
            },
            rows: surfaceOwnedRows,
            params: () => ownedMounted.params(),
            updateParams: (p) => ownedMounted.updateParams(p),
            loadMore: (delta) => ownedMounted.loadMore(delta),
            windowLimit: () => ownedMounted.windowLimit(),
            stats: () => ownedMounted.stats(),
            dispose: () => ownedMounted.dispose(),
          };
        }
      } catch (error) {
        for (const mounted of mountedList) mounted.dispose();
        throw error;
      }

      const writes: Record<string, BoundTableHandle<any>> = {};
      for (const [alias, tbl] of Object.entries(requires.writes ?? {}) as Array<
        [string, Table<any, any, any>]
      >) {
        writes[alias] = {
          insert: (row: any) => client.tx.insert(tbl, row),
          update: (key: string, fn: any) => client.tx.update(tbl, key, fn),
          patch: (key: string, partial: any) => client.tx.patch(tbl, key, partial),
          upsert: (row: any) => client.tx.upsert(tbl, row),
          delete: (key: string) => client.tx.delete(tbl, key),
        };
      }

      const state: Record<string, SingletonHandle<any>> = {};
      for (const [alias, singletonDef] of Object.entries(requires.state ?? {}) as Array<
        [string, LocalSingleton<any>]
      >) {
        state[alias] = client.singleton(singletonDef);
      }

      const req = {
        views: mountedViews,
        writes,
        state,
        services,
        tx: client.tx,
      } as ResolvedRequirements<Spec>;

      let disposed = false;
      return {
        req,
        dispose(disposeOpts) {
          if (disposed) return;
          disposed = true;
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
      for (const [alias, viewDef] of Object.entries(requires.views ?? {}) as Array<
        [string, ViewDef<any, any>]
      >) {
        if (seen.has(viewDef.name)) continue;
        seen.add(viewDef.name);
        const viewParams = (options?.params as Record<string, Params> | undefined)?.[alias];
        cancels.push(
          client.preload(
            viewDef,
            viewParams,
            options?.ttlMs !== undefined ? { ttlMs: options.ttlMs } : undefined,
          ),
        );
      }
      return () => {
        for (const cancel of cancels) cancel();
      };
    },

    dehydrate(server, params, options) {
      const mergedTables: Record<string, Map<string, Record<string, unknown>>> = {};
      const tableMetas = new Map<string, TableMeta>();
      let watermark = server.stats().lsn;
      for (const [alias, viewDef] of Object.entries(requires.views ?? {}) as Array<
        [string, ViewDef<any, any>]
      >) {
        for (const tbl of Object.values(viewDef.tables ?? {}) as Array<Table<any, any, any>>) {
          try {
            const meta = getTableMeta(tbl);
            tableMetas.set(meta.name, meta);
          } catch {
            /* ignore */
          }
        }
        const viewParams = (params as Record<string, Params> | undefined)?.[alias];
        const snap = dehydrateCut(server, viewDef, viewParams, options);
        const snapWm = BigInt(snap.watermark);
        if (snapWm > watermark) watermark = snapWm;
        for (const [tableName, rows] of Object.entries(snap.tables)) {
          let map = mergedTables[tableName];
          if (!map) mergedTables[tableName] = map = new Map();
          const meta = tableMetas.get(tableName);
          for (const row of rows) {
            let key: string;
            try {
              key = meta ? String(meta.getKey(row)) : String(row.id ?? JSON.stringify(row));
            } catch {
              key = String(row.id ?? JSON.stringify(row));
            }
            map.set(key, row);
          }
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

/** Ergonomic alias for `defineSurface`. */
export const withRequirements = defineSurface;
