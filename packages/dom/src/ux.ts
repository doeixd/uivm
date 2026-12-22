/**
 * First-class UI ergonomics for `@doeixd/uivm/dom`:
 * - `createTxState`: reactive pending, error & field-level validation tracker for `TxResult`
 * - `createSurfaceOutlet`: zero-flicker atomic swap surface router outlet with transition state
 */
import {
  createEffect,
  createSignal,
  flush,
  getOwner,
  onCleanup,
  runWithOwner,
  type Accessor,
} from "solid-js";
import { isIvmValidationError, type ValidationIssue } from "@doeixd/uivm-core";
import { mountSurface, type SurfaceLike, type SurfaceMountHandle } from "./index.js";

// ---------------------------------------------------------------------------
// 1. createTxState (reactive pending / error / field-level validation tracker)
// ---------------------------------------------------------------------------

export interface TxStateOptions {
  /** Called whenever a tracked mutation settles successfully. */
  readonly onSuccess?: (label?: string) => void;
  /** Called whenever a tracked mutation rejects with an error. */
  readonly onError?: (error: unknown, message: string, label?: string) => void;
}

export interface TxState {
  readonly pending: Accessor<boolean>;
  readonly pendingCount: Accessor<number>;
  readonly status: Accessor<"idle" | "pending" | "success" | "error">;
  readonly error: Accessor<unknown>;
  readonly errorMessage: Accessor<string | undefined>;
  readonly fieldErrors: Accessor<Readonly<Record<string, string>>>;
  fieldError(path: string): string | undefined;
  /** Populate structured validation errors (e.g. from client-side `validateTableRow`). */
  setValidationIssues(issues: readonly ValidationIssue[], message?: string): void;
  clear(): void;
  track<T extends { readonly settled: Promise<unknown> }>(
    tx: T,
    meta?: { readonly label?: string },
  ): T;
}

function issuesToFieldMap(issues: readonly ValidationIssue[]): Record<string, string> {
  const map: Record<string, string> = {};
  for (const issue of issues) {
    const key = issue.path && issue.path.length > 0 ? issue.path : "_form";
    if (!(key in map)) map[key] = issue.message;
  }
  return map;
}

function extractErrorDetails(error: unknown): {
  message: string;
  fieldErrors: Record<string, string>;
} {
  if (isIvmValidationError(error)) {
    const issues = (error as { issues?: readonly ValidationIssue[] }).issues ?? [];
    const fieldErrors = issues.length > 0 ? issuesToFieldMap(issues) : {};
    return { message: error.message, fieldErrors };
  }
  if (error instanceof Error) {
    return { message: error.message, fieldErrors: {} };
  }
  return { message: String(error), fieldErrors: {} };
}

/**
 * Reactive SolidJS 2.0 tracker for `@doeixd/uivm` transactions (`TxResult`).
 * Captures pending count, server/validation error messages, and structured
 * field-level validation issues without manual try/catch boilerplate.
 */
export function createTxState(options: TxStateOptions = {}): TxState {
  const [pendingCount, setPendingCount] = createSignal(0);
  const [status, setStatus] = createSignal<"idle" | "pending" | "success" | "error">("idle");
  const [error, setError] = createSignal<unknown>(undefined, { equals: false });
  const [errorMessage, setErrorMessage] = createSignal<string | undefined>(undefined);
  const [fieldErrors, setFieldErrors] = createSignal<Readonly<Record<string, string>>>({}, { equals: false });

  const safeWrite = (fn: () => void) => {
    runWithOwner(null, fn);
    if (getOwner() === null) flush();
  };

  const clear = () => {
    safeWrite(() => {
      setError(undefined);
      setErrorMessage(undefined);
      setFieldErrors({});
      if (pendingCount() === 0) setStatus("idle");
    });
  };

  const setValidationIssues = (issues: readonly ValidationIssue[], message?: string) => {
    const map = issuesToFieldMap(issues);
    const summary = message ?? issues.map((i) => i.message).join("; ");
    safeWrite(() => {
      setError(undefined);
      setErrorMessage(summary || undefined);
      setFieldErrors(map);
      setStatus(issues.length > 0 ? "error" : pendingCount() > 0 ? "pending" : "idle");
    });
  };

  const track = <T extends { readonly settled: Promise<unknown> }>(
    tx: T,
    meta?: { readonly label?: string },
  ): T => {
    safeWrite(() => {
      setPendingCount((n) => n + 1);
      setStatus("pending");
      setError(undefined);
      setErrorMessage(undefined);
      setFieldErrors({});
    });
    tx.settled.then(
      () => {
        safeWrite(() => {
          const next = Math.max(0, pendingCount() - 1);
          setPendingCount(next);
          if (next === 0 && errorMessage() === undefined) setStatus("success");
        });
        options.onSuccess?.(meta?.label);
      },
      (err: unknown) => {
        const details = extractErrorDetails(err);
        safeWrite(() => {
          const next = Math.max(0, pendingCount() - 1);
          setPendingCount(next);
          setError(err);
          setErrorMessage(details.message);
          setFieldErrors(details.fieldErrors);
          setStatus("error");
        });
        options.onError?.(err, details.message, meta?.label);
      },
    );
    return tx;
  };

  return {
    pending: () => pendingCount() > 0,
    pendingCount,
    status,
    error,
    errorMessage,
    fieldErrors,
    fieldError: (path: string) => fieldErrors()[path],
    setValidationIssues,
    clear,
    track,
  };
}

