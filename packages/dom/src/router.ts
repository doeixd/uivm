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
  mount,
  mountSurface,
  runDomEffect,
  type AttrDescriptor,
  type AttrsInput,
  type MaybeAccessor,
  type MountHandle,
  type SurfaceDisposeOptionsLike,
  type SurfaceLike,
  type SurfaceMountHandle,
} from "./index.js";

export type LazySurfaceLike<Req = any, Props = any> = () => Promise<
  SurfaceLike<Req, Props> | { readonly default: SurfaceLike<Req, Props> }
>;

const LAZY_SURFACE_CACHE_SYMBOL = Symbol.for("uivm.lazySurfaceCache");

interface LazySurfaceCacheEntry {
  status: "pending" | "resolved";
  surface?: SurfaceLike<any, any>;
  promise?: Promise<SurfaceLike<any, any>>;
}

function getLazySurfaceCache(): WeakMap<Function, LazySurfaceCacheEntry> {
  const g = globalThis as Record<PropertyKey, unknown>;
  let cache = g[LAZY_SURFACE_CACHE_SYMBOL] as WeakMap<Function, LazySurfaceCacheEntry> | undefined;
  if (!cache) {
    cache = new WeakMap();
    g[LAZY_SURFACE_CACHE_SYMBOL] = cache;
  }
  return cache;
}

function isSurfaceLike(v: unknown): v is SurfaceLike<any, any> {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as SurfaceLike<any, any>).resolve === "function" &&
    typeof (v as SurfaceLike<any, any>).render === "function"
  );
}

function unwrapLazySurface(mod: unknown): SurfaceLike<any, any> {
  const candidate =
    mod && typeof mod === "object" && "default" in mod
      ? (mod as { default: unknown }).default
      : mod;
  if (!isSurfaceLike(candidate)) {
    throw new TypeError("Lazy surface factory did not resolve to a valid Surface");
  }
  return candidate;
}

function getCachedLazySurface(lazy: LazySurfaceLike<any, any>): SurfaceLike<any, any> | undefined {
  const entry = getLazySurfaceCache().get(lazy);
  return entry?.status === "resolved" ? entry.surface : undefined;
}

function resolveLazySurface(lazy: LazySurfaceLike<any, any>): Promise<SurfaceLike<any, any>> {
  const cache = getLazySurfaceCache();
  const existing = cache.get(lazy);
  if (existing) {
    if (existing.status === "resolved" && existing.surface) {
      return Promise.resolve(existing.surface);
    }
    if (existing.promise) return existing.promise;
  }

  const entry: LazySurfaceCacheEntry = { status: "pending" };
  cache.set(lazy, entry);

  let raw: unknown;
  try {
    raw = lazy();
  } catch (err) {
    if (cache.get(lazy) === entry) cache.delete(lazy);
    return Promise.reject(err);
  }

  const promise = Promise.resolve(raw).then(
    (mod) => {
      const surface = unwrapLazySurface(mod);
      entry.status = "resolved";
      entry.surface = surface;
      entry.promise = undefined;
      return surface;
    },
    (err) => {
      if (cache.get(lazy) === entry) cache.delete(lazy);
      throw err;
    },
  );
  entry.promise = promise;
  return promise;
}

export interface RouterLayerLike {
  readonly id: string;
  readonly instanceKey: string;
  readonly loaderKey?: string;
  readonly route: {
    readonly surface?: SurfaceLike<any, any> | LazySurfaceLike<any, any>;
    readonly errorSurface?: SurfaceLike<any, any>;
    readonly loader?: (...args: any[]) => any;
  };
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, unknown>>;
}

