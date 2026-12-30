// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSignal } from "solid-js";
import {
  AsyncResult,
  Cause,
  clock,
  type Delta,
  type Entry,
  type LiveStream,
} from "@doeixd/uivm-core";
import {
  createDraft,
  createSurfaceOutlet,
  createTemplate,
  createTxState,
  flush,
  h,
  hydrate,
  mount,
  type BoundWriteHandleLike,
  type DraftSingletonLike,
  type DraftTableLike,
  type SurfaceLike,
} from "../src/index.js";
import {
  mountDevtools,
  type DevtoolsClientEvent,
  type DevtoolsClientLike,
  type DevtoolsInspectSnapshot,
} from "../src/devtools.js";
import { renderToHtml } from "../src/ssr.js";

function makeStream<A>(initial: Record<string, Entry<A, unknown>> = {}) {
  const entries = new Map<string, Entry<A, unknown>>(Object.entries(initial));
  const listeners = new Set<(deltas: readonly Delta<A, unknown>[]) => void>();
  const stream: LiveStream<A, unknown> & {
    emit(deltas: readonly Delta<A, unknown>[]): void;
    listenerCount(): number;
  } = {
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
    listenerCount: () => listeners.size,
    dispose() {
      entries.clear();
      listeners.clear();
    },
  };
  return stream;
}

const succ = <A>(value: A): Entry<A, unknown> =>
  AsyncResult.success(value, { waiting: false }) as Entry<A, unknown>;

let root: HTMLDivElement;

beforeEach(() => {
  document.body.innerHTML = "";
  try { window.localStorage?.clear?.(); } catch {}
  root = document.createElement("div");
  document.body.appendChild(root);
});

afterEach(() => {
  vi.useRealTimers();
});

// ===========================================================================
// 1. DevTools (`packages/dom/src/devtools.ts`)
// ===========================================================================

