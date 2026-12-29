// @vitest-environment happy-dom
import { createSignal, onCleanup } from "solid-js";
import { afterEach, describe, expect, it } from "vitest";
import { AsyncResult, clock, type Delta, type Entry, type LiveStream } from "@doeixd/uivm-core";
import {
  activeKeyedListCount,
  createDraft,
  flush,
  h,
  hydrate,
  mount,
  normalizeAttrsInput,
  type InputType,
  type WritableField,
} from "../src/index.js";
import { routerLink } from "../src/router.js";
import { renderToHtml } from "../src/ssr.js";

function makeSingleton<State extends Record<string, unknown>>(initial: State) {
  const [val, setVal] = createSignal<State>({ ...initial } as Exclude<State, Function>, { equals: false });
  const read = (): State => val();
  return Object.assign(read, {
    get: (): State => val(),
    set: (partial: Partial<State>) => {
      setVal(((prev: State) => ({ ...prev, ...partial })) as any);
      flush();
    },
  });
}

function makeField<T>(initial: T): WritableField<T> & { readonly read: () => T; readonly write: (v: T) => void } {
  const [val, setVal] = createSignal<T>(initial as Exclude<T, Function>);
  return {
    get: () => val(),
    set: (next: T) => {
      setVal((() => next) as any);
      flush();
    },
    read: () => val(),
    write: (next: T) => {
      setVal((() => next) as any);
      flush();
    },
  };
}

function makeStream<A>(initial: Record<string, Entry<A, unknown>> = {}) {
  const entries = new Map<string, Entry<A, unknown>>(Object.entries(initial));
  const listeners = new Set<(deltas: readonly Delta<A, unknown>[]) => void>();
  let disposed = 0;
  const stream: LiveStream<A, unknown> & {
    emit(deltas: readonly Delta<A, unknown>[]): void;
    dispose(): void;
  } = {
    keys: () => [...entries.keys()],
    get: (key) => entries.get(key),
    entries: () => entries,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(deltas) {
      for (const d of deltas) {
        const key = String(d.path[d.path.length - 1]);
        if (d.weight === 1) entries.set(key, d.value as Entry<A, unknown>);
        else entries.delete(key);
      }
      for (const listener of [...listeners]) listener(deltas);
    },
    dispose() {
      disposed++;
      entries.clear();
    },
  };
  return { stream, entries, disposeCount: () => disposed };
}

const succ = <A>(value: A, waiting = false): Entry<A, unknown> =>
  AsyncResult.success(value, { waiting }) as Entry<A, unknown>;

afterEach(() => {
  document.body.innerHTML = "";
  expect(activeKeyedListCount()).toBe(0);
});

