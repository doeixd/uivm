import type { Accessor } from "solid-js";
import type {
  Cause,
  Entry,
  IvmAuthError,
  IvmConflictError,
  IvmHydrationError,
  IvmNotFoundError,
  IvmOfflineError,
  IvmValidationError,
  LiveStream,
} from "@doeixd/uivm-core";

export const ATTR_BRAND: unique symbol = Symbol("ivm.attr") as never;

export type MaybeAccessor<T> = T | (() => T);

export type ClassValue =
  | string
  | false
  | null
  | undefined
  | ReadonlyArray<ClassValue>
  | Readonly<Record<string, boolean | null | undefined>>;

export type StyleObject = Partial<
  Omit<
    CSSStyleDeclaration,
    | "length"
    | "parentRule"
    | "getPropertyPriority"
    | "getPropertyValue"
    | "item"
    | "removeProperty"
    | "setProperty"
  >
> & {
  readonly [customProp: `--${string}`]: string | number | null | undefined;
};

export interface AttrDescriptor {
  readonly [ATTR_BRAND]: true;
  readonly kind: "class" | "attr" | "prop" | "event" | "key" | "style" | "ref";
  readonly name?: string;
  readonly value: unknown;
}

export type AttrInput = AttrDescriptor | false | null | undefined | ReadonlyArray<AttrInput>;
export type AttrsInput = AttrInput | ReadonlyArray<AttrInput>;

export type DomPrimitive = Node | string | number | boolean | null | undefined;
export type DomChild = DomPrimitive | (() => DomChild) | ReadonlyArray<DomChild>;
export type DomChildren = DomChild;

export type TagBuilder<El extends Element> = {
  (): El;
  (attrs: AttrsInput): El;
  (children: DomChildren): El;
  (attrs: AttrsInput, children: DomChildren): El;
};

export type HtmlTagBuilders = {
  readonly [K in keyof HTMLElementTagNameMap]: TagBuilder<HTMLElementTagNameMap[K]>;
};

export type SvgOnlyTagName = Exclude<keyof SVGElementTagNameMap, keyof HTMLElementTagNameMap>;
export type SvgTagBuilders = {
  readonly [K in SvgOnlyTagName]: TagBuilder<SVGElementTagNameMap[K]>;
};

export type InputType =
  | "button"
  | "checkbox"
  | "color"
  | "date"
  | "datetime-local"
  | "email"
  | "file"
  | "hidden"
  | "image"
  | "month"
  | "number"
  | "password"
  | "radio"
  | "range"
  | "reset"
  | "search"
  | "submit"
  | "tel"
  | "text"
  | "time"
  | "url"
  | "week"
  | (string & {});

export interface KnownAttrHelpers {
  // Classes, styles, keys
  Class(value: MaybeAccessor<ClassValue>): AttrDescriptor;
  Class(...values: ReadonlyArray<MaybeAccessor<ClassValue>>): AttrDescriptor;
  Style(value: MaybeAccessor<StyleObject | null | undefined>): AttrDescriptor;
  Key(value: string | number): AttrDescriptor;
  /** Imperative DOM ref callback; any returned function is automatically run on owner cleanup. */
  Ref<El extends Element = Element>(callback: (el: El) => void | (() => void)): AttrDescriptor;

  // DOM properties (checked against current value before writing to preserve input selection!)
  Value(value: MaybeAccessor<string | number | null | undefined>): AttrDescriptor;
  Checked(value: MaybeAccessor<boolean>): AttrDescriptor;
  Selected(value: MaybeAccessor<boolean>): AttrDescriptor;
  Indeterminate(value: MaybeAccessor<boolean>): AttrDescriptor;
  Disabled(value: MaybeAccessor<boolean>): AttrDescriptor;
  Readonly(value: MaybeAccessor<boolean>): AttrDescriptor;

