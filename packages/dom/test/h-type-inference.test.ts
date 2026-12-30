// @vitest-environment happy-dom
import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import { createSignal, type Accessor } from "solid-js";
import {
  AsyncResult,
  clock,
  type Cause,
  type Delta,
  type Entry,
  type IvmNotFoundError,
  type LiveStream,
} from "@doeixd/uivm-core";
import {
  activeKeyedListCount,
  Component,
  createDevtoolsRecorder,
  defineComponent,
  flush,
  getNodeAttribution,
  getTemplateGeneration,
  h,
  mount,
  row,
  Template,
  withDevtools,
  type CollectionLike,
  type ComponentClassBase,
  type ComponentClassInstance,
  type CompiledTemplate,
  type DefinedComponent,
  type Html,
  type RowLens,
  type TargetedEvent,
} from "../src/index.js";

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

interface IssueRow {
  readonly id: string;
  readonly title: string;
  readonly priority: number;
}

interface MountedViewLike<Row> {
  readonly cutId: string;
  readonly rows: LiveStream<Row>;
  values(): readonly Row[];
}

interface MountedDerivedViewLike<OutRow, BaseRow = OutRow> extends MountedViewLike<OutRow> {
  readonly parent: MountedViewLike<BaseRow>;
}

function makeStream<A, E = unknown>(initial: Record<string, Entry<A, E>> = {}) {
  const entries = new Map<string, Entry<A, E>>(Object.entries(initial));
  const listeners = new Set<(deltas: readonly Delta<A, E>[]) => void>();
  const stream: LiveStream<A, E> & {
    emit(deltas: readonly Delta<A, E>[]): void;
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
        if (d.weight === 1) entries.set(key, d.value as Entry<A, E>);
        else entries.delete(key);
      }
      for (const l of [...listeners]) l(deltas);
    },
    dispose() {
      entries.clear();
    },
  };
  return stream;
}

const succ = <A, E = unknown>(value: A): Entry<A, E> =>
  AsyncResult.success(value, { waiting: false }) as Entry<A, E>;

afterEach(() => {
  document.body.innerHTML = "";
  expect(activeKeyedListCount()).toBe(0);
});

// ---------------------------------------------------------------------------
// 1. Per-tag DOM element return types, typed ref, and event currentTarget
// ---------------------------------------------------------------------------

