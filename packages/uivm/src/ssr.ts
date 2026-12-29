import {
  mergeHeadDescriptors,
  renderHeadToHtml,
  renderToHtmlWithHead,
  type HeadDescriptor,
} from "@doeixd/uivm-dom/ssr";
import {
  createMemoryUrlAdapter,
  hydrateClient,
  safeRedirectUrl,
  type ConfirmedSnapshot,
  type IvmClient,
  type IvmServer,
  type Transport,
  type ViewDef,
} from "@doeixd/uivm-planner";
import type { IvmRouter, RouteMatch, RouterDefinition } from "@doeixd/uivm-planner/router";

export {
  createSsrDocument,
  escapeAttr,
  escapeHtml,
  mergeHeadDescriptors,
  renderHeadToHtml,
  renderToHtml,
  renderToHtmlStream,
  renderToHtmlWithHead,
  type HeadDescriptor,
  type HeadLinkTag,
  type HeadMetaTag,
  type HtmlStreamShell,
  type RenderStreamOptions,
  type RenderToHtmlOptions,
  type RenderToHtmlWithHeadResult,
  type SsrDocument,
} from "@doeixd/uivm-dom/ssr";

// ---------------------------------------------------------------------------
// One-Call Fullstack SSR Renderer (`createSsrRenderer`)
// ---------------------------------------------------------------------------

export interface SsrTemplateMarkers {
  /** Marker replaced with rendered `<title>/<meta>/<link>` tags. Defaults to `"<!--uivm-ssr-head-->"`. */
  readonly head?: string;
  /** Marker replaced with rendered app HTML inside `<div id="app">`. Defaults to `"<!--uivm-ssr-html-->"`. */
  readonly html?: string;
  /** Marker replaced with `<script>window["__UIVM_SSR__"]=...</script>`. Defaults to `"<!--uivm-ssr-->"`. */
  readonly script?: string;
}

export interface CreateSsrRendererOptions<
  TClient extends IvmClient = IvmClient,
  TRouter extends IvmRouter<any> = IvmRouter<any>,
  TExtra = undefined,
> {
  /** Database handle (`createDb(...)`) used to create isolated per-request SSR clients. */
  readonly db: { createClient(opts: any): TClient };
  /** Client-capable `RouterDefinition` (typically `sharedRouterDef.withSurfaces(...)`). */
  readonly router: RouterDefinition<any>;
  /** Renders the root DOM node (identical function passed to `hydrate("#app", ...)` on the browser). */
  readonly renderApp: (ctx: {
    readonly client: TClient;
    readonly router: TRouter;
    readonly extra: TExtra;
    readonly session: unknown;
    readonly url: string;
  }) => Node;
  /** Views registered on the SSR client. Defaults to `router.views`. */
  readonly views?: readonly ViewDef<any, any>[];
  /** Optional hook to seed local singletons/state on the SSR client before rendering. */
  readonly onClient?: (ctx: {
    readonly client: TClient;
    readonly router: TRouter;
    readonly extra: TExtra;
    readonly session: unknown;
    readonly match: RouteMatch<any>;
    readonly url: string;
  }) => void;
  /** Global window variable for hydration payload. Defaults to `"__UIVM_SSR__"`. */
  readonly globalKey?: string;
  /** Optional `data-theme` attribute for virtual SSR `documentElement`. */
  readonly theme?:
    | string
    | ((ctx: { readonly extra: TExtra; readonly session: unknown }) => string | undefined);
  /** Custom HTML template comment markers. */
  readonly markers?: SsrTemplateMarkers;
}

export type SsrRenderResult<TExtra = undefined> =
  | {
      readonly kind: "redirect";
      readonly status: 301 | 302 | 303 | 307 | 308;
      readonly location: string;
    }
  | {
      readonly kind: "ok" | "notFound";
      readonly status: 200 | 404;
      readonly html: string;
      readonly head: HeadDescriptor;
      readonly headHtml: string;
      readonly snapshot: ConfirmedSnapshot;
      readonly scriptTag: string;
      readonly extra: TExtra;
    };

export interface SsrRenderer<TExtra = undefined> {
  /** Resolves guards/redirects, dehydrates cuts, renders HTML + `<head>`, and disposes cleanly. */
  render(
    server: IvmServer,
    urlOrPath: string,
    opts?: {
      readonly session?: unknown;
      readonly signal?: AbortSignal;
      readonly extra?: TExtra;
    },
  ): Promise<SsrRenderResult<TExtra>>;

  /** Safely injects `{ headHtml, html, scriptTag }` into an HTML shell template. */
  injectTemplate(
    templateHtml: string,
    result: Extract<SsrRenderResult<TExtra>, { kind: "ok" | "notFound" }>,
  ): string;

