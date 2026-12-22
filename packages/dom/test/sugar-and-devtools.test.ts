import { beforeEach, describe, expect, it } from "vitest";
import { createSignal } from "solid-js";
import {
  AsyncResult,
  Cause,
  IvmAuthError,
  IvmValidationError,
  Option,
  clock,
  type Delta,
  type Entry,
  type LiveStream,
} from "@doeixd/uivm-core";
import { createMemoryHarness, defineView, localSingleton, table } from "@doeixd/uivm-planner";
import { activeKeyedListCount, flush, h, mount } from "../src/index.js";
import { mountDevtools } from "../src/devtools.js";

function makeStream<A>(initial: Record<string, Entry<A, unknown>> = {}) {
  const entries = new Map<string, Entry<A, unknown>>(Object.entries(initial));
  const listeners = new Set<(deltas: readonly Delta<A, unknown>[]) => void>();
  const stream: LiveStream<A, unknown> & { emit(deltas: readonly Delta<A, unknown>[]): void } = {
    keys: () => [...entries.keys()],
    get: (k) => entries.get(k),
    entries: () => entries,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    emit(deltas) {
      for (const d of deltas) {
        const key = String(d.path[d.path.length - 1]);
        if (d.weight === 1) entries.set(key, d.value as Entry<A, unknown>);
        else entries.delete(key);
      }
      for (const l of [...listeners]) l(deltas);
    },
    dispose() {
      entries.clear();
      listeners.clear();
    },
  };
  return stream;
}

const succ = <A>(value: A, waiting = false): Entry<A, unknown> =>
  AsyncResult.success(value, { waiting }) as Entry<A, unknown>;

let root: HTMLDivElement;
beforeEach(() => {
  document.body.innerHTML = "";
  root = document.createElement("div");
  document.body.appendChild(root);
});

describe("DOM sugar helpers (#3)", () => {
  it("supports h.bindInput, h.bindCheckbox, h.Ref/h.ref cleanup, and h.portal", () => {
    const portalTarget = document.createElement("div");
    portalTarget.id = "modal-root";
    document.body.appendChild(portalTarget);

    let refEl: Element | undefined;
    let refCleaned = 0;

    const handle = mount(root, () => {
      const [text, setText] = createSignal("hello");
      const [checked, setChecked] = createSignal(false);
      return h.div([], [
        h.input([
          h.Type("text"),
          h.bindInput(() => text(), (v) => setText(v)),
          h.Ref((el) => {
            refEl = el;
            return () => {
              refCleaned++;
            };
          }),
        ]),
        h.input([h.bindCheckbox(() => checked(), (v) => setChecked(v))]),
        h.span([h.Class("echo")], [h.text(() => `${text()}:${checked()}`)]),
        h.portal("#modal-root", () => h.div([h.Class("modal")], [h.text(() => text())])),
      ]);
    });

    const textInput = root.querySelector('input[type="text"]') as HTMLInputElement;
    const checkbox = root.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(refEl).toBe(textInput);
    expect(portalTarget.querySelector(".modal")!.textContent).toBe("hello");

    textInput.value = "world";
    textInput.dispatchEvent(new Event("input", { bubbles: true }));
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    flush();

    expect(root.querySelector(".echo")!.textContent).toBe("world:true");
    expect(portalTarget.querySelector(".modal")!.textContent).toBe("world");

    handle.unmount();
    expect(refCleaned).toBe(1);
    expect(portalTarget.querySelector(".modal")).toBeNull();
  });

  it("supports h.list with empty fallback, h.matchOne, and h.matchError", () => {
    const stream = makeStream<{ id: string; title: string }>({});
    const mountedLike = { rows: stream };

    const handle = mount(root, () =>
      h.div([], [
        h.list(mountedLike, {
          tag: "ul",
          attrs: h.Class("items"),
          empty: () => h.li([h.Class("empty")], ["No tasks yet"]),
          render: (entry, key) =>
            h.li([h.DataKey(key)], [
              h.matchEntry(entry, {
                onSuccess: (v) => h.text(() => v().title),
                onFailure: (cause) =>
                  h.matchError(cause, {
                    IvmAuthError: (e) => h.span([h.Class("auth-err")], [`AUTH:${e.table}:${e.key}`]),
                    IvmValidationError: (e) => h.span([h.Class("val-err")], [`VAL:${e.message}`]),
                    _: (e) => h.span([h.Class("other-err")], [String(e)]),
                  }),
              }),
            ]),
        }),
        h.div([h.Class("single")], [
          h.matchOne(mountedLike, {
            onSuccess: (v) => h.span([h.Class("first-title")], [h.text(() => v().title)]),
            onEmpty: () => h.span([h.Class("first-empty")], ["Nothing selected"]),
          }),
        ]),
      ]),
    );

    // Initially empty: empty fallback + matchOne onEmpty both visible
    expect(root.querySelector(".empty")!.textContent).toBe("No tasks yet");
    expect(root.querySelector(".first-empty")!.textContent).toBe("Nothing selected");

    // Insert row -> empty fallback disappears, matchOne shows first row
    stream.emit([
      { path: ["t1"], value: succ({ id: "t1", title: "First task" }), weight: 1, clock: clock(1n, 0) },
    ]);
    expect(root.querySelector(".empty")).toBeNull();
    expect(root.querySelector('[data-key="t1"]')!.textContent).toBe("First task");
    expect(root.querySelector(".first-title")!.textContent).toBe("First task");

    // Tagged error failure -> h.matchError dispatches to IvmAuthError branch
    const authFail = AsyncResult.fail(
      new IvmAuthError({ message: "Nope", table: "todos", key: "t1" }),
      { waiting: false, previousSuccess: Option.none() },
    ) as Entry<{ id: string; title: string }, unknown>;
    stream.emit([{ path: ["t1"], value: authFail, weight: 1, clock: clock(2n, 0) }]);
    expect(root.querySelector(".auth-err")!.textContent).toBe("AUTH:todos:t1");

    // Validation error branch
    const valFail = AsyncResult.fail(
      new IvmValidationError({ message: "Empty title", table: "todos", key: "t1" }),
      { waiting: false, previousSuccess: Option.none() },
    ) as Entry<{ id: string; title: string }, unknown>;
    stream.emit([{ path: ["t1"], value: valFail, weight: 1, clock: clock(3n, 0) }]);
    expect(root.querySelector(".val-err")!.textContent).toBe("VAL:Empty title");

    // Delete last row -> empty fallback returns
    stream.emit([{ path: ["t1"], value: authFail, weight: -1, clock: clock(4n, 0) }]);
    expect(root.querySelector(".empty")!.textContent).toBe("No tasks yet");
    expect(root.querySelector(".first-empty")!.textContent).toBe("Nothing selected");

    handle.unmount();
    expect(activeKeyedListCount()).toBe(0);
  });
});