describe("h.* per-tag return types, ref, events, and HTML/ARIA autocomplete", () => {
  it("infers exact HTML & SVG element return types across tags", () => {
    const inputEl = h.input({ type: "search", placeholder: "Find..." });
    const buttonEl = h.button({ type: "submit" }, "Go");
    const formEl = h.form({ method: "post", action: "/save" });
    const anchorEl = h.a({ href: "https://example.com", target: "_blank" }, "Docs");
    const selectEl = h.select(h.option({ value: "a" }, "A"));
    const textareaEl = h.textarea({ rows: 4, wrap: "soft" });
    const canvasEl = h.canvas({ width: 320, height: 240 });
    const dialogEl = h.dialog({ open: true }, "Modal");
    const imgEl = h.img({ src: "/logo.png", alt: "Logo", loading: "lazy" });
    const svgEl = h.svg({ viewBox: "0 0 24 24" }, h.path({ d: "M0 0L10 10" }));
    const pathEl = h.path({ d: "M0 0L5 5", strokeLinecap: "round" });
    const circleEl = h.circle({ cx: 12, cy: 12, r: 6 });

    expectTypeOf(inputEl).toEqualTypeOf<HTMLInputElement>();
    expectTypeOf(buttonEl).toEqualTypeOf<HTMLButtonElement>();
    expectTypeOf(formEl).toEqualTypeOf<HTMLFormElement>();
    expectTypeOf(anchorEl).toEqualTypeOf<HTMLAnchorElement>();
    expectTypeOf(selectEl).toEqualTypeOf<HTMLSelectElement>();
    expectTypeOf(textareaEl).toEqualTypeOf<HTMLTextAreaElement>();
    expectTypeOf(canvasEl).toEqualTypeOf<HTMLCanvasElement>();
    expectTypeOf(dialogEl).toEqualTypeOf<HTMLDialogElement>();
    expectTypeOf(imgEl).toEqualTypeOf<HTMLImageElement>();
    expectTypeOf(svgEl).toEqualTypeOf<SVGSVGElement>();
    expectTypeOf(pathEl).toEqualTypeOf<SVGPathElement>();
    expectTypeOf(circleEl).toEqualTypeOf<SVGCircleElement>();

    expect(inputEl.tagName).toBe("INPUT");
    expect(buttonEl.tagName).toBe("BUTTON");
    expect(svgEl.namespaceURI).toBe("http://www.w3.org/2000/svg");
    expect(pathEl.namespaceURI).toBe("http://www.w3.org/2000/svg");
  });

  it("narrows ref and event currentTarget to exact element types matching runtime invocation", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);

    let inputRefEl: HTMLInputElement | undefined;
    let refCleaned = 0;
    let observedInputValue: string | undefined;
    let observedInputTarget: HTMLInputElement | undefined;
    let observedChecked: boolean | undefined;
    let observedClickTarget: HTMLButtonElement | undefined;
    let observedKey: string | undefined;
    let observedSubmittedForm: HTMLFormElement | undefined;

    const handle = mount(container, () =>
      h.form(
        {
          method: "post",
          role: "form",
          "aria-label": "Issue editor",
          "data-testid": "editor-form",
          onSubmit: (e) => {
            expectTypeOf(e).toEqualTypeOf<TargetedEvent<SubmitEvent, HTMLFormElement>>();
            expectTypeOf(e.currentTarget).toEqualTypeOf<HTMLFormElement>();
            e.preventDefault();
            observedSubmittedForm = e.currentTarget;
          },
        },
        h.input({
          type: "text",
          class: ["field", () => (observedInputValue ? "filled" : false), { active: () => true }],
          ref: (el) => {
            expectTypeOf(el).toEqualTypeOf<HTMLInputElement>();
            inputRefEl = el;
            return () => {
              refCleaned++;
            };
          },
          onInput: (val, e) => {
            expectTypeOf(val).toEqualTypeOf<string>();
            expectTypeOf(e).toEqualTypeOf<TargetedEvent<Event, HTMLInputElement>>();
            expectTypeOf(e.currentTarget).toEqualTypeOf<HTMLInputElement>();
            observedInputValue = val;
            observedInputTarget = e.currentTarget;
          },
          onKeyDown: (e) => {
            expectTypeOf(e).toEqualTypeOf<TargetedEvent<KeyboardEvent, HTMLInputElement>>();
            expectTypeOf(e.currentTarget).toEqualTypeOf<HTMLInputElement>();
            observedKey = e.key;
          },
        }),
        h.input({
          type: "checkbox",
          onChange: (checked, e) => {
            expectTypeOf(checked).toEqualTypeOf<boolean>();
            expectTypeOf(e).toEqualTypeOf<TargetedEvent<Event, HTMLInputElement>>();
            observedChecked = checked;
          },
        }),
        h.canvas({
          ref: (el) => {
            expectTypeOf(el).toEqualTypeOf<HTMLCanvasElement>();
          },
        }),
        h.button(
          {
            type: "button",
            role: "button",
            onClick: (e) => {
              expectTypeOf(e).toEqualTypeOf<TargetedEvent<MouseEvent, HTMLButtonElement>>();
              expectTypeOf(e.currentTarget).toEqualTypeOf<HTMLButtonElement>();
              observedClickTarget = e.currentTarget;
            },
          },
          "Save",
        ),
      ),
    );

    const form = container.querySelector("form") as HTMLFormElement;
    const textInput = container.querySelector('input[type="text"]') as HTMLInputElement;
    const checkbox = container.querySelector('input[type="checkbox"]') as HTMLInputElement;
    const btn = container.querySelector("button") as HTMLButtonElement;

    expect(inputRefEl).toBe(textInput);

    textInput.value = "typed-value";
    textInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(observedInputValue).toBe("typed-value");
    expect(observedInputTarget).toBe(textInput);

    textInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(observedKey).toBe("Enter");

    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    expect(observedChecked).toBe(true);

    btn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(observedClickTarget).toBe(btn);

    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(observedSubmittedForm).toBe(form);

    handle.unmount();
    expect(refCleaned).toBe(1);

    // Compile-time rejections
    const _typeErrors = () => {
      // @ts-expect-error — invalid button type literal
      h.button({ type: "not-a-button-type" }, "Bad");
      // @ts-expect-error — void element rejects children
      h.input({ type: "text" }, "child");
      // @ts-expect-error — unknown standard prop
      h.div({ nonExistentProp: 123 });
    };
    void _typeErrors;
  });
});

