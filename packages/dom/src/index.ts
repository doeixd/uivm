/**
 * @doeixd/uivm-dom — a small fine-grained DOM template surface backed directly by
 * SolidJS 2.0 reactivity (real DOM nodes, split-phase createEffect, parent-owned
 * createRoot ownership). No virtual DOM and no JSX compiler are required.
 */
import {
  createEffect,
  createMemo,
  createProjection,
  createRenderEffect,
  createRoot,
  createSignal,
  flush,
  getObserver,
  getOwner,
  markRaw,
  onCleanup as solidOnCleanup,
  runWithOwner,
  untrack,
  type Accessor,
  type Owner,
  type Setter,
} from "solid-js";
import {
  AsyncResult,
  Cause,
  Option,
  setReactiveBridge,
  type Delta,
  type Entry,
  type LiveStream,
  type LiveSubscribable,
  type StreamSubscribable,
  type ValidationIssue,
} from "@doeixd/uivm-core";
import {
  ATTR_BRAND,
  type AttrDescriptor,
  type AttrsInput,
  type BindInputOptions,
  type ClassValue,
  type CollectionLike,
  type DomChild,
  type ErrorBoundaryContext,
  type ForLiveOptions,
  type Html as BaseHtml,
  type KeyedListOptions,
  type LiveValueLike,
  type MatchEntryOptions,
  type MatchErrorHandlers,
  type MatchOneOptions,
  type MaybeAccessor,
  type ReactiveStream,
  type RepeatOptions,
  type RowLens,
  type ShowKeyedOptions,
  type ShowRetainedOptions,
  type StreamOrView,
  type StyleObject,
  type SwitchMatchBranch,
  type TagAttrsInput,
  type TagBuilder,
  type WritableField,
} from "./types.js";

export * from "./types.js";
export * from "./ux.js";
export * from "./head.js";
export * from "./hotkeys.js";
export * from "./forms-and-async.js";
export * from "./components-and-templates.js";
export { createDialog } from "./dialog.js";
export { flush, untrack };

export type Html = BaseHtml;

/** Registers a cleanup callback on the active Solid owner (no-op if called outside an owner). */
export function onCleanup(fn: () => void): void {
  if (getOwner()) solidOnCleanup(fn);
}

// ---------------------------------------------------------------------------
// Attribute descriptors and helpers
// ---------------------------------------------------------------------------

const descriptor = (
  kind: AttrDescriptor["kind"],
  value: unknown,
  name?: string,
): AttrDescriptor =>
  name === undefined
    ? ({ [ATTR_BRAND]: true, kind, value } as AttrDescriptor)
    : ({ [ATTR_BRAND]: true, kind, name, value } as AttrDescriptor);

export const isAttrDescriptor = (value: unknown): value is AttrDescriptor =>
  typeof value === "object" &&
  value !== null &&
  (value as { [ATTR_BRAND]?: unknown })[ATTR_BRAND] === true;

const camelToKebab = (name: string): string =>
  name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();

const EVENT_NAMES: Record<string, string> = {
  DoubleClick: "dblclick",
  Dblclick: "dblclick",
};

const PROP_NAMES: Record<string, string> = {
  Value: "value",
  Checked: "checked",
  Selected: "selected",
  Indeterminate: "indeterminate",
  Disabled: "disabled",
  Readonly: "readOnly",
};

const ATTR_NAMES: Record<string, string> = {
  Type: "type",
  Id: "id",
  Name: "name",
  Title: "title",
  Placeholder: "placeholder",
  Href: "href",
  Src: "src",
  Alt: "alt",
  Role: "role",
  Rel: "rel",
  Target: "target",
  HtmlFor: "for",
  For: "for",
  Lang: "lang",
  Dir: "dir",
  Action: "action",
  Method: "method",
  Autocomplete: "autocomplete",
  Tabindex: "tabindex",
  Colspan: "colspan",
  Rowspan: "rowspan",
  Rows: "rows",
  Cols: "cols",
  Min: "min",
  Max: "max",
  Step: "step",
  Width: "width",
  Height: "height",
  Required: "required",
  Hidden: "hidden",
  Multiple: "multiple",
  Autofocus: "autofocus",
  Novalidate: "novalidate",
  Contenteditable: "contenteditable",
};

function helperDescriptor(name: string, args: ReadonlyArray<unknown>): AttrDescriptor {
  if (name === "Class") {
    const value = args.length <= 1 ? args[0] : args;
    return descriptor("class", value);
  }
  if (name === "Style") return descriptor("style", args[0]);
  if (name === "Key") return descriptor("key", args[0]);
  if (name === "Ref") return descriptor("ref", args[0]);
  if (name === "Attr") return descriptor("attr", args[1], String(args[0] ?? ""));
  if (name.startsWith("On") && name.length > 2) {
    const rest = name.slice(2);
    const eventName = EVENT_NAMES[rest] ?? rest.toLowerCase();
    return descriptor("event", args[0], eventName);
  }
  if (name.startsWith("Aria") && name.length > 4) {
    return descriptor("attr", args[0], `aria-${name.slice(4).toLowerCase()}`);
  }
  if (name.startsWith("Data") && name.length > 4) {
    return descriptor("attr", args[0], `data-${camelToKebab(name.slice(4))}`);
  }
  if (name in PROP_NAMES) return descriptor("prop", args[0], PROP_NAMES[name]);
  if (name in ATTR_NAMES) return descriptor("attr", args[0], ATTR_NAMES[name]);
  return descriptor("attr", args[0], camelToKebab(name));
}

const PROP_PROP_NAMES: Record<string, string> = {
  value: "value",
  checked: "checked",
  selected: "selected",
  indeterminate: "indeterminate",
  disabled: "disabled",
  readonly: "readOnly",
  readOnly: "readOnly",
};

const HTML_PROP_ATTR_ALIASES: Record<string, string> = {
  htmlFor: "for",
  tabIndex: "tabindex",
  autoComplete: "autocomplete",
  autoFocus: "autofocus",
  autoPlay: "autoplay",
  colSpan: "colspan",
  rowSpan: "rowspan",
  contentEditable: "contenteditable",
  crossOrigin: "crossorigin",
  dateTime: "datetime",
  encType: "enctype",
  enterKeyHint: "enterkeyhint",
  fetchPriority: "fetchpriority",
  formAction: "formaction",
  formMethod: "formmethod",
  formNoValidate: "formnovalidate",
  formTarget: "formtarget",
  hrefLang: "hreflang",
  httpEquiv: "http-equiv",
  inputMode: "inputmode",
  isMap: "ismap",
  maxLength: "maxlength",
  minLength: "minlength",
  noModule: "nomodule",
  noValidate: "novalidate",
  playsInline: "playsinline",
  popoverTarget: "popovertarget",
  popoverTargetAction: "popovertargetaction",
  referrerPolicy: "referrerpolicy",
  spellCheck: "spellcheck",
  srcDoc: "srcdoc",
  srcLang: "srclang",
  srcSet: "srcset",
  useMap: "usemap",
  charSet: "charset",
  allowFullScreen: "allowfullscreen",
  acceptCharset: "accept-charset",
};

const SVG_HYPHEN_ATTR_ALIASES: Record<string, string> = {
  strokeWidth: "stroke-width",
  strokeLinecap: "stroke-linecap",
  strokeLinejoin: "stroke-linejoin",
  strokeDasharray: "stroke-dasharray",
  strokeDashoffset: "stroke-dashoffset",
  strokeOpacity: "stroke-opacity",
  strokeMiterlimit: "stroke-miterlimit",
  fillOpacity: "fill-opacity",
  fillRule: "fill-rule",
  clipPath: "clip-path",
  clipRule: "clip-rule",
  stopColor: "stop-color",
  stopOpacity: "stop-opacity",
  textAnchor: "text-anchor",
  dominantBaseline: "dominant-baseline",
  fontSize: "font-size",
  fontWeight: "font-weight",
  fontFamily: "font-family",
  letterSpacing: "letter-spacing",
  vectorEffect: "vector-effect",
  paintOrder: "paint-order",
  shapeRendering: "shape-rendering",
  xlinkHref: "xlink:href",
};

const SVG_CASE_SENSITIVE_ATTRS = new Set([
  "viewBox",
  "preserveAspectRatio",
  "gradientUnits",
  "gradientTransform",
  "patternUnits",
  "patternTransform",
  "patternContentUnits",
  "clipPathUnits",
  "filterUnits",
  "primitiveUnits",
  "maskUnits",
  "maskContentUnits",
  "markerUnits",
  "markerWidth",
  "markerHeight",
  "refX",
  "refY",
  "stdDeviation",
  "pathLength",
  "spreadMethod",
  "startOffset",
  "textLength",
  "lengthAdjust",
  "baseFrequency",
  "numOctaves",
  "stitchTiles",
  "surfaceScale",
  "specularConstant",
  "specularExponent",
  "diffuseConstant",
  "kernelMatrix",
  "kernelUnitLength",
  "targetX",
  "targetY",
  "edgeMode",
  "tableValues",
  "xChannelSelector",
  "yChannelSelector",
  "calcMode",
  "keyTimes",
  "keySplines",
  "repeatCount",
  "repeatDur",
  "attributeName",
  "attributeType",
  "zoomAndPan",
  "contentScriptType",
  "contentStyleType",
  "systemLanguage",
  "requiredExtensions",
  "requiredFeatures",
]);

const FORBIDDEN_PROPS = new Set([
  "innerHTML",
  "outerHTML",
  "dangerouslySetInnerHTML",
  "children",
]);

function flattenAttrs(attrs: AttrsInput | undefined, out: AttrDescriptor[]): void {
  if (attrs === null || attrs === undefined || attrs === false) return;
  if (Array.isArray(attrs)) {
    for (const item of attrs) flattenAttrs(item as AttrsInput, out);
    return;
  }
  if (isAttrDescriptor(attrs)) out.push(attrs);
}

const isPropsObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return false;
  if (isAttrDescriptor(value)) return false;
  if (isDomNode(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

function descriptorTier(d: AttrDescriptor): number {
  if (d.kind === "attr") {
    if (d.name === "type") return 0;
    if (d.name === "min" || d.name === "max" || d.name === "step") return 1;
    return 2;
  }
  if (d.kind === "class" || d.kind === "style" || d.kind === "key") return 2;
  if (d.kind === "prop") return 3;
  if (d.kind === "event") return 4;
  return 5; // ref
}

function orderDescriptors(descriptors: AttrDescriptor[]): AttrDescriptor[] {
  if (descriptors.length <= 1) return descriptors;
  const buckets: [
    AttrDescriptor[],
    AttrDescriptor[],
    AttrDescriptor[],
    AttrDescriptor[],
    AttrDescriptor[],
    AttrDescriptor[],
  ] = [[], [], [], [], [], []];
  for (const d of descriptors) {
    buckets[descriptorTier(d)]!.push(d);
  }
  const out: AttrDescriptor[] = [];
  for (const bucket of buckets) {
    for (const d of bucket) out.push(d);
  }
  return out;
}

/**
 * Normalizes either a descriptor `AttrsInput` or a typed plain props object into
 * an ordered list of `AttrDescriptor`s, enforcing single-owner conflict detection
 * across `attrs`, direct props, and `bind`, and ensuring construction-order
 * attributes (`type`, `min`/`max`/`step`) are applied before `value`/`checked`.
 */
export function normalizeAttrsInput(
  tag: string,
  input: TagAttrsInput<any> | Record<string, unknown> | undefined,
): AttrDescriptor[] {
  if (input === null || input === undefined || input === false) return [];

  // Existing descriptor / descriptor-array path: preserve descriptor-only semantics,
  // while still ensuring `type` precedes dependent properties like `value`/`checked`.
  if (!isPropsObject(input)) {
    const out: AttrDescriptor[] = [];
    flattenAttrs(input as AttrsInput, out);
    if (out.length <= 1) return out;
    const typeFirst: AttrDescriptor[] = [];
    const rest: AttrDescriptor[] = [];
    for (const d of out) {
      if (d.kind === "attr" && d.name === "type") typeFirst.push(d);
      else rest.push(d);
    }
    return typeFirst.length > 0 ? [...typeFirst, ...rest] : out;
  }

  const raw: AttrDescriptor[] = [];
  const owners = new Map<string, string>();
  const claim = (slot: string, displayKey: string, source: string): void => {
    const prev = owners.get(slot);
    if (prev !== undefined) {
      throw new Error(
        `Conflicting "${displayKey}" on <${tag}>: cannot be owned by both ${prev} and ${source}.`,
      );
    }
    owners.set(slot, source);
  };
  const registerDescriptor = (
    d: AttrDescriptor,
    source: string,
    displayKey?: string,
  ): void => {
    if (d.kind === "prop") {
      claim(`prop:${d.name}`, displayKey ?? d.name!, source);
    } else if (d.kind === "attr") {
      claim(`attr:${d.name}`, displayKey ?? d.name!, source);
    } else if (d.kind === "event") {
      claim(`event:${d.name}`, displayKey ?? d.name!, source);
    } else if (d.kind === "style") {
      claim("style", "style", source);
    }
    raw.push(d);
  };

  // 1. Descriptor bundle bridge (`attrs`) — flattened first, never emitted as an HTML attribute.
  let bundleTypeValue: unknown = undefined;
  const bundleInput = input.attrs;
  if (bundleInput !== null && bundleInput !== undefined && bundleInput !== false) {
    const bundleDescriptors: AttrDescriptor[] = [];
    flattenAttrs(bundleInput as AttrsInput, bundleDescriptors);
    for (const d of bundleDescriptors) {
      if (d.kind === "attr" && d.name === "type") bundleTypeValue = d.value;
      registerDescriptor(d, "attrs");
    }
  }

  // 2. Direct object props.
  for (const [key, value] of Object.entries(input)) {
    if (key === "attrs" || key === "bind") continue;
    if (FORBIDDEN_PROPS.has(key)) {
      if (key === "children") {
        throw new Error(
          `Invalid prop "children" on <${tag}>: pass children as arguments after the props object.`,
        );
      }
      throw new Error(
        `Forbidden prop "${key}" on <${tag}>: raw HTML props are not supported.`,
      );
    }
    if (value === undefined) continue;

    if (key === "class") {
      raw.push(descriptor("class", value));
      continue;
    }
    if (key === "style") {
      registerDescriptor(descriptor("style", value), 'prop "style"', "style");
      continue;
    }
    if (key === "ref") {
      if (typeof value !== "function") {
        throw new TypeError(`Invalid "ref" prop on <${tag}>: expected a function.`);
      }
      raw.push(descriptor("ref", value));
      continue;
    }
    if (key === "key") {
      raw.push(descriptor("key", value));
      continue;
    }
    if (
      key.length > 2 &&
      key.startsWith("on") &&
      key.charCodeAt(2) >= 65 &&
      key.charCodeAt(2) <= 90
    ) {
      if (typeof value !== "function") {
        throw new TypeError(
          `Invalid event handler "${key}" on <${tag}>: expected a function.`,
        );
      }
      const rest = key.slice(2);
      const eventName = EVENT_NAMES[rest] ?? rest.toLowerCase();
      registerDescriptor(
        descriptor("event", value, eventName),
        `prop "${key}"`,
        `${eventName} (${key})`,
      );
      continue;
    }
    if (key in PROP_PROP_NAMES) {
      const propName = PROP_PROP_NAMES[key]!;
      registerDescriptor(descriptor("prop", value, propName), `prop "${key}"`, propName);
      continue;
    }
    const attrName =
      key.startsWith("aria-") || key.startsWith("data-")
        ? key
        : SVG_CASE_SENSITIVE_ATTRS.has(key)
          ? key
          : key in HTML_PROP_ATTR_ALIASES
            ? HTML_PROP_ATTR_ALIASES[key]!
            : key in SVG_HYPHEN_ATTR_ALIASES
              ? SVG_HYPHEN_ATTR_ALIASES[key]!
              : key;
    registerDescriptor(descriptor("attr", value, attrName), `prop "${key}"`, attrName);
  }

  // 3. Optional writable lens binding (`bind`) — lowered to existing binders, never an HTML attribute.
  const bindVal = input.bind;
  if (bindVal !== undefined) {
    if (!isWritableField(bindVal)) {
      throw new TypeError(
        `Invalid "bind" prop on <${tag}>: expected a WritableField ({ get, set }).`,
      );
    }
    let bindDescriptors: readonly AttrDescriptor[];
    if (tag === "select") {
      bindDescriptors = bindSelect(bindVal as WritableField<string>);
    } else if (tag === "textarea") {
      bindDescriptors = bindInput(bindVal as WritableField<string>);
    } else if (tag === "input") {
      const rawType = input.type !== undefined ? input.type : bundleTypeValue;
      if (typeof rawType === "function") {
        throw new Error(
          'Cannot use "bind" on <input> with a dynamic "type"; pass an explicit binder via "attrs".',
        );
      }
      if (rawType === "checkbox") {
        const cbField = bindVal as WritableField<boolean>;
        // `type="checkbox"` is already declared on the element (via `type` prop or `attrs`).
        bindDescriptors = [
          descriptor("prop", () => cbField.get(), "checked"),
          descriptor("event", (v: unknown) => cbField.set(Boolean(v)), "change"),
        ];
      } else if (rawType === "radio") {
        throw new Error(
          'Cannot use "bind" on <input type="radio">; use "checked" and "onChange" instead.',
        );
      } else {
        bindDescriptors = bindInput(bindVal as WritableField<string>);
      }
    } else {
      throw new Error(
        `"bind" prop is only supported on <input>, <textarea>, and <select>, not <${tag}>.`,
      );
    }
    for (const d of bindDescriptors) {
      registerDescriptor(d, "bind");
    }
  }

  return orderDescriptors(raw);
}

// ---------------------------------------------------------------------------
// Reactive leaf binding helpers
// ---------------------------------------------------------------------------

const unownedDisposers = new WeakMap<Node, Array<() => void>>();

function registerUnownedDisposer(node: Node, dispose: () => void): void {
  const existing = unownedDisposers.get(node);
  if (existing) existing.push(dispose);
  else unownedDisposers.set(node, [dispose]);
}

const SSR_FLAG = Symbol.for("uivm.ssr.active");
const CAUGHT_ERROR_SENTINEL = Symbol("uivm.caughtError");
let activeErrorHandler: ((err: unknown) => void) | undefined;

function withErrorHandler<T>(handler: ((err: unknown) => void) | undefined, fn: () => T): T {
  const prev = activeErrorHandler;
  activeErrorHandler = handler;
  try {
    return fn();
  } finally {
    activeErrorHandler = prev;
  }
}

/** Internal helper: uses `createRenderEffect` during Node SSR (since Solid 2.0 server skips `createEffect` apply) and `createEffect` in the browser. */
export function runDomEffect<T>(
  compute: () => T,
  apply: (next: T) => void | (() => void),
): void {
  const handler = activeErrorHandler;
  const wrappedCompute = handler
    ? () => {
        try {
          return withErrorHandler(handler, compute);
        } catch (err) {
          handler(err);
          return CAUGHT_ERROR_SENTINEL as unknown as T;
        }
      }
    : compute;
  const wrappedApply = handler
    ? (next: T) => {
        if ((next as unknown) === CAUGHT_ERROR_SENTINEL) return;
        try {
          return withErrorHandler(handler, () => apply(next));
        } catch (err) {
          handler(err);
          return;
        }
      }
    : apply;
  if ((globalThis as Record<PropertyKey, unknown>)[SSR_FLAG]) {
    createRenderEffect(wrappedCompute as any, wrappedApply as any);
  } else {
    createEffect(wrappedCompute as any, wrappedApply as any);
  }
}

/**
 * Runs an auto-tracked reactive side effect over UIVM values (`SingletonHandle`,
 * `LiveValue`, `LiveStream`, `client.status`, `router.current`) and SolidJS 2.0
 * signals. Automatically re-runs when tracked dependencies change, runs any
 * returned cleanup before the next execution or on owner disposal, and skips
 * execution during Node SSR.
 */
export function effect(fn: () => void | (() => void)): () => void {
  if ((globalThis as Record<PropertyKey, unknown>)[SSR_FLAG]) return () => {};
  let userCleanup: (() => void) | undefined;
  let disposed = false;

  const runCleanup = () => {
    const c = userCleanup;
    userCleanup = undefined;
    if (typeof c === "function") {
      try {
        c();
      } catch {
        /* ignore */
      }
    }
  };

  const attach = () => {
    const handler = activeErrorHandler;
    solidOnCleanup(() => {
      disposed = true;
      runCleanup();
    });
    createEffect(
      () => {
        runCleanup();
        if (disposed) return undefined;
        if (!handler) return fn();
        try {
          return withErrorHandler(handler, fn);
        } catch (err) {
          handler(err);
          return undefined;
        }
      },
      (cleanup) => {
        if (disposed) {
          if (typeof cleanup === "function") {
            try {
              cleanup();
            } catch {
              /* ignore */
            }
          }
          return;
        }
        userCleanup = typeof cleanup === "function" ? cleanup : undefined;
      },
    );
  };

  if (getOwner()) {
    attach();
    return () => {
      disposed = true;
      runCleanup();
    };
  }

  const disposeRoot = createRoot((dispose) => {
    attach();
    return dispose;
  });
  flush();
  return () => {
    if (disposed) return;
    disposed = true;
    runCleanup();
    disposeRoot();
  };
}

function createManagedEffect(
  target: Node,
  compute: () => unknown,
  apply: (next: any) => void | (() => void),
): void {
  if (getOwner()) {
    runDomEffect(compute, apply);
    return;
  }
  const dispose = createRoot((disposeRoot) => {
    runDomEffect(compute, apply);
    return disposeRoot;
  });
  registerUnownedDisposer(target, dispose);
}

function bindReactive<T>(
  target: Node,
  compute: () => T,
  apply: (next: T) => void,
): void {
  createManagedEffect(target, compute, (next: unknown) => {
    apply(next as T);
  });
}

const isDomNode = (value: unknown): value is Node =>
  value !== null &&
  typeof value === "object" &&
  typeof (value as { nodeType?: unknown }).nodeType === "number";

const hasAccessor = (value: unknown): boolean => {
  if (typeof value === "function") return true;
  if (Array.isArray(value)) return value.some((item) => hasAccessor(item));
  if (value && typeof value === "object" && !isDomNode(value)) {
    // Object maps in ClassValue only contain boolean values; still be safe.
    return Object.values(value as Record<string, unknown>).some((v) => typeof v === "function");
  }
  return false;
};

// ---------------------------------------------------------------------------
// Attribute application
// ---------------------------------------------------------------------------

function classValueToString(value: unknown): string {
  const seen = new Set<string>();
  const out: string[] = [];
  const addTokenString = (str: string): void => {
    for (const token of str.split(/\s+/)) {
      if (token && !seen.has(token)) {
        seen.add(token);
        out.push(token);
      }
    }
  };
  const add = (v: unknown): void => {
    if (v === null || v === undefined || v === false) return;
    if (typeof v === "function") {
      add((v as () => unknown)());
      return;
    }
    if (typeof v === "string") {
      addTokenString(v);
      return;
    }
    if (Array.isArray(v)) {
      for (const item of v) add(item);
      return;
    }
    if (typeof v === "object") {
      for (const [key, on] of Object.entries(v as Record<string, unknown>)) {
        const enabled = typeof on === "function" ? (on as () => unknown)() : on;
        if (enabled) addTokenString(key);
      }
    }
  };
  add(value);
  return out.join(" ");
}

function applyClassString(el: Element, next: string): void {
  if (next) {
    if (el.getAttribute("class") !== next) el.setAttribute("class", next);
  } else if (el.hasAttribute("class")) {
    el.removeAttribute("class");
  }
}

function applyStyleObject(
  el: Element,
  previous: Set<string>,
  next: StyleObject | null | undefined,
): Set<string> {
  const style = (el as { style?: CSSStyleDeclaration }).style;
  const nextKeys = new Set<string>();
  if (!style) return nextKeys;
  if (next) {
    for (const [key, value] of Object.entries(next as Record<string, unknown>)) {
      if (value === null || value === undefined) continue;
      const cssKey = key.startsWith("--") ? key : camelToKebab(key);
      const stringValue = String(value);
      if (style.getPropertyValue(cssKey) !== stringValue) {
        style.setProperty(cssKey, stringValue);
      }
      nextKeys.add(cssKey);
    }
  }
  for (const key of previous) {
    if (!nextKeys.has(key)) style.removeProperty(key);
  }
  return nextKeys;
}

function desiredAttrValue(name: string, value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const ariaOrData = name.startsWith("aria-") || name.startsWith("data-");
  if (value === false) return ariaOrData ? "false" : null;
  if (value === true) {
    if (ariaOrData || name === "contenteditable") return "true";
    return "";
  }
  return String(value);
}

function applyAttrValue(el: Element, name: string, value: unknown): void {
  const desired = desiredAttrValue(name, value);
  if (desired === null) {
    if (el.hasAttribute(name)) el.removeAttribute(name);
    return;
  }
  if (el.getAttribute(name) !== desired) el.setAttribute(name, desired);
}

function applyPropValue(el: Element, name: string, value: unknown): void {
  const isBoolean =
    name === "checked" ||
    name === "selected" ||
    name === "indeterminate" ||
    name === "disabled" ||
    name === "readOnly";
  const isValue = name === "value";
  const next = isBoolean
    ? Boolean(value)
    : isValue
      ? value === null || value === undefined
        ? ""
        : String(value)
      : value;
  const target = el as unknown as Record<string, unknown>;
  if (name === "readOnly" && (globalThis as Record<PropertyKey, unknown>)[SSR_FLAG]) {
    applyAttrValue(el, "readonly", next);
    return;
  }
  try {
    if (target[name] !== next) target[name] = next;
  } catch {
    applyAttrValue(el, name, next);
  }
}

function applyEvent(el: Element, eventName: string, handler: unknown): void {
  if (typeof handler !== "function") return;
  const fn = handler as (...args: any[]) => void;
  const wrapped = (event: Event): void => {
    if (eventName === "input" || eventName === "change") {
      const target = (event.target ?? event.currentTarget) as any;
      const value =
        target && (target.type === "checkbox" || target.type === "radio")
          ? Boolean(target.checked)
          : target?.value;
      fn(value, event);
    } else {
      fn(event);
    }
  };
  el.addEventListener(eventName, wrapped);
  const remove = () => {
    try {
      el.removeEventListener(eventName, wrapped);
    } catch {
      /* ignore */
    }
  };
  if (getOwner()) {
    onCleanup(remove);
  } else {
    registerUnownedDisposer(el, remove);
  }
}

function applyAttrs(
  el: Element,
  attrs: TagAttrsInput<any> | Record<string, unknown> | undefined,
  tag?: string,
): void {
  const descriptors = normalizeAttrsInput(tag ?? el.localName ?? el.tagName.toLowerCase(), attrs);
  if (descriptors.length === 0) return;

  const classDescriptors: AttrDescriptor[] = [];
  for (const d of descriptors) {
    switch (d.kind) {
      case "class":
        classDescriptors.push(d);
        break;
      case "style": {
        const styleValue = d.value;
        if (typeof styleValue === "function") {
          let previous = new Set<string>();
          bindReactive(el, () => (styleValue as () => StyleObject | null | undefined)(), (next) => {
            previous = applyStyleObject(el, previous, next);
          });
        } else {
          applyStyleObject(el, new Set(), styleValue as StyleObject | null | undefined);
        }
        break;
      }
      case "key":
        // Keyed lists track identity by stream key; avoid polluting HTML with a non-standard `key` attribute.
        break;
      case "prop": {
        const name = d.name!;
        const propValue = d.value;
        if (typeof propValue === "function") {
          bindReactive(el, () => (propValue as () => unknown)(), (next) =>
            applyPropValue(el, name, next),
          );
        } else {
          applyPropValue(el, name, propValue);
        }
        break;
      }
      case "attr": {
        const name = d.name!;
        const attrValue = d.value;
        if (typeof attrValue === "function") {
          bindReactive(el, () => (attrValue as () => unknown)(), (next) =>
            applyAttrValue(el, name, next),
          );
        } else {
          applyAttrValue(el, name, attrValue);
        }
        break;
      }
      case "event":
        applyEvent(el, d.name!, d.value);
        break;
      case "ref": {
        if (typeof d.value === "function") {
          const cleanup = (d.value as (node: Element) => void | (() => void))(el);
          if (typeof cleanup === "function") {
            if (getOwner()) onCleanup(cleanup);
            else registerUnownedDisposer(el, cleanup);
          }
        }
        break;
      }
    }
  }

  if (classDescriptors.length > 0) {
    const values = classDescriptors.map((d) => d.value);
    const reactive = classDescriptors.some((d) => hasAccessor(d.value));
    if (reactive) {
      bindReactive(
        el,
        () => classValueToString(values),
        (next) => applyClassString(el, next),
      );
    } else {
      applyClassString(el, classValueToString(values));
    }
  }
}

// ---------------------------------------------------------------------------
// Reactive child branches
// ---------------------------------------------------------------------------

const anchorOwnedNodes = new WeakMap<Node, Node[]>();

function collectExpandedNodes(roots: readonly Node[], out: Node[] = []): Node[] {
  for (const node of roots) {
    out.push(node);
    const owned = anchorOwnedNodes.get(node);
    if (owned && owned.length > 0) {
      collectExpandedNodes(owned, out);
    }
  }
  return out;
}

const isDetachedNode = (node: Node): boolean =>
  !node.parentNode || node.parentNode.nodeType === 11;

function insertAfterAnchor(anchor: Node, nodes: ReadonlyArray<Node>): void {
  const parent = anchor.parentNode;
  if (!parent) return;
  const before = anchor.nextSibling;
  for (const node of collectExpandedNodes(nodes)) {
    if (isDetachedNode(node)) parent.insertBefore(node, before);
  }
}

function mountBranch(
  anchor: Node,
  owner: Owner | null,
  build: () => DomChild,
): () => void {
  let nodes: Node[] = [];
  const handler = activeErrorHandler;
  const disposeBranch = runWithOwner(owner, () =>
    createRoot((disposeRoot) => {
      nodes = materializeNodes(withErrorHandler(handler, build));
      return disposeRoot;
    }),
  );
  anchorOwnedNodes.set(anchor, nodes);
  insertAfterAnchor(anchor, nodes);
  return () => {
    if (anchorOwnedNodes.get(anchor) === nodes) {
      anchorOwnedNodes.delete(anchor);
    }
    try {
      disposeBranch();
    } catch {
      /* ignore */
    }
    for (const node of nodes) {
      try {
        node.parentNode?.removeChild(node);
      } catch {
        /* ignore */
      }
    }
    nodes = [];
  };
}

function appendDomChild(parent: Node, child: DomChild): void {
  if (child === null || child === undefined || typeof child === "boolean") return;
  if (typeof child === "string" || typeof child === "number" || typeof child === "bigint") {
    parent.appendChild(document.createTextNode(String(child)));
    return;
  }
  if (isDomNode(child)) {
    parent.appendChild(child);
    const owned = anchorOwnedNodes.get(child);
    if (owned && owned.length > 0) {
      for (const node of collectExpandedNodes(owned)) {
        if (isDetachedNode(node)) parent.appendChild(node);
      }
    }
    return;
  }
  if (Array.isArray(child)) {
    for (const item of child) appendDomChild(parent, item as DomChild);
    return;
  }
  if (typeof child === "function") {
    const fn = child as () => DomChild;
    const textNode = document.createTextNode("");
    parent.appendChild(textNode);
    const owner = getOwner();
    let mode: "text" | "branch" = "text";
    let anchor: Comment | undefined;
    let lastBranchCleanup: (() => void) | undefined;
    createManagedEffect(
      textNode,
      () => fn(),
      (next: DomChild) => {
        const primitive =
          next === null || next === undefined || typeof next === "boolean"
            ? ""
            : typeof next === "string" ||
                typeof next === "number" ||
                typeof next === "bigint"
              ? String(next)
              : undefined;
        if (primitive !== undefined && mode === "text") {
          if (textNode.data !== primitive) textNode.data = primitive;
          return;
        }
        if (mode === "text") {
          const comment = document.createComment("");
          const disps = unownedDisposers.get(textNode);
          if (disps) {
            unownedDisposers.delete(textNode);
            for (const d of disps) registerUnownedDisposer(comment, d);
          }
          const textParent = textNode.parentNode;
          if (textParent) {
            textParent.insertBefore(comment, textNode);
            textParent.removeChild(textNode);
          } else {
            parent.appendChild(comment);
          }
          anchor = comment;
          mode = "branch";
        }
        lastBranchCleanup?.();
        lastBranchCleanup = mountBranch(anchor!, owner, () => next);
        return () => {
          lastBranchCleanup?.();
          lastBranchCleanup = undefined;
        };
      },
    );
    return;
  }
}

function materializeNodes(child: DomChild): Node[] {
  const fragment = document.createDocumentFragment();
  appendDomChild(fragment, child);
  return Array.from(fragment.childNodes);
}

// ---------------------------------------------------------------------------
// Element builders
// ---------------------------------------------------------------------------

const SVG_TAGS = new Set([
  "svg",
  "g",
  "defs",
  "symbol",
  "use",
  "path",
  "circle",
  "ellipse",
  "line",
  "polygon",
  "polyline",
  "rect",
  "text",
  "tspan",
  "linearGradient",
  "radialGradient",
  "stop",
  "clipPath",
  "mask",
  "pattern",
  "filter",
  "feGaussianBlur",
  "marker",
  "foreignObject",
]);

function createElementForTag(tag: string): Element {
  if (SVG_TAGS.has(tag)) {
    return document.createElementNS("http://www.w3.org/2000/svg", tag);
  }
  return document.createElement(tag);
}

function buildElement(
  tag: string,
  attrs: TagAttrsInput<any> | Record<string, unknown> | undefined,
  children: DomChild,
): Element {
  const el = createElementForTag(tag);
  appendDomChild(el, children);
  applyAttrs(el, attrs, tag);
  return el;
}

const isAttrsArg = (value: unknown): boolean => {
  if (value === null || value === undefined || value === false) return true;
  if (isAttrDescriptor(value)) return true;
  if (Array.isArray(value)) {
    return value.every((item) => isAttrsArg(item));
  }
  return false;
};

const tagCache = new Map<string, TagBuilder<Element>>();

function makeTagBuilder(tag: string): TagBuilder<Element> {
  let builder = tagCache.get(tag);
  if (!builder) {
    builder = function (this: unknown, ...args: unknown[]): Element {
      const len = args.length;
      if (len === 0) return buildElement(tag, undefined, undefined);
      const first = args[0];
      // 1. Existing descriptor & descriptor-array paths FIRST (before props object check).
      // Passing `args.slice(1)` ensures leading `null` / `false` / `[]` never swallows later siblings.
      if (isAttrsArg(first)) {
        const children = len === 1 ? undefined : len === 2 ? args[1] : args.slice(1);
        return buildElement(tag, first as AttrsInput, children as DomChild);
      }
      // 2. Plain props object ONLY in first position.
      if (isPropsObject(first)) {
        const children = len === 1 ? undefined : len === 2 ? args[1] : args.slice(1);
        return buildElement(tag, first, children as DomChild);
      }
      // 3. Otherwise treat all arguments as children (single child, array child, or variadic siblings).
      const children = len === 1 ? first : args;
      return buildElement(tag, undefined, children as DomChild);
    } as TagBuilder<Element>;
    tagCache.set(tag, builder);
  }
  return builder;
}

// ---------------------------------------------------------------------------
// Keyed list
// ---------------------------------------------------------------------------

interface Slot<A, E> {
  readonly key: string;
  readonly setEntry: Setter<Entry<A, E>>;
  readonly dispose: () => void;
  readonly nodes: Node[];
}

const mountedLists = new WeakMap<Element, KeyedListMount<any, any>>();
const activeLists = new Set<KeyedListMount<any, any>>();

const sameKeyOrder = (a: readonly string[], b: readonly string[]): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
};

class KeyedListMount<A, E> {
  readonly el: HTMLElement;
  private readonly slots = new Map<string, Slot<A, E>>();
  private readonly stream: LiveStream<A, E>;
  private options: KeyedListOptions<A, E, any>;
  private readonly owner: Owner | null;
  private unsubscribe: (() => void) | undefined;
  private disposed = false;
  private owned = false;
  private lastOrder: string[] = [];
  private lastOrderVer: number | undefined;
  private emptyCleanup: (() => void) | undefined;
  private emptyMode: "none" | "loading" | "empty" = "none";
  private readonly loadingSource?: LiveValueLike<boolean>;
  private readonly errorHandler: ((err: unknown) => void) | undefined;
  private unsubLoading: (() => void) | undefined;

  constructor(
    el: HTMLElement,
    stream: LiveStream<A, E>,
    options: KeyedListOptions<A, E, any>,
    loadingSource?: LiveValueLike<boolean>,
  ) {
    this.el = el;
    this.stream = stream;
    this.options = options;
    this.loadingSource = loadingSource;
    this.errorHandler = activeErrorHandler;
    this.owner = getOwner();
    mountedLists.set(el, this);
    activeLists.add(this);
    if (this.owner) {
      this.owned = true;
      onCleanup(() => this.dispose());
    }
    try {
      this.unsubscribe = stream.subscribe((deltas) => this.onDeltas(deltas));
      if (this.loadingSource && this.options.loading) {
        this.unsubLoading = this.loadingSource.subscribe(() => {
          if (this.disposed) return;
          this.syncEmpty();
          if (unmountDepth === 0 && getOwner() === null) flush();
        });
      }
      untrack(() => {
        for (const key of stream.keys()) {
          const entry = stream.get(key);
          if (entry !== undefined) this.createSlot(key, entry);
        }
        this.lastOrderVer = (stream as { orderVersion?: () => number }).orderVersion?.();
        this.syncOrder(this.desiredKeys());
        this.syncEmpty();
      });
    } catch (err) {
      this.dispose();
      throw err;
    }
  }

  attachOwner(): void {
    if (this.owned) return;
    const owner = getOwner();
    if (!owner) return;
    this.owned = true;
    onCleanup(() => this.dispose());
  }

  get slotCount(): number {
    return this.slots.size;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  private createSlot(key: string, initialEntry: Entry<A, E>): void {
    let setEntry!: Setter<Entry<A, E>>;
    let nodes: Node[] = [];
    const dispose = runWithOwner(this.owner, () =>
      createRoot((disposeRoot) => {
        const [entry, setter] = createSignal<Entry<A, E>>(initialEntry, { equals: false });
        setEntry = setter;
        nodes = materializeNodes(
          withErrorHandler(this.errorHandler, () => this.options.render(entry, key)),
        );
        return disposeRoot;
      }),
    );
    this.slots.set(key, { key, setEntry, dispose, nodes });
  }

  private removeSlot(key: string): void {
    const slot = this.slots.get(key);
    if (!slot) return;
    this.slots.delete(key);
    const expanded = collectExpandedNodes(slot.nodes);
    try {
      slot.dispose();
    } catch {
      /* ignore */
    }
    for (const node of expanded) {
      try {
        node.parentNode?.removeChild(node);
      } catch {
        /* ignore */
      }
    }
  }

  private onDeltas(deltas: readonly Delta<A, E>[]): void {
    if (this.disposed) return;
    // Accumulate Z-set multiset weights so `[+1, -1]` and `[-1, +1]` in the same
    // batch behave identically and commutatively.
    const ops = new Map<string, { weight: number; entry?: Entry<A, E> }>();
    for (const delta of deltas) {
      const path = delta.path;
      const key = String(path[path.length - 1]);
      let op = ops.get(key);
      if (!op) ops.set(key, (op = { weight: 0 }));
      op.weight += delta.weight;
      if (delta.weight === 1) {
        op.entry = delta.value as Entry<A, E>;
      }
    }

    let structureChanged = false;
    for (const [key, op] of ops) {
      const existing = this.slots.get(key);
      if (op.weight >= 0 && op.entry !== undefined) {
        if (existing) {
          const nextEntry = op.entry;
          runWithOwner(null, () => {
            existing.setEntry(() => nextEntry);
          });
        } else {
          structureChanged = true;
          this.createSlot(key, op.entry);
        }
      } else if (op.weight < 0 && existing) {
        structureChanged = true;
        this.removeSlot(key);
      }
    }

    // Clear empty fallback BEFORE syncing slot DOM order so empty nodes never interleave
    this.syncEmpty();
    const orderVersionFn = (this.stream as { orderVersion?: () => number }).orderVersion;
    const nextVer = orderVersionFn?.();
    if (
      !structureChanged &&
      nextVer !== undefined &&
      nextVer === this.lastOrderVer
    ) {
      // O(1) fast path: in-place update with unchanged sort order skips stream.keys() completely!
      flush();
      return;
    }
    this.lastOrderVer = nextVer;
    const nextKeys = this.desiredKeys();
    if (structureChanged || !sameKeyOrder(this.lastOrder, nextKeys)) {
      this.syncOrder(nextKeys);
    } else {
      this.lastOrder = nextKeys;
    }
    flush();
  }

  private syncEmpty(): void {
    if (this.disposed || (!this.options.empty && !this.options.loading)) return;
    const isLoading = Boolean(
      this.options.loading && this.loadingSource && untrack(() => this.loadingSource!.get()),
    );
    const desiredMode: "none" | "loading" | "empty" =
      this.slots.size > 0
        ? "none"
        : isLoading
          ? "loading"
          : this.options.empty
            ? "empty"
            : "none";
    if (desiredMode === this.emptyMode) return;
    if (this.emptyCleanup) {
      const cleanup = this.emptyCleanup;
      this.emptyCleanup = undefined;
      cleanup();
    }
    this.emptyMode = desiredMode;
    if (desiredMode === "none") return;
    const renderFallback = desiredMode === "loading" ? this.options.loading! : this.options.empty!;
    let nodes: Node[] = [];
    const disposeFallback = runWithOwner(this.owner, () =>
      createRoot((disposeRoot) => {
        nodes = materializeNodes(renderFallback());
        return disposeRoot;
      }),
    );
    for (const node of nodes) this.el.appendChild(node);
    this.emptyCleanup = () => {
      try {
        disposeFallback();
      } catch {
        /* ignore */
      }
      for (const node of collectExpandedNodes(nodes)) {
        try {
          node.parentNode?.removeChild(node);
        } catch {
          /* ignore */
        }
      }
      nodes = [];
    };
  }

  private desiredKeys(): string[] {
    const keys = [...this.stream.keys()];
    const seen = new Set(keys);
    for (const key of this.slots.keys()) {
      if (!seen.has(key)) {
        seen.add(key);
        keys.push(key);
      }
    }
    return keys;
  }

  private syncOrder(keys: string[]): void {
    if (this.disposed) return;
    this.lastOrder = keys;
    let cursor: Node | null = this.el.firstChild;
    for (const key of keys) {
      const slot = this.slots.get(key);
      if (!slot) continue;
      for (const node of collectExpandedNodes(slot.nodes)) {
        if (node === cursor) {
          cursor = cursor.nextSibling;
        } else {
          this.el.insertBefore(node, cursor);
        }
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    mountedLists.delete(this.el);
    activeLists.delete(this);
    try {
      this.unsubscribe?.();
    } catch {
      /* ignore */
    }
    this.unsubscribe = undefined;
    try {
      this.unsubLoading?.();
    } catch {
      /* ignore */
    }
    this.unsubLoading = undefined;
    this.emptyMode = "none";
    if (this.emptyCleanup) {
      const cleanup = this.emptyCleanup;
      this.emptyCleanup = undefined;
      cleanup();
    }
    const slots = [...this.slots.values()];
    this.slots.clear();
    for (const slot of slots) {
      const expanded = collectExpandedNodes(slot.nodes);
      try {
        slot.dispose();
      } catch {
        /* ignore */
      }
      for (const node of expanded) {
        try {
          node.parentNode?.removeChild(node);
        } catch {
          /* ignore */
        }
      }
    }
    if (this.options.disposeStream !== false) {
      try {
        this.stream.dispose?.();
      } catch {
        /* ignore */
      }
    }
  }
}

// Direct TanStack DB Collection read adapter (zero @tanstack/db runtime dep)
const COLL_OPTS_BRAND = Symbol.for("@tanstack/db.collectionOptions");
const encKey = (k: string | number): string =>
  typeof k === "number" ? `\x00n:${k}` : k.startsWith("\x00") ? `\x00s:${k}` : k;
const decKey = (k: string): string | number =>
  k.startsWith("\x00n:") ? Number(k.slice(3)) : k.startsWith("\x00s:") ? k.slice(3) : k;
const cleanCollRow = <T>(r: T): T => {
  if (!r || typeof r !== "object" || Array.isArray(r)) return r;
  const o: Record<string, unknown> = {};
  for (const k of Object.keys(r as Record<string, unknown>)) {
    if (k[0] !== "$" && k !== "__proto__" && k !== "constructor" && k !== "prototype") o[k] = (r as any)[k];
  }
  return o as T;
};
const isCollOpts = (v: unknown): boolean => v !== null && typeof v === "object" && COLL_OPTS_BRAND in (v as object);
const isCollLike = (v: unknown): v is CollectionLike<any, any> =>
  v !== null &&
  typeof v === "object" &&
  typeof (v as any).subscribeChanges === "function" &&
  typeof (v as any).entries === "function" &&
  typeof (v as any).keys === "function" &&
  typeof (v as any).get === "function";
const unsubSub = (s: unknown) => {
  try {
    if (typeof s === "function") (s as () => void)();
    else (s as { unsubscribe?: () => void } | undefined)?.unsubscribe?.();
  } catch { /* ignore */ }
};
const collLoading = (c: CollectionLike<any, any>): boolean =>
  c.status === "loading" || c.status === "initialCommit"
    ? true
    : c.status === "ready" || c.status === "error" || c.status === "cleaned-up"
      ? false
      : typeof c.isReady === "function"
        ? !c.isReady()
        : false;

interface CollAdapter<A = unknown> {
  readonly sL: Set<(d: readonly Delta<A, unknown>[]) => void>;
  readonly lL: Set<(v: boolean) => void>;
  readonly rL: Map<string, Set<() => void>>;
  ver: number;
  loading: boolean;
  subC: unknown;
  subS: unknown;
  on(): void;
  off(): void;
}
const collAdapters = new WeakMap<object, CollAdapter<any>>();
const ZERO_CLK = { serverLsn: 0n, clientSeq: 0 } as const;

function getCollAdapter<A>(c: CollectionLike<A, any>): CollAdapter<A> {
  let a = collAdapters.get(c as object) as CollAdapter<A> | undefined;
  if (a) return a;
  const ordered = typeof (c as any).compare === "function" || typeof c.config?.compare === "function";
  const fireLoading = () => {
    const next = collLoading(c);
    if (next === a!.loading) return;
    a!.loading = next;
    for (const l of [...a!.lL]) l(next);
    for (const ls of a!.rL.values()) for (const l of [...ls]) l();
  };
  a = {
    sL: new Set(),
    lL: new Set(),
    rL: new Map(),
    ver: 0,
    loading: collLoading(c),
    subC: undefined,
    subS: undefined,
    on() {
      if (this.subC) return;
      if (c.status === "idle") c.startSyncImmediate?.();
      this.loading = collLoading(c);
      this.subC = c.subscribeChanges(
        (changes) => {
          fireLoading();
          if (!changes.length) return;
          const deltas: Delta<A, unknown>[] = [];
          const keys = new Set<string>();
          for (const ch of changes) {
            const k = encKey(ch.key as string | number);
            keys.add(k);
            if (ch.type === "delete") {
              this.ver++;
              deltas.push({ path: [k], value: AsyncResult.initial(false) as Entry<A, unknown>, weight: -1, clock: ZERO_CLK });
            } else {
              if (ch.type === "insert" || ordered) this.ver++;
              const raw = ch.value !== undefined ? ch.value : c.get(ch.key);
              if (raw !== undefined) {
                deltas.push({
                  path: [k],
                  value: AsyncResult.success(cleanCollRow(raw), { waiting: false }) as Entry<A, unknown>,
                  weight: 1,
                  clock: ZERO_CLK,
                });
              }
            }
          }
          if (deltas.length && this.sL.size) for (const l of [...this.sL]) l(deltas);
          if (this.rL.size) {
            for (const k of keys) {
              const ls = this.rL.get(k);
              if (ls) for (const l of [...ls]) l();
            }
          }
        },
        { includeInitialState: false },
      );
      if (typeof c.on === "function") this.subS = c.on("status:change", fireLoading);
    },
    off() {
      if (!this.sL.size && !this.lL.size && !this.rL.size) {
        unsubSub(this.subC);
        unsubSub(this.subS);
        this.subC = this.subS = undefined;
      }
    },
  };
  collAdapters.set(c as object, a);
  return a;
}

function adaptCollStream<A>(c: CollectionLike<A, any>): LiveStream<A, unknown> {
  const a = getCollAdapter(c);
  const toEntry = (raw: A) => AsyncResult.success(cleanCollRow(raw), { waiting: false }) as Entry<A, unknown>;
  return {
    keys: () => [...c.keys()].map((k) => encKey(k as string | number)),
    get(k) {
      const r = c.get(decKey(k));
      return r === undefined ? undefined : toEntry(r);
    },
    entries() {
      const m = new Map<string, Entry<A, unknown>>();
      for (const [k, r] of c.entries()) m.set(encKey(k as string | number), toEntry(r));
      return m;
    },
    subscribe(l) {
      a.sL.add(l);
      a.on();
      return () => {
        a.sL.delete(l);
        a.off();
      };
    },
    orderVersion: () => a.ver,
    dispose() {},
  } as LiveStream<A, unknown>;
}

function resolveStream<A, E>(source: StreamOrView<A, E>): LiveStream<A, E> {
  const u = typeof source === "function" ? untrack(source) : source;
  if (isCollOpts(u)) throw new Error("Pass a resolved Collection, not a CollectionOptions descriptor.");
  if ("rows" in u && u.rows && typeof u.rows.subscribe === "function") return u.rows;
  if ("stream" in u && u.stream && typeof u.stream.subscribe === "function") return u.stream;
  if (isCollLike(u)) return adaptCollStream(u) as LiveStream<A, E>;
  return u as LiveStream<A, E>;
}

function resolveLoadingSource<A, E>(source: StreamOrView<A, E>): LiveValueLike<boolean> | undefined {
  const u = typeof source === "function" ? untrack(source) : source;
  const c = (u as { loading?: unknown } | undefined)?.loading;
  if (c && (typeof c === "object" || typeof c === "function") && typeof (c as any).get === "function" && typeof (c as any).subscribe === "function") {
    return c as LiveValueLike<boolean>;
  }
  if (isCollLike(u)) {
    const a = getCollAdapter(u);
    return {
      get: () => collLoading(u),
      subscribe(l) {
        a.lL.add(l);
        a.on();
        return () => {
          a.lL.delete(l);
          a.off();
        };
      },
    };
  }
  return undefined;
}

/**
 * Reactive single-row lens over any resolved TanStack DB `Collection`,
 * `MountedView`, or `LiveStream`. Accepts a static key or reactive key accessor.
 * Preserves numeric key `0`, detaches the old key's listener on key change or
 * `undefined`, and cleans up automatically inside a Solid owner.
 */
export function row<A, TKey extends string | number = string | number>(
  collection: CollectionLike<A, TKey>,
  keyOrAccessor: TKey | undefined | Accessor<TKey | undefined>,
): RowLens<A, unknown>;
export function row<A, E = unknown>(
  source: StreamOrView<A, E>,
  keyOrAccessor: string | undefined | Accessor<string | undefined>,
): RowLens<A, E>;
export function row<A, TKey extends string | number = string | number>(
  source: CollectionLike<A, TKey> | StreamOrView<A, any>,
  keyOrAccessor: TKey | undefined | Accessor<TKey | undefined>,
): RowLens<A, any> {
  if (isCollOpts(source)) throw new Error("row(): pass a resolved Collection, not a CollectionOptions descriptor.");
  const readKey: Accessor<TKey | undefined> =
    typeof keyOrAccessor === "function" ? (keyOrAccessor as Accessor<TKey | undefined>) : () => keyOrAccessor;
  const [rev, setRev] = createSignal(0);
  let disposed = false;

  const bump = () => {
    if (disposed) return;
    if (unmountDepth > 0) scheduleBridgeWrite(() => !disposed && setRev((n) => n + 1));
    else {
      runWithOwner(null, () => setRev((n) => n + 1));
      flush();
    }
  };

  // Branch A: Native TanStack DB Collection (shared per-key listener map!)
  if (isCollLike(source)) {
    const a = getCollAdapter(source);
    let activeKey: string | undefined;
    const detach = () => {
      if (activeKey === undefined) return;
      const ls = a.rL.get(activeKey);
      if (ls) {
        ls.delete(bump);
        if (!ls.size) a.rL.delete(activeKey);
      }
      activeKey = undefined;
      a.off();
    };
    const attach = (k: TKey | undefined) => {
      const enc = k === undefined || k === null ? undefined : encKey(k);
      if (enc === activeKey) return;
      detach();
      if (enc === undefined || disposed) return;
      activeKey = enc;
      let ls = a.rL.get(enc);
      if (!ls) a.rL.set(enc, (ls = new Set()));
      ls.add(bump);
      a.on();
    };
    let effDispose: (() => void) | undefined;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      detach();
      effDispose?.();
      effDispose = undefined;
    };
    if (!(globalThis as Record<PropertyKey, unknown>)[SSR_FLAG]) {
      if (typeof keyOrAccessor === "function") {
        attach(untrack(readKey));
        if (getOwner()) {
          runDomEffect(readKey, attach);
          solidOnCleanup(dispose);
        } else {
          effDispose = createRoot((d) => {
            runDomEffect(readKey, attach);
            return d;
          });
        }
      } else {
        attach(keyOrAccessor);
        if (getOwner()) solidOnCleanup(dispose);
      }
    }
    const readVal = (): A | undefined => {
      rev();
      const k = readKey();
      if (k === undefined || k === null) return undefined;
      const r = source.get(k);
      return r === undefined ? undefined : cleanCollRow(r);
    };
    return Object.assign(readVal, {
      value: readVal,
      entry: (): Entry<A, unknown> | undefined => {
        rev();
        const k = readKey();
        if (k === undefined || k === null) return undefined;
        const r = source.get(k);
        if (r !== undefined) return AsyncResult.success(cleanCollRow(r), { waiting: false }) as Entry<A, unknown>;
        return collLoading(source) ? (AsyncResult.initial(true) as Entry<A, unknown>) : undefined;
      },
      exists: () => readVal() !== undefined,
      loading: () => {
        rev();
        return collLoading(source);
      },
      dispose,
    }) as RowLens<A, unknown>;
  }

  // Branch B: UIVM MountedView / LiveStream
  const stream = resolveStream(source as StreamOrView<A, any>);
  const loadingSource = resolveLoadingSource(source as StreamOrView<A, any>);
  let activeKey: string | undefined;
  let unsubStream: (() => void) | undefined;
  let unsubLoad: (() => void) | undefined;

  const detach = () => {
    unsubStream?.();
    unsubLoad?.();
    unsubStream = unsubLoad = undefined;
    activeKey = undefined;
  };
  const attach = (k: TKey | undefined) => {
    const strKey = k === undefined || k === null ? undefined : String(k);
    if (strKey === activeKey) return;
    detach();
    if (strKey === undefined || disposed) return;
    activeKey = strKey;
    unsubStream = stream.subscribe((deltas) => {
      for (const d of deltas) {
        if (d.path[d.path.length - 1] === activeKey) {
          bump();
          return;
        }
      }
    });
    if (loadingSource) unsubLoad = loadingSource.subscribe(bump);
  };

  let effDispose: (() => void) | undefined;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    detach();
    effDispose?.();
    effDispose = undefined;
  };
  if (!(globalThis as Record<PropertyKey, unknown>)[SSR_FLAG]) {
    if (typeof keyOrAccessor === "function") {
      attach(untrack(readKey));
      if (getOwner()) {
        runDomEffect(readKey, attach);
        solidOnCleanup(dispose);
      } else {
        effDispose = createRoot((d) => {
          runDomEffect(readKey, attach);
          return d;
        });
      }
    } else {
      attach(keyOrAccessor);
      if (getOwner()) solidOnCleanup(dispose);
    }
  }

  const readEntry = (): Entry<A, any> | undefined => {
    rev();
    const k = readKey();
    if (k === undefined || k === null) return undefined;
    const found = stream.get(String(k));
    if (found !== undefined) return found;
    if (loadingSource?.get()) return AsyncResult.initial(true) as Entry<A, any>;
    return undefined;
  };
  const readVal = (): A | undefined => {
    const e = readEntry();
    return e && AsyncResult.isSuccess(e) ? e.value : undefined;
  };
  return Object.assign(readVal, {
    value: readVal,
    entry: readEntry,
    exists: () => readVal() !== undefined,
    loading: () => {
      rev();
      return Boolean(loadingSource?.get());
    },
    dispose,
  }) as RowLens<A, any>;
}

function createKeyedList<A, E, TTag extends keyof HTMLElementTagNameMap = "div">(
  stream: StreamOrView<A, E>,
  options: KeyedListOptions<A, E, TTag>,
): HTMLElementTagNameMap[TTag] {
  const tag = (options.tag ?? "div") as string;
  const el = document.createElement(tag) as HTMLElementTagNameMap[TTag] & HTMLElement;
  applyAttrs(el, options.attrs, tag);
  new KeyedListMount(
    el,
    resolveStream(stream),
    options as KeyedListOptions<A, E, any>,
    resolveLoadingSource(stream),
  );
  return el;
}

function createList<A, E, TTag extends keyof HTMLElementTagNameMap = "div">(
  source: StreamOrView<A, E>,
  options: KeyedListOptions<A, E, TTag>,
): HTMLElementTagNameMap[TTag] {
  return createKeyedList(source, options);
}

// ---------------------------------------------------------------------------
// matchEntry / when / text
// ---------------------------------------------------------------------------

function createBranchEffect(
  anchor: Comment,
  compute: () => unknown,
  apply: (next: any) => DomChild | undefined,
): void {
  const owner = getOwner();
  createManagedEffect(
    anchor,
    compute,
    (next: unknown) => {
      const cleanup = mountBranch(anchor, owner, () => apply(next));
      return cleanup;
    },
  );
}

const isLiveStreamLike = (v: unknown): boolean =>
  v !== null &&
  typeof v === "object" &&
  typeof (v as { subscribe?: unknown }).subscribe === "function" &&
  typeof (v as { keys?: unknown }).keys === "function";

const isPlainRecord = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== "object") return false;
  const proto = Object.getPrototypeOf(v);
  return (proto === Object.prototype || proto === null) && !isLiveStreamLike(v);
};

