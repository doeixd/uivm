/**
 * Compact template & compiler runtime primitives for `@doeixd/uivm/dom` and `/ssr`.
 */
import {
  createEffect,
  createRenderEffect,
  createRoot,
  getOwner,
  onCleanup as solidOnCleanup,
  runWithOwner,
  untrack,
} from "solid-js";
import type { DomChild, StyleObject } from "./types.js";

export const SSR_FLAG = /*@__PURE__*/ Symbol.for("uivm.ssr.active");
export const SSR_STRING_MODE = /*@__PURE__*/ Symbol.for("uivm.ssr.stringMode");
export const SSR_HYDRATION_MARKERS = /*@__PURE__*/ Symbol.for("uivm.ssr.hydrationMarkers");
export const SSR_TEMPLATE_BRAND = /*@__PURE__*/ Symbol.for("uivm.ssr.htmlChunk");
export const SVG_NS = "http://www.w3.org/2000/svg";

export const WALK_FIRST = 0;
export const WALK_NEXT = 1;
export const WALK_PARENT = 2;
export const WALK_CAPTURE = 3;

const setOf = (s: string) => new Set(s.split(" "));
export const VOID_ELEMENTS = /*@__PURE__*/ setOf("area base br col embed hr img input link meta param source track wbr");
export const SVG_TAGS = /*@__PURE__*/ setOf("svg g defs symbol use path circle ellipse line polygon polyline rect text tspan textPath linearGradient radialGradient stop clipPath mask pattern filter marker foreignObject desc metadata image view animate mpath set");
export const isSvgTag = (t: string): boolean => SVG_TAGS.has(t) || /^(fe|animate)[A-Z]/.test(t);
export const BOOLEAN_ATTRS = /*@__PURE__*/ setOf("disabled checked selected readonly required multiple novalidate hidden open autofocus autoplay controls loop muted defer async");
export const DELEGATED_EVENTS = /*@__PURE__*/ setOf("click dblclick input change keydown keyup pointerdown pointerup mousedown mouseup submit");
export const FORBIDDEN_PROPS = /*@__PURE__*/ setOf("children innerHTML outerHTML dangerouslySetInnerHTML");
export const PROP_PROP_NAMES: Record<string, string> = {
  value: "value",
  checked: "checked",
  selected: "selected",
  indeterminate: "indeterminate",
  disabled: "disabled",
  readonly: "readOnly",
  readOnly: "readOnly",
};
export const isBooleanDomProp = (name: string): boolean => name !== "value" && PROP_PROP_NAMES[name] === name;

export const isFn = (v: unknown): v is (...a: any[]) => any => typeof v === "function";
export const isSsrEnv = (): boolean => Boolean((globalThis as Record<PropertyKey, unknown>)[SSR_FLAG]);
export const isOnProp = (k: string): boolean => /^on[A-Z]/.test(k);
export const primText = (v: unknown): string | undefined =>
  v == null || typeof v === "boolean"
    ? ""
    : typeof v === "string" || typeof v === "number" || typeof v === "bigint"
      ? String(v)
      : undefined;

export const camelToKebab = (s: string): string =>
  s.startsWith("--") ? s : s.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();

export const isDomNode = (v: unknown): v is Node =>
  v !== null && typeof v === "object" && typeof (v as { nodeType?: unknown }).nodeType === "number";

export const formatText = (v: unknown): string => (v == null ? "" : String(v));

