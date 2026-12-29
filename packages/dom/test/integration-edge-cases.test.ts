// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createLoadingBoundary,
  createSignal,
  Loading,
  onCleanup as solidOnCleanup,
} from "solid-js";
import {
  AsyncResult,
  Cause,
  createLiveValue,
  type Delta,
  type Entry,
  type LiveStream,
} from "@doeixd/uivm-core";
import {
  BasicIndex,
  createCollection,
  createMemoryHarness,
  defineView,
  localOnlyCollectionOptions,
  table,
  view,
} from "@doeixd/uivm-planner";
import { createTestApp } from "@doeixd/uivm-planner/testing";
import {
  createFilters,
  createForm,
  fromDrizzle,
} from "@doeixd/uivm-planner/drizzle";
import {
  activeKeyedListCount,
  createAsyncView,
  flush,
  h,
  mount,
  normalizeAttrsInput,
  onCleanup,
  row,
  type AsyncMountedViewLike,
  type WritableField,
} from "../src/index.js";
import { renderToHtml } from "../src/ssr.js";

const wait = (ms = 40) => new Promise((r) => setTimeout(r, ms));

function makeField<T>(initial: T): WritableField<T> & {
  readonly read: () => T;
  readonly write: (v: T) => void;
} {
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

// Structural Drizzle schema fixture (zero drizzle-orm runtime dependency)
function makeCol<V = any, Primary extends boolean = false>(opts: {
  readonly name: string;
  readonly sqlType: "text" | "integer" | "real" | "blob";
  readonly dataType: "string" | "number" | "boolean" | "json" | "date" | "buffer";
  readonly columnType: string;
  readonly primary?: Primary;
  readonly notNull?: boolean;
  readonly hasDefault?: boolean;
  readonly default?: unknown;
  readonly enumValues?: readonly string[];
}) {
  return {
    name: opts.name,
    primary: (opts.primary ?? false) as Primary,
    notNull: opts.notNull ?? false,
    isUnique: false,
    hasDefault: opts.hasDefault ?? opts.default !== undefined,
    ...(opts.default !== undefined ? { default: opts.default } : {}),
    ...(opts.enumValues !== undefined ? { enumValues: opts.enumValues } : {}),
    dataType: opts.dataType,
    columnType: opts.columnType,
    getSQLType: () => opts.sqlType,
    _: { isPrimaryKey: (opts.primary ?? false) as Primary },
  };
}

function makeTable<
  Row extends object,
  Cols extends Record<string, ReturnType<typeof makeCol<any, any>>>,
>(tableName: string, columns: Cols) {
  return {
    [Symbol.for("drizzle:Name")]: tableName,
    [Symbol.for("drizzle:IsDrizzleTable")]: true,
    [Symbol.for("drizzle:Columns")]: columns,
    [Symbol.for("drizzle:SQLiteInlineForeignKeys")]: [],
    _: { name: tableName },
    $inferSelect: {} as Row,
    $inferInsert: {} as Row,
    ...columns,
  };
}

const PRIORITIES = ["low", "medium", "high"] as const;
const STATUSES = ["backlog", "in_progress", "done"] as const;

interface IssueRow {
  id: string;
  title: string;
  priority: (typeof PRIORITIES)[number];
  status: (typeof STATUSES)[number];
  rank: number;
}

function buildMiniModel() {
  const issuesTable = makeTable<IssueRow, any>("issues", {
    id: makeCol<string, true>({
      name: "id",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      primary: true,
      notNull: true,
    }),
    title: makeCol<string>({
      name: "title",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      notNull: true,
    }),
    priority: makeCol<(typeof PRIORITIES)[number]>({
      name: "priority",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      notNull: true,
      default: "medium",
      enumValues: PRIORITIES,
    }),
    status: makeCol<(typeof STATUSES)[number]>({
      name: "status",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      notNull: true,
      default: "backlog",
      enumValues: STATUSES,
    }),
    rank: makeCol<number>({
      name: "rank",
      sqlType: "integer",
      dataType: "number",
      columnType: "SQLiteInteger",
      notNull: true,
      default: 0,
    }),
  });

  return fromDrizzle({ issues: issuesTable }).configure({
    entities: {
      issues: {
        fields: {
          title: { trim: true, minLength: 2, maxLength: 100 },
          priority: { label: "Priority", control: "select" },
          status: { label: "Status", control: "select" },
        },
        publish: {
          read: ["id", "title", "priority", "status", "rank"],
          create: ["title", "priority"],
          patch: ["title", "priority", "status", "rank"],
          filter: ["title", "priority", "status"],
          sort: ["rank", "id"],
        },
      },
    },
  });
}

function extractHtmlIds(html: string): string[] {
  const ids: string[] = [];
  const re = /\bid="([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    ids.push(m[1]!);
  }
  return ids;
}

function makeTrackedMockMountedView<Row extends { id: string }>(initial?: {
  loading?: boolean;
  entries?: Record<string, Entry<Row, unknown>>;
}) {
  let loadingVal = initial?.loading ?? false;
  const entries = new Map<string, Entry<Row, unknown>>(
    Object.entries(initial?.entries ?? {}),
  );
  const loadingListeners = new Set<(v: boolean) => void>();
  const oneListeners = new Set<(v: Entry<Row, unknown> | undefined) => void>();
  const streamListeners = new Set<(deltas: readonly Delta<Row, unknown>[]) => void>();

  const getFirstEntry = (): Entry<Row, unknown> | undefined => {
    const k = [...entries.keys()][0];
    return k !== undefined ? entries.get(k) : undefined;
  };

  const loading = createLiveValue(
    () => loadingVal,
    (l) => {
      loadingListeners.add(l);
      return () => loadingListeners.delete(l);
    },
  );
  const one = createLiveValue(
    () => getFirstEntry(),
    (l) => {
      oneListeners.add(l);
      return () => oneListeners.delete(l);
    },
  );

  const rows: LiveStream<Row, unknown> = {
    keys: () => [...entries.keys()],
    get: (key) => entries.get(key),
    entries: () => entries,
    subscribe: (l) => {
      streamListeners.add(l);
      return () => streamListeners.delete(l);
    },
    dispose() {},
  };

  const view: AsyncMountedViewLike<Row, unknown> = {
    rows,
    one,
    loading,
    values: () => {
      const out: Row[] = [];
      for (const e of entries.values()) {
        if (AsyncResult.isSuccess(e)) out.push(e.value);
      }
      return out;
    },
    first: () => {
      const e = getFirstEntry();
      return e && AsyncResult.isSuccess(e) ? e.value : undefined;
    },
    dispose() {},
  };

  return {
    view,
    listenerCounts: () => ({
      loading: loadingListeners.size,
      one: oneListeners.size,
      stream: streamListeners.size,
      total: loadingListeners.size + oneListeners.size + streamListeners.size,
    }),
    setLoading(next: boolean) {
      loadingVal = next;
      for (const l of [...loadingListeners]) l(next);
    },
    setEntry(key: string, entry: Entry<Row, unknown> | undefined) {
      if (entry === undefined) entries.delete(key);
      else entries.set(key, entry);
      const curOne = getFirstEntry();
      for (const l of [...oneListeners]) l(curOne);
      for (const l of [...streamListeners]) l([]);
    },
  };
}

afterEach(() => {
  document.body.innerHTML = "";
  expect(activeKeyedListCount()).toBe(0);
});

// ===========================================================================
// 1. h props-object + variadic children nasty edge cases
// ===========================================================================

