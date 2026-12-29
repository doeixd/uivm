/**
 * Issue #2 Comment 1 §§1–3 primitives for `@doeixd/uivm-dom`:
 * - Higher-order builder-injected components (`defineComponent`) with zero mutable global renderer
 * - Passive single-pass DOM tracing decorator (`withDevtools`, `createDevtoolsRecorder`,
 *   `getNodeAttribution`, `getDirectNodeAttribution`, `trackFieldReads`)
 * - Experimental slot-based static template reuse (`createTemplate` / `h.template`)
 *
 * Strictly zero runtime dependency on `@tanstack/db` or `@doeixd/uivm-planner`.
 */
import {
  createRoot,
  getOwner,
  onCleanup as solidOnCleanup,
  type Owner,
} from "solid-js";
import {
  h,
  isAttrDescriptor,
  normalizeAttrsInput,
  onCleanup,
  runDomEffect,
} from "./index.js";
import {
  ATTR_BRAND,
  type AttrDescriptor,
  type ClassValue,
  type DomChild,
  type Html,
  type StyleObject,
} from "./types.js";
import {
  getDirectNodeAttribution,
  getNodeAttribution,
  nodeAttributionMap,
  type DomBindingAttribution,
  type DomBindingKind,
  type SourceSpan,
} from "./attribution-store.js";
export {
  getDirectNodeAttribution,
  getNodeAttribution,
  type DomBindingAttribution,
  type DomBindingKind,
  type SourceSpan,
};

const SSR_FLAG = Symbol.for("uivm.ssr.active");
const DEVTOOLS_SCOPE_SYMBOL = Symbol("uivm.dom.devtoolsScope");
const UNSET = Symbol("uivm.dom.unset");

// ---------------------------------------------------------------------------
// Shared DOM formatting / normalization helpers (mirroring index.ts semantics)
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

const PROP_PROP_NAMES: Record<string, string> = {
  value: "value",
  checked: "checked",
  selected: "selected",
  indeterminate: "indeterminate",
  disabled: "disabled",
  readonly: "readOnly",
  readOnly: "readOnly",
};

const BOOLEAN_DOM_PROPS = new Set([
  "checked",
  "selected",
  "indeterminate",
  "disabled",
  "readOnly",
]);

const camelToKebab = (name: string): string =>
  name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();

