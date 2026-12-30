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
  untrack,
  type Accessor,
  type Owner,
} from "solid-js";
import {
  h,
  hasAccessor,
  hasHMethod,
  isAttrDescriptor,
  isPropsObject,
  isShowTruthy,
  mountChildAtAnchor,
  mountShowAtAnchor,
  mountTemplateForAnchor,
  normalizeAttrsInput,
  onCleanup,
  runDomEffect,
  serializeTemplateForSsr,
  type TemplateForAnchorOptions,
  type TemplateHydrationRange,
} from "./index.js";
import {
  adoptTemplateRoot,
  applyAttrValue,
  applyClassString,
  applyPropValue,
  applyStyleObject,
  BOOLEAN_ATTRS,
  camelToKebab,
  classValueToString,
  createHtmlTemplate,
  createSsrHtmlChunk,
  delegateEvent,
  desiredAttrValue,
  escapeHtmlAttr,
  escapeHtmlText,
  FORBIDDEN_PROPS,
  formatText,
  getHydrationCursor,
  getTemplateGeneration,
  invalidateTemplateCache,
  isBooleanDomProp,
  isDomNode,
  isFn,
  isOnProp,
  isSsrEnv,
  primText,
  PROP_PROP_NAMES,
  serializeSsrChild,
  SSR_FLAG,
  SSR_HYDRATION_MARKERS,
  SSR_STRING_MODE,
  SVG_TAGS,
  VOID_ELEMENTS,
  WALK_CAPTURE,
  WALK_FIRST,
  WALK_NEXT,
  WALK_PARENT,
  walkTemplateNodes,
  warnHydrationMismatch,
} from "./template-runtime.js";
import {
  ATTR_BRAND,
  type AttrDescriptor,
  type BaseStreamOrView,
  type ClassValue,
  type CollectionLike,
  type DomChild,
  type Html,
  type StyleObject,
  type SvgOnlyTagName,
  type Truthy,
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
  getTemplateGeneration,
  invalidateTemplateCache,
  type DomBindingAttribution,
  type DomBindingKind,
  type SourceSpan,
};

const DEVTOOLS_SCOPE_SYMBOL = Symbol("uivm.dom.devtoolsScope");
const UNSET = Symbol("uivm.dom.unset");

interface ActiveDevtoolsTemplateScope {
  attach(node: Node, templateName: string | undefined, tag: string): void;
}
let activeDevtoolsTemplateScope: ActiveDevtoolsTemplateScope | undefined;

function normalizePropValue(name: string, value: unknown): unknown {
  return isBooleanDomProp(name) ? Boolean(value) : name === "value" ? formatText(value) : value;
}

function normalizeStyleSnapshot(style: unknown): string {
  if (!style || typeof style !== "object") return "";
  return Object.entries(style as Record<string, unknown>)
    .filter(([, v]) => v != null)
    .map(([k, v]) => `${camelToKebab(k)}:${v}`)
    .sort()
    .join(";");
}

// ---------------------------------------------------------------------------
// 1. Higher-order `defineComponent` + Effect-style `Component` companion
// ---------------------------------------------------------------------------

export type ComponentBody<P, B = Html, R = Node> = (builder: B, props: P) => R;

type PropsArgs<P> = [P] extends [void] ? [props?: P] : [{}] extends [P] ? [props?: P] : [props: P];

export interface DefinedComponent<P, B = Html, R = Node> {
  (...args: PropsArgs<P>): R;
  readonly __ivmComponent: true;
  readonly componentName?: string;
  with(builder: B, ...args: PropsArgs<P>): R;
  with<N = R>(builder: Record<string, any>, ...args: PropsArgs<P>): N;
}

export interface ComponentClassInstance<P, B = Html, R = DomChild> {
  readonly Props: P;
  render(h: B, props: P): R;
}

export type ComponentClassBase<
  P = Record<string, never>,
  B = Html,
  R = DomChild,
> = (abstract new () => ComponentClassInstance<P, B, R>) & {
  readonly __ivmComponent: true;
  readonly componentName: string;
  render<T extends ComponentClassInstance<P, B, R>>(
    this: new () => T,
    ...args: PropsArgs<P>
  ): ReturnType<T["render"]>;
  with<T extends ComponentClassInstance<P, B, R>>(
    this: new () => T,
    builder: B,
    ...args: PropsArgs<P>
  ): ReturnType<T["render"]>;
  with<N = R>(builder: Record<string, any>, ...args: PropsArgs<P>): N;
};

export interface ComponentNamespace {
  make<P = void, B = Html, R = DomChild>(
    fn: ComponentBody<P, B, R>,
  ): DefinedComponent<P, B, R>;
  make<P = void, B = Html, R = DomChild>(
    name: string,
    fn: ComponentBody<P, B, R>,
  ): DefinedComponent<P, B, R>;
  make<P = Record<string, never>, B = Html, R = DomChild>(
    name: string,
  ): ComponentClassBase<P, B, R>;
  Class<P = Record<string, never>, B = Html, R = DomChild>(
    name: string,
  ): ComponentClassBase<P, B, R>;
  is(
    value: unknown,
  ): value is DefinedComponent<any, any, any> | ComponentClassBase<any, any, any>;
}

function invokeScoped<N>(
  builder: any,
  componentName: string | undefined,
  fn: (scopedBuilder: any) => N,
): N {
  const scopeFn = builder && typeof builder === "object" ? builder[DEVTOOLS_SCOPE_SYMBOL] : undefined;
  return isFn(scopeFn) ? scopeFn(componentName, fn) : fn(builder);
}

/**
 * Defines a reusable higher-order DOM component with strictly lexical builder
 * injection (zero mutable process-wide renderer global).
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
  if (!isFn(body)) throw new TypeError("defineComponent() requires a component body function.");
  const componentName = isNamed ? nameOrBody : body.name || undefined;

  const fn: any = (props?: P): R => body(h as unknown as B, props as P);
  fn.__ivmComponent = true;
  if (componentName !== undefined) fn.componentName = componentName;
  fn.with = <N = R>(builder: any, props?: P): N =>
    invokeScoped<N>(builder, componentName, (b) => body(b, props as P) as unknown as N);
  return fn as DefinedComponent<P, B, R>;
}

function makeComponentClass<P = Record<string, never>, B = Html, R = DomChild>(
  name: string,
): ComponentClassBase<P, B, R> {
  abstract class Base {
    static readonly __ivmComponent = true as const;
    static readonly componentName = name;
    readonly Props!: P;
    abstract render(h: B, props: P): R;
    static render(this: any, p?: P): R { return this.with(h, p); }
    static with<N = R>(this: any, b: any, p?: P): N { return invokeScoped<N>(b, this.componentName, (s) => new this().render(s, p)); }
  }
  return Base as unknown as ComponentClassBase<P, B, R>;
}

/**
 * Effect-style companion namespace for DOM components:
 * - `Component.make(name, fn)` / `Component.make(fn)` — functional `defineComponent` alias
 * - `Component.make<Props>(name)` / `Component.Class<Props>(name)` — class-tag base constructor
 * - `Component.is(value)` — runtime guard matching both functional & class components
 */