function sanitizeRowField(v: unknown): unknown {
  if (isLiveStreamLike(v) && Object.isExtensible(v)) {
    return markRaw(v as object);
  }
  return v;
}

function shallowSeedRecord(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = sanitizeRowField(v);
  }
  return out;
}

function matchEntry<A, E>(entry: Accessor<Entry<A, E>>, options: MatchEntryOptions<A, E>): Node {
  const anchor = document.createComment("");
  const tag = createMemo(() => entry()?._tag);
  createBranchEffect(
    anchor,
    () => tag(),
    (nextTag) => {
      if (!nextTag) return undefined;
      if (nextTag === "Success") {
        const initial = untrack(() => (entry() as { value: A }).value);
        if (isPlainRecord(initial)) {
          // Column-granular Solid 2.0 projection store: updating one field (e.g. `done`)
          // only re-runs reactive bindings that read that field, leaving unrelated
          // columns (`title`, `assignee`, etc.) at 0 compute executions.
          const rowStore = createProjection<Record<string, unknown>>(
            (draft) => {
              const current = entry();
              if (current._tag !== "Success") return;
              const next = (current as { value: unknown }).value;
              if (!isPlainRecord(next)) return;
              for (const k of Object.keys(draft)) {
                if (!(k in next)) delete draft[k];
              }
              for (const [k, v] of Object.entries(next)) {
                const sanitized = sanitizeRowField(v);
                if (!Object.is(draft[k], sanitized)) {
                  draft[k] = sanitized;
                }
              }
            },
            shallowSeedRecord(initial),
          );
          const value: Accessor<A> = () => rowStore as unknown as A;
          return options.onSuccess(value, entry);
        }
        const memoValue = createMemo<A>((prev) => {
          const current = entry();
          return current._tag === "Success" ? (current as { value: A }).value : (prev as A);
        });
        return options.onSuccess(memoValue, entry);
      }
      if (nextTag === "Initial") {
        return options.onInitial ? options.onInitial(entry) : undefined;
      }
      const cause: Accessor<any> = () => (entry() as { cause: unknown }).cause;
      return options.onFailure ? options.onFailure(cause, entry) : undefined;
    },
  );
  return anchor;
}

