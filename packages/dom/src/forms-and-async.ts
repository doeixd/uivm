/**
 * Final DOM integration helpers for `@doeixd/uivm/dom`:
 * - `createAsyncView` (Follow-up 6 §6): Solid 2.0 `<Loading>` / `<Errored>` / `h.catchError`
 *   bridge over any mounted UIVM view sharing the exact same subscription.
 * - `defineControls`, `h.formFor`, `h.field`, `h.submit`, `h.filterBar`, `h.search`,
 *   `h.selectField`, `h.resetFilters` (Follow-up 7 §§6–8): accessible headless form & filter
 *   renderers working identically in browser DOM and Node SSR (`renderToHtml`).
 *
 * Strictly zero runtime dependency on `@tanstack/db` or `@doeixd/uivm-planner`.
 */
import { NotReadyError } from "solid-js";
import {
  AsyncResult,
  Cause,
  Option,
  trackLiveStream,
  trackLiveValue,
  type Entry,
  type LiveStream,
  type LiveSubscribable,
} from "@doeixd/uivm-core";
import { h } from "./index.js";
import type { ClassValue, DomChild, LiveValueLike, MaybeAccessor } from "./types.js";

// ---------------------------------------------------------------------------
// Shared reactive reader helper (supports LiveValue, LiveValueLike, and plain Accessors)
// ---------------------------------------------------------------------------

export type ReactiveReadable<T> = LiveValueLike<T> | (() => T);

function readLive<T>(source: ReactiveReadable<T>): T {
  if (typeof source === "function") {
    const fn = source as (() => T) & Partial<LiveSubscribable<T>>;
    if (fn.get === fn) return fn();
    if (typeof fn.get === "function" && typeof fn.subscribe === "function") {
      return trackLiveValue(fn as LiveSubscribable<T>);
    }
    return fn();
  }
  return trackLiveValue(source);
}

function unwrapCauseError(cause: Cause.Cause<unknown>): unknown {
  const errOpt = Cause.findErrorOption(cause);
  if (Option.isSome(errOpt)) return errOpt.value;
  return Cause.squash(cause);
}

// ---------------------------------------------------------------------------
// 1. `createAsyncView(mountedView, options?)` (Follow-up 6 §6)
// ---------------------------------------------------------------------------

/** Structural contract matching any `MountedView<RowType>` without importing `@doeixd/uivm-planner`. */
export interface AsyncMountedViewLike<RowType = unknown, E = unknown> {
  readonly rows?: LiveStream<RowType, E>;
  readonly one?: ReactiveReadable<Entry<RowType, E> | undefined>;
  readonly loading?: ReactiveReadable<boolean>;
  values?(): readonly RowType[];
  first?(): RowType | undefined;
  dispose?(): void;
}

export interface CreateAsyncViewOptions<Mode extends "one" | "list" = "one"> {
  /**
   * `"one"` (default): reads the single/first row value (`T`).
   * `"list"`: reads the ordered array of ready row values (`readonly T[]`).
   */
  readonly mode?: Mode;
  /**
   * When `true` (default), reading during initial cold load (no value yet) throws
   * Solid 2.0's `NotReadyError` so enclosing `<Loading>` boundaries suspend.
   * When `false`, returns `undefined` (`"one"`) or `[]` (`"list"`) without suspending.
   */
  readonly suspend?: boolean;
}

export interface AsyncViewAccessor<T> {
  /**
   * Reactive read of the ready value:
   * - Throws `NotReadyError` during initial cold load when `suspend !== false`.
   * - Throws the failure error on an unrecoverable `Failure` with no `previousSuccess`.
   * - Never suspends on optimistic writes (`waiting: true` with an existing `Success` value).
   */
  (): T;
  /** Reactive boolean: `true` when initial load has settled without an unrecoverable failure. */
  ready(): boolean;
  /** Reactive boolean: `true` only during initial cold load (false once a value exists, including optimistic writes). */
  loading(): boolean;
  /** Reactive read of the current failure error, or `undefined`. */
  error(): unknown;
}

interface AsyncViewSnapshot<T> {
  readonly kind: "loading" | "error" | "ready";
  readonly value: T | undefined;
  readonly error: unknown;
}