export const escapeHtmlText = (s: string): string =>
  String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const escapeHtmlAttr = (s: string): string =>
  escapeHtmlText(s).replace(/"/g, "&quot;").replace(/'/g, "&#39;");

export function classValueToString(value: unknown): string {
  const out: string[] = [];
  const addStr = (s: string) => { for (const t of s.split(/\s+/)) if (t && !out.includes(t)) out.push(t); };
  const add = (v: unknown): void => {
    if (!v) return;
    if (isFn(v)) add(v());
    else if (typeof v === "string") addStr(v);
    else if (Array.isArray(v)) for (const x of v) add(x);
    else if (typeof v === "object") for (const [k, on] of Object.entries(v as Record<string, unknown>)) if (isFn(on) ? on() : on) addStr(k);
  };
  add(value);
  return out.join(" ");
}

export function desiredAttrValue(name: string, value: unknown): string | null {
  if (value == null) return null;
  const ad = name.startsWith("aria-") || name.startsWith("data-");
  if (value === false) return ad ? "false" : null;
  if (value === true) return ad || name === "contenteditable" ? "true" : "";
  return String(value);
}

export const applyClassString = (el: Element, next: string): void =>
  applyAttrValue(el, "class", next || null);

export function applyAttrValue(el: Element, name: string, value: unknown): void {
  const d = desiredAttrValue(name, value);
  if (d === null) {
    if (el.hasAttribute(name)) el.removeAttribute(name);
  } else if (el.getAttribute(name) !== d) el.setAttribute(name, d);
}

export function applyPropValue(el: Element, name: string, value: unknown): void {
  const next = isBooleanDomProp(name) ? Boolean(value) : name === "value" ? formatText(value) : value;
  if (name === "readOnly" && isSsrEnv()) return applyAttrValue(el, "readonly", next);
  const t = el as unknown as Record<string, unknown>;
  try { if (t[name] !== next) t[name] = next; } catch { applyAttrValue(el, name, next); }
}

export function applyStyleObject(
  el: Element,
  prev: Set<string>,
  next: StyleObject | null | undefined,
): Set<string> {
  const st = (el as { style?: CSSStyleDeclaration }).style;
  const keys = new Set<string>();
  if (!st) return keys;
  if (next) {
    for (const [k, v] of Object.entries(next as Record<string, unknown>)) {
      if (v == null) continue;
      const ck = camelToKebab(k);
      const sv = String(v);
      if (st.getPropertyValue(ck) !== sv) st.setProperty(ck, sv);
      keys.add(ck);
    }
  }
  for (const k of prev) if (!keys.has(k)) st.removeProperty(k);
  return keys;
}

// ---------------------------------------------------------------------------
// 1. HTML `<template>` skeleton factory (`createHtmlTemplate` / `_$template`)
// ---------------------------------------------------------------------------

export type HtmlTemplateWrapper = "table" | "tbody" | "tr" | "colgroup" | "select";
export interface HtmlTemplateOptions {
  readonly svg?: boolean;
  readonly wrapper?: HtmlTemplateWrapper;
}
export interface HtmlTemplateFactory {
  (doc?: Document): Node;
  readonly html: string;
  readonly options?: HtmlTemplateOptions;
}

let tplGen = 1;
export const getTemplateGeneration = (): number => tplGen;
export const invalidateTemplateCache = (): number => ++tplGen;

const NOOP = () => {};
const WRAPS: Record<string, string> = {
  table: "<table>", tbody: "<table><tbody>", tr: "<table><tbody><tr>", colgroup: "<table><colgroup>", select: "<select>",
};
const TAG_W: Record<string, string> = {
  tr: "tbody", td: "tr", th: "tr", col: "colgroup", option: "select", optgroup: "select",
  tbody: "table", thead: "table", tfoot: "table", colgroup: "table", caption: "table",
};

export function parseHtmlTemplateRoot(doc: Document, html: string, opts?: HtmlTemplateOptions): Node {
  const raw = /^\s*<([a-zA-Z][a-zA-Z0-9-]*)/.exec(html)?.[1] ?? "", lower = raw.toLowerCase();
  const tpl = doc.createElement("template") as HTMLTemplateElement;
  let root: Node | null = null;
  if (opts?.svg || lower === "svg" || isSvgTag(raw)) {
    if (lower === "svg") { tpl.innerHTML = html; const c = tpl.content.firstChild; if ((c as Element | null)?.namespaceURI === SVG_NS) root = c; }
    if (!root) { tpl.innerHTML = `<svg xmlns="${SVG_NS}">${html}</svg>`; root = tpl.content.firstChild?.firstChild ?? null; }
  } else {
    const w = WRAPS[opts?.wrapper ?? TAG_W[lower]!];
    tpl.innerHTML = w ? w + html : html;
    root = tpl.content;
    for (let d = w ? w.split("<").length : 1; d > 0 && root; d--) root = root.firstChild;
  }
  if (!root) throw new Error("Invalid HTML");
  root.parentNode?.removeChild(root);
  return root;
}

export function createHtmlTemplate(
  html: string,
  options?: HtmlTemplateOptions,
  initSkeleton?: (root: Node, doc: Document) => void,
): HtmlTemplateFactory {
  const cache = new WeakMap<object, { readonly g: number; readonly s: Node }>();
  const clone = (doc: Document = document): Node => {
    const g = tplGen;
    let e = cache.get(doc as unknown as object);
    if (!e || e.g !== g) {
      const s = parseHtmlTemplateRoot(doc, html, options);
      initSkeleton?.(s, doc);
      cache.set(doc as unknown as object, (e = { g, s }));
    }
    return typeof doc.importNode === "function" ? doc.importNode(e.s, true) : e.s.cloneNode(true);
  };
  return Object.assign(clone, { html, ...(options ? { options } : {}) });
}

// ---------------------------------------------------------------------------
// 2. Single-pass linear DOM walker (`walkTemplateNodes` / `_$walk`)
// ---------------------------------------------------------------------------

export function walkTemplateNodes(root: Node, ops: readonly number[], slotCount = 0): Node[] {
  const out: Node[] = slotCount > 0 ? new Array(slotCount) : [];
  let cur: Node | null = root;
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!;
    if (op === WALK_FIRST) cur = cur!.firstChild;
    else if (op === WALK_NEXT) cur = cur!.nextSibling;
    else if (op === WALK_PARENT) cur = cur!.parentNode;
    else if (op === WALK_CAPTURE) out[ops[++i]!] = cur!;
    if (!cur) throw new Error("Walker mismatch");
  }
  return out;
}

