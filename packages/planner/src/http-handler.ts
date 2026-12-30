/**
 * Unified Web Standard HTTP handler (`createUivmHandler`) and zero-dependency
 * Node.js middleware adapter (`toNodeHandler`) for `@doeixd/uivm/server`.
 *
 * Keeps `@doeixd/uivm/server` 100% runtime-agnostic (Node, Bun, Deno, Edge,
 * Cloudflare Workers, Hono, Vite) with ZERO `node:http` / `node:fs` imports.
 */
import {
  createFormHandler,
  safeRedirectUrl,
  type FormHandler,
  type FormHandlerOptions,
} from "./form.js";
import type { RouterDefinition } from "./router.js";
import type { IvmServer } from "./server.js";
import {
  createSseTransportHandler,
  resolveCorsHeaders,
  type CorsConfig,
  type SseTransportHandler,
  type SseTransportHandlerOptions,
} from "./transport.js";

// ---------------------------------------------------------------------------
// Unified Web Standard HTTP Handler (`createUivmHandler`)
// ---------------------------------------------------------------------------

export type RouteKind = "form" | "ssr" | "ssr-html";

export interface RouteMiddlewareContext {
  readonly request: Request;
  readonly kind: RouteKind;
  readonly pathname: string;
  readonly session: unknown;
}

export type RouteMiddlewareNext = () => Response | Promise<Response>;

export type RouteMiddleware = (
  ctx: RouteMiddlewareContext,
  next: RouteMiddlewareNext,
) => Response | Promise<Response>;

export interface UivmCustomRoute {
  readonly method?: string | readonly string[];
  readonly path: string | RegExp;
  readonly handle: (
    req: Request,
    ctx: { readonly server: IvmServer; readonly session: unknown },
  ) => Response | Promise<Response>;
}

export interface UivmHandlerOptions {
  readonly server: IvmServer;
  /**
   * Optional existing `SseTransportHandler`, or `SseTransportHandlerOptions` to
   * auto-create and attach via `server.attachTransport(...)`. Defaults to `{}`.
   */
  readonly sse?: SseTransportHandler | SseTransportHandlerOptions;
  /** Base API prefix. Defaults to `"/api/uivm"`. */
  readonly basePath?: string;
  /** Optional router definition enabling `GET ${basePath}/ssr?path=...` JSON snapshots. */
  readonly router?: RouterDefinition<any>;
  /** Optional progressive form handler or inline `forms` map (auto-mounted at `${basePath}/form/*`). */
  readonly forms?: FormHandler | FormHandlerOptions["forms"];
  /** Optional SSR page responder (mounted for GET HTML requests when `ssr` is provided). */
  readonly ssr?: (
    req: Request,
    ctx: { readonly server: IvmServer; readonly session: unknown },
  ) => Response | Promise<Response>;
  /** Session extractor shared across `/ssr`, `/form/*`, custom `routes`, and `ssr`. */
  readonly getSession?: (req: Request) => unknown | Promise<unknown>;
  /** Optional CORS configuration (`true` -> `"*"`, explicit origin string, or `CorsOptions`). */
  readonly cors?: CorsConfig;
  /** Optional small app-specific HTTP routes (matched in order before `ssr`). */
  readonly routes?: readonly UivmCustomRoute[];
  /** Optional middleware pipeline for `/form/*`, `/ssr` JSON, and HTML `ssr` routes (never buffers `GET /events`). */
  readonly routeMiddleware?: readonly RouteMiddleware[];
}

export interface UivmMatchRequestLike {
  readonly url?: string;
  readonly method?: string;
  readonly headers?: Headers | Readonly<Record<string, string | string[] | undefined>>;
}

