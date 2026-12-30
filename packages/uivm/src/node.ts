/**
 * Production Node.js server utilities (`@doeixd/uivm/node`).
 *
 * Explicitly Node-only (`node:fs`, `node:http`, `node:path`) so that
 * `@doeixd/uivm/server` remains 100% Edge-safe with zero Node builtins.
 */
import * as fs from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import * as path from "node:path";
import {
  toNodeHandler,
  type NodeIncomingMessageLike,
  type NodeMiddleware,
  type NodeServerResponseLike,
  type ToNodeHandlerOptions,
  type UivmHandler,
} from "@doeixd/uivm-planner/server";
import type { SsrRenderer } from "./ssr.js";

export {
  toNodeHandler,
  type NodeIncomingMessageLike,
  type NodeMiddleware,
  type NodeServerResponseLike,
  type ToNodeHandlerOptions,
};

// ---------------------------------------------------------------------------
// Static File Handler (`createStaticHandler`)
// ---------------------------------------------------------------------------

const DEFAULT_MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
};

const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
const DEFAULT_ASSET_CACHE_CONTROL = "public, max-age=3600";
const DEFAULT_HTML_CACHE_CONTROL = "no-cache";

export interface StaticHandlerOptions {
  /** Override or extend MIME type mappings by extension (e.g. `{ ".avif": "image/avif" }`). */
  readonly mimeTypes?: Readonly<Record<string, string>>;
  /**
   * URL pathname prefix whose files receive immutable caching
   * (`"public, max-age=31536000, immutable"`). Defaults to `"/assets/"`.
   * Set to `false` or `""` to disable immutable prefix caching.
   */
  readonly immutablePrefix?: string | false;
  /**
   * Default `Cache-Control` header for non-immutable files.
   * Defaults to `"public, max-age=3600"` for non-HTML files and `"no-cache"` for `.html`.
   */
  readonly cacheControl?: string;
  /** Allow serving dotfiles / dot-directories (e.g. `.well-known`, `.env`). Defaults to `false`. */
  readonly dotfiles?: boolean;
  /**
   * Serve `index.html` for `"/"` and directory paths ending in `"/"`.
   * Defaults to `false` so SSR handlers handle root HTML by default.
   */
  readonly serveIndex?: boolean;
  /**
   * Negotiate precompressed sibling assets (`.br` preferred over `.gz`) based on
   * `Accept-Encoding` with `Content-Encoding`, `Content-Length`, and `Vary: Accept-Encoding`.
   * Defaults to `true`.
   */
  readonly precompressed?: boolean;
}

export interface StaticHandler {
  /** Resolved absolute root directory. */
  readonly rootDir: string;
  /**
   * Serves a static file for `req` if matched.
   * Returns `true` if handled, or `false` to fall through.
   */
  serve(req: IncomingMessage, res: ServerResponse): boolean;
}

function normalizeExtension(ext: string): string {
  const lower = ext.trim().toLowerCase();
  return lower.startsWith(".") ? lower : `.${lower}`;
}

function extractRawPathname(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  let pathPart = rawUrl;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(pathPart)) {
    const schemeEnd = pathPart.indexOf("://");
    const pathStart = pathPart.indexOf("/", schemeEnd + 3);
    pathPart = pathStart === -1 ? "/" : pathPart.slice(pathStart);
  }
  const queryIdx = pathPart.indexOf("?");
  if (queryIdx !== -1) pathPart = pathPart.slice(0, queryIdx);
  const hashIdx = pathPart.indexOf("#");
  if (hashIdx !== -1) pathPart = pathPart.slice(0, hashIdx);
  if (!pathPart.startsWith("/")) return null;
  return pathPart;
}

