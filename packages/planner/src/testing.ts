import {
  getSingletonMeta,
  getTableMeta,
  isLocalSingleton,
  type NormalizeViewRow,
  type Table,
  type ViewDef,
} from "./query.js";
import { unwrapDerivedValueViews, unwrapViewDefs, type AnyViewDef, type DerivedValueDef } from "./derived.js";
import { createInMemoryTransport } from "./transport.js";
import { createServer, type IvmServer, type ServerConfig } from "./server.js";
import { createClient, type ClientConfig, type IvmClient } from "./client.js";
import {
  createOfflineTransport,
  type OfflineTransport,
  type OfflineTransportOptions,
} from "./sync.js";
import type { AnyTableSource } from "./sources.js";
import type {
  RequirementsSpec,
  ResolvedRequirements,
  ServiceInputs,
  Surface,
} from "./surface.js";

export type TableListInput =
  | readonly AnyTableSource[]
  | {
      readonly tableList: readonly AnyTableSource[];
      readonly localTables?: readonly AnyTableSource[];
    };

export interface MemoryHarnessOptions {
  readonly views: readonly ViewDef<any, any>[];
  /** Pass either a `Table[]` array or a `DbSchema` (`createDb(...)`). */
  readonly tables: TableListInput;
  readonly initialData?: Record<string, readonly any[]>;
  readonly localData?: Record<string, readonly any[]>;
  readonly localTables?: readonly AnyTableSource[];
  readonly server?: Omit<ServerConfig, "transport" | "views" | "tables" | "initialData">;
  readonly client?: Omit<ClientConfig, "transport" | "views" | "localData" | "localTables">;
}

export interface MemoryHarness {
  readonly transport: ReturnType<typeof createInMemoryTransport>;
  readonly server: IvmServer;
  readonly client: IvmClient;
  flush(): Promise<void>;
  dispose(): Promise<void>;
}

function resolveLocalBootstrap(
  tables: TableListInput,
  explicitLocalTables?: readonly AnyTableSource[],
  explicitLocalData?: Record<string, readonly any[]>,
): {
  readonly localTables?: readonly AnyTableSource[];
  readonly localData?: Record<string, readonly any[]>;
} {
  const isDbLike = !Array.isArray(tables) && "tableList" in tables;
  const tableList = isDbLike ? tables.tableList : (tables as readonly AnyTableSource[]);
  const inferredLocalTables =
    explicitLocalTables ??
    (isDbLike && tables.localTables ? tables.localTables : undefined);

  const defaultSingletonData: Record<string, readonly Record<string, unknown>[]> = {};
  let hasSingletons = false;
  for (const tbl of inferredLocalTables ?? tableList) {
    if (isLocalSingleton(tbl)) {
      const meta = getTableMeta(tbl);
      const s = getSingletonMeta(tbl);
      defaultSingletonData[meta.name] = [{ ...s.initial, [meta.keyColumn]: s.key }];
      hasSingletons = true;
    }
  }

  const localData =
    hasSingletons || explicitLocalData
      ? { ...defaultSingletonData, ...(explicitLocalData ?? {}) }
      : undefined;

  return {
    ...(inferredLocalTables ? { localTables: inferredLocalTables } : {}),
    ...(localData ? { localData } : {}),
  };
}

export function createMemoryHarness(options: MemoryHarnessOptions): MemoryHarness {
  const transport = createInMemoryTransport();
  const local = resolveLocalBootstrap(options.tables, options.localTables, options.localData);
  const server = createServer({
    ...(options.server ?? {}),
    transport: transport.server,
    views: options.views,
    tables: options.tables,
    ...(options.initialData ? { initialData: options.initialData } : {}),
  });
  const client = createClient({
    ...(options.client ?? {}),
    transport: transport.client,
    views: options.views,
    ...(local.localData ? { localData: local.localData } : {}),
    ...(local.localTables ? { localTables: local.localTables } : {}),
  });

  let disposed = false;
  return {
    transport,
    server,
    client,
    flush: () => transport.idle(),
    dispose: () => {
      if (disposed) return transport.idle();
      disposed = true;
      try {
        client.dispose();
      } finally {
        try {
          server.close();
        } catch {
          /* ignore */
        }
      }
      return transport.idle();
    },
  };
}

