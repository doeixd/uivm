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

import type {
  CompiledTemplate,
  TemplateDefinition,
} from "./components-and-templates.js";
import type {
  FieldRenderOptions,
  FilterBarOptions,
  FilterFieldHandleLike,
  FormFieldHandleLike,
  FormForOptions,
  HeadlessFiltersLike,
  HeadlessFormLike,
  ResetFiltersOptions,
  SearchFieldOptions,
  SelectFieldOptions,
  SubmitButtonOptions,
} from "./forms-and-async.js";

export const ATTR_BRAND: unique symbol = Symbol("ivm.attr") as never;

export type MaybeAccessor<T> = T | (() => T);

export type Truthy<T> = Exclude<NonNullable<T>, false | "" | 0>;

export type ButtonType = "button" | "submit" | "reset";

export type LinkTarget = "_self" | "_blank" | "_parent" | "_top" | (string & {});

export type FormMethod = "get" | "post" | "dialog" | (string & {});

export type AriaRole =
  | "alert"
  | "alertdialog"
  | "application"
  | "article"
  | "banner"
  | "button"
  | "cell"
  | "checkbox"
  | "columnheader"
  | "combobox"
  | "complementary"
  | "contentinfo"
  | "dialog"
  | "document"
  | "feed"
  | "figure"
  | "form"
  | "grid"
  | "gridcell"
  | "group"
  | "heading"
  | "img"
  | "link"
  | "list"
  | "listbox"
  | "listitem"
  | "log"
  | "main"
  | "marquee"
  | "math"
  | "menu"
  | "menubar"
  | "menuitem"
  | "menuitemcheckbox"
  | "menuitemradio"
  | "navigation"
  | "none"
  | "note"
  | "option"
  | "presentation"
  | "progressbar"
  | "radio"
  | "radiogroup"
  | "region"
  | "row"
  | "rowgroup"
  | "rowheader"
  | "scrollbar"
  | "search"
  | "searchbox"
  | "separator"
  | "slider"
  | "spinbutton"
  | "status"
  | "switch"
  | "tab"
  | "table"
  | "tablist"
  | "tabpanel"
  | "term"
  | "textbox"
  | "timer"
  | "toolbar"
  | "tooltip"
  | "tree"
  | "treegrid"
  | "treeitem"
  | (string & {});

export type InputMode =
  | "none"
  | "text"
  | "decimal"
  | "numeric"
  | "tel"
  | "search"
  | "email"
  | "url"
  | (string & {});

export type EnterKeyHint =
  | "enter"
  | "done"
  | "go"
  | "next"
  | "previous"
  | "search"
  | "send"
  | (string & {});

export type PopoverMode = "auto" | "manual" | boolean | (string & {});

export type ClassValue =
  | string
  | false
  | null
  | undefined
  | (() => ClassValue)
  | ReadonlyArray<ClassValue>
  | Readonly<Record<string, MaybeAccessor<boolean | null | undefined>>>;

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

export type VoidHtmlTagName =
  | "area"
  | "base"
  | "br"
  | "col"
  | "embed"
  | "hr"
  | "img"
  | "input"
  | "link"
  | "meta"
  | "param"
  | "source"
  | "track"
  | "wbr";

export type NonBooleanInputType =
  | "button"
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
  | "range"
  | "reset"
  | "search"
  | "submit"
  | "tel"
  | "text"
  | "time"
  | "url"
  | "week";

export type InputType = NonBooleanInputType | "checkbox" | "radio" | (string & {});

export type ElementForTag<TTag extends string> = TTag extends keyof HTMLElementTagNameMap
  ? HTMLElementTagNameMap[TTag]
  : TTag extends keyof SVGElementTagNameMap
    ? SVGElementTagNameMap[TTag]
    : Element;

export type TargetedEvent<E extends Event, El extends Element> = Omit<E, "currentTarget"> & {
  readonly currentTarget: El;
};

export type AriaDataProps = {
  readonly [K in `aria-${string}`]?: MaybeAccessor<string | number | boolean | null | undefined>;
} & {
  readonly [K in `data-${string}`]?: MaybeAccessor<string | number | boolean | null | undefined>;
};

export interface BaseEventProps<El extends Element> {
  readonly onClick?: (event: TargetedEvent<MouseEvent, El>) => void;
  readonly onDoubleClick?: (event: TargetedEvent<MouseEvent, El>) => void;
  readonly onContextMenu?: (event: TargetedEvent<MouseEvent, El>) => void;
  readonly onMouseDown?: (event: TargetedEvent<MouseEvent, El>) => void;
  readonly onMouseUp?: (event: TargetedEvent<MouseEvent, El>) => void;
  readonly onMouseEnter?: (event: TargetedEvent<MouseEvent, El>) => void;
  readonly onMouseLeave?: (event: TargetedEvent<MouseEvent, El>) => void;
  readonly onMouseOver?: (event: TargetedEvent<MouseEvent, El>) => void;
  readonly onMouseOut?: (event: TargetedEvent<MouseEvent, El>) => void;
  readonly onMouseMove?: (event: TargetedEvent<MouseEvent, El>) => void;
  readonly onPointerDown?: (event: TargetedEvent<PointerEvent, El>) => void;
  readonly onPointerUp?: (event: TargetedEvent<PointerEvent, El>) => void;
  readonly onPointerMove?: (event: TargetedEvent<PointerEvent, El>) => void;
  readonly onPointerEnter?: (event: TargetedEvent<PointerEvent, El>) => void;
  readonly onPointerLeave?: (event: TargetedEvent<PointerEvent, El>) => void;
  readonly onPointerCancel?: (event: TargetedEvent<PointerEvent, El>) => void;
  readonly onKeyDown?: (event: TargetedEvent<KeyboardEvent, El>) => void;
  readonly onKeyUp?: (event: TargetedEvent<KeyboardEvent, El>) => void;
  readonly onFocus?: (event: TargetedEvent<FocusEvent, El>) => void;
  readonly onBlur?: (event: TargetedEvent<FocusEvent, El>) => void;
  readonly onFocusIn?: (event: TargetedEvent<FocusEvent, El>) => void;
  readonly onFocusOut?: (event: TargetedEvent<FocusEvent, El>) => void;
  readonly onSubmit?: (event: TargetedEvent<SubmitEvent, El>) => void;
  readonly onReset?: (event: TargetedEvent<Event, El>) => void;
  readonly onScroll?: (event: TargetedEvent<Event, El>) => void;
  readonly onWheel?: (event: TargetedEvent<WheelEvent, El>) => void;
  readonly onDragStart?: (event: TargetedEvent<DragEvent, El>) => void;
  readonly onDragOver?: (event: TargetedEvent<DragEvent, El>) => void;
  readonly onDragEnter?: (event: TargetedEvent<DragEvent, El>) => void;
  readonly onDragLeave?: (event: TargetedEvent<DragEvent, El>) => void;
  readonly onDragEnd?: (event: TargetedEvent<DragEvent, El>) => void;
  readonly onDrop?: (event: TargetedEvent<DragEvent, El>) => void;
  readonly onTouchStart?: (event: TargetedEvent<TouchEvent, El>) => void;
  readonly onTouchMove?: (event: TargetedEvent<TouchEvent, El>) => void;
  readonly onTouchEnd?: (event: TargetedEvent<TouchEvent, El>) => void;
  readonly onTouchCancel?: (event: TargetedEvent<TouchEvent, El>) => void;
  readonly onCopy?: (event: TargetedEvent<ClipboardEvent, El>) => void;
  readonly onCut?: (event: TargetedEvent<ClipboardEvent, El>) => void;
  readonly onPaste?: (event: TargetedEvent<ClipboardEvent, El>) => void;
  readonly onBeforeInput?: (event: TargetedEvent<InputEvent, El>) => void;
  readonly onSelect?: (event: TargetedEvent<Event, El>) => void;
  readonly onToggle?: (event: TargetedEvent<Event, El>) => void;
  readonly onClose?: (event: TargetedEvent<Event, El>) => void;
  readonly onCancel?: (event: TargetedEvent<Event, El>) => void;
  readonly onInvalid?: (event: TargetedEvent<Event, El>) => void;
  readonly onAnimationStart?: (event: TargetedEvent<AnimationEvent, El>) => void;
  readonly onAnimationEnd?: (event: TargetedEvent<AnimationEvent, El>) => void;
  readonly onAnimationIteration?: (event: TargetedEvent<AnimationEvent, El>) => void;
  readonly onTransitionStart?: (event: TargetedEvent<TransitionEvent, El>) => void;
  readonly onTransitionEnd?: (event: TargetedEvent<TransitionEvent, El>) => void;
  readonly onTransitionCancel?: (event: TargetedEvent<TransitionEvent, El>) => void;
  readonly onCompositionStart?: (event: TargetedEvent<CompositionEvent, El>) => void;
  readonly onCompositionUpdate?: (event: TargetedEvent<CompositionEvent, El>) => void;
  readonly onCompositionEnd?: (event: TargetedEvent<CompositionEvent, El>) => void;
  readonly onLoad?: (event: TargetedEvent<Event, El>) => void;
  readonly onError?: (event: TargetedEvent<Event, El>) => void;
}

