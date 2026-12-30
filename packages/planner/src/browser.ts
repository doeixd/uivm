/**
 * One-call browser bootstrap (`createBrowserClient`) wiring SSE transport,
 * persistent offline mutation queue, typed `db.createClient`, SSR hydration,
 * and optional client router in a single ergonomic call.
 *
 * Safe in both browser and Node/happy-dom environments (guards `localStorage`).
 */
import type { IvmClient } from "./client.js";
import type { BoundDb, DbCreateClientConfig, DbSchema } from "./db.js";
import {
  hydrateFromWindow,
  type HydrateFromWindowOptions,
  type SsrPayload,
} from "./hydrate.js";
import type { ViewDef } from "./query.js";
import type { AnyTableSource } from "./sources.js";
import type { IvmRouter, RouterDefinition } from "./router.js";
import {
  createOfflineTransport,
  type OfflineTransport,
  type OfflineTransportOptions,
  type StorageLike,
} from "./sync.js";
import {
  createSseTransport,
  type SseClientTransport,
  type SseClientTransportOptions,
  type Transport,
} from "./transport.js";
import type { UrlAdapter } from "./url.js";

export type BoundDbClient<TTables extends Record<string, AnyTableSource>> = IvmClient & {
  readonly db: BoundDb<TTables>;
};

export type BrowserClientRouter<TRouterDef> = TRouterDef extends RouterDefinition<infer Routes>
  ? IvmRouter<Routes>
  : undefined;

export interface CreateBrowserClientOptions<
  TRouterDef extends RouterDefinition<any> | undefined = undefined,
  TSsrExtra = unknown,
> {
  /** Base API path. Defaults to `"/api/uivm"` (`${basePath}/events`, `${basePath}/control`). */
  readonly basePath?: string;
  /** Optional explicit SSE URL / controlUrl / SSE transport options overrides. */
  readonly sse?: Partial<SseClientTransportOptions>;
  /** Optional transport wrapper/pipeline applied to the SSE transport before `createOfflineTransport`. */
  readonly wrapTransport?: (transport: SseClientTransport) => Transport;
  /** Enable persistent offline queue (`true` uses `"uivm:offline-queue"`, string sets custom storageKey, or options object). Defaults to `true`. */
  readonly offline?:
    | boolean
    | string
    | (Omit<OfflineTransportOptions, "storage"> & {
        readonly storage?: OfflineTransportOptions["storage"];
      });
  /** Optional `RouterDefinition` — auto-derives `views` from `router.views` AND creates `clientRouter` (`handle.router`). */
  readonly router?: TRouterDef;
  /** Explicit views override (defaults to `router.views` when `router` is provided, or `[]`). */
  readonly views?: readonly ViewDef<any, any>[];
  /** Cross-tab BroadcastChannel name (`true` -> `"uivm:local"`, string -> custom channel, `false` disables). Defaults to `false`. */
  readonly broadcast?: boolean | string;
  /** Auto-hydrate from `window.__UIVM_SSR__` (default `true`, or `{ globalKey?, consume? }`). */
  readonly hydrate?: boolean | HydrateFromWindowOptions;
  /** Optional typed default fallback for `ssr.extra` (infers `TSsrExtra` without casting and populates `handle.ssrExtra`). */
  readonly ssrExtra?: TSsrExtra;
  /** Optional custom `cutIdPrefix` (defaults to random `cut-<6chars>`). */
  readonly cutIdPrefix?: string;
  /** Optional custom `UrlAdapter` forwarded to `router.createClientRouter(client, { adapter })`. */
  readonly urlAdapter?: UrlAdapter;
  /** Additional options forwarded to `db.createClient(...)`. */
  readonly clientOptions?: Partial<
    Omit<DbCreateClientConfig, "transport" | "views" | "broadcast" | "cutIdPrefix">
  >;
}

export interface BrowserClientHandle<
  TTables extends Record<string, AnyTableSource> = Record<string, AnyTableSource>,
  TRouterDef extends RouterDefinition<any> | undefined = undefined,
  TSsrExtra = unknown,
> {
  readonly client: BoundDbClient<TTables>;
  readonly router: BrowserClientRouter<TRouterDef>;
  readonly sse: SseClientTransport;
  readonly offline: OfflineTransport | undefined;
  readonly transport: Transport;
  readonly ssr: SsrPayload<TSsrExtra> | undefined;
  /** Typed SSR `extra` merged with `options.ssrExtra` fallback when provided. */
  readonly ssrExtra: TSsrExtra;
  setOnline(online: boolean): void;
  dispose(): void;
}