describe("1. h props-object + variadic children edge cases", () => {
  it("does not swallow siblings after leading falsy values (null, false, undefined) or empty/descriptor arrays", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);

    const buildTree = () =>
      h.div(
        h.div(
          { id: "falsy-lead" },
          h.div(null, false, undefined, h.span("A"), h.span("B")),
        ),
        h.div(
          { id: "empty-arr-variadic" },
          h.div([], h.span("A"), h.span("B")),
        ),
        h.div(
          { id: "desc-arr-variadic" },
          h.div([h.Class("x")], h.span("A"), h.span("B"), h.span("C")),
        ),
        h.div(
          { id: "mixed-falsy-desc-arr" },
          h.div([false, null, h.Class("y")], h.span("M1"), h.span("M2")),
        ),
      );

    const handle = mount(container, buildTree);
    expect(container.querySelector("#falsy-lead")!.textContent).toBe("AB");
    expect(container.querySelectorAll("#falsy-lead span").length).toBe(2);

    expect(container.querySelector("#empty-arr-variadic")!.textContent).toBe("AB");
    expect(container.querySelectorAll("#empty-arr-variadic span").length).toBe(2);

    const descEl = container.querySelector("#desc-arr-variadic > div.x")!;
    expect(descEl).toBeTruthy();
    expect(descEl.textContent).toBe("ABC");
    expect(descEl.querySelectorAll("span").length).toBe(3);

    const mixedEl = container.querySelector("#mixed-falsy-desc-arr > div.y")!;
    expect(mixedEl).toBeTruthy();
    expect(mixedEl.textContent).toBe("M1M2");

    handle.unmount();

    // Verify identical SSR output
    const ssrHtml = renderToHtml(buildTree);
    expect(ssrHtml).toContain("<span>A</span><span>B</span>");
    expect(ssrHtml).toContain('<div class="x"><span>A</span><span>B</span><span>C</span></div>');
    expect(ssrHtml).toContain('<div class="y"><span>M1</span><span>M2</span></div>');
  });

  it("selects initial value in h.select in BOTH browser DOM and SSR HTML and updates reactively", () => {
    const [selected, setSelected] = createSignal("b");

    const buildSelect = () =>
      h.select(
        { id: "sel", value: selected },
        h.option({ value: "a" }, "A"),
        h.option({ value: "b" }, "B"),
      );

    // 1. SSR HTML check (both reactive accessor & static value)
    const html = renderToHtml(buildSelect);
    expect(html).toContain('<option value="a">A</option>');
    expect(html).toContain('<option value="b" selected>B</option>');
    const staticHtml = renderToHtml(() =>
      h.select(
        { id: "sel-static", value: "b" },
        h.option({ value: "a" }, "A"),
        h.option({ value: "b" }, "B"),
      ),
    );
    expect(staticHtml).toContain('<option value="b" selected>B</option>');
    expect(staticHtml).toContain('<option value="a">A</option>');

    // 2. Browser DOM check + reactive updates
    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, buildSelect);

    const selectEl = container.querySelector("#sel") as HTMLSelectElement;
    const optA = selectEl.querySelector('option[value="a"]') as HTMLOptionElement;
    const optB = selectEl.querySelector('option[value="b"]') as HTMLOptionElement;

    expect(selectEl.value).toBe("b");
    expect(optB.selected).toBe(true);
    expect(optA.selected).toBe(false);

    setSelected("a");
    flush();
    expect(selectEl.value).toBe("a");
    expect(optA.selected).toBe(true);
    expect(optB.selected).toBe(false);

    setSelected("b");
    flush();
    expect(selectEl.value).toBe("b");
    expect(optB.selected).toBe(true);

    handle.unmount();
  });

  it("composes class prop + attrs:[h.Class(...)] across toggles without dropping base or emitting duplicates", () => {
    const [flag, setFlag] = createSignal(true);
    const container = document.createElement("div");
    document.body.appendChild(container);

    const handle = mount(container, () =>
      h.div(
        h.div({
          id: "composed",
          class: () => ({ active: flag() }),
          attrs: [h.Class("base")],
        }),
        h.div({
          id: "overlap-reactive",
          class: () => ({ base: true, active: flag() }),
          attrs: [h.Class("base")],
        }),
        h.div({
          id: "overlap-static",
          class: "base extra",
          attrs: [h.Class("base")],
        }),
      ),
    );

    const composed = container.querySelector("#composed")!;
    const overlapReactive = container.querySelector("#overlap-reactive")!;
    const overlapStatic = container.querySelector("#overlap-static")!;

    const tokens = (el: Element) => (el.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);

    // flag = true
    expect(tokens(composed)).toEqual(["base", "active"]);
    expect(tokens(overlapReactive)).toEqual(["base", "active"]);
    expect(tokens(overlapStatic)).toEqual(["base", "extra"]);

    // flag = false -> base preserved, active removed, no duplicates
    setFlag(false);
    flush();
    expect(tokens(composed)).toEqual(["base"]);
    expect(tokens(overlapReactive)).toEqual(["base"]);

    // flag = true again -> base + active, no duplicates
    setFlag(true);
    flush();
    expect(tokens(composed)).toEqual(["base", "active"]);
    expect(tokens(overlapReactive)).toEqual(["base", "active"]);

    handle.unmount();
  });

  it("removes undefined reactive style keys cleanly and updates CSS custom properties in DOM and SSR", () => {
    const [flag, setFlag] = createSignal(true);
    const buildStyled = () =>
      h.div({
        id: "styled",
        style: () => ({
          color: flag() ? "red" : undefined,
          backgroundColor: flag() ? "yellow" : null,
          "--accent": flag() ? "blue" : "green",
        }),
      });

    // SSR check
    const ssrHtml = renderToHtml(buildStyled);
    expect(ssrHtml).toContain("color:red");
    expect(ssrHtml).toContain("background-color:yellow");
    expect(ssrHtml).toContain("--accent:blue");

    // DOM reactive check
    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, buildStyled);
    const el = container.querySelector("#styled") as HTMLElement;

    expect(el.style.getPropertyValue("color")).toBe("red");
    expect(el.style.getPropertyValue("background-color")).toBe("yellow");
    expect(el.style.getPropertyValue("--accent")).toBe("blue");

    setFlag(false);
    flush();
    expect(el.style.getPropertyValue("color")).toBe("");
    expect(el.style.getPropertyValue("background-color")).toBe("");
    expect(el.style.getPropertyValue("--accent")).toBe("green");

    setFlag(true);
    flush();
    expect(el.style.getPropertyValue("color")).toBe("red");
    expect(el.style.getPropertyValue("background-color")).toBe("yellow");
    expect(el.style.getPropertyValue("--accent")).toBe("blue");

    handle.unmount();
  });

  it("establishes type & range bounds before value/checked for out-of-order input props in DOM and SSR", () => {
    // Verify descriptor ordering directly
    const rangeDescs = normalizeAttrsInput("input", {
      value: "150",
      min: 0,
      max: 200,
      step: 5,
      type: "range",
    });
    const keys = rangeDescs.map((d) => `${d.kind}:${d.name}`);
    expect(keys.indexOf("attr:type")).toBe(0);
    expect(keys.indexOf("attr:min")).toBeLessThan(keys.indexOf("prop:value"));
    expect(keys.indexOf("attr:max")).toBeLessThan(keys.indexOf("prop:value"));
    expect(keys.indexOf("attr:step")).toBeLessThan(keys.indexOf("prop:value"));

    const buildInputs = () =>
      h.div(
        h.input({ id: "rng", value: "50", min: 0, max: 100, step: 5, type: "range" }),
        h.input({ id: "rng-high", value: "150", min: 0, max: 200, step: 5, type: "range" }),
        h.input({ id: "chk", checked: true, type: "checkbox" }),
      );

    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, buildInputs);

    const rng = container.querySelector("#rng") as HTMLInputElement;
    const rngHigh = container.querySelector("#rng-high") as HTMLInputElement;
    const chk = container.querySelector("#chk") as HTMLInputElement;

    expect(rng.type).toBe("range");
    expect(rng.min).toBe("0");
    expect(rng.max).toBe("100");
    expect(rng.step).toBe("5");
    expect(rng.value).toBe("50");

    // Because max=200 is applied before value=150, value must not be clamped to default 100
    expect(rngHigh.type).toBe("range");
    expect(rngHigh.value).toBe("150");

    expect(chk.type).toBe("checkbox");
    expect(chk.checked).toBe(true);

    handle.unmount();

    const ssrHtml = renderToHtml(buildInputs);
    expect(ssrHtml).toContain('type="range"');
    expect(ssrHtml).toContain('value="50"');
    expect(ssrHtml).toContain('value="150"');
    expect(ssrHtml).toMatch(/<input[^>]*type="checkbox"[^>]*checked/);
  });

  it("preserves SVG namespaceURI, exact case-sensitive viewBox, and kebab stroke-width in BOTH DOM and SSR", () => {
    const buildSvg = () =>
      h.svg(
        {
          viewBox: "0 0 24 24",
          preserveAspectRatio: "xMidYMid meet",
          width: 16,
          height: 16,
        },
        h.path({ d: "M0 0", strokeWidth: 2, strokeLinecap: "round", fill: "none" }),
      );

    // 1. Browser DOM
    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, buildSvg);

    const svgEl = container.querySelector("svg")!;
    const pathEl = svgEl.querySelector("path")!;
    expect(svgEl.namespaceURI).toBe("http://www.w3.org/2000/svg");
    expect(pathEl.namespaceURI).toBe("http://www.w3.org/2000/svg");

    const svgAttrNames = Array.from(svgEl.attributes).map((a) => a.name);
    expect(svgAttrNames).toContain("viewBox");
    expect(svgAttrNames).not.toContain("viewbox");
    expect(svgAttrNames).toContain("preserveAspectRatio");
    expect(svgEl.getAttribute("viewBox")).toBe("0 0 24 24");

    const pathAttrNames = Array.from(pathEl.attributes).map((a) => a.name);
    expect(pathAttrNames).toContain("stroke-width");
    expect(pathAttrNames).not.toContain("strokeWidth");
    expect(pathEl.getAttribute("stroke-width")).toBe("2");
    expect(pathEl.getAttribute("stroke-linecap")).toBe("round");
    expect(pathEl.getAttribute("fill")).toBe("none");

    handle.unmount();

    // 2. SSR HTML
    const ssrHtml = renderToHtml(buildSvg);
    expect(ssrHtml).toContain('viewBox="0 0 24 24"');
    expect(ssrHtml).not.toContain("viewbox=");
    expect(ssrHtml).toContain('preserveAspectRatio="xMidYMid meet"');
    expect(ssrHtml).toContain('stroke-width="2"');
    expect(ssrHtml).not.toContain("strokeWidth=");
    expect(ssrHtml).toContain('stroke-linecap="round"');
    expect(ssrHtml).toContain('fill="none"');
  });

  it("throws clear single-owner conflict diagnostics naming tag and key", () => {
    const strField = makeField("abc");
    const boolField = makeField(false);

    // Duplicate href across props + attrs
    expect(() =>
      h.a({ href: "/a", attrs: [h.Href("/b")] }, "Link"),
    ).toThrow(/href[\s\S]*<a>|<a>[\s\S]*href/i);

    // Duplicate onClick across props + attrs
    expect(() =>
      h.button({ onClick: () => {}, attrs: [h.OnClick(() => {})] }, "Go"),
    ).toThrow(/(click|onClick)[\s\S]*<button>|<button>[\s\S]*(click|onClick)/i);

    // bind + value via attrs
    expect(() =>
      h.input({ bind: strField, attrs: [h.Value("x")] }),
    ).toThrow(/value[\s\S]*<input>|<input>[\s\S]*value/i);

    // bind + onInput via attrs
    expect(() =>
      h.input({ bind: strField, attrs: [h.OnInput(() => {})] }),
    ).toThrow(/input[\s\S]*<input>|<input>[\s\S]*input/i);

    // checkbox bind + checked via attrs
    expect(() =>
      h.input({ type: "checkbox", bind: boolField, attrs: [h.Checked(true)] }),
    ).toThrow(/checked[\s\S]*<input>|<input>[\s\S]*checked/i);

    // style + attrs:[h.Style(...)]
    expect(() =>
      h.div({ style: { color: "red" }, attrs: [h.Style({ color: "blue" })] }),
    ).toThrow(/style[\s\S]*<div>|<div>[\s\S]*style/i);
  });

  it("handles dynamic child text -> node -> text transitions cleanly without orphan nodes", () => {
    const [mode, setMode] = createSignal<"text" | "node" | "back">("text");
    let boldMounts = 0;
    let boldCleanups = 0;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, () =>
      h.div(
        { id: "dyn-host" },
        "before|",
        () => {
          const m = mode();
          if (m === "text") return "hello";
          if (m === "node") {
            boldMounts++;
            return h.b(
              {
                class: "dyn-bold",
                ref: () => () => {
                  boldCleanups++;
                },
              },
              "bold",
            );
          }
          return "back";
        },
        "|after",
      ),
    );

    const host = container.querySelector("#dyn-host")!;
    expect(host.textContent).toBe("before|hello|after");
    expect(host.querySelector("b")).toBeNull();

    // text -> node
    setMode("node");
    flush();
    expect(host.textContent).toBe("before|bold|after");
    expect(host.querySelectorAll("b.dyn-bold").length).toBe(1);
    expect(boldMounts).toBe(1);
    expect(boldCleanups).toBe(0);

    // node -> text ("back")
    setMode("back");
    flush();
    expect(host.textContent).toBe("before|back|after");
    expect(host.querySelector("b")).toBeNull();
    expect(boldCleanups).toBe(1);
    // Exact DOM child count check: "before|" text, comment anchor, "back" text, "|after" text -> 4 nodes, no orphans!
    expect(host.childNodes.length).toBe(4);

    // back -> node -> text again
    setMode("node");
    flush();
    expect(host.querySelectorAll("b.dyn-bold").length).toBe(1);
    expect(boldMounts).toBe(2);

    setMode("text");
    flush();
    expect(host.querySelector("b")).toBeNull();
    expect(host.textContent).toBe("before|hello|after");
    expect(boldCleanups).toBe(2);
    expect(host.childNodes.length).toBe(4);

    handle.unmount();
  });
});