  /**
   * Produces a full Web Standard `Response` (301/302 redirect, or 200/404 HTML —
   * buffered or streamed when `stream: true`) ready for `createUivmHandler({ ssr })` or any server.
   */
  toResponse(
    server: IvmServer,
    reqOrUrl: Request | string,
    templateHtml: string,
    opts?: {
      readonly session?: unknown;
      readonly extra?: TExtra;
      readonly stream?: boolean;
      readonly headers?: Record<string, string>;
    },
  ): Promise<Response>;
}

const VALID_GLOBAL_KEY_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function serializeSsrScript(globalKey: string, payload: unknown): string {
  if (!VALID_GLOBAL_KEY_RE.test(globalKey)) {
    throw new TypeError(`Invalid SSR globalKey: ${globalKey}`);
  }
  const json = JSON.stringify(payload)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  return `<script>window[${JSON.stringify(globalKey)}]=${json};</script>`;
}

function toPathAndSearch(urlOrPath: string): string {
  try {
    const parsed = new URL(urlOrPath, "http://uivm.local");
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return "/";
  }
}

const NOOP_TRANSPORT: Transport = {
  send() {},
  onMessage() {
    return () => {};
  },
  status: "open",
};

/**
 * Creates a reusable, isolated per-request SSR renderer that orchestrates
 * `router.resolve()`, confirmed snapshot hydration, `<head>` merging, XSS-safe
 * hydration script serialization, template splicing, and deterministic cleanup.
 */
export function createSsrRenderer<
  TClient extends IvmClient = IvmClient,
  TRouter extends IvmRouter<any> = IvmRouter<any>,
  TExtra = undefined,