function resolveBrowserStorage(): StorageLike | undefined {
  try {
    if (typeof window === "undefined") return undefined;
    const ls = window.localStorage;
    if (ls && typeof ls.getItem === "function" && typeof ls.setItem === "function") {
      return ls;
    }
  } catch {
    /* ignore restricted storage environments */
  }
  return undefined;
}

function randomCutIdPrefix(): string {
  const rand = Math.random().toString(36).slice(2, 8).padEnd(6, "0");
  return `cut-${rand}`;
}

/**
 * Bootstraps a browser UIVM client in one call:
 * 1. Connects `createSseTransport` to `${basePath}/events` and `${basePath}/control`
 * 2. Wraps with persistent `createOfflineTransport` (enabled by default)
 * 3. Creates the typed `db.createClient(...)` with router views & optional BroadcastChannel
 * 4. Auto-hydrates from `window.__UIVM_SSR__` (enabled by default)
 * 5. Creates `router.createClientRouter(client, { adapter })` when `options.router` is provided
 */
export function createBrowserClient<
  TTables extends Record<string, AnyTableSource>,
  TRouterDef extends RouterDefinition<any> | undefined = undefined,
  TSsrExtra = unknown,
>(
  db: DbSchema<TTables>,
  options?: CreateBrowserClientOptions<TRouterDef, TSsrExtra>,
): BrowserClientHandle<TTables, TRouterDef, TSsrExtra> {
  const rawBase = (options?.basePath ?? "/api/uivm").trim();
  const normalizedBase = rawBase === "/" ? "" : rawBase.replace(/\/+$/, "");

  const sse = createSseTransport({
    url: `${normalizedBase}/events`,
    controlUrl: `${normalizedBase}/control`,
    ...(options?.sse ?? {}),
  });

  let baseTransport: Transport;
  try {
    baseTransport = options?.wrapTransport ? options.wrapTransport(sse) : sse;
  } catch (error) {
    sse.close();
    throw error;
  }
  const offlineOpt = options?.offline ?? true;
  let offline: OfflineTransport | undefined;
  let transport: Transport = baseTransport;

  if (offlineOpt !== false) {
    const optsObj =
      typeof offlineOpt === "object"
        ? offlineOpt
        : { storageKey: typeof offlineOpt === "string" ? offlineOpt : "uivm:offline-queue" };
    const hasExplicitStorage = Object.prototype.hasOwnProperty.call(optsObj, "storage");
    const storage = hasExplicitStorage ? optsObj.storage : resolveBrowserStorage();
    offline = createOfflineTransport(baseTransport, {
      storageKey: "uivm:offline-queue",
      ...optsObj,
      ...(storage !== undefined ? { storage } : {}),
    });
    transport = offline;
  }

  const views = options?.views ?? options?.router?.views ?? [];
  const broadcastOpt = options?.broadcast ?? false;
  const broadcast =
    broadcastOpt === true
      ? "uivm:local"
      : typeof broadcastOpt === "string"
        ? broadcastOpt
        : false;

  const client = db.createClient({
    ...(options?.clientOptions ?? {}),
    transport,
    views,
    broadcast,
    cutIdPrefix: options?.cutIdPrefix ?? randomCutIdPrefix(),
  });

  const hydrateOpt = options?.hydrate ?? true;
  const ssr: SsrPayload<TSsrExtra> | undefined =
    hydrateOpt === false
      ? undefined
      : hydrateFromWindow<TSsrExtra>(
          client,
          typeof hydrateOpt === "object" ? hydrateOpt : undefined,
        );

  const fallbackExtra = options?.ssrExtra;
  const ssrExtra = (
    ssr?.extra !== undefined
      ? fallbackExtra &&
        typeof fallbackExtra === "object" &&
        !Array.isArray(fallbackExtra) &&
        ssr.extra &&
        typeof ssr.extra === "object" &&
        !Array.isArray(ssr.extra)
        ? { ...(fallbackExtra as Record<string, unknown>), ...(ssr.extra as Record<string, unknown>) }
        : ssr.extra
      : fallbackExtra
  ) as TSsrExtra;

  const router = (
    options?.router
      ? options.router.createClientRouter(
          client,
          options.urlAdapter ? { adapter: options.urlAdapter } : undefined,
        )
      : undefined
  ) as BrowserClientRouter<TRouterDef>;

  let disposed = false;

  return {
    client,
    router,
    sse,
    offline,
    transport,
    ssr,
    ssrExtra,
    setOnline(online: boolean): void {
      if (disposed) return;
      if (offline) {
        offline.setOnline(online);
      } else if (online) {
        sse.reconnect();
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      try {
        router?.dispose();
        client.dispose();
        offline?.close();
        if (baseTransport !== sse) {
          (baseTransport as { close?: () => void }).close?.();
        }
      } finally {
        sse.close();
      }
    },
  };
}