// ===========================================================================
// 2. Control flow (h.for, h.repeat, h.show, h.switch, h.matchTag) + row()
// ===========================================================================

describe("2. Control flow + row() nasty edge cases", () => {
  it("h.show({ when, keyed: true }) handles 0 -> '' -> false -> null -> undefined -> 0 -> 1 with exact cleanup counts", () => {
    const [val, setVal] = createSignal<number | "" | false | null | undefined>(0);
    let truthyMounts = 0;
    let truthyCleanups = 0;
    let fallbackMounts = 0;
    let fallbackCleanups = 0;
    const mountedValues: number[] = [];

    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, () =>
      h.div(
        { id: "show-host" },
        h.show({
          when: val,
          keyed: true,
          render: (n) => {
            truthyMounts++;
            mountedValues.push(n);
            onCleanup(() => truthyCleanups++);
            return h.span({ class: "val" }, `v=${n}`);
          },
          fallback: () => {
            fallbackMounts++;
            onCleanup(() => fallbackCleanups++);
            return h.span({ class: "fb" }, "EMPTY");
          },
        }),
      ),
    );

    const host = container.querySelector("#show-host")!;
    // Initial: 0 mounts!
    expect(host.textContent).toBe("v=0");
    expect(truthyMounts).toBe(1);
    expect(truthyCleanups).toBe(0);
    expect(fallbackMounts).toBe(0);

    // 0 -> "" -> unmounts truthy cleanly, mounts fallback once
    setVal("");
    flush();
    expect(host.textContent).toBe("EMPTY");
    expect(truthyCleanups).toBe(1);
    expect(fallbackMounts).toBe(1);
    expect(fallbackCleanups).toBe(0);

    // "" -> false -> null -> undefined -> stays on fallback without thrashing
    for (const falsy of [false, null, undefined] as const) {
      setVal(falsy);
      flush();
      expect(host.textContent).toBe("EMPTY");
      expect(truthyMounts).toBe(1);
      expect(truthyCleanups).toBe(1);
      expect(fallbackMounts).toBe(1);
      expect(fallbackCleanups).toBe(0);
    }

    // undefined -> 0 -> disposes fallback, remounts truthy with 0
    setVal(0);
    flush();
    expect(host.textContent).toBe("v=0");
    expect(fallbackCleanups).toBe(1);
    expect(truthyMounts).toBe(2);
    expect(truthyCleanups).toBe(1);

    // 0 -> 1 -> keyed remounts once!
    setVal(1);
    flush();
    expect(host.textContent).toBe("v=1");
    expect(truthyMounts).toBe(3);
    expect(truthyCleanups).toBe(2);
    expect(mountedValues).toEqual([0, 0, 1]);

    // 1 -> 1 -> same value does NOT remount
    setVal(1);
    flush();
    expect(truthyMounts).toBe(3);
    expect(truthyCleanups).toBe(2);

    handle.unmount();
    expect(truthyCleanups).toBe(3);
  });

  it("h.for custom-keyed reverses [a,b,c,d] -> [d,c,b,a] preserving focus & DOM node, and cleans up duplicate keys safely", () => {
    const [items, setItems] = createSignal([
      { id: "a", text: "Alpha" },
      { id: "b", text: "Beta" },
      { id: "c", text: "Gamma" },
      { id: "d", text: "Delta" },
    ]);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, () =>
      h.ul(
        { id: "rev-list" },
        h.for(items, {
          keyed: (item) => item.id,
          render: (item, idx) =>
            h.li(
              { "data-id": item().id },
              h.input({ "data-input": item().id, value: () => item().text }),
              h.span({ class: "idx" }, () => `${idx()}:${item().id}`),
            ),
        }),
      ),
    );

    const nodesBefore = new Map(
      ["a", "b", "c", "d"].map((id) => [
        id,
        container.querySelector(`li[data-id="${id}"]`)!,
      ]),
    );
    const inputC = container.querySelector('input[data-input="c"]') as HTMLInputElement;
    inputC.focus();
    expect(document.activeElement).toBe(inputC);

    // Complete reversal [a,b,c,d] -> [d,c,b,a] with brand new object references
    setItems([
      { id: "d", text: "Delta-2" },
      { id: "c", text: "Gamma-2" },
      { id: "b", text: "Beta-2" },
      { id: "a", text: "Alpha-2" },
    ]);
    flush();

    expect(
      Array.from(container.querySelectorAll("#rev-list > li")).map((li) =>
        li.getAttribute("data-id"),
      ),
    ).toEqual(["d", "c", "b", "a"]);

    // Exact DOM nodes preserved for every row + focus preserved on input inside c!
    for (const id of ["a", "b", "c", "d"]) {
      expect(container.querySelector(`li[data-id="${id}"]`)).toBe(nodesBefore.get(id));
    }
    expect(container.querySelector('input[data-input="c"]')).toBe(inputC);
    expect(document.activeElement).toBe(inputC);
    expect(
      Array.from(container.querySelectorAll("#rev-list .idx")).map((el) => el.textContent),
    ).toEqual(["0:d", "1:c", "2:b", "3:a"]);

    handle.unmount();

    // Duplicate-key edge case: clean slot tracking & disposal
    const [dups, setDups] = createSignal([
      { id: "dup", label: "First" },
      { id: "dup", label: "Second" },
      { id: "uniq", label: "Third" },
    ]);
    let dupCleanups = 0;
    const handle2 = mount(container, () =>
      h.ul(
        { id: "dup-list" },
        h.for(dups, {
          keyed: (x) => x.id,
          render: (x) => {
            onCleanup(() => dupCleanups++);
            return h.li(() => x().label);
          },
        }),
      ),
    );

    expect(
      Array.from(container.querySelectorAll("#dup-list > li")).map((li) => li.textContent),
    ).toEqual(["First", "Second", "Third"]);

    // Drop one duplicate -> exactly 1 cleanup
    setDups([
      { id: "dup", label: "First-Kept" },
      { id: "uniq", label: "Third" },
    ]);
    flush();
    expect(dupCleanups).toBe(1);
    expect(
      Array.from(container.querySelectorAll("#dup-list > li")).map((li) => li.textContent),
    ).toEqual(["First-Kept", "Third"]);

    // Empty -> remaining 2 cleaned up
    setDups([]);
    flush();
    expect(dupCleanups).toBe(3);
    expect(container.querySelectorAll("#dup-list > li").length).toBe(0);

    handle2.unmount();
  });

  it("h.for live mode on MountedView with props-object attrs & itemAttrs handles insert, reorder, single-row patch (0 sibling remounts), optimistic rollback (onFailure), recovery to Success, and clean unmount", async () => {
    interface Task {
      id: string;
      title: string;
      rank: number;
    }
    const tasks = table<Task>("live_tasks");
    const tasksView = view("live_tasks_view", {
      from: { tasks },
      query: (q, t) =>
        q
          .from({ task: t.tasks })
          .select(({ task }) => ({ id: task.id, title: task.title, rank: task.rank }))
          .orderBy(({ task }) => task.rank),
    });

    let allowWrites = true;
    const app = createTestApp({
      tables: [tasks],
      views: [tasksView],
      initialData: {
        live_tasks: [
          { id: "t-1", title: "Task One", rank: 10 },
          { id: "t-2", title: "Task Two", rank: 20 },
        ],
      },
      server: {
        authorize: () => allowWrites,
      },
    });

    const mounted = app.client.mount(tasksView);
    await wait(40);

    const [selectedKey, setSelectedKey] = createSignal<string | null>(null);
    const renderCounts = new Map<string, number>();
    let failureCount = 0;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, () =>
      h.for(mounted, {
        tag: "ul",
        itemTag: "li",
        attrs: { class: "live-task-list", "data-kind": "tasks" },
        itemAttrs: (key) => ({
          "data-key": key,
          class: () => ({ row: true, selected: selectedKey() === key }),
          onClick: () => setSelectedKey(key),
        }),
        onFailure: (_cause) => {
          failureCount++;
          return h.span({ class: "row-error" }, "ROLLBACK_FAILURE");
        },
        render: (task, key) => {
          renderCounts.set(key, (renderCounts.get(key) ?? 0) + 1);
          return h.span({ class: "row-title" }, () => task().title);
        },
      }),
    );

    const ul = container.querySelector("ul.live-task-list[data-kind='tasks']")!;
    expect(ul).toBeTruthy();
    expect(renderCounts.get("t-1")).toBe(1);
    expect(renderCounts.get("t-2")).toBe(1);

    // Click item via props-object itemAttrs onClick -> reactive class toggles!
    const li1 = ul.querySelector('li[data-key="t-1"]') as HTMLLIElement;
    const li2 = ul.querySelector('li[data-key="t-2"]') as HTMLLIElement;
    li1.click();
    flush();
    expect(li1.className).toContain("selected");
    expect(li2.className).not.toContain("selected");

    // 1. Insert new row -> mounts only t-3 (0 sibling remounts!)
    await app.client.tx.insert(tasks, { id: "t-3", title: "Task Three", rank: 30 }).settled;
    await wait(40);
    flush();
    expect(renderCounts.get("t-1")).toBe(1);
    expect(renderCounts.get("t-2")).toBe(1);
    expect(renderCounts.get("t-3")).toBe(1);
    expect(
      Array.from(ul.querySelectorAll("li")).map((li) => li.getAttribute("data-key")),
    ).toEqual(["t-1", "t-2", "t-3"]);

    // 2. Reorder: move t-3 to rank 1 -> exact DOM nodes preserved, 0 remounts!
    const li3 = ul.querySelector('li[data-key="t-3"]') as HTMLLIElement;
    await app.client.tx.patch(tasks, "t-3", { rank: 1 }).settled;
    await wait(40);
    flush();
    expect(
      Array.from(ul.querySelectorAll("li")).map((li) => li.getAttribute("data-key")),
    ).toEqual(["t-3", "t-1", "t-2"]);
    expect(ul.querySelector('li[data-key="t-3"]')).toBe(li3);
    expect(ul.querySelector('li[data-key="t-1"]')).toBe(li1);
    expect(renderCounts.get("t-1")).toBe(1);
    expect(renderCounts.get("t-2")).toBe(1);
    expect(renderCounts.get("t-3")).toBe(1);

    // 3. Single-row patch on t-1 -> 0 sibling remounts!
    await app.client.tx.patch(tasks, "t-1", { title: "Task One Patched" }).settled;
    await wait(40);
    flush();
    expect(li1.textContent).toBe("Task One Patched");
    expect(renderCounts.get("t-1")).toBe(1);
    expect(renderCounts.get("t-2")).toBe(1);
    expect(renderCounts.get("t-3")).toBe(1);

    // 4. Optimistic rollback -> reaches onFailure on t-1, siblings untouched!
    allowWrites = false;
    await app.client.tx.patch(tasks, "t-1", { title: "Denied Edit" }).settled.catch(() => {});
    await wait(40);
    flush();
    expect(failureCount).toBe(1);
    expect(li1.querySelector(".row-error")!.textContent).toBe("ROLLBACK_FAILURE");
    expect(li2.textContent).toBe("Task Two");
    expect(renderCounts.get("t-2")).toBe(1);
    expect(renderCounts.get("t-3")).toBe(1);

    // 5. Recovery back to Success!
    allowWrites = true;
    await app.client.tx.patch(tasks, "t-1", { title: "Recovered Task One" }).settled;
    await wait(40);
    flush();
    expect(li1.querySelector(".row-error")).toBeNull();
    expect(li1.textContent).toBe("Recovered Task One");
    expect(renderCounts.get("t-2")).toBe(1);
    expect(renderCounts.get("t-3")).toBe(1);

    // 6. Unmount -> activeKeyedListCount() === 0
    handle.unmount();
    expect(activeKeyedListCount()).toBe(0);

    mounted.dispose();
    app.dispose();
  });

  it("h.for live mode and row() on native TanStack DB Collection handle 0, -1, and '0' without key collisions", () => {
    const coll = createCollection(
      localOnlyCollectionOptions<{ id: string | number; label: string }>({
        id: "edge-mixed-keys",
        getKey: (r) => r.id,
        autoIndex: "eager",
        defaultIndexType: BasicIndex,
      }),
    );
    coll.insert({ id: 0, label: "NumZero" });
    coll.insert({ id: -1, label: "NegOne" });
    coll.insert({ id: "0", label: "StrZero" });

    const seenKeys: Array<{ value: string | number; type: string }> = [];
    const renderCountByTag = new Map<string, number>();

    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, () => {
      const numZeroLens = row(coll, 0);
      const negOneLens = row(coll, -1);
      const strZeroLens = row(coll, "0");

      return h.div(
        h.for(coll, {
          tag: "ul",
          itemTag: "li",
          attrs: { id: "mixed-list" },
          itemAttrs: (k) => ({
            "data-key-tag": `${typeof k}:${String(k)}`,
          }),
          render: (item, key) => {
            const tag = `${typeof key}:${String(key)}`;
            seenKeys.push({ value: key, type: typeof key });
            renderCountByTag.set(tag, (renderCountByTag.get(tag) ?? 0) + 1);
            return h.span(() => `${typeof key}:${String(key)}=${item().label}`);
          },
        }),
        h.span({ id: "lens-num0" }, () => numZeroLens()?.label ?? "MISSING"),
        h.span({ id: "lens-neg1" }, () => negOneLens()?.label ?? "MISSING"),
        h.span({ id: "lens-str0" }, () => strZeroLens()?.label ?? "MISSING"),
      );
    });

    try {
      expect(seenKeys).toHaveLength(3);
      expect(seenKeys).toContainEqual({ value: 0, type: "number" });
      expect(seenKeys).toContainEqual({ value: -1, type: "number" });
      expect(seenKeys).toContainEqual({ value: "0", type: "string" });
      expect(container.querySelectorAll("#mixed-list > li").length).toBe(3);
      expect(container.querySelector('[data-key-tag="number:0"]')!.textContent).toBe(
        "number:0=NumZero",
      );
      expect(container.querySelector('[data-key-tag="number:-1"]')!.textContent).toBe(
        "number:-1=NegOne",
      );
      expect(container.querySelector('[data-key-tag="string:0"]')!.textContent).toBe(
        "string:0=StrZero",
      );
      expect(container.querySelector("#lens-num0")!.textContent).toBe("NumZero");
      expect(container.querySelector("#lens-neg1")!.textContent).toBe("NegOne");
      expect(container.querySelector("#lens-str0")!.textContent).toBe("StrZero");

      // Mutate numeric 0 -> string "0" and -1 untouched, 0 sibling remounts!
      coll.update(0, (d) => {
        d.label = "NumZero-V2";
      });
      flush();
      expect(container.querySelector('[data-key-tag="number:0"]')!.textContent).toBe(
        "number:0=NumZero-V2",
      );
      expect(container.querySelector('[data-key-tag="string:0"]')!.textContent).toBe(
        "string:0=StrZero",
      );
      expect(container.querySelector("#lens-num0")!.textContent).toBe("NumZero-V2");
      expect(container.querySelector("#lens-str0")!.textContent).toBe("StrZero");

      // Mutate string "0" -> numeric 0 untouched!
      coll.update("0", (d) => {
        d.label = "StrZero-V2";
      });
      flush();
      expect(container.querySelector('[data-key-tag="string:0"]')!.textContent).toBe(
        "string:0=StrZero-V2",
      );
      expect(container.querySelector('[data-key-tag="number:0"]')!.textContent).toBe(
        "number:0=NumZero-V2",
      );
      expect(container.querySelector("#lens-str0")!.textContent).toBe("StrZero-V2");
      expect(container.querySelector("#lens-num0")!.textContent).toBe("NumZero-V2");

      // Mutate -1 -> independent
      coll.update(-1, (d) => {
        d.label = "NegOne-V2";
      });
      flush();
      expect(container.querySelector('[data-key-tag="number:-1"]')!.textContent).toBe(
        "number:-1=NegOne-V2",
      );
      expect(container.querySelector("#lens-neg1")!.textContent).toBe("NegOne-V2");

      expect(renderCountByTag.get("number:0")).toBe(1);
      expect(renderCountByTag.get("number:-1")).toBe(1);
      expect(renderCountByTag.get("string:0")).toBe(1);
    } finally {
      handle.unmount();
      void coll.cleanup();
    }
  });

  it("h.switch ordered h.match updates branch 1 reactively in place on v1 -> v2 without remounting and never calls branch 2 predicate", () => {
    const [firstVal, setFirstVal] = createSignal<{ name: string } | null>({ name: "v1" });
    const [secondVal] = createSignal<string | null>("fallback-hit");

    let branch1Mounts = 0;
    let branch1Cleanups = 0;
    let branch2PredicateCalls = 0;
    let branch2Mounts = 0;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, () =>
      h.div(
        { id: "sw-host" },
        h.switch(
          [
            h.match(firstVal, (v) => {
              branch1Mounts++;
              onCleanup(() => branch1Cleanups++);
              return h.span({ id: "b1" }, () => `B1:${v().name}`);
            }),
            h.match(
              () => {
                branch2PredicateCalls++;
                return secondVal();
              },
              (v) => {
                branch2Mounts++;
                return h.span({ id: "b2" }, () => `B2:${v()}`);
              },
            ),
          ],
          () => h.span({ id: "fb" }, "NONE"),
        ),
      ),
    );

    const b1Node = container.querySelector("#b1")!;
    expect(b1Node.textContent).toBe("B1:v1");
    expect(branch1Mounts).toBe(1);
    expect(branch2PredicateCalls).toBe(0);
    expect(branch2Mounts).toBe(0);

    // Different truthy object on SAME branch 1: NO remount, reactive text update, branch 2 predicate STILL 0!
    setFirstVal({ name: "v2" });
    flush();
    expect(container.querySelector("#b1")).toBe(b1Node);
    expect(b1Node.textContent).toBe("B1:v2");
    expect(branch1Mounts).toBe(1);
    expect(branch1Cleanups).toBe(0);
    expect(branch2PredicateCalls).toBe(0);
    expect(branch2Mounts).toBe(0);

    // Now clear branch 1 -> branch 1 cleans up, branch 2 predicate runs and mounts!
    setFirstVal(null);
    flush();
    expect(branch1Cleanups).toBe(1);
    expect(branch2PredicateCalls).toBe(1);
    expect(branch2Mounts).toBe(1);
    expect(container.querySelector("#b2")!.textContent).toBe("B2:fallback-hit");

    handle.unmount();
  });

  it("h.matchTag handles fallback on unknown/omitted tags and runs cleanups across tag transitions", () => {
    type State =
      | { readonly _tag: "Ready"; readonly label: string }
      | { readonly _tag: "Omitted"; readonly code: number }
      | { readonly _tag: "UnknownExtra"; readonly info: string };

    const [state, setState] = createSignal<State>({ _tag: "Ready", label: "one" });
    let readyMounts = 0;
    let readyCleanups = 0;
    let fallbackMounts = 0;
    let fallbackCleanups = 0;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, () =>
      h.div(
        { id: "mt-host" },
        h.matchTag(
          state,
          {
            Ready: (s) => {
              readyMounts++;
              onCleanup(() => readyCleanups++);
              return h.span({ class: "ready" }, () => `R:${s().label}`);
            },
          },
          (s) => {
            fallbackMounts++;
            onCleanup(() => fallbackCleanups++);
            return h.span({ class: "fb" }, () => `FB:${s()._tag}`);
          },
        ),
      ),
    );

    const readyEl = container.querySelector(".ready")!;
    expect(readyEl.textContent).toBe("R:one");
    expect(readyMounts).toBe(1);

    // Same tag update -> retains node, updates text reactively
    setState({ _tag: "Ready", label: "two" });
    flush();
    expect(container.querySelector(".ready")).toBe(readyEl);
    expect(readyEl.textContent).toBe("R:two");
    expect(readyMounts).toBe(1);
    expect(readyCleanups).toBe(0);

    // Transition to omitted handler tag -> Ready cleans up, fallback mounts
    setState({ _tag: "Omitted", code: 42 });
    flush();
    expect(readyCleanups).toBe(1);
    expect(fallbackMounts).toBe(1);
    expect(container.querySelector(".fb")!.textContent).toBe("FB:Omitted");

    // Transition to another unknown tag -> previous fallback cleans up, mounts new fallback
    setState({ _tag: "UnknownExtra", info: "x" });
    flush();
    expect(fallbackCleanups).toBe(1);
    expect(fallbackMounts).toBe(2);
    expect(container.querySelector(".fb")!.textContent).toBe("FB:UnknownExtra");

    // Transition back to Ready -> fallback cleans up
    setState({ _tag: "Ready", label: "back" });
    flush();
    expect(fallbackCleanups).toBe(2);
    expect(readyMounts).toBe(2);
    expect(container.querySelector(".ready")!.textContent).toBe("R:back");

    handle.unmount();
    expect(readyCleanups).toBe(2);

    // Without fallback: unknown tag cleanly unmounts previous branch without throwing
    const [stateNoFb, setStateNoFb] = createSignal<State>({ _tag: "Ready", label: "only" });
    let noFbCleanups = 0;
    const handleNoFb = mount(container, () =>
      h.div(
        { id: "mt-nofb" },
        h.matchTag(
          stateNoFb as any,
          {
            Ready: (s: any) => {
              onCleanup(() => noFbCleanups++);
              return h.span({ class: "r-only" }, () => s().label);
            },
          } as any,
        ),
      ),
    );
    expect(container.querySelector("#mt-nofb .r-only")!.textContent).toBe("only");
    setStateNoFb({ _tag: "UnknownExtra", info: "z" });
    flush();
    expect(noFbCleanups).toBe(1);
    expect(container.querySelector("#mt-nofb .r-only")).toBeNull();
    handleNoFb.unmount();
  });
});