export interface EventProps<El extends Element> extends BaseEventProps<El> {
  readonly onInput?: (value: string, event: TargetedEvent<Event, El>) => void;
  readonly onChange?: (value: string | boolean, event: TargetedEvent<Event, El>) => void;
}

export interface GlobalElementProps<El extends Element> {
  /** Disallow passing DOM/SSR nodes, descriptors, or iterables as a props object. */
  readonly nodeType?: never;
  readonly [ATTR_BRAND]?: never;
  readonly [Symbol.iterator]?: never;
  readonly class?: MaybeAccessor<ClassValue>;
  readonly style?: MaybeAccessor<StyleObject | null | undefined>;
  readonly id?: MaybeAccessor<string | null | undefined>;
  readonly title?: MaybeAccessor<string | null | undefined>;
  readonly role?: MaybeAccessor<AriaRole | null | undefined>;
  readonly hidden?: MaybeAccessor<boolean>;
  readonly tabIndex?: MaybeAccessor<number | null | undefined>;
  readonly tabindex?: MaybeAccessor<number | null | undefined>;
  readonly lang?: MaybeAccessor<string | null | undefined>;
  readonly dir?: MaybeAccessor<"ltr" | "rtl" | "auto" | null | undefined>;
  readonly draggable?: MaybeAccessor<boolean | "true" | "false" | null | undefined>;
  readonly contentEditable?: MaybeAccessor<boolean | "plaintext-only" | null | undefined>;
  readonly contenteditable?: MaybeAccessor<boolean | "plaintext-only" | null | undefined>;
  readonly spellCheck?: MaybeAccessor<boolean | null | undefined>;
  readonly spellcheck?: MaybeAccessor<boolean | null | undefined>;
  readonly slot?: MaybeAccessor<string | null | undefined>;
  readonly part?: MaybeAccessor<string | null | undefined>;
  readonly inert?: MaybeAccessor<boolean>;
  readonly inputMode?: MaybeAccessor<InputMode | null | undefined>;
  readonly inputmode?: MaybeAccessor<InputMode | null | undefined>;
  readonly enterKeyHint?: MaybeAccessor<EnterKeyHint | null | undefined>;
  readonly enterkeyhint?: MaybeAccessor<EnterKeyHint | null | undefined>;
  readonly popover?: MaybeAccessor<PopoverMode | null | undefined>;
  readonly autofocus?: MaybeAccessor<boolean>;
  readonly autoFocus?: MaybeAccessor<boolean>;
  /** Imperative DOM ref callback (never evaluated as a getter; optional cleanup runs on disposal). */
  readonly ref?: (el: El) => void | (() => void);
  /** Compose existing descriptor bundles (`routerLink`, `draft.field`, `h.intersect`, etc.); never emitted as an HTML attribute. */
  readonly attrs?: AttrsInput;
}

export interface InputAttributeProps {
  readonly name?: MaybeAccessor<string | null | undefined>;
  readonly placeholder?: MaybeAccessor<string | null | undefined>;
  readonly disabled?: MaybeAccessor<boolean>;
  readonly readonly?: MaybeAccessor<boolean>;
  readonly readOnly?: MaybeAccessor<boolean>;
  readonly required?: MaybeAccessor<boolean>;
  readonly multiple?: MaybeAccessor<boolean>;
  readonly autocomplete?: MaybeAccessor<string | null | undefined>;
  readonly autoComplete?: MaybeAccessor<string | null | undefined>;
  readonly min?: MaybeAccessor<string | number | null | undefined>;
  readonly max?: MaybeAccessor<string | number | null | undefined>;
  readonly step?: MaybeAccessor<string | number | null | undefined>;
  readonly minLength?: MaybeAccessor<number | null | undefined>;
  readonly minlength?: MaybeAccessor<number | null | undefined>;
  readonly maxLength?: MaybeAccessor<number | null | undefined>;
  readonly maxlength?: MaybeAccessor<number | null | undefined>;
  readonly pattern?: MaybeAccessor<string | null | undefined>;
  readonly size?: MaybeAccessor<number | null | undefined>;
  readonly accept?: MaybeAccessor<string | null | undefined>;
  readonly capture?: MaybeAccessor<string | boolean | null | undefined>;
  readonly list?: MaybeAccessor<string | null | undefined>;
  readonly form?: MaybeAccessor<string | null | undefined>;
  readonly src?: MaybeAccessor<string | null | undefined>;
  readonly alt?: MaybeAccessor<string | null | undefined>;
  readonly width?: MaybeAccessor<string | number | null | undefined>;
  readonly height?: MaybeAccessor<string | number | null | undefined>;
}

export type InputCommonProps = GlobalElementProps<HTMLInputElement> &
  BaseEventProps<HTMLInputElement> &
  AriaDataProps &
  InputAttributeProps;

export type CheckboxInputProps =
  | (InputCommonProps & {
      readonly type: "checkbox";
      readonly bind: WritableField<boolean>;
      readonly checked?: never;
      readonly onChange?: never;
      readonly value?: MaybeAccessor<string | number | null | undefined>;
      readonly indeterminate?: MaybeAccessor<boolean>;
    })
  | (InputCommonProps & {
      readonly type: "checkbox" | "radio";
      readonly bind?: never;
      readonly checked?: MaybeAccessor<boolean>;
      readonly indeterminate?: MaybeAccessor<boolean>;
      readonly value?: MaybeAccessor<string | number | null | undefined>;
      readonly onInput?: (checked: boolean, event: TargetedEvent<Event, HTMLInputElement>) => void;
      readonly onChange?: (checked: boolean, event: TargetedEvent<Event, HTMLInputElement>) => void;
    });

export type TextInputProps =
  | (InputCommonProps & {
      readonly type?: NonBooleanInputType;
      readonly bind: WritableField<string>;
      readonly value?: never;
      readonly checked?: never;
      readonly onInput?: never;
      readonly onChange?: (value: string, event: TargetedEvent<Event, HTMLInputElement>) => void;
    })
  | (InputCommonProps & {
      readonly type?: NonBooleanInputType;
      readonly bind?: never;
      readonly value?: MaybeAccessor<string | number | null | undefined>;
      readonly onInput?: (value: string, event: TargetedEvent<Event, HTMLInputElement>) => void;
      readonly onChange?: (value: string, event: TargetedEvent<Event, HTMLInputElement>) => void;
    });

export type DynamicInputProps = InputCommonProps & {
  readonly type: MaybeAccessor<InputType>;
  readonly bind?: never;
  readonly value?: MaybeAccessor<string | number | null | undefined>;
  readonly checked?: MaybeAccessor<boolean>;
  readonly indeterminate?: MaybeAccessor<boolean>;
  readonly onInput?: (
    value: string | boolean,
    event: TargetedEvent<Event, HTMLInputElement>,
  ) => void;
  readonly onChange?: (
    value: string | boolean,
    event: TargetedEvent<Event, HTMLInputElement>,
  ) => void;
};

export type InputElementProps = CheckboxInputProps | TextInputProps | DynamicInputProps;