const isDomNode = (value: unknown): value is Node =>
  value !== null &&
  typeof value === "object" &&
  typeof (value as { nodeType?: unknown }).nodeType === "number";

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return false;
  if (isAttrDescriptor(value)) return false;
  if (isDomNode(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const hasAccessor = (value: unknown): boolean => {
  if (typeof value === "function") return true;
  if (Array.isArray(value)) return value.some((item) => hasAccessor(item));
  if (value && typeof value === "object" && !isDomNode(value)) {
    return Object.values(value as Record<string, unknown>).some(
      (v) => typeof v === "function",
    );
  }
  return false;
};

function formatText(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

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

function normalizePropValue(name: string, value: unknown): unknown {
  if (BOOLEAN_DOM_PROPS.has(name)) return Boolean(value);
  if (name === "value") return value === null || value === undefined ? "" : String(value);
  return value;
}

function applyPropValue(el: Element, name: string, value: unknown): void {
  const next = normalizePropValue(name, value);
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

function applyStaticStyleObject(el: Element, styleObj: StyleObject | null | undefined): void {
  const style = (el as { style?: CSSStyleDeclaration }).style;
  if (!style || !styleObj) return;
  for (const [key, value] of Object.entries(styleObj as Record<string, unknown>)) {
    if (value === null || value === undefined) continue;
    const cssKey = key.startsWith("--") ? key : camelToKebab(key);
    style.setProperty(cssKey, String(value));
  }
}

function normalizeStyleSnapshot(style: unknown): string {
  if (!style || typeof style !== "object") return "";
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(style as Record<string, unknown>)) {
    if (value === null || value === undefined) continue;
    const cssKey = key.startsWith("--") ? key : camelToKebab(key);
    entries.push([cssKey, String(value)]);
  }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return entries.map(([k, v]) => `${k}:${v}`).join(";");
}

// ---------------------------------------------------------------------------
// 1. Higher-order `defineComponent` (lexical builder injection, zero global)
// ---------------------------------------------------------------------------

export type ComponentBody<P, B = Html, R = Node> = (builder: B, props: P) => R;

type PropsArgs<P> = [P] extends [void] ? [props?: P] : [props: P];

export interface DefinedComponent<P, B = Html, R = Node> {
  (...args: PropsArgs<P>): R;
  readonly componentName?: string;
  with(builder: B, ...args: PropsArgs<P>): R;
  with<N = R>(builder: Record<string, any>, ...args: PropsArgs<P>): N;
}

/**
 * Defines a reusable higher-order DOM component with strictly lexical builder
 * injection (zero mutable process-wide renderer global).
 *
 * - Call `Comp(props)` directly to render with the default DOM `h` builder.
 * - Call `Comp.with(builder, props)` to execute with a decorated (`withDevtools`),
 *   server HTML, or isolated test builder; nested `Child.with(h, childProps)`
 *   calls automatically inherit the exact same interpreter.
 */
export function defineComponent<P = void, B = Html, R = Node>(
  body: ComponentBody<P, B, R>,
): DefinedComponent<P, B, R>;
export function defineComponent<P = void, B = Html, R = Node>(
  name: string,
  body: ComponentBody<P, B, R>,
): DefinedComponent<P, B, R>;
export function defineComponent<P = void, B = Html, R = Node>(
  nameOrBody: string | ComponentBody<P, B, R>,
  maybeBody?: ComponentBody<P, B, R>,
): DefinedComponent<P, B, R> {
  const isNamed = typeof nameOrBody === "string";
  const body = (isNamed ? maybeBody : nameOrBody) as ComponentBody<P, B, R>;
  if (typeof body !== "function") {
    throw new TypeError("defineComponent() requires a component body function.");
  }
  const componentName = isNamed ? nameOrBody : body.name || undefined;

  const invokeWith = <N>(builder: any, props: P): N => {
    const scopeFn =
      builder !== null && typeof builder === "object"
        ? (builder as Record<PropertyKey, unknown>)[DEVTOOLS_SCOPE_SYMBOL]
        : undefined;
    if (typeof scopeFn === "function") {
      return (
        scopeFn as (name: string | undefined, fn: (scopedBuilder: any) => N) => N
      )(componentName, (scopedBuilder) => body(scopedBuilder, props) as unknown as N);
    }
    return body(builder, props) as unknown as N;
  };

  const render = (props?: P): R => body(h as unknown as B, props as P);

  const defined = Object.assign(render, {
    ...(componentName !== undefined ? { componentName } : {}),
    with<N = R>(builder: any, props?: P): N {
      return invokeWith<N>(builder, props as P);
    },
  });

  return defined as unknown as DefinedComponent<P, B, R>;
}

// ---------------------------------------------------------------------------
// 2. Passive DOM tracing decorator (`withDevtools`) & `trackFieldReads`
// ---------------------------------------------------------------------------

export interface StructuralEdge {
  readonly parentBindingId: string;
  readonly childBindingId: string;
}

export interface DevtoolsTraceEvent {
  readonly type: "mount" | "compute" | "dom-write" | "edge" | "dispose";
  readonly bindingId: string;
  readonly ownerId: string;
  readonly componentName?: string;
  readonly kind?: DomBindingKind;
  readonly parentBindingId?: string;
  readonly childBindingId?: string;
  readonly changed?: boolean;
  readonly deps?: readonly string[];
  readonly timestamp: number;
}

export interface DevtoolsRecorderOptions {
  /** Maximum rolling trace events retained in memory (defaults to 500). */
  readonly maxEvents?: number;
}

export interface DevtoolsRecorderLike {
  recordBinding(attribution: DomBindingAttribution): void;
  recordEdge(parentBindingId: string, childBindingId: string): void;
  recordCompute?(
    attribution: DomBindingAttribution,
    changed: boolean,
    deps: readonly string[],
    readCountDelta: number,
  ): void;
  recordDomWrite?(attribution: DomBindingAttribution): void;
  disposeOwner(ownerId: string): void;
}

export interface DevtoolsRecorder extends DevtoolsRecorderLike {
  readonly bindings: ReadonlyMap<string, DomBindingAttribution>;
  readonly edges: readonly StructuralEdge[];
  readonly events: readonly DevtoolsTraceEvent[];
  readonly activeOwners: ReadonlySet<string>;
  getBindingsByComponent(componentName: string): DomBindingAttribution[];
  getBindingsByOwner(ownerId: string): DomBindingAttribution[];
  getChildrenOf(parentBindingId: string): string[];
  getParentOf(childBindingId: string): string | undefined;
  subscribe(listener: (event: DevtoolsTraceEvent) => void): () => void;
  reset(): void;
}

export interface DevtoolsBuilderOptions {
  readonly componentName?: string;
  readonly definitionId?: string;
  readonly sourceSpan?: SourceSpan;
  readonly idPrefix?: string;
}

const descriptorBindingMap = new WeakMap<AttrDescriptor, DomBindingAttribution>();

/**
 * Creates a bounded, private-by-default DevTools recorder that tracks bindings,
 * structural parent->child edges, compute/write counters, and field dependency
 * sets with ZERO strong DOM node references and ZERO captured row values.
 */
export function createDevtoolsRecorder(
  options?: DevtoolsRecorderOptions,
): DevtoolsRecorder {
  const maxEvents = Math.max(0, options?.maxEvents ?? 500);
  const bindingsMap = new Map<string, DomBindingAttribution>();
  const ownerBindingsMap = new Map<string, Set<string>>();
  const activeOwnersSet = new Set<string>();
  let edgeList: StructuralEdge[] = [];
  const edgeKeys = new Set<string>();
  const parentToChildren = new Map<string, Set<string>>();
  const childToParent = new Map<string, string>();
  const eventList: DevtoolsTraceEvent[] = [];
  const listeners = new Set<(event: DevtoolsTraceEvent) => void>();

  const pushEvent = (event: DevtoolsTraceEvent): void => {
    if (maxEvents > 0) {
      eventList.push(event);
      if (eventList.length > maxEvents) {
        eventList.splice(0, eventList.length - maxEvents);
      }
    }
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        /* ignore listener errors */
      }
    }
  };

  return {
    get bindings(): ReadonlyMap<string, DomBindingAttribution> {
      return bindingsMap;
    },
    get edges(): readonly StructuralEdge[] {
      return edgeList;
    },
    get events(): readonly DevtoolsTraceEvent[] {
      return eventList;
    },
    get activeOwners(): ReadonlySet<string> {
      return activeOwnersSet;
    },
    recordBinding(attribution: DomBindingAttribution): void {
      bindingsMap.set(attribution.bindingId, attribution);
      activeOwnersSet.add(attribution.ownerId);
      let set = ownerBindingsMap.get(attribution.ownerId);
      if (!set) {
        set = new Set<string>();
        ownerBindingsMap.set(attribution.ownerId, set);
      }
      set.add(attribution.bindingId);
      pushEvent({
        type: "mount",
        bindingId: attribution.bindingId,
        ownerId: attribution.ownerId,
        componentName: attribution.componentName,
        kind: attribution.kind,
        timestamp: Date.now(),
      });
    },
    recordEdge(parentBindingId: string, childBindingId: string): void {
      if (parentBindingId === childBindingId) return;
      const key = `${parentBindingId}\0${childBindingId}`;
      if (edgeKeys.has(key)) return;
      edgeKeys.add(key);
      edgeList.push({ parentBindingId, childBindingId });
      let children = parentToChildren.get(parentBindingId);
      if (!children) {
        children = new Set<string>();
        parentToChildren.set(parentBindingId, children);
      }
      children.add(childBindingId);
      childToParent.set(childBindingId, parentBindingId);
      const child = bindingsMap.get(childBindingId);
      if (child && child.parentBindingId === undefined) {
        child.parentBindingId = parentBindingId;
      }
      pushEvent({
        type: "edge",
        bindingId: childBindingId,
        ownerId: child?.ownerId ?? bindingsMap.get(parentBindingId)?.ownerId ?? "unknown",
        parentBindingId,
        childBindingId,
        timestamp: Date.now(),
      });
    },
    recordCompute(
      attribution: DomBindingAttribution,
      changed: boolean,
      deps: readonly string[],
    ): void {
      pushEvent({
        type: "compute",
        bindingId: attribution.bindingId,
        ownerId: attribution.ownerId,
        componentName: attribution.componentName,
        kind: attribution.kind,
        changed,
        deps,
        timestamp: Date.now(),
      });
    },
    recordDomWrite(attribution: DomBindingAttribution): void {
      pushEvent({
        type: "dom-write",
        bindingId: attribution.bindingId,
        ownerId: attribution.ownerId,
        componentName: attribution.componentName,
        kind: attribution.kind,
        changed: true,
        timestamp: Date.now(),
      });
    },
    disposeOwner(ownerId: string): void {
      activeOwnersSet.delete(ownerId);
      const ownedIds = ownerBindingsMap.get(ownerId);
      if (!ownedIds) return;
      ownerBindingsMap.delete(ownerId);
      for (const id of ownedIds) {
        const attr = bindingsMap.get(id);
        bindingsMap.delete(id);
        parentToChildren.delete(id);
        const parent = childToParent.get(id);
        if (parent !== undefined) {
          parentToChildren.get(parent)?.delete(id);
          childToParent.delete(id);
        }
        pushEvent({
          type: "dispose",
          bindingId: id,
          ownerId,
          componentName: attr?.componentName,
          kind: attr?.kind,
          timestamp: Date.now(),
        });
      }
      if (edgeList.length > 0) {
        edgeList = edgeList.filter((e) => {
          const drop = ownedIds.has(e.parentBindingId) || ownedIds.has(e.childBindingId);
          if (drop) edgeKeys.delete(`${e.parentBindingId}\0${e.childBindingId}`);
          return !drop;
        });
      }
    },
    getBindingsByComponent(componentName: string): DomBindingAttribution[] {
      const out: DomBindingAttribution[] = [];
      for (const b of bindingsMap.values()) {
        if (b.componentName === componentName) out.push(b);
      }
      return out;
    },
    getBindingsByOwner(ownerId: string): DomBindingAttribution[] {
      const ids = ownerBindingsMap.get(ownerId);
      if (!ids) return [];
      const out: DomBindingAttribution[] = [];
      for (const id of ids) {
        const b = bindingsMap.get(id);
        if (b) out.push(b);
      }
      return out;
    },
    getChildrenOf(parentBindingId: string): string[] {
      const set = parentToChildren.get(parentBindingId);
      return set ? [...set] : [];
    },
    getParentOf(childBindingId: string): string | undefined {
      return childToParent.get(childBindingId);
    },
    subscribe(listener: (event: DevtoolsTraceEvent) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    reset(): void {
      bindingsMap.clear();
      ownerBindingsMap.clear();
      activeOwnersSet.clear();
      edgeList = [];
      edgeKeys.clear();
      parentToChildren.clear();
      childToParent.clear();
      eventList.length = 0;
    },
  };
}

// ---------------------------------------------------------------------------
// Active single-pass field-read collector (synchronous compute-frame scope)
// ---------------------------------------------------------------------------

interface PendingBranchRead {
  readonly path: string;
  descended: boolean;
}

interface ComputeReadFrame {
  readonly deps: Set<string>;
  readonly pendingBranches: PendingBranchRead[];
  readCount: number;
  sawTrackedRead: boolean;
}

let activeComputeFrame: ComputeReadFrame | undefined;

function finalizeComputeFrame(frame: ComputeReadFrame): {
  readonly deps: readonly string[];
  readonly readCount: number;
  readonly sawTrackedRead: boolean;
} {
  for (const branch of frame.pendingBranches) {
    if (!branch.descended) {
      frame.deps.add(branch.path);
      frame.readCount++;
    }
  }
  return {
    deps: [...frame.deps],
    readCount: frame.readCount,
    sawTrackedRead: frame.sawTrackedRead,
  };
}

const isTrackableObject = (value: unknown): value is object => {
  if (value === null || typeof value !== "object") return false;
  if (isDomNode(value)) return false;
  if (value instanceof Date || value instanceof RegExp || value instanceof Error) {
    return false;
  }
  if (typeof Promise !== "undefined" && value instanceof Promise) return false;
  return true;
};

function makeProxyTarget<T extends object>(target: T): T {
  if (
    Object.isExtensible(target) &&
    !Reflect.ownKeys(target).some((k) => {
      const d = Object.getOwnPropertyDescriptor(target, k);
      return Boolean(d && !d.configurable && !d.writable && "value" in d);
    })
  ) {
    return target;
  }
  const isArr = Array.isArray(target);
  const shadow: any = isArr ? target.slice() : Object.create(Object.getPrototypeOf(target));
  for (const k of Reflect.ownKeys(target)) {
    if (isArr && (k === "length" || (typeof k === "string" && Number.isInteger(+k) && +k >= 0 && +k < shadow.length))) continue;
    const d = Object.getOwnPropertyDescriptor(target, k);
    if (d) {
      Object.defineProperty(shadow, k, {
        enumerable: d.enumerable,
        configurable: true,
        writable: true,
        value: "value" in d ? d.value : undefined,
      });
    }
  }
  return shadow as T;
}

function wrapTrackedObject<T extends object>(
  target: T,
  prefix: string,
  onFieldRead: ((fieldPath: string) => void) | undefined,
  parentBranch: PendingBranchRead | undefined,
  frame: ComputeReadFrame | undefined,
): T {
  const proxyTarget = makeProxyTarget(target);
  const usingShadow = proxyTarget !== target;
  return new Proxy(proxyTarget, {
    get(_obj, prop) {
      if (typeof prop === "symbol") {
        const symVal = Reflect.get(target, prop);
        return typeof symVal === "function" ? symVal.bind(target) : symVal;
      }

      const raw = Reflect.get(target, prop);

      // Method access on a nested object (e.g. `issue().comments.keys()`)
      if (typeof raw === "function") {
        // Ignore standard JS prototype coercion helpers unless explicitly invoked
        if (
          prop === "toString" ||
          prop === "valueOf" ||
          prop === "toJSON" ||
          prop === "constructor"
        ) {
          return raw.bind(target);
        }
        const callPath = prefix ? `${prefix}.${prop}()` : `${prop}()`;
        return (...args: unknown[]): unknown => {
          if (parentBranch) parentBranch.descended = true;
          const result = Reflect.apply(raw, target, args);
          onFieldRead?.(callPath);
          if (frame) {
            frame.sawTrackedRead = true;
            if (isTrackableObject(result)) {
              const branch: PendingBranchRead = { path: callPath, descended: false };
              frame.pendingBranches.push(branch);
              return wrapTrackedObject(result, callPath, onFieldRead, branch, frame);
            }
            frame.deps.add(callPath);
            frame.readCount++;
            return result;
          }
          if (isTrackableObject(result)) {
            return wrapTrackedObject(result, callPath, onFieldRead, undefined, undefined);
          }
          return result;
        };
      }

      const fieldPath = prefix ? `${prefix}.${prop}` : prop;
      if (parentBranch) parentBranch.descended = true;
      onFieldRead?.(fieldPath);

      if (frame) {
        frame.sawTrackedRead = true;
        if (isTrackableObject(raw)) {
          const branch: PendingBranchRead = { path: fieldPath, descended: false };
          frame.pendingBranches.push(branch);
          return wrapTrackedObject(raw, fieldPath, onFieldRead, branch, frame);
        }
        frame.deps.add(fieldPath);
        frame.readCount++;
        return raw;
      }

      if (isTrackableObject(raw)) {
        return wrapTrackedObject(raw, fieldPath, onFieldRead, undefined, undefined);
      }
      return raw;
    },
    has(_obj, prop) {
      return Reflect.has(target, prop);
    },
    ownKeys() {
      return Reflect.ownKeys(target);
    },
    getOwnPropertyDescriptor(_obj, prop) {
      const desc = Reflect.getOwnPropertyDescriptor(target, prop);
      if (!desc || !usingShadow) return desc;
      return {
        enumerable: desc.enumerable,
        configurable: true,
        writable: true,
        value: "value" in desc ? desc.value : undefined,
      };
    },
  });
}

/**
 * Wraps a row/value accessor so field-level reads (`issue().title`,
 * `issue().comments.keys().length`) are passively observed inside the single
 * existing compute pass without double-invoking the accessor or capturing values.
 *
 * When executed inside a `withDevtools`-traced binding, observed field paths
 * automatically populate `DomBindingAttribution.deps` and `readCount` and
 * replace obsolete edges when conditional branches switch.
 */
export function trackFieldReads<T>(
  accessor: () => T,
  onFieldRead?: (fieldPath: string) => void,
): () => T {
  if (typeof accessor !== "function") {
    throw new TypeError("trackFieldReads() requires an accessor function.");
  }
  return () => {
    const value = accessor();
    if (!isTrackableObject(value)) return value;
    const frame = activeComputeFrame;
    return wrapTrackedObject(value, "", onFieldRead, undefined, frame);
  };
}

// ---------------------------------------------------------------------------
// `withDevtools(baseBuilder, recorder, options?)`
// ---------------------------------------------------------------------------

interface OwnerTrackState {
  readonly ownerId: string;
  readonly weakNodes: Set<WeakRef<Node>>;
  disposed: boolean;
}

const LIST_HELPER_NAMES = new Set(["list", "keyedList"]);
const BRANCH_HELPER_NAMES = new Set([
  "matchEntry",
  "matchOne",
  "when",
  "show",
  "switch",
  "matchTag",
  "for",
  "repeat",
  "portal",
  "catchError",
]);
const PASSTHROUGH_HELPER_NAMES = new Set([
  "match",
  "matchError",
  "intersect",
  "ref",
  "bindInput",
  "bindCheckbox",
  "bindSelect",
  "dialog",
  "formFor",
  "field",
  "submit",
  "filterBar",
  "search",
  "selectField",
  "resetFilters",
  "template",
]);

function isAttrsArgLike(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return true;
  if (isAttrDescriptor(value)) return true;
  if (Array.isArray(value)) {
    return value.every((item) => isAttrsArgLike(item));
  }
  return false;
}

function collectDescriptorBindings(
  input: unknown,
  out: DomBindingAttribution[],
): void {
  if (input === null || input === undefined || input === false) return;
  if (Array.isArray(input)) {
    for (const item of input) collectDescriptorBindings(item, out);
    return;
  }
  if (isAttrDescriptor(input)) {
    const b = descriptorBindingMap.get(input);
    if (b) out.push(b);
  }
}

function collectChildNodes(input: unknown, out: Node[]): void {
  if (input === null || input === undefined || typeof input === "boolean") return;
  if (isDomNode(input)) {
    out.push(input);
    return;
  }
  if (Array.isArray(input)) {
    for (const item of input) collectChildNodes(item, out);
  }
}

/**
 * Decorates a DOM builder (typically `h`) for passive, single-pass DevTools
 * observation.
 *
 * - Reuses ONE lightweight proxy per component scope/owner (never per DOM node).
 * - Never invokes any user accessor a second time for inspection.
 * - Counts `computeCount` and `domWriteCount` (incrementing `domWriteCount`
 *   only when the DOM-observable output changes via `!Object.is(prev, next)`).
 * - Records structural parent->child binding edges and WeakMap node attribution
 *   that clears cleanly on owner disposal with zero strong DOM node leaks.
 * - Captures NO row values by default.
 */
export function withDevtools<B extends Record<string, any> = Html>(
  baseBuilder: B,
  recorder: DevtoolsRecorderLike,
  options?: DevtoolsBuilderOptions,
): B {
  const idPrefix = options?.idPrefix ?? "b";
  let nextBindingSeq = 1;
  let nextOwnerSeq = 1;
  const ownerStates = new WeakMap<Owner, OwnerTrackState>();
  const scopedProxies = new Map<string, B>();

  const getOwnerState = (): OwnerTrackState => {
    const owner = getOwner();
    if (!owner) {
      return {
        ownerId: `${idPrefix}:unowned`,
        weakNodes: new Set(),
        disposed: false,
      };
    }
    let state = ownerStates.get(owner);
    if (!state) {
      const ownerId = `${idPrefix}:owner:${nextOwnerSeq++}`;
      state = { ownerId, weakNodes: new Set(), disposed: false };
      ownerStates.set(owner, state);
      const captured = state;
      solidOnCleanup(() => {
        if (captured.disposed) return;
        captured.disposed = true;
        for (const ref of captured.weakNodes) {
          const node = ref.deref();
          if (node) nodeAttributionMap.delete(node);
        }
        captured.weakNodes.clear();
        recorder.disposeOwner(captured.ownerId);
      });
    }
    return state;
  };

  const attachNodeAttribution = (
    node: Node,
    attribution: DomBindingAttribution,
    ownerState: OwnerTrackState,
  ): void => {
    nodeAttributionMap.set(node, attribution);
    if (!ownerState.disposed) {
      ownerState.weakNodes.add(new WeakRef(node));
    }
  };

  const createBinding = (
    componentName: string | undefined,
    kind: DomBindingKind,
    ownerState: OwnerTrackState,
    extra?: { readonly tag?: string; readonly attrName?: string },
  ): DomBindingAttribution => {
    const binding: DomBindingAttribution = {
      componentName,
      bindingId: `${idPrefix}:${nextBindingSeq++}`,
      kind,
      ...(extra?.tag !== undefined ? { tag: extra.tag } : {}),
      ...(extra?.attrName !== undefined ? { attrName: extra.attrName } : {}),
      ownerId: ownerState.ownerId,
      ...(options?.definitionId !== undefined ? { definitionId: options.definitionId } : {}),
      ...(options?.sourceSpan !== undefined ? { sourceSpan: options.sourceSpan } : {}),
      readCount: 0,
      computeCount: 0,
      domWriteCount: 0,
      deps: [],
    };
    recorder.recordBinding(binding);
    return binding;
  };

  const executeTrackedCompute = <T>(
    binding: DomBindingAttribution,
    fn: () => T,
    evaluateChange: (result: T) => boolean,
  ): T => {
    const prevFrame = activeComputeFrame;
    const frame: ComputeReadFrame = {
      deps: new Set<string>(),
      pendingBranches: [],
      readCount: 0,
      sawTrackedRead: false,
    };
    activeComputeFrame = frame;
    let result!: T;
    let succeeded = false;
    try {
      result = fn();
      succeeded = true;
    } finally {
      activeComputeFrame = prevFrame;
    }
    if (succeeded) {
      const summary = finalizeComputeFrame(frame);
      binding.computeCount++;
      if (summary.sawTrackedRead) {
        binding.readCount += summary.readCount;
        // Replace observed dependency set on successful run so stale conditional edges vanish.
        binding.deps = summary.deps;
      } else if (binding.deps.length > 0) {
        // Branch switched to a path that performed zero tracked field reads.
        binding.deps = [];
      }
      const changed = evaluateChange(result);
      if (changed) {
        binding.domWriteCount++;
        recorder.recordDomWrite?.(binding);
      }
      recorder.recordCompute?.(binding, changed, binding.deps, summary.readCount);
    }
    return result;
  };

  const wrapReactiveChildArg = (
    child: unknown,
    componentName: string | undefined,
    ownerState: OwnerTrackState,
    createdBindings: DomBindingAttribution[],
  ): unknown => {
    if (Array.isArray(child)) {
      let changed = false;
      const mapped = child.map((item) => {
        const next = wrapReactiveChildArg(item, componentName, ownerState, createdBindings);
        if (next !== item) changed = true;
        return next;
      });
      return changed ? mapped : child;
    }
    if (typeof child === "function") {
      const fn = child as () => DomChild;
      const binding = createBinding(componentName, "child", ownerState);
      createdBindings.push(binding);
      let prevKind: "unset" | "primitive" | "node" = "unset";
      let prevValue: unknown = "";
      return () =>
        executeTrackedCompute(binding, fn, (result) => {
          const isPrim =
            result === null ||
            result === undefined ||
            typeof result === "boolean" ||
            typeof result === "string" ||
            typeof result === "number" ||
            typeof result === "bigint";
          if (isPrim) {
            const formatted =
              result === null || result === undefined || typeof result === "boolean"
                ? ""
                : String(result);
            const didChange = prevKind === "node" || !Object.is(prevValue, formatted);
            prevKind = "primitive";
            prevValue = formatted;
            return didChange;
          }
          const didChange = prevKind !== "node" || !Object.is(prevValue, result);
          prevKind = "node";
          prevValue = result;
          return didChange;
        });
    }
    return child;
  };

  const wrapDescriptorValue = (
    desc: AttrDescriptor,
    componentName: string | undefined,
    ownerState: OwnerTrackState,
  ): AttrDescriptor => {
    if (desc.kind === "event" || desc.kind === "ref" || desc.kind === "key") {
      return desc;
    }
    if (desc.kind === "class") {
      if (!hasAccessor(desc.value)) return desc;
      const rawValue = desc.value;
      const binding = createBinding(componentName, "class", ownerState, {
        attrName: "class",
      });
      let prevClass = "";
      const wrappedFn = () =>
        executeTrackedCompute(
          binding,
          () => classValueToString(rawValue),
          (nextClass) => {
            const changed = !Object.is(prevClass, nextClass);
            prevClass = nextClass;
            return changed;
          },
        );
      const wrappedDesc: AttrDescriptor = {
        [ATTR_BRAND]: true,
        kind: "class",
        value: wrappedFn,
      };
      descriptorBindingMap.set(wrappedDesc, binding);
      return wrappedDesc;
    }
    if (typeof desc.value !== "function") return desc;

    const fn = desc.value as () => unknown;
    if (desc.kind === "style") {
      const binding = createBinding(componentName, "style", ownerState, {
        attrName: "style",
      });
      let prevSnap = "";
      const wrappedFn = () =>
        executeTrackedCompute(binding, fn, (nextStyle) => {
          const nextSnap = normalizeStyleSnapshot(nextStyle);
          const changed = !Object.is(prevSnap, nextSnap);
          prevSnap = nextSnap;
          return changed;
        });
      const wrappedDesc: AttrDescriptor = {
        [ATTR_BRAND]: true,
        kind: "style",
        value: wrappedFn,
      };
      descriptorBindingMap.set(wrappedDesc, binding);
      return wrappedDesc;
    }

    if (desc.kind === "prop") {
      const propName = desc.name ?? "";
      const binding = createBinding(componentName, "prop", ownerState, {
        attrName: propName,
      });
      let prevVal: unknown = BOOLEAN_DOM_PROPS.has(propName)
        ? false
        : propName === "value"
          ? ""
          : UNSET;
      const wrappedFn = () =>
        executeTrackedCompute(binding, fn, (nextRaw) => {
          const nextNorm = normalizePropValue(propName, nextRaw);
          const changed = !Object.is(prevVal, nextNorm);
          prevVal = nextNorm;
          return changed;
        });
      const wrappedDesc: AttrDescriptor = {
        [ATTR_BRAND]: true,
        kind: "prop",
        name: propName,
        value: wrappedFn,
      };
      descriptorBindingMap.set(wrappedDesc, binding);
      return wrappedDesc;
    }

    // attr descriptor
    const attrName = desc.name ?? "";
    const binding = createBinding(componentName, "attr", ownerState, {
      attrName,
    });
    let prevDesired: string | null = null;
    const wrappedFn = () =>
      executeTrackedCompute(binding, fn, (nextRaw) => {
        const nextDesired = desiredAttrValue(attrName, nextRaw);
        const changed = !Object.is(prevDesired, nextDesired);
        prevDesired = nextDesired;
        return changed;
      });
    const wrappedDesc: AttrDescriptor = {
      [ATTR_BRAND]: true,
      kind: "attr",
      name: attrName,
      value: wrappedFn,
    };
    descriptorBindingMap.set(wrappedDesc, binding);
    return wrappedDesc;
  };

  const wrapPlainPropsObject = (
    propsObj: Record<string, unknown>,
    componentName: string | undefined,
    ownerState: OwnerTrackState,
    createdBindings: DomBindingAttribution[],
  ): Record<string, unknown> => {
    let cloned: Record<string, unknown> | undefined;
    const ensureCloned = (): Record<string, unknown> => {
      if (!cloned) cloned = { ...propsObj };
      return cloned;
    };

    if (propsObj.attrs !== undefined) {
      collectDescriptorBindings(propsObj.attrs, createdBindings);
    }

    for (const [key, value] of Object.entries(propsObj)) {
      if (
        key === "attrs" ||
        key === "bind" ||
        key === "ref" ||
        key === "key" ||
        value === undefined
      ) {
        continue;
      }
      // Event handlers are NEVER treated as reactive accessors.
      if (
        key.length > 2 &&
        key.startsWith("on") &&
        key.charCodeAt(2) >= 65 &&
        key.charCodeAt(2) <= 90
      ) {
        continue;
      }
      if (key === "class") {
        if (hasAccessor(value)) {
          const binding = createBinding(componentName, "class", ownerState, {
            attrName: "class",
          });
          createdBindings.push(binding);
          let prevClass = "";
          ensureCloned()[key] = () =>
            executeTrackedCompute(
              binding,
              () => classValueToString(value),
              (nextClass) => {
                const changed = !Object.is(prevClass, nextClass);
                prevClass = nextClass;
                return changed;
              },
            );
        }
        continue;
      }
      if (typeof value !== "function") continue;
      const fn = value as () => unknown;
      if (key === "style") {
        const binding = createBinding(componentName, "style", ownerState, {
          attrName: "style",
        });
        createdBindings.push(binding);
        let prevSnap = "";
        ensureCloned()[key] = () =>
          executeTrackedCompute(binding, fn, (nextStyle) => {
            const nextSnap = normalizeStyleSnapshot(nextStyle);
            const changed = !Object.is(prevSnap, nextSnap);
            prevSnap = nextSnap;
            return changed;
          });
      } else if (key in PROP_PROP_NAMES) {
        const propName = PROP_PROP_NAMES[key]!;
        const binding = createBinding(componentName, "prop", ownerState, {
          attrName: propName,
        });
        createdBindings.push(binding);
        let prevVal: unknown = BOOLEAN_DOM_PROPS.has(propName)
          ? false
          : propName === "value"
            ? ""
            : UNSET;
        ensureCloned()[key] = () =>
          executeTrackedCompute(binding, fn, (nextRaw) => {
            const nextNorm = normalizePropValue(propName, nextRaw);
            const changed = !Object.is(prevVal, nextNorm);
            prevVal = nextNorm;
            return changed;
          });
      } else {
        const binding = createBinding(componentName, "attr", ownerState, {
          attrName: key,
        });
        createdBindings.push(binding);
        let prevDesired: string | null = null;
        ensureCloned()[key] = () =>
          executeTrackedCompute(binding, fn, (nextRaw) => {
            const nextDesired = desiredAttrValue(key, nextRaw);
            const changed = !Object.is(prevDesired, nextDesired);
            prevDesired = nextDesired;
            return changed;
          });
      }
    }

    return cloned ?? propsObj;
  };

  const makeScopedBuilder = (componentName: string | undefined): B => {
    const cacheKey = componentName ?? "\0__default__";
    const existing = scopedProxies.get(cacheKey);
    if (existing) return existing;

    // Cache wrapped tag & helper functions per scoped proxy (never per DOM node!)
    const memberCache = new Map<string, unknown>();

    const scopedProxy = new Proxy(baseBuilder, {
      get(target, prop, receiver) {
        if (prop === DEVTOOLS_SCOPE_SYMBOL) {
          return <N>(
            childComponentName: string | undefined,
            fn: (scoped: B) => N,
          ): N => {
            const effectiveName = childComponentName ?? componentName;
            return fn(makeScopedBuilder(effectiveName));
          };
        }

        if (typeof prop !== "string") {
          return Reflect.get(target, prop, receiver);
        }

        if (memberCache.has(prop)) {
          return memberCache.get(prop);
        }

        const original = Reflect.get(target, prop, receiver);
        if (typeof original !== "function") {
          return original;
        }

        // 1. `h.text(value)`
        if (prop === "text") {
          const wrappedText = (value: unknown): Node => {
            const ownerState = getOwnerState();
            const binding = createBinding(componentName, "text", ownerState);
            let node: Node;
            if (typeof value === "function") {
              const fn = value as () => unknown;
              let prevFormatted = "";
              const instrumented = () =>
                executeTrackedCompute(binding, fn, (raw) => {
                  const nextFormatted = formatText(raw);
                  const changed = !Object.is(prevFormatted, nextFormatted);
                  prevFormatted = nextFormatted;
                  return changed;
                });
              node = original.call(target, instrumented) as Node;
            } else {
              binding.computeCount = 1;
              const formatted = formatText(value);
              if (formatted !== "") binding.domWriteCount = 1;
              node = original.call(target, value) as Node;
            }
            if (isDomNode(node)) {
              attachNodeAttribution(node, binding, ownerState);
            }
            return node;
          };
          memberCache.set(prop, wrappedText);
          return wrappedText;
        }

        // 2. Uppercase attribute helper (`h.Class`, `h.Attr`, `h.Title`, `h.OnClick`, etc.)
        if (/^[A-Z]/.test(prop)) {
          const wrappedHelper = (...args: unknown[]): unknown => {
            const result = original.apply(target, args);
            if (isAttrDescriptor(result)) {
              const ownerState = getOwnerState();
              return wrapDescriptorValue(result, componentName, ownerState);
            }
            return result;
          };
          memberCache.set(prop, wrappedHelper);
          return wrappedHelper;
        }

        // 3. Lists (`h.list`, `h.keyedList`)
        if (LIST_HELPER_NAMES.has(prop)) {
          const wrappedList = (...args: unknown[]): unknown => {
            const ownerState = getOwnerState();
            const result = original.apply(target, args);
            if (isDomNode(result)) {
              const binding = createBinding(componentName, "list", ownerState, {
                tag: (result as Element).localName ?? prop,
              });
              attachNodeAttribution(result, binding, ownerState);
              const opts = args[1] as { readonly attrs?: unknown } | undefined;
              if (opts && opts.attrs !== undefined) {
                const descBindings: DomBindingAttribution[] = [];
                collectDescriptorBindings(opts.attrs, descBindings);
                for (const b of descBindings) {
                  recorder.recordEdge(binding.bindingId, b.bindingId);
                }
              }
            }
            return result;
          };
          memberCache.set(prop, wrappedList);
          return wrappedList;
        }

        // 4. Reactive branches & control flow (`h.matchEntry`, `h.show`, `h.when`, etc.)
        if (BRANCH_HELPER_NAMES.has(prop)) {
          const wrappedBranch = (...args: unknown[]): unknown => {
            const ownerState = getOwnerState();
            const result = original.apply(target, args);
            if (isDomNode(result)) {
              const binding = createBinding(componentName, "branch", ownerState, {
                tag: prop,
              });
              attachNodeAttribution(result, binding, ownerState);
            }
            return result;
          };
          memberCache.set(prop, wrappedBranch);
          return wrappedBranch;
        }

        // 5. Known non-tag helper functions
        if (PASSTHROUGH_HELPER_NAMES.has(prop)) {
          const passthrough = (...args: unknown[]): unknown =>
            original.apply(target, args);
          memberCache.set(prop, passthrough);
          return passthrough;
        }

        // 6. Element tag builders (`h.article`, `h.div`, `h.span`, `h.h3`, `h.input`, etc.)
        const wrappedTag = (...args: unknown[]): unknown => {
          const ownerState = getOwnerState();
          const attrBindings: DomBindingAttribution[] = [];
          const childBindings: DomBindingAttribution[] = [];
          const explicitChildNodes: Node[] = [];
          const len = args.length;
          let callArgs = args;

          if (len > 0) {
            const first = args[0];
            if (isAttrsArgLike(first)) {
              collectDescriptorBindings(first, attrBindings);
              if (len > 1) {
                const wrappedRest = args
                  .slice(1)
                  .map((c) => {
                    collectChildNodes(c, explicitChildNodes);
                    return wrapReactiveChildArg(c, componentName, ownerState, childBindings);
                  });
                callArgs = [first, ...wrappedRest];
              }
            } else if (isPlainObject(first)) {
              const wrappedProps = wrapPlainPropsObject(
                first,
                componentName,
                ownerState,
                attrBindings,
              );
              const wrappedRest =
                len > 1
                  ? args.slice(1).map((c) => {
                      collectChildNodes(c, explicitChildNodes);
                      return wrapReactiveChildArg(c, componentName, ownerState, childBindings);
                    })
                  : [];
              callArgs = len > 1 ? [wrappedProps, ...wrappedRest] : [wrappedProps];
            } else {
              callArgs = args.map((c) => {
                collectChildNodes(c, explicitChildNodes);
                return wrapReactiveChildArg(c, componentName, ownerState, childBindings);
              });
            }
          }

          const node = original.apply(target, callArgs);
          if (isDomNode(node)) {
            const elBinding = createBinding(componentName, "element", ownerState, {
              tag: prop,
            });
            attachNodeAttribution(node, elBinding, ownerState);

            for (const b of attrBindings) {
              recorder.recordEdge(elBinding.bindingId, b.bindingId);
            }
            for (const b of childBindings) {
              recorder.recordEdge(elBinding.bindingId, b.bindingId);
            }

            // Link child nodes evaluated before the parent element was constructed.
            const linked = new Set<string>();
            for (const childNode of explicitChildNodes) {
              const childAttr = nodeAttributionMap.get(childNode);
              if (
                childAttr &&
                childAttr.bindingId !== elBinding.bindingId &&
                childAttr.parentBindingId === undefined &&
                !linked.has(childAttr.bindingId)
              ) {
                linked.add(childAttr.bindingId);
                recorder.recordEdge(elBinding.bindingId, childAttr.bindingId);
              }
            }
            const domChildren = node.childNodes;
            if (domChildren) {
              for (let i = 0; i < domChildren.length; i++) {
                const childNode = domChildren[i]!;
                const childAttr = nodeAttributionMap.get(childNode);
                if (
                  childAttr &&
                  childAttr.bindingId !== elBinding.bindingId &&
                  childAttr.parentBindingId === undefined &&
                  !linked.has(childAttr.bindingId)
                ) {
                  linked.add(childAttr.bindingId);
                  recorder.recordEdge(elBinding.bindingId, childAttr.bindingId);
                }
              }
            }
          }
          return node;
        };

        memberCache.set(prop, wrappedTag);
        return wrappedTag;
      },
    });

    scopedProxies.set(cacheKey, scopedProxy);
    return scopedProxy;
  };

  return makeScopedBuilder(options?.componentName);
}

// ---------------------------------------------------------------------------
// 3. Experimental slot-based static template reuse (`createTemplate` / `h.template`)
// ---------------------------------------------------------------------------

const TEMPLATE_NODE_BRAND = Symbol("uivm.template.node");
const TEMPLATE_TEXT_BRAND = Symbol("uivm.template.text");
const TEMPLATE_SLOT_BRAND = Symbol("uivm.template.slot");

export interface TemplateTextSlot<P> {
  readonly [TEMPLATE_SLOT_BRAND]: "text";
  readonly accessor: (props: P) => string | number | bigint | null | undefined;
}

export interface TemplateAttrSlot<P> {
  readonly [TEMPLATE_SLOT_BRAND]: "attr" | "class" | "style" | "prop" | "event";
  readonly name?: string;
  readonly accessor?: (props: P) => unknown;
  readonly handler?: (props: P, event: any) => void;
}

export type TemplateSlot<P> = TemplateTextSlot<P> | TemplateAttrSlot<P>;

export interface TemplateSlots<P> {
  text(
    accessor: (props: P) => string | number | bigint | null | undefined,
  ): TemplateTextSlot<P>;
  attr(
    name: string,
    accessor: (props: P) => string | number | boolean | null | undefined,
  ): TemplateAttrSlot<P>;
  class(accessor: (props: P) => ClassValue): TemplateAttrSlot<P>;
  style(accessor: (props: P) => StyleObject | null | undefined): TemplateAttrSlot<P>;
  prop(name: string, accessor: (props: P) => unknown): TemplateAttrSlot<P>;
  on<E extends Event = Event>(
    event: string,
    handler: (props: P, event: E) => void,
  ): TemplateAttrSlot<P>;
}

interface BlueprintTextNode {
  readonly [TEMPLATE_TEXT_BRAND]: true;
  readonly kind: "text";
  readonly staticText: string;
  readonly slot?: TemplateTextSlot<any>;
}

interface BlueprintElementNode {
  readonly [TEMPLATE_NODE_BRAND]: true;
  readonly kind: "element";
  readonly tag: string;
  readonly namespace?: string;
  readonly staticDescriptors: readonly AttrDescriptor[];
  readonly staticClasses: readonly string[];
  readonly attrSlots: readonly TemplateAttrSlot<any>[];
  readonly children: readonly BlueprintChildNode[];
}

type BlueprintChildNode = BlueprintElementNode | BlueprintTextNode;

export interface TemplateElementNode<P = any> {
  readonly [TEMPLATE_NODE_BRAND]: true;
  readonly tag: string;
  /** Phantom type parameter preserving `P` inference. */
  readonly __props?: P;
}

export type TemplateChild<P> =
  | TemplateElementNode<P>
  | TemplateTextSlot<P>
  | string
  | number
  | bigint
  | boolean
  | null
  | undefined
  | readonly TemplateChild<P>[];

export type TemplateAttrValue<P> =
  | TemplateAttrSlot<P>
  | AttrDescriptor
  | TemplateStaticProps
  | false
  | null
  | undefined
  | readonly TemplateAttrValue<P>[];

export type TemplateStaticProps = {
  readonly class?: ClassValue;
  readonly style?: StyleObject | null | undefined;
  readonly attrs?: AttrDescriptor | false | null | undefined | readonly (AttrDescriptor | false | null | undefined)[];
  readonly [key: string]: unknown;
};

export type TemplateAttrsInput<P> = TemplateAttrValue<P>;

export type TemplateTagBuilder<P> = {
  (): TemplateElementNode<P>;
  (attrs: TemplateAttrsInput<P>, ...children: readonly TemplateChild<P>[]): TemplateElementNode<P>;
  (...children: readonly TemplateChild<P>[]): TemplateElementNode<P>;
};

type TemplateStaticAttrHelpers = {
  Class(...values: readonly ClassValue[]): AttrDescriptor;
  Style(value: StyleObject | null | undefined): AttrDescriptor;
  Attr(name: string, value: string | number | boolean | null | undefined): AttrDescriptor;
} & {
  readonly [K in
    | "Type"
    | "Id"
    | "Name"
    | "Title"
    | "Placeholder"
    | "Href"
    | "Src"
    | "Alt"
    | "Role"
    | "Rel"
    | "Target"
    | "For"
    | "HtmlFor"
    | "Value"
    | "Checked"
    | "Disabled"
    | "Readonly"
    | "Hidden"
    | "Required"
    | "Multiple"]: (
    value: string | number | boolean | null | undefined,
  ) => AttrDescriptor;
} & {
  readonly [K in `Aria${Capitalize<string>}` | `Data${Capitalize<string>}`]: (
    value: string | number | boolean | null | undefined,
  ) => AttrDescriptor;
};

export type TemplateBuilder<P> = {
  readonly [K in keyof HTMLElementTagNameMap | keyof SVGElementTagNameMap]: TemplateTagBuilder<P>;
} & TemplateStaticAttrHelpers & {
  text(value: string | number | bigint | null | undefined): TemplateElementNode<P> | TemplateChild<P>;
};

export type TemplateDefinition<P> = (
  t: TemplateBuilder<P>,
  slot: TemplateSlots<P>,
) => TemplateElementNode<P>;

export interface CompiledTemplate<P, R = Node> {
  (props: P): R;
  readonly isTemplate: true;
  readonly slotCount: number;
  readonly templateName?: string;
}

type SlotInstruction<P> =
  | {
      readonly kind: "text";
      readonly path: readonly number[];
      readonly accessor: (props: P) => string | number | bigint | null | undefined;
    }
  | {
      readonly kind: "attr";
      readonly path: readonly number[];
      readonly name: string;
      readonly accessor: (props: P) => unknown;
    }
  | {
      readonly kind: "class";
      readonly path: readonly number[];
      readonly staticClass: string;
      readonly accessors: readonly ((props: P) => ClassValue)[];
    }
  | {
      readonly kind: "style";
      readonly path: readonly number[];
      readonly staticStyleEntries: readonly (readonly [string, string])[];
      readonly accessors: readonly ((props: P) => StyleObject | null | undefined)[];
    }
  | {
      readonly kind: "static-prop";
      readonly path: readonly number[];
      readonly name: string;
      readonly value: unknown;
    }
  | {
      readonly kind: "prop";
      readonly path: readonly number[];
      readonly name: string;
      readonly accessor: (props: P) => unknown;
    }
  | {
      readonly kind: "event";
      readonly path: readonly number[];
      readonly event: string;
      readonly handler: (props: P, event: any) => void;
    };

const FORBIDDEN_TEMPLATE_METHODS = new Set([
  "list",
  "keyedList",
  "for",
  "repeat",
  "matchEntry",
  "matchOne",
  "matchError",
  "matchTag",
  "switch",
  "match",
  "when",
  "show",
  "portal",
  "dialog",
  "catchError",
  "intersect",
  "ref",
  "Ref",
  "bindInput",
  "bindCheckbox",
  "bindSelect",
  "formFor",
  "field",
  "submit",
  "filterBar",
  "search",
  "selectField",
  "resetFilters",
  "template",
]);

const FORBIDDEN_TEMPLATE_ATTR_NAMES = new Set([
  "innerHTML",
  "outerHTML",
  "dangerouslySetInnerHTML",
  "children",
]);

let globalTemplateGeneration = 1;

/** Returns the current global template skeleton cache generation. */
export function getTemplateGeneration(): number {
  return globalTemplateGeneration;
}

/**
 * Bumps the global template cache generation (e.g. on HMR / test reset) so
 * cached inert DOM skeletons are lazily rebuilt on the next instantiation.
 */
export function invalidateTemplateCache(): number {
  return ++globalTemplateGeneration;
}

const isBlueprintElement = (value: unknown): value is BlueprintElementNode =>
  value !== null &&
  typeof value === "object" &&
  (value as Record<PropertyKey, unknown>)[TEMPLATE_NODE_BRAND] === true;

const isBlueprintText = (value: unknown): value is BlueprintTextNode =>
  value !== null &&
  typeof value === "object" &&
  (value as Record<PropertyKey, unknown>)[TEMPLATE_TEXT_BRAND] === true;

const isTemplateSlot = (value: unknown): value is TemplateSlot<any> =>
  value !== null &&
  typeof value === "object" &&
  TEMPLATE_SLOT_BRAND in (value as object);

const isTemplateAttrSlot = (value: unknown): value is TemplateAttrSlot<any> =>
  isTemplateSlot(value) && value[TEMPLATE_SLOT_BRAND] !== "text";

const isTemplateTextSlot = (value: unknown): value is TemplateTextSlot<any> =>
  isTemplateSlot(value) && value[TEMPLATE_SLOT_BRAND] === "text";

const isTemplateAttrsArg = (value: unknown): boolean => {
  if (value === null || value === undefined || value === false) return true;
  if (isTemplateAttrSlot(value) || isAttrDescriptor(value) || isTemplateStaticPropsObj(value)) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every((item) => isTemplateAttrsArg(item));
  }
  return false;
};

const containsAnyTemplateAttr = (value: unknown): boolean => {
  if (isTemplateAttrSlot(value) || isAttrDescriptor(value) || isTemplateStaticPropsObj(value)) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsAnyTemplateAttr(item));
  }
  return false;
};

