/**
 * First-class UI ergonomics for `@doeixd/uivm/dom`:
 * - `createTxState`: reactive pending, error & field-level validation tracker for `TxResult`
 * - `createSurfaceOutlet`: zero-flicker atomic swap surface router outlet with transition state
 */
import {
  createSignal,
  flush,
  getOwner,
  onCleanup,
  runWithOwner,
  type Accessor,
} from "solid-js";
import { isIvmConflictError, isIvmValidationError, type ValidationIssue } from "@doeixd/uivm-core";
import {
  h,
  mountSurface,
  runDomEffect,
  type AttrDescriptor,
  type SurfaceLike,
  type SurfaceMountHandle,
} from "./index.js";

// ---------------------------------------------------------------------------
// 1. createTxState (reactive pending / error / field-level validation tracker)
// ---------------------------------------------------------------------------

export interface TxStateOptions {
  /** Called whenever a tracked mutation settles successfully. */
  readonly onSuccess?: (label?: string) => void;
  /** Called whenever a tracked mutation rejects with an error. */
  readonly onError?: (error: unknown, message: string, label?: string) => void;
}

export interface ConflictDetails {
  readonly message: string;
  readonly table?: string;
  readonly key?: string;
  readonly expectedVersion?: string | number;
  readonly actualVersion?: string | number;
  readonly currentRow?: unknown;
}

export interface TxState {
  readonly pending: Accessor<boolean>;
  readonly pendingCount: Accessor<number>;
  readonly status: Accessor<"idle" | "pending" | "success" | "error">;
  readonly error: Accessor<unknown>;
  readonly errorMessage: Accessor<string | undefined>;
  readonly fieldErrors: Accessor<Readonly<Record<string, string>>>;
  /** Structured optimistic-concurrency conflict when a tracked mutation rejects with `IvmConflictError`. */
  readonly conflict: Accessor<ConflictDetails | undefined>;
  /**
   * Resolve an active conflict: pass `"takeTheirs"` to clear the conflict and keep
   * the synced server row, or `{ target, key, merge }` to re-apply a merged patch!
   */
  resolveConflict<Row extends object, T extends { readonly settled: Promise<unknown> }>(
    strategy:
      | "takeTheirs"
      | {
          readonly target: BoundWriteHandleLike<Row, T>;
          readonly key: string;
          readonly merge: Partial<Row>;
          readonly label?: string;
        },
  ): T | undefined;
  fieldError(path: string): string | undefined;
  /** Populate structured validation errors (e.g. from client-side `validateTableRow`). */
  setValidationIssues(issues: readonly ValidationIssue[], message?: string): void;
  clear(): void;
  track<T extends { readonly settled: Promise<unknown> }>(
    tx: T,
    meta?: { readonly label?: string },
  ): T;
  /**
   * Validates `row` against `target.table`'s schema & validator, sets inline field
   * errors on failure, or clears errors and tracks `target.insert(valid)` on success.
   */
  insert<Row extends object, T extends { readonly settled: Promise<unknown> }>(
    target: BoundWriteHandleLike<Row, T>,
    row: Row,
    meta?: { readonly label?: string },
  ): T | undefined;
  /**
   * Validates `{ ...currentRow, ...partial }` against `target.table`'s schema &
   * validator, sets inline field errors on failure, or clears errors and tracks
   * `target.patch(key, partial)` on success.
   */
  patch<Row extends object, T extends { readonly settled: Promise<unknown> }>(
    target: BoundWriteHandleLike<Row, T>,
    currentRow: Readonly<Row>,
    partial: Partial<Row>,
    meta?: { readonly label?: string; readonly key?: string },
  ): T | undefined;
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
  const [conflict, setConflict] = createSignal<ConflictDetails | undefined>(undefined, { equals: false });

  const safeWrite = (fn: () => void) => {
    runWithOwner(null, fn);
    if (getOwner() === null) flush();
  };