>(options: CreateSsrRendererOptions<TClient, TRouter, TExtra>): SsrRenderer<TExtra> {
  const globalKey = options.globalKey ?? "__UIVM_SSR__";
  if (!VALID_GLOBAL_KEY_RE.test(globalKey)) {
    throw new TypeError(`Invalid SSR globalKey: ${globalKey}`);
  }

  const headMarker = options.markers?.head ?? "<!--uivm-ssr-head-->";
  const htmlMarker = options.markers?.html ?? "<!--uivm-ssr-html-->";
  const scriptMarker = options.markers?.script ?? "<!--uivm-ssr-->";

  const injectTemplate = (
    templateHtml: string,
    result: Extract<SsrRenderResult<TExtra>, { kind: "ok" | "notFound" }>,
  ): string => {
    let out = templateHtml;
    if (headMarker) out = out.replace(headMarker, () => result.headHtml);
    if (htmlMarker) out = out.replace(htmlMarker, () => result.html);
    if (scriptMarker) out = out.replace(scriptMarker, () => result.scriptTag);
    return out;
  };

  const renderResolvedAsync = async (
    resolved: {
      readonly kind: "ok" | "notFound";
      readonly status: 200 | 404;
      readonly match: RouteMatch<any>;
      readonly snapshot: ConfirmedSnapshot;
      readonly head: HeadDescriptor;
    },
    fullPath: string,
    session: unknown,
    extra: TExtra,
    onCleanupRegister?: (cleanup: () => Promise<void>) => void,
  ): Promise<Extract<SsrRenderResult<TExtra>, { kind: "ok" | "notFound" }>> => {
    let ssrClient: TClient | undefined;
    let ssrRouter: TRouter | undefined;
    let cleanupPromise: Promise<void> | undefined;

    const cleanup = (): Promise<void> => {
      if (!cleanupPromise) {
        cleanupPromise = (async () => {
          try {
            ssrRouter?.dispose();
          } catch {
            /* ignore */
          }
          if (ssrClient) {
            if (typeof ssrClient.disposeAsync === "function") {
              await ssrClient.disposeAsync();
            } else {
              ssrClient.dispose();
            }
          }
        })();
      }
      return cleanupPromise;
    };

    onCleanupRegister?.(cleanup);

    try {
      ssrClient = options.db.createClient({
        transport: NOOP_TRANSPORT,
        views: options.views ?? options.router.views,
        persist: false,
        broadcast: false,
      });
      hydrateClient(ssrClient, resolved.snapshot);
      const adapterUrl = resolved.match.url || fullPath;
      const adapter = createMemoryUrlAdapter(adapterUrl);
      ssrRouter = options.router.createClientRouter(ssrClient, { adapter }) as TRouter;

      options.onClient?.({
        client: ssrClient,
        router: ssrRouter,
        extra,
        session,
        match: resolved.match,
        url: fullPath,
      });

      const resolvedTheme =
        typeof options.theme === "function"
          ? options.theme({ extra, session })
          : options.theme;

      const rendered = renderToHtmlWithHead(
        () =>
          options.renderApp({
            client: ssrClient!,
            router: ssrRouter!,
            extra,
            session,
            url: fullPath,
          }),
        resolvedTheme ? { theme: resolvedTheme } : undefined,
      );

      const routeHeadForMerge: HeadDescriptor =
        rendered.head.title === undefined &&
        resolved.head.title !== undefined &&
        resolved.head.titleTemplate !== undefined
          ? {
              title: resolved.head.title,
              ...(resolved.head.meta ? { meta: resolved.head.meta } : {}),
              ...(resolved.head.links ? { links: resolved.head.links } : {}),
            }
          : resolved.head;
      const head = mergeHeadDescriptors([routeHeadForMerge, rendered.head]);
      const headHtml = renderHeadToHtml(head);
      const payload =
        extra !== undefined
          ? { snapshot: resolved.snapshot, extra }
          : { snapshot: resolved.snapshot };
      const scriptTag = serializeSsrScript(globalKey, payload);

      return {
        kind: resolved.kind,
        status: resolved.status,
        html: rendered.html,
        head,
        headHtml,
        snapshot: resolved.snapshot,
        scriptTag,
        extra,
      };
    } finally {
      await cleanup();
    }
  };

  const render: SsrRenderer<TExtra>["render"] = async (server, urlOrPath, opts) => {
    const fullPath = toPathAndSearch(urlOrPath);
    const resolved = await options.router.resolve(server, fullPath, {
      ...(opts?.session !== undefined ? { session: opts.session } : {}),
      ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
    });

    if (resolved.kind === "redirect") {
      return {
        kind: "redirect",
        status: resolved.status,
        location: safeRedirectUrl(resolved.location, "/"),
      };
    }

    return renderResolvedAsync(
      resolved,
      fullPath,
      opts?.session,
      opts?.extra as TExtra,
    );
  };

  const toResponse: SsrRenderer<TExtra>["toResponse"] = async (
    server,
    reqOrUrl,
    templateHtml,
    opts,
  ) => {
    const urlOrPath = typeof reqOrUrl === "string" ? reqOrUrl : reqOrUrl.url;
    const signal = typeof reqOrUrl === "string" ? undefined : reqOrUrl.signal;
    const fullPath = toPathAndSearch(urlOrPath);

    if (!opts?.stream) {
      const result = await render(server, fullPath, {
        ...(opts?.session !== undefined ? { session: opts.session } : {}),
        ...(signal !== undefined ? { signal } : {}),
        ...(opts?.extra !== undefined ? { extra: opts.extra } : {}),
      });
      if (result.kind === "redirect") {
        return new Response(null, {
          status: result.status,
          headers: {
            location: result.location,
            ...opts?.headers,
          },
        });
      }
      const html = injectTemplate(templateHtml, result);
      return new Response(html, {
        status: result.status,
        headers: {
          "content-type": "text/html; charset=utf-8",
          ...opts?.headers,
        },
      });
    }

    // Streaming mode: resolve guards/redirects first so HTTP status & Location are exact
    const resolved = await options.router.resolve(server, fullPath, {
      ...(opts?.session !== undefined ? { session: opts.session } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });

    if (resolved.kind === "redirect") {
      return new Response(null, {
        status: resolved.status,
        headers: {
          location: safeRedirectUrl(resolved.location, "/"),
          ...opts?.headers,
        },
      });
    }

    const encoder = new TextEncoder();
    let activeCleanup: (() => Promise<void>) | undefined;

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          if (signal?.aborted) {
            controller.close();
            return;
          }
          const result = await renderResolvedAsync(
            resolved,
            fullPath,
            opts?.session,
            opts?.extra as TExtra,
            (fn) => {
              activeCleanup = fn;
            },
          );

          const htmlIdx = htmlMarker ? templateHtml.indexOf(htmlMarker) : -1;
          if (htmlIdx >= 0) {
            let before = templateHtml.slice(0, htmlIdx);
            let after = templateHtml.slice(htmlIdx + htmlMarker.length);
            if (headMarker) {
              before = before.replace(headMarker, () => result.headHtml);
              after = after.replace(headMarker, () => result.headHtml);
            }
            if (scriptMarker) {
              before = before.replace(scriptMarker, () => result.scriptTag);
              after = after.replace(scriptMarker, () => result.scriptTag);
            }
            if (before.length > 0) controller.enqueue(encoder.encode(before));
            if (result.html.length > 0) controller.enqueue(encoder.encode(result.html));
            if (after.length > 0) controller.enqueue(encoder.encode(after));
          } else {
            const fullHtml = injectTemplate(templateHtml, result);
            controller.enqueue(encoder.encode(fullHtml));
          }
          controller.close();
        } catch (err) {
          controller.error(err);
        } finally {
          const fn = activeCleanup;
          activeCleanup = undefined;
          await fn?.();
        }
      },
      async cancel() {
        const fn = activeCleanup;
        activeCleanup = undefined;
        await fn?.();
      },
    });

    return new Response(stream, {
      status: resolved.status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        ...opts?.headers,
      },
    });
  };

  return {
    render,
    injectTemplate,
    toResponse,
  };
}
