// @vitest-environment happy-dom
import { createSignal, onCleanup } from "solid-js";
import { afterEach, describe, expect, it } from "vitest";
import { AsyncResult } from "@doeixd/uivm-core";
import {
  BasicIndex,
  createCollection,
  createServer,
  createInMemoryTransport,
  defineDb,
  localOnlyCollectionOptions,
  singleton,
  table,
  view,
} from "@doeixd/uivm-planner";
import { createTestApp } from "@doeixd/uivm-planner/testing";
import { activeKeyedListCount, flush, h, mount, row } from "../src/index.js";
import { renderToHtml } from "../src/ssr.js";

const wait = (ms = 40) => new Promise((r) => setTimeout(r, ms));

afterEach(() => {
  document.body.innerHTML = "";
  expect(activeKeyedListCount()).toBe(0);
});

describe("Follow-up 1 & 3: row() lens (Collection + MountedView) & WritableField bindings", () => {
  it("supports row() on native Collection with numeric key 0 and reactive key detachment via undefined", () => {
    const coll = createCollection(
      localOnlyCollectionOptions<{ id: number; label: string }>({
        id: "fu-row-num",
        getKey: (r) => r.id,
        autoIndex: "eager",
        defaultIndexType: BasicIndex,
      }),
    );
    coll.insert({ id: 0, label: "Zero Row" });
    coll.insert({ id: 2, label: "Two Row" });

    const [activeId, setActiveId] = createSignal<number | undefined>(0);
    const container = document.createElement("div");
    document.body.appendChild(container);

    let lensRef: ReturnType<typeof row<{ id: number; label: string }, number>> | undefined;
    const handle = mount(container, () => {
      const lens = row(coll, activeId);
      lensRef = lens;
      return h.div([], [
        h.span([h.Attr("data-val", "true")], [h.text(() => lens.value()?.label ?? "NONE")]),
        h.span([h.Attr("data-exists", "true")], [h.text(() => String(lens.exists()))]),
      ]);
    });

    expect(container.querySelector("[data-val]")!.textContent).toBe("Zero Row");
    expect(container.querySelector("[data-exists]")!.textContent).toBe("true");

    // Mutate numeric key 0 -> updates reactively
    coll.update(0, (d) => {
      d.label = "Zero Updated";
    });
    flush();
    expect(container.querySelector("[data-val]")!.textContent).toBe("Zero Updated");

    // Switch key to undefined -> detaches cleanly
    setActiveId(undefined);
    flush();
    expect(container.querySelector("[data-val]")!.textContent).toBe("NONE");
    expect(container.querySelector("[data-exists]")!.textContent).toBe("false");
    expect(lensRef?.entry()).toBeUndefined();

    // Re-attach to key 2
    setActiveId(2);
    flush();
    expect(container.querySelector("[data-val]")!.textContent).toBe("Two Row");

    handle.unmount();
    void coll.cleanup();
  });

  it("supports row() on MountedView exposing .value(), .entry(), waiting, and Failure rollback state", async () => {
    interface Item {
      id: string;
      title: string;
    }
    const items = table<Item>("items");
    const allItems = view("allItems", {
      from: { items },
      query: (q, t) =>
        q
          .from({ i: t.items })
          .select(({ i }) => ({ id: i.id, title: i.title }))
          .orderBy(({ i }) => i.id),
    });

    let rejectWrites = false;
    const app = createTestApp({
      tables: [items],
      views: [allItems],
      initialData: { items: [{ id: "i-1", title: "Original" }] },
      server: {
        authorize: () => !rejectWrites,
      },
    });
    const mounted = app.client.mount(allItems);
    await wait(40);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const [selectedId, setSelectedId] = createSignal<string | undefined>("i-1");
    const handle = mount(container, () => {
      const lens = row(mounted, selectedId);
      return h.div([], [
        h.span([h.Attr("data-title", "true")], [h.text(() => lens.value()?.title ?? "NONE")]),
        h.span([h.Attr("data-tag", "true")], [h.text(() => lens.entry()?._tag ?? "NONE")]),
      ]);
    });

    expect(container.querySelector("[data-title]")!.textContent).toBe("Original");
    expect(container.querySelector("[data-tag]")!.textContent).toBe("Success");

    // Reject write -> Failure entry surfaced on lens.entry()
    rejectWrites = true;
    const tx = app.client.tx.patch(items, "i-1", { title: "Denied" });
    await tx.settled.catch(() => {});
    await wait(40);
    flush();
    expect(container.querySelector("[data-tag]")!.textContent).toBe("Failure");

    // Switching key to undefined detaches cleanly
    setSelectedId(undefined);
    flush();
    expect(container.querySelector("[data-title]")!.textContent).toBe("NONE");

    handle.unmount();
    mounted.dispose();
    app.dispose();
  });

  it("demultiplexes many row(stream, key) lenses onto 1 shared stream subscription with O(1) per-key invalidation and clean teardown", () => {
    const entries = new Map<string, any>();
    const listeners = new Set<(deltas: readonly any[]) => void>();
    let subCalls = 0;
    for (let i = 0; i < 50; i++) {
      entries.set(`k${i}`, AsyncResult.success({ id: `k${i}`, count: i }, { waiting: false }));
    }
    const stream = {
      keys: () => [...entries.keys()],
      get: (k: string) => entries.get(k),
      entries: () => entries,
      subscribe: (l: (d: readonly any[]) => void) => {
        subCalls++;
        listeners.add(l);
        return () => listeners.delete(l);
      },
      dispose() {},
    };

    let renders0 = 0;
    let renders1 = 0;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, () =>
      h.div(
        [],
        Array.from({ length: 50 }, (_, i) => {
          const lens = row(stream as any, `k${i}`);
          return h.span([h.Attr("data-k", `k${i}`)], [
            h.text(() => {
              if (i === 0) renders0++;
              if (i === 1) renders1++;
              return String(lens.value()?.count ?? "");
            }),
          ]);
        }),
      ),
    );

    expect(subCalls).toBe(1);
    expect(listeners.size).toBe(1);
    expect(renders0).toBe(1);
    expect(renders1).toBe(1);

    const next0 = AsyncResult.success({ id: "k0", count: 999 }, { waiting: false });
    entries.set("k0", next0);
    for (const l of [...listeners]) {
      l([{ path: ["k0"], value: next0, weight: 1, clock: { serverLsn: 1n, clientSeq: 0 } }]);
    }
    expect(container.querySelector('[data-k="k0"]')!.textContent).toBe("999");
    expect(renders0).toBe(2);
    expect(renders1).toBe(1);

    handle.unmount();
    expect(listeners.size).toBe(0);
  });

  it("binds WritableField<T> cleanly across h.bindInput (with debounce cleanup), h.bindCheckbox, and h.bindSelect", async () => {
    const db = defineDb({
      filters: singleton({
        search: "",
        compact: false,
        status: "all" as "all" | "open" | "done",
      }),
    });
    const mem = createInMemoryTransport();
    createServer({ transport: mem.server, tables: [], views: [] });
    const client = db.createClient({ transport: mem.client, persist: false });

    const container = document.createElement("div");
    document.body.appendChild(container);

    const handle = mount(container, () =>
      h.div([], [
        h.input([
          h.Attr("data-search", "true"),
          h.bindInput(client.db.filters.field("search"), { debounceMs: 30 }),
        ]),
        h.input([
          h.Attr("data-compact", "true"),
          h.bindCheckbox(client.db.filters.field("compact")),
        ]),
        h.select(
          [h.Attr("data-status", "true"), h.bindSelect(client.db.filters.field("status"))],
          [
            h.option([h.Value("all")], ["All"]),
            h.option([h.Value("open")], ["Open"]),
            h.option([h.Value("done")], ["Done"]),
          ],
        ),
      ]),
    );

    const searchEl = container.querySelector("[data-search]") as HTMLInputElement;
    const compactEl = container.querySelector("[data-compact]") as HTMLInputElement;
    const statusEl = container.querySelector("[data-status]") as HTMLSelectElement;

    // Debounced input writes after debounceMs
    searchEl.value = "hello";
    searchEl.dispatchEvent(new Event("input", { bubbles: true }));
    expect(client.db.filters.get().search).toBe("");
    await wait(50);
    expect(client.db.filters.get().search).toBe("hello");

    // External state reset updates input value immediately!
    client.db.filters.set({ search: "" });
    flush();
    expect(searchEl.value).toBe("");

    // Checkbox & Select write directly
    compactEl.checked = true;
    compactEl.dispatchEvent(new Event("change", { bubbles: true }));
    expect(client.db.filters.get().compact).toBe(true);

    statusEl.value = "done";
    statusEl.dispatchEvent(new Event("change", { bubbles: true }));
    expect(client.db.filters.get().status).toBe("done");

    // Pending debounce cancels cleanly on unmount without writing after dispose
    searchEl.value = "after-unmount";
    searchEl.dispatchEvent(new Event("input", { bubbles: true }));
    handle.unmount();
    await wait(50);
    expect(client.db.filters.get().search).toBe("");

    // Compile-time type guard checks (never executed at runtime)
    if (false as boolean) {
      // @ts-expect-error WritableField<boolean> is not assignable to h.bindInput
      h.bindInput(client.db.filters.field("compact"));
      // @ts-expect-error WritableField<string> is not assignable to h.bindCheckbox
      h.bindCheckbox(client.db.filters.field("search"));
    }

    client.dispose();
  });
});

