/**
 * SolidJS 2.0 DOM integration for `@doeixd/uivm/router`:
 * - `mountRouterOutlet`: nested layout + atomic off-DOM swap + BFCache parking + scroll restoration
 * - `routerLink`: type-safe `<a href>` attributes with SPA click interception & intent prefetching
 */
import {
  createSignal,
  flush,
  getOwner,
  onCleanup,
  runWithOwner,
  untrack,
  type Accessor,
} from "solid-js";
import {
  h,
  mountSurface,
  runDomEffect,
  type AttrDescriptor,
  type AttrsInput,
  type SurfaceLike,
  type SurfaceMountHandle,
} from "./index.js";

export interface RouterLayerLike {
  readonly id: string;
  readonly instanceKey: string;
  readonly loaderKey?: string;
  readonly route: {
    readonly surface?: SurfaceLike<any, any>;
    readonly loader?: (...args: any[]) => any;
  };
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, unknown>>;
}

export interface RouterMatchLike {
  readonly id: string;
  readonly url: string;
  readonly pathname: string;
  readonly chain: readonly RouterLayerLike[];
}

export interface RouterLike {
  readonly client: unknown;
  readonly cache: {
    readonly parkMs: number;
    readonly maxParked: number;
    readonly restoreScroll: boolean;
  };
  current(): RouterMatchLike;
  params?(): Readonly<Record<string, string>>;
  query?(): Readonly<Record<string, unknown>>;
  subscribe(listener: (match: any) => void): () => void;
  onBeforeCommit?(listener: (next: any) => void): () => void;
  href(id: any, ...args: any[]): string;
  navigateUrl(url: string, options?: { readonly history?: "push" | "replace" }): void;
  isActive(id: any, params?: any): boolean;
  prefetchUrl(url: string): () => void;
  getLoaderState?(loaderKey: string): { readonly waiting?: boolean };
  subscribeLoader?(loaderKey: string, listener: () => void): () => void;
  savedScrollY(): number | undefined;
}

export interface RouterOutletOptions {
  /** Shared services passed to every mounted layout & page surface. */
  readonly services?: Record<string, unknown>;
  /** Override BFCache park duration (defaults to `router.cache.parkMs`). */
  readonly parkMs?: number;
}

export interface RouterOutletHandle {
  /** True when any active layout/page surface view has `waiting` entries. */
  readonly isTransitioning: Accessor<boolean>;
  /** Current reactive route match signal. */
  readonly match: Accessor<RouterMatchLike>;
  dispose(): void;
}

interface MountedLayer {
  readonly instanceKey: string;
  readonly loaderKey?: string;
  readonly container: Element;
  readonly childOutlet: HTMLElement;
  readonly handle: SurfaceMountHandle<any>;
  readonly disposeLoaderSub?: () => void;
}

/**
 * Mounts a nested `@doeixd/uivm/router` outlet into `container`:
 * - Diffs matched layout chains by `instanceKey` so parent layouts stay mounted
 *   with zero re-subscriptions across child transitions!
 * - Swaps changing layers off-DOM in one synchronous pass (zero blank frame!).
 * - Parks exited surfaces into `client.park()` BFCache (`parkMs`) for 0ms Back/Forward!
 * - Restores saved scroll positions on Back/Forward navigations.
 */