// ===========================================================================
// 3. Full SSR -> Client Hydration integration
// ===========================================================================

describe("3. Full SSR -> Client Hydration integration", () => {
  it("renders a full mini-screen via renderToHtml with zero duplicate IDs and zero inline handlers, hydrates via mount(container, app), and handles events with 1 click = 1 mutation", async () => {
    const model = buildMiniModel();
    const issueFormDef = model.form("issues", {
      name: "miniIssue",
      mode: "create",
      fields: {
        title: { label: "Issue Title", placeholder: "Enter title" },
        priority: true,
      },
    });
    const issueFiltersDef = model.filters("issues", {
      search: { fields: ["title"], urlKey: "q", placeholder: "Search…" },
      priority: { all: true },
    });

    const submittedA: any[] = [];
    const submittedB: any[] = [];
    const formA = createForm(issueFormDef, {
      initial: { title: "Alpha Bug", priority: "high" },
      submit: async ({ input }) => {
        submittedA.push(input);
        return { ok: true };
      },
    });
    const formB = createForm(issueFormDef, {
      initial: { title: "Beta Task", priority: "low" },
      submit: async ({ input }) => {
        submittedB.push(input);
        return { ok: true };
      },
    });
    const filters = createFilters(issueFiltersDef);

    // Live UIVM MountedView
    const liveTable = table<{ id: string; title: string }>("ssr_live_items");
    const liveView = view("ssr_live_view", {
      from: { liveTable },
      query: (q, t) =>
        q
          .from({ item: t.liveTable })
          .select(({ item }) => ({ id: item.id, title: item.title }))
          .orderBy(({ item }) => item.id),
    });
    const testApp = createTestApp({
      tables: [liveTable],
      views: [liveView],
      initialData: {
        ssr_live_items: [
          { id: "r-1", title: "Server Row 1" },
          { id: "r-2", title: "Server Row 2" },
        ],
      },
    });
    const mounted = testApp.client.mount(liveView);
    await wait(40);

    // Native TanStack DB Collection with numeric key 0
    const metaColl = createCollection(
      localOnlyCollectionOptions<{ id: number; name: string }>({
        id: "ssr-meta-coll",
        getKey: (r) => r.id,
        autoIndex: "eager",
        defaultIndexType: BasicIndex,
      }),
    );
    metaColl.insert({ id: 0, name: "Workspace Zero" });

    // Local signals for interactive controls
    const [clickMutations, setClickMutations] = createSignal(0);
    const [badgeCount] = createSignal<number | null>(0);
    const [tags] = createSignal(["ux", "perf"]);
    const [banner] = createSignal<{ _tag: "Info"; msg: string } | { _tag: "Warn"; msg: string }>({
      _tag: "Info",
      msg: "All systems go",
    });

    const renderScreen = () => {
      const zeroRow = row(metaColl, 0);
      return h.div(
        { id: "mini-screen", class: "screen" },
        // Props-object + attrs bridge button
        h.button(
          {
            id: "action-btn",
            type: "button",
            class: () => ({ clicked: clickMutations() > 0 }),
            attrs: [h.Class("btn-base"), h.DataAction("increment")],
            onClick: () => setClickMutations((n) => n + 1),
          },
          () => `Clicks:${clickMutations()}`,
        ),
        // Two copies of h.formFor on the same page
        h.section({ id: "forms-section" }, h.formFor(formA, { submitLabel: "Save A" }), h.formFor(formB, { submitLabel: "Save B" })),
        // Filter bar
        h.filterBar(filters, { resetLabel: "Reset" }),
        // Live UIVM view h.for (disposeStream: false so mounted survives SSR unmount for client hydration)
        h.for(mounted, {
          tag: "ul",
          itemTag: "li",
          disposeStream: false,
          attrs: { id: "live-rows" },
          itemAttrs: (k) => ({ "data-live-id": k }),
          render: (item) => h.span(() => item().title),
        }),
        // Array h.for
        h.ul(
          { id: "tag-list" },
          h.for(tags, (t, idx) => h.li(() => `${idx()}:${t}`)),
        ),
        // h.repeat
        h.div(
          { id: "stars" },
          h.repeat(3, (i) => h.span({ class: "star" }, `S${i}`)),
        ),
        // Keyed h.show with numeric 0
        h.div(
          { id: "badge-box" },
          h.show({
            when: badgeCount,
            keyed: true,
            render: (n) => h.span({ class: "badge" }, `Count:${n}`),
          }),
        ),
        // Ordered h.switch
        h.div(
          { id: "switch-box" },
          h.switch([
            h.match(() => (clickMutations() === 0 ? "idle" : false), (v) => h.span(() => `Mode:${v()}`)),
            h.match(() => "active", (v) => h.span(() => `Mode:${v()}`)),
          ]),
        ),
        // h.matchTag
        h.div(
          { id: "tag-box" },
          h.matchTag(banner, {
            Info: (b) => h.span({ class: "info" }, () => b().msg),
            Warn: (b) => h.span({ class: "warn" }, () => b().msg),
          }),
        ),
        // row(coll, 0)
        h.div({ id: "zero-row" }, () => zeroRow()?.name ?? "NONE"),
      );
    };

    // 1. Render SSR HTML
    const ssrHtml = renderToHtml(renderScreen);

    // Verify ZERO duplicate IDs across entire page (including both forms + filterBar!)
    const ssrIds = extractHtmlIds(ssrHtml);
    expect(ssrIds.length).toBeGreaterThan(6);
    expect(new Set(ssrIds).size).toBe(ssrIds.length);

    // Verify ZERO inline event handler attributes
    expect(ssrHtml).not.toMatch(/\bon(?:click|input|change|submit|blur|focus|keydown|keyup)\s*=/i);

    // Verify complete semantic SSR HTML for every integrated feature
    expect(ssrHtml).toContain('data-action="increment"');
    expect(ssrHtml).toContain('class="btn-base"');
    expect(ssrHtml).toContain("Clicks:0");
    expect(ssrHtml).toContain('value="Alpha Bug"');
    expect(ssrHtml).toContain('value="Beta Task"');
    expect(ssrHtml).toContain('role="search"');
    expect(ssrHtml).toContain("Server Row 1");
    expect(ssrHtml).toContain("Server Row 2");
    expect(ssrHtml).toContain("0:ux");
    expect(ssrHtml).toContain("1:perf");
    expect(ssrHtml).toContain("S0");
    expect(ssrHtml).toContain("S2");
    expect(ssrHtml).toContain("Count:0");
    expect(ssrHtml).toContain("Mode:idle");
    expect(ssrHtml).toContain("All systems go");
    expect(ssrHtml).toContain("Workspace Zero");

    // 2. Inject SSR HTML into container with data-uivm-ssr="true" and hydrate via mount(container, app)
    const container = document.createElement("div");
    container.setAttribute("data-uivm-ssr", "true");
    container.innerHTML = ssrHtml;
    document.body.appendChild(container);

    const handle = mount(container, renderScreen);
    expect(container.hasAttribute("data-uivm-ssr")).toBe(false);

    // Verify zero duplicate IDs in hydrated DOM
    const domIds = Array.from(container.querySelectorAll("[id]")).map((el) => el.id);
    expect(new Set(domIds).size).toBe(domIds.length);

    // 3. Interactive click: 1 click = EXACTLY 1 mutation (no double firing!)
    const btn = container.querySelector("#action-btn") as HTMLButtonElement;
    expect(btn.textContent).toBe("Clicks:0");
    btn.click();
    flush();
    expect(clickMutations()).toBe(1);
    expect(btn.textContent).toBe("Clicks:1");
    expect(btn.className).toContain("btn-base");
    expect(btn.className).toContain("clicked");
    expect(container.querySelector("#switch-box")!.textContent).toBe("Mode:active");

    // 4. Filter bar input updates live
    const searchInput = container.querySelector('input[type="search"]') as HTMLInputElement;
    searchInput.value = "alpha";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    expect(filters.search.value()).toBe("alpha");

    // 5. Form submit: 1 submit = 1 handler invocation
    const formElA = container.querySelector(`form#${formA.id}`) as HTMLFormElement;
    formElA.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    flush();
    expect(submittedA.length).toBe(1);
    expect(submittedB.length).toBe(0);

    // 6. Live UIVM view & native collection row(coll, 0) react post-hydration
    await testApp.client.tx.patch(liveTable, "r-1", { title: "Server Row 1 Live" }).settled;
    await wait(40);
    flush();
    expect(container.querySelector('[data-live-id="r-1"]')!.textContent).toBe("Server Row 1 Live");

    metaColl.update(0, (d) => {
      d.name = "Workspace Zero Live";
    });
    flush();
    expect(container.querySelector("#zero-row")!.textContent).toBe("Workspace Zero Live");

    // 7. Unmount cleanly & also verify explicit `{ replace: true }` hydration path
    handle.unmount();
    expect(activeKeyedListCount()).toBe(0);

    container.innerHTML = ssrHtml;
    const handleExplicit = mount(container, renderScreen, { replace: true });
    const btn2 = container.querySelector("#action-btn") as HTMLButtonElement;
    btn2.click();
    flush();
    expect(clickMutations()).toBe(2);
    handleExplicit.unmount();
    expect(activeKeyedListCount()).toBe(0);

    formA.dispose();
    formB.dispose();
    filters.dispose();
    mounted.dispose();
    testApp.dispose();
    void metaColl.cleanup();
  });

  it("produces zero duplicate field IDs (including label[for] and aria-describedby error IDs) when rendering h.formFor with explicit distinct id options on the same form", async () => {
    const model = buildMiniModel();
    const def = model.form("issues", {
      name: "dupCheckForm",
      mode: "create",
      fields: ["title", "priority"],
    });
    const form = createForm(def);

    const html = renderToHtml(() =>
      h.div(
        h.formFor(form, { id: "copy-one" }),
        h.formFor(form, { id: "copy-two" }),
      ),
    );
    const ids = extractHtmlIds(html);
    expect(new Set(ids).size).toBe(ids.length);
    expect(html).toContain('for="copy-one-title"');
    expect(html).toContain('id="copy-one-title"');
    expect(html).toContain('for="copy-two-title"');
    expect(html).toContain('id="copy-two-title"');

    // Also verify live DOM validation wires distinct error IDs & aria-describedby per copy
    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, () =>
      h.div(
        h.formFor(form, { id: "copy-one" }),
        h.formFor(form, { id: "copy-two" }),
      ),
    );
    const formOne = container.querySelector("form#copy-one") as HTMLFormElement;
    formOne.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    flush();

    const domIds = Array.from(container.querySelectorAll("[id]")).map((el) => el.id);
    expect(new Set(domIds).size).toBe(domIds.length);
    expect(container.querySelector("#copy-one-title")!.getAttribute("aria-describedby")).toBe(
      "copy-one-title-error",
    );
    expect(container.querySelector("#copy-two-title")!.getAttribute("aria-describedby")).toBe(
      "copy-two-title-error",
    );
    expect(container.querySelector("#copy-one-title-error[role='alert']")).toBeTruthy();
    expect(container.querySelector("#copy-two-title-error[role='alert']")).toBeTruthy();

    handle.unmount();
    form.dispose();
  });
});