// ---------------------------------------------------------------------------
// App-level testing helpers (DOM-agnostic; optional `mountFn` hook)
// ---------------------------------------------------------------------------

export interface TestDisposeOptions {
  /**
   * When `true`, asserts that all client and server cuts have been cleanly
   * unsubscribed (`activeCuts === 0`) after disposal.
   */
  readonly assertClean?: boolean;
}

export interface TestAppOptions extends MemoryHarnessOptions {
  /** Options passed to `createOfflineTransport` (defaults to `{ autoDetectOnline: false }`). */
  readonly offline?: OfflineTransportOptions;
}

export interface TestApp {
  readonly harness: MemoryHarness;
  readonly transport: ReturnType<typeof createInMemoryTransport>;
  readonly offline: OfflineTransport;
  readonly server: IvmServer;
  readonly client: IvmClient;
  /** Toggle simulated network connectivity on the offline transport. */
  setOnline(online: boolean): void;
  /** Drain all in-memory transport microtasks and optimistic transaction timers. */
  flush(): Promise<void>;
  /** Dispose client, offline transport, and server (optionally asserting 0 leaked cuts). */
  dispose(options?: TestDisposeOptions): Promise<void>;
}

/**
 * Boots an in-memory server + `createOfflineTransport` + client for deterministic
 * app-level tests, including offline toggling and clean-teardown assertions.
 */
export function createTestApp(options: TestAppOptions): TestApp {
  const transport = createInMemoryTransport();
  const offline = createOfflineTransport(transport.client, {
    autoDetectOnline: false,
    ...(options.offline ?? {}),
  });
  const local = resolveLocalBootstrap(options.tables, options.localTables, options.localData);
  const server = createServer({
    ...(options.server ?? {}),
    transport: transport.server,
    views: options.views,
    tables: options.tables,
    ...(options.initialData ? { initialData: options.initialData } : {}),
  });
  const client = createClient({
    ...(options.client ?? {}),
    transport: offline,
    views: options.views,
    ...(local.localData ? { localData: local.localData } : {}),
    ...(local.localTables ? { localTables: local.localTables } : {}),
  });

  const flush = () => transport.idle();
  let disposed = false;

  const dispose = async (disposeOpts?: TestDisposeOptions): Promise<void> => {
    if (disposed) {
      await flush();
      return;
    }
    disposed = true;
    const wasOnline = offline.status === "open";
    let cleanError: Error | undefined;
    try {
      client.dispose();
      await flush();
      if (disposeOpts?.assertClean) {
        const remainingClientCuts = client.inspect().activeCuts.length;
        if (remainingClientCuts !== 0) {
          cleanError = new Error(
            `Expected 0 active client cuts after dispose, found ${remainingClientCuts}`,
          );
        } else if (wasOnline) {
          const remainingServerCuts = server.stats().activeCuts;
          if (remainingServerCuts !== 0) {
            cleanError = new Error(
              `Expected 0 active server cuts after dispose, found ${remainingServerCuts}`,
            );
          }
        }
      }
    } finally {
      try {
        offline.close();
      } catch {
        /* ignore */
      }
      try {
        server.close();
      } catch {
        /* ignore */
      }
    }
    await flush();
    if (cleanError) throw cleanError;
  };

  const harness: MemoryHarness = {
    transport,
    server,
    client,
    flush,
    dispose: () => dispose(),
  };

  return {
    harness,
    transport,
    offline,
    server,
    client,
    setOnline: (online) => offline.setOnline(online),
    flush,
    dispose,
  };
}

export type ResolveTestSurfaceOptions<
  Spec extends RequirementsSpec<any, any, any, any, any, any, any>,
  Props = void,
  Out = unknown,