describe("1. DevTools bugfixes", () => {
  function makeMockClient(initial: DevtoolsInspectSnapshot) {
    let snap = initial;
    const evListeners = new Set<(ev: DevtoolsClientEvent) => void>();
    const client: DevtoolsClientLike = {
      inspect: () => snap,
      subscribeEvents: (l) => {
        evListeners.add(l);
        return () => evListeners.delete(l);
      },
    };
    return {
      client,
      setSnap: (next: DevtoolsInspectSnapshot) => {
        snap = next;
      },
      emitEvent: (ev: DevtoolsClientEvent) => {
        for (const l of [...evListeners]) l(ev);
      },
    };
  }

  function baseSnapshot(): DevtoolsInspectSnapshot {
    return {
      lastWatermark: 1n,
      status: { online: true, queuedMutations: 0, pendingMutations: 0, activeCuts: 1, watermark: 1n },
      activeCuts: [
        {
          cutId: "cut-1",
          view: "tasks",
          params: {},
          watermark: 1n,
          plan: {
            root: "tasks",
            placement: "server",
            params: [],
            server: { joins: [], includes: [] },
            client: { joins: [], includes: [] },
          },
          stats: { active: true, visible: 1, nestedStreams: 0, nestedEntries: 0, mirrorRows: 0 },
          sampleRows: [{ id: "1", title: "A" }],
        },
      ],
      derivedViews: [{ name: "openCount", kind: "value", sources: ["tasks"], sample: 1 }],
      pendingMutations: [{ clientSeq: 1, table: "tasks", op: "patch", key: "1" }],
      localTables: { filters: 1 },
      localTableDetails: [
        {
          name: "filters",
          rows: 1,
          readiness: "ready",
          ownership: "owned",
          execution: "client",
          persist: false,
          broadcast: false,
          singleton: true,
          sampleRows: [{ status: "open" }],
        },
      ],
      preloadCount: 0,
      scheduler: {
        jobs: [{ id: "job-1", view: "tasks", effectivePriority: "hover", state: "queued" }],
      },
      navigationHistory: [{ navigationId: 1, from: "/", to: "/tasks", phase: "committed", outcome: "committed" }],
    };
  }

  it("focuses the selected section and keeps expanded JSON and focus during automatic refresh", async () => {
    const mock = makeMockClient(baseSnapshot());
    const dt = mountDevtools(mock.client, { target: root });
    try {
      const open = root.querySelector<HTMLButtonElement>("[data-uivm-devtools-toggle]")!;
      open.focus();
      open.click();
      expect(document.activeElement?.getAttribute("aria-pressed")).toBe("true");
      root.querySelector<HTMLElement>(".uvdt-ch")!.click();
      root.querySelector("details")!.open = true;
      root.querySelector<HTMLButtonElement>("details button")!.focus();
      mock.setSnap({ ...baseSnapshot(), lastWatermark: 2n });
      mock.emitEvent({ type: "cut:frame" });
      await Promise.resolve();
      expect(root.querySelector("details")!.open).toBe(true);
      expect(document.activeElement).toBe(root.querySelector("details button"));
    } finally {
      dt.unmount();
    }
  });

  it("updates row counts beyond record 64 after touch scrolling settles", async () => {
    vi.useFakeTimers();
    const snap = baseSnapshot();
    const tables = Array.from({ length: 65 }, (_, i) => ({ ...snap.localTableDetails![0]!, name: "item" + i, singleton: false }));
    const mock = makeMockClient({ ...snap, localTableDetails: tables });
    const dt = mountDevtools(mock.client, { target: root, initiallyOpen: true });
    try {
      root.querySelector<HTMLButtonElement>('[data-uivm-devtools-tab="state"]')!.click();
      const body = root.querySelector(".uvdt-body")!;
      body.dispatchEvent(new PointerEvent("pointerdown", { button: 0, pointerId: 3 }));
      window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 5 }));
      tables[64]!.rows = 47;
      mock.emitEvent({ type: "cut:frame" });
      await vi.advanceTimersByTimeAsync(160);
      expect(body.textContent).not.toContain("47 rows");
      window.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 3 }));
      await vi.advanceTimersByTimeAsync(80);
      body.dispatchEvent(new Event("scroll"));
      await vi.advanceTimersByTimeAsync(80);
      expect(body.textContent).not.toContain("47 rows");
      await vi.advanceTimersByTimeAsync(80);
      expect(body.textContent).toContain("47 rows");
    } finally {
      dt.unmount();
    }
  });

  it("1.1 ignores non-primary pointerdown, unfreezes on window blur / contextmenu / setOpen, and defers Activity updates during pointerdown", async () => {
    const mock = makeMockClient(baseSnapshot());
    const dt = mountDevtools(mock.client, { target: root, initiallyOpen: true });
    const panel = root.querySelector("[data-uivm-devtools-panel]") as HTMLElement;
    const body = panel.querySelector(".uvdt-body") as HTMLElement;

    // Right-click (button !== 0) must NOT freeze pane updates
    body.dispatchEvent(new PointerEvent("pointerdown", { button: 2, bubbles: true }));
    mock.setSnap({ ...baseSnapshot(), lastWatermark: 2n, activeCuts: [], derivedViews: [] });
    mock.emitEvent({ type: "cut:dispose", view: "tasks" });
    await Promise.resolve();
    expect(panel.textContent).toContain("No active queries.");

    // Switch to Activity tab & hold primary button down
    (panel.querySelector('[data-uivm-devtools-tab="events"]') as HTMLButtonElement).click();
    expect(panel.querySelectorAll("[data-uivm-event]").length).toBe(1);

    body.dispatchEvent(new PointerEvent("pointerdown", { button: 0, bubbles: true }));
    mock.emitEvent({ type: "mutation:send", clientSeq: 2, table: "tasks", op: "patch", key: "1" });
    await Promise.resolve();
    // Deferred while pointer is down in Activity tab!
    expect(panel.querySelectorAll("[data-uivm-event]").length).toBe(1);

    // Window blur flushes deferred Activity pane
    window.dispatchEvent(new Event("blur"));
    expect(panel.querySelectorAll("[data-uivm-event]").length).toBe(2);

    // contextmenu also flushes deferred pane
    body.dispatchEvent(new PointerEvent("pointerdown", { button: 0, bubbles: true }));
    mock.emitEvent({ type: "mutation:ack", clientSeq: 2, table: "tasks", key: "1", ok: true });
    await Promise.resolve();
    expect(panel.querySelectorAll("[data-uivm-event]").length).toBe(2);
    body.dispatchEvent(new Event("contextmenu", { bubbles: true }));
    expect(panel.querySelectorAll("[data-uivm-event]").length).toBe(3);

    // setOpen(false) -> setOpen(true) resets pointerDownInBody so updates aren't stuck
    body.dispatchEvent(new PointerEvent("pointerdown", { button: 0, bubbles: true }));
    dt.setOpen(false);
    dt.setOpen(true);
    mock.emitEvent({ type: "cut:mount", view: "tasks" });
    await Promise.resolve();
    expect(panel.querySelectorAll("[data-uivm-event]").length).toBe(4);

    dt.unmount();
  });

  it("1.2 & 1.3 keeps <pre> outside role='button' on Activity rows and supports Enter/Space keyboard toggle on all 7 expandable row types", async () => {
    const mock = makeMockClient(baseSnapshot());
    const dt = mountDevtools(mock.client, { target: root, initiallyOpen: true });
    const panel = root.querySelector("[data-uivm-devtools-panel]") as HTMLElement;

    const assertKeyboardToggle = (selector: string, scope: ParentNode = panel) => {
      const btn = scope.querySelector(selector) as HTMLElement;
      expect(btn).not.toBeNull();
      expect(btn.getAttribute("role")).toBe("button");
      expect(btn.getAttribute("tabindex")).toBe("0");
      expect(btn.getAttribute("aria-expanded")).toBe("false");

      const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      btn.dispatchEvent(enter);
      expect(enter.defaultPrevented).toBe(true);
      expect((scope.querySelector(selector) as HTMLElement).getAttribute("aria-expanded")).toBe("true");

      const space = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
      (scope.querySelector(selector) as HTMLElement).dispatchEvent(space);
      expect(space.defaultPrevented).toBe(true);
      expect((scope.querySelector(selector) as HTMLElement).getAttribute("aria-expanded")).toBe("false");
    };

    const bodyChildren = panel.querySelector(".uvdt-body")!.children;
    const statePane = bodyChildren[2] as HTMLElement;

    // 1. Cut row & 2. Derived row
    assertKeyboardToggle('[data-uivm-cut="cut-1"] .uvdt-ch');
    assertKeyboardToggle('[data-uivm-derived="openCount"] .uvdt-ch');

    // 3. Pending mutation row & 4. Local table row
    (panel.querySelector('[data-uivm-devtools-tab="state"]') as HTMLButtonElement).click();
    assertKeyboardToggle('.uvdt-list .uvdt-ch', statePane);
    assertKeyboardToggle('[data-uivm-local-table="filters"] .uvdt-ch', statePane);

    // 5. Scheduler job row & 6. Navigation row
    (panel.querySelector('[data-uivm-devtools-tab="scheduler"]') as HTMLButtonElement).click();
    assertKeyboardToggle('[data-uivm-scheduler-job="job-1"]');
    assertKeyboardToggle('[data-uivm-nav-entry="1"] .uvdt-ch');

    // 7. Activity row — role="button" is ONLY on .uvdt-ev-row, NOT wrapping <pre>
    (panel.querySelector('[data-uivm-devtools-tab="events"]') as HTMLButtonElement).click();
    mock.emitEvent({ type: "cut:mount", view: "tasks" });
    await Promise.resolve();
    const outerEv = panel.querySelector('[data-uivm-event="cut:mount"]') as HTMLElement;
    expect(outerEv.getAttribute("role")).toBeNull();
    assertKeyboardToggle('[data-uivm-event="cut:mount"] .uvdt-ev-row');

    // Expand via click, then click inside <pre> -> must NOT collapse!
    (panel.querySelector('[data-uivm-event="cut:mount"] .uvdt-ev-row') as HTMLElement).click();
    const pre = panel.querySelector('[data-uivm-event="cut:mount"] pre') as HTMLElement;
    expect(pre).not.toBeNull();
    expect(pre.closest('[role="button"]')).toBeNull();
    pre.click();
    expect(panel.querySelector('[data-uivm-event="cut:mount"] pre')).not.toBeNull();

    dt.unmount();
  });

  it("1.4 clears suppressNextPillClick on next macrotask if drag does not synthesize a click", () => {
    vi.useFakeTimers();
    const mock = makeMockClient(baseSnapshot());
    const dt = mountDevtools(mock.client, { target: root, initiallyOpen: false });
    const pill = root.querySelector("[data-uivm-devtools-toggle]") as HTMLButtonElement;

    // Drag launcher without a subsequent click (e.g. touch/edge drag)
    pill.dispatchEvent(new PointerEvent("pointerdown", { button: 0, clientX: 100, clientY: 100, bubbles: true }));
    window.dispatchEvent(new PointerEvent("pointermove", { clientX: 120, clientY: 120 }));
    window.dispatchEvent(new PointerEvent("pointerup"));

    // Immediate synthetic click in same tick IS suppressed
    pill.click();
    expect(dt.isOpen()).toBe(false);

    // Drag again with NO click following pointerup -> 0ms timer resets flag
    pill.dispatchEvent(new PointerEvent("pointerdown", { button: 0, clientX: 120, clientY: 120, bubbles: true }));
    window.dispatchEvent(new PointerEvent("pointermove", { clientX: 140, clientY: 140 }));
    window.dispatchEvent(new PointerEvent("pointerup"));
    vi.advanceTimersByTime(1);

    // Next real tap opens DevTools immediately
    pill.click();
    expect(dt.isOpen()).toBe(true);

    dt.unmount();
  });

  it("1.5 updates views/state/scheduler when nestedStreams/mirrorRows, local traits, or activeCuts.length change", async () => {
    const mock = makeMockClient(baseSnapshot());
    const dt = mountDevtools(mock.client, { target: root, initiallyOpen: true });
    const panel = root.querySelector("[data-uivm-devtools-panel]") as HTMLElement;

    // Cuts: change nestedStreams & mirrorRows only
    const s2 = baseSnapshot();
    (s2.activeCuts[0]!.stats as any).nestedStreams = 3;
    (s2.activeCuts[0]!.stats as any).mirrorRows = 7;
    mock.setSnap(s2);
    mock.emitEvent({ type: "cut:frame", view: "tasks", deltaCount: 0, watermark: 1n });
    await Promise.resolve();
    expect(panel.textContent).toContain("3 nested");

    // State: change readiness / persist / broadcast only
    (panel.querySelector('[data-uivm-devtools-tab="state"]') as HTMLButtonElement).click();
    const s3 = baseSnapshot();
    (s3.localTableDetails![0] as any).readiness = "hydrating";
    (s3.localTableDetails![0] as any).broadcast = true;
    mock.setSnap(s3);
    mock.emitEvent({ type: "cut:frame", view: "tasks", deltaCount: 0, watermark: 1n });
    await Promise.resolve();
    expect(panel.textContent).toContain("hydrating");
    expect(panel.textContent).toContain("Shared across tabs");

    // Scheduler: change activeCuts.length only
    (panel.querySelector('[data-uivm-devtools-tab="scheduler"]') as HTMLButtonElement).click();
    const s4 = baseSnapshot();
    (s4 as any).activeCuts = [...s4.activeCuts, { ...s4.activeCuts[0]!, cutId: "cut-2" }];
    mock.setSnap(s4);
    mock.emitEvent({ type: "cut:frame", view: "tasks", deltaCount: 0, watermark: 1n });
    await Promise.resolve();
    expect(panel.querySelector("[data-uivm-devtools-scheduler-summary]")?.textContent).toContain("Active2");

    dt.unmount();
  });

  it("1.6 removes evicted filtered rows in Activity tab once maxEvents is reached", async () => {
    const mock = makeMockClient(baseSnapshot());
    const dt = mountDevtools(mock.client, { target: root, initiallyOpen: true, maxEvents: 10 });
    const panel = root.querySelector("[data-uivm-devtools-panel]") as HTMLElement;
    (panel.querySelector('[data-uivm-devtools-tab="events"]') as HTMLButtonElement).click();
    (panel.querySelector('[data-uivm-devtools-filter="errors"]') as HTMLButtonElement).click();

    mock.emitEvent({ type: "mutation:ack", clientSeq: 1, ok: false, errorTag: "Err" });
    await Promise.resolve();
    expect(panel.querySelectorAll("[data-uivm-event]").length).toBe(1);

    // Emit 10 non-error events -> evicts the error from rolling buffer of 10
    for (let i = 0; i < 10; i++) {
      mock.emitEvent({ type: "cut:frame", view: "tasks", deltaCount: 1, watermark: BigInt(i + 2) });
    }
    await Promise.resolve();
    expect(panel.querySelectorAll("[data-uivm-event]").length).toBe(0);

    dt.unmount();
  });

  it("1.7 re-clamps customPos panel after tab switch and expand", () => {
    const mock = makeMockClient(baseSnapshot());
    const dt = mountDevtools(mock.client, { target: root, initiallyOpen: true });
    const rootEl = root.querySelector("[data-uivm-devtools]") as HTMLElement;
    const hdr = rootEl.querySelector(".uvdt-hdr") as HTMLElement;

    // Drag header to establish customPos
    Object.defineProperty(window, "innerHeight", { value: 600, configurable: true });
    Object.defineProperty(window, "innerWidth", { value: 800, configurable: true });
    hdr.dispatchEvent(new PointerEvent("pointerdown", { button: 0, clientX: 100, clientY: 100, bubbles: true }));
    window.dispatchEvent(new PointerEvent("pointermove", { clientX: 120, clientY: 120 }));
    window.dispatchEvent(new PointerEvent("pointerup"));

    // Simulate viewport clamp on tab switch & toggleExpanded
    rootEl.style.top = "999px";
    (rootEl.querySelector('[data-uivm-devtools-tab="state"]') as HTMLButtonElement).click();
    expect(Number.parseInt(rootEl.style.top, 10)).toBeLessThan(600);

    rootEl.style.top = "999px";
    (rootEl.querySelector('[data-uivm-local-table="filters"] .uvdt-ch') as HTMLElement).click();
    expect(Number.parseInt(rootEl.style.top, 10)).toBeLessThan(600);

    dt.unmount();
  });
});