function parseAcceptedEncodings(rawHeader: string | string[] | undefined): Set<string> {
  const accepted = new Set<string>();
  if (!rawHeader) return accepted;
  const headerStr = Array.isArray(rawHeader) ? rawHeader.join(",") : rawHeader;
  for (const token of headerStr.split(",")) {
    const parts = token.trim().toLowerCase().split(";");
    const enc = parts[0]?.trim();
    if (!enc) continue;
    let q = 1;
    for (let i = 1; i < parts.length; i++) {
      const param = parts[i]!.trim();
      if (param.startsWith("q=")) {
        const parsed = Number(param.slice(2));
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (q > 0) accepted.add(enc);
  }
  return accepted;
}

function tryStatFile(filePath: string): fs.Stats | null {
  try {
    const st = fs.statSync(filePath);
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
}

/**
 * Creates a safe, zero-dependency static file handler for Node.js `http.Server`.
 *
 * Enforces strict path traversal protection, rejects dotfiles by default,
 * supports `GET` and `HEAD`, precompressed `.br`/`.gz` negotiation, and sensible cache headers.
 */
export function createStaticHandler(
  dir: string,
  options?: StaticHandlerOptions,
): StaticHandler {
  const rootDir = path.resolve(dir);
  const rootPrefix = rootDir.endsWith(path.sep) ? rootDir : `${rootDir}${path.sep}`;
  const allowDotfiles = options?.dotfiles ?? false;
  const serveIndex = options?.serveIndex ?? false;
  const precompressed = options?.precompressed !== false;

  const rawImmutablePrefix =
    options?.immutablePrefix === undefined ? "/assets/" : options.immutablePrefix;
  const immutablePrefix =
    rawImmutablePrefix === false || rawImmutablePrefix === ""
      ? null
      : rawImmutablePrefix.startsWith("/")
        ? rawImmutablePrefix
        : `/${rawImmutablePrefix}`;

  const mimeMap = new Map<string, string>(Object.entries(DEFAULT_MIME_TYPES));
  if (options?.mimeTypes) {
    for (const [ext, mime] of Object.entries(options.mimeTypes)) {
      mimeMap.set(normalizeExtension(ext), mime);
    }
  }

  const serve = (req: IncomingMessage, res: ServerResponse): boolean => {
    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return false;
    }

    const rawPathname = extractRawPathname(req.url);
    if (rawPathname === null) {
      return false;
    }

    let decoded: string;
    try {
      decoded = decodeURIComponent(rawPathname);
    } catch {
      return false;
    }

    if (decoded.includes("\0") || decoded.includes("\\")) {
      return false;
    }

    const segments = decoded.split("/");
    for (let i = 1; i < segments.length; i++) {
      const seg = segments[i]!;
      if (seg === "..") {
        return false;
      }
      if (!allowDotfiles && seg.startsWith(".")) {
        return false;
      }
    }

    let targetPathname = decoded;
    if (targetPathname === "/" || targetPathname.endsWith("/")) {
      if (!serveIndex) {
        return false;
      }
      targetPathname = `${targetPathname}index.html`;
    }

    const relPath = targetPathname.slice(1);
    const resolved = path.resolve(rootDir, relPath);
    if (resolved !== rootDir && !resolved.startsWith(rootPrefix)) {
      return false;
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved);
    } catch {
      return false;
    }

    if (!stat.isFile()) {
      return false;
    }

    const ext = path.extname(resolved).toLowerCase();
    const contentType = mimeMap.get(ext) ?? "application/octet-stream";
    const cacheControl =
      immutablePrefix !== null && targetPathname.startsWith(immutablePrefix)
        ? IMMUTABLE_CACHE_CONTROL
        : options?.cacheControl ??
          (ext === ".html" ? DEFAULT_HTML_CACHE_CONTROL : DEFAULT_ASSET_CACHE_CONTROL);

    let fileToServe = resolved;
    let statToServe = stat;
    let contentEncoding: "br" | "gzip" | undefined;
    let hasPrecompressedVariant = false;

    if (precompressed && ext !== ".br" && ext !== ".gz") {
      const accepted = parseAcceptedEncodings(req.headers["accept-encoding"]);
      const brPath = `${resolved}.br`;
      const gzPath = `${resolved}.gz`;
      const brStat = tryStatFile(brPath);
      const gzStat = tryStatFile(gzPath);
      hasPrecompressedVariant = brStat !== null || gzStat !== null;

      if (brStat !== null && accepted.has("br")) {
        fileToServe = brPath;
        statToServe = brStat;
        contentEncoding = "br";
      } else if (gzStat !== null && accepted.has("gzip")) {
        fileToServe = gzPath;
        statToServe = gzStat;
        contentEncoding = "gzip";
      }
    }

    res.statusCode = 200;
    res.setHeader("content-type", contentType);
    res.setHeader("content-length", statToServe.size);
    res.setHeader("cache-control", cacheControl);
    res.setHeader("x-content-type-options", "nosniff");
    if (contentEncoding) {
      res.setHeader("content-encoding", contentEncoding);
    }
    if (hasPrecompressedVariant) {
      res.setHeader("vary", "Accept-Encoding");
    }

    if (method === "HEAD" || statToServe.size === 0) {
      res.end();
      return true;
    }

    const stream = fs.createReadStream(fileToServe);
    stream.on("error", () => {
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        res.statusCode = 500;
        res.setHeader("content-type", "text/plain; charset=utf-8");
        res.end("Internal Server Error");
      } else if (!res.writableEnded && !res.destroyed) {
        res.destroy();
      }
    });
    res.on("close", () => {
      if (!stream.destroyed) {
        stream.destroy();
      }
    });
    stream.pipe(res);
    return true;
  };

  return {
    rootDir,
    serve,
  };
}