describe("Follow-up 5: Type-level checks (verified by tsc)", () => {
  it("enforces strict typed props, checkbox/select/text bind & onChange types, and void element rejection", () => {
    const strField = makeField("hello");
    const boolField = makeField(false);
    const priorityField = makeField<"low" | "medium" | "high">("medium");

    // Checkbox infers `boolean` in onChange
    const box: HTMLInputElement = h.input({
      type: "checkbox",
      checked: () => true,
      onChange: (checked, event) => {
        const value: boolean = checked;
        const target: HTMLInputElement = event.currentTarget;
        void value;
        void target;
      },
    });
    expect(box.type).toBe("checkbox");

    // Radio infers `boolean` in onChange
    const radio: HTMLInputElement = h.input({
      type: "radio",
      name: "choice",
      onChange: (checked) => {
        const value: boolean = checked;
        void value;
      },
    });
    expect(radio.type).toBe("radio");

    // Text/search infers `string` in onInput & onChange
    const search: HTMLInputElement = h.input({
      type: "search",
      placeholder: "Filter issues…",
      onInput: (text, event) => {
        const s: string = text;
        const target: HTMLInputElement = event.currentTarget;
        void s;
        void target;
      },
      onChange: (text) => {
        const s: string = text;
        void s;
      },
    });
    expect(search.type).toBe("search");

    // Dynamic input type infers `string | boolean` (must NOT narrow to boolean)
    const dynType = (): InputType => "checkbox";
    h.input({
      type: dynType,
      onChange: (val) => {
        const union: string | boolean = val;
        // @ts-expect-error — dynamic type must not narrow onChange value to boolean
        const onlyBool: boolean = val;
        void union;
        void onlyBool;
      },
    });

    // Typed ref and currentTarget on button
    const btn: HTMLButtonElement = h.button(
      {
        ref: (el) => {
          const b: HTMLButtonElement = el;
          b.focus();
        },
        type: "button",
        onClick: (event) => {
          const b: HTMLButtonElement = event.currentTarget;
          void b.disabled;
        },
      },
      "Save",
    );
    expect(btn.tagName).toBe("BUTTON");

    // ARIA & data-* template-literal keys
    const badge: HTMLSpanElement = h.span({ "aria-hidden": false, "data-count": 0 }, () => 0);
    expect(badge.getAttribute("aria-hidden")).toBe("false");
    expect(badge.getAttribute("data-count")).toBe("0");

    // Narrow union WritableField works on <select>
    const sel: HTMLSelectElement = h.select(
      { bind: priorityField },
      h.option({ value: "low" }, "Low"),
      h.option({ value: "medium" }, "Medium"),
      h.option({ value: "high" }, "High"),
    );
    expect(sel.tagName).toBe("SELECT");

    // Compile-time rejections (type-only block so invalid runtime calls don't execute)
    const _compileTimeRejections = () => {
      // @ts-expect-error — misspelled standard property
      h.button({ disabeld: true }, "Save");

      // @ts-expect-error — string field cannot own checked state
      h.input({ type: "checkbox", bind: strField });

      // @ts-expect-error — boolean field cannot bind text input
      h.input({ type: "text", bind: boolField });

      // @ts-expect-error — two owners for the same property (bind + value)
      h.input({ bind: strField, value: "other" });

      // @ts-expect-error — two owners for checkbox (bind + checked)
      h.input({ type: "checkbox", bind: boolField, checked: true });

      // @ts-expect-error — two owners for checkbox (bind + onChange)
      h.input({ type: "checkbox", bind: boolField, onChange: () => {} });

      // @ts-expect-error — two owners for text input (bind + onInput)
      h.input({ type: "text", bind: strField, onInput: () => {} });

      // @ts-expect-error — two owners for select (bind + value)
      h.select({ bind: priorityField, value: "low" });

      // @ts-expect-error — two owners for textarea (bind + value)
      h.textarea({ bind: strField, value: "x" });

      // @ts-expect-error — void element input rejects children on props overload
      h.input({ type: "text" }, "unexpected");

      // @ts-expect-error — void element br rejects children on props overload
      h.br({ class: "sep" }, "unexpected");

      // @ts-expect-error — void element img rejects children on props overload
      h.img({ src: "/a.png", alt: "a" }, h.span("nope"));

      // @ts-expect-error — void element hr rejects children on props overload
      h.hr({ class: "divider" }, "nope");

      // @ts-expect-error — misspelled prop inside h.for attrs
      h.for(makeStream<{ id: string }>().stream, {
        tag: "ul",
        itemTag: "li",
        attrs: { clas: "typo" },
        render: () => "x",
      });
    };
    void _compileTimeRejections;
  });
});

