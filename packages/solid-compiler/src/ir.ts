/**
 * Unified UI & Template IR (`TemplateElementIR`, `ControlFlowIR`, `ComponentCallIR`,
 * `UivmBindingIR`) and compile-time UI diagnostics (`UIVM401`–`UIVM403`).
 */
import type { SourceSpan } from "@doeixd/uivm-planner/compiler";
import type { SpanInfo } from "./parser.js";

// ============================================================================
// Shared DOM / Template Constants (aligned with `@doeixd/uivm/dom` template-runtime)
// ============================================================================

export const WALK_FIRST = 0 as const;
export const WALK_NEXT = 1 as const;
export const WALK_PARENT = 2 as const;
export const WALK_CAPTURE = 3 as const;

const setOf = (s: string): ReadonlySet<string> => new Set(s.split(" "));

export const VOID_ELEMENTS: ReadonlySet<string> = setOf(
  "area base br col embed hr img input link meta param source track wbr",
);

export const HTML_TAGS: ReadonlySet<string> = setOf(
  "a abbr address area article aside audio b base bdi bdo blockquote body br button canvas caption cite code col colgroup data datalist dd del details dfn dialog div dl dt em embed fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 head header hgroup hr html i iframe img input ins kbd label legend li link main map mark menu meta meter nav noscript object ol optgroup option output p param picture pre progress q rp rt ruby s samp script search section select slot small source span strong style sub summary sup table tbody td template textarea tfoot th thead time title tr track u ul var video wbr",
);

export const NATIVE_CAPTURE_EVENTS: ReadonlySet<string> = setOf(
  "gotpointercapture lostpointercapture",
);

export const SVG_TAGS: ReadonlySet<string> = setOf(
  "svg g defs symbol use path circle ellipse line polygon polyline rect text tspan linearGradient radialGradient stop clipPath mask pattern filter feGaussianBlur marker foreignObject",
);

export const MATHML_TAGS: ReadonlySet<string> = setOf(
  "math mi mn mo ms mtext mspace mrow mfrac msqrt mroot msup msub msubsup mtable mtr mtd",
);

export const BOOLEAN_PROPS: ReadonlySet<string> = setOf(
  "checked selected indeterminate disabled readOnly",
);

export const DOM_PROP_MAP: Readonly<Record<string, string>> = {
  value: "value",
  checked: "checked",
  selected: "selected",
  indeterminate: "indeterminate",
  disabled: "disabled",
  readonly: "readOnly",
  readOnly: "readOnly",
};

export const BOOLEAN_HTML_ATTRS: ReadonlySet<string> = setOf(
  "disabled checked selected readonly required multiple novalidate hidden open autofocus autoplay controls loop muted defer async",
);

export const DELEGATED_EVENTS: ReadonlySet<string> = setOf(
  "click dblclick input change keydown keyup pointerdown pointerup mousedown mouseup submit",
);

export const NON_BUBBLING_EVENTS: ReadonlySet<string> = setOf(
  "focus blur scroll mouseenter mouseleave pointerenter pointerleave load error reset toggle",
);

export type TableWrapperKind = "table" | "tbody" | "tr" | "colgroup" | "select";

export const TAG_TO_TABLE_WRAPPER: Readonly<Record<string, TableWrapperKind>> = {
  tr: "tbody",
  td: "tr",
  th: "tr",
  tbody: "table",
  thead: "table",
  tfoot: "table",
  colgroup: "table",
  caption: "table",
  col: "colgroup",
  option: "select",
  optgroup: "select",
};

export const CONTROL_FLOW_TAGS: ReadonlySet<string> = setOf(
  "For Show Switch Match Portal Loading Errored",
);

export const SVG_CASE_SENSITIVE_ATTRS: ReadonlySet<string> = setOf(
  "viewBox preserveAspectRatio gradientUnits gradientTransform patternUnits patternTransform patternContentUnits clipPathUnits filterUnits primitiveUnits maskUnits maskContentUnits markerUnits markerWidth markerHeight refX refY stdDeviation pathLength spreadMethod startOffset textLength lengthAdjust baseFrequency numOctaves stitchTiles surfaceScale specularConstant specularExponent diffuseConstant kernelMatrix kernelUnitLength targetX targetY edgeMode tableValues xChannelSelector yChannelSelector calcMode keyTimes keySplines repeatCount repeatDur attributeName attributeType zoomAndPan",
);

