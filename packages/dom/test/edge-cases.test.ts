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
import {
  activeKeyedListCount,
  bindHotkeys,
  createSurfaceOutlet,
  createTxState,
  flush,
  h,
  mount,
  mountSurface,
} from "../src/index.js";

function makeOrderedStream<A>(initial: Array<[string, Entry<A, unknown>]> = []) {
  const entries = new Map<string, Entry<A, unknown>>(initial);
  let order = initial.map(([k]) => k);
  const listeners = new Set<(deltas: readonly Delta<A, unknown>[]) => void>();
  let disposes = 0;

  const stream: LiveStream<A, unknown> & {
    emit(deltas: readonly Delta<A, unknown>[], nextOrder?: string[]): void;
    reorder(nextOrder: string[]): void;
    disposeCount(): number;
  } = {
    keys: () => [...order],
    get: (k) => entries.get(k),
    entries: () => entries,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    emit(deltas, nextOrder) {
      const net = new Map<string, { w: number; v?: Entry<A, unknown> }>();
      for (const d of deltas) {
        const k = String(d.path[d.path.length - 1]);
        const cur = net.get(k) ?? { w: 0 };
        cur.w += d.weight;
        if (d.weight === 1) cur.v = d.value as Entry<A, unknown>;
        net.set(k, cur);
      }
      for (const [k, op] of net) {
        if (op.w >= 0 && op.v !== undefined) {
          entries.set(k, op.v);
          if (!order.includes(k)) order.push(k);
        } else if (op.w < 0) {
          entries.delete(k);
          order = order.filter((x) => x !== k);
        }
      }
      if (nextOrder) order = [...nextOrder];
      for (const l of [...listeners]) l(deltas);
    },
    reorder(nextOrder) {
      order = [...nextOrder];
      const first = order[0];
      if (first && entries.has(first)) {
        const d: Delta<A, unknown> = {
          path: [first],
          value: entries.get(first)!,
          weight: 1,
          clock: clock(1n, 0),
        };
        for (const l of [...listeners]) l([d]);
      }
    },
    dispose() {
      disposes++;
      entries.clear();
      order = [];
    },
    disposeCount: () => disposes,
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

describe("@doeixd/uivm-dom edge cases", () => {
  it("handles commutative [+1, -1] Z-set deltas in the same batch without dropping the row", () => {
    const stream = makeOrderedStream<{ id: string; title: string }>([
      ["t1", succ({ id: "t1", title: "Old" })],
    ]);

    const handle = mount(root, () =>
      h.keyedList(stream, {
        tag: "ul",
        render: (entry, key) =>
          h.li([h.DataKey(key)], [
            h.matchEntry(entry, { onSuccess: (v) => h.text(() => v().title) }),
          ]),
      }),
    );

    expect(root.querySelector('[data-key="t1"]')!.textContent).toBe("Old");

    // Emit +1 BEFORE -1 in the same batch!
    stream.emit([
      { path: ["t1"], value: succ({ id: "t1", title: "New" }), weight: 1, clock: clock(2n, 0) },
      { path: ["t1"], value: succ({ id: "t1", title: "Old" }), weight: -1, clock: clock(2n, 0) },
    ]);
    expect(root.querySelector('[data-key="t1"]')!.textContent).toBe("New");

    handle.unmount();
    expect(activeKeyedListCount()).toBe(0);
  });

  it("reorders bare h.matchEntry slots cleanly (moving both anchors and dynamic branch nodes)", () => {
    const stream = makeOrderedStream<{ id: string; label: string }>([
      ["a", succ({ id: "a", label: "Alpha" })],
      ["b", succ({ id: "b", label: "Beta" })],
      ["c", succ({ id: "c", label: "Gamma" })],
    ]);

    const handle = mount(root, () =>
      h.keyedList(stream, {
        tag: "ul",
        // Notice: render returns bare `h.matchEntry` directly (no outer wrapper element)!
        render: (entry, key) =>
          h.matchEntry(entry, {
            onSuccess: (v) => h.li([h.DataKey(key)], [h.text(() => v().label)]),
          }),
      }),
    );

    const readLabels = () => [...root.querySelectorAll("li")].map((el) => el.textContent);
    expect(readLabels()).toEqual(["Alpha", "Beta", "Gamma"]);

    stream.reorder(["c", "a", "b"]);
    expect(readLabels()).toEqual(["Gamma", "Alpha", "Beta"]);

    stream.reorder(["b", "c", "a"]);
    expect(readLabels()).toEqual(["Beta", "Gamma", "Alpha"]);

    handle.unmount();
    expect(activeKeyedListCount()).toBe(0);
  });

  it("preserves shared stream across h.when toggles when disposeStream: false", () => {
    const stream = makeOrderedStream<{ id: string; title: string }>([
      ["t1", succ({ id: "t1", title: "Still alive" })],
    ]);
    let setShow!: (v: boolean) => void;

    const handle = mount(root, () => {
      const [show, _setShow] = createSignal(true);
      setShow = _setShow;
      return h.div([], [
        h.when(
          () => show(),
          () =>
            h.keyedList(stream, {
              tag: "ul",
              disposeStream: false,
              render: (entry, key) =>
                h.li([h.DataKey(key)], [
                  h.matchEntry(entry, { onSuccess: (v) => h.text(() => v().title) }),
                ]),
            }),
        ),
      ]);
    });

    expect(root.querySelector('[data-key="t1"]')!.textContent).toBe("Still alive");

    // Hide branch -> list unmounts cleanly, shared stream stays alive!
    setShow(false);
    flush();
    expect(root.querySelector('[data-key="t1"]')).toBeNull();
    expect(stream.disposeCount()).toBe(0);
    expect(activeKeyedListCount()).toBe(0);

    // Re-show branch -> renders from intact shared stream!
    setShow(true);
    flush();
    expect(root.querySelector('[data-key="t1"]')!.textContent).toBe("Still alive");

    handle.unmount();
    expect(stream.disposeCount()).toBe(0);
    expect(activeKeyedListCount()).toBe(0);
  });

  it("handles empty <-> populated transitions cleanly with empty fallback before first item", () => {
    const stream = makeOrderedStream<{ id: string; label: string }>([]);

    const handle = mount(root, () =>
      h.list(stream, {
        tag: "ul",
        empty: () => h.li([h.Class("empty")], ["None"]),
        render: (entry, key) =>
          h.li([h.DataKey(key)], [
            h.matchEntry(entry, { onSuccess: (v) => h.text(() => v().label) }),
          ]),
      }),
    );

    expect(root.querySelector(".empty")!.textContent).toBe("None");

    stream.emit([
      { path: ["a"], value: succ({ id: "a", label: "A" }), weight: 1, clock: clock(1n, 0) },
      { path: ["b"], value: succ({ id: "b", label: "B" }), weight: 1, clock: clock(1n, 0) },
    ]);
    expect(root.querySelector(".empty")).toBeNull();
    expect([...root.querySelectorAll("li")].map((el) => el.textContent)).toEqual(["A", "B"]);

    stream.emit([
      { path: ["a"], value: succ({ id: "a", label: "A" }), weight: -1, clock: clock(2n, 0) },
      { path: ["b"], value: succ({ id: "b", label: "B" }), weight: -1, clock: clock(2n, 0) },
    ]);
    expect(root.querySelector(".empty")!.textContent).toBe("None");

    handle.unmount();
    expect(activeKeyedListCount()).toBe(0);
  });

  it("transitions h.matchOne cleanly across empty -> Success -> Failure -> Success -> empty", () => {
    const stream = makeOrderedStream<{ id: string; title: string }>([]);

    const handle = mount(root, () =>
      h.div([], [
        h.matchOne(stream, {
          onEmpty: () => h.span([h.Class("state")], ["empty"]),
          onSuccess: (v) => h.span([h.Class("state")], [h.text(() => `ok:${v().title}`)]),
          onFailure: (cause) =>
            h.span([h.Class("state")], [
              h.matchError(cause, {
                IvmAuthError: (e) => `auth:${e.message}`,
                _: (err) => `other:${String(err)}`,
              }),
            ]),
        }),
      ]),
    );

    expect(root.querySelector(".state")!.textContent).toBe("empty");

    stream.emit([
      { path: ["t1"], value: succ({ id: "t1", title: "Hello" }), weight: 1, clock: clock(1n, 0) },
    ]);
    expect(root.querySelector(".state")!.textContent).toBe("ok:Hello");

    const failEntry = AsyncResult.fail(new IvmAuthError({ message: "Denied" }), {
      waiting: false,
      previousSuccess: Option.none(),
    }) as Entry<{ id: string; title: string }, unknown>;
    stream.emit([{ path: ["t1"], value: failEntry, weight: 1, clock: clock(2n, 0) }]);
    expect(root.querySelector(".state")!.textContent).toBe("auth:Denied");

    stream.emit([
      { path: ["t1"], value: succ({ id: "t1", title: "Recovered" }), weight: 1, clock: clock(3n, 0) },
    ]);
    expect(root.querySelector(".state")!.textContent).toBe("ok:Recovered");

    stream.emit([
      { path: ["t1"], value: succ({ id: "t1", title: "Recovered" }), weight: -1, clock: clock(4n, 0) },
    ]);
    expect(root.querySelector(".state")!.textContent).toBe("empty");

    handle.unmount();
  });

  it("cleans up h.portal inside h.when and reactive h.when inside h.portal with zero leaked body nodes", () => {
    const portalTarget = document.createElement("div");
    portalTarget.id = "modal-root";
    document.body.appendChild(portalTarget);

    let setOuter!: (v: boolean) => void;
    let setInner!: (v: boolean) => void;

    const handle = mount(root, () => {
      const [outer, _setOuter] = createSignal(false);
      const [inner, _setInner] = createSignal(false);
      setOuter = _setOuter;
      setInner = _setInner;
      return h.div([], [
        h.when(
          () => outer(),
          () =>
            h.portal("#modal-root", () =>
              h.when(
                () => inner(),
                () => h.div([h.Class("modal-body")], ["Modal content"]),
                () => h.div([h.Class("modal-loading")], ["Loading"]),
              ),
            ),
        ),
      ]);
    });

    expect(portalTarget.childNodes.length).toBe(0);

    // Rapidly toggle outer & inner branches
    setOuter(true);
    flush();
    expect(portalTarget.querySelector(".modal-loading")!.textContent).toBe("Loading");

    setInner(true);
    flush();
    expect(portalTarget.querySelector(".modal-body")!.textContent).toBe("Modal content");
    expect(portalTarget.querySelector(".modal-loading")).toBeNull();

    setOuter(false);
    flush();
    expect(portalTarget.childNodes.length).toBe(0);

    setOuter(true);
    flush();
    expect(portalTarget.querySelector(".modal-body")!.textContent).toBe("Modal content");

    handle.unmount();
    expect(portalTarget.childNodes.length).toBe(0);
  });

  it("disposes resolved surface handle if surface.render() throws inside mountSurface", () => {
    let disposed = false;
    const brokenSurface = {
      resolve() {
        return {
          req: { ok: true },
          dispose() {
            disposed = true;
          },
        };
      },
      render(): Node {
        throw new Error("Render exploded");
      },
    };

    expect(() => mountSurface(root, brokenSurface, {})).toThrow("Render exploded");
    expect(disposed).toBe(true);
  });

  it("handles h.matchError fallback _ branch for non-tagged Error and plain string defects", () => {
    const errCause = Cause.fail(new Error("boom"));
    const rendered = h.matchError(errCause, {
      IvmAuthError: () => "auth",
      _: (e) => `fallback:${e instanceof Error ? e.message : String(e)}`,
    });
    expect(rendered).toBe("fallback:boom");
  });

  it("supports bindHotkeys single keys, mod combos, 2-key Vim chords, input guard, and cleanup", () => {
    const fired: string[] = [];
    const chords: Array<string | null> = [];
    const dispose = bindHotkeys(
      {
        j: () => fired.push("j"),
        "g i": () => fired.push("go-issues"),
        "mod+k": { allowInInputs: true, handler: () => fired.push("palette") },
      },
      { onChordChange: (p) => chords.push(p) },
    );

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
    expect(fired).toEqual(["j"]);

    // 2-key Vim chord "g i"
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "g", bubbles: true }));
    expect(chords).toEqual(["g"]);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "i", bubbles: true }));
    expect(chords).toEqual(["g", null]);
    expect(fired).toEqual(["j", "go-issues"]);

    // Input guard blocks "j" inside an <input>, but allows allowInInputs "mod+k"
    const inp = document.createElement("input");
    document.body.appendChild(inp);
    inp.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
    expect(fired).toEqual(["j", "go-issues"]);
    inp.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
    expect(fired).toEqual(["j", "go-issues", "palette"]);

    dispose();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
    expect(fired).toEqual(["j", "go-issues", "palette"]);
  });

  it("tracks pending counts, server IvmValidationError fieldErrors, and client issues in createTxState", async () => {
    const errors: string[] = [];
    const txState = createTxState({ onError: (_e, msg) => errors.push(msg) });

    let rejectFn!: (err: unknown) => void;
    const fakeTx = {
      settled: new Promise<void>((_res, rej) => {
        rejectFn = rej;
      }),
    };
    fakeTx.settled.catch(() => {});

    txState.track(fakeTx, { label: "create" });
    expect(txState.pending()).toBe(true);
    expect(txState.pendingCount()).toBe(1);

    rejectFn(
      new IvmValidationError({
        message: "Validation failed",
        issues: [{ path: "title", message: "Too short" }],
      }),
    );
    await new Promise((r) => setTimeout(r, 10));

    expect(txState.pending()).toBe(false);
    expect(txState.status()).toBe("error");
    expect(txState.fieldError("title")).toBe("Too short");
    expect(errors).toEqual(["Validation failed"]);

    txState.clear();
    expect(txState.status()).toBe("idle");
    expect(txState.fieldError("title")).toBeUndefined();
  });

  it("swaps surfaces atomically without empty-frame flicker via createSurfaceOutlet", () => {
    let disposedA = false;
    let disposedB = false;
    const surfaceA = {
      resolve: () => ({ req: {}, dispose: () => { disposedA = true; } }),
      render: () => h.div([h.Class("page-a")], ["Page A"]),
    };
    const surfaceB = {
      resolve: () => ({ req: {}, dispose: () => { disposedB = true; } }),
      render: () => h.div([h.Class("page-b")], ["Page B"]),
    };

    const outletEl = document.createElement("div");
    root.appendChild(outletEl);
    let setPage!: (p: "a" | "b") => void;

    const handle = mount(root, () => {
      const [page, _setPage] = createSignal<"a" | "b">("a");
      setPage = _setPage;
      createSurfaceOutlet(
        outletEl,
        page,
        (p) => ({ surface: p === "a" ? surfaceA : surfaceB }),
        {},
      );
      return outletEl;
    });

    expect(outletEl.querySelector(".page-a")?.textContent).toBe("Page A");
    expect(disposedA).toBe(false);

    setPage("b");
    flush();
    expect(outletEl.querySelector(".page-a")).toBeNull();
    expect(outletEl.querySelector(".page-b")?.textContent).toBe("Page B");
    expect(disposedA).toBe(true);
    expect(disposedB).toBe(false);

    handle.unmount();
    expect(disposedB).toBe(true);
  });
});