function snapshotOne<RowType, E>(
  mountedView: AsyncMountedViewLike<RowType, E>,
): AsyncViewSnapshot<RowType> {
  const isColdLoading =
    mountedView.loading !== undefined ? Boolean(readLive(mountedView.loading)) : false;

  let entry: Entry<RowType, E> | undefined;
  if (mountedView.one !== undefined) {
    entry = readLive(mountedView.one);
  } else if (mountedView.rows !== undefined) {
    trackLiveStream(mountedView.rows);
    const firstKey = mountedView.rows.keys()[0];
    entry = firstKey !== undefined ? mountedView.rows.get(firstKey) : undefined;
  } else if (mountedView.first !== undefined) {
    const val = mountedView.first();
    if (val !== undefined) {
      return { kind: "ready", value: val, error: undefined };
    }
  }

  if (entry !== undefined) {
    if (AsyncResult.isSuccess(entry)) {
      // Optimistic write (`waiting: true`) with an existing Success value MUST NOT suspend.
      return { kind: "ready", value: entry.value, error: undefined };
    }
    if (AsyncResult.isFailure(entry)) {
      const err = unwrapCauseError(entry.cause);
      if (Option.isSome(entry.previousSuccess)) {
        // Recoverable failure: keep showing previous success without crashing the boundary.
        return { kind: "ready", value: entry.previousSuccess.value.value, error: err };
      }
      // Unrecoverable initial failure (no previous success): surface error to boundary.
      return { kind: "error", value: undefined, error: err };
    }
    // AsyncResult.Initial — initial cold load in flight.
    return { kind: "loading", value: undefined, error: undefined };
  }

  if (isColdLoading) {
    return { kind: "loading", value: undefined, error: undefined };
  }
  return { kind: "ready", value: undefined, error: undefined };
}

function snapshotList<RowType, E>(
  mountedView: AsyncMountedViewLike<RowType, E>,
): AsyncViewSnapshot<readonly RowType[]> {
  const isColdLoading =
    mountedView.loading !== undefined ? Boolean(readLive(mountedView.loading)) : false;

  if (mountedView.rows !== undefined) {
    trackLiveStream(mountedView.rows);
    const keys = mountedView.rows.keys();
    const values: RowType[] = [];
    let anyInitial = false;
    let hasUnrecoverable = false;
    let unrecoverableError: unknown = undefined;
    let recoverableError: unknown = undefined;

    for (let i = 0; i < keys.length; i++) {
      const entry = mountedView.rows.get(keys[i]!);
      if (!entry) continue;
      if (AsyncResult.isSuccess(entry)) {
        values.push(entry.value);
      } else if (AsyncResult.isFailure(entry)) {
        const err = unwrapCauseError(entry.cause);
        if (Option.isSome(entry.previousSuccess)) {
          values.push(entry.previousSuccess.value.value);
          if (recoverableError === undefined) recoverableError = err;
        } else if (!hasUnrecoverable) {
          hasUnrecoverable = true;
          unrecoverableError = err;
        }
      } else {
        anyInitial = true;
      }
    }

    if (values.length === 0 && hasUnrecoverable) {
      return { kind: "error", value: undefined, error: unrecoverableError };
    }
    if (values.length === 0 && (isColdLoading || anyInitial)) {
      return { kind: "loading", value: undefined, error: undefined };
    }
    return {
      kind: "ready",
      value: values,
      error: hasUnrecoverable ? unrecoverableError : recoverableError,
    };
  }

  const values = mountedView.values ? mountedView.values() : [];
  if (values.length === 0 && isColdLoading) {
    return { kind: "loading", value: undefined, error: undefined };
  }
  return { kind: "ready", value: values, error: undefined };
}

/**
 * Wraps an already-mounted UIVM view (`MountedView`-like) in a Solid 2.0 async
 * accessor sharing the exact same subscription (zero extra mounts/cuts).
 */