// ---------------------------------------------------------------------------
// 3. Delegated event dispatcher (`delegateEvent` / `_$delegateEvent`)
// ---------------------------------------------------------------------------

type EventHandler = (event: Event) => void;
type StoredHandler = EventHandler | EventHandler[];

const evSyms = /*@__PURE__*/ new Map<string, symbol>();
const delegated = /*@__PURE__*/ new WeakMap<EventTarget, Map<string, EventHandler>>();
let detachedRoot: EventTarget | undefined;

function normEv(raw: string, forceCap = false): readonly [string, boolean] {
  const l = raw.toLowerCase();
  const cap = forceCap || (l !== "gotpointercapture" && l !== "lostpointercapture" && raw.length > 7 && raw.endsWith("Capture"));
  const b = !forceCap && cap ? l.slice(0, -7) : l;
  return [b === "doubleclick" ? "dblclick" : b, cap];
}

function ensureDelegated(root: EventTarget, name: string, sym: symbol, doc: Document): void {
  let map = delegated.get(root);
  if (!map) delegated.set(root, (map = new Map()));
  if (map.has(name)) return;
  const fn: EventHandler = (ev) => {
    const path = ev.composedPath?.();
    if (root !== doc && path?.length) {
      if (path.slice(path.indexOf(root) + 1).some(p => delegated.get(p)?.has(name))) return;
    } else if (root !== doc) {
      for (let p = (root as Node).parentNode; p; p = p.parentNode) if (delegated.get(p)?.has(name)) return;
    }
    let stopped = 0;
    const oS = ev.stopPropagation, oSI = ev.stopImmediatePropagation;
    const ws = (b: number, o: () => void) => function (this: Event) { stopped |= b; return o.call(this); };
    ev.stopPropagation = ws(1, oS);
    ev.stopImmediatePropagation = ws(3, oSI);
    try {

      let i = 0;
      for (let node: any = path?.length ? path[0] : ev.target; node; node = path ? path[++i] : node.parentNode) {
        const h = node[sym] as StoredHandler | undefined;
        if (h) {
          try { Object.defineProperty(ev, "currentTarget", { configurable: true, get: () => node }); } catch {}
          if (isFn(h)) h(ev);
          else for (let j = 0; j < h.length && !(stopped & 2); j++) h[j]!(ev);
        }
        if (stopped || node === root) break;
      }
    } finally {
      ev.stopPropagation = oS;
      ev.stopImmediatePropagation = oSI;
      try { delete (ev as any).currentTarget; } catch {}
    }
  };
  map.set(name, fn);
  root.addEventListener(name, fn);
}

