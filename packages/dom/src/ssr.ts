/**
 * Zero-dependency HTML SSR & Streaming renderer for `@doeixd/uivm/dom` (`@doeixd/uivm/ssr`).
 *
 * Works natively on Node.js, Bun, Deno, and Edge/Cloudflare Workers with ZERO
 * jsdom/happy-dom/`@solidjs/web` dependency:
 * - Renders `h.*`, `h.keyedList`, `h.matchEntry`, `h.matchOne`, `h.when`, `mountSurface`,
 *   and `mountRouterOutlet` directly to strictly XSS-escaped HTML strings or Web ReadableStreams
 * - Pairs seamlessly with confirmed-only `dehydrateCut` / `routerDef.dehydrate` snapshots
 *   and zero-flash client `hydrate("#app", ...)`!
 */
import { flush, mount } from "./index.js";
import {
  BOOLEAN_ATTRS,
  camelToKebab,
  escapeHtmlAttr,
  escapeHtmlText,
  isSsrHtmlChunk,
  SSR_FLAG,
  SSR_HYDRATION_MARKERS,
  SSR_STRING_MODE,
  VOID_ELEMENTS,
} from "./template-runtime.js";
import {
  beginSsrHeadCapture,
  endSsrHeadCapture,
  mergeHeadDescriptors,
  renderHeadToHtml,
  type HeadDescriptor,
  type HeadLinkTag,
  type HeadMetaTag,
} from "./head.js";

export {
  escapeHtmlText as escapeHtml,
  escapeHtmlAttr as escapeAttr,
  mergeHeadDescriptors,
  renderHeadToHtml,
  type HeadDescriptor,
  type HeadLinkTag,
  type HeadMetaTag,
};

const escapeHtml = escapeHtmlText;
const escapeAttr = escapeHtmlAttr;

class SsrNode {
  parentNode: SsrNode | null = null;
  readonly childNodes: SsrNode[] = [];
  constructor(public readonly nodeType: number) {}

  get firstChild(): SsrNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): SsrNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): SsrNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get previousSibling(): SsrNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }

  contains(other: SsrNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  appendChild<T extends SsrNode>(node: T): T {
    return this.insertBefore(node, null);
  }

  insertBefore<T extends SsrNode>(node: T, ref: SsrNode | null): T {
    if (node.nodeType === 11) {
      // DocumentFragment: splice children in order
      const children = [...node.childNodes];
      for (const c of children) this.insertBefore(c, ref);
      return node;
    }
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    if (ref === null) {
      this.childNodes.push(node);
    } else {
      const idx = this.childNodes.indexOf(ref);
      if (idx === -1) this.childNodes.push(node);
      else this.childNodes.splice(idx, 0, node);
    }
    return node;
  }

  removeChild<T extends SsrNode>(node: T): T {
    const idx = this.childNodes.indexOf(node);
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
      node.parentNode = null;
    }
    return node;
  }

  toHtml(): string {
    return this.childNodes.map((c) => c.toHtml()).join("");
  }
}

class SsrText extends SsrNode {
  data: string;
  constructor(data: string) {
    super(3);
    this.data = String(data);
  }
  get textContent(): string {
    return this.data;
  }
  set textContent(v: string) {
    this.data = String(v ?? "");
  }
  get nodeValue(): string {
    return this.data;
  }
  set nodeValue(v: string) {
    this.data = String(v ?? "");
  }
  override toHtml(): string {
    return escapeHtml(this.data);
  }
}

class SsrComment extends SsrNode {
  data: string;
  constructor(data: string) {
    super(8);
    this.data = String(data);
  }
  override toHtml(): string {
    return `<!--${this.data.replace(/-->/g, "--&gt;")}-->`;
  }
}

class SsrDocumentFragment extends SsrNode {
  constructor() {
    super(11);
  }
}

class SsrElement extends SsrNode {
  readonly tagName: string;
  readonly localName: string;
  readonly namespaceURI: string;
  readonly attributes = new Map<string, string>();
  readonly styleMap = new Map<string, string>();
  readonly style: Record<string, any>;
  readonly classList: {
    add(...tokens: string[]): void;
    remove(...tokens: string[]): void;
    toggle(token: string, force?: boolean): boolean;
    contains(token: string): boolean;
  };
  readonly dataset: Record<string, string>;
  private _value: string | undefined;
  private _checked: boolean | undefined;
  private _disabled: boolean | undefined;
  private _selected: boolean | undefined;