export function createAsyncView<RowType, E = unknown>(
  mountedView: AsyncMountedViewLike<RowType, E>,
  options: CreateAsyncViewOptions<"list">,
): AsyncViewAccessor<readonly RowType[]>;
export function createAsyncView<RowType, E = unknown>(
  mountedView: AsyncMountedViewLike<RowType, E>,
  options: CreateAsyncViewOptions<"one"> & { readonly suspend: false },
): AsyncViewAccessor<RowType | undefined>;
export function createAsyncView<RowType, E = unknown>(
  mountedView: AsyncMountedViewLike<RowType, E>,
  options?: CreateAsyncViewOptions<"one">,
): AsyncViewAccessor<RowType>;
export function createAsyncView<RowType, E = unknown>(
  mountedView: AsyncMountedViewLike<RowType, E>,
  options?: CreateAsyncViewOptions<"one" | "list">,
): AsyncViewAccessor<any> {
  const mode = options?.mode ?? "one";
  const suspend = options?.suspend !== false;
  const readSnapshot = (): AsyncViewSnapshot<any> =>
    mode === "list" ? snapshotList(mountedView) : snapshotOne(mountedView);

  const read = (): any => {
    const snap = readSnapshot();
    if (snap.kind === "error") {
      throw snap.error;
    }
    if (snap.kind === "loading") {
      if (suspend) throw new NotReadyError(mountedView);
      return mode === "list" ? [] : undefined;
    }
    return snap.value;
  };

  return Object.assign(read, {
    ready(): boolean {
      return readSnapshot().kind === "ready";
    },
    loading(): boolean {
      return readSnapshot().kind === "loading";
    },
    error(): unknown {
      return readSnapshot().error;
    },
  });
}

// ---------------------------------------------------------------------------
// 2. Structural Headless Form & Filter Contracts (Follow-up 7 §§6–8)
// ---------------------------------------------------------------------------

export interface FormFieldOptionLike<V extends string = string> {
  readonly value: V;
  readonly label: string;
}

export type FieldControlKindLike =
  | "text"
  | "string"
  | "textarea"
  | "number"
  | "boolean"
  | "checkbox"
  | "enum"
  | "select"
  | "date"
  | "relation"
  | (string & {});

export interface FormFieldHandleLike<V = any> {
  readonly id: string;
  readonly errorId: string;
  readonly name: string;
  readonly label: string;
  readonly description?: string;
  readonly placeholder?: string;
  readonly control: FieldControlKindLike;
  readonly rows?: number;
  readonly step?: number;
  readonly required: boolean;
  readonly nullable?: boolean;
  readonly options: readonly FormFieldOptionLike[];
  readonly value: ReactiveReadable<V>;
  readonly error: ReactiveReadable<string | undefined>;
  readonly touched?: ReactiveReadable<boolean>;
  readonly dirty?: ReactiveReadable<boolean>;
  set(nextValue: V): void;
  blur?(): void;
  attrs?(): Record<string, unknown>;
}

export interface HiddenContextInputLike {
  readonly type?: string;
  readonly name: string;
  readonly value: string;
}

export interface HeadlessFormLike {
  readonly id: string;
  readonly fields: Readonly<Record<string, FormFieldHandleLike<any>>>;
  readonly pending: ReactiveReadable<boolean>;
  readonly error: ReactiveReadable<string | undefined>;
  readonly errors?: ReactiveReadable<Readonly<Record<string, string | undefined>>>;
  readonly dirty?: ReactiveReadable<boolean>;
  contextInputs?(): readonly HiddenContextInputLike[];
  attrs(): {
    readonly id?: string;
    readonly method?: string;
    readonly action?: string;
    readonly noValidate?: boolean;
    readonly onSubmit?: (event?: any) => unknown;
  };
}

export interface FieldControlRenderContext {
  readonly id: string;
  readonly errorId: string;
  readonly name: string;
  readonly attrs: Record<string, unknown>;
}

export type ControlRenderer<V = any> = (
  field: FormFieldHandleLike<V>,
  context: FieldControlRenderContext,
) => DomChild;

export interface ControlsRegistry {
  readonly string?: ControlRenderer<string>;
  readonly text?: ControlRenderer<string>;
  readonly textarea?: ControlRenderer<string>;
  readonly number?: ControlRenderer<number | string | null>;
  readonly boolean?: ControlRenderer<boolean>;
  readonly checkbox?: ControlRenderer<boolean>;
  readonly enum?: ControlRenderer<string>;
  readonly select?: ControlRenderer<string>;
  readonly date?: ControlRenderer<string>;
  readonly relation?: ControlRenderer<any>;
  readonly [kind: string]: ControlRenderer<any> | undefined;
}

export interface FieldRenderOptions {
  readonly controls?: ControlsRegistry;
  readonly class?: ClassValue;
  readonly controlClass?: ClassValue;
  readonly hideLabel?: boolean;
}