export function withDetachedDelegationRoot<T>(el: Element, fn: () => T): T {
  if (el.isConnected) return fn();
  const prev = detachedRoot;
  detachedRoot = el;
  try {
    return fn();
  } finally {
    detachedRoot = prev;
  }
}

export function cleanupDetachedDelegationRoot(el: Element): void {
  const map = delegated.get(el);
  if (!map) return;
  delegated.delete(el);
  for (const [k, v] of map) try { el.removeEventListener(k, v); } catch {}
}

function attachEvent(el: Element, eventName: string, handler: EventHandler, capture = false): () => void {
  if (isSsrEnv()) return NOOP;
  const [name, cap] = normEv(eventName, capture);
  if (!cap && DELEGATED_EVENTS.has(name)) {
    const doc = el.ownerDocument ?? document;
    let sym = evSyms.get(name);
    if (!sym) evSyms.set(name, (sym = Symbol.for(`uivm.ev.${name}`)));
    ensureDelegated(doc, name, sym, doc);
    if (detachedRoot && detachedRoot !== doc) ensureDelegated(detachedRoot, name, sym, doc);
    const rec = el as unknown as Record<symbol, StoredHandler | undefined>;
    const prev = rec[sym];
    rec[sym] = !prev ? handler : isFn(prev) ? [prev, handler] : (prev.push(handler), prev);
    return () => {
      const cur = rec[sym];
      if (cur === handler) delete rec[sym];
      else if (Array.isArray(cur)) {
        const i = cur.indexOf(handler);
        if (i >= 0) cur.splice(i, 1);
        if (cur.length < 2) cur.length ? (rec[sym] = cur[0]) : delete rec[sym];
      }
    };
  }
  const opts = cap ? { capture: true } : undefined;
  el.addEventListener(name, handler, opts);
  return () => { try { el.removeEventListener(name, handler, opts); } catch {} };
}

export function delegateEvent(el: Element, eventName: string, handler: EventHandler, capture = false): () => void {
  const clean = attachEvent(el, eventName, handler, capture);
  if (getOwner()) solidOnCleanup(clean);
  return clean;
}

// ---------------------------------------------------------------------------
// 4. Hydration cursor seam
// ---------------------------------------------------------------------------

export interface HydrationCursor {
  readonly container: Element;
  parent: Node;
  next: Node | null;
  readonly endBoundary: Node | null;
  adoptedAny: boolean;
  mismatched: boolean;
}

let activeCursor: HydrationCursor | undefined;
export const getHydrationCursor = (): HydrationCursor | undefined => activeCursor;

export function withHydrationCursor<T>(
  container: Element,
  fn: (cursor: HydrationCursor) => T,
  start: Node | null = container.firstChild,
  endBoundary: Node | null = null,
): T {
  const prev = activeCursor;
  const cursor: HydrationCursor = { container, parent: container, next: start, endBoundary, adoptedAny: false, mismatched: false };
  activeCursor = cursor;
  try {
    return fn(cursor);
  } finally {
    if (prev) {
      if (cursor.adoptedAny) prev.adoptedAny = true;
      if (cursor.mismatched) prev.mismatched = true;
    }
    activeCursor = prev;
  }
}

export function withSuspendedHydrationCursor<T>(fn: () => T): T {
  if (!activeCursor) return fn();
  const prev = activeCursor;
  activeCursor = undefined;
  try {
    return fn();
  } finally {
    activeCursor = prev;
  }
}

export function warnHydrationMismatch(name: string | undefined, detail: string): void {
  console?.warn?.(`[uivm] Hydration mismatch in ${name ?? "template"}: ${detail}`);
}

export const isElMatch = (n: Node | null, tag: string, isSvg?: boolean): n is Element =>
  Boolean(
    n &&
      n.nodeType === 1 &&
      ((n as Element).localName || (n as Element).tagName).toLowerCase() === tag.toLowerCase() &&
      (isSvg === undefined || (isSvg ? (n as Element).namespaceURI === SVG_NS : (n as Element).namespaceURI !== SVG_NS)),
  );