describe("Follow-up 5: Backwards compatibility & variadic children dispatch", () => {
  it("preserves 0-arg, descriptor-arg, descriptor-array, nested/conditional descriptor arrays, and single/array children", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const cond = true;
    const handle = mount(container, () =>
      h.div([h.Class("root"), false, [cond && h.Id("main-root")]], [
        h.hr(),
        h.h1("Issues"),
        h.div([], [h.span([h.Class("a")], "Alpha")]),
        h.div(h.Class("single-desc")),
        h.div([h.span("One"), h.span("Two")]),
      ]),
    );

    const rootEl = container.querySelector("#main-root.root")!;
    expect(rootEl).toBeTruthy();
    expect(rootEl.querySelector("hr")).toBeTruthy();
    expect(rootEl.querySelector("h1")!.textContent).toBe("Issues");
    expect(rootEl.querySelector("span.a")!.textContent).toBe("Alpha");
    expect(rootEl.querySelector("div.single-desc")).toBeTruthy();
    expect(rootEl.textContent).toContain("OneTwo");

    // Legacy descriptor-only multiple handlers continue working untouched
    let clicks = 0;
    const legacyBtn = h.button([h.OnClick(() => clicks++), h.OnClick(() => clicks += 10)], "Go");
    legacyBtn.dispatchEvent(new MouseEvent("click"));
    expect(clicks).toBe(11);

    handle.unmount();
  });

  it("supports variadic children with and without props and never lets leading null/false/undefined/[] swallow siblings", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);

    const handle = mount(container, () =>
      h.div(
        h.div({ id: "no-props" }, h.span("A"), h.span("B")),
        h.div(h.span("C"), h.span("D"), h.span("E")),
        h.div({ id: "props-variadic", class: "box" }, "X", "-", "Y"),
        h.div({ id: "props-array", class: "box" }, [h.span("P"), h.span("Q")]),
        h.div([h.Id("desc-variadic")], h.span("D1"), h.span("D2")),
        h.div({ id: "lead-null" }, h.div(null, h.span("N1"), h.span("N2"))),
        h.div({ id: "lead-false" }, h.div(false, h.span("F1"), h.span("F2"))),
        h.div({ id: "lead-undef" }, h.div(undefined, h.span("U1"), h.span("U2"))),
        h.div({ id: "lead-empty-arr" }, h.div([], h.span("E1"), h.span("E2"))),
        h.div({ id: "lead-zero" }, h.div(0, " items")),
        h.div({ id: "lead-empty-str" }, h.div("", "after")),
      ),
    );

    expect(container.querySelector("#no-props")!.textContent).toBe("AB");
    expect(container.textContent).toContain("CDE");
    expect(container.querySelector("#props-variadic")!.textContent).toBe("X-Y");
    expect(container.querySelector("#props-array")!.textContent).toBe("PQ");
    expect(container.querySelector("#desc-variadic")!.textContent).toBe("D1D2");
    expect(container.querySelector("#lead-null")!.textContent).toBe("N1N2");
    expect(container.querySelector("#lead-false")!.textContent).toBe("F1F2");
    expect(container.querySelector("#lead-undef")!.textContent).toBe("U1U2");
    expect(container.querySelector("#lead-empty-arr")!.textContent).toBe("E1E2");
    expect(container.querySelector("#lead-zero")!.textContent).toBe("0 items");
    expect(container.querySelector("#lead-empty-str")!.textContent).toBe("after");

    handle.unmount();
  });

  it("never calls event handlers, ref callbacks as getters, or unknown accessors during props probing", () => {
    let clickCalls = 0;
    let refCalls = 0;
    let accessorCalls = 0;

    // A standalone function child is never invoked during argument dispatch before mounting
    const probeChild = () => {
      accessorCalls++;
      return "live";
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, () =>
      h.div(
        { class: "probe" },
        h.button(
          {
            type: "button",
            onClick: () => {
              clickCalls++;
            },
            ref: (el) => {
              refCalls++;
              expect(el.tagName).toBe("BUTTON");
            },
          },
          probeChild,
        ),
      ),
    );

    expect(clickCalls).toBe(0);
    expect(refCalls).toBe(1);
    expect(accessorCalls).toBe(1);
    handle.unmount();
  });

  it("handles fragments, nested arrays, zero, empty text, node-returning getters, and text -> branch -> text transitions with cleanup", () => {
    const [mode, setMode] = createSignal<"text" | "node" | "text2" | "zero" | "empty" | "bool">("text");
    let branchDisposed = 0;

    const container = document.createElement("div");
    document.body.appendChild(container);

    const frag = document.createDocumentFragment();
    frag.appendChild(document.createTextNode("FragText"));

    const handle = mount(container, () =>
      h.div(
        { id: "host" },
        frag,
        "|",
        [h.span("N1"), [h.span("N2")]],
        "|",
        h.span({ id: "slot" }, () => {
          const m = mode();
          if (m === "text") return "initial";
          if (m === "node") {
            onCleanup(() => branchDisposed++);
            return h.em({ class: "branch" }, "branched");
          }
          if (m === "text2") return "back-to-text";
          if (m === "zero") return 0;
          if (m === "empty") return "";
          return false;
        }),
      ),
    );

    const slot = container.querySelector("#slot")!;
    expect(container.querySelector("#host")!.textContent).toBe("FragText|N1N2|initial");

    // text -> branch
    setMode("node");
    flush();
    expect(slot.querySelector("em.branch")!.textContent).toBe("branched");
    expect(branchDisposed).toBe(0);

    // branch -> text (must dispose previous branch!)
    setMode("text2");
    flush();
    expect(branchDisposed).toBe(1);
    expect(slot.querySelector("em.branch")).toBeNull();
    expect(slot.textContent).toBe("back-to-text");

    // zero renders "0", empty renders "", boolean renders invisible ""
    setMode("zero");
    flush();
    expect(slot.textContent).toBe("0");

    setMode("empty");
    flush();
    expect(slot.textContent).toBe("");

    setMode("bool");
    flush();
    expect(slot.textContent).toBe("");

    handle.unmount();
  });
});