export interface SelectAttributeProps {
  readonly name?: MaybeAccessor<string | null | undefined>;
  readonly disabled?: MaybeAccessor<boolean>;
  readonly required?: MaybeAccessor<boolean>;
  readonly multiple?: MaybeAccessor<boolean>;
  readonly size?: MaybeAccessor<number | null | undefined>;
  readonly autocomplete?: MaybeAccessor<string | null | undefined>;
  readonly autoComplete?: MaybeAccessor<string | null | undefined>;
  readonly form?: MaybeAccessor<string | null | undefined>;
}

export type SelectBaseProps = GlobalElementProps<HTMLSelectElement> &
  BaseEventProps<HTMLSelectElement> &
  AriaDataProps &
  SelectAttributeProps;

export type SelectBoundProps<V extends string = string> = SelectBaseProps & {
  readonly bind: WritableField<V>;
  readonly value?: never;
  readonly onChange?: never;
  readonly onInput?: (value: string, event: TargetedEvent<Event, HTMLSelectElement>) => void;
};

export type SelectUnboundProps = SelectBaseProps & {
  readonly bind?: never;
  readonly value?: MaybeAccessor<string | number | null | undefined>;
  readonly onInput?: (value: string, event: TargetedEvent<Event, HTMLSelectElement>) => void;
  readonly onChange?: (value: string, event: TargetedEvent<Event, HTMLSelectElement>) => void;
};

export type SelectElementProps<V extends string = string> =
  | SelectBoundProps<V>
  | SelectUnboundProps;

export interface TextareaAttributeProps {
  readonly name?: MaybeAccessor<string | null | undefined>;
  readonly placeholder?: MaybeAccessor<string | null | undefined>;
  readonly disabled?: MaybeAccessor<boolean>;
  readonly readonly?: MaybeAccessor<boolean>;
  readonly readOnly?: MaybeAccessor<boolean>;
  readonly required?: MaybeAccessor<boolean>;
  readonly autocomplete?: MaybeAccessor<string | null | undefined>;
  readonly autoComplete?: MaybeAccessor<string | null | undefined>;
  readonly rows?: MaybeAccessor<number | null | undefined>;
  readonly cols?: MaybeAccessor<number | null | undefined>;
  readonly minLength?: MaybeAccessor<number | null | undefined>;
  readonly minlength?: MaybeAccessor<number | null | undefined>;
  readonly maxLength?: MaybeAccessor<number | null | undefined>;
  readonly maxlength?: MaybeAccessor<number | null | undefined>;
  readonly wrap?: MaybeAccessor<"soft" | "hard" | "off" | null | undefined>;
  readonly form?: MaybeAccessor<string | null | undefined>;
}

export type TextareaBaseProps = GlobalElementProps<HTMLTextAreaElement> &
  BaseEventProps<HTMLTextAreaElement> &
  AriaDataProps &
  TextareaAttributeProps;

export type TextareaElementProps =
  | (TextareaBaseProps & {
      readonly bind: WritableField<string>;
      readonly value?: never;
      readonly onInput?: never;
      readonly onChange?: (value: string, event: TargetedEvent<Event, HTMLTextAreaElement>) => void;
    })
  | (TextareaBaseProps & {
      readonly bind?: never;
      readonly value?: MaybeAccessor<string | number | null | undefined>;
      readonly onInput?: (value: string, event: TargetedEvent<Event, HTMLTextAreaElement>) => void;
      readonly onChange?: (value: string, event: TargetedEvent<Event, HTMLTextAreaElement>) => void;
    });

export interface SvgPresentationProps {
  readonly viewBox?: MaybeAccessor<string | null | undefined>;
  readonly preserveAspectRatio?: MaybeAccessor<string | null | undefined>;
  readonly xmlns?: MaybeAccessor<string | null | undefined>;
  readonly width?: MaybeAccessor<string | number | null | undefined>;
  readonly height?: MaybeAccessor<string | number | null | undefined>;
  readonly d?: MaybeAccessor<string | null | undefined>;
  readonly fill?: MaybeAccessor<string | null | undefined>;
  readonly fillOpacity?: MaybeAccessor<string | number | null | undefined>;
  readonly "fill-opacity"?: MaybeAccessor<string | number | null | undefined>;
  readonly fillRule?: MaybeAccessor<"nonzero" | "evenodd" | "inherit" | null | undefined>;
  readonly "fill-rule"?: MaybeAccessor<"nonzero" | "evenodd" | "inherit" | null | undefined>;
  readonly stroke?: MaybeAccessor<string | null | undefined>;
  readonly strokeWidth?: MaybeAccessor<string | number | null | undefined>;
  readonly "stroke-width"?: MaybeAccessor<string | number | null | undefined>;
  readonly strokeLinecap?: MaybeAccessor<"butt" | "round" | "square" | "inherit" | null | undefined>;
  readonly "stroke-linecap"?: MaybeAccessor<"butt" | "round" | "square" | "inherit" | null | undefined>;
  readonly strokeLinejoin?: MaybeAccessor<"miter" | "round" | "bevel" | "inherit" | null | undefined>;
  readonly "stroke-linejoin"?: MaybeAccessor<"miter" | "round" | "bevel" | "inherit" | null | undefined>;
  readonly strokeDasharray?: MaybeAccessor<string | number | null | undefined>;
  readonly "stroke-dasharray"?: MaybeAccessor<string | number | null | undefined>;
  readonly strokeDashoffset?: MaybeAccessor<string | number | null | undefined>;
  readonly "stroke-dashoffset"?: MaybeAccessor<string | number | null | undefined>;
  readonly strokeOpacity?: MaybeAccessor<string | number | null | undefined>;
  readonly "stroke-opacity"?: MaybeAccessor<string | number | null | undefined>;
  readonly strokeMiterlimit?: MaybeAccessor<string | number | null | undefined>;
  readonly "stroke-miterlimit"?: MaybeAccessor<string | number | null | undefined>;
  readonly opacity?: MaybeAccessor<string | number | null | undefined>;
  readonly transform?: MaybeAccessor<string | null | undefined>;
  readonly clipPath?: MaybeAccessor<string | null | undefined>;
  readonly "clip-path"?: MaybeAccessor<string | null | undefined>;
  readonly clipRule?: MaybeAccessor<"nonzero" | "evenodd" | "inherit" | null | undefined>;
  readonly "clip-rule"?: MaybeAccessor<"nonzero" | "evenodd" | "inherit" | null | undefined>;
  readonly mask?: MaybeAccessor<string | null | undefined>;
  readonly filter?: MaybeAccessor<string | null | undefined>;
  readonly cx?: MaybeAccessor<string | number | null | undefined>;
  readonly cy?: MaybeAccessor<string | number | null | undefined>;
  readonly r?: MaybeAccessor<string | number | null | undefined>;
  readonly rx?: MaybeAccessor<string | number | null | undefined>;
  readonly ry?: MaybeAccessor<string | number | null | undefined>;
  readonly x?: MaybeAccessor<string | number | null | undefined>;
  readonly y?: MaybeAccessor<string | number | null | undefined>;
  readonly x1?: MaybeAccessor<string | number | null | undefined>;
  readonly y1?: MaybeAccessor<string | number | null | undefined>;
  readonly x2?: MaybeAccessor<string | number | null | undefined>;
  readonly y2?: MaybeAccessor<string | number | null | undefined>;
  readonly dx?: MaybeAccessor<string | number | null | undefined>;
  readonly dy?: MaybeAccessor<string | number | null | undefined>;
  readonly points?: MaybeAccessor<string | null | undefined>;
  readonly pathLength?: MaybeAccessor<string | number | null | undefined>;
  readonly href?: MaybeAccessor<string | null | undefined>;
  readonly xlinkHref?: MaybeAccessor<string | null | undefined>;
  readonly offset?: MaybeAccessor<string | number | null | undefined>;
  readonly stopColor?: MaybeAccessor<string | null | undefined>;
  readonly "stop-color"?: MaybeAccessor<string | null | undefined>;
  readonly stopOpacity?: MaybeAccessor<string | number | null | undefined>;
  readonly "stop-opacity"?: MaybeAccessor<string | number | null | undefined>;
  readonly gradientUnits?: MaybeAccessor<string | null | undefined>;
  readonly gradientTransform?: MaybeAccessor<string | null | undefined>;
  readonly patternUnits?: MaybeAccessor<string | null | undefined>;
  readonly markerWidth?: MaybeAccessor<string | number | null | undefined>;
  readonly markerHeight?: MaybeAccessor<string | number | null | undefined>;
  readonly refX?: MaybeAccessor<string | number | null | undefined>;
  readonly refY?: MaybeAccessor<string | number | null | undefined>;
  readonly orient?: MaybeAccessor<string | number | null | undefined>;
  readonly stdDeviation?: MaybeAccessor<string | number | null | undefined>;
  readonly textAnchor?: MaybeAccessor<string | null | undefined>;
  readonly "text-anchor"?: MaybeAccessor<string | null | undefined>;
  readonly dominantBaseline?: MaybeAccessor<string | null | undefined>;
  readonly "dominant-baseline"?: MaybeAccessor<string | null | undefined>;
  readonly fontSize?: MaybeAccessor<string | number | null | undefined>;
  readonly "font-size"?: MaybeAccessor<string | number | null | undefined>;
  readonly fontWeight?: MaybeAccessor<string | number | null | undefined>;
  readonly "font-weight"?: MaybeAccessor<string | number | null | undefined>;
  readonly vectorEffect?: MaybeAccessor<string | null | undefined>;
  readonly "vector-effect"?: MaybeAccessor<string | null | undefined>;
}

