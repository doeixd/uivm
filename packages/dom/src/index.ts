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
import {
  applyAttrValue,
  applyClassString,
  applyPropValue,
  applyStyleObject,
  camelToKebab,
  classValueToString,
  cleanupDetachedDelegationRoot,
  FORBIDDEN_PROPS,
  formatText,
  getHydrationCursor,
  isDomNode,
  isFn,
  isOnProp,
  isSsrEnv,
  primText,
  PROP_PROP_NAMES,
  serializeSsrChild,
  SSR_FLAG,
  SVG_TAGS,
  withDetachedDelegationRoot,
  withHydrationCursor,
  withSuspendedHydrationCursor,
} from "./template-runtime.js";

export * from "./types.js";
export {
  _$delegateEvent,
  _$escape,
  _$escapeAttr,
  _$hydrateAdopt,
  _$insert,
  _$setAttr,
  _$setClass,
  _$setProp,
  _$setStyle,
  _$setText,
  _$spread,
  _$ssr,
  _$template,
  _$walk,
  adoptTemplateRoot,
  createHtmlTemplate,
  createSsrHtmlChunk,
  delegateEvent,
  escapeHtmlAttr,
  escapeHtmlText,
  getHydrationCursor,
  getTemplateGeneration,
  invalidateTemplateCache,
  isSsrHtmlChunk,
  SSR_TEMPLATE_BRAND,
  WALK_CAPTURE,
  WALK_FIRST,
  WALK_NEXT,
  WALK_PARENT,
  walkTemplateNodes,
  withHydrationCursor,
  type HtmlTemplateFactory,
  type HtmlTemplateOptions,
  type HtmlTemplateWrapper,
  type HydrationCursor,
  type SsrHtmlNode,
} from "./template-runtime.js";
export * from "./ux.js";
export * from "./head.js";
export * from "./hotkeys.js";
export * from "./forms-and-async.js";
export * from "./components-and-templates.js";
export { createDialog } from "./dialog.js";
export { flush, untrack };

export type Html = BaseHtml;

const OWNED = { ownedWrite: true } as any;
const OWNED_RAW = { equals: false, ownedWrite: true } as any;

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

const EVENT_NAMES: Record<string, string> = { DoubleClick: "dblclick", Dblclick: "dblclick" };

function helperDescriptor(name: string, args: ReadonlyArray<unknown>): AttrDescriptor {
  if (name === "Class") return descriptor("class", args.length <= 1 ? args[0] : args);
  if (name === "Style" || name === "Key" || name === "Ref") return descriptor(name.toLowerCase() as any, args[0]);
  if (name === "Attr") return descriptor("attr", args[1], String(args[0] ?? ""));
  if (name.startsWith("On") && name.length > 2) {
    const rest = name.slice(2);
    return descriptor("event", args[0], EVENT_NAMES[rest] ?? rest.toLowerCase());
  }
  if (name.startsWith("Aria") && name.length > 4) return descriptor("attr", args[0], `aria-${name.slice(4).toLowerCase()}`);
  if (name.startsWith("Data") && name.length > 4) return descriptor("attr", args[0], `data-${camelToKebab(name.slice(4))}`);
  const pn = PROP_PROP_NAMES[name.toLowerCase()];
  if (pn) return descriptor("prop", args[0], pn);
  return descriptor("attr", args[0], name === "HtmlFor" ? "for" : camelToKebab(name));
}

const SPECIAL_PROP_ATTRS: Record<string, string> = {
  htmlFor: "for",
  httpEquiv: "http-equiv",
  acceptCharset: "accept-charset",
  xlinkHref: "xlink:href",
};
const KEBAB_SVG_RE = /^(stroke[A-Z]\w*|fill(Opacity|Rule)|clip(Path|Rule)|stop(Color|Opacity)|font(Size|Weight|Family)|textAnchor|dominantBaseline|letterSpacing|vectorEffect|paintOrder|shapeRendering)$/;

function flattenAttrs(attrs: AttrsInput | undefined, out: AttrDescriptor[]): void {
  if (!attrs) return;
  if (Array.isArray(attrs)) for (const item of attrs) flattenAttrs(item as AttrsInput, out);
  else if (isAttrDescriptor(attrs)) out.push(attrs);
}

export const isPropsObject = (v: unknown): v is Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v) || isAttrDescriptor(v) || isDomNode(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
};

const descriptorTier = (d: AttrDescriptor): number =>
  d.kind === "attr"
    ? d.name === "type" ? 0 : d.name === "min" || d.name === "max" || d.name === "step" ? 1 : 2
    : d.kind === "prop" ? 3 : d.kind === "event" ? 4 : d.kind === "ref" ? 5 : 2;