const isTemplateStaticPropsObj = (value: unknown): value is Record<string, unknown> => {
  if (!isPlainObject(value)) return false;
  if (isBlueprintElement(value) || isBlueprintText(value) || isTemplateSlot(value)) return false;
  return true;
};

function createTemplateSlots<P>(): TemplateSlots<P> {
  return {
    text(accessor) {
      if (typeof accessor !== "function") {
        throw new TypeError("slot.text() requires an accessor function (props) => value.");
      }
      return {
        [TEMPLATE_SLOT_BRAND]: "text",
        accessor,
      };
    },
    attr(name, accessor) {
      if (typeof name !== "string" || name.length === 0) {
        throw new TypeError("slot.attr() requires a non-empty attribute name.");
      }
      if (FORBIDDEN_TEMPLATE_ATTR_NAMES.has(name)) {
        throw new Error(
          `createTemplate(): forbidden attribute "${name}" is not allowed in slot.attr().`,
        );
      }
      if (typeof accessor !== "function") {
        throw new TypeError(
          `slot.attr("${name}") requires an accessor function (props) => value.`,
        );
      }
      return {
        [TEMPLATE_SLOT_BRAND]: "attr",
        name,
        accessor,
      };
    },
    class(accessor) {
      if (typeof accessor !== "function") {
        throw new TypeError("slot.class() requires an accessor function (props) => ClassValue.");
      }
      return {
        [TEMPLATE_SLOT_BRAND]: "class",
        accessor,
      };
    },
    style(accessor) {
      if (typeof accessor !== "function") {
        throw new TypeError("slot.style() requires an accessor function (props) => StyleObject.");
      }
      return {
        [TEMPLATE_SLOT_BRAND]: "style",
        accessor,
      };
    },
    prop(name, accessor) {
      if (typeof name !== "string" || name.length === 0) {
        throw new TypeError("slot.prop() requires a non-empty property name.");
      }
      if (FORBIDDEN_TEMPLATE_ATTR_NAMES.has(name)) {
        throw new Error(
          `createTemplate(): forbidden property "${name}" is not allowed in slot.prop().`,
        );
      }
      if (typeof accessor !== "function") {
        throw new TypeError(
          `slot.prop("${name}") requires an accessor function (props) => value.`,
        );
      }
      const normalizedName = PROP_PROP_NAMES[name] ?? name;
      return {
        [TEMPLATE_SLOT_BRAND]: "prop",
        name: normalizedName,
        accessor,
      };
    },
    on(event, handler) {
      if (typeof event !== "string" || event.length === 0) {
        throw new TypeError("slot.on() requires a non-empty event name.");
      }
      if (typeof handler !== "function") {
        throw new TypeError(
          `slot.on("${event}") requires a handler function (props, event) => void.`,
        );
      }
      return {
        [TEMPLATE_SLOT_BRAND]: "event",
        name: event.toLowerCase(),
        handler,
      };
    },
  };
}

