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
  registerUnownedDisposer,
  runDomEffect,
  serializeTemplateForSsr,
  type TemplateForAnchorOptions,
  type TemplateHydrationRange,
} from "./index.js";
import {
  _$setText,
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
  findHydrateEnd,
  FORBIDDEN_PROPS,
  formatText,
  getHydrationCursor,
  getTemplateGeneration,
  invalidateTemplateCache,
  isBooleanDomProp,
  isDomNode,
  isElMatch,
  isFn,
  isOnProp,
  isSsrEnv,
  isSvgTag,
  primText,
  PROP_PROP_NAMES,
  serializeSsrChild,
  SSR_FLAG,
  SSR_HYDRATION_MARKERS,
  SSR_STRING_MODE,
  SVG_NS,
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

const DEVTOOLS_SCOPE_SYMBOL = Symbol();
const UNSET = Symbol();

interface ActiveDevtoolsTemplateScope {
  attach(node: Node, templateName: string | undefined, tag: string): void;
}
let activeDevtoolsTemplateScope: ActiveDevtoolsTemplateScope | undefined;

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
  if (!isFn(body)) throw new TypeError("defineComponent requires fn");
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
  const bindingsMap = new Map<string, DomBindingAttribution>(), ownerBindingsMap = new Map<string, Set<string>>(), activeOwnersSet = new Set<string>();
  const edgeKeys = new Set<string>(), parentToChildren = new Map<string, Set<string>>(), childToParent = new Map<string, string>();
  let edgeList: StructuralEdge[] = [];
  const eventList: DevtoolsTraceEvent[] = [], listeners = new Set<(event: DevtoolsTraceEvent) => void>();
  const addSet = (m: Map<string, Set<string>>, k: string, v: string) => { let s = m.get(k); if (!s) m.set(k, (s = new Set())); s.add(v); };
  const pushEv = (e: DevtoolsTraceEvent) => {
    if (maxEvents > 0) { eventList.push(e); if (eventList.length > maxEvents) eventList.splice(0, eventList.length - maxEvents); }
    for (const l of [...listeners]) try { l(e); } catch {}
  };
  const emit = (type: DevtoolsTraceEvent["type"], a: DomBindingAttribution, extra?: Partial<DevtoolsTraceEvent>) =>
    pushEv({ type, bindingId: a.bindingId, ownerId: a.ownerId, componentName: a.componentName, kind: a.kind, timestamp: Date.now(), ...extra });
  return {
    bindings: bindingsMap, events: eventList, activeOwners: activeOwnersSet,
    get edges() { return edgeList; },
    recordBinding(a) { bindingsMap.set(a.bindingId, a); activeOwnersSet.add(a.ownerId); addSet(ownerBindingsMap, a.ownerId, a.bindingId); emit("mount", a); },
    recordEdge(p, c) {
      const k = `${p}\0${c}`;
      if (p === c || edgeKeys.has(k)) return;
      edgeKeys.add(k); edgeList.push({ parentBindingId: p, childBindingId: c }); addSet(parentToChildren, p, c); childToParent.set(c, p);
      const child = bindingsMap.get(c);
      if (child && child.parentBindingId === undefined) child.parentBindingId = p;
      pushEv({ type: "edge", bindingId: c, ownerId: child?.ownerId ?? bindingsMap.get(p)?.ownerId ?? "unknown", parentBindingId: p, childBindingId: c, timestamp: Date.now() });
    },
    recordCompute: (a, changed, deps) => emit("compute", a, { changed, deps }),
    recordDomWrite: (a) => emit("dom-write", a, { changed: true }),
    disposeOwner(ownerId) {
      activeOwnersSet.delete(ownerId);
      const ids = ownerBindingsMap.get(ownerId);
      if (!ids) return;
      ownerBindingsMap.delete(ownerId);
      for (const id of ids) {
        const a = bindingsMap.get(id); bindingsMap.delete(id); parentToChildren.delete(id);
        const p = childToParent.get(id); if (p !== undefined) (parentToChildren.get(p)?.delete(id), childToParent.delete(id));
        a ? emit("dispose", a) : pushEv({ type: "dispose", bindingId: id, ownerId, timestamp: Date.now() });
      }
      if (edgeList.length) edgeList = edgeList.filter((e) => !(ids.has(e.parentBindingId) || ids.has(e.childBindingId)) || (edgeKeys.delete(`${e.parentBindingId}\0${e.childBindingId}`), false));
    },
    getBindingsByComponent: (n) => [...bindingsMap.values()].filter((b) => b.componentName === n),
    getBindingsByOwner: (o) => [...(ownerBindingsMap.get(o) ?? [])].map((id) => bindingsMap.get(id)!).filter(Boolean),
    getChildrenOf: (p) => [...(parentToChildren.get(p) ?? [])],
    getParentOf: (c) => childToParent.get(c),
    subscribe: (l) => (listeners.add(l), () => { listeners.delete(l); }),
    reset() { for (const c of [bindingsMap, ownerBindingsMap, activeOwnersSet, edgeKeys, parentToChildren, childToParent]) c.clear(); edgeList = []; eventList.length = 0; },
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
  v !== null && typeof v === "object" && !isDomNode(v) && !(v instanceof Date || v instanceof RegExp || v instanceof Error || (typeof Promise !== "undefined" && v instanceof Promise));

const shadowDesc = (d: PropertyDescriptor): PropertyDescriptor => ({ enumerable: d.enumerable, configurable: true, writable: true, value: "value" in d ? d.value : undefined });

function makeProxyTarget<T extends object>(t: T): T {
  if (Object.isExtensible(t) && !Reflect.ownKeys(t).some((k) => { const d = Object.getOwnPropertyDescriptor(t, k); return Boolean(d && !d.configurable && !d.writable && "value" in d); })) return t;
  const arr = Array.isArray(t), sh: any = arr ? t.slice() : Object.create(Object.getPrototypeOf(t));
  for (const k of Reflect.ownKeys(t)) {
    if (arr && (k === "length" || (+(k as any) >= 0 && Number.isInteger(+(k as any)) && +(k as any) < sh.length))) continue;
    const d = Object.getOwnPropertyDescriptor(t, k);
    if (d) Object.defineProperty(sh, k, shadowDesc(d));
  }
  return sh as T;
}

function wrapTrackedObject<T extends object>(target: T, prefix: string, onFieldRead: ((fieldPath: string) => void) | undefined, parentBranch: PendingBranchRead | undefined, frame: ComputeReadFrame | undefined): T {
  const proxyTarget = makeProxyTarget(target), usingShadow = proxyTarget !== target;
  const finish = (val: unknown, path: string): unknown => {
    if (frame) {
      frame.sawTrackedRead = true;
      if (isTrackableObject(val)) { const b: PendingBranchRead = { path, descended: false }; frame.pendingBranches.push(b); return wrapTrackedObject(val, path, onFieldRead, b, frame); }
      return (frame.deps.add(path), frame.readCount++, val);
    }
    return isTrackableObject(val) ? wrapTrackedObject(val, path, onFieldRead, undefined, undefined) : val;
  };
  return new Proxy(proxyTarget, {
    get(_o, prop) {
      const raw = Reflect.get(target, prop);
      if (typeof prop === "symbol") return isFn(raw) ? raw.bind(target) : raw;
      if (isFn(raw)) {
        if (prop === "toString" || prop === "valueOf" || prop === "toJSON" || prop === "constructor") return raw.bind(target);
        const p = prefix ? `${prefix}.${prop}()` : `${prop}()`;
        return (...a: unknown[]) => { if (parentBranch) parentBranch.descended = true; const r = Reflect.apply(raw, target, a); onFieldRead?.(p); return finish(r, p); };
      }
      const p = prefix ? `${prefix}.${prop}` : prop;
      if (parentBranch) parentBranch.descended = true;
      onFieldRead?.(p);
      return finish(raw, p);
    },
    has: (_o, p) => Reflect.has(target, p),
    ownKeys: () => Reflect.ownKeys(target),
    getOwnPropertyDescriptor: (_o, p) => { const d = Reflect.getOwnPropertyDescriptor(target, p); return !d || !usingShadow ? d : shadowDesc(d); },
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
export function trackFieldReads<T>(accessor: () => T, onFieldRead?: (fieldPath: string) => void): () => T {
  if (!isFn(accessor)) throw new TypeError("trackFieldReads requires fn");
  return () => { const v = accessor(); return isTrackableObject(v) ? wrapTrackedObject(v, "", onFieldRead, undefined, activeComputeFrame) : v; };
}

// ---------------------------------------------------------------------------
// `withDevtools(baseBuilder, recorder, options?)`
// ---------------------------------------------------------------------------

interface OwnerTrackState {
  readonly ownerId: string;
  readonly weakNodes: Set<WeakRef<Node>>;
  disposed: boolean;
}

const DEVTOOLS_LIST_HELPERS = /*@__PURE__*/ new Set("list keyedList".split(" "));
const DEVTOOLS_BRANCH_HELPERS = /*@__PURE__*/ new Set("matchEntry matchOne when show switch matchTag for repeat portal catchError".split(" "));
const DEVTOOLS_PASSTHROUGH_HELPERS = /*@__PURE__*/ new Set("match matchError intersect ref bindInput bindCheckbox bindSelect dialog formFor field submit filterBar search selectField resetFilters".split(" "));

export function withDevtools<B extends Record<string, any> = Html>(
  baseBuilder: B,
  recorder: DevtoolsRecorderLike,
  options?: DevtoolsBuilderOptions,
): B {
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
    if (!owner) return { ownerId: `${idPrefix}:unowned`, weakNodes: new Set(), disposed: false };
    let state = ownerStates.get(owner);
    if (!state) {
      const cap: OwnerTrackState = (state = { ownerId: `${idPrefix}:owner:${nextOwnerSeq++}`, weakNodes: new Set(), disposed: false });
      ownerStates.set(owner, state);
      solidOnCleanup(() => {
        if (cap.disposed) return;
        cap.disposed = true;
        for (const r of cap.weakNodes) { const n = r.deref(); if (n) nodeAttributionMap.delete(n); }
        cap.weakNodes.clear();
        recorder.disposeOwner(cap.ownerId);
      });
    }
    return state;
  };

  const attachNodeAttribution = (node: Node, a: DomBindingAttribution, os: OwnerTrackState) => {
    nodeAttributionMap.set(node, a);
    if (!os.disposed) os.weakNodes.add(new WeakRef(node));
  };

  const createBinding = (componentName: string | undefined, kind: DomBindingKind, os: OwnerTrackState, extra?: { readonly tag?: string; readonly attrName?: string }): DomBindingAttribution => {
    const b: any = { componentName, bindingId: `${idPrefix}:${nextBindingSeq++}`, kind, ownerId: os.ownerId, readCount: 0, computeCount: 0, domWriteCount: 0, deps: [] };
    if (extra?.tag !== undefined) b.tag = extra.tag;
    if (extra?.attrName !== undefined) b.attrName = extra.attrName;
    if (options?.definitionId !== undefined) b.definitionId = options.definitionId;
    if (options?.sourceSpan !== undefined) b.sourceSpan = options.sourceSpan;
    recorder.recordBinding(b);
    return b;
  };

  const executeTrackedCompute = <T>(binding: DomBindingAttribution, fn: () => T, evaluateChange: (result: T) => boolean): T => {
    const prev = activeComputeFrame;
    const frame: ComputeReadFrame = { deps: new Set(), pendingBranches: [], readCount: 0, sawTrackedRead: false };
    activeComputeFrame = frame;
    let res!: T;
    try { res = fn(); } finally { activeComputeFrame = prev; }
    for (const b of frame.pendingBranches) if (!b.descended) (frame.deps.add(b.path), frame.readCount++);
    binding.computeCount++;
    if (frame.sawTrackedRead) ((binding.readCount += frame.readCount), (binding.deps = [...frame.deps]));
    else if (binding.deps.length) binding.deps = [];
    const changed = evaluateChange(res);
    if (changed) (binding.domWriteCount++, recorder.recordDomWrite?.(binding));
    recorder.recordCompute?.(binding, changed, binding.deps, frame.readCount);
    return res;
  };

  const wrapReactiveChildArg = (child: unknown, componentName: string | undefined, os: OwnerTrackState, out: DomBindingAttribution[]): unknown => {
    if (Array.isArray(child)) {
      let ch = false;
      const m = child.map((i) => { const n = wrapReactiveChildArg(i, componentName, os, out); if (n !== i) ch = true; return n; });
      return ch ? m : child;
    }
    if (!isFn(child)) return child;
    const binding = createBinding(componentName, "child", os);
    out.push(binding);
    let pk = 0, pv: unknown = "";
    return () => executeTrackedCompute(binding, child as () => DomChild, (r) => {
      const p = primText(r), isP = p !== undefined, next = isP ? p : r;
      const d = (isP ? pk === 2 : pk !== 2) || !Object.is(pv, next);
      pk = isP ? 1 : 2; pv = next;
      return d;
    });
  };

  const wrapTrackedPropFn = (kind: "class" | "style" | "prop" | "attr", name: string, fn: () => unknown, componentName: string | undefined, os: OwnerTrackState) => {
    const binding = createBinding(componentName, kind, os, { attrName: name });
    let prev: unknown = kind === "prop" ? (isBooleanDomProp(name) ? false : name === "value" ? "" : UNSET) : kind === "attr" ? null : "";
    return {
      binding,
      wrapped: () => executeTrackedCompute(binding, fn, (raw) => {
        const next = kind === "class" ? raw
          : kind === "style" ? (raw && typeof raw === "object" ? Object.entries(raw as Record<string, unknown>).filter(([, v]) => v != null).map(([k, v]) => `${camelToKebab(k)}:${v}`).sort().join(";") : "")
          : kind === "prop" ? (isBooleanDomProp(name) ? Boolean(raw) : name === "value" ? formatText(raw) : raw)
          : desiredAttrValue(name, raw);
        const ch = !Object.is(prev, next); prev = next; return ch;
      }),
    };
  };

  const wrapDescriptorValue = (desc: AttrDescriptor, componentName: string | undefined, os: OwnerTrackState): AttrDescriptor => {
    const k = desc.kind;
    if (k === "event" || k === "ref" || k === "key") return desc;
    const isCls = k === "class";
    if (isCls ? !hasAccessor(desc.value) : !isFn(desc.value)) return desc;
    const name = isCls || k === "style" ? k : (desc.name ?? "");
    const { binding, wrapped } = wrapTrackedPropFn(k, name, isCls ? () => classValueToString(desc.value) : (desc.value as () => unknown), componentName, os);
    const out: any = { [ATTR_BRAND]: true, kind: k, value: wrapped, ...(!isCls && k !== "style" ? { name } : {}) };
    descriptorBindingMap.set(out, binding);
    return out;
  };

  const wrapPlainPropsObject = (propsObj: Record<string, unknown>, componentName: string | undefined, os: OwnerTrackState, out: DomBindingAttribution[]): Record<string, unknown> => {
    let cloned: Record<string, unknown> | undefined;
    if (propsObj.attrs !== undefined) collectDescriptorBindings(propsObj.attrs, out);
    for (const [key, value] of Object.entries(propsObj)) {
      if (key === "attrs" || key === "bind" || key === "ref" || key === "key" || value === undefined || isOnProp(key)) continue;
      if (key === "class") {
        if (hasAccessor(value)) {
          const { binding, wrapped } = wrapTrackedPropFn("class", "class", () => classValueToString(value), componentName, os);
          out.push(binding);
          (cloned ??= { ...propsObj })[key] = wrapped;
        }
        continue;
      }
      if (!isFn(value)) continue;
      const kind = key === "style" ? "style" : key in PROP_PROP_NAMES ? "prop" : "attr";
      const { binding, wrapped } = wrapTrackedPropFn(kind, kind === "prop" ? PROP_PROP_NAMES[key]! : key, value as () => unknown, componentName, os);
      out.push(binding);
      (cloned ??= { ...propsObj })[key] = wrapped;
    }
    return cloned ?? propsObj;
  };

  const makeScopedBuilder = (componentName: string | undefined): B => {
    const ck = componentName ?? "\0";
    if (scopedProxies.has(ck)) return scopedProxies.get(ck)!;
    const mc = new Map<string, unknown>();
    const mkScope = (name: string | undefined): ActiveDevtoolsTemplateScope => ({
      attach: (node, tplName, tag) => { const os = getOwnerState(); attachNodeAttribution(node, createBinding(tplName ?? name, "component", os, { tag }), os); },
    });
    const proxy = new Proxy(baseBuilder, {
      get(target, prop, receiver) {
        if (prop === DEVTOOLS_SCOPE_SYMBOL) {
          return <N>(cn: string | undefined, fn: (scoped: B) => N): N => {
            const eff = cn ?? componentName, prev = activeDevtoolsTemplateScope;
            activeDevtoolsTemplateScope = mkScope(eff);
            try { return fn(makeScopedBuilder(eff)); } finally { activeDevtoolsTemplateScope = prev; }
          };
        }
        if (typeof prop !== "string") return Reflect.get(target, prop, receiver);
        if (mc.has(prop)) return mc.get(prop);
        const orig = Reflect.get(target, prop, receiver);
        if (!isFn(orig)) return orig;
        const c = (fn: unknown) => (mc.set(prop, fn), fn);
        if (prop === "template") return c((...a: unknown[]) => {
          const comp = orig.apply(target, a) as CompiledTemplate<any, any>, sc = mkScope(componentName);
          return Object.assign((p: any) => { const prev = activeDevtoolsTemplateScope; activeDevtoolsTemplateScope = sc; try { return comp(p); } finally { activeDevtoolsTemplateScope = prev; } }, comp);
        });
        if (prop === "text") return c((v: unknown): Node => {
          const os = getOwnerState(), b = createBinding(componentName, "text", os);
          let prev = "";
          const node = orig.call(target, isFn(v) ? () => executeTrackedCompute(b, v as () => unknown, (r) => { const n = formatText(r), ch = !Object.is(prev, n); prev = n; return ch; }) : ((b.computeCount = 1), formatText(v) && (b.domWriteCount = 1), v)) as Node;
          if (isDomNode(node)) attachNodeAttribution(node, b, os);
          return node;
        });
        if (/^[A-Z]/.test(prop)) return c((...a: unknown[]) => { const r = orig.apply(target, a); return isAttrDescriptor(r) ? wrapDescriptorValue(r, componentName, getOwnerState()) : r; });
        if (DEVTOOLS_PASSTHROUGH_HELPERS.has(prop)) return c((...a: unknown[]) => orig.apply(target, a));
        if (DEVTOOLS_LIST_HELPERS.has(prop) || DEVTOOLS_BRANCH_HELPERS.has(prop)) {
          const isList = DEVTOOLS_LIST_HELPERS.has(prop);
          return c((...a: unknown[]) => {
            const os = getOwnerState(), r = orig.apply(target, a);
            if (isDomNode(r)) {
              const b = createBinding(componentName, isList ? "list" : "branch", os, { tag: isList ? ((r as Element).localName ?? prop) : prop });
              attachNodeAttribution(r, b, os);
              if (isList && (a[1] as any)?.attrs !== undefined) { const bs: DomBindingAttribution[] = []; collectDescriptorBindings((a[1] as any).attrs, bs); for (const x of bs) recorder.recordEdge(b.bindingId, x.bindingId); }
            }
            return r;
          });
        }
        return c((...args: unknown[]) => {
          const os = getOwnerState(), attrB: DomBindingAttribution[] = [], childB: DomBindingAttribution[] = [], explicit: Node[] = [];
          const wr = (l: unknown[]) => l.map((x) => (collectChildNodes(x, explicit), wrapReactiveChildArg(x, componentName, os, childB)));
          let ca = args;
          if (args.length) {
            const f = args[0];
            if (isAttrsArgLike(f)) (collectDescriptorBindings(f, attrB), args.length > 1 && (ca = [f, ...wr(args.slice(1))]));
            else if (isPropsObject(f)) { const wp = wrapPlainPropsObject(f, componentName, os, attrB); ca = args.length > 1 ? [wp, ...wr(args.slice(1))] : [wp]; }
            else ca = wr(args);
          }
          const node = orig.apply(target, ca);
          if (isDomNode(node)) {
            const elB = createBinding(componentName, "element", os, { tag: prop });
            attachNodeAttribution(node, elB, os);
            for (const b of [...attrB, ...childB]) recorder.recordEdge(elB.bindingId, b.bindingId);
            const linked = new Set<string>();
            for (const cn of [...explicit, ...(node.childNodes ? Array.from(node.childNodes) : [])]) {
              const ca2 = nodeAttributionMap.get(cn);
              if (ca2 && ca2.bindingId !== elB.bindingId && ca2.parentBindingId === undefined && !linked.has(ca2.bindingId)) (linked.add(ca2.bindingId), recorder.recordEdge(elB.bindingId, ca2.bindingId));
            }
          }
          return node;
        });
      },
    });
    scopedProxies.set(ck, proxy);
    return proxy;
  };

  return makeScopedBuilder(options?.componentName);
}

// ---------------------------------------------------------------------------
// 3. Template Engine v2 (`createTemplate` / `h.template`)
// ---------------------------------------------------------------------------

const TEMPLATE_NODE_BRAND = Symbol();
const TEMPLATE_TEXT_BRAND = Symbol();
const TEMPLATE_SLOT_BRAND = Symbol();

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
}

interface BlueprintAnchorNode {
  readonly k: 2;
  readonly s: TemplateStructuralSlot<any>;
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
}

type BlueprintChildNode = BlueprintElementNode | BlueprintTextNode | BlueprintAnchorNode;
type HydratePlan = readonly [BlueprintChildNode, number | undefined, (readonly HydratePlan[])?];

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
const isStructSlot = (v: unknown): v is TemplateStructuralSlot<any> => {
  const k = slotKind(v);
  return k === "child" || k === "show" || k === "for";
};
const isAttrSlot = (v: unknown): v is TemplateAttrSlot<any> => {
  const k = slotKind(v);
  return Boolean(k && k !== "text" && !isStructSlot(v));
};
const isStaticProps = (v: unknown): v is Record<string, unknown> =>
  isPropsObject(v) && !isBp(v, 0) && !isBp(v, 1) && !slotKind(v);
  const isTemplateAttrsArg = (v: unknown): boolean =>
    v == null || v === false || isAttrSlot(v) || isAttrDescriptor(v) || isStaticProps(v) || (Array.isArray(v) && v.every(isTemplateAttrsArg));
const containsAnyTemplateAttr = (v: unknown): boolean =>
  isAttrSlot(v) || isAttrDescriptor(v) || isStaticProps(v) || (Array.isArray(v) && v.some(containsAnyTemplateAttr));

const assertFn = (v: unknown, n: string) => { if (!isFn(v)) throw new TypeError(`${n} requires fn`); };
const assertName = (n: unknown, l: string, c = false) => {
  if (typeof n !== "string" || !n) throw new TypeError(`${l} requires name`);
  if (c && FORBIDDEN_PROPS.has(n)) throw new Error(`Forbidden "${n}"`);
};
const mkSlot = <T extends string>(k: T, extra: Record<string, unknown>) => ({ [TEMPLATE_SLOT_BRAND]: k, ...extra }) as any;

function createTemplateSlots<P>(): TemplateSlots<P> {
  const fn = (k: string, f: unknown, e?: Record<string, unknown>) => (assertFn(f, `slot.${k}`), mkSlot(k, e ?? { accessor: f }));
  const acc = (k: string) => (a: any) => fn(k, a);
  return {
    text: acc("text"),
    attr: (n, a) => (assertName(n, "slot.attr", true), fn("attr", a, { name: n, accessor: a })),
    class: acc("class"),
    style: acc("style"),
    prop: (n, a) => (assertName(n, "slot.prop", true), fn("prop", a, { name: PROP_PROP_NAMES[n] ?? n, accessor: a })),
    on: (ev: string, h: any) => (assertName(ev, "slot.on"), fn("event", h, { name: ev, handler: h })),
    ref: (cb) => fn("ref", cb, { refCallback: cb }),
    child: acc("child"),
    show: (w, r, f) => (assertFn(w, "slot.show"), fn("show", r, { when: w, render: r, fallback: f })),
    for: (s: any, o: any) => (assertFn(s, "slot.for"), fn("for", o?.render, { source: s, options: o })),
  };
}

function validateStaticAttrDescriptor(d: AttrDescriptor): void {
  if (d.kind === "event") throw new Error("Use slot.on()");
  if (d.kind === "ref") throw new Error("Use slot.ref() or defineComponent()");
  if (d.kind === "class" ? hasAccessor(d.value) : typeof d.value === "function") throw new Error(`Use slot.${d.kind}()`);
}

function parseTemplateAttrs<P>(tag: string, input: unknown): [AttrDescriptor[], string[], TemplateAttrSlot<P>[]] {
  const sd: AttrDescriptor[] = [], sc: string[] = [], as: TemplateAttrSlot<P>[] = [];
  const pushD = (d: AttrDescriptor) => {
    validateStaticAttrDescriptor(d);
    if (d.kind === "class") { const c = classValueToString(d.value); if (c) sc.push(c); } else sd.push(d);
  };
  const visit = (x: unknown): void => {
    if (x == null || x === false) return;
    if (Array.isArray(x)) { for (const e of x) visit(e); return; }
    const sk = slotKind(x);
    if (sk === "text" || isStructSlot(x)) throw new Error(`slot.${sk}() must be passed as a child`);
    if (sk) { as.push(x as TemplateAttrSlot<P>); return; }
    if (isAttrDescriptor(x)) return pushD(x);
    if (!isStaticProps(x)) throw new Error("Unsupported attr");
    const st: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(x)) {
      if (v === undefined) continue;
      if (k === "bind" || k === "ref") throw new Error("Use defineComponent()");
      if (isOnProp(k)) throw new Error("Use slot.on()");
      if (k === "attrs") { visit(v); continue; }
      if (slotKind(v)) throw new Error("Pass slot in attrs");
      if (k === "class" ? hasAccessor(v) : isFn(v)) throw new Error(`Use slot.${k === "class" ? "class" : "attr"}()`);
      st[k] = v;
    }
    for (const d of normalizeAttrsInput(tag, st)) pushD(d);
  };
  visit(input);
  if (sd.length > 1) sd.sort((a, b) => +(b.kind === "attr" && b.name === "type") - +(a.kind === "attr" && a.name === "type"));
  return [sd, sc, as];
}

function pushStaticText(t: string, out: BlueprintChildNode[]): void {
  if (!t) return;
  const p = out[out.length - 1];
  if (p && p.k === 1 && !p.s) out[out.length - 1] = { [TEMPLATE_TEXT_BRAND]: true, k: 1, t: p.t + t };
  else out.push({ [TEMPLATE_TEXT_BRAND]: true, k: 1, t });
}

function parseTemplateChildren(x: unknown, out: BlueprintChildNode[]): void {
  const p = primText(x);
  if (p !== undefined) return pushStaticText(p, out);
  if (Array.isArray(x)) { for (const c of x) parseTemplateChildren(c, out); return; }
  if (slotKind(x) === "text") out.push({ [TEMPLATE_TEXT_BRAND]: true, k: 1, t: "", s: x as TemplateTextSlot<any> });
  else if (isStructSlot(x)) out.push({ k: 2, s: x });
  else if (isBp(x, 1)) { const tb = x as BlueprintTextNode; !tb.s ? pushStaticText(tb.t, out) : out.push(tb); }
  else if (isBp(x, 0)) out.push(x as BlueprintElementNode);
  else if (isAttrSlot(x) || isAttrDescriptor(x)) throw new Error("first (attributes) argument");
  else if (isFn(x)) throw new Error("Use slot.text() or slot.child()");
  else if (isDomNode(x)) throw new Error("live DOM Node: use defineComponent()");
  else throw new Error("Unsupported child");
}

function createTemplateStructureBuilder<P>(): TemplateBuilder<P> {
  return new Proxy({} as Record<string, unknown>, {
    get(_t, prop) {
      if (typeof prop !== "string") return undefined;
      if (prop === "text") return (v: unknown): BlueprintTextNode => {
        if (isFn(v)) throw new Error("Use slot.text()");
        if (slotKind(v) === "text") return { [TEMPLATE_TEXT_BRAND]: true, k: 1, t: "", s: v as TemplateTextSlot<any> };
        if (isDomNode(v)) throw new Error("live DOM Node");
        return { [TEMPLATE_TEXT_BRAND]: true, k: 1, t: formatText(v) };
      };
      if (hasHMethod(prop) || prop === "Ref") throw new Error("Use defineComponent()");
      if (/^[A-Z]/.test(prop)) {
        if (prop.startsWith("On") && prop.length > 2) throw new Error("Use slot.on()");
        return (...a: unknown[]) => {
          const d = (h as unknown as Record<string, (...x: unknown[]) => AttrDescriptor>)[prop]!(...a);
          validateStaticAttrDescriptor(d);
          return d;
        };
      }
      if (prop.includes("-")) throw new Error("Custom element: use defineComponent()");
      return (...args: unknown[]): BlueprintElementNode => {
        const f = args[0];
        const hasA = args.length > 0 && !(args.length === 1 && Array.isArray(f) && !f.length) && (isTemplateAttrsArg(f) || (Array.isArray(f) && containsAnyTemplateAttr(f)));
        const [sd, sc, as] = parseTemplateAttrs<P>(prop, hasA ? f : undefined);
        const ch: BlueprintChildNode[] = [];
        for (let i = hasA ? 1 : 0; i < args.length; i++) parseTemplateChildren(args[i], ch);
        return { [TEMPLATE_NODE_BRAND]: true, k: 0, tag: prop, ...(isSvgTag(prop) ? { ns: 1 as const } : {}), sd, sc, as, ch };
      };
    },
  }) as unknown as TemplateBuilder<P>;
}

// ---------------------------------------------------------------------------
// Unified Blueprint Compiler: HTML skeleton + linear walker + SSR string chunks
// ---------------------------------------------------------------------------

function formatAttrHtml(name: string, val: unknown): string {
  const d = desiredAttrValue(name, val);
  return d === null ? "" : !d && BOOLEAN_ATTRS.has(name.toLowerCase()) ? ` ${name}` : ` ${name}="${escapeHtmlAttr(d)}"`;
}

const formatPropAttrHtml = (tag: string, name: string, val: unknown): string =>
  name === "indeterminate" ? ""
    : isBooleanDomProp(name) ? (val ? ` ${name === "readOnly" ? "readonly" : name}` : "")
    : name === "value" && (tag === "input" || tag === "option") ? ` value="${escapeHtmlAttr(formatText(val))}"` : "";

function collectStyleObj<P>(staticEntries: readonly (readonly [string, string])[], accessors: readonly ((props: P) => StyleObject | null | undefined)[], props: P, un: boolean): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of staticEntries) out[k] = v;
  for (const a of accessors) {
    const o = un ? untrack(() => a(props)) : a(props);
    if (o && typeof o === "object") for (const [k, v] of Object.entries(o as Record<string, unknown>)) if (v != null) out[camelToKebab(k)] = String(v);
  }
  return out;
}
const fmtStyle = (e: readonly (readonly [string, string])[]): string => e.map(([k, v]) => `${k}:${v}`).join(";");