describe("Follow-up 5: Prop semantics, ordering, SVG case-sensitivity, and reactive preservation", () => {
  it("applies `type` before `checked` and `value` regardless of JS object key order, and children before `value` on <select>", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);

    const handle = mount(container, () =>
      h.div(
        h.input({ checked: true, type: "checkbox", id: "cb" }),
        h.input({ value: "75", max: 100, min: 0, type: "range", id: "rng" }),
        h.select(
          { value: "high", id: "sel" },
          h.option({ value: "low" }, "Low"),
          h.option({ value: "medium" }, "Medium"),
          h.option({ value: "high" }, "High"),
        ),
      ),
    );

    const cb = container.querySelector("#cb") as HTMLInputElement;
    expect(cb.type).toBe("checkbox");
    expect(cb.checked).toBe(true);

    const rng = container.querySelector("#rng") as HTMLInputElement;
    expect(rng.type).toBe("range");
    expect(rng.value).toBe("75");

    const sel = container.querySelector("#sel") as HTMLSelectElement;
    expect(sel.value).toBe("high");

    // Verify normalizeAttrsInput places `type` first and `ref` last
    const ordered = normalizeAttrsInput("input", {
      ref: () => {},
      checked: true,
      onChange: () => {},
      type: "checkbox",
    });
    expect(ordered[0]!.kind).toBe("attr");
    expect(ordered[0]!.name).toBe("type");
    expect(ordered[ordered.length - 1]!.kind).toBe("ref");

    handle.unmount();
  });

  it("toggles boolean attrs, ARIA false, class maps, style objects (clearing stale keys & CSS vars), and preserves SVG case-sensitive attrs", () => {
    const [disabled, setDisabled] = createSignal(true);
    const [hidden, setHidden] = createSignal(false);
    const [active, setActive] = createSignal(true);
    const [styled, setStyled] = createSignal(true);

    const container = document.createElement("div");
    document.body.appendChild(container);

    const handle = mount(container, () =>
      h.div(
        h.button(
          {
            id: "btn",
            type: "button",
            disabled,
            "aria-hidden": () => hidden(),
            "aria-expanded": false,
            "data-count": 0,
            class: () => ({ base: true, active: active() }),
            style: () =>
              styled()
                ? { color: "red", "--accent": "blue" }
                : { fontWeight: "bold" },
          },
          "Action",
        ),
        h.label({ for: "target-input", tabIndex: 0 }, "Label"),
        h.svg(
          {
            id: "icon",
            viewBox: "0 0 24 24",
            preserveAspectRatio: "xMidYMid meet",
            width: 16,
            height: 16,
            fill: "none",
            stroke: "currentColor",
            strokeWidth: 2,
          },
          h.path({ d: "M1 1L23 23" }),
        ),
      ),
    );

    const btn = container.querySelector("#btn") as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute("aria-hidden")).toBe("false");
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(btn.getAttribute("data-count")).toBe("0");
    expect(btn.getAttribute("class")).toBe("base active");
    expect(btn.style.getPropertyValue("color")).toBe("red");
    expect(btn.style.getPropertyValue("--accent")).toBe("blue");

    // Reactive toggle removes stale style keys, updates class map, toggles disabled & aria-hidden
    setDisabled(false);
    setHidden(true);
    setActive(false);
    setStyled(false);
    flush();

    expect(btn.disabled).toBe(false);
    expect(btn.getAttribute("aria-hidden")).toBe("true");
    expect(btn.getAttribute("class")).toBe("base");
    expect(btn.style.getPropertyValue("color")).toBe("");
    expect(btn.style.getPropertyValue("--accent")).toBe("");
    expect(btn.style.getPropertyValue("font-weight")).toBe("bold");

    const label = container.querySelector("label")!;
    expect(label.getAttribute("for")).toBe("target-input");
    expect(label.getAttribute("tabindex")).toBe("0");

    const svg = container.querySelector("#icon")!;
    expect(svg.namespaceURI).toBe("http://www.w3.org/2000/svg");
    expect(svg.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(svg.getAttribute("preserveAspectRatio")).toBe("xMidYMid meet");
    expect(svg.getAttribute("stroke-width")).toBe("2");
    expect(svg.querySelector("path")!.getAttribute("d")).toBe("M1 1L23 23");

    handle.unmount();
  });

  it("keeps original Text node and focused sibling input across reactive title updates, and never overwrites uncommitted text", () => {
    const [title, setTitle] = createSignal("Initial Title");
    const [otherVal, setOtherVal] = createSignal("A");

    const container = document.createElement("div");
    document.body.appendChild(container);

    const handle = mount(container, () =>
      h.div(
        h.h2({ id: "title" }, () => title()),
        h.input({ id: "in-a", type: "text", value: () => otherVal() }),
        h.input({ id: "in-b", type: "text", value: "uncommitted" }),
      ),
    );

    const heading = container.querySelector("#title")!;
    const originalTextNode = heading.firstChild!;
    expect(originalTextNode.nodeType).toBe(3);
    expect(originalTextNode.textContent).toBe("Initial Title");

    const inputB = container.querySelector("#in-b") as HTMLInputElement;
    inputB.focus();
    inputB.value = "user typing...";

    setTitle("Updated Title");
    setOtherVal("B");
    flush();

    // Exact same Text node mutated in place
    expect(heading.firstChild).toBe(originalTextNode);
    expect(originalTextNode.textContent).toBe("Updated Title");
    // Sibling focus and uncommitted text untouched
    expect(document.activeElement).toBe(inputB);
    expect(inputB.value).toBe("user typing...");
    expect((container.querySelector("#in-a") as HTMLInputElement).value).toBe("B");

    handle.unmount();
  });

  it("attaches listeners once across reactive updates and disposes listeners, refs, and effects on unmount", () => {
    const [count, setCount] = createSignal(0);
    let clicks = 0;
    let refCleanedUp = 0;
    let effectRuns = 0;

    const container = document.createElement("div");
    document.body.appendChild(container);

    const handle = mount(container, () =>
      h.button(
        {
          id: "act",
          type: "button",
          title: () => {
            effectRuns++;
            return `Count ${count()}`;
          },
          onClick: () => clicks++,
          ref: () => () => {
            refCleanedUp++;
          },
        },
        () => `Clicks: ${count()}`,
      ),
    );

    const btn = container.querySelector("#act") as HTMLButtonElement;
    setCount(1);
    setCount(2);
    setCount(3);
    flush();

    // One click triggers exactly one handler invocation after repeated reactive updates
    btn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(clicks).toBe(1);
    expect(refCleanedUp).toBe(0);

    const runsBeforeUnmount = effectRuns;
    handle.unmount();

    expect(refCleanedUp).toBe(1);
    // Listener removed on unmount
    btn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(clicks).toBe(1);
    // Owned effect disposed on unmount
    setCount(4);
    flush();
    expect(effectRuns).toBe(runsBeforeUnmount);
  });
});

