/**
 * Multi-client deterministic test harness (`createMultiClientTestApp`) — Follow-up 6 §8.
 * Kept strictly in `@doeixd/uivm/testing` so `createServer` is never bundled into
 * browser `@doeixd/uivm/client` or `@doeixd/uivm/router` chunks.
 */
import { createClient, type ClientConfig, type IvmClient } from "./client.js";
import {
  bindCommands,
  createRowStatusSelectors,
  createSubmissionTracker,
  defineCommands,
  type BoundCommandTree,
  type CommandTree,
  type DbCrudCommands,
  type PendingSelectors,
  type RowStatusSelectors,
  type SubmissionSelectors,
  type SubmissionTracker,
  type SubmissionTrackerOptions,
} from "./commands-and-tracking.js";
import type { BoundDb, DbSchema } from "./db.js";
import {
  getSingletonMeta,
  getTableMeta,
  isLocalSingleton,
  type Table,
  type ViewDef,
} from "./query.js";
import { createServer, type IvmServer, type ServerConfig } from "./server.js";
import type { AnyTableSource } from "./sources.js";
import {
  createOfflineTransport,
  type OfflineTransport,
  type OfflineTransportOptions,
} from "./sync.js";
import {
  createInMemoryTransport,
  type ClientMessage,
  type InMemoryTransport,
  type ServerMessage,
  type Transport,
  type TransportStatus,
} from "./transport.js";

export interface ClientNetworkController {
  readonly online: boolean;
  disconnect(): void;
  reconnect(): void;
  /** Hold outbound client->server mutations (`mutate` / `mutateBatch` / `action`) in a FIFO gate. */
  delayMutations(): void;
  /** Release held outbound mutations (all when `count` is omitted, or first `count` messages). */
  releaseMutations(count?: number): void;
  delayedCount(): number;
  queuedCount(): number;
}

export interface MultiClientHandle<
  TTables extends Record<string, AnyTableSource> = Record<string, AnyTableSource>,
  TCommands extends CommandTree = DbCrudCommands<TTables>,
> {
  readonly name: string;
  readonly client: IvmClient & { readonly db: BoundDb<TTables> };
  readonly db: BoundDb<TTables>;
  readonly tracker: SubmissionTracker;
  readonly pending: PendingSelectors;
  readonly submissions: SubmissionSelectors;
  readonly a: BoundCommandTree<TCommands>;
  readonly commands: BoundCommandTree<TCommands>;
  readonly network: ClientNetworkController;
  readonly transport: InMemoryTransport;
  readonly offline: OfflineTransport;
  row<Row extends object = Record<string, any>>(
    tableOrName: Table<Row, any, any> | string,
    keyOrAccessor: string | (() => string | undefined),
  ): RowStatusSelectors<Row>;
  flush(): Promise<void>;
  dispose(): Promise<void>;
}

export interface MultiClientTestAppOptions<
  TTables extends Record<string, AnyTableSource> = Record<string, AnyTableSource>,
  TCommands extends CommandTree = DbCrudCommands<TTables>,
> {
  readonly db: DbSchema<TTables>;
  readonly views: readonly ViewDef<any, any>[];
  readonly commands?: TCommands;
  readonly initialData?: Record<string, readonly any[]>;
  readonly localData?: Record<string, readonly any[]>;
  readonly server?: Omit<ServerConfig, "transport" | "views" | "tables" | "initialData">;
  readonly client?: Omit<ClientConfig, "transport" | "views" | "localData" | "localTables">;
  readonly offline?: OfflineTransportOptions;
  readonly tracker?: SubmissionTrackerOptions;
}

export interface MultiClientInstanceOptions {
  readonly localData?: Record<string, readonly any[]>;
  readonly offline?: OfflineTransportOptions;
  readonly tracker?: SubmissionTrackerOptions;
}

export interface MultiClientTestApp<
  TTables extends Record<string, AnyTableSource> = Record<string, AnyTableSource>,
  TCommands extends CommandTree = DbCrudCommands<TTables>,
> {
  readonly db: DbSchema<TTables>;
  readonly server: IvmServer;
  readonly commands: TCommands;
  client(name: string, options?: MultiClientInstanceOptions): MultiClientHandle<TTables, TCommands>;
  seed(data: Record<string, readonly Record<string, unknown>[]>): void;
  settle(): Promise<void>;
  dispose(options?: { readonly assertClean?: boolean }): Promise<void>;
}

function createDelayGateTransport(base: Transport): {
  readonly transport: Transport;
  delayMutations(): void;
  releaseMutations(count?: number): void;
  delayedCount(): number;
} {
  let holding = false;
  const held: Array<ClientMessage | ServerMessage> = [];

  const isMutationMsg = (msg: ClientMessage | ServerMessage): boolean => {
    const t = (msg as { type?: unknown }).type;
    return t === "mutate" || t === "mutateBatch" || t === "action";
  };

  const transport: Transport = {
    send(message) {
      if (holding && isMutationMsg(message)) {
        held.push(message);
        return;
      }
      base.send(message);
    },
    onMessage: (listener) => base.onMessage(listener),
    get status(): TransportStatus | undefined {
      return base.status;
    },
    get lastWatermark(): bigint | undefined {
      return base.lastWatermark;
    },
  };

  return {
    transport,
    delayMutations() {
      holding = true;
    },
    releaseMutations(count?: number) {
      if (count === undefined) {
        holding = false;
        const batch = held.splice(0);
        for (const msg of batch) base.send(msg);
      } else {
        const n = Math.max(0, Math.floor(count));
        const batch = held.splice(0, n);
        for (const msg of batch) base.send(msg);
      }
    },
    delayedCount: () => held.length,
  };
}

