// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AsyncResult,
  clock,
  type Delta,
  type Entry,
  type LiveStream,
} from "@doeixd/uivm-core";
import { createSignal, type Accessor } from "solid-js";
import {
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
  activeKeyedListCount,
  createDevtoolsRecorder,
  createHtmlTemplate,
  createTemplate,
  defineComponent,
  flush,
  getDirectNodeAttribution,
  getNodeAttribution,
  h,
  hydrate,
  invalidateTemplateCache,
  mount,
  onCleanup,
  SSR_TEMPLATE_BRAND,
  useHead,
  WALK_CAPTURE,
  WALK_FIRST,
  WALK_NEXT,
  WALK_PARENT,
  walkTemplateNodes,
  withDevtools,
} from "../src/index.js";
import {
  renderToHtml,
  renderToHtmlStream,
  renderToHtmlWithHead,
} from "../src/ssr.js";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

interface TestStream<A> extends LiveStream<A, unknown> {
  emit(deltas: readonly Delta<A, unknown>[]): void;
  setOrder(keys: readonly string[]): void;
  readonly listenerCount: number;
  dispose(): void;
}

function makeStream<A>(initial: Record<string, Entry<A, unknown>> = {}): TestStream<A> {
  const entries = new Map<string, Entry<A, unknown>>(Object.entries(initial));
  let order = [...entries.keys()];
  const listeners = new Set<(deltas: readonly Delta<A, unknown>[]) => void>();
  let orderVer = 0;

  return {
    keys: () => [...order],
    get: (key) => entries.get(key),
    entries: () => entries,
    orderVersion: () => orderVer,
    get listenerCount() {
      return listeners.size;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(deltas) {
      for (const d of deltas) {
        const key = String(d.path[d.path.length - 1]);
        if (d.weight === 1) {
          if (!entries.has(key)) {
            order.push(key);
            orderVer++;
          }
          entries.set(key, d.value as Entry<A, unknown>);
        } else {
          entries.delete(key);
          const idx = order.indexOf(key);
          if (idx >= 0) {
            order.splice(idx, 1);
            orderVer++;
          }
        }
      }
      for (const l of [...listeners]) l(deltas);
    },
    setOrder(nextKeys) {
      order = [...nextKeys];
      orderVer++;
      for (const l of [...listeners]) l([]);
    },
    dispose() {
      entries.clear();
      order = [];
    },
  } as TestStream<A>;
}

const succ = <A>(value: A, waiting = false): Entry<A, unknown> =>
  AsyncResult.success(value, { waiting }) as Entry<A, unknown>;

const delta = <A>(
  key: string,
  value: Entry<A, unknown>,
  weight: 1 | -1,
): Delta<A, unknown> => ({
  path: [key],
  value,
  weight,
  clock: clock(1n, 0),
});

async function readStreamToString(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let out = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
  }
  out += decoder.decode();
  return out;
}

let root: HTMLDivElement;

beforeEach(() => {
  document.body.innerHTML = "";
  root = document.createElement("div");
  document.body.appendChild(root);
});

afterEach(() => {
  document.body.innerHTML = "";
  expect(activeKeyedListCount()).toBe(0);
});

// ---------------------------------------------------------------------------
// 1. HTML <template> hoisting (HTML, SVG, Table rows, adjacent text anchors)
// ---------------------------------------------------------------------------