describe("Follow-up 5: `attrs` bridge, `bind` lowering, and conflict detection", () => {
  it("composes `attrs` descriptor bundles (draft.formAttrs, draft.field, draft.select, routerLink) and never emits an `attrs` HTML attribute", () => {
    const draft = createDraft(makeSingleton({ title: "", priority: "medium" }));
    let submitted = 0;
    let titleInputEl: HTMLInputElement | null = null;
    const navigated: string[] = [];
    const prefetched: string[] = [];
    const mockRouter = {
      current: () => ({ id: "issues", params: {}, path: "/issues" }),
      subscribe: () => () => {},
      href: (id: string, params?: Record<string, string>) =>
        `/${id}/${params?.issueId ?? ""}`,
      navigateUrl: (url: string) => {
        navigated.push(url);
      },
      prefetchUrl: (url: string) => {
        prefetched.push(url);
      },
    };

    const container = document.createElement("div");
    document.body.appendChild(container);

    const handle = mount(container, () =>
      h.div(
        h.a(
          {
            class: "issue-title-link",
            "data-open-issue": "i1",
            attrs: routerLink(mockRouter as any, "issueDetail", { issueId: "i1" }),
          },
          "Open Issue",
        ),
        h.form(
          { class: "create-bar", attrs: draft.formAttrs("/api/issues", () => submitted++) },
          h.input({
            type: "text",
            placeholder: "New issue title…",
            attrs: draft.field("title"),
            ref: (el) => {
              titleInputEl = el;
            },
          }),
          h.select(
            { attrs: draft.select("priority") },
            h.option({ value: "low" }, "Low"),
            h.option({ value: "medium" }, "Medium"),
            h.option({ value: "high" }, "High"),
          ),
          h.button({ type: "submit" }, "Create issue"),
        ),
      ),
    );

    const link = container.querySelector("a.issue-title-link") as HTMLAnchorElement;
    expect(link.hasAttribute("attrs")).toBe(false);
    expect(link.getAttribute("href")).toBe("/issueDetail/i1");
    expect(link.getAttribute("data-open-issue")).toBe("i1");
    link.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    expect(prefetched).toEqual(["/issueDetail/i1"]);
    link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    expect(navigated).toEqual(["/issueDetail/i1"]);

    const form = container.querySelector("form.create-bar") as HTMLFormElement;
    expect(form.hasAttribute("attrs")).toBe(false);
    expect(form.getAttribute("action")).toBe("/api/issues");
    expect(form.getAttribute("method")).toBe("post");
    expect(titleInputEl).toBeInstanceOf(HTMLInputElement);
    expect(titleInputEl!.hasAttribute("attrs")).toBe(false);

    titleInputEl!.value = "Ship Follow-up 5";
    titleInputEl!.dispatchEvent(new Event("input", { bubbles: true }));
    expect(draft().title).toBe("Ship Follow-up 5");

    const select = container.querySelector("select") as HTMLSelectElement;
    expect(select.value).toBe("medium");
    select.value = "high";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    expect(draft().priority).toBe("high");

    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(submitted).toBe(1);

    handle.unmount();
  });

  it("lowers `bind` on text/search input, checkbox, select, and textarea and never emits a `bind` HTML attribute", () => {
    const searchField = makeField("init");
    const openField = makeField(false);
    const priorityField = makeField<"low" | "medium" | "high">("low");
    const notesField = makeField("memo");

    const container = document.createElement("div");
    document.body.appendChild(container);

    const handle = mount(container, () =>
      h.div(
        h.input({ id: "s", type: "search", placeholder: "Filter…", bind: searchField }),
        h.input({ id: "cb", type: "checkbox", bind: openField }),
        h.select(
          { id: "sel", bind: priorityField },
          h.option({ value: "low" }, "Low"),
          h.option({ value: "high" }, "High"),
        ),
        h.textarea({ id: "ta", bind: notesField }),
      ),
    );

    const s = container.querySelector("#s") as HTMLInputElement;
    const cb = container.querySelector("#cb") as HTMLInputElement;
    const sel = container.querySelector("#sel") as HTMLSelectElement;
    const ta = container.querySelector("#ta") as HTMLTextAreaElement;

    expect(s.hasAttribute("bind")).toBe(false);
    expect(cb.hasAttribute("bind")).toBe(false);
    expect(sel.hasAttribute("bind")).toBe(false);
    expect(ta.hasAttribute("bind")).toBe(false);

    expect(s.value).toBe("init");
    expect(cb.checked).toBe(false);
    expect(sel.value).toBe("low");
    expect(ta.value).toBe("memo");

    // DOM -> field
    s.value = "uivm";
    s.dispatchEvent(new Event("input", { bubbles: true }));
    expect(searchField.read()).toBe("uivm");

    cb.checked = true;
    cb.dispatchEvent(new Event("change", { bubbles: true }));
    expect(openField.read()).toBe(true);

    sel.value = "high";
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    expect(priorityField.read()).toBe("high");

    ta.value = "updated notes";
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    expect(notesField.read()).toBe("updated notes");

    // Field -> DOM
    searchField.write("external");
    openField.write(false);
    priorityField.write("low");
    notesField.write("reset");
    expect(s.value).toBe("external");
    expect(cb.checked).toBe(false);
    expect(sel.value).toBe("low");
    expect(ta.value).toBe("reset");

    handle.unmount();
  });

  it("rejects conflicting singleton ownership across `attrs`, props, and `bind` with clear errors naming element and key", () => {
    const strField = makeField("a");
    const boolField = makeField(true);

    expect(() =>
      h.input({ value: "prop", attrs: [h.Value("bundle")] }),
    ).toThrow(/<input>.*value|value.*<input>/i);

    expect(() =>
      h.input({ type: "checkbox", checked: true, attrs: [h.Checked(false)] }),
    ).toThrow(/<input>.*checked|checked.*<input>/i);

    expect(() =>
      h.a({ href: "/a", attrs: [h.Href("/b")] }, "Link"),
    ).toThrow(/<a>.*href|href.*<a>/i);

    expect(() =>
      h.input({ type: "text", attrs: [h.Type("email")] }),
    ).toThrow(/<input>.*type|type.*<input>/i);

    expect(() =>
      h.button({ onClick: () => {}, attrs: [h.OnClick(() => {})] }, "Click"),
    ).toThrow(/<button>.*click|click.*<button>/i);

    expect(() =>
      h.input({ bind: strField, attrs: [h.Value("x")] }),
    ).toThrow(/<input>.*value|value.*<input>/i);

    expect(() =>
      h.input({ type: "checkbox", bind: boolField, attrs: [h.Checked(false)] }),
    ).toThrow(/<input>.*checked|checked.*<input>/i);

    expect(() =>
      (h.input as any)({ bind: strField, value: "other" }),
    ).toThrow(/<input>.*value|value.*<input>/i);

    expect(() =>
      h.label({ for: "a", htmlFor: "b" }, "Dup"),
    ).toThrow(/<label>.*for|for.*<label>/i);

    expect(() =>
      (h.div as any)({ innerHTML: "<b>bad</b>" }),
    ).toThrow(/innerHTML/i);

    expect(() =>
      (h.div as any)({ children: "nope" }),
    ).toThrow(/children/i);

    expect(() =>
      (h.button as any)({ onClick: "alert(1)" }),
    ).toThrow(/onClick/i);
  });
});