// ===========================================================================
// 2. UX (`packages/dom/src/ux.ts`)
// ===========================================================================

describe("2. UX bugfixes", () => {
  interface Item {
    readonly code: string;
    readonly title: string;
    readonly status: string;
  }

  function makeTableAndHandle() {
    const patches: Array<{ key: string; partial: Partial<Item> }> = [];
    const inserts: Array<Partial<Item>> = [];
    const itemTable: DraftTableLike<Item> = {
      __ivmTable: {
        name: "items",
        keyColumn: "code",
        rules: {
          title: (v: string) => (!v?.trim() ? "Title required" : undefined),
          status: (v: string) => (v === "bad" ? "Bad status" : undefined),
        },
      },
    };
    const handle: BoundWriteHandleLike<Item> = {
      table: itemTable,
      insert(row) {
        inserts.push(row);
        return { settled: Promise.resolve(row) };
      },
      patch(key, partial) {
        patches.push({ key, partial });
        return { settled: Promise.resolve(partial) };
      },
    };
    return { itemTable, handle, patches, inserts };
  }

  it("2.1–2.4 tx.field cleans up unowned debounce on unmount, flushes debounce on blur, clears error on revert, and patch uses keyColumn", async () => {
    vi.useFakeTimers();
    const { handle, patches } = makeTableAndHandle();
    const [row] = createSignal<Item>({ code: "C-42", title: "Original", status: "ok" });
    const tx = createTxState();

    // 2.4: keyColumn fallback (no getKey, keyColumn: "code")
    tx.patch(handle, row(), { title: "Updated" });
    expect(patches).toEqual([{ key: "C-42", partial: { title: "Updated" } }]);
    patches.length = 0;

    // 2.1: Unowned debounce cleanup on unmount (built outside createRoot, adopted by mount)
    const unownedInput = h.input(tx.field(handle, row, "title", { debounceMs: 200 }));
    const m1 = mount(root, unownedInput);
    unownedInput.value = "Pending";
    unownedInput.dispatchEvent(new Event("input", { bubbles: true }));
    m1.unmount();
    vi.advanceTimersByTime(300);
    expect(patches).toEqual([]);

    // 2.3: Debounce flush on blur commits immediately & cancels timer
    const m2 = mount(root, () => h.input(tx.field(handle, row, "title", { debounceMs: 200 })));
    const inp = root.querySelector("input") as HTMLInputElement;
    inp.value = "Blurred";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    expect(patches).toEqual([]);
    inp.dispatchEvent(new Event("blur"));
    expect(patches).toEqual([{ key: "C-42", partial: { title: "Blurred" } }]);
    vi.advanceTimersByTime(300);
    expect(patches.length).toBe(1);
    await Promise.resolve();

    // 2.2: Reverting to original value clears stuck field error
    inp.value = "";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    inp.dispatchEvent(new Event("blur"));
    expect(tx.fieldError("title")).toBe("Title required");

    inp.value = "Original";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    inp.dispatchEvent(new Event("blur"));
    expect(tx.fieldError("title")).toBeUndefined();
    expect(tx.status()).toBe("idle");

    m2.unmount();
  });

  it("2.5–2.7 createDraft clears only edited field error, sets aria-invalid on select, skips disabled/button/non-string in formAttrs, and allows destructured insert", () => {
    const { handle, inserts } = makeTableAndHandle();
    const [state, setState] = createSignal<{
      title: string;
      status: string;
      count: number;
      disabledField: string;
      action: string;
    }>({
      title: "",
      status: "bad",
      count: 5,
      disabledField: "keep",
      action: "stay",
    });
    const singleton: DraftSingletonLike<{
      title: string;
      status: string;
      count: number;
      disabledField: string;
      action: string;
    }> = Object.assign(() => state(), {
      get: () => state(),
      set: (p: any) => setState((prev) => ({ ...prev, ...p })),
    });

    const draft = createDraft(singleton);
    const m = mount(root, () =>
      h.form(
        draft.formAttrs("/save", () => {}),
        h.input(draft.field("title")),
        h.select(draft.select("status"), h.option({ value: "bad" }, "Bad"), h.option({ value: "ok" }, "OK")),
        h.input({ name: "count", value: "99" }),
        h.input({ name: "disabledField", value: "changed", disabled: true }),
        h.button({ name: "action", value: "clicked", type: "submit" }, "Save"),
      ),
    );

    const form = root.querySelector("form") as HTMLFormElement;
    const titleEl = form.querySelector('input[name="title"]') as HTMLInputElement;
    const selectEl = form.querySelector('select[name="status"]') as HTMLSelectElement;

    // 2.7: Destructured insert works without `this`
    const { insert } = draft;
    expect(insert(handle, { code: "C-1", title: "", status: "bad" })).toBeUndefined();
    flush();

    // 2.5: Both field errors exist; select has aria-invalid="true"
    expect(draft.error("title")).toBe("Title required");
    expect(draft.error("status")).toBe("Bad status");
    expect(selectEl.getAttribute("aria-invalid")).toBe("true");

    // Editing title clears ONLY title error; status error stays!
    titleEl.value = "Fixed";
    titleEl.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    expect(draft.error("title")).toBeUndefined();
    expect(draft.error("status")).toBe("Bad status");
    expect(selectEl.getAttribute("aria-invalid")).toBe("true");

    // Editing select clears status error & sets aria-invalid="false"
    selectEl.value = "ok";
    selectEl.dispatchEvent(new Event("change", { bubbles: true }));
    flush();
    expect(draft.error("status")).toBeUndefined();
    expect(draft.errorMessage()).toBeUndefined();
    expect(selectEl.getAttribute("aria-invalid")).toBe("false");

    // 2.6: formAttrs submit skips non-string (`count`), disabled (`disabledField`), and `<button>` (`action`)
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(draft.get().count).toBe(5);
    expect(draft.get().disabledField).toBe("keep");
    expect(draft.get().action).toBe("stay");

    // Valid destructured insert succeeds
    expect(insert(handle, { code: "C-1", title: "Fixed", status: "ok" })).toBeDefined();
    expect(inserts.length).toBe(1);

    m.unmount();
  });

  it("2.8 createSurfaceOutlet unmounts previous surface when next mountSurface throws", () => {
    let prevDisposed = false;
    let caughtErr: unknown;
    const prevSurface: SurfaceLike = {
      resolve: () => ({
        req: {},
        dispose: () => {
          prevDisposed = true;
        },
      }),
      render: () => h.div("Prev"),
    };
    const crashingSurface: SurfaceLike = {
      resolve: () => ({ req: {}, dispose: () => {} }),
      render: () => {
        throw new Error("boom");
      },
    };

    const [route, setRoute] = createSignal<"a" | "b">("a");
    const outletEl = document.createElement("div");
    const m = mount(root, () =>
      h.catchError(
        () => {
          createSurfaceOutlet(
            outletEl,
            route,
            (r) => ({ surface: r === "a" ? prevSurface : crashingSurface }),
            {},
          );
          return outletEl;
        },
        ({ error }) => {
          caughtErr = error;
          return h.div("Caught");
        },
      ),
    );
    expect(outletEl.textContent).toBe("Prev");
    expect(prevDisposed).toBe(false);

    setRoute("b");
    flush();
    expect(prevDisposed).toBe(true);
    expect(caughtErr).toBeInstanceOf(Error);
    expect((caughtErr as Error).message).toBe("boom");

    m.unmount();
  });
});