> = Omit<TestAppOptions, "views" | "tables"> & {
  /** Table array or `DbSchema` (`createDb(...)`). Auto-inferred from views/surface if omitted. */
  readonly tables?: TableListInput;
  /** Ergonomic alias for `tables` when passing a `DbSchema` (`createDb(...)`). */
  readonly db?: TableListInput;
  /** Views registered on server & client (auto-inferred from `surface.requires` if omitted). */
  readonly views?: readonly ViewDef<any, any>[];
  /** Optional props forwarded to `surface.render(req, props)` when `mountFn` is provided. */
  readonly props?: Props;
  /**
   * Optional DOM/renderer mount callback (keeps `@doeixd/uivm-planner` DOM-agnostic).
   * Example with `@doeixd/uivm/dom`: `mountFn: (render) => mount(container, render)`.
   */
  readonly mountFn?: (render: () => Out) => { unmount(): void } | (() => void) | void;
  /** Await initial `flush()` before returning so initial server frames settle. Defaults to `true`. */
  readonly autoFlush?: boolean;
} & ServiceInputs<Spec>;

export interface ResolvedTestSurface<
  Spec extends RequirementsSpec<any, any, any, any, any, any, any>,
  Out = unknown,
> extends TestApp {
  readonly req: ResolvedRequirements<Spec>;
  /** Output returned by `surface.render(...)` when `mountFn` was provided. */
  readonly rendered?: Out;
  /**
   * Unmounts any `mountFn` handle, disposes the surface, flushes unsubscribes,
   * asserts clean cut teardown (defaults to `assertClean: true`), and shuts down
   * client/offline/server.
   */
  dispose(options?: TestDisposeOptions): Promise<void>;
  /** Alias for `dispose({ assertClean: true })`. */
  unmount(options?: TestDisposeOptions): Promise<void>;
}

function collectSurfaceViews(spec: RequirementsSpec<any, any, any, any, any, any, any>): ViewDef<any, any>[] {
  const byName = new Map<string, ViewDef<any, any>>();
  for (const viewDef of Object.values(spec.views ?? {}) as AnyViewDef<any>[]) {
    for (const base of unwrapViewDefs(viewDef)) {
      if (!byName.has(base.name)) byName.set(base.name, base);
    }
  }
  for (const valDef of Object.values(spec.values ?? {}) as DerivedValueDef<any, any, any>[]) {
    for (const base of unwrapDerivedValueViews(valDef)) {
      if (!byName.has(base.name)) byName.set(base.name, base);
    }
  }
  return [...byName.values()];
}

function collectInferredTables(
  views: readonly ViewDef<any, any>[],
  spec: RequirementsSpec<any, any, any, any, any, any, any>,
): Table<any, any, any>[] {
  const byName = new Map<string, Table<any, any, any>>();
  const add = (tbl: Table<any, any, any>) => {
    try {
      const meta = getTableMeta(tbl);
      if (!byName.has(meta.name)) byName.set(meta.name, tbl);
    } catch {
      /* ignore */
    }
  };
  for (const view of views) {
    for (const tbl of Object.values(view.tables ?? {}) as Table<any, any, any>[]) add(tbl);
  }
  for (const tbl of Object.values(spec.writes ?? {}) as Table<any, any, any>[]) add(tbl);
  for (const tbl of Object.values(spec.state ?? {}) as Table<any, any, any>[]) add(tbl);
  return [...byName.values()];
}

/**
 * Boots a full in-memory test app (`server` + `offline` transport + `client`),
 * resolves a `Surface`'s declared requirements (and optionally runs `mountFn`),
 * and verifies zero leaked cuts on `dispose({ assertClean: true })`.
 */
export async function resolveTestSurface<
  Spec extends RequirementsSpec<any, any, any, any, any, any, any>,
  Props = void,
  Out = unknown,