export function mountRouterOutlet(
  container: Element,
  router: RouterLike,
  options: RouterOutletOptions = {},
): RouterOutletHandle {
  const owner = getOwner();
  const [match, setMatch] = createSignal<RouterMatchLike>(untrack(() => router.current()), {
    equals: false,
  });
  const [isTransitioning, setTransitioning] = createSignal(false);
  const parkMs = options.parkMs ?? router.cache.parkMs;
  const maxParked = router.cache.maxParked;

  let mountedLayers: MountedLayer[] = [];
  let viewUnsubs: Array<() => void> = [];
  let disposed = false;

  const unsubBeforeCommit = router.onBeforeCommit?.((next: RouterMatchLike) => {
    if (disposed) return;
    const desired = next.chain.filter((l) => Boolean(l.route.surface));
    let keepCount = 0;
    while (
      keepCount < mountedLayers.length &&
      keepCount < desired.length &&
      mountedLayers[keepCount]!.instanceKey === desired[keepCount]!.instanceKey
    ) {
      keepCount++;
    }
    if (keepCount < mountedLayers.length) {
      unmountLayersFrom(keepCount, true);
    }
  });

  const unsubRouter = router.subscribe((next) => {
    if (disposed) return;
    runWithOwner(null, () => setMatch(next));
    if (getOwner() === null) flush();
  });

  const detachViewWatchers = () => {
    for (const unsub of viewUnsubs.splice(0)) {
      try {
        unsub();
      } catch {
        /* ignore */
      }
    }
  };

  const watchAllActiveViews = () => {
    detachViewWatchers();
    const streams: Array<{
      keys(): readonly string[];
      get(k: string): { waiting?: boolean } | undefined;
      subscribe(fn: () => void): () => void;
    }> = [];
    const loaderKeys: string[] = [];
    for (const layer of mountedLayers) {
      if (layer.loaderKey && router.getLoaderState) loaderKeys.push(layer.loaderKey);
      const views = (layer.handle.req as { views?: Record<string, { rows?: any }> } | undefined)?.views;
      if (!views) continue;
      for (const v of Object.values(views)) {
        if (v?.rows && typeof v.rows.subscribe === "function") streams.push(v.rows);
      }
    }
    let flushScheduled = false;
    const recompute = (scheduleFlush: boolean) => {
      if (disposed) return;
      let waiting = false;
      for (const lk of loaderKeys) {
        if (router.getLoaderState?.(lk)?.waiting) {
          waiting = true;
          break;
        }
      }
      if (!waiting) {
        for (const s of streams) {
          for (const k of s.keys()) {
            if (s.get(k)?.waiting) {
              waiting = true;
              break;
            }
          }
          if (waiting) break;
        }
      }
      runWithOwner(null, () => setTransitioning(waiting));
      if (scheduleFlush && !flushScheduled) {
        flushScheduled = true;
        queueMicrotask(() => {
          flushScheduled = false;
          if (!disposed) flush();
        });
      }
    };
    for (const s of streams) viewUnsubs.push(s.subscribe(() => recompute(true)));
    for (const lk of loaderKeys) {
      if (router.subscribeLoader) {
        viewUnsubs.push(router.subscribeLoader(lk, () => recompute(true)));
      }
    }
    recompute(false);
  };

  const unmountLayersFrom = (fromIndex: number, usePark: boolean) => {
    const removed = mountedLayers.splice(fromIndex);
    for (let i = removed.length - 1; i >= 0; i--) {
      const layer = removed[i]!;
      layer.disposeLoaderSub?.();
      layer.handle.unmount(usePark && parkMs > 0 ? { parkMs, maxParked } : undefined);
    }
  };

  runDomEffect(
    () => match(),
    (current) => {
      if (disposed) return;
      const desired = current.chain.filter((l) => Boolean(l.route.surface));

      // Find longest matching prefix of already-mounted layouts (keeps layouts alive!)
      let keepCount = 0;
      while (
        keepCount < mountedLayers.length &&
        keepCount < desired.length &&
        mountedLayers[keepCount]!.instanceKey === desired[keepCount]!.instanceKey
      ) {
        keepCount++;
      }

      if (keepCount === mountedLayers.length && keepCount === desired.length) {
        return;
      }

      // Mount new tail layers into an off-DOM staging tree BEFORE unmounting old tail!
      const targetParent =
        keepCount > 0 ? mountedLayers[keepCount - 1]!.childOutlet : container;
      const stageRoot = document.createElement("div");
      const newlyMounted: MountedLayer[] = [];

      let currentStageParent: Element = stageRoot;
      for (let i = keepCount; i < desired.length; i++) {
        const layerSpec = desired[i]!;
        const childOutlet = document.createElement("div");
        childOutlet.className = "uivm-route-outlet";

        // Reactive loaderData signal for parallel route `loader()` results
        const loaderKey = layerSpec.loaderKey;
        let loaderSub: (() => void) | undefined;
        let loaderData: Accessor<any> | undefined;
        if (loaderKey && router.getLoaderState && router.subscribeLoader) {
          const [lState, setLState] = createSignal(router.getLoaderState(loaderKey), {
            equals: false,
          });
          loaderData = lState;
          loaderSub = router.subscribeLoader(loaderKey, () => {
            if (disposed) return;
            runWithOwner(null, () => setLState(router.getLoaderState!(loaderKey)));
            queueMicrotask(() => {
              if (!disposed) flush();
            });
          });
        }

        const handle = runWithOwner(owner, () =>
          mountSurface(currentStageParent, layerSpec.route.surface!, router.client, {
            props: {
              child: childOutlet,
              params: layerSpec.params,
              query: layerSpec.query,
              routeId: layerSpec.id,
              ...(loaderData ? { loaderData } : {}),
            },
            ...(options.services ? { services: options.services } : {}),
          }),
        );
        newlyMounted.push({
          instanceKey: layerSpec.instanceKey,
          ...(loaderKey ? { loaderKey } : {}),
          container: currentStageParent,
          childOutlet,
          handle,
          ...(loaderSub ? { disposeLoaderSub: loaderSub } : {}),
        });
        currentStageParent = childOutlet;
      }

      // Atomically swap new DOM into `targetParent` and park previous tail cuts in BFCache!
      const fragment = document.createDocumentFragment();
      while (stageRoot.firstChild) fragment.appendChild(stageRoot.firstChild);

      unmountLayersFrom(keepCount, true);
      while (targetParent.firstChild) targetParent.removeChild(targetParent.firstChild);
      targetParent.appendChild(fragment);

      mountedLayers.push(...newlyMounted);
      watchAllActiveViews();

      // Restore saved scroll Y on Back/Forward (or reset to top on forward navigation)
      if (router.cache.restoreScroll && typeof window !== "undefined") {
        const saved = router.savedScrollY();
        if (saved !== undefined) {
          window.scrollTo({ top: saved, behavior: "instant" as ScrollBehavior });
        }
      }
    },
  );

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    unsubBeforeCommit?.();
    unsubRouter();
    detachViewWatchers();
    unmountLayersFrom(0, false);
  };
  if (owner) onCleanup(dispose);

  return { isTransitioning, match, dispose };
}