function validateStaticAttrDescriptor(tag: string, d: AttrDescriptor): void {
  if (d.kind === "event") {
    throw new Error(
      `createTemplate(): event descriptor "${d.name}" on <${tag}> cannot be captured in a static skeleton; use slot.on("${d.name}", (props, event) => ...) instead.`,
    );
  }
  if (d.kind === "ref") {
    throw new Error(
      `createTemplate(): ref descriptors on <${tag}> are not supported in static templates; use defineComponent() instead.`,
    );
  }
  if (d.kind === "class" ? hasAccessor(d.value) : typeof d.value === "function") {
    const slotSuggestion =
      d.kind === "class"
        ? "class"
        : d.kind === "style"
          ? "style"
          : d.kind === "prop"
            ? "prop"
            : "attr";
    throw new Error(
      `createTemplate(): dynamic function value for "${d.name ?? d.kind}" on <${tag}> is not allowed in a static skeleton; use slot.${slotSuggestion}() instead.`,
    );
  }
}

function parseTemplateAttrs<P>(
  tag: string,
  input: unknown,
): {
  readonly staticDescriptors: AttrDescriptor[];
  readonly staticClasses: string[];
  readonly attrSlots: TemplateAttrSlot<P>[];
} {
  const staticDescriptors: AttrDescriptor[] = [];
  const staticClasses: string[] = [];
  const attrSlots: TemplateAttrSlot<P>[] = [];

  if (input === null || input === undefined || input === false) {
    return { staticDescriptors, staticClasses, attrSlots };
  }

  if (isTemplateStaticPropsObj(input)) {
    for (const [key, value] of Object.entries(input)) {
      if (value === undefined) continue;
      if (key === "bind") {
        throw new Error(
          `createTemplate(): "bind" on <${tag}> is not supported in static templates; use slot.prop() + slot.on() or defineComponent().`,
        );
      }
      if (key === "ref") {
        throw new Error(
          `createTemplate(): "ref" on <${tag}> is not supported in static templates; use defineComponent().`,
        );
      }
      if (
        key.length > 2 &&
        key.startsWith("on") &&
        key.charCodeAt(2) >= 65 &&
        key.charCodeAt(2) <= 90
      ) {
        throw new Error(
          `createTemplate(): inline event handler "${key}" on <${tag}> is not allowed in a static skeleton; use slot.on("${key.slice(2).toLowerCase()}", (props, event) => ...) instead.`,
        );
      }
      if (key === "attrs") {
        const nested = parseTemplateAttrs<P>(tag, value);
        staticDescriptors.push(...nested.staticDescriptors);
        staticClasses.push(...nested.staticClasses);
        attrSlots.push(...nested.attrSlots);
        continue;
      }
      if (isTemplateSlot(value)) {
        throw new Error(
          `createTemplate(): pass slot helpers in the attributes array (e.g. t.${tag}([slot.attr(...)])) rather than inside a static props object.`,
        );
      }
      if (key === "class" ? hasAccessor(value) : typeof value === "function") {
        throw new Error(
          `createTemplate(): dynamic function prop "${key}" on <${tag}> is not allowed in a static skeleton; use slot.${key === "class" ? "class" : "attr"}/${"prop"}() instead.`,
        );
      }
    }

    const staticOnlyObj: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input)) {
      if (key === "attrs") continue;
      staticOnlyObj[key] = value;
    }
    const normalized = normalizeAttrsInput(tag, staticOnlyObj);
    for (const d of normalized) {
      validateStaticAttrDescriptor(tag, d);
      if (d.kind === "class") {
        const cls = classValueToString(d.value);
        if (cls) staticClasses.push(cls);
      } else {
        staticDescriptors.push(d);
      }
    }
    return { staticDescriptors, staticClasses, attrSlots };
  }

  const visit = (item: unknown): void => {
    if (item === null || item === undefined || item === false) return;
    if (Array.isArray(item)) {
      for (const entry of item) visit(entry);
      return;
    }
    if (isTemplateTextSlot(item)) {
      throw new Error(
        `createTemplate(): slot.text() on <${tag}> must be passed as a child, not in attributes.`,
      );
    }
    if (isTemplateAttrSlot(item)) {
      attrSlots.push(item as TemplateAttrSlot<P>);
      return;
    }
    if (isAttrDescriptor(item)) {
      validateStaticAttrDescriptor(tag, item);
      if (item.kind === "class") {
        const cls = classValueToString(item.value);
        if (cls) staticClasses.push(cls);
      } else {
        staticDescriptors.push(item);
      }
      return;
    }
    if (isTemplateStaticPropsObj(item)) {
      const nested = parseTemplateAttrs<P>(tag, item);
      staticDescriptors.push(...nested.staticDescriptors);
      staticClasses.push(...nested.staticClasses);
      attrSlots.push(...nested.attrSlots);
      return;
    }
    throw new Error(
      `createTemplate(): unsupported attribute value on <${tag}>; pass static descriptors, static props, or slot.attr/class/prop/on.`,
    );
  };

  visit(input);

  // Preserve `type` before `value`/`checked` for static descriptors
  if (staticDescriptors.length > 1) {
    const typeFirst: AttrDescriptor[] = [];
    const rest: AttrDescriptor[] = [];
    for (const d of staticDescriptors) {
      if (d.kind === "attr" && d.name === "type") typeFirst.push(d);
      else rest.push(d);
    }
    if (typeFirst.length > 0) {
      staticDescriptors.length = 0;
      staticDescriptors.push(...typeFirst, ...rest);
    }
  }

  return { staticDescriptors, staticClasses, attrSlots };
}

