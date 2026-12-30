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
  untrack,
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

export interface TxFieldOptions<TValue = any> {
  /** Trim string input before patching (default `false`). */
  readonly trim?: boolean;
  /** Optional value parser (e.g. `(raw) => Number(raw)`). */
  readonly parse?: (raw: string) => TValue;
  /** Event trigger: `"change"` (default, commits on blur/Enter) or `"input"` (live with optional `debounceMs`). */
  readonly on?: "change" | "input";
  /** Debounce delay in ms when `on: "input"` (or sets `on: "input"` automatically when > 0). */
  readonly debounceMs?: number;
  /** Optional custom error/commit options forwarded to `txState.patch`. */
  readonly label?: string;
  /** Optional `aria-invalid` attribute toggle (default `true`). */
  readonly ariaInvalid?: boolean;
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
   * Applies table defaults and validates `row` against `target.table`'s schema,
   * `rules`, and `validate`, sets inline field errors on failure, or clears errors
   * and tracks `target.insert(valid)` on success.
   */
  insert<Row extends object, T extends { readonly settled: Promise<unknown> }>(
    target: BoundWriteHandleLike<Row, T>,
    row: Partial<Row>,
    meta?: { readonly label?: string },
  ): T | undefined;
  /**
   * Validates `{ ...currentRow, ...partial }` against `target.table`'s schema,
   * `rules`, and `validate`, sets inline field errors on failure, or clears errors
   * and tracks `target.patch(key, partial)` on success.
   */
  patch<Row extends object, T extends { readonly settled: Promise<unknown> }>(
    target: BoundWriteHandleLike<Row, T>,
    currentRow: Readonly<Row>,
    partial: Partial<Row>,
    meta?: { readonly label?: string; readonly key?: string },
  ): T | undefined;
  /**
   * Inline two-way field binding for live server rows (`Name`, `Value`,
   * `aria-invalid`, and `OnChange` / debounced `OnInput` calling `tx.patch`).
   */
  field<Row extends Record<string, any>, K extends keyof Row & string>(
    handle: BoundWriteHandleLike<Row>,
    row: () => Row,
    fieldName: K,
    options?: TxFieldOptions<Row[K]>,
  ): AttrDescriptor[];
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
  const safeWrite = (fn: () => void) => { runWithOwner(null, fn); if (getOwner() === null) flush(); };
  const resetErrs = () => (setError(undefined), setErrorMessage(undefined), setFieldErrors({}), setConflict(undefined));
  const clear = () => safeWrite(() => { resetErrs(); setStatus(pendingCount() > 0 ? "pending" : "idle"); });
  const setValidationIssues = (issues: readonly ValidationIssue[], message?: string) => {
    const map = issuesToFieldMap(issues);
    const summary = message ?? issues.map((i) => i.message).join("; ");
    safeWrite(() => {
      setError(undefined);
      setErrorMessage(summary || undefined);
      setFieldErrors(map);
      setStatus(issues.length ? "error" : pendingCount() > 0 ? "pending" : "idle");
    });
  };
  const track = <T extends { readonly settled: Promise<unknown> }>(txObj: T, meta?: { readonly label?: string }): T => {
    safeWrite(() => (setPendingCount((n) => n + 1), setStatus("pending"), resetErrs()));
    txObj.settled.then(
      () => {
        safeWrite(() => {
          const next = Math.max(0, pendingCount() - 1);
          setPendingCount(next);
          if (next === 0 && errorMessage() === undefined) setStatus("success");
        });
        options.onSuccess?.(meta?.label);
      },
      (err: any) => {
        const d = extractErrorDetails(err);
        const cd: ConflictDetails | undefined = isIvmConflictError(err)
          ? {
              message: err.message,
              ...(err.table !== undefined ? { table: err.table } : {}),
              ...(err.key !== undefined ? { key: err.key } : {}),
              ...(err.expectedVersion !== undefined ? { expectedVersion: err.expectedVersion } : {}),
              ...(err.actualVersion !== undefined ? { actualVersion: err.actualVersion } : {}),
              ...(err.currentRow !== undefined ? { currentRow: err.currentRow } : {}),
            }
          : undefined;
        safeWrite(() => {
          setPendingCount((n) => Math.max(0, n - 1));
          setError(err);
          setErrorMessage(d.message);
          setFieldErrors(d.fieldErrors);
          setConflict(cd);
          setStatus("error");
        });
        options.onError?.(err, d.message, meta?.label);
      },
    );
    return txObj;
  };
  const tx: TxState = {
    pending: () => pendingCount() > 0,
    pendingCount, status, error, errorMessage, fieldErrors, conflict,
    resolveConflict(s) {
      clear();
      return s === "takeTheirs" ? undefined : track(s.target.patch(s.key, s.merge), s.label ? { label: s.label } : undefined);
    },
    fieldError: (p) => fieldErrors()[p],
    setValidationIssues, clear, track,
    insert(target, row, meta) {
      const c = runStructuralTableValidation(target.table, applyStructuralTableDefaults(target.table, row as Record<string, unknown>));
      if (!c.ok) return (setValidationIssues(c.issues, c.message), undefined);
      clear();
      return track(target.insert(c.value), meta);
    },
    patch(target, cur, partial, meta) {
      const c = runStructuralTableValidation(target.table, { ...cur, ...partial } as Record<string, unknown>);
      if (!c.ok) return (setValidationIssues(c.issues, c.message), undefined);
      clear();
      const m = target.table.__ivmTable;
      const key = meta?.key ?? (m.getKey ? String(m.getKey(cur)) : String((cur as any)[m.keyColumn ?? "id"] ?? ""));
      return track(target.patch(key, partial), meta?.label ? { label: meta.label } : undefined);
    },
    field(handle, row, fieldName, opts) {
      const ms = opts?.debounceMs ?? 0;
      const live = (opts?.on ?? (ms > 0 ? "input" : "change")) === "input";
      let timer: ReturnType<typeof setTimeout> | undefined;
      let hasPending = false;
      let pendingRaw: unknown;
      const clearT = () => (clearTimeout(timer), (timer = undefined), (hasPending = false), (pendingRaw = undefined));
      if (live && ms > 0 && getOwner()) onCleanup(clearT);
      const commit = (raw: unknown) => {
        let val: any = String(raw ?? "");
        if (opts?.trim) val = val.trim();
        if (opts?.parse) val = opts.parse(val);
        const cur = untrack(row);
        if (!Object.is(val, cur[fieldName])) tx.patch(handle, cur, { [fieldName]: val } as any, opts?.label ? { label: opts.label } : undefined);
        else if (untrack(() => tx.fieldError(fieldName))) clearTxFieldError(tx, fieldName);
      };
      const flushPending = () => {
        if (!hasPending) return;
        const raw = pendingRaw;
        clearT();
        commit(raw);
      };
      return [
        h.Name(fieldName),
        h.Value(() => String(row()[fieldName] ?? "")),
        ...(opts?.ariaInvalid !== false ? [h.Attr("aria-invalid", () => (tx.fieldError(fieldName) ? "true" : null))] : []),
        ...(live
          ? ms > 0
            ? [
                h.Ref(() => clearT),
                h.OnInput((raw) => {
                  hasPending = true;
                  pendingRaw = raw;
                  clearTimeout(timer);
                  timer = setTimeout(flushPending, ms);
                }),
                h.OnBlur(flushPending),
              ]
            : [h.OnInput(commit)]
          : [h.OnChange(commit)]),
      ];
    },
  };
  return tx;
}

