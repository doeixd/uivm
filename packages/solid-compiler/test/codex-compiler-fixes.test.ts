import { describe, expect, it, vi } from "vitest";
import * as solidJs from "solid-js";
import * as uivmDom from "@doeixd/uivm/dom";
import {
  compileSolidApp,
  compileSolidModule,
  extractFieldDemands,
  extractProjectFieldDemands,
  type SourceMapV3,
} from "../src/index.js";

function evalCompiledModule<T = Record<string, any>>(
  compiledCode: string,
  extraBindings: Record<string, unknown> = {},
): T {
  let body = compiledCode;
  const importedRuntime: string[] = [];
  const importedSolid: string[] = [];

  body = body.replace(
    /import\s*\{([^}]+)\}\s*from\s*["']([^"']+)["'];?\s*/g,
    (_m, names: string, spec: string) => {
      const list = names
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((item) => item.replace(/\s+as\s+/, ": "));
      if (spec === "@doeixd/uivm/dom" || spec === "@doeixd/uivm-dom") {
        importedRuntime.push(...list);
      } else if (spec === "solid-js" || spec === "solid-js/web") {
        importedSolid.push(...list);
      }
      return "";
    },
  );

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

const VLQ_CHAR_MAP = new Map<string, number>(
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
    .split("")
    .map((ch, i) => [ch, i]),
);

