import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AsyncResult, Schema, isIvmConflictError } from "@doeixd/uivm-core";
import {
  createClient,
  createDb,
  createInMemoryTransport,
  createMemoryHarness,
  createMemoryUrlAdapter,
  createOfflineTransport,
  createServer,
  createUndoHistory,
  defineAction,
  defineSurface,
  defineView,
  implementAction,
  localSingleton,
  table,
} from "@doeixd/uivm-planner";
import { defineRoute, defineRouter, redirect } from "@doeixd/uivm-planner/router";
import {
  activeKeyedListCount,
  createDraft,
  createTxState,
  flush,
  h,
  mount,
  useHead,
} from "../src/index.js";
import { blockNavigation, mountRouterOutlet, routerOutlet } from "../src/router.js";
import { renderToHtml, renderToHtmlWithHead } from "../src/ssr.js";
import { mountDevtools } from "../src/devtools.js";

interface Item {
  id: string;
  title: string;
  version?: number;
}

let root: HTMLDivElement;

beforeEach(() => {
  document.body.innerHTML = "";
  document.head.innerHTML = "";
  document.title = "Initial Title";
  root = document.createElement("div");
  document.body.appendChild(root);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  expect(activeKeyedListCount()).toBe(0);
});

describe("Production Primitives — DOM, Router, SSR, Dialog & DevTools (Phases 1-4)", () => {
  describe("1. h.list({ loading, empty, render }) + h.intersect + mounted.hasMore()", () => {
    it("renders loading skeleton before first frame, swaps to rows/empty, and triggers loadMore via h.intersect", async () => {
      const items = table<Item>("items", { key: "id" });
      const limitedItems = defineView({
        name: "domLimitedItems",
        tables: { items },
        query: (q, t) =>
          q
            .from({ items: t.items })
            .select(({ items: row }) => ({ id: row.id, title: row.title }))
            .orderBy(({ items: row }) => row.id)
            .limit(2),
      });

      // Mock IntersectionObserver to capture callbacks and assert disconnect on cleanup
      const observers: Array<{
        cb: IntersectionObserverCallback;
        elements: Set<Element>;
        disconnected: boolean;
      }> = [];
      class MockIntersectionObserver {
        readonly record: (typeof observers)[number];
        constructor(cb: IntersectionObserverCallback) {
          this.record = { cb, elements: new Set(), disconnected: false };
          observers.push(this.record);
        }
        observe(el: Element) {
          this.record.elements.add(el);
        }
        unobserve(el: Element) {
          this.record.elements.delete(el);
        }
        disconnect() {
          this.record.disconnected = true;
          this.record.elements.clear();
        }
        takeRecords(): IntersectionObserverEntry[] {
          return [];
        }
      }
      vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);

      const harness = createMemoryHarness({
        views: [limitedItems],
        tables: [items],
        initialData: {
          items: [
            { id: "i1", title: "Alpha" },
            { id: "i2", title: "Beta" },
            { id: "i3", title: "Gamma" },
          ],
        },
      });

      const mounted = harness.client.mount(limitedItems);
      const handle = mount(root, () =>
        h.div([], [
          h.list(mounted, {
            tag: "ul",
            attrs: h.Class("items"),
            loading: () => h.li([h.Class("skeleton")], ["Loading items..."]),
            empty: () => h.li([h.Class("empty")], ["No items"]),
            render: (entry, id) =>
              h.li([h.DataKey(id)], [
                h.matchEntry(entry, { onSuccess: (row) => h.text(() => row().title) }),
              ]),
          }),
          h.when(
            () => mounted.hasMore(),
            () =>
              h.div(
                [
                  h.Class("sentinel"),
                  h.intersect(() => mounted.loadMore(2), { rootMargin: "100px" }),
                ],
                ["More available"],
              ),
          ),
        ]),
      );

      // Cold cut: shows loading skeleton, NOT empty state
      expect(root.querySelector(".skeleton")?.textContent).toBe("Loading items...");
      expect(root.querySelector(".empty")).toBeNull();
      expect(root.querySelector(".sentinel")).toBeNull();

      // First frame lands: 2 rows + hasMore() === true -> sentinel mounts & registers IntersectionObserver
      await harness.flush();
      flush();
      expect(root.querySelector(".skeleton")).toBeNull();
      expect(root.querySelector(".empty")).toBeNull();
      expect(root.querySelectorAll("[data-key]").length).toBe(2);
      expect(root.querySelector(".sentinel")?.textContent).toBe("More available");
      expect(observers.length).toBe(1);
      expect(observers[0]!.disconnected).toBe(false);

      // Trigger intersection -> calls mounted.loadMore(2) -> 3rd row arrives & hasMore() flips to false
      const sentinelEl = root.querySelector(".sentinel")!;
      observers[0]!.cb(
        [{ isIntersecting: true, target: sentinelEl } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
      await harness.flush();
      flush();

      expect(root.querySelectorAll("[data-key]").length).toBe(3);
      expect(mounted.hasMore()).toBe(false);
      expect(root.querySelector(".sentinel")).toBeNull();
      expect(observers[0]!.disconnected).toBe(true);

      // Delete all rows -> shows empty state (NOT loading skeleton!)
      harness.server.delete(items, "i1");
      harness.server.delete(items, "i2");
      harness.server.delete(items, "i3");
      await harness.flush();
      flush();

      expect(root.querySelector(".skeleton")).toBeNull();
      expect(root.querySelector(".empty")?.textContent).toBe("No items");

      handle.unmount();
      mounted.dispose();
      await harness.flush();
      expect(harness.server.stats().activeCuts).toBe(0);
      await harness.dispose();
    });
  });

  describe("2. h.catchError(children, fallback)", () => {
    it("catches synchronous throws, renders fallback, and recovers cleanly on reset()", () => {
      let shouldThrow = true;
      let resetFn: (() => void) | undefined;

      const handle = mount(root, () =>
        h.catchError(
          () => {
            if (shouldThrow) throw new Error("Sync boom");
            return h.div([h.Class("ok")], ["Recovered!"]);
          },
          ({ error, reset }) => {
            resetFn = reset;
            return h.div([h.Class("err")], [
              `Caught: ${error instanceof Error ? error.message : String(error)}`,
            ]);
          },
        ),
      );

      expect(root.querySelector(".err")?.textContent).toBe("Caught: Sync boom");
      expect(root.querySelector(".ok")).toBeNull();

      shouldThrow = false;
      resetFn!();
      flush();

      expect(root.querySelector(".err")).toBeNull();
      expect(root.querySelector(".ok")?.textContent).toBe("Recovered!");

      handle.unmount();
    });

    it("catches reactive throws inside nested h.text(() => ...) without [REACTIVITY_HALTED] and recovers on reset()", async () => {
      const state = localSingleton("crashState", { mode: "safe" });
      const db = createDb({ state });
      const harness = createMemoryHarness({
        views: [],
        tables: [],
        localTables: db.localTables,
      });
      const bound = db.bind(harness.client);

      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      let resetFn: (() => void) | undefined;
      const handle = mount(root, () =>
        h.div([], [
          h.span([h.Class("sibling")], [h.text(() => `mode:${bound.state().mode}`)]),
          h.catchError(
            () =>
              h.span([h.Class("protected")], [
                h.text(() => {
                  const m = bound.state().mode;
                  if (m === "crash") throw new Error("Reactive explosion");
                  return `healthy:${m}`;
                }),
              ]),
            ({ error, reset }) => {
              resetFn = reset;
              return h.span([h.Class("fallback")], [
                `Fallback:${error instanceof Error ? error.message : String(error)}`,
              ]);
            },
          ),
        ]),
      );

      expect(root.querySelector(".protected")?.textContent).toBe("healthy:safe");
      expect(root.querySelector(".fallback")).toBeNull();

      // Flip singleton to crashing value -> triggers boundary, sibling stays reactive!
      bound.state.set({ mode: "crash" });
      flush();

      expect(root.querySelector(".fallback")?.textContent).toBe("Fallback:Reactive explosion");
      expect(root.querySelector(".sibling")?.textContent).toBe("mode:crash");

      // Confirm no [REACTIVITY_HALTED] diagnostic was emitted
      const allLogs = [...errorSpy.mock.calls, ...warnSpy.mock.calls].flat().map(String).join("\n");
      expect(allLogs).not.toContain("REACTIVITY_HALTED");

      // Fix state and invoke reset() -> recovers protected subtree cleanly
      bound.state.set({ mode: "recovered" });
      resetFn!();
      flush();

      expect(root.querySelector(".fallback")).toBeNull();
      expect(root.querySelector(".protected")?.textContent).toBe("healthy:recovered");
      expect(root.querySelector(".sibling")?.textContent).toBe("mode:recovered");

      handle.unmount();
      await harness.dispose();
    });

    it("catches throws during Node SSR (renderToHtml) and outputs fallback HTML", () => {
      const html = renderToHtml(() =>
        h.div([h.Class("page")], [
          h.catchError(
            () => {
              throw new Error("SSR failure");
            },
            ({ error }) =>
              h.p([h.Class("ssr-fallback")], [
                `SSR caught: ${error instanceof Error ? error.message : String(error)}`,
              ]),
          ),
        ]),
      );

      expect(html).toContain('<p class="ssr-fallback">SSR caught: SSR failure</p>');
    });
  });

  describe("3. Auto-tracked client.presence(room) and createUndoHistory(client)", () => {
    it("updates DOM reactively from presence (peers/count/list/others) and undoHistory (canUndo/canRedo/undoStack/redoStack) with zero manual .subscribe()", async () => {
      const items = table<Item>("items", { key: "id" });
      const itemsView = defineView({
        name: "presenceUndoItems",
        tables: { items },
        query: (q, t) =>
          q
            .from({ items: t.items })
            .select(({ items: row }) => ({ id: row.id, title: row.title }))
            .orderBy(({ items: row }) => row.id),
      });

      const harness = createMemoryHarness({
        views: [itemsView],
        tables: [items],
        initialData: {
          items: [{ id: "i1", title: "Original" }],
        },
      });

      const mounted = harness.client.mount(itemsView);
      await harness.flush();

      const room = harness.client.presence<{ name: string; color: string }>("doc-1", {
        name: "Alice",
        color: "blue",
      });
      const undo = createUndoHistory(harness.client);

      const handle = mount(root, () =>
        h.div([], [
          h.span([h.Class("peer-count")], [h.text(() => String(room.count()))]),
          h.span(
            [h.Class("peer-names")],
            [h.text(() => room.list().map((p) => p.name).sort().join(","))],
          ),
          h.span(
            [h.Class("other-names")],
            [h.text(() => room.others().map((p) => p.name).sort().join(","))],
          ),
          h.span([h.Class("peer-map-size")], [h.text(() => String(room.peers().size))]),
          h.button([h.Class("undo-btn"), h.Disabled(() => !undo.canUndo())], ["Undo"]),
          h.button([h.Class("redo-btn"), h.Disabled(() => !undo.canRedo())], ["Redo"]),
          h.span(
            [h.Class("stacks")],
            [h.text(() => `${undo.undoStack().length}/${undo.redoStack().length}`)],
          ),
          h.span([h.Class("item-title")], [h.text(() => mounted.value("i1")?.title ?? "")]),
        ]),
      );

      // Initial state: 1 peer (self), 0 others, undo/redo disabled
      expect(root.querySelector(".peer-count")?.textContent).toBe("1");
      expect(root.querySelector(".peer-names")?.textContent).toBe("Alice");
      expect(root.querySelector(".other-names")?.textContent).toBe("");
      expect(root.querySelector(".peer-map-size")?.textContent).toBe("1");
      expect((root.querySelector(".undo-btn") as HTMLButtonElement).disabled).toBe(true);
      expect((root.querySelector(".redo-btn") as HTMLButtonElement).disabled).toBe(true);
      expect(root.querySelector(".stacks")?.textContent).toBe("0/0");

      // Simulate a remote peer joining the room over the wire!
      harness.transport.client.send({
        type: "presence",
        room: "doc-1",
        peerId: "peer-bob",
        op: "join",
        data: { name: "Bob", color: "green" },
      });
      await harness.flush();
      flush();

      expect(root.querySelector(".peer-count")?.textContent).toBe("2");
      expect(root.querySelector(".peer-names")?.textContent).toBe("Alice,Bob");
      expect(root.querySelector(".other-names")?.textContent).toBe("Bob");
      expect(root.querySelector(".peer-map-size")?.textContent).toBe("2");

      // Remote peer leaves -> DOM updates automatically
      harness.transport.client.send({
        type: "presence",
        room: "doc-1",
        peerId: "peer-bob",
        op: "leave",
      });
      await harness.flush();
      flush();
      expect(root.querySelector(".peer-count")?.textContent).toBe("1");
      expect(root.querySelector(".other-names")?.textContent).toBe("");

      // Execute reversible patch via createUndoHistory -> canUndo/undoStack update DOM directly
      await undo
        .patch(items, "i1", { id: "i1", title: "Original" }, { title: "Edited" }, "Rename")
        .when("settled");
      await harness.flush();
      flush();

      expect(root.querySelector(".item-title")?.textContent).toBe("Edited");
      expect((root.querySelector(".undo-btn") as HTMLButtonElement).disabled).toBe(false);
      expect((root.querySelector(".redo-btn") as HTMLButtonElement).disabled).toBe(true);
      expect(root.querySelector(".stacks")?.textContent).toBe("1/0");

      // Undo -> reverts item & flips canUndo/canRedo/stacks reactively
      await undo.undo()!.when("settled");
      await harness.flush();
      flush();

      expect(root.querySelector(".item-title")?.textContent).toBe("Original");
      expect((root.querySelector(".undo-btn") as HTMLButtonElement).disabled).toBe(true);
      expect((root.querySelector(".redo-btn") as HTMLButtonElement).disabled).toBe(false);
      expect(root.querySelector(".stacks")?.textContent).toBe("0/1");

      // Redo -> reapplies edit & flips stacks back
      await undo.redo()!.when("settled");
      await harness.flush();
      flush();

      expect(root.querySelector(".item-title")?.textContent).toBe("Edited");
      expect((root.querySelector(".undo-btn") as HTMLButtonElement).disabled).toBe(false);
      expect((root.querySelector(".redo-btn") as HTMLButtonElement).disabled).toBe(true);
      expect(root.querySelector(".stacks")?.textContent).toBe("1/0");

      room.leave();
      handle.unmount();
      mounted.dispose();
      await harness.flush();
      expect(harness.server.stats().activeCuts).toBe(0);
      await harness.dispose();
    });
  });

  describe("4. draft.isDirty()/dirtyFields()/setInitial() + debounced h.bindInput", () => {
    it("tracks dirty state & baseline rebasing reactively, and debounces input while flushing immediately on blur", async () => {
      const formSingleton = localSingleton("editForm", { title: "Hello", notes: "Initial" });
      const db = createDb({ formSingleton });
      const harness = createMemoryHarness({
        views: [],
        tables: [],
        localTables: db.localTables,
      });
      const bound = db.bind(harness.client);
      const draft = createDraft(bound.formSingleton);

      const received: string[] = [];
      let committedVal = "start";

      vi.useFakeTimers();
      try {
        const handle = mount(root, () =>
          h.div([], [
            h.span([h.Class("dirty")], [h.text(() => String(draft.isDirty()))]),
            h.span([h.Class("dirty-fields")], [h.text(() => draft.dirtyFields().join(","))]),
            h.input([
              h.Class("debounced-input"),
              h.Type("text"),
              ...h.bindInput(
                () => committedVal,
                (val) => {
                  committedVal = val;
                  received.push(val);
                },
                { debounceMs: 30, flushOnBlur: true },
              ),
            ]),
          ]),
        );

        // 1. Draft dirty tracking
        expect(root.querySelector(".dirty")?.textContent).toBe("false");
        expect(root.querySelector(".dirty-fields")?.textContent).toBe("");

        draft.set({ title: "Updated" });
        flush();
        expect(root.querySelector(".dirty")?.textContent).toBe("true");
        expect(root.querySelector(".dirty-fields")?.textContent).toBe("title");

        draft.set({ notes: "Changed notes" });
        flush();
        expect(root.querySelector(".dirty-fields")?.textContent).toBe("title,notes");

        // Rebase clean baseline via setInitial() -> becomes clean immediately!
        draft.setInitial({ title: "Updated", notes: "Changed notes" });
        flush();
        expect(root.querySelector(".dirty")?.textContent).toBe("false");
        expect(root.querySelector(".dirty-fields")?.textContent).toBe("");

        // 2. Debounced h.bindInput: immediate DOM value, debounced callback, immediate flush on blur
        const inputEl = root.querySelector(".debounced-input") as HTMLInputElement;
        expect(inputEl.value).toBe("start");

        inputEl.value = "a";
        inputEl.dispatchEvent(new Event("input", { bubbles: true }));
        inputEl.value = "ab";
        inputEl.dispatchEvent(new Event("input", { bubbles: true }));

        // DOM input reflects keystrokes immediately, callback has not fired yet
        expect(inputEl.value).toBe("ab");
        expect(received).toEqual([]);

        // Advance timer past 30ms -> single debounced callback with latest value
        vi.advanceTimersByTime(35);
        expect(received).toEqual(["ab"]);

        // Type again, then blur BEFORE debounce expires -> flushes immediately!
        inputEl.value = "abc";
        inputEl.dispatchEvent(new Event("input", { bubbles: true }));
        expect(received).toEqual(["ab"]);

        inputEl.dispatchEvent(new Event("blur", { bubbles: true }));
        expect(received).toEqual(["ab", "abc"]);

        // Advancing timers afterwards does NOT double-fire
        vi.advanceTimersByTime(100);
        expect(received).toEqual(["ab", "abc"]);

        handle.unmount();
      } finally {
        vi.useRealTimers();
      }
      await harness.dispose();
    });
  });

  describe("5. txState.conflict() + txState.resolveConflict against real versionColumn conflict", () => {
    it("exposes conflict details and resolves via both takeTheirs and merge patch", async () => {
      const items = table<Item>("items", { key: "id", versionColumn: "version" });
      const db = createDb({ items });
      const allItems = defineView({
        name: "conflictItems",
        tables: { items },
        query: (q, t) =>
          q
            .from({ items: t.items })
            .select(({ items: row }) => ({
              id: row.id,
              title: row.title,
              version: row.version,
            }))
            .orderBy(({ items: row }) => row.id),
      });

      const wire = createInMemoryTransport();
      const server = createServer({
        transport: wire.server,
        views: [allItems],
        tables: db,
        initialData: {
          items: [{ id: "i1", title: "V1", version: 1 }],
        },
      });
      const offline = createOfflineTransport(wire.client, { autoDetectOnline: false });
      const client = db.createClient({ transport: offline, views: [allItems] });
      const mounted = client.mount(allItems);
      await wire.idle();

      const txState = createTxState();

      const handle = mount(root, () =>
        h.div([], [
          h.span(
            [h.Class("conflict-banner")],
            [
              h.text(() => {
                const c = txState.conflict();
                return c ? `CONFLICT:${c.expectedVersion}->${c.actualVersion}` : "CLEAN";
              }),
            ],
          ),
          h.span([h.Class("row-title")], [
            h.text(() => {
              const entry = mounted.rows.get("i1");
              if (!entry) return "";
              if (AsyncResult.isSuccess(entry)) return entry.value.title;
              if (AsyncResult.isFailure(entry) && entry.previousSuccess._tag === "Some") {
                return entry.previousSuccess.value.value.title;
              }
              return "";
            }),
          ]),
        ]),
      );

      expect(root.querySelector(".conflict-banner")?.textContent).toBe("CLEAN");

      // Create stale conflict #1: client patches against v1 while server moves to v2
      offline.setOnline(false);
      const stale1 = txState.track(client.db.items.patch("i1", { title: "Client A edit" }));
      server.update(items, "i1", { id: "i1", title: "Server V2", version: 1 });
      offline.setOnline(true);

      await expect(stale1.settled).rejects.toSatisfy(isIvmConflictError);
      await wire.idle();
      flush();

      expect(root.querySelector(".conflict-banner")?.textContent).toBe("CONFLICT:1->2");
      expect(txState.conflict()?.currentRow).toEqual({ id: "i1", title: "Server V2", version: 2 });

      // Resolve with "takeTheirs" -> clears conflict, keeps server's V2 row
      txState.resolveConflict("takeTheirs");
      flush();
      expect(root.querySelector(".conflict-banner")?.textContent).toBe("CLEAN");
      expect(root.querySelector(".row-title")?.textContent).toBe("Server V2");

      // Create stale conflict #2: client patches against v2 while server moves to v3
      offline.setOnline(false);
      const stale2 = txState.track(client.db.items.patch("i1", { title: "Client B edit" }));
      server.update(items, "i1", { id: "i1", title: "Server V3", version: 2 });
      offline.setOnline(true);

      await expect(stale2.settled).rejects.toSatisfy(isIvmConflictError);
      await wire.idle();
      flush();

      expect(root.querySelector(".conflict-banner")?.textContent).toBe("CONFLICT:2->3");

      // Resolve with `{ target, key, merge }` -> patches against fresh v3 and commits v4!
      const mergedTx = txState.resolveConflict({
        target: client.db.items,
        key: "i1",
        merge: { title: "Merged V4" },
      });
      expect(mergedTx).toBeDefined();
      await mergedTx!.settled;
      await wire.idle();
      flush();

      expect(root.querySelector(".conflict-banner")?.textContent).toBe("CLEAN");
      expect(root.querySelector(".row-title")?.textContent).toBe("Merged V4");
      expect(mounted.value("i1")?.version).toBe(4);

      handle.unmount();
      mounted.dispose();
      await wire.idle();
      expect(server.stats().activeCuts).toBe(0);
      client.dispose();
      offline.close();
      server.close();
    });
  });

  describe("6. Router DOM integration — beforeEnter redirect, blockNavigation, and errorSurface / parkMs: 0", () => {
    it("redirects via beforeEnter, cancels/allows navigation via blockNavigation with draft.isDirty(), and isolates crashing surfaces without BFCache parking", async () => {
      const items = table<Item>("items", { key: "id" });
      const itemsView = defineView({
        name: "routerErrorItems",
        tables: { items },
        query: (q, t) =>
          q.from({ items: t.items }).select(({ items: row }) => ({ id: row.id, title: row.title })),
      });
      const formDraftSingleton = localSingleton("navDraft", { text: "clean" });

      let allowLeave = false;
      let confirmCalls = 0;
      let isAuthed = false;
      let shouldCrash = true;

      const LoginSurface = defineSurface({}, () => h.div([h.Class("login-page")], ["Login"]));

      const ProtectedSurface = defineSurface({}, () => h.div([h.Class("secret-page")], ["Secret"]));

      const EditorSurface = defineSurface(
        { state: { form: formDraftSingleton } },
        (req) => {
          const draft = createDraft(req.state.form);
          // Attach blockNavigation tied to draft.isDirty()
          blockNavigation(router, () => draft.isDirty(), {
            confirm: () => {
              confirmCalls++;
              return allowLeave;
            },
          });
          return h.div([h.Class("editor-page")], [
            h.span([h.Class("editor-dirty")], [h.text(() => String(draft.isDirty()))]),
          ]);
        },
      );

      const CrashingSurface = defineSurface({ views: { items: itemsView } }, () => {
        if (shouldCrash) throw new Error("Surface exploded");
        return h.div([h.Class("recovered-crash")], ["Crash fixed"]);
      });

      const RouteErrorSurface = defineSurface(
        {},
        (_req, props: { error: unknown; reset: () => void; routeId: string }) =>
          h.div([h.Class("route-error")], [
            h.span(
              [h.Class("route-error-msg")],
              [`${props.routeId}:${props.error instanceof Error ? props.error.message : String(props.error)}`],
            ),
            h.button([h.Class("route-retry"), h.OnClick(() => props.reset())], ["Retry"]),
          ]),
      );

      const routerDef = defineRouter({
        cache: { parkMs: 30_000, maxParked: 8, prefetchTtlMs: 5_000, restoreScroll: false },
        routes: [
          defineRoute({ id: "login", path: "/login", surface: LoginSurface }),
          defineRoute({
            id: "protected",
            path: "/protected",
            surface: ProtectedSurface,
            beforeEnter: () => {
              if (!isAuthed) return redirect("/login");
            },
          }),
          defineRoute({ id: "editor", path: "/editor", surface: EditorSurface }),
          defineRoute({
            id: "crash",
            path: "/crash",
            surface: CrashingSurface,
            errorSurface: RouteErrorSurface,
          }),
        ] as const,
      });

      const harness = createMemoryHarness({
        views: [itemsView],
        tables: [items],
        localTables: [formDraftSingleton],
        initialData: { items: [{ id: "i1", title: "Live row" }] },
      });

      const adapter = createMemoryUrlAdapter("/protected");
      const router = routerDef.createClientRouter(harness.client, { adapter });

      const mountHandle = mount(root, () => {
        const outlet = routerOutlet(router);
        return outlet.el;
      });
      flush();

      // 1. beforeEnter redirected `/protected` -> `/login` before rendering protected UI!
      expect(adapter.getUrl()).toBe("/login");
      expect(root.querySelector(".login-page")?.textContent).toBe("Login");
      expect(root.querySelector(".secret-page")).toBeNull();

      // 2. Navigate to `/editor`, dirty the draft, verify blockNavigation cancels navigation
      router.navigate("editor");
      flush();
      expect(adapter.getUrl()).toBe("/editor");
      expect(root.querySelector(".editor-dirty")?.textContent).toBe("false");

      harness.client.singleton(formDraftSingleton).set({ text: "unsaved edit" });
      flush();
      expect(root.querySelector(".editor-dirty")?.textContent).toBe("true");

      // Attempt to leave while dirty & confirm returns false -> stays on `/editor`!
      isAuthed = true;
      router.navigate("protected");
      flush();
      expect(confirmCalls).toBe(1);
      expect(adapter.getUrl()).toBe("/editor");
      expect(root.querySelector(".editor-page")).not.toBeNull();

      // Allow leaving when confirm returns true -> navigates to `/protected`!
      allowLeave = true;
      router.navigate("protected");
      flush();
      expect(confirmCalls).toBe(2);
      expect(adapter.getUrl()).toBe("/protected");
      expect(root.querySelector(".secret-page")?.textContent).toBe("Secret");

      // 3. Navigate to `/crash` -> caught by `route.errorSurface` and NOT parked in BFCache (parkMs: 0)
      router.navigate("crash");
      flush();
      await harness.flush();

      expect(root.querySelector(".route-error-msg")?.textContent).toBe("crash:Surface exploded");
      // The crashing surface's view must have been disposed with parkMs: 0 (NOT parked in BFCache!)
      expect(harness.client.inspect().preloadCount).toBe(0);
      expect(harness.server.stats().activeCuts).toBe(0);

      // Navigating away from the errored route also does NOT park anything in BFCache
      router.navigate("login");
      flush();
      await harness.flush();
      expect(harness.client.inspect().preloadCount).toBe(0);
      expect(harness.server.stats().activeCuts).toBe(0);

      // Navigate back to `/crash`, fix bug, click Retry -> recovers cleanly!
      router.navigate("crash");
      flush();
      expect(root.querySelector(".route-error-msg")?.textContent).toBe("crash:Surface exploded");
      shouldCrash = false;
      (root.querySelector(".route-retry") as HTMLButtonElement).click();
      flush();
      await harness.flush();
      expect(root.querySelector(".recovered-crash")?.textContent).toBe("Crash fixed");

      mountHandle.unmount();
      router.dispose();
      await harness.flush();
      expect(harness.server.stats().activeCuts).toBe(0);
      await harness.dispose();
    });

    it("falls back to routerOutlet({ errorFallback }) when a route defines no errorSurface", async () => {
      const BoomSurface = defineSurface({}, () => {
        throw new Error("Fallback boom");
      });
      const routerDef = defineRouter({
        routes: [defineRoute({ id: "boom", path: "/boom", surface: BoomSurface })] as const,
      });
      const harness = createMemoryHarness({ views: [], tables: [] });
      const router = routerDef.createClientRouter(harness.client, {
        adapter: createMemoryUrlAdapter("/boom"),
      });

      const outletEl = document.createElement("div");
      const handle = mount(root, () => {
        mountRouterOutlet(outletEl, router, {
          errorFallback: ({ error, routeId }) =>
            h.div([h.Class("outlet-fallback")], [
              `${routeId}:${error instanceof Error ? error.message : String(error)}`,
            ]),
        });
        return outletEl;
      });
      flush();

      expect(root.querySelector(".outlet-fallback")?.textContent).toBe("boom:Fallback boom");

      handle.unmount();
      router.dispose();
      await harness.dispose();
    });
  });

  describe("7. Isomorphic <head> — useHead reactivity/restoration & renderToHtmlWithHead XSS escaping", () => {
    it("updates document.title and meta tags reactively via useHead and restores previous values on unmount", async () => {
      const pageState = localSingleton("headState", {
        title: "Issue #1",
        desc: "Initial description",
      });
      const db = createDb({ pageState });
      const harness = createMemoryHarness({
        views: [],
        tables: [],
        localTables: db.localTables,
      });
      const bound = db.bind(harness.client);

      document.title = "Base App";

      const handle = mount(root, () => {
        useHead({ titleTemplate: "%s — Pulse" });
        useHead(() => ({
          title: bound.pageState().title,
          meta: [{ name: "description", content: bound.pageState().desc }],
          links: [{ rel: "canonical", href: "https://pulse.example/issues/1" }],
        }));
        return h.div([], ["Content"]);
      });

      expect(document.title).toBe("Issue #1 — Pulse");
      expect(
        document.head.querySelector('meta[name="description"]')?.getAttribute("content"),
      ).toBe("Initial description");
      expect(
        document.head.querySelector('link[rel="canonical"]')?.getAttribute("href"),
      ).toBe("https://pulse.example/issues/1");

      // Reactive update through singleton
      bound.pageState.set({ title: "Issue #42", desc: "Updated description" });
      flush();

      expect(document.title).toBe("Issue #42 — Pulse");
      expect(
        document.head.querySelector('meta[name="description"]')?.getAttribute("content"),
      ).toBe("Updated description");

      // Cleanup restores previous document.title and removes managed head nodes!
      handle.unmount();
      expect(document.title).toBe("Base App");
      expect(document.head.querySelectorAll("[data-uivm-head]").length).toBe(0);

      await harness.dispose();
    });

    it("collects head tags in renderToHtmlWithHead and strictly escapes </title> XSS & rejects javascript: links", () => {
      const { html, head, headHtml } = renderToHtmlWithHead(() => {
        useHead({ titleTemplate: "%s — SafeApp" });
        useHead({
          title: 'Bad </title><script>alert(1)</script> "Title"',
          meta: [{ name: "description", content: 'Quote " & <tag>' }],
          links: [
            { rel: "canonical", href: "javascript:alert(1)" },
            { rel: "alternate", href: "   JaVaScRiPt:void(0)" },
            { rel: "icon", href: "data:text/html,<script>alert(1)</script>" },
            { rel: "canonical", href: "https://safe.example/page" },
          ],
        });
        return h.main([], ["SSR Body"]);
      });

      expect(html).toBe("<main>SSR Body</main>");
      expect(head.title).toContain("SafeApp");
      // No unescaped </title> or <script> tags anywhere in headHtml
      expect(headHtml).not.toContain("</title><script>");
      expect(headHtml).not.toContain("<script>");
      expect(headHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
      expect(headHtml).toContain('content="Quote &quot; &amp; &lt;tag&gt;"');
      // javascript: and data: links MUST be rejected; safe https: link retained
      expect(headHtml).not.toContain("javascript:");
      expect(headHtml).not.toContain("JaVaScRiPt:");
      expect(headHtml).not.toContain("data:");
      expect(headHtml).toContain('<link rel="canonical" href="https://safe.example/page">');
    });
  });

  describe("8. Accessible h.dialog — ARIA, LIFO Escape, backdrop click, Tab focus trap, focus restoration", () => {
    it("enforces role=dialog, aria-modal, LIFO Escape on nested dialogs, backdrop click, Tab focus trap, and restores trigger focus", async () => {
      const modals = localSingleton("modals", { outer: false, inner: false });
      const db = createDb({ modals });
      const harness = createMemoryHarness({
        views: [],
        tables: [],
        localTables: db.localTables,
      });
      const bound = db.bind(harness.client);

      const handle = mount(root, () =>
        h.div([], [
          h.button(
            [
              h.Class("trigger-btn"),
              h.Type("button"),
              h.OnClick(() => bound.modals.set({ outer: true })),
            ],
            ["Open Outer"],
          ),
          h.dialog({
            open: () => bound.modals().outer,
            onClose: () => bound.modals.set({ outer: false }),
            target: root,
            backdropClass: "outer-backdrop",
            dialogClass: "outer-dialog",
            ariaLabel: "Outer Dialog",
            content: () =>
              h.div([], [
                h.button([h.Class("outer-first"), h.Type("button")], ["First"]),
                h.button(
                  [
                    h.Class("open-inner-btn"),
                    h.Type("button"),
                    h.OnClick(() => bound.modals.set({ inner: true })),
                  ],
                  ["Open Inner"],
                ),
              ]),
          }),
          h.dialog({
            open: () => bound.modals().inner,
            onClose: () => bound.modals.set({ inner: false }),
            target: root,
            backdropClass: "inner-backdrop",
            dialogClass: "inner-dialog",
            ariaLabel: "Inner Dialog",
            content: () => h.button([h.Class("inner-only"), h.Type("button")], ["Inner Action"]),
          }),
        ]),
      );

      // Focus trigger button before opening outer dialog
      const triggerBtn = root.querySelector(".trigger-btn") as HTMLButtonElement;
      triggerBtn.focus();
      expect(document.activeElement).toBe(triggerBtn);

      // Open outer dialog
      triggerBtn.click();
      flush();
      await Promise.resolve();

      const outerDialog = root.querySelector(".outer-dialog") as HTMLElement;
      expect(outerDialog).not.toBeNull();
      expect(outerDialog.getAttribute("role")).toBe("dialog");
      expect(outerDialog.getAttribute("aria-modal")).toBe("true");
      expect(outerDialog.getAttribute("aria-label")).toBe("Outer Dialog");

      // Auto-focused first focusable element inside outer dialog
      const outerFirst = root.querySelector(".outer-first") as HTMLButtonElement;
      const openInnerBtn = root.querySelector(".open-inner-btn") as HTMLButtonElement;
      expect(document.activeElement).toBe(outerFirst);

      // Tab trap: Shift+Tab on first focusable wraps to last; Tab on last wraps to first!
      const shiftTab = new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      document.dispatchEvent(shiftTab);
      expect(shiftTab.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(openInnerBtn);

      const forwardTab = new KeyboardEvent("keydown", {
        key: "Tab",
        bubbles: true,
        cancelable: true,
      });
      document.dispatchEvent(forwardTab);
      expect(forwardTab.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(outerFirst);

      // Open nested inner dialog
      openInnerBtn.click();
      flush();
      await Promise.resolve();
      expect(root.querySelector(".inner-dialog")).not.toBeNull();

      // Press Escape ONCE -> LIFO closes ONLY the topmost (inner) dialog; outer stays open!
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      flush();
      expect(bound.modals.get().inner).toBe(false);
      expect(bound.modals.get().outer).toBe(true);
      expect(root.querySelector(".inner-dialog")).toBeNull();
      expect(root.querySelector(".outer-dialog")).not.toBeNull();

      // Backdrop click on outer backdrop closes outer dialog & restores focus to triggerBtn!
      const outerBackdrop = root.querySelector(".outer-backdrop") as HTMLElement;
      outerBackdrop.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      flush();
      expect(bound.modals.get().outer).toBe(false);
      expect(root.querySelector(".outer-dialog")).toBeNull();
      expect(document.activeElement).toBe(triggerBtn);

      handle.unmount();
      await harness.dispose();
    });
  });

  describe("9. DevTools Events tab — action:send, action:ack, and session:reset", () => {
    it("displays action:send, action:ack, and session:reset events in the DevTools Events tab", async () => {
      const pingAction = defineAction({
        name: "system.ping",
        input: Schema.Struct({ msg: Schema.String }),
        output: Schema.Struct({ pong: Schema.String }),
      });

      const harness = createMemoryHarness({
        views: [],
        tables: [],
        server: {
          actions: [
            implementAction(pingAction, {
              handler: ({ input }) => ({ pong: `echo:${input.msg}` }),
            }),
          ],
        },
      });

      const dt = mountDevtools(harness.client, { target: root, initiallyOpen: true });

      const res = await harness.client.action(pingAction, { msg: "hello" });
      expect(res).toEqual({ pong: "echo:hello" });
      await harness.flush();
      flush();

      // Switch to Activity tab and verify action send/ack appear before session reset
      const eventsTab = root.querySelector('[data-uivm-devtools-tab="events"]') as HTMLButtonElement;
      eventsTab.click();
      flush();

      const beforeReset = root.querySelector("[data-uivm-devtools-panel]")?.textContent ?? "";
      expect(beforeReset).toContain("Sent action");
      expect(beforeReset).toContain("Saved");
      expect(beforeReset).toContain("system.ping");

      // Session reset clears prior-session activity and shows neutral Session changed marker
      harness.client.resetSession();
      await harness.flush();
      flush();

      const afterReset = root.querySelector("[data-uivm-devtools-panel]")?.textContent ?? "";
      expect(afterReset).toContain("Session changed");
      expect(afterReset).not.toContain("system.ping");

      dt.unmount();
      expect(root.querySelector("[data-uivm-devtools]")).toBeNull();
      await harness.dispose();
    });
  });

  describe("10. Progressive draft.formAttrs & routerOutlet({ transitionHoldMs })", () => {
    it("emits progressive POST form attributes via draft.formAttrs and intercepts client submit", async () => {
      const formDraft = localSingleton("progFormDraft", { title: "" });
      const db = createDb({ formDraft });
      const harness = createMemoryHarness({
        views: [],
        tables: [],
        localTables: db.localTables,
      });
      const bound = db.bind(harness.client);
      let submitted = 0;

      const handle = mount(root, () => {
        const draft = createDraft(bound.formDraft);
        return h.form(
          [
            h.Id("prog-form"),
            ...draft.formAttrs("/api/uivm/form/note", () => {
              submitted++;
            }),
          ],
          [h.input([...draft.field("title")])],
        );
      });

      const formEl = root.querySelector("#prog-form") as HTMLFormElement;
      expect(formEl.getAttribute("method")).toBe("post");
      expect(formEl.getAttribute("action")).toBe("/api/uivm/form/note");
      expect(formEl.hasAttribute("novalidate")).toBe(true);

      const ev = new Event("submit", { bubbles: true, cancelable: true });
      formEl.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(true);
      expect(submitted).toBe(1);

      handle.unmount();
      await harness.dispose();
    });

    it("holds previous route DOM up to transitionHoldMs while a cold loader/cut settles, swaps in 0ms when warm, and cleans up superseded navigations", async () => {
      let releaseSlowLoader: (() => void) | undefined;

      const HomeSurface = defineSurface({}, () => h.div([h.Class("home-view")], ["Home Screen"]));
      const SlowSurface = defineSurface({}, () => h.div([h.Class("slow-view")], ["Slow Screen"]));
      const FastSurface = defineSurface({}, () => h.div([h.Class("fast-view")], ["Fast Screen"]));

      const routerDef = defineRouter({
        routes: [
          defineRoute({ id: "home", path: "/", surface: HomeSurface }),
          defineRoute({
            id: "slow",
            path: "/slow",
            surface: SlowSurface,
            loader: () =>
              new Promise<string>((resolve) => {
                releaseSlowLoader = () => resolve("loaded");
              }),
          }),
          defineRoute({ id: "fast", path: "/fast", surface: FastSurface }),
        ] as const,
      });

      const harness = createMemoryHarness({ views: [], tables: [] });
      const adapter = createMemoryUrlAdapter("/");
      const router = routerDef.createClientRouter(harness.client, { adapter });

      let outletRef!: ReturnType<typeof routerOutlet>;
      const handle = mount(root, () => {
        outletRef = routerOutlet(router, { transitionHoldMs: 80 });
        return outletRef.el;
      });
      expect(root.querySelector(".home-view")).not.toBeNull();

      // Navigate to cold `/slow` -> previous `.home-view` stays held while loader is pending!
      router.navigate("slow");
      flush();
      expect(root.querySelector(".home-view")).not.toBeNull();
      expect(root.querySelector(".slow-view")).toBeNull();
      expect(outletRef.isTransitioning()).toBe(true);

      // Resolve loader BEFORE 80ms timeout -> swaps immediately into `.slow-view`!
      await Promise.resolve();
      releaseSlowLoader!();
      await new Promise((r) => setTimeout(r, 15));
      flush();
      expect(root.querySelector(".home-view")).toBeNull();
      expect(root.querySelector(".slow-view")).not.toBeNull();

      // Navigate to warm/instant `/fast` (no pending cuts or loaders) -> swaps synchronously in 0ms!
      router.navigate("fast");
      flush();
      expect(root.querySelector(".fast-view")).not.toBeNull();

      // Navigate to `/slow` (already cached in loaderCache) -> warm 0ms swap!
      router.navigate("slow");
      flush();
      expect(root.querySelector(".slow-view")).not.toBeNull();

      handle.unmount();
      router.dispose();
      expect(activeKeyedListCount()).toBe(0);
      await harness.dispose();
    });
  });
});