export const Component: ComponentNamespace = {
  make: ((a: any, b?: any) =>
    typeof a === "string" && b === undefined ? makeComponentClass(a) : defineComponent(a, b)) as ComponentNamespace["make"],
  Class: makeComponentClass,
  is: (v: unknown): v is DefinedComponent<any, any, any> | ComponentClassBase<any, any, any> =>
    isFn(v) && (v as any).__ivmComponent === true,
};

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
export function createDevtoolsRecorder(options?: DevtoolsRecorderOptions): DevtoolsRecorder {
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

  const addSet = (m: Map<string, Set<string>>, k: string, v: string) => {
    let s = m.get(k);
    if (!s) m.set(k, (s = new Set()));
    s.add(v);
  };
  const pushEvent = (e: DevtoolsTraceEvent): void => {
    if (maxEvents > 0) {
      eventList.push(e);
      if (eventList.length > maxEvents) eventList.splice(0, eventList.length - maxEvents);
    }
    for (const l of [...listeners]) try { l(e); } catch {}
  };
  const emitAttr = (type: DevtoolsTraceEvent["type"], a: DomBindingAttribution, extra?: Partial<DevtoolsTraceEvent>) =>
    pushEvent({ type, bindingId: a.bindingId, ownerId: a.ownerId, componentName: a.componentName, kind: a.kind, timestamp: Date.now(), ...extra });

  return {
    get bindings() { return bindingsMap; },
    get edges() { return edgeList; },
    get events() { return eventList; },
    get activeOwners() { return activeOwnersSet; },
    recordBinding(a) {
      bindingsMap.set(a.bindingId, a);
      activeOwnersSet.add(a.ownerId);
      addSet(ownerBindingsMap, a.ownerId, a.bindingId);
      emitAttr("mount", a);
    },
    recordEdge(p, c) {
      if (p === c) return;
      const k = `${p}\0${c}`;
      if (edgeKeys.has(k)) return;
      edgeKeys.add(k);
      edgeList.push({ parentBindingId: p, childBindingId: c });
      addSet(parentToChildren, p, c);
      childToParent.set(c, p);
      const child = bindingsMap.get(c);
      if (child && child.parentBindingId === undefined) child.parentBindingId = p;
      pushEvent({ type: "edge", bindingId: c, ownerId: child?.ownerId ?? bindingsMap.get(p)?.ownerId ?? "unknown", parentBindingId: p, childBindingId: c, timestamp: Date.now() });
    },
    recordCompute(a, changed, deps) { emitAttr("compute", a, { changed, deps }); },
    recordDomWrite(a) { emitAttr("dom-write", a, { changed: true }); },
    disposeOwner(ownerId) {
      activeOwnersSet.delete(ownerId);
      const ids = ownerBindingsMap.get(ownerId);
      if (!ids) return;
      ownerBindingsMap.delete(ownerId);
      for (const id of ids) {
        const a = bindingsMap.get(id);
        bindingsMap.delete(id);
        parentToChildren.delete(id);
        const p = childToParent.get(id);
        if (p !== undefined) (parentToChildren.get(p)?.delete(id), childToParent.delete(id));
        a ? emitAttr("dispose", a) : pushEvent({ type: "dispose", bindingId: id, ownerId, timestamp: Date.now() });
      }
      if (edgeList.length) {
        edgeList = edgeList.filter((e) => {
          const drop = ids.has(e.parentBindingId) || ids.has(e.childBindingId);
          if (drop) edgeKeys.delete(`${e.parentBindingId}\0${e.childBindingId}`);
          return !drop;
        });
      }
    },
    getBindingsByComponent: (n) => [...bindingsMap.values()].filter((b) => b.componentName === n),
    getBindingsByOwner: (o) => [...(ownerBindingsMap.get(o) ?? [])].map((id) => bindingsMap.get(id)!).filter(Boolean),
    getChildrenOf: (p) => [...(parentToChildren.get(p) ?? [])],
    getParentOf: (c) => childToParent.get(c),
    subscribe: (l) => (listeners.add(l), () => { listeners.delete(l); }),
    reset() {
      for (const c of [bindingsMap, ownerBindingsMap, activeOwnersSet, edgeKeys, parentToChildren, childToParent]) c.clear();
      edgeList = [];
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

const isTrackableObject = (v: unknown): v is object =>
  v !== null &&
  typeof v === "object" &&
  !isDomNode(v) &&
  !(v instanceof Date || v instanceof RegExp || v instanceof Error || (typeof Promise !== "undefined" && v instanceof Promise));

const shadowDesc = (d: PropertyDescriptor): PropertyDescriptor => ({
  enumerable: d.enumerable,
  configurable: true,
  writable: true,
  value: "value" in d ? d.value : undefined,
});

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
    if (d) Object.defineProperty(shadow, k, shadowDesc(d));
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
  const finish = (val: unknown, path: string): unknown => {
    if (frame) {
      frame.sawTrackedRead = true;
      if (isTrackableObject(val)) {
        const b: PendingBranchRead = { path, descended: false };
        frame.pendingBranches.push(b);
        return wrapTrackedObject(val, path, onFieldRead, b, frame);
      }
      frame.deps.add(path);
      frame.readCount++;
      return val;
    }
    return isTrackableObject(val) ? wrapTrackedObject(val, path, onFieldRead, undefined, undefined) : val;
  };
  return new Proxy(proxyTarget, {
    get(_obj, prop) {
      const raw = Reflect.get(target, prop);
      if (typeof prop === "symbol") return typeof raw === "function" ? raw.bind(target) : raw;
      if (typeof raw === "function") {
        if (prop === "toString" || prop === "valueOf" || prop === "toJSON" || prop === "constructor") return raw.bind(target);
        const callPath = prefix ? `${prefix}.${prop}()` : `${prop}()`;
        return (...args: unknown[]) => {
          if (parentBranch) parentBranch.descended = true;
          const res = Reflect.apply(raw, target, args);
          onFieldRead?.(callPath);
          return finish(res, callPath);
        };
      }
      const fieldPath = prefix ? `${prefix}.${prop}` : prop;
      if (parentBranch) parentBranch.descended = true;
      onFieldRead?.(fieldPath);
      return finish(raw, fieldPath);
    },
    has: (_o, p) => Reflect.has(target, p),
    ownKeys: () => Reflect.ownKeys(target),
    getOwnPropertyDescriptor(_o, p) {
      const d = Reflect.getOwnPropertyDescriptor(target, p);
      return !d || !usingShadow ? d : shadowDesc(d);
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

export function withDevtools<B extends Record<string, any> = Html>(
  baseBuilder: B,
  recorder: DevtoolsRecorderLike,
  options?: DevtoolsBuilderOptions,
): B {
  const DEVTOOLS_LIST_HELPERS = new Set("list keyedList".split(" "));
  const DEVTOOLS_BRANCH_HELPERS = new Set("matchEntry matchOne when show switch matchTag for repeat portal catchError".split(" "));
  const DEVTOOLS_PASSTHROUGH_HELPERS = new Set("match matchError intersect ref bindInput bindCheckbox bindSelect dialog formFor field submit filterBar search selectField resetFilters".split(" "));
  const isAttrsArgLike = (v: unknown): boolean =>
    v == null || v === false || isAttrDescriptor(v) || (Array.isArray(v) && v.every(isAttrsArgLike));
  const collectDescriptorBindings = (v: unknown, out: DomBindingAttribution[]): void => {
    if (Array.isArray(v)) for (const x of v) collectDescriptorBindings(x, out);
    else if (isAttrDescriptor(v)) { const b = descriptorBindingMap.get(v); if (b) out.push(b); }
  };
  const collectChildNodes = (v: unknown, out: Node[]): void => {
    if (isDomNode(v)) out.push(v);
    else if (Array.isArray(v)) for (const x of v) collectChildNodes(x, out);
  };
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
    const binding: any = {
      componentName,
      bindingId: `${idPrefix}:${nextBindingSeq++}`,
      kind,
      ownerId: ownerState.ownerId,
      readCount: 0,
      computeCount: 0,
      domWriteCount: 0,
      deps: [],
    };
    if (extra?.tag !== undefined) binding.tag = extra.tag;
    if (extra?.attrName !== undefined) binding.attrName = extra.attrName;
    if (options?.definitionId !== undefined) binding.definitionId = options.definitionId;
    if (options?.sourceSpan !== undefined) binding.sourceSpan = options.sourceSpan;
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
      for (const b of frame.pendingBranches) if (!b.descended) (frame.deps.add(b.path), frame.readCount++);
      binding.computeCount++;
      if (frame.sawTrackedRead) {
        binding.readCount += frame.readCount;
        binding.deps = [...frame.deps];
      } else if (binding.deps.length > 0) binding.deps = [];
      const changed = evaluateChange(result);
      if (changed) {
        binding.domWriteCount++;
        recorder.recordDomWrite?.(binding);
      }
      recorder.recordCompute?.(binding, changed, binding.deps, frame.readCount);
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
      let prevKind: 0 | 1 | 2 = 0; // 0=unset, 1=primitive, 2=node
      let prevValue: unknown = "";
      return () =>
        executeTrackedCompute(binding, fn, (r) => {
          const p = primText(r);
          const isPrim = p !== undefined;
          const next = isPrim ? p : r;
          const didChange = (isPrim ? prevKind === 2 : prevKind !== 2) || !Object.is(prevValue, next);
          prevKind = isPrim ? 1 : 2;
          prevValue = next;
          return didChange;
        });
    }
    return child;
  };

  const wrapTrackedPropFn = (
    kind: "class" | "style" | "prop" | "attr",
    name: string,
    fn: () => unknown,
    componentName: string | undefined,
    ownerState: OwnerTrackState,
  ): { readonly binding: DomBindingAttribution; readonly wrapped: () => unknown } => {
    const binding = createBinding(componentName, kind, ownerState, { attrName: name });
    let prev: unknown =
      kind === "prop"
        ? isBooleanDomProp(name) ? false : name === "value" ? "" : UNSET
        : kind === "attr"
          ? null
          : "";
    const wrapped = () =>
      executeTrackedCompute(binding, fn, (raw) => {
        const next =
          kind === "class"
            ? raw
            : kind === "style"
              ? normalizeStyleSnapshot(raw)
              : kind === "prop"
                ? normalizePropValue(name, raw)
                : desiredAttrValue(name, raw);
        const changed = !Object.is(prev, next);
        prev = next;
        return changed;
      });
    return { binding, wrapped };
  };

  const wrapDescriptorValue = (
    desc: AttrDescriptor,
    componentName: string | undefined,
    ownerState: OwnerTrackState,
  ): AttrDescriptor => {
    const k = desc.kind;
    if (k === "event" || k === "ref" || k === "key") return desc;
    const isCls = k === "class";
    if (isCls ? !hasAccessor(desc.value) : typeof desc.value !== "function") return desc;
    const name = isCls || k === "style" ? k : (desc.name ?? "");
    const raw = desc.value;
    const { binding, wrapped } = wrapTrackedPropFn(k, name, isCls ? () => classValueToString(raw) : (raw as () => unknown), componentName, ownerState);
    const out: any = { [ATTR_BRAND]: true, kind: k, value: wrapped };
    if (!isCls && k !== "style") out.name = name;
    descriptorBindingMap.set(out, binding);
    return out;
  };

  const wrapPlainPropsObject = (
    propsObj: Record<string, unknown>,
    componentName: string | undefined,
    ownerState: OwnerTrackState,
    createdBindings: DomBindingAttribution[],
  ): Record<string, unknown> => {
    let cloned: Record<string, unknown> | undefined;
    const setCloned = (k: string, v: unknown) => {
      if (!cloned) cloned = { ...propsObj };
      cloned[k] = v;
    };
    if (propsObj.attrs !== undefined) collectDescriptorBindings(propsObj.attrs, createdBindings);

    for (const [key, value] of Object.entries(propsObj)) {
      if (key === "attrs" || key === "bind" || key === "ref" || key === "key" || value === undefined || isOnProp(key)) continue;
      if (key === "class") {
        if (hasAccessor(value)) {
          const { binding, wrapped } = wrapTrackedPropFn("class", "class", () => classValueToString(value), componentName, ownerState);
          createdBindings.push(binding);
          setCloned(key, wrapped);
        }
        continue;
      }
      if (typeof value !== "function") continue;
      const kind = key === "style" ? "style" : key in PROP_PROP_NAMES ? "prop" : "attr";
      const name = kind === "prop" ? PROP_PROP_NAMES[key]! : key;
      const { binding, wrapped } = wrapTrackedPropFn(kind, name, value as () => unknown, componentName, ownerState);
      createdBindings.push(binding);
      setCloned(key, wrapped);
    }
    return cloned ?? propsObj;
  };

  const makeScopedBuilder = (componentName: string | undefined): B => {
    const cacheKey = componentName ?? "\0__default__";
    const existing = scopedProxies.get(cacheKey);
    if (existing) return existing;

    // Cache wrapped tag & helper functions per scoped proxy (never per DOM node!)
    const memberCache = new Map<string, unknown>();

    const makeTemplateScope = (name: string | undefined): ActiveDevtoolsTemplateScope => ({
      attach(node, tplName, tag) {
        const ownerState = getOwnerState();
        const binding = createBinding(tplName ?? name, "component", ownerState, { tag });
        attachNodeAttribution(node, binding, ownerState);
      },
    });

    const scopedProxy = new Proxy(baseBuilder, {
      get(target, prop, receiver) {
        if (prop === DEVTOOLS_SCOPE_SYMBOL) {
          return <N>(
            childComponentName: string | undefined,
            fn: (scoped: B) => N,
          ): N => {
            const effectiveName = childComponentName ?? componentName;
            const prevScope = activeDevtoolsTemplateScope;
            activeDevtoolsTemplateScope = makeTemplateScope(effectiveName);
            try {
              return fn(makeScopedBuilder(effectiveName));
            } finally {
              activeDevtoolsTemplateScope = prevScope;
            }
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

        const cache = (fn: unknown) => (memberCache.set(prop, fn), fn);

        if (prop === "template") {
          return cache((...args: unknown[]) => {
            const compiled = original.apply(target, args) as CompiledTemplate<any, any>;
            const scope = makeTemplateScope(componentName);
            return Object.assign((props: any) => {
              const prev = activeDevtoolsTemplateScope;
              activeDevtoolsTemplateScope = scope;
              try { return compiled(props); } finally { activeDevtoolsTemplateScope = prev; }
            }, compiled);
          });
        }

        if (prop === "text") {
          return cache((value: unknown): Node => {
            const ownerState = getOwnerState();
            const binding = createBinding(componentName, "text", ownerState);
            let node: Node;
            if (typeof value === "function") {
              let prev = "";
              node = original.call(target, () =>
                executeTrackedCompute(binding, value as () => unknown, (raw) => {
                  const next = formatText(raw);
                  const ch = !Object.is(prev, next);
                  prev = next;
                  return ch;
                }),
              ) as Node;
            } else {
              binding.computeCount = 1;
              if (formatText(value) !== "") binding.domWriteCount = 1;
              node = original.call(target, value) as Node;
            }
            if (isDomNode(node)) attachNodeAttribution(node, binding, ownerState);
            return node;
          });
        }

        if (/^[A-Z]/.test(prop)) {
          return cache((...args: unknown[]) => {
            const r = original.apply(target, args);
            return isAttrDescriptor(r) ? wrapDescriptorValue(r, componentName, getOwnerState()) : r;
          });
        }

        if (DEVTOOLS_LIST_HELPERS.has(prop)) {
          return cache((...args: unknown[]) => {
            const ownerState = getOwnerState();
            const result = original.apply(target, args);
            if (isDomNode(result)) {
              const binding = createBinding(componentName, "list", ownerState, { tag: (result as Element).localName ?? prop });
              attachNodeAttribution(result, binding, ownerState);
              const attrs = (args[1] as { readonly attrs?: unknown } | undefined)?.attrs;
              if (attrs !== undefined) {
                const bs: DomBindingAttribution[] = [];
                collectDescriptorBindings(attrs, bs);
                for (const b of bs) recorder.recordEdge(binding.bindingId, b.bindingId);
              }
            }
            return result;
          });
        }

        if (DEVTOOLS_BRANCH_HELPERS.has(prop)) {
          return cache((...args: unknown[]) => {
            const ownerState = getOwnerState();
            const result = original.apply(target, args);
            if (isDomNode(result)) attachNodeAttribution(result, createBinding(componentName, "branch", ownerState, { tag: prop }), ownerState);
            return result;
          });
        }

        if (DEVTOOLS_PASSTHROUGH_HELPERS.has(prop)) {
          return cache((...args: unknown[]) => original.apply(target, args));
        }

        return cache((...args: unknown[]) => {
          const ownerState = getOwnerState();
          const attrB: DomBindingAttribution[] = [];
          const childB: DomBindingAttribution[] = [];
          const explicit: Node[] = [];
          const wrapRest = (list: unknown[]) =>
            list.map((c) => (collectChildNodes(c, explicit), wrapReactiveChildArg(c, componentName, ownerState, childB)));
          let callArgs = args;
          if (args.length) {
            const first = args[0];
            if (isAttrsArgLike(first)) {
              collectDescriptorBindings(first, attrB);
              if (args.length > 1) callArgs = [first, ...wrapRest(args.slice(1))];
            } else if (isPropsObject(first)) {
              const wp = wrapPlainPropsObject(first, componentName, ownerState, attrB);
              callArgs = args.length > 1 ? [wp, ...wrapRest(args.slice(1))] : [wp];
            } else {
              callArgs = wrapRest(args);
            }
          }
          const node = original.apply(target, callArgs);
          if (isDomNode(node)) {
            const elB = createBinding(componentName, "element", ownerState, { tag: prop });
            attachNodeAttribution(node, elB, ownerState);
            for (const b of attrB) recorder.recordEdge(elB.bindingId, b.bindingId);
            for (const b of childB) recorder.recordEdge(elB.bindingId, b.bindingId);
            const linked = new Set<string>();
            const linkNode = (cn: Node) => {
              const ca = nodeAttributionMap.get(cn);
              if (ca && ca.bindingId !== elB.bindingId && ca.parentBindingId === undefined && !linked.has(ca.bindingId)) {
                linked.add(ca.bindingId);
                recorder.recordEdge(elB.bindingId, ca.bindingId);
              }
            };
            for (const cn of explicit) linkNode(cn);
            if (node.childNodes) for (let i = 0; i < node.childNodes.length; i++) linkNode(node.childNodes[i]!);
          }
          return node;
        });
      },
    });

    scopedProxies.set(cacheKey, scopedProxy);
    return scopedProxy;
  };

  return makeScopedBuilder(options?.componentName);
}

// ---------------------------------------------------------------------------
// 3. Template Engine v2 (`createTemplate` / `h.template`)
// ---------------------------------------------------------------------------

const TEMPLATE_NODE_BRAND = Symbol("uivm.template.node");
const TEMPLATE_TEXT_BRAND = Symbol("uivm.template.text");
const TEMPLATE_SLOT_BRAND = Symbol("uivm.template.slot");

export interface TemplateTextSlot<P> {
  readonly [TEMPLATE_SLOT_BRAND]: "text";
  readonly accessor: (props: P) => string | number | bigint | null | undefined;
}

export interface TemplateAttrSlot<P, El extends Element = Element> {
  readonly [TEMPLATE_SLOT_BRAND]: "attr" | "class" | "style" | "prop" | "event" | "ref";
  readonly name?: string;
  readonly accessor?: (props: P) => unknown;
  readonly handler?: (props: P, event: any) => void;
  readonly refCallback?: (el: El, props: P) => void | (() => void);
}

export interface TemplateChildSlot<P> {
  readonly [TEMPLATE_SLOT_BRAND]: "child";
  readonly accessor: (props: P) => DomChild;
}

export interface TemplateShowSlot<P, V = any> {
  readonly [TEMPLATE_SLOT_BRAND]: "show";
  readonly when: (props: P) => V;
  readonly render: (value: () => Truthy<V>, props: P) => DomChild;
  readonly fallback?: (props: P) => DomChild;
}

export interface TemplateForSlotOptions<Item, P> {
  readonly render:
    | ((item: Accessor<Item>, keyOrIndex: any, props: P) => DomChild)
    | CompiledTemplate<any, any>;
  readonly mapProps?: (item: any, keyOrIndex: any, props: P) => any;
  readonly empty?: (props: P) => DomChild;
  readonly loading?: (props: P) => DomChild;
  readonly keyed?: ((item: Item) => string | number) | boolean;
  readonly disposeStream?: boolean;
}

export type TemplateForItem<S> =
  S extends CollectionLike<infer Item, any>
    ? Item
    : S extends BaseStreamOrView<infer Item, any>
      ? Item
      : S extends readonly (infer Item)[] | null | undefined | false
        ? Item
        : any;

export type TemplateForKey<S, K> =
  S extends CollectionLike<any, infer TKey>
    ? TKey
    : S extends BaseStreamOrView<any, any>
      ? string
      : [K] extends [false]
        ? number
        : Accessor<number>;

export type TemplateForRenderItem<S, K> =
  S extends CollectionLike<infer Item, any> | BaseStreamOrView<infer Item, any>
    ? Accessor<Item>
    : [K] extends [false]
      ? Accessor<TemplateForItem<S>>
      : TemplateForItem<S>;

export interface TemplateForSlot<P, Item = any> {
  readonly [TEMPLATE_SLOT_BRAND]: "for";
  readonly source: (props: P) => any;
  readonly options: TemplateForSlotOptions<Item, P>;
}

export type TemplateStructuralSlot<P> =
  | TemplateChildSlot<P>
  | TemplateShowSlot<P, any>
  | TemplateForSlot<P, any>;

export type TemplateSlot<P> =
  | TemplateTextSlot<P>
  | TemplateAttrSlot<P, any>
  | TemplateStructuralSlot<P>;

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
  on<K extends keyof HTMLElementEventMap>(
    event: K,
    handler: (props: P, event: HTMLElementEventMap[K]) => void,
  ): TemplateAttrSlot<P>;
  on<E extends Event = Event>(
    event: string,
    handler: (props: P, event: E) => void,
  ): TemplateAttrSlot<P>;
  ref<El extends Element = Element>(
    callback: (el: El, props: P) => void | (() => void),
  ): TemplateAttrSlot<P, El>;
  child(accessor: (props: P) => DomChild): TemplateChildSlot<P>;
  show<V>(
    when: (props: P) => V,
    render: (value: () => Truthy<V>, props: P) => DomChild,
    fallback?: (props: P) => DomChild,
  ): TemplateShowSlot<P, V>;
  for<S, TP = Accessor<TemplateForItem<S>>>(
    source: (props: P) => S,
    opts: {
      readonly keyed: (item: TemplateForItem<S>) => string | number;
      readonly render:
        | ((
            item: Accessor<TemplateForItem<S>>,
            index: Accessor<number>,
            props: P,
          ) => DomChild)
        | CompiledTemplate<TP, any>;
      readonly mapProps?: (
        item: Accessor<TemplateForItem<S>>,
        index: Accessor<number>,
        props: P,
      ) => TP;
      readonly empty?: (props: P) => DomChild;
    },
  ): TemplateForSlot<P, TemplateForItem<S>>;
  for<S, K extends boolean = true, TP = TemplateForRenderItem<S, K>>(
    source: (props: P) => S,
    opts: {
      readonly keyed?: K;
      readonly render:
        | ((
            item: TemplateForRenderItem<S, K>,
            keyOrIndex: TemplateForKey<S, K>,
            props: P,
          ) => DomChild)
        | CompiledTemplate<TP, any>;
      readonly mapProps?: (
        item: TemplateForRenderItem<S, K>,
        keyOrIndex: TemplateForKey<S, K>,
        props: P,
      ) => TP;
      readonly empty?: (props: P) => DomChild;
      readonly loading?: (props: P) => DomChild;
      readonly disposeStream?: boolean;
    },
  ): TemplateForSlot<P, TemplateForItem<S>>;
}

interface BlueprintTextNode {
  readonly [TEMPLATE_TEXT_BRAND]: true;
  readonly k: 1;
  readonly t: string;
  readonly s?: TemplateTextSlot<any>;
  i?: number;
}

interface BlueprintAnchorNode {
  readonly k: 2;
  readonly s: TemplateStructuralSlot<any>;
  i?: number;
}

interface BlueprintElementNode {
  readonly [TEMPLATE_NODE_BRAND]: true;
  readonly k: 0;
  readonly tag: string;
  readonly ns?: 1;
  readonly sd: readonly AttrDescriptor[];
  readonly sc: readonly string[];
  readonly as: readonly TemplateAttrSlot<any>[];
  readonly ch: readonly BlueprintChildNode[];
  i?: number;
}

type BlueprintChildNode = BlueprintElementNode | BlueprintTextNode | BlueprintAnchorNode;

export interface TemplateElementNode<P = any> {
  readonly [TEMPLATE_NODE_BRAND]: true;
  readonly tag: string;
  /** Phantom type parameter preserving `P` inference. */
  readonly __props?: P;
}

export type TemplateChild<P> =
  | TemplateElementNode<P>
  | TemplateTextSlot<P>
  | TemplateStructuralSlot<P>
  | string
  | number
  | bigint
  | boolean
  | null
  | undefined
  | readonly TemplateChild<P>[];

export type TemplateAttrValue<P, El extends Element = Element> =
  | TemplateAttrSlot<P, El>
  | AttrDescriptor
  | TemplateStaticProps
  | false
  | null
  | undefined
  | readonly TemplateAttrValue<P, El>[];

export type TemplateStaticProps = {
  readonly class?: ClassValue;
  readonly style?: StyleObject | null | undefined;
  readonly attrs?: AttrDescriptor | false | null | undefined | readonly (AttrDescriptor | false | null | undefined)[];
  readonly [key: string]: unknown;
};

export type TemplateAttrsInput<P, El extends Element = Element> = TemplateAttrValue<P, El>;

export type TemplateTagBuilder<P, El extends Element = Element> = {
  (): TemplateElementNode<P>;
  (attrs: TemplateAttrsInput<P, El>, ...children: readonly TemplateChild<P>[]): TemplateElementNode<P>;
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
  readonly [K in keyof HTMLElementTagNameMap]: TemplateTagBuilder<P, HTMLElementTagNameMap[K]>;
} & {
  readonly [K in SvgOnlyTagName]: TemplateTagBuilder<P, SVGElementTagNameMap[K]>;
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
  readonly html: string;
  readonly walkOps: readonly number[];
  readonly hasStructuralSlots: boolean;
}

type CompiledInstruction<P> =
  | {
      readonly kind: "text";
      readonly targetIndex: number;
      readonly accessor: (props: P) => string | number | bigint | null | undefined;
    }
  | {
      readonly kind: "attr";
      readonly targetIndex: number;
      readonly name: string;
      readonly accessor: (props: P) => unknown;
    }
  | {
      readonly kind: "class";
      readonly targetIndex: number;
      readonly staticClass: string;
      readonly accessors: readonly ((props: P) => ClassValue)[];
    }
  | {
      readonly kind: "style";
      readonly targetIndex: number;
      readonly staticStyleEntries: readonly (readonly [string, string])[];
      readonly accessors: readonly ((props: P) => StyleObject | null | undefined)[];
    }
  | {
      readonly kind: "static-prop";
      readonly targetIndex: number;
      readonly name: string;
      readonly value: unknown;
    }
  | {
      readonly kind: "prop";
      readonly targetIndex: number;
      readonly name: string;
      readonly accessor: (props: P) => unknown;
    }
  | {
      readonly kind: "event";
      readonly targetIndex: number;
      readonly event: string;
      readonly handler: (props: P, event: any) => void;
    }
  | {
      readonly kind: "ref";
      readonly targetIndex: number;
      readonly refCallback: (el: Element, props: P) => void | (() => void);
    }
  | {
      readonly kind: "child";
      readonly targetIndex: number;
      readonly accessor: (props: P) => DomChild;
    }
  | {
      readonly kind: "show";
      readonly targetIndex: number;
      readonly when: (props: P) => any;
      readonly render: (value: () => any, props: P) => DomChild;
      readonly fallback?: (props: P) => DomChild;
    }
  | {
      readonly kind: "for";
      readonly targetIndex: number;
      readonly source: (props: P) => any;
      readonly options: TemplateForAnchorOptions;
    };

type SsrSlotOp<P> =
  | { readonly kind: "text"; readonly accessor: (props: P) => unknown }
  | { readonly kind: "text-sep" }
  | { readonly kind: "attr"; readonly name: string; readonly accessor: (props: P) => unknown }
  | {
      readonly kind: "class";
      readonly staticClass: string;
      readonly accessors: readonly ((props: P) => ClassValue)[];
    }
  | {
      readonly kind: "style";
      readonly staticStyleEntries: readonly (readonly [string, string])[];
      readonly accessors: readonly ((props: P) => StyleObject | null | undefined)[];
    }
  | {
      readonly kind: "prop";
      readonly tag: string;
      readonly name: string;
      readonly accessor: (props: P) => unknown;
    }
  | { readonly kind: "textarea-value"; readonly accessor: (props: P) => unknown }
  | { readonly kind: "child"; readonly accessor: (props: P) => DomChild }
  | {
      readonly kind: "show";
      readonly when: (props: P) => any;
      readonly render: (value: () => any, props: P) => DomChild;
      readonly fallback?: (props: P) => DomChild;
    }
  | {
      readonly kind: "for";
      readonly source: (props: P) => any;
      readonly options: TemplateForAnchorOptions;
    };

const slotKind = (v: unknown): string | undefined =>
  v && typeof v === "object" ? (v as Record<PropertyKey, any>)[TEMPLATE_SLOT_BRAND] : undefined;
const isBp = (v: unknown, k: 0 | 1): boolean =>
  Boolean(v && typeof v === "object" && (v as any).k === k && (k === 0 ? (v as any)[TEMPLATE_NODE_BRAND] : (v as any)[TEMPLATE_TEXT_BRAND]));
const isBlueprintElement = (v: unknown): v is BlueprintElementNode => isBp(v, 0);
const isStructSlot = (v: unknown): v is TemplateStructuralSlot<any> => {
  const k = slotKind(v);
  return k === "child" || k === "show" || k === "for";
};
const isAttrSlot = (v: unknown): v is TemplateAttrSlot<any> => {
  const k = slotKind(v);
  return Boolean(k && k !== "text" && k !== "child" && k !== "show" && k !== "for");
};
const isStaticProps = (v: unknown): v is Record<string, unknown> =>
  isPropsObject(v) && !isBp(v, 0) && !isBp(v, 1) && !slotKind(v);
const isTemplateAttrsArg = (v: unknown): boolean =>
  v == null || v === false || isAttrSlot(v) || isAttrDescriptor(v) || isStaticProps(v) ||
  (Array.isArray(v) && v.every(isTemplateAttrsArg));
const containsAnyTemplateAttr = (v: unknown): boolean =>
  isAttrSlot(v) || isAttrDescriptor(v) || isStaticProps(v) || (Array.isArray(v) && v.some(containsAnyTemplateAttr));

const assertFn = (v: unknown, name: string) => { if (typeof v !== "function") throw new TypeError(`${name} requires fn`); };
const assertName = (n: unknown, label: string, chk = false) => {
  if (typeof n !== "string" || !n) throw new TypeError(`${label} requires name`);
  if (chk && FORBIDDEN_PROPS.has(n)) throw new Error(`Forbidden "${n}"`);
};

const mkSlot = <T extends string>(k: T, extra: Record<string, unknown>) => ({ [TEMPLATE_SLOT_BRAND]: k, ...extra }) as any;

function createTemplateSlots<P>(): TemplateSlots<P> {
  const fn = (k: string, key: string, a: unknown, extra?: Record<string, unknown>) => (assertFn(a, `slot.${k}`), mkSlot(k, { [key]: a, ...extra }));
  return {
    text: (a) => fn("text", "accessor", a),
    attr: (n, a) => (assertName(n, "slot.attr", true), fn("attr", "accessor", a, { name: n })),
    class: (a) => fn("class", "accessor", a),
    style: (a) => fn("style", "accessor", a),
    prop: (n, a) => (assertName(n, "slot.prop", true), fn("prop", "accessor", a, { name: PROP_PROP_NAMES[n] ?? n })),
    on: (ev: string, h: any) => (assertName(ev, "slot.on"), fn("event", "handler", h, { name: ev.toLowerCase() })),
    ref: (cb) => fn("ref", "refCallback", cb),
    child: (a) => fn("child", "accessor", a),
    show: (w, r, f) => (assertFn(w, "slot.show"), assertFn(r, "slot.show"), mkSlot("show", { when: w, render: r, fallback: f })),
    for: (s: any, o: any) => (assertFn(s, "slot.for"), assertFn(o?.render, "slot.for"), mkSlot("for", { source: s, options: o })),
  };
}

function validateStaticAttrDescriptor(d: AttrDescriptor): void {
  if (d.kind === "event") throw new Error("Use slot.on()");
  if (d.kind === "ref") throw new Error("Use slot.ref() or defineComponent()");
  if (d.kind === "class" ? hasAccessor(d.value) : typeof d.value === "function") throw new Error(`Use slot.${d.kind}()`);
}

function parseTemplateAttrs<P>(tag: string, input: unknown): [AttrDescriptor[], string[], TemplateAttrSlot<P>[]] {
  const sd: AttrDescriptor[] = [];
  const sc: string[] = [];
  const as: TemplateAttrSlot<P>[] = [];
  const pushDesc = (d: AttrDescriptor) => {
    validateStaticAttrDescriptor(d);
    if (d.kind === "class") { const c = classValueToString(d.value); if (c) sc.push(c); }
    else sd.push(d);
  };
  const visit = (item: unknown): void => {
    if (item == null || item === false) return;
    if (Array.isArray(item)) { for (const e of item) visit(e); return; }
    const sk = slotKind(item);
    if (sk === "text" || isStructSlot(item)) throw new Error(`slot.${sk}() must be passed as a child`);
    if (sk) { as.push(item as TemplateAttrSlot<P>); return; }
    if (isAttrDescriptor(item)) { pushDesc(item); return; }
    if (isStaticProps(item)) {
      const staticOnly: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(item)) {
        if (v === undefined) continue;
        if (k === "bind" || k === "ref") throw new Error(`"${k}": use defineComponent()`);
        if (isOnProp(k)) throw new Error("Use slot.on()");
        if (k === "attrs") { visit(v); continue; }
        if (slotKind(v)) throw new Error("Pass slot in attrs array");
        if (k === "class" ? hasAccessor(v) : typeof v === "function") throw new Error(`Use slot.${k === "class" ? "class" : "attr"}()`);
        staticOnly[k] = v;
      }
      for (const d of normalizeAttrsInput(tag, staticOnly)) pushDesc(d);
      return;
    }
    throw new Error("Unsupported attr");
  };
  visit(input);
  if (sd.length > 1) sd.sort((a, b) => (a.kind === "attr" && a.name === "type" ? 0 : 1) - (b.kind === "attr" && b.name === "type" ? 0 : 1));
  return [sd, sc, as];
}

function parseTemplateChildren(input: unknown, out: BlueprintChildNode[]): void {
  if (input == null || typeof input === "boolean") return;
  if (Array.isArray(input)) { for (const c of input) parseTemplateChildren(c, out); return; }
  if (typeof input === "string" || typeof input === "number" || typeof input === "bigint") {
    out.push({ [TEMPLATE_TEXT_BRAND]: true, k: 1, t: String(input) });
  } else if (slotKind(input) === "text") {
    out.push({ [TEMPLATE_TEXT_BRAND]: true, k: 1, t: "", s: input as TemplateTextSlot<any> });
  } else if (isStructSlot(input)) {
    out.push({ k: 2, s: input });
  } else if (isBp(input, 1) || isBp(input, 0)) {
    out.push(input as BlueprintChildNode);
  } else if (isAttrSlot(input) || isAttrDescriptor(input)) {
    throw new Error("Must be in the first (attributes) argument");
  } else if (typeof input === "function") {
    throw new Error("Use slot.text() or slot.child()");
  } else if (isDomNode(input)) {
    throw new Error("Live DOM Node: use defineComponent()");
  } else throw new Error("Unsupported child");
}

function createTemplateStructureBuilder<P>(): TemplateBuilder<P> {
  const tagCache = new Map<string, (...args: unknown[]) => BlueprintElementNode>();
  const makeTag = (tag: string) => {
    if (tag.includes("-")) throw new Error("Custom element: use defineComponent()");
    let fn = tagCache.get(tag);
    if (!fn) {
      fn = (...args: unknown[]): BlueprintElementNode => {
        const first = args[0];
        const hasAttrs =
          args.length > 0 &&
          !(args.length === 1 && Array.isArray(first) && !first.length) &&
          (isTemplateAttrsArg(first) || (Array.isArray(first) && containsAnyTemplateAttr(first)) || isStaticProps(first));
        const [sd, sc, as] = parseTemplateAttrs<P>(tag, hasAttrs ? first : undefined);
        const ch: BlueprintChildNode[] = [];
        for (let i = hasAttrs ? 1 : 0; i < args.length; i++) parseTemplateChildren(args[i], ch);
        return { [TEMPLATE_NODE_BRAND]: true, k: 0, tag, ...(SVG_TAGS.has(tag) ? { ns: 1 as const } : {}), sd, sc, as, ch };
      };
      tagCache.set(tag, fn);
    }
    return fn;
  };
  return new Proxy({} as Record<string, unknown>, {
    get(_t, prop) {
      if (typeof prop !== "string") return undefined;
      if (prop === "text") {
        return (v: unknown): BlueprintTextNode => {
          if (typeof v === "function") throw new Error("Use slot.text()");
          if (slotKind(v) === "text") return { [TEMPLATE_TEXT_BRAND]: true, k: 1, t: "", s: v as TemplateTextSlot<any> };
          if (isDomNode(v)) throw new Error("Live DOM Node");
          return { [TEMPLATE_TEXT_BRAND]: true, k: 1, t: formatText(v) };
        };
      }
      if (hasHMethod(prop) || prop === "Ref") throw new Error("Use defineComponent()");
      if (/^[A-Z]/.test(prop)) {
        if (prop.startsWith("On") && prop.length > 2) throw new Error("Use slot.on()");
        return (...a: unknown[]) => {
          const d = (h as unknown as Record<string, (...x: unknown[]) => AttrDescriptor>)[prop]!(...a);
          validateStaticAttrDescriptor(d);
          return d;
        };
      }
      return makeTag(prop);
    },
  }) as unknown as TemplateBuilder<P>;
}

// ---------------------------------------------------------------------------
// Unified Blueprint Compiler: HTML skeleton + linear walker + SSR string chunks
// ---------------------------------------------------------------------------

function formatAttrHtml(name: string, val: unknown): string {
  const d = desiredAttrValue(name, val);
  return d === null ? "" : BOOLEAN_ATTRS.has(name.toLowerCase()) && d === "" ? ` ${name}` : ` ${name}="${escapeHtmlAttr(d)}"`;
}

function formatPropAttrHtml(tag: string, name: string, val: unknown): string {
  if (name === "indeterminate") return "";
  if (isBooleanDomProp(name)) return val ? ` ${name === "readOnly" ? "readonly" : name}` : "";
  return name === "value" && (tag === "input" || tag === "option") ? ` value="${escapeHtmlAttr(formatText(val))}"` : "";
}

function extractStaticStyleEntries(descriptors: readonly AttrDescriptor[]): Array<readonly [string, string]> {
  const out: Array<readonly [string, string]> = [];
  for (const d of descriptors) {
    if (d.kind === "style" && d.value && typeof d.value === "object") {
      for (const [k, v] of Object.entries(d.value as Record<string, unknown>)) if (v != null) out.push([camelToKebab(k), String(v)]);
    }
  }
  return out;
}

function collectStyleObj<P>(
  staticEntries: readonly (readonly [string, string])[],
  accessors: readonly ((props: P) => StyleObject | null | undefined)[],
  props: P,
  useUntrack: boolean,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of staticEntries) out[k] = v;
  for (const a of accessors) {
    const obj = useUntrack ? untrack(() => a(props)) : a(props);
    if (obj && typeof obj === "object") {
      for (const [k, v] of Object.entries(obj as Record<string, unknown>)) if (v != null) out[camelToKebab(k)] = String(v);
    }
  }
  return out;
}

const fmtStyle = (entries: readonly (readonly [string, string])[]): string =>
  entries.map(([k, v]) => `${k}:${v}`).join(";");

function compileBlueprint<P>(root: BlueprintElementNode) {
  const walkOps: number[] = [];
  const txtIdx: number[] = [];
  const instrs: any[] = [];
  const chunks: string[] = [""];
  const ssrOps: any[] = [];
  let nextT = 0;
  let hasStruct = false;
  let lastCap = 0;

  const pushS = (s: string) => { chunks[chunks.length - 1] += s; };
  const pushOp = (op: any) => (ssrOps.push(op), chunks.push(""));
  const cap = (idx: number) => (walkOps.push(WALK_CAPTURE, idx), (lastCap = walkOps.length));

  const hasWork = (n: BlueprintChildNode): boolean =>
    n.k === 2 ? true : n.k === 1 ? Boolean(n.s) || !n.t : n.as.length > 0 || n.sd.some((d) => d.kind === "prop" && d.name === "indeterminate") || n.ch.some(hasWork);

  const visit = (node: BlueprintChildNode, inWalk: boolean): void => {
    if (node.k === 2) {
      const idx = nextT++;
      node.i = idx;
      hasStruct = true;
      if (inWalk) cap(idx);
      const instr = { ...node.s, k: node.s[TEMPLATE_SLOT_BRAND], i: idx };
      instrs.push(instr);
      pushOp(instr);
      return;
    }

    if (node.k === 1) {
      if (node.s || !node.t) {
        const idx = nextT++;
        node.i = idx;
        txtIdx.push(idx);
        if (inWalk) cap(idx);
        if (node.s) {
          const instr = { k: "text", i: idx, accessor: node.s.accessor };
          instrs.push(instr);
          pushOp(instr);
        } else pushOp({ k: "et" });
      } else pushS(escapeHtmlText(node.t));
      return;
    }

    const classAcc = node.as.filter((s) => s[TEMPLATE_SLOT_BRAND] === "class").map((s) => s.accessor as (p: P) => ClassValue);
    const styleAcc = node.as.filter((s) => s[TEMPLATE_SLOT_BRAND] === "style").map((s) => s.accessor as (p: P) => StyleObject | null | undefined);
    const staticStyle = extractStaticStyleEntries(node.sd);

    let attrsHtml = "";
    let staticTa: string | undefined;
    let hasIndet = false;
    for (const d of node.sd) {
      if (d.kind === "attr") attrsHtml += formatAttrHtml(d.name!, d.value);
      else if (d.kind === "prop") {
        if (d.name === "indeterminate") hasIndet = true;
        else if (d.name === "value" && node.tag === "textarea") staticTa = formatText(d.value);
        else attrsHtml += formatPropAttrHtml(node.tag, d.name!, d.value);
      }
    }
    if (staticStyle.length && !styleAcc.length) attrsHtml += ` style="${escapeHtmlAttr(fmtStyle(staticStyle))}"`;
    const staticClass = node.sc.length ? classValueToString(node.sc) : "";
    if (staticClass && !classAcc.length) attrsHtml += ` class="${escapeHtmlAttr(staticClass)}"`;
    pushS(`<${node.tag}${attrsHtml}`);

    let taDyn: ((p: P) => unknown) | undefined;
    if (node.as.length || hasIndet) {
      const idx = nextT++;
      node.i = idx;
      if (inWalk) cap(idx);
      let didC = false;
      let didS = false;
      for (const s of node.as) {
        const sk = s[TEMPLATE_SLOT_BRAND];
        if (sk === "class") {
          if (didC) continue;
          didC = true;
          const instr = { k: sk, i: idx, sc: staticClass, as: classAcc };
          instrs.push(instr);
          pushOp(instr);
        } else if (sk === "style") {
          if (didS) continue;
          didS = true;
          const instr = { k: sk, i: idx, ss: staticStyle, as: styleAcc };
          instrs.push(instr);
          pushOp(instr);
        } else {
          const instr = { ...s, k: sk, i: idx };
          instrs.push(instr);
          if (sk === "attr") pushOp(instr);
          else if (sk === "prop") {
            if (node.tag === "textarea" && s.name === "value") taDyn = s.accessor!;
            else pushOp({ k: "sp", tag: node.tag, name: s.name!, accessor: s.accessor! });
          }
        }
      }
      if (hasIndet) {
        for (const d of node.sd) {
          if (d.kind === "prop" && d.name === "indeterminate") instrs.push({ k: "st", i: idx, name: d.name, v: d.value });
        }
      }
    }

    pushS(">");
    if (!node.ns && VOID_ELEMENTS.has(node.tag)) return;

    if (node.tag === "textarea" && !node.ch.length) {
      if (taDyn) pushOp({ k: "ta", accessor: taDyn });
      else if (staticTa !== undefined) pushS(escapeHtmlText(staticTa));
    } else {
      let lastWork = -1;
      if (inWalk) for (let i = node.ch.length - 1; i >= 0; i--) if (hasWork(node.ch[i]!)) { lastWork = i; break; }
      if (lastWork >= 0) walkOps.push(WALK_FIRST);
      for (let i = 0; i < node.ch.length; i++) {
        const ch = node.ch[i]!;
        if (i > 0 && ch.k === 1 && node.ch[i - 1]!.k === 1 && (ch.s || (node.ch[i - 1] as BlueprintTextNode).s)) pushOp({ k: "ts" });
        const walkCh = lastWork >= 0 && i <= lastWork;
        if (walkCh && i > 0) walkOps.push(WALK_NEXT);
        visit(ch, walkCh && hasWork(ch));
      }
      if (lastWork >= 0) walkOps.push(WALK_PARENT);
    }
    pushS(`</${node.tag}>`);
  };

  visit(root, true);
  walkOps.length = lastCap;
  let html = chunks[0]!;
  for (let i = 0; i < ssrOps.length; i++) {
    const k = ssrOps[i]!.k;
    html += (k === "text" || k === "et" || k === "child" || k === "show" || k === "for" ? "<!---->" : "") + chunks[i + 1]!;
  }
  return [html, walkOps, nextT, txtIdx, instrs, hasStruct, chunks, ssrOps] as const;
}

function renderSsrTemplateString<P>(chunks: readonly string[], ops: readonly any[], props: P): string {
  const emitM = Boolean((globalThis as Record<PropertyKey, unknown>)[SSR_HYDRATION_MARKERS]);
  let out = chunks[0] ?? "";
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!;
    const k = op.k;
    if (k === "text" || k === "ta") out += escapeHtmlText(formatText(untrack(() => op.accessor(props))));
    else if (k === "ts") { if (emitM) out += "<!---->"; }
    else if (k === "attr") out += formatAttrHtml(op.name, untrack(() => op.accessor(props)));
    else if (k === "class") {
      const cls = classValueToString([op.sc, ...op.as.map((a: any) => untrack(() => a(props)))]);
      if (cls) out += ` class="${escapeHtmlAttr(cls)}"`;
    } else if (k === "style") {
      const entries = Object.entries(collectStyleObj(op.ss, op.as, props, true));
      if (entries.length) out += ` style="${escapeHtmlAttr(fmtStyle(entries))}"`;
    } else if (k === "sp") out += formatPropAttrHtml(op.tag, op.name, untrack(() => op.accessor(props)));
    else if (k === "child" || k === "show" || k === "for") {
      const body =
        k === "child"
          ? serializeSsrChild(untrack(() => op.accessor(props)))
          : k === "for"
            ? serializeTemplateForSsr(untrack(() => op.source(props)), op.options, props)
            : (() => {
                const v = untrack(() => op.when(props));
                return isShowTruthy(v) ? serializeSsrChild(untrack(() => op.render(() => v, props))) : op.fallback ? serializeSsrChild(untrack(() => op.fallback(props))) : "";
              })();
      out += `<!--$-->${body}<!--/-->`;
    }
    out += chunks[i + 1] ?? "";
  }
  return out;
}

function hydrateWalkElement<P>(
  el: Element,
  bp: BlueprintElementNode,
  props: P,
  targets: Node[],
  ranges: Map<number, TemplateHydrationRange>,
  doc: Document,
): boolean {
  if (el.nodeType !== 1 || (el.localName || el.tagName).toLowerCase() !== bp.tag.toLowerCase()) return false;
  if (bp.i !== undefined) targets[bp.i] = el;
  let dom: Node | null = el.firstChild;
  const ch = bp.ch;
  for (let i = 0; i < ch.length; ) {
    const c = ch[i]!;
    if (c.k === 0) {
      if (!dom || !hydrateWalkElement(dom as Element, c, props, targets, ranges, doc)) return false;
      dom = dom.nextSibling;
      i++;
    } else if (c.k === 2) {
      if (dom?.nodeType !== 8) return false;
      const start = dom as Comment;
      targets[c.i!] = start;
      let end: Comment | null = null;
      if (start.data === "$") {
        let d = 1;
        for (let s = start.nextSibling; s; s = s.nextSibling) {
          if (s.nodeType === 8 && ((s as Comment).data === "$" ? ++d : (s as Comment).data === "/" && --d === 0)) { end = s as Comment; break; }
        }
        if (!end) return false;
      }
      ranges.set(c.i!, { start, end });
      dom = (end ?? start).nextSibling;
      i++;
    } else {
      let j = i + 1;
      while (j < ch.length && ch[j]!.k === 1) j++;
      const multi = j > i + 1;
      for (let k = i; k < j; k++) {
        const tb = ch[k] as BlueprintTextNode;
        if (multi && dom?.nodeType === 8 && !(dom as Comment).data) dom = dom.nextSibling;
        if (!multi && !tb.s && tb.t) {
          if (dom?.nodeType !== 3) return false;
          dom = dom.nextSibling;
          continue;
        }
        const exp = multi ? (tb.s ? formatText(untrack(() => tb.s!.accessor(props))) : tb.t) : "";
        let tn: Text;
        if (dom?.nodeType === 3) {
          tn = dom as Text;
          if (multi && k < j - 1 && !exp) el.insertBefore((tn = doc.createTextNode("")), dom);
          else if (multi && k < j - 1 && tn.data.length > exp.length && tn.data.startsWith(exp)) dom = tn.splitText(exp.length);
          else dom = tn.nextSibling;
        } else el.insertBefore((tn = doc.createTextNode("")), dom);
        if (tb.i !== undefined) targets[tb.i] = tn;
      }
      i = j;
    }
  }
  return true;
}

function bindTemplateEffect<T>(compute: () => T, apply: (next: T) => void): void {
  if (getOwner()) runDomEffect(compute, apply);
  else createRoot(() => runDomEffect(compute, apply));
}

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
  if (typeof definition !== "function") throw new TypeError("createTemplate() requires a definition function.");
  const templateName = isNamed ? nameOrDefinition : definition.name || undefined;
  const rootBlueprint = definition(createTemplateStructureBuilder<P>(), createTemplateSlots<P>()) as unknown;
  if (!isBlueprintElement(rootBlueprint)) throw new Error("createTemplate() must return a static element.");

  const [html, walkOps, targetCount, textTargetIndices, instructions, hasStructuralSlots, staticChunks, ssrOps] =
    compileBlueprint<P>(rootBlueprint);
  const cloneSkeleton = createHtmlTemplate(
    html,
    rootBlueprint.ns ? { svg: true } : undefined,
    textTargetIndices.length
      ? (s, doc) => {
          const init = walkTemplateNodes(s, walkOps, targetCount);
          for (const idx of textTargetIndices) {
            const m = init[idx]!;
            if (m.nodeType === 8 && m.parentNode) m.parentNode.replaceChild(doc.createTextNode(""), m);
          }
        }
      : undefined,
  );

  const instantiate = (props: P): R => {
    const isSsr = isSsrEnv();
    if (isSsr && (globalThis as Record<PropertyKey, unknown>)[SSR_STRING_MODE]) return createSsrHtmlChunk(renderSsrTemplateString(staticChunks, ssrOps, props)) as unknown as R;

    const doc = document;
    let rootNode: Node;
    let targets: Node[];
    let hydrationRanges: Map<number, TemplateHydrationRange> | undefined;

    const cursor = isSsr ? undefined : getHydrationCursor();
    const adopted = cursor ? adoptTemplateRoot(rootBlueprint.tag, templateName) : null;
    if (adopted) {
      const hydTargets: Node[] = targetCount > 0 ? new Array(targetCount) : [];
      const ranges = hasStructuralSlots ? new Map<number, TemplateHydrationRange>() : undefined;
      if (hydrateWalkElement(adopted, rootBlueprint, props, hydTargets, ranges ?? new Map(), doc)) {
        rootNode = adopted;
        targets = hydTargets;
        hydrationRanges = ranges;
      } else {
        warnHydrationMismatch(templateName, "child mismatch");
        if (cursor) cursor.mismatched = true;
        rootNode = cloneSkeleton(doc);
        targets = targetCount > 0 ? walkTemplateNodes(rootNode, walkOps, targetCount) : [];
        adopted.parentNode?.replaceChild(rootNode, adopted);
      }
    } else {
      rootNode = cloneSkeleton(doc);
      targets = targetCount > 0 ? walkTemplateNodes(rootNode, walkOps, targetCount) : [];
    }

    for (let i = 0; i < instructions.length; i++) {
      const instr = instructions[i]!;
      const target = targets[instr.i]!;
      const k = instr.k;
      const bind = <T>(c: () => T, a: (v: T) => void) => bindTemplateEffect(c, a);
      if (k === "text") {
        const tn = target as Text;
        bind(() => instr.accessor(props), (v) => { const s = formatText(v); if (tn.data !== s) tn.data = s; });
      } else if (k === "attr") bind(() => instr.accessor(props), (v) => applyAttrValue(target as Element, instr.name, v));
      else if (k === "class") bind(() => classValueToString([instr.sc, ...instr.as.map((a: any) => a(props))]), (s) => applyClassString(target as Element, s));
      else if (k === "style") {
        let prev = new Set<string>();
        bind(() => collectStyleObj(instr.ss, instr.as, props, false), (n) => { prev = applyStyleObject(target as Element, prev, n); });
      } else if (k === "st") applyPropValue(target as Element, instr.name, instr.v);
      else if (k === "prop") bind(() => instr.accessor(props), (v) => applyPropValue(target as Element, instr.name, v));
      else if (k === "event") { if (!isSsr) delegateEvent(target as Element, instr.name, (ev) => instr.handler(props, ev)); }
      else if (k === "ref") { if (!isSsr) { const c = instr.refCallback(target as Element, props); if (typeof c === "function") onCleanup(c); } }
      else if (k === "child") mountChildAtAnchor(target as Comment, () => instr.accessor(props), hydrationRanges?.get(instr.i));
      else if (k === "show") mountShowAtAnchor(target as Comment, () => instr.when(props), (v) => instr.render(v, props), instr.fallback ? () => instr.fallback!(props) : undefined, false, hydrationRanges?.get(instr.i));
      else if (k === "for") mountTemplateForAnchor(target as Comment, () => instr.source(props), instr.options, props, hydrationRanges?.get(instr.i));
    }

    if (activeDevtoolsTemplateScope !== undefined && !isSsr) {
      activeDevtoolsTemplateScope.attach(rootNode, templateName, rootBlueprint.tag);
    }

    return rootNode as R;
  };

  const userSlotCount = instructions.reduce((acc, instr) => acc + (instr.k === "st" ? 0 : 1), 0);

  const compiled: any = instantiate;
  compiled.isTemplate = true;
  compiled.slotCount = userSlotCount;
  compiled.html = html;
  compiled.walkOps = walkOps;
  compiled.hasStructuralSlots = hasStructuralSlots;
  if (templateName !== undefined) compiled.templateName = templateName;
  return compiled as CompiledTemplate<P, R>;
}

/**
 * Effect-style companion namespace for compiled DOM templates:
 * - `Template.make` — alias for `createTemplate` (named & anonymous overloads)
 * - `Template.is(value)` — type guard checking `value?.isTemplate === true`
 * - `Template.invalidate` — alias for `invalidateTemplateCache`
 */
export const Template = {
  make: createTemplate,
  is: (value: unknown): value is CompiledTemplate<any, any> =>
    isFn(value) && (value as any).isTemplate === true,
  invalidate: invalidateTemplateCache,
} as const;
