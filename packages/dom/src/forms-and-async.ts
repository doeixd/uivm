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

const mkSnap = (kind: "loading" | "error" | "ready", value?: any, error?: unknown): AsyncViewSnapshot<any> => ({ kind, value, error });

function snapshotOne<RowType, E>(v: AsyncMountedViewLike<RowType, E>): AsyncViewSnapshot<RowType> {
  const cold = v.loading !== undefined && Boolean(readLive(v.loading));
  let entry: Entry<RowType, E> | undefined;
  if (v.one !== undefined) entry = readLive(v.one);
  else if (v.rows !== undefined) {
    trackLiveStream(v.rows);
    const k = v.rows.keys()[0];
    entry = k !== undefined ? v.rows.get(k) : undefined;
  } else if (v.first) {
    const val = v.first();
    if (val !== undefined) return mkSnap("ready", val);
  }
  if (entry) {
    if (AsyncResult.isSuccess(entry)) return mkSnap("ready", entry.value);
    if (AsyncResult.isFailure(entry)) {
      const err = unwrapCauseError(entry.cause);
      return Option.isSome(entry.previousSuccess)
        ? mkSnap("ready", entry.previousSuccess.value.value, err)
        : mkSnap("error", undefined, err);
    }
    return mkSnap("loading");
  }
  return mkSnap(cold ? "loading" : "ready");
}

function snapshotList<RowType, E>(v: AsyncMountedViewLike<RowType, E>): AsyncViewSnapshot<readonly RowType[]> {
  const cold = v.loading !== undefined && Boolean(readLive(v.loading));
  if (v.rows !== undefined) {
    trackLiveStream(v.rows);
    const values: RowType[] = [];
    let anyInit = false;
    let hasUnrec = false;
    let unrecErr: unknown;
    let recErr: unknown;
    for (const k of v.rows.keys()) {
      const e = v.rows.get(k);
      if (!e) continue;
      if (AsyncResult.isSuccess(e)) values.push(e.value);
      else if (AsyncResult.isFailure(e)) {
        const err = unwrapCauseError(e.cause);
        if (Option.isSome(e.previousSuccess)) {
          values.push(e.previousSuccess.value.value);
          if (recErr === undefined) recErr = err;
        } else if (!hasUnrec) {
          hasUnrec = true;
          unrecErr = err;
        }
      } else anyInit = true;
    }
    if (!values.length && hasUnrec) return mkSnap("error", undefined, unrecErr);
    if (!values.length && (cold || anyInit)) return mkSnap("loading");
    return mkSnap("ready", values, hasUnrec ? unrecErr : recErr);
  }
  const values = v.values ? v.values() : [];
  return !values.length && cold ? mkSnap("loading") : mkSnap("ready", values);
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

const MANAGED_FIELD_ATTR_KEYS = /*@__PURE__*/ new Set([
  "id", "name", "required", "type", "value", "checked", "aria-invalid", "aria-describedby", "onInput", "onChange", "onBlur", "class",
]);
const fmtVal = (v: unknown): string => (v == null ? "" : String(v));
const cls = (base: string, extra?: ClassValue): ClassValue => (extra ? [base, extra] : base);
const readValStr = (v: ReactiveReadable<any>) => () => fmtVal(readLive(v));
const parseNum = (raw: string, nullable?: boolean): number | string | null => {
  if (raw === "") return nullable ? null : "";
  const n = Number(raw);
  return Number.isNaN(n) ? raw : n;
};
const renderOptions = (opts: readonly FormFieldOptionLike[], readVal: () => unknown) =>
  opts.map((o) => h.option({ value: o.value, selected: () => fmtVal(readVal()) === o.value }, o.label));

function buildFieldControlProps(field: FormFieldHandleLike<any>, controlClass: ClassValue | undefined) {
  const rawAttrs = field.attrs ? field.attrs() : {};
  const props: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawAttrs)) {
    if (!MANAGED_FIELD_ATTR_KEYS.has(k) && v !== undefined) props[k] = v;
  }
  Object.assign(props, {
    id: field.id,
    name: field.name,
    required: field.required,
    "aria-invalid": () => (readLive(field.error) ? "true" : "false"),
    "aria-describedby": () => (readLive(field.error) ? field.errorId : undefined),
    onBlur: () => field.blur?.(),
  });
  if (controlClass !== undefined) props.class = controlClass;
  if (field.placeholder !== undefined && props.placeholder === undefined) props.placeholder = field.placeholder;
  if (field.rows !== undefined && props.rows === undefined) props.rows = field.rows;
  if (field.step !== undefined && props.step === undefined) props.step = field.step;

  const ctrl = field.control;
  if (ctrl === "checkbox" || ctrl === "boolean") {
    props.type = "checkbox";
    props.checked = () => Boolean(readLive(field.value));
    props.onChange = (c: boolean) => field.set(Boolean(c));
  } else if (ctrl === "select" || ctrl === "enum") {
    props.value = readValStr(field.value);
    props.onChange = (v: string) => field.set(v);
  } else {
    if (ctrl !== "textarea") {
      props.type = ctrl === "number" || ctrl === "date" ? ctrl : (typeof rawAttrs.type === "string" && rawAttrs.type) || "text";
    }
    props.value = readValStr(field.value);
    props.onInput = props.onChange = ctrl === "number" ? (v: string) => field.set(parseNum(v, field.nullable)) : (v: string) => field.set(v);
  }
  return props;
}