function when<T>(
  condition: Accessor<T | false | null | undefined>,
  render: (value: Accessor<T>) => DomChild,
  fallback?: () => DomChild,
): Node {
  const anchor = document.createComment("");
  const truthy = createMemo(() => Boolean(condition()));
  createBranchEffect(
    anchor,
    () => truthy(),
    (isTruthy: boolean) => {
      if (isTruthy) {
        const value = () => condition() as T;
        return render(value);
      }
      return fallback ? fallback() : undefined;
    },
  );
  return anchor;
}

const isShowTruthy = <T>(v: T | null | undefined | false | ""): v is NonNullable<T> =>
  v !== null && v !== undefined && v !== false && v !== "";

function show<T>(
  conditionOrOpts:
    | Accessor<T | null | undefined | false | "">
    | ShowKeyedOptions<T>
    | ShowRetainedOptions<T>,
  maybeRender?: (value: Accessor<NonNullable<T>>) => DomChild,
  maybeFallback?: () => DomChild,
): Comment {
  const isObj = typeof conditionOrOpts === "object" && conditionOrOpts !== null && "when" in conditionOrOpts;
  const condition = isObj ? conditionOrOpts.when : (conditionOrOpts as Accessor<T | null | undefined | false | "">);
  const keyed = isObj && conditionOrOpts.keyed === true;
  const render = (isObj ? conditionOrOpts.render : maybeRender!) as (v: any) => DomChild;
  const fallback = isObj ? conditionOrOpts.fallback : maybeFallback;

  const anchor = document.createComment("");
  if ((globalThis as Record<PropertyKey, unknown>)[SSR_FLAG]) {
    const initial = untrack(() => condition());
    const owner = getOwner();
    if (isShowTruthy(initial)) {
      const arg = keyed ? initial : (() => initial);
      const cleanup = mountBranch(anchor, owner, () => render(arg));
      if (owner) onCleanup(cleanup);
      else registerUnownedDisposer(anchor, cleanup);
    } else if (fallback) {
      const cleanup = mountBranch(anchor, owner, () => fallback());
      if (owner) onCleanup(cleanup);
      else registerUnownedDisposer(anchor, cleanup);
    }
    return anchor;
  }

  const attach = () => {
    const owner = getOwner();
    const initial = untrack(() => condition());
    const [current, setCurrent] = createSignal<NonNullable<T>>(
      (isShowTruthy(initial) ? initial : undefined) as Exclude<NonNullable<T>, Function>,
      { equals: Object.is, ownedWrite: true } as any,
    );

    let mode: "none" | "truthy" | "fallback" = "none";
    let lastKeyedVal: unknown = undefined;
    let branchCleanup: (() => void) | undefined;
    let disposed = false;

    const disposeBranch = () => {
      const c = branchCleanup;
      branchCleanup = undefined;
      if (c) c();
    };

    solidOnCleanup(() => {
      disposed = true;
      disposeBranch();
    });

    const writeCurrent = (next: NonNullable<T>) => {
      if (unmountDepth > 0) {
        scheduleBridgeWrite(() => {
          if (!disposed) setCurrent((() => next) as any);
        });
      } else {
        runWithOwner(null, () => {
          if (!disposed) setCurrent((() => next) as any);
        });
      }
    };

    runDomEffect(
      () => condition(),
      (next) => {
        if (disposed) return;
        if (isShowTruthy(next)) {
          if (keyed) {
            if (mode === "truthy" && Object.is(lastKeyedVal, next)) return;
            lastKeyedVal = next;
            disposeBranch();
            mode = "truthy";
            branchCleanup = mountBranch(anchor, owner, () => render(next));
            return;
          }
          if (mode === "truthy") {
            writeCurrent(next);
            return;
          }
          writeCurrent(next);
          disposeBranch();
          mode = "truthy";
          branchCleanup = mountBranch(anchor, owner, () => render(current));
          return;
        }
        if (mode === "fallback") return;
        lastKeyedVal = undefined;
        disposeBranch();
        mode = "fallback";
        if (fallback) {
          branchCleanup = mountBranch(anchor, owner, () => fallback());
        }
      },
    );
  };

  if (getOwner()) {
    attach();
  } else {
    const dispose = createRoot((d) => {
      attach();
      return d;
    });
    registerUnownedDisposer(anchor, dispose);
  }
  return anchor;
}

