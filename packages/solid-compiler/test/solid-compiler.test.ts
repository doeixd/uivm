import { describe, expect, it, vi } from "vitest";
import * as solidJs from "solid-js";
import * as uivmDom from "@doeixd/uivm/dom";
import { atomic, defineDb, server, view } from "@doeixd/uivm/client";
import { createMultiClientTestApp } from "@doeixd/uivm/testing";
import { createSolidHooks } from "@doeixd/uivm/solid";
import { uivmVitePlugin } from "@doeixd/uivm/vite";
import {
  compileSolidApp,
  compileSolidModule,
  createTypeScriptParserAdapter,
  extractFieldDemands,
  extractProjectFieldDemands,
  type SourceMapV3,
} from "../src/index.js";

// ============================================================================
// Helper: Execute compiled ESM output in happy-dom against real solid-js + uivm/dom
// ============================================================================

function evalCompiledModule<T = Record<string, any>>(
  compiledCode: string,
  extraBindings: Record<string, unknown> = {},
): T {
  // Rewrite static ESM imports & exports into function parameters/return object
  let body = compiledCode;
  const importedRuntime: string[] = [];
  const importedSolid: string[] = [];

  body = body.replace(
    /import\s*\{([^}]+)\}\s*from\s*["']([^"']+)["'];?\s*/g,
    (_m, names: string, spec: string) => {
      const list = names
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (spec === "@doeixd/uivm/dom" || spec === "@doeixd/uivm-dom") {
        importedRuntime.push(...list);
      } else if (spec === "solid-js") {
        importedSolid.push(...list);
      }
      return "";
    },
  );

  // Strip HMR dev block for direct unit eval
  body = body.replace(/\/\* uivm:hmr-preserve-client-cuts \*\/[\s\S]*$/m, "");

  const exportedNames: string[] = [];
  body = body.replace(/\bexport\s+function\s+([A-Za-z_$][\w$]*)/g, (_m, name: string) => {
    exportedNames.push(name);
    return `function ${name}`;
  });
  body = body.replace(/\bexport\s+const\s+([A-Za-z_$][\w$]*)/g, (_m, name: string) => {
    exportedNames.push(name);
    return `const ${name}`;
  });

  const destructureLines: string[] = [];
  if (importedRuntime.length > 0) {
    destructureLines.push(`const { ${[...new Set(importedRuntime)].join(", ")} } = __dom;`);
  }
  if (importedSolid.length > 0) {
    destructureLines.push(`const { ${[...new Set(importedSolid)].join(", ")} } = __solid;`);
  }
  const extraKeys = Object.keys(extraBindings);
  if (extraKeys.length > 0) {
    destructureLines.push(`const { ${extraKeys.join(", ")} } = __extra;`);
  }

  const returnObj = `{ ${exportedNames.join(", ")} }`;
  const fn = new Function(
    "__dom",
    "__solid",
    "__extra",
    `${destructureLines.join("\n")}\n${body}\nreturn ${returnObj};`,
  );
  return fn(uivmDom, solidJs, extraBindings) as T;
}

// ============================================================================
// Helper: Decode Base64-VLQ v3 source map mappings
// ============================================================================

const VLQ_CHAR_MAP = new Map<string, number>(
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
    .split("")
    .map((ch, i) => [ch, i]),
);

function decodeSourceMapV3(map: SourceMapV3): Array<{
  genLine: number;
  genCol: number;
  sourceIdx: number;
  origLine: number;
  origCol: number;
}> {
  const results: Array<{
    genLine: number;
    genCol: number;
    sourceIdx: number;
    origLine: number;
    origCol: number;
  }> = [];
  let sourceIdx = 0;
  let origLine = 0;
  let origCol = 0;

  const lines = map.mappings.split(";");
  for (let genLine = 0; genLine < lines.length; genLine++) {
    const line = lines[genLine]!;
    if (!line) continue;
    let genCol = 0;
    for (const seg of line.split(",")) {
      if (!seg) continue;
      const values: number[] = [];
      let i = 0;
      while (i < seg.length) {
        let result = 0;
        let shift = 0;
        let digit = 0;
        do {
          const ch = seg[i++]!;
          const v = VLQ_CHAR_MAP.get(ch);
          if (v === undefined) throw new Error(`Invalid VLQ char: ${ch}`);
          digit = v;
          result += (digit & 31) << shift;
          shift += 5;
        } while (digit & 32);
        const neg = (result & 1) === 1;
        const val = result >>> 1;
        values.push(neg ? -val : val);
      }
      if (values.length >= 4) {
        genCol += values[0]!;
        sourceIdx += values[1]!;
        origLine += values[2]!;
        origCol += values[3]!;
        results.push({ genLine, genCol, sourceIdx, origLine, origCol });
      }
    }
  }
  return results;
}

// ============================================================================
// 1. Parser Adapter
// ============================================================================

describe("ParserAdapter (TypeScript pure-JS)", () => {
  it("parses .tsx, .jsx, .ts, .js with exact byte spans and 1-indexed line/column", () => {
    const parser = createTypeScriptParserAdapter();
    expect(parser.name).toBe("typescript");

    const tsx = "const a = 1;\r\nexport const el = <div id=\"x\">hi</div>;\n";
    const parsed = parser.parse(tsx, "App.tsx");
    expect(parsed.positionToLineCol(0)).toEqual({ line: 1, column: 1 });
    const divIdx = tsx.indexOf("<div");
    expect(parsed.positionToLineCol(divIdx)).toEqual({ line: 2, column: 19 });

    expect(parser.parse("export const x = <span />;", "A.jsx").sourceFile.statements.length).toBe(1);
    expect(parser.parse("export const x: number = 1;", "B.ts").sourceFile.statements.length).toBe(1);
    expect(parser.parse("export const x = 1;", "C.js").sourceFile.statements.length).toBe(1);
  });
});