export function renderField<V = any>(field: FormFieldHandleLike<V>, options?: FieldRenderOptions): HTMLDivElement {
  const props = buildFieldControlProps(field, options?.controlClass);
  const custom = resolveCustomControl(field.control, options?.controls);
  const controlNode: DomChild = custom
    ? custom(field, { id: field.id, errorId: field.errorId, name: field.name, attrs: props })
    : field.control === "textarea"
      ? h.textarea(props as any)
      : field.control === "select" || field.control === "enum"
        ? h.select(props as any, ...renderOptions(field.options, () => readLive(field.value)))
        : h.input(props as any);

  return h.div(
    { class: cls("uivm-field", options?.class), "data-field": field.name },
    !options?.hideLabel && h.label({ class: "uivm-field-label", for: field.id }, field.label),
    field.description && h.p({ class: "uivm-field-description" }, field.description),
    controlNode,
    h.show(() => readLive(field.error), (msg) => h.p({ id: field.errorId, class: "uivm-field-error", role: "alert" }, msg)),
  );
}

export function renderSubmit(form: HeadlessFormLike, labelOrOptions?: string | SubmitButtonOptions): HTMLButtonElement {
  const o: SubmitButtonOptions = typeof labelOrOptions === "string" ? { label: labelOrOptions } : (labelOrOptions ?? {});
  const label = o.label ?? "Submit";
  const pendingLabel = o.pendingLabel ?? "Submitting…";
  const extra = o.disabled;
  return h.button(
    {
      type: "submit",
      class: cls("uivm-submit", o.class),
      disabled: () => Boolean(readLive(form.pending) || (typeof extra === "function" ? extra() : extra)),
      "aria-busy": () => (readLive(form.pending) ? "true" : undefined),
    },
    () => (readLive(form.pending) ? pendingLabel : label),
  );
}

export function renderFormFor(form: HeadlessFormLike, options?: FormForOptions): HTMLFormElement {
  const rawAttrs = form.attrs() as Record<string, unknown>;
  const formId = options?.id ?? (typeof rawAttrs.id === "string" ? rawAttrs.id : form.id);
  const rebase = options?.id !== undefined && options.id !== form.id;
  const selected = options?.fields
    ? options.fields.map((k) => form.fields[k]).filter((f): f is FormFieldHandleLike<any> => !!f)
    : Object.values(form.fields);

  return h.form(
    Object.assign({}, rawAttrs, { id: formId, class: cls("uivm-form", options?.class) }) as any,
    form.contextInputs
      ? h.for(() => form.contextInputs!(), {
          keyed: (i) => i.name,
          render: (i) => h.input({ type: "hidden", name: () => i().name, value: () => i().value }),
        })
      : null,
    h.show(() => readLive(form.error), (msg) => h.div({ id: `${formId}-error`, class: "uivm-form-error", role: "alert", tabindex: -1 }, msg)),
    ...selected.map((f) => {
      const rf = rebase
        ? Object.assign({}, f, { id: `${formId}-${f.name}`, errorId: `${formId}-${f.name}-error`, set: (v: any) => f.set(v) }, f.blur && { blur: () => f.blur!() }, f.attrs && { attrs: () => f.attrs!() })
        : f;
      return renderField(rf, { controls: options?.controls, class: options?.fieldClass });
    }),
    renderSubmit(form, { label: options?.submitLabel, pendingLabel: options?.pendingLabel, class: options?.submitClass }),
  );
}

let filterCtrlSeq = 0;
const nextFilterId = (name: string) => `uivm-filter-${name}-${++filterCtrlSeq}`;