export interface HtmlElementSpecificPropsMap {
  readonly a: {
    readonly href?: MaybeAccessor<string | null | undefined>;
    readonly target?: MaybeAccessor<LinkTarget | null | undefined>;
    readonly rel?: MaybeAccessor<string | null | undefined>;
    readonly download?: MaybeAccessor<string | boolean | null | undefined>;
    readonly hrefLang?: MaybeAccessor<string | null | undefined>;
    readonly hreflang?: MaybeAccessor<string | null | undefined>;
    readonly type?: MaybeAccessor<string | null | undefined>;
    readonly referrerPolicy?: MaybeAccessor<string | null | undefined>;
    readonly referrerpolicy?: MaybeAccessor<string | null | undefined>;
    readonly ping?: MaybeAccessor<string | null | undefined>;
  };
  readonly area: {
    readonly href?: MaybeAccessor<string | null | undefined>;
    readonly target?: MaybeAccessor<LinkTarget | null | undefined>;
    readonly rel?: MaybeAccessor<string | null | undefined>;
    readonly alt?: MaybeAccessor<string | null | undefined>;
    readonly coords?: MaybeAccessor<string | null | undefined>;
    readonly shape?: MaybeAccessor<string | null | undefined>;
    readonly download?: MaybeAccessor<string | boolean | null | undefined>;
  };
  readonly audio: {
    readonly src?: MaybeAccessor<string | null | undefined>;
    readonly controls?: MaybeAccessor<boolean>;
    readonly autoPlay?: MaybeAccessor<boolean>;
    readonly autoplay?: MaybeAccessor<boolean>;
    readonly loop?: MaybeAccessor<boolean>;
    readonly muted?: MaybeAccessor<boolean>;
    readonly preload?: MaybeAccessor<"none" | "metadata" | "auto" | "" | null | undefined>;
    readonly crossOrigin?: MaybeAccessor<string | null | undefined>;
    readonly crossorigin?: MaybeAccessor<string | null | undefined>;
  };
  readonly base: {
    readonly href?: MaybeAccessor<string | null | undefined>;
    readonly target?: MaybeAccessor<LinkTarget | null | undefined>;
  };
  readonly blockquote: {
    readonly cite?: MaybeAccessor<string | null | undefined>;
  };
  readonly button: {
    readonly type?: MaybeAccessor<ButtonType | null | undefined>;
    readonly disabled?: MaybeAccessor<boolean>;
    readonly name?: MaybeAccessor<string | null | undefined>;
    readonly value?: MaybeAccessor<string | number | null | undefined>;
    readonly form?: MaybeAccessor<string | null | undefined>;
    readonly formAction?: MaybeAccessor<string | null | undefined>;
    readonly formaction?: MaybeAccessor<string | null | undefined>;
    readonly formMethod?: MaybeAccessor<string | null | undefined>;
    readonly formmethod?: MaybeAccessor<string | null | undefined>;
    readonly formNoValidate?: MaybeAccessor<boolean>;
    readonly formnovalidate?: MaybeAccessor<boolean>;
    readonly formTarget?: MaybeAccessor<string | null | undefined>;
    readonly formtarget?: MaybeAccessor<string | null | undefined>;
    readonly popoverTarget?: MaybeAccessor<string | null | undefined>;
    readonly popovertarget?: MaybeAccessor<string | null | undefined>;
    readonly popoverTargetAction?: MaybeAccessor<string | null | undefined>;
    readonly popovertargetaction?: MaybeAccessor<string | null | undefined>;
  };
  readonly canvas: {
    readonly width?: MaybeAccessor<string | number | null | undefined>;
    readonly height?: MaybeAccessor<string | number | null | undefined>;
  };
  readonly col: {
    readonly span?: MaybeAccessor<number | null | undefined>;
  };
  readonly colgroup: {
    readonly span?: MaybeAccessor<number | null | undefined>;
  };
  readonly del: {
    readonly cite?: MaybeAccessor<string | null | undefined>;
    readonly dateTime?: MaybeAccessor<string | null | undefined>;
    readonly datetime?: MaybeAccessor<string | null | undefined>;
  };
  readonly details: {
    readonly open?: MaybeAccessor<boolean>;
    readonly name?: MaybeAccessor<string | null | undefined>;
  };
  readonly dialog: {
    readonly open?: MaybeAccessor<boolean>;
  };
  readonly embed: {
    readonly src?: MaybeAccessor<string | null | undefined>;
    readonly type?: MaybeAccessor<string | null | undefined>;
    readonly width?: MaybeAccessor<string | number | null | undefined>;
    readonly height?: MaybeAccessor<string | number | null | undefined>;
  };
  readonly fieldset: {
    readonly disabled?: MaybeAccessor<boolean>;
    readonly name?: MaybeAccessor<string | null | undefined>;
    readonly form?: MaybeAccessor<string | null | undefined>;
  };
  readonly form: {
    readonly action?: MaybeAccessor<string | null | undefined>;
    readonly method?: MaybeAccessor<FormMethod | null | undefined>;
    readonly enctype?: MaybeAccessor<string | null | undefined>;
    readonly encType?: MaybeAccessor<string | null | undefined>;
    readonly name?: MaybeAccessor<string | null | undefined>;
    readonly target?: MaybeAccessor<LinkTarget | null | undefined>;
    readonly novalidate?: MaybeAccessor<boolean>;
    readonly noValidate?: MaybeAccessor<boolean>;
    readonly autocomplete?: MaybeAccessor<string | null | undefined>;
    readonly autoComplete?: MaybeAccessor<string | null | undefined>;
    readonly acceptCharset?: MaybeAccessor<string | null | undefined>;
    readonly rel?: MaybeAccessor<string | null | undefined>;
  };
  readonly iframe: {
    readonly src?: MaybeAccessor<string | null | undefined>;
    readonly srcDoc?: MaybeAccessor<string | null | undefined>;
    readonly srcdoc?: MaybeAccessor<string | null | undefined>;
    readonly name?: MaybeAccessor<string | null | undefined>;
    readonly width?: MaybeAccessor<string | number | null | undefined>;
    readonly height?: MaybeAccessor<string | number | null | undefined>;
    readonly sandbox?: MaybeAccessor<string | null | undefined>;
    readonly allow?: MaybeAccessor<string | null | undefined>;
    readonly allowFullScreen?: MaybeAccessor<boolean>;
    readonly allowfullscreen?: MaybeAccessor<boolean>;
    readonly loading?: MaybeAccessor<"eager" | "lazy" | null | undefined>;
    readonly referrerPolicy?: MaybeAccessor<string | null | undefined>;
    readonly referrerpolicy?: MaybeAccessor<string | null | undefined>;
  };
  readonly img: {
    readonly src?: MaybeAccessor<string | null | undefined>;
    readonly alt?: MaybeAccessor<string | null | undefined>;
    readonly width?: MaybeAccessor<string | number | null | undefined>;
    readonly height?: MaybeAccessor<string | number | null | undefined>;
    readonly srcSet?: MaybeAccessor<string | null | undefined>;
    readonly srcset?: MaybeAccessor<string | null | undefined>;
    readonly sizes?: MaybeAccessor<string | null | undefined>;
    readonly loading?: MaybeAccessor<"eager" | "lazy" | null | undefined>;
    readonly decoding?: MaybeAccessor<"async" | "auto" | "sync" | null | undefined>;
    readonly crossOrigin?: MaybeAccessor<string | null | undefined>;
    readonly crossorigin?: MaybeAccessor<string | null | undefined>;
    readonly referrerPolicy?: MaybeAccessor<string | null | undefined>;
    readonly referrerpolicy?: MaybeAccessor<string | null | undefined>;
    readonly useMap?: MaybeAccessor<string | null | undefined>;
    readonly usemap?: MaybeAccessor<string | null | undefined>;
    readonly isMap?: MaybeAccessor<boolean>;
    readonly ismap?: MaybeAccessor<boolean>;
    readonly fetchPriority?: MaybeAccessor<"high" | "low" | "auto" | null | undefined>;
    readonly fetchpriority?: MaybeAccessor<"high" | "low" | "auto" | null | undefined>;
  };
  readonly ins: {
    readonly cite?: MaybeAccessor<string | null | undefined>;
    readonly dateTime?: MaybeAccessor<string | null | undefined>;
    readonly datetime?: MaybeAccessor<string | null | undefined>;
  };
  readonly label: {
    readonly for?: MaybeAccessor<string | null | undefined>;
    readonly htmlFor?: MaybeAccessor<string | null | undefined>;
    readonly form?: MaybeAccessor<string | null | undefined>;
  };
  readonly li: {
    readonly value?: MaybeAccessor<number | null | undefined>;
  };
  readonly link: {
    readonly href?: MaybeAccessor<string | null | undefined>;
    readonly rel?: MaybeAccessor<string | null | undefined>;
    readonly as?: MaybeAccessor<string | null | undefined>;
    readonly type?: MaybeAccessor<string | null | undefined>;
    readonly media?: MaybeAccessor<string | null | undefined>;
    readonly sizes?: MaybeAccessor<string | null | undefined>;
    readonly crossOrigin?: MaybeAccessor<string | null | undefined>;
    readonly crossorigin?: MaybeAccessor<string | null | undefined>;
    readonly integrity?: MaybeAccessor<string | null | undefined>;
    readonly referrerPolicy?: MaybeAccessor<string | null | undefined>;
    readonly referrerpolicy?: MaybeAccessor<string | null | undefined>;
    readonly disabled?: MaybeAccessor<boolean>;
  };
  readonly meta: {
    readonly name?: MaybeAccessor<string | null | undefined>;
    readonly content?: MaybeAccessor<string | null | undefined>;
    readonly charset?: MaybeAccessor<string | null | undefined>;
    readonly charSet?: MaybeAccessor<string | null | undefined>;
    readonly httpEquiv?: MaybeAccessor<string | null | undefined>;
    readonly "http-equiv"?: MaybeAccessor<string | null | undefined>;
    readonly property?: MaybeAccessor<string | null | undefined>;
    readonly media?: MaybeAccessor<string | null | undefined>;
  };
  readonly meter: {
    readonly value?: MaybeAccessor<string | number | null | undefined>;
    readonly min?: MaybeAccessor<string | number | null | undefined>;
    readonly max?: MaybeAccessor<string | number | null | undefined>;
    readonly low?: MaybeAccessor<string | number | null | undefined>;
    readonly high?: MaybeAccessor<string | number | null | undefined>;
    readonly optimum?: MaybeAccessor<string | number | null | undefined>;
  };
  readonly object: {
    readonly data?: MaybeAccessor<string | null | undefined>;
    readonly type?: MaybeAccessor<string | null | undefined>;
    readonly name?: MaybeAccessor<string | null | undefined>;
    readonly width?: MaybeAccessor<string | number | null | undefined>;
    readonly height?: MaybeAccessor<string | number | null | undefined>;
    readonly form?: MaybeAccessor<string | null | undefined>;
  };
  readonly ol: {
    readonly reversed?: MaybeAccessor<boolean>;
    readonly start?: MaybeAccessor<number | null | undefined>;
    readonly type?: MaybeAccessor<"1" | "a" | "A" | "i" | "I" | null | undefined>;
  };
  readonly optgroup: {
    readonly disabled?: MaybeAccessor<boolean>;
    readonly label?: MaybeAccessor<string | null | undefined>;
  };
  readonly option: {
    readonly value?: MaybeAccessor<string | number | null | undefined>;
    readonly selected?: MaybeAccessor<boolean>;
    readonly disabled?: MaybeAccessor<boolean>;
    readonly label?: MaybeAccessor<string | null | undefined>;
  };
  readonly output: {
    readonly for?: MaybeAccessor<string | null | undefined>;
    readonly htmlFor?: MaybeAccessor<string | null | undefined>;
    readonly name?: MaybeAccessor<string | null | undefined>;
    readonly form?: MaybeAccessor<string | null | undefined>;
  };
  readonly param: {
    readonly name?: MaybeAccessor<string | null | undefined>;
    readonly value?: MaybeAccessor<string | number | null | undefined>;
  };
  readonly progress: {
    readonly value?: MaybeAccessor<string | number | null | undefined>;
    readonly max?: MaybeAccessor<string | number | null | undefined>;
  };
  readonly q: {
    readonly cite?: MaybeAccessor<string | null | undefined>;
  };
  readonly script: {
    readonly src?: MaybeAccessor<string | null | undefined>;
    readonly type?: MaybeAccessor<string | null | undefined>;
    readonly async?: MaybeAccessor<boolean>;
    readonly defer?: MaybeAccessor<boolean>;
    readonly crossOrigin?: MaybeAccessor<string | null | undefined>;
    readonly crossorigin?: MaybeAccessor<string | null | undefined>;
    readonly integrity?: MaybeAccessor<string | null | undefined>;
    readonly noModule?: MaybeAccessor<boolean>;
    readonly nomodule?: MaybeAccessor<boolean>;
    readonly referrerPolicy?: MaybeAccessor<string | null | undefined>;
    readonly referrerpolicy?: MaybeAccessor<string | null | undefined>;
    readonly nonce?: MaybeAccessor<string | null | undefined>;
  };
  readonly source: {
    readonly src?: MaybeAccessor<string | null | undefined>;
    readonly srcSet?: MaybeAccessor<string | null | undefined>;
    readonly srcset?: MaybeAccessor<string | null | undefined>;
    readonly type?: MaybeAccessor<string | null | undefined>;
    readonly media?: MaybeAccessor<string | null | undefined>;
    readonly sizes?: MaybeAccessor<string | null | undefined>;
    readonly width?: MaybeAccessor<string | number | null | undefined>;
    readonly height?: MaybeAccessor<string | number | null | undefined>;
  };
  readonly style: {
    readonly media?: MaybeAccessor<string | null | undefined>;
    readonly nonce?: MaybeAccessor<string | null | undefined>;
  };
  readonly td: {
    readonly colSpan?: MaybeAccessor<number | null | undefined>;
    readonly colspan?: MaybeAccessor<number | null | undefined>;
    readonly rowSpan?: MaybeAccessor<number | null | undefined>;
    readonly rowspan?: MaybeAccessor<number | null | undefined>;
    readonly headers?: MaybeAccessor<string | null | undefined>;
    readonly abbr?: MaybeAccessor<string | null | undefined>;
  };
  readonly th: {
    readonly colSpan?: MaybeAccessor<number | null | undefined>;
    readonly colspan?: MaybeAccessor<number | null | undefined>;
    readonly rowSpan?: MaybeAccessor<number | null | undefined>;
    readonly rowspan?: MaybeAccessor<number | null | undefined>;
    readonly headers?: MaybeAccessor<string | null | undefined>;
    readonly scope?: MaybeAccessor<"row" | "col" | "rowgroup" | "colgroup" | null | undefined>;
    readonly abbr?: MaybeAccessor<string | null | undefined>;
  };
  readonly time: {
    readonly dateTime?: MaybeAccessor<string | null | undefined>;
    readonly datetime?: MaybeAccessor<string | null | undefined>;
  };
  readonly track: {
    readonly src?: MaybeAccessor<string | null | undefined>;
    readonly kind?: MaybeAccessor<string | null | undefined>;
    readonly srclang?: MaybeAccessor<string | null | undefined>;
    readonly srcLang?: MaybeAccessor<string | null | undefined>;
    readonly label?: MaybeAccessor<string | null | undefined>;
    readonly default?: MaybeAccessor<boolean>;
  };
  readonly video: {
    readonly src?: MaybeAccessor<string | null | undefined>;
    readonly poster?: MaybeAccessor<string | null | undefined>;
    readonly width?: MaybeAccessor<string | number | null | undefined>;
    readonly height?: MaybeAccessor<string | number | null | undefined>;
    readonly controls?: MaybeAccessor<boolean>;
    readonly autoPlay?: MaybeAccessor<boolean>;
    readonly autoplay?: MaybeAccessor<boolean>;
    readonly loop?: MaybeAccessor<boolean>;
    readonly muted?: MaybeAccessor<boolean>;
    readonly playsInline?: MaybeAccessor<boolean>;
    readonly playsinline?: MaybeAccessor<boolean>;
    readonly preload?: MaybeAccessor<"none" | "metadata" | "auto" | "" | null | undefined>;
    readonly crossOrigin?: MaybeAccessor<string | null | undefined>;
    readonly crossorigin?: MaybeAccessor<string | null | undefined>;
  };
}