// ---------------------------------------------------------------------------
// Production Node.js Server (`startNodeServer`)
// ---------------------------------------------------------------------------

export interface StartNodeServerOptions<TExtra = any> {
  readonly handler:
    | UivmHandler
    | ((req: Request) => Response | null | Promise<Response | null>);
  /**
   * Optional SSR renderer (same `{ handler, ssr, getExtra }` contract as `uivmVitePlugin`).
   * Automatically reads `join(staticDir, "index.html")` when `templateHtml` is omitted.
   */
  readonly ssr?: SsrRenderer<TExtra>;
  /** Optional per-request extra payload passed to `ssr.toResponse(...)`. */
  readonly getExtra?: (req: Request) => TExtra | Promise<TExtra>;
  /** Optional per-request session extractor passed to `ssr.toResponse(...)`. */
  readonly getSession?: (req: Request) => unknown | Promise<unknown>;
  /** Optional explicit HTML shell template (defaults to reading `join(staticDir, "index.html")`). */
  readonly templateHtml?: string;
  /** Stream SSR HTML responses when `ssr` is provided. Defaults to `true`. */
  readonly streamSsr?: boolean;
  /** Optional directory of built static files (e.g. `dist/`) served before `handler`. */
  readonly staticDir?: string;
  readonly staticOptions?: StaticHandlerOptions;
  /** Port to bind (`0` for ephemeral test port). Defaults to `Number(process.env.PORT ?? 3000)`. */
  readonly port?: number;
  /** Host to bind. Defaults to `"0.0.0.0"`. */
  readonly host?: string;
  /** Options forwarded to `toNodeHandler(handler, nodeHandlerOptions)`. */
  readonly nodeHandlerOptions?: ToNodeHandlerOptions;
  /** Optional hook called on graceful shutdown (after closing HTTP server & handler). */
  readonly onClose?: () => void | Promise<void>;
  /** Register `SIGINT`/`SIGTERM` graceful shutdown hooks. Defaults to `true` (set `false` in tests). */
  readonly handleSignals?: boolean;
}

export interface NodeServerHandle {
  readonly server: HttpServer;
  readonly port: number;
  readonly host: string;
  readonly url: string;
  close(): Promise<void>;
}

function resolveDefaultPort(): number {
  const raw = process.env.PORT;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return 3000;
}

function formatDisplayHost(host: string): string {
  if (host === "0.0.0.0" || host === "::" || host === "") {
    return "localhost";
  }
  if (host.includes(":") && !host.startsWith("[")) {
    return `[${host}]`;
  }
  return host;
}

function closeHandlerIfSupported(
  handler: StartNodeServerOptions["handler"],
): void | Promise<void> {
  if (
    handler !== null &&
    typeof handler === "object" &&
    "close" in handler &&
    typeof handler.close === "function"
  ) {
    return handler.close();
  }
}