// ---------------------------------------------------------------------------
// Solid 2.0 Control Flow: h.for, h.repeat, h.switch, h.match, h.matchTag
// ---------------------------------------------------------------------------

interface RangeSlot {
  readonly key: unknown;
  nodes: Node[];
  dispose: () => void;
  setItem?: Setter<any>;
  setIndex?: Setter<number>;
}

function disposeRangeSlot(slot: RangeSlot): void {
  const expanded = collectExpandedNodes(slot.nodes);
  try {
    slot.dispose();
  } catch { /* ignore */ }
  for (const n of expanded) {
    try {
      n.parentNode?.removeChild(n);
    } catch { /* ignore */ }
  }
}

function attachOwned(anchor: Comment, fn: () => void): void {
  if (getOwner()) fn();
  else registerUnownedDisposer(anchor, createRoot((d) => { fn(); return d; }));
}

function syncRangeOrder(anchor: Comment, slots: readonly RangeSlot[]): void {
  const flat: Node[] = [];
  for (const s of slots) flat.push(...collectExpandedNodes(s.nodes));
  anchorOwnedNodes.set(anchor, flat);
  const parent = anchor.parentNode;
  if (!parent) return;
  const focused = typeof document !== "undefined" ? document.activeElement : null;
  let prev: Node = anchor;
  for (const node of flat) {
    if (prev.nextSibling !== node) {
      parent.insertBefore(node, prev.nextSibling);
    }
    prev = node;
  }
  if (
    focused &&
    typeof (focused as HTMLElement).focus === "function" &&
    focused !== document.activeElement &&
    parent.contains(focused)
  ) {
    try {
      (focused as HTMLElement).focus();
    } catch { /* ignore */ }
  }
}

function isLiveSourceFor(source: unknown): boolean {
  if (!source || typeof source !== "object") return false;
  if (Array.isArray(source)) return false;
  return (
    isCollOpts(source) ||
    isCollLike(source) ||
    isLiveStreamLike(source) ||
    ("rows" in source && isLiveStreamLike((source as any).rows)) ||
    ("stream" in source && isLiveStreamLike((source as any).stream))
  );
}