// ===========================================================================
// 4. createAsyncView edge cases
// ===========================================================================

describe("4. createAsyncView edge cases", () => {
  it("unmounting while loading() === true (cold cut) leaves 0 leaked listeners and 0 unhandled rejections", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    try {
      const mock = makeTrackedMockMountedView<{ id: string; title: string }>({ loading: true });
      const asyncOne = createAsyncView(mock.view);
      const asyncList = createAsyncView(mock.view, { mode: "list" });

      const container = document.createElement("div");
      document.body.appendChild(container);
      const handle = mount(container, () => {
        const oneBoundary = createLoadingBoundary(
          () => asyncOne().title,
          () => "COLD_LOADING_ONE",
        );
        const listBoundary = Loading({
          fallback: "COLD_LOADING_LIST",
          get children() {
            return asyncList().map((r) => r.title).join(",");
          },
        }) as () => string;
        return h.div(
          h.span({ id: "one" }, () => oneBoundary()),
          h.span({ id: "list" }, () => listBoundary()),
        );
      });

      expect(container.querySelector("#one")!.textContent).toBe("COLD_LOADING_ONE");
      expect(container.querySelector("#list")!.textContent).toBe("COLD_LOADING_LIST");
      expect(mock.listenerCounts().total).toBeGreaterThan(0);

      // Unmount while STILL loading === true!
      handle.unmount();

      // Drain bridge cleanup microtasks
      await Promise.resolve();
      await wait(10);

      expect(mock.listenerCounts()).toEqual({
        loading: 0,
        one: 0,
        stream: 0,
        total: 0,
      });

      // Late resolution after unmount must not throw or trigger unhandled rejections
      mock.setLoading(false);
      mock.setEntry(
        "i-1",
        AsyncResult.success({ id: "i-1", title: "Late Arrival" }, { waiting: false }),
      );
      await wait(10);

      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("optimistic waiting: true edit on an already-loaded createAsyncView NEVER triggers <Loading> fallback or re-suspends", async () => {
    const items = table<{ id: string; title: string }>("opt_items");
    const itemsView = defineView("opt_items_view", { items }, (q, t) =>
      q.from({ item: t.items }),
    );
    const harness = createMemoryHarness({
      tables: [items],
      views: [itemsView],
      initialData: {
        opt_items: [{ id: "o-1", title: "Initial Confirmed" }],
      },
    });

    const mounted = harness.client.mount(itemsView);
    const oneView = createAsyncView(mounted);
    const listView = createAsyncView(mounted, { mode: "list" });
    await harness.flush();

    let fallbackOneCount = 0;
    let fallbackListCount = 0;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, () => {
      const b1 = createLoadingBoundary(
        () => oneView().title,
        () => {
          fallbackOneCount++;
          return "SUSPENDED_ONE";
        },
      );
      const b2 = createLoadingBoundary(
        () => listView().map((r) => r.title).join(","),
        () => {
          fallbackListCount++;
          return "SUSPENDED_LIST";
        },
      );
      return h.div(
        h.span({ id: "b1" }, () => b1()),
        h.span({ id: "b2" }, () => b2()),
      );
    });

    expect(container.querySelector("#b1")!.textContent).toBe("Initial Confirmed");
    expect(container.querySelector("#b2")!.textContent).toBe("Initial Confirmed");
    expect(fallbackOneCount).toBe(0);
    expect(fallbackListCount).toBe(0);

    // Fire multiple in-flight optimistic edits (`waiting: true`) before server ack!
    const tx1 = harness.client.tx.patch(items, "o-1", { title: "Optimistic 1" });
    flush();
    expect(oneView.loading()).toBe(false);
    expect(oneView.ready()).toBe(true);
    expect(listView.loading()).toBe(false);
    expect(container.querySelector("#b1")!.textContent).toBe("Optimistic 1");
    expect(container.querySelector("#b2")!.textContent).toBe("Optimistic 1");
    expect(fallbackOneCount).toBe(0);
    expect(fallbackListCount).toBe(0);

    const tx2 = harness.client.tx.patch(items, "o-1", { title: "Optimistic 2" });
    flush();
    expect(container.querySelector("#b1")!.textContent).toBe("Optimistic 2");
    expect(container.querySelector("#b2")!.textContent).toBe("Optimistic 2");
    expect(fallbackOneCount).toBe(0);
    expect(fallbackListCount).toBe(0);

    await harness.flush();
    await Promise.all([tx1.settled, tx2.settled]);
    flush();
    expect(container.querySelector("#b1")!.textContent).toBe("Optimistic 2");
    expect(fallbackOneCount).toBe(0);
    expect(fallbackListCount).toBe(0);

    handle.unmount();
    mounted.dispose();
    harness.client.dispose();
  });

  it("shares exactly 1 server subscription across multiple independent createAsyncView(mounted) consumers", async () => {
    const items = table<{ id: string; title: string }>("shared_items");
    const itemsView = defineView("shared_items_view", { items }, (q, t) =>
      q.from({ item: t.items }),
    );
    const harness = createMemoryHarness({
      tables: [items],
      views: [itemsView],
      initialData: {
        shared_items: [{ id: "s-1", title: "Shared Row" }],
      },
    });

    const mounted = harness.client.mount(itemsView);
    const c1 = createAsyncView(mounted);
    const c2 = createAsyncView(mounted, { suspend: false });
    const c3 = createAsyncView(mounted, { mode: "list" });
    const c4 = createAsyncView(mounted, { mode: "list", suspend: false });

    await harness.flush();
    expect(harness.client.status().activeCuts).toBe(1);
    expect(harness.server.stats().subscribeCount).toBe(1);

    const containerA = document.createElement("div");
    const containerB = document.createElement("div");
    document.body.append(containerA, containerB);

    let cleanupCount = 0;
    const hA = mount(containerA, () => {
      solidOnCleanup(() => cleanupCount++);
      return h.div(
        h.span({ class: "c1" }, () => c1().title),
        h.span({ class: "c2" }, () => c2()?.title ?? ""),
      );
    });
    const hB = mount(containerB, () =>
      h.div(
        h.span({ class: "c3" }, () => String(c3().length)),
        h.span({ class: "c4" }, () => c4().map((r) => r.title).join(",")),
      ),
    );

    expect(containerA.querySelector(".c1")!.textContent).toBe("Shared Row");
    expect(containerA.querySelector(".c2")!.textContent).toBe("Shared Row");
    expect(containerB.querySelector(".c3")!.textContent).toBe("1");
    expect(containerB.querySelector(".c4")!.textContent).toBe("Shared Row");
    expect(harness.client.status().activeCuts).toBe(1);
    expect(harness.server.stats().subscribeCount).toBe(1);

    // Unmounting one consumer keeps the single shared subscription alive for the other!
    hA.unmount();
    expect(cleanupCount).toBe(1);
    const tx = harness.client.tx.patch(items, "s-1", { title: "Shared Row Updated" });
    await harness.flush();
    await tx.settled;
    flush();

    expect(containerB.querySelector(".c4")!.textContent).toBe("Shared Row Updated");
    expect(harness.client.status().activeCuts).toBe(1);
    expect(harness.server.stats().subscribeCount).toBe(1);

    hB.unmount();
    mounted.dispose();
    harness.client.dispose();
  });
});

// ===========================================================================
// 5. Bundle purity guard
// ===========================================================================

describe("5. Bundle purity guard", () => {
  it("compiled packages/dom/dist/index.js and forms-and-async.js contain ZERO imports from @tanstack/db or @doeixd/uivm-planner", () => {
    const files = [
      resolve(process.cwd(), "packages/dom/dist/index.js"),
      resolve(process.cwd(), "packages/dom/dist/forms-and-async.js"),
      resolve(process.cwd(), "packages/dom/dist/ssr.js"),
    ];
    for (const file of files) {
      const src = readFileSync(file, "utf8");
      expect(src).not.toMatch(/from\s+["']@tanstack\/db/);
      expect(src).not.toMatch(/import\s*\(\s*["']@tanstack\/db/);
      expect(src).not.toMatch(/import\s+["']@tanstack\/db/);
      expect(src).not.toMatch(/from\s+["']@doeixd\/uivm-planner/);
      expect(src).not.toMatch(/import\s*\(\s*["']@doeixd\/uivm-planner/);
      expect(src).not.toMatch(/import\s+["']@doeixd\/uivm-planner/);
    }
  });
});