export interface UivmHandler {
  readonly basePath: string;
  readonly server: IvmServer;
  readonly sse: SseTransportHandler;
  readonly forms?: FormHandler;
  /** Fast synchronous check whether this handler owns the request URL (ideal for Vite/Express `next()`). */
  matches(req: Request | UivmMatchRequestLike): boolean;
  /** Handles any matched Web Standard Request and returns a Response (or 404 if unmatched). */
  handle(req: Request): Promise<Response>;
  /** Handles a request, returning `null` if unmatched so middleware chains can fall through. */
  tryHandle(req: Request): Promise<Response | null>;
  /** Closes the SSE transport, detaches it from `server` (when attached by this handler), and cleans up timers/connections. */
  close(): void;
}

const STATIC_EXT_RE =
  /\.(?:js|mjs|cjs|ts|tsx|jsx|css|scss|less|map|json|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|eot|otf|wasm|mp4|webm|mp3|wav|ogg|pdf|txt|xml|webmanifest)$/i;

function isSseTransportHandler(value: unknown): value is SseTransportHandler {
  return (
    value !== null &&
    typeof value === "object" &&
    "serverTransport" in value &&
    typeof (value as SseTransportHandler).GET === "function" &&
    typeof (value as SseTransportHandler).POST === "function" &&
    typeof (value as SseTransportHandler).close === "function"
  );
}

function isFormHandler(value: unknown): value is FormHandler {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as FormHandler).basePath === "string" &&
    typeof (value as FormHandler).matches === "function" &&
    typeof (value as FormHandler).handle === "function"
  );
}

function extractPathname(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    return new URL(rawUrl, "http://uivm.local").pathname;
  } catch {
    return null;
  }
}

function readAcceptHeader(req: Request | UivmMatchRequestLike): string | null {
  const headers = req.headers;
  if (!headers) return null;
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get("accept");
  }
  const rec = headers as Record<string, string | string[] | undefined>;
  const raw = rec.accept ?? rec.Accept;
  if (Array.isArray(raw)) return raw.join(", ");
  return typeof raw === "string" ? raw : null;
}

function matchesRouteMethod(
  routeMethod: string | readonly string[] | undefined,
  method: string,
): boolean {
  if (routeMethod === undefined) return true;
  if (typeof routeMethod === "string") {
    return routeMethod === "*" || routeMethod.toUpperCase() === method;
  }
  return routeMethod.some((m) => m === "*" || m.toUpperCase() === method);
}

function matchesRoutePath(routePath: string | RegExp, pathname: string): boolean {
  if (typeof routePath === "string") return pathname === routePath;
  routePath.lastIndex = 0;
  return routePath.test(pathname);
}

function sanitizeRelativeSsrPath(raw: string | null): string {
  const safe = safeRedirectUrl(raw, "/");
  if (/^https?:\/\//i.test(safe) || !safe.startsWith("/")) {
    return "/";
  }
  return safe;
}

/**
 * Composes SSE (`/events`, `/control`), progressive forms (`/form/*`),
 * SSR dehydration JSON (`/ssr`), CORS preflight (`OPTIONS`), custom HTTP routes,
 * and optional HTML SSR rendering into a single Web Standard `Request -> Response` handler.
 */