export interface SubmitButtonOptions {
  readonly label?: string;
  readonly pendingLabel?: string;
  readonly class?: ClassValue;
  readonly disabled?: MaybeAccessor<boolean>;
}

export interface FormForOptions {
  readonly submitLabel?: string;
  readonly pendingLabel?: string;
  readonly controls?: ControlsRegistry;
  readonly class?: ClassValue;
  readonly fieldClass?: ClassValue;
  readonly submitClass?: ClassValue;
  readonly id?: string;
  readonly fields?: readonly string[];
}

export interface FilterFieldHandleLike<V = any> {
  readonly name: string;
  readonly label: string;
  readonly urlKey?: string;
  readonly placeholder?: string;
  readonly allValue?: string;
  readonly options: readonly FormFieldOptionLike[];
  readonly value: ReactiveReadable<V>;
  set(nextValue: V): void;
  reset(): void;
}

export interface HeadlessFiltersLike {
  readonly def?: {
    readonly fieldNames?: readonly string[];
    readonly fields?: Readonly<
      Record<
        string,
        {
          readonly name?: string;
          readonly kind?: string;
          readonly label?: string;
          readonly placeholder?: string;
          readonly options?: readonly FormFieldOptionLike[];
        }
      >
    >;
  };
  readonly state?: ReactiveReadable<Readonly<Record<string, unknown>>>;
  readonly isDefault?: ReactiveReadable<boolean>;
  readonly fields: Readonly<Record<string, FilterFieldHandleLike<any>>>;
  reset(): void;
}

export interface SearchFieldOptions {
  readonly id?: string;
  readonly label?: string;
  readonly placeholder?: string;
  readonly class?: ClassValue;
  readonly inputClass?: ClassValue;
  readonly hideLabel?: boolean;
}

export interface SelectFieldOptions {
  readonly id?: string;
  readonly label?: string;
  readonly class?: ClassValue;
  readonly selectClass?: ClassValue;
  readonly hideLabel?: boolean;
}

export interface ResetFiltersOptions {
  readonly label?: string;
  readonly class?: ClassValue;
  readonly disableWhenDefault?: boolean;
}

export interface FilterBarOptions {
  readonly class?: ClassValue;
  readonly resetLabel?: string;
  readonly showReset?: boolean;
  readonly hideLabels?: boolean;
  readonly role?: string;
  readonly ariaLabel?: string;
}

// ---------------------------------------------------------------------------
// 3. `defineControls` & Headless Form Renderers
// ---------------------------------------------------------------------------

/** Returns a frozen, typed control registry for `h.field` / `h.formFor`. */
export function defineControls<const R extends ControlsRegistry>(registry: R): Readonly<R> {
  return Object.freeze({ ...registry });
}

const CONTROL_ALIASES: Readonly<Record<string, string>> = {
  text: "string",
  string: "text",
  checkbox: "boolean",
  boolean: "checkbox",
  select: "enum",
  enum: "select",
};

function resolveCustomControl(
  control: string,
  registry: ControlsRegistry | undefined,
): ControlRenderer<any> | undefined {
  if (!registry) return undefined;
  const direct = registry[control];
  if (typeof direct === "function") return direct;
  const alias = CONTROL_ALIASES[control];
  if (alias) {
    const aliased = registry[alias];
    if (typeof aliased === "function") return aliased;
  }
  return undefined;
}

const MANAGED_FIELD_ATTR_KEYS = new Set([
  "id",
  "name",
  "required",
  "type",
  "value",
  "checked",
  "aria-invalid",
  "aria-describedby",
  "onInput",
  "onChange",
  "onBlur",
  "class",
]);