>(
  surface: Surface<Spec, Props, Out>,
  options: ResolveTestSurfaceOptions<Spec, Props, Out>,
): Promise<ResolvedTestSurface<Spec, Out>> {
  const views = options.views ?? collectSurfaceViews(surface.requires);
  const tablesInput = options.tables ?? options.db ?? collectInferredTables(views, surface.requires);
  const inferredLocals =
    options.localTables ??
    (Array.isArray(tablesInput)
      ? (tablesInput as readonly Table<any, any, any>[]).filter(
          (tbl) => getTableMeta(tbl).kind === "local",
        )
      : undefined);

  const app = createTestApp({
    views,
    tables: tablesInput,
    ...(options.initialData ? { initialData: options.initialData } : {}),
    ...(options.localData ? { localData: options.localData } : {}),
    ...(inferredLocals && inferredLocals.length > 0 ? { localTables: inferredLocals } : {}),
    ...(options.server ? { server: options.server } : {}),
    ...(options.client ? { client: options.client } : {}),
    ...(options.offline ? { offline: options.offline } : {}),
  });

  const serviceOpts =
    "services" in options && options.services !== undefined
      ? ({ services: options.services } as ServiceInputs<Spec>)
      : undefined;

  let resolved: ReturnType<Surface<Spec, Props, Out>["resolve"]>;
  try {
    resolved = surface.resolve(app.client, serviceOpts);
  } catch (error) {
    await app.dispose({ assertClean: false });
    throw error;
  }

  let rendered: Out | undefined;
  let unmountMounted: (() => void) | undefined;
  if (options.mountFn) {
    try {
      const handle = options.mountFn(() => {
        rendered = surface.render(resolved.req, options.props as Props);
        return rendered;
      });
      if (typeof handle === "function") unmountMounted = handle;
      else if (handle && typeof handle.unmount === "function") {
        unmountMounted = () => handle.unmount();
      }
    } catch (error) {
      resolved.dispose();
      await app.dispose({ assertClean: false });
      throw error;
    }
  }

  if (options.autoFlush !== false) {
    await app.flush();
  }

  let surfaceDisposed = false;
  const dispose = async (disposeOpts?: TestDisposeOptions): Promise<void> => {
    if (surfaceDisposed) {
      await app.flush();
      return;
    }
    surfaceDisposed = true;
    const assertClean = disposeOpts?.assertClean ?? true;
    const wasOnline = app.offline.status === "open";
    let cleanError: Error | undefined;
    try {
      try {
        unmountMounted?.();
      } finally {
        resolved.dispose();
      }
      await app.flush();
      if (assertClean) {
        const remainingClientCuts = app.client.inspect().activeCuts.length;
        if (remainingClientCuts !== 0) {
          cleanError = new Error(
            `Expected 0 active client cuts after surface dispose, found ${remainingClientCuts}`,
          );
        } else if (wasOnline) {
          const remainingServerCuts = app.server.stats().activeCuts;
          if (remainingServerCuts !== 0) {
            cleanError = new Error(
              `Expected 0 active server cuts after surface dispose, found ${remainingServerCuts}`,
            );
          }
        }
      }
    } finally {
      await app.dispose({ assertClean: false });
    }
    if (cleanError) throw cleanError;
  };

  return {
    ...app,
    req: resolved.req,
    ...(rendered !== undefined ? { rendered } : {}),
    dispose,
    unmount: (disposeOpts) => dispose({ assertClean: true, ...(disposeOpts ?? {}) }),
  };
}

/** Ergonomic alias for `resolveTestSurface` (pass `mountFn` to attach a DOM renderer). */
export const mountTestSurface = resolveTestSurface;

export type ViewRow<TView> = TView extends ViewDef<any, infer Row> ? Row : never;

export function fixture<TView extends ViewDef<any, any>>(
  view: TView,
  row: ViewRow<TView>,
): ViewRow<TView> {
  void view;
  return row;
}

export type { NormalizeViewRow };
export {
  createMultiClientTestApp,
  type ClientNetworkController,
  type MultiClientHandle,
  type MultiClientInstanceOptions,
  type MultiClientTestApp,
  type MultiClientTestAppOptions,
} from "./multi-client-testing.js";