export function createUivmHandler(options: UivmHandlerOptions): UivmHandler {
  const rawBase = (options.basePath ?? "/api/uivm").trim();
  const normalizedBase = rawBase === "/" ? "" : rawBase.replace(/\/+$/, "");
  const basePath = normalizedBase || "/";

  const hasCors = Boolean(options.cors);
  if (
    options.cors &&
    typeof options.cors === "object" &&
    options.cors.credentials &&
    options.cors.origin === "*"
  ) {
    throw new TypeError('CORS credentials: true cannot be combined with wildcard "*" origin');
  }

  const getCorsHeaders = (req: Request): Record<string, string> =>
    resolveCorsHeaders(options.cors, req, "GET, POST, PUT, PATCH, DELETE, OPTIONS");

  let detachTransport: (() => void) | undefined;
  let sse: SseTransportHandler;
  if (isSseTransportHandler(options.sse)) {
    sse = options.sse;
  } else {
    sse = createSseTransportHandler({
      ...(options.cors !== undefined ? { cors: options.cors } : {}),
      ...(options.getSession ? { getSession: (req) => options.getSession!(req) } : {}),
      ...(options.sse ?? {}),
    });
    detachTransport = options.server.attachTransport(sse.serverTransport);
  }

  let builtInForms = false;
  let formHandler: FormHandler | undefined;
  if (options.forms) {
    if (isFormHandler(options.forms)) {
      formHandler = options.forms;
    } else {
      builtInForms = true;
      formHandler = createFormHandler(options.server, {
        basePath: `${normalizedBase}/form`,
        ...(options.getSession ? { getSession: options.getSession } : {}),
        forms: options.forms,
      });
    }
  }

  const eventsPath = `${normalizedBase}/events`;
  const controlPath = `${normalizedBase}/control`;
  const ssrPath = `${normalizedBase}/ssr`;
  const apiPrefix = normalizedBase ? `${normalizedBase}/` : "/";
  const formPrefix = formHandler ? `${formHandler.basePath.replace(/\/+$/, "")}/` : undefined;
  const customRoutes = options.routes ?? [];

  const withCors = (response: Response, req: Request): Response => {
    if (!hasCors) return response;
    const reqCorsHeaders = getCorsHeaders(req);
    if (Object.keys(reqCorsHeaders).length === 0) return response;
    const headers = new Headers(response.headers);
    for (const [k, v] of Object.entries(reqCorsHeaders)) {
      if (k === "vary") {
        const existing = headers.get("vary");
        if (!existing) {
          headers.set("vary", v);
        } else if (!existing.toLowerCase().split(",").map((s) => s.trim()).includes(v.toLowerCase())) {
          headers.set("vary", `${existing}, ${v}`);
        }
      } else if (!headers.has(k)) {
        headers.set(k, v);
      }
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };

  const isSsrEligible = (req: Request | UivmMatchRequestLike, method: string, pathname: string): boolean => {
    if (!options.ssr) return false;
    if (method !== "GET") return false;
    if (pathname.startsWith("/@") || pathname.startsWith("/__vite")) return false;
    if (normalizedBase && (pathname === normalizedBase || pathname.startsWith(apiPrefix))) {
      return false;
    }
    const lastSeg = pathname.slice(pathname.lastIndexOf("/") + 1);
    if (STATIC_EXT_RE.test(lastSeg)) return false;
    const accept = readAcceptHeader(req);
    if (accept !== null && accept.trim() !== "") {
      const lower = accept.toLowerCase();
      if (!lower.includes("text/html") && !lower.includes("*/*")) {
        return false;
      }
    }
    return true;
  };

  const isPreflightPath = (pathname: string): boolean => {
    if (normalizedBase && (pathname === normalizedBase || pathname.startsWith(apiPrefix))) {
      return true;
    }
    if (pathname === eventsPath || pathname === controlPath || (options.router && pathname === ssrPath)) {
      return true;
    }
    if (formPrefix && pathname.startsWith(formPrefix)) {
      return true;
    }
    return customRoutes.some((r) => matchesRoutePath(r.path, pathname));
  };

  const matches = (req: Request | UivmMatchRequestLike): boolean => {
    const pathname = extractPathname(req.url);
    if (pathname === null) return false;
    const method = (req.method ?? "GET").toUpperCase();

    if (method === "OPTIONS" && hasCors && isPreflightPath(pathname)) {
      return true;
    }
    if (method === "GET" && pathname === eventsPath) {
      return true;
    }
    if (method === "POST" && pathname === controlPath) {
      return true;
    }
    if (method === "POST" && formPrefix && pathname.startsWith(formPrefix)) {
      return true;
    }
    if (method === "GET" && options.router && pathname === ssrPath) {
      return true;
    }
    for (const route of customRoutes) {
      if (matchesRouteMethod(route.method, method) && matchesRoutePath(route.path, pathname)) {
        return true;
      }
    }
    if (isSsrEligible(req, method, pathname)) {
      return true;
    }
    return false;
  };

  const routeMiddleware = options.routeMiddleware;

  const runWithRouteMiddleware = async (
    req: Request,
    kind: RouteKind,
    pathname: string,
    session: unknown,
    handler: () => Response | Promise<Response>,
  ): Promise<Response> => {
    if (!routeMiddleware || routeMiddleware.length === 0) {
      return await handler();
    }
    const ctx: RouteMiddlewareContext = {
      request: req,
      kind,
      pathname,
      session,
    };
    const dispatch = (index: number): Promise<Response> => {
      if (index >= routeMiddleware.length) {
        return Promise.resolve().then(handler);
      }
      let called = false;
      const mw = routeMiddleware[index]!;
      return Promise.resolve().then(() =>
        mw(ctx, () => {
          if (called) {
            throw new Error("Route middleware called next() multiple times");
          }
          called = true;
          return dispatch(index + 1);
        }),
      );
    };
    return await dispatch(0);
  };

  const serviceUnavailable = (req: Request): Response =>
    new Response("Service Unavailable", {
      status: 503,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        ...getCorsHeaders(req),
      },
    });

  const tryHandle = async (req: Request): Promise<Response | null> => {
    const pathname = extractPathname(req.url);
    if (pathname === null) return null;
    const method = req.method.toUpperCase();

    if (method === "OPTIONS" && hasCors && isPreflightPath(pathname)) {
      return new Response(null, { status: 204, headers: getCorsHeaders(req) });
    }

    if (method === "GET" && pathname === eventsPath) {
      if (options.server.closed) return serviceUnavailable(req);
      return withCors(sse.GET(req), req);
    }

    if (method === "POST" && pathname === controlPath) {
      if (options.server.closed) return serviceUnavailable(req);
      return withCors(await sse.POST(req), req);
    }

    if (method === "POST" && formHandler && formPrefix && pathname.startsWith(formPrefix)) {
      if (options.server.closed) return serviceUnavailable(req);
      const session =
        routeMiddleware && routeMiddleware.length > 0 && options.getSession
          ? await options.getSession(req)
          : undefined;
      return withCors(
        await runWithRouteMiddleware(req, "form", pathname, session, () =>
          builtInForms && routeMiddleware?.length ? formHandler!.handle(req, { session }) : formHandler!.handle(req)),
        req,
      );
    }

    if (method === "GET" && options.router && pathname === ssrPath) {
      if (options.server.closed) return serviceUnavailable(req);
      const url = new URL(req.url, "http://uivm.local");
      const targetPath = sanitizeRelativeSsrPath(url.searchParams.get("path"));
      const session = options.getSession ? await options.getSession(req) : undefined;
      return withCors(
        await runWithRouteMiddleware(req, "ssr", pathname, session, () => {
          const snapshot = options.router!.dehydrate(options.server, targetPath, { session });
          return new Response(JSON.stringify(snapshot), {
            status: 200,
            headers: {
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
            },
          });
        }),
        req,
      );
    }

    for (const route of customRoutes) {
      if (matchesRouteMethod(route.method, method) && matchesRoutePath(route.path, pathname)) {
        const session = options.getSession ? await options.getSession(req) : undefined;
        const res = await route.handle(req, { server: options.server, session });
        return withCors(res, req);
      }
    }

    if (options.ssr && isSsrEligible(req, method, pathname)) {
      const session = options.getSession ? await options.getSession(req) : undefined;
      return await runWithRouteMiddleware(req, "ssr-html", pathname, session, () =>
        options.ssr!(req, { server: options.server, session }),
      );
    }

    return null;
  };

  const handle = async (req: Request): Promise<Response> => {
    const matched = await tryHandle(req);
    if (matched !== null) return matched;
    return new Response("Not Found", {
      status: 404,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        ...getCorsHeaders(req),
      },
    });
  };

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try {
      detachTransport?.();
    } catch {
      /* ignore */
    }
    try {
      sse.close();
    } catch {
      /* ignore */
    }
  };

  return {
    basePath,
    server: options.server,
    sse,
    ...(formHandler ? { forms: formHandler } : {}),
    matches,
    handle,
    tryHandle,
    close,
  };
}