function createFor(source: any, second: any): any {
  // Live UIVM view / LiveStream / native TanStack DB Collection -> lower to keyedList + matchEntry!
  if (isLiveSourceFor(source) || (typeof source === "function" && typeof second === "object" && second && ("itemTag" in second || "itemAttrs" in second || "onFailure" in second || "onInitial" in second || "empty" in second || "loading" in second))) {
    const opts = second as ForLiveOptions<any, any, any, any, any>;
    const itemTag = (opts.itemTag ?? "div") as string;
    const isNative = isCollLike(typeof source === "function" ? untrack(source) : source);
    return createKeyedList(source, {
      tag: opts.tag ?? "div",
      attrs: opts.attrs,
      loading: opts.loading,
      empty: opts.empty,
      disposeStream: opts.disposeStream,
      render: (entry, encodedKey) => {
        const publicKey = isNative ? decKey(encodedKey) : encodedKey;
        const itemEl = document.createElement(itemTag);
        const child = matchEntry(entry, {
          onInitial: opts.onInitial,
          onFailure: opts.onFailure,
          onSuccess: (val, res) => opts.render(val, publicKey, res),
        });
        appendDomChild(itemEl, child);
        if (opts.itemAttrs) applyAttrs(itemEl, opts.itemAttrs(publicKey), itemTag);
        return itemEl;
      },
    });
  }

  // Array iteration: value-keyed (default), custom-keyed (keyed: fn), or positional (keyed: false)
  const readItems: Accessor<readonly any[]> =
    typeof source === "function"
      ? () => {
          const v = source();
          return Array.isArray(v) ? v : [];
        }
      : () => (Array.isArray(source) ? source : []);

  const isFn = typeof second === "function";
  const mode: "value" | "custom" | "index" = isFn
    ? "value"
    : second.keyed === false
      ? "index"
      : typeof second.keyed === "function"
        ? "custom"
        : "value";
  const keyFn: ((item: any) => any) | undefined = !isFn && typeof second.keyed === "function" ? second.keyed : undefined;
  const renderFn: (...args: any[]) => DomChild = isFn ? second : second.render;
  const fallback: (() => DomChild) | undefined = isFn ? undefined : second.fallback;

  const anchor = document.createComment("");
  if ((globalThis as Record<PropertyKey, unknown>)[SSR_FLAG]) {
    const items = untrack(readItems);
    const owner = getOwner();
    if (items.length === 0) {
      if (fallback) {
        const c = mountBranch(anchor, owner, () => fallback());
        if (owner) onCleanup(c);
        else registerUnownedDisposer(anchor, c);
      }
      return anchor;
    }
    const allNodes: Node[] = [];
    const cleanups: Array<() => void> = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const idx = i;
      const d = runWithOwner(owner, () =>
        createRoot((disposeRoot) => {
          const child =
            mode === "value"
              ? renderFn(item, () => idx)
              : mode === "index"
                ? renderFn(() => item, idx)
                : renderFn(() => item, () => idx);
          allNodes.push(...materializeNodes(child));
          return disposeRoot;
        }),
      );
      cleanups.push(d);
    }
    anchorOwnedNodes.set(anchor, allNodes);
    const cleanup = () => {
      for (const c of cleanups) c();
    };
    if (owner) onCleanup(cleanup);
    else registerUnownedDisposer(anchor, cleanup);
    return anchor;
  }

  const attach = () => {
    const owner = getOwner();
    let activeSlots: RangeSlot[] = [];
    let fallbackCleanup: (() => void) | undefined;
    let disposed = false;

    const clearFallback = () => {
      if (!fallbackCleanup) return;
      const c = fallbackCleanup;
      fallbackCleanup = undefined;
      c();
    };

    solidOnCleanup(() => {
      disposed = true;
      clearFallback();
      for (const s of activeSlots) disposeRangeSlot(s);
      activeSlots = [];
    });

    runDomEffect(readItems, (items) => {
      if (disposed) return;
      if (items.length === 0) {
        for (const s of activeSlots) disposeRangeSlot(s);
        activeSlots = [];
        anchorOwnedNodes.delete(anchor);
        if (fallback && !fallbackCleanup) {
          fallbackCleanup = mountBranch(anchor, owner, () => fallback());
        }
        return;
      }
      clearFallback();

      const oldByKey = new Map<unknown, RangeSlot[]>();
      for (const s of activeSlots) {
        let bucket = oldByKey.get(s.key);
        if (!bucket) oldByKey.set(s.key, (bucket = []));
        bucket.push(s);
      }

      const nextSlots: RangeSlot[] = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const slotKey = mode === "index" ? i : mode === "custom" ? keyFn!(item) : item;
        const bucket = oldByKey.get(slotKey);
        const existing = bucket && bucket.length > 0 ? bucket.shift() : undefined;
        if (existing) {
          if (existing.setItem) runWithOwner(null, () => existing.setItem!(() => item));
          if (existing.setIndex) runWithOwner(null, () => existing.setIndex!(i));
          nextSlots.push(existing);
        } else {
          let nodes: Node[] = [];
          let setItem: Setter<any> | undefined;
          let setIndex: Setter<number> | undefined;
          const dispose = runWithOwner(owner, () =>
            createRoot((disposeRoot) => {
              let child: DomChild;
              if (mode === "value") {
                const [idxSig, setIdx] = createSignal(i, { ownedWrite: true } as any);
                setIndex = setIdx;
                child = untrack(() => renderFn(item, idxSig));
              } else if (mode === "index") {
                const [itemSig, setIt] = createSignal<any>(item, { equals: false, ownedWrite: true } as any);
                setItem = setIt;
                child = untrack(() => renderFn(itemSig, i));
              } else {
                const [itemSig, setIt] = createSignal<any>(item, { equals: false, ownedWrite: true } as any);
                const [idxSig, setIdx] = createSignal(i, { ownedWrite: true } as any);
                setItem = setIt;
                setIndex = setIdx;
                child = untrack(() => renderFn(itemSig, idxSig));
              }
              nodes = materializeNodes(child);
              return disposeRoot;
            }),
          );
          nextSlots.push({ key: slotKey, nodes, dispose, setItem, setIndex });
        }
      }

      for (const bucket of oldByKey.values()) {
        for (const s of bucket) disposeRangeSlot(s);
      }
      activeSlots = nextSlots;
      syncRangeOrder(anchor, activeSlots);
    });
  };

  attachOwned(anchor, attach);
  return anchor;
}

function createRepeat(countOrOpts: number | Accessor<number> | RepeatOptions, maybeRender?: (i: number) => DomChild): Comment {
  const isObj = typeof countOrOpts === "object" && countOrOpts !== null && "count" in countOrOpts;
  const rawCount = isObj ? countOrOpts.count : countOrOpts;
  const rawFrom = isObj ? countOrOpts.from : 0;
  const renderFn = isObj ? countOrOpts.render : maybeRender!;
  const fallback = isObj ? countOrOpts.fallback : undefined;

  const readCount = (): number => {
    const n = typeof rawCount === "function" ? rawCount() : rawCount;
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };
  const readFrom = (): number => {
    const f = typeof rawFrom === "function" ? rawFrom() : (rawFrom ?? 0);
    return Number.isFinite(f) ? Math.floor(f) : 0;
  };

  return createFor(
    () => {
      const c = readCount();
      const start = readFrom();
      const arr: number[] = new Array(c);
      for (let i = 0; i < c; i++) arr[i] = start + i;
      return arr;
    },
    {
      render: (idx: number) => renderFn(idx),
      ...(fallback ? { fallback } : {}),
    },
  );
}

function createMatch<T>(
  whenFn: Accessor<T | false | null | undefined>,
  render: (value: Accessor<NonNullable<T>>) => DomChild,
): SwitchMatchBranch<T> {
  return { __uivmMatch: true, when: whenFn, render };
}

function createSwitch(first: any, second?: any, third?: any): Comment {
  const anchor = document.createComment("");
  const isBranches = Array.isArray(first);

  if (isBranches) {
    const branches = first as readonly SwitchMatchBranch<any>[];
    const fallback = second as (() => DomChild) | undefined;
    const findMatch = (): { readonly idx: number; readonly val: unknown } => {
      for (let i = 0; i < branches.length; i++) {
        const v = branches[i]!.when();
        if (Boolean(v)) return { idx: i, val: v };
      }
      return { idx: -1, val: undefined };
    };

    if ((globalThis as Record<PropertyKey, unknown>)[SSR_FLAG]) {
      const hit = untrack(findMatch);
      const owner = getOwner();
      const fn = hit.idx >= 0 ? () => branches[hit.idx]!.render(() => hit.val as any) : fallback;
      if (fn) {
        const c = mountBranch(anchor, owner, fn);
        if (owner) onCleanup(c);
        else registerUnownedDisposer(anchor, c);
      }
      return anchor;
    }

    const attach = () => {
      const owner = getOwner();
      const [currentVal, setCurrentVal] = createSignal<any>(undefined, { equals: false, ownedWrite: true } as any);
      let activeIdx = -2;
      let branchCleanup: (() => void) | undefined;
      let disposed = false;

      const clear = () => {
        const c = branchCleanup;
        branchCleanup = undefined;
        c?.();
      };
      solidOnCleanup(() => {
        disposed = true;
        clear();
      });

      runDomEffect(findMatch, ({ idx, val }) => {
        if (disposed) return;
        if (idx >= 0) {
          if (unmountDepth > 0) scheduleBridgeWrite(() => !disposed && setCurrentVal(() => val));
          else runWithOwner(null, () => setCurrentVal(() => val));
        }
        if (idx === activeIdx) return;
        activeIdx = idx;
        clear();
        if (idx >= 0) {
          branchCleanup = mountBranch(anchor, owner, () => branches[idx]!.render(currentVal));
        } else if (fallback) {
          branchCleanup = mountBranch(anchor, owner, () => fallback());
        }
      });
    };

    attachOwned(anchor, attach);
    return anchor;
  }

  // Discriminant table form: h.switch(() => status, { backlog: ..., done: ... }, fallback?)
  const discriminant = first as Accessor<string | number>;
  const cases = second as Record<string | number, (() => DomChild) | undefined>;
  const fallback = third as (() => DomChild) | undefined;

  if ((globalThis as Record<PropertyKey, unknown>)[SSR_FLAG]) {
    const key = untrack(discriminant);
    const owner = getOwner();
    const handler = Object.prototype.hasOwnProperty.call(cases, key) ? cases[key] : fallback;
    if (handler) {
      const c = mountBranch(anchor, owner, () => handler());
      if (owner) onCleanup(c);
      else registerUnownedDisposer(anchor, c);
    }
    return anchor;
  }

  createBranchEffect(anchor, () => discriminant(), (key: string | number) => {
    const handler = Object.prototype.hasOwnProperty.call(cases, key) ? cases[key] : fallback;
    return handler ? handler() : undefined;
  });
  return anchor;
}

function createMatchTag<U extends { readonly _tag: string }>(
  valueAccessor: Accessor<U>,
  handlers: Partial<Record<string, (value: Accessor<any>) => DomChild>>,
  fallback?: (value: Accessor<U>) => DomChild,
): Comment {
  const anchor = document.createComment("");
  if ((globalThis as Record<PropertyKey, unknown>)[SSR_FLAG]) {
    const initial = untrack(valueAccessor);
    const owner = getOwner();
    const fn = initial && Object.prototype.hasOwnProperty.call(handlers, initial._tag) ? handlers[initial._tag] : fallback;
    if (fn) {
      const c = mountBranch(anchor, owner, () => fn(() => initial));
      if (owner) onCleanup(c);
      else registerUnownedDisposer(anchor, c);
    }
    return anchor;
  }

  const attach = () => {
    const owner = getOwner();
    const init = untrack(valueAccessor);
    const [current, setCurrent] = createSignal<U>(init as any, { equals: false, ownedWrite: true } as any);
    let activeTag: string | undefined = undefined;
    let mounted = false;
    let branchCleanup: (() => void) | undefined;
    let disposed = false;

    const clear = () => {
      const c = branchCleanup;
      branchCleanup = undefined;
      c?.();
    };
    solidOnCleanup(() => {
      disposed = true;
      clear();
    });

    runDomEffect(valueAccessor, (next) => {
      if (disposed) return;
      if (unmountDepth > 0) scheduleBridgeWrite(() => !disposed && setCurrent(() => next));
      else runWithOwner(null, () => setCurrent(() => next));
      const nextTag = next?._tag;
      if (mounted && nextTag === activeTag) return;
      mounted = true;
      activeTag = nextTag;
      clear();
      const fn = nextTag && Object.prototype.hasOwnProperty.call(handlers, nextTag) ? handlers[nextTag] : fallback;
      if (fn) {
        branchCleanup = mountBranch(anchor, owner, () => fn(current));
      }
    });
  };

  attachOwned(anchor, attach);
  return anchor;
}