export interface DeclarativeRouterOutletOptions extends RouterOutletOptions {
  /** Optional attributes applied to the outlet wrapper element (defaults to `h.Class("route-outlet")`). */
  readonly attrs?: AttrsInput;
}

export interface DeclarativeRouterOutletHandle extends RouterOutletHandle {
  /** The host DOM element to place directly in an `h.*` tree. */
  readonly el: HTMLElement;
}

/**
 * Declarative companion to `mountRouterOutlet`: builds the outlet container,
 * mounts the nested router outlet into it, auto-disposes on owner cleanup,
 * and returns `{ el, isTransitioning, match, dispose }`.
 */
export function routerOutlet(
  router: RouterLike,
  options: DeclarativeRouterOutletOptions = {},
): DeclarativeRouterOutletHandle {
  const el = h.div(options.attrs ?? [h.Class("route-outlet")]);
  const handle = mountRouterOutlet(el, router, options);
  return {
    el,
    isTransitioning: handle.isTransitioning,
    match: handle.match,
    dispose: handle.dispose,
  };
}

export interface RouterLinkOptions {
  /** Prefetch strategy: `"intent"` prefetches on mouseenter & focusin (default); `"none"` disables. */
  readonly prefetch?: "intent" | "none";
  /** History update mode (defaults to `"push"`). */
  readonly history?: "push" | "replace";
  /** Optional CSS class automatically toggled when this link's route is active. */
  readonly activeClass?: string;
  /** Optional list of route IDs that also count as active for this link (e.g. `["issues", "issueDetail"]`). */
  readonly activeIds?: readonly string[];
}