// ---------------------------------------------------------------------------
// Zero-dependency Node.js Adapter (`toNodeHandler`)
// ---------------------------------------------------------------------------

export interface NodeIncomingMessageLike {
  readonly method?: string;
  readonly url?: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly socket?: { readonly encrypted?: boolean } | object | null;
  on(event: string, listener: (...args: any[]) => void): any;
  off?(event: string, listener: (...args: any[]) => void): any;
  removeListener?(event: string, listener: (...args: any[]) => void): any;
}

export interface NodeServerResponseLike {
  statusCode: number;
  writableEnded?: boolean;
  destroyed?: boolean;
  setHeader(name: string, value: string | number | readonly string[]): any;
  writeHead?(statusCode: number, headers?: Record<string, any>): any;
  flushHeaders?(): void;
  write(chunk: Uint8Array | string): boolean;
  end(chunk?: Uint8Array | string): any;
  once(event: string, listener: (...args: any[]) => void): any;
  on(event: string, listener: (...args: any[]) => void): any;
  off?(event: string, listener: (...args: any[]) => void): any;
  removeListener?(event: string, listener: (...args: any[]) => void): any;
}

export interface ToNodeHandlerOptions {
  /** Max buffered request body bytes for non-streaming methods. Defaults to 2 MiB (2_097_152). */
  readonly maxBodyBytes?: number;
  /** Trust `x-forwarded-proto` / `x-forwarded-host` headers when constructing `Request.url`. Defaults to `false`. */
  readonly trustProxy?: boolean;
  /** Optional custom error reporter. */
  readonly onError?: (
    err: unknown,
    req: NodeIncomingMessageLike,
    res: NodeServerResponseLike,
  ) => void;
}

