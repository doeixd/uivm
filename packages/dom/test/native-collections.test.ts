// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  collectionOptions,
  createCollection,
  createLiveQueryCollection,
  localOnlyCollectionOptions,
} from "@tanstack/db";
import { createSignal } from "solid-js";
import { activeKeyedListCount, flush, h, mount, row } from "../src/index.js";

describe("Direct TanStack DB Collection rendering & reactive row() lens (@doeixd/uivm/dom, Issue #1)", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    root.remove();
  });

  it("renders native TanStack DB collections directly in h.list with insert, update, delete, re-entry, and numeric keys", () => {
    const items = createCollection(
      localOnlyCollectionOptions<{ id: number; label: string }>({
        id: "dom:num-items",
        getKey: (r) => r.id,
        initialData: [
          { id: 1, label: "Alpha" },
          { id: 2, label: "Beta" },
        ],
      }),
    );

    let renderCalls = 0;
    const handle = mount(root, () =>
      h.list(items, {
        tag: "ul",
        empty: () => h.li([h.Class("empty")], ["No items"]),
        render: (entry) => {
          renderCalls++;
          return h.li([
            h.matchEntry(entry, {
              onSuccess: (item) => h.text(() => `${item().id}:${item().label}`),
            }),
          ]);
        },
      }),
    );

    expect(root.querySelectorAll("li").length).toBe(2);
    expect(root.textContent).toBe("1:Alpha2:Beta");
    expect(renderCalls).toBe(2);

    // In-place update does 0 extra slot renders
    items.update(1, (d) => {
      d.label = "Alpha Updated";
    });
    expect(root.textContent).toBe("1:Alpha Updated2:Beta");
    expect(renderCalls).toBe(2);

    // Delete all -> empty fallback; re-entry -> mounts cleanly
    items.delete(1);
    items.delete(2);
    expect(root.querySelector(".empty")?.textContent).toBe("No items");

    items.insert({ id: 1, label: "Reborn" });
    expect(root.querySelector(".empty")).toBeNull();
    expect(root.textContent).toBe("1:Reborn");

    // Unmount detaches observer without destroying borrowed collection
    handle.unmount();
    expect(activeKeyedListCount()).toBe(0);
    expect(items.size).toBe(1);
  });

  it("handles ordered live-query collection reordering and throws clearly for unresolved CollectionOptions", () => {
    const base = createCollection(
      localOnlyCollectionOptions<{ id: string; rank: number; name: string }>({
        id: "dom:ordered-base",
        getKey: (r) => r.id,
        initialData: [
          { id: "a", rank: 10, name: "First" },
          { id: "b", rank: 20, name: "Second" },
        ],
      }),
    );
    const ordered = createLiveQueryCollection((q) =>
      q
        .from({ item: base })
        .orderBy(({ item }) => item.rank, "asc"),
    );

    const handle = mount(root, () =>
      h.list(ordered, {
        tag: "ul",
        render: (entry) =>
          h.li([
            h.matchEntry(entry, {
              onSuccess: (item) => h.text(() => item().name),
            }),
          ]),
      }),
    );

    expect([...root.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["First", "Second"]);

    // Updating rank reorders DOM nodes in place!
    base.update("b", (d) => {
      d.rank = 1;
    });
    expect([...root.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["Second", "First"]);

    handle.unmount();

    // Unresolved CollectionOptions rejected clearly
    const descriptor = collectionOptions("dom:unresolved", () =>
      localOnlyCollectionOptions<{ id: string }>({ id: "dom:unresolved", getKey: (r) => r.id }),
    );
    expect(() =>
      mount(root, () =>
        h.list(descriptor as any, {
          render: () => h.div(),
        }),
      ),
    ).toThrow(/resolved Collection/i);
    expect(() => row(descriptor as any, "a")).toThrow(/resolved Collection/i);
  });

  it("supports reactive row(collection, keyAccessor) with clean old-key listener detachment", () => {
    const pins = createCollection(
      localOnlyCollectionOptions<{ issueId: string; note: string }>({
        id: "dom:row-lens",
        getKey: (r) => r.issueId,
        initialData: [
          { issueId: "i-1", note: "One" },
          { issueId: "i-2", note: "Two" },
        ],
      }),
    );

    const [selectedId, setSelectedId] = createSignal<string | undefined>("i-1");
    let textReads = 0;

    const handle = mount(root, () => {
      const currentPin = row(pins, selectedId);
      return h.div([
        h.span([h.Id("note")], [
          h.text(() => {
            textReads++;
            return currentPin()?.note ?? "missing";
          }),
        ]),
        h.span([h.Id("exists")], [h.text(() => String(currentPin.exists()))]),
      ]);
    });

    expect(root.querySelector("#note")!.textContent).toBe("One");
    expect(root.querySelector("#exists")!.textContent).toBe("true");

    // Switch reactive key to i-2 -> old key (i-1) listener MUST be detached!
    setSelectedId("i-2");
    flush();
    expect(root.querySelector("#note")!.textContent).toBe("Two");

    const readsBeforeOldKeyWrite = textReads;
    pins.update("i-1", (d) => {
      d.note = "One Mutated";
    });
    expect(textReads).toBe(readsBeforeOldKeyWrite);

    // Updating new key updates DOM reactively
    pins.update("i-2", (d) => {
      d.note = "Two Mutated";
    });
    expect(root.querySelector("#note")!.textContent).toBe("Two Mutated");

    // Deleting active key reflects explicit missing state
    pins.delete("i-2");
    expect(root.querySelector("#note")!.textContent).toBe("missing");
    expect(root.querySelector("#exists")!.textContent).toBe("false");

    handle.unmount();
  });

  it("updates 1 row in a 10,000-row native collection in O(1) with 0 full scans and keeps @doeixd/uivm/dom free of @tanstack/db", () => {
    const initialData = Array.from({ length: 10_000 }, (_, i) => ({
      id: `r-${i}`,
      title: `Row ${i}`,
    }));
    const big = createCollection(
      localOnlyCollectionOptions<{ id: string; title: string }>({
        id: "dom:10k",
        getKey: (r) => r.id,
        initialData,
      }),
    );

    let keysCalls = 0;
    const origKeys = big.keys.bind(big);
    (big as any).keys = () => {
      keysCalls++;
      return origKeys();
    };

    let renders = 0;
    const handle = mount(root, () =>
      h.list(big, {
        tag: "ul",
        render: (entry, k) => {
          renders++;
          return h.li([h.DataKey(k)], [
            h.matchEntry(entry, {
              onSuccess: (r) => h.text(() => r().title),
            }),
          ]);
        },
      }),
    );

    expect(renders).toBe(10_000);
    const keysAfterMount = keysCalls;

    const t0 = performance.now();
    big.update("r-5000", (d) => {
      d.title = "Row 5000 Edited";
    });
    const elapsedMs = performance.now() - t0;

    // 0 additional keys() full scans, 0 extra row renders, exact DOM node updated!
    expect(keysCalls).toBe(keysAfterMount);
    expect(renders).toBe(10_000);
    expect(root.querySelector('[data-key="r-5000"]')!.textContent).toBe("Row 5000 Edited");
    expect(elapsedMs).toBeLessThan(50);

    handle.unmount();
    expect(activeKeyedListCount()).toBe(0);

    // Confirm DOM-only users do not pull in @tanstack/db runtime
    const domDist = readFileSync(resolve(process.cwd(), "packages/dom/dist/index.js"), "utf8");
    expect(domDist).not.toMatch(/from\s+["']@tanstack\/db/);
    expect(domDist).not.toMatch(/import\s+["']@tanstack\/db/);
  });

  it("handles h.matchOne explicit key selection and loading -> ready-empty -> present transitions", () => {
    // Minimal async-status CollectionLike simulating loading -> ready-empty -> insert -> delete
    const map = new Map<number, { id: number; name: string }>();
    let status: "loading" | "ready" = "loading";
    const changeListeners = new Set<(c: any[]) => void>();
    const statusListeners = new Set<() => void>();
    const asyncColl = {
      id: "dom:async-matchone",
      get status() {
        return status;
      },
      get: (k: number) => map.get(k),
      keys: () => map.keys(),
      entries: () => map.entries(),
      on: (ev: string, fn: () => void) => {
        if (ev === "status:change") statusListeners.add(fn);
        return () => statusListeners.delete(fn);
      },
      subscribeChanges: (fn: (c: any[]) => void) => {
        changeListeners.add(fn);
        return () => changeListeners.delete(fn);
      },
    };

    const handle = mount(root, () =>
      h.div([
        h.matchOne(asyncColl, {
          key: 42,
          onInitial: () => h.span([h.Class("loading")], ["Loading..."]),
          onEmpty: () => h.span([h.Class("empty")], ["Not found"]),
          onSuccess: (item) => h.span([h.Class("found")], [h.text(() => item().name)]),
        }),
      ]),
    );

    expect(root.querySelector(".loading")?.textContent).toBe("Loading...");

    // Transition loading -> ready with 0 rows -> shows onEmpty
    status = "ready";
    for (const l of statusListeners) l();
    expect(root.querySelector(".empty")?.textContent).toBe("Not found");

    // Insert key 42 -> shows onSuccess
    map.set(42, { id: 42, name: "Answer" });
    for (const l of changeListeners) l([{ type: "insert", key: 42, value: { id: 42, name: "Answer" } }]);
    expect(root.querySelector(".found")?.textContent).toBe("Answer");

    // Delete key 42 -> returns to onEmpty
    map.delete(42);
    for (const l of changeListeners) l([{ type: "delete", key: 42 }]);
    expect(root.querySelector(".empty")?.textContent).toBe("Not found");

    handle.unmount();
    expect(changeListeners.size).toBe(0);
    expect(statusListeners.size).toBe(0);
  });
});