const orderDescriptors = (d: AttrDescriptor[]): AttrDescriptor[] =>
  d.length <= 1 ? d : d.sort((a, b) => descriptorTier(a) - descriptorTier(b));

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
  if (input == null || input === false) return [];
  if (!isPropsObject(input)) {
    const out: AttrDescriptor[] = [];
    flattenAttrs(input as AttrsInput, out);
    return out.length > 1 ? orderDescriptors(out) : out;
  }

  const raw: AttrDescriptor[] = [];
  const owners = new Map<string, string>();
  const reg = (d: AttrDescriptor, src: string, disp?: string) => {
    const k = d.kind;
    if (k === "prop" || k === "attr" || k === "event" || k === "style") {
      const slot = k === "style" ? k : `${k}:${d.name}`;
      const prev = owners.get(slot);
      if (prev) throw new Error(`Conflicting "${disp ?? d.name ?? k}" on <${tag}>: both ${prev} and ${src}.`);
      owners.set(slot, src);
    }
    raw.push(d);
  };

  let bundleType: unknown;
  if (input.attrs != null && input.attrs !== false) {
    const b: AttrDescriptor[] = [];
    flattenAttrs(input.attrs as AttrsInput, b);
    for (const d of b) {
      if (d.kind === "attr" && d.name === "type") bundleType = d.value;
      reg(d, "attrs");
    }
  }

  for (const [key, value] of Object.entries(input)) {
    if (key === "attrs" || key === "bind") continue;
    if (FORBIDDEN_PROPS.has(key)) {
      throw new Error(
        key === "children"
          ? `Invalid prop "children" on <${tag}>: pass children as arguments.`
          : `Forbidden prop "${key}" on <${tag}>: raw HTML props are not supported.`,
      );
    }
    if (value === undefined) continue;
    if (key === "class" || key === "key") {
      raw.push(descriptor(key, value));
    } else if (key === "style") {
      reg(descriptor("style", value), 'prop "style"', "style");
    } else if (key === "ref") {
      if (!isFn(value)) throw new TypeError(`Invalid "ref" on <${tag}>.`);
      raw.push(descriptor("ref", value));
    } else if (isOnProp(key)) {
      if (!isFn(value)) throw new TypeError(`Invalid handler "${key}" on <${tag}>.`);
      const rest = key.slice(2);
      const ev = EVENT_NAMES[rest] ?? rest.toLowerCase();
      reg(descriptor("event", value, ev), `prop "${key}"`, `${ev} (${key})`);
    } else if (key in PROP_PROP_NAMES) {
      const pn = PROP_PROP_NAMES[key]!;
      reg(descriptor("prop", value, pn), `prop "${key}"`, pn);
    } else {
      const an =
        key.startsWith("aria-") || key.startsWith("data-")
          ? key
          : SPECIAL_PROP_ATTRS[key] ?? (!SVG_TAGS.has(tag) ? key.toLowerCase() : key === "tabIndex" ? "tabindex" : KEBAB_SVG_RE.test(key) ? camelToKebab(key) : key);
      reg(descriptor("attr", value, an), `prop "${key}"`, an);
    }
  }

  const bindVal = input.bind;
  if (bindVal !== undefined) {
    if (!isWritableField(bindVal)) throw new TypeError(`Invalid "bind" on <${tag}>: expected WritableField.`);
    let bd: readonly AttrDescriptor[];
    if (tag === "select") bd = bindSelect(bindVal as WritableField<string>);
    else if (tag === "textarea") bd = bindInput(bindVal as WritableField<string>);
    else if (tag === "input") {
      const t = input.type !== undefined ? input.type : bundleType;
      if (typeof t === "function") throw new Error('Cannot use "bind" on <input> with dynamic "type".');
      if (t === "radio") throw new Error('Cannot use "bind" on <input type="radio">.');
      bd = t === "checkbox"
        ? [descriptor("prop", () => (bindVal as WritableField<boolean>).get(), "checked"), descriptor("event", (v: unknown) => (bindVal as WritableField<boolean>).set(Boolean(v)), "change")]
        : bindInput(bindVal as WritableField<string>);
    } else throw new Error(`"bind" not supported on <${tag}>.`);
    for (const d of bd) reg(d, "bind");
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
  if (isSsrEnv()) {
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
  if (isSsrEnv()) return () => {};
  let userCleanup: (() => void) | undefined;
  let disposed = false;
  const runCleanup = () => {
    const c = userCleanup;
    userCleanup = undefined;
    if (isFn(c)) try { c(); } catch {}
  };
  const attach = () => {
    const handler = activeErrorHandler;
    solidOnCleanup(() => ((disposed = true), runCleanup()));
    createEffect(
      () => {
        runCleanup();
        if (disposed) return undefined;
        if (!handler) return fn();
        try { return withErrorHandler(handler, fn); } catch (err) { handler(err); return undefined; }
      },
      (c) => {
        if (disposed) { if (isFn(c)) try { c(); } catch {} return; }
        userCleanup = isFn(c) ? c : undefined;
      },
    );
  };
  if (getOwner()) {
    attach();
    return () => ((disposed = true), runCleanup());
  }
  const disposeRoot = createRoot((d) => (attach(), d));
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

export const hasAccessor = (value: unknown): boolean =>
  isFn(value)
    ? true
    : Array.isArray(value)
      ? value.some(hasAccessor)
      : Boolean(value && typeof value === "object" && !isDomNode(value) && Object.values(value as Record<string, unknown>).some(isFn));

// ---------------------------------------------------------------------------
// Attribute application
// ---------------------------------------------------------------------------

const regCleanup = (node: Node, fn: () => void) => (getOwner() ? solidOnCleanup(fn) : registerUnownedDisposer(node, fn));

function teardownNodes(dispose: () => void, nodes: readonly Node[]): void {
  const expanded = collectExpandedNodes(nodes);
  try { dispose(); } catch {}
  for (const n of expanded) try { n.parentNode?.removeChild(n); } catch {}
}

function applyEvent(el: Element, eventName: string, handler: unknown): void {
  if (!isFn(handler)) return;
  const wrapped = (event: Event) => {
    if (eventName === "input" || eventName === "change") {
      const t = (event.target ?? event.currentTarget) as any;
      handler(t && (t.type === "checkbox" || t.type === "radio") ? Boolean(t.checked) : t?.value, event);
    } else handler(event);
  };
  el.addEventListener(eventName, wrapped);
  regCleanup(el, () => { try { el.removeEventListener(eventName, wrapped); } catch {} });
}

function applyAttrs(
  el: Element,
  attrs: TagAttrsInput<any> | Record<string, unknown> | undefined,
  tag?: string,
): void {
  const descriptors = normalizeAttrsInput(tag ?? el.localName ?? el.tagName.toLowerCase(), attrs);
  if (!descriptors.length) return;
  const classVals: unknown[] = [];
  let classReactive = false;
  const bindOrApply = (v: unknown, fn: (x: any) => void) =>
    isFn(v) ? bindReactive(el, v as () => any, fn) : fn(v);

  for (const d of descriptors) {
    const k = d.kind;
    if (k === "class") {
      classVals.push(d.value);
      if (hasAccessor(d.value)) classReactive = true;
    } else if (k === "style") {
      let prev = new Set<string>();
      bindOrApply(d.value, (next) => { prev = applyStyleObject(el, prev, next); });
    } else if (k === "prop") {
      bindOrApply(d.value, (next) => applyPropValue(el, d.name!, next));
    } else if (k === "attr") {
      bindOrApply(d.value, (next) => applyAttrValue(el, d.name!, next));
    } else if (k === "event") {
      applyEvent(el, d.name!, d.value);
    } else if (k === "ref" && isFn(d.value)) {
      const c = d.value(el);
      if (isFn(c)) regCleanup(el, c);
    }
  }
  if (classVals.length) {
    if (classReactive) bindReactive(el, () => classValueToString(classVals), (s) => applyClassString(el, s));
    else applyClassString(el, classValueToString(classVals));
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
  hydrationRange?: TemplateHydrationRange,
): () => void {
  let nodes: Node[] = [];
  let adopted = false;
  const handler = activeErrorHandler;
  const parentEl = hydrationRange && anchor.parentNode?.nodeType === 1 ? (anchor.parentNode as Element) : null;
  const disposeBranch = runWithOwner(owner, () =>
    createRoot((disposeRoot) => {
      if (hydrationRange && parentEl) {
        withHydrationCursor(
          parentEl,
          (c) => {
            const built = withErrorHandler(handler, build);
            if (isDomNode(built) && built.parentNode === parentEl && !c.mismatched) {
              nodes = [built];
              adopted = true;
            } else {
              nodes = materializeNodes(built);
            }
          },
          hydrationRange.start.nextSibling,
          hydrationRange.end,
        );
      } else {
        nodes = materializeNodes(withErrorHandler(handler, build));
      }
      return disposeRoot;
    }),
  );
  if (hydrationRange) {
    clearHydrationRange(hydrationRange, adopted ? new Set(nodes) : undefined);
  }
  anchorOwnedNodes.set(anchor, nodes);
  if (!adopted) insertAfterAnchor(anchor, nodes);
  return () => {
    if (anchorOwnedNodes.get(anchor) === nodes) anchorOwnedNodes.delete(anchor);
    teardownNodes(disposeBranch, nodes);
    nodes = [];
  };
}

function appendDomChild(parent: Node, child: DomChild): void {
  if (child == null || typeof child === "boolean") return;
  if (typeof child === "string" || typeof child === "number" || typeof child === "bigint") {
    parent.appendChild(document.createTextNode(String(child)));
  } else if (isDomNode(child)) {
    parent.appendChild(child);
    const owned = anchorOwnedNodes.get(child);
    if (owned?.length) for (const n of collectExpandedNodes(owned)) if (isDetachedNode(n)) parent.appendChild(n);
  } else if (Array.isArray(child)) {
    for (const item of child) appendDomChild(parent, item as DomChild);
  } else if (isFn(child)) {
    const fn = child as () => DomChild;
    const textNode = document.createTextNode("");
    parent.appendChild(textNode);
    const owner = getOwner();
    let anchor: Comment | undefined;
    let lastClean: (() => void) | undefined;
    createManagedEffect(textNode, fn, (next: DomChild) => {
      const prim = primText(next);
      if (prim !== undefined && !anchor) {
        if (textNode.data !== prim) textNode.data = prim;
        return;
      }
      if (!anchor) {
        anchor = document.createComment("");
        const disps = unownedDisposers.get(textNode);
        if (disps) {
          unownedDisposers.delete(textNode);
          for (const d of disps) registerUnownedDisposer(anchor, d);
        }
        if (textNode.parentNode) (textNode.parentNode.insertBefore(anchor, textNode), textNode.parentNode.removeChild(textNode));
        else parent.appendChild(anchor);
      }
      lastClean?.();
      lastClean = mountBranch(anchor, owner, () => next);
      return () => (lastClean?.(), (lastClean = undefined));
    });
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
  return withSuspendedHydrationCursor(() => {
    const el = createElementForTag(tag);
    appendDomChild(el, children);
    applyAttrs(el, attrs, tag);
    return el;
  });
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

interface KeyedListHandle {
  readonly el: HTMLElement;
  readonly slotCount: number;
  readonly isDisposed: boolean;
  attachOwner(): void;
  dispose(): void;
}

const mountedLists = new WeakMap<Element, KeyedListHandle>();
const activeLists = new Set<KeyedListHandle>();

function reduceDeltas<A, E>(deltas: readonly Delta<A, E>[]) {
  const ops = new Map<string, { weight: number; entry?: Entry<A, E> }>();
  for (const d of deltas) {
    const key = String(d.path[d.path.length - 1]);
    let op = ops.get(key);
    if (!op) ops.set(key, (op = { weight: 0 }));
    op.weight += d.weight;
    if (d.weight === 1) op.entry = d.value as Entry<A, E>;
  }
  return ops;
}

const sameKeyOrder = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((k, i) => k === b[i]);

function mountKeyedList<A, E>(
  el: HTMLElement,
  stream: LiveStream<A, E>,
  options: KeyedListOptions<A, E, any>,
  loadingSource?: LiveValueLike<boolean>,
  anchor?: Comment,
): KeyedListHandle {
  const slots = new Map<string, Slot<A, E>>();
  const owner = getOwner();
  const errorHandler = activeErrorHandler;
  let unsub: (() => void) | undefined;
  let unsubLoad: (() => void) | undefined;
  let disposed = false;
  let owned = false;
  let lastOrder: string[] = [];
  let lastVer: number | undefined;
  let emptyClean: (() => void) | undefined;
  let emptyMode = 0;

  const createSlot = (key: string, init: Entry<A, E>) => {
    let setEntry!: Setter<Entry<A, E>>;
    let nodes: Node[] = [];
    const disposeSlot = runWithOwner(owner, () =>
      createRoot((d) => {
        const [entry, setter] = createSignal<Entry<A, E>>(init, { equals: false });
        setEntry = setter;
        const built = withErrorHandler(errorHandler, () => options.render(entry, key));
        nodes = isDomNode(built) && built.parentNode === el ? [built] : materializeNodes(built);
        return d;
      }),
    );
    slots.set(key, { key, setEntry, dispose: disposeSlot, nodes });
  };

  const syncEmpty = () => {
    if (disposed || (!options.empty && !options.loading)) return;
    const mode = slots.size > 0 ? 0 : options.loading && loadingSource && untrack(() => loadingSource.get()) ? 1 : options.empty ? 2 : 0;
    if (mode === emptyMode) return;
    const prev = emptyClean;
    emptyClean = undefined;
    prev?.();
    emptyMode = mode;
    if (!mode) return;
    const fb = mode === 1 ? options.loading! : options.empty!;
    if (anchor) { emptyClean = mountBranch(anchor, owner, fb); return; }
    let nodes: Node[] = [];
    const d = runWithOwner(owner, () => createRoot((dr) => ((nodes = materializeNodes(fb())), dr)));
    for (const n of nodes) el.appendChild(n);
    emptyClean = () => (teardownNodes(d, nodes), (nodes = []));
  };

  const desiredKeys = (): string[] => {
    const keys = [...stream.keys()];
    const seen = new Set(keys);
    for (const k of slots.keys()) if (!seen.has(k)) (seen.add(k), keys.push(k));
    return keys;
  };

  const syncOrder = (keys: string[]) => {
    if (disposed) return;
    lastOrder = keys;
    if (anchor) {
      const list: RangeSlot[] = [];
      for (const k of keys) { const s = slots.get(k); if (s) list.push(s); }
      return syncRangeOrder(anchor, list);
    }
    let cursor: Node | null = el.firstChild;
    for (const k of keys) {
      const s = slots.get(k);
      if (!s) continue;
      for (const n of collectExpandedNodes(s.nodes)) {
        if (n === cursor) cursor = cursor.nextSibling;
        else el.insertBefore(n, cursor);
      }
    }
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (anchor) anchorOwnedNodes.delete(anchor);
    else (mountedLists.delete(el), activeLists.delete(handle));
    tryCall(unsub);
    tryCall(unsubLoad);
    unsub = unsubLoad = undefined;
    emptyMode = 0;
    const ec = emptyClean;
    emptyClean = undefined;
    ec?.();
    const list = [...slots.values()];
    slots.clear();
    for (const s of list) teardownNodes(s.dispose, s.nodes);
    if (options.disposeStream !== false) tryCall(() => stream.dispose?.());
  };

  const handle: KeyedListHandle = {
    el,
    get slotCount() { return slots.size; },
    get isDisposed() { return disposed; },
    attachOwner() { if (!owned && getOwner()) ((owned = true), onCleanup(dispose)); },
    dispose,
  };

  if (!anchor) (mountedLists.set(el, handle), activeLists.add(handle));
  if (owner) ((owned = true), onCleanup(dispose));
  try {
    unsub = stream.subscribe((deltas) => {
      if (disposed) return;
      let changed = false;
      for (const [k, op] of reduceDeltas(deltas)) {
        const ex = slots.get(k);
        if (op.weight >= 0 && op.entry !== undefined) {
          if (ex) runWithOwner(null, () => ex.setEntry(() => op.entry!));
          else ((changed = true), createSlot(k, op.entry));
        } else if (op.weight < 0 && ex) {
          changed = true;
          slots.delete(k);
          teardownNodes(ex.dispose, ex.nodes);
        }
      }
      syncEmpty();
      const ver = (stream as { orderVersion?: () => number }).orderVersion?.();
      if (!changed && ver !== undefined && ver === lastVer) return flush();
      lastVer = ver;
      const nextKeys = desiredKeys();
      if (changed || !sameKeyOrder(lastOrder, nextKeys)) syncOrder(nextKeys);
      else lastOrder = nextKeys;
      flush();
    });
    if (loadingSource && options.loading) {
      unsubLoad = loadingSource.subscribe(() => {
        if (disposed) return;
        syncEmpty();
        if (unmountDepth === 0 && getOwner() === null) flush();
      });
    }
    untrack(() => {
      for (const k of stream.keys()) {
        const e = stream.get(k);
        if (e !== undefined) createSlot(k, e);
      }
      lastVer = (stream as { orderVersion?: () => number }).orderVersion?.();
      syncOrder(desiredKeys());
      syncEmpty();
    });
  } catch (err) {
    dispose();
    throw err;
  }
  return handle;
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
  Boolean(v && typeof v === "object" && isFn((v as any).subscribeChanges) && isFn((v as any).entries) && isFn((v as any).keys) && isFn((v as any).get));
const unsubSub = (s: unknown) => {
  try {
    if (isFn(s)) s();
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
    sL: new Set(), lL: new Set(), rL: new Map(), ver: 0, loading: collLoading(c), subC: undefined, subS: undefined,
    on() {
      if (this.subC) return;
      if (c.status === "idle") c.startSyncImmediate?.();
      this.loading = collLoading(c);
      this.subC = c.subscribeChanges((changes) => {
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
            if (raw !== undefined) deltas.push({ path: [k], value: AsyncResult.success(cleanCollRow(raw), { waiting: false }) as Entry<A, unknown>, weight: 1, clock: ZERO_CLK });
          }
        }
        if (deltas.length && this.sL.size) for (const l of [...this.sL]) l(deltas);
        if (this.rL.size) for (const k of keys) { const ls = this.rL.get(k); if (ls) for (const l of [...ls]) l(); }
      }, { includeInitialState: false });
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
  const toE = (r: A) => AsyncResult.success(cleanCollRow(r), { waiting: false }) as Entry<A, unknown>;
  return {
    keys: () => [...c.keys()].map((k) => encKey(k as string | number)),
    get: (k) => { const r = c.get(decKey(k)); return r === undefined ? undefined : toE(r); },
    entries: () => new Map([...c.entries()].map(([k, r]) => [encKey(k as string | number), toE(r)])),
    subscribe: (l) => (a.sL.add(l), a.on(), () => (a.sL.delete(l), a.off())),
    orderVersion: () => a.ver,
    dispose() {},
  } as LiveStream<A, unknown>;
}

function resolveStream<A, E>(source: StreamOrView<A, E>): LiveStream<A, E> {
  const u = isFn(source) ? untrack(source) : source;
  if (isCollOpts(u)) throw new Error("Pass a resolved Collection, not a CollectionOptions descriptor.");
  if ("rows" in u && isFn(u.rows?.subscribe)) return u.rows;
  if ("stream" in u && isFn(u.stream?.subscribe)) return u.stream;
  if (isCollLike(u)) return adaptCollStream(u) as LiveStream<A, E>;
  return u as LiveStream<A, E>;
}

function resolveLoadingSource<A, E>(source: StreamOrView<A, E>): LiveValueLike<boolean> | undefined {
  const u = isFn(source) ? untrack(source) : source;
  const c = (u as { loading?: unknown } | undefined)?.loading as any;
  if (c && isFn(c.get) && isFn(c.subscribe)) return c as LiveValueLike<boolean>;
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
  if (isCollOpts(source)) throw new Error("row(): pass a resolved Collection, not CollectionOptions.");
  const readKey: Accessor<TKey | undefined> =
    typeof keyOrAccessor === "function" ? (keyOrAccessor as Accessor<TKey | undefined>) : () => keyOrAccessor;
  const [rev, setRev] = createSignal(0);
  let disposed = false;
  let activeKey: string | undefined;
  let detachKey: (() => void) | undefined;

  const bump = () => {
    if (disposed) return;
    if (unmountDepth > 0) scheduleBridgeWrite(() => !disposed && setRev((n) => n + 1));
    else (runWithOwner(null, () => setRev((n) => n + 1)), flush());
  };

  const isColl = isCollLike(source);
  const collAdapter = isColl ? getCollAdapter(source) : undefined;
  const stream = isColl ? undefined : resolveStream(source as StreamOrView<A, any>);
  const loadingSource = isColl ? undefined : resolveLoadingSource(source as StreamOrView<A, any>);

  const attach = (k: TKey | undefined) => {
    const nextKey = k == null ? undefined : isColl ? encKey(k) : String(k);
    if (nextKey === activeKey) return;
    detachKey?.();
    detachKey = undefined;
    activeKey = undefined;
    if (nextKey === undefined || disposed) return;
    activeKey = nextKey;
    if (collAdapter) {
      let ls = collAdapter.rL.get(nextKey);
      if (!ls) collAdapter.rL.set(nextKey, (ls = new Set()));
      ls.add(bump);
      collAdapter.on();
      detachKey = () => {
        ls!.delete(bump);
        if (!ls!.size) collAdapter.rL.delete(nextKey);
        collAdapter.off();
      };
    } else {
      const u1 = stream!.subscribe((deltas) => {
        for (const d of deltas) if (d.path[d.path.length - 1] === nextKey) return bump();
      });
      const u2 = loadingSource?.subscribe(bump);
      detachKey = () => (u1(), u2?.());
    }
  };

  let effDispose: (() => void) | undefined;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    detachKey?.();
    detachKey = undefined;
    activeKey = undefined;
    effDispose?.();
    effDispose = undefined;
  };

  if (!isSsrEnv()) {
    if (isFn(keyOrAccessor)) {
      attach(untrack(readKey));
      if (getOwner()) (runDomEffect(readKey, attach), solidOnCleanup(dispose));
      else effDispose = createRoot((d) => (runDomEffect(readKey, attach), d));
    } else {
      attach(keyOrAccessor);
      if (getOwner()) solidOnCleanup(dispose);
    }
  }

  const readEntry = (): Entry<A, any> | undefined => {
    rev();
    const k = readKey();
    if (k == null) return undefined;
    if (isColl) {
      const r = source.get(k);
      if (r !== undefined) return AsyncResult.success(cleanCollRow(r), { waiting: false }) as Entry<A, any>;
      return collLoading(source) ? (AsyncResult.initial(true) as Entry<A, any>) : undefined;
    }
    const found = stream!.get(String(k));
    return found !== undefined ? found : loadingSource?.get() ? (AsyncResult.initial(true) as Entry<A, any>) : undefined;
  };
  const readVal = (): A | undefined => {
    const e = readEntry();
    return e && AsyncResult.isSuccess(e) ? e.value : undefined;
  };
  return Object.assign(readVal, {
    value: readVal,
    entry: readEntry,
    exists: () => readVal() !== undefined,
    loading: () => (rev(), isColl ? collLoading(source) : Boolean(loadingSource?.get())),
    dispose,
  }) as RowLens<A, any>;
}

function createKeyedList<A, E, TTag extends keyof HTMLElementTagNameMap = "div">(
  stream: StreamOrView<A, E>,
  options: KeyedListOptions<A, E, TTag>,
): HTMLElementTagNameMap[TTag] {
  const tag = (options.tag ?? "div") as string;
  const c = getHydrationCursor();
  const n = c?.next;
  const adopted = Boolean(n && n !== c!.endBoundary && n.nodeType === 1 && ((n as Element).localName || (n as Element).tagName).toLowerCase() === tag.toLowerCase());
  const el = (adopted ? ((c!.next = n!.nextSibling), (c!.adoptedAny = true), n) : document.createElement(tag)) as HTMLElementTagNameMap[TTag] & HTMLElement;
  withSuspendedHydrationCursor(() => applyAttrs(el, options.attrs, tag));
  const mountList = () => mountKeyedList(el, resolveStream(stream), options as KeyedListOptions<A, E, any>, resolveLoadingSource(stream));
  if (adopted) {
    withHydrationCursor(el, (cc) => {
      mountList();
      for (let rem = cc.next; rem && rem !== cc.endBoundary; ) {
        const next = rem.nextSibling;
        if (!mountedLists.has(rem as Element) && rem.parentNode === el) el.removeChild(rem);
        rem = next;
      }
    });
  } else withSuspendedHydrationCursor(mountList);
  return el;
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
  Boolean(v && typeof v === "object" && isFn((v as any).subscribe) && isFn((v as any).keys));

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

function makeRecordProjection<T>(
  initial: Record<string, unknown>,
  readNext: () => unknown,
): Accessor<T> {
  const store = createProjection<Record<string, unknown>>((draft) => {
    const next = readNext();
    if (!isPlainRecord(next)) return;
    for (const k of Object.keys(draft)) if (!(k in next)) delete draft[k];
    for (const [k, v] of Object.entries(next)) {
      const s = sanitizeRowField(v);
      if (!Object.is(draft[k], s)) draft[k] = s;
    }
  }, shallowSeedRecord(initial));
  return () => store as unknown as T;
}

function createSuccessAccessor<A, E>(entry: Accessor<Entry<A, E>>): Accessor<A> {
  const initial = untrack(() => (entry() as { value: A }).value);
  if (isPlainRecord(initial)) {
    return makeRecordProjection<A>(initial, () => {
      const c = entry();
      return c._tag === "Success" ? (c as { value: unknown }).value : undefined;
    });
  }
  return createMemo<A>((prev) => {
    const current = entry();
    return current._tag === "Success" ? (current as { value: A }).value : (prev as A);
  });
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
        return options.onSuccess(createSuccessAccessor(entry), entry);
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

export const isShowTruthy = <T>(v: T | null | undefined | false | ""): v is NonNullable<T> =>
  v != null && v !== false && v !== "";

export function mountChildAtAnchor(
  anchor: Comment,
  read: () => DomChild,
  hydrationRange?: TemplateHydrationRange,
): void {
  let pending = hydrationRange;
  attachOwned(anchor, () => {
    const owner = getOwner();
    let clean: (() => void) | undefined;
    let dead = false;
    solidOnCleanup(() => ((dead = true), clean?.(), (clean = undefined)));
    runDomEffect(
      () => {
        const r = pending;
        pending = undefined;
        let val!: DomChild;
        if (r && anchor.parentNode?.nodeType === 1) {
          withHydrationCursor(anchor.parentNode as Element, () => { val = read(); }, r.start.nextSibling, r.end);
        } else {
          val = read();
        }
        return { val, r };
      },
      ({ val, r }) => {
        if (dead) return;
        clean?.();
        clean = mountBranch(anchor, owner, () => val, r);
      },
    );
  });
}

function mountSsrBranch(anchor: Comment, build: () => DomChild): Comment {
  regCleanup(anchor, mountBranch(anchor, getOwner(), build));
  return anchor;
}

function writeLiveSig<T>(set: Setter<T>, val: T, isDead: () => boolean): void {
  if (unmountDepth > 0) scheduleBridgeWrite(() => !isDead() && set((() => val) as any));
  else runWithOwner(null, () => !isDead() && set((() => val) as any));
}

export function mountShowAtAnchor<T>(
  anchor: Comment,
  condition: Accessor<T | null | undefined | false | "">,
  render: (value: any) => DomChild,
  fallback?: () => DomChild,
  keyed = false,
  hydrationRange?: TemplateHydrationRange,
): void {
  attachOwned(anchor, () => {
    const owner = getOwner();
    const init = untrack(condition);
    const [cur, setCur] = createSignal<any>(isShowTruthy(init) ? init : undefined, { equals: Object.is, ownedWrite: true } as any);
    let mode = 0; // 0=none, 1=truthy, 2=fallback
    let lastKeyed: unknown;
    let clean: (() => void) | undefined;
    let dead = false;
    let pending = hydrationRange;
    const clear = () => (clean?.(), (clean = undefined));
    solidOnCleanup(() => ((dead = true), clear()));

    runDomEffect(condition, (next) => {
      if (dead) return;
      const r = pending;
      pending = undefined;
      if (isShowTruthy(next)) {
        if (keyed) {
          if (mode === 1 && Object.is(lastKeyed, next)) return;
          lastKeyed = next;
          clear();
          mode = 1;
          clean = mountBranch(anchor, owner, () => render(next), r);
          return;
        }
        writeLiveSig(setCur, next, () => dead);
        if (mode === 1) return;
        clear();
        mode = 1;
        clean = mountBranch(anchor, owner, () => render(cur), r);
      } else if (mode !== 2) {
        lastKeyed = undefined;
        clear();
        mode = 2;
        clean = fallback
          ? mountBranch(anchor, owner, fallback, r)
          : (r && clearHydrationRange(r), undefined);
      }
    });
  });
}

function show<T>(
  conditionOrOpts: Accessor<T | null | undefined | false | ""> | ShowKeyedOptions<T> | ShowRetainedOptions<T>,
  maybeRender?: (value: Accessor<NonNullable<T>>) => DomChild,
  maybeFallback?: () => DomChild,
): Comment {
  const isObj = typeof conditionOrOpts === "object" && conditionOrOpts !== null && "when" in conditionOrOpts;
  const condition = isObj ? conditionOrOpts.when : (conditionOrOpts as Accessor<T | null | undefined | false | "">);
  const keyed = isObj && conditionOrOpts.keyed === true;
  const render = (isObj ? conditionOrOpts.render : maybeRender!) as (v: any) => DomChild;
  const fallback = isObj ? conditionOrOpts.fallback : maybeFallback;
  const anchor = document.createComment("");
  if (isSsrEnv()) {
    const init = untrack(condition);
    if (isShowTruthy(init)) return mountSsrBranch(anchor, () => render(keyed ? init : () => init));
    return fallback ? mountSsrBranch(anchor, fallback) : anchor;
  }
  mountShowAtAnchor(anchor, condition, render, fallback, keyed);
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
  teardownNodes(slot.dispose, slot.nodes);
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
    if (prev.nextSibling !== node) parent.insertBefore(node, prev.nextSibling);
    prev = node;
  }
  if (focused && typeof (focused as HTMLElement).focus === "function" && focused !== document.activeElement && parent.contains(focused)) {
    try { (focused as HTMLElement).focus(); } catch {}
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

const isCompiledTemplateFn = (v: unknown): v is ((props: any) => Node) & { readonly isTemplate: true } =>
  isFn(v) && (v as { isTemplate?: unknown }).isTemplate === true;

const resolveArrayMode = (keyed: unknown): "value" | "custom" | "index" =>
  keyed === false ? "index" : isFn(keyed) ? "custom" : "value";

const resolveTpl = (v: any): (((p: any) => Node) & { readonly isTemplate: true }) | undefined =>
  isCompiledTemplateFn(v) ? v : isCompiledTemplateFn(v?.template) ? v.template : isCompiledTemplateFn(v?.render) ? v.render : undefined;

const invokeEntryRender = (
  entry: Accessor<Entry<any, any>>,
  onSuccess: (val: Accessor<any>, res: Accessor<Entry<any, any>>) => DomChild,
  onInitial?: (res: Accessor<Entry<any, any>>) => DomChild,
  onFailure?: (cause: Accessor<any>, res: Accessor<Entry<any, any>>) => DomChild,
): DomChild =>
  !onInitial && !onFailure && untrack(entry)?._tag === "Success"
    ? onSuccess(createSuccessAccessor(entry), entry)
    : matchEntry(entry, { onInitial, onFailure, onSuccess });

function createFor(source: any, second: any): any {
  const unSrc = typeof source === "function" ? untrack(source) : source;
  const isLive =
    isLiveSourceFor(source) ||
    (typeof source === "function" &&
      (isLiveSourceFor(unSrc) ||
        (second && typeof second === "object" && ("itemTag" in second || "itemAttrs" in second || "onFailure" in second || "onInitial" in second || "empty" in second || "loading" in second))));

  if (isLive) {
    const o = second as any;
    const isNat = isCollLike(unSrc);
    const tpl = resolveTpl(o);
    const itemTag = (o.itemTag ?? "div") as string;
    return createKeyedList(source, {
      tag: o.tag ?? "div",
      attrs: o.attrs,
      loading: o.loading,
      empty: o.empty,
      disposeStream: o.disposeStream,
      render: (entry, ek) => {
        const pk = isNat ? decKey(ek) : ek;
        if (tpl) return invokeEntryRender(entry, (v, r) => tpl(o.mapProps ? o.mapProps(v, pk, r) : v), o.onInitial, o.onFailure);
        const el = document.createElement(itemTag);
        appendDomChild(el, matchEntry(entry, { onInitial: o.onInitial, onFailure: o.onFailure, onSuccess: (v, r) => o.render(v, pk, r) }));
        if (o.itemAttrs) applyAttrs(el, o.itemAttrs(pk), itemTag);
        return el;
      },
    });
  }

  const readItems: Accessor<readonly any[]> =
    typeof source === "function" ? () => { const v = source(); return Array.isArray(v) ? v : []; } : () => (Array.isArray(source) ? source : []);
  const isFn = typeof second === "function";
  const mode = isFn ? "value" : resolveArrayMode(second.keyed);
  const keyFn = !isFn && typeof second.keyed === "function" ? second.keyed : undefined;
  const tpl = resolveTpl(second);
  const renderFn: (...args: any[]) => DomChild = tpl
    ? (it: any, i: any) => tpl(!isFn && second.mapProps ? second.mapProps(it, i) : it)
    : isFn ? second : second.render;
  const fallback: (() => DomChild) | undefined = isFn ? undefined : second.fallback;

  const anchor = document.createComment("");
  if (isSsrEnv()) {
    const items = untrack(readItems);
    return !items.length
      ? fallback ? mountSsrBranch(anchor, fallback) : anchor
      : mountSsrBranch(anchor, () => items.map((it, i) => renderFn(mode === "value" ? it : () => it, mode === "index" ? i : () => i)));
  }
  attachArrayForAtAnchor(anchor, readItems, mode, keyFn, renderFn, fallback);
  return anchor;
}

function attachArrayForAtAnchor(
  anchor: Comment,
  readItems: Accessor<readonly any[]>,
  mode: "value" | "custom" | "index",
  keyFn: ((item: any) => any) | undefined,
  renderFn: (...args: any[]) => DomChild,
  fallback?: () => DomChild,
  hydrationRange?: TemplateHydrationRange,
): void {
  attachOwned(anchor, () => {
    const owner = getOwner();
    let activeSlots: RangeSlot[] = [];
    let fbClean: (() => void) | undefined;
    let dead = false;
    let pendingRange = hydrationRange;
    const clearFb = () => (fbClean?.(), (fbClean = undefined));
    const clearSlots = () => {
      for (const s of activeSlots) disposeRangeSlot(s);
      activeSlots = [];
      anchorOwnedNodes.delete(anchor);
    };
    solidOnCleanup(() => ((dead = true), clearFb(), clearSlots()));

    runDomEffect(readItems, (items) => {
      if (dead) return;
      const range = pendingRange;
      pendingRange = undefined;
      if (!items.length) {
        clearSlots();
        if (range) clearHydrationRange(range);
        if (fallback && !fbClean) fbClean = mountBranch(anchor, owner, fallback);
        return;
      }
      clearFb();

      const oldByKey = new Map<unknown, RangeSlot[]>();
      for (const s of activeSlots) {
        let b = oldByKey.get(s.key);
        if (!b) oldByKey.set(s.key, (b = []));
        b.push(s);
      }

      const parentEl = range && anchor.parentNode?.nodeType === 1 ? (anchor.parentNode as Element) : null;
      const adopted = new Set<Node>();
      const nextSlots: RangeSlot[] = [];

      const buildAll = () => {
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          const slotKey = mode === "index" ? i : mode === "custom" ? keyFn!(item) : item;
          const ex = oldByKey.get(slotKey)?.shift();
          if (ex) {
            if (ex.setItem) runWithOwner(null, () => ex.setItem!(() => item));
            if (ex.setIndex) runWithOwner(null, () => ex.setIndex!(i));
            nextSlots.push(ex);
            continue;
          }
          let nodes: Node[] = [];
          let setItem: Setter<any> | undefined;
          let setIndex: Setter<number> | undefined;
          const dispose = runWithOwner(owner, () =>
            createRoot((d) => {
              let a0: any = item;
              let a1: any = i;
              if (mode !== "value") ([a0, setItem] = createSignal<any>(item, OWNED_RAW));
              if (mode !== "index") ([a1, setIndex] = createSignal(i, OWNED));
              const child = untrack(() => renderFn(a0, a1));
              if (parentEl && isDomNode(child) && child.parentNode === parentEl) ((nodes = [child]), adopted.add(child));
              else nodes = materializeNodes(child);
              return d;
            }),
          );
          nextSlots.push({ key: slotKey, nodes, dispose, setItem, setIndex });
        }
      };

      if (range && parentEl) {
        withHydrationCursor(parentEl, buildAll, range.start.nextSibling, range.end);
        clearHydrationRange(range, adopted);
      } else buildAll();

      for (const b of oldByKey.values()) for (const s of b) disposeRangeSlot(s);
      syncRangeOrder(anchor, (activeSlots = nextSlots));
    });
  });
}

function createRepeat(countOrOpts: number | Accessor<number> | RepeatOptions, maybeRender?: (i: number) => DomChild): Comment {
  const isObj = typeof countOrOpts === "object" && countOrOpts !== null && "count" in countOrOpts;
  const rawC = isObj ? countOrOpts.count : countOrOpts;
  const rawF = isObj ? countOrOpts.from : 0;
  const renderFn = isObj ? countOrOpts.render : maybeRender!;
  const fb = isObj ? countOrOpts.fallback : undefined;
  return createFor(
    () => {
      const n = typeof rawC === "function" ? rawC() : rawC;
      const c = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
      const f = typeof rawF === "function" ? rawF() : (rawF ?? 0);
      const start = Number.isFinite(f) ? Math.floor(f) : 0;
      return Array.from({ length: c }, (_, i) => start + i);
    },
    { render: (idx: number) => renderFn(idx), ...(fb ? { fallback: fb } : {}) },
  );
}

function mountReactiveKeyedBranch(
  anchor: Comment,
  read: () => readonly [unknown, unknown],
  renderForKey: (key: unknown, cur: Accessor<any>) => (() => DomChild) | undefined,
): void {
  attachOwned(anchor, () => {
    const owner = getOwner();
    const [cur, setCur] = createSignal<any>(undefined, OWNED_RAW);
    let activeKey: unknown = Symbol();
    let clean: (() => void) | undefined;
    let dead = false;
    solidOnCleanup(() => ((dead = true), clean?.(), (clean = undefined)));
    runDomEffect(read, ([k, val]) => {
      if (dead) return;
      writeLiveSig(setCur, val, () => dead);
      if (Object.is(k, activeKey)) return;
      activeKey = k;
      clean?.();
      const fn = renderForKey(k, cur);
      clean = fn ? mountBranch(anchor, owner, fn) : undefined;
    });
  });
}

function createSwitch(first: any, second?: any, third?: any): Comment {
  const anchor = document.createComment("");
  if (Array.isArray(first)) {
    const branches = first as readonly SwitchMatchBranch<any>[];
    const fb = second as (() => DomChild) | undefined;
    const find = (): readonly [number, unknown] => {
      for (let i = 0; i < branches.length; i++) { const v = branches[i]!.when(); if (Boolean(v)) return [i, v]; }
      return [-1, undefined];
    };
    if (isSsrEnv()) {
      const [idx, val] = untrack(find);
      const fn = idx >= 0 ? () => branches[idx]!.render(() => val as any) : fb;
      return fn ? mountSsrBranch(anchor, fn) : anchor;
    }
    mountReactiveKeyedBranch(anchor, find, (k, cur) => ((k as number) >= 0 ? () => branches[k as number]!.render(cur) : fb));
    return anchor;
  }
  const disc = first as Accessor<string | number>;
  const cases = second as Record<string | number, (() => DomChild) | undefined>;
  const fb = third as (() => DomChild) | undefined;
  const pick = (k: string | number) => (Object.prototype.hasOwnProperty.call(cases, k) ? cases[k] : fb);
  if (isSsrEnv()) {
    const fn = pick(untrack(disc));
    return fn ? mountSsrBranch(anchor, fn) : anchor;
  }
  createBranchEffect(anchor, disc, (k: string | number) => pick(k)?.());
  return anchor;
}

function createMatchTag<U extends { readonly _tag: string }>(
  valueAccessor: Accessor<U>,
  handlers: Partial<Record<string, (value: Accessor<any>) => DomChild>>,
  fallback?: (value: Accessor<U>) => DomChild,
): Comment {
  const anchor = document.createComment("");
  const fb = fallback ?? handlers._;
  const pick = (t: string | undefined) => (t && t !== "_" && Object.prototype.hasOwnProperty.call(handlers, t) ? handlers[t] : fb);
  if (isSsrEnv()) {
    const init = untrack(valueAccessor);
    const fn = pick(init?._tag);
    return fn ? mountSsrBranch(anchor, () => fn(() => init)) : anchor;
  }
  mountReactiveKeyedBranch(
    anchor,
    () => { const v = valueAccessor(); return [v?._tag, v]; },
    (t, cur) => { const fn = pick(t as string | undefined); return fn ? () => fn(cur) : undefined; },
  );
  return anchor;
}

// ---------------------------------------------------------------------------
// Internal structural-anchor helpers shared with Template Engine v2
// ---------------------------------------------------------------------------

export interface TemplateHydrationRange {
  readonly start: Comment;
  end: Comment | null;
}

function clearHydrationRange(range: TemplateHydrationRange, keep?: ReadonlySet<Node>): void {
  const parent = range.start.parentNode;
  if (!parent) return;
  let cur = range.start.nextSibling;
  while (cur && cur !== range.end) {
    const next = cur.nextSibling;
    if (!keep || !keep.has(cur)) parent.removeChild(cur);
    cur = next;
  }
  if (range.end && range.end.parentNode === parent) {
    parent.removeChild(range.end);
    range.end = null;
  }
}

export interface TemplateForAnchorOptions {
  readonly render: ((item: any, keyOrIndex: any, props: any) => DomChild) | ((props: any) => Node);
  readonly mapProps?: (item: any, keyOrIndex: any, props: any) => any;
  readonly empty?: (props: any) => DomChild;
  readonly loading?: (props: any) => DomChild;
  readonly keyed?: ((item: any) => string | number) | boolean;
  readonly disposeStream?: boolean;
}

const invokeForAnchorRender = (opts: TemplateForAnchorOptions, item: any, k: any, props: any): DomChild =>
  isCompiledTemplateFn(opts.render)
    ? opts.render(opts.mapProps ? opts.mapProps(item, k, props) : item)
    : (opts.render as (a: any, b: any, c: any) => DomChild)(item, k, props);

export function serializeTemplateForSsr(source: unknown, opts: TemplateForAnchorOptions, props: any): string {
  if (isLiveSourceFor(source)) {
    const s = resolveStream(source as StreamOrView<any, any>);
    const isNat = isCollLike(source);
    const keys = [...s.keys()];
    if (!keys.length) return opts.empty ? serializeSsrChild(opts.empty(props)) : "";
    return keys.map((k) => {
      const e = s.get(k);
      return e && AsyncResult.isSuccess(e) ? serializeSsrChild(invokeForAnchorRender(opts, () => e.value, isNat ? decKey(k) : k, props)) : "";
    }).join("");
  }
  const arr = Array.isArray(source) ? source : [];
  if (!arr.length) return opts.empty ? serializeSsrChild(opts.empty(props)) : "";
  const m = resolveArrayMode(opts.keyed);
  return arr.map((it, i) =>
    serializeSsrChild(invokeForAnchorRender(opts, m === "value" ? it : () => it, m === "index" ? i : () => i, props)),
  ).join("");
}

export function mountTemplateForAnchor(
  anchor: Comment,
  sourceFn: () => any,
  opts: TemplateForAnchorOptions,
  props: any,
  hydrationRange?: TemplateHydrationRange,
): void {
  const initSrc = untrack(sourceFn);
  if (isLiveSourceFor(initSrc)) {
    attachOwned(anchor, () => {
      const isNat = isCollLike(initSrc);
      const pEl = (anchor.parentNode?.nodeType === 1 ? anchor.parentNode : document.createElement("div")) as HTMLElement;
      const mountLive = () =>
        mountKeyedList(
          pEl,
          resolveStream(initSrc as StreamOrView<any, any>),
          {
            disposeStream: opts.disposeStream === true,
            empty: opts.empty ? () => opts.empty!(props) : undefined,
            loading: opts.loading ? () => opts.loading!(props) : undefined,
            render: (entry, ek) => invokeEntryRender(entry, (v) => invokeForAnchorRender(opts, v, isNat ? decKey(ek) : ek, props)),
          },
          resolveLoadingSource(initSrc as StreamOrView<any, any>),
          anchor,
        );
      if (hydrationRange && anchor.parentNode?.nodeType === 1) {
        withHydrationCursor(pEl, mountLive, hydrationRange.start.nextSibling, hydrationRange.end);
        clearHydrationRange(hydrationRange, new Set(anchorOwnedNodes.get(anchor) ?? []));
      } else mountLive();
    });
    return;
  }
  attachArrayForAtAnchor(
    anchor,
    () => { const v = sourceFn(); return Array.isArray(v) ? v : []; },
    resolveArrayMode(opts.keyed),
    typeof opts.keyed === "function" ? opts.keyed : undefined,
    (it: any, idx: any) => invokeForAnchorRender(opts, it, idx, props),
    opts.empty ? () => opts.empty!(props) : undefined,
    hydrationRange,
  );
}

function createText(value: unknown): Text {
  if (isFn(value)) {
    const node = document.createTextNode("");
    bindReactive(node, value as () => unknown, (next) => {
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

function matchOne<A, E = unknown>(source: StreamOrView<A, E>, options: MatchOneOptions<A, E>): Node {
  const stream = resolveStream(source);
  const loadingSource = resolveLoadingSource(source);
  const explicitKey = options.key !== undefined ? encKey(options.key) : undefined;
  const readFirst = (): Entry<A, E> | undefined => {
    const k = explicitKey ?? stream.keys()[0];
    const found = k !== undefined ? stream.get(k) : undefined;
    return found !== undefined ? found : loadingSource?.get() ? (AsyncResult.initial(true) as Entry<A, E>) : undefined;
  };
  const anchor = document.createComment("");
  attachOwned(anchor, () => {
    const [cur, setCur] = createSignal<Entry<A, E> | undefined>(readFirst(), { equals: false });
    const sync = () => {
      const next = readFirst();
      runWithOwner(null, () => setCur(() => next));
      flush();
    };
    const u1 = stream.subscribe(sync);
    const u2 = loadingSource?.subscribe(sync);
    onCleanup(() => (u1(), u2?.()));
    const has = createMemo(() => cur() !== undefined);
    createBranchEffect(anchor, has, (p: boolean) =>
      p ? matchEntry(() => cur() as Entry<A, E>, options) : options.onEmpty?.(),
    );
  });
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
  const targetEl = typeof target === "string" ? document.querySelector(target) : target;
  if (!targetEl) throw new Error(`Portal target not found: ${String(target)}`);
  const owner = getOwner();
  let nodes: Node[] = [];
  const disposePortal = runWithOwner(owner, () => createRoot((d) => ((nodes = materializeNodes(child())), d)));
  for (const node of nodes) targetEl.appendChild(node);
  regCleanup(anchor, () => (teardownNodes(disposePortal, nodes), (nodes = [])));
  return anchor;
}

function createCatchError(
  children: () => DomChild,
  fallback: (ctx: ErrorBoundaryContext) => DomChild,
): Node {
  const anchor = document.createComment("");
  if (isSsrEnv()) {
    let nodes: Node[];
    try { nodes = materializeNodes(children()); }
    catch (error) { nodes = materializeNodes(fallback({ error, reset: () => {} })); }
    anchorOwnedNodes.set(anchor, nodes);
    return anchor;
  }

  const outerHandler = activeErrorHandler;
  attachOwned(anchor, () => {
    const owner = getOwner();
    const [caught, setCaught] = createSignal<{ readonly error: unknown } | undefined>(undefined, OWNED_RAW);
    const [retry, setRetry] = createSignal(0, OWNED);
    let clean: (() => void) | undefined;
    let disposed = false;
    const clear = () => (clean?.(), (clean = undefined));
    const onErr = (error: unknown) => !disposed && scheduleBridgeWrite(() => !disposed && setCaught({ error }));
    const reset = () => !disposed && scheduleBridgeWrite(() => !disposed && (setCaught(undefined), setRetry((n) => n + 1)));
    const mountFallback = (error: unknown) =>
      mountBranch(anchor, owner, () => withErrorHandler(outerHandler, () => fallback({ error, reset })));

    const mountActive = (err: { readonly error: unknown } | undefined) => {
      clear();
      if (disposed) return;
      if (err !== undefined) { clean = mountFallback(err.error); return; }
      let syncErr: { readonly error: unknown } | undefined;
      clean = mountBranch(anchor, owner, () =>
        untrack(() => withErrorHandler(onErr, () => { try { return children(); } catch (e) { syncErr = { error: e }; return null; } })),
      );
      if (syncErr !== undefined) (clear(), (clean = mountFallback(syncErr.error)));
    };

    mountActive(undefined);
    solidOnCleanup(() => ((disposed = true), clear()));
    let first = true;
    createManagedEffect(anchor, () => ({ err: caught(), attempt: retry() }), ({ err }) => {
      if (first) { first = false; if (err === undefined) return; }
      mountActive(err);
    });
  });
  return anchor;
}

function createIntersect(
  onVisible: () => void,
  options?: IntersectionObserverInit,
): AttrDescriptor {
  return descriptor("ref", (el: Element) => {
    if (isSsrEnv() || typeof IntersectionObserver === "undefined") return;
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

function isWritableField(v: unknown): v is WritableField<any> {
  return Boolean(v && typeof v === "object" && isFn((v as any).get) && isFn((v as any).set));
}

function bindInput(
  valueOrField: MaybeAccessor<string | number | null | undefined> | WritableField<string>,
  onInputOrOpts?: ((value: string, event: Event) => void) | BindInputOptions,
  maybeOpts?: BindInputOptions,
): readonly AttrDescriptor[] {
  const isF = isWritableField(valueOrField);
  const val: MaybeAccessor<any> = isF ? () => valueOrField.get() : valueOrField;
  const onInput: (v: string, e: Event) => void = isF ? (v) => valueOrField.set(v) : (onInputOrOpts as any);
  const opts: BindInputOptions | undefined = isF ? (onInputOrOpts as any) : maybeOpts;
  const ms = opts?.debounceMs ?? 0;
  if (!(ms > 0)) return [descriptor("prop", val, "value"), descriptor("event", onInput, "input")];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: readonly [string, Event] | undefined;
  const cancel = () => (clearTimeout(timer), (timer = undefined), (pending = undefined));
  const flushP = () => {
    clearTimeout(timer);
    timer = undefined;
    const p = pending;
    pending = undefined;
    if (p) onInput(p[0], p[1]);
  };
  if (getOwner()) solidOnCleanup(cancel);
  const attrs: AttrDescriptor[] = [
    descriptor("prop", val, "value"),
    descriptor("event", (v: string, e: Event) => {
      pending = [v, e];
      clearTimeout(timer);
      timer = setTimeout(flushP, ms);
    }, "input"),
  ];
  if (opts?.flushOnBlur !== false) attrs.push(descriptor("event", flushP, "blur"));
  return attrs;
}

function bindCheckbox(
  v: MaybeAccessor<boolean> | WritableField<boolean>,
  fn?: (checked: boolean, event: Event) => void,
): readonly AttrDescriptor[] {
  const isF = isWritableField(v);
  return [descriptor("attr", "checkbox", "type"), descriptor("prop", isF ? () => v.get() : v, "checked"), descriptor("event", isF ? (x: boolean) => v.set(x) : fn!, "change")];
}

function bindSelect<V extends string = string>(
  v: MaybeAccessor<V> | WritableField<V>,
  fn?: (value: V, event: Event) => void,
): readonly AttrDescriptor[] {
  const isF = isWritableField(v);
  const onChange = isF ? (x: V) => v.set(x) : fn!;
  return [descriptor("prop", isF ? () => v.get() : v, "value"), descriptor("event", (x: unknown, e: Event) => onChange(String(x) as V, e), "change")];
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
  list: createKeyedList,
  for: createFor,
  repeat: createRepeat,
  matchEntry,
  matchOne,
  matchError,
  matchTag: createMatchTag,
  switch: createSwitch,
  match: (whenFn: any, render: any) => ({ __uivmMatch: true, when: whenFn, render }),
  portal: createPortal,
  dialog: (...args: any[]) =>
    args.length === 1 && isFn(args[0]?.content) && isFn(args[0]?.open)
      ? createDialog(args[0])
      : (makeTagBuilder("dialog") as any)(...args),
  catchError: createCatchError,
  intersect: createIntersect,
  ref: (cb: any) => descriptor("ref", cb),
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

const helperCache = /*@__PURE__*/ new Map<string, (...args: unknown[]) => AttrDescriptor>();

const hProxy = /*@__PURE__*/ new Proxy(hTarget, {
  get(target, prop, receiver) {
    if (typeof prop !== "string") return Reflect.get(target, prop, receiver);
    if (prop in target) return target[prop];
    if (/^[A-Z]/.test(prop)) {
      let fn = helperCache.get(prop);
      if (!fn) helperCache.set(prop, (fn = (...args: unknown[]) => helperDescriptor(prop, args)));
      return fn;
    }
    return makeTagBuilder(prop);
  },
});

export const hasHMethod = (k: string): boolean => k in hTarget;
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
      if (list) runWithOwner(owner, () => list.attachOwner());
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
  const el = typeof container === "string" ? document.querySelector(container) : container;
  if (!el) throw new Error(`Mount container not found: ${String(container)}`);
  const isHyd = Boolean((options as { readonly hydrate?: boolean } | undefined)?.hydrate);
  const tryAdopt = isHyd && el.firstChild !== null && isFn(root);
  let rootNode!: Node;
  let unmounted = false;
  let adopted = false;
  const replace =
    options?.replace === true ||
    (options?.replace !== false && Boolean(el.hasAttribute?.("data-uivm-ssr")));
  const hasOuter = getOwner() !== null;
  const build = () => {
    rootNode = isFn(root) ? root() : root;
    adoptUnownedSubtree(rootNode);
  };
  const disposeRoot = createRoot((dispose) => {
    withDetachedDelegationRoot(el, () => {
      if (tryAdopt) {
        withHydrationCursor(el, (c) => {
          build();
          adopted = c.adoptedAny && !c.mismatched && rootNode.parentNode === el;
        });
      } else {
        build();
        if (!replace) appendDomChild(el, rootNode);
      }
    });
    return dispose;
  });
  if (!hasOuter) flush();
  if (tryAdopt || replace) {
    el.removeAttribute?.("data-uivm-ssr");
    if (!adopted) {
      while (el.firstChild) el.removeChild(el.firstChild);
      appendDomChild(el, rootNode);
    }
  }
  return {
    container: el,
    get root() { return rootNode; },
    unmount() {
      if (unmounted) return;
      unmounted = true;
      unmountDepth++;
      try {
        try { disposeRoot(); } catch {}
        cleanupDetachedDelegationRoot(el);
        if (rootNode.nodeType === 1) mountedLists.get(rootNode as Element)?.dispose();
        try { rootNode.parentNode?.removeChild(rootNode); } catch {}
      } finally { unmountDepth--; }
    },
    stats(): MountStats {
      let lists = 0;
      let slots = 0;
      for (const l of activeLists) {
        if (!l.isDisposed && (l.el === el || el.contains(l.el))) (lists++, (slots += l.slotCount));
      }
      return { lists, slots };
    },
  };
}

/**
 * Hydrates a server-rendered container: activates the hydration cursor so
 * `CompiledTemplate`s and `h.for` lists adopt existing SSR DOM nodes in-place
 * (`hydratedEl === ssrEl`), falling back cleanly on imperative `h.*` trees or mismatches.
 */
export function hydrate(
  container: Element | string,
  root: Node | (() => Node),
): MountHandle {
  return mount(container, root, { replace: true, hydrate: true } as MountOptions);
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
  const attached = attachTrackedValue(source, true);
  if (getOwner()) solidOnCleanup(attached.dispose);
  return attached.read;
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
  const [version, setVersion] = createSignal(0, OWNED);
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

function attachTrackedValue<T>(source: LiveSubscribable<T>, granular: boolean): { readonly read: () => T; readonly dispose: () => void } {
  const initial = source.get();
  let disposed = false;
  if (granular && isPlainRecord(initial) && !AsyncResult.isAsyncResult(initial)) {
    let read!: () => T;
    let unsub: (() => void) | undefined;
    const disposeRoot = createRoot((d) => {
      const [raw, setRaw] = createSignal<Record<string, unknown>>(initial, OWNED_RAW);
      unsub = source.subscribe((next) => scheduleBridgeWrite(() => !disposed && setRaw(() => next as Record<string, unknown>)));
      read = makeRecordProjection<T>(initial, raw);
      return d;
    });
    return { read, dispose: () => ((disposed = true), tryCall(unsub), disposeRoot()) };
  }
  const [val, setVal] = createSignal<T>(initial as Exclude<T, Function>, isPlainRecord(initial) || AsyncResult.isAsyncResult(initial) ? OWNED_RAW : OWNED);
  const unsub = source.subscribe((next) => scheduleBridgeWrite(() => !disposed && setVal((() => next) as any)));
  return { read: val, dispose: () => ((disposed = true), tryCall(unsub)) };
}

const tryCall = (fn: (() => void) | undefined) => { try { fn?.(); } catch {} };

function attachTrackedStream(source: StreamSubscribable): { readonly read: () => number; readonly dispose: () => void } {
  let disposed = false;
  const [ver, setVer] = createSignal(0, OWNED);
  const unsub = source.subscribe(() => scheduleBridgeWrite(() => !disposed && setVer((n) => n + 1)));
  return { read: ver, dispose: () => ((disposed = true), tryCall(unsub)) };
}

const getBridgeEntry = (map: WeakMap<object, TrackedBridgeEntry>, key: object): TrackedBridgeEntry => {
  let e = map.get(key);
  if (!e) map.set(key, (e = { refs: 0, detachScheduled: false, read: undefined, dispose: undefined }));
  return e;
};

setReactiveBridge({
  readValue<T>(source: LiveSubscribable<T>, cacheKey?: object, granular = false): T {
    if (isSsrEnv() || !getObserver()) return source.get();
    return retainBridgeEntry(getBridgeEntry(bridgeValueCache, cacheKey ?? source), () => attachTrackedValue(source, granular))() as T;
  },
  trackStream(source: StreamSubscribable): void {
    if (isSsrEnv() || !getObserver()) return;
    retainBridgeEntry(getBridgeEntry(bridgeStreamCache, source), () => attachTrackedStream(source))();
  },
  observe(fn: () => void): () => void {
    if (isSsrEnv()) return (fn(), () => {});
    return createRoot((d) => (createEffect(fn, () => {}), d));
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
  options?: {
    readonly props?: Props;
    readonly services?: Record<string, unknown>;
    readonly params?: Readonly<Record<string, unknown>>;
  },
): SurfaceMountHandle<Req> {
  const resolveOpts =
    options?.services !== undefined || options?.params !== undefined
      ? {
          ...(options.services !== undefined ? { services: options.services } : {}),
          ...(options.params !== undefined ? { params: options.params } : {}),
        }
      : undefined;
  const resolved = surface.resolve(client, resolveOpts);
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