function compileBlueprint<P>(root: BlueprintElementNode) {
  const walkOps: number[] = [], txtIdx: number[] = [], instrs: any[] = [], chunks: string[] = [""], ssrOps: any[] = [];
  const workCache = new WeakMap<BlueprintChildNode, boolean>();
  let nextT = 0, hasStruct = false, lastCap = 0;
  const pushS = (s: string) => { chunks[chunks.length - 1] += s; };
  const pushOp = (op: any) => (ssrOps.push(op), chunks.push(""));
  const cap = (idx: number) => (walkOps.push(WALK_CAPTURE, idx), (lastCap = walkOps.length));
  const hasWork = (n: BlueprintChildNode): boolean => {
    let r = workCache.get(n);
    if (r !== undefined) return r;
    r = n.k === 2 || (n.k === 1 ? Boolean(n.s) || !n.t : n.as.length > 0 || n.sd.some((d) => (d.kind === "prop" && d.name === "indeterminate") || (n.tag === "select" && d.name === "value")) || n.ch.some(hasWork));
    workCache.set(n, r);
    return r;
  };
  const optValOf = (n: BlueprintElementNode): string | undefined => {
    const d = n.sd.find((x) => x.name === "value");
    return d ? formatText(d.value) : n.as.some((s) => s.name === "value") || !n.ch.every((c) => c.k === 1 && !c.s) ? undefined : n.ch.length ? (n.ch[0] as BlueprintTextNode).t : "";
  };
  const visit = (node: BlueprintChildNode, inWalk: boolean, sel?: string | ((p: P) => unknown)): HydratePlan => {
    if (node.k === 2) {
      const i = nextT++, ins = { ...node.s, k: node.s[TEMPLATE_SLOT_BRAND], i };
      hasStruct = true; if (inWalk) cap(i); instrs.push(ins); pushOp(ins);
      return [node, i];
    }
    if (node.k === 1) {
      if (node.s || !node.t) {
        const i = nextT++; txtIdx.push(i); if (inWalk) cap(i);
        if (node.s) { const ins = { k: "text", i, accessor: node.s.accessor }; instrs.push(ins); pushOp(ins); } else pushOp({ k: "et" });
        return [node, i];
      }
      pushS(escapeHtmlText(node.t));
      return [node, undefined];
    }
    const ss: Array<readonly [string, string]> = [], classAcc: any[] = [], styleAcc: any[] = [], sp: AttrDescriptor[] = [];
    const isSel = node.tag === "select";
    const selDyn = isSel ? node.as.find((s) => s[TEMPLATE_SLOT_BRAND] === "prop" && s.name === "value") : undefined;
    for (const s of node.as) { const sk = s[TEMPLATE_SLOT_BRAND]; if (sk === "class") classAcc.push(s.accessor); else if (sk === "style") styleAcc.push(s.accessor); }
    let ah = "", staticTa: string | undefined, selVal: string | undefined;
    for (const d of node.sd) {
      if (d.kind === "style" && d.value && typeof d.value === "object") { for (const [k, v] of Object.entries(d.value as Record<string, unknown>)) if (v != null) ss.push([camelToKebab(k), String(v)]); }
      else if (d.kind === "attr") ah += formatAttrHtml(d.name!, d.value);
      else if (d.kind === "prop") {
        if (d.name === "indeterminate" || (isSel && d.name === "value")) { sp.push(d); if (isSel && d.name === "value") selVal = formatText(d.value); }
        else if (d.name === "value" && node.tag === "textarea") staticTa = formatText(d.value);
        else ah += formatPropAttrHtml(node.tag, d.name!, d.value);
      }
    }
    if (ss.length && !styleAcc.length) ah += ` style="${escapeHtmlAttr(fmtStyle(ss))}"`;
    const sc = node.sc.length ? classValueToString(node.sc) : "";
    if (sc && !classAcc.length) ah += ` class="${escapeHtmlAttr(sc)}"`;
    pushS(`<${node.tag}${ah}`);
    let taDyn: any, elIdx: number | undefined;
    if (node.as.length || sp.length) {
      elIdx = nextT++; if (inWalk) cap(elIdx);
      let dc = false, ds = false;
      for (const s of node.as) {
        if (s === selDyn) continue;
        const sk = s[TEMPLATE_SLOT_BRAND];
        if (sk === "class") !dc && ((dc = true), pushOp(instrs[instrs.push({ k: sk, i: elIdx, sc, as: classAcc }) - 1]));
        else if (sk === "style") !ds && ((ds = true), pushOp(instrs[instrs.push({ k: sk, i: elIdx, ss, as: styleAcc }) - 1]));
        else {
          const ins = { ...s, k: sk, i: elIdx, tag: node.tag }; instrs.push(ins);
          if (sk === "attr") pushOp(ins);
          else if (sk === "prop") node.tag === "textarea" && s.name === "value" ? (taDyn = s.accessor) : pushOp(ins);
        }
      }
      if (!isSel) for (const d of sp) instrs.push({ k: "st", i: elIdx, name: d.name, v: d.value });
    }
    if (node.tag === "option" && sel !== undefined && ![...node.sd, ...node.as].some((x) => x.name === "selected")) {
      const ov = optValOf(node);
      if (ov !== undefined) isFn(sel) ? pushOp({ k: "os", ov, accessor: sel }) : sel === ov && pushS(" selected");
    }
    pushS(">");
    if (!node.ns && VOID_ELEMENTS.has(node.tag)) return [node, elIdx, []];
    const childSel = isSel ? (selDyn?.accessor ?? selVal) : node.tag === "optgroup" ? sel : undefined;
    const planCh: HydratePlan[] = [];
    if (node.tag === "textarea" && !node.ch.length) taDyn ? pushOp({ k: "text", accessor: taDyn, ta: 1 }) : staticTa !== undefined && pushS(escapeHtmlText(staticTa));
    else {
      let lw = -1;
      if (inWalk) for (let i = node.ch.length - 1; i >= 0; i--) if (hasWork(node.ch[i]!)) { lw = i; break; }
      if (lw >= 0) walkOps.push(WALK_FIRST);
      for (let i = 0; i < node.ch.length; i++) {
        const ch = node.ch[i]!;
        if (i > 0 && ch.k === 1 && node.ch[i - 1]!.k === 1 && (ch.s || (node.ch[i - 1] as BlueprintTextNode).s)) pushOp({ k: "ts" });
        const wc = lw >= 0 && i <= lw;
        if (wc && i > 0) walkOps.push(WALK_NEXT);
        planCh.push(visit(ch, wc && hasWork(ch), childSel));
      }
      if (lw >= 0) walkOps.push(WALK_PARENT);
    }
    if (selDyn) instrs.push({ ...selDyn, k: "prop", i: elIdx });
    if (isSel) for (const d of sp) instrs.push({ k: "st", i: elIdx, name: d.name, v: d.value });
    pushS(`</${node.tag}>`);
    return [node, elIdx, planCh];
  };
  const hydratePlan = visit(root, true);
  walkOps.length = lastCap;
  let html = chunks[0]!;
  for (let i = 0; i < ssrOps.length; i++) {
    const o = ssrOps[i]!, k = o.k;
    html += ((k === "text" && !o.ta) || k === "et" || k === "child" || k === "show" || k === "for" ? "<!---->" : "") + chunks[i + 1]!;
  }
  return [html, walkOps, nextT, txtIdx, instrs, hasStruct, chunks, ssrOps, hydratePlan] as const;
}