describe("Template Engine v2 — HTML <template> hoisting & linear walker", () => {
  it("hoists HTML, SVG (<svg><path>), table rows (<tr><td>), and adjacent dynamic text anchors safely", () => {
    // 1. SVG root template
    const Icon = createTemplate<{ readonly d: Accessor<string>; readonly fill: Accessor<string> }>(
      "Icon",
      (t, slot) =>
        t.svg(
          { viewBox: "0 0 24 24", width: "24", height: "24" },
          t.path([slot.attr("d", (p) => p.d()), slot.attr("fill", (p) => p.fill())]),
        ),
    );
    expect(Icon.html).toContain("<svg");
    expect(Icon.html).toContain("<path></path>");
    expect(Icon.walkOps.length).toBeGreaterThan(0);
    expect(Icon.hasStructuralSlots).toBe(false);

    const [d, setD] = createSignal("M0 0L10 10");
    const [fill, setFill] = createSignal("red");
    const svgHandle = mount(root, () => Icon({ d, fill }));
    const svgEl = root.querySelector("svg")!;
    const pathEl = svgEl.querySelector("path")!;
    expect(svgEl.namespaceURI).toBe("http://www.w3.org/2000/svg");
    expect(pathEl.namespaceURI).toBe("http://www.w3.org/2000/svg");
    expect(pathEl.getAttribute("d")).toBe("M0 0L10 10");
    expect(pathEl.getAttribute("fill")).toBe("red");

    setD("M1 1L20 20");
    setFill("blue");
    flush();
    expect(pathEl.getAttribute("d")).toBe("M1 1L20 20");
    expect(pathEl.getAttribute("fill")).toBe("blue");
    svgHandle.unmount();

    // Inner SVG fragment factory with { svg: true }
    const gFactory = createHtmlTemplate('<g class="layer"><circle cx="5" cy="5" r="4"></circle></g>', {
      svg: true,
    });
    const gNode = gFactory() as SVGElement;
    expect(gNode.tagName.toLowerCase()).toBe("g");
    expect(gNode.namespaceURI).toBe("http://www.w3.org/2000/svg");
    expect((gNode.firstChild as Element).namespaceURI).toBe("http://www.w3.org/2000/svg");

    // 2. Table row & table cell templates (HTML5 parser must NOT strip <tr>/<td>!)
    const TableRow = createTemplate<{ readonly name: Accessor<string>; readonly count: Accessor<number> }>(
      "TableRow",
      (t, slot) =>
        t.tr({ class: "data-row" }, [
          t.td(slot.text((p) => p.name())),
          t.td(slot.text((p) => p.count())),
        ]),
    );
    expect(TableRow.html).toBe('<tr class="data-row"><td><!----></td><td><!----></td></tr>');

    const tableEl = document.createElement("table");
    const tbodyEl = document.createElement("tbody");
    tableEl.appendChild(tbodyEl);
    root.appendChild(tableEl);

    const [name, setName] = createSignal("Alpha");
    const [count, setCount] = createSignal(7);
    const trHandle = mount(tbodyEl, () => TableRow({ name, count }));
    const tr = tbodyEl.querySelector("tr")!;
    expect(tr).toBeTruthy();
    expect(tr.querySelectorAll("td").length).toBe(2);
    expect(tr.querySelectorAll("td")[0]!.textContent).toBe("Alpha");
    expect(tr.querySelectorAll("td")[1]!.textContent).toBe("7");

    setName("Beta");
    setCount(99);
    flush();
    expect(tr.querySelectorAll("td")[0]!.textContent).toBe("Beta");
    expect(tr.querySelectorAll("td")[1]!.textContent).toBe("99");
    trHandle.unmount();

    // Standalone <td> and <tbody> factory wrappers
    const tdFactory = createHtmlTemplate('<td class="cell">ok</td>');
    expect((tdFactory() as HTMLElement).tagName.toLowerCase()).toBe("td");
    const tbodyFactory = createHtmlTemplate("<tbody><tr><td>x</td></tr></tbody>");
    expect((tbodyFactory() as HTMLElement).tagName.toLowerCase()).toBe("tbody");

    // 3. Adjacent dynamic text nodes preserved via comment anchors in HTML template
    const Adjacent = createTemplate<{ readonly a: Accessor<string>; readonly b: Accessor<string> }>(
      (t, slot) => t.p(["(", slot.text((p) => p.a()), slot.text((p) => p.b()), ")"]),
    );
    expect(Adjacent.html).toBe("<p>(<!----><!---->)</p>");

    const [a, setA] = createSignal("foo");
    const [b, setB] = createSignal("bar");
    const adjHandle = mount(root, () => Adjacent({ a, b }));
    const p = root.querySelector("p")!;
    expect(p.textContent).toBe("(foobar)");
    setA("baz-");
    flush();
    expect(p.textContent).toBe("(baz-bar)");
    setB("qux");
    flush();
    expect(p.textContent).toBe("(baz-qux)");
    adjHandle.unmount();

    // Generation invalidation rebuilds skeletons cleanly
    invalidateTemplateCache();
    const td2 = tdFactory() as HTMLElement;
    expect(td2.textContent).toBe("ok");
  });

  it("supports single-pass walkTemplateNodes and Phase 3 compiler runtime helpers (_$*)", () => {
    const factory = _$template('<div class="box"><span class="a"> </span><input type="text"></div>');
    const clone = factory() as HTMLElement;
    const ops = [
      WALK_CAPTURE, 0, // div
      WALK_FIRST,      // span
      WALK_FIRST,      // text inside span
      WALK_CAPTURE, 1,
      WALK_PARENT,     // span
      WALK_NEXT,       // input
      WALK_CAPTURE, 2,
    ];
    const [divEl, textNode, inputEl] = _$walk(clone, ops, 3) as [
      HTMLDivElement,
      Text,
      HTMLInputElement,
    ];

    expect(divEl).toBe(clone);
    expect(textNode.nodeType).toBe(3);
    expect(inputEl.tagName.toLowerCase()).toBe("input");

    _$setText(textNode, "Hello");
    _$setAttr(divEl, "data-state", "open");
    _$setClass(divEl, ["box", { active: true }]);
    const prevStyle = _$setStyle(divEl, { color: "red", "--gap": "4px" });
    _$setProp(inputEl, "value", "abc");

    expect(textNode.data).toBe("Hello");
    expect(divEl.getAttribute("data-state")).toBe("open");
    expect(divEl.getAttribute("class")).toBe("box active");
    expect(divEl.style.color).toBe("red");
    expect(divEl.style.getPropertyValue("--gap")).toBe("4px");
    expect(inputEl.value).toBe("abc");

    _$setStyle(divEl, { color: "green" }, prevStyle);
    expect(divEl.style.color).toBe("green");
    expect(divEl.style.getPropertyValue("--gap")).toBe("");

    // _$ssr, _$escape, _$escapeAttr
    const ssrChunk = _$ssr(
      ['<div title="', '">', "</div>"],
      _$escapeAttr('a "b"'),
      _$escape("<script>"),
    );
    expect(ssrChunk[SSR_TEMPLATE_BRAND]).toBe(true);
    expect(ssrChunk.toHtml()).toBe('<div title="a &quot;b&quot;">&lt;script&gt;</div>');

    // _$insert & _$spread reactive behavior
    const [msg, setMsg] = createSignal("initial");
    const [disabled, setDisabled] = createSignal(false);
    let clicks = 0;

    const handle = mount(root, () => {
      const host = document.createElement("div");
      const btn = document.createElement("button");
      _$spread(btn, () => ({
        class: disabled() ? "off" : "on",
        disabled: disabled(),
        onClick: () => clicks++,
      }));
      _$insert(btn, () => msg());
      host.appendChild(btn);
      return host;
    });

    const btn = root.querySelector("button")!;
    expect(btn.textContent).toBe("initial");
    expect(btn.className).toBe("on");
    expect(btn.disabled).toBe(false);
    btn.click();
    expect(clicks).toBe(1);

    setMsg("updated");
    setDisabled(true);
    flush();
    expect(btn.textContent).toBe("updated");
    expect(btn.className).toBe("off");
    expect(btn.disabled).toBe(true);
    handle.unmount();
  });
});