export interface RouterMatchLike {
  readonly id: string;
  readonly url: string;
  readonly pathname: string;
  readonly notFound?: boolean;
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
  block?(guard: (ctx: any) => boolean | Promise<boolean>): () => void;
  subscribe(listener: (match: any) => void): () => void;
  onBeforeCommit?(listener: (next: any) => void): () => void;
  href(id: any, ...args: any[]): string;
  navigateUrl(url: string, options?: { readonly history?: "push" | "replace" }): void;
  isActive(id: any, params?: any): boolean;
  prefetchUrl(url: string): () => void;
  getLoaderState?(loaderKey: string): { readonly waiting?: boolean };
  subscribeLoader?(loaderKey: string, listener: () => void): () => void;
  invalidateLoader?(routeId?: string): Promise<void>;
  savedScrollY(): number | undefined;
}

export interface RouterErrorFallbackContext {
  readonly error: unknown;
  readonly reset: () => void;
  readonly routeId: string;
  readonly params: Readonly<Record<string, string>>;
}

export interface RouterOutletOptions {
  /** Shared services passed to every mounted layout & page surface. */
  readonly services?: Record<string, unknown>;
  /** Override BFCache park duration (defaults to `router.cache.parkMs`). */
  readonly parkMs?: number;
  /**
   * Maximum time (ms) to keep the previous route's DOM visible while an entering
   * route's cold views, loaders, or lazy surfaces settle. Defaults to `0` (synchronous swap).
   * Warm transitions (BFCache, preloaded, local-only, hydrated) always swap in 0ms.
   */
  readonly transitionHoldMs?: number;
  /** Optional fallback DOM node rendered while a lazy route surface is loading (when not held by `transitionHoldMs`). */
  readonly loadingFallback?: () => Node;
  /** Fallback error UI rendered when a route surface throws (or a lazy surface rejects) and no route/ancestor `errorSurface` is defined. */
  readonly errorFallback?: (ctx: RouterErrorFallbackContext) => Node;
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
  handle: SurfaceMountHandle<any>;
  readonly disposeLoaderSub?: () => void;
  errored: boolean;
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
  const [retryVersion, setRetryVersion] = createSignal(0);
  const [isTransitioning, setTransitioning] = createSignal(false);
  const parkMs = options.parkMs ?? router.cache.parkMs;
  const maxParked = router.cache.maxParked;
  const transitionHoldMs = Math.max(0, options.transitionHoldMs ?? 0);

  let mountedLayers: MountedLayer[] = [];
  let viewUnsubs: Array<() => void> = [];
  let disposed = false;
  let swapSeq = 0;
  let cancelPendingHold: (() => void) | undefined;