export type SvgOnlyTagName = Exclude<keyof SVGElementTagNameMap, keyof HTMLElementTagNameMap>;

export type ElementProps<TTag extends string> = TTag extends "input"
  ? InputElementProps
  : TTag extends "select"
    ? SelectElementProps
    : TTag extends "textarea"
      ? TextareaElementProps
      : TTag extends SvgOnlyTagName
        ? GlobalElementProps<SVGElementTagNameMap[TTag]> &
            EventProps<SVGElementTagNameMap[TTag]> &
            AriaDataProps &
            SvgPresentationProps
        : TTag extends keyof HtmlElementSpecificPropsMap
          ? GlobalElementProps<ElementForTag<TTag>> &
              EventProps<ElementForTag<TTag>> &
              AriaDataProps &
              HtmlElementSpecificPropsMap[TTag]
          : GlobalElementProps<ElementForTag<TTag>> &
              EventProps<ElementForTag<TTag>> &
              AriaDataProps;

export type TagAttrsInput<TTag extends string> = AttrsInput | ElementProps<TTag>;

export type InputTagBuilder = {
  (): HTMLInputElement;
  (attrs: AttrsInput): HTMLInputElement;
  (props: CheckboxInputProps): HTMLInputElement;
  (props: TextInputProps): HTMLInputElement;
  (props: DynamicInputProps): HTMLInputElement;
};