function formatControlValue(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

function parseNumberControlValue(raw: string, nullable?: boolean): number | string | null {
  if (raw === "") return nullable ? null : "";
  const num = Number(raw);
  return Number.isNaN(num) ? raw : num;
}

function buildFieldControlProps(
  field: FormFieldHandleLike<any>,
  controlClass: ClassValue | undefined,
): { readonly props: Record<string, unknown>; readonly rawType: string | undefined } {
  const rawAttrs = field.attrs ? field.attrs() : {};
  const props: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(rawAttrs)) {
    if (MANAGED_FIELD_ATTR_KEYS.has(key) || val === undefined) continue;
    props[key] = val;
  }

  props.id = field.id;
  props.name = field.name;
  props.required = field.required;
  props["aria-invalid"] = () => (readLive(field.error) ? "true" : "false");
  props["aria-describedby"] = () => (readLive(field.error) ? field.errorId : undefined);
  props.onBlur = () => {
    field.blur?.();
  };
  if (controlClass !== undefined) props.class = controlClass;
  if (field.placeholder !== undefined && props.placeholder === undefined) {
    props.placeholder = field.placeholder;
  }
  if (field.rows !== undefined && props.rows === undefined) {
    props.rows = field.rows;
  }
  if (field.step !== undefined && props.step === undefined) {
    props.step = field.step;
  }

  const control = field.control;
  if (control === "checkbox" || control === "boolean") {
    props.type = "checkbox";
    props.checked = () => Boolean(readLive(field.value));
    props.onChange = (checked: boolean) => {
      field.set(Boolean(checked));
    };
  } else if (control === "select" || control === "enum") {
    props.value = () => formatControlValue(readLive(field.value));
    props.onChange = (val: string) => {
      field.set(val);
    };
  } else if (control === "number") {
    props.type = "number";
    props.value = () => formatControlValue(readLive(field.value));
    const onNum = (val: string) => {
      field.set(parseNumberControlValue(val, field.nullable));
    };
    props.onInput = onNum;
    props.onChange = onNum;
  } else if (control === "textarea") {
    props.value = () => formatControlValue(readLive(field.value));
    const onStr = (val: string) => {
      field.set(val);
    };
    props.onInput = onStr;
    props.onChange = onStr;
  } else {
    const rawType = typeof rawAttrs.type === "string" && rawAttrs.type ? rawAttrs.type : undefined;
    props.type = control === "date" ? "date" : (rawType ?? "text");
    props.value = () => formatControlValue(readLive(field.value));
    const onStr = (val: string) => {
      field.set(val);
    };
    props.onInput = onStr;
    props.onChange = onStr;
  }

  return {
    props,
    rawType: typeof rawAttrs.type === "string" ? rawAttrs.type : undefined,
  };
}

/** Accessible field renderer (`h.field`): wrapper + `<label>` + control + `role="alert"` error. */
export function renderField<V = any>(
  field: FormFieldHandleLike<V>,
  options?: FieldRenderOptions,
): HTMLDivElement {
  const { props } = buildFieldControlProps(field, options?.controlClass);
  const custom = resolveCustomControl(field.control, options?.controls);

  let controlNode: DomChild;
  if (custom) {
    controlNode = custom(field, {
      id: field.id,
      errorId: field.errorId,
      name: field.name,
      attrs: props,
    });
  } else if (field.control === "textarea") {
    controlNode = h.textarea(props as any);
  } else if (field.control === "select" || field.control === "enum") {
    controlNode = h.select(
      props as any,
      ...field.options.map((opt) =>
        h.option(
          {
            value: opt.value,
            selected: () => formatControlValue(readLive(field.value)) === opt.value,
          },
          opt.label,
        ),
      ),
    );
  } else {
    controlNode = h.input(props as any);
  }

  return h.div(
    {
      class: options?.class ? ["uivm-field", options.class] : "uivm-field",
      "data-field": field.name,
    },
    !options?.hideLabel && h.label({ class: "uivm-field-label", for: field.id }, field.label),
    field.description && h.p({ class: "uivm-field-description" }, field.description),
    controlNode,
    h.show(
      () => readLive(field.error),
      (msg) => h.p({ id: field.errorId, class: "uivm-field-error", role: "alert" }, msg),
    ),
  );
}

/** Accessible submit button renderer (`h.submit`) bound to `form.pending`. */
export function renderSubmit(
  form: HeadlessFormLike,
  labelOrOptions?: string | SubmitButtonOptions,
): HTMLButtonElement {
  const opts: SubmitButtonOptions =
    typeof labelOrOptions === "string" ? { label: labelOrOptions } : (labelOrOptions ?? {});
  const label = opts.label ?? "Submit";
  const pendingLabel = opts.pendingLabel ?? "Submitting…";
  const extraDisabled = opts.disabled;

  return h.button(
    {
      type: "submit",
      class: opts.class ? ["uivm-submit", opts.class] : "uivm-submit",
      disabled: () => {
        if (readLive(form.pending)) return true;
        return typeof extraDisabled === "function" ? Boolean(extraDisabled()) : Boolean(extraDisabled);
      },
      "aria-busy": () => (readLive(form.pending) ? "true" : undefined),
    },
    () => (readLive(form.pending) ? pendingLabel : label),
  );
}