describe("Follow-up 4: Solid 2.0 control flow (h.for, h.repeat, keyed h.show, h.switch/h.match, h.matchTag) + SSR", () => {
  it("h.for preserves DOM nodes & focus on value-keyed reorder, preserves node on custom-keyed object replacement, and supports positional keyed: false", () => {
    const a = { id: "a", label: "Alpha" };
    const b = { id: "b", label: "Beta" };
    const c = { id: "c", label: "Gamma" };
    const [valItems, setValItems] = createSignal([a, b, c]);

    const [customItems, setCustomItems] = createSignal([
      { id: "1", title: "First" },
      { id: "2", title: "Second" },
    ]);

    const [posItems, setPosItems] = createSignal(["x", "y"]);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, () =>
      h.div([], [
        h.ul(
          [h.Attr("data-val-list", "true")],
          [
            h.for(valItems, (item, idx) =>
              h.li([h.Attr("data-val-id", item.id)], [
                h.input([h.Attr("data-val-input", item.id), h.Value(item.label)]),
                h.span([h.Attr("data-val-idx", item.id)], [h.text(() => idx())]),
              ]),
            ),
          ],
        ),
        h.ul(
          [h.Attr("data-custom-list", "true")],
          [
            h.for(customItems, {
              keyed: (m) => m.id,
              fallback: () => h.li([h.Attr("data-custom-empty", "true")], ["Empty"]),
              render: (item, idx) =>
                h.li([h.Attr("data-custom-id", item().id)], [
                  h.input([h.Attr("data-custom-input", item().id)]),
                  h.span([h.Attr("data-custom-title", item().id)], [
                    h.text(() => `${idx()}:${item().title}`),
                  ]),
                ]),
            }),
          ],
        ),
        h.ul(
          [h.Attr("data-pos-list", "true")],
          [
            h.for(posItems, {
              keyed: false,
              render: (item, i) =>
                h.li([h.Attr("data-pos-idx", String(i))], [h.text(() => `${i}=${item()}`)]),
            }),
          ],
        ),
      ]),
    );

    // 1. Value-keyed: focus input inside row A, reorder [a, b, c] -> [c, a, b]
    const nodeABefore = container.querySelector('[data-val-id="a"]');
    const inputABefore = container.querySelector('[data-val-input="a"]') as HTMLInputElement;
    inputABefore.focus();
    setValItems([c, a, b]);
    flush();
    expect(container.querySelector('[data-val-id="a"]')).toBe(nodeABefore);
    expect(document.activeElement).toBe(inputABefore);
    expect(
      Array.from(container.querySelectorAll("[data-val-id]")).map((el) => el.getAttribute("data-val-id")),
    ).toEqual(["c", "a", "b"]);
    expect(container.querySelector('[data-val-idx="a"]')!.textContent).toBe("1");

    // 2. Custom-keyed: type unsaved value in input, replace with brand-new object sharing id "1"
    const customNode1Before = container.querySelector('[data-custom-id="1"]');
    const customInput1 = container.querySelector('[data-custom-input="1"]') as HTMLInputElement;
    customInput1.value = "unsaved draft";
    setCustomItems([
      { id: "1", title: "First Updated" },
      { id: "2", title: "Second" },
    ]);
    flush();
    expect(container.querySelector('[data-custom-id="1"]')).toBe(customNode1Before);
    expect(customInput1.value).toBe("unsaved draft");
    expect(container.querySelector('[data-custom-title="1"]')!.textContent).toBe("0:First Updated");

    // Fallback when emptied
    setCustomItems([]);
    flush();
    expect(container.querySelector("[data-custom-empty]")!.textContent).toBe("Empty");

    // 3. Positional keyed: false keeps same <li> DOM node at index 0 when value changes
    const posNode0 = container.querySelector('[data-pos-idx="0"]');
    setPosItems(["x-updated", "y"]);
    flush();
    expect(container.querySelector('[data-pos-idx="0"]')).toBe(posNode0);
    expect(posNode0!.textContent).toBe("0=x-updated");

    handle.unmount();
  });

  it("h.for live mode supports numeric-key TanStack Collection & UIVM MountedView with 0 sibling remounts and onFailure", async () => {
    const numColl = createCollection(
      localOnlyCollectionOptions<{ id: number; name: string }>({
        id: "fu4-num-coll",
        getKey: (r) => r.id,
        autoIndex: "eager",
        defaultIndexType: BasicIndex,
      }),
    );
    numColl.insert({ id: 0, name: "Zero" });
    numColl.insert({ id: 1, name: "One" });

    const items = table<{ id: string; title: string }>("fu4_items");
    const itemsView = view("fu4_items_view", {
      from: { items },
      query: (q, t) =>
        q
          .from({ i: t.items })
          .select(({ i }) => ({ id: i.id, title: i.title }))
          .orderBy(({ i }) => i.id),
    });
    let deny = false;
    const app = createTestApp({
      tables: [items],
      views: [itemsView],
      initialData: { fu4_items: [{ id: "a", title: "Item A" }, { id: "b", title: "Item B" }] },
      server: {
        authorize: () => !deny,
      },
    });
    const mounted = app.client.mount(itemsView);
    await wait(40);

    const seenKeyTypes: string[] = [];
    let siblingRenderCount = 0;
    let failureCalls = 0;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, () =>
      h.div([], [
        h.for(numColl, {
          tag: "ul",
          itemTag: "li",
          itemAttrs: (k) => {
            seenKeyTypes.push(typeof k);
            return [h.Attr("data-num-key", String(k))];
          },
          render: (rowVal, key) => {
            if (key === 1) siblingRenderCount++;
            return h.span([], [h.text(() => `${key}:${rowVal().name}`)]);
          },
        }),
        h.for(mounted, {
          tag: "ul",
          itemTag: "li",
          itemAttrs: (k) => [h.Attr("data-view-key", k)],
          onFailure: () => {
            failureCalls++;
            return h.span([h.Attr("data-failed", "true")], ["FAILED"]);
          },
          render: (rowVal) => h.span([], [h.text(() => rowVal().title)]),
        }),
      ]),
    );

    expect(seenKeyTypes.every((t) => t === "number")).toBe(true);
    expect(siblingRenderCount).toBe(1);

    // Update row 0 -> sibling row 1 does NOT remount!
    numColl.update(0, (d) => {
      d.name = "Zero V2";
    });
    flush();
    expect(siblingRenderCount).toBe(1);
    expect(container.querySelector('[data-num-key="0"]')!.textContent).toBe("0:Zero V2");

    // Rejected optimistic edit on UIVM view reaches onFailure once
    deny = true;
    await app.client.tx.patch(items, "a", { title: "Denied" }).settled.catch(() => {});
    await wait(40);
    flush();
    expect(failureCalls).toBe(1);
    expect(container.querySelector('[data-view-key="a"] [data-failed]')!.textContent).toBe("FAILED");

    handle.unmount();
    mounted.dispose();
    app.dispose();
    void numColl.cleanup();
  });

  it("h.repeat, keyed h.show (admitting numeric 0), h.switch / h.match, and h.matchTag preserve branches, short-circuit, and clean up once", () => {
    const [count, setCount] = createSignal(2);
    const [selected, setSelected] = createSignal<number | undefined>(0);
    const [status, setStatus] = createSignal<"backlog" | "done">("backlog");
    const [flagA, setFlagA] = createSignal(true);
    const [flagB, setFlagB] = createSignal(true);
    type Mode =
      | { readonly _tag: "Edit"; readonly draft: string }
      | { readonly _tag: "Confirm"; readonly count: number };
    const [mode, setMode] = createSignal<Mode>({ _tag: "Edit", draft: "A" });

    let showCleanups = 0;
    let showMounts = 0;
    let switchCleanups = 0;
    let branchBChecked = 0;
    let editMounts = 0;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, () =>
      h.div([], [
        // h.repeat with from + fallback
        h.div([h.Attr("data-rep", "true")], [
          h.repeat({
            count,
            from: 1,
            fallback: () => h.span([h.Attr("data-rep-empty", "true")], ["0 items"]),
            render: (i) => h.span([h.Attr("data-rep-i", String(i))], [`#${i}`]),
          }),
        ]),
        // Keyed h.show admitting numeric 0!
        h.div([h.Attr("data-show", "true")], [
          h.show({
            when: selected,
            keyed: true,
            fallback: () => h.span([], ["No selection"]),
            render: (id) => {
              showMounts++;
              onCleanup(() => showCleanups++);
              return h.span([h.Attr("data-show-id", String(id))], [`Selected ${id}`]);
            },
          }),
        ]),
        // Discriminant table h.switch
        h.div([h.Attr("data-sw-table", "true")], [
          h.switch(status, {
            backlog: () => {
              onCleanup(() => switchCleanups++);
              return h.span([], ["BACKLOG"]);
            },
            done: () => h.span([], ["DONE"]),
          }),
        ]),
        // Ordered short-circuiting h.switch([h.match(...)])
        h.div([h.Attr("data-sw-match", "true")], [
          h.switch(
            [
              h.match(flagA, () => h.span([], ["Branch A"])),
              h.match(
                () => {
                  branchBChecked++;
                  return flagB();
                },
                () => h.span([], ["Branch B"]),
              ),
            ],
            () => h.span([], ["Fallback"]),
          ),
        ]),
        // Effect _tag union h.matchTag retaining branch across same-tag updates
        h.div([h.Attr("data-mtag", "true")], [
          h.matchTag(mode, {
            Edit: (m) => {
              editMounts++;
              return h.span([h.Attr("data-edit-draft", "true")], [h.text(() => m().draft)]);
            },
            Confirm: (m) =>
              h.span([h.Attr("data-confirm", "true")], [h.text(() => `Confirm ${m().count}`)]),
          }),
        ]),
      ]),
    );

    // h.repeat initial [1, 2] -> grow to [1, 2, 3] keeping node #1 -> shrink to 0 showing fallback
    const rep1 = container.querySelector('[data-rep-i="1"]');
    setCount(3);
    flush();
    expect(container.querySelector('[data-rep-i="1"]')).toBe(rep1);
    expect(container.querySelectorAll("[data-rep-i]").length).toBe(3);
    setCount(0);
    flush();
    expect(container.querySelector("[data-rep-empty]")!.textContent).toBe("0 items");

    // Keyed h.show: numeric 0 rendered truthy! Changing 0 -> 1 cleans up old branch once and remounts!
    expect(container.querySelector('[data-show-id="0"]')!.textContent).toBe("Selected 0");
    expect(showMounts).toBe(1);
    setSelected(1);
    flush();
    expect(showCleanups).toBe(1);
    expect(showMounts).toBe(2);
    expect(container.querySelector('[data-show-id="1"]')!.textContent).toBe("Selected 1");

    // Discriminant table h.switch
    expect(container.querySelector("[data-sw-table]")!.textContent).toBe("BACKLOG");
    setStatus("done");
    flush();
    expect(switchCleanups).toBe(1);
    expect(container.querySelector("[data-sw-table]")!.textContent).toBe("DONE");

    // Ordered h.switch short-circuits: Branch B predicate was NEVER called while Branch A won!
    expect(container.querySelector("[data-sw-match]")!.textContent).toBe("Branch A");
    expect(branchBChecked).toBe(0);
    setFlagA(false);
    flush();
    expect(branchBChecked).toBe(1);
    expect(container.querySelector("[data-sw-match]")!.textContent).toBe("Branch B");
    setFlagB(false);
    flush();
    expect(container.querySelector("[data-sw-match]")!.textContent).toBe("Fallback");

    // h.matchTag retains Edit branch across Edit("A") -> Edit("B") and remounts on Confirm
    expect(editMounts).toBe(1);
    expect(container.querySelector("[data-edit-draft]")!.textContent).toBe("A");
    setMode({ _tag: "Edit", draft: "B" });
    flush();
    expect(editMounts).toBe(1);
    expect(container.querySelector("[data-edit-draft]")!.textContent).toBe("B");
    setMode({ _tag: "Confirm", count: 4 });
    flush();
    expect(container.querySelector("[data-confirm]")!.textContent).toBe("Confirm 4");

    handle.unmount();
  });

  it("renders h.for, h.repeat, keyed h.show, h.switch, and h.matchTag cleanly under SSR renderToHtml", () => {
    const html = renderToHtml(() =>
      h.div([], [
        h.ul([], [h.for(["a", "b"], (x, i) => h.li([], [`${i()}:${x}`]))]),
        h.div([], [h.repeat(2, (i) => h.span([], [`r${i}`]))]),
        h.show({ when: () => 0 as number | undefined, keyed: true, render: (n) => h.b([], [`k${n}`]) }),
        h.switch(() => "done" as "backlog" | "done", {
          backlog: () => h.i([], ["no"]),
          done: () => h.i([], ["yes"]),
        }),
        h.switch([h.match(() => "hit", (v) => h.u([], [v()]))]),
        h.matchTag(
          () => ({ _tag: "Ready", msg: "ok" }) as { _tag: "Ready"; msg: string } | { _tag: "Idle" },
          {
            Ready: (r) => h.em([], [r().msg]),
            Idle: () => h.em([], ["idle"]),
          },
        ),
      ]),
    );

    expect(html).toContain("<li>0:a</li>");
    expect(html).toContain("<li>1:b</li>");
    expect(html).toContain("<span>r0</span>");
    expect(html).toContain("<span>r1</span>");
    expect(html).toContain("<b>k0</b>");
    expect(html).toContain("<i>yes</i>");
    expect(html).toContain("<u>hit</u>");
    expect(html).toContain("<em>ok</em>");
  });
});
