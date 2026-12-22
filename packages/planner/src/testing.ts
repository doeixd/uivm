import type { Table } from "./query.js";
import type { ViewDef, NormalizeViewRow } from "./query.js";
import { createInMemoryTransport } from "./transport.js";
import { createServer, type IvmServer, type ServerConfig } from "./server.js";
import { createClient, type ClientConfig, type IvmClient } from "./client.js";

export interface MemoryHarnessOptions {
  readonly views: readonly ViewDef<any, any>[];
  readonly tables: readonly Table<any, any, any>[];
  readonly initialData?: Record<string, readonly any[]>;
  readonly localData?: Record<string, readonly any[]>;
  readonly localTables?: readonly Table<any, any, any>[];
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

export function createMemoryHarness(options: MemoryHarnessOptions): MemoryHarness {
  const transport = createInMemoryTransport();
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
    ...(options.localData ? { localData: options.localData } : {}),
    ...(options.localTables ? { localTables: options.localTables } : {}),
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

export type ViewRow<TView> = TView extends ViewDef<any, infer Row> ? Row : never;

export function fixture<TView extends ViewDef<any, any>>(
  view: TView,
  row: ViewRow<TView>,
): ViewRow<TView> {
  void view;
  return row;
}

export type { NormalizeViewRow };