export type NodeMiddleware = (
  req: NodeIncomingMessageLike,
  res: NodeServerResponseLike,
  next?: (err?: unknown) => void,
) => void;

class PayloadTooLargeError extends Error {
  constructor() {
    super("Payload Too Large");
    this.name = "PayloadTooLargeError";
  }
}

function isUivmHandler(value: unknown): value is UivmHandler {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as UivmHandler).matches === "function" &&
    typeof (value as UivmHandler).tryHandle === "function"
  );
}

function removeEventListenerCompat(
  emitter: { off?(e: string, fn: (...args: any[]) => void): any; removeListener?(e: string, fn: (...args: any[]) => void): any },
  event: string,
  listener: (...args: any[]) => void,
): void {
  if (typeof emitter.off === "function") {
    emitter.off(event, listener);
  } else if (typeof emitter.removeListener === "function") {
    emitter.removeListener(event, listener);
  }
}

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function buildRequestUrl(req: NodeIncomingMessageLike, trustProxy: boolean): string {
  const encrypted = Boolean((req.socket as { readonly encrypted?: boolean } | null | undefined)?.encrypted);
  let proto = encrypted ? "https" : "http";
  let host = firstHeaderValue(req.headers.host)?.trim() || "localhost";

  if (trustProxy) {
    const forwardedProto = firstHeaderValue(req.headers["x-forwarded-proto"])
      ?.split(",")[0]
      ?.trim()
      .toLowerCase();
    if (forwardedProto === "http" || forwardedProto === "https") {
      proto = forwardedProto;
    }
    const forwardedHost = firstHeaderValue(req.headers["x-forwarded-host"])
      ?.split(",")[0]
      ?.trim();
    if (forwardedHost) {
      host = forwardedHost;
    }
  }

  const rawUrl = req.url ?? "/";
  try {
    return new URL(rawUrl, `${proto}://${host}`).toString();
  } catch {
    return new URL(rawUrl.startsWith("/") ? rawUrl : "/", `${proto}://localhost`).toString();
  }
}

