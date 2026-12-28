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
  type DomChild,
  type ErrorBoundaryContext,
  type Html as BaseHtml,
  type KeyedListOptions,
  type LiveValueLike,
  type MatchEntryOptions,
  type MatchErrorHandlers,
  type MatchOneOptions,
  type MaybeAccessor,
  type ReactiveStream,
  type StreamOrView,
  type StyleObject,
  type TagBuilder,
} from "./types.js";
import {
  createDraft as _createDraft,
  createTxState as _createTxState,
  type ConflictDetails,
  type DraftOptions,
  type DraftSingletonLike,
  type TxStateOptions,
} from "./ux.js";

export * from "./types.js";
export * from "./ux.js";
export * from "./head.js";
export { createDialog } from "./dialog.js";
export { flush, untrack };

export type Html = BaseHtml & {
  /**
   * Narrowed conditional rendering: mounts `render(accessor)` when `when()` is
   * truthy (not `null | undefined | false | ""`), updating `accessor()` reactively
   * without tearing down the DOM subtree across truthy-to-truthy transitions.
   */
  show<T>(
    when: Accessor<T | null | undefined | false | "">,
    render: (value: Accessor<NonNullable<T>>) => DomChild,
    fallback?: () => DomChild,
  ): Comment;
};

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

function flattenAttrs(attrs: AttrsInput | undefined, out: AttrDescriptor[]): void {
  if (attrs === null || attrs === undefined || attrs === false) return;
  if (Array.isArray(attrs)) {
    for (const item of attrs) flattenAttrs(item as AttrsInput, out);
    return;
  }
  if (isAttrDescriptor(attrs)) out.push(attrs);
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
  const add = (v: unknown): void => {
    if (v === null || v === undefined || v === false) return;
    if (typeof v === "function") {
      add((v as () => unknown)());
      return;
    }
    if (typeof v === "string") {
      for (const token of v.split(/\s+/)) {
        if (token && !seen.has(token)) {
          seen.add(token);
          out.push(token);
        }
      }
      return;
    }
    if (Array.isArray(v)) {
      for (const item of v) add(item);
      return;
    }
    if (typeof v === "object") {
      for (const [key, on] of Object.entries(v as Record<string, unknown>)) {
        if (on && !seen.has(key)) {
          seen.add(key);
          out.push(key);
        }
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

function applyAttrs(el: Element, attrs: AttrsInput | undefined): void {
  const descriptors: AttrDescriptor[] = [];
  flattenAttrs(attrs, descriptors);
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
    const reactive = classDescriptors.some((d) => hasAccessor(d.value));
    if (reactive) {
      bindReactive(
        el,
        () =>
          classDescriptors
            .map((d) => classValueToString(d.value))
            .filter((part) => part.length > 0)
            .join(" "),
        (next) => applyClassString(el, next),
      );
    } else {
      const value = classDescriptors
        .map((d) => classValueToString(d.value))
        .filter((part) => part.length > 0)
        .join(" ");
      applyClassString(el, value);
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

function buildElement(tag: string, attrs: AttrsInput | undefined, children: DomChild): Element {
  const el = createElementForTag(tag);
  applyAttrs(el, attrs);
  appendDomChild(el, children);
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
    builder = function (this: unknown, a?: unknown, b?: unknown): Element {
      if (arguments.length >= 2) {
        return buildElement(tag, a as AttrsInput, b as DomChild);
      }
      if (arguments.length === 0) return buildElement(tag, undefined, undefined);
      if (isAttrsArg(a)) return buildElement(tag, a as AttrsInput, undefined);
      return buildElement(tag, undefined, a as DomChild);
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

function resolveStream<A, E>(source: StreamOrView<A, E>): LiveStream<A, E> {
  const unwrapped = typeof source === "function" ? untrack(source) : source;
  if ("rows" in unwrapped && unwrapped.rows && typeof unwrapped.rows.subscribe === "function") {
    return unwrapped.rows;
  }
  if ("stream" in unwrapped && unwrapped.stream && typeof unwrapped.stream.subscribe === "function") {
    return unwrapped.stream;
  }
  return unwrapped as LiveStream<A, E>;
}

function resolveLoadingSource<A, E>(source: StreamOrView<A, E>): LiveValueLike<boolean> | undefined {
  const unwrapped = typeof source === "function" ? untrack(source) : source;
  const candidate = (unwrapped as { loading?: unknown } | undefined)?.loading;
  if (
    candidate &&
    (typeof candidate === "object" || typeof candidate === "function") &&
    typeof (candidate as { get?: unknown }).get === "function" &&
    typeof (candidate as { subscribe?: unknown }).subscribe === "function"
  ) {
    return candidate as LiveValueLike<boolean>;
  }
  return undefined;
}

function createKeyedList<A, E, TTag extends keyof HTMLElementTagNameMap = "div">(
  stream: StreamOrView<A, E>,
  options: KeyedListOptions<A, E, TTag>,
): HTMLElementTagNameMap[TTag] {
  const tag = (options.tag ?? "div") as string;
  const el = document.createElement(tag) as HTMLElementTagNameMap[TTag] & HTMLElement;
  applyAttrs(el, options.attrs);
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
  condition: Accessor<T | null | undefined | false | "">,
  render: (value: Accessor<NonNullable<T>>) => DomChild,
  fallback?: () => DomChild,
): Comment {
  const anchor = document.createComment("");
  if ((globalThis as Record<PropertyKey, unknown>)[SSR_FLAG]) {
    const initial = untrack(() => condition());
    const owner = getOwner();
    if (isShowTruthy(initial)) {
      const valueAccessor: Accessor<NonNullable<T>> = () => initial;
      const cleanup = mountBranch(anchor, owner, () => render(valueAccessor));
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
  const readFirst = (): Entry<A, E> | undefined => {
    const firstKey = stream.keys()[0];
    return firstKey !== undefined ? stream.get(firstKey) : undefined;
  };
  const anchor = document.createComment("");
  const owner = getOwner();
  let setCurrent!: Setter<Entry<A, E> | undefined>;
  let current!: Accessor<Entry<A, E> | undefined>;

  const attach = () => {
    const [sig, setter] = createSignal<Entry<A, E> | undefined>(readFirst(), { equals: false });
    current = sig;
    setCurrent = setter;
    const unsub = stream.subscribe(() => {
      const next = readFirst();
      runWithOwner(null, () => {
        setCurrent(() => next);
      });
      flush();
    });
    onCleanup(unsub);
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
          return;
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

function bindInput(
  value: MaybeAccessor<string | number | null | undefined>,
  onInput: (value: string, event: Event) => void,
  options?: BindInputOptions,
): readonly AttrDescriptor[] {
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
  checked: MaybeAccessor<boolean>,
  onChange: (checked: boolean, event: Event) => void,
): readonly AttrDescriptor[] {
  return [
    descriptor("attr", "checkbox", "type"),
    descriptor("prop", checked, "checked"),
    descriptor("event", onChange, "change"),
  ];
}

function bindSelect<V extends string = string>(
  value: MaybeAccessor<V>,
  onChange: (value: V, event: Event) => void,
): readonly AttrDescriptor[] {
  return [
    descriptor("prop", value, "value"),
    descriptor("event", (v: unknown, e: Event) => onChange(String(v) as V, e), "change"),
  ];
}

import { createDialog } from "./dialog.js";

const hTarget: Record<string, unknown> = {
  keyedList: createKeyedList,
  list: createList,
  matchEntry,
  matchOne,
  matchError,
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

// ---------------------------------------------------------------------------
// Enhanced createDraft & createTxState (supports table `defaults` & `rules`)
// ---------------------------------------------------------------------------

const FORBIDDEN_DEFAULT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const DEFAULTS_APPLIED_SYMBOL = Symbol.for("uivm.defaultsApplied");

export interface DraftTableLike<Row extends object = any> {
  readonly __ivmTable: {
    readonly name: string;
    readonly keyColumn?: string;
    readonly versionColumn?: string;
    readonly defaultId?: () => string;
    readonly defaults?: Partial<Row> | (() => Partial<Row>);
    readonly rules?: Readonly<Record<string, ((value: any, row: Readonly<Row>) => true | void | string) | undefined>>;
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

export interface TxState {
  readonly pending: Accessor<boolean>;
  readonly pendingCount: Accessor<number>;
  readonly status: Accessor<"idle" | "pending" | "success" | "error">;
  readonly error: Accessor<unknown>;
  readonly errorMessage: Accessor<string | undefined>;
  readonly fieldErrors: Accessor<Readonly<Record<string, string>>>;
  readonly conflict: Accessor<ConflictDetails | undefined>;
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
  setValidationIssues(issues: readonly ValidationIssue[], message?: string): void;
  clear(): void;
  track<T extends { readonly settled: Promise<unknown> }>(
    tx: T,
    meta?: { readonly label?: string },
  ): T;
  insert<Row extends object, T extends { readonly settled: Promise<unknown> }>(
    target: BoundWriteHandleLike<Row, T>,
    row: Partial<Row>,
    meta?: { readonly label?: string },
  ): T | undefined;
  patch<Row extends object, T extends { readonly settled: Promise<unknown> }>(
    target: BoundWriteHandleLike<Row, T>,
    currentRow: Readonly<Row>,
    partial: Partial<Row>,
    meta?: { readonly label?: string; readonly key?: string },
  ): T | undefined;
}

export interface DraftHandle<State extends object> {
  (): Readonly<State>;
  get(): Readonly<State>;
  set(partial: Partial<State>): void;
  reset(overrides?: Partial<State>): void;
  isDirty(): boolean;
  dirtyFields(): readonly (keyof State & string)[];
  setInitial(next: State): void;
  readonly pending: Accessor<boolean>;
  readonly errorMessage: Accessor<string | undefined>;
  error(field: string): string | undefined;
  setValidationIssues(issues: readonly ValidationIssue[], message?: string): void;
  clearErrors(): void;
  field<K extends keyof State & string>(name: K): readonly AttrDescriptor[];
  select<K extends keyof State & string>(name: K): readonly AttrDescriptor[];
  formAttrs(actionUrl: string, onSubmit: (event: SubmitEvent) => void): readonly AttrDescriptor[];
  submit<Row extends object, T extends { readonly settled: Promise<unknown> }>(
    table: DraftTableLike<Row>,
    candidate: Partial<Row>,
    commit: (valid: Row) => T,
    meta?: { readonly label?: string; readonly reset?: Partial<State> | boolean },
  ): T | undefined;
  insert<Row extends object, T extends { readonly settled: Promise<unknown> }>(
    target: BoundWriteHandleLike<Row, T>,
    candidate: Partial<Row>,
    meta?: { readonly label?: string; readonly reset?: Partial<State> | boolean },
  ): T | undefined;
}

function applyStructuralTableDefaults<Row extends object>(
  table: DraftTableLike<Row>,
  partial: Record<string, unknown>,
): Record<string, unknown> {
  const meta = table.__ivmTable;
  const keyColumn = meta.keyColumn ?? "id";
  const out: Record<string, unknown> = {};

  if (meta.defaults !== undefined) {
    const base = typeof meta.defaults === "function" ? meta.defaults() : meta.defaults;
    if (base && typeof base === "object" && !Array.isArray(base)) {
      for (const [k, v] of Object.entries(base as Record<string, unknown>)) {
        if (FORBIDDEN_DEFAULT_KEYS.has(k) || k.startsWith("$")) continue;
        if (v !== undefined) out[k] = v;
      }
    }
  }

  if (partial && typeof partial === "object" && !Array.isArray(partial)) {
    for (const [k, v] of Object.entries(partial)) {
      if (FORBIDDEN_DEFAULT_KEYS.has(k) || k.startsWith("$")) continue;
      if (v !== undefined) out[k] = v;
    }
  }

  const existingKey = out[keyColumn];
  if ((existingKey === undefined || existingKey === null || existingKey === "") && meta.defaultId) {
    out[keyColumn] = meta.defaultId();
  }

  if (meta.versionColumn && out[meta.versionColumn] === undefined) {
    out[meta.versionColumn] = 1;
  }

  Object.defineProperty(out, DEFAULTS_APPLIED_SYMBOL, {
    value: meta.name,
    enumerable: false,
    configurable: true,
  });

  return out;
}

function runEnhancedTableValidation<Row extends object>(
  table: DraftTableLike<Row>,
  candidate: Record<string, unknown>,
):
  | { readonly ok: true; readonly value: Row }
  | { readonly ok: false; readonly issues: readonly ValidationIssue[]; readonly message: string } {
  const meta = table.__ivmTable;
  let working: unknown = candidate;
  const issues: ValidationIssue[] = [];
  const schemaFailedFields = new Set<string>();
  let schemaFailed = false;

  const standard = (meta.schema as { "~standard"?: { validate(v: unknown): any } } | undefined)?.[
    "~standard"
  ];
  if (standard) {
    try {
      const res = standard.validate(working);
      if (res && "issues" in res && res.issues) {
        schemaFailed = true;
        const raw = Array.isArray(res.issues) ? res.issues : [res.issues];
        for (const issue of raw) {
          const message = issue && typeof issue.message === "string" ? issue.message : String(issue);
          const path = Array.isArray(issue?.path)
            ? issue.path
                .map((seg: any) =>
                  seg && typeof seg === "object" && "key" in seg ? String(seg.key) : String(seg),
                )
                .filter(Boolean)
                .join(".")
            : undefined;
          if (path) {
            schemaFailedFields.add(path);
            issues.push({ path, message });
          } else {
            issues.push({ message });
          }
        }
      } else if (res && res.value && typeof res.value === "object") {
        working = res.value;
      }
    } catch (error) {
      schemaFailed = true;
      const message = error instanceof Error ? error.message : String(error);
      issues.push({ message });
    }
  }

  if (meta.rules) {
    const record =
      working && typeof working === "object" && !Array.isArray(working)
        ? (working as Record<string, unknown>)
        : {};
    for (const [fieldName, rule] of Object.entries(meta.rules)) {
      if (typeof rule !== "function") continue;
      try {
        const res = rule(record[fieldName], working as Readonly<Row>);
        if (typeof res === "string" && res.trim().length > 0) {
          issues.push({ path: fieldName, message: res });
        }
      } catch (error) {
        if (!schemaFailedFields.has(fieldName) && !schemaFailed) {
          const message = error instanceof Error ? error.message : String(error);
          issues.push({ path: fieldName, message });
        }
      }
    }
  }

  if (meta.validate) {
    try {
      const outcome = meta.validate(working as Row);
      if (outcome === false) {
        issues.push({ message: `Invalid row for table ${meta.name}` });
      } else if (typeof outcome === "string" && outcome.trim().length > 0) {
        issues.push({ message: outcome });
      } else if (Array.isArray(outcome) && outcome.length > 0) {
        for (const i of outcome as any[]) {
          if (typeof i === "string") issues.push({ message: i });
          else if (i.path) issues.push({ path: String(i.path), message: String(i.message) });
          else issues.push({ message: String(i.message) });
        }
      }
    } catch (error) {
      if (!schemaFailed) {
        const message = error instanceof Error ? error.message : String(error);
        issues.push({ message });
      }
    }
  }

  if (issues.length > 0) {
    return { ok: false, issues, message: issues.map((i) => i.message).join("; ") };
  }

  if (
    working &&
    typeof working === "object" &&
    (candidate as Record<PropertyKey, unknown>)[DEFAULTS_APPLIED_SYMBOL] === meta.name &&
    (working as Record<PropertyKey, unknown>)[DEFAULTS_APPLIED_SYMBOL] !== meta.name
  ) {
    Object.defineProperty(working, DEFAULTS_APPLIED_SYMBOL, {
      value: meta.name,
      enumerable: false,
      configurable: true,
    });
  }

  return { ok: true, value: working as Row };
}

export function createTxState(options: TxStateOptions = {}): TxState {
  const base = _createTxState(options);
  return {
    ...base,
    insert<Row extends object, T extends { readonly settled: Promise<unknown> }>(
      target: BoundWriteHandleLike<Row, T>,
      row: Partial<Row>,
      meta?: { readonly label?: string },
    ): T | undefined {
      const defaulted = applyStructuralTableDefaults(
        target.table,
        row as Record<string, unknown>,
      );
      const check = runEnhancedTableValidation(target.table, defaulted);
      if (!check.ok) {
        base.setValidationIssues(check.issues, check.message);
        return undefined;
      }
      base.clear();
      return base.track(target.insert(check.value), meta);
    },
    patch<Row extends object, T extends { readonly settled: Promise<unknown> }>(
      target: BoundWriteHandleLike<Row, T>,
      currentRow: Readonly<Row>,
      partial: Partial<Row>,
      meta?: { readonly label?: string; readonly key?: string },
    ): T | undefined {
      const merged = { ...currentRow, ...partial } as Record<string, unknown>;
      const check = runEnhancedTableValidation(target.table, merged);
      if (!check.ok) {
        base.setValidationIssues(check.issues, check.message);
        return undefined;
      }
      base.clear();
      const key =
        meta?.key ??
        (target.table.__ivmTable.getKey
          ? String(target.table.__ivmTable.getKey(currentRow as Row))
          : String((currentRow as { id?: unknown }).id ?? ""));
      return base.track(
        target.patch(key, partial),
        meta?.label ? { label: meta.label } : undefined,
      );
    },
  };
}

export function createDraft<State extends object>(
  singleton: DraftSingletonLike<State>,
  options: DraftOptions<State> = {},
): DraftHandle<State> {
  const base = _createDraft(singleton, options);
  const submit = <Row extends object, T extends { readonly settled: Promise<unknown> }>(
    table: DraftTableLike<Row>,
    candidate: Partial<Row>,
    commit: (valid: Row) => T,
    meta?: { readonly label?: string; readonly reset?: Partial<State> | boolean },
  ): T | undefined => {
    const defaulted = applyStructuralTableDefaults(
      table,
      candidate as Record<string, unknown>,
    );
    const check = runEnhancedTableValidation(table, defaulted);
    if (!check.ok) {
      base.setValidationIssues(check.issues, check.message);
      return undefined;
    }
    const passThroughTable: DraftTableLike<Row> = {
      __ivmTable: { name: table.__ivmTable.name },
    };
    return base.submit(passThroughTable as any, check.value, commit, meta);
  };

  return Object.assign((() => base()) as () => Readonly<State>, base, {
    submit,
    insert<Row extends object, T extends { readonly settled: Promise<unknown> }>(
      target: BoundWriteHandleLike<Row, T>,
      candidate: Partial<Row>,
      meta?: { readonly label?: string; readonly reset?: Partial<State> | boolean },
    ): T | undefined {
      return submit(target.table, candidate, (valid) => target.insert(valid), meta);
    },
  }) as DraftHandle<State>;
}