export type SelectTagBuilder = {
  (): HTMLSelectElement;
  (attrs: AttrsInput): HTMLSelectElement;
  (attrs: AttrsInput, ...children: readonly DomChild[]): HTMLSelectElement;
  <V extends string>(
    props: SelectBoundProps<V>,
    ...children: readonly DomChild[]
  ): HTMLSelectElement;
  (props: SelectUnboundProps, ...children: readonly DomChild[]): HTMLSelectElement;
  (...children: readonly DomChild[]): HTMLSelectElement;
};

export type VoidTagBuilder<El extends Element, TTag extends string> = {
  (): El;
  (attrs: AttrsInput): El;
  (props: ElementProps<TTag>): El;
};

export type StandardTagBuilder<El extends Element, TTag extends string> = {
  (): El;
  (attrs: AttrsInput): El;
  (attrs: AttrsInput, ...children: readonly DomChild[]): El;
  (props: ElementProps<TTag>, ...children: readonly DomChild[]): El;
  (...children: readonly DomChild[]): El;
};

export type TagBuilder<El extends Element, TTag extends string = string> = TTag extends "input"
  ? InputTagBuilder
  : TTag extends "select"
    ? SelectTagBuilder
    : TTag extends VoidHtmlTagName
      ? VoidTagBuilder<El, TTag>
      : StandardTagBuilder<El, TTag>;

export type HtmlTagBuilders = {
  readonly [K in keyof HTMLElementTagNameMap]: TagBuilder<HTMLElementTagNameMap[K], K>;
};

