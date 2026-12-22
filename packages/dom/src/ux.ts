/**
 * First-class UI ergonomics for `@doeixd/uivm/dom`:
 * - `bindHotkeys`: keyboard & 2-key Vim chord handler with input guard & automatic Solid 2.0 cleanup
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
// 1. bindHotkeys (single keys, modifier combos, and 2-key Vim chords)
// ---------------------------------------------------------------------------

export interface HotkeyBindingOptions {
  readonly handler: (event: KeyboardEvent) => void;
  /** Allow this shortcut to fire while focused inside `<input>`, `<textarea>`, `<select>`, or contenteditable. */
  readonly allowInInputs?: boolean;
  /** Call `event.preventDefault()` before invoking handler. Defaults to `true`. */
  readonly preventDefault?: boolean;
  /** Optional human-readable description for help sheets / command palettes. */
  readonly description?: string;
}

export type HotkeyBinding = ((event: KeyboardEvent) => void) | HotkeyBindingOptions;

export interface BindHotkeysOptions {
  /** Event target to listen on (defaults to `window`). */
  readonly target?: EventTarget;
  /** Timeout in ms before an incomplete 2-key Vim chord (e.g. `g ...`) resets. Defaults to `850`. */
  readonly chordTimeoutMs?: number;
  /** Reactive enable/disable toggle. */
  readonly enabled?: Accessor<boolean>;
  /** Called whenever a chord prefix starts (e.g. `"g"`) or clears (`null`). */
  readonly onChordChange?: (prefix: string | null) => void;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { tagName?: string; isContentEditable?: boolean; getAttribute?: (k: string) => string | null };
  const tag = el.tagName?.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (el.isContentEditable) return true;
  if (el.getAttribute?.("contenteditable") === "true") return true;
  return false;
}

function normalizeCombo(raw: string): string {
  const parts = raw
    .trim()
    .toLowerCase()
    .split("+")
    .filter(Boolean);
  if (parts.length === 1) return parts[0]!;
  const key = parts[parts.length - 1]!;
  const mods = parts.slice(0, -1).sort();
  return [...mods, key].join("+");
}

function eventToCombo(event: KeyboardEvent): string {
  const rawKey = event.key;
  const key = rawKey === " " ? "space" : rawKey.toLowerCase();
  const mods: string[] = [];
  if (event.metaKey || event.ctrlKey) mods.push("mod");
  if (event.altKey) mods.push("alt");
  // Include shift only for letter combos or special keys (not printable symbols like `?` or `/`)
  const isSingleAlpha = rawKey.length === 1 && /^[a-z]$/i.test(rawKey);
  if (event.shiftKey && (isSingleAlpha || rawKey.length > 1)) mods.push("shift");
  mods.sort();
  return mods.length > 0 ? `${mods.join("+")}+${key}` : key;
}

function eventExactKey(event: KeyboardEvent): string {
  return event.key === " " ? "space" : event.key;
}

/**
 * Binds keyboard shortcuts & 2-key Vim chords (e.g. `"g o"`, `"g i"`, `"mod+k"`, `"j"`, `"?"`, `"Escape"`).
 * Automatically ignores keystrokes while typing in form inputs unless `allowInInputs: true`,
 * and disposes automatically via SolidJS 2.0 `onCleanup` when called inside an owned scope.
 */
export function bindHotkeys(
  bindings: Readonly<Record<string, HotkeyBinding>>,
  options: BindHotkeysOptions = {},
): () => void {
  const target: EventTarget | undefined =
    options.target ?? (typeof window !== "undefined" ? window : undefined);
  if (!target) return () => {};

  const chordTimeoutMs = Math.max(150, options.chordTimeoutMs ?? 850);
  const singleMap = new Map<string, HotkeyBindingOptions>();
  const chordMap = new Map<string, HotkeyBindingOptions>();
  const chordPrefixes = new Set<string>();

  const toOpts = (b: HotkeyBinding): HotkeyBindingOptions =>
    typeof b === "function" ? { handler: b } : b;

  for (const [spec, binding] of Object.entries(bindings)) {
    const opts = toOpts(binding);
    const trimmed = spec.trim();
    if (trimmed.includes(" ")) {
      const [first, second] = trimmed.split(/\s+/);
      if (first && second) {
        const p1 = normalizeCombo(first);
        const p2 = normalizeCombo(second);
        chordPrefixes.add(p1);
        chordMap.set(`${p1} ${p2}`, opts);
      }
    } else {
      // Support case-sensitive single uppercase shortcut like `"G"` as `"shift+g"` too
      if (trimmed.length === 1 && trimmed >= "A" && trimmed <= "Z") {
        singleMap.set(`shift+${trimmed.toLowerCase()}`, opts);
      } else {
        singleMap.set(normalizeCombo(trimmed), opts);
      }
    }
  }

  let pendingPrefix: string | null = null;
  let chordTimer: ReturnType<typeof setTimeout> | undefined;

  const clearChord = () => {
    if (chordTimer !== undefined) {
      clearTimeout(chordTimer);
      chordTimer = undefined;
    }
    if (pendingPrefix !== null) {
      pendingPrefix = null;
      options.onChordChange?.(null);
    }
  };

  const listener = (rawEvent: Event) => {
    const event = rawEvent as KeyboardEvent;
    if (event.defaultPrevented || event.isComposing) return;
    if (options.enabled && !options.enabled()) return;

    const editable = isEditableTarget(event.target);
    const combo = eventToCombo(event);
    const exact = eventExactKey(event);

    // 1. Check active chord continuation first
    if (pendingPrefix !== null) {
      const chordKey = `${pendingPrefix} ${combo}`;
      const match = chordMap.get(chordKey);
      clearChord();
      if (match && (!editable || match.allowInInputs)) {
        if (match.preventDefault !== false) event.preventDefault();
        match.handler(event);
        return;
      }
    }

    // 2. Check if starting a new 2-key Vim chord
    if (!editable && chordPrefixes.has(combo)) {
      event.preventDefault();
      pendingPrefix = combo;
      options.onChordChange?.(combo);
      chordTimer = setTimeout(() => clearChord(), chordTimeoutMs);
      return;
    }

    // 3. Check single-key / modifier binding (also try exact symbol e.g. `?`)
    const match =
      singleMap.get(combo) ??
      (exact !== combo ? singleMap.get(exact.toLowerCase()) : undefined);
    if (!match) return;
    if (editable && !match.allowInInputs) return;
    if (match.preventDefault !== false) event.preventDefault();
    match.handler(event);
  };

  target.addEventListener("keydown", listener);
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearChord();
    target.removeEventListener("keydown", listener);
  };

  if (getOwner()) onCleanup(dispose);
  return dispose;
}

// ---------------------------------------------------------------------------
// 2. createTxState (reactive pending / error / field-level validation tracker)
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
// 3. createSurfaceOutlet (zero-flicker atomic swap surface router outlet)
// ---------------------------------------------------------------------------

export interface SurfaceOutletOptions<Route> {
  /** Reset scroll container (defaults to `window` or `container`) to top on route swap. Defaults to `false`. */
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
    const views = (req as { views?: Record<string, { rows?: { keys(): readonly string[]; get(k: string): { waiting?: boolean } | undefined; subscribe(fn: () => void): () => void } }> } | undefined)?.views;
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