export const SPECIAL_JSX_ATTR_NAMES: Readonly<Record<string, string>> = {
  className: "class",
  htmlFor: "for",
  tabIndex: "tabindex",
  autoFocus: "autofocus",
  autoComplete: "autocomplete",
  maxLength: "maxlength",
  minLength: "minlength",
  colSpan: "colspan",
  rowSpan: "rowspan",
  contentEditable: "contenteditable",
  crossOrigin: "crossorigin",
  spellCheck: "spellcheck",
};

// ============================================================================
// UI Diagnostics (`UIVM401`–`UIVM403`)
// ============================================================================

export type UiDiagnosticCode = "UIVM401" | "UIVM402" | "UIVM403";

export interface UiDiagnostic {
  readonly code: UiDiagnosticCode;
  readonly severity: "error" | "warn" | "info";
  readonly message: string;
  readonly sourceSpan: SourceSpan;
  readonly suggestedAction: string;
  readonly evidence: Readonly<Record<string, unknown>>;
}

// ============================================================================
// Unified UI IR Nodes
// ============================================================================

export type ElementNamespace = "html" | "svg" | "mathml";

export type TemplateAttributeIR =
  | {
      readonly kind: "static-attr";
      readonly name: string;
      readonly value: string | boolean;
      readonly span: SpanInfo;
    }
  | {
      readonly kind: "dynamic-attr";
      readonly name: string;
      readonly expression: string;
      readonly reactive: boolean;
      readonly span: SpanInfo;
    }
  | {
      readonly kind: "prop";
      readonly name: string;
      readonly expression: string;
      readonly reactive: boolean;
      readonly span: SpanInfo;
    }
  | {
      readonly kind: "class";
      readonly expression: string;
      readonly reactive: boolean;
      readonly isClassList: boolean;
      readonly span: SpanInfo;
    }
  | {
      readonly kind: "style";
      readonly expression: string;
      readonly reactive: boolean;
      readonly span: SpanInfo;
    }
  | {
      readonly kind: "event";
      readonly eventName: string;
      readonly expression: string;
      readonly delegated: boolean;
      readonly custom: boolean;
      readonly capture?: boolean;
      readonly span: SpanInfo;
    }
  | {
      readonly kind: "ref";
      readonly expression: string;
      readonly span: SpanInfo;
    }
  | {
      readonly kind: "spread";
      readonly expression: string;
      readonly reactive: boolean;
      readonly span: SpanInfo;
    };

export interface TemplateElementIR {
  readonly kind: "element";
  readonly tag: string;
  readonly namespace: ElementNamespace;
  readonly isCustomElement: boolean;
  readonly isVoid: boolean;
  readonly tableWrapper?: TableWrapperKind;
  readonly attributes: readonly TemplateAttributeIR[];
  readonly children: readonly UiNodeIR[];
  readonly span: SpanInfo;
}

export type ControlFlowKind =
  | "For"
  | "Show"
  | "Switch"
  | "Match"
  | "Portal"
  | "Loading"
  | "Errored"
  | "Fragment";

export interface ComponentPropIR {
  readonly name: string;
  readonly expression: string;
  readonly reactive: boolean;
  readonly isSpread?: boolean;
  readonly span: SpanInfo;
}

export interface ControlFlowIR {
  readonly kind: "control-flow";
  readonly control: ControlFlowKind;
  readonly callee?: string;
  readonly props: readonly ComponentPropIR[];
  readonly children: readonly UiNodeIR[];
  readonly span: SpanInfo;
}

export interface ComponentCallIR {
  readonly kind: "component";
  readonly callee: string;
  readonly props: readonly ComponentPropIR[];
  readonly children: readonly UiNodeIR[];
  readonly span: SpanInfo;
}

export interface TextIR {
  readonly kind: "text";
  readonly value: string;
  readonly span: SpanInfo;
}

export interface ExpressionIR {
  readonly kind: "expression";
  readonly code: string;
  readonly reactive: boolean;
  readonly span: SpanInfo;
}

export type UiNodeIR =
  | TemplateElementIR
  | ControlFlowIR
  | ComponentCallIR
  | TextIR
  | ExpressionIR;

// ============================================================================
// UIVM Binding IR
// ============================================================================

export type UivmBindingKind =
  | "useView"
  | "useSurface"
  | "mount"
  | "defineSurface"
  | "defineComponent"
  | "rowCell"
  | "rowItem";

export interface UivmBindingIR {
  readonly variableName: string;
  readonly kind: UivmBindingKind;
  readonly viewName: string;
  readonly surfaceName?: string;
  readonly sourceBinding?: string;
  readonly scopeNodeStart: number;
  readonly scopeNodeEnd: number;
  readonly span: SpanInfo;
}