export function adoptTemplateRoot(expectedTag: string, templateName?: string, isSvg?: boolean, silent?: boolean): Element | null {
  const c = activeCursor;
  if (!c) return null;
  const n = c.next;
  if (n === c.endBoundary || !isElMatch(n, expectedTag, isSvg)) {
    c.mismatched = true;
    if (!silent) warnHydrationMismatch(templateName, `expected <${expectedTag}>`);
    return null;
  }
  c.next = n.nextSibling;
  c.adoptedAny = true;
  return n;
}

const preparedHydrationRanges = /*@__PURE__*/ new WeakMap<Comment, DocumentFragment>();

export function findHydrateEnd(start: Comment): Comment | null {
  for (let s = start.nextSibling, d = 1; s; s = s.nextSibling) {
    if (s.nodeType === 8) {
      const v = (s as Comment).data;
      if (v === "$") d++;
      else if (v === "/" && !--d) return s as Comment;
    }
  }
  return null;
}

export function _$prepareHydrate(root: Element): Element {
  const doc = root.ownerDocument ?? document;
  const walk = (p: Node): void => {
    for (let n = p.firstChild; n; ) {
      if (n.nodeType === 8 && (n as Comment).data === "$") {
        const end = findHydrateEnd(n as Comment);
        if (end) {
          const frag = doc.createDocumentFragment();
          for (let x = n.nextSibling; x && x !== end; ) { const nx = x.nextSibling; frag.appendChild(x); x = nx; }
          p.removeChild(n);
          preparedHydrationRanges.set(end, frag);
          n = end.nextSibling;
        } else n = n.nextSibling;
      } else { if (n.nodeType === 1) walk(n); n = n.nextSibling; }
    }
  };
  walk(root);
  return root;
}

// ---------------------------------------------------------------------------
// 5. Zero-DOM SSR string chunk marker
// ---------------------------------------------------------------------------

export interface SsrHtmlNode {
  readonly [SSR_TEMPLATE_BRAND]: true;
  readonly nodeType: 1;
  parentNode: any;
  readonly childNodes: readonly any[];
  readonly html: string;
  toHtml(): string;
}

const EMPTY_NODES: readonly any[] = [];
export const isSsrHtmlChunk = (v: unknown): v is SsrHtmlNode =>
  v !== null && typeof v === "object" && (v as Record<PropertyKey, unknown>)[SSR_TEMPLATE_BRAND] === true;

export const createSsrHtmlChunk = (html: string): SsrHtmlNode => ({
  [SSR_TEMPLATE_BRAND]: true,
  nodeType: 1,
  parentNode: null,
  childNodes: EMPTY_NODES,
  html,
  toHtml() {
    return this.html;
  },
});

export function serializeSsrChild(c: unknown): string {
  const p = primText(c);
  if (p !== undefined) return escapeHtmlText(p);
  if (isSsrHtmlChunk(c)) return c.html;
  if (Array.isArray(c)) return c.map(serializeSsrChild).join("");
  if (isFn(c)) return serializeSsrChild(untrack(c));
  if (typeof c === "object") {
    if (isFn((c as any).toHtml)) return (c as { toHtml(): string }).toHtml();
    if (isDomNode(c)) {
      const t = c.nodeType;
      if (t === 3) return escapeHtmlText((c as Text).data);
      if (t === 8) return `<!--${(c as Comment).data.replace(/-->/g, "--&gt;")}-->`;
      if (t === 1) return (c as Element).outerHTML ?? "";
      let out = "";
      for (let x = c.firstChild; x; x = x.nextSibling) out += serializeSsrChild(x);
      return out;
    }
  }
  return "";
}

export function _$ssr(chunks: readonly string[], ...vals: unknown[]): SsrHtmlNode {
  let out = chunks[0] ?? "";
  for (let i = 0; i < vals.length; i++) {
    const v = vals[i];
    out += typeof v === "string" ? v : isSsrHtmlChunk(v) ? v.html : serializeSsrChild(v);
    out += chunks[i + 1] ?? "";
  }
  return createSsrHtmlChunk(out);
}

