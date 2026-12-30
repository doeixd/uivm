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
export const SVG_TAGS = /*@__PURE__*/ setOf("svg g defs symbol use path circle ellipse line polygon polyline rect text tspan linearGradient radialGradient stop clipPath mask pattern filter feGaussianBlur marker foreignObject");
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
export const isOnProp = (k: string): boolean =>
  k.length > 2 && k.startsWith("on") && k.charCodeAt(2) >= 65 && k.charCodeAt(2) <= 90;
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
  const seen = new Set<string>();
  const out: string[] = [];
  const addStr = (s: string) => {
    for (const t of s.split(/\s+/)) if (t && !seen.has(t)) (seen.add(t), out.push(t));
  };
  const add = (v: unknown): void => {
    if (!v) return;
    if (isFn(v)) add(v());
    else if (typeof v === "string") addStr(v);
    else if (Array.isArray(v)) for (let i = 0; i < v.length; i++) add(v[i]);
    else if (typeof v === "object") {
      for (const [k, on] of Object.entries(v as Record<string, unknown>)) {
        if (isFn(on) ? on() : on) addStr(k);
      }
    }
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

export function applyClassString(el: Element, next: string): void {
  if (next) {
    if (el.getAttribute("class") !== next) el.setAttribute("class", next);
  } else if (el.hasAttribute("class")) el.removeAttribute("class");
}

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

const WRAPPERS: Record<HtmlTemplateWrapper, readonly [string, string, number]> = {
  table: ["<table>", "</table>", 2],
  tbody: ["<table><tbody>", "</tbody></table>", 3],
  tr: ["<table><tbody><tr>", "</tr></tbody></table>", 4],
  colgroup: ["<table><colgroup>", "</colgroup></table>", 3],
  select: ["<select>", "</select>", 2],
};
const tagWrapper = (t: string): HtmlTemplateWrapper | undefined =>
  t === "tr" ? "tbody"
    : t === "td" || t === "th" ? "tr"
    : t === "col" ? "colgroup"
    : t === "option" || t === "optgroup" ? "select"
    : t === "tbody" || t === "thead" || t === "tfoot" || t === "colgroup" || t === "caption" ? "table"
    : undefined;

export function parseHtmlTemplateRoot(doc: Document, html: string, opts?: HtmlTemplateOptions): Node {
  const raw = /^\s*<([a-zA-Z][a-zA-Z0-9-]*)/.exec(html)?.[1] ?? "";
  const lower = raw.toLowerCase();
  const tpl = doc.createElement("template") as HTMLTemplateElement;
  let root: Node | null = null;
  if (opts?.svg || lower === "svg" || SVG_TAGS.has(raw)) {
    if (lower === "svg") {
      tpl.innerHTML = html;
      const c = tpl.content.firstChild;
      if ((c as Element | null)?.namespaceURI === SVG_NS) root = c;
    }
    if (!root) {
      tpl.innerHTML = `<svg xmlns="${SVG_NS}">${html}</svg>`;
      root = tpl.content.firstChild?.firstChild ?? null;
    }
  } else {
    const w = WRAPPERS[opts?.wrapper ?? tagWrapper(lower)!];
    tpl.innerHTML = w ? `${w[0]}${html}${w[1]}` : html;
    root = tpl.content;
    for (let d = w ? w[2] : 1; d > 0 && root; d--) root = root.firstChild;
  }
  if (!root) throw new Error("Invalid template HTML");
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
    return e.s.cloneNode(true);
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
    if (!cur) throw new Error("Template walker mismatch.");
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
const seenEvents = /*@__PURE__*/ new WeakSet<Event>();
let detachedRoot: EventTarget | undefined;

function ensureDelegated(root: EventTarget, name: string, sym: symbol): void {
  let map = delegated.get(root);
  if (!map) delegated.set(root, (map = new Map()));
  if (map.has(name)) return;
  const fn: EventHandler = (ev) => {
    if (seenEvents.has(ev)) return;
    seenEvents.add(ev);
    let stopped = 0;
    const oS = ev.stopPropagation;
    const oSI = ev.stopImmediatePropagation;
    ev.stopPropagation = function () { stopped |= 1; return oS.call(this); };
    ev.stopImmediatePropagation = function () { stopped = 3; return oSI.call(this); };
    try {
      const path = isFn(ev.composedPath) ? ev.composedPath() : null;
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

export function delegateEvent(el: Element, eventName: string, handler: EventHandler): () => void {
  const name = eventName.toLowerCase();
  if (isSsrEnv()) return () => {};
  let clean: () => void;
  if (DELEGATED_EVENTS.has(name)) {
    const doc = el.ownerDocument ?? document;
    let sym = evSyms.get(name);
    if (!sym) evSyms.set(name, (sym = Symbol.for(`uivm.ev.${name}`)));
    ensureDelegated(doc, name, sym);
    if (detachedRoot && detachedRoot !== doc) ensureDelegated(detachedRoot, name, sym);
    const rec = el as unknown as Record<symbol, StoredHandler | undefined>;
    const prev = rec[sym];
    rec[sym] = !prev ? handler : isFn(prev) ? [prev, handler] : (prev.push(handler), prev);
    clean = () => {
      const cur = rec[sym];
      if (cur === handler) delete rec[sym];
      else if (Array.isArray(cur)) {
        const i = cur.indexOf(handler);
        if (i >= 0) cur.splice(i, 1);
        if (cur.length < 2) cur.length ? (rec[sym] = cur[0]) : delete rec[sym];
      }
    };
  } else {
    el.addEventListener(name, handler);
    clean = () => { try { el.removeEventListener(name, handler); } catch {} };
  }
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

export function adoptTemplateRoot(expectedTag: string, templateName?: string): Element | null {
  const c = activeCursor;
  if (!c) return null;
  const n = c.next;
  if (!n || n === c.endBoundary || n.nodeType !== 1 || ((n as Element).localName || (n as Element).tagName).toLowerCase() !== expectedTag.toLowerCase()) {
    c.mismatched = true;
    warnHydrationMismatch(templateName, `expected <${expectedTag}>`);
    return null;
  }
  c.next = n.nextSibling;
  c.adoptedAny = true;
  return n as Element;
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
      if (c.nodeType === 3) return escapeHtmlText((c as Text).data);
      if (c.nodeType === 8) return `<!--${(c as Comment).data.replace(/-->/g, "--&gt;")}-->`;
      if (c.nodeType === 1) return (c as Element).outerHTML ?? "";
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
  if (!isFn(accessor)) {
    const nodes: Node[] = [];
    flatNodes(accessor, nodes);
    for (const n of nodes) parent.insertBefore(n, marker);
    return marker ?? nodes[0] ?? parent;
  }
  const anchor = marker ?? document.createComment("");
  if (!marker) parent.appendChild(anchor);
  const owner = getOwner();
  let cur: Node[] = [];
  let disp: (() => void) | undefined;
  let txt: Text | undefined;
  const clear = () => {
    disp?.();
    disp = undefined;
    for (const n of cur) n.parentNode?.removeChild(n);
    cur = [];
    txt = undefined;
  };
  const attach = () => {
    solidOnCleanup(clear);
    runEff(accessor as () => DomChild, (next) => {
      const prim = primText(next);
      if (prim !== undefined && txt) { if (txt.data !== prim) txt.data = prim; return; }
      clear();
      if (prim !== undefined) {
        cur = [(txt = document.createTextNode(prim))];
        anchor.parentNode?.insertBefore(txt, anchor);
        return;
      }
      const nodes: Node[] = [];
      disp = runWithOwner(owner, () => createRoot((d) => (flatNodes(next, nodes), d)));
      cur = nodes;
      for (const n of nodes) anchor.parentNode?.insertBefore(n, anchor);
    });
  };
  owner ? attach() : createRoot(attach);
  return anchor;
}

export function _$spread(el: Element, input: Record<string, unknown> | (() => Record<string, unknown>)): void {
  let prevStyle = new Set<string>();
  const prevAttrs = new Set<string>();
  const evClean: Array<() => void> = [];
  const dropEv = () => { while (evClean.length) evClean.pop()!(); };
  const apply = (props: Record<string, unknown>) => {
    dropEv();
    const seen = new Set<string>();
    for (const [k, raw] of Object.entries(props)) {
      if (FORBIDDEN_PROPS.has(k) || raw === undefined) continue;
      if (k === "ref" && isFn(raw)) {
        const c = raw(el);
        if (isFn(c) && getOwner()) solidOnCleanup(c);
      } else if (isOnProp(k)) {
        if (isFn(raw)) {
          const ev = k.slice(2).toLowerCase();
          evClean.push(delegateEvent(el, ev === "doubleclick" ? "dblclick" : ev, raw as EventHandler));
        }
      } else {
        const v = isFn(raw) ? raw() : raw;
        if (k === "class" || k === "classList") (seen.add("class"), _$setClass(el, v));
        else if (k === "style") prevStyle = _$setStyle(el, v as StyleObject | string | null | undefined, prevStyle);
        else if (k in PROP_PROP_NAMES) applyPropValue(el, PROP_PROP_NAMES[k]!, v);
        else { const an = k === "htmlFor" ? "for" : k; seen.add(an); applyAttrValue(el, an, v); }
      }
    }
    for (const old of prevAttrs) if (!seen.has(old)) el.removeAttribute(old);
    prevAttrs.clear();
    for (const a of seen) prevAttrs.add(a);
  };
  if (isFn(input)) {
    const run = () => (solidOnCleanup(dropEv), runEff(input, (n) => { if (n && typeof n === "object") apply(n); }));
    getOwner() ? run() : createRoot(run);
  } else apply(input);
}

export const _$template = createHtmlTemplate;
export const _$walk = walkTemplateNodes;
export const _$delegateEvent = delegateEvent;
export const _$escape = escapeHtmlText;
export const _$escapeAttr = escapeHtmlAttr;
export const _$hydrateAdopt = adoptTemplateRoot;