  constructor(tag: string, namespaceURI = "http://www.w3.org/1999/xhtml") {
    super(1);
    this.namespaceURI = namespaceURI;
    this.localName = namespaceURI === "http://www.w3.org/2000/svg" ? tag : tag.toLowerCase();
    this.tagName = namespaceURI === "http://www.w3.org/2000/svg" ? tag : tag.toUpperCase();

    const styleMap = this.styleMap;
    this.style = new Proxy(
      {
        getPropertyValue(name: string) {
          return styleMap.get(name) ?? "";
        },
        setProperty(name: string, val: string) {
          if (val === "" || val == null) styleMap.delete(name);
          else styleMap.set(name, String(val));
        },
        removeProperty(name: string) {
          styleMap.delete(name);
        },
        get cssText() {
          return [...styleMap.entries()].map(([k, v]) => `${k}:${v}`).join(";");
        },
        set cssText(raw: string) {
          styleMap.clear();
          for (const part of String(raw ?? "").split(";")) {
            const idx = part.indexOf(":");
            if (idx > 0) {
              const k = part.slice(0, idx).trim();
              const v = part.slice(idx + 1).trim();
              if (k && v) styleMap.set(k, v);
            }
          }
        },
      } as Record<string, any>,
      {
        get(target, prop) {
          if (prop in target) return target[prop as string];
          if (typeof prop === "string") return styleMap.get(camelToKebab(prop)) ?? "";
          return undefined;
        },
        set(target, prop, val) {
          if (prop === "cssText") {
            target.cssText = val;
            return true;
          }
          if (typeof prop === "string") {
            const kebab = camelToKebab(prop);
            if (val === "" || val == null) styleMap.delete(kebab);
            else styleMap.set(kebab, String(val));
          }
          return true;
        },
      },
    );

    const self = this;
    const classSet = () =>
      new Set((self.attributes.get("class") ?? "").split(/\s+/).filter(Boolean));
    const saveClasses = (set: Set<string>) => {
      if (set.size === 0) self.attributes.delete("class");
      else self.attributes.set("class", [...set].join(" "));
    };
    this.classList = {
      add(...tokens: string[]) {
        const s = classSet();
        for (const t of tokens) if (t) s.add(t);
        saveClasses(s);
      },
      remove(...tokens: string[]) {
        const s = classSet();
        for (const t of tokens) s.delete(t);
        saveClasses(s);
      },
      toggle(token: string, force?: boolean) {
        const s = classSet();
        const next = force ?? !s.has(token);
        if (next) s.add(token);
        else s.delete(token);
        saveClasses(s);
        return next;
      },
      contains(token: string) {
        return classSet().has(token);
      },
    };

    this.dataset = new Proxy({} as Record<string, string>, {
      get(_t, prop) {
        if (typeof prop !== "string") return undefined;
        return self.attributes.get(`data-${camelToKebab(prop)}`);
      },
      set(_t, prop, val) {
        if (typeof prop === "string") {
          self.attributes.set(`data-${camelToKebab(prop)}`, String(val));
        }
        return true;
      },
      deleteProperty(_t, prop) {
        if (typeof prop === "string") {
          self.attributes.delete(`data-${camelToKebab(prop)}`);
        }
        return true;
      },
    });
  }

  get className(): string {
    return this.attributes.get("class") ?? "";
  }
  set className(v: string) {
    if (!v) this.attributes.delete("class");
    else this.attributes.set("class", String(v));
  }

  get id(): string {
    return this.attributes.get("id") ?? "";
  }
  set id(v: string) {
    this.setAttribute("id", String(v));
  }

  get value(): string {
    return this._value ?? this.attributes.get("value") ?? "";
  }
  set value(v: string) {
    this._value = String(v ?? "");
    if (this.localName === "input" || this.localName === "option") {
      this.attributes.set("value", this._value);
    }
  }

  get checked(): boolean {
    return Boolean(this._checked ?? this.attributes.has("checked"));
  }
  set checked(v: boolean) {
    this._checked = Boolean(v);
    if (this._checked) this.attributes.set("checked", "");
    else this.attributes.delete("checked");
  }

  get disabled(): boolean {
    return Boolean(this._disabled ?? this.attributes.has("disabled"));
  }
  set disabled(v: boolean) {
    this._disabled = Boolean(v);
    if (this._disabled) this.attributes.set("disabled", "");
    else this.attributes.delete("disabled");
  }

  get selected(): boolean {
    return Boolean(this._selected ?? this.attributes.has("selected"));
  }
  set selected(v: boolean) {
    this._selected = Boolean(v);
    if (this._selected) this.attributes.set("selected", "");
    else this.attributes.delete("selected");
  }