function renderFilterWrap(
  field: FilterFieldHandleLike<any>,
  kindCls: string,
  extraCls: ClassValue | undefined,
  id: string,
  label: string,
  hideLabel: boolean | undefined,
  control: DomChild,
): HTMLDivElement {
  return h.div(
    { class: extraCls ? ["uivm-filter", kindCls, extraCls] : ["uivm-filter", kindCls], "data-filter": field.name },
    !hideLabel && h.label({ class: "uivm-filter-label", for: id }, label),
    control,
  );
}

const filterBaseProps = (field: FilterFieldHandleLike<any>, id: string, label: string, hide?: boolean) => ({
  id,
  name: field.urlKey ?? field.name,
  "aria-label": hide ? label : undefined,
});

export function renderSearch(field: FilterFieldHandleLike<string>, o?: SearchFieldOptions): HTMLDivElement {
  const id = o?.id ?? nextFilterId(field.name);
  const label = o?.label ?? field.label;
  const set = (v: string) => field.set(v);
  return renderFilterWrap(field, "uivm-filter-search", o?.class, id, label, o?.hideLabel, h.input(Object.assign(
    filterBaseProps(field, id, label, o?.hideLabel),
    {
      type: "search" as const,
      class: o?.inputClass ?? "uivm-search-input",
      placeholder: o?.placeholder ?? field.placeholder ?? `Search ${label.toLowerCase()}…`,
      value: readValStr(field.value),
      onInput: set,
      onChange: set,
    },
  )));
}

export function renderSelectField<V = any>(field: FilterFieldHandleLike<V>, o?: SelectFieldOptions): HTMLDivElement {
  const id = o?.id ?? nextFilterId(field.name);
  const label = o?.label ?? field.label;
  return renderFilterWrap(field, "uivm-filter-select", o?.class, id, label, o?.hideLabel, h.select(
    Object.assign(filterBaseProps(field, id, label, o?.hideLabel), {
      class: o?.selectClass ?? "uivm-select-input",
      value: readValStr(field.value),
      onChange: (v: string) => field.set(v as V),
    }),
    ...renderOptions(field.options, () => readLive(field.value)),
  ));
}

export function renderResetFilters(filters: HeadlessFiltersLike, labelOrOptions?: string | ResetFiltersOptions): HTMLButtonElement {
  const o: ResetFiltersOptions = typeof labelOrOptions === "string" ? { label: labelOrOptions } : (labelOrOptions ?? {});
  return h.button(
    {
      type: "button",
      class: cls("uivm-filter-reset", o.class),
      disabled: o.disableWhenDefault !== false && filters.isDefault ? () => Boolean(readLive(filters.isDefault!)) : undefined,
      onClick: () => filters.reset(),
    },
    o.label ?? "Reset filters",
  );
}

export function renderFilterBar(filters: HeadlessFiltersLike, o?: FilterBarOptions): HTMLDivElement {
  const fieldsMeta = filters.def?.fields;
  const children: DomChild[] = [];
  for (const name of filters.def?.fieldNames ?? Object.keys(filters.fields)) {
    const field = filters.fields[name];
    if (!field) continue;
    const meta = fieldsMeta?.[name];
    const kind = meta?.kind;
    if (kind === "search" || name === "search") {
      children.push(renderSearch(field, { placeholder: meta?.placeholder, hideLabel: o?.hideLabels }));
    } else if (field.options?.length) {
      children.push(renderSelectField(field, { hideLabel: o?.hideLabels }));
    } else {
      const id = nextFilterId(field.name);
      const isBool = kind === "boolean";
      const isNum = kind === "number";
      const base = filterBaseProps(field, id, field.label, o?.hideLabels);
      const onVal = (v: string) => field.set(isNum ? Number(v) : v);
      children.push(
        renderFilterWrap(
          field,
          `uivm-filter-${isBool ? "checkbox" : isNum ? "number" : "text"}`,
          undefined,
          id,
          field.label,
          o?.hideLabels,
          isBool
            ? h.input(Object.assign(base, { type: "checkbox" as const, checked: () => Boolean(readLive(field.value)), onChange: (c: boolean) => field.set(Boolean(c)) }))
            : h.input(Object.assign(base, { type: (isNum ? "number" : "text") as "number" | "text", value: readValStr(field.value), onInput: onVal, onChange: onVal })),
        ),
      );
    }
  }
  if (o?.showReset !== false) children.push(renderResetFilters(filters, o?.resetLabel));
  return h.div(
    { class: cls("uivm-filter-bar", o?.class), role: o?.role ?? "search", "aria-label": o?.ariaLabel ?? "Filters" },
    ...children,
  );
}