  const clear = () => {
    safeWrite(() => {
      setError(undefined);
      setErrorMessage(undefined);
      setFieldErrors({});
      setConflict(undefined);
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
      setConflict(undefined);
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
        const conflictDetails: ConflictDetails | undefined = isIvmConflictError(err)
          ? {
              message: err.message,
              ...(err.table !== undefined ? { table: err.table } : {}),
              ...(err.key !== undefined ? { key: err.key } : {}),
              ...((err as any).expectedVersion !== undefined
                ? { expectedVersion: (err as any).expectedVersion }
                : {}),
              ...((err as any).actualVersion !== undefined
                ? { actualVersion: (err as any).actualVersion }
                : {}),
              ...((err as any).currentRow !== undefined
                ? { currentRow: (err as any).currentRow }
                : {}),
            }
          : undefined;
        safeWrite(() => {
          const next = Math.max(0, pendingCount() - 1);
          setPendingCount(next);
          setError(err);
          setErrorMessage(details.message);
          setFieldErrors(details.fieldErrors);
          setConflict(conflictDetails);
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
    conflict,
    resolveConflict<Row extends object, T extends { readonly settled: Promise<unknown> }>(
      strategy:
        | "takeTheirs"
        | {
            readonly target: BoundWriteHandleLike<Row, T>;
            readonly key: string;
            readonly merge: Partial<Row>;
            readonly label?: string;
          },
    ): T | undefined {
      if (strategy === "takeTheirs") {
        clear();
        return undefined;
      }
      clear();
      return track(
        strategy.target.patch(strategy.key, strategy.merge),
        strategy.label ? { label: strategy.label } : undefined,
      );
    },
    fieldError: (path: string) => fieldErrors()[path],
    setValidationIssues,
    clear,
    track,
    insert<Row extends object, T extends { readonly settled: Promise<unknown> }>(
      target: BoundWriteHandleLike<Row, T>,
      row: Row,
      meta?: { readonly label?: string },
    ): T | undefined {
      const check = runStructuralTableValidation(target.table, row);
      if (!check.ok) {
        setValidationIssues(check.issues, check.message);
        return undefined;
      }
      clear();
      return track(target.insert(check.value), meta);
    },
    patch<Row extends object, T extends { readonly settled: Promise<unknown> }>(
      target: BoundWriteHandleLike<Row, T>,
      currentRow: Readonly<Row>,
      partial: Partial<Row>,
      meta?: { readonly label?: string; readonly key?: string },
    ): T | undefined {
      const merged = { ...currentRow, ...partial } as Row;
      const check = runStructuralTableValidation(target.table, merged);
      if (!check.ok) {
        setValidationIssues(check.issues, check.message);
        return undefined;
      }
      clear();
      const key =
        meta?.key ??
        (target.table.__ivmTable.getKey
          ? String(target.table.__ivmTable.getKey(currentRow as Row))
          : String((currentRow as { id?: unknown }).id ?? ""));
      return track(target.patch(key, partial), meta?.label ? { label: meta.label } : undefined);
    },
  };
}

// ---------------------------------------------------------------------------
// 1b. createDraft (UIVM-backed staged form draft with table validation & field sugar)
// ---------------------------------------------------------------------------

export interface DraftSingletonLike<State extends object> {
  (): Readonly<State>;
  get(): Readonly<State>;
  set(partial: Partial<State>): unknown;
  replace?(next: State): unknown;
}

export interface DraftTableLike<Row extends object = any> {
  readonly __ivmTable: {
    readonly name: string;
    readonly getKey?: (row: Row) => string;
    readonly schema?: unknown;
    readonly validate?: (row: Row) => unknown;
  };
}

export interface BoundWriteHandleLike<
  Row extends object = any,
  T extends { readonly settled: Promise<unknown> } = { readonly settled: Promise<unknown> },
> {
  readonly table: DraftTableLike<Row>;
  insert(row: Row): T;
  patch(key: string, partial: Partial<Row>): T;
}

export interface DraftOptions<State extends object> extends TxStateOptions {
  /** Initial values used by `reset()` (defaults to snapshot at `createDraft` call time). */
  readonly initial?: State;
}

export interface DraftHandle<State extends object> {
  /** Reactive read of current draft fields (column-granular via UIVM auto-tracking). */
  (): Readonly<State>;
  get(): Readonly<State>;
  set(partial: Partial<State>): void;
  reset(overrides?: Partial<State>): void;
  /** Auto-tracked reactive boolean: true when any field differs from the initial baseline. */
  isDirty(): boolean;
  /** Auto-tracked array of field names currently differing from the initial baseline. */
  dirtyFields(): readonly (keyof State & string)[];
  /** Rebase the clean baseline snapshot (e.g. after saving an edited record). */
  setInitial(next: State): void;
  readonly pending: Accessor<boolean>;
  readonly errorMessage: Accessor<string | undefined>;
  error(field: string): string | undefined;
  setValidationIssues(issues: readonly ValidationIssue[], message?: string): void;
  clearErrors(): void;
  /** Strictly typed text/textarea binding (`Name`, `Value`, `AriaInvalid`, `OnInput` + error clear). */
  field<K extends keyof State & string>(name: K): readonly AttrDescriptor[];
  /** Strictly typed `<select>` binding (`Name`, `Value`, `OnChange`). */
  select<K extends keyof State & string>(name: K): readonly AttrDescriptor[];
  /** Progressively enhanced `<form>` attributes (`Method("post")`, `Action`, `Novalidate`, intercepted `OnSubmit`). */
  formAttrs(actionUrl: string, onSubmit: (event: SubmitEvent) => void): readonly AttrDescriptor[];
  /**
   * Validates `candidate` against the table's Standard Schema & `validate` hook,
   * populates inline field errors on failure, or runs `commit(valid)` + tracks
   * transaction errors/pending + optionally resets draft fields!
   */
  submit<Row extends object, T extends { readonly settled: Promise<unknown> }>(
    table: DraftTableLike<Row>,
    candidate: Row,
    commit: (valid: Row) => T,
    meta?: { readonly label?: string; readonly reset?: Partial<State> | boolean },
  ): T | undefined;
  /**
   * Shorthand for `submit(target.table, candidate, (valid) => target.insert(valid), meta)`.
   */
  insert<Row extends object, T extends { readonly settled: Promise<unknown> }>(
    target: BoundWriteHandleLike<Row, T>,
    candidate: Row,
    meta?: { readonly label?: string; readonly reset?: Partial<State> | boolean },
  ): T | undefined;
}

function runStructuralTableValidation<Row extends object>(
  table: DraftTableLike<Row>,
  candidate: Row,
): { readonly ok: true; readonly value: Row } | { readonly ok: false; readonly issues: readonly ValidationIssue[]; readonly message: string } {
  const meta = table.__ivmTable;
  let working: unknown = candidate;

  const standard = (meta.schema as { "~standard"?: { validate(v: unknown): any } } | undefined)?.[
    "~standard"
  ];
  if (standard) {
    try {
      const res = standard.validate(working);
      if (res && "issues" in res && res.issues) {
        const raw = Array.isArray(res.issues) ? res.issues : [res.issues];
        const issues: ValidationIssue[] = raw.map((issue: any) => {
          const message = issue && typeof issue.message === "string" ? issue.message : String(issue);
          const path = Array.isArray(issue?.path)
            ? issue.path
                .map((seg: any) =>
                  seg && typeof seg === "object" && "key" in seg ? String(seg.key) : String(seg),
                )
                .filter(Boolean)
                .join(".")
            : undefined;
          return path ? { path, message } : { message };
        });
        return { ok: false, issues, message: issues.map((i) => i.message).join("; ") };
      }
      if (res && res.value && typeof res.value === "object") working = res.value;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, issues: [{ message }], message };
    }
  }

  if (meta.validate) {
    try {
      const outcome = meta.validate(working as Row);
      if (outcome === false) {
        const message = `Invalid row for table ${meta.name}`;
        return { ok: false, issues: [{ message }], message };
      }
      if (typeof outcome === "string" && outcome.trim().length > 0) {
        return { ok: false, issues: [{ message: outcome }], message: outcome };
      }
      if (Array.isArray(outcome) && outcome.length > 0) {
        const issues: ValidationIssue[] = outcome.map((i: any) =>
          typeof i === "string"
            ? { message: i }
            : i.path
              ? { path: String(i.path), message: String(i.message) }
              : { message: String(i.message) },
        );
        return { ok: false, issues, message: issues.map((i) => i.message).join("; ") };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, issues: [{ message }], message };
    }
  }

  return { ok: true, value: working as Row };
}

/**
 * Turns any UIVM `SingletonHandle<State>` into a type-safe, schema-validated
 * staged form draft (`draft()`, `draft.field("title")`, `draft.select("priority")`,
 * `draft.error("title")`, `draft.submit(table, row, commit)`).
 */
export function createDraft<State extends object>(
  singleton: DraftSingletonLike<State>,
  options: DraftOptions<State> = {},
): DraftHandle<State> {
  let initialSnapshot: State = { ...(options.initial ?? singleton.get()) };
  const [baselineVer, setBaselineVer] = createSignal(0, { ownedWrite: true } as any);
  const tx = createTxState(options);

  const read = (): Readonly<State> => singleton();
  const reset = (overrides?: Partial<State>) => {
    singleton.set({ ...initialSnapshot, ...(overrides ?? {}) });
  };
  const setInitial = (next: State) => {
    initialSnapshot = { ...next };
    runWithOwner(null, () => setBaselineVer((n) => n + 1));
    if (getOwner() === null) flush();
  };
  const dirtyFields = (): readonly (keyof State & string)[] => {
    baselineVer();
    const cur = singleton() as Record<string, unknown>;
    const base = initialSnapshot as Record<string, unknown>;
    const keys = new Set([...Object.keys(base), ...Object.keys(cur)]);
    const out: Array<keyof State & string> = [];
    for (const k of keys) {
      if (!Object.is(cur[k], base[k])) out.push(k as keyof State & string);
    }
    return out;
  };
  const isDirty = (): boolean => dirtyFields().length > 0;

  return Object.assign(read, {
    get: () => singleton.get(),
    set: (partial: Partial<State>) => {
      singleton.set(partial);
    },
    reset,
    isDirty,
    dirtyFields,
    setInitial,
    pending: tx.pending,
    errorMessage: tx.errorMessage,
    error: (field: string) => tx.fieldError(field),
    setValidationIssues: tx.setValidationIssues,
    clearErrors: tx.clear,
    field<K extends keyof State & string>(name: K): readonly AttrDescriptor[] {
      return [
        h.Name(name),
        h.Attr("aria-invalid", () => (tx.fieldError(name) ? "true" : "false")),
        ...h.bindInput(
          () => (singleton() as Record<string, unknown>)[name] as string | number | null | undefined,
          (val) => {
            singleton.set({ [name]: val } as unknown as Partial<State>);
            if (tx.errorMessage()) tx.clear();
          },
        ),
      ];
    },
    select<K extends keyof State & string>(name: K): readonly AttrDescriptor[] {
      return [
        h.Name(name),
        ...h.bindSelect(
          () => String((singleton() as Record<string, unknown>)[name] ?? ""),
          (val) => {
            singleton.set({ [name]: val } as unknown as Partial<State>);
            if (tx.errorMessage()) tx.clear();
          },
        ),
      ];
    },
    formAttrs(actionUrl: string, onSubmit: (event: SubmitEvent) => void): readonly AttrDescriptor[] {
      return [
        h.Method("post"),
        h.Action(actionUrl),
        h.Novalidate(true),
        h.OnSubmit((e) => {
          e.preventDefault();
          onSubmit(e);
        }),
      ];
    },
    submit<Row extends object, T extends { readonly settled: Promise<unknown> }>(
      table: DraftTableLike<Row>,
      candidate: Row,
      commit: (valid: Row) => T,
      meta?: { readonly label?: string; readonly reset?: Partial<State> | boolean },
    ): T | undefined {
      const check = runStructuralTableValidation(table, candidate);
      if (!check.ok) {
        tx.setValidationIssues(check.issues, check.message);
        return undefined;
      }
      tx.clear();
      const result = tx.track(commit(check.value), meta?.label ? { label: meta.label } : undefined);
      if (meta?.reset === true) {
        reset();
      } else if (meta?.reset && typeof meta.reset === "object") {
        singleton.set(meta.reset);
      }
      return result;
    },
    insert<Row extends object, T extends { readonly settled: Promise<unknown> }>(
      target: BoundWriteHandleLike<Row, T>,
      candidate: Row,
      meta?: { readonly label?: string; readonly reset?: Partial<State> | boolean },
    ): T | undefined {
      const check = runStructuralTableValidation(target.table, candidate);
      if (!check.ok) {
        tx.setValidationIssues(check.issues, check.message);
        return undefined;
      }
      tx.clear();
      const result = tx.track(
        target.insert(check.value),
        meta?.label ? { label: meta.label } : undefined,
      );
      if (meta?.reset === true) {
        reset();
      } else if (meta?.reset && typeof meta.reset === "object") {
        singleton.set(meta.reset);
      }
      return result;
    },
  }) as DraftHandle<State>;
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

  runDomEffect(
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