function buildWebHeaders(nodeHeaders: Record<string, string | string[] | undefined>): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(nodeHeaders)) {
    if (value === undefined) continue;
    try {
      if (Array.isArray(value)) {
        for (const item of value) headers.append(key, item);
      } else {
        headers.set(key, value);
      }
    } catch {
      /* ignore malformed header */
    }
  }
  return headers;
}

function readNodeBody(
  req: NodeIncomingMessageLike,
  maxBodyBytes: number,
): Promise<Uint8Array> {
  const declaredLen = firstHeaderValue(req.headers["content-length"]);
  if (declaredLen && /^\d+$/.test(declaredLen.trim()) && Number(declaredLen.trim()) > maxBodyBytes) {
    return Promise.reject(new PayloadTooLargeError());
  }

  return new Promise<Uint8Array>((resolve, reject) => {
    const encoder = new TextEncoder();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      removeEventListenerCompat(req, "data", onData);
      removeEventListenerCompat(req, "end", onEnd);
      removeEventListenerCompat(req, "error", onError);
      removeEventListenerCompat(req, "aborted", onAborted);
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onData = (chunk: Uint8Array | string) => {
      if (settled) return;
      const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
      total += bytes.byteLength;
      if (total > maxBodyBytes) {
        fail(new PayloadTooLargeError());
        return;
      }
      chunks.push(bytes);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (chunks.length === 0) {
        resolve(new Uint8Array(0));
        return;
      }
      if (chunks.length === 1) {
        resolve(chunks[0]!);
        return;
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }
      resolve(merged);
    };

    const onError = (err: unknown) => fail(err);
    const onAborted = () => fail(new Error("Request aborted"));

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

function waitForDrainOrClose(
  res: NodeServerResponseLike,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted || res.writableEnded || res.destroyed) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      removeEventListenerCompat(res, "drain", finish);
      removeEventListenerCompat(res, "close", finish);
      removeEventListenerCompat(res, "error", finish);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    res.once("drain", finish);
    res.once("close", finish);
    res.once("error", finish);
    signal.addEventListener("abort", finish, { once: true });
  });
}

/**
 * Adapts a `UivmHandler` (or any Web Standard `(Request) => Response | null`)
 * to a Node.js `(req, res, next?)` request listener / Connect / Vite middleware
 * with ZERO `node:http` runtime dependency.
 */