// ---------------------------------------------------------------------------
// 6. Compiler runtime helpers (`_$*` for Phase 3 codegen)
// ---------------------------------------------------------------------------

export const _$setText = (n: Text, v: unknown): void => {
  const s = formatText(v);
  if (n.data !== s) n.data = s;
};
export const _$setAttr = applyAttrValue;
export const _$setClass = (el: Element, v: unknown): void =>
  applyClassString(el, typeof v === "string" ? v : classValueToString(v));
export const _$setStyle = (
  el: Element,
  v: StyleObject | string | null | undefined,
  prev?: Set<string>,
): Set<string> => {
  if (typeof v === "string") {
    const st = (el as { style?: CSSStyleDeclaration }).style;
    if (st && st.cssText !== v) st.cssText = v;
    return prev ?? new Set();
  }
  return applyStyleObject(el, prev ?? new Set(), v);
};
export const _$setProp = applyPropValue;

const runEff = <T>(c: () => T, a: (n: T) => void) =>
  (isSsrEnv() ? createRenderEffect : createEffect)(c as any, a as any);

function flatNodes(c: DomChild, out: Node[]): void {
  const p = primText(c);
  if (p !== undefined) { if (p) out.push(document.createTextNode(p)); return; }
  if (isDomNode(c)) {
    if (c.nodeType === 11) for (let n = c.firstChild; n; ) (out.push(n), (n = n.nextSibling));
    else out.push(c);
  } else if (Array.isArray(c)) for (let i = 0; i < c.length; i++) flatNodes(c[i] as DomChild, out);
  else if (isFn(c)) flatNodes(c(), out);
}

export function _$insert(parent: Node, accessor: DomChild | (() => DomChild), marker: Node | null = null): Node {
  let pendingFrag = marker?.nodeType === 8 ? preparedHydrationRanges.get(marker as Comment) : undefined;
  if (pendingFrag) preparedHydrationRanges.delete(marker as Comment);
  const put = (ns: Node[], b: Node | null) => { const p = b?.parentNode ?? parent; for (const n of ns) p.insertBefore(n, b); };
  if (!isFn(accessor)) { const ns: Node[] = []; flatNodes(accessor, ns); put(ns, marker); return marker ?? ns[0] ?? parent; }
  const anchor = marker ?? document.createComment("");
  if (!marker) parent.appendChild(anchor);
  const owner = getOwner();
  let cur: Node[] = [], disp: (() => void) | undefined, txt: Text | undefined;
  const clear = () => { disp?.(); disp = undefined; for (const n of cur) n.parentNode?.removeChild(n); cur = []; txt = undefined; };
  const attach = () => {
    solidOnCleanup(clear);
    runEff(
      () => {
        const f = pendingFrag; pendingFrag = undefined;
        return f && parent.nodeType === 1 ? withHydrationCursor(parent as Element, () => (accessor as () => DomChild)(), f.firstChild, null) : (accessor as () => DomChild)();
      },
      (next) => {
        const prim = primText(next);
        if (prim !== undefined && txt) return _$setText(txt, prim);
        clear();
        if (prim !== undefined) return put((cur = [(txt = document.createTextNode(prim))]), anchor);
        const ns: Node[] = [];
        disp = runWithOwner(owner, () => createRoot((d) => (flatNodes(next, ns), d)));
        put((cur = ns), anchor);
      },
    );
  };
  owner ? attach() : createRoot(attach);
  return anchor;
}