  get textContent(): string {
    return this.childNodes.map((c: any) => c.textContent ?? "").join("");
  }
  set textContent(v: string) {
    for (const c of this.childNodes.splice(0)) c.parentNode = null;
    if (v !== "") this.appendChild(new SsrText(String(v)));
  }

  setAttribute(name: string, value: string): void {
    const key = this.namespaceURI === "http://www.w3.org/2000/svg" ? name : name.toLowerCase();
    if (BOOLEAN_ATTRS.has(key) && (value === "false" || value === undefined)) {
      this.attributes.delete(key);
      return;
    }
    this.attributes.set(key, String(value));
  }

  getAttribute(name: string): string | null {
    const key = this.namespaceURI === "http://www.w3.org/2000/svg" ? name : name.toLowerCase();
    return this.attributes.get(key) ?? null;
  }

  hasAttribute(name: string): boolean {
    const key = this.namespaceURI === "http://www.w3.org/2000/svg" ? name : name.toLowerCase();
    return this.attributes.has(key);
  }

  removeAttribute(name: string): void {
    const key = this.namespaceURI === "http://www.w3.org/2000/svg" ? name : name.toLowerCase();
    this.attributes.delete(key);
  }

  addEventListener(): void {}
  removeEventListener(): void {}
  focus(): void {}
  blur(): void {}
  querySelector(): null {
    return null;
  }
  querySelectorAll(): readonly SsrElement[] {
    return [];
  }

  override toHtml(): string {
    const tag = this.localName;
    const attrParts: string[] = [];

    // Sync `<option selected>` when nested inside `<select value="...">`
    if (tag === "option" && this.parentNode instanceof SsrElement && this.parentNode.localName === "select") {
      const parentVal = this.parentNode.value;
      const optVal = this.attributes.get("value") ?? this.textContent;
      if (parentVal !== "" && optVal === parentVal) {
        this.attributes.set("selected", "");
      }
    }

    for (const [k, v] of this.attributes) {
      if (k === "style") continue;
      if (BOOLEAN_ATTRS.has(k)) {
        attrParts.push(k);
      } else {
        attrParts.push(`${k}="${escapeAttr(v)}"`);
      }
    }

    if (this.styleMap.size > 0) {
      const css = [...this.styleMap.entries()].map(([k, v]) => `${k}:${v}`).join(";");
      attrParts.push(`style="${escapeAttr(css)}"`);
    }

    const open = attrParts.length > 0 ? `<${tag} ${attrParts.join(" ")}>` : `<${tag}>`;
    if (this.namespaceURI !== "http://www.w3.org/2000/svg" && VOID_ELEMENTS.has(tag)) {
      return open;
    }

    if (tag === "textarea" && this._value !== undefined && this.childNodes.length === 0) {
      return `${open}${escapeHtml(this._value)}</${tag}>`;
    }

    const inner = this.childNodes.map((c) => c.toHtml()).join("");
    return `${open}${inner}</${tag}>`;
  }
}

export interface SsrDocument {
  readonly head: SsrElement;
  readonly body: SsrElement;
  readonly documentElement: SsrElement;
  createElement(tag: string): SsrElement;
  createElementNS(ns: string, tag: string): SsrElement;
  createTextNode(text: string): SsrText;
  createComment(text: string): SsrComment;
  createDocumentFragment(): SsrDocumentFragment;
  querySelector(selector: string): SsrElement | null;
}

/** Creates an isolated, zero-dependency in-memory SSR DOM document. */
export function createSsrDocument(): SsrDocument {
  const documentElement = new SsrElement("html");
  const head = new SsrElement("head");
  const body = new SsrElement("body");
  documentElement.appendChild(head);
  documentElement.appendChild(body);
  return {
    head,
    body,
    documentElement,
    createElement: (tag: string) => new SsrElement(tag),
    createElementNS: (ns: string, tag: string) => new SsrElement(tag, ns),
    createTextNode: (text: string) => new SsrText(text),
    createComment: (text: string) => new SsrComment(text),
    createDocumentFragment: () => new SsrDocumentFragment(),
    querySelector: (sel: string) => (sel === "body" ? body : sel === "head" ? head : null),
  };
}

export interface RenderToHtmlOptions {
  /** Optional `data-theme` attribute applied on the virtual `documentElement` during SSR. */
  readonly theme?: string;
  /** Emit explicit `<!---->` markers between adjacent dynamic text slots during SSR. */
  readonly hydrationMarkers?: boolean;
}

/**
 * Renders any `@doeixd/uivm/dom` tree (`h.*`, `CompiledTemplate`, `mountSurface`,
 * `mountRouterOutlet`) to a strictly XSS-escaped HTML string on the server with ZERO
 * browser/jsdom dependency and automatic cleanup of all Solid owners and server cuts.
 */