// ---------------------------------------------------------------------------
// 2. createSurfaceOutlet (zero-flicker atomic swap surface router outlet)
// ---------------------------------------------------------------------------

export interface SurfaceOutletOptions<Route> {
  /** Reset scroll container (defaults to `window`) to top on route swap. Defaults to `false`. */
  readonly resetScroll?: boolean;
  /** Optional services provided to every resolved surface. */
  readonly services?: Record<string, unknown>;
  /** Optional equality check to avoid unnecessary remounts when route sub-fields change. */
  readonly key?: (route: Route) => string;
}

export interface SurfaceOutletHandle {
  /** True when any mounted view inside the active surface has `waiting` entries (e.g. switching cut params). */
  readonly isTransitioning: Accessor<boolean>;
  dispose(): void;
}

/**
 * Zero-flicker surface outlet: mounts the next `Surface` into an off-DOM staging
 * container first so hydrated/preloaded rows are rendered before atomically
 * swapping DOM children into `container` in a single frame — eliminating empty
 * flashes and layout shifts during navigation.
 */
export function createSurfaceOutlet<Route>(
  container: Element,
  route: Accessor<Route>,
  resolveSurface: (
    current: Route,
  ) => { readonly surface: SurfaceLike<any, any>; readonly props?: unknown } | undefined,
  client: unknown,
  options: SurfaceOutletOptions<Route> = {},
): SurfaceOutletHandle {
  const owner = getOwner();
  const [isTransitioning, setTransitioning] = createSignal(false);
  let activeHandle: SurfaceMountHandle<any> | undefined;
  let activeViewUnsubs: Array<() => void> = [];
  let disposed = false;

  const detachViewWatchers = () => {
    for (const unsub of activeViewUnsubs.splice(0)) {
      try {
        unsub();
      } catch {
        /* ignore */
      }
    }
  };

  const watchSurfaceViews = (req: unknown) => {
    detachViewWatchers();
    const views = (req as {
      views?: Record<
        string,
        {
          rows?: {
            keys(): readonly string[];
            get(k: string): { waiting?: boolean } | undefined;
            subscribe(fn: () => void): () => void;
          };
        }
      >;
    } | undefined)?.views;
    if (!views) {
      runWithOwner(null, () => setTransitioning(false));
      return;
    }
    const streams = Object.values(views)
      .map((v) => v?.rows)
      .filter((s): s is NonNullable<typeof s> => Boolean(s && typeof s.subscribe === "function"));
    let flushScheduled = false;
    const recompute = (shouldScheduleFlush: boolean) => {
      if (disposed) return;
      let waiting = false;
      for (const stream of streams) {
        for (const k of stream.keys()) {
          if (stream.get(k)?.waiting) {
            waiting = true;
            break;
          }
        }
        if (waiting) break;
      }
      runWithOwner(null, () => setTransitioning(waiting));
      if (shouldScheduleFlush && !flushScheduled) {
        flushScheduled = true;
        queueMicrotask(() => {
          flushScheduled = false;
          if (!disposed) flush();
        });
      }
    };
    for (const stream of streams) {
      activeViewUnsubs.push(stream.subscribe(() => recompute(true)));
    }
    recompute(false);
  };

  const routeKey = () => {
    const r = route();
    return options.key ? options.key(r) : String(r);
  };

  let lastRouteValue: Route | undefined;

  createEffect(
    () => {
      lastRouteValue = route();
      return routeKey();
    },
    () => {
      if (disposed) return;
      const resolvedSpec = resolveSurface(lastRouteValue as Route);
      const prevHandle = activeHandle;
      activeHandle = undefined;
      detachViewWatchers();

      if (!resolvedSpec) {
        prevHandle?.unmount();
        container.textContent = "";
        runWithOwner(null, () => setTransitioning(false));
        return;
      }

      // 1. Mount into an off-DOM staging container while old DOM remains painted
      const stage = document.createElement("div");
      const nextHandle = runWithOwner(owner, () =>
        mountSurface(stage, resolvedSpec.surface, client, {
          ...(resolvedSpec.props !== undefined ? { props: resolvedSpec.props } : {}),
          ...(options.services !== undefined ? { services: options.services } : {}),
        }),
      );
      activeHandle = nextHandle;

      // 2. Atomically swap DOM nodes in one synchronous pass (zero blank frame!)
      const fragment = document.createDocumentFragment();
      while (stage.firstChild) fragment.appendChild(stage.firstChild);

      prevHandle?.unmount();
      while (container.firstChild) container.removeChild(container.firstChild);
      container.appendChild(fragment);

      watchSurfaceViews(nextHandle.req);
      if (options.resetScroll && typeof window !== "undefined") {
        window.scrollTo({ top: 0, behavior: "instant" as ScrollBehavior });
      }
    },
  );

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    detachViewWatchers();
    activeHandle?.unmount();
    activeHandle = undefined;
  };
  if (owner) onCleanup(dispose);

  return { isTransitioning, dispose };
}