export function toNodeHandler(
  handler:
    | UivmHandler
    | ((req: Request) => Response | null | Promise<Response | null>),
  options?: ToNodeHandlerOptions,
): NodeMiddleware {
  const maxBodyBytes = Math.max(0, options?.maxBodyBytes ?? 2_097_152);
  const trustProxy = options?.trustProxy ?? false;
  const uivmHandler = isUivmHandler(handler) ? handler : undefined;

  return (req, res, next) => {
    if (uivmHandler && next && !uivmHandler.matches(req)) {
      next();
      return;
    }

    const ac = new AbortController();
    const onAborted = () => {
      if (!ac.signal.aborted) ac.abort();
    };
    const onResClose = () => {
      if (!res.writableEnded && !ac.signal.aborted) ac.abort();
    };
    req.on("aborted", onAborted);
    res.on("close", onResClose);

    const detachAbortListeners = () => {
      removeEventListenerCompat(req, "aborted", onAborted);
      removeEventListenerCompat(res, "close", onResClose);
    };

    const run = async () => {
      try {
        const method = (req.method ?? "GET").toUpperCase();
        const url = buildRequestUrl(req, trustProxy);
        const headers = buildWebHeaders(req.headers);

        let body: Uint8Array | undefined;
        if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
          try {
            body = await readNodeBody(req, maxBodyBytes);
          } catch (err) {
            if (err instanceof PayloadTooLargeError) {
              if (!res.writableEnded && !res.destroyed) {
                res.statusCode = 413;
                res.setHeader("content-type", "text/plain; charset=utf-8");
                res.end("Payload Too Large");
              }
              return;
            }
            if (ac.signal.aborted) return;
            throw err;
          }
        }

        const webReq = new Request(url, {
          method,
          headers,
          signal: ac.signal,
          ...(body !== undefined ? { body: body as BodyInit } : {}),
        });

        const response = uivmHandler
          ? await uivmHandler.tryHandle(webReq)
          : await (handler as (r: Request) => Response | null | Promise<Response | null>)(webReq);

        if (response === null) {
          if (next) {
            detachAbortListeners();
            next();
            return;
          }
          if (!res.writableEnded && !res.destroyed) {
            res.statusCode = 404;
            res.setHeader("content-type", "text/plain; charset=utf-8");
            res.end("Not Found");
          }
          return;
        }

        if (res.writableEnded || res.destroyed) {
          try {
            await response.body?.cancel();
          } catch {
            /* ignore */
          }
          return;
        }

        res.statusCode = response.status;

        const headersObj = response.headers as Headers & { getSetCookie?: () => string[] };
        const setCookies =
          typeof headersObj.getSetCookie === "function" ? headersObj.getSetCookie() : [];

        response.headers.forEach((value, key) => {
          if (key.toLowerCase() === "set-cookie") return;
          res.setHeader(key, value);
        });
        if (setCookies.length > 0) {
          res.setHeader("set-cookie", setCookies.length === 1 ? setCookies[0]! : setCookies);
        } else {
          const singleCookie = response.headers.get("set-cookie");
          if (singleCookie !== null) {
            res.setHeader("set-cookie", singleCookie);
          }
        }

        const contentType = response.headers.get("content-type") ?? "";
        if (contentType.includes("text/event-stream")) {
          if (typeof res.flushHeaders === "function") {
            res.flushHeaders();
          } else if (typeof res.writeHead === "function") {
            res.writeHead(response.status);
          }
        }

        if (!response.body || method === "HEAD") {
          try {
            await response.body?.cancel();
          } catch {
            /* ignore */
          }
          if (!res.writableEnded && !res.destroyed) {
            res.end();
          }
          return;
        }

        const reader = response.body.getReader();
        const onDisconnect = () => {
          reader.cancel().catch(() => {});
        };
        if (ac.signal.aborted) {
          onDisconnect();
        } else {
          ac.signal.addEventListener("abort", onDisconnect, { once: true });
        }

        try {
          while (true) {
            if (ac.signal.aborted || res.writableEnded || res.destroyed) {
              await reader.cancel().catch(() => {});
              break;
            }
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              if (res.writableEnded || res.destroyed) {
                await reader.cancel().catch(() => {});
                break;
              }
              const ok = res.write(value);
              if (!ok) {
                await waitForDrainOrClose(res, ac.signal);
              }
            }
          }
        } finally {
          ac.signal.removeEventListener("abort", onDisconnect);
          try {
            reader.releaseLock();
          } catch {
            /* ignore */
          }
          if (!res.writableEnded && !res.destroyed) {
            res.end();
          }
        }
      } catch (err) {
        if (options?.onError) {
          options.onError(err, req, res);
        }
        if (!res.writableEnded && !res.destroyed) {
          res.statusCode = 500;
          res.setHeader("content-type", "text/plain; charset=utf-8");
          res.end("Internal Server Error");
        }
      } finally {
        detachAbortListeners();
      }
    };

    void run();
  };
}