function clearTxFieldError(tx: TxState, name: string): void {
  const cur = untrack(tx.fieldErrors);
  if (Object.prototype.hasOwnProperty.call(cur, name)) {
    const remaining: ValidationIssue[] = [];
    for (const [k, message] of Object.entries(cur)) {
      if (k !== name) remaining.push(k === "_form" ? { message } : { path: k, message });
    }
    if (remaining.length > 0) tx.setValidationIssues(remaining);
    else tx.clear();
  } else if (Object.keys(cur).every((k) => k === "_form") && untrack(tx.errorMessage) !== undefined) {
    tx.clear();
  }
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
    readonly keyColumn?: string;
    readonly versionColumn?: string;
    readonly defaultId?: () => string;
    readonly defaults?: Partial<Row> | ((partial: Readonly<Partial<Row>>) => Partial<Row>);
    readonly rules?: Readonly<
      Record<string, ((value: any, row: Readonly<Row>) => true | void | string) | undefined>
    >;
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
  insert(row: Partial<Row>): T;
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
    candidate: Partial<Row>,
    commit: (valid: Row) => T,
    meta?: { readonly label?: string; readonly reset?: Partial<State> | boolean },
  ): T | undefined;
  /**
   * Shorthand for `submit(target.table, candidate, (valid) => target.insert(valid), meta)`.
   */
  insert<Row extends object, T extends { readonly settled: Promise<unknown> }>(
    target: BoundWriteHandleLike<Row, T>,
    candidate: Partial<Row>,
    meta?: { readonly label?: string; readonly reset?: Partial<State> | boolean },
  ): T | undefined;
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const DEFAULTS_APPLIED = Symbol.for("uivm.defaultsApplied");