export type SvgTagBuilders = {
  readonly [K in SvgOnlyTagName]: TagBuilder<SVGElementTagNameMap[K], K>;
};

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
  Role(value: MaybeAccessor<AriaRole | null | undefined>): AttrDescriptor;
  Rel(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Target(value: MaybeAccessor<LinkTarget | null | undefined>): AttrDescriptor;
  HtmlFor(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  For(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Lang(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Dir(value: MaybeAccessor<"ltr" | "rtl" | "auto" | null | undefined>): AttrDescriptor;
  Action(value: MaybeAccessor<string | null | undefined>): AttrDescriptor;
  Method(value: MaybeAccessor<FormMethod | null | undefined>): AttrDescriptor;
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
  readonly attrs?: TagAttrsInput<TTag>;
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

/**
 * Structural duck-type for any resolved TanStack DB `Collection` so
 * `@doeixd/uivm/dom` can render native collections directly without adding a
 * hard runtime dependency on `@tanstack/db`.
 */
export interface CollectionLike<A = unknown, TKey extends string | number = string | number> {
  readonly id?: string;
  readonly status?: string;
  readonly singleResult?: true;
  readonly config?: { readonly compare?: unknown };
  get(key: TKey): A | undefined;
  has?(key: TKey): boolean;
  keys(): Iterable<TKey>;
  entries(): Iterable<[TKey, A]>;
  isReady?(): boolean;
  startSyncImmediate?(): void;
  on?(event: string, handler: (...args: any[]) => void): (() => void) | { unsubscribe(): void };
  subscribeChanges(
    callback: (changes: ReadonlyArray<{ readonly type: string; readonly key: TKey; readonly value?: A }>) => void,
    options?: { readonly includeInitialState?: boolean },
  ): (() => void) | { unsubscribe(): void };
}

/** Structural typed read/write lens (returned by `singletonHandle.field("key")`). */
export interface WritableField<T> {
  readonly get: () => T;
  readonly set: (next: T) => void;
}

/**
 * Reactive single-row lens over any resolved TanStack DB `Collection`,
 * `MountedView`, or `LiveStream` (`row(source, keyOrAccessor)`).
 * Callable auto-tracked accessor returning the row value (or `undefined` when missing/loading).
 */
export interface RowLens<A, E = unknown> {
  /** Auto-tracked read of the current row value (`undefined` if missing or still loading). */
  (): A | undefined;
  /** Auto-tracked read of the current row value (alias for calling the lens directly). */
  readonly value: Accessor<A | undefined>;
  /** Auto-tracked read of the epistemic `Entry` (`Initial`, `Success`, `Failure`, or `undefined` when ready & absent). */
  readonly entry: Accessor<Entry<A, E> | undefined>;
  /** Auto-tracked boolean indicating whether the row currently exists. */
  readonly exists: Accessor<boolean>;
  /** Auto-tracked boolean indicating whether the backing source is still loading initial data. */
  readonly loading: Accessor<boolean>;
  /** Detach all listeners for this lens (also called automatically via `onCleanup` inside a Solid owner). */
  dispose(): void;
}

export interface SwitchMatchBranch<T = unknown> {
  readonly __uivmMatch: true;
  readonly when: Accessor<T>;
  readonly render: (value: Accessor<Truthy<T>>) => DomChild;
}

export interface ForLiveTemplateDirectOptions<
  A,
  E = unknown,
  TTag extends keyof HTMLElementTagNameMap = "div",
> {
  readonly tag?: TTag;
  readonly attrs?: TagAttrsInput<TTag>;
  readonly loading?: () => DomChild;
  readonly empty?: () => DomChild;
  readonly onInitial?: (entry: Accessor<Entry<A, E>>) => DomChild;
  readonly onFailure?: (cause: Accessor<Cause.Cause<E>>, entry: Accessor<Entry<A, E>>) => DomChild;
  readonly disposeStream?: boolean;
  readonly template: CompiledTemplate<Accessor<A>, any>;
  readonly mapProps?: undefined;
}

export interface ForLiveTemplateMappedOptions<
  A,
  P,
  E = unknown,
  TKey extends string | number = string,
  TTag extends keyof HTMLElementTagNameMap = "div",
> {
  readonly tag?: TTag;
  readonly attrs?: TagAttrsInput<TTag>;
  readonly loading?: () => DomChild;
  readonly empty?: () => DomChild;
  readonly onInitial?: (entry: Accessor<Entry<A, E>>) => DomChild;
  readonly onFailure?: (cause: Accessor<Cause.Cause<E>>, entry: Accessor<Entry<A, E>>) => DomChild;
  readonly disposeStream?: boolean;
  readonly template: CompiledTemplate<P, any>;
  readonly mapProps: (
    value: Accessor<A>,
    key: TKey,
    result: Accessor<Entry<A, E>>,
  ) => P;
}

export type ForLiveTemplateOptions<
  A,
  P = Accessor<A>,
  E = unknown,
  TKey extends string | number = string,
  TTag extends keyof HTMLElementTagNameMap = "div",
> =
  | ForLiveTemplateDirectOptions<A, E, TTag>
  | ForLiveTemplateMappedOptions<A, P, E, TKey, TTag>;

export interface ForLiveOptions<
  A,
  E = unknown,
  TKey extends string | number = string,
  TTag extends keyof HTMLElementTagNameMap = "div",
  TItemTag extends keyof HTMLElementTagNameMap = "div",
> {
  readonly tag?: TTag;
  readonly itemTag?: TItemTag;
  readonly attrs?: TagAttrsInput<TTag>;
  /** Reuse the list's row signal in attributes without opening a second subscription. */
  readonly itemAttrs?: (key: TKey, entry: Accessor<Entry<A, E>>) => TagAttrsInput<TItemTag>;
  readonly loading?: () => DomChild;
  readonly empty?: () => DomChild;
  readonly onInitial?: (entry: Accessor<Entry<A, E>>) => DomChild;
  readonly onFailure?: (cause: Accessor<Cause.Cause<E>>, entry: Accessor<Entry<A, E>>) => DomChild;
  readonly disposeStream?: boolean;
  readonly render: (
    value: Accessor<A>,
    key: TKey,
    result: Accessor<Entry<A, E>>,
  ) => DomChild;
}

export interface ForArrayKeyedTemplateDirectOptions<T> {
  readonly keyed: (item: T) => string | number;
  readonly template: CompiledTemplate<Accessor<T>, any>;
  readonly mapProps?: undefined;
  readonly fallback?: () => DomChild;
}

export interface ForArrayKeyedTemplateMappedOptions<T, P> {
  readonly keyed: (item: T) => string | number;
  readonly template: CompiledTemplate<P, any>;
  readonly mapProps: (item: Accessor<T>, index: Accessor<number>) => P;
  readonly fallback?: () => DomChild;
}

export type ForArrayKeyedTemplateOptions<T, P = Accessor<T>> =
  | ForArrayKeyedTemplateDirectOptions<T>
  | ForArrayKeyedTemplateMappedOptions<T, P>;

export interface ForArrayPositionalTemplateDirectOptions<T> {
  readonly keyed: false;
  readonly template: CompiledTemplate<Accessor<T>, any>;
  readonly mapProps?: undefined;
  readonly fallback?: () => DomChild;
}

export interface ForArrayPositionalTemplateMappedOptions<T, P> {
  readonly keyed: false;
  readonly template: CompiledTemplate<P, any>;
  readonly mapProps: (item: Accessor<T>, index: number) => P;
  readonly fallback?: () => DomChild;
}

export type ForArrayPositionalTemplateOptions<T, P = Accessor<T>> =
  | ForArrayPositionalTemplateDirectOptions<T>
  | ForArrayPositionalTemplateMappedOptions<T, P>;

export interface ForArrayValueTemplateDirectOptions<T> {
  readonly keyed?: true;
  readonly template: CompiledTemplate<T, any>;
  readonly mapProps?: undefined;
  readonly fallback?: () => DomChild;
}

export interface ForArrayValueTemplateMappedOptions<T, P> {
  readonly keyed?: true;
  readonly template: CompiledTemplate<P, any>;
  readonly mapProps: (item: T, index: Accessor<number>) => P;
  readonly fallback?: () => DomChild;
}

export type ForArrayValueTemplateOptions<T, P = T> =
  | ForArrayValueTemplateDirectOptions<T>
  | ForArrayValueTemplateMappedOptions<T, P>;

export type ForArrayTemplateOptions<T, P = any> =
  | ForArrayKeyedTemplateOptions<T, P>
  | ForArrayPositionalTemplateOptions<T, P>
  | ForArrayValueTemplateOptions<T, P>;

export interface ForArrayKeyedOptions<T> {
  readonly keyed: (item: T) => string | number;
  readonly render: (item: Accessor<T>, index: Accessor<number>) => DomChild;
  readonly fallback?: () => DomChild;
}

export interface ForArrayPositionalOptions<T> {
  readonly keyed: false;
  readonly render: (item: Accessor<T>, index: number) => DomChild;
  readonly fallback?: () => DomChild;
}

export interface ForArrayValueOptions<T> {
  readonly keyed?: true;
  readonly render: (item: T, index: Accessor<number>) => DomChild;
  readonly fallback?: () => DomChild;
}

export interface RepeatOptions {
  readonly count: number | Accessor<number>;
  readonly from?: number | Accessor<number>;
  readonly render: (index: number) => DomChild;
  readonly fallback?: () => DomChild;
}

export interface ShowKeyedOptions<T> {
  readonly when: Accessor<T>;
  readonly keyed: true;
  readonly render: (value: Truthy<T>) => DomChild;
  readonly fallback?: () => DomChild;
}

export interface ShowRetainedOptions<T> {
  readonly when: Accessor<T>;
  readonly keyed?: false;
  readonly render: (value: Accessor<Truthy<T>>) => DomChild;
  readonly fallback?: () => DomChild;
}

export type MatchTagHandlers<U extends { readonly _tag: string }> = {
  readonly [K in U["_tag"]]: (value: Accessor<Extract<U, { readonly _tag: K }>>) => DomChild;
};

export type MatchTagHandlersWithWildcard<U extends { readonly _tag: string }> =
  Partial<MatchTagHandlers<U>> & {
    readonly _: (value: Accessor<U>) => DomChild;
  };

export type BaseStreamOrView<A, E = unknown> =
  | LiveStream<A, E>
  | { readonly rows: LiveStream<A, E> }
  | { readonly stream: LiveStream<A, E> }
  | CollectionLike<A, any>;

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
  /** Optional explicit key selection (recommended when matching one item from a multi-row collection). */
  readonly key?: string | number;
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
    /** One-liner controlled text/textarea binding (accepts `(value, onInput, opts?)` or a typed `WritableField<string>`). */
    bindInput(
      field: WritableField<string>,
      options?: BindInputOptions,
    ): readonly AttrDescriptor[];
    bindInput(
      value: MaybeAccessor<string | number | null | undefined>,
      onInput: (value: string, event: Event) => void,
      options?: BindInputOptions,
    ): readonly AttrDescriptor[];
    /** One-liner controlled checkbox binding (accepts `(checked, onChange)` or a typed `WritableField<boolean>`). */
    bindCheckbox(field: WritableField<boolean>): readonly AttrDescriptor[];
    bindCheckbox(
      checked: MaybeAccessor<boolean>,
      onChange: (checked: boolean, event: Event) => void,
    ): readonly AttrDescriptor[];
    /** One-liner controlled `<select>` binding (accepts `(value, onChange)` or a typed `WritableField<V>`). */
    bindSelect<V extends string = string>(field: WritableField<V>): readonly AttrDescriptor[];
    bindSelect<V extends string = string>(
      value: MaybeAccessor<V>,
      onChange: (value: V, event: Event) => void,
    ): readonly AttrDescriptor[];
    /**
     * Unified Solid 2.0-style iteration:
     * - Arrays: default value-keyed `(item, index)`, custom `keyed: item => id`, or positional `keyed: false`
     * - Live UIVM views / streams / native TanStack DB collections: `{ tag, itemTag, itemAttrs, loading, empty, onInitial, onFailure, render }`
     */
    for<A, P, TKey extends string | number = string, TTag extends keyof HTMLElementTagNameMap = "div">(
      source: CollectionLike<A, TKey>,
      options: ForLiveTemplateMappedOptions<A, P, unknown, TKey, TTag>,
    ): HTMLElementTagNameMap[TTag];
    for<A, TKey extends string | number = string, TTag extends keyof HTMLElementTagNameMap = "div">(
      source: CollectionLike<A, TKey>,
      options: ForLiveTemplateDirectOptions<A, unknown, TTag>,
    ): HTMLElementTagNameMap[TTag];
    for<A, TKey extends string | number = string, TTag extends keyof HTMLElementTagNameMap = "div", TItemTag extends keyof HTMLElementTagNameMap = "div">(
      source: CollectionLike<A, TKey>,
      options: ForLiveOptions<A, unknown, TKey, TTag, TItemTag>,
    ): HTMLElementTagNameMap[TTag];
    for<A, P, E = unknown, TTag extends keyof HTMLElementTagNameMap = "div">(
      source: StreamOrView<A, E>,
      options: ForLiveTemplateMappedOptions<A, P, E, string, TTag>,
    ): HTMLElementTagNameMap[TTag];
    for<A, E = unknown, TTag extends keyof HTMLElementTagNameMap = "div">(
      source: StreamOrView<A, E>,
      options: ForLiveTemplateDirectOptions<A, E, TTag>,
    ): HTMLElementTagNameMap[TTag];
    for<A, E = unknown, TTag extends keyof HTMLElementTagNameMap = "div", TItemTag extends keyof HTMLElementTagNameMap = "div">(
      source: StreamOrView<A, E>,
      options: ForLiveOptions<A, E, string, TTag, TItemTag>,
    ): HTMLElementTagNameMap[TTag];
    for<T>(
      items: readonly T[] | Accessor<readonly T[] | null | undefined | false>,
      render: (item: T, index: Accessor<number>) => DomChild,
    ): Comment;
    for<T, P>(
      items: readonly T[] | Accessor<readonly T[] | null | undefined | false>,
      options: ForArrayKeyedTemplateMappedOptions<T, P>,
    ): Comment;
    for<T>(
      items: readonly T[] | Accessor<readonly T[] | null | undefined | false>,
      options: ForArrayKeyedTemplateDirectOptions<T>,
    ): Comment;
    for<T, P>(
      items: readonly T[] | Accessor<readonly T[] | null | undefined | false>,
      options: ForArrayPositionalTemplateMappedOptions<T, P>,
    ): Comment;
    for<T>(
      items: readonly T[] | Accessor<readonly T[] | null | undefined | false>,
      options: ForArrayPositionalTemplateDirectOptions<T>,
    ): Comment;
    for<T, P>(
      items: readonly T[] | Accessor<readonly T[] | null | undefined | false>,
      options: ForArrayValueTemplateMappedOptions<T, P>,
    ): Comment;
    for<T>(
      items: readonly T[] | Accessor<readonly T[] | null | undefined | false>,
      options: ForArrayValueTemplateDirectOptions<T>,
    ): Comment;
    for<T>(
      items: readonly T[] | Accessor<readonly T[] | null | undefined | false>,
      options: ForArrayKeyedOptions<T>,
    ): Comment;
    for<T>(
      items: readonly T[] | Accessor<readonly T[] | null | undefined | false>,
      options: ForArrayPositionalOptions<T>,
    ): Comment;
    for<T>(
      items: readonly T[] | Accessor<readonly T[] | null | undefined | false>,
      options: ForArrayValueOptions<T>,
    ): Comment;
    /** Count-based reactive iteration (preserves existing slot nodes across count changes). */
    repeat(count: number | Accessor<number>, render: (index: number) => DomChild): Comment;
    repeat(options: RepeatOptions): Comment;
    /** Narrowed conditional rendering (positional retained form, or `{ when, keyed, render, fallback }` object form). */
    show<T>(
      when: Accessor<T>,
      render: (value: Accessor<Truthy<T>>) => DomChild,
      fallback?: () => DomChild,
    ): Comment;
    show<T>(options: ShowKeyedOptions<T>): Comment;
    show<T>(options: ShowRetainedOptions<T>): Comment;
    /** Ordered switch branch constructor for `h.switch([h.match(...), ...], fallback?)`. */
    match<T>(
      when: Accessor<T>,
      render: (value: Accessor<Truthy<T>>) => DomChild,
    ): SwitchMatchBranch<T>;
    /** Exhaustive discriminant table switch OR ordered first-match predicate switch. */
    switch<K extends string | number>(
      discriminant: Accessor<K>,
      cases: { readonly [P in K]: () => DomChild },
    ): Comment;
    switch<K extends string | number>(
      discriminant: Accessor<K>,
      cases: Partial<{ readonly [P in K]: () => DomChild }>,
      fallback: () => DomChild,
    ): Comment;
    switch(
      branches: readonly SwitchMatchBranch<any>[],
      fallback?: () => DomChild,
    ): Comment;
    /** Exhaustive Effect-style `_tag` union matcher retaining active branch across same-tag updates. */
    matchTag<U extends { readonly _tag: string }>(
      value: Accessor<U>,
      handlers: MatchTagHandlers<U>,
    ): Comment;
    matchTag<U extends { readonly _tag: string }>(
      value: Accessor<U>,
      handlers: MatchTagHandlersWithWildcard<U>,
    ): Comment;
    matchTag<U extends { readonly _tag: string }>(
      value: Accessor<U>,
      handlers: Partial<MatchTagHandlers<U>>,
      fallback: (value: Accessor<U>) => DomChild,
    ): Comment;
    when<T>(
      condition: Accessor<T>,
      render: (value: Accessor<Truthy<T>>) => DomChild,
      fallback?: () => DomChild,
    ): Node;
    text(value: MaybeAccessor<string | number | bigint | null | undefined>): Text;
    /** Experimental slot-based DOM skeleton template helper (`h.template((t, slot) => ...)`). */
    template<P, R extends Node = HTMLElement>(
      definition: TemplateDefinition<P>,
    ): CompiledTemplate<P, R>;
    template<P, R extends Node = HTMLElement>(
      name: string,
      definition: TemplateDefinition<P>,
    ): CompiledTemplate<P, R>;
    /** Accessible form renderer wired to a headless `HeadlessForm` controller. */
    formFor(form: HeadlessFormLike, options?: FormForOptions): HTMLFormElement;
    /** Accessible field wrapper (`<label>` + control + `role="alert"` error) wired to a `FormFieldHandle`. */
    field<V = any>(field: FormFieldHandleLike<V>, options?: FieldRenderOptions): HTMLDivElement;
    /** Accessible submit button bound to `form.pending`. */
    submit(form: HeadlessFormLike, labelOrOptions?: string | SubmitButtonOptions): HTMLButtonElement;
    /** Accessible filter bar rendering search, select, and reset controls for a `HeadlessFilters` controller. */
    filterBar(filters: HeadlessFiltersLike, options?: FilterBarOptions): HTMLDivElement;
    /** Accessible search input wired to a filter field handle. */
    search(field: FilterFieldHandleLike<string>, options?: SearchFieldOptions): HTMLDivElement;
    /** Accessible select control wired to a filter field handle with `options`. */
    selectField<V = any>(
      field: FilterFieldHandleLike<V>,
      options?: SelectFieldOptions,
    ): HTMLDivElement;
    /** Accessible filter reset button wired to `filters.reset()` and `filters.isDefault`. */
    resetFilters(
      filters: HeadlessFiltersLike,
      labelOrOptions?: string | ResetFiltersOptions,
    ): HTMLButtonElement;
  };
