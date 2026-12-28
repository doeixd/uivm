/**
 * First-party Vite plugin (`@doeixd/uivm/vite`) with ZERO runtime `vite` dependency.
 *
 * Automatically configures:
 * - SolidJS 2.0 `"browser"` resolve conditions for client builds
 * - Deduplication for `solid-js`, `@solidjs/signals`, `@tanstack/db`, and `effect`
 * - Optional dev-server API middleware (`toNodeHandler`) & live SSR `transformIndexHtml`
 */
import {
  toNodeHandler,
  type NodeIncomingMessageLike,
  type NodeMiddleware,
  type NodeServerResponseLike,
  type UivmHandler,
} from "@doeixd/uivm-planner/server";
import type { SsrRenderer } from "./ssr.js";

export interface ViteResolveConfigLike {
  conditions?: string[];
  dedupe?: string[];
}

export interface ViteUserConfigLike {
  resolve?: ViteResolveConfigLike;
}

export interface ViteConfigEnvLike {
  readonly command?: "serve" | "build";
  readonly mode?: string;
  readonly isSsrBuild?: boolean;
}

export interface ViteDevServerLike {
  readonly middlewares: {
    use(
      fn: (
        req: NodeIncomingMessageLike,
        res: NodeServerResponseLike,
        next: (err?: unknown) => void,
      ) => void,
    ): unknown;
  };
  readonly httpServer?: {
    once(event: string, listener: () => void): unknown;
  } | null;
  ssrLoadModule(url: string): Promise<Record<string, any>>;
  ssrFixStacktrace?(err: Error): void;
}

export interface ViteIndexHtmlTransformContextLike {
  readonly path?: string;
  readonly filename?: string;
  readonly originalUrl?: string;
  readonly server?: ViteDevServerLike;
  readonly req?: NodeIncomingMessageLike;
}

export interface UivmDevServerEntry {
  readonly handler: UivmHandler;
  readonly ssr?: SsrRenderer<any>;
  readonly getSession?: (req?: NodeIncomingMessageLike) => unknown | Promise<unknown>;
  readonly getExtra?: (req?: NodeIncomingMessageLike) => unknown | Promise<unknown>;
}

export interface UivmVitePluginOptions {
  /**
   * Optional dev-server integration. Point `entry` at a server module exporting
   * either a `UivmHandler` (default/named export) or `{ handler, ssr?, getSession?, getExtra? }`.
   */
  readonly devServer?: {
    /** Module path loaded via `viteServer.ssrLoadModule(entry)` (e.g. `"/src/server/dev-entry.ts"`). */
    readonly entry: string;
    /** Export name to read from `entry`. Defaults to `"default"`. */
    readonly exportName?: string;
    /** Enable live SSR HTML injection in `vite dev` via `transformIndexHtml`. Defaults to `true` when `ssr` is exported. */
    readonly ssr?: boolean;
  };
  /** Extra packages to append to `resolve.dedupe`. */
  readonly dedupe?: readonly string[];
  /** Disable SolidJS 2.0 browser condition auto-injection if using custom SSR-only Vite builds. */
  readonly browserConditions?: boolean;
}

export interface UivmVitePlugin {
  readonly name: "uivm";
  config(
    userConfig: ViteUserConfigLike,
    env?: ViteConfigEnvLike,
  ): ViteUserConfigLike;
  configureServer?(server: ViteDevServerLike): void;
  transformIndexHtml?(
    html: string,
    ctx?: ViteIndexHtmlTransformContextLike,
  ): Promise<string> | string;
}

const DEFAULT_DEDUPE = [
  "solid-js",
  "@solidjs/signals",
  "@tanstack/db",
  "effect",
] as const;

function isUivmHandlerLike(value: unknown): value is UivmHandler {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as UivmHandler).matches === "function" &&
    typeof (value as UivmHandler).tryHandle === "function" &&
    typeof (value as UivmHandler).close === "function" &&
    "server" in value
  );
}