function parseTemplateChildren(tag: string, input: unknown, out: BlueprintChildNode[]): void {
  if (input === null || input === undefined || typeof input === "boolean") return;
  if (Array.isArray(input)) {
    for (const item of input) parseTemplateChildren(tag, item, out);
    return;
  }
  if (typeof input === "string" || typeof input === "number" || typeof input === "bigint") {
    out.push({ [TEMPLATE_TEXT_BRAND]: true, kind: "text", staticText: String(input) });
    return;
  }
  if (isTemplateTextSlot(input)) {
    out.push({ [TEMPLATE_TEXT_BRAND]: true, kind: "text", staticText: "", slot: input });
    return;
  }
  if (isBlueprintText(input)) {
    out.push(input);
    return;
  }
  if (isBlueprintElement(input)) {
    out.push(input);
    return;
  }
  if (isTemplateAttrSlot(input) || isAttrDescriptor(input)) {
    throw new Error(
      `createTemplate(): attribute/slot descriptor on <${tag}> must be passed as the first (attributes) argument, not as a child.`,
    );
  }
  if (typeof input === "function") {
    throw new Error(
      `createTemplate(): dynamic function child inside <${tag}> is not supported in a static template skeleton; use slot.text(props => ...) for reactive text or defineComponent() for dynamic subtrees.`,
    );
  }
  if (isDomNode(input)) {
    throw new Error(
      `createTemplate(): live DOM Node inside <${tag}> is not allowed in a static template skeleton; build structure exclusively with builder t or use defineComponent().`,
    );
  }
  throw new Error(
    `createTemplate(): unsupported child value of type "${typeof input}" inside <${tag}>.`,
  );
}