// ===========================================================================
// 3. Dialog (`packages/dom/src/dialog.ts`)
// ===========================================================================

describe("3. Dialog bugfixes", () => {
  it("3.1–3.3 prevents drag-select backdrop dismiss, ignores IME/prevented Escape in bubble phase, and filters hidden/inert/disabled focusables", async () => {
    const [open, setOpen] = createSignal(true);
    let closes = 0;

    const m = mount(root, () =>
      h.dialog({
        open,
        onClose: () => {
          closes++;
          setOpen(false);
        },
        target: root,
        backdropClass: "bd",
        dialogClass: "dlg",
        content: () =>
          h.div([
            h.div({ hidden: true }, h.button({ class: "b-hidden" }, "Hidden")),
            h.div({ inert: true } as any, h.button({ class: "b-inert" }, "Inert")),
            h.div({ "aria-hidden": "true" }, h.button({ class: "b-aria" }, "Aria")),
            h.fieldset({ disabled: true }, h.button({ class: "b-fs" }, "FS")),
            h.button({ class: "b-css", style: { display: "none" } }, "CSS"),
            h.button({ class: "b-vis", style: { visibility: "hidden" } }, "Vis"),
            h.button({ class: "b-ok1" }, "OK1"),
            h.button({ class: "b-ok2" }, "OK2"),
          ]),
      }),
    );
    flush();
    await Promise.resolve();

    const backdrop = root.querySelector(".bd") as HTMLElement;
    const ok1 = root.querySelector(".b-ok1") as HTMLButtonElement;
    const ok2 = root.querySelector(".b-ok2") as HTMLButtonElement;

    // 3.3: Hidden/inert/aria-hidden/fieldset[disabled]/display:none/visibility:hidden are skipped
    expect(document.activeElement).toBe(ok1);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(ok2);

    // 3.1: Pointerdown inside dialog + release/click on backdrop does NOT dismiss
    ok1.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    backdrop.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(closes).toBe(0);

    // 3.2: IME composing Escape does NOT dismiss
    const imeEsc = new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true });
    ok1.dispatchEvent(imeEsc);
    expect(closes).toBe(0);

    // 3.2: Child preventing default on Escape in bubble phase prevents dialog close
    ok1.addEventListener("keydown", (e) => {
      if (e.key === "Escape") e.preventDefault();
    }, { once: true });
    ok1.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(closes).toBe(0);

    // Real backdrop click (pointerdown on backdrop + click on backdrop) closes dialog
    backdrop.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    backdrop.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(closes).toBe(1);

    m.unmount();
  });
});