function formatText(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

function createText(value: unknown): Text {
  if (typeof value === "function") {
    const node = document.createTextNode("");
    bindReactive(node, () => (value as () => unknown)(), (next) => {
      const text = formatText(next);
      if (node.data !== text) node.data = text;
    });
    return node;
  }
  return document.createTextNode(formatText(value));
}

// ---------------------------------------------------------------------------
// h proxy
// ---------------------------------------------------------------------------

function matchOne<A, E = unknown>(
  source: StreamOrView<A, E>,
  options: MatchOneOptions<A, E>,
): Node {
  const stream = resolveStream(source);
  const loadingSource = resolveLoadingSource(source);
  const explicitKey = options.key !== undefined ? encKey(options.key) : undefined;
  const readFirst = (): Entry<A, E> | undefined => {
    const targetKey = explicitKey ?? stream.keys()[0];
    const found = targetKey !== undefined ? stream.get(targetKey) : undefined;
    if (found !== undefined) return found;
    if (loadingSource && loadingSource.get()) {
      return AsyncResult.initial(true) as Entry<A, E>;
    }
    return undefined;
  };
  const anchor = document.createComment("");
  const owner = getOwner();
  let setCurrent!: Setter<Entry<A, E> | undefined>;
  let current!: Accessor<Entry<A, E> | undefined>;

  const attach = () => {
    const [sig, setter] = createSignal<Entry<A, E> | undefined>(readFirst(), { equals: false });
    current = sig;
    setCurrent = setter;
    const sync = () => {
      const next = readFirst();
      runWithOwner(null, () => {
        setCurrent(() => next);
      });
      flush();
    };
    const unsub = stream.subscribe(sync);
    const unsubLoading = loadingSource ? loadingSource.subscribe(sync) : undefined;
    onCleanup(() => {
      unsub();
      unsubLoading?.();
    });
    const hasEntry = createMemo(() => current() !== undefined);
    createBranchEffect(
      anchor,
      () => hasEntry(),
      (present: boolean) => {
        if (!present) return options.onEmpty ? options.onEmpty() : undefined;
        const presentEntry: Accessor<Entry<A, E>> = () => current() as Entry<A, E>;
        return matchEntry(presentEntry, options);
      },
    );
  };

  if (owner) {
    attach();
  } else {
    const dispose = createRoot((disposeRoot) => {
      attach();
      return disposeRoot;
    });
    registerUnownedDisposer(anchor, dispose);
  }
  return anchor;
}

function dispatchMatchError(causeValue: Cause.Cause<any> | undefined, handlers: MatchErrorHandlers): DomChild {
  if (causeValue == null) return undefined;
  const opt = Cause.findErrorOption(causeValue);
  const err = Option.isSome(opt) ? opt.value : causeValue;
  if (err && typeof err === "object" && "_tag" in err) {
    const tag = (err as { _tag?: unknown })._tag;
    if (typeof tag === "string" && tag in handlers) {
      const fn = (handlers as Record<string, ((e: any) => DomChild) | undefined>)[tag];
      if (fn) return fn(err);
    }
  }
  if (handlers._) return handlers._(err);
  return err instanceof Error ? err.message : String(err);
}

function matchError<E = unknown>(
  cause: Cause.Cause<E> | Accessor<Cause.Cause<E>>,
  handlers: MatchErrorHandlers,
): DomChild {
  if (typeof cause === "function") {
    return () => dispatchMatchError((cause as Accessor<Cause.Cause<E>>)(), handlers);
  }
  return dispatchMatchError(cause, handlers);
}

function createPortal(target: Element | string, child: () => DomChild): Node {
  const anchor = document.createComment("");
  const targetEl =
    typeof target === "string" ? (document.querySelector(target) as Element | null) : target;
  if (!targetEl) {
    throw new Error(`Portal target not found: ${String(target)}`);
  }
  const owner = getOwner();
  let nodes: Node[] = [];
  const disposePortal = runWithOwner(owner, () =>
    createRoot((disposeRoot) => {
      nodes = materializeNodes(child());
      return disposeRoot;
    }),
  );
  for (const node of nodes) targetEl.appendChild(node);
  const cleanup = () => {
    const expanded = collectExpandedNodes(nodes);
    try {
      disposePortal();
    } catch {
      /* ignore */
    }
    for (const node of expanded) {
      try {
        node.parentNode?.removeChild(node);
      } catch {
        /* ignore */
      }
    }
    nodes = [];
  };
  if (owner) {
    onCleanup(cleanup);
  } else {
    registerUnownedDisposer(anchor, cleanup);
  }
  return anchor;
}

function createCatchError(
  children: () => DomChild,
  fallback: (ctx: ErrorBoundaryContext) => DomChild,
): Node {
  const anchor = document.createComment("");
  if ((globalThis as Record<PropertyKey, unknown>)[SSR_FLAG]) {
    let nodes: Node[] = [];
    try {
      nodes = materializeNodes(children());
    } catch (error) {
      nodes = materializeNodes(fallback({ error, reset: () => {} }));
    }
    anchorOwnedNodes.set(anchor, nodes);
    return anchor;
  }

  const outerHandler = activeErrorHandler;
  const attachBoundary = () => {
    const owner = getOwner();
    const [caught, setCaught] = createSignal<{ readonly error: unknown } | undefined>(undefined, {
      equals: false,
      ownedWrite: true,
    } as any);
    const [retry, setRetry] = createSignal(0, { ownedWrite: true } as any);

    let activeCleanup: (() => void) | undefined;
    let disposed = false;

    const cleanupActive = () => {
      const c = activeCleanup;
      activeCleanup = undefined;
      if (c) c();
    };

    const onBoundaryError = (error: unknown) => {
      if (disposed) return;
      scheduleBridgeWrite(() => {
        if (!disposed) setCaught({ error });
      });
    };

    const reset = () => {
      if (disposed) return;
      scheduleBridgeWrite(() => {
        if (!disposed) {
          setCaught(undefined);
          setRetry((n) => n + 1);
        }
      });
    };

    const mountActive = (err: { readonly error: unknown } | undefined) => {
      cleanupActive();
      if (disposed) return;
      if (err !== undefined) {
        activeCleanup = mountBranch(anchor, owner, () =>
          withErrorHandler(outerHandler, () => fallback({ error: err.error, reset })),
        );
        return;
      }
      // Mount protected subtree synchronously (untracked) so initial mount / hydration /
      // routerOutlet staging always receives real DOM nodes in the same frame!
      let syncError: { readonly error: unknown } | undefined;
      activeCleanup = mountBranch(anchor, owner, () =>
        untrack(() =>
          withErrorHandler(onBoundaryError, () => {
            try {
              return children();
            } catch (e) {
              syncError = { error: e };
              return null;
            }
          }),
        ),
      );
      if (syncError !== undefined) {
        cleanupActive();
        activeCleanup = mountBranch(anchor, owner, () =>
          withErrorHandler(outerHandler, () => fallback({ error: syncError!.error, reset })),
        );
      }
    };

    // Synchronous initial mount!
    mountActive(undefined);

    solidOnCleanup(() => {
      disposed = true;
      cleanupActive();
    });

    // Only re-mount when `caught` or `retry` changes after initial mount.
    let firstRun = true;
    createManagedEffect(
      anchor,
      () => ({ err: caught(), attempt: retry() }),
      ({ err }: { err: { readonly error: unknown } | undefined; attempt: number }) => {
        if (firstRun) {
          firstRun = false;
          if (err === undefined) return;
        }
        mountActive(err);
      },
    );
  };

  if (getOwner()) {
    attachBoundary();
  } else {
    const dispose = createRoot((d) => {
      attachBoundary();
      return d;
    });
    registerUnownedDisposer(anchor, dispose);
  }
  return anchor;
}

function createIntersect(
  onVisible: () => void,
  options?: IntersectionObserverInit,
): AttrDescriptor {
  return descriptor("ref", (el: Element) => {
    if (
      (globalThis as Record<PropertyKey, unknown>)[SSR_FLAG] ||
      typeof IntersectionObserver === "undefined"
    ) {
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          onVisible();
          break;
        }
      }
    }, options);
    observer.observe(el);
    return () => observer.disconnect();
  });
}

function createRef<El extends Element = Element>(
  callback: (el: El) => void | (() => void),
): AttrDescriptor {
  return descriptor("ref", callback);
}

function isWritableField(v: unknown): v is WritableField<any> {
  return (
    v !== null &&
    typeof v === "object" &&
    typeof (v as WritableField<any>).get === "function" &&
    typeof (v as WritableField<any>).set === "function"
  );
}

function bindInput(
  valueOrField: MaybeAccessor<string | number | null | undefined> | WritableField<string>,
  onInputOrOpts?: ((value: string, event: Event) => void) | BindInputOptions,
  maybeOpts?: BindInputOptions,
): readonly AttrDescriptor[] {
  const isField = isWritableField(valueOrField);
  const value: MaybeAccessor<string | number | null | undefined> = isField
    ? () => valueOrField.get()
    : (valueOrField as MaybeAccessor<string | number | null | undefined>);
  const onInput: (value: string, event: Event) => void = isField
    ? (v) => valueOrField.set(v)
    : (onInputOrOpts as (value: string, event: Event) => void);
  const options: BindInputOptions | undefined = isField
    ? (onInputOrOpts as BindInputOptions | undefined)
    : maybeOpts;
  const debounceMs = options?.debounceMs ?? 0;
  if (!debounceMs || debounceMs <= 0) {
    return [descriptor("prop", value, "value"), descriptor("event", onInput, "input")];
  }
  const flushOnBlur = options?.flushOnBlur !== false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: { readonly value: string; readonly event: Event } | undefined;
  const cancel = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    pending = undefined;
  };
  const flushPending = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (!pending) return;
    const p = pending;
    pending = undefined;
    onInput(p.value, p.event);
  };
  if (getOwner()) solidOnCleanup(cancel);

  const attrs: AttrDescriptor[] = [
    descriptor("prop", value, "value"),
    descriptor(
      "event",
      (nextVal: string, e: Event) => {
        pending = { value: nextVal, event: e };
        if (timer !== undefined) clearTimeout(timer);
        timer = setTimeout(flushPending, debounceMs);
      },
      "input",
    ),
  ];
  if (flushOnBlur) {
    attrs.push(descriptor("event", () => flushPending(), "blur"));
  }
  return attrs;
}

function bindCheckbox(
  checkedOrField: MaybeAccessor<boolean> | WritableField<boolean>,
  maybeOnChange?: (checked: boolean, event: Event) => void,
): readonly AttrDescriptor[] {
  const isField = isWritableField(checkedOrField);
  const checked: MaybeAccessor<boolean> = isField
    ? () => checkedOrField.get()
    : (checkedOrField as MaybeAccessor<boolean>);
  const onChange: (checked: boolean, event: Event) => void = isField
    ? (v) => checkedOrField.set(v)
    : maybeOnChange!;
  return [
    descriptor("attr", "checkbox", "type"),
    descriptor("prop", checked, "checked"),
    descriptor("event", onChange, "change"),
  ];
}

function bindSelect<V extends string = string>(
  valueOrField: MaybeAccessor<V> | WritableField<V>,
  maybeOnChange?: (value: V, event: Event) => void,
): readonly AttrDescriptor[] {
  const isField = isWritableField(valueOrField);
  const value: MaybeAccessor<V> = isField
    ? () => valueOrField.get()
    : (valueOrField as MaybeAccessor<V>);
  const onChange: (value: V, event: Event) => void = isField
    ? (v) => valueOrField.set(v)
    : maybeOnChange!;
  return [
    descriptor("prop", value, "value"),
    descriptor("event", (v: unknown, e: Event) => onChange(String(v) as V, e), "change"),
  ];
}

import { createDialog } from "./dialog.js";
import { createTemplate } from "./components-and-templates.js";
import {
  renderField,
  renderFilterBar,
  renderFormFor,
  renderResetFilters,
  renderSearch,
  renderSelectField,
  renderSubmit,
} from "./forms-and-async.js";

const hTarget: Record<string, unknown> = {
  keyedList: createKeyedList,
  list: createList,
  for: createFor,
  repeat: createRepeat,
  matchEntry,
  matchOne,
  matchError,
  matchTag: createMatchTag,
  switch: createSwitch,
  match: createMatch,
  portal: createPortal,
  dialog: createDialog,
  catchError: createCatchError,
  intersect: createIntersect,
  ref: createRef,
  bindInput,
  bindCheckbox,
  bindSelect,
  when,
  show,
  text: createText,
  formFor: renderFormFor,
  field: renderField,
  submit: renderSubmit,
  filterBar: renderFilterBar,
  search: renderSearch,
  selectField: renderSelectField,
  resetFilters: renderResetFilters,
  template: createTemplate,
};

const hProxy = new Proxy(hTarget, {
  get(target, prop, receiver) {
    if (typeof prop !== "string") return Reflect.get(target, prop, receiver);
    if (prop in target) return target[prop];
    if (/^[A-Z]/.test(prop)) {
      const helper = (...args: unknown[]): AttrDescriptor => helperDescriptor(prop, args);
      target[prop] = helper;
      return helper;
    }
    const builder = makeTagBuilder(prop);
    target[prop] = builder;
    return builder;
  },
});

export const h: Html = hProxy as unknown as Html;

// ---------------------------------------------------------------------------
// mount
// ---------------------------------------------------------------------------

export interface MountStats {
  readonly lists: number;
  readonly slots: number;
}

export interface MountHandle {
  readonly container: Element;
  readonly root: Node;
  unmount(): void;
  stats(): MountStats;
}

function adoptUnownedSubtree(root: Node): void {
  const owner = getOwner();
  if (!owner) return;
  const visit = (node: Node): void => {
    const disposers = unownedDisposers.get(node);
    if (disposers) {
      unownedDisposers.delete(node);
      runWithOwner(owner, () => {
        for (const dispose of disposers) {
          onCleanup(dispose);
        }
      });
    }
    if (node.nodeType === 1) {
      const list = mountedLists.get(node as Element);
      if (list && !(list as any).owned) {
        runWithOwner(owner, () => list.attachOwner());
      }
    }
    for (const child of Array.from(node.childNodes)) visit(child);
  };
  visit(root);
}

export interface MountOptions {
  /** Replace existing children of `container` atomically (used when hydrating SSR HTML). */
  readonly replace?: boolean;
}

let unmountDepth = 0;
let pendingBridgeWrites: Array<() => void> = [];
let bridgeWriteScheduled = false;

function scheduleBridgeWrite(write: () => void): void {
  if (unmountDepth > 0) {
    pendingBridgeWrites.push(write);
    if (!bridgeWriteScheduled) {
      bridgeWriteScheduled = true;
      queueMicrotask(() => {
        bridgeWriteScheduled = false;
        const batch = pendingBridgeWrites;
        pendingBridgeWrites = [];
        runWithOwner(null, () => {
          for (const fn of batch) {
            try {
              fn();
            } catch {
              /* ignore */
            }
          }
        });
        if (unmountDepth === 0 && getOwner() === null) flush();
      });
    }
    return;
  }
  runWithOwner(null, write);
  if (getOwner() === null) flush();
}