function decodeSourceMapV3(map: SourceMapV3) {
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

describe("Codex Reviewer 5 Compiler Fixes", () => {
  // --------------------------------------------------------------------------
  // P0-03: SSR component string returns escaped while SSR chunks embed unescaped
  // --------------------------------------------------------------------------
  it("P0-03: escapes plain string returns from components/control-flow in SSR while preserving _$ssr chunks", () => {
    const src = `
      import { Show } from "solid-js";
      export function TextChild() {
        return "A & <b>B</b>";
      }
      export function HtmlChild() {
        return <span class="ok">Safe</span>;
      }
      export function App() {
        return (
          <div>
            <TextChild />
            <HtmlChild />
            <Show when={true}>{"<script>xss()</script>"}</Show>
          </div>
        );
      }
      export function FragApp() {
        return <><TextChild /><HtmlChild /></>;
      }
    `;
    const compiled = compileSolidModule(src, { filename: "SsrEscape.jsx", generate: "ssr" });
    const { App, FragApp } = evalCompiledModule<{
      App: () => uivmDom.SsrHtmlNode;
      FragApp: () => uivmDom.SsrHtmlNode;
    }>(compiled.code);

    const out = App();
    expect(uivmDom.isSsrHtmlChunk(out)).toBe(true);
    expect(out.html).toContain("A &amp; &lt;b&gt;B&lt;/b&gt;");
    expect(out.html).not.toContain("<b>B</b>");
    expect(out.html).toContain('<span class="ok">Safe</span>');
    expect(out.html).toContain("&lt;script&gt;xss()&lt;/script&gt;");
    expect(out.html).not.toContain("<script>xss()</script>");

    const fragOut = FragApp();
    expect(fragOut.html).toContain("A &amp; &lt;b&gt;B&lt;/b&gt;");
    expect(fragOut.html).not.toContain("<b>B</b>");
    expect(fragOut.html).toContain('<span class="ok">Safe</span>');
  });

  // --------------------------------------------------------------------------
  // P1-15: Event capture modifiers (`onClickCapture`) & native `*pointercapture`
  // --------------------------------------------------------------------------
  it("P1-15: compiles *Capture events to capture addEventListener(ev, fn, true) and preserves native got/lostpointercapture", () => {
    const src = `
      export function CaptureDemo(props) {
        return (
          <div
            onClickCapture={props.onParentCapture}
            onGotPointerCapture={props.onGot}
            onLostPointerCapture={props.onLost}
            onDoubleClickCapture={props.onDblCapture}
          >
            <button onClick={props.onChildBubble}>Tap</button>
          </div>
        );
      }
    `;
    const compiled = compileSolidModule(src, { filename: "Capture.jsx", generate: "dom" });
    expect(compiled.code).toContain('.addEventListener("click",');
    expect(compiled.code).toContain(", true)");
    expect(compiled.code).not.toContain('"clickcapture"');
    expect(compiled.code).toContain('.addEventListener("dblclick",');
    expect(compiled.code).toContain('.addEventListener("gotpointercapture",');
    expect(compiled.code).toContain('.addEventListener("lostpointercapture",');
    expect(compiled.code).not.toContain('"gotpointer"');

    const { CaptureDemo } = evalCompiledModule<{ CaptureDemo: (p: any) => HTMLElement }>(
      compiled.code,
    );
    const order: string[] = [];
    const gotSpy = vi.fn();
    const lostSpy = vi.fn();

    let div!: HTMLElement;
    const dispose = solidJs.createRoot((d) => {
      div = CaptureDemo({
        onParentCapture: () => order.push("capture"),
        onChildBubble: () => order.push("bubble"),
        onGot: gotSpy,
        onLost: lostSpy,
        onDblCapture: () => order.push("dbl-capture"),
      });
      document.body.appendChild(div);
      return d;
    });

    const btn = div.querySelector("button")!;
    btn.dispatchEvent(new Event("click", { bubbles: true }));
    expect(order).toEqual(["capture", "bubble"]);

    div.dispatchEvent(new Event("gotpointercapture"));
    div.dispatchEvent(new Event("lostpointercapture"));
    expect(gotSpy).toHaveBeenCalledTimes(1);
    expect(lostSpy).toHaveBeenCalledTimes(1);

    // Cleanup removes capture listener properly
    dispose();
    order.length = 0;
    btn.dispatchEvent(new Event("click", { bubbles: true }));
    expect(order).toEqual([]);
    div.remove();
  });

  // --------------------------------------------------------------------------
  // P1-27: Keyed <For> lowering bails out on eager locals, control flow, mutations
  // --------------------------------------------------------------------------
  it("P1-27: bails out of keyed <For> lowering on eager locals, control flow, and mutations; lowers proven reactive reads", () => {
    const eagerLocalSrc = `
      import { For } from "solid-js";
      export function EagerLocal() {
        const list = useView("issues");
        return (
          <ul>
            <For each={list.rows()}>
              {(item) => {
                const name = item.title;
                return <li>{name}</li>;
              }}
            </For>
          </ul>
        );
      }
    `;
    const eagerRes = compileSolidModule(eagerLocalSrc, { filename: "EagerLocal.tsx" });
    expect(eagerRes.metadata.listsLowered).toBe(0);
    expect(eagerRes.metadata.listsSkipped.length).toBe(1);
    expect(eagerRes.code).toContain("list.rows()");
    expect(eagerRes.code).not.toContain("list.successKeys()");

    const eagerBranchSrc = `
      import { For } from "solid-js";
      export function EagerBranch() {
        const list = useView("issues");
        return (
          <ul>
            <For each={list.rows()}>
              {(item) => {
                if (item.archived) return null;
                return <li>{item.title}</li>;
              }}
            </For>
          </ul>
        );
      }
    `;
    const branchRes = compileSolidModule(eagerBranchSrc, { filename: "EagerBranch.tsx" });
    expect(branchRes.metadata.listsLowered).toBe(0);
    expect(branchRes.code).not.toContain("list.successKeys()");

    const eagerTernarySrc = `
      import { For } from "solid-js";
      export function EagerTernary() {
        const list = useView("issues");
        return (
          <ul>
            <For each={list.rows()}>
              {(item) => item.archived ? <li>A</li> : <li>{item.title}</li>}
            </For>
          </ul>
        );
      }
    `;
    expect(compileSolidModule(eagerTernarySrc, { filename: "EagerTernary.tsx" }).metadata.listsLowered).toBe(0);

    const mutateSrc = `
      import { For } from "solid-js";
      export function MutateItem() {
        const list = useView("issues");
        return (
          <ul>
            <For each={list.rows()}>
              {(item) => {
                const bump = () => { item.count++; };
                return <li onClick={bump}>{item.title}</li>;
              }}
            </For>
          </ul>
        );
      }
    `;
    expect(compileSolidModule(mutateSrc, { filename: "MutateItem.tsx" }).metadata.listsLowered).toBe(0);

    const reactiveMemoSrc = `
      import { For, createMemo } from "solid-js";
      export function ReactiveMemo() {
        const list = useView("issues");
        return (
          <ul>
            <For each={list.rows()}>
              {(item) => {
                const upper = createMemo(() => item.title.toUpperCase());
                return <li>{upper()}</li>;
              }}
            </For>
          </ul>
        );
      }
    `;
    const reactiveRes = compileSolidModule(reactiveMemoSrc, { filename: "ReactiveMemo.tsx" });
    expect(reactiveRes.metadata.listsLowered).toBe(1);
    expect(reactiveRes.code).toContain("list.successKeys()");
  });

  // --------------------------------------------------------------------------
  // P1-28: Scalar `.length` never pruned; literal element access & widening
  // --------------------------------------------------------------------------
  it("P1-28: retains scalar columns read via .length, tracks props['issue'].body, and widens conservatively", () => {
    const files: Record<string, string> = {
      "/app/src/uivm.app.ts": `
        import { defineDb, table, fragment, includeFragment, view, eq } from "@doeixd/uivm";
        export const issues = table("issues", {
          key: "id",
          fields: {
            id: { type: "string", primaryKey: true },
            title: { type: "string" },
            body: { type: "string" },
            unusedNotes: { type: "string" },
          },
        });
        export const comments = table("comments", {
          key: "id",
          fields: {
            id: { type: "string", primaryKey: true },
            issueId: { type: "string" },
            text: { type: "string" },
          },
        });
        export const db = defineDb({ issues, comments });
        export const CommentFrag = fragment(comments, { id: true, issueId: true, text: true });
        export const IssueFrag = fragment(issues, {
          id: true,
          title: true,
          body: true,
          unusedNotes: true,
          comments: includeFragment(CommentFrag, { on: (i, c) => eq(c.issueId, i.id) }),
        });
        export const IssuesView = view("issues", {
          from: { issues, comments },
          query: (q, t) => q.from({ issues: t.issues }).select(({ issues: i }) => IssueFrag.select(q, i, t)),
        });
      `,
      "/app/src/IssuesPage.tsx": `
        import { For, Show } from "solid-js";
        import { useView } from "@doeixd/uivm/solid";
        import { IssuesView } from "./uivm.app";

        function BodyPreview(props) {
          return <p>{props["issue"].body}</p>;
        }

        export function IssuesPage() {
          const list = useView(IssuesView);
          return (
            <Show when={!list.error()} fallback={<p>Err</p>}>
              <ul>
                <For each={list.rows()}>
                  {(issue) => (
                    <li>
                      <span>{issue.title.length}</span>
                      <span>{issue.comments.length}</span>
                      <BodyPreview issue={issue} />
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          );
        }
      `,
    };

    const result = compileSolidApp({
      entry: "/app/src/uivm.app.ts",
      rootDir: "/app",
      files,
    });

    const demand = result.fieldDemands.find((d) => d.viewName === "issues")!;
    expect(demand).toBeDefined();
    expect(demand.columns).toEqual(["body", "title"]);
    expect(demand.includeFields).toEqual([{ field: "comments", columns: "count-only" }]);

    const projected = result.optimization.bundle.views["issues"]?.projectedColumns?.["issues"] ?? [];
    expect(projected).toContain("id");
    expect(projected).toContain("title");
    expect(projected).toContain("body");
    expect(projected).not.toContain("unusedNotes");
    expect(result.optimization.bundle.relCountRewrites.some((r) => r.includeField === "comments")).toBe(true);

    // Conservative widening when child component spreads `props`
    const spreadPropsSrc = `
      function Leaky(props) {
        return <Other {...props} />;
      }
      export function Page() {
        const list = useView("issues");
        return <For each={list.rows()}>{(issue) => <Leaky issue={issue} />}</For>;
      }
    `;
    const widened = extractFieldDemands(spreadPropsSrc, "Leaky.tsx", {
      knownRelations: { issues: [] },
    });
    expect(widened[0]!.columns).toBe("*");
  });

  // --------------------------------------------------------------------------
  // P1-29: Module-qualified cross-file symbol resolution (no global last-wins)
  // --------------------------------------------------------------------------
  it("P1-29: resolves cross-file views via module-qualified imports and treats ambiguous bindings as unknown", () => {
    const files: Record<string, string> = {
      "/app/src/a.ts": `
        import { view } from "@doeixd/uivm";
        export const ItemsView = view("a_items", {});
      `,
      "/app/src/b.ts": `
        import { view } from "@doeixd/uivm";
        export const ItemsView = view("b_items", {});
      `,
      "/app/src/barrel.ts": `
        export * from "./a";
        export * from "./b";
      `,
      "/app/src/PageA.tsx": `
        import { ItemsView } from "./a";
        export function PageA() {
          const list = useView(ItemsView);
          return <For each={list.rows()}>{(r) => <li>{r.alpha}</li>}</For>;
        }
      `,
      "/app/src/PageB.tsx": `
        import { ItemsView } from "./b";
        export function PageB() {
          const list = useView(ItemsView);
          return <For each={list.rows()}>{(r) => <li>{r.beta}</li>}</For>;
        }
      `,
      "/app/src/PageAlias.tsx": `
        import { ItemsView as ViewFromA } from "./a";
        import * as ModB from "./b";
        export function PageAlias() {
          const a = useView(ViewFromA);
          const b = useView(ModB.ItemsView);
          return <div>{a.value()?.gamma}{b.value()?.delta}</div>;
        }
      `,
      "/app/src/PageAmbig.tsx": `
        import { ItemsView } from "./barrel";
        export function PageAmbig() {
          const list = useView(ItemsView);
          return <For each={list.rows()}>{(r) => <li>{r.shouldNotGuess}</li>}</For>;
        }
      `,
    };

    const demands = extractProjectFieldDemands(files);
    const pageA = demands.find((d) => d.consumerId.includes("PageA"));
    const pageB = demands.find((d) => d.consumerId.includes("PageB"));
    const pageAliasA = demands.find((d) => d.consumerId.includes("PageAlias") && d.viewName === "a_items");
    const pageAliasB = demands.find((d) => d.consumerId.includes("PageAlias") && d.viewName === "b_items");
    const pageAmbig = demands.find((d) => d.consumerId.includes("PageAmbig"));

    expect(pageA?.viewName).toBe("a_items");
    expect(pageA?.columns).toEqual(["alpha"]);
    expect(pageB?.viewName).toBe("b_items");
    expect(pageB?.columns).toEqual(["beta"]);
    expect(pageAliasA?.columns).toEqual(["gamma"]);
    expect(pageAliasB?.columns).toEqual(["delta"]);
    expect(pageAmbig).toBeUndefined();
  });

  // --------------------------------------------------------------------------
  // P1-30, P1-31, P1-32: Overlapping h.*/JSX, fake h, lexically scoped useView
  // --------------------------------------------------------------------------
  it("P1-30/31/32: handles overlapping h.*/JSX in both directions, rejects fake h & non-tags, and scopes useView lexically", () => {
    // P1-30: h.div wrapping JSX AND JSX wrapping h.span
    const overlap1 = `
      import { h } from "@doeixd/uivm/dom";
      export function Child() { return <span>Hi</span>; }
      export function Mixed1() { return h.div({ class: "wrap" }, () => <Child />); }
      export function Mixed2() { return <div class="wrap">{h.span("hi")}</div>; }
    `;
    const res1 = compileSolidModule(overlap1, { filename: "Mixed.tsx", generate: "dom" });
    expect(res1.code).not.toContain("<Child");
    expect(res1.code).toContain("createComponent(Child, {})");
    expect(res1.code).toContain("h.div(");
    const modMixed = evalCompiledModule<{ Mixed1: () => HTMLElement; Mixed2: () => HTMLElement }>(
      res1.code,
    );
    let m1!: HTMLElement;
    let m2!: HTMLElement;
    const disposeMixed = solidJs.createRoot((d) => {
      m1 = modMixed.Mixed1();
      m2 = modMixed.Mixed2();
      return d;
    });
    solidJs.flush();
    expect(m1.textContent).toBe("Hi");
    expect(m2.textContent).toBe("hi");
    disposeMixed();

    // P1-31: fake local `h`, parameter `h`, non-UIVM imported `h`, non-HTML tag
    const fakeLocalH = `const h = { div: (x) => x }; export const r = h.div("hi");`;
    expect(compileSolidModule(fakeLocalH, { filename: "Fake1.ts" }).metadata.hSubtreesHoisted).toBe(0);

    const paramH = `export function f(h) { return h.div("hi"); }`;
    expect(compileSolidModule(paramH, { filename: "Fake2.ts" }).metadata.hSubtreesHoisted).toBe(0);

    const preactH = `import { h } from "preact"; export const r = h.div("hi");`;
    expect(compileSolidModule(preactH, { filename: "Fake3.ts" }).metadata.hSubtreesHoisted).toBe(0);

    const nonTagH = `import { h } from "@doeixd/uivm/dom"; export const r = h.notARealTag("hi");`;
    expect(compileSolidModule(nonTagH, { filename: "Fake4.ts" }).metadata.hSubtreesHoisted).toBe(0);

    const realAliasedH = `import { h as domH } from "@doeixd/uivm/dom"; export const r = domH.section({ class: "ok" }, "Hi");`;
    expect(compileSolidModule(realAliasedH, { filename: "RealH.ts" }).metadata.hSubtreesHoisted).toBe(1);

    // P1-32: lexically scoped `useView`
    const scopedSrc = `
      import { For } from "solid-js";
      export function RealView() {
        const list = useView("issues");
        return <ul><For each={list.rows()}>{(r) => <li>{r.title}</li>}</For></ul>;
      }
      export function PlainList() {
        const list = { rows: () => [{ title: "Local" }] };
        return <ul><For each={list.rows()}>{(r) => <li>{r.title}</li>}</For></ul>;
      }
    `;
    const scopedCompiled = compileSolidModule(scopedSrc, { filename: "Scoped.jsx" });
    expect(scopedCompiled.metadata.listsLowered).toBe(1);
    const plainFnIdx = scopedCompiled.code.indexOf("function PlainList");
    const plainSlice = scopedCompiled.code.slice(plainFnIdx);
    expect(plainSlice).toContain("list.rows()");
    expect(plainSlice).not.toContain("list.successKeys()");
  });

  // --------------------------------------------------------------------------
  // P1-33..P1-39 & P2-40: spreads, fragments, classList, hydration, tables, control flow, entities, CRLF, collisions
  // --------------------------------------------------------------------------
  it("P1-33: preserves reactive spread sources on components and control flow", () => {
    const src = `
      import { Show } from "solid-js";
      export function Label(props) {
        return <span class="lbl">{props.text}</span>;
      }
      export function App(props) {
        return (
          <div>
            <Label {...props.labelProps()} />
            <Show {...{ when: props.ok() }} fallback={<em>No</em>}>
              <strong>Yes</strong>
            </Show>
          </div>
        );
      }
    `;
    const compiled = compileSolidModule(src, { filename: "SpreadReactive.jsx", generate: "dom" });
    expect(compiled.code).toContain("merge(");

    const { App } = evalCompiledModule<{ App: (p: any) => HTMLElement }>(compiled.code);
    const [lp, setLp] = solidJs.createSignal({ text: "One" });
    const [ok, setOk] = solidJs.createSignal(false);

    let div!: HTMLElement;
    const dispose = solidJs.createRoot((d) => {
      div = App({ labelProps: lp, ok });
      return d;
    });
    solidJs.flush();
    expect(div.querySelector(".lbl")!.textContent).toBe("One");
    expect(div.querySelector("em")!.textContent).toBe("No");

    setLp({ text: "Two" });
    setOk(true);
    solidJs.flush();
    expect(div.querySelector(".lbl")!.textContent).toBe("Two");
    expect(div.querySelector("strong")!.textContent).toBe("Yes");
    dispose();
  });

  it("preserves input identity in reactive fragments", () => {
    const src = "export function Form(p) { return <><input />{p.y()}</>; }";
    const { Form } = evalCompiledModule(compileSolidModule(src, { filename: "Form.jsx", generate: "dom" }).code);
    const [y, setY] = solidJs.createSignal("first");
    const read = Form({ y });
    const input = read()[0];
    setY("next");
    solidJs.flush();
    expect(read()[0]).toBe(input);
    expect(read()[1]).toBe("next");
  });

  it("adopts nested component nodes and emits textarea content without markers", () => {
    const src = `
      function Inner() { return <input />; }
      export function App(p) { return <div><Inner /><textarea>Hi {p.name()}</textarea></div>; }
    `;
    const compile = (generate: "ssr" | "hydrate") =>
      evalCompiledModule(compileSolidModule(src, { filename: "Form.jsx", generate }).code).App;
    const container = document.createElement("div");
    const [name, setName] = solidJs.createSignal("A");
    container.innerHTML = compile("ssr")({ name }).html;
    expect(container.querySelector("textarea")!.textContent).toBe("Hi A");
    const input = container.querySelector("input");
    expect(input).toBeTruthy();
    const dispose = solidJs.createRoot(d => {
      uivmDom.withHydrationCursor(container, () => compile("hydrate")({ name }));
      return d;
    });
    solidJs.flush();
    expect(container.querySelector("input")).toBe(input);
    setName("B");
    solidJs.flush();
    expect(container.querySelector("textarea")!.textContent).toBe("Hi B");
    dispose();
  });

  it("P1-34: keeps nested reactive fragments and returned reactive fragments live", () => {
    const src = `
      export function FragChild(props) {
        return <>{props.v().title}!</>;
      }
      export function App(props) {
        return (
          <div>
            <p><>{props.v().title}!</></p>
            <section><FragChild v={props.v} /></section>
          </div>
        );
      }
    `;
    const compiled = compileSolidModule(src, { filename: "NestedFrag.jsx", generate: "dom" });
    const { App } = evalCompiledModule<{ App: (p: any) => HTMLElement }>(compiled.code);
    const [v, setV] = solidJs.createSignal({ title: "First" });

    let div!: HTMLElement;
    const dispose = solidJs.createRoot((d) => {
      div = App({ v });
      return d;
    });
    solidJs.flush();
    expect(div.querySelector("p")!.textContent).toBe("First!");
    expect(div.querySelector("section")!.textContent).toBe("First!");

    setV({ title: "Second" });
    solidJs.flush();
    expect(div.querySelector("p")!.textContent).toBe("Second!");
    expect(div.querySelector("section")!.textContent).toBe("Second!");
    dispose();
  });

  it("P1-35: merges class + classList without clobbering/duplicating (DOM + SSR) and tracks computed classList keys", () => {
    const src = `
      export function Box(props) {
        return (
          <div
            class="base"
            className={props.extra()}
            classList={{ active: props.on(), [props.dynKey()]: true }}
          />
        );
      }
    `;
    const domCompiled = compileSolidModule(src, { filename: "Box.jsx", generate: "dom" });
    const { Box } = evalCompiledModule<{ Box: (p: any) => HTMLElement }>(domCompiled.code);

    const [extra, setExtra] = solidJs.createSignal("wide");
    const [on, setOn] = solidJs.createSignal(true);
    const [dynKey, setDynKey] = solidJs.createSignal("theme-a");

    let el!: HTMLElement;
    const dispose = solidJs.createRoot((d) => {
      el = Box({ extra, on, dynKey });
      return d;
    });
    solidJs.flush();
    expect(el.getAttribute("class")).toBe("base wide active theme-a");

    setExtra("narrow");
    setOn(false);
    setDynKey("theme-b");
    solidJs.flush();
    expect(el.getAttribute("class")).toBe("base narrow theme-b");
    dispose();

    // SSR emits a SINGLE merged class attribute (never two class="..." attributes)
    const ssrCompiled = compileSolidModule(src, { filename: "Box.jsx", generate: "ssr" });
    const { Box: SsrBox } = evalCompiledModule<{ Box: (p: any) => uivmDom.SsrHtmlNode }>(
      ssrCompiled.code,
    );
    const html = SsrBox({ extra: () => "wide", on: () => true, dynKey: () => "theme-a" }).html;
    expect(html.match(/\bclass="/g)?.length).toBe(1);
    expect(html).toContain('class="base wide active theme-a"');
  });

  it("P1-36: hydrates empty reactive text expressions from SSR without Template walker mismatch", () => {
    const src = `
      export function EmptyText(props) {
        return <span class="lbl">{\`\${props.text()}\`}</span>;
      }
    `;
    const ssrCompiled = compileSolidModule(src, { filename: "EmptyText.jsx", generate: "ssr" });
    const hydCompiled = compileSolidModule(src, { filename: "EmptyText.jsx", generate: "hydrate" });

    const { EmptyText: SsrEmpty } = evalCompiledModule<{
      EmptyText: (p: any) => uivmDom.SsrHtmlNode;
    }>(ssrCompiled.code);
    const { EmptyText: HydEmpty } = evalCompiledModule<{
      EmptyText: (p: any) => HTMLElement;
    }>(hydCompiled.code);

    const container = document.createElement("div");
    container.innerHTML = SsrEmpty({ text: () => "" }).html;
    const ssrSpan = container.firstElementChild!;

    const [text, setText] = solidJs.createSignal("");
    let adopted!: HTMLElement;
    const dispose = solidJs.createRoot((d) => {
      uivmDom.withHydrationCursor(container, () => {
        adopted = HydEmpty({ text });
      });
      return d;
    });
    solidJs.flush();

    expect(adopted).toBe(ssrSpan);
    expect(adopted.textContent).toBe("");

    setText("Loaded!");
    solidJs.flush();
    expect(adopted.textContent).toBe("Loaded!");
    dispose();
  });

  it("P1-37: normalizes implicit <tbody> inside <table><tr><td>{x()}</td></tr></table> for DOM, SSR, and hydrate", () => {
    const src = `
      export function MiniTable(props) {
        return <table><tr><td>{props.val()}</td></tr></table>;
      }
    `;
    const domCompiled = compileSolidModule(src, { filename: "Table.jsx", generate: "dom" });
    expect(domCompiled.code).toContain("<tbody>");

    const { MiniTable } = evalCompiledModule<{ MiniTable: (p: any) => HTMLElement }>(
      domCompiled.code,
    );
    const [val, setVal] = solidJs.createSignal("Cell-A");
    let tbl!: HTMLElement;
    const dispose = solidJs.createRoot((d) => {
      tbl = MiniTable({ val });
      return d;
    });
    solidJs.flush();
    expect(tbl.querySelector("tbody > tr > td")!.textContent).toBe("Cell-A");

    setVal("Cell-B");
    solidJs.flush();
    expect(tbl.querySelector("tbody > tr > td")!.textContent).toBe("Cell-B");
    dispose();

    // Verify SSR + Hydrate parity
    const ssrCompiled = compileSolidModule(src, { filename: "Table.jsx", generate: "ssr" });
    const hydCompiled = compileSolidModule(src, { filename: "Table.jsx", generate: "hydrate" });
    const { MiniTable: SsrTable } = evalCompiledModule<{ MiniTable: (p: any) => uivmDom.SsrHtmlNode }>(
      ssrCompiled.code,
    );
    const { MiniTable: HydTable } = evalCompiledModule<{ MiniTable: (p: any) => HTMLElement }>(
      hydCompiled.code,
    );
    const host = document.createElement("div");
    host.innerHTML = SsrTable({ val: () => "SSR-Val" }).html;
    const ssrTd = host.querySelector("td")!;
    const [hVal, setHVal] = solidJs.createSignal("SSR-Val");
    let hydTbl!: HTMLElement;
    const disposeHyd = solidJs.createRoot((d) => {
      uivmDom.withHydrationCursor(host, () => {
        hydTbl = HydTable({ val: hVal });
      });
      return d;
    });
    solidJs.flush();
    expect(hydTbl.querySelector("td")).toBe(ssrTd);
    setHVal("Hyd-Val");
    solidJs.flush();
    expect(ssrTd.textContent).toBe("Hyd-Val");
    disposeHyd();
  });

  it("P1-38: recognizes control flow only from Solid/UIVM bindings, not local components named Portal", () => {
    const localPortalSrc = `
      function Portal(props) {
        return <div class="local-portal">{props.children}</div>;
      }
      export function App() {
        return <section><Portal><span>KeptInSsr</span></Portal></section>;
      }
    `;
    const localSsr = compileSolidModule(localPortalSrc, { filename: "LocalPortal.jsx", generate: "ssr" });
    const { App: LocalApp } = evalCompiledModule<{ App: () => uivmDom.SsrHtmlNode }>(localSsr.code);
    const localHtml = LocalApp().html;
    expect(localHtml).toContain("local-portal");
    expect(localHtml).toContain("KeptInSsr");

    const solidPortalSrc = `
      import { Portal as SolidPortal } from "solid-js/web";
      export function App() {
        return <section><SolidPortal><span>ClientOnly</span></SolidPortal></section>;
      }
    `;
    const solidSsr = compileSolidModule(solidPortalSrc, { filename: "SolidPortal.jsx", generate: "ssr" });
    const { App: SolidApp } = evalCompiledModule<{ App: () => uivmDom.SsrHtmlNode }>(solidSsr.code);
    expect(SolidApp().html).not.toContain("ClientOnly");
  });

  it("P1-39: decodes JSX HTML entities without double-escaping and preserves significant whitespace", () => {
    const src = `
      export function Copy(props) {
        return (
          <div title="A &amp; B">
            A &amp; B &lt;3&gt; &nbsp; &#x2603;
            <span>{props.a}</span>\x20
            <span>{props.b}</span>
          </div>
        );
      }
    `;
    const domCompiled = compileSolidModule(src, { filename: "Entities.jsx", generate: "dom" });
    const { Copy } = evalCompiledModule<{ Copy: (p: any) => HTMLElement }>(domCompiled.code);
    let el!: HTMLElement;
    const dispose = solidJs.createRoot((d) => {
      el = Copy({ a: "One", b: "Two" });
      return d;
    });
    solidJs.flush();
    expect(el.getAttribute("title")).toBe("A & B");
    expect(el.textContent).toContain("A & B <3>");
    expect(el.textContent).toContain("\u00A0");
    expect(el.textContent).toContain("\u2603");
    expect(el.textContent).toContain("One Two");
    dispose();

    const ssrCompiled = compileSolidModule(src, { filename: "Entities.jsx", generate: "ssr" });
    const { Copy: SsrCopy } = evalCompiledModule<{ Copy: (p: any) => uivmDom.SsrHtmlNode }>(
      ssrCompiled.code,
    );
    const html = SsrCopy({ a: "One", b: "Two" }).html;
    expect(html).toContain('title="A &amp; B"');
    expect(html).not.toContain("&amp;amp;");
    expect(html).toContain("A &amp; B &lt;3&gt;");
  });

  it("P2-40: handles CRLF line endings in source maps and avoids helper identifier collisions", () => {
    const crlfSrc = [
      "export function CrlfComp(props) {",
      "  const x = 1;",
      "  return <div>{props.name}</div>;",
      "}",
    ].join("\r\n");
    const crlfCompiled = compileSolidModule(crlfSrc, {
      filename: "Crlf.jsx",
      sourceMap: true,
    });
    expect(crlfCompiled.map).not.toBeNull();
    const decoded = decodeSourceMapV3(crlfCompiled.map!);
    const genLines = crlfCompiled.code.split(/\r\n|\n|\r/);
    for (const pt of decoded) {
      expect(pt.genLine).toBeLessThan(genLines.length);
      expect(pt.origLine).toBeGreaterThanOrEqual(0);
      expect(pt.origLine).toBeLessThan(4);
    }
    expect(decoded.some((pt) => pt.origLine === 2)).toBe(true);

    // Helper identifier collision avoidance: local `createEffect`, `merge`, `_tmpl$1`, `_el$`
    const collisionSrc = `
      function createEffect() { return "user-effect"; }
      const merge = () => "user-merge";
      const _tmpl$1 = "user-tpl";
      export function Collide(props) {
        const _el$ = createEffect() + ":" + merge() + ":" + _tmpl$1;
        return <div title={props.t()}>{_el$}</div>;
      }
    `;
    const colCompiled = compileSolidModule(collisionSrc, { filename: "Collide.jsx", generate: "dom" });
    expect(colCompiled.code).toContain("createEffect as ");
    const { Collide } = evalCompiledModule<{ Collide: (p: any) => HTMLElement }>(colCompiled.code);
    const [t, setT] = solidJs.createSignal("hello");
    let el!: HTMLElement;
    const dispose = solidJs.createRoot((d) => {
      el = Collide({ t });
      return d;
    });
    solidJs.flush();
    expect(el.getAttribute("title")).toBe("hello");
    expect(el.textContent).toBe("user-effect:user-merge:user-tpl");
    setT("world");
    solidJs.flush();
    expect(el.getAttribute("title")).toBe("world");
    dispose();
  });
});