function renderSsrTemplateString<P>(chunks: readonly string[], ops: readonly any[], props: P): string {
  const emitM = Boolean((globalThis as Record<PropertyKey, unknown>)[SSR_HYDRATION_MARKERS]);
  let out = chunks[0] ?? "";
  for (let i = 0; i < ops.length; i++) {
    const o = ops[i]!, k = o.k, r = () => untrack(() => o.accessor(props));
    if (k === "text") out += escapeHtmlText(formatText(r()));
    else if (k === "ts") { if (emitM) out += "<!---->"; }
    else if (k === "os") { if (formatText(r()) === o.ov) out += " selected"; }
    else if (k === "attr") out += formatAttrHtml(o.name, r());
    else if (k === "class") { const c = classValueToString([o.sc, ...o.as.map((a: any) => untrack(() => a(props)))]); if (c) out += ` class="${escapeHtmlAttr(c)}"`; }
    else if (k === "style") { const e = Object.entries(collectStyleObj(o.ss, o.as, props, true)); if (e.length) out += ` style="${escapeHtmlAttr(fmtStyle(e))}"`; }
    else if (k === "prop") out += formatPropAttrHtml(o.tag, o.name, r());
    else if (k === "child" || k === "show" || k === "for") {
      out += `<!--$-->${k === "child" ? serializeSsrChild(r()) : k === "for" ? serializeTemplateForSsr(untrack(() => o.source(props)), o.options, props) : ((v) => (isShowTruthy(v) ? serializeSsrChild(untrack(() => o.render(() => v, props))) : o.fallback ? serializeSsrChild(untrack(() => o.fallback(props))) : ""))(untrack(() => o.when(props)))}<!--/-->`;
    }
    out += chunks[i + 1] ?? "";
  }
  return out;
}