export function mount(
  container: Element | string,
  root: Node | (() => Node),
  options?: MountOptions,
): MountHandle {
  const containerEl =
    typeof container === "string"
      ? (document.querySelector(container) as Element | null)
      : container;
  if (!containerEl) throw new Error(`Mount container not found: ${String(container)}`);

  let rootNode!: Node;
  let disposeRoot: (() => void) | undefined;
  let unmounted = false;

  const shouldReplace =
    options?.replace === true ||
    (options?.replace !== false &&
      typeof containerEl.hasAttribute === "function" &&
      containerEl.hasAttribute("data-uivm-ssr"));

  const hasOuterOwner = getOwner() !== null;
  disposeRoot = createRoot((dispose) => {
    rootNode = typeof root === "function" ? root() : root;
    adoptUnownedSubtree(rootNode);
    if (!shouldReplace) {
      appendDomChild(containerEl, rootNode);
    }
    return dispose;
  });

  if (!hasOuterOwner) flush();

  if (shouldReplace) {
    // Atomic off-DOM swap: live Solid 2.0 tree is already rendered & hydrated -> zero flash!
    while (containerEl.firstChild) containerEl.removeChild(containerEl.firstChild);
    containerEl.removeAttribute?.("data-uivm-ssr");
    appendDomChild(containerEl, rootNode);
  }

  const collectStats = (): MountStats => {
    let lists = 0;
    let slots = 0;
    for (const list of activeLists) {
      if (list.isDisposed) continue;
      if (list.el === containerEl || containerEl.contains(list.el)) {
        lists++;
        slots += list.slotCount;
      }
    }
    return { lists, slots };
  };

  return {
    container: containerEl,
    get root() {
      return rootNode;
    },
    unmount() {
      if (unmounted) return;
      unmounted = true;
      unmountDepth++;
      try {
        try {
          disposeRoot?.();
        } catch {
          /* ignore */
        }
        // Fallback for eagerly built keyed lists that were never adopted.
        const fallbackList = rootNode.nodeType === 1
          ? mountedLists.get(rootNode as Element)
          : undefined;
        fallbackList?.dispose();
        try {
          rootNode.parentNode?.removeChild(rootNode);
        } catch {
          /* ignore */
        }
      } finally {
        unmountDepth--;
      }
    },
    stats: collectStats,
  };
}

/**
 * Hydrates a server-rendered container atomically: builds & flushes the live SolidJS 2.0
 * DOM tree completely off-DOM from the hydrated client snapshot, then swaps it into
 * `container` in a single synchronous frame (zero blank flash, zero duplicate DOM).
 */
export function hydrate(
  container: Element | string,
  root: Node | (() => Node),
): MountHandle {
  return mount(container, root, { replace: true });
}

/**
 * Bridges any UIVM `LiveValue<T>` (`SingletonHandle<State>`, `mounted.count`,
 * `mounted.one`) into a fine-grained reactive SolidJS 2.0 accessor.
 *
 * Plain object states (such as `localSingleton` handles) are backed by a
 * column-granular `createProjection` store so updating one field only notifies
 * bindings that read that field. Subscriptions auto-dispose via `onCleanup`.
 */
export function useValue<T>(source: LiveValueLike<T>): Accessor<T> {
  const initial = source.get();
  let disposed = false;
  if (isPlainRecord(initial) && !AsyncResult.isAsyncResult(initial)) {
    const [raw, setRaw] = createSignal<Record<string, unknown>>(initial, {
      equals: false,
      ownedWrite: true,
    } as any);
    const unsub = source.subscribe((next) => {
      scheduleBridgeWrite(() => {
        if (!disposed) setRaw(() => next as Record<string, unknown>);
      });
    });
    if (getOwner()) {
      solidOnCleanup(() => {
        disposed = true;
        unsub();
      });
    }
    const store = createProjection<Record<string, unknown>>(
      (draft) => {
        const next = raw();
        if (!isPlainRecord(next)) return;
        for (const k of Object.keys(draft)) {
          if (!(k in next)) delete draft[k];
        }
        for (const [k, v] of Object.entries(next)) {
          const sanitized = sanitizeRowField(v);
          if (!Object.is(draft[k], sanitized)) {
            draft[k] = sanitized;
          }
        }
      },
      shallowSeedRecord(initial),
    );
    return () => store as unknown as T;
  }

  const [value, setValue] = createSignal<T>(initial as Exclude<T, Function>, {
    equals: AsyncResult.isAsyncResult(initial) ? false : Object.is,
    ownedWrite: true,
  } as any);
  const unsub = source.subscribe((next) => {
    scheduleBridgeWrite(() => {
      if (!disposed) setValue((() => next) as any);
    });
  });
  if (getOwner()) {
    solidOnCleanup(() => {
      disposed = true;
      unsub();
    });
  }
  return value;
}

/**
 * Bridges any UIVM `MountedView` or `LiveStream` (including nested `include()`
 * child streams) into reactive `keys`, `count`, `rows`, and `get(key)` readers
 * that auto-dispose via `onCleanup` when the enclosing owner tears down.
 */
export function useStream<A, E = unknown>(
  source: StreamOrView<A, E>,
): ReactiveStream<A, E> {
  const stream = resolveStream(source);
  let disposed = false;
  const [version, setVersion] = createSignal(0, { ownedWrite: true } as any);
  const unsub = stream.subscribe(() => {
    scheduleBridgeWrite(() => {
      if (!disposed) setVersion((n) => n + 1);
    });
  });
  if (getOwner()) {
    solidOnCleanup(() => {
      disposed = true;
      unsub();
    });
  }

  return {
    keys: () => {
      version();
      return stream.keys();
    },
    count: () => {
      version();
      return stream.keys().length;
    },
    rows: () => {
      version();
      const out: A[] = [];
      for (const k of stream.keys()) {
        const entry = stream.get(k);
        if (entry && AsyncResult.isSuccess(entry)) out.push(entry.value);
      }
      return out;
    },
    get: (key: string) => {
      version();
      return stream.get(key);
    },
  };
}

// ---------------------------------------------------------------------------
// Auto-tracked UIVM reactive bridge (makes SingletonHandle / LiveValue / LiveStream
// natively reactive inside `@doeixd/uivm/dom` without `useValue` or `useStream`)
// ---------------------------------------------------------------------------

interface TrackedBridgeEntry {
  refs: number;
  detachScheduled: boolean;
  read: (() => unknown) | undefined;
  dispose: (() => void) | undefined;
}

const bridgeValueCache = new WeakMap<object, TrackedBridgeEntry>();
const bridgeStreamCache = new WeakMap<object, TrackedBridgeEntry>();
let sharedBridgeOwner: Owner | null = null;
createRoot(() => {
  sharedBridgeOwner = getOwner();
});

function retainBridgeEntry(
  entry: TrackedBridgeEntry,
  attach: () => { readonly read: () => unknown; readonly dispose: () => void },
): () => unknown {
  entry.refs++;
  if (!entry.read) {
    const mounted = untrack(() => runWithOwner(sharedBridgeOwner, () => attach()));
    entry.read = mounted.read;
    entry.dispose = mounted.dispose;
  }
  solidOnCleanup(() => {
    entry.refs--;
    if (entry.refs <= 0 && !entry.detachScheduled) {
      entry.detachScheduled = true;
      queueMicrotask(() => {
        entry.detachScheduled = false;
        if (entry.refs <= 0 && entry.dispose) {
          const d = entry.dispose;
          entry.dispose = undefined;
          entry.read = undefined;
          d();
        }
      });
    }
  });
  return entry.read!;
}

function attachTrackedValue<T>(
  source: LiveSubscribable<T>,
  granular: boolean,
): {
  readonly read: () => T;
  readonly dispose: () => void;
} {
  const initial = source.get();
  let disposed = false;
  if (granular && isPlainRecord(initial) && !AsyncResult.isAsyncResult(initial)) {
    let read!: () => T;
    let unsub: (() => void) | undefined;
    const disposeRoot = createRoot((dispose) => {
      const [raw, setRaw] = createSignal<Record<string, unknown>>(initial, {
        equals: false,
        ownedWrite: true,
      } as any);
      unsub = source.subscribe((next) => {
        scheduleBridgeWrite(() => {
          if (!disposed) setRaw(() => next as Record<string, unknown>);
        });
      });
      const store = createProjection<Record<string, unknown>>(
        (draft) => {
          const next = raw();
          if (!isPlainRecord(next)) return;
          for (const k of Object.keys(draft)) {
            if (!(k in next)) delete draft[k];
          }
          for (const [k, v] of Object.entries(next)) {
            const sanitized = sanitizeRowField(v);
            if (!Object.is(draft[k], sanitized)) {
              draft[k] = sanitized;
            }
          }
        },
        shallowSeedRecord(initial),
      );
      read = () => store as unknown as T;
      return dispose;
    });
    return {
      read,
      dispose() {
        disposed = true;
        try {
          unsub?.();
        } catch {
          /* ignore */
        }
        disposeRoot();
      },
    };
  }

  const [val, setVal] = createSignal<T>(initial as Exclude<T, Function>, {
    equals: isPlainRecord(initial) || AsyncResult.isAsyncResult(initial) ? false : Object.is,
    ownedWrite: true,
  } as any);
  const unsub = source.subscribe((next) => {
    scheduleBridgeWrite(() => {
      if (!disposed) setVal((() => next) as any);
    });
  });
  return {
    read: val,
    dispose() {
      disposed = true;
      try {
        unsub();
      } catch {
        /* ignore */
      }
    },
  };
}

function attachTrackedStream(source: StreamSubscribable): {
  readonly read: () => number;
  readonly dispose: () => void;
} {
  let disposed = false;
  const [ver, setVer] = createSignal(0, { ownedWrite: true } as any);
  const unsub = source.subscribe(() => {
    scheduleBridgeWrite(() => {
      if (!disposed) setVer((n) => n + 1);
    });
  });
  return {
    read: ver,
    dispose() {
      disposed = true;
      try {
        unsub();
      } catch {
        /* ignore */
      }
    },
  };
}

setReactiveBridge({
  readValue<T>(source: LiveSubscribable<T>, cacheKey?: object, granular = false): T {
    if ((globalThis as Record<PropertyKey, unknown>)[SSR_FLAG]) return source.get();
    if (!getObserver()) return source.get();
    const key = cacheKey ?? source;
    let entry = bridgeValueCache.get(key);
    if (!entry) {
      entry = { refs: 0, detachScheduled: false, read: undefined, dispose: undefined };
      bridgeValueCache.set(key, entry);
    }
    return retainBridgeEntry(entry, () => attachTrackedValue(source, granular))() as T;
  },
  trackStream(source: StreamSubscribable): void {
    if ((globalThis as Record<PropertyKey, unknown>)[SSR_FLAG]) return;
    if (!getObserver()) return;
    let entry = bridgeStreamCache.get(source);
    if (!entry) {
      entry = { refs: 0, detachScheduled: false, read: undefined, dispose: undefined };
      bridgeStreamCache.set(source, entry);
    }
    retainBridgeEntry(entry, () => attachTrackedStream(source))();
  },
  observe(fn: () => void): () => void {
    if ((globalThis as Record<PropertyKey, unknown>)[SSR_FLAG]) {
      fn();
      return () => {};
    }
    return createRoot((dispose) => {
      createEffect(
        () => {
          fn();
        },
        () => {},
      );
      return dispose;
    });
  },
});

/** Global count of mounted keyed lists (for leak checks in tests). */
export const activeKeyedListCount = (): number => activeLists.size;

// ---------------------------------------------------------------------------
// Surface mount helper (connects `defineSurface` / `withRequirements` to DOM)
// ---------------------------------------------------------------------------

export interface SurfaceDisposeOptionsLike {
  readonly parkMs?: number;
  readonly maxParked?: number;
}

export interface SurfaceLike<Req = any, Props = any> {
  resolve(client: any, options?: any): { readonly req: Req; dispose(options?: SurfaceDisposeOptionsLike): void };
  render(req: Req, props: Props): Node;
}

export interface SurfaceMountHandle<Req = any> extends MountHandle {
  readonly req: Req;
  unmount(options?: SurfaceDisposeOptionsLike): void;
}

/**
 * Resolves a `Surface`'s declared requirements (`views`, `writes`, `state`,
 * `services`), mounts its rendered DOM into `container`, and disposes (or parks
 * in BFCache when `parkMs > 0`) all mounted views cleanly on `unmount()`.
 */
export function mountSurface<Req, Props = void>(
  container: Element | string,
  surface: SurfaceLike<Req, Props>,
  client: unknown,
  options?: { readonly props?: Props; readonly services?: Record<string, unknown> },
): SurfaceMountHandle<Req> {
  const resolved = surface.resolve(
    client,
    options?.services !== undefined ? { services: options.services } : undefined,
  );
  let handle: MountHandle;
  try {
    handle = mount(container, () => surface.render(resolved.req, options?.props as Props));
  } catch (error) {
    resolved.dispose();
    throw error;
  }
  let unmounted = false;
  return {
    container: handle.container,
    get root() {
      return handle.root;
    },
    req: resolved.req,
    stats: () => handle.stats(),
    unmount(disposeOptions?: SurfaceDisposeOptionsLike) {
      if (unmounted) return;
      unmounted = true;
      unmountDepth++;
      try {
        handle.unmount();
      } finally {
        try {
          resolved.dispose(disposeOptions);
        } finally {
          unmountDepth--;
        }
      }
    },
  };
}