/**
 * Starts a production Node.js HTTP server serving optional static assets
 * (`staticDir`), optional SSR via `ssr` (sharing the exact `{ handler, ssr, getExtra }`
 * contract as `uivmVitePlugin`), and delegating API / SSE / Form requests to `toNodeHandler`.
 */
export async function startNodeServer<TExtra = any>(
  options: StartNodeServerOptions<TExtra>,
): Promise<NodeServerHandle> {
  const staticHandler =
    options.staticDir !== undefined
      ? createStaticHandler(options.staticDir, options.staticOptions)
      : undefined;

  let resolvedTemplate = options.templateHtml;
  if (resolvedTemplate === undefined && options.ssr && options.staticDir !== undefined) {
    const indexPath = path.join(path.resolve(options.staticDir), "index.html");
    if (fs.existsSync(indexPath)) {
      resolvedTemplate = fs.readFileSync(indexPath, "utf8");
    }
  }

  let effectiveHandler: StartNodeServerOptions["handler"] = options.handler;
  if (options.ssr && typeof options.handler === "object" && options.handler !== null && "server" in options.handler) {
    const baseHandler = options.handler;
    const ssrRenderer = options.ssr;
    const stream = options.streamSsr !== false;
    effectiveHandler = async (req: Request): Promise<Response | null> => {
      const apiRes = await baseHandler.tryHandle(req);
      if (apiRes !== null) return apiRes;
      if (req.method.toUpperCase() !== "GET") {
        return new Response("Not Found", { status: 404 });
      }
      if (resolvedTemplate === undefined) {
        return new Response("Production bundle missing. Run build first.", {
          status: 503,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      const session = options.getSession ? await options.getSession(req) : undefined;
      const extra = options.getExtra ? await options.getExtra(req) : (undefined as TExtra);
      return ssrRenderer.toResponse(baseHandler.server, req, resolvedTemplate, {
        ...(session !== undefined ? { session } : {}),
        ...(extra !== undefined ? { extra } : {}),
        stream,
      });
    };
  }

  const nodeMiddleware = toNodeHandler(effectiveHandler, options.nodeHandlerOptions);
  const requestedPort = options.port ?? resolveDefaultPort();
  const requestedHost = options.host ?? "0.0.0.0";
  const handleSignals = options.handleSignals ?? true;

  const server = createServer((req, res) => {
    if (staticHandler && staticHandler.serve(req, res)) {
      return;
    }
    nodeMiddleware(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(requestedPort, requestedHost);
  });

  const addr = server.address();
  const boundPort =
    addr !== null && typeof addr === "object" ? addr.port : requestedPort;
  const boundHost =
    addr !== null && typeof addr === "object" && addr.address
      ? addr.address
      : requestedHost;
  const displayHost = formatDisplayHost(boundHost);
  const url = `http://${displayHost}:${boundPort}`;

  let closePromise: Promise<void> | undefined;
  const onSignal = () => {
    void close();
  };

  const close = (): Promise<void> => {
    if (closePromise) return closePromise;

    closePromise = (async () => {
      if (handleSignals) {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      }

      let firstError: unknown;

      try {
        await closeHandlerIfSupported(options.handler);
      } catch (err) {
        firstError ??= err;
      }

      try {
        await new Promise<void>((resolve, reject) => {
          if (!server.listening) {
            resolve();
            return;
          }
          server.close((err) => {
            if (
              err &&
              (err as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING"
            ) {
              reject(err);
            } else {
              resolve();
            }
          });
          server.closeIdleConnections?.();
        });
      } catch (err) {
        firstError ??= err;
      }

      try {
        await options.onClose?.();
      } catch (err) {
        firstError ??= err;
      }

      if (firstError !== undefined) {
        throw firstError;
      }
    })();

    return closePromise;
  };

  if (handleSignals) {
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  }

  return {
    server,
    port: boundPort,
    host: boundHost,
    url,
    close,
  };
}