export function renderToHtml(
  renderFn: () => Node,
  options?: RenderToHtmlOptions,
): string {
  const ssrDoc = createSsrDocument();
  if (options?.theme) ssrDoc.documentElement.dataset.theme = options.theme;
  const host = ssrDoc.createElement("div");
  ssrDoc.body.appendChild(host);

  const g = globalThis as Record<PropertyKey, unknown> & { document?: unknown };
  const hadDocument = "document" in g;
  const prevDocument = g.document;
  const prevSsrFlag = g[SSR_FLAG];
  const prevStringMode = g[SSR_STRING_MODE];
  const prevHydrationMarkers = g[SSR_HYDRATION_MARKERS];
  g.document = ssrDoc;
  g[SSR_FLAG] = true;
  g[SSR_STRING_MODE] = true;
  if (options?.hydrationMarkers) g[SSR_HYDRATION_MARKERS] = true;

  let handle: ReturnType<typeof mount> | undefined;
  try {
    handle = mount(host as unknown as Element, renderFn);
    flush();
    if (host.childNodes.length === 1 && isSsrHtmlChunk(host.childNodes[0])) {
      return host.childNodes[0].html;
    }
    return host.childNodes
      .map((c) => (isSsrHtmlChunk(c) ? c.html : c.toHtml()))
      .join("");
  } finally {
    try {
      handle?.unmount();
    } catch {
      /* ignore cleanup errors */
    }
    if (prevSsrFlag === undefined) delete g[SSR_FLAG];
    else g[SSR_FLAG] = prevSsrFlag;
    if (prevStringMode === undefined) delete g[SSR_STRING_MODE];
    else g[SSR_STRING_MODE] = prevStringMode;
    if (prevHydrationMarkers === undefined) delete g[SSR_HYDRATION_MARKERS];
    else g[SSR_HYDRATION_MARKERS] = prevHydrationMarkers;
    if (hadDocument) g.document = prevDocument;
    else delete g.document;
  }
}

export interface RenderToHtmlWithHeadResult {
  readonly html: string;
  readonly head: HeadDescriptor;
  readonly headHtml: string;
}

/**
 * Renders a `@doeixd/uivm/dom` tree to HTML while collecting all `useHead` calls,
 * merging them in mount order, and returning `{ html, head, headHtml }`.
 */
export function renderToHtmlWithHead(
  root: () => Node,
  options?: RenderToHtmlOptions,
): RenderToHtmlWithHeadResult {
  beginSsrHeadCapture();
  let html = "";
  let collected: HeadDescriptor[] = [];
  try {
    html = renderToHtml(root, options);
  } finally {
    collected = endSsrHeadCapture();
  }
  const head = mergeHeadDescriptors(collected);
  const headHtml = renderHeadToHtml(head);
  return { html, head, headHtml };
}

export interface HtmlStreamShell {
  /** Opening HTML chunk sent immediately before the rendered app markup (e.g. `<!doctype html>...<div id="app" data-uivm-ssr="true">`). */
  readonly before: string;
  /** Closing HTML chunk sent immediately after the rendered app markup (e.g. `</div><script>...</script></body></html>`). */
  readonly after: string;
}

export interface RenderStreamOptions extends RenderToHtmlOptions {
  /** Optional callback invoked with the collected & escaped head HTML and merged descriptor. */
  readonly onHead?: (headHtml: string, head: HeadDescriptor) => void;
}

/**
 * Streams a full HTML document over a Web Standard `ReadableStream<Uint8Array>`:
 * flushes the `<head>` shell immediately, renders & streams the `@doeixd/uivm` app HTML,
 * and closes with the hydrated snapshot script & closing tags!
 */
export function renderToHtmlStream(
  renderFn: () => Node | Promise<Node>,
  shell: HtmlStreamShell,
  options?: RenderStreamOptions,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        controller.enqueue(encoder.encode(shell.before));
        const run = () => {
          const out = renderFn();
          if (out && typeof (out as Promise<Node>).then === "function") {
            throw new Error("Use async work before renderToHtmlStream's synchronous renderFn");
          }
          return out as Node;
        };
        let html: string;
        if (options?.onHead) {
          const result = renderToHtmlWithHead(run, options);
          options.onHead(result.headHtml, result.head);
          html = result.html;
        } else {
          html = renderToHtml(run, options);
        }
        controller.enqueue(encoder.encode(html));
        controller.enqueue(encoder.encode(shell.after));
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
  });
}