// ---------------------------------------------------------------------------
// 2. Zero-annotation inference across h.for, h.show, h.switch, h.matchTag, h.matchEntry, row()
// ---------------------------------------------------------------------------

describe("Zero-annotation inference across control flow, lists, and lenses", () => {
  it("infers exact types in h.for across MountedView, MountedDerivedView, LiveStream, Collection, arrays, and template fast-paths", () => {
    const stream = makeStream<IssueRow, IvmNotFoundError>({
      i1: succ<IssueRow, IvmNotFoundError>({ id: "i1", title: "Alpha", priority: 1 }),
    });

    const mountedView: MountedViewLike<IssueRow> = {
      cutId: "cut-1",
      rows: stream as unknown as LiveStream<IssueRow>,
      values: () => [{ id: "i1", title: "Alpha", priority: 1 }],
    };

    const derivedView: MountedDerivedViewLike<{ readonly id: string; readonly label: string }, IssueRow> = {
      cutId: "cut-derived",
      rows: makeStream({ i1: succ({ id: "i1", label: "ALPHA" }) }),
      values: () => [{ id: "i1", label: "ALPHA" }],
      parent: mountedView,
    };

    const collection = {
      get: (k: number): IssueRow | undefined => (k === 1 ? { id: "i1", title: "One", priority: 1 } : undefined),
      keys: () => [1],
      entries: (): Iterable<[number, IssueRow]> => [[1, { id: "i1", title: "One", priority: 1 }]],
      subscribeChanges: () => () => {},
    } satisfies CollectionLike<IssueRow, number>;

    // 1. LiveStream<IssueRow, IvmNotFoundError>
    const liveUl = h.for(stream, {
      tag: "ul",
      itemTag: "li",
      itemAttrs: (key) => {
        expectTypeOf(key).toEqualTypeOf<string>();
        return { "data-id": key };
      },
      onFailure: (cause, entry) => {
        expectTypeOf(cause).toEqualTypeOf<Accessor<Cause.Cause<IvmNotFoundError>>>();
        expectTypeOf(entry).toEqualTypeOf<Accessor<Entry<IssueRow, IvmNotFoundError>>>();
        return h.span("err");
      },
      render: (value, key, entry) => {
        expectTypeOf(value).toEqualTypeOf<Accessor<IssueRow>>();
        expectTypeOf(key).toEqualTypeOf<string>();
        expectTypeOf(entry).toEqualTypeOf<Accessor<Entry<IssueRow, IvmNotFoundError>>>();
        return h.span(() => value().title);
      },
    });
    expectTypeOf(liveUl).toEqualTypeOf<HTMLUListElement>();

    // 2. MountedView & MountedDerivedView
    const mountedOl = h.for(mountedView, {
      tag: "ol",
      render: (value, key) => {
        expectTypeOf(value).toEqualTypeOf<Accessor<IssueRow>>();
        expectTypeOf(key).toEqualTypeOf<string>();
        return h.span(() => `${key}:${value().priority}`);
      },
    });
    expectTypeOf(mountedOl).toEqualTypeOf<HTMLOListElement>();

    const derivedList = h.for(derivedView, {
      render: (value, key) => {
        expectTypeOf(value).toEqualTypeOf<Accessor<{ readonly id: string; readonly label: string }>>();
        expectTypeOf(key).toEqualTypeOf<string>();
        return h.span(() => value().label);
      },
    });
    expectTypeOf(derivedList).toEqualTypeOf<HTMLDivElement>();

    // 3. CollectionLike<IssueRow, number>
    const collList = h.for(collection, {
      tag: "section",
      render: (value, key) => {
        expectTypeOf(value).toEqualTypeOf<Accessor<IssueRow>>();
        expectTypeOf(key).toEqualTypeOf<number>();
        return h.span(() => `${key}:${value().title}`);
      },
    });
    expectTypeOf(collList).toEqualTypeOf<HTMLElement>();

    // 4. Static readonly array & reactive () => readonly array
    const staticItems: readonly IssueRow[] = [{ id: "a", title: "A", priority: 2 }];
    const [reactiveItems] = createSignal<readonly IssueRow[]>(staticItems);

    h.for(staticItems, (item, index) => {
      expectTypeOf(item).toEqualTypeOf<IssueRow>();
      expectTypeOf(index).toEqualTypeOf<Accessor<number>>();
      return h.span(item.title);
    });

    h.for(reactiveItems, {
      keyed: (item) => {
        expectTypeOf(item).toEqualTypeOf<IssueRow>();
        return item.id;
      },
      render: (item, index) => {
        expectTypeOf(item).toEqualTypeOf<Accessor<IssueRow>>();
        expectTypeOf(index).toEqualTypeOf<Accessor<number>>();
        return h.span(() => `${index()}:${item().title}`);
      },
    });

    h.for(reactiveItems, {
      keyed: false,
      render: (item, index) => {
        expectTypeOf(item).toEqualTypeOf<Accessor<IssueRow>>();
        expectTypeOf(index).toEqualTypeOf<number>();
        return h.span(() => `${index}:${item().title}`);
      },
    });

    // 5. Template fast-path (`{ template, mapProps }`) on live view AND arrays
    const RowTpl = Template.make<{ readonly row: Accessor<IssueRow>; readonly badge: string }>(
      "IssueRowTpl",
      (t, slot) =>
        t.li(
          [slot.attr("data-badge", (p) => p.badge)],
          t.span(slot.text((p) => p.row().title)),
        ),
    );

    const ValRowTpl = Template.make<{ readonly title: string; readonly idx: Accessor<number> }>(
      "ValRowTpl",
      (t, slot) => t.li(slot.text((p) => `${p.idx()}:${p.title}`)),
    );

    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, () =>
      h.div(
        h.for(mountedView, {
          tag: "ul",
          attrs: { class: "live-tpl" },
          template: RowTpl,
          mapProps: (value, key, entry) => {
            expectTypeOf(value).toEqualTypeOf<Accessor<IssueRow>>();
            expectTypeOf(key).toEqualTypeOf<string>();
            expectTypeOf(entry).toEqualTypeOf<Accessor<Entry<IssueRow, unknown>>>();
            return { row: value, badge: key };
          },
        }),
        h.ul(
          { class: "arr-tpl" },
          h.for(reactiveItems, {
            template: ValRowTpl,
            mapProps: (item, index) => {
              expectTypeOf(item).toEqualTypeOf<IssueRow>();
              expectTypeOf(index).toEqualTypeOf<Accessor<number>>();
              return { title: item.title, idx: index };
            },
          }),
        ),
        h.ul(
          { class: "arr-keyed-tpl" },
          h.for(reactiveItems, {
            keyed: (item) => {
              expectTypeOf(item).toEqualTypeOf<IssueRow>();
              return item.id;
            },
            template: RowTpl,
            mapProps: (item, index) => {
              expectTypeOf(item).toEqualTypeOf<Accessor<IssueRow>>();
              expectTypeOf(index).toEqualTypeOf<Accessor<number>>();
              return { row: item, badge: String(index()) };
            },
          }),
        ),
      ),
    );

    expect(container.querySelector(".live-tpl li")?.textContent).toBe("Alpha");
    expect(container.querySelector(".live-tpl li")?.getAttribute("data-badge")).toBe("i1");
    expect(container.querySelector(".arr-tpl li")?.textContent).toBe("0:A");
    expect(container.querySelector(".arr-keyed-tpl li")?.textContent).toBe("A");

    handle.unmount();

    // Clean up standalone lists constructed above
    const disposeHost = document.createElement("div");
    const h1 = mount(disposeHost, liveUl);
    const h2 = mount(disposeHost, mountedOl);
    const h3 = mount(disposeHost, derivedList);
    const h4 = mount(disposeHost, collList);
    h1.unmount();
    h2.unmount();
    h3.unmount();
    h4.unmount();
  });

  it("narrows h.show, h.switch/h.match, h.matchTag (with _ wildcard), h.matchEntry, and row()", () => {
    // 1. h.show strictly excludes null | undefined | false | "" | 0
    const [maybeUser] = createSignal<{ readonly name: string } | null | undefined | false | "" | 0>(
      { name: "Ada" },
    );
    h.show(maybeUser, (val) => {
      expectTypeOf(val).toEqualTypeOf<Accessor<{ readonly name: string }>>();
      return h.span(() => val().name);
    });
    h.show({
      when: maybeUser,
      keyed: true,
      render: (val) => {
        expectTypeOf(val).toEqualTypeOf<{ readonly name: string }>();
        return h.span(val.name);
      },
    });

    // 2. h.switch / h.match
    const [maybeCode] = createSignal<"ok" | "warn" | "" | false | 0 | null>(null);
    h.switch([
      h.match(maybeCode, (code) => {
        expectTypeOf(code).toEqualTypeOf<Accessor<"ok" | "warn">>();
        return h.span(code);
      }),
    ]);

    // 3. h.matchTag exhaustive + _ wildcard (compile-time & runtime!)
    type LoadState =
      | { readonly _tag: "Idle" }
      | { readonly _tag: "Loading"; readonly pct: number }
      | { readonly _tag: "Ready"; readonly title: string };

    const [state, setState] = createSignal<LoadState>({ _tag: "Idle" });

    // Exhaustive check
    const _exhaustive = () =>
      h.matchTag(state, {
        Idle: (s) => {
          expectTypeOf(s).toEqualTypeOf<Accessor<{ readonly _tag: "Idle" }>>();
          return h.span("idle");
        },
        Loading: (s) => {
          expectTypeOf(s).toEqualTypeOf<Accessor<{ readonly _tag: "Loading"; readonly pct: number }>>();
          return h.span(() => `${s().pct}%`);
        },
        Ready: (s) => {
          expectTypeOf(s).toEqualTypeOf<Accessor<{ readonly _tag: "Ready"; readonly title: string }>>();
          return h.span(() => s().title);
        },
      });
    void _exhaustive;

    // Non-exhaustive without _ or fallback MUST fail
    const _nonExhaustive = () => {
      // @ts-expect-error — missing Loading & Ready without _ wildcard or fallback
      h.matchTag(state, { Idle: () => h.span("idle") });
    };
    void _nonExhaustive;

    // Wildcard `_` runtime + type test
    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, () =>
      h.div(
        h.matchTag(state, {
          Ready: (s) => {
            expectTypeOf(s).toEqualTypeOf<Accessor<{ readonly _tag: "Ready"; readonly title: string }>>();
            return h.strong(() => s().title);
          },
          _: (s) => {
            expectTypeOf(s).toEqualTypeOf<Accessor<LoadState>>();
            return h.em(() => `fallback:${s()._tag}`);
          },
        }),
      ),
    );
    expect(container.textContent).toBe("fallback:Idle");
    setState({ _tag: "Loading", pct: 45 });
    flush();
    expect(container.textContent).toBe("fallback:Loading");
    setState({ _tag: "Ready", title: "Done!" });
    flush();
    expect(container.textContent).toBe("Done!");
    handle.unmount();

    // 4. h.matchEntry exact Row & Error inference
    const [entrySig] = createSignal<Entry<IssueRow, IvmNotFoundError>>(
      succ<IssueRow, IvmNotFoundError>({ id: "i1", title: "T", priority: 1 }),
    );
    const _matchEntryCheck = () =>
      h.matchEntry(entrySig, {
        onSuccess: (r, res) => {
          expectTypeOf(r).toEqualTypeOf<Accessor<IssueRow>>();
          expectTypeOf(res).toEqualTypeOf<Accessor<Entry<IssueRow, IvmNotFoundError>>>();
          return h.span(() => r().title);
        },
        onFailure: (cause, res) => {
          expectTypeOf(cause).toEqualTypeOf<Accessor<Cause.Cause<IvmNotFoundError>>>();
          expectTypeOf(res).toEqualTypeOf<Accessor<Entry<IssueRow, IvmNotFoundError>>>();
          return h.span("fail");
        },
      });
    void _matchEntryCheck;

    // 5. row() lens inference across MountedView, LiveStream, and Collection
    const stream = makeStream<IssueRow, IvmNotFoundError>();
    const mountedView: MountedViewLike<IssueRow> = {
      cutId: "c1",
      rows: stream as unknown as LiveStream<IssueRow>,
      values: () => [],
    };
    const collection = {
      get: (_k: number): IssueRow | undefined => undefined,
      keys: () => [],
      entries: (): Iterable<[number, IssueRow]> => [],
      subscribeChanges: () => () => {},
    } satisfies CollectionLike<IssueRow, number>;

    const lensFromView = row(mountedView, "i1");
    const lensFromStream = row(stream, "i1");
    const lensFromColl = row(collection, 1);

    expectTypeOf(lensFromView).toEqualTypeOf<RowLens<IssueRow, unknown>>();
    expectTypeOf(lensFromView()).toEqualTypeOf<IssueRow | undefined>();
    expectTypeOf(lensFromStream).toEqualTypeOf<RowLens<IssueRow, IvmNotFoundError>>();
    expectTypeOf(lensFromStream()).toEqualTypeOf<IssueRow | undefined>();
    expectTypeOf(lensFromColl).toEqualTypeOf<RowLens<IssueRow, unknown>>();
    expectTypeOf(lensFromColl()).toEqualTypeOf<IssueRow | undefined>();

    lensFromView.dispose();
    lensFromStream.dispose();
    lensFromColl.dispose();
  });
});