function createTemplateStructureBuilder<P>(): TemplateBuilder<P> {
  const tagCache = new Map<string, (...args: unknown[]) => BlueprintElementNode>();

  const makeTemplateTag = (tag: string) => {
    if (tag.includes("-")) {
      throw new Error(
        `createTemplate(): custom element <${tag}> is not supported in static templates; use defineComponent().`,
      );
    }
    let fn = tagCache.get(tag);
    if (!fn) {
      fn = (...args: unknown[]): BlueprintElementNode => {
        let attrsArg: unknown = undefined;
        let childArgs: unknown[] = [];
        const len = args.length;
        if (len > 0) {
          const first = args[0];
          if (len === 1 && Array.isArray(first) && first.length === 0) {
            attrsArg = undefined;
            childArgs = [];
          } else if (
            isTemplateAttrsArg(first) ||
            (Array.isArray(first) && containsAnyTemplateAttr(first))
          ) {
            attrsArg = first;
            childArgs = len > 1 ? args.slice(1) : [];
          } else if (isTemplateStaticPropsObj(first)) {
            attrsArg = first;
            childArgs = len > 1 ? args.slice(1) : [];
          } else {
            childArgs = args;
          }
        }

        const { staticDescriptors, staticClasses, attrSlots } = parseTemplateAttrs<P>(
          tag,
          attrsArg,
        );
        const children: BlueprintChildNode[] = [];
        for (const c of childArgs) {
          parseTemplateChildren(tag, c, children);
        }

        return {
          [TEMPLATE_NODE_BRAND]: true,
          kind: "element",
          tag,
          ...(SVG_TAGS.has(tag) ? { namespace: "http://www.w3.org/2000/svg" } : {}),
          staticDescriptors,
          staticClasses,
          attrSlots,
          children,
        };
      };
      tagCache.set(tag, fn);
    }
    return fn;
  };

  return new Proxy({} as Record<string, unknown>, {
    get(_target, prop) {
      if (typeof prop !== "string") return undefined;

      if (prop === "text") {
        return (value: unknown): BlueprintTextNode => {
          if (typeof value === "function") {
            throw new Error(
              "createTemplate(): t.text() only accepts static values; use slot.text(props => ...) for dynamic text.",
            );
          }
          if (isTemplateTextSlot(value)) {
            return { [TEMPLATE_TEXT_BRAND]: true, kind: "text", staticText: "", slot: value };
          }
          if (isDomNode(value)) {
            throw new Error(
              "createTemplate(): t.text() cannot wrap a live DOM Node.",
            );
          }
          return { [TEMPLATE_TEXT_BRAND]: true, kind: "text", staticText: formatText(value) };
        };
      }

      if (FORBIDDEN_TEMPLATE_METHODS.has(prop)) {
        throw new Error(
          `createTemplate(): "t.${prop}" is not supported inside a static template skeleton; use defineComponent() for dynamic branches, lists, portals, refs, or forms.`,
        );
      }

      // Uppercase static attribute helpers (forbid On* event helpers and Ref)
      if (/^[A-Z]/.test(prop)) {
        if (prop.startsWith("On") && prop.length > 2) {
          throw new Error(
            `createTemplate(): "t.${prop}" is not supported in a static skeleton; use slot.on("${prop.slice(2).toLowerCase()}", (props, event) => ...) instead.`,
          );
        }
        return (...args: unknown[]): AttrDescriptor => {
          const desc = (h as unknown as Record<string, (...a: unknown[]) => AttrDescriptor>)[
            prop
          ]!(...args);
          validateStaticAttrDescriptor(prop, desc);
          return desc;
        };
      }

      return makeTemplateTag(prop);
    },
  }) as unknown as TemplateBuilder<P>;
}