describe("Mountable DevTools overlay (@doeixd/uivm/devtools, #8)", () => {
  it("renders floating pill, opens panel, tracks cuts/events/local state, and unmounts cleanly", async () => {
    const todos = table<{ id: string; title: string; done: boolean }>("todos", { key: "id" });
    const route = localSingleton("route", { projectId: "p1" });
    const view = defineView({
      name: "devtoolsTodos",
      tables: { todos },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .select(({ todos: todo }) => ({ id: todo.id, title: todo.title, done: todo.done }))
          .orderBy(({ todos: todo }) => todo.id),
    });

    const harness = createMemoryHarness({
      views: [view],
      tables: [todos],
      localTables: [route],
      initialData: {
        todos: [{ id: "t1", title: "Inspect me", done: false }],
      },
    });

    const dt = mountDevtools(harness.client, { target: root });
    expect(dt.isOpen()).toBe(false);
    const toggleBtn = root.querySelector("[data-uivm-devtools-toggle]") as HTMLButtonElement;
    expect(toggleBtn.textContent).toContain("0 cuts");

    // Mount view & mutate while devtools is attached
    const mounted = harness.client.mount(view);
    await harness.flush();
    await harness.client.tx.patch(todos, "t1", { done: true }).when("settled");
    await harness.flush();

    expect(toggleBtn.textContent).toContain("wm:1");
    expect(toggleBtn.textContent).toContain("1 cuts");

    // Open drawer -> Cuts tab displays CutPlan details
    toggleBtn.click();
    expect(dt.isOpen()).toBe(true);
    const panel = root.querySelector("[data-uivm-devtools-panel]")!;
    expect(panel.textContent).toContain("devtoolsTodos");
    expect(panel.textContent).toContain("root=todos");

    // Switch to Events tab -> displays live waterfall events
    (root.querySelector('[data-uivm-devtools-tab="events"]') as HTMLButtonElement).click();
    expect(panel.textContent).toContain("cut:mount");
    expect(panel.textContent).toContain("mutation:send");
    expect(panel.textContent).toContain("mutation:ack");

    // Switch to State tab -> displays local tables
    (root.querySelector('[data-uivm-devtools-tab="state"]') as HTMLButtonElement).click();
    expect(panel.textContent).toContain("route: 1 row(s)");

    dt.unmount();
    expect(root.querySelector("[data-uivm-devtools]")).toBeNull();

    mounted.dispose();
    await harness.dispose();
  });
});