// ---------------------------------------------------------------------------
// 2. Delegated bubbling events vs direct non-bubbling listeners
// ---------------------------------------------------------------------------

describe("Template Engine v2 — delegated events & non-bubbling fallback", () => {
  it("registers at most 1 document click listener across 50 cloned rows, honors stopPropagation, and cleans up on unmount", () => {
    const addSpy = vi.spyOn(document, "addEventListener");
    const clicks: string[] = [];

    const Row = createTemplate<{ readonly id: string }>("DelegatedRow", (t, slot) =>
      t.div(
        [
          t.Class("row"),
          slot.on("click", (p) => clicks.push(`row:${p.id}`)),
        ],
        [
          t.button(
            [
              t.Type("button"),
              slot.on("click", (p, ev) => {
                clicks.push(`btn:${p.id}`);
                if (p.id === "r5") ev.stopPropagation();
              }),
            ],
            slot.text((p) => p.id),
          ),
        ],
      ),
    );

    const handle = mount(root, () =>
      h.div(Array.from({ length: 50 }, (_, i) => Row({ id: `r${i}` }))),
    );

    // Count how many times document.addEventListener("click", ...) was called
    const clickDocListeners = addSpy.mock.calls.filter(([type]) => type === "click");
    expect(clickDocListeners.length).toBeLessThanOrEqual(1);
    addSpy.mockRestore();

    const buttons = root.querySelectorAll("button");
    expect(buttons.length).toBe(50);

    // Normal bubbling: button handler -> row handler
    buttons[2]!.click();
    expect(clicks).toEqual(["btn:r2", "row:r2"]);

    // stopPropagation on r5: ONLY button handler runs, row handler skipped!
    clicks.length = 0;
    buttons[5]!.click();
    expect(clicks).toEqual(["btn:r5"]);

    // Unmount cleans up symbol handlers -> clicking detached button does NOT fire
    const detachedBtn = buttons[2]!;
    handle.unmount();
    clicks.length = 0;
    detachedBtn.click();
    expect(clicks).toEqual([]);
  });

  it("falls back to direct addEventListener/removeEventListener for non-bubbling and custom events", () => {
    const log: string[] = [];

    const Field = createTemplate<{ readonly id: string }>((t, slot) =>
      t.input([
        t.Type("text"),
        slot.on("focus", (p) => log.push(`focus:${p.id}`)),
        slot.on("blur", (p) => log.push(`blur:${p.id}`)),
        slot.on("my-custom", (p) => log.push(`custom:${p.id}`)),
      ]),
    );

    const handle = mount(root, () => Field({ id: "f1" }));
    const input = root.querySelector("input")!;

    input.dispatchEvent(new Event("focus"));
    input.dispatchEvent(new Event("blur"));
    input.dispatchEvent(new CustomEvent("my-custom"));
    expect(log).toEqual(["focus:f1", "blur:f1", "custom:f1"]);

    handle.unmount();
    log.length = 0;
    input.dispatchEvent(new Event("focus"));
    input.dispatchEvent(new CustomEvent("my-custom"));
    expect(log).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 3. Structural anchor slots: slot.child, slot.show, slot.for, slot.ref
// ---------------------------------------------------------------------------

describe("Template Engine v2 — structural anchor slots & slot.ref", () => {
  it("supports slot.child, slot.show (truthy/falsy/fallback + cleanup), and slot.ref with cleanup", () => {
    const events: string[] = [];
    let refEl: Element | null = null;

    interface CardProps {
      readonly title: Accessor<string>;
      readonly badge: Accessor<string | null>;
      readonly extra: Accessor<string>;
    }

    const Card = createTemplate<CardProps>("StructuralCard", (t, slot) =>
      t.article(
        [
          t.Class("card"),
          slot.ref((el) => {
            refEl = el;
            events.push("ref:mount");
            return () => events.push("ref:cleanup");
          }),
        ],
        [
          t.h3(slot.text((p) => p.title())),
          slot.show(
            (p) => p.badge(),
            (val) => {
              events.push("show:mount");
              onCleanup(() => events.push("show:cleanup"));
              return h.span({ class: "badge" }, h.text(() => val()));
            },
            () => {
              events.push("fallback:mount");
              onCleanup(() => events.push("fallback:cleanup"));
              return h.em({ class: "none" }, "No badge");
            },
          ),
          slot.child((p) => h.p({ class: "extra" }, p.extra())),
        ],
      ),
    );

    expect(Card.hasStructuralSlots).toBe(true);
    expect(Card.slotCount).toBe(4); // ref, text, show, child

    const [title, setTitle] = createSignal("Hello");
    const [badge, setBadge] = createSignal<string | null>("v1");
    const [extra, setExtra] = createSignal("Note A");

    const handle = mount(root, () => Card({ title, badge, extra }));
    const article = root.querySelector("article")!;
    expect(refEl).toBe(article);
    expect(article.querySelector(".badge")!.textContent).toBe("v1");
    expect(article.querySelector(".none")).toBeNull();
    expect(article.querySelector(".extra")!.textContent).toBe("Note A");

    // Zero wrapper element around slot.show: .badge is a direct child of <article>
    expect(article.querySelector(".badge")!.parentElement).toBe(article);

    // Truthy -> truthy updates value in-place without remounting branch!
    const badgeEl = article.querySelector(".badge")!;
    setBadge("v2");
    flush();
    expect(article.querySelector(".badge")).toBe(badgeEl);
    expect(badgeEl.textContent).toBe("v2");
    expect(events).toEqual(["ref:mount", "show:mount"]);

    // Truthy -> falsy disposes show branch & mounts fallback
    setBadge(null);
    flush();
    expect(article.querySelector(".badge")).toBeNull();
    expect(article.querySelector(".none")!.textContent).toBe("No badge");
    expect(events).toEqual(["ref:mount", "show:mount", "show:cleanup", "fallback:mount"]);

    // Update slot.child
    setExtra("Note B");
    flush();
    expect(article.querySelector(".extra")!.textContent).toBe("Note B");

    // Falsy -> truthy disposes fallback & mounts fresh show branch
    setBadge("v3");
    flush();
    expect(article.querySelector(".none")).toBeNull();
    expect(article.querySelector(".badge")!.textContent).toBe("v3");
    expect(events).toEqual([
      "ref:mount",
      "show:mount",
      "show:cleanup",
      "fallback:mount",
      "fallback:cleanup",
      "show:mount",
    ]);

    // Unmount cleans up ref & active show branch
    setTitle("Done");
    flush();
    handle.unmount();
    expect(events).toContain("ref:cleanup");
    expect(events.filter((e) => e === "show:cleanup").length).toBe(2);
  });

  it("supports slot.for with reactive arrays AND live nested streams with clean disposal", () => {
    interface Tag {
      readonly id: string;
      readonly label: string;
    }
    interface CommentRow {
      readonly id: string;
      readonly body: string;
    }

    const CommentItem = createTemplate<Accessor<CommentRow>>("CommentItem", (t, slot) =>
      t.li({ class: "comment" }, slot.text((c) => c().body)),
    );

    const IssuePanel = createTemplate<{
      readonly tags: Accessor<readonly Tag[]>;
      readonly comments: TestStream<CommentRow>;
    }>("IssuePanel", (t, slot) =>
      t.section([
        t.div(
          { class: "tags" },
          slot.for((p) => p.tags(), {
            keyed: (tag: Tag) => tag.id,
            render: (tag) => h.span({ class: "tag" }, h.text(() => tag().label)),
            empty: () => h.span({ class: "empty-tags" }, "No tags"),
          }),
        ),
        t.ul(
          { class: "comments" },
          slot.for((p) => p.comments, {
            render: CommentItem,
            empty: () => h.li({ class: "empty-comments" }, "No comments"),
          }),
        ),
      ]),
    );

    const [tags, setTags] = createSignal<readonly Tag[]>([
      { id: "t1", label: "bug" },
      { id: "t2", label: "p0" },
    ]);
    const comments = makeStream<CommentRow>({
      c1: succ({ id: "c1", body: "First!" }),
      c2: succ({ id: "c2", body: "Second!" }),
    });

    const handle = mount(root, () => IssuePanel({ tags, comments }));
    expect([...root.querySelectorAll(".tag")].map((e) => e.textContent)).toEqual(["bug", "p0"]);
    expect([...root.querySelectorAll(".comment")].map((e) => e.textContent)).toEqual([
      "First!",
      "Second!",
    ]);
    expect(comments.listenerCount).toBe(1);

    // Patch comment c1 in-place, add c3, reorder
    const c1El = root.querySelectorAll(".comment")[0]!;
    comments.emit([
      delta("c1", succ({ id: "c1", body: "First edited" }), 1),
      delta("c3", succ({ id: "c3", body: "Third!" }), 1),
    ]);
    expect(root.querySelectorAll(".comment")[0]).toBe(c1El);
    expect([...root.querySelectorAll(".comment")].map((e) => e.textContent)).toEqual([
      "First edited",
      "Second!",
      "Third!",
    ]);

    // Empty both -> fallbacks appear
    setTags([]);
    comments.emit([
      delta("c1", succ({ id: "c1", body: "" }), -1),
      delta("c2", succ({ id: "c2", body: "" }), -1),
      delta("c3", succ({ id: "c3", body: "" }), -1),
    ]);
    flush();
    expect(root.querySelector(".empty-tags")!.textContent).toBe("No tags");
    expect(root.querySelector(".empty-comments")!.textContent).toBe("No comments");

    // Unmount detaches stream listener cleanly
    handle.unmount();
    expect(comments.listenerCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 4. h.for + CompiledTemplate fast path
// ---------------------------------------------------------------------------

describe("Template Engine v2 — h.for + CompiledTemplate fast path", () => {
  it("mounts, patches (0 sibling remounts), deletes, and reorders live streams with zero wrapper elements", () => {
    interface Issue {
      readonly id: string;
      readonly title: string;
      readonly done: boolean;
    }

    const titleReads = new Map<string, number>();
    const clicks: string[] = [];

    const IssueRow = createTemplate<{ readonly issue: Accessor<Issue>; readonly id: string }>(
      "IssueRow",
      (t, slot) =>
        t.li(
          [
            t.Class("issue-row"),
            slot.attr("data-id", (p) => p.id),
            slot.class((p) => ({ done: p.issue().done })),
            slot.on("click", (p) => clicks.push(p.id)),
          ],
          t.span(
            slot.text((p) => {
              titleReads.set(p.id, (titleReads.get(p.id) ?? 0) + 1);
              return p.issue().title;
            }),
          ),
        ),
    );

    const stream = makeStream<Issue>({
      i1: succ({ id: "i1", title: "One", done: false }),
      i2: succ({ id: "i2", title: "Two", done: false }),
      i3: succ({ id: "i3", title: "Three", done: true }),
    });

    const handle = mount(root, () =>
      h.for(stream, {
        tag: "ul",
        attrs: { class: "list" },
        template: IssueRow,
        mapProps: (value, key) => ({ issue: value, id: key }),
      }),
    );

    const ul = root.querySelector("ul.list")!;
    // Zero wrapper <div>: direct children of <ul> are <li class="issue-row">!
    expect(ul.children.length).toBe(3);
    expect([...ul.children].every((c) => c.tagName.toLowerCase() === "li")).toBe(true);

    const [li1, li2, li3] = [...ul.children] as HTMLLIElement[];
    expect(titleReads.get("i1")).toBe(1);
    expect(titleReads.get("i2")).toBe(1);
    expect(titleReads.get("i3")).toBe(1);

    // Patch ONLY i2.done -> i1 & i3 have 0 recomputes, i2.title also has 0 recomputes (column projection!)
    stream.emit([delta("i2", succ({ id: "i2", title: "Two", done: true }), 1)]);
    expect(li2.className).toBe("issue-row done");
    expect(titleReads.get("i1")).toBe(1);
    expect(titleReads.get("i2")).toBe(1);
    expect(titleReads.get("i3")).toBe(1);

    // Patch i2.title -> ONLY i2 updates, DOM identity preserved
    stream.emit([delta("i2", succ({ id: "i2", title: "Two Updated", done: true }), 1)]);
    expect(ul.children[1]).toBe(li2);
    expect(li2.textContent).toBe("Two Updated");
    expect(titleReads.get("i1")).toBe(1);
    expect(titleReads.get("i2")).toBe(2);
    expect(titleReads.get("i3")).toBe(1);

    // Reorder -> exact same DOM nodes moved
    stream.setOrder(["i3", "i1", "i2"]);
    expect([...ul.children]).toEqual([li3, li1, li2]);

    // Insert i4, delete i1
    stream.emit([
      delta("i1", succ({ id: "i1", title: "", done: false }), -1),
      delta("i4", succ({ id: "i4", title: "Four", done: false }), 1),
    ]);
    expect([...ul.children].map((c) => c.getAttribute("data-id"))).toEqual(["i3", "i2", "i4"]);

    // Delegated click works on rows
    li2.click();
    expect(clicks).toEqual(["i2"]);

    handle.unmount();

    // Also test passing CompiledTemplate directly as `render` (both live & array!)
    const DirectRow = createTemplate<Accessor<Issue>>((t, slot) =>
      t.li(slot.text((r) => r().title)),
    );
    const s2 = makeStream<Issue>({ a: succ({ id: "a", title: "Direct", done: false }) });
    const h2 = mount(root, () => h.for(s2, { tag: "ul", render: DirectRow }));
    expect(root.querySelector("ul > li")!.textContent).toBe("Direct");
    h2.unmount();

    const SimpleTag = createTemplate<string>((t, slot) => t.span(slot.text((s) => s)));
    const [arr, setArr] = createSignal(["x", "y"]);
    const h3 = mount(root, () => h.div(h.for(arr, SimpleTag)));
    expect([...root.querySelectorAll("span")].map((s) => s.textContent)).toEqual(["x", "y"]);
    setArr(["y", "z"]);
    flush();
    expect([...root.querySelectorAll("span")].map((s) => s.textContent)).toEqual(["y", "z"]);
    h3.unmount();
  });
});

// ---------------------------------------------------------------------------
// 5. Zero-DOM SSR string output parity & in-place hydration adoption
// ---------------------------------------------------------------------------

describe("Template Engine v2 — zero-DOM SSR strings & in-place hydration adoption", () => {
  it("renders templates via zero-DOM SSR strings across renderToHtml, renderToHtmlWithHead, and renderToHtmlStream", async () => {
    interface Props {
      readonly title: Accessor<string>;
      readonly count: Accessor<number>;
      readonly showBadge: Accessor<boolean>;
      readonly items: Accessor<readonly string[]>;
    }

    const Badge = createTemplate<{ readonly text: string }>("Badge", (t, slot) =>
      t.span({ class: "badge" }, slot.text((p) => p.text)),
    );

    const Page = createTemplate<Props>("Page", (t, slot) =>
      t.section(
        [t.Class("page"), slot.attr("data-count", (p) => p.count())],
        [
          t.h1(slot.text((p) => p.title())),
          slot.show(
            (p) => p.showBadge(),
            () => Badge({ text: "PRO <1>" }),
            () => Badge({ text: "FREE" }),
          ),
          t.ul(
            slot.for((p) => p.items(), {
              render: (item) => h.li(String(item)),
            }),
          ),
        ],
      ),
    );

    const props: Props = {
      title: () => 'Hello & "World" <script>',
      count: () => 2,
      showBadge: () => true,
      items: () => ["One", "Two"],
    };

    const html = renderToHtml(() => Page(props));
    expect(html).toBe(
      '<section class="page" data-count="2"><h1>Hello &amp; "World" &lt;script&gt;</h1><!--$--><span class="badge">PRO &lt;1&gt;</span><!--/--><ul><!--$--><li>One</li><li>Two</li><!--/--></ul></section>',
    );

    // renderToHtmlWithHead parity
    const withHead = renderToHtmlWithHead(() => {
      useHead({ title: "Template SSR" });
      return Page(props);
    });
    expect(withHead.html).toBe(html);
    expect(withHead.headHtml).toContain("<title>Template SSR</title>");

    // renderToHtmlStream parity
    const streamed = await readStreamToString(
      renderToHtmlStream(() => Page(props), { before: "<main>", after: "</main>" }),
    );
    expect(streamed).toBe(`<main>${html}</main>`);
  });

  it("adopts SSR DOM nodes IN-PLACE (hydratedRoot === ssrRoot && hydratedChild === ssrChild) with live reactivity & delegated clicks", () => {
    const clicks: string[] = [];

    const Badge = createTemplate<{ readonly label: Accessor<string> }>("Badge", (t, slot) =>
      t.span({ class: "badge" }, slot.text((p) => p.label())),
    );

    interface CardProps {
      readonly title: Accessor<string>;
      readonly first: Accessor<string>;
      readonly second: Accessor<string>;
      readonly showBadge: Accessor<boolean>;
      readonly badgeLabel: Accessor<string>;
      readonly onClick: () => void;
    }

    const Card = createTemplate<CardProps>("HydrateCard", (t, slot) =>
      t.article(
        [t.Class("card"), slot.attr("data-title", (p) => p.title())],
        [
          t.h2(slot.text((p) => p.title())),
          t.p([slot.text((p) => p.first()), slot.text((p) => p.second())]),
          slot.show(
            (p) => p.showBadge(),
            (_, p) => Badge({ label: p.badgeLabel }),
          ),
          t.button(
            [t.Type("button"), slot.on("click", (p) => p.onClick())],
            "Click me",
          ),
        ],
      ),
    );

    const [title, setTitle] = createSignal("Initial");
    const [first, setFirst] = createSignal("Hello ");
    const [second, setSecond] = createSignal("SSR");
    const [showBadge, setShowBadge] = createSignal(true);
    const [badgeLabel, setBadgeLabel] = createSignal("LIVE");

    const props: CardProps = {
      title,
      first,
      second,
      showBadge,
      badgeLabel,
      onClick: () => clicks.push(title()),
    };

    // 1. Render on server
    const ssrHtml = renderToHtml(() => Card(props));
    root.setAttribute("data-uivm-ssr", "true");
    root.innerHTML = ssrHtml;

    // Capture exact SSR DOM node identities BEFORE hydration!
    const ssrRoot = root.querySelector("article")!;
    const ssrH2 = root.querySelector("h2")!;
    const ssrH2Text = ssrH2.firstChild!;
    const ssrP = root.querySelector("p")!;
    const ssrBadge = root.querySelector(".badge")!;
    const ssrBtn = root.querySelector("button")!;

    // 2. Hydrate in place!
    const handle = hydrate(root, () => Card(props));

    // Exact node identity preserved — ZERO replacement!
    expect(root.hasAttribute("data-uivm-ssr")).toBe(false);
    expect(handle.root).toBe(ssrRoot);
    expect(root.querySelector("article")).toBe(ssrRoot);
    expect(root.querySelector("h2")).toBe(ssrH2);
    expect(root.querySelector("h2")!.firstChild).toBe(ssrH2Text);
    expect(root.querySelector("p")).toBe(ssrP);
    expect(root.querySelector(".badge")).toBe(ssrBadge);
    expect(root.querySelector("button")).toBe(ssrBtn);

    // 3. Delegated click handler works live on adopted button!
    ssrBtn.click();
    expect(clicks).toEqual(["Initial"]);

    // 4. Reactive updates work live on adopted nodes (including split adjacent text & nested Badge)!
    setTitle("Hydrated");
    setFirst("Hi ");
    setSecond("Client");
    setBadgeLabel("ACTIVE");
    flush();

    expect(ssrRoot.getAttribute("data-title")).toBe("Hydrated");
    expect(ssrH2.textContent).toBe("Hydrated");
    expect(ssrP.textContent).toBe("Hi Client");
    expect(ssrBadge.textContent).toBe("ACTIVE");

    ssrBtn.click();
    expect(clicks).toEqual(["Initial", "Hydrated"]);

    // 5. Structural slot transition on hydrated DOM removes adopted badge cleanly
    setShowBadge(false);
    flush();
    expect(root.querySelector(".badge")).toBeNull();
    expect(root.querySelector("button")).toBe(ssrBtn);

    handle.unmount();
  });

  it("adopts h.for + CompiledTemplate list container and row elements in-place during hydrate()", () => {
    interface Item {
      readonly id: string;
      readonly text: string;
    }

    const Row = createTemplate<Accessor<Item>>("HydrateRow", (t, slot) =>
      t.li(slot.attr("data-id", (r) => r().id), slot.text((r) => r().text)),
    );

    const stream = makeStream<Item>({
      a: succ({ id: "a", text: "Alpha" }),
      b: succ({ id: "b", text: "Beta" }),
    });

    const ssrHtml = renderToHtml(() =>
      h.for(stream, { tag: "ul", template: Row, disposeStream: false }),
    );
    root.innerHTML = ssrHtml;

    const ssrUl = root.querySelector("ul")!;
    const ssrLi0 = ssrUl.children[0]!;
    const ssrLi1 = ssrUl.children[1]!;

    const handle = hydrate(root, () => h.for(stream, { tag: "ul", template: Row }));
    expect(root.querySelector("ul")).toBe(ssrUl);
    expect(ssrUl.children[0]).toBe(ssrLi0);
    expect(ssrUl.children[1]).toBe(ssrLi1);

    // Live stream patch updates adopted <li> in-place
    stream.emit([delta("a", succ({ id: "a", text: "Alpha Live" }), 1)]);
    expect(ssrLi0.textContent).toBe("Alpha Live");
    expect(ssrUl.children[0]).toBe(ssrLi0);

    handle.unmount();
  });

  it("recovers gracefully from hydration root and child structural mismatches with a dev warning", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const clicks: number[] = [];

    const Card = createTemplate<{ readonly title: Accessor<string> }>("MismatchCard", (t, slot) =>
      t.article([slot.on("click", () => clicks.push(1))], [
        t.h2(slot.text((p) => p.title())),
        t.span("Footer"),
      ]),
    );

    const [title, setTitle] = createSignal("Recovered");

    // Case 1: Root tag mismatch (<section> instead of <article>)
    root.innerHTML = "<section><p>Stale SSR</p></section>";
    const h1 = hydrate(root, () => Card({ title }));
    expect(warnSpy).toHaveBeenCalled();
    expect(root.querySelector("section")).toBeNull();
    expect(root.querySelector("article > h2")!.textContent).toBe("Recovered");
    (root.querySelector("article") as HTMLElement).click();
    expect(clicks).toEqual([1]);

    setTitle("Updated After Recovery");
    flush();
    expect(root.querySelector("article > h2")!.textContent).toBe("Updated After Recovery");
    h1.unmount();

    // Case 2: Child structural mismatch (<article><em>Wrong</em></article>)
    warnSpy.mockClear();
    root.innerHTML = "<article><em>Wrong child</em></article>";
    const h2 = hydrate(root, () => Card({ title }));
    expect(warnSpy).toHaveBeenCalled();
    expect(root.querySelector("em")).toBeNull();
    expect(root.querySelector("article > h2")!.textContent).toBe("Updated After Recovery");
    expect(root.querySelector("article > span")!.textContent).toBe("Footer");
    h2.unmount();

    warnSpy.mockRestore();
  });

  it("attaches passive WeakMap DevTools attribution to templates only when a DevtoolsRecorder is active", () => {
    const Box = createTemplate<{ readonly label: string }>("BoxTpl", (t, slot) =>
      t.div({ class: "box" }, slot.text((p) => p.label)),
    );

    // 1. Without DevTools: zero attribution attached
    const hPlain = mount(root, () => Box({ label: "plain" }));
    expect(getDirectNodeAttribution(root.querySelector(".box"))).toBeUndefined();
    hPlain.unmount();

    // 2. With DevTools via tracedH.template AND inside defineComponent.with(tracedH)
    const recorder = createDevtoolsRecorder();
    const tracedH = withDevtools(h, recorder, { definitionId: "views.Box" });

    const TracedBox = tracedH.template<{ readonly label: string }>("TracedBox", (t, slot) =>
      t.div({ class: "traced-box" }, slot.text((p) => p.label)),
    );

    const Wrapper = defineComponent<{ readonly label: string }>("Wrapper", (b, p) =>
      b.section([Box({ label: p.label }), TracedBox({ label: p.label })]),
    );

    const hTraced = mount(root, () => Wrapper.with(tracedH, { label: "inspected" }));
    const boxEl = root.querySelector(".box")!;
    const tracedBoxEl = root.querySelector(".traced-box")!;

    expect(getDirectNodeAttribution(boxEl)?.componentName).toBe("BoxTpl");
    expect(getDirectNodeAttribution(tracedBoxEl)?.componentName).toBe("TracedBox");
    expect(getNodeAttribution(tracedBoxEl.firstChild)?.componentName).toBe("TracedBox");

    hTraced.unmount();
    expect(getDirectNodeAttribution(boxEl)).toBeUndefined();
    expect(getDirectNodeAttribution(tracedBoxEl)).toBeUndefined();
    expect(recorder.bindings.size).toBe(0);
  });
});