// ---------------------------------------------------------------------------
// 3. Template.make / h.template slot inference & Template companion namespace
// ---------------------------------------------------------------------------

describe("Template companion namespace & slot inference", () => {
  it("infers P across all template slots (text, attr, class, style, prop, on, child, show, for, ref)", () => {
    interface CardProps {
      readonly title: Accessor<string>;
      readonly selected: Accessor<boolean>;
      readonly error: Accessor<string | null | false | "" | 0>;
      readonly tags: Accessor<readonly { readonly id: string; readonly label: string }[]>;
      readonly onSave: (ev: MouseEvent) => void;
    }

    let capturedInputEl: HTMLInputElement | undefined;

    const CardTpl = Template.make<CardProps>("TypedCard", (t, slot) =>
      t.section(
        [
          slot.class((p) => (p.selected() ? "card selected" : "card")),
          slot.attr("data-title", (p) => p.title()),
          slot.style((p) => ({ opacity: p.selected() ? "1" : "0.8" })),
        ],
        t.h2(slot.text((p) => p.title())),
        t.input([
          slot.prop("value", (p) => p.title()),
          slot.ref((el, p) => {
            expectTypeOf(el).toEqualTypeOf<HTMLInputElement>();
            expectTypeOf(p).toEqualTypeOf<CardProps>();
            capturedInputEl = el;
          }),
        ]),
        t.button(
          [
            slot.on("click", (p, ev) => {
              expectTypeOf(p).toEqualTypeOf<CardProps>();
              expectTypeOf(ev).toEqualTypeOf<HTMLElementEventMap["click"]>();
              expectTypeOf(ev).toExtend<MouseEvent>();
              p.onSave(ev);
            }),
            slot.on("keydown", (p, ev) => {
              expectTypeOf(p).toEqualTypeOf<CardProps>();
              expectTypeOf(ev).toEqualTypeOf<KeyboardEvent>();
            }),
          ],
          "Save",
        ),
        slot.show(
          (p) => p.error(),
          (err, p) => {
            expectTypeOf(err).toEqualTypeOf<() => string>();
            expectTypeOf(p).toEqualTypeOf<CardProps>();
            return h.p({ role: "alert" }, err);
          },
        ),
        t.ul(
          slot.for((p) => p.tags(), {
            keyed: (item) => {
              expectTypeOf(item).toEqualTypeOf<{ readonly id: string; readonly label: string }>();
              return item.id;
            },
            render: (item, index, p) => {
              expectTypeOf(item).toEqualTypeOf<Accessor<{ readonly id: string; readonly label: string }>>();
              expectTypeOf(index).toEqualTypeOf<Accessor<number>>();
              expectTypeOf(p).toEqualTypeOf<CardProps>();
              return h.li(() => `${index()}:${item().label}`);
            },
          }),
        ),
        t.ul(
          slot.for((p) => p.tags(), {
            render: (item, index, p) => {
              expectTypeOf(item).toEqualTypeOf<{ readonly id: string; readonly label: string }>();
              expectTypeOf(index).toEqualTypeOf<Accessor<number>>();
              expectTypeOf(p).toEqualTypeOf<CardProps>();
              return h.li(() => `${index()}:${item.label}`);
            },
          }),
        ),
        t.ul(
          slot.for((p) => p.tags(), {
            keyed: false,
            render: (item, index, p) => {
              expectTypeOf(item).toEqualTypeOf<Accessor<{ readonly id: string; readonly label: string }>>();
              expectTypeOf(index).toEqualTypeOf<number>();
              expectTypeOf(p).toEqualTypeOf<CardProps>();
              return h.li(() => `${index}:${item().label}`);
            },
          }),
        ),
        t.div(slot.child((p) => h.span(p.title))),
      ),
    );

    expectTypeOf(CardTpl).toEqualTypeOf<CompiledTemplate<CardProps, HTMLElement>>();
    expect(Template.is(CardTpl)).toBe(true);
    expect(Template.is(() => null)).toBe(false);
    expect(Template.is(null)).toBe(false);

    const genBefore = getTemplateGeneration();
    Template.invalidate();
    expect(getTemplateGeneration()).toBe(genBefore + 1);

    const [title, setTitle] = createSignal("Hello");
    const [selected] = createSignal(true);
    const [error, setError] = createSignal<string | null | false | "" | 0>("Required");
    const [tags] = createSignal([{ id: "t1", label: "bug" }]);
    let savedClicks = 0;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, () =>
      CardTpl({
        title,
        selected,
        error,
        tags,
        onSave: () => {
          savedClicks++;
        },
      }),
    );

    expect(container.querySelector("h2")?.textContent).toBe("Hello");
    expect(capturedInputEl).toBe(container.querySelector("input"));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Required");
    expect(container.querySelector("li")?.textContent).toBe("0:bug");

    container.querySelector("button")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(savedClicks).toBe(1);

    setTitle("Updated");
    setError(null);
    flush();
    expect(container.querySelector("h2")?.textContent).toBe("Updated");
    expect(container.querySelector('[role="alert"]')).toBeNull();

    handle.unmount();

    // Anonymous Template.make overload + slot.for over MountedView
    const AnonTpl = Template.make<{ readonly n: () => number; readonly view?: MountedViewLike<IssueRow> }>((t, slot) =>
      t.div(
        t.span(slot.text((p) => p.n())),
      ),
    );
    expect(Template.is(AnonTpl)).toBe(true);
    expect(AnonTpl.templateName).toBeUndefined();

    const LiveViewTpl = h.template<{ readonly view: MountedViewLike<IssueRow> }>("LiveViewTpl", (t, slot) =>
      t.ul(
        slot.for((p) => p.view, {
          render: (item, key) => {
            expectTypeOf(item).toEqualTypeOf<Accessor<IssueRow>>();
            expectTypeOf(key).toEqualTypeOf<string>();
            return h.li(() => `${key}:${item().title}`);
          },
        }),
      ),
    );
    expect(Template.is(LiveViewTpl)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 4. Effect-style Component companion namespace (Component.make, Component.Class, Component.is)
// ---------------------------------------------------------------------------

describe("Component companion namespace (Component.make, Component.Class, Component.is)", () => {
  it("supports functional named & anonymous Component.make and class-tag Component.make / Component.Class with DevTools attribution", () => {
    // 1. Named functional Component.make
    const NamedPill = Component.make("NamedPill", (b, props: { readonly text: string }) =>
      b.span({ class: "pill" }, props.text),
    );
    expectTypeOf(NamedPill).toEqualTypeOf<DefinedComponent<{ readonly text: string }, Html, HTMLSpanElement>>();
    expect(NamedPill.componentName).toBe("NamedPill");
    expect(NamedPill.__ivmComponent).toBe(true);
    expect(Component.is(NamedPill)).toBe(true);

    // 2. Anonymous functional Component.make
    const AnonPill = Component.make((b, props: { readonly count: () => number }) =>
      b.strong(props.count),
    );
    expectTypeOf(AnonPill).toEqualTypeOf<DefinedComponent<{ readonly count: () => number }, Html, HTMLElement>>();
    expect(Component.is(AnonPill)).toBe(true);

    // 3. Legacy defineComponent also passes Component.is
    const LegacyComp = defineComponent("Legacy", (b) => b.div("legacy"));
    expect(Component.is(LegacyComp)).toBe(true);

    // 4. Class-tag Component.make<Props>(name)
    class StatCard extends Component.make<{ readonly label: string; readonly value: () => number }>(
      "StatCard",
    ) {
      render(b: Html, props: typeof this.Props) {
        expectTypeOf(props).toEqualTypeOf<{ readonly label: string; readonly value: () => number }>();
        return b.div({ class: "stat" }, b.span(props.label), b.strong(props.value));
      }
    }

    // 5. Class-tag Component.Class<Props>(name)
    class BadgeCard extends Component.Class<{ readonly text: string }>("BadgeCard") {
      render(b: Html, props: typeof this.Props) {
        return b.span({ class: "badge" }, props.text);
      }
    }

    // 6. Zero-prop class-tag Component.make(name)
    class EmptyBanner extends Component.make("EmptyBanner") {
      render(b: Html) {
        return b.p("No items");
      }
    }

    expect(StatCard.__ivmComponent).toBe(true);
    expect(StatCard.componentName).toBe("StatCard");
    expect(BadgeCard.__ivmComponent).toBe(true);
    expect(BadgeCard.componentName).toBe("BadgeCard");
    expect(Component.is(StatCard)).toBe(true);
    expect(Component.is(BadgeCard)).toBe(true);
    expect(Component.is(EmptyBanner)).toBe(true);
    expect(Component.is(() => null)).toBe(false);
    expect(Component.is(null)).toBe(false);
    expect(Component.is({})).toBe(false);

    // Type exports exist and match
    const _baseCheck: ComponentClassBase<{ readonly text: string }, Html> = BadgeCard;
    const _instCheck: ComponentClassInstance<{ readonly text: string }, Html> = new BadgeCard();
    void _baseCheck;
    void _instCheck;

    // Direct StatCard.render(props) — infers exact HTMLDivElement!
    const [count, setCount] = createSignal(42);
    const directRoot = document.createElement("div");
    document.body.appendChild(directRoot);
    let directEl!: HTMLDivElement;
    const directHandle = mount(directRoot, () => {
      const el = StatCard.render({ label: "Active", value: count });
      expectTypeOf(el).toEqualTypeOf<HTMLDivElement>();
      directEl = el;
      return el;
    });

    expect(directEl.className).toBe("stat");
    expect(directRoot.textContent).toBe("Active42");
    setCount(99);
    flush();
    expect(directRoot.textContent).toBe("Active99");
    directHandle.unmount();

    // Zero-prop EmptyBanner.render() works with 0 args
    const bannerEl = EmptyBanner.render();
    expectTypeOf(bannerEl).toEqualTypeOf<HTMLParagraphElement>();
    expect(bannerEl.textContent).toBe("No items");

    // StatCard.with(withDevtools(h, recorder), props) — verifies DevTools attribution!
    const recorder = createDevtoolsRecorder();
    const tracedH = withDevtools(h, recorder);
    const tracedRoot = document.createElement("div");
    document.body.appendChild(tracedRoot);

    const tracedHandle = mount(tracedRoot, () => {
      const el = StatCard.with(tracedH, { label: "Open", value: count });
      expectTypeOf(el).toEqualTypeOf<HTMLDivElement>();
      return el;
    });

    const statDiv = tracedRoot.querySelector("div.stat")!;
    expect(statDiv).toBeTruthy();
    expect(statDiv.textContent).toBe("Open99");

    const attr = getNodeAttribution(statDiv);
    expect(attr?.componentName).toBe("StatCard");
    expect(recorder.getBindingsByComponent("StatCard").length).toBeGreaterThanOrEqual(3);

    // BadgeCard.with(tracedH, props) also attributes cleanly
    const badgeRoot = document.createElement("div");
    document.body.appendChild(badgeRoot);
    const badgeHandle = mount(badgeRoot, () => BadgeCard.with(tracedH, { text: "v2" }));
    expect(getNodeAttribution(badgeRoot.querySelector("span.badge")!)?.componentName).toBe("BadgeCard");

    tracedHandle.unmount();
    badgeHandle.unmount();
  });
});