function applyStructuralTableDefaults<Row extends object>(
  table: DraftTableLike<Row>,
  partial: Record<string, unknown>,
): Record<string, unknown> {
  const meta = table.__ivmTable;
  const keyColumn = meta.keyColumn ?? "id";
  const copyClean = (src: unknown, dst: Record<string, unknown>) => {
    if (!src || typeof src !== "object" || Array.isArray(src)) return;
    for (const [k, v] of Object.entries(src as Record<string, unknown>)) {
      if (!FORBIDDEN_KEYS.has(k) && !k.startsWith("$") && v !== undefined) dst[k] = v;
    }
  };
  const callerPartial: Record<string, unknown> = {};
  copyClean(partial, callerPartial);
  const out: Record<string, unknown> = {};
  if (meta.defaults !== undefined) {
    copyClean(typeof meta.defaults === "function" ? meta.defaults(callerPartial as any) : meta.defaults, out);
  }
  Object.assign(out, callerPartial);
  if ((out[keyColumn] == null || out[keyColumn] === "") && meta.defaultId) out[keyColumn] = meta.defaultId();
  if (meta.versionColumn && out[meta.versionColumn] === undefined) out[meta.versionColumn] = 1;
  Object.defineProperty(out, DEFAULTS_APPLIED, { value: meta.name, enumerable: false, configurable: true });
  return out;
}