type RouteRegEntry = {
  readonly params: Record<string, string>;
  readonly query: Record<string, unknown>;
};

type LinkParamsArgs<Entry extends RouteRegEntry> = keyof Entry["params"] extends never
  ? [params?: Entry["params"], query?: Partial<Entry["query"]>, options?: RouterLinkOptions]
  : [params: Entry["params"], query?: Partial<Entry["query"]>, options?: RouterLinkOptions];

/**
 * Returns type-safe `@doeixd/uivm/dom` attribute descriptors for an `<a href>` link:
 * - Compile-time route ID, required path params, and typed query inference from `defineRouter`
 * - Real `href` for native right-click, Ctrl/Cmd+click new tab, and accessibility
 * - SPA click interception for instant navigation
 * - Automatic intent prefetching (`mouseenter` / `focusin`) of the target route's cuts!
 */
export function routerLink<
  R extends RouterLike & { readonly __routes?: Record<string, RouteRegEntry> },
  Id extends keyof NonNullable<R["__routes"]> & string,
>(
  router: R,
  id: Id,
  ...args: LinkParamsArgs<NonNullable<R["__routes"]>[Id]>
): readonly AttrDescriptor[];
export function routerLink(
  router: RouterLike,
  hrefOrId: string,
  params?: Record<string, string>,
  query?: Record<string, unknown>,
  options?: RouterLinkOptions,
): readonly AttrDescriptor[];
export function routerLink(
  router: RouterLike,
  hrefOrId: string,
  params?: Record<string, string>,
  query?: Record<string, unknown>,
  options: RouterLinkOptions = {},
): readonly AttrDescriptor[] {
  const isRawUrl = hrefOrId.startsWith("/");
  const computeHref = () => (isRawUrl ? hrefOrId : router.href(hrefOrId, params, query));
  const prefetchMode = options.prefetch ?? "intent";

  const triggerPrefetch = () => {
    if (prefetchMode !== "intent") return;
    router.prefetchUrl(computeHref());
  };

  const attrs: AttrDescriptor[] = [
    h.Href(computeHref()),
    h.OnClick((e) => {
      const me = e as MouseEvent;
      if (
        me.defaultPrevented ||
        me.button !== 0 ||
        me.metaKey ||
        me.ctrlKey ||
        me.shiftKey ||
        me.altKey
      ) {
        return;
      }
      me.preventDefault();
      router.navigateUrl(computeHref(), {
        ...(options.history ? { history: options.history } : {}),
      });
    }),
  ];

  if (prefetchMode === "intent") {
    attrs.push(h.OnMouseEnter(triggerPrefetch), h.OnFocus(triggerPrefetch));
  }

  if (options.activeClass) {
    const activeCls = options.activeClass;
    const activeIds = options.activeIds;
    const isCurrentlyActive = () => {
      if (isRawUrl) return router.current().pathname === hrefOrId;
      if (activeIds && activeIds.length > 0) {
        return activeIds.some((id) => router.isActive(id, params));
      }
      return router.isActive(hrefOrId, params);
    };
    const [active, setActive] = createSignal(untrack(() => isCurrentlyActive()));
    const unsub = router.subscribe(() => {
      runWithOwner(null, () => setActive(isCurrentlyActive()));
      if (getOwner() === null) flush();
    });
    if (getOwner()) onCleanup(unsub);
    attrs.push(h.Class(() => ({ [activeCls]: active() })));
  }

  return attrs;
}