  // Common typed HTML attributes
  Type(value: MaybeAccessor<InputType>): AttrDescriptor;
  Id(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Name(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Title(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Placeholder(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Href(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Src(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Alt(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Role(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Rel(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Target(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  HtmlFor(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  For(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Lang(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Dir(value: MaybeAccessor<"ltr" | "rtl" | "auto" | null | undefined>): AttrDescriptor;
  Action(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Method(
    value: MaybeAccessor<"get" | "post" | "dialog" | (string & {}) | null | undefined>,
  ): AttrDescriptor;
  Autocomplete(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Tabindex(value: MaybeAccessor<number | null | undefined>): AttrDescriptor;
  Colspan(value: MaybeAccessor<number | null | undefined>): AttrDescriptor;
  Rowspan(value: MaybeAccessor<number | null | undefined>): AttrDescriptor;
  Rows(value: MaybeAccessor<number | null | undefined>): AttrDescriptor;
  Cols(value: MaybeAccessor<number | null | undefined>): AttrDescriptor;
  Min(value: MaybeAccessor<string | number | null | undefined>): AttrDescriptor;
  Max(value: MaybeAccessor<string | number | null | undefined>): AttrDescriptor;
  Step(value: MaybeAccessor<string | number | null | undefined>): AttrDescriptor;
  Width(value: MaybeAccessor<string | number | null | undefined>): AttrDescriptor;
  Height(value: MaybeAccessor<string | number | null | undefined>): AttrDescriptor;
  Required(value: MaybeAccessor<boolean>): AttrDescriptor;
  Hidden(value: MaybeAccessor<boolean>): AttrDescriptor;
  Multiple(value: MaybeAccessor<boolean>): AttrDescriptor;
  Autofocus(value: MaybeAccessor<boolean>): AttrDescriptor;
  Novalidate(value: MaybeAccessor<boolean>): AttrDescriptor;
  Contenteditable(
    value: MaybeAccessor<boolean | "plaintext-only" | null | undefined>,
  ): AttrDescriptor;
  Attr(
    name: string,
    value: MaybeAccessor<string | number | boolean | null | undefined>,
  ): AttrDescriptor;

  // Strongly-typed DOM events (NEVER treated as reactive accessors!)
  OnClick(handler: (event: MouseEvent) => void): AttrDescriptor;
  OnDoubleClick(handler: (event: MouseEvent) => void): AttrDescriptor;
  OnMouseDown(handler: (event: MouseEvent) => void): AttrDescriptor;
  OnMouseUp(handler: (event: MouseEvent) => void): AttrDescriptor;
  OnMouseEnter(handler: (event: MouseEvent) => void): AttrDescriptor;
  OnMouseLeave(handler: (event: MouseEvent) => void): AttrDescriptor;
  OnMouseOver(handler: (event: MouseEvent) => void): AttrDescriptor;
  OnMouseOut(handler: (event: MouseEvent) => void): AttrDescriptor;
  OnMouseMove(handler: (event: MouseEvent) => void): AttrDescriptor;
  OnPointerDown(handler: (event: PointerEvent) => void): AttrDescriptor;
  OnPointerUp(handler: (event: PointerEvent) => void): AttrDescriptor;
  OnPointerMove(handler: (event: PointerEvent) => void): AttrDescriptor;
  OnKeyDown(handler: (event: KeyboardEvent) => void): AttrDescriptor;
  OnKeyUp(handler: (event: KeyboardEvent) => void): AttrDescriptor;
  OnFocus(handler: (event: FocusEvent) => void): AttrDescriptor;
  OnBlur(handler: (event: FocusEvent) => void): AttrDescriptor;
  OnFocusIn(handler: (event: FocusEvent) => void): AttrDescriptor;
  OnFocusOut(handler: (event: FocusEvent) => void): AttrDescriptor;
  OnSubmit(handler: (event: SubmitEvent) => void): AttrDescriptor;
  OnInput(handler: (value: string, event: Event) => void): AttrDescriptor;
  OnChange<V extends string | boolean = string | boolean>(
    handler: (value: V, event: Event) => void,
  ): AttrDescriptor;
}

export type DynamicPrefixedHelpers = {
  readonly [K in `Aria${Capitalize<string>}`]: (
    value: MaybeAccessor<string | number | boolean | null | undefined>,
  ) => AttrDescriptor;
} & {
  readonly [K in `Data${Capitalize<string>}`]: (
    value: MaybeAccessor<string | number | boolean | null | undefined>,
  ) => AttrDescriptor;
};

export interface KeyedListOptions<
  A,
  E = unknown,
  TTag extends keyof HTMLElementTagNameMap = "div",
> {
  readonly tag?: TTag;
  readonly attrs?: AttrsInput;
  /** Called ONCE per mounted key. Read `entry()` inside reactive closures or `h.matchEntry`. */
  readonly render: (entry: Accessor<Entry<A, E>>, key: string) => DomChild;
  /** Optional skeleton/loading fallback rendered when a cold remote cut has 0 keys and `loading() === true`. */
  readonly loading?: () => DomChild;
  /** Optional fallback rendered while the stream has 0 keys (and is not in initial cold load); auto-disposed when rows arrive. */
  readonly empty?: () => DomChild;
  /** Whether unmounting this list calls `stream.dispose?.()` (defaults to `true`; set `false` when sharing a stream across lists or `h.when` branches). */
  readonly disposeStream?: boolean;
}

export interface ErrorBoundaryContext {
  readonly error: unknown;
  /** Re-mounts the protected subtree cleanly from scratch. */
  readonly reset: () => void;
}

export interface DialogOptions {
  readonly open: () => boolean;
  readonly onClose: () => void;
  readonly target?: Element | string;
  readonly initialFocus?: () => HTMLElement | null | undefined;
  readonly backdropClass?: string;
  readonly dialogClass?: string;
  readonly ariaLabel?: string;
  readonly ariaLabelledBy?: string;
  readonly closeOnBackdrop?: boolean;
  readonly closeOnEscape?: boolean;
  readonly trapFocus?: boolean;
  readonly content: () => DomChild;
}

export interface BindInputOptions {
  /** Debounce `onInput` emissions in ms (DOM input stays instant; flushes on blur by default). */
  readonly debounceMs?: number;
  /** Flush any pending debounced write on `blur` (defaults to `true`). */
  readonly flushOnBlur?: boolean;
}

export type BaseStreamOrView<A, E = unknown> =
  | LiveStream<A, E>
  | { readonly rows: LiveStream<A, E> }
  | { readonly stream: LiveStream<A, E> };

export type StreamOrView<A, E = unknown> =
  | BaseStreamOrView<A, E>
  | (() => BaseStreamOrView<A, E>);

export interface LiveValueLike<T> {
  get(): T;
  subscribe(listener: (value: T) => void): () => void;
}

export interface ReactiveStream<A, E = unknown> {
  /** Reactive list of visible keys in stream order. */
  readonly keys: Accessor<readonly string[]>;
  /** Reactive count of visible keys. */
  readonly count: Accessor<number>;
  /** Reactive list of current `Success` row values in stream order. */
  readonly rows: Accessor<readonly A[]>;
  /** Reactive lookup of an entry by key. */
  get(key: string): Entry<A, E> | undefined;
}

export interface MatchEntryOptions<A, E> {
  /** Called ONCE when entry enters `Success`; `value` updates reactively without remounting! */
  readonly onSuccess: (value: Accessor<A>, entry: Accessor<Entry<A, E>>) => DomChild;
  readonly onInitial?: (entry: Accessor<Entry<A, E>>) => DomChild;
  readonly onFailure?: (
    cause: Accessor<Cause.Cause<E>>,
    entry: Accessor<Entry<A, E>>,
  ) => DomChild;
}

export interface MatchOneOptions<A, E> extends MatchEntryOptions<A, E> {
  /** Rendered when the single-row view currently has 0 rows. */
  readonly onEmpty?: () => DomChild;
}

export interface MatchErrorHandlers {
  readonly IvmAuthError?: (error: IvmAuthError) => DomChild;
  readonly IvmValidationError?: (error: IvmValidationError) => DomChild;
  readonly IvmNotFoundError?: (error: IvmNotFoundError) => DomChild;
  readonly IvmConflictError?: (error: IvmConflictError) => DomChild;
  readonly IvmOfflineError?: (error: IvmOfflineError) => DomChild;
  readonly IvmHydrationError?: (error: IvmHydrationError) => DomChild;
  readonly _?: (error: unknown) => DomChild;
}

export type Html = HtmlTagBuilders &
  SvgTagBuilders &
  KnownAttrHelpers &
  DynamicPrefixedHelpers & {
    keyedList<A, E = unknown, TTag extends keyof HTMLElementTagNameMap = "div">(
      stream: StreamOrView<A, E>,
      options: KeyedListOptions<A, E, TTag>,
    ): HTMLElementTagNameMap[TTag];
    /** Shorthand accepting a `MountedView`, `LiveStream`, local table handle, or `() => stream` thunk (auto-untracked!). */
    list<A, E = unknown, TTag extends keyof HTMLElementTagNameMap = "div">(
      source: StreamOrView<A, E>,
      options: KeyedListOptions<A, E, TTag>,
    ): HTMLElementTagNameMap[TTag];
    matchEntry<A, E>(
      entry: Accessor<Entry<A, E>>,
      options: MatchEntryOptions<A, E>,
    ): Node;
    /** Renders a single-row view (`MountedView` or `LiveStream`) reactively without wrapping a list. */
    matchOne<A, E = unknown>(
      source: StreamOrView<A, E>,
      options: MatchOneOptions<A, E>,
    ): Node;
    /** Exhaustive typed matcher over `@doeixd/uivm/core` tagged domain errors. */
    matchError<E = unknown>(
      cause: Cause.Cause<E> | Accessor<Cause.Cause<E>>,
      handlers: MatchErrorHandlers,
    ): DomChild;
    /** Mounts `child()` into `target` (Element or CSS selector) and cleans it up on owner disposal. */
    portal(target: Element | string, child: () => DomChild): Node;
    /** Accessible modal dialog built on `h.portal` with LIFO Escape stack, focus trap, and focus restoration. */
    dialog(options: DialogOptions): Node;
    /** Fault-isolating error boundary (catches sync + reactive throws in `children()` and renders `fallback` with `reset()`). */
    catchError(
      children: () => DomChild,
      fallback: (ctx: ErrorBoundaryContext) => DomChild,
    ): Node;
    /** IntersectionObserver attribute helper (ideal for infinite scroll sentinels; auto-disconnects on cleanup). */
    intersect(onVisible: () => void, options?: IntersectionObserverInit): AttrDescriptor;
    /** Imperative DOM ref helper (alias for `h.Ref`). */
    ref<El extends Element = Element>(callback: (el: El) => void | (() => void)): AttrDescriptor;
    /** One-liner controlled text/textarea binding (`[h.Value(value), h.OnInput(onInput)]`, with optional `{ debounceMs, flushOnBlur }`). */
    bindInput(
      value: MaybeAccessor<string | number | null | undefined>,
      onInput: (value: string, event: Event) => void,
      options?: BindInputOptions,
    ): readonly AttrDescriptor[];
    /** One-liner controlled checkbox binding (`[h.Type("checkbox"), h.Checked(checked), h.OnChange(onChange)]`). */
    bindCheckbox(
      checked: MaybeAccessor<boolean>,
      onChange: (checked: boolean, event: Event) => void,
    ): readonly AttrDescriptor[];
    /** One-liner controlled `<select>` binding (`[h.Value(value), h.OnChange(onChange)]`). */
    bindSelect<V extends string = string>(
      value: MaybeAccessor<V>,
      onChange: (value: V, event: Event) => void,
    ): readonly AttrDescriptor[];
    when<T>(
      condition: Accessor<T | false | null | undefined>,
      render: (value: Accessor<T>) => DomChild,
      fallback?: () => DomChild,
    ): Node;
    text(value: MaybeAccessor<string | number | bigint | null | undefined>): Text;
  };