export function _$spread(
  el: Element,
  input: Record<string, unknown> | null | undefined | (() => Record<string, unknown> | null | undefined),
): void {
  let prevStyle = new Set<string>(), prevStyleStr = false, prevRef: unknown, prevRefClean: (() => void) | undefined;
  let prevAttrs = new Set<string>(), prevProps = new Set<string>();
  const prevEv = new Map<string, readonly [EventHandler, () => void]>();
  const clrRef = () => { const c = prevRefClean; prevRefClean = undefined; try { c?.(); } catch {} };
  const clrStyle = () => {
    if (prevStyleStr) { const s = (el as any).style; if (s) s.cssText = ""; prevStyleStr = false; }
    if (prevStyle.size) prevStyle = applyStyleObject(el, prevStyle, null);
  };
  const dropAll = () => { for (const [, c] of prevEv.values()) c(); prevEv.clear(); prevRef = undefined; clrRef(); };
  const read = (src: unknown) => {
    const out: Record<string, unknown> = {}, cls: string[] = [];
    let hasCls = false;
    if (src && typeof src === "object") {
      for (const k of Object.keys(src as Record<string, unknown>)) {
        const r = (src as Record<string, unknown>)[k];
        if (FORBIDDEN_PROPS.has(k) || r === undefined) continue;
        if (k === "class" || k === "className" || k === "classList") {
          hasCls = true;
          const s = classValueToString(r);
          if (s) cls.push(s);
        } else {
          out[k === "htmlFor" ? "for" : k] = k === "ref" || isOnProp(k) ? r
            : k === "style" ? ((v) => (v && typeof v === "object" ? { ...(v as any) } : v))(isFn(r) ? r() : r)
            : isFn(r) ? r() : r;
        }
      }
      if (hasCls) out.class = cls.join(" ");
    }
    return out;
  };
  const apply = (props: Record<string, unknown>) => {
    const seenA = new Set<string>(), seenP = new Set<string>(), seenE = new Set<string>();
    let hasStyle = false, nextRef: unknown;
    for (const k in props) {
      const v = props[k];
      if (k === "ref") nextRef = v;
      else if (isOnProp(k)) {
        if (isFn(v)) {
          const [name, cap] = normEv(k.slice(2)), ek = `${+cap}:${name}`, ex = prevEv.get(ek);
          seenE.add(ek);
          if (!ex || ex[0] !== v) { ex?.[1](); prevEv.set(ek, [v as EventHandler, attachEvent(el, name, v as EventHandler, cap)]); }
        }
      } else if (k === "class") { seenA.add(k); applyClassString(el, v as string); }
      else if (k === "style") {
        hasStyle = true;
        if (typeof v === "string") {
          if (prevStyle.size) prevStyle = applyStyleObject(el, prevStyle, null);
          const s = (el as any).style; if (s && s.cssText !== v) s.cssText = v;
          prevStyleStr = true;
        } else (prevStyleStr && clrStyle(), (prevStyle = applyStyleObject(el, prevStyle, v as StyleObject | null | undefined)));
      } else if (k in PROP_PROP_NAMES) { const pn = PROP_PROP_NAMES[k]!; seenP.add(pn); applyPropValue(el, pn, v); }
      else { seenA.add(k); applyAttrValue(el, k, v); }
    }
    if (!hasStyle) clrStyle();
    for (const a of prevAttrs) if (!seenA.has(a)) el.removeAttribute(a);
    for (const p of prevProps) if (!seenP.has(p)) { const b = isBooleanDomProp(p); applyPropValue(el, p, b ? false : ""); if (b) el.removeAttribute(p === "readOnly" ? "readonly" : p); }
    for (const [ek, [, c]] of [...prevEv]) if (!seenE.has(ek)) (c(), prevEv.delete(ek));
    prevAttrs = seenA; prevProps = seenP;
    if (nextRef !== prevRef) { prevRef = nextRef; clrRef(); if (isFn(nextRef)) { const c = nextRef(el); if (isFn(c)) prevRefClean = c; } }
  };
  if (isFn(input)) {
    const run = () => (solidOnCleanup(dropAll), runEff(() => read(input()), apply));
    getOwner() ? run() : createRoot(run);
  } else (getOwner() && solidOnCleanup(dropAll), apply(read(input)));
}

export const _$template = createHtmlTemplate;
export const _$walk = walkTemplateNodes;
export const _$delegateEvent = delegateEvent;
export const _$escape = escapeHtmlText;
export const _$escapeAttr = escapeHtmlAttr;
export const _$hydrateAdopt = adoptTemplateRoot;
export const _$ssrChild = serializeSsrChild;