/** Accessible complete form renderer (`h.formFor`) with hidden context inputs, fields, error summary, and submit button. */
export function renderFormFor(
  form: HeadlessFormLike,
  options?: FormForOptions,
): HTMLFormElement {
  const rawAttrs = form.attrs() as Record<string, unknown>;
  const formId = options?.id ?? (typeof rawAttrs.id === "string" ? rawAttrs.id : form.id);
  const rebaseFieldIds = options?.id !== undefined && options.id !== form.id;
  const formProps: Record<string, unknown> = {
    ...rawAttrs,
    id: formId,
    class: options?.class ? ["uivm-form", options.class] : "uivm-form",
  };

  const selectedFields = options?.fields
    ? options.fields
        .map((k) => form.fields[k])
        .filter((f): f is FormFieldHandleLike<any> => f !== undefined)
    : Object.values(form.fields);

  const hiddenInputs = form.contextInputs
    ? h.for(() => form.contextInputs!(), {
        keyed: (inp) => inp.name,
        render: (inp) =>
          h.input({
            type: "hidden",
            name: () => inp().name,
            value: () => inp().value,
          }),
      })
    : null;

  return h.form(
    formProps as any,
    hiddenInputs,
    h.show(
      () => readLive(form.error),
      (msg) =>
        h.div(
          {
            id: `${formId}-error`,
            class: "uivm-form-error",
            role: "alert",
            tabindex: -1,
          },
          msg,
        ),
    ),
    ...selectedFields.map((field) => {
      const fieldHandle: FormFieldHandleLike<any> = rebaseFieldIds
        ? {
            ...field,
            id: `${formId}-${field.name}`,
            errorId: `${formId}-${field.name}-error`,
            set: (v: any) => field.set(v),
            ...(field.blur ? { blur: () => field.blur!() } : {}),
            ...(field.attrs ? { attrs: () => field.attrs!() } : {}),
          }
        : field;
      return renderField(fieldHandle, {
        controls: options?.controls,
        class: options?.fieldClass,
      });
    }),
    renderSubmit(form, {
      label: options?.submitLabel,
      pendingLabel: options?.pendingLabel,
      class: options?.submitClass,
    }),
  );
}

// ---------------------------------------------------------------------------
// 4. Headless Filter Renderers (`h.search`, `h.selectField`, `h.resetFilters`, `h.filterBar`)
// ---------------------------------------------------------------------------

let filterControlCounter = 0;
function nextFilterControlId(name: string): string {
  return `uivm-filter-${name}-${++filterControlCounter}`;
}

/** Accessible search input renderer (`h.search`) wired to a filter field handle. */
export function renderSearch(
  field: FilterFieldHandleLike<string>,
  options?: SearchFieldOptions,
): HTMLDivElement {
  const inputId = options?.id ?? nextFilterControlId(field.name);
  const label = options?.label ?? field.label;
  const placeholder = options?.placeholder ?? field.placeholder ?? `Search ${label.toLowerCase()}…`;

  return h.div(
    {
      class: options?.class
        ? ["uivm-filter", "uivm-filter-search", options.class]
        : ["uivm-filter", "uivm-filter-search"],
      "data-filter": field.name,
    },
    !options?.hideLabel && h.label({ class: "uivm-filter-label", for: inputId }, label),
    h.input({
      id: inputId,
      type: "search",
      name: field.urlKey ?? field.name,
      class: options?.inputClass ?? "uivm-search-input",
      placeholder,
      "aria-label": options?.hideLabel ? label : undefined,
      value: () => formatControlValue(readLive(field.value)),
      onInput: (val: string) => field.set(val),
      onChange: (val: string) => field.set(val),
    }),
  );
}