  const unsubBeforeCommit =
    transitionHoldMs > 0
      ? undefined
      : router.onBeforeCommit?.((next: RouterMatchLike) => {
          if (disposed) return;
          const desired = next.chain.filter((l) => Boolean(l.route.surface));
          let keepCount = 0;
          while (
            keepCount < mountedLayers.length &&
            keepCount < desired.length &&
            !mountedLayers[keepCount]!.errored &&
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
    const loadings: Array<{
      get(): boolean;
      subscribe(fn: () => void): () => void;
    }> = [];
    const loaderKeys: string[] = [];
    for (const layer of mountedLayers) {
      if (layer.loaderKey && router.getLoaderState) loaderKeys.push(layer.loaderKey);
      const views = (
        layer.handle.req as
          | { views?: Record<string, { rows?: any; loading?: any }> }
          | undefined
      )?.views;
      if (!views) continue;
      for (const v of Object.values(views)) {
        if (v?.rows && typeof v.rows.subscribe === "function") streams.push(v.rows);
        if (
          v?.loading &&
          typeof v.loading.get === "function" &&
          typeof v.loading.subscribe === "function"
        ) {
          loadings.push(v.loading);
        }
      }
    }
    let flushScheduled = false;
    const recompute = (scheduleFlush: boolean) => {
      if (disposed) return;
      let waiting = cancelPendingHold !== undefined;
      if (!waiting) {
        for (const lk of loaderKeys) {
          if (router.getLoaderState?.(lk)?.waiting) {
            waiting = true;
            break;
          }
        }
      }
      if (!waiting) {
        for (const ld of loadings) {
          if (ld.get()) {
            waiting = true;
            break;
          }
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
    for (const ld of loadings) viewUnsubs.push(ld.subscribe(() => recompute(true)));
    for (const lk of loaderKeys) {
      if (router.subscribeLoader) {
        viewUnsubs.push(router.subscribeLoader(lk, () => recompute(true)));
      }
    }
    recompute(false);
  };

  const disposeStagedLayers = (layers: MountedLayer[]) => {
    for (let i = layers.length - 1; i >= 0; i--) {
      const layer = layers[i]!;
      layer.disposeLoaderSub?.();
      layer.handle.unmount({ parkMs: 0 });
    }
  };

  const unmountLayersFrom = (fromIndex: number, usePark: boolean) => {
    const removed = mountedLayers.splice(fromIndex);
    for (let i = removed.length - 1; i >= 0; i--) {
      const layer = removed[i]!;
      layer.disposeLoaderSub?.();
      layer.handle.unmount(
        layer.errored
          ? { parkMs: 0 }
          : usePark && parkMs > 0
            ? { parkMs, maxParked }
            : undefined,
      );
    }
  };

  const findErrorSurface = (
    chain: readonly RouterLayerLike[],
    layerSpec: RouterLayerLike,
  ): SurfaceLike<any, any> | undefined => {
    const idx = chain.indexOf(layerSpec);
    const start = idx >= 0 ? idx : chain.length - 1;
    for (let k = start; k >= 0; k--) {
      const errSurface = chain[k]?.route.errorSurface;
      if (errSurface) return errSurface;
    }
    return undefined;
  };

  runDomEffect(
    () => ({ current: match(), retry: retryVersion() }),
    ({ current }) => {
      if (disposed) return;
      const mySwapSeq = ++swapSeq;
      const hadPendingHold = cancelPendingHold !== undefined;
      if (cancelPendingHold) {
        const cancel = cancelPendingHold;
        cancelPendingHold = undefined;
        cancel();
      }

      const desired = current.chain.filter((l) => Boolean(l.route.surface));

      // Find longest matching prefix of already-mounted healthy layouts (keeps layouts alive!)
      let keepCount = 0;
      while (
        keepCount < mountedLayers.length &&
        keepCount < desired.length &&
        !mountedLayers[keepCount]!.errored &&
        mountedLayers[keepCount]!.instanceKey === desired[keepCount]!.instanceKey
      ) {
        keepCount++;
      }

      if (keepCount === mountedLayers.length && keepCount === desired.length) {
        if (hadPendingHold) watchAllActiveViews();
        return;
      }

      const targetParent =
        keepCount > 0 ? mountedLayers[keepCount - 1]!.childOutlet : container;
      const isSsr = Boolean(
        (globalThis as Record<PropertyKey, unknown>)[Symbol.for("uivm.ssr.active")],
      );

      type ResolvedLayerOutcome =
        | { readonly ok: true; readonly surface: SurfaceLike<any, any> }
        | { readonly ok: false; readonly error: unknown };

      const mountResolvedTail = (
        outcomes: readonly ResolvedLayerOutcome[],
        remainingHoldMs: number,
        asyncCommit: boolean,
      ) => {
        if (disposed || mySwapSeq !== swapSeq) return;

        // Mount new tail layers into an off-DOM staging tree BEFORE unmounting old tail!
        const stageRoot = document.createElement("div");
        const newlyMounted: MountedLayer[] = [];

        let currentStageParent: Element = stageRoot;
        for (let i = keepCount; i < desired.length; i++) {
          const layerSpec = desired[i]!;
          const outcome = outcomes[i - keepCount]!;
          const childOutlet = document.createElement("div");
          childOutlet.className = "uivm-route-outlet";

          const effectiveErrorSurface = findErrorSurface(current.chain, layerSpec);

          // Lazy surface rejection -> route through layer's `errorSurface` / `options.errorFallback`
          if (!outcome.ok) {
            const err = outcome.error;
            if (!effectiveErrorSurface && !options.errorFallback) {
              break;
            }
            let activeErrorResolved:
              | { readonly req: any; dispose(opts?: SurfaceDisposeOptionsLike): void }
              | undefined;
            const disposeErrorResolved = () => {
              const r = activeErrorResolved;
              activeErrorResolved = undefined;
              if (r) r.dispose({ parkMs: 0 });
            };
            const wrappedReset = () => {
              if (disposed) return;
              runWithOwner(null, () => setRetryVersion((v) => v + 1));
              if (getOwner() === null) flush();
            };

            const errorHandle = runWithOwner(owner, () =>
              mount(currentStageParent, () => {
                if (effectiveErrorSurface) {
                  const errResolved = effectiveErrorSurface.resolve(
                    router.client,
                    options.services !== undefined ? { services: options.services } : undefined,
                  );
                  activeErrorResolved = errResolved;
                  if (getOwner()) {
                    onCleanup(() => {
                      if (activeErrorResolved === errResolved) {
                        activeErrorResolved = undefined;
                        errResolved.dispose({ parkMs: 0 });
                      }
                    });
                  }
                  return effectiveErrorSurface.render(errResolved.req, {
                    error: err,
                    reset: wrappedReset,
                    params: layerSpec.params,
                    query: layerSpec.query,
                    routeId: layerSpec.id,
                  });
                }
                return options.errorFallback!({
                  error: err,
                  reset: wrappedReset,
                  routeId: layerSpec.id,
                  params: layerSpec.params,
                });
              }),
            );

            let unmounted = false;
            newlyMounted.push({
              instanceKey: layerSpec.instanceKey,
              container: currentStageParent,
              childOutlet,
              errored: true,
              handle: {
                container: errorHandle.container,
                get root() {
                  return errorHandle.root;
                },
                req: undefined,
                stats: () => errorHandle.stats(),
                unmount() {
                  if (unmounted) return;
                  unmounted = true;
                  try {
                    errorHandle.unmount();
                  } finally {
                    disposeErrorResolved();
                  }
                },
              },
            });
            break;
          }

          const resolvedSurface = outcome.surface;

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

          const surfaceProps = {
            child: childOutlet,
            params: layerSpec.params,
            query: layerSpec.query,
            routeId: layerSpec.id,
            ...(loaderData ? { loaderData } : {}),
          };
          const hasErrorBoundary = Boolean(effectiveErrorSurface || options.errorFallback);

          const mountedLayer: MountedLayer = {
            instanceKey: layerSpec.instanceKey,
            ...(loaderKey ? { loaderKey } : {}),
            container: currentStageParent,
            childOutlet,
            handle: undefined as unknown as SurfaceMountHandle<any>,
            ...(loaderSub ? { disposeLoaderSub: loaderSub } : {}),
            errored: false,
          };

          if (!hasErrorBoundary) {
            mountedLayer.handle = runWithOwner(owner, () =>
              mountSurface(currentStageParent, resolvedSurface, router.client, {
                props: surfaceProps,
                ...(options.services ? { services: options.services } : {}),
              }),
            );
          } else {
            let activeResolved:
              | { readonly req: any; dispose(opts?: SurfaceDisposeOptionsLike): void }
              | undefined;
            let activeErrorResolved:
              | { readonly req: any; dispose(opts?: SurfaceDisposeOptionsLike): void }
              | undefined;
            let layerUnmounting = false;

            const disposeActiveResolved = (opts?: SurfaceDisposeOptionsLike) => {
              const r = activeResolved;
              activeResolved = undefined;
              if (r) r.dispose(opts);
            };
            const disposeErrorResolved = () => {
              const r = activeErrorResolved;
              activeErrorResolved = undefined;
              if (r) r.dispose({ parkMs: 0 });
            };

            const boundaryHandle = runWithOwner(owner, () =>
              mount(currentStageParent, () =>
                h.div(
                  [h.Class("uivm-route-boundary"), h.Style({ display: "contents" })],
                  [
                    h.catchError(
                      () => {
                        mountedLayer.errored = false;
                        disposeErrorResolved();
                        const resolved = resolvedSurface.resolve(
                          router.client,
                          options.services !== undefined
                            ? { services: options.services }
                            : undefined,
                        );
                        activeResolved = resolved;
                        if (getOwner()) {
                          onCleanup(() => {
                            if (!layerUnmounting && activeResolved === resolved) {
                              activeResolved = undefined;
                              resolved.dispose({ parkMs: 0 });
                            }
                          });
                        }
                        try {
                          const node = resolvedSurface.render(resolved.req, surfaceProps);
                          if (!disposed) {
                            queueMicrotask(() => {
                              if (!disposed && !cancelPendingHold) watchAllActiveViews();
                            });
                          }
                          return node;
                        } catch (err) {
                          if (activeResolved === resolved) {
                            activeResolved = undefined;
                            resolved.dispose({ parkMs: 0 });
                          }
                          throw err;
                        }
                      },
                      ({ error, reset }) => {
                        mountedLayer.errored = true;
                        disposeActiveResolved({ parkMs: 0 });
                        const wrappedReset = () => {
                          mountedLayer.errored = false;
                          disposeErrorResolved();
                          reset();
                        };
                        if (effectiveErrorSurface) {
                          const errResolved = effectiveErrorSurface.resolve(
                            router.client,
                            options.services !== undefined
                              ? { services: options.services }
                              : undefined,
                          );
                          activeErrorResolved = errResolved;
                          if (getOwner()) {
                            onCleanup(() => {
                              if (activeErrorResolved === errResolved) {
                                activeErrorResolved = undefined;
                                errResolved.dispose({ parkMs: 0 });
                              }
                            });
                          }
                          return effectiveErrorSurface.render(errResolved.req, {
                            error,
                            reset: wrappedReset,
                            params: layerSpec.params,
                            query: layerSpec.query,
                            routeId: layerSpec.id,
                          });
                        }
                        return options.errorFallback!({
                          error,
                          reset: wrappedReset,
                          routeId: layerSpec.id,
                          params: layerSpec.params,
                        });
                      },
                    ),
                  ],
                ),
              ),
            );

            let unmounted = false;
            mountedLayer.handle = {
              container: boundaryHandle.container,
              get root() {
                return boundaryHandle.root;
              },
              get req() {
                return activeResolved?.req;
              },
              stats: () => boundaryHandle.stats(),
              unmount(disposeOptions?: SurfaceDisposeOptionsLike) {
                if (unmounted) return;
                unmounted = true;
                layerUnmounting = true;
                try {
                  boundaryHandle.unmount();
                } finally {
                  disposeErrorResolved();
                  disposeActiveResolved(mountedLayer.errored ? { parkMs: 0 } : disposeOptions);
                }
              },
            };
          }

          newlyMounted.push(mountedLayer);
          currentStageParent = childOutlet;
        }

        // Atomically swap new DOM into `targetParent` and park previous tail cuts in BFCache!
        const commitSwap = (flushNow: boolean) => {
          if (disposed || mySwapSeq !== swapSeq) return;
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
          if (flushNow) flush();
        };

        if (remainingHoldMs > 0 && mountedLayers.length > 0 && !isSsr) {
          const pendingLoadings: Array<{
            get(): boolean;
            subscribe(fn: () => void): () => void;
          }> = [];
          const pendingLoaderKeys: string[] = [];

          for (const layer of newlyMounted) {
            if (layer.errored) continue;
            const views = (
              layer.handle.req as
                | {
                    views?: Record<
                      string,
                      {
                        loading?: {
                          get?: () => boolean;
                          subscribe?: (fn: () => void) => () => void;
                        };
                      }
                    >;
                  }
                | undefined
            )?.views;
            if (views) {
              for (const v of Object.values(views)) {
                if (v?.loading?.get?.() === true) {
                  pendingLoadings.push(
                    v.loading as { get(): boolean; subscribe(fn: () => void): () => void },
                  );
                }
              }
            }
            if (layer.loaderKey && router.getLoaderState?.(layer.loaderKey)?.waiting === true) {
              pendingLoaderKeys.push(layer.loaderKey);
            }
          }

          if (pendingLoadings.length > 0 || pendingLoaderKeys.length > 0) {
            const isStillPending = () => {
              for (const ld of pendingLoadings) {
                if (ld.get() === true) return true;
              }
              for (const lk of pendingLoaderKeys) {
                if (router.getLoaderState?.(lk)?.waiting === true) return true;
              }
              return false;
            };

            const holdUnsubs: Array<() => void> = [];
            let holdTimer: ReturnType<typeof setTimeout> | undefined;
            let holdSettled = false;

            const teardownHoldWatchers = () => {
              if (holdTimer !== undefined) {
                clearTimeout(holdTimer);
                holdTimer = undefined;
              }
              for (const unsub of holdUnsubs.splice(0)) {
                try {
                  unsub();
                } catch {
                  /* ignore */
                }
              }
            };

            const finishHoldAndCommit = (flushNow: boolean) => {
              if (holdSettled || disposed || mySwapSeq !== swapSeq) return;
              holdSettled = true;
              cancelPendingHold = undefined;
              teardownHoldWatchers();
              commitSwap(flushNow);
            };

            cancelPendingHold = () => {
              if (holdSettled) return;
              holdSettled = true;
              teardownHoldWatchers();
              disposeStagedLayers(newlyMounted);
            };

            runWithOwner(null, () => setTransitioning(true));

            const checkReady = () => {
              if (holdSettled || disposed || mySwapSeq !== swapSeq) return;
              if (!isStillPending()) {
                finishHoldAndCommit(true);
              }
            };

            for (const ld of pendingLoadings) {
              if (typeof ld.subscribe === "function") {
                holdUnsubs.push(ld.subscribe(checkReady));
              }
            }
            for (const lk of pendingLoaderKeys) {
              if (router.subscribeLoader) {
                holdUnsubs.push(router.subscribeLoader(lk, checkReady));
              }
            }

            if (!isStillPending()) {
              finishHoldAndCommit(asyncCommit);
              return;
            }

            holdTimer = setTimeout(() => finishHoldAndCommit(true), remainingHoldMs);
            (holdTimer as { unref?: () => void })?.unref?.();
            return;
          }
        }

        commitSwap(asyncCommit);
      };

      // Check whether all entering tail surfaces are already available synchronously
      // (eager Surface or already-cached LazySurface -> 0ms synchronous fast path!)
      const syncOutcomes: Array<ResolvedLayerOutcome | undefined> = [];
      let hasAsyncLazy = false;
      for (let i = keepCount; i < desired.length; i++) {
        const rawSurface = desired[i]!.route.surface!;
        if (typeof rawSurface === "function") {
          const cached = getCachedLazySurface(rawSurface);
          if (cached) {
            syncOutcomes.push({ ok: true, surface: cached });
          } else {
            syncOutcomes.push(undefined);
            hasAsyncLazy = true;
          }
        } else {
          syncOutcomes.push({ ok: true, surface: rawSurface });
        }
      }

      if (!hasAsyncLazy) {
        mountResolvedTail(syncOutcomes as ResolvedLayerOutcome[], transitionHoldMs, false);
        return;
      }

      // Async lazy surface resolution path:
      // - If `transitionHoldMs > 0` and a previous screen is mounted, hold previous screen up to `transitionHoldMs`.
      // - Otherwise (or once hold expires), render `options.loadingFallback?.()` while pending.
      // - Guard against stale resolutions via `mySwapSeq === swapSeq`.
      let lazySettled = false;
      let lazyHoldTimer: ReturnType<typeof setTimeout> | undefined;
      let loadingHandle: MountHandle | undefined;
      let showedLoading = false;
      const holdStartedAt = Date.now();

      const clearLazyHoldTimer = () => {
        if (lazyHoldTimer !== undefined) {
          clearTimeout(lazyHoldTimer);
          lazyHoldTimer = undefined;
        }
      };

      const unmountLoadingFallback = () => {
        const hnd = loadingHandle;
        loadingHandle = undefined;
        if (hnd) {
          try {
            hnd.unmount();
          } catch {
            /* ignore */
          }
        }
      };

      const showLoadingFallback = (flushNow: boolean) => {
        if (lazySettled || showedLoading || disposed || mySwapSeq !== swapSeq) return;
        showedLoading = true;
        unmountLayersFrom(keepCount, true);
        while (targetParent.firstChild) targetParent.removeChild(targetParent.firstChild);
        if (options.loadingFallback) {
          loadingHandle = runWithOwner(owner, () =>
            mount(targetParent, () => options.loadingFallback!()),
          );
          if (flushNow) flush();
        }
      };

      cancelPendingHold = () => {
        if (lazySettled) return;
        lazySettled = true;
        clearLazyHoldTimer();
        unmountLoadingFallback();
      };

      runWithOwner(null, () => setTransitioning(true));

      const shouldHoldPrevious = transitionHoldMs > 0 && mountedLayers.length > 0 && !isSsr;
      if (shouldHoldPrevious) {
        lazyHoldTimer = setTimeout(() => {
          lazyHoldTimer = undefined;
          showLoadingFallback(true);
        }, transitionHoldMs);
        (lazyHoldTimer as { unref?: () => void })?.unref?.();
      } else {
        showLoadingFallback(false);
      }

      const layerPromises: Array<Promise<ResolvedLayerOutcome>> = [];
      for (let i = keepCount; i < desired.length; i++) {
        const existing = syncOutcomes[i - keepCount];
        if (existing) {
          layerPromises.push(Promise.resolve(existing));
        } else {
          const lazyFn = desired[i]!.route.surface as LazySurfaceLike<any, any>;
          layerPromises.push(
            resolveLazySurface(lazyFn).then(
              (surface): ResolvedLayerOutcome => ({ ok: true, surface }),
              (error): ResolvedLayerOutcome => ({ ok: false, error }),
            ),
          );
        }
      }

      void Promise.all(layerPromises).then((outcomes) => {
        if (lazySettled || disposed || mySwapSeq !== swapSeq) return;
        lazySettled = true;
        cancelPendingHold = undefined;
        clearLazyHoldTimer();
        unmountLoadingFallback();

        const remainingHoldMs =
          shouldHoldPrevious && !showedLoading
            ? Math.max(0, transitionHoldMs - (Date.now() - holdStartedAt))
            : 0;
        mountResolvedTail(outcomes, remainingHoldMs, true);
      });
    },
  );

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    swapSeq++;
    if (cancelPendingHold) {
      const cancel = cancelPendingHold;
      cancelPendingHold = undefined;
      cancel();
    }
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
  /** Scroll behavior on navigation (`false` keeps current scroll position; ideal for filter/tab links). */
  readonly scroll?: boolean;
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
  ? [
      params?: MaybeAccessor<Entry["params"] | undefined>,
      query?: MaybeAccessor<Partial<Entry["query"]> | undefined>,
      options?: RouterLinkOptions,
    ]
  : [
      params: MaybeAccessor<Entry["params"]>,
      query?: MaybeAccessor<Partial<Entry["query"]> | undefined>,
      options?: RouterLinkOptions,
    ];

/**
 * Returns type-safe `@doeixd/uivm/dom` attribute descriptors for an `<a href>` link:
 * - Compile-time route ID, required path params, and typed query inference from `defineRouter`
 * - Accepts static objects or reactive accessors (`() => params` / `() => query`)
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
  params?: MaybeAccessor<Record<string, string> | undefined>,
  query?: MaybeAccessor<Record<string, unknown> | undefined>,
  options?: RouterLinkOptions,
): readonly AttrDescriptor[];
export function routerLink(
  router: RouterLike,
  hrefOrId: string,
  params?: MaybeAccessor<Record<string, string> | undefined>,
  query?: MaybeAccessor<Record<string, unknown> | undefined>,
  options: RouterLinkOptions = {},
): readonly AttrDescriptor[] {
  const isRawUrl = hrefOrId.startsWith("/");
  const hasReactiveParams = typeof params === "function";
  const hasReactiveQuery = typeof query === "function";
  const isReactiveHref = !isRawUrl && (hasReactiveParams || hasReactiveQuery);
  const resolveParams = () =>
    hasReactiveParams ? (params as () => Record<string, string> | undefined)() : params;
  const resolveQuery = () =>
    hasReactiveQuery ? (query as () => Record<string, unknown> | undefined)() : query;
  const computeHref = () =>
    isRawUrl ? hrefOrId : router.href(hrefOrId, resolveParams(), resolveQuery());
  const prefetchMode = options.prefetch ?? "intent";

  const triggerPrefetch = () => {
    if (prefetchMode !== "intent") return;
    router.prefetchUrl(untrack(computeHref));
  };

  const attrs: AttrDescriptor[] = [
    h.Href(isReactiveHref ? computeHref : computeHref()),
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
      router.navigateUrl(untrack(computeHref), {
        ...(options.history ? { history: options.history } : {}),
        ...(options.scroll !== undefined ? { scroll: options.scroll } : {}),
      });
    }),
  ];

  if (prefetchMode === "intent") {
    attrs.push(h.OnMouseEnter(triggerPrefetch), h.OnFocus(triggerPrefetch));
  }

  if (options.activeClass) {
    const activeCls = options.activeClass;
    const activeIds = options.activeIds;
    const [routeVer, setRouteVer] = createSignal(0);
    const unsub = router.subscribe(() => {
      runWithOwner(null, () => setRouteVer((v) => v + 1));
      if (getOwner() === null) flush();
    });
    if (getOwner()) onCleanup(unsub);
    else attrs.push(h.Ref(() => unsub));
    attrs.push(
      h.Class(() => {
        routeVer();
        if (isRawUrl) return { [activeCls]: router.current().pathname === hrefOrId };
        const currentParams = resolveParams();
        const active =
          activeIds && activeIds.length > 0
            ? activeIds.some((id) => router.isActive(id, currentParams))
            : router.isActive(hrefOrId, currentParams);
        return { [activeCls]: active };
      }),
    );
  }

  return attrs;
}

export interface BlockNavigationOptions {
  /**
   * Optional confirmation prompt invoked when `shouldBlock()` is true during SPA navigation.
   * Return `true` (or resolve to `true`) to ALLOW leaving (e.g. `window.confirm("Discard changes?")`),
   * or `false` to BLOCK navigation and remain on the current route.
   */
  readonly confirm?: (ctx: any) => boolean | Promise<boolean>;
}

/**
 * Registers an unsaved-changes navigation blocker on `router` and automatically
 * unregisters it via `onCleanup` when called inside a SolidJS owner (such as a `Surface`).
 */
export function blockNavigation(
  router: RouterLike & {
    block?(guard: (ctx: any) => boolean | Promise<boolean>): () => void;
  },
  shouldBlock: () => boolean,
  options?: BlockNavigationOptions,
): () => void {
  if (typeof router.block !== "function") return () => {};
  const unsub = router.block((ctx) => {
    if (!shouldBlock()) return false;
    if ((ctx as { beforeUnload?: boolean } | undefined)?.beforeUnload) return true;
    if (!options?.confirm) return true;
    const confirmed = options.confirm(ctx);
    if (
      (typeof confirmed === "object" || typeof confirmed === "function") &&
      confirmed !== null &&
      typeof (confirmed as PromiseLike<boolean>).then === "function"
    ) {
      return Promise.resolve(confirmed).then((allow) => !allow);
    }
    return !confirmed;
  });
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    unsub();
  };
  if (getOwner()) onCleanup(dispose);
  return dispose;
}