function mergeUnique(lists: ReadonlyArray<readonly string[] | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const item of list) {
      if (!seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  return out;
}

async function resolveDevEntry(
  mod: Record<string, any>,
  exportName: string,
): Promise<UivmDevServerEntry> {
  let candidate = mod[exportName] ?? (exportName === "default" ? mod : undefined);
  if (typeof candidate === "function") {
    candidate = await candidate();
  }
  if (isUivmHandlerLike(candidate)) {
    return {
      handler: candidate,
      ...(mod.ssr ? { ssr: mod.ssr } : {}),
      ...(typeof mod.getSession === "function" ? { getSession: mod.getSession } : {}),
      ...(typeof mod.getExtra === "function" ? { getExtra: mod.getExtra } : {}),
    };
  }
  if (candidate && typeof candidate === "object" && isUivmHandlerLike(candidate.handler)) {
    return candidate as UivmDevServerEntry;
  }
  throw new Error(
    `[uivm:vite] devServer.entry must export a UivmHandler or { handler, ssr? } (checked export "${exportName}")`,
  );
}

/**
 * Vite plugin configuring SolidJS 2.0 browser conditions, reactive graph dedupe,
 * and optional dev-server middleware + live SSR HTML transformation.
 */
export function uivmVitePlugin(options?: UivmVitePluginOptions): UivmVitePlugin {
  const devServerOpts = options?.devServer;
  const exportName = devServerOpts?.exportName ?? "default";
  const enableSsrHtml = devServerOpts ? devServerOpts.ssr !== false : false;

  let activeServer: ViteDevServerLike | undefined;
  let loadPromise: Promise<UivmDevServerEntry> | undefined;
  let loadedEntry: UivmDevServerEntry | undefined;
  let cachedMiddleware: NodeMiddleware | undefined;
  let closed = false;

  const ensureLoaded = (server: ViteDevServerLike): Promise<UivmDevServerEntry> => {
    if (!devServerOpts) {
      return Promise.reject(new Error("[uivm:vite] devServer is not configured"));
    }
    if (loadedEntry) return Promise.resolve(loadedEntry);
    if (!loadPromise) {
      loadPromise = server
        .ssrLoadModule(devServerOpts.entry)
        .then((mod) => resolveDevEntry(mod, exportName))
        .then((entry) => {
          loadedEntry = entry;
          cachedMiddleware = toNodeHandler(entry.handler);
          if (closed) {
            try {
              entry.handler.close();
            } catch {
              /* ignore */
            }
          }
          return entry;
        })
        .catch((err) => {
          loadPromise = undefined;
          throw err;
        });
    }
    return loadPromise;
  };

  const plugin: UivmVitePlugin = {
    name: "uivm",

    config(userConfig, env) {
      const dedupe = mergeUnique([
        userConfig?.resolve?.dedupe,
        DEFAULT_DEDUPE,
        options?.dedupe,
      ]);

      const shouldAddBrowser =
        !env?.isSsrBuild && options?.browserConditions !== false;

      if (!shouldAddBrowser) {
        return { resolve: { dedupe } };
      }

      const existingConditions = userConfig?.resolve?.conditions;
      const conditions =
        existingConditions && existingConditions.length > 0
          ? existingConditions.includes("browser")
            ? [...existingConditions]
            : ["browser", ...existingConditions]
          : ["browser", "module", "import", "default"];

      return {
        resolve: {
          conditions,
          dedupe,
        },
      };
    },
  };

  if (devServerOpts) {
    plugin.configureServer = (server) => {
      activeServer = server;
      closed = false;

      server.middlewares.use((req, res, next) => {
        if (cachedMiddleware) {
          cachedMiddleware(req, res, next);
          return;
        }
        ensureLoaded(server)
          .then((entry) => {
            const mw = cachedMiddleware ?? (cachedMiddleware = toNodeHandler(entry.handler));
            mw(req, res, next);
          })
          .catch((err) => {
            if (err instanceof Error) server.ssrFixStacktrace?.(err);
            next(err);
          });
      });

      server.httpServer?.once("close", () => {
        closed = true;
        if (loadedEntry) {
          try {
            loadedEntry.handler.close();
          } catch {
            /* ignore */
          }
        }
      });
    };

    if (enableSsrHtml) {
      plugin.transformIndexHtml = async (html, ctx) => {
        const server = ctx?.server ?? activeServer;
        if (!server) return html;
        try {
          const entry = await ensureLoaded(server);
          if (!entry.ssr) return html;
          const url = ctx?.originalUrl ?? ctx?.path ?? "/";
          const session = entry.getSession ? await entry.getSession(ctx?.req) : undefined;
          const extra = entry.getExtra ? await entry.getExtra(ctx?.req) : undefined;
          const result = await entry.ssr.render(entry.handler.server, url, {
            ...(session !== undefined ? { session } : {}),
            ...(extra !== undefined ? { extra } : {}),
          });
          if (result.kind === "redirect") {
            return html;
          }
          return entry.ssr.injectTemplate(html, result);
        } catch (err) {
          if (err instanceof Error) server.ssrFixStacktrace?.(err);
          console.warn("[uivm:vite] SSR transformIndexHtml fallback:", err);
          return html;
        }
      };
    }
  }

  return plugin;
}