/** Accessible select filter renderer (`h.selectField`) wired to a filter field handle. */
export function renderSelectField<V = any>(
  field: FilterFieldHandleLike<V>,
  options?: SelectFieldOptions,
): HTMLDivElement {
  const selectId = options?.id ?? nextFilterControlId(field.name);
  const label = options?.label ?? field.label;

  return h.div(
    {
      class: options?.class
        ? ["uivm-filter", "uivm-filter-select", options.class]
        : ["uivm-filter", "uivm-filter-select"],
      "data-filter": field.name,
    },
    !options?.hideLabel && h.label({ class: "uivm-filter-label", for: selectId }, label),
    h.select(
      {
        id: selectId,
        name: field.urlKey ?? field.name,
        class: options?.selectClass ?? "uivm-select-input",
        "aria-label": options?.hideLabel ? label : undefined,
        value: () => formatControlValue(readLive(field.value)),
        onChange: (val: string) => field.set(val as V),
      },
      ...field.options.map((opt) =>
        h.option(
          {
            value: opt.value,
            selected: () => formatControlValue(readLive(field.value)) === opt.value,
          },
          opt.label,
        ),
      ),
    ),
  );
}

/** Accessible filter reset button renderer (`h.resetFilters`) wired to `filters.reset()`. */
export function renderResetFilters(
  filters: HeadlessFiltersLike,
  labelOrOptions?: string | ResetFiltersOptions,
): HTMLButtonElement {
  const opts: ResetFiltersOptions =
    typeof labelOrOptions === "string" ? { label: labelOrOptions } : (labelOrOptions ?? {});
  const label = opts.label ?? "Reset filters";
  const disableWhenDefault = opts.disableWhenDefault !== false;

  return h.button(
    {
      type: "button",
      class: opts.class ? ["uivm-filter-reset", opts.class] : "uivm-filter-reset",
      disabled:
        disableWhenDefault && filters.isDefault !== undefined
          ? () => Boolean(readLive(filters.isDefault!))
          : undefined,
      onClick: () => filters.reset(),
    },
    label,
  );
}

/** Accessible complete filter bar renderer (`h.filterBar`) for any `HeadlessFilters` handle. */
export function renderFilterBar(
  filters: HeadlessFiltersLike,
  options?: FilterBarOptions,
): HTMLDivElement {
  const fieldsMeta = filters.def?.fields;
  const orderedNames = filters.def?.fieldNames ?? Object.keys(filters.fields);
  const children: DomChild[] = [];

  for (const name of orderedNames) {
    const field = filters.fields[name];
    if (!field) continue;
    const meta = fieldsMeta?.[name];
    const kind = meta?.kind;

    if (kind === "search" || name === "search") {
      children.push(
        renderSearch(field, {
          placeholder: meta?.placeholder,
          hideLabel: options?.hideLabels,
        }),
      );
    } else if (field.options && field.options.length > 0) {
      children.push(
        renderSelectField(field, {
          hideLabel: options?.hideLabels,
        }),
      );
    } else if (kind === "boolean") {
      const id = nextFilterControlId(field.name);
      children.push(
        h.div(
          { class: ["uivm-filter", "uivm-filter-checkbox"], "data-filter": field.name },
          !options?.hideLabels && h.label({ class: "uivm-filter-label", for: id }, field.label),
          h.input({
            id,
            type: "checkbox",
            name: field.urlKey ?? field.name,
            "aria-label": options?.hideLabels ? field.label : undefined,
            checked: () => Boolean(readLive(field.value)),
            onChange: (checked: boolean) => field.set(Boolean(checked)),
          }),
        ),
      );
    } else {
      const id = nextFilterControlId(field.name);
      const isNum = kind === "number";
      children.push(
        h.div(
          {
            class: ["uivm-filter", isNum ? "uivm-filter-number" : "uivm-filter-text"],
            "data-filter": field.name,
          },
          !options?.hideLabels && h.label({ class: "uivm-filter-label", for: id }, field.label),
          h.input({
            id,
            type: isNum ? "number" : "text",
            name: field.urlKey ?? field.name,
            "aria-label": options?.hideLabels ? field.label : undefined,
            value: () => formatControlValue(readLive(field.value)),
            onInput: (val: string) => field.set(isNum ? Number(val) : val),
            onChange: (val: string) => field.set(isNum ? Number(val) : val),
          }),
        ),
      );
    }
  }

  if (options?.showReset !== false) {
    children.push(renderResetFilters(filters, options?.resetLabel));
  }

  return h.div(
    {
      class: options?.class ? ["uivm-filter-bar", options.class] : "uivm-filter-bar",
      role: options?.role ?? "search",
      "aria-label": options?.ariaLabel ?? "Filters",
    },
    ...children,
  );
}