function runStructuralTableValidation<Row extends object>(
  table: DraftTableLike<Row>,
  candidate: Record<string, unknown>,
): { readonly ok: true; readonly value: Row } | { readonly ok: false; readonly issues: readonly ValidationIssue[]; readonly message: string } {
  const meta = table.__ivmTable;
  let working: unknown = candidate;
  const issues: ValidationIssue[] = [];
  const schemaFailedFields = new Set<string>();
  let schemaFailed = false;
  const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

  const standard = (meta.schema as { "~standard"?: { validate(v: unknown): any } } | undefined)?.["~standard"];
  if (standard) {
    try {
      const res = standard.validate(working);
      if (res?.issues) {
        schemaFailed = true;
        for (const issue of Array.isArray(res.issues) ? res.issues : [res.issues]) {
          const message = typeof issue?.message === "string" ? issue.message : String(issue);
          const path = Array.isArray(issue?.path)
            ? issue.path.map((s: any) => String(s && typeof s === "object" && "key" in s ? s.key : s)).filter(Boolean).join(".")
            : undefined;
          if (path) (schemaFailedFields.add(path), issues.push({ path, message }));
          else issues.push({ message });
        }
      } else if (res?.value && typeof res.value === "object") working = res.value;
    } catch (e) { ((schemaFailed = true), issues.push({ message: errMsg(e) })); }
  }

  if (meta.rules) {
    const rec = working && typeof working === "object" && !Array.isArray(working) ? (working as Record<string, unknown>) : {};
    for (const [k, rule] of Object.entries(meta.rules)) {
      if (typeof rule !== "function") continue;
      try {
        const res = rule(rec[k], working as Readonly<Row>);
        if (typeof res === "string" && res.trim()) issues.push({ path: k, message: res });
      } catch (e) { if (!schemaFailedFields.has(k) && !schemaFailed) issues.push({ path: k, message: errMsg(e) }); }
    }
  }

  if (meta.validate) {
    try {
      const out = meta.validate(working as Row);
      if (out === false) issues.push({ message: `Invalid row for table ${meta.name}` });
      else if (typeof out === "string" && out.trim()) issues.push({ message: out });
      else if (Array.isArray(out)) {
        for (const i of out as any[]) {
          issues.push(typeof i === "string" ? { message: i } : i.path ? { path: String(i.path), message: String(i.message) } : { message: String(i.message) });
        }
      }
    } catch (e) { if (!schemaFailed) issues.push({ message: errMsg(e) }); }
  }

  if (issues.length) return { ok: false, issues, message: issues.map((i) => i.message).join("; ") };
  if (working && typeof working === "object" && (candidate as any)[DEFAULTS_APPLIED] === meta.name && (working as any)[DEFAULTS_APPLIED] !== meta.name) {
    Object.defineProperty(working, DEFAULTS_APPLIED, { value: meta.name, enumerable: false, configurable: true });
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

  const onEdit = (name: string) => (v: unknown) => {
    singleton.set({ [name]: v } as any);
    if (untrack(() => tx.fieldError(name) || tx.errorMessage())) clearTxFieldError(tx, name);
  };
  const submit: DraftHandle<State>["submit"] = (table, candidate, commit, meta) => {
    const check = runStructuralTableValidation(table, applyStructuralTableDefaults(table, candidate as Record<string, unknown>));
    if (!check.ok) return (tx.setValidationIssues(check.issues, check.message), undefined);
    tx.clear();
    const result = tx.track(commit(check.value), meta?.label ? { label: meta.label } : undefined);
    if (meta?.reset === true) { reset(); if (getOwner() === null) flush(); }
    else if (meta?.reset && typeof meta.reset === "object") { singleton.set(meta.reset); if (getOwner() === null) flush(); }
    return result;
  };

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
        ...h.bindInput(() => (singleton() as any)[name], onEdit(name)),
      ];
    },
    select<K extends keyof State & string>(name: K): readonly AttrDescriptor[] {
      return [
        h.Name(name),
        h.Attr("aria-invalid", () => (tx.fieldError(name) ? "true" : "false")),
        ...h.bindSelect(() => String((singleton() as any)[name] ?? ""), onEdit(name)),
      ];
    },
    formAttrs(actionUrl: string, onSubmit: (event: SubmitEvent) => void): readonly AttrDescriptor[] {
      return [
        h.Method("post"), h.Action(actionUrl), h.Novalidate(true),
        h.OnSubmit((e) => {
          e.preventDefault();
          const els = ((e.currentTarget ?? e.target) as any)?.elements as ArrayLike<any> | undefined;
          if (els) {
            const cur = singleton.get() as Record<string, unknown>;
            const patch: Record<string, unknown> = {};
            let changed = false;
            for (let i = 0; i < els.length; i++) {
              const el = els[i];
              const n = el?.name;
              if (
                !n ||
                el.disabled ||
                el.tagName === "BUTTON" ||
                !Object.prototype.hasOwnProperty.call(cur, n) ||
                el.type === "checkbox" ||
                el.type === "radio" ||
                el.type === "submit" ||
                el.type === "reset" ||
                el.type === "button"
              ) continue;
              if (
                typeof el.value === "string" &&
                (typeof cur[n] === "string" || (cur[n] === undefined && el.value !== "")) &&
                cur[n] !== el.value
              ) ((patch[n] = el.value), (changed = true));
            }
            if (changed) (singleton.set(patch as Partial<State>), flush());
          }
          onSubmit(e);
        }),
      ];
    },
    submit,
    insert<Row extends object, T extends { readonly settled: Promise<unknown> }>(
      target: BoundWriteHandleLike<Row, T>,
      candidate: Partial<Row>,
      meta?: { readonly label?: string; readonly reset?: Partial<State> | boolean },
    ): T | undefined {
      return submit(target.table, candidate, (v) => target.insert(v), meta);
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
  resolveSurface: (current: Route) => { readonly surface: SurfaceLike<any, any>; readonly props?: unknown } | undefined,
  client: unknown,
  options: SurfaceOutletOptions<Route> = {},
): SurfaceOutletHandle {
  const owner = getOwner();
  const [isTransitioning, setTransitioning] = createSignal(false);
  let activeHandle: SurfaceMountHandle<any> | undefined;
  const unsubs: Array<() => void> = [];
  let disposed = false;
  const detach = () => { for (const u of unsubs.splice(0)) try { u(); } catch {} };

  const watch = (req: any) => {
    detach();
    const views = req?.views;
    if (!views) return runWithOwner(null, () => setTransitioning(false));
    const streams = Object.values(views).map((v: any) => v?.rows).filter((s: any) => typeof s?.subscribe === "function");
    let sched = false;
    const recompute = (schedFlush: boolean) => {
      if (disposed) return;
      const waiting = streams.some((s: any) => s.keys().some((k: string) => Boolean(s.get(k)?.waiting)));
      runWithOwner(null, () => setTransitioning(waiting));
      if (schedFlush && !sched) {
        sched = true;
        queueMicrotask(() => ((sched = false), !disposed && flush()));
      }
    };
    for (const s of streams) unsubs.push(s.subscribe(() => recompute(true)));
    recompute(false);
  };

  let lastRoute: Route | undefined;
  runDomEffect(
    () => ((lastRoute = route()), options.key ? options.key(lastRoute) : String(lastRoute)),
    () => {
      if (disposed) return;
      const spec = resolveSurface(lastRoute as Route);
      const prev = activeHandle;
      activeHandle = undefined;
      detach();
      if (!spec) {
        prev?.unmount();
        container.textContent = "";
        runWithOwner(null, () => setTransitioning(false));
        return;
      }
      const stage = document.createElement("div");
      let next: SurfaceMountHandle<any>;
      try {
        next = runWithOwner(owner, () =>
          mountSurface(stage, spec.surface, client, {
            ...(spec.props !== undefined ? { props: spec.props } : {}),
            ...(options.services !== undefined ? { services: options.services } : {}),
          }),
        );
      } catch (err) {
        prev?.unmount();
        throw err;
      }
      activeHandle = next;
      const frag = document.createDocumentFragment();
      while (stage.firstChild) frag.appendChild(stage.firstChild);
      prev?.unmount();
      while (container.firstChild) container.removeChild(container.firstChild);
      container.appendChild(frag);
      watch(next.req);
      if (options.resetScroll && typeof window !== "undefined") window.scrollTo({ top: 0, behavior: "instant" as ScrollBehavior });
    },
  );

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    detach();
    activeHandle?.unmount();
    activeHandle = undefined;
  };
  if (owner) onCleanup(dispose);
  return { isTransitioning, dispose };
}
