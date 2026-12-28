/**
 * Isomorphic document `<head>` management (`<title>`, `<meta>`, `<link>`) for `@doeixd/uivm/dom`
 * and `@doeixd/uivm/ssr`.
 *
 * - Merges descriptors in mount order (outer layout -> inner page -> nested `useHead`)
 * - Applies nearest ancestor `titleTemplate` (`%s`)
 * - Deduplicates `<meta>` by `name ?? property ?? httpEquiv` and `<link>` by `${rel}:${href}`
 * - Strictly XSS-escapes SSR HTML (`</title>` stripping, attribute escaping, `javascript:`/`data:` URL rejection)
 * - Auto-tracks reactive functions via `effect()` in the browser and restores previous tags on `onCleanup`
 */
import { effect, onCleanup, untrack } from "./index.js";

export interface HeadMetaTag {
  readonly name?: string;
  readonly property?: string;
  readonly httpEquiv?: string;
  readonly content: string;
}

export interface HeadLinkTag {
  readonly rel: string;
  readonly href: string;
  readonly type?: string;
}

export interface HeadDescriptor {
  readonly title?: string;
  readonly titleTemplate?: string;
  readonly meta?: readonly HeadMetaTag[];
  readonly links?: readonly HeadLinkTag[];
}

const SSR_FLAG = Symbol.for("uivm.ssr.active");
const SSR_HEAD_STACK = Symbol.for("uivm.ssr.head");

function escapeHeadHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeHeadAttr(str: string): string {
  return escapeHeadHtml(str).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function stripClosingTitle(raw: string): string {
  let cleaned = raw;
  let prev: string;
  do {
    prev = cleaned;
    cleaned = cleaned.replace(/<\/title\s*>/gi, "");
  } while (cleaned !== prev);
  return cleaned;
}

function isSafeLinkHref(href: string): boolean {
  const normalized = href.replace(/[\u0000-\u0020]+/g, "").toLowerCase();
  if (
    normalized.startsWith("javascript:") ||
    normalized.startsWith("data:") ||
    normalized.startsWith("vbscript:")
  ) {
    return false;
  }
  return true;
}

function getMetaKey(tag: HeadMetaTag, fallbackIndex: number): string {
  if (tag.name !== undefined) return `name:${tag.name}`;
  if (tag.property !== undefined) return `property:${tag.property}`;
  if (tag.httpEquiv !== undefined) return `http-equiv:${tag.httpEquiv}`;
  return `idx:${fallbackIndex}`;
}

function getLinkKey(tag: HeadLinkTag): string {
  return `${tag.rel}:${tag.href}`;
}

function applyTitleTemplate(title: string, template: string | undefined): string {
  if (!template) return title;
  return template.replace(/%s/g, () => title);
}

/**
 * Merges a list of `HeadDescriptor`s in mount order (outer -> inner):
 * - Applies the nearest ancestor `titleTemplate` (replacing `%s`) to the winning `title`
 * - Deduplicates `<meta>` tags by `name ?? property ?? httpEquiv` (innermost wins)
 * - Deduplicates `<link>` tags by `${rel}:${href}` (innermost wins)
 */
export function mergeHeadDescriptors(
  descriptors: readonly HeadDescriptor[],
): HeadDescriptor {
  let activeTemplate: string | undefined;
  let rawTitle: string | undefined;
  let templateForTitle: string | undefined;
  const metaMap = new Map<string, HeadMetaTag>();
  const linkMap = new Map<string, HeadLinkTag>();
  let anonymousMetaIdx = 0;

  for (const desc of descriptors) {
    if (!desc) continue;
    if (desc.titleTemplate !== undefined) {
      activeTemplate = desc.titleTemplate || undefined;
    }
    if (desc.title !== undefined) {
      rawTitle = desc.title;
      templateForTitle = activeTemplate;
    }
    if (desc.meta) {
      for (const tag of desc.meta) {
        const key = getMetaKey(tag, anonymousMetaIdx++);
        metaMap.set(key, tag);
      }
    }
    if (desc.links) {
      for (const link of desc.links) {
        linkMap.set(getLinkKey(link), link);
      }
    }
  }

  const resolvedTitle =
    rawTitle !== undefined ? applyTitleTemplate(rawTitle, templateForTitle) : undefined;

  return {
    ...(resolvedTitle !== undefined ? { title: resolvedTitle } : {}),
    ...(resolvedTitle === undefined && activeTemplate !== undefined
      ? { titleTemplate: activeTemplate }
      : {}),
    meta: Array.from(metaMap.values()),
    links: Array.from(linkMap.values()),
  };
}

/**
 * Renders a `HeadDescriptor` to strictly XSS-escaped HTML (`<title>`, `<meta>`, `<link>`):
 * - Strips `</title>` sequences and HTML-escapes `<title>` text
 * - Escapes every attribute value
 * - Rejects `javascript:`, `data:`, and `vbscript:` URLs in `<link href>`
 */
export function renderHeadToHtml(head: HeadDescriptor): string {
  const parts: string[] = [];

  if (head.title !== undefined) {
    const finalTitle = head.titleTemplate
      ? applyTitleTemplate(head.title, head.titleTemplate)
      : head.title;
    parts.push(`<title>${escapeHeadHtml(stripClosingTitle(finalTitle))}</title>`);
  }

  if (head.meta) {
    for (const tag of head.meta) {
      const attrs: string[] = [];
      if (tag.name !== undefined) attrs.push(`name="${escapeHeadAttr(tag.name)}"`);
      if (tag.property !== undefined) attrs.push(`property="${escapeHeadAttr(tag.property)}"`);
      if (tag.httpEquiv !== undefined) attrs.push(`http-equiv="${escapeHeadAttr(tag.httpEquiv)}"`);
      attrs.push(`content="${escapeHeadAttr(tag.content)}"`);
      parts.push(`<meta ${attrs.join(" ")}>`);
    }
  }

  if (head.links) {
    for (const link of head.links) {
      if (!isSafeLinkHref(link.href)) continue;
      const attrs: string[] = [
        `rel="${escapeHeadAttr(link.rel)}"`,
        `href="${escapeHeadAttr(link.href)}"`,
      ];
      if (link.type !== undefined) attrs.push(`type="${escapeHeadAttr(link.type)}"`);
      parts.push(`<link ${attrs.join(" ")}>`);
    }
  }

  return parts.join("");
}

// ---------------------------------------------------------------------------
// SSR head capture stack (re-entrant safe via saved-previous stack)
// ---------------------------------------------------------------------------

const savedSsrHeadCollectors: Array<HeadDescriptor[] | undefined> = [];

/** Begins collecting `useHead` descriptors during a Node SSR render pass. */
export function beginSsrHeadCapture(): void {
  const g = globalThis as Record<PropertyKey, unknown>;
  const prev = g[SSR_HEAD_STACK] as HeadDescriptor[] | undefined;
  savedSsrHeadCollectors.push(prev);
  g[SSR_HEAD_STACK] = [] as HeadDescriptor[];
}

/** Ends the active SSR head capture pass, restores previous state, and returns collected descriptors. */
export function endSsrHeadCapture(): HeadDescriptor[] {
  const g = globalThis as Record<PropertyKey, unknown>;
  const current = (g[SSR_HEAD_STACK] as HeadDescriptor[] | undefined) ?? [];
  const prev = savedSsrHeadCollectors.pop();
  if (prev === undefined) delete g[SSR_HEAD_STACK];
  else g[SSR_HEAD_STACK] = prev;
  return current;
}

// ---------------------------------------------------------------------------
// Browser active head stack & DOM reconciliation
// ---------------------------------------------------------------------------

interface ClientHeadEntry {
  descriptor: HeadDescriptor;
}

const clientHeadEntries: ClientHeadEntry[] = [];
let hasCapturedInitialTitle = false;
let initialDocumentTitle = "";
let didMutateTitle = false;

interface DesiredTagSpec {
  readonly tagName: "meta" | "link";
  readonly attrs: Record<string, string>;
}

function reconcileClientHead(): void {
  if (typeof document === "undefined") return;

  const merged = mergeHeadDescriptors(clientHeadEntries.map((e) => e.descriptor));

  if (merged.title !== undefined) {
    if (document.title !== merged.title) {
      document.title = merged.title;
    }
    didMutateTitle = true;
  } else if (didMutateTitle) {
    if (document.title !== initialDocumentTitle) {
      document.title = initialDocumentTitle;
    }
    didMutateTitle = false;
  }

  if (clientHeadEntries.length === 0) {
    hasCapturedInitialTitle = false;
  }

  const headEl = document.head;
  if (!headEl) return;

  const desired = new Map<string, DesiredTagSpec>();

  if (merged.meta) {
    let idx = 0;
    for (const tag of merged.meta) {
      const key = `meta:${getMetaKey(tag, idx++)}`;
      const attrs: Record<string, string> = {};
      if (tag.name !== undefined) attrs.name = tag.name;
      if (tag.property !== undefined) attrs.property = tag.property;
      if (tag.httpEquiv !== undefined) attrs["http-equiv"] = tag.httpEquiv;
      attrs.content = tag.content;
      desired.set(key, { tagName: "meta", attrs });
    }
  }

  if (merged.links) {
    for (const link of merged.links) {
      if (!isSafeLinkHref(link.href)) continue;
      const key = `link:${getLinkKey(link)}`;
      const attrs: Record<string, string> = {
        rel: link.rel,
        href: link.href,
      };
      if (link.type !== undefined) attrs.type = link.type;
      desired.set(key, { tagName: "link", attrs });
    }
  }

  const existingNodes =
    typeof headEl.querySelectorAll === "function"
      ? Array.from(headEl.querySelectorAll("[data-uivm-head]"))
      : [];

  const existingByKey = new Map<string, Element>();
  for (const el of existingNodes) {
    const key = el.getAttribute("data-uivm-head");
    if (!key || existingByKey.has(key)) {
      el.parentNode?.removeChild(el);
    } else {
      existingByKey.set(key, el);
    }
  }

  for (const [key, el] of existingByKey) {
    if (!desired.has(key)) {
      el.parentNode?.removeChild(el);
      existingByKey.delete(key);
    }
  }

  for (const [key, spec] of desired) {
    let el = existingByKey.get(key);
    if (el && el.tagName.toLowerCase() !== spec.tagName) {
      el.parentNode?.removeChild(el);
      el = undefined;
    }
    if (!el) {
      el = document.createElement(spec.tagName);
      el.setAttribute("data-uivm-head", key);
      for (const [attrName, attrVal] of Object.entries(spec.attrs)) {
        el.setAttribute(attrName, attrVal);
      }
      headEl.appendChild(el);
    } else {
      // Remove stale attributes not in desired spec
      if (el.attributes) {
        const toRemove: string[] = [];
        for (let i = 0; i < el.attributes.length; i++) {
          const attr = el.attributes[i];
          if (attr && attr.name !== "data-uivm-head" && !(attr.name in spec.attrs)) {
            toRemove.push(attr.name);
          }
        }
        for (const name of toRemove) el.removeAttribute(name);
      }
      for (const [attrName, attrVal] of Object.entries(spec.attrs)) {
        if (el.getAttribute(attrName) !== attrVal) {
          el.setAttribute(attrName, attrVal);
        }
      }
    }
  }
}

/**
 * Registers document `<head>` metadata (`<title>`, `<meta>`, `<link>`) isomorphically:
 * - During Node SSR (`uivm.ssr.active`), evaluates `input` once and records it in the SSR head collector.
 * - In the browser, layers the descriptor on the active head stack, auto-tracks reactive thunks via
 *   `effect()`, reconciles `document.title` and `data-uivm-head` elements in `document.head`, and
 *   restores previous active head tags cleanly on owner `onCleanup` or manual dispose.
 */
export function useHead(input: HeadDescriptor | (() => HeadDescriptor)): () => void {
  const g = globalThis as Record<PropertyKey, unknown>;
  if (g[SSR_FLAG]) {
    const desc = typeof input === "function" ? input() : input;
    const collector = g[SSR_HEAD_STACK] as HeadDescriptor[] | undefined;
    if (collector && desc) {
      collector.push(desc);
    }
    return () => {};
  }

  if (typeof document !== "undefined" && !hasCapturedInitialTitle) {
    initialDocumentTitle = document.title;
    hasCapturedInitialTitle = true;
  }

  const entry: ClientHeadEntry = {
    descriptor: typeof input === "function" ? untrack(input) : input,
  };
  clientHeadEntries.push(entry);
  reconcileClientHead();

  let disposed = false;
  let disposeEffect: (() => void) | undefined;

  if (typeof input === "function") {
    disposeEffect = effect(() => {
      if (disposed) return;
      entry.descriptor = input();
      reconcileClientHead();
    });
  }

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    const stop = disposeEffect;
    disposeEffect = undefined;
    if (stop) {
      try {
        stop();
      } catch {
        /* ignore */
      }
    }
    const idx = clientHeadEntries.indexOf(entry);
    if (idx !== -1) {
      clientHeadEntries.splice(idx, 1);
    }
    reconcileClientHead();
  };

  onCleanup(dispose);
  return dispose;
}