function hydrateWalkElement<P>(el: Element, plan: HydratePlan, props: P, targets: Node[], ranges: Map<number, TemplateHydrationRange>, doc: Document): boolean {
  const bp = plan[0] as BlueprintElementNode;
  if (!isElMatch(el, bp.tag, Boolean(bp.ns))) return false;
  if (plan[1] !== undefined) targets[plan[1]] = el;
  let dom: Node | null = el.firstChild;
  const ch = plan[2]!;
  for (let i = 0; i < ch.length; ) {
    const cp = ch[i]!, c = cp[0];
    if (c.k === 0) { if (!dom || !hydrateWalkElement(dom as Element, cp, props, targets, ranges, doc)) return false; dom = dom.nextSibling; i++; }
    else if (c.k === 2) {
      if (dom?.nodeType !== 8) return false;
      const start = dom as Comment, end = start.data === "$" ? findHydrateEnd(start) : null;
      if (start.data === "$" && !end) return false;
      targets[cp[1]!] = start; ranges.set(cp[1]!, { start, end }); dom = (end ?? start).nextSibling; i++;
    } else {
      let j = i + 1; while (j < ch.length && ch[j]![0].k === 1) j++;
      const multi = j > i + 1;
      for (let k = i; k < j; k++) {
        const tp = ch[k]!, tb = tp[0] as BlueprintTextNode;
        const sep = multi && dom?.nodeType === 8 && !(dom as Comment).data;
        if (sep) dom = dom!.nextSibling;
        const isSt = !tb.s, exp = isSt ? tb.t : multi ? formatText(untrack(() => tb.s!.accessor(props))) : "";
        if (isSt && dom?.nodeType !== 3) return false;
        let tn: Text;
        if (dom?.nodeType === 3) {
          tn = dom as Text;
          if (isSt && (!multi || k === j - 1)) { if (tn.data !== exp) return false; dom = tn.nextSibling; }
          else if (multi && k < j - 1) {
            if (!exp) sep && !tn.data ? (dom = tn.nextSibling) : el.insertBefore((tn = doc.createTextNode("")), dom);
            else if (tn.data === exp) dom = tn.nextSibling;
            else if (tn.data.length > exp.length && tn.data.startsWith(exp)) dom = tn.splitText(exp.length);
            else return false;
          } else dom = tn.nextSibling;
        } else el.insertBefore((tn = doc.createTextNode("")), dom);
        if (tp[1] !== undefined) targets[tp[1]] = tn;
      }
      i = j;
    }
  }
  return !dom || (bp.tag === "textarea" && !ch.length && dom.nodeType === 3 && !dom.nextSibling);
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
  if (!isFn(definition)) throw new TypeError("createTemplate requires fn");
  const templateName = isNamed ? nameOrDefinition : definition.name || undefined;
  const rootBlueprint = definition(createTemplateStructureBuilder<P>(), createTemplateSlots<P>()) as unknown;
  if (!isBp(rootBlueprint, 0)) throw new Error("createTemplate() must return a static element.");
  const rb = rootBlueprint as BlueprintElementNode;

  const [html, walkOps, targetCount, textTargetIndices, instructions, hasStructuralSlots, staticChunks, ssrOps, hydratePlan] =
    compileBlueprint<P>(rb);
  const cloneSkeleton = createHtmlTemplate(
    html,
    rb.ns ? { svg: true } : undefined,
    textTargetIndices.length
      ? (s, doc) => { const init = walkTemplateNodes(s, walkOps, targetCount); for (const i of textTargetIndices) { const m = init[i]!; if (m.nodeType === 8) m.parentNode?.replaceChild(doc.createTextNode(""), m); } }
      : undefined,
  );

  const bindInstructions = (props: P, targets: Node[], hydrationRanges: Map<number, TemplateHydrationRange> | undefined, isSsr: boolean) => {
    for (const ins of instructions) {
      const t = targets[ins.i]!, k = ins.k, hr = hydrationRanges?.get(ins.i);
      if (k === "text") runDomEffect(() => ins.accessor(props), (v) => _$setText(t as Text, v));
      else if (k === "attr") runDomEffect(() => ins.accessor(props), (v) => applyAttrValue(t as Element, ins.name, v));
      else if (k === "class") runDomEffect(() => classValueToString([ins.sc, ...ins.as.map((a: any) => a(props))]), (s) => applyClassString(t as Element, s));
      else if (k === "style") { let prev = new Set<string>(); runDomEffect(() => collectStyleObj(ins.ss, ins.as, props, false), (n) => { prev = applyStyleObject(t as Element, prev, n); }); }
      else if (k === "st") applyPropValue(t as Element, ins.name, ins.v);
      else if (k === "prop") runDomEffect(() => ins.accessor(props), (v) => applyPropValue(t as Element, ins.name, v));
      else if (k === "event") !isSsr && delegateEvent(t as Element, ins.name, (ev) => ins.handler(props, ev));
      else if (k === "ref") { if (!isSsr) { const c = ins.refCallback(t as Element, props); if (isFn(c)) onCleanup(c); } }
      else if (k === "child") mountChildAtAnchor(t as Comment, () => ins.accessor(props), hr);
      else if (k === "show") mountShowAtAnchor(t as Comment, () => ins.when(props), (v) => ins.render(v, props), ins.fallback ? () => ins.fallback!(props) : undefined, false, hr);
      else if (k === "for") mountTemplateForAnchor(t as Comment, () => ins.source(props), ins.options, props, hr);
    }
  };

  const instantiate = (props: P): R => {
    const isSsr = isSsrEnv();
    if (isSsr && (globalThis as Record<PropertyKey, unknown>)[SSR_STRING_MODE]) return createSsrHtmlChunk(renderSsrTemplateString(staticChunks, ssrOps, props)) as unknown as R;

    const doc = document;
    let rootNode: Node, targets: Node[], hydrationRanges: Map<number, TemplateHydrationRange> | undefined;
    const cloneAndWalk = () => { const r = cloneSkeleton(doc); return [r, targetCount > 0 ? walkTemplateNodes(r, walkOps, targetCount) : []] as const; };
    const cursor = isSsr ? undefined : getHydrationCursor();
    const adopted = cursor ? adoptTemplateRoot(rb.tag, templateName, Boolean(rb.ns)) : null;
    if (adopted) {
      const ht: Node[] = targetCount > 0 ? new Array(targetCount) : [], ranges = new Map<number, TemplateHydrationRange>();
      if (hydrateWalkElement(adopted, hydratePlan, props, ht, ranges, doc)) ((rootNode = adopted), (targets = ht), (hydrationRanges = ranges));
      else {
        warnHydrationMismatch(templateName, "child mismatch");
        if (cursor) cursor.mismatched = true;
        [rootNode, targets] = cloneAndWalk();
        adopted.parentNode?.replaceChild(rootNode, adopted);
      }
    } else [rootNode, targets] = cloneAndWalk();

    if (!getOwner() && instructions.length) {
      const d = createRoot((dr) => (bindInstructions(props, targets, hydrationRanges, isSsr), dr));
      if (!isSsr) registerUnownedDisposer(rootNode, d);
    } else bindInstructions(props, targets, hydrationRanges, isSsr);

    if (activeDevtoolsTemplateScope && !isSsr) activeDevtoolsTemplateScope.attach(rootNode, templateName, rb.tag);
    return rootNode as R;
  };

  return Object.assign(instantiate, {
    isTemplate: true as const,
    slotCount: instructions.filter((x) => x.k !== "st").length,
    html,
    walkOps,
    hasStructuralSlots,
    ...(templateName !== undefined ? { templateName } : {}),
  }) as CompiledTemplate<P, R>;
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