function compileBlueprintInstructions<P>(
  root: BlueprintElementNode,
): SlotInstruction<P>[] {
  const instructions: SlotInstruction<P>[] = [];

  const walk = (node: BlueprintChildNode, path: readonly number[]): void => {
    if (node.kind === "text") {
      if (node.slot) {
        instructions.push({
          kind: "text",
          path,
          accessor: node.slot.accessor,
        });
      }
      return;
    }

    const classAccessors: Array<(props: P) => ClassValue> = [];
    const styleAccessors: Array<(props: P) => StyleObject | null | undefined> = [];
    for (const slot of node.attrSlots) {
      const slotKind = slot[TEMPLATE_SLOT_BRAND];
      if (slotKind === "class") {
        classAccessors.push(slot.accessor as (props: P) => ClassValue);
      } else if (slotKind === "style") {
        styleAccessors.push(slot.accessor as (props: P) => StyleObject | null | undefined);
      } else if (slotKind === "attr") {
        instructions.push({
          kind: "attr",
          path,
          name: slot.name!,
          accessor: slot.accessor!,
        });
      } else if (slotKind === "prop") {
        instructions.push({
          kind: "prop",
          path,
          name: slot.name!,
          accessor: slot.accessor!,
        });
      } else if (slotKind === "event") {
        instructions.push({
          kind: "event",
          path,
          event: slot.name!,
          handler: slot.handler!,
        });
      }
    }

    if (classAccessors.length > 0) {
      const staticClass =
        node.staticClasses.length > 0 ? classValueToString(node.staticClasses) : "";
      instructions.push({
        kind: "class",
        path,
        staticClass,
        accessors: classAccessors,
      });
    }

    if (styleAccessors.length > 0) {
      const staticStyleEntries: Array<readonly [string, string]> = [];
      for (const d of node.staticDescriptors) {
        if (d.kind === "style" && d.value && typeof d.value === "object") {
          for (const [k, v] of Object.entries(d.value as Record<string, unknown>)) {
            if (v != null) staticStyleEntries.push([k.startsWith("--") ? k : camelToKebab(k), String(v)]);
          }
        }
      }
      instructions.push({ kind: "style", path, staticStyleEntries, accessors: styleAccessors });
    }

    for (const d of node.staticDescriptors) {
      if (d.kind === "prop" && d.name === "indeterminate") {
        instructions.push({ kind: "static-prop", path, name: d.name, value: d.value });
      }
    }

    for (let i = 0; i < node.children.length; i++) {
      walk(node.children[i]!, [...path, i]);
    }
  };

  walk(root, []);
  return instructions;
}