// ===========================================================================
// 4. Core DOM (`packages/dom/src/index.ts`)
// ===========================================================================

describe("4. Core DOM bugfixes", () => {
  it("4.1 & 4.2 matchOne supports numeric keys on UIVM streams, SSR without subscribing, safe Success/Failure -> empty transition, and disposed guard", () => {
    const stream = makeStream<string>({ "42": succ("Answer") });

    // 4.2 SSR: renders without subscribing
    const html = renderToHtml(() =>
      h.matchOne(stream, {
        key: 42,
        onSuccess: (v) => h.span(v),
        onEmpty: () => h.span("empty"),
      }),
    );
    expect(html).toContain("Answer");
    expect(stream.listenerCount()).toBe(0);

    // 4.2 + 4.1 Client: numeric key on UIVM stream + transition Success -> empty without crashing
    const m = mount(root, () =>
      h.matchOne(stream, {
        key: 42,
        onSuccess: (v) => h.span(v),
        onFailure: (cause) => h.span(() => String(cause())),
        onEmpty: () => h.span("empty"),
      }),
    );
    expect(root.textContent).toBe("Answer");

    // Success -> empty (must not throw in createSuccessAccessor)
    stream.emit([{ path: ["42"], value: AsyncResult.initial(false), weight: -1, clock: clock(1n, 0) }]);
    expect(root.textContent).toBe("empty");

    // Failure -> empty (must not throw in cause accessor)
    stream.emit([{ path: ["42"], value: AsyncResult.fail(Cause.fail("err")), weight: 1, clock: clock(2n, 0) }]);
    expect(root.textContent).toContain("err");
    stream.emit([{ path: ["42"], value: AsyncResult.initial(false), weight: -1, clock: clock(3n, 0) }]);
    expect(root.textContent).toBe("empty");

    m.unmount();
    expect(stream.listenerCount()).toBe(0);
  });

  it("4.3 & 4.6 hydrate preserves createKeyedList empty fallback, marks tag mismatch, and sweeps trailing stale SSR siblings", () => {
    const emptyStream = makeStream<{ title: string }>();

    // 4.3a: Empty list with stale SSR child preserves newly mounted empty fallback
    root.setAttribute("data-uivm-ssr", "true");
    root.innerHTML = `<ul><li>stale</li></ul>`;
    const m1 = hydrate(root, () =>
      h.keyedList(emptyStream, {
        tag: "ul",
        empty: () => h.li("Empty fallback"),
        render: () => h.li("Row"),
      }),
    );
    expect(root.innerHTML).toBe("<ul><li>Empty fallback</li></ul>");
    m1.unmount();

    // 4.3b: Tag mismatch marks cursor mismatched so hydrate replaces cleanly
    root.setAttribute("data-uivm-ssr", "true");
    root.innerHTML = `<div>wrong</div>`;
    const m2 = hydrate(root, () =>
      h.keyedList(emptyStream, {
        tag: "ul",
        empty: () => h.li("Clean"),
        render: () => h.li("Row"),
      }),
    );
    expect(root.innerHTML).toBe("<ul><li>Clean</li></ul>");
    m2.unmount();

    // 4.6: Trailing stale SSR siblings after adopted root are swept
    const Card = createTemplate((t) => t.div({ class: "card" }, "Hello"));
    root.innerHTML = `<div class="card">Hello</div><div class="stale">Extra</div><span>More</span>`;
    const ssrCard = root.firstChild;
    const m3 = hydrate(root, () => Card({}));
    expect(root.firstChild).toBe(ssrCard);
    expect(root.childNodes.length).toBe(1);
    m3.unmount();
  });

  it("4.4 & 4.5 unowned h.when, h.matchEntry, and h.bindInput debounce clean up on unmount", () => {
    vi.useFakeTimers();

    // 4.4: Unowned h.when & h.matchEntry memos are owned & disposed on unmount
    let whenReads = 0;
    let matchReads = 0;
    const [flag, setFlag] = createSignal(true);
    const [entry, setEntry] = createSignal<Entry<string, unknown>>(succ("ok"));

    const unownedWhen = h.div(
      h.when(() => (whenReads++, flag()), () => h.span("yes")),
      h.matchEntry(() => (matchReads++, entry()), { onSuccess: (v) => h.span(v) }),
    );
    const m1 = mount(root, unownedWhen);
    const whenBefore = whenReads;
    const matchBefore = matchReads;
    m1.unmount();

    setFlag(false);
    setEntry(succ("next"));
    flush();
    expect(whenReads).toBe(whenBefore);
    expect(matchReads).toBe(matchBefore);

    // 4.5: Unowned h.bindInput debounce timer is cleared on unmount
    const received: string[] = [];
    const unownedInput = h.input(h.bindInput(() => "", (v) => received.push(v), { debounceMs: 150 }));
    const m2 = mount(root, unownedInput);
    unownedInput.value = "abc";
    unownedInput.dispatchEvent(new Event("input", { bubbles: true }));
    m2.unmount();
    vi.advanceTimersByTime(300);
    expect(received).toEqual([]);
  });
});