function buildDefaultSingletonLocalData(
  db: DbSchema<any>,
  extra?: Record<string, readonly any[]>,
): Record<string, readonly any[]> {
  const out: Record<string, readonly any[]> = {};
  for (const tbl of db.localTables) {
    if (isLocalSingleton(tbl)) {
      const meta = getTableMeta(tbl);
      const s = getSingletonMeta(tbl);
      out[meta.name] = [{ ...s.initial, [meta.keyColumn]: s.key }];
    }
  }
  return { ...out, ...(extra ?? {}) };
}

/**
 * Multi-client deterministic test harness: one shared `IvmServer` with isolated
 * per-client `InMemoryTransport` + `OfflineTransport` + mutation delay gate +
 * `SubmissionTracker` + bound commands.
 */
export function createMultiClientTestApp<
  TTables extends Record<string, AnyTableSource>,
  TCommands extends CommandTree = DbCrudCommands<TTables>,
>(
  options: MultiClientTestAppOptions<TTables, TCommands>,
): MultiClientTestApp<TTables, TCommands> {
  const resolvedCommands = (options.commands ??
    defineCommands(options.db)) as unknown as TCommands;

  const server = createServer({
    ...(options.server ?? {}),
    views: options.views,
    tables: options.db,
    ...(options.initialData ? { initialData: options.initialData } : {}),
  });

  const clients = new Map<
    string,
    {
      readonly handle: MultiClientHandle<TTables, TCommands>;
      readonly detachTransport: () => void;
    }
  >();

  const settle = async (): Promise<void> => {
    for (let round = 0; round < 3; round++) {
      await Promise.all([...clients.values()].map((c) => c.handle.transport.idle()));
    }
  };

  let disposed = false;

  const getOrCreateClient = (
    name: string,
    clientOpts?: MultiClientInstanceOptions,
  ): MultiClientHandle<TTables, TCommands> => {
    const existing = clients.get(name);
    if (existing) return existing.handle;

    const mem = createInMemoryTransport();
    const detachTransport = server.attachTransport(mem.server);
    const gate = createDelayGateTransport(mem.client);
    const offline = createOfflineTransport(gate.transport, {
      autoDetectOnline: false,
      ...(options.offline ?? {}),
      ...(clientOpts?.offline ?? {}),
    });

    const localData = buildDefaultSingletonLocalData(options.db, {
      ...(options.localData ?? {}),
      ...(clientOpts?.localData ?? {}),
    });

    const rawClient = createClient({
      ...(options.client ?? {}),
      transport: offline,
      views: options.views,
      cutIdPrefix: `cut:${name}`,
      localTables: options.db.localTables,
      localData,
    });

    const boundDb = options.db.bind(rawClient);
    Object.defineProperty(rawClient, "db", {
      value: boundDb,
      enumerable: true,
      configurable: true,
    });
    const typedClient = rawClient as IvmClient & { readonly db: BoundDb<TTables> };

    const tracker = createSubmissionTracker(typedClient, {
      ...(options.tracker ?? {}),
      ...(clientOpts?.tracker ?? {}),
    });
    const boundCmds = bindCommands(typedClient, resolvedCommands, tracker);

    const network: ClientNetworkController = {
      get online() {
        return offline.status === "open";
      },
      disconnect() {
        offline.setOnline(false);
      },
      reconnect() {
        offline.setOnline(true);
      },
      delayMutations() {
        gate.delayMutations();
      },
      releaseMutations(count?: number) {
        gate.releaseMutations(count);
      },
      delayedCount: () => gate.delayedCount(),
      queuedCount: () => offline.queuedCount(),
    };

    let clientDisposed = false;
    const disposeClient = async (): Promise<void> => {
      if (clientDisposed) return;
      clientDisposed = true;
      try {
        typedClient.dispose();
        await mem.idle();
      } finally {
        try {
          offline.close();
        } catch {
          /* ignore */
        }
        detachTransport();
        clients.delete(name);
      }
      await mem.idle();
    };

    const handle: MultiClientHandle<TTables, TCommands> = {
      name,
      client: typedClient,
      db: boundDb,
      tracker,
      pending: tracker.pending,
      submissions: tracker.submissions,
      a: boundCmds,
      commands: boundCmds,
      network,
      transport: mem,
      offline,
      row: (tableOrName, keyOrAccessor) =>
        createRowStatusSelectors(tracker, tableOrName, keyOrAccessor),
      flush: () => mem.idle(),
      dispose: disposeClient,
    };

    clients.set(name, { handle, detachTransport });
    return handle;
  };

  return {
    db: options.db,
    server,
    commands: resolvedCommands,
    client: getOrCreateClient,
    seed(data) {
      for (const [tableName, rows] of Object.entries(data)) {
        for (const row of rows) {
          server.insert(tableName, row);
        }
      }
    },
    settle,
    async dispose(disposeOpts) {
      if (disposed) return;
      disposed = true;
      const allOnline = [...clients.values()].every((c) => c.handle.network.online);
      let cleanError: Error | undefined;
      try {
        for (const entry of [...clients.values()]) {
          await entry.handle.dispose();
        }
        if (disposeOpts?.assertClean && allOnline) {
          const remaining = server.stats().activeCuts;
          if (remaining !== 0) {
            cleanError = new Error(
              `Expected 0 active server cuts after dispose, found ${remaining}`,
            );
          }
        }
      } finally {
        server.close();
      }
      if (cleanError) throw cleanError;
    },
  };
}