describe("Follow-up 5: `h.for` / `h.list` / `h.keyedList` with props-object `attrs` & `itemAttrs`", () => {
  it("normalizes plain props objects in `h.for` `attrs` and `itemAttrs` with reactive updates and clean disposal", () => {
    interface Issue {
      readonly id: string;
      readonly key: string;
      readonly title: string;
      readonly done: boolean;
    }

    const { stream } = makeStream<Issue>({
      i1: succ({ id: "i1", key: "PUL-1", title: "First", done: false }),
      i2: succ({ id: "i2", key: "PUL-2", title: "Second", done: true }),
    });
    const [focusedId, setFocusedId] = createSignal<string | null>("i1");

    const container = document.createElement("div");
    document.body.appendChild(container);

    const handle = mount(container, () =>
      h.for(stream, {
        tag: "ul",
        itemTag: "li",
        attrs: { class: "issue-list", "data-list": "issues" },
        itemAttrs: (id) => ({
          "data-issue-row": id,
          "data-kb-focused": () => (focusedId() === id ? "true" : "false"),
          class: () => ({ "issue-row": true, "kb-focus": focusedId() === id }),
        }),
        render: (issue, id) => [
          h.input({
            type: "checkbox",
            "aria-label": "Toggle done",
            checked: () => issue().done,
          }),
          h.span({ class: "issue-key" }, () => issue().key),
          h.span({ class: "issue-title", "data-id": id }, () => issue().title),
        ],
      }),
    );

    const ul = container.querySelector("ul.issue-list")!;
    expect(ul).toBeTruthy();
    expect(ul.getAttribute("data-list")).toBe("issues");
    const rows = ul.querySelectorAll("li.issue-row");
    expect(rows.length).toBe(2);
    expect(rows[0]!.getAttribute("data-issue-row")).toBe("i1");
    expect(rows[0]!.getAttribute("data-kb-focused")).toBe("true");
    expect(rows[0]!.classList.contains("kb-focus")).toBe(true);
    expect(rows[1]!.getAttribute("data-kb-focused")).toBe("false");

    // Moving focus updates attributes reactively without replacing the <li> node
    const firstLi = rows[0]!;
    setFocusedId("i2");
    flush();
    expect(ul.querySelectorAll("li.issue-row")[0]).toBe(firstLi);
    expect(rows[0]!.getAttribute("data-kb-focused")).toBe("false");
    expect(rows[0]!.classList.contains("kb-focus")).toBe(false);
    expect(rows[1]!.getAttribute("data-kb-focused")).toBe("true");
    expect(rows[1]!.classList.contains("kb-focus")).toBe(true);

    // Updating a row's title updates in place
    stream.emit([
      {
        path: ["i1"],
        value: succ({ id: "i1", key: "PUL-1", title: "First (edited)", done: true }),
        weight: 1,
        clock: clock(2n, 0),
      },
    ]);
    expect(rows[0]!.querySelector(".issue-title")!.textContent).toBe("First (edited)");
    expect((rows[0]!.querySelector("input") as HTMLInputElement).checked).toBe(true);

    expect(activeKeyedListCount()).toBe(1);
    handle.unmount();
    expect(activeKeyedListCount()).toBe(0);
  });

  it("accepts props object for `attrs` in `h.list` and `h.keyedList`", () => {
    const { stream } = makeStream<{ label: string }>({
      k1: succ({ label: "One" }),
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, () =>
      h.list(stream, {
        tag: "section",
        attrs: { class: "list-shell", "aria-label": "Items" },
        render: (entry) =>
          h.matchEntry(entry, {
            onSuccess: (row) => h.p({ class: "item" }, () => row().label),
          }),
      }),
    );

    const sec = container.querySelector("section.list-shell")!;
    expect(sec.getAttribute("aria-label")).toBe("Items");
    expect(sec.querySelector("p.item")!.textContent).toBe("One");
    handle.unmount();
  });
});

describe("Follow-up 5: SSR HTML parity & hydration", () => {
  it("produces identical SSR HTML for props/variadic and descriptor APIs, omits inline events & attrs/bind, preserves aria-hidden='false' and SVG viewBox", () => {
    const searchField = makeField("hello <world>");
    const boolField = makeField(true);
    const draft = createDraft(makeSingleton({ title: "Draft <1>", priority: "high" }));

    const descriptorHtml = renderToHtml(() =>
      h.section([h.Class("page")], [
        h.h1([], ["Issues"]),
        h.span([h.Attr("aria-hidden", false), h.Attr("data-count", 0)], [h.text(() => 0)]),
        h.button([h.Type("button"), h.Disabled(true), h.OnClick(() => {})], ["Save"]),
        h.input([h.Type("checkbox"), h.Checked(true), h.OnChange(() => {})]),
        h.input([h.Type("text"), h.Readonly(true), h.Value("ro")]),
        h.input([h.Type("search"), h.Placeholder("Filter…"), ...h.bindInput(searchField)]),
        h.form([h.Class("create-bar"), ...draft.formAttrs("/submit", () => {})], [
          h.input([h.Type("text"), ...draft.field("title")]),
          h.select([...draft.select("priority")], [
            h.option([h.Value("low")], ["Low"]),
            h.option([h.Value("high")], ["High"]),
          ]),
        ]),
        h.svg([h.Attr("viewBox", "0 0 16 16"), h.Attr("preserveAspectRatio", "xMidYMid meet"), h.Width(12)], [
          h.path([h.Attr("d", "M0 0L16 16"), h.Attr("stroke-width", 2)]),
        ]),
      ]),
    );

    const propsHtml = renderToHtml(() =>
      h.section(
        { class: "page" },
        h.h1("Issues"),
        h.span({ "aria-hidden": false, "data-count": 0 }, () => 0),
        h.button({ type: "button", disabled: true, onClick: () => {} }, "Save"),
        h.input({ checked: true, type: "checkbox", onChange: () => {} }),
        h.input({ readonly: true, value: "ro", type: "text" }),
        h.input({ type: "search", placeholder: "Filter…", bind: searchField }),
        h.form(
          { class: "create-bar", attrs: draft.formAttrs("/submit", () => {}) },
          h.input({ type: "text", attrs: draft.field("title") }),
          h.select(
            { attrs: draft.select("priority") },
            h.option({ value: "low" }, "Low"),
            h.option({ value: "high" }, "High"),
          ),
        ),
        h.svg(
          { viewBox: "0 0 16 16", preserveAspectRatio: "xMidYMid meet", width: 12 },
          h.path({ d: "M0 0L16 16", strokeWidth: 2 }),
        ),
      ),
    );

    expect(propsHtml).toBe(descriptorHtml);

    // Explicit semantic assertions
    expect(propsHtml).toContain('aria-hidden="false"');
    expect(propsHtml).toContain('data-count="0"');
    expect(propsHtml).toContain('<button type="button" disabled>Save</button>');
    expect(propsHtml).toContain('<input type="checkbox" checked>');
    expect(propsHtml).toContain('<input type="text" readonly value="ro">');
    expect(propsHtml).toContain('value="hello &lt;world&gt;"');
    expect(propsHtml).toContain('<option value="high" selected>High</option>');
    expect(propsHtml).toContain('viewBox="0 0 16 16"');
    expect(propsHtml).toContain('preserveAspectRatio="xMidYMid meet"');
    expect(propsHtml).toContain('stroke-width="2"');
    expect(propsHtml).not.toContain("onclick");
    expect(propsHtml).not.toContain("onchange");
    expect(propsHtml).not.toContain("oninput");
    expect(propsHtml).not.toContain("onsubmit");
    expect(propsHtml).not.toContain(" attrs=");
    expect(propsHtml).not.toContain(" bind=");

    // Checkbox bind + h.for props in SSR
    const { stream } = makeStream<{ id: string; title: string }>({
      a: succ({ id: "a", title: "Row <A>" }),
    });
    const listSsr = renderToHtml(() =>
      h.div(
        h.input({ type: "checkbox", bind: boolField }),
        h.input({ type: "text", disabled: false, readonly: false, required: true }),
        h.for(stream, {
          tag: "ul",
          itemTag: "li",
          attrs: { class: "list" },
          itemAttrs: (id) => ({ "data-row": id, class: "row" }),
          render: (item) => h.span(() => item().title),
        }),
      ),
    );
    expect(listSsr).toContain('<input type="checkbox" checked>');
    expect(listSsr).toContain('<input type="text" required>');
    expect(listSsr).not.toContain("disabled");
    expect(listSsr).not.toContain("readonly");
    expect(listSsr).toContain('<ul class="list"><li data-row="a" class="row"><!----><span>Row &lt;A&gt;</span></li></ul>');
  });

  it("hydrates SSR HTML atomically and triggers exactly one handler call per click", () => {
    let clicks = 0;
    const render = () =>
      h.div(
        { class: "hydrated-root" },
        h.button({ id: "h-btn", type: "button", onClick: () => clicks++ }, "Click"),
      );

    const ssrHtml = renderToHtml(render);
    const container = document.createElement("div");
    container.setAttribute("data-uivm-ssr", "true");
    container.innerHTML = ssrHtml;
    document.body.appendChild(container);

    const handle = hydrate(container, render);
    const btn = container.querySelector("#h-btn") as HTMLButtonElement;
    btn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(clicks).toBe(1);

    handle.unmount();
  });
});
