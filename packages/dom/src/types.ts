import type { Accessor } from "solid-js";
import type { Cause, Entry, LiveStream } from "@doeixd/uivm-core";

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
  readonly kind: "class" | "attr" | "prop" | "event" | "key" | "style";
  readonly name?: string;
  readonly value: unknown;
}

export type AttrInput = AttrDescriptor | false | null | undefined;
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

export type Html = HtmlTagBuilders &
  SvgTagBuilders &
  KnownAttrHelpers &
  DynamicPrefixedHelpers & {
    keyedList<A, E = unknown, TTag extends keyof HTMLElementTagNameMap = "div">(
      stream: LiveStream<A, E>,
      options: KeyedListOptions<A, E, TTag>,
    ): HTMLElementTagNameMap[TTag];
    matchEntry<A, E>(
      entry: Accessor<Entry<A, E>>,
      options: MatchEntryOptions<A, E>,
    ): Node;
    when<T>(
      condition: Accessor<T | false | null | undefined>,
      render: (value: Accessor<T>) => DomChild,
      fallback?: () => DomChild,
    ): Node;
    text(value: MaybeAccessor<string | number | bigint | null | undefined>): Text;
  };