function materializeBlueprintNode(
  doc: Document,
  node: BlueprintChildNode,
): Node {
  if (node.kind === "text") {
    return doc.createTextNode(node.staticText);
  }

  const el = node.namespace
    ? doc.createElementNS(node.namespace, node.tag)
    : doc.createElement(node.tag);

  // Build children FIRST (preserves <select> <option> before value application).
  for (let i = 0; i < node.children.length; i++) {
    el.appendChild(materializeBlueprintNode(doc, node.children[i]!));
  }

  // Apply static attributes/props/styles/classes on the inert skeleton.
  const hasDynamicStyle = node.attrSlots.some(
    (s) => s[TEMPLATE_SLOT_BRAND] === "style",
  );
  for (const d of node.staticDescriptors) {
    if (d.kind === "attr") {
      applyAttrValue(el, d.name!, d.value);
    } else if (d.kind === "prop") {
      applyPropValue(el, d.name!, d.value);
    } else if (d.kind === "style" && !hasDynamicStyle) {
      applyStaticStyleObject(el, d.value as StyleObject | null | undefined);
    }
  }

  const hasDynamicClass = node.attrSlots.some(
    (s) => s[TEMPLATE_SLOT_BRAND] === "class",
  );
  if (node.staticClasses.length > 0 && !hasDynamicClass) {
    applyClassString(el, classValueToString(node.staticClasses));
  }

  return el;
}

function resolveNodeByPath(root: Node, path: readonly number[]): Node {
  let current: Node = root;
  for (let i = 0; i < path.length; i++) {
    const next = current.childNodes[path[i]!];
    if (!next) {
      throw new Error(
        `createTemplate(): failed to locate slot target at child path [${path.join(", ")}].`,
      );
    }
    current = next;
  }
  return current;
}

function bindTemplateEffect<T>(
  compute: () => T,
  apply: (next: T) => void,
): void {
  if (getOwner()) {
    runDomEffect(compute, apply);
    return;
  }
  createRoot(() => {
    runDomEffect(compute, apply);
  });
}

/**
 * Experimental slot-based static template compiler (`h.template`).
 *
 * - Compiles a pure static blueprint + integer child-index slot instructions
 *   ONCE without ever receiving a live row.
 * - Lazily builds and caches an inert DOM skeleton per `(template, document, generation)`.
 * - On each invocation `Template(props)`, clones the skeleton via `cloneNode(true)`
 *   (or materializes fresh under SSR `SSR_FLAG` with zero cross-request shared state),
 *   locates slot targets by integer child-index paths (preserving empty & adjacent
 *   text nodes), and installs managed Solid reactive effects & event listeners
 *   strictly on the clone under the active owner.
 */
export function createTemplate<P, R extends Node = HTMLElement>(
  definition: TemplateDefinition<P>,
): CompiledTemplate<P, R>;
export function createTemplate<P, R extends Node = HTMLElement>(
  name: string,
  definition: TemplateDefinition<P>,
): CompiledTemplate<P, R>;
export function createTemplate<P, R extends Node = HTMLElement>(
  nameOrDefinition: string | TemplateDefinition<P>,
  maybeDefinition?: TemplateDefinition<P>,
): CompiledTemplate<P, R> {
  const isNamed = typeof nameOrDefinition === "string";
  const definition = (isNamed ? maybeDefinition : nameOrDefinition) as TemplateDefinition<P>;
  if (typeof definition !== "function") {
    throw new TypeError("createTemplate() requires a template definition function (t, slot) => ...");
  }
  const templateName = isNamed ? nameOrDefinition : definition.name || undefined;

  // Build pure document-independent blueprint ONCE without any live row.
  const tBuilder = createTemplateStructureBuilder<P>();
  const slots = createTemplateSlots<P>();
  const rootBlueprint = definition(tBuilder, slots) as unknown;

  if (!isBlueprintElement(rootBlueprint)) {
    throw new Error(
      "createTemplate(): template definition must return a static element created with builder t (e.g. t.article([...])).",
    );
  }

  const instructions = compileBlueprintInstructions<P>(rootBlueprint);

  // Lazily cached inert DOM skeleton per (document, generation). NEVER holds owners/rows/requests.
  const skeletonByDoc = new WeakMap<
    object,
    { readonly generation: number; readonly skeleton: Node }
  >();

  const instantiate = (props: P): R => {
    const doc = document;
    const isSsr = Boolean((globalThis as Record<PropertyKey, unknown>)[SSR_FLAG]);

    let rootNode: Node;
    if (isSsr) {
      // Fresh tree per SSR render: zero shared mutable state across concurrent SSR requests.
      rootNode = materializeBlueprintNode(doc, rootBlueprint);
    } else {
      const gen = globalTemplateGeneration;
      let cached = skeletonByDoc.get(doc as unknown as object);
      if (!cached || cached.generation !== gen) {
        const skeleton = materializeBlueprintNode(doc, rootBlueprint);
        cached = { generation: gen, skeleton };
        skeletonByDoc.set(doc as unknown as object, cached);
      }
      rootNode = cached.skeleton.cloneNode(true);
    }

    // Install reactive bindings & event listeners strictly on this clone under the current owner.
    for (let i = 0; i < instructions.length; i++) {
      const instr = instructions[i]!;
      const target = resolveNodeByPath(rootNode, instr.path);

      switch (instr.kind) {
        case "text": {
          const textNode = target as Text;
          const accessor = instr.accessor;
          bindTemplateEffect(
            () => accessor(props),
            (next) => {
              const formatted = formatText(next);
              if (textNode.data !== formatted) textNode.data = formatted;
            },
          );
          break;
        }
        case "attr": {
          const el = target as Element;
          const attrName = instr.name;
          const accessor = instr.accessor;
          bindTemplateEffect(
            () => accessor(props),
            (next) => applyAttrValue(el, attrName, next),
          );
          break;
        }
        case "class": {
          const el = target as Element;
          const staticClass = instr.staticClass;
          const accessors = instr.accessors;
          bindTemplateEffect(
            () => {
              const parts: unknown[] = staticClass ? [staticClass] : [];
              for (let j = 0; j < accessors.length; j++) {
                parts.push(accessors[j]!(props));
              }
              return classValueToString(parts);
            },
            (next) => applyClassString(el, next),
          );
          break;
        }
        case "style": {
          const style = (target as { style?: CSSStyleDeclaration }).style;
          const { staticStyleEntries, accessors } = instr;
          let prevMap = new Map<string, string>();
          bindTemplateEffect(
            () => {
              const nextMap = new Map<string, string>(staticStyleEntries);
              for (const acc of accessors) {
                const obj = acc(props);
                if (obj && typeof obj === "object") {
                  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
                    if (v != null) nextMap.set(k.startsWith("--") ? k : camelToKebab(k), String(v));
                  }
                }
              }
              return nextMap;
            },
            (nextMap) => {
              if (!style) return;
              for (const k of prevMap.keys()) {
                if (!nextMap.has(k)) style.removeProperty(k);
              }
              for (const [k, v] of nextMap) {
                if (prevMap.get(k) !== v) style.setProperty(k, v);
              }
              prevMap = nextMap;
            },
          );
          break;
        }
        case "static-prop": {
          applyPropValue(target as Element, instr.name, instr.value);
          break;
        }
        case "prop": {
          const el = target as Element;
          const propName = instr.name;
          const accessor = instr.accessor;
          bindTemplateEffect(
            () => accessor(props),
            (next) => applyPropValue(el, propName, next),
          );
          break;
        }
        case "event": {
          if (isSsr) break;
          const el = target as Element;
          const eventName = instr.event;
          const handler = instr.handler;
          const listener = (event: Event): void => {
            handler(props, event);
          };
          el.addEventListener(eventName, listener);
          onCleanup(() => {
            try {
              el.removeEventListener(eventName, listener);
            } catch {
              /* ignore */
            }
          });
          break;
        }
      }
    }

    return rootNode as R;
  };

  const userSlotCount = instructions.reduce(
    (acc, instr) => acc + (instr.kind === "static-prop" ? 0 : 1),
    0,
  );

  return Object.assign(instantiate, {
    isTemplate: true as const,
    slotCount: userSlotCount,
    ...(templateName !== undefined ? { templateName } : {}),
  });
}