// ============================================================================
// 2. Solid 2 JSX Conformance Suite (DOM runtime execution in happy-dom)
// ============================================================================

describe("Solid 2 JSX Compiler — DOM conformance", () => {
  it("keeps a Solid counter and an h counter in sync across competing atomic clicks", async () => {
    const db = defineDb({
      counters: server<{ id: string; count: number }>({ key: "id" })
        .withAtomic({ count: atomic.integer({ min: 0, maxStep: 1 }) }),
    });
    const counters = view("counter", {
      from: { counters: db.tables.counters },
      query: (q, t) => q.from({ c: t.counters }).select(({ c }) => ({ id: c.id, count: c.count })),
    });
    const app = createMultiClientTestApp({
      db, views: [counters], initialData: { counters: [{ id: "global", count: 5 }] },
    });
    const alice = app.client("alice"), bob = app.client("bob");
    const code = compileSolidModule(`
      export function Counter() {
        const row = useView(counters).row("global");
        return <button onClick={increment}>{row.value()?.count}</button>;
      }
    `, { filename: "Counter.jsx", generate: "dom" }).code;
    const { Counter } = evalCompiledModule(code, {
      useView: createSolidHooks(alice.client).useView, counters,
      increment: () => alice.client.tx.atomic(db.tables.counters, "global", { count: atomic.add(1) }),
    });
    const left = document.createElement("div"), right = document.createElement("div");
    document.body.append(left, right);
    const a = uivmDom.mount(left, () => Counter());
    const page = bob.client.mount(counters);
    const { h } = uivmDom;
    const b = uivmDom.mount(right, () => h.for(page, {
      tag: "div",
      render: row => h.button({
        onClick: () => bob.client.tx.atomic(db.tables.counters, "global", { count: atomic.add(1) }),
      }, () => String(row().count)),
    }));
    const values = () => {
      solidJs.flush();
      return [left.textContent, right.textContent];
    };
    try {
      await app.settle();
      expect(values()).toEqual(["5", "5"]);
      alice.network.delayMutations();
      bob.network.delayMutations();
      left.querySelector("button")!.click();
      right.querySelector("button")!.click();
      expect(values()).toEqual(["6", "6"]);
      alice.network.releaseMutations();
      await app.settle();
      expect(values()).toEqual(["6", "7"]);
      bob.network.releaseMutations();
      await app.settle();
      expect(values()).toEqual(["7", "7"]);
    } finally {
      a.unmount();
      b.unmount();
      page.dispose();
      left.remove();
      right.remove();
      await app.dispose();
    }
  });

  it("hoists static <template>, binds reactive text/attrs/class/classList/style/props, and updates fine-grained", () => {
    const src = `
      export function Widget(props) {
        return (
          <div
            class="base"
            classList={{ active: props.active, muted: !props.active }}
            style={{ color: props.color, "--accent": props.accent }}
            data-state={props.active ? "on" : "off"}
          >
            <h2>{\`Hello \${props.name}\`}</h2>
            <input type="checkbox" checked={props.active} disabled={props.disabled} value={props.name} />
          </div>
        );
      }
    `;
    const compiled = compileSolidModule(src, {
      filename: "Widget.jsx",
      generate: "dom",
      sourceMap: true,
    });
    expect(compiled.skipped).toBe(false);
    expect(compiled.code).toContain("_$template(");
    expect(compiled.code).toContain("_$walk(");
    expect(compiled.code).toContain("_$setText(");
    expect(compiled.code).toContain("_$setClass(");
    expect(compiled.code).toContain("_$setStyle(");
    expect(compiled.code).toContain("_$setProp(");
    expect(compiled.metadata.templatesHoisted).toBe(1);

    const { Widget } = evalCompiledModule<{ Widget: (p: any) => HTMLElement }>(compiled.code);

    const [active, setActive] = solidJs.createSignal(true);
    const [name, setName] = solidJs.createSignal("Alice");
    const [color, setColor] = solidJs.createSignal("red");

    let el!: HTMLElement;
    const dispose = solidJs.createRoot((d) => {
      el = Widget({
        get active() { return active(); },
        get name() { return name(); },
        get color() { return color(); },
        accent: "blue",
        disabled: false,
      });
      return d;
    });
    solidJs.flush();

    expect(el.tagName.toLowerCase()).toBe("div");
    expect(el.getAttribute("class")).toBe("base active");
    expect(el.getAttribute("data-state")).toBe("on");
    expect(el.style.getPropertyValue("color")).toBe("red");
    expect(el.style.getPropertyValue("--accent")).toBe("blue");
    expect(el.querySelector("h2")!.textContent).toBe("Hello Alice");
    const input = el.querySelector("input") as HTMLInputElement;
    expect(input.checked).toBe(true);
    expect(input.disabled).toBe(false);
    expect(input.value).toBe("Alice");

    // Reactive fine-grained updates
    setActive(false);
    setName("Bob");
    setColor("green");
    solidJs.flush();

    expect(el.getAttribute("class")).toBe("base muted");
    expect(el.getAttribute("data-state")).toBe("off");
    expect(el.style.getPropertyValue("color")).toBe("green");
    expect(el.querySelector("h2")!.textContent).toBe("Hello Bob");
    expect(input.checked).toBe(false);
    expect(input.value).toBe("Bob");

    dispose();
  });

  it("handles SVG namespaces, table-context <tr>/<td> wrappers, spreads, refs, and fragments", () => {
    const src = `
      export function Icon() {
        return <svg viewBox="0 0 24 24"><path d="M0 0h24v24H0z" /></svg>;
      }
      export function Row(props) {
        return <tr data-id={props.id}><td>{props.label}</td></tr>;
      }
      export function SpreadBtn(props) {
        return <button {...props.attrs} ref={props.onRef}>Go</button>;
      }
      export function Frag() {
        return <><span>A</span><span>B</span></>;
      }
    `;
    const compiled = compileSolidModule(src, { filename: "Extras.jsx", generate: "dom" });
    expect(compiled.code).toContain('"svg":true');
    expect(compiled.code).toContain('"wrapper":"tbody"');
    expect(compiled.code).toContain("_$spread(");

    const mod = evalCompiledModule<{
      Icon: () => SVGElement;
      Row: (p: any) => HTMLTableRowElement;
      SpreadBtn: (p: any) => HTMLButtonElement;
      Frag: () => Node[];
    }>(compiled.code);

    let refEl: Element | undefined;
    let cleanedUp = false;
    let svg!: SVGElement;
    let tr!: HTMLTableRowElement;
    let btn!: HTMLButtonElement;
    let frag!: Node[];
    const dispose = solidJs.createRoot((d) => {
      svg = mod.Icon();
      tr = mod.Row({ id: "r1", label: "Cell 1" });
      btn = mod.SpreadBtn({
        attrs: { "data-kind": "primary", disabled: true },
        onRef: (el: Element) => {
          refEl = el;
          return () => {
            cleanedUp = true;
          };
        },
      });
      frag = mod.Frag();
      return d;
    });
    solidJs.flush();

    expect(svg.namespaceURI).toBe("http://www.w3.org/2000/svg");
    expect(svg.firstChild?.nodeName.toLowerCase()).toBe("path");
    expect((svg.firstChild as Element).namespaceURI).toBe("http://www.w3.org/2000/svg");

    expect(tr.tagName.toLowerCase()).toBe("tr");
    expect(tr.getAttribute("data-id")).toBe("r1");
    expect(tr.querySelector("td")!.textContent).toBe("Cell 1");

    expect(refEl).toBe(btn);
    expect(btn.getAttribute("data-kind")).toBe("primary");
    expect(btn.disabled).toBe(true);

    expect(Array.isArray(frag)).toBe(true);
    expect(frag.length).toBe(2);
    expect((frag[0] as Element).textContent).toBe("A");
    expect((frag[1] as Element).textContent).toBe("B");

    dispose();
    expect(cleanedUp).toBe(true);
  });

  it("distinguishes delegated bubbling events (_$delegateEvent) vs direct non-bubbling/custom events", () => {
    const src = `
      export function Interactive(props) {
        return (
          <button
            onClick={props.onClick}
            onFocus={props.onFocus}
            on:my-custom={props.onCustom}
          >
            Click
          </button>
        );
      }
    `;
    const compiled = compileSolidModule(src, { filename: "Events.jsx", generate: "dom" });
    expect(compiled.code).toContain('_$delegateEvent(_el$, "click"');
    expect(compiled.code).toContain('.addEventListener("focus"');
    expect(compiled.code).toContain('.addEventListener("my-custom"');

    const { Interactive } = evalCompiledModule<{ Interactive: (p: any) => HTMLButtonElement }>(
      compiled.code,
    );
    const clicks = vi.fn();
    const focuses = vi.fn();
    const customs = vi.fn();

    let btn!: HTMLButtonElement;
    const dispose = solidJs.createRoot((d) => {
      btn = Interactive({ onClick: clicks, onFocus: focuses, onCustom: customs });
      document.body.appendChild(btn);
      return d;
    });

    btn.dispatchEvent(new Event("click", { bubbles: true }));
    btn.dispatchEvent(new Event("focus", { bubbles: false }));
    btn.dispatchEvent(new CustomEvent("my-custom"));

    expect(clicks).toHaveBeenCalledTimes(1);
    expect(focuses).toHaveBeenCalledTimes(1);
    expect(customs).toHaveBeenCalledTimes(1);

    dispose();
    btn.remove();
  });

  it("preserves Solid 2 getter-wrapped component props and compiles <For>, <Show>, <Switch>/<Match>, <Portal>, <Loading>, <Errored>", () => {
    const src = `
      import { For, Show, Switch, Match, Loading, Errored } from "solid-js";

      export function Badge(props) {
        return <span class="badge">{props.label}</span>;
      }

      export function App(props) {
        return (
          <section>
            <Badge label={props.heading()} />
            <Show when={props.visible()} fallback={<p>Hidden</p>}>
              <div class="shown">Visible</div>
            </Show>
            <Switch fallback={<em>Other</em>}>
              <Match when={props.mode() === "a"}><b>Mode A</b></Match>
              <Match when={props.mode() === "b"}><i>Mode B</i></Match>
            </Switch>
            <ul>
              <For each={props.items()}>{(it) => <li>{it}</li>}</For>
            </ul>
            <Loading fallback={<span>Loading...</span>}>
              <Errored fallback={(err) => <span>Err: {String(err())}</span>}>
                <Portal mount={props.portalTarget}><span>Portaled</span></Portal>
              </Errored>
            </Loading>
          </section>
        );
      }
    `;
    const compiled = compileSolidModule(src, { filename: "Flow.jsx", generate: "dom" });
    // Reactive component props wrapped in getters
    expect(compiled.code).toContain("get label() { return props.heading(); }");
    expect(compiled.code).toContain("get when() { return props.visible(); }");
    expect(compiled.code).toContain("get each() { return props.items(); }");
    expect(compiled.code).toContain("createComponent(Show,");
    expect(compiled.code).toContain("createComponent(Switch,");
    expect(compiled.code).toContain("createComponent(Match,");
    expect(compiled.code).toContain("createComponent(For,");
    expect(compiled.code).toContain("createComponent(Loading,");
    expect(compiled.code).toContain("createComponent(Errored,");
    expect(compiled.code).toContain("createComponent(Portal,");

    const Portal = (p: { mount?: Element; children?: any }) => {
      const host = p.mount;
      if (host) uivmDom._$insert(host, p.children);
      return null;
    };

    const { App } = evalCompiledModule<{ App: (p: any) => HTMLElement }>(compiled.code, { Portal });
    const [heading, setHeading] = solidJs.createSignal("Initial");
    const [visible, setVisible] = solidJs.createSignal(true);
    const [mode, setMode] = solidJs.createSignal("a");
    const [items, setItems] = solidJs.createSignal(["One", "Two"]);
    const portalHost = document.createElement("div");

    let section!: HTMLElement;
    const dispose = solidJs.createRoot((d) => {
      section = App({ heading, visible, mode, items, portalTarget: portalHost });
      return d;
    });
    solidJs.flush();

    expect(section.querySelector(".badge")!.textContent).toBe("Initial");
    expect(section.querySelector(".shown")!.textContent).toBe("Visible");
    expect(section.querySelector("b")!.textContent).toBe("Mode A");
    expect([...section.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["One", "Two"]);
    expect(portalHost.textContent).toBe("Portaled");

    setHeading("Updated");
    setVisible(false);
    setMode("b");
    setItems(["One", "Two", "Three"]);
    solidJs.flush();

    expect(section.querySelector(".badge")!.textContent).toBe("Updated");
    expect(section.querySelector("p")!.textContent).toBe("Hidden");
    expect(section.querySelector("i")!.textContent).toBe("Mode B");
    expect([...section.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
      "One",
      "Two",
      "Three",
    ]);

    dispose();
  });

  it("supports per-file escape hatch // @uivm-solid-fallback", () => {
    const src = `// @uivm-solid-fallback\nexport const X = () => <div>Keep me raw</div>;\n`;
    const res = compileSolidModule(src, { filename: "Raw.tsx" });
    expect(res.skipped).toBe(true);
    expect(res.code).toBe(src);
    expect(res.map).toBeNull();
  });

  it("emits DEV-only passive WeakMap source attribution when dev: true and 0 bytes when dev: false", () => {
    const src = `
      export function IssueCard() {
        const list = useView("issues");
        return <article>{list.value()?.title}</article>;
      }
    `;
    const prod = compileSolidModule(src, { filename: "IssueCard.tsx", dev: false });
    expect(prod.code).not.toContain("__UIVM_DEV_ATTRIBUTION__");
    expect(prod.code).not.toContain("_$devAttr");
    expect(prod.code).not.toContain("IssueCard.tsx");

    const dev = compileSolidModule(src, { filename: "IssueCard.tsx", dev: true });
    expect(dev.code).toContain("__UIVM_DEV_ATTRIBUTION__");
    expect(dev.code).toContain('"component":"IssueCard"');
    expect(dev.code).toContain('"definitionId":"issues"');
    expect(dev.code).toContain('"file":"IssueCard.tsx"');

    const { IssueCard } = evalCompiledModule<{ IssueCard: () => HTMLElement }>(dev.code, {
      useView: () => ({ value: () => ({ title: "Demo" }) }),
    });
    const dispose = solidJs.createRoot((d) => {
      const el = IssueCard();
      const map = (globalThis as any).__UIVM_DEV_ATTRIBUTION__ as WeakMap<object, any>;
      expect(map.get(el)).toMatchObject({
        component: "IssueCard",
        definitionId: "issues",
        file: "IssueCard.tsx",
        line: 4,
      });
      return d;
    });
    dispose();
  });

  it("generates valid decodable v3 VLQ source maps when sourceMap: true", () => {
    const src = [
      "export function Greeting(props) {",
      "  const prefix = 'Hi';",
      "  return <div class=\"greet\">{prefix} {props.name}</div>;",
      "}",
    ].join("\n");

    const compiled = compileSolidModule(src, {
      filename: "Greeting.jsx",
      sourceMap: true,
    });
    expect(compiled.map).not.toBeNull();
    expect(compiled.map!.version).toBe(3);
    expect(compiled.map!.file).toBe("Greeting.jsx");
    expect(compiled.map!.sources).toEqual(["Greeting.jsx"]);

    const decoded = decodeSourceMapV3(compiled.map!);
    expect(decoded.length).toBeGreaterThan(0);
    // Every decoded mapping must point to valid original line/col in Greeting.jsx
    const lineCount = src.split("\n").length;
    for (const pt of decoded) {
      expect(pt.sourceIdx).toBe(0);
      expect(pt.origLine).toBeGreaterThanOrEqual(0);
      expect(pt.origLine).toBeLessThan(lineCount);
      expect(pt.origCol).toBeGreaterThanOrEqual(0);
    }
    // Verify line 3 (`return <div...`) has a mapping pointing to origLine 2 (0-indexed)
    expect(decoded.some((pt) => pt.origLine === 2)).toBe(true);
  });
});

// ============================================================================
// 3. Dual-Target Codegen: SSR zero-DOM strings + In-Place Hydration Adoption
// ============================================================================

describe("Dual-target codegen (ssr + hydrate)", () => {
  it("emits zero-DOM _$ssr string concatenation with XSS escaping and hydration markers", () => {
    const src = `
      export function Card(props) {
        return (
          <div class="card" title={props.title}>
            <h1>{props.heading}</h1>
            <p>{\`Count: \${props.count}\`}</p>
            <Portal><span>ClientOnly</span></Portal>
          </div>
        );
      }
    `;
    const ssrRes = compileSolidModule(src, { filename: "Card.jsx", generate: "ssr" });
    expect(ssrRes.code).toContain("_$ssr(");
    expect(ssrRes.code).toContain("_$escape(");
    expect(ssrRes.code).toContain("_$escapeAttr(");
    expect(ssrRes.code).not.toContain("_$template(");
    expect(ssrRes.code).toContain("<!--$-->");
    expect(ssrRes.code).toContain("<!--/-->");

    const { Card } = evalCompiledModule<{ Card: (p: any) => uivmDom.SsrHtmlNode }>(ssrRes.code);
    const out = Card({
      title: 'Quote" & <tag>',
      heading: "<script>alert(1)</script>",
      count: 7,
    });
    expect(uivmDom.isSsrHtmlChunk(out)).toBe(true);
    expect(out.html).toContain('title="Quote&quot; &amp; &lt;tag&gt;"');
    expect(out.html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(out.html).toContain("Count: 7");
    expect(out.html).not.toContain("ClientOnly");
  });

  it("adopts existing SSR DOM nodes in-place in hydrate mode (hydratedEl === ssrEl) and stays reactive", () => {
    const src = `
      export function CounterCard(props) {
        return (
          <div class="counter-card" data-status={props.status()}>
            <h2>{props.title()}</h2>
            <span class="num">{\`Total: \${props.count()}\`}</span>
          </div>
        );
      }
    `;

    // 1. Render SSR HTML
    const ssrCompiled = compileSolidModule(src, { filename: "CounterCard.jsx", generate: "ssr" });
    const { CounterCard: SsrCard } = evalCompiledModule<{
      CounterCard: (p: any) => uivmDom.SsrHtmlNode;
    }>(ssrCompiled.code);
    const ssrChunk = SsrCard({
      status: () => "ready",
      title: () => "Sprint 1",
      count: () => 3,
    });

    const container = document.createElement("div");
    container.innerHTML = ssrChunk.html;
    const ssrRoot = container.firstElementChild!;
    const ssrH2 = ssrRoot.querySelector("h2")!;
    const ssrSpan = ssrRoot.querySelector("span.num")!;
    expect(ssrH2.textContent).toBe("Sprint 1");
    expect(ssrSpan.textContent).toBe("Total: 3");

    // 2. Hydrate in place
    const hydCompiled = compileSolidModule(src, { filename: "CounterCard.jsx", generate: "hydrate" });
    expect(hydCompiled.code).toContain("_$hydrateAdopt(");
    const { CounterCard: HydrateCard } = evalCompiledModule<{
      CounterCard: (p: any) => HTMLElement;
    }>(hydCompiled.code);

    const [status, setStatus] = solidJs.createSignal("ready");
    const [title, setTitle] = solidJs.createSignal("Sprint 1");
    const [count, setCount] = solidJs.createSignal(3);

    let hydratedRoot!: HTMLElement;
    const dispose = solidJs.createRoot((d) => {
      uivmDom.withHydrationCursor(container, () => {
        hydratedRoot = HydrateCard({ status, title, count });
      });
      return d;
    });
    solidJs.flush();

    // Exact node identity preserved — ZERO replacement!
    expect(hydratedRoot).toBe(ssrRoot);
    expect(hydratedRoot.querySelector("h2")).toBe(ssrH2);
    expect(hydratedRoot.querySelector("span.num")).toBe(ssrSpan);
    expect(hydratedRoot.querySelector("h2")!.textContent).toBe("Sprint 1");
    expect(hydratedRoot.querySelector("span.num")!.textContent).toBe("Total: 3");

    // Reactive updates mutate adopted DOM nodes live
    setStatus("done");
    setTitle("Sprint 2");
    setCount(9);
    solidJs.flush();

    expect(hydratedRoot.getAttribute("data-status")).toBe("done");
    expect(ssrH2.textContent).toBe("Sprint 2");
    expect(ssrSpan.textContent).toBe("Total: 9");

    dispose();
  });
});

// ============================================================================
// 4. UIVM Static Field-Demand Extractor
// ============================================================================

describe("UIVM Field-Demand Extractor", () => {
  it("extracts direct reads, cell.value(), destructuring, aliases, and count-only include reads", () => {
    const src = `
      export function IssuesPage() {
        const list = useView(IssuesView);
        const detail = bridge.useView("issueDetail");
        const { title, status: st } = detail.value() ?? {};
        return (
          <div>
            <h1>{title} ({st})</h1>
            <For each={list.rows()}>
              {(row) => {
                const item = row;
                return (
                  <li>
                    {item.key}: {row["title"]} ({row.comments.length} comments)
                  </li>
                );
              }}
            </For>
          </div>
        );
      }
    `;
    const demands = extractFieldDemands(src, "IssuesPage.tsx", {
      viewNameMap: { IssuesView: "issues" },
    });

    const issuesDemand = demands.find((d) => d.viewName === "issues");
    expect(issuesDemand).toBeDefined();
    expect(issuesDemand!.columns).toEqual(["key", "title"]);
    expect(issuesDemand!.includeFields).toEqual([
      { field: "comments", columns: "count-only" },
    ]);
    expect(issuesDemand!.confidence).toBe("proven");

    const detailDemand = demands.find((d) => d.viewName === "issueDetail");
    expect(detailDemand).toBeDefined();
    expect(detailDemand!.columns).toEqual(["status", "title"]);
  });

  it("traces list.row(id) -> cell.value()?.col and useSurface/client.mount/defineSurface", () => {
    const src = `
      const BoardSurface = defineSurface(
        { views: { issues: IssuesView } },
        ({ views }) => {
          const cell = views.issues.row("1");
          return h.div({}, () => cell.value()?.priority);
        },
      );
      export function Mounted() {
        const m = client.mount("tasks");
        return <span>{m.value()?.summary}</span>;
      }
    `;
    const demands = extractFieldDemands(src, "Board.tsx", {
      viewNameMap: { IssuesView: "issues" },
    });
    expect(demands.find((d) => d.viewName === "issues")?.columns).toEqual(["priority"]);
    expect(demands.find((d) => d.viewName === "tasks")?.columns).toEqual(["summary"]);
  });

  it("conservatively widens to '*' with exact sourceSpan on spreads, dynamic subscript, and opaque calls", () => {
    const spreadSrc = `
      export function SpreadView() {
        const list = useView("issues");
        return <For each={list.rows()}>{(row) => <Card {...row} />}</For>;
      }
    `;
    const spreadDemands = extractFieldDemands(spreadSrc, "Spread.tsx");
    expect(spreadDemands[0]!.columns).toBe("*");
    expect(spreadDemands[0]!.wideningReason).toContain("JSX spread");
    expect(spreadDemands[0]!.sourceSpan?.line).toBe(4);

    const objSpreadSrc = `
      export function ObjSpread() {
        const list = useView("issues");
        return <For each={list.rows()}>{(row) => { const copy = { ...row }; return <div>{copy.title}</div>; }}</For>;
      }
    `;
    expect(extractFieldDemands(objSpreadSrc, "ObjSpread.tsx")[0]!.columns).toBe("*");

    const dynIdxSrc = `
      export function DynIdx(props) {
        const list = useView("issues");
        return <For each={list.rows()}>{(row) => <span>{row[props.col]}</span>}</For>;
      }
    `;
    const dynDemands = extractFieldDemands(dynIdxSrc, "DynIdx.tsx");
    expect(dynDemands[0]!.columns).toBe("*");
    expect(dynDemands[0]!.wideningReason).toContain("Dynamic subscript");
    expect(dynDemands[0]!.sourceSpan?.line).toBe(4);

    const opaqueCallSrc = `
      import { formatExternal } from "./fmt";
      export function OpaqueCall() {
        const list = useView("issues");
        return <For each={list.rows()}>{(row) => <span>{formatExternal(row)}</span>}</For>;
      }
    `;
    const opaqueDemands = extractFieldDemands(opaqueCallSrc, "Opaque.tsx");
    expect(opaqueDemands[0]!.columns).toBe("*");
    expect(opaqueDemands[0]!.wideningReason).toContain("opaque function");
    expect(opaqueDemands[0]!.sourceSpan?.line).toBe(5);
  });
});

// ============================================================================
// 5. UIVM AOT Passes (Keyed List Lowering, h.* Hoisting, UIVM401–UIVM403)
// ============================================================================

describe("UIVM AOT Lowering Passes", () => {
  it("auto-lowers safe <For each={list.rows()}> into list.successKeys() + list.row(id) with O(1) sibling isolation", () => {
    const src = `
      import { For } from "solid-js";

      export function IssueList() {
        const list = useView("issues");
        return (
          <ul>
            <For each={list.rows()}>
              {(issue) => <li data-key={issue.key}>{issue.title}</li>}
            </For>
          </ul>
        );
      }
    `;
    const compiled = compileSolidModule(src, { filename: "IssueList.jsx", generate: "dom" });
    expect(compiled.metadata.listsLowered).toBe(1);
    expect(compiled.code).toContain("list.successKeys()");
    expect(compiled.code).toContain("list.row(_uivm_id)");
    expect(compiled.code).toContain("_uivm_cell.value()?.title");
    expect(compiled.code).not.toContain("list.rows()");

    // Runtime verification: editing row "1" causes ZERO reads/updates on row "2"!
    const [keys] = solidJs.createSignal(["1", "2"]);
    const [row1, setRow1] = solidJs.createSignal({ id: "1", key: "ISS-1", title: "First" });
    const [row2] = solidJs.createSignal({ id: "2", key: "ISS-2", title: "Second" });
    let row2Reads = 0;

    const fakeView = {
      successKeys: () => keys(),
      row: (id: string) => ({
        value: () => {
          if (id === "2") {
            row2Reads++;
            return row2();
          }
          return row1();
        },
      }),
    };

    const { IssueList } = evalCompiledModule<{ IssueList: () => HTMLElement }>(compiled.code, {
      useView: () => fakeView,
    });

    let ul!: HTMLElement;
    const dispose = solidJs.createRoot((d) => {
      ul = IssueList();
      return d;
    });
    solidJs.flush();

    expect([...ul.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
      "First",
      "Second",
    ]);
    const baselineRow2Reads = row2Reads;

    // Mutate ONLY row 1 -> row 2 has ZERO additional reads/notifications!
    setRow1({ id: "1", key: "ISS-1", title: "First (Edited)" });
    solidJs.flush();

    expect([...ul.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
      "First (Edited)",
      "Second",
    ]);
    expect(row2Reads).toBe(baselineRow2Reads);

    dispose();
  });

  it("safely bails out of keyed list lowering when row item escapes by reference", () => {
    const src = `
      import { For } from "solid-js";
      export function UnsafeList(props) {
        const list = useView("issues");
        return (
          <ul>
            <For each={list.rows()}>
              {(issue) => <li class={issue === props.selected ? "sel" : ""}>{format(issue)}</li>}
            </For>
          </ul>
        );
      }
    `;
    const compiled = compileSolidModule(src, { filename: "UnsafeList.jsx" });
    expect(compiled.metadata.listsLowered).toBe(0);
    expect(compiled.metadata.listsSkipped.length).toBe(1);
    expect(compiled.code).toContain("list.rows()");
    expect(compiled.code).not.toContain("list.successKeys()");
  });

  it("hoists pure static h.* subtrees in .ts files into _$template / _$ssr and safely bails out on spreads/opaque descriptors", () => {
    const pureTs = `
      export function Card(row) {
        return h.div({ class: "card" }, h.span(() => row().title));
      }
    `;
    const domCompiled = compileSolidModule(pureTs, { filename: "Card.ts", generate: "dom" });
    expect(domCompiled.metadata.hSubtreesHoisted).toBe(1);
    expect(domCompiled.code).toContain('_$template("<div class=\\"card\\"><span><!----></span></div>")');
    expect(domCompiled.code).toContain("_$walk(");

    // Execute hoisted h.* template in happy-dom
    const { Card } = evalCompiledModule<{ Card: (r: () => { title: string }) => HTMLElement }>(
      domCompiled.code,
    );
    const [row, setRow] = solidJs.createSignal({ title: "Alpha" });
    let el!: HTMLElement;
    const dispose = solidJs.createRoot((d) => {
      el = Card(row);
      return d;
    });
    solidJs.flush();
    expect(el.className).toBe("card");
    expect(el.querySelector("span")!.textContent).toBe("Alpha");
    setRow({ title: "Beta" });
    solidJs.flush();
    expect(el.querySelector("span")!.textContent).toBe("Beta");
    dispose();

    // SSR mode hoists into _$ssr
    const ssrCompiled = compileSolidModule(pureTs, { filename: "Card.ts", generate: "ssr" });
    expect(ssrCompiled.metadata.hSubtreesHoisted).toBe(1);
    expect(ssrCompiled.code).toContain("_$ssr(");

    // Bailout cases: dynamic spread & opaque attrs descriptor array
    const bailoutTs = `
      export function Dynamic(props, attrs) {
        const a = h.div({ ...props }, "spread");
        const b = h.div([attrs], "opaque");
        return [a, b];
      }
    `;
    const bailed = compileSolidModule(bailoutTs, { filename: "Dynamic.ts", generate: "dom" });
    expect(bailed.metadata.hSubtreesHoisted).toBe(0);
    expect(bailed.code).toBe(bailoutTs);
  });

  it("emits UIVM401, UIVM402, and UIVM403 diagnostics accurately", () => {
    const buggySrc = `
      export function BuggyPage() {
        const list = useView("issues");
        const eagerSnapshot = list.rows();
        return (
          <div>
            <span>{eagerSnapshot.length}</span>
            <For each={list.rows()}>
              {(row) => <li>{row.title} - {row.nonExistentCol}</li>}
            </For>
          </div>
        );
      }
    `;
    const res = compileSolidModule(buggySrc, {
      filename: "BuggyPage.tsx",
      knownViews: { issues: ["id", "title", "status"] },
    });

    const d401 = res.diagnostics.find((d) => d.code === "UIVM401");
    expect(d401).toBeDefined();
    expect(d401!.severity).toBe("error");
    expect(d401!.message).toContain("nonExistentCol");

    const d402 = res.diagnostics.find((d) => d.code === "UIVM402");
    expect(d402).toBeDefined();
    expect(d402!.severity).toBe("info");

    const d403 = res.diagnostics.find((d) => d.code === "UIVM403");
    expect(d403).toBeDefined();
    expect(d403!.severity).toBe("warn");
    expect(d403!.message).toContain("list.rows()");

    // Clean component checking error() and reading only tracked known fields -> 0 diagnostics!
    const cleanSrc = `
      export function CleanPage() {
        const list = useView("issues");
        const count = createMemo(() => list.rows().length);
        return (
          <Show when={!list.error()} fallback={<div>Err</div>}>
            <span>{count()}</span>
            <For each={list.rows()}>{(row) => <li>{row.title}</li>}</For>
          </Show>
        );
      }
    `;
    const cleanRes = compileSolidModule(cleanSrc, {
      filename: "CleanPage.tsx",
      knownViews: { issues: ["id", "title", "status"] },
    });
    expect(cleanRes.diagnostics).toEqual([]);
  });
});

// ============================================================================
// 6. Closed-Loop Integration: compileSolidApp + optimizeApplication + Vite Plugin
// ============================================================================

describe("Closed-loop integration (JSX -> FieldDemand -> Optimizer -> Vite)", () => {
  const projectFiles: Record<string, string> = {
    "/app/src/uivm.app.ts": `
      import { defineDb, table, fragment, includeFragment, view, eq } from "@doeixd/uivm";

      export const issues = table("issues", {
        key: "id",
        fields: {
          id: { type: "string", primaryKey: true },
          key: { type: "string" },
          title: { type: "string" },
          status: { type: "string" },
          body: { type: "string" },
          internalNotes: { type: "string", private: true },
          auditLog: { type: "string" },
        },
      });

      export const comments = table("comments", {
        key: "id",
        fields: {
          id: { type: "string", primaryKey: true },
          issueId: { type: "string" },
          author: { type: "string" },
          markdown: { type: "string" },
        },
      });

      export const db = defineDb({ issues, comments });

      export const CommentFrag = fragment(comments, {
        id: true,
        issueId: true,
        author: true,
        markdown: true,
      });

      export const IssueFrag = fragment(issues, {
        id: true,
        key: true,
        title: true,
        status: true,
        body: true,
        internalNotes: true,
        auditLog: true,
        comments: includeFragment(CommentFrag, {
          on: (i, c) => eq(c.issueId, i.id),
          limit: 50,
        }),
      });

      export const IssuesView = view("issues", {
        from: { issues, comments },
        query: (q, t) =>
          q.from({ issues: t.issues }).select(({ issues: i }) => IssueFrag.select(q, i, t)),
      });
    `,
    "/app/src/IssuesPage.tsx": `
      import { For, Show } from "solid-js";
      import { useView } from "@doeixd/uivm/solid";
      import { IssuesView } from "./uivm.app";

      export function IssuesPage() {
        const list = useView(IssuesView);
        return (
          <Show when={!list.error()} fallback={<p>Error</p>}>
            <ul>
              <For each={list.rows()}>
                {(issue) => (
                  <li data-status={issue.status}>
                    <strong>{issue.title}</strong>
                    <span>{issue.comments.length}</span>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        );
      }
    `,
  };

  it("prunes unused heavy DB columns and rewrites count-only include purely from JSX reads via compileSolidApp", () => {
    const result = compileSolidApp({
      entry: "/app/src/uivm.app.ts",
      rootDir: "/app",
      files: projectFiles,
    });

    // 1. JSX field demand extracted and resolved `IssuesView` -> `"issues"`
    const jsxDemand = result.fieldDemands.find((d) => d.viewName === "issues");
    expect(jsxDemand).toBeDefined();
    expect(jsxDemand!.columns).toEqual(["status", "title"]);
    expect(jsxDemand!.includeFields).toEqual([{ field: "comments", columns: "count-only" }]);

    // 2. Optimizer pruned heavy unused columns (`body`, `internalNotes`, `auditLog`, `key`)
    const issuesPlan = result.optimization.bundle.views["issues"];
    expect(issuesPlan).toBeDefined();
    expect(issuesPlan!.wireProjection).toBe("minimal");
    const projected = issuesPlan!.projectedColumns?.["issues"] ?? [];
    expect(projected).toContain("id");
    expect(projected).toContain("title");
    expect(projected).toContain("status");
    expect(projected).not.toContain("body");
    expect(projected).not.toContain("internalNotes");
    expect(projected).not.toContain("auditLog");

    // SQL projection also pruned unused columns!
    const sqlCols = result.optimization.bundle.sqlProjections["issues"]?.["issues"] ?? [];
    expect(sqlCols).toEqual(projected);

    // 3. `comments` include rewritten to pure-server `relCount` (comment author/markdown never sent!)
    expect(result.optimization.bundle.relCountRewrites.length).toBeGreaterThanOrEqual(1);
    const rc = result.optimization.bundle.relCountRewrites.find(
      (r) => r.viewName === "issues" && r.includeField === "comments",
    );
    expect(rc).toBeDefined();

    // 4. Compiled JSX module auto-lowered `<For each={list.rows()}>` and has 0 UI diagnostics
    const compiledPage = result.compiledModules["/app/src/IssuesPage.tsx"]!;
    expect(compiledPage.metadata.listsLowered).toBe(1);
    expect(compiledPage.code).toContain("list.successKeys()");
    expect(result.uiDiagnostics).toEqual([]);
  });

  it("integrates solid: 'uivm', aotTemplates: true, and optimizer: true in uivmVitePlugin", async () => {
    const plugin = uivmVitePlugin({
      solid: "uivm",
      aotTemplates: true,
      app: "/app/src/uivm.app.ts",
      optimizer: {
        entry: "/app/src/uivm.app.ts",
        rootDir: "/app",
        files: projectFiles,
      },
    });

    // Does not throw on configResolved without @solidjs/vite-plugin (unlike solid: "integrated")
    plugin.configResolved!({ command: "serve", root: "/app", plugins: [] });

    // 1. Client JSX transform -> DOM template + sourceMap + HMR warm client-cut preservation
    const clientOut = await plugin.transform!(
      projectFiles["/app/src/IssuesPage.tsx"]!,
      "/app/src/IssuesPage.tsx",
      { ssr: false },
    );
    expect(clientOut).not.toBeNull();
    expect(clientOut!.code).toContain("_$template(");
    expect(clientOut!.code).toContain("list.successKeys()");
    expect(clientOut!.code).toContain("import.meta.hot");
    expect(clientOut!.map?.version).toBe(3);

    // 2. SSR JSX transform -> _$ssr zero-DOM string output (no HMR block)
    const ssrOut = await plugin.transform!(
      projectFiles["/app/src/IssuesPage.tsx"]!,
      "/app/src/IssuesPage.tsx",
      { ssr: true },
    );
    expect(ssrOut).not.toBeNull();
    expect(ssrOut!.code).toContain("_$ssr(");
    expect(ssrOut!.code).not.toContain("_$template(");
    expect(ssrOut!.code).not.toContain("import.meta.hot");

    // 3. Per-file escape hatch returns null
    const skippedOut = await plugin.transform!(
      "// @uivm-solid-fallback\nexport const A = () => <div />;\n",
      "/app/src/Legacy.tsx",
    );
    expect(skippedOut).toBeNull();

    // 4. AOT h.* transform on `.ts` file
    const hOut = await plugin.transform!(
      `export const Card = (r) => h.div({ class: "c" }, h.span(() => r().title));`,
      "/app/src/Card.ts",
      { ssr: false },
    );
    expect(hOut).not.toBeNull();
    expect(hOut!.code).toContain("_$template(");

    // 5. `virtual:uivm/plans` emits optimized compiled plans bundle (server vs client stripped)
    const resolvedPlans = plugin.resolveId!("virtual:uivm/plans");
    expect(resolvedPlans).toBe("\0virtual:uivm/plans");

    const serverPlansCode = await plugin.load!(resolvedPlans!, { ssr: true });
    expect(serverPlansCode).toContain('export const target = "server";');
    expect(serverPlansCode).toContain('"wireProjection":"minimal"');
    expect(serverPlansCode).toContain('"sqlProjections":{"issues":{"comments":["id","issueId"],"issues":["id","status","title"]}}');
    expect(serverPlansCode).toContain('"prunedColumns":{"comments":["author","markdown"],"issues":["auditLog","body","internalNotes","key"]}');
    expect(serverPlansCode).toContain('"synthesizedViewName":"__uivm_relCount_issues_comments"');

    const clientPlansCode = await plugin.load!(resolvedPlans!, { ssr: false });
    expect(clientPlansCode).toContain('export const target = "client";');
    expect(clientPlansCode).toContain('"wireProjection":"minimal"');
    // Client bundle strips SQL projections & server-private columns everywhere
    expect(clientPlansCode).toContain('"sqlProjections":{}');
    expect(clientPlansCode).not.toContain("internalNotes");
    const plansLine = clientPlansCode!.split("\n").find((l) => l.startsWith("export const plans ="))!;
    expect(plansLine).not.toContain('"body"');
  });

  it("supports project-wide cross-file symbol resolution in extractProjectFieldDemands", () => {
    const demands = extractProjectFieldDemands(projectFiles);
    expect(demands.some((d) => d.viewName === "issues" && Array.isArray(d.columns) && d.columns.includes("title"))).toBe(true);
  });
});
