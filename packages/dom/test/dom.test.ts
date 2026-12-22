import { beforeEach, describe, expect, it } from "vitest";
import {
  AsyncResult,
  Cause,
  Option,
  clock,
  type Delta,
  type Entry,
  type LiveStream,
} from "@doeixd/uivm-core";
import { createSignal, untrack, type Accessor, type Setter } from "solid-js";
import {
  activeKeyedListCount,
  flush,
  h,
  mount,
  type KeyedListOptions,
} from "../src/index.js";

interface TestStream<A> extends LiveStream<A, unknown> {
  emit(deltas: readonly Delta<A, unknown>[]): void;
  dispose(): void;
}

function makeStream<A>(initial: Record<string, Entry<A, unknown>> = {}) {
  const entries = new Map<string, Entry<A, unknown>>(Object.entries(initial));
  const listeners = new Set<(deltas: readonly Delta<A, unknown>[]) => void>();
  let disposed = 0;
  const stream: TestStream<A> = {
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

const delta = <A>(
  key: string,
  value: Entry<A, unknown>,
  weight: 1 | -1,
  nestedPath?: readonly [string, string, string],
): Delta<A, unknown> => ({
  path: nestedPath ?? [key],
  value,
  weight,
  clock: clock(1n, 0),
});

let root: HTMLDivElement;
beforeEach(() => {
  document.body.innerHTML = "";
  root = document.createElement("div");
  document.body.appendChild(root);
});

describe("h builder (FR-12)", () => {
  it("builds tags, attributes, classes, props, aria/data and typed events", () => {
    const events: Array<[boolean, string]> = [];
    const handle = mount(root, () =>
      h.div(
        [h.Class("card active"), h.AriaLabel("row"), h.DataTodoId("t1")],
        [
          h.span([h.Key("k")], ["hello"]),
          h.input([
            h.Type("checkbox"),
            h.Checked(true),
            h.Value("v"),
            h.OnChange((checked: boolean, event: Event) => events.push([checked, event.type])),
          ]),
        ],
      ),
    );
    const div = root.querySelector("div.card.active")!;
    expect(div).toBeTruthy();
    expect(div.getAttribute("aria-label")).toBe("row");
    expect(div.getAttribute("data-todo-id")).toBe("t1");
    expect(div.querySelector("span")!.textContent).toBe("hello");
    const input = root.querySelector("input") as HTMLInputElement;
    expect(input.type).toBe("checkbox");
    expect(input.checked).toBe(true);
    expect(input.value).toBe("v");

    input.checked = false;
    input.dispatchEvent(new Event("change", { bubbles: true }));
    expect(events.length).toBe(1);
    expect(events[0]![0]).toBe(false);
    handle.unmount();
  });

  it("OnInput extracts input value for text inputs", () => {
    const values: string[] = [];
    const handle = mount(root, () =>
      h.input([
        h.Type("text"),
        h.Value("start"),
        h.OnInput((value: string) => values.push(value)),
      ]),
    );
    const input = root.querySelector("input") as HTMLInputElement;
    input.value = "typed";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(values).toEqual(["typed"]);
    handle.unmount();
  });

  it("updates reactive attrs, classes, styles, props, aria/data and text after flush", () => {
    let setTitle!: Setter<string>;
    const handle = mount(root, () => {
      const [title, set] = createSignal("initial");
      setTitle = set;
      return h.div(
        [
          h.Id("target"),
          h.Class(() => ({ active: title() === "on", base: true })),
          h.Style(() => ({ color: title() === "on" ? "red" : "blue", "--progress": title() })),
          h.Title(() => `Title ${title()}`),
          h.AriaLabel(() => title()),
          h.DataState(() => (title() === "on" ? "hot" : "cold")),
        ],
        [
          h.span([h.Class("label")], [h.text(() => title())]),
          h.input([h.Type("text"), h.Value(() => title())]),
        ],
      );
    });

    const div = root.querySelector("#target") as HTMLDivElement;
    expect(div.className).toBe("base");
    expect(div.style.getPropertyValue("color")).toBe("blue");
    expect(div.style.getPropertyValue("--progress")).toBe("initial");
    expect(div.getAttribute("title")).toBe("Title initial");
    expect(div.getAttribute("aria-label")).toBe("initial");
    expect(div.getAttribute("data-state")).toBe("cold");
    expect(div.querySelector(".label")!.textContent).toBe("initial");
    expect((div.querySelector("input") as HTMLInputElement).value).toBe("initial");

    setTitle("on");
    expect(div.querySelector(".label")!.textContent).toBe("initial");
    flush();
    expect(div.className).toBe("active base");
    expect(div.style.getPropertyValue("color")).toBe("red");
    expect(div.style.getPropertyValue("--progress")).toBe("on");
    expect(div.getAttribute("title")).toBe("Title on");
    expect(div.getAttribute("aria-label")).toBe("on");
    expect(div.getAttribute("data-state")).toBe("hot");
    expect(div.querySelector(".label")!.textContent).toBe("on");
    expect((div.querySelector("input") as HTMLInputElement).value).toBe("on");
    handle.unmount();
  });

  it("h.when switches branches reactively", () => {
    let setMode!: Setter<"a" | "b" | null>;
    const handle = mount(root, () => {
      const [mode, set] = createSignal<"a" | "b" | null>("a");
      setMode = set;
      return h.div(
        [],
        [
          h.when(
            () => mode(),
            (value) => h.span([h.Class("active")], [h.text(() => value())]),
            () => h.span([h.Class("fallback")], ["none"]),
          ),
        ],
      );
    });
    expect(root.querySelector(".active")!.textContent).toBe("a");
    setMode("b");
    flush();
    expect(root.querySelector(".active")!.textContent).toBe("b");
    setMode(null);
    flush();
    expect(root.querySelector(".active")).toBeNull();
    expect(root.querySelector(".fallback")!.textContent).toBe("none");
    handle.unmount();
  });

  it("enforces exact element return types and rejects invalid attr/event types at compile time", () => {
    const div: HTMLDivElement = h.div([h.Class("box")], ["text"]);
    const input: HTMLInputElement = h.input([h.Type("checkbox"), h.Checked(true)]);
    const { stream } = makeStream<{ id: string }>({});
    let ul!: HTMLUListElement;
    const handle = mount(root, () => {
      ul = h.keyedList(stream, {
        tag: "ul",
        render: (_entry, key) => h.li([h.DataKey(key)]),
      });
      return ul;
    });
    expect(div.tagName).toBe("DIV");
    expect(input.tagName).toBe("INPUT");
    expect(ul.tagName).toBe("UL");
    handle.unmount();

    // Negative compile-time type checks (never executed)
    if (false as boolean) {
      // @ts-expect-error Checked requires MaybeAccessor<boolean>
      h.Checked("not-a-boolean");
      // @ts-expect-error Tabindex requires MaybeAccessor<number | null | undefined>
      h.Tabindex("not-a-number");
      // @ts-expect-error OnClick receives MouseEvent, not number
      h.OnClick((_n: number) => {});
    }
  });

  it("cleans up event listeners on eagerly built nodes when unmounted", () => {
    let clicks = 0;
    const btn = h.button([h.Type("button"), h.OnClick(() => clicks++)], ["Tap"]);
    const handle = mount(root, btn);
    btn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(clicks).toBe(1);
    handle.unmount();
    btn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(clicks).toBe(1);
  });
});

describe("h.matchEntry", () => {
  it("runs onSuccess once per Success entry and switches branches on tag transitions", () => {
    let setEntry!: Setter<Entry<string, unknown>>;
    let successCalls = 0;
    let failureCalls = 0;
    let initialCalls = 0;
    const handle = mount(root, () => {
      const [entry, set] = createSignal<Entry<string, unknown>>(
        AsyncResult.initial(true) as Entry<string, unknown>,
      );
      setEntry = set;
      return h.div(
        [],
        [
          h.matchEntry(entry, {
            onInitial: () => {
              initialCalls++;
              return h.span([h.Class("state")], ["loading"]);
            },
            onSuccess: (value: Accessor<string>) => {
              successCalls++;
              return h.span([h.Class("state")], [h.text(() => value().toUpperCase())]);
            },
            onFailure: () => {
              failureCalls++;
              return h.span([h.Class("state")], ["failed"]);
            },
          }),
        ],
      );
    });
    expect(root.querySelector(".state")!.textContent).toBe("loading");
    expect(initialCalls).toBe(1);

    setEntry(succ("one"));
    flush();
    expect(successCalls).toBe(1);
    expect(root.querySelector(".state")!.textContent).toBe("ONE");

    setEntry(succ("two"));
    flush();
    expect(successCalls).toBe(1);
    expect(root.querySelector(".state")!.textContent).toBe("TWO");

    const failure = AsyncResult.fail("boom", {
      waiting: false,
      previousSuccess: Option.some(AsyncResult.success("two", { waiting: false })),
    }) as Entry<string, unknown>;
    setEntry(failure);
    flush();
    expect(failureCalls).toBe(1);
    expect(root.querySelector(".state")!.textContent).toBe("failed");

    setEntry(succ("three"));
    flush();
    expect(successCalls).toBe(2);
    expect(root.querySelector(".state")!.textContent).toBe("THREE");
    expect(Cause.findErrorOption((failure as { cause: Cause.Cause<unknown> }).cause)).toBeTruthy();
    handle.unmount();
  });

  it("tracks row fields column-granularly via Solid 2.0 projection stores (#8)", () => {
    interface WideRow {
      id: string;
      title: string;
      done: boolean;
      priority: number;
      assignee: string;
    }
    const { stream } = makeStream<WideRow>({
      t1: succ({ id: "t1", title: "Ship uivm", done: false, priority: 1, assignee: "Ada" }),
    });

    let titleComputes = 0;
    let doneComputes = 0;
    let priorityComputes = 0;
    let waitingComputes = 0;

    const handle = mount(root, () =>
      h.keyedList(stream, {
        tag: "ul",
        render: (entry, key) =>
          h.li(
            [h.DataKey(key)],
            [
              h.matchEntry(entry, {
                onSuccess: (value, entryAccessor) => [
                  h.span([h.Class("title")], [
                    h.text(() => {
                      titleComputes++;
                      return value().title;
                    }),
                  ]),
                  h.input([
                    h.Type("checkbox"),
                    h.Checked(() => {
                      doneComputes++;
                      return value().done;
                    }),
                  ]),
                  h.span([h.Class("prio")], [
                    h.text(() => {
                      priorityComputes++;
                      return value().priority;
                    }),
                  ]),
                  h.span([h.Class("state")], [
                    h.text(() => {
                      waitingComputes++;
                      return entryAccessor().waiting ? "saving" : "saved";
                    }),
                  ]),
                ],
              }),
            ],
          ),
      }),
    );

    try {
      expect([titleComputes, doneComputes, priorityComputes, waitingComputes]).toEqual([1, 1, 1, 1]);

      // Toggle ONLY `done` + flip `waiting`: title and priority bindings must NOT re-compute!
      stream.emit([
        delta(
          "t1",
          succ({ id: "t1", title: "Ship uivm", done: true, priority: 1, assignee: "Ada" }, true),
          1,
        ),
      ]);
      expect((root.querySelector("input") as HTMLInputElement).checked).toBe(true);
      expect(root.querySelector(".state")!.textContent).toBe("saving");
      expect([titleComputes, doneComputes, priorityComputes, waitingComputes]).toEqual([1, 2, 1, 2]);

      // Server ack clears `waiting` with identical row columns: ZERO column bindings re-compute!
      stream.emit([
        delta(
          "t1",
          succ({ id: "t1", title: "Ship uivm", done: true, priority: 1, assignee: "Ada" }, false),
          1,
        ),
      ]);
      expect(root.querySelector(".state")!.textContent).toBe("saved");
      expect([titleComputes, doneComputes, priorityComputes, waitingComputes]).toEqual([1, 2, 1, 3]);

      // Update ONLY `title`: done and priority must NOT re-compute!
      stream.emit([
        delta(
          "t1",
          succ({ id: "t1", title: "Ship uivm 2.0", done: true, priority: 1, assignee: "Ada" }, false),
          1,
        ),
      ]);
      expect(root.querySelector(".title")!.textContent).toBe("Ship uivm 2.0");
      // `entryAccessor()` itself updated so waitingComputes re-ran, while untouched columns stayed flat.
      expect([titleComputes, doneComputes, priorityComputes, waitingComputes]).toEqual([2, 2, 1, 4]);
    } finally {
      handle.unmount();
    }
  });
});

describe("keyedList (FR-13, FR-14, NFR-1, NFR-3)", () => {
  interface Row {
    id: string;
    title: string;
    comments?: LiveStream<{ id: string; body: string }, unknown>;
  }

  it("renders once per key and patches only touched DOM through reactive bindings", () => {
    const entries: Record<string, Entry<Row, unknown>> = {};
    for (let i = 0; i < 50; i++) {
      entries[`t${String(i).padStart(2, "0")}`] = succ({
        id: `t${String(i).padStart(2, "0")}`,
        title: `Title ${i}`,
      });
    }
    const { stream } = makeStream(entries);
    const renders: string[] = [];
    const handle = mount(root, () =>
      h.keyedList(stream, {
        tag: "ul",
        attrs: h.Class("list"),
        render: (entry, key) => {
          renders.push(key);
          return h.li(
            [h.DataKey(key)],
            [
              h.matchEntry(entry, {
                onSuccess: (value, entryAccessor) => [
                  h.span([h.Class("title")], [h.text(() => value().title)]),
                  h.span([h.Class("state")], [h.text(() => (entryAccessor().waiting ? "saving…" : "saved"))]),
                ],
                onInitial: () => h.span([], ["?"]),
                onFailure: () => h.span([], ["!"]),
              }),
            ],
          );
        },
      }),
    );
    expect(renders.length).toBe(50);
    expect(root.querySelectorAll("li").length).toBe(50);
    expect(handle.stats()).toEqual({ lists: 1, slots: 50 });
    const untouched = root.querySelector('[data-key="t03"] .title')!;

    renders.length = 0;
    stream.emit([delta("t07", succ({ id: "t07", title: "Title 7 saving" }, true), 1)]);
    expect(renders).toEqual([]);
    const li7 = root.querySelector('[data-key="t07"]')!;
    expect(li7.querySelector(".title")!.textContent).toBe("Title 7 saving");
    expect(li7.querySelector(".state")!.textContent).toBe("saving…");

    stream.emit([delta("t07", succ({ id: "t07", title: "Title 7 saved" }), 1)]);
    expect(renders).toEqual([]);
    expect(li7.querySelector(".title")!.textContent).toBe("Title 7 saved");
    expect(li7.querySelector(".state")!.textContent).toBe("saved");
    expect(root.querySelector('[data-key="t03"] .title')).toBe(untouched);

    stream.emit([delta("zz", succ({ id: "zz", title: "Last" }), 1)]);
    expect(renders).toEqual(["zz"]);
    expect([...root.querySelectorAll("li")].pop()!.textContent).toContain("Last");

    stream.emit([delta("t00", succ({ id: "t00", title: "Gone" }), -1)]);
    expect(root.querySelector('[data-key="t00"]')).toBeNull();

    handle.unmount();
    expect(activeKeyedListCount()).toBe(0);
    expect(stream.keys()).toEqual([]);
  });

  it("cascades disposal to nested keyed lists and clears arrangements", () => {
    const parent = makeStream<Row>({
      p1: succ({ id: "p1", title: "P1" }),
      p2: succ({ id: "p2", title: "P2" }),
    });
    const comments = {
      p1: makeStream<{ id: string; body: string }>({
        c1: succ({ id: "c1", body: "one" }),
        c2: succ({ id: "c2", body: "two" }),
      }),
      p2: makeStream<{ id: string; body: string }>({
        c3: succ({ id: "c3", body: "three" }),
      }),
    };
    parent.entries.set(
      "p1",
      succ({ id: "p1", title: "P1", comments: comments.p1.stream }),
    );
    parent.entries.set(
      "p2",
      succ({ id: "p2", title: "P2", comments: comments.p2.stream }),
    );

    const handle = mount(root, () =>
      h.keyedList(parent.stream, {
        tag: "ul",
        render: (entry, key) =>
          h.li(
            [h.DataParent(key)],
            [
              h.matchEntry(entry, {
                onSuccess: (value) =>
                  h.keyedList(untrack(() => value().comments!), {
                    tag: "ol",
                    render: (childEntry) =>
                      h.li(
                        [],
                        [
                          h.matchEntry(childEntry, {
                            onSuccess: (childValue) => h.text(() => childValue().body),
                            onInitial: () => "?",
                            onFailure: () => "!",
                          }),
                        ],
                      ),
                  }),
                onInitial: () => "?",
                onFailure: () => "!",
              }),
            ],
          ),
      }),
    );
    expect(handle.stats()).toEqual({ lists: 3, slots: 5 });
    expect(root.querySelectorAll('[data-parent="p1"] ol li').length).toBe(2);
    expect(activeKeyedListCount()).toBe(3);

    parent.stream.emit([delta("p1", succ({ id: "p1", title: "P1" }), -1)]);
    expect(root.querySelector('[data-parent="p1"]')).toBeNull();
    expect(comments.p1.disposeCount()).toBe(1);
    expect(comments.p1.entries.size).toBe(0);
    expect(comments.p2.disposeCount()).toBe(0);
    expect(handle.stats()).toEqual({ lists: 2, slots: 2 });

    parent.stream.emit([delta("p2", succ({ id: "p2", title: "P2" }), -1)]);
    expect(root.querySelectorAll("li").length).toBe(0);
    expect(comments.p2.disposeCount()).toBe(1);
    expect(handle.stats()).toEqual({ lists: 1, slots: 0 });
    expect(activeKeyedListCount()).toBe(1);

    handle.unmount();
    expect(activeKeyedListCount()).toBe(0);
    expect(handle.stats()).toEqual({ lists: 0, slots: 0 });
    expect(parent.stream.keys()).toEqual([]);
  });
});
